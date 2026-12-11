// Host-half test harness: drives lib/index.js through a fake cordis context,
// a fake HTTP request/response pair and a fake Telegram endpoint, then asserts
// what would have been sent. Run with the bundled Node:
//   node test/host-test.mjs
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createTunnelManager } from "../lib/tunnel.js";

const here = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const home = mkdtempSync(join(tmpdir(), "tg-notify-test-"));
process.env.DSH_HOME = home;

const sent = [];
let telegramReply = { ok: true, status: 200, body: JSON.stringify({ ok: true, result: { message_id: 1 } }) };
/** Updates the fake Bot API returns from the next getUpdates call. */
const updatesQueue = [];
/** Every sent message gets its own id, so reply bindings stay distinct. */
let messageSeq = 0;
/** Forum topics the fake Bot API hands out, one id per createForumTopic. */
let threadSeq = 0;
const answerCalls = [];
const promptCalls = [];
const liveAgents = new Map([
  ["session-log", { id: "session-log", session: { id: "session-log" } }],
  ["session-opt", { id: "session-opt", session: { id: "session-opt" } }]
]);
/** Groups the fake getChat knows, keyed by their canonical Telegram ids. */
const knownChats = new Map([
  ["-1005852647651", { id: -1005852647651, type: "supergroup", is_forum: true, title: "DSH agents" }]
]);
let answerResult = true;
let promptResult = { accepted: true };
/** When set, the next HTML sendMessage is rejected as unparsable. */
let failHtmlOnce = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = String(url);
  const body = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
  sent.push({ url: target, method: init?.method ?? "GET", body });
  if (target.includes("api.telegram.org")) {
    if (target.endsWith("/getMe")) return new Response(JSON.stringify({ ok: true, result: { id: 8862096767, username: "test_bot" } }), { status: 200 });
    if (target.endsWith("/getChat")) {
      const chatId = new URLSearchParams(body).get("chat_id");
      const chat = chatId !== null ? knownChats.get(chatId) : undefined;
      if (chat !== undefined) return new Response(JSON.stringify({ ok: true, result: chat }), { status: 200 });
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: chat not found" }), { status: 400 });
    }
    if (target.endsWith("/getChatMember")) {
      return new Response(JSON.stringify({ ok: true, result: { status: "administrator", can_manage_topics: true, can_post_messages: true } }), { status: 200 });
    }
    if (target.endsWith("/getUpdates")) {
      if (updatesQueue.length > 0) return new Response(JSON.stringify({ ok: true, result: updatesQueue.shift() }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, result: [{ message: { chat: { id: -1001234567890, title: "Домашний чат" } } }] }), { status: 200 });
    }
    if (target.endsWith("/createForumTopic")) {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: ++threadSeq } }), { status: 200 });
    }
    if (target.endsWith("/sendDocument")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++messageSeq } }), { status: 200 });
    }
    if (target.endsWith("/sendMessage") && telegramReply.ok) {
      if (failHtmlOnce && body.includes("parse_mode=HTML")) {
        failHtmlOnce = false;
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++messageSeq } }), { status: 200 });
    }
    return new Response(typeof telegramReply.body === "string" ? telegramReply.body : "{}", { status: telegramReply.status });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};

// ─────────────────────────────── fake cordis ctx ────────────────────────────
const handlers = new Map();
const routes = [];
const effects = [];
let connectionRejection;
const logs = [];
/** Session ids whose folded title the fake title service knows. */
const titles = new Map([["session-20", "Удалённый доступ с телефона к агентам"]]);
const ctx = {
  logger: {
    info: (...args) => logs.push(["info", ...args]),
    warn: (...args) => logs.push(["warn", ...args])
  },
  on(name, handler) {
    if (!handlers.has(name)) handlers.set(name, []);
    handlers.get(name).push(handler);
    return () => {};
  },
  effect(fn, label) {
    effects.push(label);
    return fn();
  },
  get(name) {
    if (name === "connection") return { requestRejection: () => connectionRejection };
    // The title service is a log-backed fold; the fake maps only the ids the
    // tests expect it to know, so the header fallback stays covered elsewhere.
    if (name === "sessionTitle") {
      return { get: (session) => (titles.has(String(session?.id)) ? { title: titles.get(String(session.id)) } : undefined) };
    }
    // Two-way seam: answering a continued question and continuing a session.
    if (name === "agents") {
      return {
        get: (id) => liveAgents.get(String(id)),
        roots: () => [...liveAgents.values()]
      };
    }
    if (name === "userQuestions") {
      return {
        answer: (agent, callId, answer) => {
          answerCalls.push({ agent, callId, answer });
          return answerResult;
        }
      };
    }
    if (name === "sessionController") {
      return {
        prompt: (request, signal) => {
          promptCalls.push({ request, signal });
          return Promise.resolve(promptResult);
        },
        resolveAgent: async (id) => {
          const agent = liveAgents.get(String(id));
          return agent ? { agent } : { error: new Error("not found") };
        }
      };
    }
    return null;
  },
  webServer: {
    register(route) {
      routes.push(route);
      return () => {};
    }
  }
};

const module_ = await import(pathToFileURL(join(here, "..", "lib", "index.js")).href);
const api = module_.apply(ctx);
const route = routes.find((entry) => entry.path === "/api/telegram-notify");
const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

