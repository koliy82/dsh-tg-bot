// dsh-tg-bot — host half.
//
// Mirrors the DSH "needs you" and "turn finished" moments to a Telegram bot,
// next to the ordinary desktop toasts (dsh-notify-me owns those). Running on
// the host instead of the page means a notification still goes out while no
// browser page is open.
//
// Triggers (host events):
//   - `approval/request`        waterfall from dsh-user-approval   -> approval
//   - `user-questions/request`  waterfall from dsh-user-questions  -> question
//     (plan review is the same request with questions[0].intent.kind
//     === 'plan-review', per dsh-plan-mode)
//   - `session/event` turn/end with reason.kind === 'completed'    -> done
// Both waterfalls continue with next() before anything else happens here: a
// notification must never delay or swallow the prompt the user is waiting for.
//
// Delivery:
//   - "direct" — this process POSTs to api.telegram.org (verified reachable
//     from this machine);
//   - "relay"  — this process POSTs to the LAN CGI on the NanoPi router
//     (/cgi-bin/tgnotify), which holds or forwards the credentials and makes
//     the HTTPS call itself.
//
// Settings live in <DSH_HOME>/telegram-notify/config.json (0600) and are edited
// from the plugin's own page in DSH Settings through the route below.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTunnelManager } from "./tunnel.js";

/** Plugin identity for cordis.yml rows. */
export const name = "dsh-tg-bot";

/**
 * The settings route is registered on the Web server. `connection` is looked up
 * lazily inside the handler: a missing service would otherwise keep this entry
 * pending forever, and the notifier itself does not depend on it.
 */
export const inject = ["webServer"];

const VERSION = "0.10.0";
const ROUTE_PREFIX = "/api/telegram-notify";
const TELEGRAM_API = "https://api.telegram.org/bot";
const DEFAULT_RELAY = "http://192.168.2.1/cgi-bin/tgnotify";
const DETAIL_LIMIT = 300;
const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
/** A turn that stops for an answer reports its end right after the prompt. */
const DONE_SUPPRESS_MS = 15000;
/** Same session+kind repeats (waterfall and log views of one request) collapse. */
const DEDUPE_MS = 3000;
/** One request seen twice may be reported seconds apart; ids make it exact. */
const ATTENTION_WINDOW_MS = 600000;
/** Long-poll window Telegram is asked to hold an otherwise empty getUpdates. */
const POLL_TIMEOUT_SEC = 25;
/** A failed getUpdates (network, 409, 401) waits this long before the retry. */
const POLL_RETRY_MS = 5000;
/** One Telegram message never carries more answer buttons than this. */
const MAX_ANSWER_BUTTONS = 8;
/** Reply bindings are dropped after a week and capped to the newest ones. */
const BINDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BINDING_LIMIT = 120;
/** One forum topic per session; older mappings are forgotten. */
const TOPIC_LIMIT = 200;
/** Telegram caps callback_data at 64 bytes. */
const CALLBACK_PREFIX = "q";
/** Telegram caps one text message at 4096 characters; stay safely below. */
const TELEGRAM_TEXT_LIMIT = 3800;
/** Raw HTML budget per message: tags must not push the text over the cap. */
const TG_HTML_LIMIT = 3400;
/** One completion preview splits into at most this many messages. */
const DONE_MAX_PARTS = 5;
/** Assistant text kept per session for the completion preview. */
const ASSISTANT_TEXT_LIMIT = 120000;
/** Visible characters per message (Telegram counts text after entity parsing). */
const TG_VISIBLE_LIMIT = 3900;
/** Cached assistant texts above this count are forgotten oldest-first. */
const ASSISTANT_TEXT_SESSIONS = 200;
/** Mini App transcript: messages kept per session and sessions kept overall. */
const TRANSCRIPT_MESSAGES = 60;
const TRANSCRIPT_SESSIONS = 80;
/** Telegram initData older than this is refused. */
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
/** Password login session lifetime and simple brute-force throttle. */
const MINI_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MINI_LOGIN_MAX_FAILS = 5;
const MINI_LOGIN_BLOCK_MS = 60 * 1000;
/** Loopback listener the auto-tunnel exposes; only Mini App routes answer. */
const TUNNEL_PORT = 8787;
/** Extra places where a pinned cloudflared binary may live. */
const CLOUDFLARED_CANDIDATES = [
  "tools/cloudflared-2024.exe",
  "tools/cloudflared.exe",
  "cloudflared"
];
/** The Mini App page and its API live under the plugin route prefix. */
const APP_PATH = "/app";

const DEFAULTS = Object.freeze({
  enabled: true,
  // 'direct' — this process calls api.telegram.org; 'relay' — it posts to the
  // LAN CGI, which talks to Telegram (useful when the direct path is blocked).
  mode: "direct",
  token: "",
  chatId: "",
  relayUrl: DEFAULT_RELAY,
  relaySecret: "",
  // Relay mode may carry the credentials per request (the router config then
  // holds only the shared secret) or rely on the router's own config file.
  relayCredentials: true,
  // Forum supergroup: one topic per DSH session, so many agents do not mix in
  // one chat. Empty means the plain settings.chatId target stays in charge.
  forumChatId: "",
  forumTopics: true,
  onAttention: true,
  onDone: true,
  // Two-way mode: poll Telegram for answers and reply to bind each notification
  // to the session it came from. Direct mode only — the router relay is one-way.
  interactive: true,
  // A question waits for a Telegram answer at most this long; 0 disables the
  // limit. The fallback ends the tool call instead of hanging the turn forever
  // when the bot is unreachable or the user never replies.
  answerTimeoutMs: 1800000,
  // Background subagent child sessions are steps of another conversation.
  ignoreSubagent: true,
  includeDetail: true,
  // Completion messages carry the agent's last answer ("что сделано"), split
  // into Telegram-sized parts instead of tripping the 4096-character cap.
  includeDoneText: true,
  // Render the agent's markdown answer as Telegram HTML (headings, bold, code,
  // lists, quotes, links). Telegram gets the same look instead of raw "##".
  formatMarkdown: true,
  // Mini App: a chat UI opened from the bot inside Telegram. Served by this
  // host half; the public URL must be an HTTPS address reachable from the phone.
  miniApp: false,
  miniAppUrl: "",
  miniAppUsers: "",
  // Auto-tunnel: spawn cloudflared against a loopback listener that serves only
  // the Mini App, publish the new quick-tunnel URL and update the bot menu.
  miniAppTunnel: false,
  cloudflaredPath: "",
  // Optional password gate for the Mini App opened outside Telegram (a browser
  // through the public tunnel). Telegram initData auth works without it.
  miniAppLogin: "",
  miniAppPassword: "",
  // Telegram tolerates more, but a burst of identical pings helps nobody.
  minIntervalMs: 2500
});

/** <DSH_HOME> or ~/.dsh, matching how other plugins locate shared state. */
function dshHome() {
  const value = process.env.DSH_HOME;
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return join(homedir(), ".dsh");
}

function statePath() {
  return join(dshHome(), "telegram-notify", "config.json");
}

function clip(value, limit) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  if (text === "") return "";
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function normaliseSettings(raw) {
  const settings = { ...DEFAULTS };
  if (raw && typeof raw === "object") {
    for (const key of Object.keys(DEFAULTS)) {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      const value = raw[key];
      if (typeof DEFAULTS[key] === "boolean") settings[key] = value === true;
      else if (typeof DEFAULTS[key] === "number") settings[key] = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : DEFAULTS[key];
      else settings[key] = typeof value === "string" ? value : DEFAULTS[key];
    }
  }
  return settings;
}

/** Counters that make the trigger path observable without a browser. */
function emptyStats() {
  return { attention: 0, done: 0, sent: 0, failed: 0, lastEventAt: 0 };
}

function normaliseStats(raw) {
  const stats = emptyStats();
  if (raw && typeof raw === "object") {
    for (const key of Object.keys(stats)) {
      if (Number.isFinite(Number(raw[key]))) stats[key] = Number(raw[key]);
    }
  }
  return stats;
}

async function loadState() {
  try {
    const text = await readFile(statePath(), "utf8");
    const parsed = JSON.parse(text);
    return {
      settings: normaliseSettings(parsed && parsed.settings),
      lastResult: parsed && typeof parsed.lastResult === "object" ? parsed.lastResult : null,
      // When the settings page last reached the host: the only trace that the
      // browser half rendered, readable without browser credentials.
      clientSeenAt: parsed && Number.isFinite(Number(parsed.clientSeenAt)) ? Number(parsed.clientSeenAt) : 0,
      stats: normaliseStats(parsed && parsed.stats),
      interactive: normaliseInteractive(parsed && parsed.interactive)
    };
  } catch {
    return { settings: normaliseSettings(null), lastResult: null, clientSeenAt: 0, stats: emptyStats(), interactive: normaliseInteractive(null) };
  }
}

/**
 * Reply bindings and the getUpdates offset survive a restart: a Telegram
 * message stays answerable while the plugin reloads, and Telegram must not
 * redeliver updates the bot already handled.
 */
function normaliseInteractive(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const offset = Number.isFinite(Number(source.offset)) ? Math.max(0, Number(source.offset)) : 0;
  const bindings = Array.isArray(source.bindings)
    ? source.bindings.filter((entry) => entry && typeof entry === "object" && typeof entry.id === "string").slice(-BINDING_LIMIT)
    : [];
  // One forum topic per session: { sessionId, chatId, threadId, title }.
  const topics = Array.isArray(source.topics)
    ? source.topics
      .filter((entry) => entry && typeof entry === "object" && typeof entry.sessionId === "string" && Number.isFinite(Number(entry.threadId)))
      .map((entry) => ({
        sessionId: String(entry.sessionId),
        chatId: String(entry.chatId || ""),
        threadId: Number(entry.threadId),
        title: typeof entry.title === "string" ? entry.title : "",
        createdAt: Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : 0
      }))
      .slice(-TOPIC_LIMIT)
    : [];
  const lastUpdateAt = Number.isFinite(Number(source.lastUpdateAt)) ? Number(source.lastUpdateAt) : 0;
  const lastPollAt = Number.isFinite(Number(source.lastPollAt)) ? Number(source.lastPollAt) : 0;
  const lastPollError = typeof source.lastPollError === "string" ? source.lastPollError : "";
  return { offset, bindings, topics, lastUpdateAt, lastPollAt, lastPollError };
}

async function saveState(state) {
  const file = statePath();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, settings: state.settings, lastResult: state.lastResult, clientSeenAt: state.clientSeenAt, stats: state.stats, interactive: state.interactive }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  try { await chmod(file, 0o600); } catch {}
}

/** Public view of the settings: secrets never leave the host. */
function publicSettings(settings) {
  const copy = { ...settings };
  copy.hasToken = typeof settings.token === "string" && settings.token !== "";
  copy.hasRelaySecret = typeof settings.relaySecret === "string" && settings.relaySecret !== "";
  copy.hasMiniAppPassword = typeof settings.miniAppPassword === "string" && settings.miniAppPassword !== "";
  copy.token = "";
  copy.relaySecret = "";
  copy.miniAppPassword = "";
  return copy;
}

function networkError(error) {
  if (!error) return "network error";
  const name = typeof error.name === "string" ? error.name : "network error";
  const message = typeof error.message === "string" ? clip(error.message, 120) : "";
  return message === "" ? name : `${name}: ${message}`;
}

/** Read a Bot API envelope without throwing on an HTML error page. */
function readEnvelope(response) {
  return response.text().then((text) => {
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return {
      ok: !!(json && json.ok === true),
      status: response.status,
      description: json && typeof json.description === "string" ? json.description : clip(text, 200),
      result: json ? json.result : null,
      // 429 bodies carry { parameters: { retry_after } }, the only throttle hint
      // the Bot API gives.
      retryAfter: json && json.parameters && Number.isFinite(Number(json.parameters.retry_after)) ? Number(json.parameters.retry_after) : 0
    };
  }, () => ({ ok: false, status: response.status, description: "unreadable response", result: null, retryAfter: 0 }));
}

// ───────────────────── markdown -> Telegram HTML helpers ──────────────────
// DSH shows model answers as markdown; Telegram has no markdown of its own, so
// the preview is converted into the small HTML subset the Bot API understands.

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripHtml(value) {
  return unescapeHtml(String(value == null ? "" : value).replace(/<[^>]+>/g, ""));
}

