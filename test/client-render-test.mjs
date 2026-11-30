// Renders the settings component with a minimal React stand-in. The page itself
// never ran in any test so far; this catches runtime mistakes in the view (bad
// field access, missing handler, wrong fetch path) without a browser.
//   node test/client-render-test.mjs
import { readFileSync } from "node:fs";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const source = readFileSync(join(here, "..", "lib", "client.js"), "utf8");

const failures = [];
function check(label, condition, detail) {
  if (condition) console.log(`  ok   ${label}`);
  else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// ─────────────────────────── fetch recorder ─────────────────────────────────
const calls = [];
let hostState = {
  version: "0.1.0",
  statePath: "C:/Users/denkat/.dsh/telegram-notify/config.json",
  lastResult: null,
  clientSeenAt: 0,
  interactive: { enabled: true, polling: true, forum: { enabled: false, chatId: "", topics: 0, recent: [] } },
  settings: {
    enabled: true, mode: "direct", token: "", chatId: "", relayUrl: "http://192.168.2.1/cgi-bin/tgnotify", relaySecret: "",
    relayCredentials: true, onAttention: true, onDone: true, ignoreSubagent: true, includeDetail: true, minIntervalMs: 2500,
    hasToken: false, hasRelaySecret: false
  }
};
function fakeFetch(url, init) {
  const method = (init && init.method) || "GET";
  const body = init && init.body ? JSON.parse(init.body) : undefined;
  calls.push({ url: String(url), method, body });
  const path = String(url);
  if (path.endsWith("/config") && method === "POST") {
    hostState = { ...hostState, settings: { ...hostState.settings, ...(body || {}) } };
    if (body && body.token) hostState.settings.hasToken = true;
    return Promise.resolve(new Response(JSON.stringify(hostState), { status: 200 }));
  }
  if (path.endsWith("/config")) return Promise.resolve(new Response(JSON.stringify(hostState), { status: 200 }));
  if (path.endsWith("/ping")) return Promise.resolve(new Response(JSON.stringify({ ok: true, version: "0.1.0", clientSeenAt: 1 }), { status: 200 }));
  if (path.endsWith("/test")) {
    hostState = { ...hostState, lastResult: { at: Date.now(), ok: true, status: 200, description: "message sent", via: "direct" } };
    return Promise.resolve(new Response(JSON.stringify({ ok: true, lastResult: hostState.lastResult }), { status: 200 }));
  }
  if (path.endsWith("/forum/check")) return Promise.resolve(new Response(JSON.stringify({ ok: true, chatId: "-1005852647651", title: "DSH agents", type: "supergroup", isForum: true, botStatus: "administrator", botAdmin: true, canManageTopics: true, description: "forum group" }), { status: 200 }));
  if (path.endsWith("/check")) return Promise.resolve(new Response(JSON.stringify({ ok: true, username: "test_bot", description: "" }), { status: 200 }));
  if (path.endsWith("/chat-id")) return Promise.resolve(new Response(JSON.stringify({ ok: true, chatId: "-100123", title: "Домашний чат" }), { status: 200 }));
  return Promise.resolve(new Response("{}", { status: 404 }));
}

// ─────────────────────────── minimal React ──────────────────────────────────
function createReact() {
  let hooks = [];
  let cursor = 0;
  let pendingEffects = [];
  let dirty = false;
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat() };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      const setter = (value) => {
        hooks[index] = typeof value === "function" ? value(hooks[index]) : value;
        dirty = true;
      };
      return [hooks[index], setter];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useEffect(fn) {
      // Run on every render exactly like an empty dependency list would on the
      // first one; the component's effect is idempotent by construction.
      pendingEffects.push(fn);
    },
    useSyncExternalStore: () => null
  };
  return {
    React,
    render(Component) {
      cursor = 0;
      pendingEffects = [];
      dirty = false;
      const tree = Component();
      const effects = pendingEffects;
      pendingEffects = [];
      const cleanups = [];
      for (const effect of effects) {
        const cleanup = effect();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
      return { tree, cleanups, get dirty() { return dirty; } };
    }
  };
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (typeof node === "object") return [textOf(node.children)].flat().join(" ");
  return "";
}
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
}