// ───────────────────────────── fake http req/res ────────────────────────────
function fakeRequest(method, url, body, headers = {}, address = "127.0.0.1") {
  const request = new EventEmitter();
  request.method = method;
  request.url = url;
  request.headers = { host: "127.0.0.1:19387", ...headers };
  request.socket = { remoteAddress: address };
  request.destroy = () => {};
  // The handler attaches its listeners after a few awaited ticks, so the body
  // has to arrive on a later macrotask.
  setTimeout(() => {
    if (body !== undefined) request.emit("data", Buffer.from(body, "utf8"));
    request.emit("end");
  }, 5);
  return request;
}
function fakeResponse() {
  const response = {
    status: 0,
    headers: {},
    payload: "",
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
    end(text) { this.payload = text == null ? "" : String(text); }
  };
  return response;
}
async function request(method, url, body, headers) {
  const response = fakeResponse();
  await route.handler(fakeRequest(method, url, body, headers), response);
  let json = null;
  try { json = JSON.parse(response.payload); } catch {}
  return { status: response.status, json, raw: response.payload };
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
/** Bot API bodies are form-encoded; assert on the decoded text. */
function textOf(entry) {
  if (!entry) return "";
  if (entry.url.includes("api.telegram.org")) return new URLSearchParams(entry.body).get("text") ?? "";
  return entry.body;
}

// ──────────────────────────────── scenario ─────────────────────────────────
console.log("1. configuration through the route");
const saved = await request("POST", "/api/telegram-notify/config", JSON.stringify({
  token: "123456:TEST-TOKEN",
  chatId: "42",
  minIntervalMs: 0,
  // The two-way poller is exercised on its own below; the notification
  // sections must not race a background getUpdates loop.
  interactive: false
}));
check("POST /config answers 200", saved.status === 200, saved.raw);
check("token is not echoed back", saved.json && saved.json.settings.token === "", JSON.stringify(saved.json?.settings?.token));
check("hasToken flag is set", saved.json && saved.json.settings.hasToken === true);
check("chat id saved", saved.json && saved.json.settings.chatId === "42");
const onDisk = JSON.parse(readFileSync(join(home, "telegram-notify", "config.json"), "utf8"));
check("settings file holds the token", onDisk.settings.token === "123456:TEST-TOKEN");
check("settings file is versioned", onDisk.version === 1);

console.log("2. approval waterfall");
sent.length = 0;
let nextCalled = 0;
const approvalOutcome = await Promise.resolve(
  handlers.get("approval/request")[0](
    { agent: { session: { id: "session-1", header: { title: "Правка конфига" } } }, toolName: "pwsh", reason: "команда вне рабочей папки" },
    () => { nextCalled += 1; return Promise.resolve("allowed-once"); }
  )
);
await tick(60);
check("next() is called exactly once", nextCalled === 1, String(nextCalled));
check("next()'s outcome is returned", approvalOutcome === "allowed-once", String(approvalOutcome));
check("one message was sent", sent.length === 1, JSON.stringify(sent.map((s) => s.body)));
check("message names the tool and the reason", textOf(sent[0]).includes("pwsh") && textOf(sent[0]).includes("команда вне рабочей папки"), textOf(sent[0]));
check("message carries the session title", textOf(sent[0]).includes("Правка конфига"), textOf(sent[0]));
check("message goes to the Bot API with the raw token", sent[0] && sent[0].url === "https://api.telegram.org/bot123456:TEST-TOKEN/sendMessage", sent[0]?.url);
check("chat id travels in the body", sent[0] && sent[0].body.includes("chat_id=42"), sent[0]?.body);

console.log("3. question and plan review waterfalls");
sent.length = 0;
handlers.get("user-questions/request")[0]({ questions: [{ id: "q1", question: "Какой порт использовать?", intent: { kind: "question" } }] }, () => Promise.resolve({ answers: [] }));
await tick(60);
check("question message sent", sent.length === 1 && textOf(sent[0]).includes("модель задала вопрос"), textOf(sent[0]));
check("question text included", textOf(sent[0]).includes("Какой порт"), textOf(sent[0]));
sent.length = 0;
handlers.get("user-questions/request")[0]({ questions: [{ id: "q2", question: "План на утверждение", intent: { kind: "plan-review" } }] }, () => Promise.resolve({ answers: [] }));
await tick(60);
check("plan review message sent", sent.length === 1 && textOf(sent[0]).includes("подтвердить план"), textOf(sent[0]));

console.log("4. turn completion");
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-2", header: { title: "Сборка отчёта" } }, { type: "turn/end", data: { turn: 3, reason: { kind: "completed" } } });
await tick(60);
check("completion message sent", sent.length === 1 && textOf(sent[0]).includes("ход завершён"), textOf(sent[0]));
check("completion names the session", textOf(sent[0]).includes("Сборка отчёта"), textOf(sent[0]));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-3", header: { parentSession: "session-2" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(60);
check("subagent completion is muted", sent.length === 0, JSON.stringify(sent.map((s) => s.body)));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-4" }, { type: "turn/end", data: { turn: 1, reason: { kind: "aborted" } } });
await tick(60);
check("aborted turns stay silent", sent.length === 0);

console.log("4b. session-log triggers (the scope-independent path)");
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-10", header: { title: "Лог вопросов" } }, {
  type: "tool/call",
  data: { turn: 2, step: 1, callId: "call-q9", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "q9", question: "Перезапускать ли сервис?" }] }) }
});
await tick(60);
check("tool/call ask_user_question notifies", sent.length === 1 && textOf(sent[0]).includes("модель задала вопрос"), JSON.stringify(sent.map((s) => textOf(s))));
check("the logged question text is used", sent[0] && textOf(sent[0]).includes("Перезапускать ли сервис"), textOf(sent[0]));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-10", header: {} }, {
  type: "tool/call",
  data: { turn: 2, step: 2, callId: "call-p1", name: "exit_plan_mode", arguments: JSON.stringify({ plan: "Сначала миграция, потом деплой" }) }
});
await tick(60);
check("tool/call exit_plan_mode notifies as plan review", sent.length === 1 && textOf(sent[0]).includes("подтвердить план"), JSON.stringify(sent.map((s) => textOf(s))));
check("the plan text is used", sent[0] && textOf(sent[0]).includes("Сначала миграция"), textOf(sent[0]));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-11", header: { title: "Права" } }, {
  type: "approval/asked",
  data: { id: "appr-1", toolName: "pwsh", callId: "call-a1", reason: "команда вне рабочей папки" }
});
await tick(60);
check("approval/asked notifies", sent.length === 1 && textOf(sent[0]).includes("нужно разрешение"), JSON.stringify(sent.map((s) => textOf(s))));
check("the approval names the tool and the reason", sent[0] && textOf(sent[0]).includes("pwsh") && textOf(sent[0]).includes("команда вне рабочей папки"), textOf(sent[0]));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-12", header: {} }, { type: "tool/call", data: { callId: "call-x", name: "pwsh", arguments: "{}" } });
await tick(60);
check("other tool calls stay silent", sent.length === 0, JSON.stringify(sent.map((s) => textOf(s))));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-13", header: { parentSession: "session-10" } }, {
  type: "tool/call",
  data: { callId: "call-sub", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "qs", question: "вопрос субагента" }] }) }
});
await tick(60);
check("a subagent question is muted", sent.length === 0, JSON.stringify(sent.map((s) => textOf(s))));

console.log("4c. one request seen twice notifies once");
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-14", header: {} }, {
  type: "tool/call",
  data: { callId: "call-dup", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "qdup", question: "Дубликат?" }] }) }
});
await tick(40);
handlers.get("user-questions/request")[0]({
  questions: [{ id: "qdup", question: "Дубликат?" }],
  wait: { callId: "call-dup" }
}, () => Promise.resolve({ answers: [] }));
await tick(60);
check("the waterfall sighting is collapsed by the shared id", sent.length === 1, JSON.stringify(sent.map((s) => textOf(s))));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-15", header: {} }, {
  type: "approval/asked",
  data: { id: "appr-dup", toolName: "pwsh", callId: "call-dup2", reason: "дубликат" }
});
await tick(40);
handlers.get("approval/request")[0]({ agent: { session: { id: "session-15" } }, toolName: "pwsh", callId: "call-dup2", reason: "дубликат" }, () => Promise.resolve("allowed-once"));
await tick(60);
check("a duplicated approval notifies once", sent.length === 1, JSON.stringify(sent.map((s) => textOf(s))));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-16", header: {} }, {
  type: "tool/call",
  data: { callId: "call-q10", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "q10", question: "Первый вопрос" }] }) }
});
await tick(40);
handlers.get("session/event")[0]({ id: "session-16", header: {} }, {
  type: "tool/call",
  data: { callId: "call-q11", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "q11", question: "Второй вопрос" }] }) }
});
await tick(60);
check("two different questions in one session both notify", sent.length === 2, JSON.stringify(sent.map((s) => textOf(s))));

