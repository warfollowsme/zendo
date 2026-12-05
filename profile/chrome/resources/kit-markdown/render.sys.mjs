// Markdown viewer: Markdown → HTML. JS/kit-markdown.sys.mjs passes this
// function into every tab as a string together with page.sys.mjs, so it has no
// closures and no imports: everything it needs is inside.
//
// CommonMark blocks and inlines plus the GitHub extensions people write in
// READMEs and notes: tables, task lists, ~~strikethrough~~, bare links,
// alerts (> [!NOTE]), heading anchors like GitHub's, YAML front matter shown
// as code. HTML written in the Markdown is passed through as it is — the page
// side (page.sys.mjs) sanitizes the whole result before showing it. Not
// supported: footnotes, math, syntax highlighting.

export function renderMarkdown(source) {
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  const esc = s => String(s).replace(/[&<>"]/g, c => ESC[c]);

  const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  const ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const LIST = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
  const QUOTE = /^ {0,3}> ?(.*)$/;
  const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
  const DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
  const REFDEF = /^ {0,3}\[(?!\^)((?:[^\]\\]|\\.)+)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?[ \t]*$/;
  const ALERT = /^ {0,3}\[!(note|tip|important|warning|caution)\][ \t]*$/i;
  // HTML that starts a block: these tags (CommonMark's list), a comment, or a
  // line that is a single tag of any other name.
  const BLOCK_TAGS = new Set(
    ("address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div " +
      "dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe " +
      "legend li link main menu menuitem nav noframes ol optgroup option p param picture pre script search section " +
      "source style summary table tbody td textarea tfoot th thead title tr track ul").split(" ")
  );
  const OPEN_TAG = `<[a-zA-Z][a-zA-Z0-9-]*(?:\\s+[a-zA-Z_:][\\w.:-]*(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?)*\\s*\\/?>`;
  const CLOSE_TAG = "<\\/[a-zA-Z][a-zA-Z0-9-]*\\s*>";
  const LONE_TAG = new RegExp(`^ {0,3}(?:${OPEN_TAG}|${CLOSE_TAG})[ \\t]*$`);
  const INLINE_HTML = new RegExp(`(?:${OPEN_TAG}|${CLOSE_TAG}|<!--[\\s\\S]*?-->)`, "y");
  const AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*)>/y;
  const EMAIL = /<([\w.!#$%&'*+/=?^`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*)>/y;
  const BARE_URL = /(?:https?:\/\/[^\s<]+|www\.[^\s<]+\.[^\s<]+)/y;
  const ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/y;
  const TICKS = /`+/y;
  const PUNCT = /[!-/:-@[-`{-~]/;
  const WORD = /[\p{L}\p{N}]/u;
  const SCHEMES = new Set(["http", "https", "mailto", "file", "ftp", "tel"]);

  const refs = Object.create(null); // [label]: url "title"
  const slugs = Object.create(null); // heading anchors already given
  const norm = label => label.trim().replace(/\s+/g, " ").toLowerCase();

  // ------------------------------------------------------------------ blocks

  const startsBlock = line =>
    FENCE.test(line) || ATX.test(line) || HR.test(line) || QUOTE.test(line) || LIST.test(line);

  function headingText(line, start) {
    // Scan the edges once so spaces inside a heading never trigger backtracking.
    const space = c => c === " " || c === "\t";
    let end = line.length;
    while (start < end && space(line[start])) {
      start++;
    }
    while (end > start && space(line[end - 1])) {
      end--;
    }
    let hashes = end;
    while (hashes > start && line[hashes - 1] === "#") {
      hashes--;
    }
    if (hashes < end && (hashes === start || space(line[hashes - 1]))) {
      end = hashes;
      while (end > start && space(line[end - 1])) {
        end--;
      }
    }
    return line.slice(start, end);
  }

  function htmlStart(line, inParagraph) {
    if (/^ {0,3}<!--/.test(line)) {
      return "comment";
    }
    const m = line.match(/^ {0,3}<\/?([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)/);
    if (m && BLOCK_TAGS.has(m[1].toLowerCase())) {
      return "block";
    }
    return !inParagraph && LONE_TAG.test(line) ? "block" : null;
  }

  function cells(row) {
    let s = row.trim();
    if (s.startsWith("|")) {
      s = s.slice(1);
    }
    if (s.endsWith("|") && !s.endsWith("\\|")) {
      s = s.slice(0, -1);
    }
    const out = [];
    let cell = "";
    let code = false;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (c === "\\" && s[k + 1] === "|") {
        cell += "|";
        k++;
      } else if (c === "|" && !code) {
        out.push(cell.trim());
        cell = "";
      } else {
        if (c === "`") {
          code = !code;
        }
        cell += c;
      }
    }
    out.push(cell.trim());
    return out;
  }

  // Lines → block nodes. out.gaps: a blank line stands between two of them
  // (inside a list item that makes the list loose).
  function parse(lines) {
    const out = [];
    out.gaps = false;
    let para = null;
    let paraGap = false;
    let blank = false;
    const push = (node, gap = blank) => {
      if (gap && out.length) {
        out.gaps = true;
      }
      blank = false;
      out.push(node);
    };
    const flush = () => {
      if (para) {
        push({ type: "p", text: para.join("\n").trimEnd() }, paraGap);
        para = null;
      }
    };

    for (let i = 0; i < lines.length; ) {
      const line = lines[i];
      let m;
      if (!line.trim()) {
        flush();
        blank = true;
        i++;
        continue;
      }
      if (para && (m = line.match(SETEXT))) {
        const text = para.join("\n").trim();
        para = null;
        push({ type: "h", level: m[1][0] === "=" ? 1 : 2, text }, paraGap);
        i++;
        continue;
      }
      if ((m = line.match(FENCE)) && !(m[2][0] === "`" && m[3].includes("`"))) {
        flush();
        const indent = new RegExp(`^ {0,${m[1].length}}`);
        const close = new RegExp(`^ {0,3}${m[2][0]}{${m[2].length},}[ \\t]*$`);
        const body = [];
        for (i++; i < lines.length && !close.test(lines[i]); i++) {
          body.push(lines[i].replace(indent, ""));
        }
        i++; // the closing fence
        push({ type: "code", lang: m[3].trim().split(/\s+/)[0], text: body.join("\n") });
        continue;
      }
      if ((m = line.match(ATX))) {
        flush();
        push({ type: "h", level: m[1].length, text: headingText(line, m[0].length) });
        i++;
        continue;
      }
      if (HR.test(line)) {
        flush();
        push({ type: "hr" });
        i++;
        continue;
      }
      if (QUOTE.test(line)) {
        flush();
        const body = [];
        while (i < lines.length) {
          const q = lines[i].match(QUOTE);
          if (q) {
            body.push(q[1]);
          } else if (lines[i].trim() && body.at(-1)?.trim() && !startsBlock(lines[i])) {
            body.push(lines[i]); // a lazy line of the quoted paragraph
          } else {
            break;
          }
          i++;
        }
        const alert = body[0]?.match(ALERT);
        push({ type: "quote", alert: alert?.[1].toLowerCase(), children: parse(alert ? body.slice(1) : body) });
        continue;
      }
      if ((m = line.match(LIST)) && (!para || (m[4]?.trim() && (!/\d/.test(m[2]) || parseInt(m[2], 10) === 1)))) {
        flush();
        const r = list(lines, i);
        push(r.node);
        i = r.end;
        continue;
      }
      if (!para && /^ {4}/.test(line)) {
        let end = i;
        for (let j = i; j < lines.length && (/^ {4}/.test(lines[j]) || !lines[j].trim()); j++) {
          if (lines[j].trim()) {
            end = j;
          }
        }
        push({ type: "code", lang: "", text: lines.slice(i, end + 1).map(l => l.slice(4)).join("\n") });
        i = end + 1;
        continue;
      }
      if (line.includes("|") && lines[i + 1]?.includes("|") && DELIM.test(lines[i + 1])) {
        const head = cells(line);
        const aligns = cells(lines[i + 1]).map(c =>
          c.startsWith(":") ? (c.endsWith(":") ? "center" : "left") : c.endsWith(":") ? "right" : ""
        );
        if (head.length === aligns.length) {
          flush();
          const rows = [];
          for (i += 2; i < lines.length && lines[i].trim() && !startsBlock(lines[i]); i++) {
            rows.push(cells(lines[i]));
          }
          push({ type: "table", head, aligns, rows });
          continue;
        }
      }
      if (!para && (m = line.match(REFDEF))) {
        const key = norm(m[1]);
        if (!(key in refs)) {
          refs[key] = { url: m[2], title: m[3] ?? m[4] ?? m[5] ?? "" };
        }
        i++;
        continue;
      }
      const html = htmlStart(line, !!para);
      if (html) {
        flush();
        const body = [];
        if (html === "comment") {
          while (i < lines.length) {
            body.push(lines[i]);
            if (lines[i++].includes("-->")) {
              break;
            }
          }
        } else {
          while (i < lines.length && lines[i].trim()) {
            body.push(lines[i++]);
          }
        }
        push({ type: "html", text: body.join("\n") });
        continue;
      }
      if (!para) {
        para = [];
        paraGap = blank;
        blank = false;
      }
      para.push(line.replace(/^[ \t]+/, ""));
      i++;
    }
    flush();
    return out;
  }

  // A list from lines[i]: its items, and the line after its last one.
  function list(lines, i) {
    const kind = m => (/\d/.test(m[2]) ? "o" + m[2].slice(-1) : "u" + m[2]);
    const first = lines[i].match(LIST);
    const type = kind(first);
    const node = { type: "list", ordered: type[0] === "o", start: parseInt(first[2], 10) || 1, items: [], loose: false };
    let end = i;
    for (;;) {
      const m = lines[i].match(LIST);
      if (node.items.length && end < i - 1) {
        node.loose = true; // a blank line between items
      }
      const spaces = (m[3] || "").length;
      const indent = m[1].length + m[2].length + (spaces === 0 || spaces > 4 ? 1 : spaces);
      const body = [spaces > 4 ? " ".repeat(spaces - 1) + m[4] : m[4] || ""];
      end = i;
      let gap = false;
      for (i++; i < lines.length; i++) {
        const l = lines[i];
        if (!l.trim()) {
          body.push("");
          gap = true;
        } else if (l.match(/^ */)[0].length >= indent) {
          body.push(l.slice(indent));
          gap = false;
          end = i;
        } else if (!gap && !startsBlock(l)) {
          body.push(l.replace(/^[ \t]+/, "")); // a lazy line of the item's paragraph
          end = i;
        } else {
          break;
        }
      }
      while (body.length > 1 && !body.at(-1).trim()) {
        body.pop();
      }
      let task = null;
      const t = body[0].match(/^\[([ xX])\](?:[ \t]+|$)/);
      if (t) {
        task = t[1] !== " ";
        body[0] = body[0].slice(t[0].length);
      }
      const children = parse(body);
      node.items.push({ children, task });
      if (children.gaps) {
        node.loose = true;
      }
      // the next item of this list, maybe after blank lines
      let j = end + 1;
      while (j < lines.length && !lines[j].trim()) {
        j++;
      }
      const next = j < lines.length && !HR.test(lines[j]) && lines[j].match(LIST);
      if (!next || kind(next) !== type) {
        return { node, end: end + 1 };
      }
      i = j;
    }
  }

  // ------------------------------------------------------------------ inlines

  // Inline markup can scan ahead from every opener. Keep oversized blocks
  // literal so an unclosed link on a long line cannot stall the viewer.
  const INLINE_LIMIT = 8192;

  function closeTicks(text, from, n) {
    const run = "`".repeat(n);
    for (let k = text.indexOf(run, from); k >= 0; k = text.indexOf(run, k + 1)) {
      if (text[k - 1] !== "`" && text[k + n] !== "`") {
        return k;
      }
    }
    return -1;
  }

  // The ] that closes the [ at i, or -1.
  function bracket(text, i) {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (c === "\\") {
        j++;
      } else if (c === "`") {
        TICKS.lastIndex = j;
        const n = TICKS.exec(text)[0].length;
        const k = closeTicks(text, j + n, n);
        j = (k < 0 ? j : k) + n - 1;
      } else if (c === "[") {
        depth++;
      } else if (c === "]" && --depth === 0) {
        return j;
      }
    }
    return -1;
  }

  // [label](url "title"), [label][ref], [label][], [label] at i.
  function link(text, i) {
    const close = bracket(text, i);
    if (close < 0) {
      return null;
    }
    const label = text.slice(i + 1, close);
    let j = close + 1;
    if (text[j] === "(") {
      const space = () => {
        while (j < text.length && /[ \t\n]/.test(text[j])) {
          j++;
        }
      };
      j++;
      space();
      let url;
      if (text[j] === "<") {
        const e = text.indexOf(">", j);
        if (e < 0 || text.slice(j, e).includes("\n")) {
          return null;
        }
        url = text.slice(j + 1, e);
        j = e + 1;
      } else {
        const s = j;
        for (let depth = 0; j < text.length; j++) {
          const c = text[j];
          if (c === "\\") {
            j++;
          } else if (/\s/.test(c)) {
            break;
          } else if (c === "(") {
            depth++;
          } else if (c === ")") {
            if (!depth) {
              break;
            }
            depth--;
          }
        }
        url = text.slice(s, j);
      }
      space();
      let title = "";
      const q = text[j];
      if (q === '"' || q === "'" || q === "(") {
        const e = text.indexOf(q === "(" ? ")" : q, j + 1);
        if (e < 0) {
          return null;
        }
        title = text.slice(j + 1, e);
        j = e + 1;
        space();
      }
      return text[j] === ")" ? { label, url, title, end: j + 1 } : null;
    }
    let key = label;
    let end = close + 1;
    if (text[j] === "[") {
      const e = text.indexOf("]", j + 1);
      if (e >= 0) {
        key = text.slice(j + 1, e).trim() ? text.slice(j + 1, e) : label;
        end = e + 1;
      }
    }
    const ref = refs[norm(key)];
    return ref ? { label, url: ref.url, title: ref.title, end } : null;
  }

  // A link address for an attribute, or "" when its scheme isn't safe.
  function href(url, image) {
    const raw = url.replace(/\\([!-/:-@[-`{-~])/g, "$1").trim();
    const scheme = raw.replace(/[\u0000- \u007f]/g, "").match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)?.[1].toLowerCase();
    if (scheme && !SCHEMES.has(scheme) && !(image && scheme === "data" && /^data:image\//i.test(raw))) {
      return "";
    }
    return esc(raw.replace(/ /g, "%20"));
  }

  const titleAttr = title => (title ? ` title="${esc(title.replace(/\\([!-/:-@[-`{-~])/g, "$1"))}"` : "");
  const plain = text => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~]|\\(?=[!-/:-@[-`{-~])/g, "");

  function inline(text, inLink = false) {
    if (text.length > INLINE_LIMIT) {
      return esc(text);
    }
    const slots = [];
    const keep = html => `\u0001${slots.push(html) - 1}\u0002`;
    const at = re => {
      re.lastIndex = i;
      return re.exec(text);
    };
    let out = "";
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      let m;
      if (c === "\\" && text[i + 1] === "\n") {
        out += keep("<br>") + "\n";
        i += 2;
      } else if (c === "\\" && PUNCT.test(text[i + 1] || "")) {
        out += keep(esc(text[i + 1]));
        i += 2;
      } else if (c === "`") {
        const n = at(TICKS)[0].length;
        const k = closeTicks(text, i + n, n);
        if (k < 0) {
          out += keep("`".repeat(n));
          i += n;
        } else {
          let code = text.slice(i + n, k).replace(/\n/g, " ");
          if (/^ [\s\S]* $/.test(code) && code.trim()) {
            code = code.slice(1, -1);
          }
          out += keep(`<code>${esc(code)}</code>`);
          i = k + n;
        }
      } else if (c === "!" && text[i + 1] === "[" && (m = link(text, i + 1))) {
        const src = href(m.url, true);
        const alt = esc(plain(m.label));
        out += keep(src ? `<img src="${src}" alt="${alt}"${titleAttr(m.title)}>` : alt);
        i = m.end;
      } else if (c === "[" && !inLink && (m = link(text, i))) {
        const url = href(m.url);
        const label = inline(m.label, true);
        out += keep(url ? `<a href="${url}"${titleAttr(m.title)}>${label}</a>` : label);
        i = m.end;
      } else if (c === "<" && !inLink && (m = at(AUTOLINK))) {
        const url = href(m[1]);
        out += keep(url ? `<a href="${url}">${esc(m[1])}</a>` : esc(m[0]));
        i += m[0].length;
      } else if (c === "<" && !inLink && (m = at(EMAIL))) {
        out += keep(`<a href="mailto:${esc(m[1])}">${esc(m[1])}</a>`);
        i += m[0].length;
      } else if (c === "<" && (m = at(INLINE_HTML))) {
        out += keep(m[0]);
        i += m[0].length;
      } else if (c === "&" && (m = at(ENTITY))) {
        out += keep(m[0]);
        i += m[0].length;
      } else if ((c === "h" || c === "w") && !inLink && !WORD.test(text[i - 1] || "") && (m = at(BARE_URL))) {
        let url = m[0].replace(/[?!.,:;*_~'"]+$/, "");
        while (url.endsWith(")") && url.split("(").length < url.split(")").length) {
          url = url.slice(0, -1).replace(/[?!.,:;*_~'"]+$/, "");
        }
        const target = href(url.startsWith("www.") ? "http://" + url : url);
        out += keep(`<a href="${target}">${esc(url)}</a>`);
        i += url.length;
      } else {
        out += c;
        i++;
      }
    }
    return esc(out)
      .replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu, "$1<strong>$2</strong>")
      .replace(/\*(?=\S)([\s\S]*?\S)\*/g, "<em>$1</em>")
      .replace(/(^|[^\p{L}\p{N}_])_(?=\S)([\s\S]*?\S)_(?![\p{L}\p{N}_])/gu, "$1<em>$2</em>")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
      .replace(/ {2,}\n/g, "<br>\n")
      .replace(/\u0001(\d+)\u0002/g, (_, n) => slots[n]);
  }

  // ------------------------------------------------------------------ HTML

  // An anchor like GitHub's: lower case, no punctuation, spaces → "-".
  function slug(text) {
    let s = plain(text.replace(/<[^>]*>/g, ""))
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
      .trim()
      .replace(/\s/g, "-");
    if (s in slugs) {
      s += "-" + ++slugs[s];
    }
    slugs[s] = slugs[s] ?? 0;
    return s;
  }

  const render = nodes => nodes.map(block).join("\n");

  function item(it, loose) {
    let inner = it.children.map(n => (!loose && n.type === "p" ? inline(n.text) : block(n))).join("\n");
    if (it.task === null) {
      return `<li>${inner}</li>`;
    }
    const box = `<input type="checkbox" disabled${it.task ? " checked" : ""}> `;
    inner = inner.startsWith("<p>") ? "<p>" + box + inner.slice(3) : box + inner;
    return `<li class="kit-md-task">${inner}</li>`;
  }

  function block(n) {
    switch (n.type) {
      case "p":
        return `<p>${inline(n.text)}</p>`;
      case "h": {
        const id = n.text.length <= INLINE_LIMIT ? slug(n.text) : "";
        return `<h${n.level}${id ? ` id="${esc(id)}"` : ""}>${inline(n.text)}</h${n.level}>`;
      }
      case "code":
        return `<pre><code${n.lang ? ` class="language-${esc(n.lang)}"` : ""}>${esc(n.text)}</code></pre>`;
      case "hr":
        return "<hr>";
      case "html":
        return n.text;
      case "quote": {
        const inner = render(n.children);
        if (!n.alert) {
          return `<blockquote>\n${inner}\n</blockquote>`;
        }
        const title = n.alert[0].toUpperCase() + n.alert.slice(1);
        return `<blockquote class="kit-md-alert kit-md-alert-${n.alert}">\n<p class="kit-md-alert-title">${title}</p>\n${inner}\n</blockquote>`;
      }
      case "list": {
        const tag = n.ordered ? "ol" : "ul";
        const start = n.ordered && n.start !== 1 ? ` start="${n.start}"` : "";
        const tasks = n.items.some(it => it.task !== null) ? ' class="kit-md-tasks"' : "";
        return `<${tag}${start}${tasks}>\n${n.items.map(it => item(it, n.loose)).join("\n")}\n</${tag}>`;
      }
      case "table": {
        const cell = (tag, text, k) =>
          `<${tag}${n.aligns[k] ? ` align="${n.aligns[k]}"` : ""}>${inline(text ?? "")}</${tag}>`;
        const head = `<thead><tr>${n.head.map((text, k) => cell("th", text, k)).join("")}</tr></thead>`;
        const rows = n.rows.map(row => `<tr>${n.head.map((_, k) => cell("td", row[k], k)).join("")}</tr>`);
        return `<table>${head}${rows.length ? `<tbody>${rows.join("")}</tbody>` : ""}</table>`;
      }
    }
    return "";
  }

  // ------------------------------------------------------------------ the document

  let text = String(source)
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0002]/g, "�");
  let front = "";
  const fm = text.match(/^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/);
  if (fm && /^[\w-]+[ \t]*:/m.test(fm[1])) {
    front = `<pre class="kit-md-front-matter"><code class="language-yaml">${esc(fm[1])}</code></pre>\n`;
    text = text.slice(fm[0].length);
  }
  // tabs in the indentation → spaces, to the next multiple of 4
  const lines = text.split("\n").map(line =>
    line.replace(/^[ \t]+/, ws => {
      let col = 0;
      for (const c of ws) {
        col = c === "\t" ? col + 4 - (col % 4) : col + 1;
      }
      return " ".repeat(col);
    })
  );
  return front + render(parse(lines));
}
