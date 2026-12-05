// ==UserScript==
// @name           IPFS links
// @description    Opens ipfs:// and ipns:// links through an IPFS gateway (kit.ipfs.gateway)
// ==/UserScript==

// Background fx-autoconfig module: loaded once at browser startup.
//
// Zen doesn't know the ipfs:// and ipns:// schemes: the address bar turns such
// a link into a search, and a link on a page leads nowhere. This module gives
// both schemes a web handler in Firefox's handler service (what
// navigator.registerProtocolHandler does for a site), so the link opens on a
// gateway as <gateway>/ipfs/?uri=ipfs%3A%2F%2F<cid>, and the gateway redirects
// it to the content. ipns:// goes through /ipfs/?uri= too: the gateway spec
// allows it, and inbrowser.link's /ipns/?uri= loses the name.
//
// The gateway is the kit.ipfs.gateway pref, https://inbrowser.link by default:
// a service worker gateway that fetches the content from peers and verifies it
// in the browser itself (ipfs.io and dweb.link send browsers there too). With a
// local node (Kubo, IPFS Desktop) set it to http://localhost:8080. A change of
// the pref applies right away.
//
// network.protocol-handler.external.ipfs|ipns in user.js lets the handler run
// without the "Open this link with…?" dialog.
//
// A handler the user picked in Settings → Applications is left alone: the
// module only sets its own when there's none yet, and only updates its own.

const SCHEMES = ["ipfs", "ipns"];
const PREF = "kit.ipfs.gateway";
const DEFAULT_GATEWAY = "https://inbrowser.link";
const NAME = "IPFS gateway (Zendo)";

const protocols = Cc["@mozilla.org/uriloader/external-protocol-service;1"].getService(
  Ci.nsIExternalProtocolService
);
const handlers = Cc["@mozilla.org/uriloader/handler-service;1"].getService(Ci.nsIHandlerService);

function gateway() {
  const value = Services.prefs.getStringPref(PREF, "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/\S+$/i.test(value)) {
    return value;
  }
  if (value) {
    console.error(`kit-ipfs: ${PREF} must be an http(s) address, got "${value}"`);
  }
  return DEFAULT_GATEWAY;
}

function register() {
  const template = `${gateway()}/ipfs/?uri=%s`;
  for (const scheme of SCHEMES) {
    try {
      const info = protocols.getProtocolHandlerInfo(scheme);
      const current = info.preferredApplicationHandler;
      const apps = info.possibleApplicationHandlers;
      let gatewayApp = null;
      let changed = false;
      // The chooser can offer our app even when another action is preferred.
      for (const app of [current, ...apps.enumerate(Ci.nsIHandlerApp)]) {
        if (app instanceof Ci.nsIWebHandlerApp && app.name === NAME) {
          gatewayApp ??= app;
          if (app.uriTemplate !== template) {
            app.uriTemplate = template;
            changed = true;
          }
        }
      }
      if (!current && !handlers.exists(info)) {
        // A stored action can have no preferred app. Set the default only on first run.
        if (!gatewayApp) {
          gatewayApp = Cc["@mozilla.org/uriloader/web-handler-app;1"].createInstance(Ci.nsIWebHandlerApp);
          gatewayApp.name = NAME;
          gatewayApp.uriTemplate = template;
          apps.appendElement(gatewayApp);
        }
        info.preferredApplicationHandler = gatewayApp;
        info.preferredAction = Ci.nsIHandlerInfo.useHelperApp;
        info.alwaysAskBeforeHandling = false;
        changed = true;
      }
      if (changed) {
        handlers.store(info);
      }
    } catch (e) {
      console.error(`kit-ipfs: ${scheme}:`, e);
    }
  }
}

register();
Services.prefs.addObserver(PREF, register);
