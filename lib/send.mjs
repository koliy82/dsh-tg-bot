// One-shot diagnostic sender. Uses the same delivery code as the plugin, so a
// successful run here is the same path the notifications take.
//
//   node lib/send.mjs "текст сообщения"
//
// Settings come from <DSH_HOME>/telegram-notify/config.json; environment
// variables win over the file, which makes the tool usable before the GUI ever
// renders:
//   DSH_TELEGRAM_BOT_TOKEN, DSH_TELEGRAM_CHAT_ID, DSH_TELEGRAM_MODE,
//   DSH_TELEGRAM_RELAY_URL, DSH_TELEGRAM_RELAY_SECRET
import { envOverrides, readSettingsFile, sendOnce } from "./index.js";

const text = process.argv.slice(2).join(" ").trim() || `DSH · проверка канала из командной строки (${new Date().toLocaleString("ru-RU")})`;
const settings = { ...(await readSettingsFile()), ...envOverrides() };

const shown = { ...settings };
if (shown.token) shown.token = `${shown.token.slice(0, 6)}…`;
if (shown.relaySecret) shown.relaySecret = "set";
console.log(`settings: ${JSON.stringify(shown)}`);
if (settings.mode === "direct" && (!settings.token || !settings.chatId)) {
  console.error("нужны токен бота и chat id: впиши их в настройках плагина или задай DSH_TELEGRAM_BOT_TOKEN и DSH_TELEGRAM_CHAT_ID");
  process.exitCode = 2;
} else {
  const started = Date.now();
  const result = await sendOnce(settings, text);
  console.log(`result  : ${JSON.stringify(result)} (${Date.now() - started} ms)`);
  console.log(result.ok ? "PASS: сообщение принято Telegram" : "FAIL: Telegram не принял сообщение");
  process.exitCode = result.ok ? 0 : 1;
}