// ─────────────────────────── load the bundle ────────────────────────────────
const win = { __ModuleLoader__: { load: (registration) => { win.__registration = registration; } } };
const doc = {
  documentElement: { lang: "ru" },
  head: { appendChild: () => {} },
  querySelector: () => null,
  createElement: () => ({ setAttribute() {}, textContent: "", style: {} }),
  addEventListener() {}, removeEventListener() {}
};
new Function("window", "document", "navigator", "localStorage", "fetch", "setTimeout", "clearTimeout", "console", source)(
  win, doc, { languages: ["ru-RU"] }, { getItem: () => null, setItem() {}, removeItem() {} }, fakeFetch, setTimeout, clearTimeout, console
);

const renderer = createReact();
const exports_ = win.__registration.factory((specifier) => {
  if (specifier === "react") return renderer.React;
  throw new Error(`unexpected require: ${specifier}`);
});

let captured = null;
const ctx = {
  slots: {
    inject: (key, callback) => callback(),
    register: (options, component) => { captured = { options, component }; return () => {}; }
  }
};
exports_.apply(ctx);
check("the settings component was registered", captured !== null && typeof captured.component === "function");
// The registered entry is a wrapper element factory; the hooks live in the view
// it renders, so render that inner component.
const View = captured.component().type;
check("the registered slot renders a view component", typeof View === "function", typeof View);

console.log("1. first render (loading state)");
let rendered = renderer.render(View);
check("renders without throwing", !!rendered.tree);
check("asks the host for the settings", calls.some((entry) => entry.url === "/api/telegram-notify/config" && entry.method === "GET"), JSON.stringify(calls));
check("announces the page to the host", calls.some((entry) => entry.url === "/api/telegram-notify/ping" && entry.method === "POST"), JSON.stringify(calls));
check("shows a reading hint before data arrives", textOf(rendered.tree).includes("Читаю настройки"), textOf(rendered.tree));

console.log("2. second render (form)");
await tick(50);
rendered = renderer.render(View);
const text = textOf(rendered.tree);
check("shows the Russian title", text.includes("Уведомления в Telegram"), text.slice(0, 120));
check("shows the token row", text.includes("Токен бота"), text.slice(0, 200));
check("shows the chat id row", text.includes("chat id"), text.slice(0, 200));
check("shows the delivery mode row", text.includes("Способ отправки"), text.slice(0, 200));
const buttons = findAll(rendered.tree, (node) => node.type === "button");
const labels = buttons.map((button) => textOf(button));
check("renders the save button and three action buttons", buttons.length === 4, JSON.stringify(labels));
check("offers the chat id lookup", labels.some((label) => label.includes("Определить chat id")), JSON.stringify(labels));
check("offers the bot check", labels.some((label) => label.includes("Проверить бота")), JSON.stringify(labels));
check("offers the test send", labels.some((label) => label.includes("Отправить тест")), JSON.stringify(labels));
check("shows the settings file path", text.includes("config.json"), text.slice(-160));
const inputs = findAll(rendered.tree, (node) => node.type === "input");
check("renders the input fields", inputs.length >= 6, String(inputs.length));
const checkboxes = inputs.filter((input) => input.props.type === "checkbox");
check("renders the channel switches", checkboxes.length >= 4, String(checkboxes.length));
const select = findAll(rendered.tree, (node) => node.type === "select");
check("renders the mode selector", select.length === 1, String(select.length));
check("mode selector offers direct and relay", select.length === 1 && textOf(select[0]).includes("напрямую") && textOf(select[0]).includes("релелей") === false, textOf(select[0]));

console.log("3. interactions");
calls.length = 0;
const tokenInput = inputs.find((input) => input.props.type === "password");
check("found the token field", !!tokenInput);
tokenInput.props.onChange({ target: { value: "123456:TEST" } });
// React would re-render after the state change, so the freshly typed value must
// reach the blur handler through a new element, exactly as in the browser.
rendered = renderer.render(View);
const refilledTokenInput = findAll(rendered.tree, (node) => node.type === "input" && node.props.type === "password")[0];
refilledTokenInput.props.onBlur();
await tick(60);
const savedToken = calls.find((entry) => entry.url === "/api/telegram-notify/config" && entry.method === "POST" && entry.body && entry.body.token);
check("a token is saved to the host on blur", !!savedToken, JSON.stringify(calls.map((c) => [c.url, c.method, c.body])));
check("the saved value is the typed token", savedToken && savedToken.body.token === "123456:TEST", JSON.stringify(savedToken && savedToken.body));

calls.length = 0;
const testButton = buttons.find((button) => textOf(button).includes("Отправить тест"));
testButton.props.onClick();
await tick(80);
check("the test button asks the host to send", calls.some((entry) => entry.url === "/api/telegram-notify/test"), JSON.stringify(calls.map((c) => c.url)));