/** Inline markdown of one paragraph/line into Telegram HTML. */
function inlineHtml(text) {
  let out = escapeHtml(text);
  // Inline code first: its content must stay literal.
  out = out.replace(/`([^`\n]+)`/g, (_, code) => `<code>${code}</code>`);
  out = out.replace(/\|\|([^|\n]+)\|\|/g, (_, body) => `<span class="tg-spoiler">${body}</span>`);
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, url) => `<a href="${url}">${label}</a>`);
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  out = out.replace(/__([^_\n]+)__/g, "<b>$1</b>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>");
  out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<i>$2</i>");
  out = out.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  return out;
}

/** Split one markdown answer into HTML blocks, one per paragraph/list/fence. */
function markdownBlocks(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let index = 0;
  const paragraph = [];
  const flush = () => {
    if (paragraph.length > 0) {
      blocks.push(inlineHtml(paragraph.join("\n")));
      paragraph.length = 0;
    }
  };
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      flush();
      index += 1;
      continue;
    }
    const fence = line.match(/^\s*(```|~~~)\s*([\w+-]*)\s*$/);
    if (fence) {
      flush();
      const marker = fence[1];
      const language = fence[2] || "";
      const code = [];
      index += 1;
      while (index < lines.length && !new RegExp("^\\s*" + marker + "\\s*$").test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      const className = /^[\w+-]+$/.test(language) ? ` class="language-${language}"` : "";
      blocks.push(`<pre><code${className}>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      blocks.push(`<b>${inlineHtml(heading[2])}</b>`);
      index += 1;
      continue;
    }
    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      blocks.push("────────");
      index += 1;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      flush();
      const quoted = [];
      while (index < lines.length) {
        const match = lines[index].match(/^\s{0,3}>\s?(.*)$/);
        if (!match) break;
        quoted.push(match[1]);
        index += 1;
      }
      blocks.push(`<blockquote>${inlineHtml(quoted.join("\n"))}</blockquote>`);
      continue;
    }
    if (/^\s*(\d+[.)]|[-*+])\s+/.test(line)) {
      flush();
      const items = [];
      while (index < lines.length && /^\s*(\d+[.)]|[-*+])\s+/.test(lines[index])) {
        items.push(lines[index]
          .replace(/^\s*(\d+)[.)]\s+/, "$1. ")
          .replace(/^\s*[-*+]\s+/, "• "));
        index += 1;
      }
      blocks.push(inlineHtml(items.join("\n")));
      continue;
    }
    // A markdown table keeps its column alignment only in a monospace block.
    if (line.includes("|") && index + 1 < lines.length
      && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[index + 1]) && lines[index + 1].includes("-")) {
      flush();
      const table = [];
      while (index < lines.length && lines[index].includes("|")) {
        table.push(lines[index]);
        index += 1;
      }
      blocks.push(`<pre>${escapeHtml(table.join("\n"))}</pre>`);
      continue;
    }
    paragraph.push(line);
    index += 1;
  }
  flush();
  return blocks.filter((block) => block !== "");
}

/** Last-resort split for one block that alone exceeds the message budget. */
function splitOversizeHtmlBlock(block, limit) {
  const pre = block.match(/^<pre>(?:<code[^>]*>)?([\s\S]*?)(?:<\/code>)?<\/pre>$/);
  const source = unescapeHtml(pre ? pre[1] : block.replace(/<[^>]+>/g, ""));
  const pieces = [];
  let rest = source;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest !== "") pieces.push(rest);
  return pieces.map((piece) => (pre ? `<pre>${escapeHtml(piece)}</pre>` : inlineHtml(piece)));
}

/**
 * Pack markdown blocks into Telegram-HTML messages. Telegram counts visible
 * characters after parsing entities — tags do not eat the 4096 budget — so the
 * packer measures the rendered text, not the raw markup.
 * @returns {{ parts: string[], truncated: boolean }}
 */
function chunkMarkdownForTelegram(markdown, maxParts = DONE_MAX_PARTS) {
  const blocks = markdownBlocks(markdown);
  const parts = [];
  let current = "";
  let currentVisible = 0;
  let truncated = false;
  const flush = () => {
    if (current !== "") {
      parts.push(current);
      current = "";
      currentVisible = 0;
    }
  };
  for (const block of blocks) {
    const visible = stripHtml(block).length;
    if (visible > TG_VISIBLE_LIMIT) {
      flush();
      for (const piece of splitOversizeHtmlBlock(block, TG_VISIBLE_LIMIT)) {
        if (parts.length >= maxParts) {
          truncated = true;
          break;
        }
        parts.push(piece);
      }
      if (truncated) break;
      continue;
    }
    if (parts.length >= maxParts) {
      truncated = true;
      break;
    }
    const separator = current === "" ? 0 : 2;
    if (current !== "" && currentVisible + separator + visible > TG_VISIBLE_LIMIT) {
      flush();
      current = block;
      currentVisible = visible;
    } else {
      current = current === "" ? block : `${current}\n\n${block}`;
      currentVisible += separator + visible;
    }
  }
  // On truncation the partially packed tail is dropped on purpose: the full
  // answer travels as the attached markdown file.
  if (!truncated) flush();
  return { parts, truncated };
}

/**
 * Explicit environment overrides. They fill settings the file does not define
 * and are always visible to the diagnostic CLI, so a token can be tested before
 * the GUI ever renders.
 */
export function envOverrides(env = process.env) {
  const sources = {
    token: env.DSH_TELEGRAM_BOT_TOKEN,
    chatId: env.DSH_TELEGRAM_CHAT_ID,
    mode: env.DSH_TELEGRAM_MODE,
    relayUrl: env.DSH_TELEGRAM_RELAY_URL,
    relaySecret: env.DSH_TELEGRAM_RELAY_SECRET
  };
  const out = {};
  for (const [key, value] of Object.entries(sources)) {
    if (typeof value === "string" && value.trim() !== "") out[key] = value.trim();
  }
  return out;
}

/** Settings as stored on disk, without touching plugin state. */
export async function readSettingsFile() {
  const loaded = await loadState();
  return loaded.settings;
}

/**
 * Deliver one message with an explicit settings object. Shared by the plugin
 * and the diagnostic CLI, so both exercise exactly the same code path.
 * A single 429 is retried after the hint Telegram sends, because the plugin
 * queues bursts of related events.
 */
export async function sendOnce(settings, text, options = {}) {
  const first = await attemptDelivery(settings, text, options);
  if (first.ok) return first;
  if (first.status === 429 && first.retryAfter > 0) {
    const waitMs = Math.min(Math.max(1, first.retryAfter), 15) * 1000;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const second = await attemptDelivery(settings, text, options);
    return { ...second, retriedAfter429: true, firstDescription: first.description };
  }
  // Telegram rejects HTML entities it cannot parse: resend the same text as
  // plain so the answer still arrives, just without formatting.
  if (options.html && first.status === 400 && /entit|parse|tag/i.test(String(first.description || ""))) {
    const plain = options.plainText || stripHtml(text);
    const fallback = await attemptDelivery(settings, plain, { ...options, html: false, plainText: undefined });
    return { ...fallback, htmlFallback: true, firstDescription: first.description };
  }
  return first;
}

/** One delivery attempt through the configured channel. */
async function attemptDelivery(settings, text, options = {}) {
  if (settings.mode === "relay") {
    const url = String(settings.relayUrl || "");
    if (url === "") return { ok: false, status: 0, description: "relay url is not set", via: "relay", retryAfter: 0, result: null };
    let body = "";
    if (settings.relayCredentials && settings.token) body += `#token ${settings.token}\n`;
    if (settings.relayCredentials && settings.chatId) body += `#chat ${settings.chatId}\n`;
    // The router CGI forwards plain text only, so formatted messages travel as
    // their plain-text rendering.
    body += options.html ? String(options.plainText || stripHtml(text)) : text;
    const separator = url.includes("?") ? "&" : "?";
    try {
      const response = await fetch(`${url}${separator}secret=${encodeURIComponent(settings.relaySecret || "")}`, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      const envelope = await readEnvelope(response);
      return { ok: envelope.ok, status: envelope.status, description: envelope.description, via: "relay", retryAfter: envelope.retryAfter, result: null };
    } catch (error) {
      return { ok: false, status: 0, description: networkError(error), via: "relay", retryAfter: 0, result: null };
    }
  }
  const targetChatId = String(options.chatId || settings.chatId || settings.forumChatId || "");
  if (targetChatId === "") return { ok: false, status: 0, description: "chat id is not set", via: "direct", retryAfter: 0, result: null };
  const token = typeof settings.token === "string" ? settings.token.trim() : "";
  if (token === "") return { ok: false, status: 0, description: "bot token is not set", via: "direct", retryAfter: 0, result: null };
  const body = new URLSearchParams();
  body.set("chat_id", targetChatId);
  body.set("text", text);
  body.set("disable_web_page_preview", "true");
  // Markdown answers are rendered as Telegram HTML by the composer.
  if (options.html) body.set("parse_mode", "HTML");
  // A forum supergroup addresses the per-session topic through this field.
  if (options.threadId !== undefined && options.threadId !== null) body.set("message_thread_id", String(options.threadId));
  // Inline keyboards are a plain Bot API field; the one-way relay CGI forwards
  // text only, so interactive buttons are a direct-mode feature.
  if (options.replyMarkup !== undefined) body.set("reply_markup", JSON.stringify(options.replyMarkup));
  try {
    // The token is used verbatim: percent-encoding its colon makes the path
    // unrecognizable to the Bot API.
    const response = await fetch(`${TELEGRAM_API}${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    return { ok: envelope.ok, status: envelope.status, description: envelope.description, via: "direct", retryAfter: envelope.retryAfter, result: envelope.result };
  } catch (error) {
    return { ok: false, status: 0, description: networkError(error), via: "direct", retryAfter: 0, result: null };
  }
}

export function apply(ctx) {
  const state = { settings: normaliseSettings(null), lastResult: null, clientSeenAt: 0, stats: emptyStats(), interactive: normaliseInteractive(null) };
  /** Mini App chat history: sessionId -> { id, title, updatedAt, messages }. */
  const transcripts = new Map();
  /** Password-login sessions for the Mini App (token -> session). */
  const miniSessions = new Map();
  /** Per-IP failed password attempts, for a minimal lockout. */
  const miniLoginAttempts = new Map();
  // undefined = not looked up yet, null = the host has no such service.
  let titleService;
  const listeners = new Set();
  let hydrated = null;

  const log = (level, message, ...rest) => {
    try {
      const logger = ctx.logger;
      if (logger && typeof logger[level] === "function") logger[level](`telegram-notify: ${message}`, ...rest);
    } catch {}
  };

  /** Load once; every send waits for the file so a restart cannot drop a token. */
  function ready() {
    if (hydrated === null) {
      hydrated = loadState().then((loaded) => {
        Object.assign(state.settings, loaded.settings);
        state.lastResult = loaded.lastResult;
        state.clientSeenAt = loaded.clientSeenAt;
        state.stats = loaded.stats;
        state.interactive = loaded.interactive;
        // Environment values only fill what the settings file leaves empty, so a
        // token entered on the page always stays in charge.
        const overrides = envOverrides();
        const applied = [];
        for (const [key, value] of Object.entries(overrides)) {
          const current = state.settings[key];
          if (typeof current === "string" && current !== "") continue;
          state.settings[key] = value;
          applied.push(key);
        }
        if (applied.length > 0) log("info", "settings filled from the environment: %s", applied.join(", "));
        void loadTranscripts();
        void syncMiniAppMenu();
        void syncTunnel();
        return state;
      }, () => state);
    }
    return hydrated;
  }

  function recordResult(result) {
    state.lastResult = result;
    if (result && result.ok === true) state.stats.sent += 1;
    else if (result && result.description !== "disabled") state.stats.failed += 1;
    // Persisted on every attempt: the settings file is the diagnosis surface
    // when the page cannot be opened.
    void persist();
    for (const listener of listeners) {
      try { listener(result); } catch {}
    }
    return result;
  }

  async function persist() {
    try { await saveState(state); } catch (error) { log("warn", "could not save settings: %s", networkError(error)); }
  }

  // ───────────────────────── Mini App transcript ─────────────────────────
  let transcriptTimer = null;
  let appHtmlCache = null;
  let miniMenuReady = "";

  function transcriptPath() {
    return join(dshHome(), "telegram-notify", "transcript.json");
  }

  function ensureTranscript(sessionId, title) {
    const id = String(sessionId || "?");
    let entry = transcripts.get(id);
    if (entry === undefined) {
      entry = { id, title: title || "", updatedAt: 0, messages: [] };
      transcripts.set(id, entry);
      while (transcripts.size > TRANSCRIPT_SESSIONS) transcripts.delete(transcripts.keys().next().value);
    }
    if (title) entry.title = title;
    return entry;
  }

  function recordTranscript(sessionId, title, role, text, at = Date.now()) {
    const clean = String(text || "").trim();
    if (clean === "") return;
    const entry = ensureTranscript(sessionId, title);
    entry.messages.push({ role, text: clean, at });
    if (entry.messages.length > TRANSCRIPT_MESSAGES) entry.messages.splice(0, entry.messages.length - TRANSCRIPT_MESSAGES);
    entry.updatedAt = at;
    scheduleTranscriptSave();
  }

  async function loadTranscripts() {
    try {
      const parsed = JSON.parse(await readFile(transcriptPath(), "utf8"));
      const sessions = Array.isArray(parsed && parsed.sessions) ? parsed.sessions : [];
      for (const item of sessions) {
        if (!item || typeof item.id !== "string") continue;
        transcripts.set(item.id, {
          id: item.id,
          title: typeof item.title === "string" ? item.title : "",
          updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : 0,
          messages: Array.isArray(item.messages)
            ? item.messages
              .filter((message) => message && typeof message.text === "string")
              .map((message) => ({
                role: message.role === "user" ? "user" : "assistant",
                text: message.text,
                at: Number(message.at) || 0
              }))
              .slice(-TRANSCRIPT_MESSAGES)
            : []
        });
      }
    } catch {}
  }

  async function saveTranscripts() {
    try {
      const file = transcriptPath();
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const sessions = [...transcripts.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, TRANSCRIPT_SESSIONS)
        .map((entry) => ({ id: entry.id, title: entry.title, updatedAt: entry.updatedAt, messages: entry.messages }));
      const temporary = `${file}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
      try { await chmod(file, 0o600); } catch {}
    } catch (error) {
      log("warn", "could not save transcript: %s", networkError(error));
    }
  }

  function scheduleTranscriptSave() {
    if (transcriptTimer !== null) return;
    transcriptTimer = setTimeout(() => {
      transcriptTimer = null;
      void saveTranscripts();
    }, 1500);
  }

  /** One transcript message rendered as safe HTML for the Mini App. */
  function renderTranscriptMessage(message) {
    if (message.role === "user") return escapeHtml(message.text).replace(/\n/g, "<br>");
    return markdownBlocks(message.text).join("\n");
  }

  // ───────────────────────── Mini App auth and API ───────────────────────
  function miniAppAllowedUsers() {
    const explicit = String(state.settings.miniAppUsers || "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "");
    if (explicit.length > 0) return explicit;
    const chat = String(state.settings.chatId || "");
    return /^\d+$/.test(chat) ? [chat] : [];
  }

  /**
   * Verify Telegram WebApp initData: HMAC-SHA256 over the sorted fields with a
   * key derived from the bot token, plus a freshness window.
   */
  function validateInitData(raw) {
    if (typeof raw !== "string" || raw === "") return null;
    const token = typeof state.settings.token === "string" ? state.settings.token.trim() : "";
    if (token === "") return null;
    let params;
    try { params = new URLSearchParams(raw); } catch { return null; }
    const hash = params.get("hash") || "";
    if (hash === "") return null;
    const pairs = [];
    for (const [key, value] of params) if (key !== "hash") pairs.push(`${key}=${value}`);
    pairs.sort();
    const secret = createHmac("sha256", "WebAppData").update(token).digest();
    const expected = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
    if (expected !== hash) return null;
    const authDate = Number(params.get("auth_date"));
    if (!Number.isFinite(authDate) || Math.abs(Date.now() / 1000 - authDate) > INIT_DATA_MAX_AGE_SEC) return null;
    let user = null;
    try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
    if (!user || user.id === undefined) return null;
    const allowed = miniAppAllowedUsers();
    if (allowed.length === 0 || !allowed.includes(String(user.id))) return null;
    return user;
  }

  /** Constant-time comparison of two secrets through their SHA-256 digests. */
  function safeEqual(left, right) {
    const first = createHash("sha256").update(String(left)).digest();
    const second = createHash("sha256").update(String(right)).digest();
    return timingSafeEqual(first, second);
  }

  function pruneMiniSessions() {
    const now = Date.now();
    for (const [token, session] of miniSessions) {
      if (now - Number(session.createdAt || 0) > MINI_SESSION_TTL_MS) miniSessions.delete(token);
    }
    for (const [ip, state_] of miniLoginAttempts) {
      if (state_.blockedUntil && now > state_.blockedUntil) miniLoginAttempts.delete(ip);
    }
  }

  /**
   * Resolve the Mini App caller: a signed Telegram user first, then a password
   * login session. Returns null when neither is valid.
   */
  function miniAppAuth(body) {
    const user = validateInitData(body && body.initData);
    if (user !== null) return { user, via: "telegram" };
    const token = typeof (body && body.token) === "string" ? body.token : "";
    if (token === "") return null;
    pruneMiniSessions();
    const session = miniSessions.get(token);
    if (session === undefined) return null;
    return { user: { id: "password", first_name: session.label || "web" }, via: "password" };
  }

  /** Handle `app/api/login`; returns { status, payload }. */
  function miniAppLogin(body, ip) {
    const expectedPassword = String(state.settings.miniAppPassword || "");
    if (expectedPassword === "") {
      return { status: 400, payload: { ok: false, error: "no_password_auth", description: "password login is not configured in the plugin" } };
    }
    const now = Date.now();
    pruneMiniSessions();
    const attempt = miniLoginAttempts.get(ip) || { fails: 0 };
    if (attempt.blockedUntil && attempt.blockedUntil > now) {
      return { status: 429, payload: { ok: false, error: "too_many_attempts", description: "too many attempts, try again later" } };
    }
    const expectedLogin = String(state.settings.miniAppLogin || "");
    const login = String(body && body.login !== undefined ? body.login : "").trim();
    const password = String(body && body.password !== undefined ? body.password : "");
    const loginOk = expectedLogin === "" || safeEqual(login, expectedLogin);
    const passwordOk = safeEqual(password, expectedPassword);
    if (!loginOk || !passwordOk) {
      attempt.fails += 1;
      if (attempt.fails >= MINI_LOGIN_MAX_FAILS) {
        attempt.fails = 0;
        attempt.blockedUntil = now + MINI_LOGIN_BLOCK_MS;
      }
      miniLoginAttempts.set(ip, attempt);
      return { status: 401, payload: { ok: false, error: "bad_credentials", description: "wrong login or password" } };
    }
    miniLoginAttempts.delete(ip);
    const token = randomBytes(24).toString("hex");
    miniSessions.set(token, { createdAt: now, label: login || "web" });
    log("info", "Mini App password login accepted");
    return { status: 200, payload: { ok: true, token } };
  }

  function miniAppSessionList() {
    return [...transcripts.values()]
      .filter((entry) => entry.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((entry) => {
        const last = entry.messages[entry.messages.length - 1];
        return {
          id: entry.id,
          title: entry.title || "Беседа",
          updatedAt: entry.updatedAt,
          preview: clip(last ? last.text : "", 120)
        };
      });
  }

  function miniAppMessages(sessionId) {
    const entry = transcripts.get(String(sessionId));
    if (entry === undefined) return null;
    return {
      session: { id: entry.id, title: entry.title || "Беседа" },
      messages: entry.messages.map((message) => ({
        role: message.role,
        at: message.at,
        html: renderTranscriptMessage(message)
      }))
    };
  }

  async function miniAppSend(sessionId, text) {
    const controller = getService("sessionController");
    if (!controller || typeof controller.prompt !== "function") {
      return { ok: false, error: "internal", description: "sessionController is unavailable" };
    }
    const clean = String(text || "").trim();
    if (clean === "") return { ok: false, error: "bad_request", description: "text is empty" };
    try {
      await controller.prompt({
        sessionId: String(sessionId),
        content: [{ type: "text", text: clean }],
        requestId: randomUUID(),
        mode: "queue"
      }, AbortSignal.timeout(REQUEST_TIMEOUT_MS * 2));
      recordTranscript(sessionId, "", "user", clean);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: "internal", description: networkError(error) };
    }
  }

  async function loadAppHtml() {
    if (appHtmlCache !== null) return appHtmlCache;
    appHtmlCache = await readFile(new URL("./app.html", import.meta.url), "utf8");
    return appHtmlCache;
  }

  async function setMenuButton(button) {
    const params = { menu_button: JSON.stringify(button) };
    const chat = String(state.settings.chatId || "");
    if (/^\d+$/.test(chat)) params.chat_id = chat;
    return botCall("setChatMenuButton", params);
  }

  /** Keep the bot's menu button in step with the Mini App settings. */
  async function syncMiniAppMenu() {
    const settings = state.settings;
    if (!settings.miniApp || !settings.miniAppUrl || !settings.token) {
      if (miniMenuReady !== "") {
        miniMenuReady = "";
        await setMenuButton({ type: "default" });
      }
      return;
    }
    const base = String(settings.miniAppUrl).trim().replace(/\/+$/, "");
    const url = `${base}/api/telegram-notify/app`;
    if (miniMenuReady === url) return;
    const result = await setMenuButton({ type: "web_app", text: "DSH чаты", web_app: { url } });
    if (result.ok) miniMenuReady = url;
    else log("warn", "could not set the Mini App menu button: %s", result.description || "unknown error");
  }

  // ───────────────────── auto tunnel (cloudflared) ───────────────────────
  // The loopback listener serves ONLY the Mini App routes: the tunnel never
  // exposes the rest of the DSH web surface.
  let tunnelServer = null;
  let tunnelPort = 0;

  const tunnel = createTunnelManager({
    log: (level, message, ...rest) => log(level, `tunnel: ${message}`, ...rest),
    onUrl: (url) => {
      if (state.settings.miniAppUrl === url) return;
      state.settings.miniAppUrl = url;
      void persist();
      void syncMiniAppMenu();
    }
  });

  function findOnPath(names) {
    const entries = String(process.env.PATH || "").split(process.platform === "win32" ? ";" : ":");
    for (const entry of entries) {
      if (entry.trim() === "") continue;
      for (const name of names) {
        const full = join(entry, name);
        try { if (existsSync(full)) return full; } catch {}
      }
    }
    return "";
  }

  /** The configured binary, the pinned dev binary, or cloudflared from PATH. */
  function resolveCloudflaredPath() {
    const configured = String(state.settings.cloudflaredPath || "").trim();
    if (configured !== "") return configured;
    const root = fileURLToPath(new URL("..", import.meta.url));
    for (const candidate of CLOUDFLARED_CANDIDATES) {
      if (candidate === "cloudflared") {
        const found = findOnPath(["cloudflared.exe", "cloudflared"]);
        if (found !== "") return found;
        continue;
      }
      const full = join(root, candidate);
      try { if (existsSync(full)) return full; } catch {}
    }
    return "";
  }

  function ensureTunnelServer(port) {
    if (tunnelServer !== null && tunnelPort === port) return Promise.resolve(true);
    if (tunnelServer !== null) {
      try { tunnelServer.close(); } catch {}
      tunnelServer = null;
      tunnelPort = 0;
    }
    return new Promise((resolve) => {
      const server = createServer((request, response) => {
        const url = new URL(request.url || "/", "http://127.0.0.1");
        const route = url.pathname.slice(ROUTE_PREFIX.length) || "/";
        if (route === APP_PATH || route.startsWith(`${APP_PATH}/`)) {
          handleMiniApp(request, response, route, request.method || "GET").catch((error) => {
            log("warn", "tunnel request failed: %s", networkError(error));
            try { response.writeHead(500); response.end("error"); } catch {}
          });
          return;
        }
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("not found");
      });
      server.on("error", (error) => {
        log("warn", "tunnel listener on %s failed: %s", String(port), networkError(error));
        resolve(false);
      });
      server.listen(port, "127.0.0.1", () => {
        tunnelServer = server;
        tunnelPort = port;
        log("info", "tunnel listener on http://127.0.0.1:%s (Mini App routes only)", String(port));
        resolve(true);
      });
    });
  }

  function closeTunnelServer() {
    if (tunnelServer !== null) {
      try { tunnelServer.close(); } catch {}
      tunnelServer = null;
      tunnelPort = 0;
    }
  }

  /** Reconcile the tunnel with the settings: start it, keep it, stop it. */
  async function syncTunnel() {
    const settings = state.settings;
    if (!settings.miniApp || settings.miniAppTunnel !== true) {
      tunnel.stop();
      closeTunnelServer();
      return;
    }
    const binary = resolveCloudflaredPath();
    if (binary === "") {
      log("warn", "auto-tunnel: cloudflared was not found; set its path in the settings or install cloudflared");
      tunnel.stop();
      return;
    }
    const listening = await ensureTunnelServer(TUNNEL_PORT);
    if (!listening) {
      tunnel.stop();
      return;
    }
    tunnel.start(binary, `http://127.0.0.1:${TUNNEL_PORT}`);
  }

  function tunnelState() {
    const snapshot = tunnel.state();
    return {
      enabled: state.settings.miniAppTunnel === true,
      running: snapshot.running,
      url: String(state.settings.miniAppUrl || snapshot.url || ""),
      error: snapshot.error,
      binary: resolveCloudflaredPath()
    };
  }

  /** One Bot API call with the token from the settings. */
  async function botCall(method, params, options = {}) {    const token = typeof state.settings.token === "string" ? state.settings.token.trim() : "";
    if (token === "") return { ok: false, status: 0, description: "bot token is not set", result: null };
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) body.set(key, String(value));
    // Long polling outlives the ordinary request timeout, so the wait is owned
    // by the caller and abortable when the poller is stopped.
    const controller = new AbortController();
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error("request timeout")), Math.max(1, timeoutMs));
    const external = options.signal;
    const onAbort = () => controller.abort(external && external.reason);
    if (external) {
      if (external.aborted) onAbort();
      else if (typeof external.addEventListener === "function") external.addEventListener("abort", onAbort, { once: true });
    }
    try {
      // The token is used verbatim: percent-encoding its colon makes the path
      // unrecognizable to the Bot API.
      const response = await fetch(`${TELEGRAM_API}${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
        signal: controller.signal
      });
      return await readEnvelope(response);
    } catch (error) {
      return { ok: false, status: 0, description: networkError(error), result: null };
    } finally {
      clearTimeout(timer);
      if (external && typeof external.removeEventListener === "function") external.removeEventListener("abort", onAbort);
    }
  }

  /** Upload one file as multipart/form-data to the Bot API. */
  async function botUpload(method, fields, file) {
    const token = typeof state.settings.token === "string" ? state.settings.token.trim() : "";
    if (token === "") return { ok: false, status: 0, description: "bot token is not set", result: null };
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== "") form.set(key, String(value));
    }
    form.set("document", new Blob([file.content], { type: file.type || "text/markdown; charset=utf-8" }), file.name);
    try {
      const response = await fetch(`${TELEGRAM_API}${token}/${method}`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 2)
      });
      return await readEnvelope(response);
    } catch (error) {
      return { ok: false, status: 0, description: networkError(error), result: null };
    }
  }

  /**
   * Send a document to the chat. A very long agent answer is delivered as a
   * markdown file so no text is lost to the per-message cap.
   */
  async function deliverDocument(document, options = {}) {
    await ready();
    const settings = state.settings;
    const caption = clip(document.caption || document.name, 900);
    if (!settings.enabled) {
      return recordResult({ at: Date.now(), ok: false, status: 0, description: "disabled", via: settings.mode, text: caption });
    }
    if (settings.mode !== "direct") {
      return recordResult({ at: Date.now(), ok: false, status: 0, description: "documents need direct mode", via: settings.mode, text: caption });
    }
    const targetChatId = String(options.chatId || settings.chatId || settings.forumChatId || "");
    if (targetChatId === "") {
      return recordResult({ at: Date.now(), ok: false, status: 0, description: "chat id is not set", via: "direct", text: caption });
    }
    const envelope = await botUpload("sendDocument", {
      chat_id: targetChatId,
      message_thread_id: options.threadId,
      caption
    }, {
      name: document.name,
      content: String(document.content || ""),
      type: "text/markdown; charset=utf-8"
    });
    const summary = {
      ok: envelope.ok,
      status: envelope.status,
      description: envelope.description,
      via: "direct"
    };
    return recordResult({ at: Date.now(), ...summary, text: caption });
  }

  /** Deliver one message through the configured channel. */
  async function deliver(text, options = {}) {
    await ready();
    const settings = state.settings;
    if (!settings.enabled) {
      return recordResult({ at: Date.now(), ok: false, status: 0, description: "disabled", via: settings.mode, text: clip(text, 120) });
    }
    const result = await sendOnce(settings, text, options);
    const messageId = result.ok && result.result && Number.isFinite(Number(result.result.message_id))
      ? Number(result.result.message_id)
      : null;
    if (options.binding && messageId !== null) rememberBinding(options.binding, messageId, options.chatId, options.threadId);
    const { result: raw, ...summary } = result;
    void raw;
    return recordResult({ at: Date.now(), ...summary, text: clip(options.plainText || text, 120) });
  }

  // Serial queue with a minimum spacing: order matches the event order and a
  // burst cannot race the Bot API's per-chat limits.
  const queue = [];
  let pumping = false;
  function enqueue(message) {
    const item = typeof message === "string" ? { text: message } : message;
    queue.push(item);
    if (queue.length > 50) queue.splice(0, queue.length - 50);
    void pump();
  }
  async function pump() {
    if (pumping || queue.length === 0) return;
    pumping = true;
    const item = queue.shift();
    let result = null;
    try {
      if (item.document) {
        result = await deliverDocument(item.document, { chatId: item.chatId, threadId: item.threadId });
      } else {
        result = await deliver(item.text, {
          replyMarkup: item.replyMarkup,
          binding: item.binding,
          chatId: item.chatId,
          threadId: item.threadId,
          html: item.html === true,
          plainText: item.plainText
        });
      }
    } catch (error) {
      log("warn", "delivery failed: %s", networkError(error));
    }
    // The notification never made it out, so nobody can answer it from
    // Telegram: release the waiting question instead of holding it forever.
    if (item.binding && (!result || result.ok !== true)) abandonPendingAnswer(item.binding.keys);
    const wait = Math.max(0, Number(state.settings.minIntervalMs || 0));
    setTimeout(() => { pumping = false; void pump(); }, wait);
  }

  // ───────────────────── reply bindings and two-way mode ─────────────────
  // Every outgoing notification that can be answered carries a binding:
  // binding.id names the answer buttons, messageId routes Telegram replies to
  // the session, and the dedupe keys let the waterfall and the session log
  // views of one request share a single binding.
  const bindingByKey = new Map(); // dedupe key -> binding id
  const pendingAnswers = new Map(); // dedupe key -> { resolve, reject, ... }
  let bindingSeq = 0;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

  function getService(name) {
    try { return typeof ctx.get === "function" ? (ctx.get(name) ?? null) : null; } catch { return null; }
  }

  /** Direct mode is the only one that can see Telegram updates. */
  function interactiveReady() {
    const settings = state.settings;
    return !!(settings.enabled && settings.interactive && settings.mode === "direct" && settings.token
      && (settings.chatId || settings.forumChatId));
  }

  /** Forum supergroup mode: every DSH session gets its own topic. */
  function forumEnabled() {
    const settings = state.settings;
    return !!(settings.enabled && settings.mode === "direct" && settings.token && settings.forumTopics === true && String(settings.forumChatId || "") !== "");
  }

  function isForumChat(chatId) {
    const value = String(chatId);
    return String(state.settings.forumChatId || "") !== "" && value === String(state.settings.forumChatId);
  }

  function newBindingId() {
    bindingSeq += 1;
    return `${Date.now().toString(36)}${bindingSeq.toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(-10);
  }

  function questionKey(sessionId, questionId) {
    return `sess:${sessionId}:q:${questionId}`;
  }

  function pruneBindings() {
    const now = Date.now();
    const kept = [];
    for (const binding of state.interactive.bindings) {
      if (!binding || typeof binding !== "object") continue;
      if (now - Number(binding.createdAt || 0) > BINDING_TTL_MS) continue;
      kept.push(binding);
    }
    state.interactive.bindings = kept.slice(-BINDING_LIMIT);
    for (const [key, id] of bindingByKey) {
      if (!state.interactive.bindings.some((binding) => binding.id === id)) bindingByKey.delete(key);
    }
  }

  function rememberBinding(binding, messageId, chatId, threadId) {
    binding.messageId = messageId;
    binding.chatId = String(chatId || binding.chatId || state.settings.chatId || "");
    if (threadId !== undefined && threadId !== null) binding.threadId = Number(threadId);
    binding.createdAt = binding.createdAt || Date.now();
    state.interactive.bindings.push(binding);
    for (const key of binding.keys || []) bindingByKey.set(key, binding.id);
    pruneBindings();
    void persist();
  }

  function findBindingById(id) {
    return state.interactive.bindings.find((binding) => binding && binding.id === id) || null;
  }

  function findBindingByMessage(messageId) {
    return state.interactive.bindings.find((binding) => binding && Number(binding.messageId) === Number(messageId)) || null;
  }

  /** Attach fresh request data to an already-sent notification. */
  function mergeBindingInfo(key, info) {
    const id = bindingByKey.get(key);
    if (!id) return;
    const binding = findBindingById(id);
    if (!binding) return;
    if (info.callId && !binding.callId) binding.callId = info.callId;
    if (info.questionId && !binding.questionId) binding.questionId = info.questionId;
    if (Array.isArray(info.options) && info.options.length > 0) {
      const before = Array.isArray(binding.options) ? binding.options.length : 0;
      binding.options = info.options;
      // The log path may have described the question before the waterfall
      // delivered the options; add the keyboard to the message that is out.
      if (before === 0 && binding.messageId && interactiveReady()) {
        void botCall("editMessageReplyMarkup", {
          chat_id: binding.chatId || state.settings.forumChatId || state.settings.chatId,
          message_id: binding.messageId,
          reply_markup: JSON.stringify(keyboardFor(binding))
        });
      }
    }
    for (const extra of info.keys || []) {
      if (typeof extra !== "string" || extra === "") continue;
      bindingByKey.set(extra, binding.id);
      if (!binding.keys.includes(extra)) binding.keys.push(extra);
    }
    void persist();
  }

  function keyboardFor(binding) {
    const rows = (binding.options || []).map((option, index) => [{
      text: clip(option.label, 40) || String(index + 1),
      callback_data: `${CALLBACK_PREFIX}:${binding.id}:${index}`
    }]);
    return { inline_keyboard: rows };
  }

  function answerForOption(binding, label) {
    if (!binding.questionId) return null;
    return { answers: [{ id: binding.questionId, selected: [label] }] };
  }

  function answerForText(binding, text) {
    if (!binding.questionId) return null;
    return { answers: [{ id: binding.questionId, selected: [], custom: text }] };
  }

  /**
   * Register the resolver a foreground question wait is racing against. The
   * waterfall listener owns this entry; the Telegram handler settles it.
   */
  function registerPendingAnswer(keys, sessionId, questionId) {
    const clean = (keys || []).filter((key) => typeof key === "string" && key !== "");
    for (const key of clean) {
      const existing = pendingAnswers.get(key);
      if (existing) return existing;
    }
    const entry = { keys: clean, sessionId, questionId, settled: false };
    entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    // The UI answerer may win the race; a dropped promise must stay quiet.
    entry.promise.catch(() => {});
    entry.drop = () => {
      entry.settled = true;
      for (const key of entry.keys) if (pendingAnswers.get(key) === entry) pendingAnswers.delete(key);
    };
    for (const key of clean) pendingAnswers.set(key, entry);
    return entry;
  }

  function findPendingAnswer(keys) {
    for (const key of keys || []) {
      const entry = pendingAnswers.get(key);
      if (entry && !entry.settled) return entry;
    }
    return null;
  }

  function settlePendingAnswer(keys, answer) {
    const entry = findPendingAnswer(keys);
    if (!entry) return false;
    entry.drop();
    entry.resolve(answer);
    return true;
  }

  function abandonPendingAnswer(keys) {
    const entry = findPendingAnswer(keys);
    if (entry) entry.drop();
  }

  /**
   * Answer a question the tool already gave up waiting for. DSH exposes
   * `userQuestions.answer` for exactly those continued questions; a live root
   * Agent for the session is required.
   */
  async function answerContinued(binding, answer) {
    if (!binding.callId) return false;
    const service = getService("userQuestions");
    if (!service || typeof service.answer !== "function") return false;
    const agent = await liveAgent(binding.sessionId);
    if (!agent) return false;
    try {
      return service.answer(agent, binding.callId, answer) === true;
    } catch (error) {
      log("warn", "user question answer failed: %s", networkError(error));
      return false;
    }
  }

  /** The live root Agent for a session, resuming a cold one when needed. */
  async function liveAgent(sessionId) {
    const agents = getService("agents");
    if (agents && typeof agents.get === "function") {
      const agent = agents.get(sessionId);
      if (agent) return agent;
    }
    const controller = getService("sessionController");
    if (controller && typeof controller.resolveAgent === "function") {
      try {
        const found = await controller.resolveAgent(sessionId);
        if (found && !("error" in found) && found.agent) return found.agent;
      } catch (error) {
        log("warn", "session resolve failed: %s", networkError(error));
      }
    }
    return null;
  }

  // ───────────────────────── forum topics ───────────────────────────────
  // In a forum supergroup every DSH session owns one topic: notifications for
  // that session go to its topic and plain messages in the topic continue the
  // same session, so several agents never interleave in one feed.
  const topicBeingCreated = new Map(); // sessionId -> Promise<topic|null>
  const TOPIC_NAME_LIMIT = 120;

  function findTopicBySession(sessionId) {
    const chatId = String(state.settings.forumChatId || "");
    return state.interactive.topics.find((topic) => topic.sessionId === sessionId && String(topic.chatId) === chatId) || null;
  }

  function findTopicByThread(chatId, threadId) {
    return state.interactive.topics.find((topic) => Number(topic.threadId) === Number(threadId) && String(topic.chatId) === String(chatId)) || null;
  }

  function pruneTopics() {
    state.interactive.topics = state.interactive.topics.slice(-TOPIC_LIMIT);
  }

  /** Create or reuse the forum topic that belongs to one DSH session. */
  function ensureSessionTopic(sessionId, sessionTitle) {
    if (!forumEnabled() || !sessionId || sessionId === "?") return Promise.resolve(null);
    const existing = findTopicBySession(sessionId);
    if (existing) return Promise.resolve(existing);
    const pending = topicBeingCreated.get(sessionId);
    if (pending) return pending;
    const label = clip(`${sessionTitle || "DSH"} · ${String(sessionId).replace(/^session-/, "").slice(0, 8)}`, TOPIC_NAME_LIMIT) || `DSH ${String(sessionId).replace(/^session-/, "").slice(0, 8)}`;
    const creation = botCall("createForumTopic", {
      chat_id: state.settings.forumChatId,
      name: label
    }).then((envelope) => {
      const threadId = envelope.ok && envelope.result && Number.isFinite(Number(envelope.result.message_thread_id))
        ? Number(envelope.result.message_thread_id)
        : null;
      if (threadId === null) {
        log("warn", "forum topic was not created: %s", envelope.description || "unknown error");
        return null;
      }
      const topic = { sessionId, chatId: String(state.settings.forumChatId), threadId, title: label, createdAt: Date.now() };
      state.interactive.topics.push(topic);
      pruneTopics();
      void persist();
      log("info", "forum topic %s created for session=%s", String(threadId), sessionId);
      return topic;
    }).catch((error) => {
      log("warn", "forum topic creation failed: %s", networkError(error));
      return null;
    }).finally(() => { topicBeingCreated.delete(sessionId); });
    topicBeingCreated.set(sessionId, creation);
    return creation;
  }

  /**
   * Route one notification into its session topic, or the plain chat. A failed
   * topic creation (bot is not a group admin, topics are off) falls back to the
   * plain target instead of going silent.
   */
  async function enqueueForSession(sessionId, sessionTitle, message) {
    if (!forumEnabled()) {
      enqueue(message);
      return;
    }
    const topic = await ensureSessionTopic(sessionId, sessionTitle);
    if (topic === null) {
      enqueue(message);
      return;
    }
    if (message.binding) message.binding.threadId = topic.threadId;
    enqueue({ ...message, chatId: topic.chatId, threadId: topic.threadId });
  }

  /** Any still-open question wait that belongs to this session. */
  function findPendingBySession(sessionId) {
    for (const entry of pendingAnswers.values()) {
      if (entry && entry.sessionId === sessionId && !entry.settled) return entry;
    }
    return null;
  }

  /** Close the newest unanswered question binding of a session. */
  async function markAnsweredForSession(sessionId) {
    const binding = [...state.interactive.bindings].reverse()
      .find((item) => item && item.sessionId === sessionId && item.kind === "question" && !item.answeredAt);
    if (binding) await markAnswered(binding);
  }

  // ───────────────────────── Telegram polling ───────────────────────────
  let pollToken = 0;
  let pollRunning = false;
  let pollAbortController = null;
  let updateLock = Promise.resolve();

  /** Serialize getUpdates: Telegram refuses two long polls on one bot. */
  function withUpdateLock(run) {
    const next = updateLock.then(run, run);
    updateLock = next.then(() => undefined, () => undefined);
    return next;
  }

  function advanceOffset(value) {
    const next = Number(value);
    if (!Number.isFinite(next)) return;
    if (next > state.interactive.offset) {
      state.interactive.offset = next;
      void persist();
    }
  }

  async function handleUpdate(update) {
    if (!update || typeof update !== "object") return;
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) await handleIncomingMessage(update.message);
  }

  function chatIdOf(message) {
    return message && message.chat && message.chat.id !== undefined ? String(message.chat.id) : "";
  }

  function isAllowedChat(chatId) {
    const value = String(chatId);
    const settings = state.settings;
    return (String(settings.chatId || "") !== "" && value === String(settings.chatId))
      || (String(settings.forumChatId || "") !== "" && value === String(settings.forumChatId));
  }

  function editAnswered(binding) {
    if (!binding.messageId) return Promise.resolve();
    return botCall("editMessageReplyMarkup", {
      chat_id: binding.chatId || state.settings.forumChatId || state.settings.chatId,
      message_id: binding.messageId,
      reply_markup: JSON.stringify({ inline_keyboard: [] })
    });
  }

  async function markAnswered(binding) {
    binding.answeredAt = Date.now();
    await persist();
    await editAnswered(binding);
  }

  async function handleCallbackQuery(query) {
    const id = query && query.id;
    const chatId = chatIdOf(query && query.message);
    const data = typeof (query && query.data) === "string" ? query.data : "";
    const answerCallback = (text) => botCall("answerCallbackQuery", text ? { callback_query_id: id, text } : { callback_query_id: id });
    if (!isAllowedChat(chatId)) {
      await answerCallback("Этот чат не настроен в DSH.");
      return;
    }
    const parts = data.split(":");
    const binding = parts.length === 3 && parts[0] === CALLBACK_PREFIX ? findBindingById(parts[1]) : null;
    const index = parts.length === 3 ? Number(parts[2]) : -1;
    if (!binding || binding.kind !== "question" || !Array.isArray(binding.options) || !binding.options[index]) {
      await answerCallback("Кнопка устарела — ответь в DSH.");
      return;
    }
    if (binding.answeredAt) {
      await answerCallback("На этот вопрос уже ответили.");
      return;
    }
    const option = binding.options[index];
    const answer = answerForOption(binding, option.label);
    if (!answer) {
      await answerCallback("Не удалось собрать ответ — ответь в DSH.");
      return;
    }
    const settled = settlePendingAnswer(binding.keys, answer) || await answerContinued(binding, answer);
    if (!settled) {
      log("warn", "question button had no waiting answer (binding=%s callId=%s pending=%s)", binding.id, binding.callId || "?", String(pendingAnswers.size));
      await answerCallback("Вопрос уже неактуален — ответь в DSH.");
      return;
    }
    await answerCallback(`Выбрано: ${clip(option.label, 60)}`);
    await markAnswered(binding);
    log("info", "question answered from Telegram (button) session=%s", binding.sessionId);
  }

  async function handleIncomingMessage(message) {
    if (!message || !message.chat) return;
    const chatId = chatIdOf(message);
    if (!isAllowedChat(chatId)) return;
    if (message.from && message.from.is_bot === true) return;
    const text = typeof message.text === "string" ? message.text.trim() : "";
    const threadId = Number.isFinite(Number(message.message_thread_id)) ? Number(message.message_thread_id) : null;
    const topic = threadId !== null && isForumChat(chatId) ? findTopicByThread(chatId, threadId) : null;
    const target = topic ? { chatId, threadId } : {};
    const replyTo = message.reply_to_message && Number.isFinite(Number(message.reply_to_message.message_id))
      ? Number(message.reply_to_message.message_id)
      : null;
    if (text === "" && replyTo === null) {
      enqueue({ text: "Пришли текстовое сообщение.", ...target });
      return;
    }
    if (text === "/start" || text === "/help") {
      enqueue({ text: helpText(), ...target });
      return;
    }
    // A forum topic is one agent's chat: a plain message there belongs to that
    // session, so no reply is needed to continue the conversation.
    if (topic !== null && replyTo === null && text !== "") {
      await handleTopicMessage(topic, text, chatId, threadId);
      return;
    }
    if (replyTo === null) {
      enqueue({ text: "Чтобы ответить агенту, сделай реплай на сообщение с уведомлением. /help — как это работает.", ...target });
      return;
    }
    const binding = findBindingByMessage(replyTo);
    if (!binding) {
      enqueue({ text: "Не нашёл, на какое уведомление этот реплай. Ответь реплаем на сообщение бота.", ...target });
      return;
    }
    if (text === "") {
      enqueue({ text: "Нужен текст ответа.", chatId: binding.chatId, threadId: binding.threadId });
      return;
    }
    if (binding.answeredAt) {
      enqueue({ text: "На этот запрос уже ответили.", chatId: binding.chatId, threadId: binding.threadId });
      return;
    }
    const bindingTarget = { chatId: binding.chatId, threadId: binding.threadId };
    if (binding.kind === "question") {
      const answer = answerForText(binding, text);
      if (!answer) {
        enqueue({ text: "Не удалось собрать ответ — ответь в DSH.", ...bindingTarget });
        return;
      }
      const settled = settlePendingAnswer(binding.keys, answer) || await answerContinued(binding, answer);
      if (!settled) {
        log("warn", "question reply had no waiting answer (binding=%s callId=%s pending=%s)", binding.id, binding.callId || "?", String(pendingAnswers.size));
        enqueue({ text: "⚠️ Вопрос уже неактуален — ответь в DSH.", ...bindingTarget });
        return;
      }
      enqueue({ text: `✅ Ответ отправлен модели: ${clip(text, 100)}`, ...bindingTarget });
      await markAnswered(binding);
      log("info", "question answered from Telegram (reply) session=%s", binding.sessionId);
      return;
    }
    if (binding.kind === "done") {
      await continueSession(binding, text);
      return;
    }
    enqueue({ text: "На это уведомление отвечать не нужно — открой DSH.", ...bindingTarget });
  }

  /** A plain message inside a session's forum topic continues that session. */
  async function handleTopicMessage(topic, text, chatId, threadId) {
    const pending = findPendingBySession(topic.sessionId);
    if (pending) {
      const answer = { answers: [{ id: pending.questionId, selected: [], custom: text }] };
      if (settlePendingAnswer(pending.keys, answer)) {
        enqueue({ text: `✅ Ответ отправлен модели: ${clip(text, 100)}`, chatId, threadId });
        await markAnsweredForSession(topic.sessionId);
        log("info", "question answered from forum topic session=%s", topic.sessionId);
        return;
      }
    }
    const synthetic = { id: newBindingId(), kind: "done", sessionId: topic.sessionId, sessionTitle: topic.title, chatId, threadId };
    await continueSession(synthetic, text);
  }

  /** A reply to a completion message starts the next turn of that session. */
  async function continueSession(binding, text) {
    const controller = getService("sessionController");
    const target = { chatId: binding.chatId, threadId: binding.threadId };
    if (!controller || typeof controller.prompt !== "function") {
      enqueue({ text: "⚠️ Продолжение из Telegram недоступно: host не отдал sessionController.", ...target });
      return;
    }
    try {
      await controller.prompt({
        sessionId: binding.sessionId,
        content: [{ type: "text", text }],
        requestId: randomUUID(),
        // DSH spells the delivery mode "queue" (next turn) or "steer" (into the
        // running step); a reply to a finished turn starts the next one.
        mode: "queue"
      }, AbortSignal.timeout(REQUEST_TIMEOUT_MS * 2));
      const where = binding.sessionTitle ? ` «${clip(binding.sessionTitle, 60)}»` : "";
      enqueue({ text: `✅ Отправлено агенту${where}.`, ...target });
      log("info", "session continued from Telegram session=%s", binding.sessionId);
    } catch (error) {
      enqueue({ text: `⚠️ Не удалось отправить: ${clip(networkError(error), 160)}`, ...target });
    }
  }

  function helpText() {
    return [
      "DSH · Telegram-бот",
      "Присылаю события DeepSeek Harness: запрос разрешения, вопрос модели, подтверждение плана, завершение хода.",
      "",
      "• Вопрос — нажми кнопку с вариантом или ответь на сообщение реплаем: твой текст уйдёт как свой вариант.",
      "• Завершённый ход — ответь реплаем или просто напиши в топик агента: текст уйдёт в ту же беседу DSH.",
      "• В форум-группе у каждой беседы свой топик: пиши в него, чтобы продолжить именно этого агента.",
      "• Остальные уведомления просто зовут в приложение.",
      "",
      "Настройка: DSH → Настройки → Telegram-уведомления."
    ].join("\n");
  }

  /** One getUpdates call; safe to call from the loop and from the route. */
  async function pollOnce(options = {}) {
    await ready();
    if (!interactiveReady()) return { ok: false, skipped: true, description: "interactive mode is not configured" };
    const timeoutSec = Math.max(0, Math.min(POLL_TIMEOUT_SEC, Number(options.timeout !== undefined ? options.timeout : 0) || 0));
    return withUpdateLock(async () => {
      if (!interactiveReady()) return { ok: false, skipped: true, description: "interactive mode is not configured" };
      const controller = new AbortController();
      pollAbortController = controller;
      try {
        const envelope = await botCall("getUpdates", {
          offset: state.interactive.offset,
          timeout: timeoutSec,
          allowed_updates: JSON.stringify(["message", "callback_query"])
        }, { timeoutMs: (timeoutSec + 10) * 1000, signal: controller.signal });
        if (!envelope.ok) {
          state.interactive.lastPollError = clip(envelope.description || "getUpdates failed", 200);
          await persist();
          return { ok: false, description: envelope.description, status: envelope.status };
        }
        let handled = 0;
        for (const update of Array.isArray(envelope.result) ? envelope.result : []) {
          const updateId = Number(update && update.update_id);
          if (Number.isFinite(updateId)) advanceOffset(updateId + 1);
          try {
            await handleUpdate(update);
            handled += 1;
          } catch (error) {
            log("warn", "update handling failed: %s", networkError(error));
          }
        }
        // A successful poll proves the channel is alive even when it carried no
        // updates; clear a stale error from a previous attempt.
        state.interactive.lastPollAt = Date.now();
        if (handled > 0) state.interactive.lastUpdateAt = Date.now();
        if (state.interactive.lastPollError !== "" || handled > 0) {
          state.interactive.lastPollError = "";
          await persist();
        }
        return { ok: true, updates: handled };
      } finally {
        if (pollAbortController === controller) pollAbortController = null;
      }
    });
  }

  async function pollLoop(token) {
    while (token === pollToken && interactiveReady()) {
      const result = await pollOnce({ timeout: POLL_TIMEOUT_SEC });
      if (token !== pollToken) break;
      if (!result.ok && !result.skipped) await sleep(POLL_RETRY_MS);
    }
  }

  function stopPolling() {
    pollToken += 1;
    if (pollAbortController) {
      try { pollAbortController.abort(new Error("polling stopped")); } catch {}
      pollAbortController = null;
    }
    pollRunning = false;
  }

  function startPolling() {
    if (pollRunning) return;
    const token = ++pollToken;
    pollRunning = true;
    void pollLoop(token).finally(() => {
      if (token === pollToken) pollRunning = false;
    });
  }

  function syncPolling() {
    if (interactiveReady()) startPolling();
    else stopPolling();
  }

  /** Detect the chat id without racing the long poll. */
  async function discoverChat() {
    return withUpdateLock(async () => {
      const envelope = await botCall("getUpdates", {
        offset: state.interactive.offset,
        timeout: 0,
        allowed_updates: JSON.stringify(["message", "callback_query"])
      });
      if (!envelope.ok || !Array.isArray(envelope.result)) {
        state.interactive.lastPollError = clip(envelope.description || "getUpdates failed", 200);
        await persist();
        return { ok: false, description: envelope.description };
      }
      let chat = null;
      for (const update of envelope.result) {
        const updateId = Number(update && update.update_id);
        if (Number.isFinite(updateId)) advanceOffset(updateId + 1);
        const message = update.message || update.edited_message || update.channel_post;
        if (message && message.chat && message.chat.id !== undefined) chat = message.chat;
      }
      await persist();
      return { ok: true, chat };
    });
  }

  // ──────────────────────────── message copy ─────────────────────────────
  function kindWord(kind) {
    if (kind === "approval") return "нужно разрешение";
    if (kind === "plan-review") return "нужно подтвердить план";
    if (kind === "question") return "модель задала вопрос";
    return "нужен твой ответ";
  }

  function optionLines(options) {
    return options.map((option, index) => `${index + 1}. ${clip(option.label, 80)}`).join("\n");
  }

  function composeAttention(kind, sessionLabel, detail, info) {
    let head = `DSH · ⏳ ${kindWord(kind)}`;
    if (sessionLabel) head += ` · ${sessionLabel}`;
    if (state.settings.includeDetail && detail) head += `\n${detail}`;
    const interactive = interactiveReady() && info;
    if (interactive && Array.isArray(info.options) && info.options.length > 0) {
      head += `\n\nВарианты:\n${optionLines(info.options)}`;
      head += "\n\nНажми кнопку или ответь реплаем — свой вариант уйдёт модели.";
    } else if (interactive) {
      head += "\n\nОтветь реплаем на это сообщение — текст уйдёт модели.";
    } else {
      head += "\nОткрой приложение DSH и ответь.";
    }
    return head;
  }

  /**
   * Split one long text into Telegram-sized messages. Telegram rejects a text
   * above 4096 characters, so the preview breaks at paragraph, line or word
   * boundaries and the last allowed part is truncated with a note.
   */
  function splitTelegramText(text) {
    const source = String(text || "").replace(/\r\n/g, "\n").trim();
    if (source === "") return { parts: [], truncated: false };
    const parts = [];
    let rest = source;
    let truncated = false;
    while (rest !== "") {
      if (rest.length <= TELEGRAM_TEXT_LIMIT) {
        parts.push(rest);
        break;
      }
      if (parts.length >= DONE_MAX_PARTS - 1) {
        parts.push(`${rest.slice(0, TELEGRAM_TEXT_LIMIT - 60).trimEnd()}\n\n… (текст обрезан, полный ответ — в DSH)`);
        truncated = true;
        break;
      }
      const window = rest.slice(0, TELEGRAM_TEXT_LIMIT);
      let cut = window.lastIndexOf("\n\n");
      if (cut < TELEGRAM_TEXT_LIMIT / 2) cut = window.lastIndexOf("\n");
      if (cut < TELEGRAM_TEXT_LIMIT / 2) cut = window.lastIndexOf(" ");
      if (cut < TELEGRAM_TEXT_LIMIT / 2) cut = TELEGRAM_TEXT_LIMIT;
      parts.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).trimStart();
    }
    return { parts: parts.filter((part) => part !== ""), truncated };
  }

  /**
   * The completion message, optionally followed by what the agent answered.
   * Parts are `{ text, plainText, html }`: formatted body parts carry Telegram
   * HTML plus a plain rendering used when Telegram rejects the entities.
   */
  function composeDoneParts(sessionLabel, sessionId, bodyText) {
    let header = "DSH · ✅ ход завершён";
    if (sessionLabel) header += ` · ${sessionLabel}`;
    if (sessionId && sessionId !== "?") header += `\nid: ${sessionId}`;
    const hint = interactiveReady() ? "Ответь реплаем на это сообщение, чтобы продолжить беседу." : "";
    const showBody = state.settings.includeDoneText !== false;
    const body = showBody ? String(bodyText || "").trim() : "";
    const plainOnly = () => {
      const text = hint ? `${header}\n${hint}` : header;
      return { parts: [{ text, plainText: text, html: false }], truncated: false, fullBody: "" };
    };
    if (body === "") return plainOnly();
    const formatted = state.settings.formatMarkdown !== false;
    if (!formatted) {
      const split = splitTelegramText(body);
      if (split.parts.length === 0) return plainOnly();
      const total = split.parts.length;
      const parts = split.parts.map((chunk, index) => {
        let text = index === 0 ? `${header}\n\nЧто сделано:\n${chunk}` : `…продолжение ${index + 1}/${total}\n\n${chunk}`;
        if (index === split.parts.length - 1 && hint) text += `\n\n${hint}`;
        return { text, plainText: text, html: false };
      });
      return { parts, truncated: split.truncated, fullBody: body };
    }
    const packed = chunkMarkdownForTelegram(body);
    if (packed.parts.length === 0) return plainOnly();
    const total = packed.parts.length;
    const parts = packed.parts.map((chunk, index) => {
      let text = index === 0
        ? `${escapeHtml(header)}\n\n<b>Что сделано:</b>\n${chunk}`
        : `<i>…продолжение ${index + 1}/${total}</i>\n\n${chunk}`;
      if (index === packed.parts.length - 1 && hint) text += `\n\n${escapeHtml(hint)}`;
      return { text, plainText: stripHtml(text), html: true };
    });
    return { parts, truncated: packed.truncated, fullBody: body };
  }

  /**
   * Name of the conversation as the user sees it. The title is a log-backed
   * fold (`ctx.sessionTitle.get`), not a header field, so it is read through that
   * service; the header stays as a fallback for hosts that store it there.
   */
  function titleOf(session) {
    try {
      if (titleService === undefined) {
        titleService = typeof ctx.get === "function" ? (ctx.get("sessionTitle") ?? null) : null;
      }
      const snapshot = titleService && typeof titleService.get === "function" ? titleService.get(session) : null;
      const folded = snapshot && typeof snapshot.title === "string" ? clip(snapshot.title, 80) : "";
      if (folded !== "") return folded;
    } catch {}
    const header = session && typeof session === "object" ? session.header : null;
    if (!header || typeof header !== "object") return "";
    const title = header.title || header.displayTitle || header.name;
    return typeof title === "string" ? clip(title, 80) : "";
  }

  // ────────────────────────────── triggers ───────────────────────────────
  const firedAt = new Map(); // `${sessionId}:${kind}:${id}` -> timestamp
  const lastDoneAt = new Map(); // sessionId -> timestamp of the last completion
  const lastAttentionAt = new Map(); // sessionId -> timestamp
  /** Last non-empty assistant text per session, for the completion preview. */
  const lastAssistantText = new Map();

  function bindingFromAttention(kind, sessionId, sessionLabel, clean, info) {
    if (!info || !interactiveReady()) return null;
    return {
      id: newBindingId(),
      kind,
      sessionId: sessionId || "?",
      sessionTitle: sessionLabel || "",
      callId: info.callId || "",
      questionId: info.questionId || "",
      options: Array.isArray(info.options) ? info.options : [],
      keys: clean.slice(),
      createdAt: Date.now()
    };
  }

  /** Dedupe keys as the notification layer stores them (kind-prefixed). */
  function attentionKeys(kind, keys) {
    return (Array.isArray(keys) ? keys : [keys])
      .filter((value) => typeof value === "string" && value !== "")
      .map((value) => `${kind}|${value}`);
  }

  /**
   * One user prompt is visible twice — as a scoped waterfall request and as a
   * line in the session log — so callers pass every identifier that names that
   * request (its tool `callId`, its question id scoped to the session, its
   * approval id). Seeing any one of them again collapses the second report; two
   * different questions carry different keys and both go out. With no key at all
   * the report falls back to a short per-session window.
   */
  function attention(sessionId, sessionLabel, kind, detail, keys, info) {
    if (!state.settings.onAttention) return null;
    const now = Date.now();
    const clean = attentionKeys(kind, keys);
    for (const key of clean) {
      const previous = firedAt.get(key);
      if (previous !== undefined && now - previous < ATTENTION_WINDOW_MS) {
        // The message is already out; if the other trigger knows how to answer
        // it, attach that knowledge to the binding instead of sending again.
        if (info) mergeBindingInfo(key, { ...info, keys: clean });
        return null;
      }
    }
    if (clean.length === 0) {
      const key = `${kind}|session:${sessionId || "?"}`;
      const previous = firedAt.get(key);
      if (previous !== undefined && now - previous < DEDUPE_MS) return null;
      firedAt.set(key, now);
    } else {
      for (const key of clean) firedAt.set(key, now);
    }
    while (firedAt.size > 200) firedAt.delete(firedAt.keys().next().value);
    state.stats.attention += 1;
    state.stats.lastEventAt = now;
    void persist();
    lastAttentionAt.set(sessionId || "?", now);
    const binding = bindingFromAttention(kind, sessionId, sessionLabel, clean, info);
    void enqueueForSession(sessionId, sessionLabel, {
      text: composeAttention(kind, sessionLabel, detail, binding ? info : null),
      replyMarkup: binding && binding.options.length > 0 && binding.options.length <= MAX_ANSWER_BUTTONS ? keyboardFor(binding) : undefined,
      binding
    });
    if (binding) for (const key of clean) bindingByKey.set(key, binding.id);
    log("info", "attention %s session=%s", kind, sessionId || "?");
    return binding;
  }

  /**
   * Race the browser answerer against the Telegram answer. Whatever the human
   * touches first wins; a missing browser answerer keeps the wait alive so a
   * Telegram answer is still possible with the page closed.
   */
  function raceQuestion(pending, downstream, request) {
    const signal = request && request.signal;
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const onAbort = () => {
        pending.drop();
        finish(reject, signal.reason !== undefined ? signal.reason : new Error("question aborted"));
      };
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
        settle(value);
      };
      // The bot may be unreachable or the user may never answer: stop waiting
      // instead of holding the agent's tool call open forever.
      const timeoutMs = Math.max(0, Number(state.settings.answerTimeoutMs || 0));
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pending.drop();
          finish(reject, new Error("telegram answer timed out"));
        }, timeoutMs);
      }
      if (signal && signal.aborted === true) {
        onAbort();
        return;
      }
      if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true });
      pending.promise.then((answer) => finish(resolve, answer), (error) => finish(reject, error));
      if (downstream !== undefined && downstream !== null) {
        Promise.resolve(downstream).then(
          (answer) => {
            pending.drop();
            finish(resolve, answer);
          },
          (error) => {
            const code = error && typeof error === "object" ? error.code : undefined;
            // No browser answerer: the Telegram user is the only one who can
            // answer, so keep waiting instead of failing the call.
            if (code === "NO_PROVIDER") return;
            pending.drop();
            finish(reject, error);
          }
        );
      }
    });
  }

  /** One identifier of a request, or an empty string when it carries none. */
  function keyOf(prefix, value) {
    if (value === undefined || value === null || String(value) === "") return "";
    return `${prefix}:${String(value)}`;
  }

  function sessionIdOf(session) {
    return session && session.id !== undefined ? String(session.id) : "?";
  }

  /** One completion per session inside the collapse window. */
  function doneOnce(sessionId) {
    const now = Date.now();
    const previous = lastDoneAt.get(sessionId);
    if (previous !== undefined && now - previous < DEDUPE_MS) return false;
    lastDoneAt.set(sessionId, now);
    if (lastDoneAt.size > 200) lastDoneAt.delete(lastDoneAt.keys().next().value);
    return true;
  }

  /** Subagent child sessions describe a step of another conversation's turn. */
  function isChildSession(session) {
    const header = session && session.header ? session.header : null;
    return !!(header && header.parentSession !== undefined && header.parentSession !== null);
  }

  function parseToolArguments(raw) {
    if (typeof raw !== "string" || raw.trim() === "") return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  /** Answer options the model offered, in display order. */
  function optionsOf(question) {
    if (!question || !Array.isArray(question.options)) return [];
    return question.options
      .filter((option) => option && typeof option.label === "string" && option.label.trim() !== "")
      .map((option) => ({
        label: String(option.label),
        description: typeof option.description === "string" ? option.description : ""
      }));
  }

  /**
   * Run the downstream chain first, then notify. The notification must never
   * delay or replace the prompt the user is waiting for: a throw from next() is
   * rethrown only after the message is queued.
   */
  function waterfallListener(notify) {
    return (request, next) => {
      let outcome;
      let failure;
      try { outcome = typeof next === "function" ? next() : undefined; } catch (error) { failure = error; }
      try { notify(request); } catch (error) {
        log("warn", "notification failed: %s", networkError(error));
      }
      if (failure !== undefined) throw failure;
      return outcome;
    };
  }

  /**
   * The approval request. Registered `global` because the service dispatches it
   * through a scope filter (`scopeTarget(agent, agent)`): a plain listener on the
   * root context is admitted only while it carries no scope tag, which is not
   * something this plugin can rely on.
   */
  ctx.on("approval/request", waterfallListener((request) => {
    const agent = request && request.agent ? request.agent : null;
    const sessionId = agent && agent.session ? String(agent.session.id) : "?";
    const sessionLabel = titleOf(agent ? agent.session : null);
    const display = request && request.displayReason && typeof request.displayReason === "object" ? (request.displayReason.ru || request.displayReason.en) : "";
    const detail = clip(display || (request && request.reason) || (request && request.toolName) || "", DETAIL_LIMIT);
    const tool = request && request.toolName ? String(request.toolName) : "";
    const text = tool && detail && !detail.includes(tool) ? `${tool} · ${detail}` : detail || tool;
    attention(sessionId, sessionLabel, "approval", text, [keyOf("call", request && request.callId)]);
  }), { global: true });

  /**
   * The question waterfall covers ask_user_question and plan review alike. A
   * single question is answerable from Telegram: this listener registers a
   * pending resolver, sends the notification with answer buttons, and races the
   * browser answerer against the Telegram answer. Plan reviews and question
   * batches keep the notify-only path.
   */
  ctx.on("user-questions/request", (request, next) => {
    const agent = request && request.agent ? request.agent : null;
    const session = agent && agent.session ? agent.session : null;
    const sessionId = session ? String(session.id) : "?";
    const sessionLabel = titleOf(session);
    const questions = request && Array.isArray(request.questions) ? request.questions : [];
    const first = questions[0] || {};
    const intent = first.intent && typeof first.intent === "object" ? first.intent.kind : "";
    const kind = intent === "plan-review" ? "plan-review" : "question";
    const detail = clip(first.question || first.header || first.detail || "", DETAIL_LIMIT);
    const wait = request && request.wait && typeof request.wait === "object" ? request.wait : {};
    const callId = typeof wait.callId === "string" && wait.callId !== "" ? wait.callId : "";
    const keys = [keyOf("call", callId), keyOf(`sess:${sessionId}:q`, first.id)];
    const answerable = kind === "question" && questions.length === 1
      && first.id !== undefined && first.id !== null
      && state.settings.onAttention === true;
    const pending = answerable && interactiveReady()
      ? registerPendingAnswer(attentionKeys(kind, keys), sessionId, String(first.id))
      : null;
    const info = answerable
      ? { callId, questionId: first.id, options: optionsOf(first) }
      : null;
    let downstream;
    let failure;
    try { downstream = typeof next === "function" ? next() : undefined; } catch (error) { failure = error; }
    let notified = null;
    try {
      notified = attention(sessionId, sessionLabel, kind, detail, keys, info);
    } catch (error) {
      log("warn", "notification failed: %s", networkError(error));
    }
    if (failure !== undefined) throw failure;
    if (!pending) return downstream;
    // Only race when a message really exists to answer: a muted or failed
    // notification must fall back to the browser path instead of hanging.
    const attached = notified !== null || attentionKeys(kind, keys).some((key) => bindingByKey.has(key));
    if (!attached) {
      pending.drop();
      return downstream;
    }
    return raceQuestion(pending, downstream, request);
  }, { global: true, prepend: true });

  /**
   * The session log is the second, scope-independent view of the same prompts:
   * `approval/asked` and the `tool/call` of `ask_user_question` /
   * `exit_plan_mode`. A completion notification already proved this stream
   * reaches the plugin, so these listeners are the reliable trigger; the ids
   * they carry collapse with the waterfall sighting of the same request.
   */
  ctx.on("session/event", (session, event) => {
    try {
      if (!event || typeof event.type !== "string") return;
      const data = event.data && typeof event.data === "object" ? event.data : {};

      // The last model answer of the turn is what the user wants to see in
      // Telegram: remember it and attach it to the completion message.
      if (event.type === "assistant/message") {
        const message = data.message && typeof data.message === "object" ? data.message : null;
        if (message && Array.isArray(message.content)) {
          const text = message.content
            .filter((block) => block && block.type === "text" && typeof block.text === "string")
            .map((block) => block.text)
            .join("\n")
            .trim();
          if (text !== "") {
            const sessionId = sessionIdOf(session);
            if (lastAssistantText.size >= ASSISTANT_TEXT_SESSIONS) lastAssistantText.delete(lastAssistantText.keys().next().value);
            lastAssistantText.set(sessionId, text.length > ASSISTANT_TEXT_LIMIT ? `${text.slice(0, ASSISTANT_TEXT_LIMIT)}…` : text);
            recordTranscript(sessionId, titleOf(session), "assistant", text);
          }
        }
        return;
      }
      // A new human prompt starts a new turn; the previous answer is spent.
      if (event.type === "user/message") {
        const sessionId = sessionIdOf(session);
        lastAssistantText.delete(sessionId);
        const message = data && typeof data === "object" ? data : null;
        const content = message && Array.isArray(message.content) ? message.content : [];
        const text = content
          .filter((block) => block && block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("\n")
          .trim();
        if (text !== "") recordTranscript(sessionId, titleOf(session), "user", text);
        return;
      }

      if (event.type === "approval/asked") {
        if (isChildSession(session)) return;
        const detail = [data.toolName, data.reason].filter((value) => typeof value === "string" && value !== "").join(" · ");
        attention(sessionIdOf(session), titleOf(session), "approval", clip(detail, DETAIL_LIMIT), [keyOf("call", data.callId), keyOf("appr", data.id)]);
        return;
      }

      if (event.type === "tool/call") {
        const name = typeof data.name === "string" ? data.name : "";
        if (name !== "ask_user_question" && name !== "exit_plan_mode") return;
        if (isChildSession(session)) return;
        const args = parseToolArguments(data.arguments);
        if (name === "ask_user_question") {
          const questions = args && Array.isArray(args.questions) ? args.questions : [];
          const first = questions[0] || null;
          const detail = first && typeof first === "object" ? (first.question || first.header || "") : "";
          const info = first && questions.length === 1 && first.id !== undefined && first.id !== null
            ? { callId: data.callId, questionId: first.id, options: optionsOf(first) }
            : null;
          attention(sessionIdOf(session), titleOf(session), "question", clip(detail, DETAIL_LIMIT), [
            keyOf("call", data.callId),
            keyOf(`sess:${sessionIdOf(session)}:q`, first && first.id)
          ], info);
          return;
        }
        const detail = args && (args.plan || args.summary || args.title) ? String(args.plan || args.summary || args.title) : "";
        attention(sessionIdOf(session), titleOf(session), "plan-review", clip(detail, DETAIL_LIMIT), [keyOf("call", data.callId)]);
        return;
      }

      if (event.type !== "turn/end") return;
      const reason = data.reason;
      const kind = typeof reason === "string" ? reason : reason && reason.kind;
      if (kind !== "completed") return;
      if (isChildSession(session)) return;
      if (!state.settings.onDone) return;
      const sessionId = sessionIdOf(session);
      // A turn that stopped for an answer is a wait, not a completion.
      const waited = lastAttentionAt.get(sessionId);
      if (waited !== undefined && Date.now() - waited < DONE_SUPPRESS_MS) return;
      if (!doneOnce(sessionId)) return;
      state.stats.done += 1;
      state.stats.lastEventAt = Date.now();
      void persist();
      const sessionLabel = titleOf(session);
      // A completion message is the anchor for "reply to continue": store the
      // session so a Telegram reply knows where it belongs. A long agent answer
      // is split into several messages, each one still answerable.
      const composed = composeDoneParts(sessionLabel, sessionId, lastAssistantText.get(sessionId));
      lastAssistantText.delete(sessionId);
      for (const part of composed.parts) {
        const binding = interactiveReady()
          ? { id: newBindingId(), kind: "done", sessionId, sessionTitle: sessionLabel, keys: [], createdAt: Date.now() }
          : null;
        void enqueueForSession(sessionId, sessionLabel, {
          text: part.text,
          plainText: part.plainText,
          html: part.html,
          binding
        });
      }
      // The chat preview is capped on purpose; when the answer did not fit,
      // attach the complete markdown as a file instead of losing the rest.
      if (composed.truncated && composed.fullBody !== "" && state.settings.mode === "direct") {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const suffix = String(sessionId === "?" ? "session" : sessionId).slice(-8);
        void enqueueForSession(sessionId, sessionLabel, {
          document: {
            name: `dsh-answer-${suffix}-${stamp}.md`,
            content: composed.fullBody,
            caption: "Полный ответ агента (текст не обрезан)"
          }
        });
      }
      log("info", "done session=%s parts=%s truncated=%s", sessionId, String(composed.parts.length), String(composed.truncated));
    } catch (error) {
      log("warn", "session event handling failed: %s", networkError(error));
    }
  });

  // ───────────────────────────── HTTP surface ────────────────────────────
  function readBody(request) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      request.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      request.on("error", reject);
    });
  }

  /** Fallback trust check used when the connection service is unavailable. */
  function localOnlyRejection(request) {
    const address = request.socket && request.socket.remoteAddress;
    const local = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
    if (!local) return 403;
    const site = request.headers["sec-fetch-site"];
    if (typeof site === "string" && site !== "same-origin" && site !== "none") return 403;
    return undefined;
  }

  function trustRejection(request) {
    let connection = null;
    try { connection = typeof ctx.get === "function" ? ctx.get("connection") : null; } catch { connection = null; }
    if (connection && typeof connection.requestRejection === "function") {
      try { return connection.requestRejection(request); } catch { return undefined; }
    }
    return localOnlyRejection(request);
  }

  function sendJson(response, status, value) {
    const body = JSON.stringify(value);
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(body)
    });
    response.end(body);
  }

  /** Loopback-only check used by the health endpoint, which has no browser. */
  function isLoopback(request) {
    const address = request.socket && request.socket.remoteAddress;
    return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  }

  /** Polling state without secrets, shared by status and health. */
  function interactiveState() {
    return {
      enabled: state.settings.interactive === true,
      available: interactiveReady(),
      polling: pollRunning,
      bindings: state.interactive.bindings.length,
      pending: pendingAnswers.size,
      forum: {
        enabled: forumEnabled(),
        chatId: String(state.settings.forumChatId || ""),
        topics: state.interactive.topics.length,
        recent: state.interactive.topics.slice(-5).map((topic) => ({ threadId: topic.threadId, title: topic.title }))
      },
      lastUpdateAt: state.interactive.lastUpdateAt,
      lastPollAt: state.interactive.lastPollAt,
      lastPollError: state.interactive.lastPollError
    };
  }

  /**
   * Telegram group ids are easy to paste in the wrong shape (positive, basic
   * group, supergroup), so try every plausible form until getChat answers.
   */
  function forumChatCandidates(raw) {
    const value = String(raw || "").trim();
    if (value === "") return [];
    const out = [];
    const add = (candidate) => {
      if (candidate !== "" && !out.includes(candidate)) out.push(candidate);
    };
    add(value);
    const digits = value.replace(/^-/, "");
    if (/^\d+$/.test(digits)) {
      add(`-${digits}`);
      add(`-100${digits}`);
      if (digits.startsWith("100")) add(`-${digits}`);
    }
    return out;
  }

  /** Resolve the forum group and the bot's rights in it. */
  async function checkForumGroup(raw) {
    const me = await botCall("getMe", {});
    const botId = me.ok && me.result && me.result.id !== undefined ? me.result.id : null;
    let lastError = "";
    for (const candidate of forumChatCandidates(raw)) {
      const chat = await botCall("getChat", { chat_id: candidate });
      if (!chat.ok || !chat.result) {
        lastError = chat.description || "getChat failed";
        continue;
      }
      const info = chat.result;
      if (info.type !== "group" && info.type !== "supergroup") {
        lastError = "this chat is not a group";
        continue;
      }
      let status = "";
      let canManageTopics = false;
      if (botId !== null) {
        const member = await botCall("getChatMember", { chat_id: candidate, user_id: botId });
        if (member.ok && member.result) {
          status = typeof member.result.status === "string" ? member.result.status : "";
          canManageTopics = member.result.can_manage_topics === true;
        }
      }
      return {
        ok: true,
        chatId: String(info.id),
        title: typeof info.title === "string" ? info.title : "",
        type: info.type,
        isForum: info.is_forum === true,
        botStatus: status,
        botAdmin: status === "administrator" || status === "creator",
        canManageTopics,
        description: info.is_forum === true ? "forum group" : "Topics are disabled in this group"
      };
    }
    return { ok: false, description: lastError || "group not found" };
  }

  /**
   * The Mini App is public (opened by the Telegram client over HTTPS), so it
   * does NOT use the browser peer trust check: every API call instead proves
   * the Telegram user through the signed initData.
   */
  async function handleMiniApp(request, response, route, method) {
    await ready();
    if (state.settings.miniApp !== true) {
      sendJson(response, 404, { ok: false, error: "disabled", description: "Mini App is disabled in the plugin settings" });
      return;
    }
    if (route === APP_PATH && (method === "GET" || method === "HEAD")) {
      try {
        const html = await loadAppHtml();
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(html)
        });
        response.end(method === "HEAD" ? "" : html);
      } catch (error) {
        log("warn", "could not serve the Mini App: %s", networkError(error));
        sendJson(response, 500, { ok: false, error: "internal", description: "app.html is missing" });
      }
      return;
    }
    if (!route.startsWith(`${APP_PATH}/api/`) || method !== "POST") {
      sendJson(response, 404, { ok: false, error: "not_found" });
      return;
    }
    let body = {};
    try { body = JSON.parse((await readBody(request)) || "{}"); } catch { body = {}; }
    const action = route.slice(`${APP_PATH}/api/`.length);
    const remoteIp = request.socket && request.socket.remoteAddress ? String(request.socket.remoteAddress) : "";
    if (action === "login") {
      const attempt = miniAppLogin(body, remoteIp);
      sendJson(response, attempt.status, attempt.payload);
      return;
    }
    const auth = miniAppAuth(body);
    if (auth === null) {
      const passwordConfigured = String(state.settings.miniAppPassword || "") !== "";
      sendJson(response, 401, {
        ok: false,
        error: passwordConfigured ? "login_required" : "unauthorized",
        description: passwordConfigured ? "log in with the plugin password" : "invalid Telegram initData"
      });
      return;
    }
    const user = auth.user;
    try {
      if (action === "state") {
        sendJson(response, 200, {
          ok: true,
          user: { id: user.id, firstName: user.first_name || user.username || "" },
          sessions: miniAppSessionList()
        });
        return;
      }
      if (action === "messages") {
        const found = miniAppMessages(body.sessionId);
        if (found === null) {
          sendJson(response, 200, { ok: false, error: "not_found", description: "session not found" });
          return;
        }
        sendJson(response, 200, { ok: true, session: found.session, messages: found.messages });
        return;
      }
      if (action === "send") {
        const result = await miniAppSend(body.sessionId, body.text);
        sendJson(response, result.ok ? 200 : 400, result);
        return;
      }
      sendJson(response, 404, { ok: false, error: "not_found" });
    } catch (error) {
      log("warn", "Mini App %s failed: %s", action, networkError(error));
      sendJson(response, 500, { ok: false, error: "internal", description: networkError(error) });
    }
  }

  async function handler(request, response) {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const route = url.pathname.slice(ROUTE_PREFIX.length) || "/";
    const method = request.method || "GET";

    // Deliberately ahead of the browser trust check: the health endpoint exists
    // so the plugin can be diagnosed from the machine itself, without page
    // credentials. It is refused for anything that is not loopback and it never
    // returns the token, the chat id or message text.
    if (route === "/health" && (method === "GET" || method === "HEAD")) {
      if (!isLoopback(request)) {
        sendJson(response, 403, { error: "loopback_only" });
        return;
      }
      await ready();
      sendJson(response, 200, {
        ok: true,
        version: VERSION,
        plugin: name,
        statePath: statePath(),
        settings: {
          enabled: state.settings.enabled,
          mode: state.settings.mode,
          hasToken: state.settings.token !== "",
          hasChatId: state.settings.chatId !== "",
          hasForumChatId: String(state.settings.forumChatId || "") !== "",
          forumTopics: state.settings.forumTopics === true,
          hasRelaySecret: state.settings.relaySecret !== "",
          onAttention: state.settings.onAttention,
          onDone: state.settings.onDone,
          includeDetail: state.settings.includeDetail,
          includeDoneText: state.settings.includeDoneText,
          formatMarkdown: state.settings.formatMarkdown,
          interactive: state.settings.interactive,
          miniApp: state.settings.miniApp === true,
          miniAppUrlSet: String(state.settings.miniAppUrl || "") !== "",
          miniAppUsers: miniAppAllowedUsers().length,
          miniAppLoginSet: String(state.settings.miniAppLogin || "") !== "",
          miniAppPasswordSet: String(state.settings.miniAppPassword || "") !== "",
          miniAppTunnel: state.settings.miniAppTunnel === true,
          cloudflaredPathSet: String(state.settings.cloudflaredPath || "") !== ""
        },
        interactive: interactiveState(),
        tunnel: tunnelState(),
        stats: state.stats,
        clientSeenAt: state.clientSeenAt,
        lastResult: state.lastResult === null ? null : {
          at: state.lastResult.at,
          ok: state.lastResult.ok,
          status: state.lastResult.status,
          description: state.lastResult.description,
          via: state.lastResult.via
        }
      });
      return;
    }

    // The Mini App page is public: its API is protected by signed initData, not
    // by the browser peer credentials.
    if (route === APP_PATH || route.startsWith(`${APP_PATH}/`)) {
      await handleMiniApp(request, response, route, method);
      return;
    }

    const rejection = trustRejection(request);
    if (rejection !== undefined) {
      sendJson(response, rejection, { error: "forbidden" });
      return;
    }
    if (method === "OPTIONS") {
      response.writeHead(204, { allow: "GET, POST, OPTIONS" });
      response.end();
      return;
    }
    await ready();
    try {
      if (route === "/status" && method === "GET") {
        sendJson(response, 200, { version: VERSION, settings: publicSettings(state.settings), interactive: interactiveState(), tunnel: tunnelState(), lastResult: state.lastResult, clientSeenAt: state.clientSeenAt, statePath: statePath() });
        return;
      }
      if (route === "/config" && method === "GET") {
        sendJson(response, 200, { version: VERSION, settings: publicSettings(state.settings), interactive: interactiveState(), tunnel: tunnelState(), lastResult: state.lastResult, clientSeenAt: state.clientSeenAt, statePath: statePath() });
        return;
      }
      if (route === "/ping" && method === "POST") {
        // The settings page announces itself: the resulting timestamp in
        // config.json is the only proof, readable without browser credentials,
        // that the browser half rendered and reached the host.
        state.clientSeenAt = Date.now();
        await persist();
        log("info", "settings page reached the host");
        sendJson(response, 200, { ok: true, version: VERSION, clientSeenAt: state.clientSeenAt });
        return;
      }
      if (route === "/config" && method === "POST") {
        const body = JSON.parse((await readBody(request)) || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(response, 400, { error: "bad_request" });
          return;
        }
        if (body.clearToken === true) state.settings.token = "";
        if (body.clearRelaySecret === true) state.settings.relaySecret = "";
        if (body.clearMiniAppPassword === true) state.settings.miniAppPassword = "";
        for (const key of Object.keys(DEFAULTS)) {
          if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
          if ((key === "token" || key === "relaySecret" || key === "miniAppPassword") && (typeof body[key] !== "string" || body[key] === "")) continue;
          const value = body[key];
          if (typeof DEFAULTS[key] === "boolean") state.settings[key] = value === true;
          else if (typeof DEFAULTS[key] === "number") state.settings[key] = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : DEFAULTS[key];
          else if (typeof value === "string") state.settings[key] = value;
        }
        delete state.settings.clearToken;
        delete state.settings.clearMiniAppPassword;
        await persist();
        // A token, chat or mode change restarts the poller against the new
        // settings; toggling interactive off stops it and aborts the long poll.
        stopPolling();
        syncPolling();
        void syncMiniAppMenu();
        void syncTunnel();
        sendJson(response, 200, { ok: true, settings: publicSettings(state.settings), interactive: interactiveState(), tunnel: tunnelState(), lastResult: state.lastResult });
        return;
      }
      if (route === "/test" && method === "POST") {
        const result = await deliver(`DSH · 🔔 тестовое уведомление из плагина dsh-tg-bot\n${new Date().toLocaleString("ru-RU")}`);
        await persist();
        sendJson(response, 200, { ok: result.ok === true, lastResult: result });
        return;
      }
      if (route === "/check" && method === "POST") {
        const envelope = await botCall("getMe", {});
        const lastResult = recordResult({
          at: Date.now(),
          ok: envelope.ok,
          status: envelope.status,
          description: envelope.ok && envelope.result && envelope.result.username ? `@${envelope.result.username}` : envelope.description,
          via: "direct",
          text: ""
        });
        const username = envelope.ok && envelope.result ? envelope.result.username : null;
        sendJson(response, 200, { ok: envelope.ok, username, description: envelope.description, lastResult });
        return;
      }
      if (route === "/forum/check" && method === "POST") {
        let body = {};
        try { body = JSON.parse((await readBody(request)) || "{}"); } catch { body = {}; }
        const raw = body && typeof body.chatId === "string" && body.chatId.trim() !== ""
          ? body.chatId.trim()
          : String(state.settings.forumChatId || "");
        const checked = await checkForumGroup(raw);
        if (checked.ok) {
          state.settings.forumChatId = checked.chatId;
          state.settings.forumTopics = true;
          await persist();
          stopPolling();
          syncPolling();
        }
        sendJson(response, 200, checked);
        return;
      }
      if (route === "/chat-id" && method === "POST") {
        // The poller owns getUpdates, so pause it before reading the backlog.
        stopPolling();
        const found = await discoverChat();
        if (!found.ok) {
          sendJson(response, 200, { ok: false, description: found.description });
          return;
        }
        const chat = found.chat;
        if (!chat) {
          sendJson(response, 200, { ok: false, description: "no updates yet" });
          return;
        }
        // A forum supergroup is the "one agent = one topic" target; anything
        // else is the plain notification chat.
        const isForum = (chat.type === "supergroup" || chat.type === "group") && chat.is_forum === true;
        const chatIdValue = String(chat.id);
        if (isForum) state.settings.forumChatId = chatIdValue;
        else state.settings.chatId = chatIdValue;
        await persist();
        syncPolling();
        sendJson(response, 200, {
          ok: true,
          chatId: chatIdValue,
          forum: isForum,
          title: chat.title || chat.username || chat.first_name || "",
          settings: publicSettings(state.settings)
        });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      log("warn", "route %s failed: %s", route, networkError(error));
      sendJson(response, 500, { error: "internal_error", description: networkError(error) });
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: ROUTE_PREFIX, handler }), "dsh-tg-bot: /api/telegram-notify");
  // The long poll must not outlive the plugin entry.
  ctx.effect(() => () => stopPolling(), "dsh-tg-bot: telegram polling");
  // The auto-tunnel and its loopback listener die with the plugin.
  ctx.effect(() => () => {
    tunnel.stop();
    closeTunnelServer();
  }, "dsh-tg-bot: mini app tunnel");

  // Fire-and-forget hydration so the first event can already use the token.
  void ready().then(() => {
    log("info", "active v%s (enabled=%s, mode=%s, token=%s, interactive=%s)", VERSION, String(state.settings.enabled), state.settings.mode, state.settings.token ? "set" : "missing", String(state.settings.interactive));
    syncPolling();
  });

  return {
    /** Test seam: the state object the routes and triggers share. */
    state,
    deliver,
    ready,
    /** Test seam: one getUpdates round without the background loop. */
    pollOnce,
    /** Test seam: reconcile the poller with the current settings. */
    syncPolling,
    /** Test seam: stop the background poller. */
    stopPolling
  };
}
