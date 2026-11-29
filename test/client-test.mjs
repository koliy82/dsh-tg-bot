// Browser-half smoke test: loads lib/client.js exactly the way the DSH module
// loader does (window.__ModuleLoader__.load -> factory(require)) and checks the
// contract the shell relies on. It cannot render React, so it asserts that the
// bundle registers, that apply() wires the settings section, and that a broken
// profile (no slots service) does not throw.
//   node test/client-test.mjs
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

// The bundle's globals are supplied as function parameters below, so nothing is
// assigned onto globalThis (Node exposes some of those names as getters).
const styles = [];
const win = {
  __ModuleLoader__: { load: (registration) => { win.__registration = registration; } }
};
const doc = {
  documentElement: { lang: "ru" },
  head: { appendChild: (node) => styles.push(node) },
  querySelector: () => null,
  createElement: () => ({ setAttribute() {}, textContent: "", style: {} }),
  addEventListener() {},
  removeEventListener() {}
};
const nav = { languages: ["ru-RU", "ru", "en"] };
const store = { getItem: () => null, setItem() {}, removeItem() {} };
const noFetch = () => Promise.resolve(new Response("{}", { status: 200 }));

// The bundle is a classic script, so evaluate it in this context.
new Function("window", "document", "navigator", "localStorage", "fetch", "setTimeout", "clearTimeout", "console", source)(
  win, doc, nav, store, noFetch, setTimeout, clearTimeout, console
);

console.log("1. loader contract");
const registration = win.__registration;
check("the bundle registers itself with the module loader", !!registration);
check("registration id equals the package name", registration && registration.id === "dsh-tg-bot", registration?.id);
check("registration carries a factory", registration && typeof registration.factory === "function");

// Minimal React stand-in: enough for the view to be constructed once.
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useSyncExternalStore: () => null
};
const requireStub = (specifier) => {
  if (specifier === "react") return React;
  throw new Error(`unexpected require: ${specifier}`);
};

console.log("2. plugin exports");
const exports_ = registration.factory(requireStub);
check("inject is a list of service names", Array.isArray(exports_.inject), JSON.stringify(exports_.inject));
check("slots is a hard requirement", exports_.inject.includes("slots"), JSON.stringify(exports_.inject));
check("apply is a function", typeof exports_.apply === "function");

console.log("3. settings section registration");
let injectedKey = null;
let registered = null;
const ctx = {
  slots: {
    inject(key, callback) {
      injectedKey = key;
      // The renderer runs the callback for each life of the slot declaration.
      return callback();
    },
    register(options, component) {
      registered = { options, component };
      return () => {};
    }
  }
};
exports_.apply(ctx);
check("registers into the settings.section slot", injectedKey === "settings.section", String(injectedKey));
check("a list-slot entry carries an id", registered && registered.options.id === "dsh-tg-bot", JSON.stringify(registered?.options?.id));
check("entry carries an order", registered && typeof registered.options.order === "number");
check("label is a thunk", registered && typeof registered.options.label === "function");
check("label is Russian for a Russian UI", registered && registered.options.label() === "Telegram-уведомления", registered?.options?.label?.());
check("component is a function", registered && typeof registered.component === "function");
check("styles were injected once", styles.length === 1, String(styles.length));

console.log("4. degraded profiles stay silent");
let threw = false;
try {
  exports_.apply({ slots: undefined });
  exports_.apply({});
} catch (error) {
  threw = true;
  console.log(`     ${error.message}`);
}
check("apply tolerates a missing slots service", threw === false);

console.log("5. English fallback");
doc.documentElement.lang = "en";
check("label falls back to English", registered.options.label() === "Telegram notifications", registered.options.label());

console.log("");
if (failures.length === 0) console.log("all checks passed");
else {
  console.log(`${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
}
