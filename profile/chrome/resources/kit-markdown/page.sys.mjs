// Markdown viewer, the page side. Firefox shows a Markdown file as plain text:
// one <pre> in an otherwise empty page. When a tab opens one — from disk
// (file://), or from a server that sends text/markdown, or text/plain under a
// .md name (raw.githubusercontent.com) — this puts the formatted text in its
// place, with a button that switches to the source and back.
//
// JS/kit-markdown.sys.mjs loads it into every tab's process as a frame script,
// passed as a string with the renderer (render.sys.mjs) as its argument: so it
// has no closures and no imports, and everything it needs is inside.
//
// The renderer passes HTML written in the Markdown through, so its result is
// sanitized here before it reaches the page: it is parsed in an inert document
// (no scripts run, nothing loads), only known harmless elements and attributes
// are kept, links and images only with http(s), file, mailto… addresses. The
// styles come through windowUtils, so the site's Content-Security-Policy
// doesn't block them; the page's own CSS can override them with !important.

export function pageScript(renderMarkdown) {
  const TYPES = new Set(["text/markdown", "text/x-markdown"]);
  const EXTENSION = /\.(md|markdown|mdown|mkd|mkdn)$/i;
  const XHTML = "http://www.w3.org/1999/xhtml";
  // Removed together with what is inside them.
  const DROP = new Set(
    ("applet audio base button canvas dialog embed frame frameset head iframe link meta noembed noframes noscript " +
      "object script select source style template textarea title track video").split(" ")
  );
  // Kept; any other element is replaced by its content.
  const KEEP = new Set(
    ("a abbr article aside b bdi bdo blockquote br caption center cite code col colgroup dd del details dfn div dl " +
      "dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img input ins kbd li main mark nav ol p " +
      "picture pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th " +
      "thead time tr tt u ul var wbr").split(" ")
  );
  const ATTRS = new Set(
    ("align alt border cellpadding cellspacing checked cite class color colspan datetime dir disabled face height " +
      "href id lang name open reversed rowspan size src start title type valign width").split(" ")
  );
  const URL_ATTRS = new Set(["href", "src", "cite"]);
  const SCHEMES = new Set(["http", "https", "mailto", "file", "ftp", "tel"]);
  const OWN_IDS = new Set(["kit-markdown", "kit-markdown-toggle"]);

  const CSS = `
    :root[kit-markdown] {
      color-scheme: light dark;
      --kit-md-muted: light-dark(#59636e, #9198a1);
      --kit-md-border: light-dark(#d1d9e0, #3d444d);
      --kit-md-subtle: light-dark(#f6f8fa, #151b23);
      --kit-md-link: light-dark(#0969da, #4493f8);
    }
    :root[kit-markdown="rendered"] body { margin: 0; }
    :root[kit-markdown="rendered"] body > pre { display: none; }
    :root[kit-markdown="source"] #kit-markdown { display: none; }
    #kit-markdown {
      box-sizing: border-box;
      max-width: 880px;
      margin: 0 auto;
      padding: 40px 32px 80px;
      font-family: system-ui, sans-serif;
      font-size: 16px;
      line-height: 1.6;
      color: CanvasText;
      overflow-wrap: break-word;
    }
    #kit-markdown > :first-child { margin-top: 0; }
    #kit-markdown :is(p, ul, ol, dl, blockquote, pre, table, details, figure) { margin: 0 0 1em; }
    #kit-markdown :is(h1, h2, h3, h4, h5, h6) { margin: 1.5em 0 0.6em; font-weight: 600; line-height: 1.25; }
    #kit-markdown h1 { font-size: 2em; }
    #kit-markdown h2 { font-size: 1.5em; }
    #kit-markdown :is(h1, h2) { padding-bottom: 0.3em; border-bottom: 1px solid var(--kit-md-border); }
    #kit-markdown h3 { font-size: 1.25em; }
    #kit-markdown h4 { font-size: 1em; }
    #kit-markdown h5 { font-size: 0.875em; }
    #kit-markdown h6 { font-size: 0.85em; color: var(--kit-md-muted); }
    #kit-markdown a { color: var(--kit-md-link); text-decoration: none; }
    #kit-markdown a:hover { text-decoration: underline; }
    #kit-markdown :is(ul, ol) { padding-left: 2em; }
    #kit-markdown li + li { margin-top: 0.25em; }
    #kit-markdown li > :is(ul, ol) { margin: 0.25em 0 0; }
    #kit-markdown li > p { margin: 0.5em 0; }
    #kit-markdown .kit-md-task { list-style: none; }
    #kit-markdown .kit-md-task input { margin: 0 0.35em 0.2em -1.5em; vertical-align: middle; }
    #kit-markdown :is(code, kbd, samp, tt) {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.875em;
    }
    #kit-markdown code { padding: 0.15em 0.4em; border-radius: 6px; background: var(--kit-md-subtle); }
    #kit-markdown pre {
      padding: 16px;
      overflow: auto;
      border-radius: 6px;
      background: var(--kit-md-subtle);
      line-height: 1.45;
    }
    #kit-markdown pre code { padding: 0; background: none; font-size: 0.85em; }
    #kit-markdown kbd {
      padding: 0.1em 0.4em;
      border: 1px solid var(--kit-md-border);
      border-bottom-width: 2px;
      border-radius: 6px;
    }
    #kit-markdown blockquote {
      margin-left: 0;
      margin-right: 0;
      padding: 0 1em;
      color: var(--kit-md-muted);
      border-left: 0.25em solid var(--kit-md-border);
    }
    #kit-markdown blockquote > :last-child { margin-bottom: 0; }
    #kit-markdown .kit-md-alert { color: inherit; border-left-color: var(--kit-md-alert); }
    #kit-markdown .kit-md-alert-title { font-weight: 600; color: var(--kit-md-alert); }
    #kit-markdown .kit-md-alert-note { --kit-md-alert: light-dark(#0969da, #4493f8); }
    #kit-markdown .kit-md-alert-tip { --kit-md-alert: light-dark(#1a7f37, #3fb950); }
    #kit-markdown .kit-md-alert-important { --kit-md-alert: light-dark(#8250df, #ab7df8); }
    #kit-markdown .kit-md-alert-warning { --kit-md-alert: light-dark(#9a6700, #d29922); }
    #kit-markdown .kit-md-alert-caution { --kit-md-alert: light-dark(#d1242f, #f85149); }
    #kit-markdown hr { height: 0.25em; margin: 1.5em 0; padding: 0; border: 0; background: var(--kit-md-border); }
    #kit-markdown table {
      display: block;
      width: max-content;
      max-width: 100%;
      overflow: auto;
      border-collapse: collapse;
    }
    #kit-markdown :is(th, td) { padding: 6px 13px; border: 1px solid var(--kit-md-border); }
    #kit-markdown th { font-weight: 600; }
    #kit-markdown tbody tr:nth-child(2n) { background: var(--kit-md-subtle); }
    #kit-markdown img { max-width: 100%; height: auto; }
    #kit-markdown summary { cursor: pointer; }
    #kit-markdown .kit-md-front-matter { font-size: 0.9em; }
    #kit-markdown-toggle {
      position: fixed;
      top: 12px;
      right: 16px;
      z-index: 1;
      padding: 4px 10px;
      font: 12px system-ui, sans-serif;
      color: CanvasText;
      background: Canvas;
      border: 1px solid var(--kit-md-border);
      border-radius: 6px;
      opacity: 0.6;
      cursor: pointer;
    }
    #kit-markdown-toggle:hover { opacity: 1; }
  `;

  function isMarkdown(doc) {
    if (!/^(https?|file):$/.test(doc.location?.protocol || "")) {
      return false;
    }
    return (
      TYPES.has(doc.contentType) || (doc.contentType === "text/plain" && EXTENSION.test(doc.location.pathname))
    );
  }

  function safeUrl(value, image) {
    const raw = value.replace(/[\u0000- \u007f]/g, "");
    const scheme = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)?.[1].toLowerCase();
    return !scheme || SCHEMES.has(scheme) || (image && scheme === "data" && /^data:image\//i.test(raw));
  }

  function clean(parent) {
    for (const node of [...parent.childNodes]) {
      if (node.nodeType === 3) {
        continue; // text
      }
      if (node.nodeType !== 1 || node.namespaceURI !== XHTML || DROP.has(node.localName)) {
        node.remove(); // comments, <svg>, <math>, scripts…
        continue;
      }
      clean(node);
      if (!KEEP.has(node.localName)) {
        node.replaceWith(...node.childNodes);
        continue;
      }
      for (const { name, value } of [...node.attributes]) {
        const ok =
          ATTRS.has(name) &&
          !(URL_ATTRS.has(name) && !safeUrl(value, name === "src" && node.localName === "img")) &&
          !(name === "id" && OWN_IDS.has(value));
        if (!ok) {
          node.removeAttribute(name);
        }
      }
      if (node.localName === "input") {
        if (node.getAttribute("type") !== "checkbox") {
          node.remove();
        } else {
          node.setAttribute("disabled", "");
        }
      }
    }
  }

  function show(doc) {
    const root = doc.documentElement;
    const pre = doc.body?.firstElementChild;
    if (!root || root.hasAttribute("kit-markdown") || pre?.localName !== "pre" || doc.body.childElementCount !== 1) {
      return;
    }
    const scratch = doc.implementation.createHTMLDocument("");
    scratch.body.innerHTML = renderMarkdown(pre.textContent);
    clean(scratch.body);

    const win = doc.defaultView;
    win.windowUtils.loadSheetUsingURIString(
      "data:text/css;charset=utf-8," + encodeURIComponent(CSS),
      Ci.nsIDOMWindowUtils.AUTHOR_SHEET
    );
    const article = doc.createElement("article");
    article.id = "kit-markdown";
    article.append(...scratch.body.childNodes);
    const button = doc.createElement("button");
    button.id = "kit-markdown-toggle";
    button.textContent = "Source";
    button.title = "Show the Markdown source";
    button.addEventListener("click", () => {
      const toSource = root.getAttribute("kit-markdown") === "rendered";
      root.setAttribute("kit-markdown", toSource ? "source" : "rendered");
      button.textContent = toSource ? "Formatted" : "Source";
      button.title = toSource ? "Show the formatted text" : "Show the Markdown source";
    });
    doc.body.prepend(button);
    doc.body.append(article);
    root.setAttribute("kit-markdown", "rendered");

    // an address with #heading: the heading exists only now
    const id = decodeURIComponent(doc.location.hash.slice(1));
    if (id) {
      doc.getElementById(id)?.scrollIntoView();
    }
  }

  function maybeShow(doc) {
    try {
      if (doc?.defaultView && isMarkdown(doc)) {
        show(doc);
      }
    } catch (e) {
      console.error("kit-markdown:", e);
    }
  }

  addEventListener("DOMContentLoaded", event => maybeShow(event.target), true);
  // a page that finished loading before this script came
  if (content?.document && content.document.readyState !== "loading") {
    maybeShow(content.document);
  }
}
