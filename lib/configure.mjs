// Configuration from the command line — the same settings file the settings page
// writes, so a token can be installed without the GUI.
//
//   node lib/configure.mjs --show
//   node lib/configure.mjs --token 123456:AA… --chat-id 987654321
//   node lib/configure.mjs --mode relay --relay-url http://192.168.2.1/cgi-bin/tgnotify --relay-secret <secret>
//   node lib/configure.mjs --check-bot
//   node lib/configure.mjs --find-chat-id
//
// Values not given on the command line stay as they are; the file keeps its
// lastResult, clientSeenAt and counters.
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const BOOLEAN_KEYS = ["enabled", "relayCredentials", "onAttention", "onDone", "ignoreSubagent", "includeDetail"];
const STRING_KEYS = ["mode", "token", "chatId", "relayUrl", "relaySecret"];
const NUMBER_KEYS = ["minIntervalMs"];

function dshHome() {
  const value = process.env.DSH_HOME;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : join(homedir(), ".dsh");
}
const file = join(dshHome(), "telegram-notify", "config.json");

async function load() {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return {
      version: 1,
      settings: parsed.settings ?? {},
      lastResult: parsed.lastResult ?? null,
      clientSeenAt: parsed.clientSeenAt ?? 0,
      stats: parsed.stats ?? { attention: 0, done: 0, sent: 0, failed: 0, lastEventAt: 0 }
    };
  } catch {
    return { version: 1, settings: {}, lastResult: null, clientSeenAt: 0, stats: { attention: 0, done: 0, sent: 0, failed: 0, lastEventAt: 0 } };
  }
}

async function save(state) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  try { await chmod(file, 0o600); } catch {}
}

const argv = process.argv.slice(2);
function flag(name) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith("--") ? "" : value;
}
const wants = (name) => argv.includes(`--${name}`);

const state = await load();
const patch = {};
for (const key of STRING_KEYS) {
  const value = flag(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
  if (value !== undefined && value !== "") patch[key] = value;
}
for (const key of BOOLEAN_KEYS) {
  const value = flag(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
  if (value !== undefined) patch[key] = value === "true" || value === "1" || value === "on";
}
for (const key of NUMBER_KEYS) {
  const value = flag(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
  if (value !== undefined && Number.isFinite(Number(value))) patch[key] = Number(value);
}

if (Object.keys(patch).length > 0) {
  state.settings = { ...state.settings, ...patch };
  await save(state);
  const shown = Object.keys(patch).map((key) => (key === "token" || key === "relaySecret" ? `${key}=<set>` : `${key}=${patch[key]}`));
  console.log(`saved to ${file}: ${shown.join(", ")}`);
}

const settings = state.settings;
console.log(`mode      : ${settings.mode ?? "direct"}`);
console.log(`token     : ${settings.token ? `${String(settings.token).slice(0, 6)}… (set)` : "(empty)"}`);
console.log(`chat id   : ${settings.chatId || "(empty)"}`);
console.log(`relay     : ${settings.relayUrl ?? "(default)"} secret=${settings.relaySecret ? "set" : "empty"}`);
console.log(`channels  : attention=${settings.onAttention ?? true} done=${settings.onDone ?? true}`);
console.log(`counters  : ${JSON.stringify(state.stats)}`);
console.log(`clientSeen: ${state.clientSeenAt ? new Date(state.clientSeenAt).toLocaleString("ru-RU") : "never"}`);
console.log(`lastResult: ${JSON.stringify(state.lastResult)}`);

if (wants("check-bot") || wants("find-chat-id")) {
  const token = typeof settings.token === "string" ? settings.token.trim() : "";
  if (token === "") {
    console.error("нужен токен: --token <значение> или сохранённый ранее");
    process.exitCode = 2;
  } else {
    const method = wants("check-bot") ? "getMe" : "getUpdates";
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(15000)
    });
    const json = await response.json().catch(() => ({}));
    console.log(`${method}: ${JSON.stringify(json).slice(0, 400)}`);
    if (method === "getUpdates" && json.ok === true && Array.isArray(json.result)) {
      let chat = null;
      for (let index = json.result.length - 1; index >= 0 && chat === null; index -= 1) {
        const update = json.result[index] || {};
        const message = update.message || update.edited_message || update.channel_post;
        if (message && message.chat && message.chat.id !== undefined) chat = message.chat;
      }
      if (chat === null) console.log("обновлений нет: напиши боту /start и повтори");
      else {
        state.settings.chatId = String(chat.id);
        await save(state);
        console.log(`chat id сохранён: ${chat.id}${chat.title ? ` (${chat.title})` : chat.username ? ` (@${chat.username})` : ""}`);
      }
    }
  }
}
