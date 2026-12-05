// Tests for the AI translator: languages, streamed replies, caching and model
// requests through the assistant's agents, plus the page script and PDF
// paragraph detection. Run by bin/check, or with node tests/translate.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { runInNewContext } from "node:vm";
import { resolve } from "./_gecko.mjs";

if (nodeModule.registerHooks) {
  nodeModule.registerHooks({ resolve });
} else {
  nodeModule.register("./_gecko.mjs", import.meta.url);
}

const prefs = {
  "kit.ai.compatible-url": "http://server.test/v1",
  "browser.translations.mostRecentTargetLanguages": "en,ru",
};
globalThis.Services = {
  logins: {
    searchLoginsAsync: async () => ["anthropic", "openai", "compatible"].map(username => ({ username, password: "test-key" })),
  },
  prefs: {
    getStringPref: (name, fallback) => prefs[name] ?? fallback,
    setStringPref: (name, value) => (prefs[name] = value),
  },
  uuid: { generateUUID: () => ({ toString: () => "{00000000-0000-0000-0000-000000000000}" }) },
  locale: { appLocaleAsBCP47: "en-US" },
};
const subprocess = (globalThis.Subprocess = {});

const t = await import("../profile/chrome/resources/kit-translate/engine.sys.mjs");

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
  } catch (e) {
    failed++;
    console.error(`✗ ${name}\n  ${String(e.stack || e.message).split("\n").join("\n  ")}`);
  }
}

await check("background provider checks leave a locked password manager alone", async () => {
  const logins = Services.logins;
  let loginChecks = 0;
  Services.logins = {
    isLoggedIn: false,
    searchLoginsAsync: async () => {
      loginChecks++;
      return [];
    },
  };
  try {
    assert.deepEqual(await t.connectedProviders({ background: true }), []);
    prefs["kit.ai.claude-connected"] = "signed in";
    assert.deepEqual(await t.connectedProviders({ background: true }), ["claude"]);
    assert.equal(loginChecks, 0);
  } finally {
    delete prefs["kit.ai.claude-connected"];
    Services.logins = logins;
  }
});

await check("automatic choice requires a saved and connected provider", async () => {
  const savedOnly = { savedOnly: true };
  try {
    t.saveChoice({ provider: "compatible", model: "local:model" });
    assert.deepEqual(await t.currentChoice({}, ["compatible", "claude"], savedOnly), {
      provider: "compatible", model: "local:model",
    });
    assert.equal(await t.currentChoice({}, ["claude"], savedOnly), null);
    assert.deepEqual(await t.currentChoice({}, ["claude"]), { provider: "claude", model: "haiku" });
    delete prefs[t.PREF_MODEL];
    assert.equal(await t.currentChoice({}, ["claude"], savedOnly), null);
  } finally {
    delete prefs[t.PREF_MODEL];
  }
});

const CONNECTIONS_CHANGED = "kit-ai:connections-changed";
const LOGINS_UNLOCKED = "passwordmgr-crypto-login";

function observerBus() {
  const topics = new Map();
  return {
    addObserver(observer, topic) {
      if (!topics.has(topic)) {
        topics.set(topic, new Set());
      }
      topics.get(topic).add(observer);
    },
    removeObserver(observer, topic) {
      assert.equal(topics.get(topic)?.delete(observer), true);
    },
    notifyObservers(subject, topic, data = null) {
      for (const observer of topics.get(topic) ?? []) {
        observer(subject, topic, data);
      }
    },
    count: topic => topics.get(topic)?.size ?? 0,
  };
}

function windowFixture({ observers = observerBus(), privateWindow = false, littleWindow = false,
  connectedProviders = async () => ["compatible", "claude"] } = {}) {
  const listeners = new Map();
  const sent = [];
  const browser = {
    innerWindowID: 1,
    currentURI: { scheme: "https", spec: "https://test.invalid/" },
    messageManager: { sendAsyncMessage: (name, data) => sent.push([name, data]) },
  };
  const choiceCalls = [];
  const engine = {
    ...t,
    alwaysLanguages: () => [],
    defaultTarget: () => "ru",
    connectedProviders,
    currentChoice: async (_win, _connected, options) => {
      choiceCalls.push(options);
      return null;
    },
    saveChoice() {},
  };
  const control = () => ({
    value: "", classList: { toggle() {} }, append() {}, replaceChildren() {},
  });
  const windowEvents = new Map();
  const elements = new Map();
  const node = () => {
    const attributes = new Set();
    const events = new Map();
    return {
      ...control(),
      hasAttribute: name => attributes.has(name),
      setAttribute: name => attributes.add(name),
      toggleAttribute: (name, value) => value ? attributes.add(name) : attributes.delete(name),
      append(...children) {
        for (const child of children) {
          if (child.id) {
            elements.set(child.id, child);
          }
        }
      },
      addEventListener: (type, listener) => events.set(type, listener),
      emit: (type, event) => events.get(type)?.(event),
      hidePopup() { this.state = "closed"; },
    };
  };
  for (const id of ["page-action-buttons", "contentAreaContextMenu", "translations-button",
    "context-translate-selection", "full-page-translations-panel"]) {
    elements.set(id, node());
  }
  const root = node();
  root.toggleAttribute("zen-little-window", littleWindow);
  const window = {
    gBrowser: {}, messageManager: { addMessageListener: (name, fn) => listeners.set(name, fn) },
    addEventListener: (type, listener) => windowEvents.set(type, listener),
  };
  const context = {
    window,
    gBrowser: { selectedBrowser: browser, tabs: [{ linkedBrowser: browser }], addTabsProgressListener() {}, tabContainer: { addEventListener() {} } },
    gBrowserInit: { delayedStartupFinished: false },
    gContextMenu: { isTextSelected: true, selectionInfo: { fullText: "Translate this selection" } },
    document: { documentElement: root, getElementById: id => elements.get(id), createElementNS: node, createXULElement: node },
    Services: { ...globalThis.Services, obs: observers },
    ChromeUtils: { importESModule: spec => {
      if (spec.includes("PrivateBrowsingUtils")) {
        return { PrivateBrowsingUtils: { isWindowPrivate: () => privateWindow } };
      }
      if (spec.includes("LanguageDetector")) {
        return { LanguageDetector: { detectLanguage: async () => ({ confident: true, language: "en" }) } };
      }
      return engine;
    } },
    AbortController,
    console,
  };
  const source = readFileSync(new URL("../profile/chrome/JS/kit-translate.uc.js", import.meta.url), "utf8");
  // Call the panel's start function and render with stand-ins for the XUL controls.
  runInNewContext(source.replace(/\}\)\(\);\s*$/, `
    Object.assign(globalThis, { start, state, showPanel(browser, popup, controls) {
      panel = popup;
      panelBrowser = browser;
      panelInnerWindowId = browser.innerWindowID;
      Object.assign(ui, controls);
    } });
  })();`), context);
  return {
    browser, engine, sent, choiceCalls,
    root, elements,
    startup: () => observers.notifyObservers(window, "browser-delayed-startup-finished"),
    moveToBackground() {
      const foreground = { currentURI: { scheme: "about" } };
      context.gBrowser.tabs.push({ linkedBrowser: foreground });
      context.gBrowser.selectedBrowser = foreground;
    },
    emit: (type, event) => windowEvents.get(type)?.(event),
    start: options => context.start(browser, { to: "ru", from: "en", ...options }),
    state: () => context.state(browser),
    showPanel() {
      const popup = { state: "open", hidePopup() { this.state = "closed"; } };
      const ui = Object.fromEntries(["from", "to", "model", "always", "alwaysLabel", "status",
        "form", "connect", "original", "translate"].map(name => [name, control()]));
      ui.from.value = "en";
      ui.to.value = "ru";
      ui.model.value = "compatible:local";
      context.showPanel(browser, popup, ui);
      return { popup, ui };
    },
    page: () => listeners.get("KitTranslate:Page")({ target: browser, data: {
      innerWindowId: browser.innerWindowID, lang: "en",
      sample: "A page with enough text to translate.",
    } }),
    batch: data => listeners.get("KitTranslate:Batch")({ target: browser, data }),
  };
}

