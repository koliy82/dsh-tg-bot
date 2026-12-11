// dsh-tg-bot — browser half (client plugin bundle).
//
// Loaded by dsh-client-modules at /plugins/dsh-tg-bot/client.js and
// executed through the vendored cordis Loader's lazy-CJS module table
// (window.__ModuleLoader__.load). The factory body is plain CJS with require()
// resolved against the shell's module table; react is part of the platform
// base, so require("react") resolves to the shell-seeded instance.
//
// This half is only the settings page. Every trigger and every Telegram call
// lives in the host half (lib/index.js), so a notification still goes out while
// no page is open; the page reads and writes the host settings through
// /api/telegram-notify/*, which the host registers on the Web server.
//
// Bodies travel as text/plain JSON: a simple content type keeps the browser
// from sending a CORS preflight on a same-origin request.
(function (root) {
  if (!root) return;
  if (!root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== "function") return;

  root.__ModuleLoader__.load({
    id: "dsh-tg-bot",
    factory: (require) => {
  var module = { exports: {} };
  var exports = module.exports;
  Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

  var React = null;
  try { React = require("react") || null; } catch (e) { React = null; }

  var VERSION = "0.10.0";
  var NS = "dsh-tg-bot";
  var API = "/api/telegram-notify";
  var SAVE_DEBOUNCE_MS = 400;

  // ──────────────────────────── tiny helpers ─────────────────────────────
  function uiLang() {
    try {
      var lang = document.documentElement && document.documentElement.lang;
      if (typeof lang === "string" && lang) return lang.toLowerCase();
    } catch (e) {}
    try {
      if (navigator && navigator.languages && navigator.languages.length) return String(navigator.languages[0]).toLowerCase();
      if (navigator && navigator.language) return String(navigator.language).toLowerCase();
    } catch (e) {}
    return "en";
  }
  /** Russian for a Russian UI, English otherwise. */
  function L(ru, en) { return uiLang().indexOf("ru") === 0 ? ru : en; }

  function call(path, options) {
    var init = options || {};
    return fetch(API + path, {
      method: init.method || "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: init.body === undefined ? undefined : { "content-type": "text/plain;charset=UTF-8" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    }).then(function (response) {
      return response.text().then(function (text) {
        var json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        if (!response.ok) {
          var detail = json && json.description ? json.description : (json && json.error ? json.error : ("HTTP " + response.status));
          throw new Error(detail);
        }
        if (json === null) throw new Error("unreadable response");
        return json;
      });
    });
  }

  // ─────────────────────────────── styles ────────────────────────────────
  var CSS = [
    ".dsh-tgn { display:flex; flex-direction:column; gap:10px; }",
    ".dsh-tgn-row { display:flex; gap:12px; align-items:flex-start; justify-content:space-between; }",
    ".dsh-tgn-rowText { display:flex; flex-direction:column; gap:2px; min-width:0; }",
    ".dsh-tgn-label { font-size:13px; font-weight:600; }",
    ".dsh-tgn-hint { font-size:12px; opacity:.72; line-height:1.45; }",
    ".dsh-tgn-title { font-size:15px; font-weight:700; }",
    ".dsh-tgn-input, .dsh-tgn-select { min-width:260px; max-width:100%; padding:6px 8px; border-radius:6px; border:1px solid var(--dsw-alias-border-secondary, #d0d5dd); background:var(--dsw-alias-bg-layer-1, #fff); color:inherit; font:inherit; font-size:13px; box-sizing:border-box; }",
    ".dsh-tgn-input.is-wide { min-width:340px; }",
    ".dsh-tgn-actions { display:flex; gap:8px; flex-wrap:wrap; }",
    ".dsh-tgn-btn { min-height:32px; padding:0 12px; border-radius:8px; border:1px solid var(--dsw-alias-border-secondary, #d0d5dd); background:transparent; color:inherit; font:inherit; font-size:13px; cursor:pointer; }",
    ".dsh-tgn-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.05)); }",
    ".dsh-tgn-btn:disabled { opacity:.5; cursor:default; }",
    ".dsh-tgn-status { font-size:12px; font-family:ui-monospace, Consolas, monospace; white-space:pre-wrap; word-break:break-word; padding:8px 10px; border-radius:8px; background:var(--dsw-alias-bg-layer-1, #f5f6f8); border:1px solid var(--dsw-alias-border-secondary, #e4e7ec); }",
    ".dsh-tgn-status.is-ok { border-color:var(--dsw-alias-state-success-secondary, #12b76a); }",
    ".dsh-tgn-status.is-bad { border-color:var(--dsw-alias-state-error-secondary, #f04438); }",
    ".dsh-tgn-tabs { display:flex; gap:6px; border-bottom:1px solid var(--dsw-alias-border-secondary, #e4e7ec); padding-bottom:2px; }",
    ".dsh-tgn-tab { padding:6px 12px; border-radius:8px 8px 0 0; cursor:pointer; font-size:13px; font-weight:600; opacity:.65; border:1px solid transparent; border-bottom:none; }",
    ".dsh-tgn-tab:hover { opacity:.9; }",
    ".dsh-tgn-tab.is-active { opacity:1; border-color:var(--dsw-alias-border-secondary, #e4e7ec); background:var(--dsw-alias-bg-layer-1, #fff); }",
    ".dsh-tgn-foot { font-size:11px; opacity:.6; }"
  ].join("\n");
  function injectCss() {
    try {
      if (document.querySelector("style[data-plugin-css=\"" + NS + "\"]")) return;
      var style = document.createElement("style");
      style.setAttribute("data-plugin-css", NS);
      style.textContent = CSS;
      document.head.appendChild(style);
    } catch (e) {}
  }

  function statusText(result) {
    if (!result) return L("Отправок ещё не было.", "No messages sent yet.");
    var when = new Date(result.at).toLocaleTimeString();
    var channel = result.via === "relay" ? L("через релей", "via relay") : L("напрямую", "direct");
    var head = (result.ok ? "OK" : L("ОШИБКА", "ERROR")) + " · " + when + " · " + channel + " · HTTP " + result.status;
    return result.description ? head + " · " + result.description : head;
  }

  // ───────────────────────────── settings page ───────────────────────────
  function TelegramSettingsView() {
    var snapshotState = React.useState(null);
    var snapshot = snapshotState[0];
    var setSnapshot = snapshotState[1];
    var busyState = React.useState("");
    var busy = busyState[0];
    var setBusy = busyState[1];
    var noteState = React.useState("");
    var note = noteState[0];
    var setNote = noteState[1];
    var errorState = React.useState("");
    var error = errorState[0];
    var setError = errorState[1];
    var tokenDraftState = React.useState("");
    var tokenDraft = tokenDraftState[0];
    var setTokenDraft = tokenDraftState[1];
    var secretDraftState = React.useState("");
    var secretDraft = secretDraftState[0];
    var setSecretDraft = secretDraftState[1];
    var appSecretDraftState = React.useState("");
    var appSecretDraft = appSecretDraftState[0];
    var setAppSecretDraft = appSecretDraftState[1];
    var tabState = React.useState("notify");
    var tab = tabState[0];
    var setTab = tabState[1];
    var pendingRef = React.useRef({});
    var timerRef = React.useRef(0);

    function refresh() {
      return call("/config").then(function (json) {
        setSnapshot(json);
        setError("");
        return json;
      }, function (failure) {
        setError(L("Не удалось прочитать настройки: ", "Could not read the settings: ") + failure.message);
        return null;
      });
    }
    React.useEffect(function () {
      void refresh();
      // Announce this page to the host once: the timestamp it stores is the
      // trace that the browser half rendered, visible without opening a browser
      // console.
      call("/ping", { method: "POST", body: {} }).catch(function () {});
      return function () { if (timerRef.current) clearTimeout(timerRef.current); };
    }, []);

    function flush() {
      var patch = pendingRef.current;
      pendingRef.current = {};
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = 0; }
      if (Object.keys(patch).length === 0) return Promise.resolve(null);
      return call("/config", { method: "POST", body: patch }).then(function (json) {
        setSnapshot(json);
        setError("");
        return json;
      }, function (failure) {
        setError(L("Не удалось сохранить: ", "Could not save: ") + failure.message);
        return null;
      });
    }
    function patch(change) {
      setSnapshot(function (previous) {
        if (!previous) return previous;
        var settings = {};
        for (var key in previous.settings) settings[key] = previous.settings[key];
        for (var name in change) settings[name] = change[name];
        return { version: previous.version, statePath: previous.statePath, lastResult: previous.lastResult, interactive: previous.interactive, settings: settings };
      });
      for (var name in change) pendingRef.current[name] = change[name];
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(function () { void flush(); }, SAVE_DEBOUNCE_MS);
    }

    function run(kind) {
      setBusy(kind);
      setNote("");
      setError("");
      void flush().then(function () {
        var request = kind === "test" ? call("/test", { method: "POST", body: {} })
          : kind === "check" ? call("/check", { method: "POST", body: {} })
          : kind === "forum" ? call("/forum/check", { method: "POST", body: { chatId: snapshot && snapshot.settings ? snapshot.settings.forumChatId : "" } })
          : call("/chat-id", { method: "POST", body: {} });
        return request.then(function (json) {
          setBusy("");
          if (kind === "check") {
            setNote(json.ok ? L("Бот на связи: ", "Bot reachable: ") + (json.username ? "@" + json.username : "") : L("Бот не ответил: ", "Bot call failed: ") + json.description);
          } else if (kind === "chat-id") {
            setNote(json.ok ? L("chat id сохранён: ", "chat id saved: ") + json.chatId + (json.title ? " (" + json.title + ")" : "")
              : L("chat id не найден. Напиши боту /start в Telegram и нажми кнопку снова. ", "No chat id found. Send /start to the bot in Telegram, then press again. ") + (json.description || ""));
          } else if (kind === "forum") {
            setNote(json.ok
              ? L("Группа найдена: ", "Group found: ") + (json.title || json.chatId) + " · id " + json.chatId
                + (json.isForum ? L(" · Topics включены", " · Topics enabled") : L(" · Topics выключены", " · Topics disabled"))
                + (json.canManageTopics ? L(" · права на топики есть", " · topic rights ok") : L(" · нет права Manage Topics", " · no Manage Topics right"))
                + (json.botAdmin ? L(" · бот админ", " · bot is admin") : L(" · бот не админ", " · bot is not admin"))
              : L("Группа не найдена: ", "Group not found: ") + (json.description || ""));
          } else {
            setNote(json.ok ? L("Тест отправлен — проверь Telegram.", "Test sent — check Telegram.") : L("Тест не прошёл: ", "Test failed: ") + (json.lastResult && json.lastResult.description ? json.lastResult.description : ""));
          }
          return refresh();
        });
      }).catch(function (failure) {
        setBusy("");
        setError(failure.message);
      });
    }

    function saveToken() {
      var value = tokenDraft.trim();
      if (value === "") return;
      setBusy("token");
      call("/config", { method: "POST", body: { token: value } }).then(function (json) {
        setBusy("");
        setTokenDraft("");
        setSnapshot(json);
        setNote(L("Токен сохранён.", "Token saved."));
      }, function (failure) { setBusy(""); setError(failure.message); });
    }
    function saveSecret() {
      var value = secretDraft.trim();
      if (value === "") return;
      setBusy("secret");
      call("/config", { method: "POST", body: { relaySecret: value } }).then(function (json) {
        setBusy("");
        setSecretDraft("");
        setSnapshot(json);
        setNote(L("Секрет релея сохранён.", "Relay secret saved."));
      }, function (failure) { setBusy(""); setError(failure.message); });
    }
    function saveAppPassword() {
      var value = appSecretDraft;
      if (value === "") return;
      setBusy("apppass");
      call("/config", { method: "POST", body: { miniAppPassword: value } }).then(function (json) {
        setBusy("");
        setAppSecretDraft("");
        setSnapshot(json);
        setNote(L("Пароль Mini App сохранён.", "Mini App password saved."));
      }, function (failure) { setBusy(""); setError(failure.message); });
    }
    function clearAppPassword() {
      setBusy("apppass");
      call("/config", { method: "POST", body: { clearMiniAppPassword: true } }).then(function (json) {
        setBusy("");
        setSnapshot(json);
        setNote(L("Пароль Mini App удалён.", "Mini App password removed."));
      }, function (failure) { setBusy(""); setError(failure.message); });
    }

    if (snapshot === null) {
      return React.createElement("div", { className: "dsh-tgn" },
        React.createElement("div", { className: "dsh-tgn-title" }, L("Уведомления в Telegram", "Telegram notifications")),
        React.createElement("div", { className: "dsh-tgn-hint" }, error ? error : L("Читаю настройки…", "Reading the settings…")));
    }

    var settings = snapshot.settings;
    function row(labelRu, labelEn, hintRu, hintEn, control, key) {
      return React.createElement("div", { className: "dsh-tgn-row", key: key },
        React.createElement("div", { className: "dsh-tgn-rowText" },
          React.createElement("div", { className: "dsh-tgn-label" }, L(labelRu, labelEn)),
          (hintRu || hintEn) ? React.createElement("div", { className: "dsh-tgn-hint" }, L(hintRu || labelRu, hintEn || labelEn)) : null),
        control);
    }
    function toggle(key, labelRu, labelEn, hintRu, hintEn) {
      return row(labelRu, labelEn, hintRu, hintEn, React.createElement("input", {
        type: "checkbox",
        checked: settings[key] === true,
        onChange: function (event) { var change = {}; change[key] = event.target.checked; patch(change); }
      }), key);
    }
    function textInput(key, options) {
      options = options || {};
      return React.createElement("input", {
        className: "dsh-tgn-input" + (options.wide ? " is-wide" : ""),
        type: options.number ? "number" : "text",
        value: settings[key] == null ? "" : settings[key],
        spellCheck: false,
        placeholder: options.placeholder || "",
        onChange: function (event) { var change = {}; change[key] = options.number ? Number(event.target.value || 0) : event.target.value; patch(change); }
      });
    }

    var result = snapshot.lastResult;
    var statusClass = "dsh-tgn-status" + (result ? (result.ok ? " is-ok" : " is-bad") : "");
    var forumState = snapshot.interactive && snapshot.interactive.forum ? snapshot.interactive.forum : null;
    var tabs = React.createElement("div", { className: "dsh-tgn-tabs", key: "tabs" },
      React.createElement("div", {
        className: "dsh-tgn-tab" + (tab === "notify" ? " is-active" : ""),
        key: "notify",
        onClick: function () { setTab("notify"); }
      }, L("Уведомления", "Notifications")),
      React.createElement("div", {
        className: "dsh-tgn-tab" + (tab === "forum" ? " is-active" : ""),
        key: "forum",
        onClick: function () { setTab("forum"); }
      }, L("Форум-группа", "Forum group")),
      React.createElement("div", {
        className: "dsh-tgn-tab" + (tab === "app" ? " is-active" : ""),
        key: "app",
        onClick: function () { setTab("app"); }
      }, L("Mini App", "Mini App")));
    var shared = [
      note ? React.createElement("div", { className: "dsh-tgn-hint", key: "note" }, note) : null,
      error ? React.createElement("div", { className: "dsh-tgn-hint", key: "error" }, error) : null
    ];
    var notifyContent = [
      React.createElement("div", { className: "dsh-tgn-hint", key: "intro" },
        L("Сообщения уходят на те же события, что и всплывающие уведомления: запрос разрешения, подтверждение плана, вопрос модели, завершение хода. Тост остаётся, Telegram — дополнительно. Отправляет host-часть плагина, поэтому сообщение придёт даже с закрытой страницей.",
          "Messages cover the same events as the desktop toasts: approval, plan review, a model question, and turn completion. The toast stays; Telegram is additional. The host half sends, so a message arrives even with the page closed.")),
      toggle("enabled", "Включить отправку в Telegram", "Send to Telegram", "Главный выключатель плагина.", "Master switch for this plugin."),
      row("Способ отправки", "Delivery",
        "«напрямую» — DSH сам обращается к api.telegram.org; «через релей» — запрос идёт на роутер, а тот пишет в Telegram.",
        "direct — DSH itself calls api.telegram.org; relay — the request goes to the router, which calls Telegram.",
        React.createElement("select", {
          className: "dsh-tgn-select",
          value: settings.mode,
          onChange: function (event) { patch({ mode: event.target.value }); }
        },
          React.createElement("option", { value: "direct" }, L("напрямую (api.telegram.org)", "direct (api.telegram.org)")),
          React.createElement("option", { value: "relay" }, L("через релей на роутере NanoPi", "via the relay on the NanoPi router"))),
        "mode"),
      row("Токен бота (BotFather)", "Bot token (BotFather)",
        settings.hasToken ? L("Токен уже сохранён. Введи новый, чтобы заменить.", "A token is saved. Enter a new one to replace it.")
          : L("BotFather → /newbot → скопируй токен вида 123456:AA…", "BotFather → /newbot → copy the 123456:AA… token."),
        settings.hasToken ? "A token is saved. Enter a new one to replace it." : "BotFather → /newbot → copy the 123456:AA… token.",
        React.createElement("div", { className: "dsh-tgn-actions" },
          React.createElement("input", {
            className: "dsh-tgn-input is-wide",
            type: "password",
            value: tokenDraft,
            spellCheck: false,
            autoComplete: "off",
            placeholder: settings.hasToken ? L("токен сохранён", "token saved") : "123456789:AA…",
            onChange: function (event) { setTokenDraft(event.target.value); },
            onBlur: saveToken,
            onKeyDown: function (event) { if (event.key === "Enter") saveToken(); }
          }),
          React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "" || tokenDraft.trim() === "", onClick: saveToken }, L("Сохранить", "Save"))),
        "token"),
      row("chat id получателя", "Target chat id",
        "Проще всего: напиши боту /start в Telegram и нажми «Определить chat id».",
        "Easiest: send /start to the bot in Telegram and press “Detect chat id”.",
        React.createElement("div", { className: "dsh-tgn-actions" },
          React.createElement("input", {
            className: "dsh-tgn-input",
            type: "text",
            value: settings.chatId == null ? "" : settings.chatId,
            spellCheck: false,
            placeholder: "123456789",
            onChange: function (event) { patch({ chatId: event.target.value }); }
          }),
          React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "", onClick: function () { run("chat-id"); } },
            busy === "chat-id" ? L("Ищу…", "Looking…") : L("Определить chat id", "Detect chat id"))),
        "chatId"),
      React.createElement("div", { className: "dsh-tgn-actions", key: "actions" },
        React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "", onClick: function () { run("check"); } },
          busy === "check" ? L("Проверяю…", "Checking…") : L("Проверить бота", "Check bot")),
        React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "", onClick: function () { run("test"); } },
          busy === "test" ? L("Отправляю…", "Sending…") : L("Отправить тест", "Send test"))),
      settings.mode === "relay" ? row("Адрес релея", "Relay URL",
        "CGI на роутере: /cgi-bin/tgnotify.", "The CGI on the router: /cgi-bin/tgnotify.",
        textInput("relayUrl", { wide: true }), "relayUrl") : null,
      settings.mode === "relay" ? row("Секрет релея", "Relay secret",
        settings.hasRelaySecret ? L("Секрет сохранён. Введи новый, чтобы заменить.", "A secret is saved. Enter a new one to replace it.")
          : L("Совпадает с SECRET в /etc/dsh-telegram.conf на роутере.", "Matches SECRET in /etc/dsh-telegram.conf on the router."),
        "Matches SECRET in /etc/dsh-telegram.conf on the router.",
        React.createElement("div", { className: "dsh-tgn-actions" },
          React.createElement("input", {
            className: "dsh-tgn-input is-wide",
            type: "password",
            value: secretDraft,
            spellCheck: false,
            autoComplete: "off",
            placeholder: settings.hasRelaySecret ? L("секрет сохранён", "secret saved") : "",
            onChange: function (event) { setSecretDraft(event.target.value); },
            onBlur: saveSecret,
            onKeyDown: function (event) { if (event.key === "Enter") saveSecret(); }
          }),
          React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "" || secretDraft.trim() === "", onClick: saveSecret }, L("Сохранить", "Save"))),
        "relaySecret") : null,
      settings.mode === "relay" ? toggle("relayCredentials", "Передавать токен и chat id из плагина", "Send token and chat id from the plugin",
        "Включено — релей берёт данные из запроса. Выключено — релей использует свой файл конфигурации.",
        "On — the relay takes them from the request. Off — the relay uses its own config file.") : null,
      toggle("onAttention", "Слать «нужен ответ»", "Send “input needed”", "Запрос разрешения, подтверждение плана, вопрос модели.", "Approval, plan review, a model question."),
      toggle("onDone", "Слать «ход завершён»", "Send “turn finished”", "Сообщение о завершении хода.", "A message when a turn finishes."),
      toggle("interactive", "Двусторонний режим", "Two-way mode",
        "Кнопки с вариантами для вопросов и ответы реплаем: ответ уходит в ту же беседу DSH. Работает только при прямой отправке — плагин сам опрашивает Telegram.",
        "Answer buttons for questions and text replies routed back to the same DSH conversation. Direct mode only: the plugin polls Telegram itself."),
      toggle("ignoreSubagent", "Не шуметь из-за фоновых субагентов", "Mute background subagents", "Шаги субагентов — часть хода основной беседы.", "Subagent steps belong to the parent conversation's turn."),
      toggle("includeDetail", "Добавлять подробности", "Include details", "Имя инструмента или первая строка вопроса в тексте сообщения.", "The tool name or the first question line inside the message."),
      toggle("includeDoneText", "Присылать, что сделал агент", "Send what the agent did",
        "В сообщение о завершении добавляется последний ответ агента; длинный текст разбивается на несколько сообщений под лимит Telegram.",
        "The completion message carries the agent's last answer; long text is split into several Telegram-sized messages."),
      toggle("formatMarkdown", "Форматировать ответ (Markdown → Telegram)", "Format the answer (Markdown → Telegram)",
        "Заголовки, жирный, код, списки, цитаты и ссылки переносятся в оформление Telegram; если Telegram не примет разметку, текст уйдёт без неё.",
        "Headings, bold, code, lists, quotes and links become Telegram formatting; if Telegram rejects it, the text is sent plain."),
      row("Таймаут ответа из Telegram, мс", "Telegram answer timeout, ms",
        "Сколько ждать ответа на вопрос; 0 — ждать бесконечно. По умолчанию 1800000 (30 минут).",
        "How long to wait for an answer; 0 waits forever. Default 1800000 (30 minutes).",
        textInput("answerTimeoutMs", { number: true }), "answerTimeoutMs"),
      row("Пауза между сообщениями, мс", "Spacing between messages, ms", "Защита от серии сообщений подряд (по умолчанию 2500).",
        "Guards against a burst of messages (default 2500).", textInput("minIntervalMs", { number: true }), "minIntervalMs"),
      snapshot.interactive ? React.createElement("div", { className: "dsh-tgn-hint", key: "poll" },
        snapshot.interactive.enabled
          ? (snapshot.interactive.polling
            ? L("Двусторонний режим: опрос Telegram идёт.", "Two-way mode: polling Telegram.")
            : snapshot.interactive.lastPollError
              ? L("Двусторонний режим: ошибка опроса — ", "Two-way mode polling error: ") + snapshot.interactive.lastPollError
              : L("Двусторонний режим включён, но опрос не запущен: нужны токен, chat id и режим «напрямую».",
                "Two-way mode is on but polling is not running: a token, chat id and direct delivery are required."))
          : null) : null
    ];
    var forumContent = [
      React.createElement("div", { className: "dsh-tgn-hint", key: "forumIntro" },
        L("Каждая беседа DSH получает свой topic в супергруппе-форуме: агенты не смешиваются в одной ленте. Нужна супергруппа с включёнными Topics, а бот — администратор с правом «Manage Topics».",
          "Every DSH conversation gets its own topic in a forum supergroup: agents never mix in one feed. Needs Topics enabled, and the bot must be an admin with “Manage Topics”.")),
      toggle("forumTopics", "Включить форум-режим", "Enable forum mode",
        "Один агент = один топик. Выключено — уведомления идут в личный чат.",
        "One agent = one topic. Off keeps the private chat."),
      row("Группа-форум (chat id)", "Forum group chat id",
        "Вставь id группы (можно без минуса) и нажми «Проверить группу» — плагин найдёт канонический id супергруппы и проверит права бота.",
        "Paste the group id (minus optional) and press “Check group” — the plugin resolves the canonical supergroup id and verifies bot rights.",
        React.createElement("div", { className: "dsh-tgn-actions" },
          React.createElement("input", {
            className: "dsh-tgn-input is-wide",
            type: "text",
            value: settings.forumChatId == null ? "" : settings.forumChatId,
            spellCheck: false,
            placeholder: "-1001234567890",
            onChange: function (event) { patch({ forumChatId: event.target.value }); }
          }),
          React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "", onClick: function () { run("forum"); } },
            busy === "forum" ? L("Проверяю…", "Checking…") : L("Проверить группу", "Check group"))),
        "forumChatId"),
      forumState ? React.createElement("div", { className: "dsh-tgn-hint", key: "forumState" },
        L("Форум-режим: ", "Forum mode: ") + (forumState.enabled ? L("включён", "on") : L("выключен", "off"))
          + L(", топиков: ", ", topics: ") + String(forumState.topics)
          + (snapshot.interactive && snapshot.interactive.polling ? L(", опрос идёт", ", polling")
            : L(", опрос не запущен", ", polling is off"))) : null,
      forumState && forumState.recent && forumState.recent.length > 0 ? React.createElement("div", { className: "dsh-tgn-hint", key: "forumTopics" },
        L("Последние топики: ", "Recent topics: ") + forumState.recent.map(function (item) { return item.title; }).join(" · ")) : null
    ];
    var miniAppContent = [
      React.createElement("div", { className: "dsh-tgn-hint", key: "appIntro" },
        L("Mini App — чат-интерфейс внутри Telegram: список бесед, форматированные ответы и отправка сообщений. Открывается кнопкой бота. Нужен публичный HTTPS-адрес до этого DSH (туннель cloudflared/ngrok или VPS).",
          "Mini App is a chat UI inside Telegram: conversation list, formatted answers and sending messages. Opened from the bot menu. Needs a public HTTPS address for this DSH (cloudflared/ngrok tunnel or VPS).")),
      toggle("miniApp", "Включить Mini App", "Enable Mini App",
        "Добавляет в бота кнопку «DSH чаты» и открывает веб-чат внутри Telegram.",
        "Adds the “DSH chats” bot menu button and opens the web chat inside Telegram."),
      toggle("miniAppTunnel", "Запускать туннель автоматически", "Start the tunnel automatically",
        "Плагин сам запустит cloudflared, получит новый trycloudflare-адрес и обновит кнопку бота. Нужен установленный cloudflared (или путь ниже).",
        "The plugin runs cloudflared, gets a fresh trycloudflare address and updates the bot button. Needs cloudflared installed (or the path below)."),
      row("Путь к cloudflared", "cloudflared path",
        "Пусто — искать в tools/, затем в PATH. Для этой сети нужна версия 2024.8.3: новая рвёт соединение каждые ~45 секунд.",
        "Empty — look in tools/, then PATH. This network needs 2024.8.3: newer versions drop the connection every ~45s.",
        textInput("cloudflaredPath", { wide: true }), "cloudflaredPath"),
      snapshot.tunnel ? React.createElement("div", { className: "dsh-tgn-hint", key: "tunnelState" },
        L("Туннель: ", "Tunnel: ") + (snapshot.tunnel.running ? L("работает", "running") : L("не запущен", "stopped"))
          + (snapshot.tunnel.url ? " · " + snapshot.tunnel.url : "")
          + (snapshot.tunnel.error ? " · " + snapshot.tunnel.error : "")) : null,
      row("Публичный HTTPS-адрес", "Public HTTPS address",
        "Адрес туннеля или прокси до DSH, например https://abc.trycloudflare.com. Плагин добавит к нему /api/telegram-notify/app.",
        "Tunnel or proxy address of this DSH, e.g. https://abc.trycloudflare.com. The plugin appends /api/telegram-notify/app.",
        textInput("miniAppUrl", { wide: true }), "miniAppUrl"),
      row("Разрешённые Telegram user id", "Allowed Telegram user ids",
        "Через запятую. Пусто — разрешён владелец личного chat id.",
        "Comma separated. Empty — the owner of the private chat id is allowed.",
        textInput("miniAppUsers", { wide: true }), "miniAppUsers"),
      row("Логин для входа из браузера", "Browser login",
        "Пусто — подойдёт любой логин. Нужен для входа в Mini App не через Telegram (через туннель).",
        "Empty accepts any login. Used to open the Mini App outside Telegram (via the tunnel).",
        textInput("miniAppLogin", { wide: true }), "miniAppLogin"),
      row("Пароль для входа из браузера", "Browser password",
        settings.hasMiniAppPassword
          ? L("Пароль сохранён. Введи новый, чтобы заменить.", "A password is saved. Enter a new one to replace it.")
          : L("Пока не задан — вход из браузера отключён. Пароль хранится в config.json (0600) и странице не отдаётся.",
            "Not set yet — browser login is disabled. The password is kept in config.json (0600) and never sent to the page."),
        "Password is kept on the host and never returned to the page.",
        React.createElement("div", { className: "dsh-tgn-actions" },
          React.createElement("input", {
            className: "dsh-tgn-input is-wide",
            type: "password",
            value: appSecretDraft,
            spellCheck: false,
            autoComplete: "off",
            placeholder: settings.hasMiniAppPassword ? L("пароль сохранён", "password saved") : "",
            onChange: function (event) { setAppSecretDraft(event.target.value); },
            onKeyDown: function (event) { if (event.key === "Enter") saveAppPassword(); }
          }),
          React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "" || appSecretDraft === "", onClick: saveAppPassword }, L("Сохранить", "Save")),
          settings.hasMiniAppPassword ? React.createElement("button", { type: "button", className: "dsh-tgn-btn", disabled: busy !== "", onClick: clearAppPassword }, L("Удалить", "Remove")) : null),
        "miniAppPassword"),
      settings.miniApp ? React.createElement("div", { className: "dsh-tgn-hint", key: "appState" },
        L("Mini App включён. ", "Mini App is on. ")
          + (settings.miniAppUrl ? L("Кнопка бота обновляется автоматически.", "The bot menu button is updated automatically.")
            : L("Укажи HTTPS-адрес, иначе кнопка не появится.", "Set the HTTPS address or the button will not appear."))) : null
    ];
    var children = [
      React.createElement("div", { className: "dsh-tgn-title", key: "title" },
        tab === "forum" ? L("Форум-группа агентов", "Agent forum group")
          : tab === "app" ? L("Mini App (чат в Telegram)", "Mini App (chat in Telegram)")
            : L("Уведомления в Telegram", "Telegram notifications")),
      tabs
    ].concat(shared, tab === "forum" ? forumContent : tab === "app" ? miniAppContent : notifyContent, [
      React.createElement("div", { className: statusClass, key: "status" }, statusText(result)),
      React.createElement("div", { className: "dsh-tgn-foot", key: "foot" },
        "dsh-tg-bot v" + snapshot.version + L(" · настройки: ", " · settings: ") + snapshot.statePath)
    ]);
    return React.createElement("div", { className: "dsh-tgn" }, children);
  }

  // ────────────────────────────── plugin body ────────────────────────────
  var inject = ["slots"];

  function apply(ctx) {
    injectCss();
    try {
      if (React && React.createElement && ctx.slots && typeof ctx.slots.inject === "function") {
        ctx.slots.inject("settings.section", function () {
          return ctx.slots.register({
            name: "settings.section",
            id: NS,
            order: 46,
            label: function () { return L("Telegram-уведомления", "Telegram notifications"); },
            inject: function () { return {}; }
          }, function () {
            return React.createElement(TelegramSettingsView, { ctx: ctx });
          });
        });
        try { console.log("[dsh-tg-bot] settings page registered (v" + VERSION + ")"); } catch (e) {}
      }
    } catch (error) {
      try { console.warn("[dsh-tg-bot] settings page unavailable", error); } catch (e) {}
    }
  }

  exports.inject = inject;
  exports.apply = apply;
  return module.exports;
      }
    });
  })(typeof window !== "undefined" ? window : typeof self !== "undefined" ? self : null);
