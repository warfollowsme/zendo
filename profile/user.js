// user.js — browser prefs applied on every Zen startup.
//
// Note: values here override whatever is set in Settings
// or about:config. If you want to change a pref by hand in the UI,
// don't add it here (or remove the line and restart Zen).
//
// Zen prefs with their defaults: zen-source/prefs/zen/*.yaml

// Enables userChrome.css and userContent.css (off by default in Zen).
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);

// Enables the Browser Toolbox — an inspector for the browser's own UI
// (Cmd+Opt+Shift+I on macOS): shows element ids and classes, lets you edit
// userChrome.css live in the Style Editor tab.
user_pref("devtools.chrome.enabled", true);
user_pref("devtools.debugger.remote-enabled", true);

// Navigation and the address bar as a separate toolbar, not inside the tab panel:
// the window layout (kit-layout.uc.js) moves that toolbar into the top bar.
user_pref("zen.view.use-single-toolbar", false);

// ---- Zen appearance (uncomment and change if needed) ----

// While typing, the address bar expands in place, downward below the bar, instead
// of as a large floating panel in the middle of the window. Options: "normal",
// "floating-on-type" (Zen default — floats up while typing), "float" (right on click).
user_pref("zen.urlbar.behavior", "normal");

// Corner radius in pixels; -1 follows the system.
// user_pref("zen.theme.border-radius", -1);

// Margin around the page in pixels (0–12).
// user_pref("zen.theme.content-element-separation", 8);

// ---- AI assistant (JS/kit-ai.uc.js) ----

// Claude model for the assistant panel: "opus", "sonnet" or a full name.
// Defaults to the one selected in Claude Code.
// user_pref("kit.ai.model", "opus");

// ChatGPT model (subscription sign-in). Defaults to the first one available to the account.
// user_pref("kit.ai.openai-model", "gpt-6.1-sol");
// How hard ChatGPT thinks: "low", "medium", "high".
// user_pref("kit.ai.openai-effort", "medium");

// Voice answers to the assistant's approval cards: words that allow or deny,
// besides the built-in English and Russian ones (comma-separated).
// user_pref("kit.ai.voice-allow", "sí, vale");
// user_pref("kit.ai.voice-deny", "no, cancelar");

// ---- Translation: the AI translator (JS/kit-translate.uc.js) instead of Firefox's own ----

// Firefox's own translator off (default true): its address bar button, the
// offer to translate a page and "Translate Selection" in the page menu. The AI
// translator's button and menu item take their place and use the assistant's
// connection. To have Firefox's translator as well, set both to true in the
// personal user.js.
user_pref("browser.translations.enable", false);
user_pref("browser.translations.select.enable", false);
// The language to translate into. Chosen in the translate panel; until then
// the system's.
// user_pref("kit.translate.to", "en");
// Languages translated as soon as a page in them opens (comma-separated);
// "Always translate …" in the translate panel adds to it.
// user_pref("kit.translate.always", "de,fr");

// ---- Links: no new windows; links from a page open in a split on the right (JS/link-split.uc.js) ----

// Links and window.open calls with window sizes open as a tab, not a separate
// window (default 2 — such site "popup" windows multiplied Zen windows).
// target=_blank links open in a tab of the current window (was 2 — every such
// link opened a new Zen window; 2 is set by the Zen settings checkbox
// "Open links in new windows", user.js overrides it).
user_pref("browser.link.open_newwindow", 3);
user_pref("browser.link.open_newwindow.restriction", 0);
// Zen itself opened links from pinned tabs to another site in Glance
// (default true). Preview only via the "Open Link in Glance" menu item.
user_pref("zen.glance.open-essential-external-links", false);

// ---- IPFS links (JS/kit-ipfs.sys.mjs) ----

// ipfs:// and ipns:// links open through the gateway set by kit-ipfs.sys.mjs,
// without the "Open this link with…?" dialog (default false: the dialog is
// shown for the address bar too).
user_pref("network.protocol-handler.external.ipfs", true);
user_pref("network.protocol-handler.external.ipns", true);
// Gateway for these links. Default https://inbrowser.link: fetches the content
// from peers and verifies it in the browser. With a local node (Kubo, IPFS Desktop):
// user_pref("kit.ipfs.gateway", "http://localhost:8080");