await check("provider changes switch the translator in open regular and Little Zen windows", async () => {
  const observers = observerBus();
  let providers = [];
  const connectedProviders = async options => {
    assert.equal(options?.background, true);
    return providers;
  };
  const windows = [false, true].map(littleWindow => windowFixture({ observers, littleWindow, connectedProviders }));
  const settled = () => new Promise(resolve => setImmediate(resolve));
  const changed = () => observers.notifyObservers(null, CONNECTIONS_CHANGED);
  const verify = useAI => {
    for (const { root, elements, emit } of windows) {
      const menu = elements.get("contentAreaContextMenu");
      menu.emit("popupshowing", { target: menu });
      assert.equal(root.hasAttribute("kit-translate-ai"), useAI);
      assert.equal(elements.get("kit-translate-button").hidden, !useAI);
      assert.equal(elements.get("kit-translate-selection").hidden, !useAI);
      let blocked = false;
      emit("TranslationsParent:OfferTranslation", { stopPropagation() { blocked = true; } });
      assert.equal(blocked, useAI);
      // Firefox remains responsible for its own hidden attributes.
      assert.equal(elements.get("translations-button").hidden, true);
      assert.equal(elements.get("context-translate-selection").hidden, false);
    }
  };
  for (const f of windows) {
    f.elements.get("translations-button").hidden = true;
    f.elements.get("context-translate-selection").hidden = false;
    f.elements.get("full-page-translations-panel").state = "open";
    f.startup();
  }
  verify(false);
  await settled();
  providers = ["claude", "openai"];
  changed();
  await settled();
  verify(true);
  for (const f of windows) {
    assert.equal(f.elements.get("full-page-translations-panel").state, "closed");
  }
  providers = ["openai"];
  changed();
  await settled();
  verify(true);
  providers = [];
  changed();
  await settled();
  verify(false);
  providers = ["openai"];
  observers.notifyObservers(null, LOGINS_UNLOCKED);
  await settled();
  verify(true);
  for (const f of windows) {
    f.emit("unload");
  }
  assert.equal(observers.count(CONNECTIONS_CHANGED), 0);
  assert.equal(observers.count(LOGINS_UNLOCKED), 0);
});

await check("startup uses Firefox pending a provider check and ignores stale results", async () => {
  const observers = observerBus();
  const checks = [];
  const f = windowFixture({ observers, connectedProviders: () => new Promise(resolve => checks.push(resolve)) });
  const settled = () => new Promise(resolve => setImmediate(resolve));
  f.startup();
  assert.equal(f.elements.get("kit-translate-button").hidden, true);
  assert.equal(f.root.hasAttribute("kit-translate-ai"), false);
  checks.shift()(["claude"]);
  await settled();
  assert.equal(f.root.hasAttribute("kit-translate-ai"), true);
  observers.notifyObservers(null, CONNECTIONS_CHANGED);
  observers.notifyObservers(null, CONNECTIONS_CHANGED);
  checks.pop()([]);
  await settled();
  checks.pop()(["claude"]);
  await settled();
  assert.equal(f.root.hasAttribute("kit-translate-ai"), false);
  assert.equal(f.elements.get("kit-translate-button").hidden, true);
});

await check("private windows leave Firefox's translator to Firefox", () => {
  const observers = observerBus();
  let providerChecks = 0;
  const f = windowFixture({ observers, privateWindow: true, connectedProviders: async () => {
    providerChecks++;
    return ["claude"];
  } });
  f.startup();
  assert.equal(f.elements.has("kit-translate-button"), false);
  assert.equal(f.elements.has("kit-translate-selection"), false);
  assert.equal(f.root.hasAttribute("kit-translate-ai"), false);
  assert.equal(observers.count(CONNECTIONS_CHANGED), 0);
  assert.equal(providerChecks, 0);
});

await check("a start waiting for a model cannot cross a navigation or same-URL reload", async () => {
  for (const uri of ["file:///new.md", "https://test.invalid/"]) {
    const f = windowFixture();
    const pending = f.start({ manual: true, shownModel: "claude:haiku" });
    f.browser.innerWindowID++;
    f.browser.currentURI = { scheme: uri.split(":")[0], spec: uri };
    await pending;
    assert.equal(f.sent.length, 0, uri);
  }
});

await check("Always translate and sticky tabs skip local files, but Translate can start one", async () => {
  for (const sticky of [true, false]) {
    const f = windowFixture();
    if (sticky) {
      await f.start({ manual: true, shownModel: "compatible:local" });
      assert.equal(f.sent.pop()?.[0], "KitTranslate:Start");
    } else {
      f.engine.alwaysLanguages = () => ["en"];
    }
    f.browser.innerWindowID++;
    f.browser.currentURI = { scheme: "file", spec: "file:///test.md" };
    const calls = f.choiceCalls.length;
    await f.page();
    assert.equal(f.choiceCalls.length, calls);
    assert.equal(f.sent.length, 0);
    await f.start({ manual: true, shownModel: "compatible:local" });
    assert.equal(f.sent[0][0], "KitTranslate:Start");
    assert.equal(f.sent[0][1].innerWindowId, f.browser.innerWindowID);
  }
});

await check("an automatic web start asks only for the saved provider", async () => {
  const f = windowFixture();
  f.engine.alwaysLanguages = () => ["en"];
  await f.page();
  assert.equal(f.choiceCalls[0]?.savedOnly, true);
  assert.equal(f.sent.length, 0);
});

await check("the first manual start remembers the model shown in the panel", async () => {
  const f = windowFixture();
  f.engine.currentChoice = async () => ({ provider: "claude", model: "haiku" });
  const saved = [];
  f.engine.saveChoice = choice => saved.push(choice);
  await f.start({ manual: true, shownModel: "compatible:local" });
  assert.equal(f.sent[0][1].model, "compatible:local");
  assert.deepEqual(saved, [{ provider: "compatible", model: "local" }]);
});

await check("a disconnected model shown in the panel cannot fall back on click", async () => {
  const f = windowFixture();
  f.engine.connectedProviders = async () => ["claude"];
  f.engine.currentChoice = async () => ({ provider: "claude", model: "haiku" });
  f.engine.providerModels = async () => [{ id: "haiku", name: "Haiku" }];
  const { popup, ui } = f.showPanel();
  await f.start({ manual: true, shownModel: "compatible:local" });
  assert.equal(f.sent.length, 0);
  assert.match(f.state().error, /model shown is no longer available/);
  assert.match(ui.status.textContent, /model shown is no longer available/);
  assert.equal(popup.state, "open");
  assert.equal(ui.model.value, "claude:haiku");
  await f.start({ manual: true, shownModel: ui.model.value });
  assert.equal(f.sent[0][1].model, "claude:haiku");
  assert.equal(popup.state, "closed");
});

