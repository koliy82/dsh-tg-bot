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
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Plugin identity for cordis.yml rows. */
export const name = "dsh-tg-bot";

/**
 * The settings route is registered on the Web server. `connection` is looked up
 * lazily inside the handler: a missing service would otherwise keep this entry
 * pending forever, and the notifier itself does not depend on it.
 */
export const inject = ["webServer"];

const VERSION = "0.1.0";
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
  onAttention: true,
  onDone: true,
  // Background subagent child sessions are steps of another conversation.
  ignoreSubagent: true,
  includeDetail: true,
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
      stats: normaliseStats(parsed && parsed.stats)
    };
  } catch {
    return { settings: normaliseSettings(null), lastResult: null, clientSeenAt: 0, stats: emptyStats() };
  }
}

async function saveState(state) {
  const file = statePath();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, settings: state.settings, lastResult: state.lastResult, clientSeenAt: state.clientSeenAt, stats: state.stats }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  try { await chmod(file, 0o600); } catch {}
}

/** Public view of the settings: secrets never leave the host. */
function publicSettings(settings) {
  const copy = { ...settings };
  copy.hasToken = typeof settings.token === "string" && settings.token !== "";
  copy.hasRelaySecret = typeof settings.relaySecret === "string" && settings.relaySecret !== "";
  copy.token = "";
  copy.relaySecret = "";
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
export async function sendOnce(settings, text) {
  const first = await attemptDelivery(settings, text);
  if (first.ok || first.status !== 429 || first.retryAfter <= 0) return first;
  const waitMs = Math.min(Math.max(1, first.retryAfter), 15) * 1000;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  const second = await attemptDelivery(settings, text);
  return { ...second, retriedAfter429: true, firstDescription: first.description };
}

/** One delivery attempt through the configured channel. */
async function attemptDelivery(settings, text) {
  if (settings.mode === "relay") {
    const url = String(settings.relayUrl || "");
    if (url === "") return { ok: false, status: 0, description: "relay url is not set", via: "relay" };
    let body = "";
    if (settings.relayCredentials && settings.token) body += `#token ${settings.token}\n`;
    if (settings.relayCredentials && settings.chatId) body += `#chat ${settings.chatId}\n`;
    body += text;
    const separator = url.includes("?") ? "&" : "?";
    try {
      const response = await fetch(`${url}${separator}secret=${encodeURIComponent(settings.relaySecret || "")}`, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      const envelope = await readEnvelope(response);
      return { ok: envelope.ok, status: envelope.status, description: envelope.description, via: "relay", retryAfter: envelope.retryAfter };
    } catch (error) {
      return { ok: false, status: 0, description: networkError(error), via: "relay", retryAfter: 0 };
    }
  }
  if (!settings.chatId) return { ok: false, status: 0, description: "chat id is not set", via: "direct", retryAfter: 0 };
  const token = typeof settings.token === "string" ? settings.token.trim() : "";
  if (token === "") return { ok: false, status: 0, description: "bot token is not set", via: "direct", retryAfter: 0 };
  const body = new URLSearchParams();
  body.set("chat_id", settings.chatId);
  body.set("text", text);
  body.set("disable_web_page_preview", "true");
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
    return { ok: envelope.ok, status: envelope.status, description: envelope.description, via: "direct", retryAfter: envelope.retryAfter };
  } catch (error) {
    return { ok: false, status: 0, description: networkError(error), via: "direct", retryAfter: 0 };
  }
}

export function apply(ctx) {
  const state = { settings: normaliseSettings(null), lastResult: null, clientSeenAt: 0, stats: emptyStats() };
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

  /** One Bot API call with the token from the settings. */
  async function botCall(method, params) {
    const token = typeof state.settings.token === "string" ? state.settings.token.trim() : "";
    if (token === "") return { ok: false, status: 0, description: "bot token is not set", result: null };
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) body.set(key, String(value));
    try {
      // The token is used verbatim: percent-encoding its colon makes the path
      // unrecognizable to the Bot API.
      const response = await fetch(`${TELEGRAM_API}${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      return await readEnvelope(response);
    } catch (error) {
      return { ok: false, status: 0, description: networkError(error), result: null };
    }
  }

  /** Deliver one message through the configured channel. */
  async function deliver(text) {
    await ready();
    const settings = state.settings;
    if (!settings.enabled) {
      return recordResult({ at: Date.now(), ok: false, status: 0, description: "disabled", via: settings.mode, text: clip(text, 120) });
    }
    const result = await sendOnce(settings, text);
    return recordResult({ at: Date.now(), ...result, text: clip(text, 120) });
  }

  // Serial queue with a minimum spacing: order matches the event order and a
  // burst cannot race the Bot API's per-chat limits.
  const queue = [];
  let pumping = false;
  function enqueue(text) {
    queue.push(text);
    if (queue.length > 50) queue.splice(0, queue.length - 50);
    void pump();
  }
  async function pump() {
    if (pumping || queue.length === 0) return;
    pumping = true;
    const text = queue.shift();
    try { await deliver(text); } catch (error) { log("warn", "delivery failed: %s", networkError(error)); }
    const wait = Math.max(0, Number(state.settings.minIntervalMs || 0));
    setTimeout(() => { pumping = false; void pump(); }, wait);
  }

  // ──────────────────────────── message copy ─────────────────────────────
  function kindWord(kind) {
    if (kind === "approval") return "нужно разрешение";
    if (kind === "plan-review") return "нужно подтвердить план";
    if (kind === "question") return "модель задала вопрос";
    return "нужен твой ответ";
  }
  function composeAttention(kind, sessionLabel, detail) {
    let head = `DSH · ⏳ ${kindWord(kind)}`;
    if (sessionLabel) head += ` · ${sessionLabel}`;
    if (state.settings.includeDetail && detail) head += `\n${detail}`;
    head += "\nОткрой приложение DSH и ответь.";
    return head;
  }
  function composeDone(sessionLabel) {
    let head = "DSH · ✅ ход завершён";
    if (sessionLabel) head += ` · ${sessionLabel}`;
    return head;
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

  /**
   * One user prompt is visible twice — as a scoped waterfall request and as a
   * line in the session log — so callers pass every identifier that names that
   * request (its tool `callId`, its question id scoped to the session, its
   * approval id). Seeing any one of them again collapses the second report; two
   * different questions carry different keys and both go out. With no key at all
   * the report falls back to a short per-session window.
   */
  function attention(sessionId, sessionLabel, kind, detail, keys) {
    if (!state.settings.onAttention) return;
    const now = Date.now();
    const clean = (Array.isArray(keys) ? keys : [keys])
      .filter((value) => typeof value === "string" && value !== "")
      .map((value) => `${kind}|${value}`);
    for (const key of clean) {
      const previous = firedAt.get(key);
      if (previous !== undefined && now - previous < ATTENTION_WINDOW_MS) return;
    }
    if (clean.length === 0) {
      const key = `${kind}|session:${sessionId || "?"}`;
      const previous = firedAt.get(key);
      if (previous !== undefined && now - previous < DEDUPE_MS) return;
      firedAt.set(key, now);
    } else {
      for (const key of clean) firedAt.set(key, now);
    }
    while (firedAt.size > 200) firedAt.delete(firedAt.keys().next().value);
    state.stats.attention += 1;
    state.stats.lastEventAt = now;
    void persist();
    lastAttentionAt.set(sessionId || "?", now);
    enqueue(composeAttention(kind, sessionLabel, detail));
    log("info", "attention %s session=%s", kind, sessionId || "?");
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

  /** The question waterfall covers ask_user_question and plan review alike. */
  ctx.on("user-questions/request", waterfallListener((request) => {
    const agent = request && request.agent ? request.agent : null;
    const sessionId = agent && agent.session ? String(agent.session.id) : "?";
    const sessionLabel = titleOf(agent ? agent.session : null);
    const questions = request && Array.isArray(request.questions) ? request.questions : [];
    const first = questions[0] || {};
    const intent = first.intent && typeof first.intent === "object" ? first.intent.kind : "";
    const kind = intent === "plan-review" ? "plan-review" : "question";
    const detail = clip(first.question || first.header || first.detail || "", DETAIL_LIMIT);
    const wait = request && request.wait && typeof request.wait === "object" ? request.wait : {};
    attention(sessionId, sessionLabel, kind, detail, [keyOf("call", wait.callId), keyOf(`sess:${sessionId}:q`, first.id)]);
  }), { global: true });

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
          const first = args && Array.isArray(args.questions) ? args.questions[0] : null;
          const detail = first && typeof first === "object" ? (first.question || first.header || "") : "";
          attention(sessionIdOf(session), titleOf(session), "question", clip(detail, DETAIL_LIMIT), [
            keyOf("call", data.callId),
            keyOf(`sess:${sessionIdOf(session)}:q`, first && first.id)
          ]);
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
      enqueue(composeDone(titleOf(session)));
      log("info", "done session=%s", sessionId);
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
          hasRelaySecret: state.settings.relaySecret !== "",
          onAttention: state.settings.onAttention,
          onDone: state.settings.onDone,
          includeDetail: state.settings.includeDetail
        },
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
        sendJson(response, 200, { version: VERSION, settings: publicSettings(state.settings), lastResult: state.lastResult, clientSeenAt: state.clientSeenAt, statePath: statePath() });
        return;
      }
      if (route === "/config" && method === "GET") {
        sendJson(response, 200, { version: VERSION, settings: publicSettings(state.settings), lastResult: state.lastResult, clientSeenAt: state.clientSeenAt, statePath: statePath() });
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
        for (const key of Object.keys(DEFAULTS)) {
          if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
          if ((key === "token" || key === "relaySecret") && (typeof body[key] !== "string" || body[key] === "")) continue;
          const value = body[key];
          if (typeof DEFAULTS[key] === "boolean") state.settings[key] = value === true;
          else if (typeof DEFAULTS[key] === "number") state.settings[key] = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : DEFAULTS[key];
          else if (typeof value === "string") state.settings[key] = value;
        }
        delete state.settings.clearToken;
        await persist();
        sendJson(response, 200, { ok: true, settings: publicSettings(state.settings), lastResult: state.lastResult });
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
      if (route === "/chat-id" && method === "POST") {
        const envelope = await botCall("getUpdates", {});
        if (!envelope.ok || !Array.isArray(envelope.result)) {
          sendJson(response, 200, { ok: false, description: envelope.description });
          return;
        }
        let chat = null;
        for (let index = envelope.result.length - 1; index >= 0 && chat === null; index -= 1) {
          const update = envelope.result[index] || {};
          const message = update.message || update.edited_message || update.channel_post;
          if (message && message.chat && message.chat.id !== undefined) chat = message.chat;
        }
        if (chat === null) {
          sendJson(response, 200, { ok: false, description: "no updates yet" });
          return;
        }
        state.settings.chatId = String(chat.id);
        await persist();
        sendJson(response, 200, { ok: true, chatId: String(chat.id), title: chat.title || chat.username || chat.first_name || "", settings: publicSettings(state.settings) });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      log("warn", "route %s failed: %s", route, networkError(error));
      sendJson(response, 500, { error: "internal_error", description: networkError(error) });
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: ROUTE_PREFIX, handler }), "dsh-tg-bot: /api/telegram-notify");

  // Fire-and-forget hydration so the first event can already use the token.
  void ready().then(() => {
    log("info", "active v%s (enabled=%s, mode=%s, token=%s)", VERSION, String(state.settings.enabled), state.settings.mode, state.settings.token ? "set" : "missing");
  });

  return {
    /** Test seam: the state object the routes and triggers share. */
    state,
    deliver,
    ready
  };
}
