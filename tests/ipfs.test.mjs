// Exercise the preference observer with an in-memory handler service.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const code = readFileSync(new URL("../profile/chrome/JS/kit-ipfs.sys.mjs", import.meta.url), "utf8");
const useHelperApp = 2;
const useSystemDefault = 4;
class WebHandler {}
const local = new WebHandler();
const zendo = () => Object.assign(new WebHandler(), {
  name: "IPFS gateway (Zendo)", uriTemplate: "https://old.invalid/ipfs/?uri=%s",
});

for (const [description, action, ask, preferred, possible] of [
  ["Always ask with Zendo preferred", useHelperApp, true, zendo(), [zendo()]],
  ["Always ask with Zendo available", useHelperApp, true, null, [zendo()]],
  ["system default with Zendo available", useSystemDefault, false, null, [zendo()]],
  ["another helper with Zendo available", useHelperApp, false, local, [local, zendo()]],
  ["stored choice with no Zendo handler", useHelperApp, true, null, []],
]) {
  const info = {
    preferredApplicationHandler: preferred, preferredAction: action, alwaysAskBeforeHandling: ask,
    possibleApplicationHandlers: {
      enumerate: () => possible.values(),
      get length() { return possible.length; },
      queryElementAt: i => possible[i],
      removeElementAt: i => possible.splice(i, 1),
      appendElement: value => possible.push(value),
    },
  };
  const writes = [];
  let gateway = "https://old.invalid";
  let changed;
  runInNewContext(code, {
    Cc: {
      "@mozilla.org/uriloader/external-protocol-service;1": { getService: () => ({ getProtocolHandlerInfo: () => info }) },
      "@mozilla.org/uriloader/handler-service;1": { getService: () => ({ exists: () => true, store: value => writes.push(value) }) },
      "@mozilla.org/uriloader/web-handler-app;1": { createInstance: () => new WebHandler() },
    },
    Ci: { nsIWebHandlerApp: WebHandler, nsIHandlerInfo: { useHelperApp } },
    Services: { prefs: { getStringPref: () => gateway, addObserver: (_pref, observer) => { changed = observer; } } },
    console,
  });
  assert.equal(writes.length, 0, description);
  gateway = "http://localhost:8080";
  changed();
  assert.equal(info.preferredApplicationHandler, preferred, description);
  assert.equal(info.preferredAction, action, description);
  assert.equal(info.alwaysAskBeforeHandling, ask, description);
  const owned = [preferred, ...possible].filter(app => app?.name === "IPFS gateway (Zendo)");
  assert.equal(writes.length, owned.length ? 1 : 0, description);
  for (const app of owned) {
    assert.equal(app.uriTemplate, `${gateway}/ipfs/?uri=%s`, description);
  }
}