await check("batches keep the start's model and ignore an old document", async () => {
  const f = windowFixture();
  f.engine.alwaysLanguages = () => ["en"];
  f.engine.currentChoice = async () => ({ provider: "compatible", model: "local:model" });
  await f.page();
  const [[message, start]] = f.sent;
  assert.equal(message, "KitTranslate:Start");
  assert.equal(start.manual, false);
  const choices = [];
  f.engine.currentChoice = async () => ({ provider: "claude", model: "haiku" });
  f.engine.translateSegments = async ({ choice }) => { choices.push(choice); return []; };
  await f.batch({ ...start, id: 1, segments: ["Page text."] });
  f.browser.innerWindowID++;
  await f.batch({ ...start, id: 2, segments: ["Stale text."] });
  assert.deepEqual(choices, [{ provider: "compatible", model: "local:model" }]);
});

await check("an aborted Claude launch kills the process before writing page text", async () => {
  const controller = new AbortController();
  let starting;
  const started = new Promise(resolve => { starting = resolve; });
  let launched;
  const launch = new Promise(resolve => { launched = resolve; });
  let writes = 0;
  let kills = 0;
  globalThis.ChromeUtils = { importESModule: () => ({
    KitAI: { findClaude: async () => "/test/claude", searchPath: () => "/test" },
  }) };
  globalThis.PathUtils = { tempDir: "/test" };
  subprocess.call = () => {
    starting();
    return launch;
  };
  try {
    const request = t.complete({ provider: "claude", model: "haiku", instructions: "", input: "Page text.",
      signal: controller.signal });
    await started;
    controller.abort();
    launched({
      kill: () => { kills++; },
      stdin: { write: () => { writes++; }, close() {} },
      stdout: { read: async () => null },
      stderr: { read: async () => null },
      wait: async () => ({ exitCode: 0 }),
    });
    await assert.rejects(request, { name: "AbortError" });
    assert.equal(writes, 0);
    assert.equal(kills, 1);
  } finally {
    delete subprocess.call;
    delete globalThis.ChromeUtils;
    delete globalThis.PathUtils;
  }
});

// A provider that streams a reply, given as text pieces, in its own format.
function server(format, pieces) {
  const requests = [];
  const frame = {
    chat: text => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    responses: text => `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
    anthropic: text =>
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
  }[format];
  const start = {
    chat: "",
    responses: "",
    anthropic: `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
  }[format];
  const fetch = async (url, { body, signal }) => {
    requests.push({ url, body: JSON.parse(body) });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(start));
        for (const piece of pieces) {
          controller.enqueue(encoder.encode(frame(piece)));
        }
        if (format === "chat") {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      },
    });
    signal?.throwIfAborted();
    return new Response(stream, { status: 200 });
  };
  return { requests, win: { fetch, AbortController } };
}

// ---------------------------------------------------------------- languages

await check("language tags are brought to the menus' codes", () => {
  assert.equal(t.normalizeLanguage("en-US"), "en");
  assert.equal(t.normalizeLanguage("ru"), "ru");
  assert.equal(t.normalizeLanguage("zh"), "zh-Hans");
  assert.equal(t.normalizeLanguage("zh-TW"), "zh-Hant");
  assert.equal(t.normalizeLanguage("zh-Hant-HK"), "zh-Hant");
  assert.equal(t.normalizeLanguage("iw"), "he");
  assert.equal(t.normalizeLanguage("no"), "nb");
  assert.equal(t.normalizeLanguage("pt_BR"), "pt");
  assert.equal(t.normalizeLanguage("un"), "", "the detector's 'unknown'");
  assert.equal(t.normalizeLanguage(""), "");
  assert.equal(t.normalizeLanguage("not a tag!"), "");
  assert.ok(t.sameLanguage("en-GB", "en"));
  assert.ok(!t.sameLanguage("", "en"), "an unknown language is not the target");
  assert.ok(!t.sameLanguage("zh-Hans", "zh-Hant"));
  assert.equal(t.languageName("ru"), "Russian");
});

await check("the target language: the panel's, then Firefox's last one", () => {
  assert.equal(t.defaultTarget(), "ru", "the last of Firefox's recent target languages");
  prefs["kit.translate.to"] = "de";
  assert.equal(t.defaultTarget(), "de");
  delete prefs["kit.translate.to"];
});

await check("'Always translate' adds and removes a language", () => {
  t.setAlways("en-US", true);
  t.setAlways("de", true);
  t.setAlways("en", true);
  assert.deepEqual(t.alwaysLanguages(), ["de", "en"]);
  t.setAlways("de", false);
  assert.deepEqual(t.alwaysLanguages(), ["en"]);
  delete prefs["kit.translate.always"];
});

// ---------------------------------------------------------------- the reply

await check("segments are taken as their closing tags arrive, split anywhere", () => {
  const got = [];
  const reader = new t.SegmentReader(3, (i, text) => got.push([i, text]));
  const reply = "<s1>Привет, <t1>мир</t1></s1>\n<s2>Два</s2>\n<s3>Три <x2/> и всё</s3>";
  for (let i = 0; i < reply.length; i += 4) {
    reader.push(reply.slice(i, i + 4));
    if (i === 28) {
      assert.deepEqual(got, [[0, "Привет, <t1>мир</t1>"]], "the first segment arrives before the reply ends");
    }
  }
  reader.end();
  assert.deepEqual(got, [
    [0, "Привет, <t1>мир</t1>"],
    [1, "Два"],
    [2, "Три <x2/> и всё"],
  ]);
  assert.deepEqual(reader.missing(), []);
});

await check("what the model left out or got wrong is reported, not invented", () => {
  const got = [];
  const reader = new t.SegmentReader(3, (i, text) => got.push([i, text]));
  reader.push("```\n<s1>Один</s1>\n<s1>Again</s1>\n<s9>Extra</s9>\n<s3>Три, без конца");
  reader.end();
  assert.deepEqual(got, [
    [0, "Один"],
    [2, "Три, без конца"],
  ]);
  assert.deepEqual(reader.missing(), [1]);
});

await check("a single segment sent back without its tag still counts", () => {
  const got = [];
  const reader = new t.SegmentReader(1, (i, text) => got.push(text));
  reader.push("Войти");
  reader.end();
  assert.deepEqual(got, ["Войти"]);
});

await check("the batch goes as numbered lines", () => {
  assert.equal(t.batchInput(["a &lt; b", "<t1>c</t1>"]), "<s1>a &lt; b</s1>\n<s2><t1>c</t1></s2>");
  const prompt = t.pagePrompt({ to: "ru", from: "en", title: "Docs", host: "example.com" });
  assert.match(prompt, /into Russian/);
  assert.match(prompt, /"Docs" on example\.com, mostly in English/);
  assert.match(t.textPrompt({ to: "de" }), /into German/);
});

// ---------------------------------------------------------------- requests

await check("a page batch through an OpenAI-compatible server: no tools, streamed, then cached", async () => {
  const fake = server("chat", ["<s1>При", "вет</s1>\n<s2><t1>Ссылка</t1> тут</s2>"]);
  const choice = { provider: "compatible", model: "some/model" };
  const segments = ["Hello", "<t1>Link</t1> here"];
  const got = [];
  const missing = await t.translateSegments({
    win: fake.win,
    choice,
    to: "ru",
    from: "en",
    title: "T",
    host: "h.test",
    segments,
    onSegment: (i, text) => got.push([i, text]),
  });
  assert.deepEqual(missing, []);
  assert.deepEqual(got, [
    [0, "Привет"],
    [1, "<t1>Ссылка</t1> тут"],
  ]);
  const { body, url } = fake.requests[0];
  assert.equal(url, "http://server.test/v1/chat/completions");
  assert.equal(body.model, "some/model");
  assert.ok(!("tools" in body) && !("tool_choice" in body), "a server refuses tool_choice without tools");
  assert.equal(body.messages[0].role, "system");
  assert.match(body.messages[0].content, /into Russian/);
  assert.equal(body.messages[1].content, "<s1>Hello</s1>\n<s2><t1>Link</t1> here</s2>");

  // the same text again: from the cache, and only what is new goes to the model
  const again = server("chat", ["<s1>Новое</s1>"]);
  const got2 = [];
  await t.translateSegments({
    win: again.win,
    choice,
    to: "ru",
    segments: ["Hello", "New"],
    onSegment: (i, text) => got2.push([i, text]),
  });
  assert.deepEqual(got2, [
    [0, "Привет"],
    [1, "Новое"],
  ]);
  assert.equal(again.requests.length, 1);
  assert.equal(again.requests[0].body.messages[1].content, "<s1>New</s1>");
});