console.log("4d. the conversation name comes from the title fold");
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-20", header: {} }, {
  type: "tool/call",
  data: { callId: "call-title", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "qt", question: "Вопрос с заголовком" }] }) }
});
await tick(60);
check("a session with an empty header is still named", sent.length === 1 && textOf(sent[0]).includes("Удалённый доступ с телефона к агентам"), JSON.stringify(sent.map((s) => textOf(s))));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-22", header: { title: "Заголовок из шапки" } }, {
  type: "tool/call",
  data: { callId: "call-title2", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "qt2", question: "Вопрос из шапки" }] }) }
});
await tick(60);
check("the header still names a session the fold does not know", sent.length === 1 && textOf(sent[0]).includes("Заголовок из шапки"), JSON.stringify(sent.map((s) => textOf(s))));

console.log("5. a turn that stopped for an answer is not a completion");
sent.length = 0;
handlers.get("user-questions/request")[0]({ questions: [{ id: "q3", question: "Продолжать?", intent: { kind: "question" } }] }, () => Promise.resolve({ answers: [] }));
await tick(40);
handlers.get("session/event")[0]({ id: "?", header: {} }, { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } });
await tick(60);
check("only the question went out", sent.length === 1 && textOf(sent[0]).includes("модель задала вопрос"), JSON.stringify(sent.map((s) => textOf(s))));

console.log("6. relay mode");
sent.length = 0;
await request("POST", "/api/telegram-notify/config", JSON.stringify({ mode: "relay", relayUrl: "http://192.168.2.1/cgi-bin/tgnotify", relaySecret: "s3cret" }));
handlers.get("session/event")[0]({ id: "session-5", header: { title: "Релей" } }, { type: "turn/end", data: { turn: 9, reason: { kind: "completed" } } });
await tick(60);
check("relay request sent", sent.length === 1 && sent[0].url.startsWith("http://192.168.2.1/cgi-bin/tgnotify?secret=s3cret"), sent[0]?.url);
check("relay body carries the credentials", sent[0] && sent[0].body.startsWith("#token 123456:TEST-TOKEN\n#chat 42\n"), JSON.stringify(sent[0]?.body));
check("relay body carries the message", sent[0] && sent[0].body.includes("ход завершён"), sent[0]?.body);
await request("POST", "/api/telegram-notify/config", JSON.stringify({ mode: "direct" }));

console.log("7. failure surfaces in the status line");
sent.length = 0;
telegramReply = { ok: false, status: 401, body: JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized: invalid token specified" }) };
const failedTest = await request("POST", "/api/telegram-notify/test");
check("test reports failure", failedTest.json && failedTest.json.ok === false, failedTest.raw);
check("failure description kept", failedTest.json && failedTest.json.lastResult.description.includes("Unauthorized"), failedTest.raw);
const status = await request("GET", "/api/telegram-notify/status");
check("status exposes the last result", status.json && status.json.lastResult.ok === false, status.raw);
check("status points at the settings file", status.json && typeof status.json.statePath === "string" && status.json.statePath.includes("telegram-notify"), status.raw);
telegramReply = { ok: true, status: 200, body: JSON.stringify({ ok: true, result: { message_id: 2 } }) };

console.log("8. bot check and chat id lookup");
const check_ = await request("POST", "/api/telegram-notify/check");
check("check bot answers", check_.json && check_.json.ok === true && check_.json.username === "test_bot", check_.raw);
const chatId = await request("POST", "/api/telegram-notify/chat-id");
check("chat id detected", chatId.json && chatId.json.chatId === "-1001234567890", chatId.raw);
check("chat id title kept", chatId.json && chatId.json.title === "Домашний чат", chatId.raw);

console.log("9. trust and method guards");
connectionRejection = 403;
const rejected = await request("POST", "/api/telegram-notify/test");
check("connection rejection is honoured", rejected.status === 403, rejected.raw);
connectionRejection = undefined;
const notFound = await request("GET", "/api/telegram-notify/nope");
check("unknown route answers 404", notFound.status === 404, notFound.raw);
const wrongMethod = await request("PUT", "/api/telegram-notify/config");
check("wrong method answers 404", wrongMethod.status === 404, wrongMethod.raw);
const badBody = await request("POST", "/api/telegram-notify/config", "{not json");
check("broken body answers 500", badBody.status === 500, badBody.raw);

console.log("9b. settings page ping");
const ping = await request("POST", "/api/telegram-notify/ping", "{}");
check("ping answers ok", ping.status === 200 && ping.json.ok === true, ping.raw);
check("ping returns a timestamp", typeof ping.json.clientSeenAt === "number" && ping.json.clientSeenAt > 0, ping.raw);
const persistedPing = JSON.parse(readFileSync(join(home, "telegram-notify", "config.json"), "utf8"));
check("the ping is persisted for later inspection", persistedPing.clientSeenAt === ping.json.clientSeenAt, String(persistedPing.clientSeenAt));
const statusWithPing = await request("GET", "/api/telegram-notify/status");
check("status exposes the ping", statusWithPing.json && statusWithPing.json.clientSeenAt > 0, statusWithPing.raw);

console.log("9c. Telegram rate limit (429) is retried once");
sent.length = 0;
let rateLimited = true;
const previousFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = String(url);
  if (target.includes("api.telegram.org") && rateLimited) {
    rateLimited = false;
    sent.push({ url: target, method: init?.method ?? "GET", body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } }), { status: 429 });
  }
  return previousFetch(url, init);
};
const limited = await request("POST", "/api/telegram-notify/test", "{}");
globalThis.fetch = previousFetch;
check("the retry succeeded", limited.json && limited.json.ok === true, limited.raw);
check("the retry is recorded", limited.json && limited.json.lastResult.retriedAfter429 === true, limited.raw);
check("two attempts were made", sent.length === 2, String(sent.length));
check("the first failure is kept for diagnosis", limited.json && String(limited.json.lastResult.firstDescription).includes("Too Many Requests"), limited.raw);

console.log("9d. health endpoint (loopback diagnosis without browser credentials)");
const health = await request("GET", "/api/telegram-notify/health");
check("health answers on loopback", health.status === 200 && health.json.ok === true, health.raw);
check("health reports settings presence, not values", health.json && health.json.settings.hasToken === true && health.json.settings.token === undefined, health.raw);
check("health reports counters", health.json && typeof health.json.stats.attention === "number" && health.json.stats.attention >= 1, health.raw);
check("health reports the page ping", health.json && health.json.clientSeenAt > 0, health.raw);
check("health reports the last result without the message text", health.json && health.json.lastResult && health.json.lastResult.text === undefined, health.raw);
const foreignResponse = fakeResponse();
await route.handler(fakeRequest("GET", "/api/telegram-notify/health", undefined, {}, "10.0.0.5"), foreignResponse);
check("health refuses a non-loopback caller", foreignResponse.status === 403, foreignResponse.payload);