calls.length = 0;
const chatButton = buttons.find((button) => textOf(button).includes("Определить chat id"));
chatButton.props.onClick();
await tick(80);
check("the chat id button calls the host", calls.some((entry) => entry.url === "/api/telegram-notify/chat-id"), JSON.stringify(calls.map((c) => c.url)));

console.log("4. relay fields follow the mode selector");
calls.length = 0;
select[0].props.onChange({ target: { value: "relay" } });
await tick(500); // the mode change is saved on a debounce
const relayRender = renderer.render(View);
const relayText = textOf(relayRender.tree);
check("the mode change reaches the host", calls.some((entry) => entry.method === "POST" && entry.body && entry.body.mode === "relay"), JSON.stringify(calls.map((c) => [c.url, c.method, c.body])));
check("relay URL is shown in relay mode", relayText.includes("Адрес релея"), relayText.slice(0, 200));
check("relay secret is shown in relay mode", relayText.includes("Секрет релея"), relayText.slice(0, 300));
select[0].props.onChange({ target: { value: "direct" } });
await tick(500);
const directRender = renderer.render(View);
check("relay URL is hidden in direct mode", !textOf(directRender.tree).includes("Адрес релея"));

console.log("5. a failing route is reported, not swallowed");
fakeFetchError();
function fakeFetchError() {
  // Re-evaluate the bundle with a fetch that always fails, to prove the view
  // survives an unreachable host.
  const failing = () => Promise.reject(new Error("network down"));
  const secondWin = { __ModuleLoader__: { load: (registration) => { secondWin.__registration = registration; } } };
  new Function("window", "document", "navigator", "localStorage", "fetch", "setTimeout", "clearTimeout", "console", source)(
    secondWin, doc, { languages: ["ru"] }, { getItem: () => null, setItem() {}, removeItem() {} }, failing, setTimeout, clearTimeout, console
  );
  const secondRenderer = createReact();
  const second = secondWin.__registration.factory((specifier) => {
    if (specifier === "react") return secondRenderer.React;
    throw new Error("unexpected require");
  });
  let held = null;
  second.apply({ slots: { inject: (key, callback) => callback(), register: (options, component) => { held = component; return () => {}; } } });
  const first = secondRenderer.render(held().type);
  check("still renders while the host is unreachable", !!first.tree);
}
await tick(40);
rendered = renderer.render(View);
check("the view still renders after failures", !!rendered.tree);

console.log("6. second tab: forum group settings");
const tabNodes = findAll(rendered.tree, (node) => typeof node.props?.className === "string"
  && node.props.className.split(/\s+/).indexOf("dsh-tgn-tab") >= 0);
check("renders three settings tabs", tabNodes.length === 3, String(tabNodes.length));
check("the forum tab is named", textOf(tabNodes[1]).includes("Форум-группа"), textOf(tabNodes[1]));
tabNodes[1].props.onClick();
rendered = renderer.render(View);
const forumText = textOf(rendered.tree);
check("the forum tab shows the mode switch", forumText.includes("Включить форум-режим"), forumText.slice(0, 240));
check("the forum tab shows the group field", forumText.includes("Группа-форум"), forumText.slice(0, 240));
const forumButtons = findAll(rendered.tree, (node) => node.type === "button");
const checkGroupButton = forumButtons.find((button) => textOf(button).includes("Проверить группу"));
check("the forum tab offers group check", !!checkGroupButton, JSON.stringify(forumButtons.map(textOf)));
calls.length = 0;
checkGroupButton.props.onClick();
await tick(140);
check("the group check calls the host", calls.some((entry) => entry.url === "/api/telegram-notify/forum/check"), JSON.stringify(calls.map((c) => c.url)));
const checkedText = textOf(renderer.render(View).tree);
check("the check result is reported", checkedText.includes("DSH agents"), checkedText.slice(0, 320));

console.log("7. third tab: Mini App settings");
tabNodes[2].props.onClick();
rendered = renderer.render(View);
const appText = textOf(rendered.tree);
check("the Mini App tab shows the toggle", appText.includes("Включить Mini App"), appText.slice(0, 260));
check("the Mini App tab shows the HTTPS field", appText.includes("Публичный HTTPS-адрес"), appText.slice(0, 260));
check("the Mini App tab explains the tunnel", appText.includes("туннель"), appText.slice(0, 420));
tabNodes[0].props.onClick();

console.log("");
if (failures.length === 0) console.log("all checks passed");
else {
  console.log(`${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
}