await check("ChatGPT-style requests (OpenAI API): no tool fields, low effort, full-length text", async () => {
  const fake = server("responses", ["<s1>Hallo</s1>"]);
  const got = [];
  await t.translateSegments({
    win: fake.win,
    choice: { provider: "openai", model: "gpt-test-mini" },
    to: "de",
    segments: ["Hi there"],
    onSegment: (i, text) => got.push(text),
  });
  assert.deepEqual(got, ["Hallo"]);
  const { body } = fake.requests[0];
  assert.ok(!("tools" in body) && !("tool_choice" in body) && !("parallel_tool_calls" in body));
  assert.equal(body.reasoning.effort, "low");
  assert.equal(body.text.verbosity, "medium", "a translation must not be shortened");
});

await check("Anthropic requests: no tool list", async () => {
  const fake = server("anthropic", ["Bonjour", " le monde"]);
  const out = [];
  const text = await t.translateText({
    win: fake.win,
    choice: { provider: "anthropic", model: "claude-haiku-5-5" },
    to: "fr",
    text: "Hello world",
    onText: whole => out.push(whole),
  });
  assert.equal(text, "Bonjour le monde");
  assert.deepEqual(out, ["Bonjour", "Bonjour le monde"]);
  const { body } = fake.requests[0];
  assert.ok(!("tools" in body));
  assert.match(body.system[0].text, /into French/);
});

await check("a stopped translation ends with an AbortError", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    t.translateText({
      win: server("chat", ["x"]).win,
      choice: { provider: "compatible", model: "m" },
      to: "ru",
      text: "Hi",
      signal: controller.signal,
    }),
    { name: "AbortError" }
  );
});

await check("the choice of model: the saved one if connected, else the first connection", async () => {
  prefs["kit.translate.model"] = "anthropic:claude-sonnet-5-5";
  assert.deepEqual(await t.currentChoice(null, ["chatgpt", "anthropic"]), { provider: "anthropic", model: "claude-sonnet-5-5" });
  prefs["kit.translate.model"] = "claude:haiku";
  assert.deepEqual(await t.currentChoice(null, ["compatible"]), { provider: "compatible", model: "" });
  prefs["kit.ai.compatible-model"] = "vendor/model";
  assert.deepEqual(await t.currentChoice(null, ["compatible"]), { provider: "compatible", model: "vendor/model" });
  assert.equal(await t.currentChoice(null, []), null);
  assert.equal(t.defaultModel("chatgpt", [{ id: "big" }, { id: "big-mini" }]), "big-mini");
  assert.equal(t.defaultModel("claude", []), "haiku");
  delete prefs["kit.translate.model"];
  delete prefs["kit.ai.compatible-model"];
});

// ---------------------------------------------------------------- the page script

const page = await import("../profile/chrome/resources/kit-translate/page.sys.mjs");
const { encode, decode, readPiece } = page.lineTextCodec();

await check("preserved line breaks have a one-line representation and decode exactly", () => {
  const separators = ["\n", "\n\n", "\r\n", " \n\t \r  ", "\u2028", "\u2029"];
  for (const separator of separators) {
    const original = "Text <br/> & links" + separator + "more text";
    const { source, breaks } = encode(original);
    assert.doesNotMatch(source, /[\r\n\u2028\u2029]/);
    assert.match(source, /&lt;br\/&gt; &amp; links<br\/>/);
    assert.equal(breaks.join(""), separator);
    assert.equal(decode(source, breaks), original);
  }
});

await check("pieces end at paragraphs first, then at sentences or a safe text offset", () => {
  const split = (source, limit) => {
    const offsets = [0, ...page.splitLineText(source, limit)];
    const pieces = offsets.slice(1).map((end, i) => source.slice(offsets[i], end));
    assert.ok(pieces.every(s => s.length && s.length <= limit + 1));
    assert.equal(pieces.join(""), source);
    return pieces;
  };
  assert.deepEqual(split("Short paragraph.\r\n\r\nFirst sentence. Second sentence. Last.", 26), [
    "Short paragraph.\r\n\r\n", "First sentence. ", "Second sentence. Last.",
  ]);
  assert.deepEqual(split("123456789😀abcdefghijk", 10), ["123456789😀", "abcdefghij", "k"]);
});

await check("the page prompt and reply reader keep line breaks through streaming and the cache", async () => {
  const { source, breaks } = encode("Top < line.\r\n\r\n  Bottom & line.");
  const input = "<t0>" + source + "</t0><x1/><t2>Link</t2>";
  const translated = "<t0>Oben &lt; Zeile.<br/><br/>Unten &amp; Zeile.</t0><x1/><t2>Verweis</t2>";
  const choice = { provider: "compatible", model: "test" };
  const bad = server("chat", ["<s1>", translated.replace("<br/><br/>", "<br/>"), "</s1>"]);
  const cut = translated.indexOf("<br/>") + 2;
  const good = server("chat", ["<s1>" + translated.slice(0, cut), translated.slice(cut), "</s1>"]);
  const got = [];
  const run = win => t.translateSegments({
    win, choice, to: "de", from: "en", segments: [input],
    onSegment: (i, text) => got.push([i, text]),
  });
  assert.deepEqual(await run(bad.win), [0], "a reply that drops a break leaves the piece missing");
  assert.deepEqual(got, []);
  assert.deepEqual(await run(good.win), [], "the malformed reply was not cached");
  const { body } = good.requests[0];
  assert.match(body.messages[0].content, /<br\/> is a line break/);
  assert.match(body.messages[0].content, /write the whole reply segment on one line/);
  assert.equal(body.messages[1].content, "<s1>" + input + "</s1>");
  assert.doesNotMatch(body.messages[1].content, /[\r\n]/);
  assert.deepEqual(got, [[0, translated]]);
  const [lines, link] = readPiece(input, got[0][1]);
  assert.equal(decode(lines, breaks), "Oben < Zeile.\r\n\r\n  Unten & Zeile.");
  assert.equal(link, "Verweis");
  assert.equal(readPiece(input, translated.replace("Unten &amp; Zeile.", "")), null);
  assert.equal(readPiece(input, translated.replace("<x1/>", "")), null);
  assert.deepEqual(await run({}), [], "a valid reply is cached by the encoded source");
  assert.deepEqual(got, [[0, translated], [0, translated]]);
});

await check("inverted inline nesting is missing from the batch and can be retried", async () => {
  const source = "Try <t1>outer <t2>middle <t3>inner</t3></t2></t1>.";
  const rejected = "<t2>MIDDLE</t2> <t3>INNER <t1>OUTER</t1></t3>.";
  const translated = "OK <t1>OUTER <t2>MIDDLE <t3>INNER</t3></t2></t1>.";
  const got = [];
  const run = text => t.translateSegments({
    win: server("chat", ["<s1>" + text + "</s1>"]).win,
    choice: { provider: "compatible", model: "test" },
    to: "de", from: "en", segments: [source],
    onSegment: (i, reply) => got.push([i, reply]),
  });
  assert.deepEqual(await run(rejected), [0]);
  assert.deepEqual(got, []);
  assert.deepEqual(await run(translated), []);
  assert.deepEqual(got, [[0, translated]]);
});