console.log("9e. event counters are persisted");
const afterEvents = JSON.parse(readFileSync(join(home, "telegram-notify", "config.json"), "utf8"));
check("attention counter persisted", afterEvents.stats && afterEvents.stats.attention >= 1, JSON.stringify(afterEvents.stats));
check("done counter persisted", afterEvents.stats && afterEvents.stats.done >= 1, JSON.stringify(afterEvents.stats));
check("last event time persisted", afterEvents.stats && afterEvents.stats.lastEventAt > 0, JSON.stringify(afterEvents.stats));

console.log("10. master switch");
await request("POST", "/api/telegram-notify/config", JSON.stringify({ enabled: false }));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-6", header: {} }, { type: "turn/end", data: { turn: 4, reason: { kind: "completed" } } });
await tick(60);
check("disabled plugin sends nothing to Telegram", sent.length === 0, JSON.stringify(sent.map((s) => s.body)));
await request("POST", "/api/telegram-notify/config", JSON.stringify({ enabled: true }));

console.log("11. state survives a reload");
const second = await import(`${pathToFileURL(join(here, "..", "lib", "index.js")).href}?second`);
const ctx2 = { ...ctx, on: () => () => {}, effect: () => () => {}, webServer: { register: () => () => {} }, get: () => null };
const api2 = second.apply(ctx2);
await api2.ready();
check("reloaded plugin sees the saved token", api2.state.settings.token === "123456:TEST-TOKEN", JSON.stringify(api2.state.settings.token));
check("reloaded plugin sees the chat id", api2.state.settings.chatId === "-1001234567890");
void api;

console.log("12. two-way mode: buttons, replies, continuation");
// Re-enable the poller, then take manual control of getUpdates.
await request("POST", "/api/telegram-notify/config", JSON.stringify({ interactive: true }));
api.stopPolling();
await tick(60);
sent.length = 0;
updatesQueue.length = 0;
answerCalls.length = 0;
promptCalls.length = 0;
const allowedChatId = "-1001234567890";

console.log("12a. a single question with options gets answer buttons");
const pendingQuestion = handlers.get("user-questions/request")[0](
  {
    agent: { session: { id: "session-opt", header: { title: "Выбор порта" } } },
    questions: [{ id: "q-opt", question: "Какой порт использовать?", options: [{ label: "8080" }, { label: "3000" }] }],
    wait: { callId: "call-opt" }
  },
  () => new Promise(() => {})
);
await tick(100);
const questionSend = sent
  .map((entry) => ({ entry, body: new URLSearchParams(entry.body) }))
  .find((item) => item.entry.url.endsWith("/sendMessage") && String(item.body.get("text")).includes("модель задала вопрос"));
check("question message is sent", !!questionSend, JSON.stringify(sent.map((s) => s.body)));
const questionKeyboard = questionSend ? JSON.parse(questionSend.body.get("reply_markup") || "null") : null;
check("question carries inline buttons", !!(questionKeyboard && Array.isArray(questionKeyboard.inline_keyboard) && questionKeyboard.inline_keyboard.length === 2), JSON.stringify(questionKeyboard));
check("the first button names the first option", !!(questionKeyboard && questionKeyboard.inline_keyboard[0][0].text === "8080"), JSON.stringify(questionKeyboard));
check("the question text lists the options", !!(questionSend && String(questionSend.body.get("text")).includes("8080")), String(questionSend?.body.get("text")));
const questionBinding = api.state.interactive.bindings.filter((binding) => binding.kind === "question").slice(-1)[0];
check("the question is bound to the session", !!(questionBinding && questionBinding.sessionId === "session-opt" && questionBinding.callId === "call-opt"), JSON.stringify(questionBinding));

console.log("12b. pressing a button answers the waiting question");
updatesQueue.push([{
  update_id: 1001,
  callback_query: {
    id: "cb-1",
    data: questionKeyboard.inline_keyboard[1][0].callback_data,
    message: { message_id: questionBinding.messageId, chat: { id: Number(allowedChatId) } }
  }
}]);
const polled = await api.pollOnce();
const questionAnswer = await pendingQuestion;
check("one update is handled", polled.ok === true && polled.updates === 1, JSON.stringify(polled));
check("the button resolves the waiting question", questionAnswer.answers[0].id === "q-opt" && questionAnswer.answers[0].selected[0] === "3000", JSON.stringify(questionAnswer));
check("the callback is acknowledged", sent.some((entry) => entry.url.endsWith("/answerCallbackQuery") && entry.body.includes("cb-1")), sent.map((s) => s.url).join(","));
check("the keyboard is removed after the answer", sent.some((entry) => entry.url.endsWith("/editMessageReplyMarkup")), sent.map((s) => s.url).join(","));

console.log("12c. a reply to the question message answers with custom text");
sent.length = 0;
const secondQuestion = handlers.get("user-questions/request")[0](
  {
    agent: { session: { id: "session-opt", header: { title: "Выбор порта" } } },
    questions: [{ id: "q-free", question: "Что дальше?", options: [{ label: "Продолжить" }] }],
    wait: { callId: "call-free" }
  },
  () => new Promise(() => {})
);
await tick(100);
const freeBinding = api.state.interactive.bindings.filter((binding) => binding.kind === "question").slice(-1)[0];
updatesQueue.push([{
  update_id: 1002,
  message: {
    message_id: 7001,
    text: "сделай по-своему",
    chat: { id: Number(allowedChatId) },
    from: { is_bot: false },
    reply_to_message: { message_id: freeBinding.messageId }
  }
}]);
await api.pollOnce();
const freeAnswer = await secondQuestion;
check("a reply becomes the free-form answer", freeAnswer.answers[0].id === "q-free" && freeAnswer.answers[0].custom === "сделай по-своему", JSON.stringify(freeAnswer));

console.log("12d. a timed-out question answers through userQuestions.answer");
sent.length = 0;
answerCalls.length = 0;
handlers.get("session/event")[0]({ id: "session-log", header: { title: "Лог" } }, {
  type: "tool/call",
  data: {
    callId: "call-log",
    name: "ask_user_question",
    arguments: JSON.stringify({ questions: [{ id: "q-log", question: "Перезапускать?", options: [{ label: "Да" }, { label: "Нет" }] }] })
  }
});
await tick(100);
const logBinding = api.state.interactive.bindings.filter((binding) => binding.kind === "question").slice(-1)[0];
updatesQueue.push([{
  update_id: 1003,
  callback_query: {
    id: "cb-2",
    data: `q:${logBinding.id}:0`,
    message: { message_id: logBinding.messageId, chat: { id: Number(allowedChatId) } }
  }
}]);
await api.pollOnce();
check("a continued question goes through userQuestions.answer", answerCalls.length === 1 && answerCalls[0].callId === "call-log", JSON.stringify(answerCalls.map((call) => call.callId)));
check("the chosen label is the answer", answerCalls[0] && answerCalls[0].answer.answers[0].selected[0] === "Да", JSON.stringify(answerCalls[0]?.answer));

