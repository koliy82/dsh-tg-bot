// End-to-end check of the relay channel using the plugin's own installed code:
// settings -> host half -> NanoPi CGI -> Telegram. The bot token is deliberately
// invalid, so Telegram's 401 proves the whole path is alive.
//   node test/relay-e2e.mjs <relay-secret>
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const secret = process.argv[2];
if (!secret) {
  console.error("usage: node test/relay-e2e.mjs <relay-secret>");
  process.exit(2);
}
const home = mkdtempSync(join(tmpdir(), "tg-relay-e2e-"));
process.env.DSH_HOME = home;

const routes = [];
const ctx = {
  logger: { info: () => {}, warn: () => {} },
  on: () => () => {},
  effect: (fn) => fn(),
  get: () => null,
  webServer: { register: (route) => { routes.push(route); return () => {}; } }
};

const here = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const module_ = await import(pathToFileURL(join(here, "..", "lib", "index.js")).href);
module_.apply(ctx);
const route = routes[0];

function fakeRequest(body) {
  const request = new EventEmitter();
  request.method = "POST";
  request.url = "/api/telegram-notify/config";
  request.headers = { host: "127.0.0.1:19387" };
  request.socket = { remoteAddress: "127.0.0.1" };
  request.destroy = () => {};
  setTimeout(() => {
    if (body !== undefined) request.emit("data", Buffer.from(body, "utf8"));
    request.emit("end");
  }, 5);
  return request;
}
async function post(url, body) {
  const response = { status: 0, payload: "", writeHead(status) { this.status = status; }, end(text) { this.payload = text ?? ""; } };
  const request = fakeRequest(JSON.stringify(body));
  request.url = url;
  await route.handler(request, response);
  return { status: response.status, json: JSON.parse(response.payload || "{}") };
}

const configured = await post("/api/telegram-notify/config", {
  mode: "relay",
  relayUrl: "http://192.168.2.1/cgi-bin/tgnotify",
  relaySecret: secret,
  relayCredentials: true,
  token: "0:invalid",
  chatId: "0",
  minIntervalMs: 0
});
console.log("config ->", configured.status, JSON.stringify(configured.json.settings?.mode), "relaySecret set:", configured.json.settings?.hasRelaySecret);

const started = Date.now();
const tested = await post("/api/telegram-notify/test", {});
console.log(`relay  -> http ${tested.status} in ${Date.now() - started} ms`);
console.log("result ->", JSON.stringify(tested.json.lastResult));
const description = tested.json.lastResult?.description ?? "";
const relayOk = tested.json.lastResult?.via === "relay" && typeof description === "string" && description.includes("Unauthorized");
console.log(relayOk ? "PASS: the relay reached Telegram and returned its answer" : "FAIL: unexpected relay result");

// The same check through the direct channel: the host process talks to the Bot
// API itself, so a 401 proves that leg independently of the router.
await post("/api/telegram-notify/config", { mode: "direct" });
const directStarted = Date.now();
const direct = await post("/api/telegram-notify/test", {});
console.log(`direct -> http ${direct.status} in ${Date.now() - directStarted} ms`);
console.log("result ->", JSON.stringify(direct.json.lastResult));
const directDescription = direct.json.lastResult?.description ?? "";
const directOk = direct.json.lastResult?.via === "direct" && typeof directDescription === "string" && directDescription.includes("Unauthorized");
console.log(directOk ? "PASS: the direct channel reached Telegram" : "FAIL: unexpected direct result");

rmSync(home, { recursive: true, force: true });
process.exitCode = relayOk && directOk ? 0 : 1;
