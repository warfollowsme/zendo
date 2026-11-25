// ==UserScript==
// @name           Markdown viewer
// @description    Shows Markdown files (.md) opened in a tab formatted, with a button for the source
// ==/UserScript==

// Background fx-autoconfig module: loaded once at browser startup. It loads
// resources/kit-markdown/page.sys.mjs into every tab's process as a frame
// script, passed as a string (a data: URL) with the renderer from
// resources/kit-markdown/render.sys.mjs — like the translator's page part.
// A tab that opens a Markdown file then shows it formatted.

import { pageScript } from "chrome://userchrome/content/kit-markdown/page.sys.mjs";
import { renderMarkdown } from "chrome://userchrome/content/kit-markdown/render.sys.mjs";

try {
  const source = `(${pageScript})(${renderMarkdown});`;
  Services.mm.loadFrameScript("data:application/javascript;charset=utf-8," + encodeURIComponent(source), true);
} catch (e) {
  console.error("kit-markdown:", e);
}