// Run the actual frame script and deliver model replies and observer callbacks
// on demand. Text writes produce mutation records just as they do in a tab.
function pageFixture() {
  const messages = new Map();
  const sent = [];
  const timers = [];
  const errors = [];
  let writes = 0;
  let intersection;
  let observer;
  let observedRoot;
  const doc = { title: "Test page", location: { protocol: "https:", host: "test.invalid" } };
  const win = {
    document: doc,
    location: doc.location,
    windowGlobalChild: { innerWindowId: 1 },
    innerHeight: 800,
    getComputedStyle: node => node.style,
    IntersectionObserver: class {
      constructor(callback) { intersection = callback; }
      observe() {}
      disconnect() {}
    },
    MutationObserver: class {
      records = [];
      constructor(callback) {
        this.callback = callback;
        observer = this;
      }
      observe(root) { observedRoot = root; }
      disconnect() { this.takeRecords(); }
      takeRecords() { return this.records.splice(0); }
    },
  };
  doc.defaultView = win;

  function element(localName, style, ...children) {
    const updateChildren = () => {
      node.firstChild = children[0];
      node.firstElementChild = children.find(child => child.nodeType === 1);
      children.forEach((child, i) => {
        child.parentNode = node;
        child.nextSibling = children[i + 1];
        child.nextElementSibling = children.slice(i + 1).find(n => n.nodeType === 1);
      });
    };
    const node = {
      nodeType: 1, localName, style, ownerDocument: doc, isConnected: true,
      namespaceURI: "http://www.w3.org/1999/xhtml",
      classList: { contains: () => false },
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
      get textContent() { return children.map(child => child.textContent).join(""); },
      contains(other) {
        for (let n = other; n; n = n.parentNode) {
          if (n === this) {
            return true;
          }
        }
        return false;
      },
      insertBefore(child, before) {
        if (child.contains?.(this)) {
          throw new DOMException("Cannot insert an ancestor", "HierarchyRequestError");
        }
        if (child === before) {
          return;
        }
        child.parentNode?.removeChild(child);
        const i = before == null ? children.length : children.indexOf(before);
        assert.ok(i >= 0);
        children.splice(i, 0, child);
        writes++;
        updateChildren();
        observer.records.push({ type: "childList", target: this, addedNodes: [child], removedNodes: [] });
      },
      removeChild(child) {
        const i = children.indexOf(child);
        assert.ok(i >= 0);
        children.splice(i, 1);
        writes++;
        child.parentNode = child.nextSibling = child.nextElementSibling = null;
        updateChildren();
        observer.records.push({ type: "childList", target: this, addedNodes: [], removedNodes: [child] });
      },
      replaceChildren(...nodes) {
        while (children.length) {
          this.removeChild(children[0]);
        }
        nodes.forEach(child => this.insertBefore(child, null));
      },
      remove() { this.parentNode?.removeChild(this); },
    };
    updateChildren();
    return node;
  }

  function text(value) {
    return {
      nodeType: 3, ownerDocument: doc,
      get textContent() { return value; },
      get nodeValue() { return value; },
      set nodeValue(text) {
        value = text;
        writes++;
        observer.records.push({ type: "characterData", target: this });
      },
      remove() { this.parentNode?.removeChild(this); },
    };
  }
  doc.createTextNode = text;

  const send = (name, data) => messages.get("KitTranslate:" + name)(data);
  const intersect = (...targets) => intersection(targets.map(target => ({ target, isIntersecting: true })));
  const request = { from: "en", to: "ru", model: "test", manual: true, innerWindowId: 1 };
  return {
    doc, win, element, text, send, intersect, errors, request,
    writes: () => writes,
    observedRoot: () => observedRoot,
    batches: () => sent.filter(([name]) => name === "KitTranslate:Batch").map(([, batch]) => batch),
    flushMutations() {
      const records = observer.takeRecords();
      if (records.length) {
        observer.callback(records);
      }
      timers.splice(0).forEach(fn => fn());
    },
    mount(...containers) {
      doc.body = element("body", { display: "block", whiteSpace: "normal" }, ...containers);
      const run = new Function("env", "console", "(" + page.pageScript + ")(env)");
      run({
        lineTextCodec: new Function("return (" + page.lineTextCodec + ")")(),
        splitLineText: new Function("return (" + page.splitLineText + ")")(),
        listen: (name, fn) => messages.set(name, fn),
        send: (name, data) => sent.push([name, data]),
        on() {},
        window: () => win,
        isPrivate: () => false,
        setTimeout: fn => timers.push(fn),
        clearTimeout: () => { timers.length = 0; },
      }, { error: (...args) => errors.push(args.at(-1)) });
    },
    start(...containers) {
      this.mount(...containers);
      send("Start", request);
      intersect(...containers);
    },
  };
}

await check("disconnect blocks new page batches and restores translated tabs in every window", async () => {
  const settled = () => new Promise(resolve => setImmediate(resolve));
  for (const remaining of [[], ["compatible"]]) {
    const observers = observerBus();
    let providers = ["claude", ...remaining];
    let finishRefresh;
    let refresh = null;
    const connectedProviders = async () => refresh ?? providers;
    const windows = [];
    for (const littleWindow of [false, true]) {
      const f = windowFixture({ observers, littleWindow, connectedProviders });
      f.startup();
      await settled();
      assert.equal(f.sent.shift()[0], "KitTranslate:Probe");
      await f.start({ manual: true, shownModel: "claude:haiku" });
      const [startMessage, start] = f.sent.shift();
      assert.equal(startMessage, "KitTranslate:Start");

      const frame = pageFixture();
      const style = { display: "block", whiteSpace: "normal" };
      const first = frame.element("p", style, frame.text("Original first paragraph."));
      const later = frame.element("p", style, frame.text("Original later paragraph."));
      frame.mount(first, later);
      frame.send("Start", start);
      frame.intersect(first);
      const [batch] = frame.batches();
      const calls = [];
      f.engine.translateSegments = async ({ segments, signal, onSegment }) => {
        calls.push({ segments, signal });
        onSegment(0, "Translated paragraph.");
        if (calls.length === 1) {
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        }
        return [];
      };
      const inFlight = f.batch(batch);
      const [resultMessage, result] = f.sent.shift();
      assert.equal(resultMessage, "KitTranslate:Result");
      frame.send("Result", result);
      assert.equal(first.textContent, "Translated paragraph.");
      frame.send("Restore", { innerWindowId: start.innerWindowId + 1 });
      assert.equal(first.textContent, "Translated paragraph.", "another document's restore was applied");
      if (!littleWindow) {
        f.moveToBackground();
      }
      windows.push({ f, frame, first, later, calls, inFlight });
    }

    providers = remaining;
    refresh = new Promise(resolve => { finishRefresh = resolve; });
    observers.notifyObservers(null, CONNECTIONS_CHANGED, "claude");
    for (const { f, frame, first, later, calls } of windows) {
      frame.intersect(later); // scroll before the frame receives Restore
      assert.equal(frame.batches().length, 2);
      await f.batch(frame.batches()[1]);
      assert.equal(calls.length, 1, "the disconnected provider received a later batch");
      assert.equal(calls[0].signal.aborted, true);
      const [restoreMessage, restore] = f.sent.shift();
      assert.equal(restoreMessage, "KitTranslate:Restore");
      frame.send("Restore", restore);
      assert.equal(first.textContent, "Original first paragraph.");
      assert.equal(later.textContent, "Original later paragraph.");
      assert.equal(f.sent.length, 0, "a canceled request sent a late reply");
    }
    finishRefresh(providers);
    await settled();
    for (const { f, inFlight } of windows) {
      await inFlight;
      assert.equal(f.root.hasAttribute("kit-translate-ai"), remaining.length > 0);
    }
  }
});