console.log("12e. a reply to a completion message continues that session");
sent.length = 0;
promptCalls.length = 0;
handlers.get("session/event")[0]({ id: "session-reply", header: { title: "Продолжение" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(100);
const doneSend = sent
  .map((entry) => ({ entry, body: new URLSearchParams(entry.body) }))
  .find((item) => item.entry.url.endsWith("/sendMessage") && String(item.body.get("text")).includes("ход завершён"));
const doneText = doneSend ? doneSend.body.get("text") : "";
check("the completion message shows the session id", doneText.includes("id: session-reply"), doneText);
check("the completion message invites a reply", doneText.includes("реплаем"), doneText);
const doneBinding = api.state.interactive.bindings.filter((binding) => binding.kind === "done").slice(-1)[0];
updatesQueue.push([{
  update_id: 1004,
  message: {
    message_id: 7002,
    text: "продолжай, добавь тесты",
    chat: { id: Number(allowedChatId) },
    from: { is_bot: false },
    reply_to_message: { message_id: doneBinding.messageId }
  }
}]);
await api.pollOnce();
check("the reply is sent to the same session", promptCalls.length === 1 && promptCalls[0].request.sessionId === "session-reply", JSON.stringify(promptCalls.map((call) => call.request.sessionId)));
check("the reply text reaches the agent", promptCalls[0] && promptCalls[0].request.content[0].text === "продолжай, добавь тесты", JSON.stringify(promptCalls[0]?.request.content));
check("continuing uses a fresh request id", promptCalls[0] && typeof promptCalls[0].request.requestId === "string" && promptCalls[0].request.requestId.length > 10, JSON.stringify(promptCalls[0]?.request.requestId));

console.log("12f. a foreign chat cannot answer");
sent.length = 0;
updatesQueue.push([{
  update_id: 1005,
  message: { message_id: 7003, text: "чужой", chat: { id: 999 }, from: { is_bot: false }, reply_to_message: { message_id: doneBinding.messageId } }
}]);
await api.pollOnce();
check("a foreign chat is ignored", promptCalls.length === 1, String(promptCalls.length));

console.log("12g. status exposes the two-way state");
const statusTwoway = await request("GET", "/api/telegram-notify/status");
check("status exposes two-way state", statusTwoway.json && statusTwoway.json.interactive && statusTwoway.json.interactive.enabled === true, statusTwoway.raw);
check("the poller is not reported as running in manual mode", statusTwoway.json && statusTwoway.json.interactive.polling === false, statusTwoway.raw);

console.log("13. completion preview carries what the agent did");
sent.length = 0;
promptCalls.length = 0;
const longAnswer = "Сделано: обновил плагин, добавил кнопки, тесты и документацию.\n\n"
  + Array.from({ length: 90 }, (_, index) => `Шаг ${index + 1}: подробное описание изменений в файле номер ${index + 1}, чтобы текст точно превысил лимит одного сообщения Telegram.`).join("\n");
handlers.get("session/event")[0]({ id: "session-preview", header: { title: "Отчёт" } }, {
  type: "assistant/message",
  data: { message: { id: "m-preview", role: "assistant", content: [{ type: "text", text: longAnswer }] } }
});
handlers.get("session/event")[0]({ id: "session-preview", header: { title: "Отчёт" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(400);
const previewSends = sent
  .map((entry) => ({ entry, body: new URLSearchParams(entry.body) }))
  .filter((item) => {
    if (!item.entry.url.endsWith("/sendMessage")) return false;
    const text = String(item.body.get("text"));
    return text.includes("ход завершён") || text.includes("…продолжение");
  });
check("long answer is split into several messages", previewSends.length >= 2 && previewSends.length <= 5, String(previewSends.length));
check("every part stays under the Telegram limit", previewSends.every((item) => String(item.body.get("text")).length <= 4096), JSON.stringify(previewSends.map((item) => String(item.body.get("text")).length)));
check("the first part says what was done", String(previewSends[0]?.body.get("text")).includes("Что сделано:"), String(previewSends[0]?.body.get("text")).slice(0, 140));
const previewLast = previewSends.length > 0 ? String(previewSends[previewSends.length - 1].body.get("text")) : "";
check("the reply hint lives on the last part", previewLast.includes("реплаем"), previewLast.slice(-140));
const previewBinding = api.state.interactive.bindings.filter((binding) => binding.kind === "done" && binding.sessionId === "session-preview").slice(-1)[0];
updatesQueue.push([{
  update_id: 1101,
  message: { message_id: 7101, text: "продолжай", chat: { id: Number(allowedChatId) }, from: { is_bot: false }, reply_to_message: { message_id: previewBinding.messageId } }
}]);
await api.pollOnce();
check("replying to a preview part continues the session", promptCalls.length === 1 && promptCalls[0].request.sessionId === "session-preview", JSON.stringify(promptCalls.map((call) => call.request.sessionId)));

console.log("13b. the toggle hides the agent text");
await request("POST", "/api/telegram-notify/config", JSON.stringify({ includeDoneText: false }));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-preview2", header: { title: "Без текста" } }, {
  type: "assistant/message",
  data: { message: { id: "m-preview2", role: "assistant", content: [{ type: "text", text: "Очень длинный ответ агента." }] } }
});
handlers.get("session/event")[0]({ id: "session-preview2", header: { title: "Без текста" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(250);
const hiddenSend = sent
  .map((entry) => new URLSearchParams(entry.body))
  .find((body) => String(body.get("text")).includes("ход завершён"));
check("the toggle drops the agent text", !!hiddenSend && !String(hiddenSend.get("text")).includes("Что сделано:"), String(hiddenSend && hiddenSend.get("text")));
// The config route restarted the poller; stop it so the process can exit.
api.stopPolling();

console.log("14. forum supergroup: one agent = one topic");
sent.length = 0;
updatesQueue.length = 0;
promptCalls.length = 0;
answerCalls.length = 0;
threadSeq = 0;
const forumChat = "-1009876543210";
await request("POST", "/api/telegram-notify/config", JSON.stringify({ forumChatId: forumChat, forumTopics: true, includeDoneText: true }));
api.stopPolling();
await tick(80);
sent.length = 0;
const forumDone = (sessionId, title) => {
  handlers.get("session/event")[0]({ id: sessionId, header: { title } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
};
forumDone("session-forum-1", "Форумный агент 1");
await tick(250);
const topicCreates = () => sent.filter((entry) => entry.url.endsWith("/createForumTopic"));
check("a forum topic is created for the session", topicCreates().length === 1, String(topicCreates().length));
check("the topic is created in the configured group", topicCreates()[0] && new URLSearchParams(topicCreates()[0].body).get("chat_id") === forumChat, topicCreates()[0] && topicCreates()[0].body);
const topicSends = () => sent
  .map((entry) => ({ entry, body: new URLSearchParams(entry.body) }))
  .filter((item) => item.entry.url.endsWith("/sendMessage") && String(item.body.get("text")).includes("ход завершён"));
check("the completion goes to the session topic", !!(topicSends()[0] && topicSends()[0].body.get("chat_id") === forumChat && topicSends()[0].body.get("message_thread_id") === "1"), JSON.stringify(topicSends().map((item) => ({ chat: item.body.get("chat_id"), thread: item.body.get("message_thread_id") }))));
forumDone("session-forum-1", "Форумный агент 1");
await tick(250);
check("the same session reuses its topic", topicCreates().length === 1, String(topicCreates().length));
forumDone("session-forum-2", "Форумный агент 2");
await tick(250);
check("another session gets another topic", topicCreates().length === 2, String(topicCreates().length));

console.log("14b. a plain message in the topic continues its session");
sent.length = 0;
promptCalls.length = 0;
updatesQueue.push([{ update_id: 2001, message: { message_id: 8001, text: "продолжай из топика", chat: { id: Number(forumChat) }, from: { is_bot: false }, message_thread_id: 1 } }]);
await api.pollOnce();
check("a topic message without a reply continues the session", promptCalls.length === 1 && promptCalls[0].request.sessionId === "session-forum-1", JSON.stringify(promptCalls.map((call) => call.request.sessionId)));

console.log("14c. a question in the topic keeps working buttons");
sent.length = 0;
updatesQueue.length = 0;
const topicQuestion = handlers.get("user-questions/request")[0](
  {
    agent: { session: { id: "session-forum-3", header: { title: "Форумный вопрос" } } },
    questions: [{ id: "q-forum", question: "Продолжать в топике?", options: [{ label: "Да" }, { label: "Нет" }] }],
    wait: { callId: "call-forum" }
  },
  () => new Promise(() => {})
);
await tick(250);
const forumQuestionBinding = api.state.interactive.bindings.filter((binding) => binding.kind === "question").slice(-1)[0];
check("the question topic is bound", !!(forumQuestionBinding && forumQuestionBinding.threadId === 3), JSON.stringify(forumQuestionBinding));
updatesQueue.push([{ update_id: 2002, callback_query: { id: "cb-forum", data: `q:${forumQuestionBinding.id}:0`, message: { message_id: forumQuestionBinding.messageId, chat: { id: Number(forumChat) }, message_thread_id: 3 } } }]);
await api.pollOnce();
const topicAnswer = await topicQuestion;
check("a topic button answers the question", topicAnswer.answers[0].id === "q-forum" && topicAnswer.answers[0].selected[0] === "Да", JSON.stringify(topicAnswer));

console.log("14d. chat id detection recognises a forum group");
updatesQueue.push([{ update_id: 2003, message: { message_id: 8002, text: "/start", chat: { id: Number(forumChat), type: "supergroup", is_forum: true, title: "DSH agents" }, from: { is_bot: false } } }]);
const detected = await request("POST", "/api/telegram-notify/chat-id");
check("the forum group is detected", detected.json && detected.json.ok === true && detected.json.forum === true, detected.raw);
check("the detected group becomes the forum target", api.state.settings.forumChatId === forumChat, String(api.state.settings.forumChatId));

console.log("14e. health exposes the forum state");
const forumHealth = await request("GET", "/api/telegram-notify/health");
check("health reports forum mode", forumHealth.json && forumHealth.json.interactive && forumHealth.json.interactive.forum && forumHealth.json.interactive.forum.enabled === true, forumHealth.raw);
check("health counts topics", forumHealth.json && forumHealth.json.interactive.forum.topics >= 3, forumHealth.raw);
api.stopPolling();

console.log("15. forum group check (the second settings tab)");
sent.length = 0;
const forumChecked = await request("POST", "/api/telegram-notify/forum/check", JSON.stringify({ chatId: "5852647651" }));
check("a pasted positive id resolves to the supergroup", !!(forumChecked.json && forumChecked.json.ok === true && forumChecked.json.chatId === "-1005852647651"), forumChecked.raw);
check("the group title is returned", !!(forumChecked.json && forumChecked.json.title === "DSH agents"), forumChecked.raw);
check("Topics are reported", !!(forumChecked.json && forumChecked.json.isForum === true), forumChecked.raw);
check("bot rights are reported", !!(forumChecked.json && forumChecked.json.botAdmin === true && forumChecked.json.canManageTopics === true), forumChecked.raw);
check("the canonical id is saved", api.state.settings.forumChatId === "-1005852647651", String(api.state.settings.forumChatId));
const badForumCheck = await request("POST", "/api/telegram-notify/forum/check", JSON.stringify({ chatId: "12345" }));
check("an unknown group is reported", !!(badForumCheck.json && badForumCheck.json.ok === false), badForumCheck.raw);
api.stopPolling();

console.log("16. markdown answers become Telegram HTML");
sent.length = 0;
const markdownAnswer = [
  "# Итог",
  "",
  "Сделал **важное** и `код`.",
  "",
  "```js",
  "const x = 1 < 2 && 3 > 2;",
  "```",
  "",
  "- пункт один",
  "- пункт два",
  "",
  "> цитата",
  "",
  "[ссылка](https://example.com)",
  "",
  "| a | b |",
  "| --- | --- |",
  "| 1 | 2 |"
].join("\n");
handlers.get("session/event")[0]({ id: "session-md", header: { title: "Маркдаун" } }, {
  type: "assistant/message",
  data: { message: { id: "m-md", role: "assistant", content: [{ type: "text", text: markdownAnswer }] } }
});
handlers.get("session/event")[0]({ id: "session-md", header: { title: "Маркдаун" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(350);
const mdSends = sent
  .map((entry) => ({ entry, body: new URLSearchParams(entry.body) }))
  .filter((item) => item.entry.url.endsWith("/sendMessage") && String(item.body.get("text")).includes("ход завершён"));
const mdHtml = mdSends.length > 0 ? String(mdSends[0].body.get("text")) : "";
check("formatted message uses HTML parse mode", mdSends.length > 0 && mdSends[0].body.get("parse_mode") === "HTML", JSON.stringify(mdSends.map((item) => item.body.get("parse_mode"))));
check("the heading becomes bold", mdHtml.includes("<b>Итог</b>"), mdHtml);
check("bold and inline code are formatted", mdHtml.includes("<b>важное</b>") && mdHtml.includes("<code>код</code>"), mdHtml);
check("the fenced block becomes pre/code", mdHtml.includes("<pre><code class=\"language-js\">") && !mdHtml.includes("```"), mdHtml);
check("the list becomes readable bullets", mdHtml.includes("• пункт один"), mdHtml);
check("the quote becomes a blockquote", mdHtml.includes("<blockquote>цитата</blockquote>"), mdHtml);
check("links survive as anchors", mdHtml.includes("<a href=\"https://example.com\">ссылка</a>"), mdHtml);
check("the table becomes monospace", mdHtml.includes("<pre>| a | b |"), mdHtml);
check("no raw markdown heading leaks", !mdHtml.includes("## Итог") && !mdHtml.includes("# Итог"), mdHtml);

console.log("16b. Telegram rejecting HTML falls back to plain text");
sent.length = 0;
failHtmlOnce = true;
handlers.get("session/event")[0]({ id: "session-md2", header: { title: "Фолбэк" } }, {
  type: "assistant/message",
  data: { message: { id: "m-md2", role: "assistant", content: [{ type: "text", text: "# Заголовок\n\nтекст с < и >" }] } }
});
handlers.get("session/event")[0]({ id: "session-md2", header: { title: "Фолбэк" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(350);
const fallbackSends = sent.filter((entry) => entry.url.endsWith("/sendMessage"));
check("the HTML attempt is retried as plain text", fallbackSends.length >= 2
  && new URLSearchParams(fallbackSends[0].body).get("parse_mode") === "HTML"
  && new URLSearchParams(fallbackSends[1].body).get("parse_mode") === null, JSON.stringify(fallbackSends.map((entry) => new URLSearchParams(entry.body).get("parse_mode"))));
const fallbackText = fallbackSends.length >= 2 ? String(new URLSearchParams(fallbackSends[1].body).get("text")) : "";
check("the fallback carries no tags", !fallbackText.includes("<b>") && !fallbackText.includes("<code>"), fallbackText);
check("the fallback keeps the words", fallbackText.includes("Заголовок") && fallbackText.includes("текст с < и >"), fallbackText);

console.log("16c. the formatting toggle turns HTML off");
await request("POST", "/api/telegram-notify/config", JSON.stringify({ formatMarkdown: false }));
sent.length = 0;
handlers.get("session/event")[0]({ id: "session-md3", header: { title: "Без разметки" } }, {
  type: "assistant/message",
  data: { message: { id: "m-md3", role: "assistant", content: [{ type: "text", text: "# Сырой заголовок\n\nпросто текст" }] } }
});
handlers.get("session/event")[0]({ id: "session-md3", header: { title: "Без разметки" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(300);
const plainSend = sent
  .map((entry) => new URLSearchParams(entry.body))
  .find((body) => String(body.get("text")).includes("ход завершён"));
check("the toggle keeps messages plain", !!plainSend && plainSend.get("parse_mode") === null, String(plainSend && plainSend.get("parse_mode")));
check("the raw markdown stays as written", !!plainSend && String(plainSend.get("text")).includes("# Сырой заголовок"), String(plainSend && plainSend.get("text")));
api.stopPolling();

console.log("17. an answer too long for the chat is attached as a markdown file");
await request("POST", "/api/telegram-notify/config", JSON.stringify({ formatMarkdown: true }));
api.stopPolling();
await tick(80);
sent.length = 0;
const bigParagraph = "Длинный абзац ответа агента, который должен занимать почти всё сообщение. ".repeat(45);
const hugeAnswer = Array.from({ length: 7 }, (_, index) => `## Часть ${index + 1}\n\n${bigParagraph}`).join("\n\n");
handlers.get("session/event")[0]({ id: "session-huge", header: { title: "Огромный ответ" } }, {
  type: "assistant/message",
  data: { message: { id: "m-huge", role: "assistant", content: [{ type: "text", text: hugeAnswer }] } }
});
handlers.get("session/event")[0]({ id: "session-huge", header: { title: "Огромный ответ" } }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
await tick(700);
const hugeSends = sent.filter((entry) => entry.url.endsWith("/sendMessage"));
const hugeDocs = sent.filter((entry) => entry.url.endsWith("/sendDocument"));
check("the chat gets the capped number of parts", hugeSends.length === 5, String(hugeSends.length));
check("the complete answer is attached as a file", hugeDocs.length === 1, String(hugeDocs.length));
check("the attachment is a multipart upload", hugeDocs.length === 1 && String(hugeDocs[0].body).includes("FormData"), hugeDocs.length > 0 ? String(hugeDocs[0].body) : "");
api.stopPolling();

console.log("18. Mini App: page, signed auth, history and sending");
const MINI_TOKEN = "123456:TEST-TOKEN";
function miniInitData(userId) {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: "AAFtest",
    user: JSON.stringify({ id: userId, first_name: "Tester", username: "tester" })
  };
  const checkString = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(MINI_TOKEN).digest();
  const hash = createHmac("sha256", secret).update(checkString).digest("hex");
  const params = new URLSearchParams(fields);
  params.set("hash", hash);
  return params.toString();
}
const appOff = await request("GET", "/api/telegram-notify/app");
check("the Mini App page is off by default", appOff.status === 404, appOff.raw);
await request("POST", "/api/telegram-notify/config", JSON.stringify({ miniApp: true, miniAppUrl: "https://tunnel.example", miniAppUsers: "725757421" }));
api.stopPolling();
await tick(150);
check("the bot menu button is set", sent.some((entry) => entry.url.endsWith("/setChatMenuButton")), sent.map((entry) => entry.url).join(","));
const appPage = await request("GET", "/api/telegram-notify/app");
check("the Mini App page is served", appPage.status === 200 && appPage.raw.toLowerCase().includes("<html"), appPage.raw.slice(0, 200));
check("the page loads the Telegram WebApp script", appPage.raw.includes("telegram-web-app.js"), appPage.raw.slice(0, 200));
const appState = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({ initData: miniInitData(725757421) }));
check("signed initData is accepted", appState.status === 200 && appState.json && appState.json.ok === true, appState.raw);
check("the session list is returned", !!(appState.json && Array.isArray(appState.json.sessions) && appState.json.sessions.some((item) => item.id === "session-md")), JSON.stringify(appState.json && appState.json.sessions && appState.json.sessions.map((item) => item.id)));
const appMessages = await request("POST", "/api/telegram-notify/app/api/messages", JSON.stringify({ initData: miniInitData(725757421), sessionId: "session-md" }));
check("the formatted history is returned", !!(appMessages.status === 200 && appMessages.json && appMessages.json.messages.some((message) => message.html.includes("<b>Итог</b>"))), appMessages.raw);
const badHash = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({ initData: miniInitData(725757421).replace(/hash=[0-9a-f]+/, "hash=deadbeef") }));
check("a broken signature is rejected", badHash.status === 401, badHash.raw);
const wrongUser = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({ initData: miniInitData(999999) }));
check("another Telegram user is rejected", wrongUser.status === 401, wrongUser.raw);
promptCalls.length = 0;
const appSend = await request("POST", "/api/telegram-notify/app/api/send", JSON.stringify({ initData: miniInitData(725757421), sessionId: "session-md", text: "привет из Mini App" }));
check("a Mini App message reaches the session", !!(appSend.status === 200 && appSend.json.ok === true && promptCalls.length === 1 && promptCalls[0].request.sessionId === "session-md"), appSend.raw);
const afterAppSend = await request("POST", "/api/telegram-notify/app/api/messages", JSON.stringify({ initData: miniInitData(725757421), sessionId: "session-md" }));
check("the sent message shows in the history", !!(afterAppSend.json && afterAppSend.json.messages.some((message) => message.role === "user" && message.html.includes("привет из Mini App"))), afterAppSend.raw);
await request("POST", "/api/telegram-notify/config", JSON.stringify({ miniApp: false }));
api.stopPolling();
const appOffAgain = await request("GET", "/api/telegram-notify/app");
check("disabling hides the Mini App", appOffAgain.status === 404, appOffAgain.raw);

console.log("19. Mini App: browser login with a login and password");
await request("POST", "/api/telegram-notify/config", JSON.stringify({
  miniApp: true,
  miniAppUrl: "https://tunnel.example",
  miniAppUsers: "725757421",
  miniAppLogin: "koliy82",
  miniAppPassword: "s3cret-pass"
}));
api.stopPolling();
await tick(120);
const loginHealth = await request("GET", "/api/telegram-notify/health");
check("health reports the password gate", !!(loginHealth.json && loginHealth.json.settings.miniAppPasswordSet === true && loginHealth.json.settings.miniAppLoginSet === true), loginHealth.raw);
const configPublic = await request("GET", "/api/telegram-notify/config");
check("the password never leaves the host", !!(configPublic.json && configPublic.json.settings.miniAppPassword === "" && configPublic.json.settings.hasMiniAppPassword === true), configPublic.raw);
const noAuth = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({}));
check("an anonymous API call asks for login", !!(noAuth.status === 401 && noAuth.json && noAuth.json.error === "login_required"), noAuth.raw);
const wrongLogin = await request("POST", "/api/telegram-notify/app/api/login", JSON.stringify({ login: "koliy82", password: "wrong" }));
check("a wrong password is rejected", !!(wrongLogin.status === 401 && wrongLogin.json && wrongLogin.json.error === "bad_credentials"), wrongLogin.raw);
const goodLogin = await request("POST", "/api/telegram-notify/app/api/login", JSON.stringify({ login: "koliy82", password: "s3cret-pass" }));
check("the right password returns a session token", !!(goodLogin.status === 200 && goodLogin.json && typeof goodLogin.json.token === "string" && goodLogin.json.token.length >= 32), goodLogin.raw);
const tokenState = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({ token: goodLogin.json.token }));
check("the session token opens the API", !!(tokenState.status === 200 && tokenState.json && tokenState.json.ok === true), tokenState.raw);
const fakeToken = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({ token: "deadbeef" }));
check("an unknown session token is rejected", fakeToken.status === 401, fakeToken.raw);
const telegramStillWorks = await request("POST", "/api/telegram-notify/app/api/state", JSON.stringify({ initData: miniInitData(725757421) }));
check("Telegram initData still bypasses the password", telegramStillWorks.status === 200, telegramStillWorks.raw);
promptCalls.length = 0;
const tokenSend = await request("POST", "/api/telegram-notify/app/api/send", JSON.stringify({ token: goodLogin.json.token, sessionId: "session-md", text: "из браузера" }));
check("the password session can send messages", !!(tokenSend.status === 200 && tokenSend.json.ok === true && promptCalls.length === 1), tokenSend.raw);
const appPageLogin = await request("GET", "/api/telegram-notify/app");
check("the page ships the login screen", appPageLogin.raw.includes("Войти"), appPageLogin.raw.slice(0, 200));
for (let attempt = 0; attempt < 5; attempt += 1) {
  await request("POST", "/api/telegram-notify/app/api/login", JSON.stringify({ login: "koliy82", password: `nope-${attempt}` }));
}
const throttled = await request("POST", "/api/telegram-notify/app/api/login", JSON.stringify({ login: "koliy82", password: "s3cret-pass" }));
check("repeated failures are throttled", throttled.status === 429, throttled.raw);
await request("POST", "/api/telegram-notify/config", JSON.stringify({ miniApp: false }));
api.stopPolling();

console.log("20. auto tunnel manager");
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
  }
  kill() {
    this.killed = true;
    this.emit("exit", 0, null);
  }
}
const spawned = [];
const tunnelUrls = [];
const tunnelManager = createTunnelManager({
  spawnImpl: (binary, args, options) => {
    const child = new FakeChild();
    spawned.push({ binary, args, options, child });
    return child;
  },
  log: () => {},
  onUrl: (url) => tunnelUrls.push(url)
});
tunnelManager.start("C:\\tools\\cloudflared.exe", "http://127.0.0.1:8787");
check("the tunnel spawns cloudflared", spawned.length === 1, String(spawned.length));
check("cloudflared gets the loopback target", !!(spawned[0] && spawned[0].args.includes("http://127.0.0.1:8787")), JSON.stringify(spawned[0] && spawned[0].args));
check("the binary is the configured one", !!(spawned[0] && spawned[0].binary === "C:\\tools\\cloudflared.exe"), String(spawned[0] && spawned[0].binary));
spawned[0].child.stderr.emit("data", "INF |  https://abc-def-ghi.trycloudflare.com  |\n");
check("the public url is extracted from the log", tunnelUrls[0] === "https://abc-def-ghi.trycloudflare.com", JSON.stringify(tunnelUrls));
check("the manager reports a running tunnel", tunnelManager.state().running === true && tunnelManager.state().url === "https://abc-def-ghi.trycloudflare.com", JSON.stringify(tunnelManager.state()));
spawned[0].child.stderr.emit("data", "INF |  https://abc-def-ghi.trycloudflare.com  |\n");
check("the same url is published once", tunnelUrls.length === 1, String(tunnelUrls.length));
tunnelManager.start("C:\\tools\\cloudflared.exe", "http://127.0.0.1:8787");
check("the same target does not spawn a second process", spawned.length === 1, String(spawned.length));
spawned[0].child.emit("exit", 1, null);
check("an exit clears the running state", tunnelManager.state().running === false, JSON.stringify(tunnelManager.state()));
tunnelManager.start("C:\\tools\\cloudflared.exe", "http://127.0.0.1:8787");
check("a restart spawns a fresh process", spawned.length === 2, String(spawned.length));
tunnelManager.stop();
check("stop kills the child", spawned[spawned.length - 1].child.killed === true, String(spawned[spawned.length - 1].child.killed));

rmSync(home, { recursive: true, force: true });
console.log("");
if (failures.length === 0) {
  console.log("all checks passed");
} else {
  console.log(`${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
}
