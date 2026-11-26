// ==UserScript==
// @name           AI translator: pages
// @description    Puts the AI translator's page part into every tab (the button and menus are in kit-translate.uc.js)
// ==/UserScript==

// Background fx-autoconfig module: loaded once at browser startup. It loads
// resources/kit-translate/page.sys.mjs into every tab's process as a frame
// script, passed as a string (a data: URL) — like the AI assistant's page
// queries: Zen does not let JSWindowActors registered after startup into site
// processes. The tab part tells the window a page's language and translates
// it when the window asks (JS/kit-translate.uc.js). The PDF paragraph finder
// is a separate function (tested on its own) and comes in through env.

import { pageScript, pdfParagraphs } from "chrome://userchrome/content/kit-translate/page.sys.mjs";

const env = `{
  pdfParagraphs: ${pdfParagraphs},
  send: (name, data) => sendAsyncMessage(name, data),
  listen: (name, fn) => addMessageListener(name, message => fn(message.data)),
  on: (type, fn) => addEventListener(type, fn, true),
  window: () => content,
  isPrivate: () => {
    try {
      return docShell.QueryInterface(Ci.nsILoadContext).usePrivateBrowsing;
    } catch (e) {
      return false;
    }
  },
  ...ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"),
}`;
const source = `(${pageScript})(${env});`;

try {
  Services.mm.loadFrameScript("data:application/javascript;charset=utf-8," + encodeURIComponent(source), true);
} catch (e) {
  console.error("kit-translate:", e);
}