await check("a frame rejects a stale start and requires a manual start for a local file", () => {
  const f = pageFixture();
  const p = f.element("p", { display: "block", whiteSpace: "normal" }, f.text("Local content."));
  f.mount(p);
  f.win.windowGlobalChild.innerWindowId++;
  f.doc.location.protocol = "file:";
  f.send("Start", f.request);
  assert.equal(f.observedRoot(), undefined, "the start was for the prior document");
  const current = { ...f.request, innerWindowId: f.win.windowGlobalChild.innerWindowId };
  f.send("Start", { ...current, manual: false });
  assert.equal(f.observedRoot(), undefined, "an automatic start cannot read a local file");
  f.send("Start", current);
  f.intersect(p);
  assert.deepEqual(f.batches()[0].segments, ["Local content."]);
});

await check("the PDF viewer is recognized by its principal or legacy MIME type", () => {
  for (const [mime, origin, isPdf] of [
    ["text/html", "resource://pdf.js", true],
    ["application/pdf", "https://test.invalid", true],
    ["text/html", "https://test.invalid", false],
  ]) {
    const f = pageFixture();
    const viewer = f.element("div", { display: "block", whiteSpace: "normal" });
    f.doc.contentType = mime;
    f.doc.nodePrincipal = { originNoSuffix: origin };
    f.doc.getElementById = id => id === "viewer" ? viewer : null;
    f.doc.querySelectorAll = () => []; // pdf.js has yet to draw a page
    f.mount(viewer);
    f.send("Start", f.request);
    assert.ok(f.observedRoot() === (isPdf ? viewer : f.doc.body), `${mime} ${origin}`);
  }
});

await check("an inverted inline reply leaves the original paragraph intact", () => {
  const f = pageFixture();
  const inline = { display: "inline", whiteSpace: "normal" };
  const lead = f.text("Before ");
  const outerText = f.text("outer ");
  const innerText = f.text("inner");
  const inner = f.element("em", inline, innerText);
  const outer = f.element("a", inline, outerText, inner);
  const tail = f.text(" after.");
  const original = "Before outer inner after.";
  const paragraph = f.element("p", { display: "block", whiteSpace: "normal" }, lead, outer, tail);
  f.start(paragraph);
  const [batch] = f.batches();
  assert.deepEqual(batch.segments, ["Before <t1>outer <t2>inner</t2></t1> after."]);
  f.send("Result", { id: batch.id, i: 0, text: "Changed <t2>INNER <t1>OUTER</t1></t2> tail." });
  assert.deepEqual(f.errors, []);
  assert.equal(paragraph.textContent, original);
  assert.equal(paragraph.firstChild, lead);
  assert.equal(lead.nextSibling, outer);
  assert.equal(outer.nextSibling, tail);
  assert.equal(outer.firstChild, outerText);
  assert.equal(outerText.nextSibling, inner);
  assert.equal(inner.firstChild, innerText);
  f.send("Restore");
  assert.equal(paragraph.textContent, original);
});

await check("an inline inversion after moving a nested element leaves the paragraph untouched", () => {
  const f = pageFixture();
  const inline = { display: "inline", whiteSpace: "normal" };
  const inner = f.element("em", inline, f.text("inner"));
  const middle = f.element("span", inline, f.text("middle "), inner);
  const outer = f.element("a", inline, f.text("outer "), middle);
  const child = f.element("strong", inline, f.text("child"));
  const pair = f.element("span", inline, f.text("pair "), child);
  const paragraph = f.element("p", { display: "block", whiteSpace: "normal" },
    f.text("Before "), outer, f.text(" and "), pair, f.text(" after."));
  f.start(paragraph);
  const [batch] = f.batches();
  assert.deepEqual(batch.segments, ["Before <t1>outer <t2>middle <t3>inner</t3></t2></t1> and <t4>pair <t5>child</t5></t4> after."]);
  f.send("Result", { id: batch.id, i: 0, text: "Changed <t2>MIDDLE</t2> <t3>INNER <t1>OUTER</t1></t3> and <t5>CHILD <t4>PAIR</t4></t5> tail." });
  assert.equal(f.writes(), 0);
  assert.equal(paragraph.textContent, "Before outer middle inner and pair child after.");
  assert.equal(outer.firstChild.nextSibling, middle);
  assert.equal(middle.firstChild.nextSibling, inner);
  assert.equal(pair.firstChild.nextSibling, child);
  assert.deepEqual(f.errors, []);
  f.send("Restore");
  assert.equal(paragraph.textContent, "Before outer middle inner and pair child after.");
});

await check("Show original restores a reply that reorders unrelated inline containers", () => {
  const f = pageFixture();
  const inline = { display: "inline", whiteSpace: "normal" };
  const b = f.element("span", inline, f.text("B"));
  const a = f.element("span", inline, f.text("A"), b);
  const d = f.element("span", inline, f.text("D"));
  const c = f.element("span", inline, f.text("C"), d);
  const paragraph = f.element("p", { display: "block", whiteSpace: "normal" }, a, c);
  f.start(paragraph);
  const [batch] = f.batches();
  assert.deepEqual(batch.segments, ["<t1>A<t2>B</t2></t1><t3>C<t4>D</t4></t3>"]);
  f.send("Result", { id: batch.id, i: 0, text: "<t2>b<t3>c</t3></t2><t4>d<t1>a</t1></t4>" });
  assert.equal(paragraph.textContent, "bcda");
  assert.equal(b.firstChild.nextSibling, c);
  assert.equal(d.firstChild.nextSibling, a);
  f.send("Restore");
  assert.equal(paragraph.textContent, "ABCD");
  assert.equal(a.firstChild.nextSibling, b);
  assert.equal(c.firstChild.nextSibling, d);
  assert.deepEqual(f.errors, []);
});

await check("long pre-wrap text streams into the same node and restores midway", () => {
  const f = pageFixture();
  const paragraphs = Array.from({ length: 60 }, (_, i) => "Paragraph " + i + " starts here. " + "Some more text. ".repeat(11).trim());
  const original = paragraphs.join("\n\n");
  const body = f.text(original);
  const child = f.element("span", { display: "inline", whiteSpace: "pre-wrap" }, body);
  const container = f.element("div", { display: "block", whiteSpace: "normal" }, child);
  f.start(container);
  const batches = f.batches();
  assert.equal(batches.length, 1, "the full post goes in one request for context");
  const [batch] = batches;
  assert.ok(batch.segments.length > 3);
  assert.ok(batch.segments.every(s => !s.includes("\n") && s.length < 1600));
  const reply = i => f.send("Result", { id: batch.id, i, text: batch.segments[i].replaceAll("Paragraph", "Section") });

  reply(1);
  assert.ok(body.nodeValue.startsWith("Paragraph 0"));
  assert.match(body.nodeValue, /Section \d+ starts here/);
  reply(0);
  assert.ok(body.nodeValue.startsWith("Section 0"));
  assert.match(body.nodeValue, /\n\nSection \d+ starts here/);
  assert.equal(body.nodeValue.split("\n\n").length, 60);
  assert.match(body.nodeValue, /Paragraph 59 starts here/);
  assert.equal(child.firstChild, body);
  f.flushMutations();
  assert.deepEqual(f.batches(), batches, "our writes do not send new batches");

  f.send("Restore");
  assert.equal(body.nodeValue, original);
  reply(2);
  assert.equal(body.nodeValue, original, "a late reply cannot touch the restored page");
});

