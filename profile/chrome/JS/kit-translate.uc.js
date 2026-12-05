// ==UserScript==
// @name           AI translator
// @description    Translates pages and selected text through the AI assistant's connection (ChatGPT, Claude Code or an API key): a button in the address bar and "Translate Selection" in the page menu
// ==/UserScript==

// Takes the place of Firefox's own translator, which user.js turns off. The
// window part: the address bar button and its panel, the menu item and its
// panel, and the requests to the model. The page part (finding the text,
// putting the translation in, the original back) runs in the tab:
// resources/kit-translate/page.sys.mjs, loaded by JS/kit-translate.sys.mjs.
// The prompt, the reply parser and the model call: resources/kit-translate/engine.sys.mjs.
(function () {
  if (!window.gBrowser || document.getElementById("kit-translate-button")) {
    return;
  }
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  if (PrivateBrowsingUtils.isWindowPrivate(window)) {
    return; // nothing of a private window's pages goes to an AI service
  }

  const HTML = "http://www.w3.org/1999/xhtml";
  const engine = () => ChromeUtils.importESModule("chrome://userchrome/content/kit-translate/engine.sys.mjs");
  const SELECTION_LIMIT = 10000; // characters of selected text sent at most

  function el(tag, cls, text) {
    const node = document.createElementNS(HTML, tag);
    if (cls) {
      node.className = cls;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function option(value, label) {
    const o = el("option", null, label);
    o.value = value;
    return o;
  }

  function languageOptions(select, extra = []) {
    const t = engine();
    const codes = [...new Set([...extra.filter(Boolean), ...t.LANGUAGES])];
    const named = codes.map(code => [code, t.languageName(code)]).sort((a, b) => a[1].localeCompare(b[1]));
    select.replaceChildren(...named.map(([code, name]) => option(code, name)));
  }

  // ---------------------------------------------------------------- tabs

  // browser → what is known about its page and its translation
  const tabs = new WeakMap();
  function state(browser) {
    let s = tabs.get(browser);
    if (!s) {
      s = { controllers: new Set(), sample: null, lang: "", langTag: "", detected: false, hasText: false };
      tabs.set(browser, s);
    }
    return s;
  }

  const send = (browser, name, data) => {
    try {
      browser.messageManager?.sendAsyncMessage(name, data);
    } catch (e) {
      // the tab is closing
    }
  };

  // The page's language: Firefox's language detector (CLD2, runs locally) on a
  // sample of its text; the page's own lang attribute when that is unsure. It
  // only picks the panel's "From" (the button is on every page) and the pages
  // translated on their own.
  let detector = null;
  async function detect(s) {
    if (s.detected || s.sample === null) {
      return;
    }
    s.detected = true;
    const { innerWindowId, sample, langTag } = s;
    const t = engine();
    let code = "";
    if (sample.length >= 20) {
      try {
        detector ??= ChromeUtils.importESModule("resource://gre/modules/translations/LanguageDetector.sys.mjs").LanguageDetector;
        const result = await detector.detectLanguage(sample);
        if (result.confident || !langTag) {
          code = t.normalizeLanguage(result.language);
        }
      } catch (e) {
        console.error("kit-translate: language detection", e);
      }
    }
    if (s.innerWindowId === innerWindowId && s.sample === sample) {
      s.lang = code || t.normalizeLanguage(langTag);
    }
  }

  const isWeb = browser => /^https?$/.test(browser.currentURI?.scheme);

  async function onPage(browser, data) {
    const { innerWindowId } = data;
    if (!innerWindowId || innerWindowId !== browser.innerWindowID) {
      return;
    }
    const t = engine();
    const s = state(browser);
    Object.assign(s, {
      innerWindowId,
      langTag: data.lang,
      sample: data.sample,
      hasText: data.sample.length >= 20,
      detected: false,
      lang: "",
      ...(data.state || { active: false, busy: false, error: "" }),
    });
    // the panel's own look at the page (resample): it does not start anything,
    // even when it comes too late for the panel
    if (data.panel && s.resampled?.id === data.panel) {
      s.resampled.finish();
    }
    const always = t.alwaysLanguages();
    const auto = isWeb(browser) && !data.panel && !s.active && (s.sticky || always.length);
    if (auto) {
      await detect(s);
    }
    if (innerWindowId !== browser.innerWindowID) {
      return; // another page meanwhile
    }
    if (auto && s.hasText && s.lang) {
      const to = t.defaultTarget();
      // a tab where a page was translated goes on translating that language
      const sticky = s.sticky && t.sameLanguage(s.lang, s.sticky.from);
      if (!t.sameLanguage(s.lang, to) && (sticky || always.includes(s.lang))) {
        await start(browser, { to, from: s.lang, innerWindowId });
      }
    }
    if (browser === gBrowser.selectedBrowser) {
      updateButton();
    }
  }

  function onState(browser, data) {
    const s = state(browser);
    Object.assign(s, { active: !!data.active, busy: !!data.busy, error: data.error || "" });
    if (data.active) {
      Object.assign(s, { to: data.to, from: data.from, model: data.model });
    }
    if (browser === gBrowser.selectedBrowser) {
      updateButton();
    }
  }

  // A batch of the page's segments → the model → each translation back to the
  // tab as it arrives, then the end of the batch (with what the model left out).
  async function onBatch(browser, { id, innerWindowId, model, to, from, title, host, segments }) {
    if (!innerWindowId || innerWindowId !== browser.innerWindowID) {
      return;
    }
    const s = state(browser);
    const controller = new AbortController();
    s.controllers.add(controller);
    let missing = [];
    let error = "";
    try {
      const t = engine();
      // Use the choice sent at Start, even if the person has since changed the model.
      const choice = t.modelChoice(model);
      if (!choice) {
        throw new Error("no AI is connected — connect one in the assistant panel");
      }
      missing = await t.translateSegments({
        win: window,
        choice,
        to,
        from,
        title,
        host,
        segments,
        signal: controller.signal,
        onSegment: (i, text) => controller.signal.aborted || send(browser, "KitTranslate:Result", { id, i, text }),
      });
    } catch (e) {
      if (!controller.signal.aborted) {
        error = e?.message || String(e);
        console.error("kit-translate:", e);
      }
    } finally {
      s.controllers.delete(controller);
    }
    if (!controller.signal.aborted) {
      send(browser, "KitTranslate:Done", { id, missing, error });
    }
  }

  function abort(browser) {
    const s = tabs.get(browser);
    for (const controller of s?.controllers || []) {
      controller.abort();
    }
    s?.controllers.clear();
  }

  // manual — the person pressed Translate: only that makes the tab go on
  // translating pages in this language ("Always translate" is checked anew on
  // every page, so unticking it stops it)
  async function start(browser, { to, from, manual = false, shownModel, innerWindowId = browser.innerWindowID }) {
    if (!innerWindowId || innerWindowId !== browser.innerWindowID ||
        !(isWeb(browser) || (manual && browser.currentURI?.scheme === "file"))) {
      return;
    }
    const t = engine();
    const s = state(browser);
    let choice;
    if (manual) {
      choice = t.modelChoice(shownModel ?? "");
      if (!choice?.model || !(await t.connectedProviders()).includes(choice.provider)) {
        choice = null;
      }
    } else {
      choice = await t.currentChoice(window, undefined, { savedOnly: true });
    }
    // A reload can replace the document while keeping the same URL.
    if (innerWindowId !== browser.innerWindowID) {
      return;
    }
    if (!choice) {
      s.error = manual ? "the model shown is no longer available. Choose a connected model" :
        "choose a connected model in the translation panel";
      updateButton();
      if (manual && panel?.state === "open" && panelBrowser === browser && panelInnerWindowId === innerWindowId) {
        await loadModels();
      }
      return;
    }
    const model = `${choice.provider}:${choice.model}`;
    if (s.active && (s.to !== to || s.model !== model)) {
      abort(browser); // the tab starts over from the original
    }
    Object.assign(s, { model, to, from, error: "" });
    if (manual) {
      // The first manual translation can accept the default shown in the panel.
      // A one-off fallback leaves an existing automatic choice in place.
      if (!Services.prefs.getStringPref(t.PREF_MODEL, "")) {
        t.saveChoice(choice);
      }
      s.sticky = { from, to };
      if (panelBrowser === browser && panelInnerWindowId === innerWindowId) {
        panel.hidePopup();
      }
    }
    send(browser, "KitTranslate:Start", { to, from, model, innerWindowId, manual });
  }

  function showOriginal(browser) {
    const s = state(browser);
    s.sticky = null;
    abort(browser);
    send(browser, "KitTranslate:Restore", {});
  }

  const mm = window.messageManager;
  mm.addMessageListener("KitTranslate:Page", m => onPage(m.target, m.data).catch(e => console.error("kit-translate:", e)));
  mm.addMessageListener("KitTranslate:State", m => onState(m.target, m.data));
  mm.addMessageListener("KitTranslate:Batch", m => onBatch(m.target, m.data));

  gBrowser.addTabsProgressListener({
    onLocationChange(browser, webProgress, _request, _location, flags) {
      if (!webProgress.isTopLevel || flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT) {
        return;
      }
      const s = tabs.get(browser);
      if (s) {
        abort(browser); // the batches were for the page that is gone
        Object.assign(s, { active: false, busy: false, error: "", innerWindowId: null, sample: null, lang: "", detected: false, hasText: false });
      }
      // the button follows the address even before the page answers (or if it never does)
      if (browser === gBrowser.selectedBrowser) {
        updateButton();
      }
    },
  });

  gBrowser.tabContainer.addEventListener("TabSelect", () => {
    const browser = gBrowser.selectedBrowser;
    const s = tabs.get(browser);
    if (!s || s.sample === null) {
      send(browser, "KitTranslate:Probe", {}); // a tab loaded before this window was ready
    }
    updateButton();
  });

  // ---------------------------------------------------------------- the address bar button

  let button = null;
  let buttonArrows = null;
  let buttonLabel = null;
  function createButton() {
    const actions = document.getElementById("page-action-buttons");
    if (!actions) {
      return;
    }
    button = document.createXULElement("hbox");
    button.id = "kit-translate-button";
    button.className = "urlbar-page-action";
    button.setAttribute("role", "button");
    button.hidden = true;
    // the same parts as Firefox's own button: icon, spinning arrows, language
    const icon = document.createXULElement("image");
    icon.id = "kit-translate-button-icon";
    icon.className = "urlbar-icon";
    buttonArrows = document.createXULElement("image");
    buttonArrows.id = "kit-translate-button-circle-arrows";
    buttonArrows.className = "urlbar-icon";
    buttonArrows.hidden = true;
    buttonLabel = el("span");
    buttonLabel.id = "kit-translate-button-locale";
    buttonLabel.setAttribute("aria-hidden", "true");
    buttonLabel.hidden = true;
    button.append(icon, buttonArrows, buttonLabel);
    // where Firefox's own button is
    const builtIn = document.getElementById("translations-button");
    if (builtIn?.parentNode === actions) {
      builtIn.before(button);
    } else {
      actions.append(button);
    }
    button.addEventListener("click", event => {
      if (event.button === 0) {
        togglePanel();
      }
    });
    button.addEventListener("keypress", event => {
      if (event.key === "Enter" || event.key === " ") {
        togglePanel();
      }
    });
  }

  function updateButton() {
    if (!button) {
      return;
    }
    const t = engine();
    const browser = gBrowser.selectedBrowser;
    const s = tabs.get(browser);
    // web pages and pages opened from disk; not about:, view-source: and the like
    const web = /^(https?|file)$/.test(browser.currentURI?.scheme || "");
    button.hidden = !web;
    // like Firefox's: arrows while translating, the language once it is done
    const busy = !!(s?.active && s.busy);
    button.toggleAttribute("translated", !!s?.active);
    button.toggleAttribute("busy", busy);
    button.toggleAttribute("error", !!s?.error);
    buttonArrows.hidden = !busy;
    buttonLabel.hidden = !s?.active || busy;
    buttonLabel.textContent = s?.active ? s.to.split("-")[0] : "";
    button.setAttribute(
      "tooltiptext",
      s?.error
        ? `Translation stopped: ${s.error}`
        : s?.active
          ? `Translated into ${t.languageName(s.to)} — click to see the original`
          : "Translate this page with AI"
    );
    if (panel?.state === "open") {
      renderPanel();
    }
  }

  // ---------------------------------------------------------------- the page panel

  let panel = null;
  let panelBrowser = null;
  let panelInnerWindowId = null;
  let connected = null; // the assistant's connections, read when the panel opens
  const ui = {};

  function row(label, control) {
    const r = el("label", "kit-translate-row");
    r.append(el("span", "kit-translate-label", label), control);
    return r;
  }

  function createPanel() {
    panel = document.createXULElement("panel");
    panel.id = "kit-translate-panel";
    panel.setAttribute("type", "arrow");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Translate page");
    (document.getElementById("mainPopupSet") || document.documentElement).append(panel);

    const box = el("div", "kit-translate-box");
    ui.from = el("select", "kit-translate-select");
    ui.to = el("select", "kit-translate-select");
    ui.model = el("select", "kit-translate-select");
    ui.always = el("input");
    ui.always.type = "checkbox";
    ui.alwaysLabel = el("span");
    const always = el("label", "kit-translate-check");
    always.append(ui.always, ui.alwaysLabel);
    ui.status = el("div", "kit-translate-status");
    ui.connect = el("div", "kit-translate-connect");
    const openAssistant = el("button", "kit-translate-button", "Open the assistant");
    openAssistant.addEventListener("click", () => {
      panel.hidePopup();
      window.KitLayout?.show?.("ai");
    });
    ui.connect.append(
      el("div", null, "The translator uses the AI assistant's connection. Connect ChatGPT, Claude or an API key in the assistant panel."),
      openAssistant
    );
    ui.original = el("button", "kit-translate-button", "Show original");
    ui.translate = el("button", "kit-translate-button primary", "Translate");
    const buttons = el("div", "kit-translate-buttons");
    buttons.append(ui.original, ui.translate);
    ui.form = el("div", "kit-translate-form");
    ui.form.append(row("From", ui.from), row("To", ui.to), row("Model", ui.model), always);
    box.append(el("div", "kit-translate-title", "Translate page"), ui.form, ui.connect, ui.status, buttons);
    panel.append(box);

    ui.from.addEventListener("change", renderPanel);
    ui.to.addEventListener("change", () => {
      Services.prefs.setStringPref(engine().PREF_TO, ui.to.value);
      renderPanel();
      updateButton();
    });
    ui.model.addEventListener("change", () => {
      const t = engine();
      const choice = t.modelChoice(ui.model.value);
      if (choice?.model) {
        t.saveChoice(choice);
      }
      renderPanel();
    });
    ui.always.addEventListener("change", () => {
      const t = engine();
      if (ui.always.checked && !Services.prefs.getStringPref(t.PREF_MODEL, "")) {
        const choice = t.modelChoice(ui.model.value);
        if (choice?.model) {
          t.saveChoice(choice);
        }
      }
      t.setAlways(ui.from.value, ui.always.checked);
    });
    ui.translate.addEventListener("click", () => {
      start(panelBrowser, {
        to: ui.to.value, from: ui.from.value, manual: true, shownModel: ui.model.value, innerWindowId: panelInnerWindowId,
      }).catch(e => console.error("kit-translate:", e));
    });
    ui.original.addEventListener("click", () => {
      panel.hidePopup();
      showOriginal(panelBrowser);
    });
  }

  async function loadModels() {
    const t = engine();
    ui.model.replaceChildren(option("", "Loading…"));
    ui.model.disabled = true;
    renderPanel();
    connected = await t.connectedProviders();
    if (!connected.length) {
      renderPanel();
      return;
    }
    const choice = await t.currentChoice(window, connected);
    const groups = await Promise.all(connected.map(async p => [p, await t.providerModels(window, p)]));
    ui.model.replaceChildren();
    for (const [provider, models] of groups) {
      const list = [...models];
      if (choice.provider === provider && choice.model && !list.some(m => m.id === choice.model)) {
        list.unshift({ id: choice.model, name: choice.model });
      }
      const group = el("optgroup");
      group.label = t.providerName(provider);
      group.append(...list.map(m => option(`${provider}:${m.id}`, m.name)));
      if (!list.length) {
        const none = option("", "No models — choose one in the assistant");
        none.disabled = true;
        group.append(none);
      }
      ui.model.append(group);
    }
    ui.model.value = `${choice.provider}:${choice.model}`;
    ui.model.disabled = false;
    renderPanel();
  }

  // The page's text as it is now: a page may fill itself in long after it has
  // loaded, or change without loading (X and other single-page sites). Waits
  // for the tab's answer, but not long. The question carries a number, and the
  // tab's answer carries it back (onPage).
  let probes = 0;
  function resample(browser, s) {
    s.resampled?.finish();
    const id = ++probes;
    return new Promise(resolve => {
      const timer = setTimeout(finish, 500);
      function finish() {
        clearTimeout(timer);
        if (s.resampled?.id === id) {
          s.resampled = null;
        }
        resolve();
      }
      s.resampled = { id, finish };
      send(browser, "KitTranslate:Probe", { panel: id });
    });
  }

  // the latest click wins: an earlier one still waiting for its page gives up
  let opening = 0;
  async function openPanel() {
    const ticket = ++opening;
    if (!panel) {
      createPanel();
    }
    const t = engine();
    const browser = gBrowser.selectedBrowser;
    const innerWindowId = browser.innerWindowID;
    const s = state(browser);
    if (!s.active) {
      await resample(browser, s);
    }
    await detect(s);
    if (ticket !== opening || browser !== gBrowser.selectedBrowser || innerWindowId !== browser.innerWindowID) {
      return; // another click, tab or page meanwhile
    }
    panelBrowser = browser;
    panelInnerWindowId = innerWindowId;
    const from = s.active ? s.from : s.lang;
    languageOptions(ui.from, [from]);
    if (!from) {
      ui.from.prepend(option("", "Unknown language"));
    }
    ui.from.value = from || "";
    languageOptions(ui.to, [s.to]);
    ui.to.value = s.active ? s.to : t.defaultTarget();
    connected = null;
    renderPanel();
    panel.openPopup(button?.hidden === false ? button : gURLBar, "after_end");
    loadModels().catch(e => console.error("kit-translate:", e));
  }

  function togglePanel() {
    if (panel?.state === "open" || panel?.state === "showing") {
      panel.hidePopup();
    } else {
      openPanel().catch(e => console.error("kit-translate:", e));
    }
  }

  function renderPanel() {
    if (!panel || !panelBrowser) {
      return;
    }
    const t = engine();
    const s = state(panelBrowser);
    const from = ui.from.value;
    const to = ui.to.value;
    const none = !!connected && !connected.length;
    ui.form.hidden = none;
    ui.connect.hidden = !none;
    ui.alwaysLabel.textContent = from ? `Always translate ${t.languageName(from)}` : "Always translate this language";
    ui.always.checked = !!from && t.alwaysLanguages().includes(from);
    ui.always.disabled = !from || (!ui.always.checked && (ui.model.disabled || !ui.model.value));
    const changed = s.active && (to !== s.to || (!!ui.model.value && ui.model.value !== s.model));
    ui.original.hidden = !s.active;
    ui.translate.hidden = none || (s.active && !s.error && !changed);
    ui.translate.disabled = ui.model.disabled || !ui.model.value;
    ui.translate.textContent = s.error && !changed ? "Try again" : "Translate";
    ui.original.classList.toggle("primary", ui.translate.hidden);
    let status = "";
    if (s.error) {
      status = `Stopped: ${s.error}`;
    } else if (s.active) {
      status = s.busy ? `Translating into ${t.languageName(s.to)}…` : `Translated into ${t.languageName(s.to)}`;
    } else if (from && t.sameLanguage(from, to)) {
      status = `The page is already in ${t.languageName(to)}`;
    }
    ui.status.textContent = status;
    ui.status.classList.toggle("error", !!s.error);
  }

  // ---------------------------------------------------------------- selected text

  let selectionPanel = null;
  const sel = { text: "", controller: null };

  function createSelectionPanel() {
    selectionPanel = document.createXULElement("panel");
    selectionPanel.id = "kit-translate-selection-panel";
    selectionPanel.setAttribute("type", "arrow");
    selectionPanel.setAttribute("role", "dialog");
    selectionPanel.setAttribute("aria-label", "Translate selection");
    (document.getElementById("mainPopupSet") || document.documentElement).append(selectionPanel);
    const box = el("div", "kit-translate-box");
    sel.to = el("select", "kit-translate-select");
    sel.model = el("div", "kit-translate-model");
    sel.result = el("div", "kit-translate-result");
    sel.copy = el("button", "kit-translate-button", "Copy");
    const close = el("button", "kit-translate-button primary", "Done");
    const buttons = el("div", "kit-translate-buttons");
    buttons.append(sel.copy, close);
    const head = el("div", "kit-translate-head");
    head.append(el("div", "kit-translate-title", "Translate to"), sel.to);
    box.append(head, sel.result, sel.model, buttons);
    selectionPanel.append(box);

    sel.to.addEventListener("change", () => {
      Services.prefs.setStringPref(engine().PREF_TO, sel.to.value);
      translateSelection();
    });
    sel.copy.addEventListener("click", () => {
      Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(sel.result.textContent);
      sel.copy.textContent = "Copied";
    });
    close.addEventListener("click", () => selectionPanel.hidePopup());
    selectionPanel.addEventListener("popuphidden", () => sel.controller?.abort());
  }

  async function translateSelection() {
    sel.controller?.abort();
    const controller = (sel.controller = new AbortController());
    const t = engine();
    sel.copy.textContent = "Copy";
    sel.copy.disabled = true;
    sel.result.classList.remove("error");
    sel.result.toggleAttribute("busy", true);
    sel.result.textContent = "";
    try {
      const choice = await t.currentChoice(window);
      if (!choice) {
        throw new Error("No AI is connected — connect ChatGPT, Claude or an API key in the assistant panel.");
      }
      sel.model.textContent = `${t.providerName(choice.provider)} · ${choice.model}`;
      const text = await t.translateText({
        win: window,
        choice,
        to: sel.to.value,
        text: sel.text,
        signal: controller.signal,
        onText: out => controller.signal.aborted || (sel.result.textContent = out),
      });
      if (!controller.signal.aborted) {
        sel.result.textContent = text;
        sel.copy.disabled = !text;
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        sel.result.textContent = e?.message || String(e);
        sel.result.classList.add("error");
      }
    } finally {
      if (sel.controller === controller) {
        sel.result.toggleAttribute("busy", false);
      }
    }
  }

  function openSelectionPanel(text, x, y) {
    if (!selectionPanel) {
      createSelectionPanel();
    }
    const t = engine();
    sel.text = text.slice(0, SELECTION_LIMIT);
    languageOptions(sel.to);
    sel.to.value = t.defaultTarget();
    selectionPanel.openPopupAtScreen(x, y, false);
    translateSelection();
  }

  function addMenuItem() {
    const menu = document.getElementById("contentAreaContextMenu");
    if (!menu || document.getElementById("kit-translate-selection")) {
      return;
    }
    const item = document.createXULElement("menuitem");
    item.id = "kit-translate-selection";
    item.hidden = true;
    const builtIn = document.getElementById("context-translate-selection");
    if (builtIn?.parentNode === menu) {
      builtIn.before(item);
    } else {
      menu.append(item);
    }
    let pending = null;
    menu.addEventListener("popupshowing", event => {
      if (event.target !== menu) {
        return;
      }
      const text = (gContextMenu?.isTextSelected && (gContextMenu.selectionInfo?.fullText || gContextMenu.contentData?.selectionInfo?.fullText)) || "";
      item.hidden = !text.trim();
      if (item.hidden) {
        return;
      }
      const t = engine();
      item.setAttribute("label", `Translate Selection to ${t.languageName(t.defaultTarget())}`);
      // the panel opens where the menu was called
      const context = gContextMenu.contentData?.context;
      const ratio = window.devicePixelRatio;
      pending = {
        text,
        x: context?.screenXDevPx != null ? context.screenXDevPx / ratio : window.screenX + window.outerWidth / 2,
        y: context?.screenYDevPx != null ? context.screenYDevPx / ratio : window.screenY + window.outerHeight / 3,
      };
    });
    item.addEventListener("command", () => {
      if (pending) {
        openSelectionPanel(pending.text, pending.x, pending.y);
      }
    });
  }

  // ----------------------------------------------------------------

  function init() {
    try {
      createButton();
      addMenuItem();
      send(gBrowser.selectedBrowser, "KitTranslate:Probe", {});
      updateButton();
    } catch (e) {
      console.error("kit-translate:", e);
    }
  }

  if (gBrowserInit.delayedStartupFinished) {
    init();
  } else {
    const observer = subject => {
      if (subject === window) {
        Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
        init();
      }
    };
    Services.obs.addObserver(observer, "browser-delayed-startup-finished");
  }
})();