await check("inline tags stay whole and a site rewrite invalidates pieces from the old text", () => {
  const f = pageFixture();
  const wrap = { display: "inline", whiteSpaceCollapse: "preserve-breaks" };
  const prefix = f.text("Leading.\n\nRead \n");
  const linkLabel = f.text("the\n update");
  const icon = f.element("img", { display: "inline", whiteSpace: "normal" });
  const link = f.element("a", { display: "inline", whiteSpace: "normal" }, linkLabel);
  const original = " here.\n\n" + "Long paragraph continues. ".repeat(160);
  const body = f.text(original);
  const span = f.element("span", wrap, prefix, icon, link, body);
  const container = f.element("div", { display: "block", whiteSpace: "normal" }, span);
  f.start(container);
  const [first] = f.batches();
  assert.match(first.segments[0], /<t0>Leading\.<br\/><br\/>Read<br\/><\/t0><x1\/><t2>the update<\/t2>/);
  for (const batch of f.batches()) {
    for (const source of batch.segments) {
      assert.ok(readPiece(source, source), "every slot and marker is whole in each piece");
    }
  }
  f.send("Result", { id: first.id, i: 0, text: first.segments[0].replace("Leading", "Intro").replace("the update", "the news") });
  assert.equal(prefix.nodeValue, "Intro.\n\nRead \n");
  assert.equal(linkLabel.nodeValue, "the news");
  assert.equal(link.firstChild, linkLabel);
  assert.equal(span.firstElementChild, icon);

  const updated = "Rewritten by the site.\n\nWith its own line breaks.";
  body.nodeValue = updated;
  f.send("Result", { id: first.id, i: 1, text: first.segments[1].replaceAll("Long paragraph", "Old translation") });
  assert.equal(body.nodeValue, updated, "results from the old text are discarded");
  assert.equal(prefix.nodeValue, "Leading.\n\nRead \n", "untouched nodes go back to original for a rescan");
  assert.equal(linkLabel.nodeValue, "the\n update");
  f.flushMutations();
  for (const { id } of f.batches()) {
    f.send("Done", { id });
  }
  assert.match(f.batches().at(-1).segments[0], /Rewritten by the site\.<br\/><br\/>With its own line breaks\./);
  f.send("Restore");
  assert.equal(body.nodeValue, updated);
});

await check("a missing piece is retried once and its original slice stays visible", () => {
  const f = pageFixture();
  const a = "First paragraph. " + "It has more sentences. ".repeat(31).trim();
  const b = "Second paragraph. " + "It has more sentences. ".repeat(31).trim();
  const body = f.text(a + "\n\n" + b);
  f.start(f.element("p", { display: "block", whiteSpace: "break-spaces" }, body));
  const [first] = f.batches();
  assert.deepEqual(first.segments, ["<t0>" + a + "</t0>", "<t0>" + b + "</t0>"]);
  f.send("Result", { id: first.id, i: 1, text: first.segments[1].replace("Second paragraph", "Translation") });
  f.send("Done", { id: first.id, missing: [0] });
  const retry = f.batches().at(-1);
  assert.notEqual(retry.id, first.id);
  assert.deepEqual(retry.segments, [first.segments[0]]);
  f.send("Done", { id: retry.id, missing: [0] });
  assert.equal(f.batches().length, 2);
  assert.equal(body.nodeValue, a + "\n\n" + b.replace("Second paragraph", "Translation"));
});

await check("site rewrites stop sending new groups after all their pieces fail", () => {
  const f = pageFixture();
  const filler = "More text in this paragraph. ".repeat(25).trim();
  const original = revision => "Revision " + revision + ". " + filler + "\n\nSecond paragraph. " + filler;
  const body = f.text(original(0));
  f.start(f.element("p", { display: "block", whiteSpace: "pre-wrap" }, body));

  for (let revision = 0; revision <= 3; revision++) {
    const batch = f.batches().at(-1);
    assert.match(batch.segments[0], new RegExp("Revision " + revision));
    assert.equal(batch.segments.length, 2);
    f.send("Done", { id: batch.id, missing: [0, 1] });
    const retry = f.batches().at(-1);
    assert.notEqual(retry.id, batch.id);
    assert.deepEqual(retry.segments, batch.segments);
    f.send("Done", { id: retry.id, missing: [0, 1] });
    body.nodeValue = original(revision + 1);
    f.flushMutations();
  }
  assert.equal(f.batches().length, 8, "one translation and three rewrites, with one retry for each");
  body.nodeValue = original(5);
  f.flushMutations();
  assert.equal(f.batches().length, 8, "later rewrites remain suppressed");
  assert.equal(body.nodeValue, original(5));
});

for (const innerFirst of [false, true]) {
  const order = innerFirst ? "inner container first" : "outer container first";
  await check("an inline subtree is translated only once with the " + order, () => {
    const f = pageFixture();
    const inline = { display: "inline", whiteSpace: "normal" };
    const inner = f.element("em", inline);
    const normal = f.element("span", inline, inner);
    const paragraph = f.element("p", { display: "block", whiteSpace: "normal" }, normal);
    f.start(paragraph);
    const wrap = f.element("span", { display: "inline", whiteSpace: "pre-wrap" }, f.text("First line.\nSecond line."));
    const text = f.text("Ordinary text.");
    if (innerFirst) {
      inner.insertBefore(text, null);
      paragraph.insertBefore(wrap, normal);
    } else {
      paragraph.insertBefore(wrap, normal);
      inner.insertBefore(text, null);
    }
    f.flushMutations();
    f.intersect(inner);

    const sources = f.batches().flatMap(({ segments }) => segments);
    const wrapped = "<t0>First line.<br/>Second line.</t0>";
    assert.deepEqual(sources, innerFirst
      ? [wrapped, "Ordinary text."]
      : [wrapped + "<t1>Ordinary text.</t1>"]);
  });
}

await check("Show original restores inline text after the site rewrites a neighbouring line", () => {
  const f = pageFixture();
  const paragraph = f.element("p", { display: "block", whiteSpace: "normal" });
  f.start(paragraph);
  const wrappingText = f.text("First line.\nSecond line.");
  const wrap = f.element("span", { display: "inline", whiteSpace: "pre-wrap" }, wrappingText);
  const normal = f.element("span", { display: "inline", whiteSpace: "normal" });
  const original = "  Ordinary text. ";
  const normalText = f.text(original);
  paragraph.insertBefore(wrap, null);
  paragraph.insertBefore(normal, null);
  normal.insertBefore(normalText, null);
  f.flushMutations();
  f.intersect(normal);

  for (const { id, segments } of f.batches()) {
    segments.forEach((source, i) => f.send("Result", {
      id, i, text: source.replace("Ordinary text.", "Translated text."),
    }));
    f.send("Done", { id });
  }
  assert.equal(normalText.nodeValue.trim(), "Translated text.");
  const updated = "Rewritten first line.\nRewritten second line.";
  wrappingText.nodeValue = updated;
  f.flushMutations();
  f.send("Restore");
  assert.equal(normalText.nodeValue, original);
  assert.equal(wrappingText.nodeValue, updated);
});

await check("moving link text to a sibling block invalidates the run's pending reply", () => {
  const f = pageFixture();
  const inline = { display: "inline", whiteSpace: "normal" };
  const block = { display: "block", whiteSpace: "normal" };
  const normal = f.element("span", inline);
  const destination = f.element("p", block);
  const container = f.element("div", block, normal, destination);
  f.start(container);
  const wrap = f.element("span", { display: "inline", whiteSpace: "pre-wrap" }, f.text("First line.\nSecond line."));
  const original = "Link label.";
  const label = f.text(original);
  container.insertBefore(wrap, normal);
  normal.insertBefore(f.element("a", inline, label), null);
  f.flushMutations();
  f.intersect(normal);

  const [batch] = f.batches();
  assert.deepEqual(batch.segments, ["<t0>First line.<br/>Second line.</t0><t1>Link label.</t1>"]);
  destination.insertBefore(label, null);
  f.flushMutations();
  assert.ok(container.contains(label), "the moved node is still inside the original run's container");
  f.send("Result", { id: batch.id, i: 0, text: batch.segments[0].replace(original, "Late translation.") });
  assert.equal(destination.firstChild, label);
  assert.equal(label.nodeValue, original);
});

await check("a line piece cannot write into a text node moved outside its run", () => {
  const f = pageFixture();
  const original = "First line.\nSecond line.";
  const body = f.text(original);
  const wrap = f.element("span", { display: "inline", whiteSpace: "pre-wrap" }, body);
  const block = { display: "block", whiteSpace: "normal" };
  const paragraph = f.element("p", block, wrap);
  const neighborText = f.text("Neighbor.");
  const neighbor = f.element("p", block, neighborText);
  const destination = f.element("p", block);
  f.start(paragraph, neighbor, destination);
  const [batch] = f.batches();
  assert.deepEqual(batch.segments, ["<t0>First line.<br/>Second line.</t0>", "Neighbor."]);
  destination.insertBefore(body, null);
  // A regular result can drain the observer's records before the line reply.
  f.send("Result", { id: batch.id, i: 1, text: "Translated neighbor." });
  assert.equal(neighborText.nodeValue, "Translated neighbor.");
  f.send("Result", { id: batch.id, i: 0, text: "<t0>Translated first.<br/>Translated second.</t0>" });
  assert.equal(paragraph.firstChild, wrap, "the top-level node is still in the run");
  assert.equal(destination.firstChild, body);
  assert.equal(body.nodeValue, original);
});

await check("a run over the contextual request limit leaves room for nearby regular batches", () => {
  const f = pageFixture();
  const paragraphs = Array.from({ length: 60 }, (_, i) => "Paragraph " + i + ". " + "More content here. ".repeat(45).trim());
  const long = f.element("p", { display: "block", whiteSpace: "pre-line" }, f.text(paragraphs.join("\n\n")));
  const neighbor = f.element("p", { display: "block", whiteSpace: "normal" }, f.text("Nearby paragraph."));
  f.start(long, neighbor);
  const [first, regular] = f.batches();
  assert.equal(f.batches().length, 2);
  assert.deepEqual(regular.segments, ["Nearby paragraph."]);
  const size = first.segments.reduce((total, segment) => total + segment.length, 0);
  assert.ok(size > 16000 && size <= 18000);
  assert.deepEqual(first.segments, paragraphs.slice(0, first.segments.length).map(s => "<t0>" + s + "</t0>"));
  f.send("Done", { id: regular.id });
  assert.equal(f.batches().length, 2, "the other part of the long run waits for its turn");
  first.segments.forEach((text, i) => f.send("Result", { id: first.id, i, text }));
  f.send("Done", { id: first.id });
  const next = f.batches().at(-1);
  assert.notEqual(next.id, first.id);
  assert.equal(next.segments[0], "<t0>" + paragraphs[first.segments.length] + "</t0>");
});

await check("collapsed whitespace on a normal page keeps the existing source", () => {
  const f = pageFixture();
  const link = f.element("a", { display: "inline", whiteSpace: "normal" }, f.text("a\n link"));
  const long = "More news. ".repeat(250).trim();
  f.start(f.element("p", { display: "block", whiteSpace: "normal" }, f.text("\nRead    "), link, f.text("\n here.  " + long)));
  assert.deepEqual(f.batches()[0].segments, ["Read <t1>a link</t1> here. " + long]);
});

// ---------------------------------------------------------------- PDF paragraphs

const { pdfParagraphs } = page;
// a piece of a PDF text layer: its text and box (left, top, width, font size)
const piece = (text, x0, y0, w, size = 10) => ({ text, x0, y0, x1: x0 + w, y1: y0 + size });

await check("a PDF page: lines into paragraphs, two columns", () => {
  const paras = pdfParagraphs([
    piece("arXiv:2001.00001v1 [cs.CV]", 10, 100, 10, 200), // up the margin
    piece("1 Introduction", 50, 100, 70, 12),
    piece("Automated video analysis is an increas-", 50, 120, 200),
    piece("ingly important area of research", 50, 132, 180),
    piece("1", 230.2, 130, 4, 6), // a superscript
    piece(" ", 234.2, 132, 3),
    piece("and", 237.5, 132, 12.5),
    piece("con", 50, 144, 15),
    piece("tent is everywhere.", 65.5, 144, 85), // one word in two pieces
    piece("There is an urgency to develop", 60, 156, 190), // an indented first line
    piece("new techniques.", 50, 168, 70),
    piece("Video compression is prevalent in", 300, 120, 200), // the next column
    piece("digital society.", 300, 132, 70),
    piece("After a blank line.", 300, 160, 150),
  ]);
  assert.deepEqual(
    paras.map(p => p.text),
    [
      "1 Introduction",
      "Automated video analysis is an increasingly important area of research1 and content is everywhere.",
      "There is an urgency to develop new techniques.",
      "Video compression is prevalent in digital society.",
      "After a blank line.",
    ]
  );
  const [, first, second] = paras;
  assert.deepEqual([first.x0, first.y0, first.x1, first.y1], [50, 120, 250, 154]);
  assert.equal(first.size, 10, "the size of the text, not of the superscript");
  assert.equal(first.pitch, 12);
  assert.equal(first.lines, 3);
  assert.equal(first.align, "justify");
  assert.equal(second.x0, 50, "the box takes in the lines under the indent");
  assert.equal(second.align, "left");
});

await check("a PDF page: list items and their hanging lines, a heading before a paragraph", () => {
  assert.deepEqual(
    pdfParagraphs([
      piece("[1] Smith J (2019) A rather long title of a", 50, 300, 200),
      piece("paper in a journal that goes on and", 62, 312, 188),
      piece("on. J Vis 12:1–9", 62, 324, 80),
      piece("[2] Jones K (2020) Another title", 50, 336, 150),
    ]).map(p => p.text),
    ["[1] Smith J (2019) A rather long title of a paper in a journal that goes on and on. J Vis 12:1–9", "[2] Jones K (2020) Another title"]
  );
  assert.deepEqual(
    pdfParagraphs([
      piece("Abstract", 50, 400, 40),
      piece("Video tampering detection remains an open", 50, 412, 200),
      piece("problem in digital forensics.", 50, 424, 130),
      piece("Keywords CNN · Compression · Deep learning", 50, 436, 200),
    ]).map(p => p.text),
    ["Abstract", "Video tampering detection remains an open problem in digital forensics.", "Keywords CNN · Compression · Deep learning"]
  );
});

if (failed) {
  console.error(`translator tests: ${failed} failed`);
  process.exit(1);
}
console.log("translator tests passed");
