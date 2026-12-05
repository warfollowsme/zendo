// Translator, the page side: finds the text of a page, sends it to the browser
// window in batches and puts the translation in place of the original — and
// the original back. JS/kit-translate.sys.mjs loads it into every tab as a
// frame script, passed as a string: so it has no closures and no imports, and
// everything it needs is inside. env connects it to the outside:
//   send(name, data), listen(name, fn(data)), on(type, fn(event)),
//   window() — the tab's top window, isPrivate(), setTimeout, clearTimeout.
//
// Text is taken in segments: a paragraph, a heading, a list item, a button —
// a run of text and inline elements inside a block. The inline elements go to
// the model as numbered tags (<t1>…</t1> — a link or emphasis, its words
// translated too; <x2/> — an image, code, a line break, kept as it is), so a
// sentence is translated whole and its links stay where the words went.
// The page's own elements and text nodes are reused, not recreated: the site's
// scripts keep the nodes they hold, and links keep their listeners.
// Runs with preserved line breaks can go as several pieces. Their translated
// slices are written back into the same text nodes as each piece arrives.
//
// What is on screen goes first; the rest follows as the page is scrolled
// (IntersectionObserver), and new content (MutationObserver) is translated too.
//
// A PDF is different: Firefox shows it in its own viewer (pdf.js), where each
// page is a picture (canvas) with an invisible text layer over it, for
// selecting and finding. The viewer itself (its toolbar, the outline) is not
// translated. The text layer of a page is gathered into paragraphs by where
// its lines are (pdfParagraphs below), and each paragraph's translation is
// drawn over the picture: a box in the colour of the paper, placed and sized
// in parts of the page, so it follows the zoom. The text layer stays as it is.

// Kept together so the frame script and the reply reader use the same markup.
export function lineTextCodec() {
  const escape = s => s.replace(/\s+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const entities = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  const unescape = s => s.replace(/&(lt|gt|amp|quot|apos|nbsp|#39);/g, (m, e) => entities[e]);
  const lineTag = /<br\s*\/>/;

  function encode(text) {
    const breaks = [];
    const source = text.split(/([ \t]*(?:\r\n|[\n\r\u2028\u2029])[ \t]*)/).map((part, i) => {
      if (i % 2 === 0) {
        return escape(part);
      }
      breaks.push(part);
      return "<br/>";
    }).join("");
    return { source, breaks };
  }

  function decode(text, breaks) {
    return text.split(lineTag).map((line, i) => (breaks[i - 1] ?? "") + unescape(line.trim())).join("");
  }

  // Only these pieces use t0. Each tag holds text for one slice of one existing
  // node. Keep the slots and breaks in order so text can go back into those
  // nodes. A reply with missing or extra markup can be retried as a whole.
  const isLinePiece = source => source.includes("<t0>");
  function readPiece(source, reply) {
    const tags = /<t(\d+)>([^<]*(?:<br\s*\/>[^<]*)*)<\/t\1>|<x(\d+)\s*\/>/g;
    const expected = [...source.matchAll(tags)];
    const actual = [...reply.matchAll(tags)];
    if (expected.length !== actual.length) {
      return null;
    }
    const texts = [];
    let end = 0;
    for (const [i, match] of actual.entries()) {
      const [tag, slot, text, fixed] = match;
      const [, expectedSlot, expectedText, expectedFixed] = expected[i];
      if (reply.slice(end, match.index).trim() || slot !== expectedSlot || fixed !== expectedFixed) {
        return null;
      }
      if (slot !== undefined) {
        const lines = text.split(lineTag);
        const original = expectedText.split(lineTag);
        if (/[\r\n\u2028\u2029]/.test(text) || lines.length !== original.length ||
            lines.some((line, n) => Boolean(line.trim()) !== Boolean(original[n].trim()))) {
          return null;
        }
        texts.push(text);
      }
      end = match.index + tag.length;
    }
    return reply.slice(end).trim() ? null : texts;
  }

  function readInline(source, reply, inPlace) {
    const kinds = [];
    const parents = [0];
    const ends = [];
    const original = [0];
    // The source is in DOM order, so each element's descendants occupy
    // consecutive tag numbers immediately after it.
    for (const [, close, kind, num] of source.matchAll(/<(\/?)([tx])(\d+)\/?>/g)) {
      const n = Number(num);
      if (close) {
        ends[n] = parents.length - 1;
        original.pop();
      } else {
        const parent = original.at(-1);
        if (inPlace && !inPlace(n, parent)) {
          return null;
        }
        kinds[n] = kind;
        parents[n] = parent;
        if (kind === "t") {
          original.push(n);
        }
      }
    }

    const root = { n: 0, items: [] };
    const stack = [root];
    const push = s => s && stack.at(-1).items.push(unescape(s));
    let last = 0;
    for (const match of reply.matchAll(/<(\/?)[tx](\d+)\s*(\/?)>/g)) {
      push(reply.slice(last, match.index));
      last = match.index + match[0].length;
      const [, close, num, selfClosing] = match;
      const n = Number(num);
      const kind = kinds[n];
      if (!kind) {
        continue; // a tag the segment never had
      }
      if (kind === "x") {
        if (!close) {
          stack.at(-1).items.push({ n });
        }
      } else if (close && !selfClosing) {
        const at = stack.findLastIndex(f => f.n === n);
        if (at > 0) {
          stack.length = at;
        }
      } else {
        if (stack.some(f => f.n >= n && f.n <= ends[n])) {
          return null; // the reply puts an original ancestor inside its own subtree
        }
        const frame = { n, items: [] };
        stack.at(-1).items.push(frame);
        if (!selfClosing) {
          stack.push(frame);
        }
      }
    }
    push(reply.slice(last));

    // The writer moves children before their container. Simulate those moves
    // so two separate rearrangements cannot combine into a cycle.
    const used = new Set();
    function canMove(items, parent) {
      for (const item of items) {
        if (typeof item === "string" || (kinds[item.n] === "x" && used.has(item.n))) {
          continue;
        }
        const n = used.has(item.n) ? parents.push(0) - 1 : item.n;
        if (item.items && !canMove(item.items, n)) {
          return false;
        }
        for (let ancestor = parent; ancestor; ancestor = parents[ancestor]) {
          if (ancestor === n) {
            return false;
          }
        }
        used.add(item.n);
        parents[n] = parent;
      }
      return true;
    }
    return canMove(root.items, 0) ? root.items : null;
  }
  return { escape, unescape, encode, decode, isLinePiece, readPiece, readInline };
}

// Work in original text offsets. Markup is added after slicing, so a piece
// can end inside the text of a link without leaving a tag open.
export function splitLineText(text, limit) {
  if (text.length <= limit) {
    return [text.length];
  }
  const ends = re => Array.from(text.matchAll(re), m => m.index + m[0].length);
  const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
  const choices = [
    ends(/(?:\r\n|[\n\u2028\u2029]|\r(?!\n))(?:[ \t]*(?:\r\n|[\n\u2028\u2029]|\r(?!\n)))+/g),
    Array.from(sentences.segment(text), s => s.index + s.segment.length),
    ends(/\s+/g),
  ].map(ends => ({ ends, i: 0 }));
  const cuts = [];
  let start = 0;
  while (start + limit < text.length) {
    let end = start + limit;
    for (const choice of choices) {
      while (choice.ends[choice.i] <= end) {
        choice.i++;
      }
      const cut = choice.ends[choice.i - 1];
      if (cut > start) {
        end = cut;
        break;
      }
    }
    // Keep CRLF and surrogate pairs together even in an unbroken run.
    if (/^(?:\r\n|[\uD800-\uDBFF][\uDC00-\uDFFF])$/.test(text.slice(end - 1, end + 1))) {
      end++;
    }
    cuts.push(end);
    start = end;
  }
  if (start < text.length) {
    cuts.push(text.length);
  }
  return cuts;
}

// A PDF page's text layer — its pieces of text in the order of the page's
// content, each with its box in pixels — into paragraphs: pieces side by side
// make a line, lines of one size close under each other make a paragraph; an
// indented first line, a blank line, a short line before a long one, the next
// item of a list start a new one. Returns
// [{ text, x0, y0, x1, y1, size, pitch, lines, align }]. On its own, so the
// tests can check it (tests/translate.test.mjs); the page script gets it
// through env.
export function pdfParagraphs(pieces) {
  const MARKER = /^(?:[•◦▪▫‣●○■□–—-]|\(?\d{1,3}[.)]|\[\d{1,3}\]|\(?[a-zA-Z][.)])\s/;
  const lines = [];
  let line = null;
  for (const piece of pieces) {
    const text = String(piece.text || "").replace(/\s+/g, " ");
    const w = piece.x1 - piece.x0;
    const h = piece.y1 - piece.y0;
    if (!text.trim()) {
      if (line && text) {
        line.space = true; // a space of its own
      }
      continue;
    }
    if (!(w > 0 && h > 0) || (h > 1.5 * w && text.trim().length > 2)) {
      continue; // nothing to see, or written up or down the page: left as it is
    }
    const overlap = line ? Math.min(line.b, piece.y1) - Math.max(line.t, piece.y0) : 0;
    const gap = line ? piece.x0 - line.x1 : 0;
    if (line && overlap > 0.4 * Math.min(h, line.size) && gap > -0.5 * line.size && gap < 2 * line.size) {
      const space = line.space || gap > 0.15 * Math.min(h, line.size);
      line.text += space && !line.text.endsWith(" ") && !text.startsWith(" ") ? " " + text : text;
      line.x1 = Math.max(line.x1, piece.x1);
      line.y0 = Math.min(line.y0, piece.y0);
      line.y1 = Math.max(line.y1, piece.y1);
      // the line's size and place are those of its longest piece, not of a superscript
      if (text.trim().length > line.main) {
        Object.assign(line, { main: text.trim().length, size: h, t: piece.y0, b: piece.y1 });
      }
    } else {
      line = { text, x0: piece.x0, y0: piece.y0, x1: piece.x1, y1: piece.y1, t: piece.y0, b: piece.y1, size: h, main: text.trim().length };
      lines.push(line);
    }
    line.space = false;
  }

  function continues(para, line) {
    const size = para.size;
    const last = para.lines[para.lines.length - 1];
    if (Math.abs(line.size - size) > 0.15 * size) {
      return false; // another size: a heading, a caption, a footnote
    }
    const gap = line.t - last.b;
    if (gap < -0.25 * size) {
      return false; // not below the last line: the next column
    }
    const usual = para.gaps.length ? para.gaps.reduce((a, b) => a + b, 0) / para.gaps.length : null;
    if (gap > (usual === null ? 0.9 * size : usual + 0.4 * size)) {
      return false; // a blank line between
    }
    if (line.x0 >= para.x1 || line.x1 <= para.x0 || para.x0 - line.x0 > 5 * size) {
      return false; // beside, not under
    }
    const indent = line.x0 - para.x0;
    if (MARKER.test(para.lines[0].text)) {
      if (MARKER.test(line.text) && Math.abs(line.x0 - para.lines[0].x0) < 0.6 * size) {
        return false; // the next item of a list (its lines may hang under the words)
      }
    } else if (indent > 5 * size || (indent > 0.6 * size && line.x1 > para.x1 - size)) {
      return false; // an indented first line, or a line set apart
    }
    if (last.x1 < line.x1 - Math.max(2 * size, 0.25 * (line.x1 - line.x0))) {
      return false; // the last line ended short: a heading, or a paragraph's end
    }
    return true;
  }

  // "increas-" + "ingly" → "increasingly"
  const join = (a, b) => (/\p{L}[-­‐]$/u.test(a) && /^\p{Ll}/u.test(b) ? a.slice(0, -1) + b : `${a} ${b}`);

  const paras = [];
  let para = null;
  for (const line of lines) {
    line.text = line.text.trim();
    if (para && continues(para, line)) {
      para.gaps.push(line.t - para.lines[para.lines.length - 1].b);
      para.lines.push(line);
      para.text = join(para.text, line.text);
      para.x0 = Math.min(para.x0, line.x0);
      para.x1 = Math.max(para.x1, line.x1);
      para.y1 = Math.max(para.y1, line.y1);
    } else {
      para = { text: line.text, lines: [line], gaps: [], x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1, size: line.size };
      paras.push(para);
    }
  }
  return paras.map(p => {
    const n = p.lines.length;
    const full = n > 2 && p.lines.slice(0, -1).every(l => p.x1 - l.x1 < p.size);
    return {
      text: p.text,
      x0: p.x0,
      y0: p.y0,
      x1: p.x1,
      y1: p.y1,
      size: p.size,
      pitch: n > 1 ? (p.lines[n - 1].t - p.lines[0].t) / (n - 1) : 0,
      lines: n,
      align: full ? "justify" : "left",
    };
  });
}

export function pageScript(env) {
  const TEXT = 3;
  const ELEMENT = 1;
  const XHTML = "http://www.w3.org/1999/xhtml";
  // Never translated; inside a sentence they are kept as they are (<xN/>).
  const OPAQUE = new Set([
    "script", "style", "noscript", "template", "textarea", "input", "select", "option", "optgroup", "pre", "code",
    "kbd", "samp", "var", "tt", "img", "picture", "br", "wbr", "iframe", "frame", "object", "embed", "canvas",
    "video", "audio", "head", "title", "meta", "link",
  ]);
  const INLINE = /^(inline|contents|none|ruby)/; // display values that sit inside a line
  const LETTER = /\p{L}/u;
  const FIRST_CHARS = 900; // the first batches are small: the screen fills sooner
  const BATCH_CHARS = 2400;
  const LINE_CHARS = 1000; // the amount of text before each piece can be shown
  const LINE_BATCH_CHARS = 18000; // keep the context of a long post in one request
  const BATCH_SEGMENTS = 50;
  const PARALLEL = 3; // batches on their way at once
  const CACHE_SIZE = 3000; // per language, for every page of the tab
  const RESCAN_MS = 300;
  const CHURN_LIMIT = 3; // a block the page keeps rewriting is translated this many times, no more

  const pages = new WeakMap(); // document → its translation
  const batchPages = new Map(); // batch id → translation
  const caches = new Map(); // language → Map(source → translation)
  let batchCounter = 0;

  const win = () => env.window();

  // child nodes as an array (walked by hand: page objects come through wrappers)
  function kids(node) {
    const out = [];
    for (let n = node.firstChild; n; n = n.nextSibling) {
      out.push(n);
    }
    return out;
  }

  // ---------------------------------------------------------------- finding the text

  function opaque(el) {
    return (
      OPAQUE.has(el.localName) ||
      el.namespaceURI !== XHTML ||
      el.getAttribute("translate") === "no" ||
      el.classList.contains("notranslate") ||
      el.isContentEditable
    );
  }

  function inlineDisplay(el) {
    try {
      return INLINE.test(el.ownerDocument.defaultView.getComputedStyle(el)?.display || "inline");
    } catch (e) {
      return true;
    }
  }

  let flowMemo = new WeakMap();
  // Whether the element sits inside a line of text, with everything in it.
  function flowing(el) {
    let value = flowMemo.get(el);
    if (value === undefined) {
      if (opaque(el)) {
        value = inlineDisplay(el);
      } else if (!inlineDisplay(el)) {
        value = false;
      } else {
        value = true;
        for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
          if (!flowing(child)) {
            value = false;
            break;
          }
        }
      }
      flowMemo.set(el, value);
    }
    return value;
  }

  function insideOpaque(node, body) {
    for (let n = node; n && n !== body; n = n.parentNode) {
      if (n.nodeType === ELEMENT && opaque(n)) {
        return true;
      }
    }
    return false;
  }

  function ownerOf(p, node) {
    for (let n = node; n && n !== p.doc.body; n = n.parentNode) {
      const owner = p.owner.get(n);
      if (owner) {
        return owner;
      }
    }
    return null;
  }

  function hasOwnedDescendant(p, parent) {
    for (let n = parent.firstChild; n; n = n.nextSibling) {
      if (p.owner.has(n) || (n.nodeType === ELEMENT && hasOwnedDescendant(p, n))) {
        return true;
      }
    }
    return false;
  }

  const { escape: escapeText, unescape: unescapeText, encode, decode, readPiece, readInline } = env.lineTextCodec();
  const BREAK = /[\r\n\u2028\u2029]/;
  const fixedInline = node => opaque(node) || !LETTER.test(node.textContent);

  function keepsBreaks(node) {
    try {
      const style = node.ownerDocument.defaultView.getComputedStyle(node.parentNode);
      return /^(preserve|preserve-breaks|break-spaces)$/.test(style.whiteSpaceCollapse) ||
        /^(pre|pre-wrap|pre-line|break-spaces)$/.test(style.whiteSpace);
    } catch (e) {
      return false;
    }
  }

  function serialize(nodes, seg) {
    let out = "";
    for (const node of nodes) {
      if (node.nodeType === TEXT) {
        const text = node.nodeValue;
        seg.lineText ||= (BREAK.test(text) || text.length > LINE_CHARS) && keepsBreaks(node);
        out += escapeText(text);
      } else if (node.nodeType === ELEMENT) {
        const n = seg.map.length;
        seg.map.push(node);
        if (fixedInline(node)) {
          seg.kinds.push("x");
          out += `<x${n}/>`;
        } else {
          seg.kinds.push("t");
          out += `<t${n}>${serialize(kids(node), seg)}</t${n}>`;
        }
      }
    }
    return out;
  }

  // Collect offsets into the original nodes. A fixed inline element takes
  // one position, and collapsed newlines should not count as paragraph ends.
  function makeLinePieces(parent, nodes) {
    const group = { parent, nodes, pieces: [], texts: [], sent: false };
    const spans = [];
    let text = "";
    function walk(nodes) {
      for (const node of nodes) {
        if (node.nodeType === TEXT && node.nodeValue) {
          const original = node.nodeValue;
          const preserve = keepsBreaks(node);
          const entry = { node, original, value: original, slices: [] };
          group.texts.push(entry);
          spans.push({ start: text.length, entry, preserve });
          text += preserve ? original : original.replace(/[\r\n\u2028\u2029]/g, " ");
        } else if (node.nodeType === ELEMENT) {
          if (fixedInline(node)) {
            spans.push({ start: text.length });
            text += "\uFFFC";
          } else {
            walk(kids(node));
          }
        }
      }
    }
    walk(nodes);

    let i = 0;
    let start = 0;
    for (const end of env.splitLineText(text, LINE_CHARS)) {
      const slots = [];
      let tagNumber = 1;
      let source = "";
      let words = false;
      while (i < spans.length && spans[i].start < end) {
        const span = spans[i];
        const { entry } = span;
        const spanEnd = spans[i + 1]?.start ?? text.length;
        if (entry) {
          const original = entry.original.slice(Math.max(0, start - span.start), end - span.start);
          // Keep the whitespace at a piece boundary locally. Inside a piece,
          // tell the model about breaks even when they border an inline tag.
          const leading = original.match(span.preserve && span.start > start ? /^[ \t]*/ : /^\s*/)[0];
          const rest = original.slice(leading.length);
          const trailing = rest.match(span.preserve && spanEnd < end ? /[ \t]*$/ : /\s*$/)[0];
          const body = rest.slice(0, rest.length - trailing.length);
          const slice = { entry, text: original, leading, trailing };
          entry.slices.push(slice);
          if (body) {
            const encoded = span.preserve ? encode(body) : { source: escapeText(body), breaks: [] };
            const n = slots.length ? tagNumber++ : 0;
            slice.breaks = encoded.breaks;
            slots.push(slice);
            source += `<t${n}>${encoded.source}</t${n}>`;
            words ||= LETTER.test(body);
          }
        } else {
          source += `<x${tagNumber++}/>`;
        }
        if (spanEnd > end) {
          break;
        }
        i++;
      }
      if (words) {
        group.pieces.push({ group, parent, slots, source, state: "new", tries: 0 });
      }
      start = end;
    }
    return group;
  }

  // A run of text and inline elements → a segment, if it has words.
  function addSegment(p, parent, run, out) {
    let a = 0;
    let b = run.length;
    // whitespace at the edges stays where it is
    while (a < b && run[a].nodeType === TEXT && !/\S/.test(run[a].nodeValue)) {
      a++;
    }
    while (b > a && run[b - 1].nodeType === TEXT && !/\S/.test(run[b - 1].nodeValue)) {
      b--;
    }
    const nodes = run.slice(a, b);
    if (!nodes.length) {
      return;
    }
    const seg = { parent, nodes, map: [null], kinds: [null], state: "new", tries: 0, undo: null, lineText: false };
    seg.source = serialize(nodes, seg).replace(/\s+/g, " ").trim();
    if (!LETTER.test(seg.source.replace(/<[^>]*>|&\w+;/g, ""))) {
      return;
    }
    const owner = seg.lineText ? makeLinePieces(parent, nodes) : seg;
    for (const node of nodes) {
      p.owner.set(node, owner);
    }
    for (const piece of owner.pieces || [seg]) {
      out.push(piece);
    }
  }

  // deep — into the blocks inside too; otherwise only the container's own runs
  function scan(p, container, out, deep) {
    let run = [];
    const flush = () => {
      addSegment(p, container, run, out);
      run = [];
    };
    for (const node of kids(container)) {
      if (p.owner.has(node)) {
        flush(); // already translated, or on its way
      } else if (node.nodeType === TEXT) {
        run.push(node);
      } else if (node.nodeType === ELEMENT) {
        const inline = flowing(node);
        const overlaps = inline && hasOwnedDescendant(p, node);
        if (inline && !overlaps) {
          run.push(node);
        } else {
          flush();
          // A separate scan already owns part of this inline subtree. Look
          // inside for free runs without taking the entire element.
          if ((deep || overlaps) && !opaque(node)) {
            scan(p, node, out, deep);
          }
        }
      }
    }
    flush();
  }

  function collect(p, container, deep = true) {
    if (ownerOf(p, container)) {
      return; // the run that owns this subtree can already translate it
    }
    flowMemo = new WeakMap(); // styles may have changed since the last time
    const found = [];
    scan(p, container, found, deep);
    for (const seg of found) {
      let set = p.byAnchor.get(seg.parent);
      if (!set) {
        set = new Set();
        p.byAnchor.set(seg.parent, set);
        p.io.observe(seg.parent);
      }
      set.add(seg);
      if (p.visible.has(seg.parent)) {
        queue(p, seg);
      }
    }
  }

  // ---------------------------------------------------------------- putting the translation in

  const textNodes = list => list.filter(n => n.nodeType === TEXT);

  function applyLinePiece(p, seg, translation) {
    const { group, slots } = seg;
    if (!group.parent.isConnected || group.nodes.some(n => n.parentNode !== group.parent) ||
        slots.some(({ entry }) => !group.parent.contains(entry.node) || entry.node.nodeValue !== entry.value)) {
      return false;
    }
    const texts = readPiece(seg.source, translation);
    if (!texts) {
      return false;
    }
    p.applied.add(group); // keep the position of its first applied piece
    for (const [i, slice] of slots.entries()) {
      slice.text = slice.leading + decode(texts[i], slice.breaks) + slice.trailing;
      const { entry } = slice;
      // Other slices of this node may have arrived in another order. Use the
      // original text for anything still waiting or left out of the reply.
      const value = entry.slices.map(s => s.text).join("");
      if (value !== entry.value) {
        entry.node.nodeValue = value;
        entry.value = value;
      }
    }
    return true;
  }

  function restoreLines(group, rewritten) {
    for (const { node, original, value } of group.texts) {
      // A site may change one node in the run while other nodes still contain
      // translations. Restore those other nodes before scanning the run again.
      if (original !== value && node.nodeValue === value && !rewritten?.has(node)) {
        node.nodeValue = original;
      }
    }
  }

  function apply(seg, translation) {
    const { parent, nodes } = seg;
    if (!parent.isConnected || nodes.some(n => n.parentNode !== parent)) {
      return false; // the page has changed it meanwhile
    }
    const items = readInline(seg.source, translation,
      (n, originalParent) => seg.map[n].parentNode === (seg.map[originalParent] || parent));
    if (!items) {
      return false;
    }
    const doc = parent.ownerDocument;
    const undo = { texts: new Map(), children: new Map(), parents: new Map(), created: [], after: nodes.at(-1).nextSibling };
    seg.map.forEach((el, n) => {
      if (el && seg.kinds[n] === "t") {
        undo.children.set(el, kids(el));
        undo.parents.set(el, el.parentNode);
      }
    });
    const setText = (node, value) => {
      if (!undo.texts.has(node)) {
        undo.texts.set(node, node.nodeValue);
      }
      node.nodeValue = value;
    };
    const used = new Set();
    // Text goes into the original text nodes, in order; extra ones are left empty.
    const build = (list, container, pool, before) => {
      for (const item of list) {
        let node;
        if (typeof item === "string") {
          node = pool.shift();
          if (node) {
            setText(node, item);
          } else {
            node = doc.createTextNode(item);
            undo.created.push(node);
          }
        } else {
          const original = seg.map[item.n];
          if (seg.kinds[item.n] === "x") {
            if (used.has(original)) {
              continue;
            }
            node = original;
          } else if (!used.has(original)) {
            node = original;
            const own = textNodes(kids(original));
            build(item.items, original, own, null);
            own.forEach(t => setText(t, ""));
          } else {
            node = original.cloneNode(false); // the model used it twice
            undo.created.push(node);
            build(item.items, node, [], null);
          }
          used.add(original);
        }
        container.insertBefore(node, before);
      }
    };
    // A link or emphasis the model left out: its words are in the translation
    // already, so its own text goes (the original keeps it for the restore).
    // An image or code stays as it is.
    const kinds = new Map(seg.map.map((el, n) => [el, seg.kinds[n]]));
    const empty = node => {
      for (const child of kids(node)) {
        if (child.nodeType === TEXT) {
          setText(child, "");
        } else if (child.nodeType === ELEMENT && !used.has(child) && kinds.get(child) !== "x") {
          empty(child);
        }
      }
    };
    seg.undo = undo;
    try {
      const pool = textNodes(nodes);
      build(items, parent, pool, undo.after);
      pool.forEach(t => setText(t, ""));
      seg.map.forEach((el, n) => el && seg.kinds[n] === "t" && !used.has(el) && empty(el));
    } catch (e) {
      // The DOM can still throw during a write on a live page.
      restore(seg);
      throw e;
    }
    return true;
  }

  function restore(seg) {
    if (seg.pieces) {
      restoreLines(seg);
      return;
    }
    const undo = seg.undo;
    if (!undo) {
      return;
    }
    seg.undo = null;
    if ("block" in undo) {
      undo.block?.remove(); // a PDF paragraph: its box goes
      return;
    }
    for (const node of undo.created) {
      node.remove();
    }
    // Detach moved containers first. Restoring one of them can otherwise
    // make another one an ancestor of the place where it used to be.
    for (const [el, parent] of undo.parents) {
      if (el.parentNode !== parent) {
        el.remove();
      }
    }
    for (const [el, kids] of undo.children) {
      el.replaceChildren(...kids);
    }
    for (const [node, value] of undo.texts) {
      node.nodeValue = value;
    }
    const after = undo.after?.parentNode === seg.parent ? undo.after : null;
    for (const node of seg.nodes) {
      seg.parent.insertBefore(node, after);
    }
  }

  // ---------------------------------------------------------------- PDF files

  const OVERLAY = "kit-pdf-translation";

  function isPdf(doc) {
    // pdf.js loads an HTML viewer with a resource principal and keeps the PDF URL.
    return (doc.contentType === "application/pdf" || doc.nodePrincipal?.originNoSuffix === "resource://pdf.js") &&
      !!doc.getElementById("viewer");
  }

  // the text layers the viewer has finished drawing (it adds .endOfContent last)
  function pdfLayer(page) {
    const layer = page.querySelector(":scope > .textLayer");
    return layer && !layer.hidden && layer.querySelector(":scope > .endOfContent") ? layer : null;
  }

  function pdfLayers(doc) {
    const out = [];
    const pages = doc.querySelectorAll("#viewer .page");
    for (let k = 0; k < pages.length; k++) {
      const layer = pdfLayer(pages[k]);
      if (layer) {
        out.push(layer);
      }
    }
    return out;
  }

  // The pieces of text of a layer, each with its box relative to the page.
  // A piece is a span of the layer (or of a .markedContent span in it); spans
  // inside a piece are the viewer's search highlights.
  function pdfPieces(layer, frame) {
    const pieces = [];
    const families = new Map();
    const spans = layer.querySelectorAll("span");
    for (let k = 0; k < spans.length; k++) {
      const span = spans[k];
      const up = span.parentNode;
      if (span.classList.contains("markedContent") || (up !== layer && !up.classList.contains("markedContent"))) {
        continue;
      }
      const r = span.getBoundingClientRect();
      const text = span.textContent;
      pieces.push({ text, x0: r.left - frame.left, y0: r.top - frame.top, x1: r.right - frame.left, y1: r.bottom - frame.top });
      const family = span.style.fontFamily;
      if (family) {
        families.set(family, (families.get(family) || 0) + text.length);
      }
    }
    // the viewer's guess at the page's font: serif, sans-serif or monospace
    const family = [...families].sort((a, b) => b[1] - a[1])[0]?.[0] || "sans-serif";
    return { pieces, family };
  }

  function placeOverlay(entry) {
    if (entry.layer.parentNode === entry.page) {
      entry.layer.after(entry.overlay); // over the text layer, under the links
    } else {
      entry.page.append(entry.overlay);
    }
  }

  // Pages the viewer has drawn (or drawn anew: it clears a page when it zooms
  // and drops pages far from the screen) → their paragraphs; translations come
  // from the cache when a page is drawn again.
  function scanPdf(p) {
    const pages = p.doc.querySelectorAll("#viewer .page");
    for (let k = 0; k < pages.length; k++) {
      const page = pages[k];
      const layer = pdfLayer(page);
      let entry = p.pdfPages.get(page);
      if (entry && entry.layer !== layer) {
        dropPdfPage(p, entry);
        entry = null;
      }
      if (!layer) {
        continue;
      }
      if (entry) {
        if (entry.overlay.parentNode !== page) {
          placeOverlay(entry); // the viewer cleared the page, the text layer stayed
        }
        continue;
      }
      const frame = layer.getBoundingClientRect();
      if (!(frame.width > 0 && frame.height > 0)) {
        continue;
      }
      const overlay = p.doc.createElement("div");
      overlay.className = OVERLAY;
      for (const [name, value] of Object.entries({
        position: "absolute",
        inset: "0",
        "z-index": "0",
        "container-type": "size", // the boxes are sized in its units (cqh, cqw): they follow the zoom
        "pointer-events": "none",
      })) {
        overlay.style.setProperty(name, value);
      }
      entry = { page, layer, overlay, segs: new Set(), paper: undefined, dropped: false };
      placeOverlay(entry);
      p.pdfPages.set(page, entry);
      const { pieces, family } = pdfPieces(layer, frame);
      const W = frame.width;
      const H = frame.height;
      let set = p.byAnchor.get(page);
      if (!set) {
        set = new Set();
        p.byAnchor.set(page, set);
        p.io.observe(page);
      }
      for (const para of env.pdfParagraphs(pieces)) {
        if (!LETTER.test(para.text)) {
          continue;
        }
        const box = {
          x0: para.x0 / W,
          y0: para.y0 / H,
          x1: para.x1 / W,
          y1: para.y1 / H,
          size: para.size / H,
          pitch: para.pitch / H,
          padX: (0.2 * para.size) / W,
          padY: (0.12 * para.size) / H,
          lines: para.lines,
          align: para.align,
        };
        const seg = { pdf: true, entry, parent: page, box, family, source: escapeText(para.text).trim(), state: "new", tries: 0, undo: null };
        entry.segs.add(seg);
        set.add(seg);
        if (p.visible.has(page)) {
          queue(p, seg);
        }
      }
    }
    p.mo.takeRecords(); // our own overlays
  }

  function dropPdfPage(p, entry) {
    p.pdfPages.delete(entry.page);
    entry.dropped = true;
    const set = p.byAnchor.get(entry.page);
    for (const seg of entry.segs) {
      set?.delete(seg);
      p.queue.delete(seg);
      p.applied.delete(seg);
      seg.state = "gone";
      seg.undo = null;
    }
    entry.overlay.remove();
  }

  function onMutatePdf(p, records) {
    if (!p.active || p.timer) {
      return;
    }
    const ours = list => {
      for (let k = 0; k < list.length; k++) {
        if (list[k].nodeType !== ELEMENT || !list[k].classList.contains(OVERLAY)) {
          return false;
        }
      }
      return true;
    };
    for (let k = 0; k < records.length; k++) {
      const r = records[k];
      if (r.target.nodeType === ELEMENT && r.target.closest(`.${OVERLAY}`)) {
        continue; // our own boxes
      }
      if (r.type === "childList" && !r.removedNodes.length && ours(r.addedNodes)) {
        continue;
      }
      p.timer = env.setTimeout(() => {
        p.timer = 0;
        if (p.active) {
          scanPdf(p);
          pump(p);
        }
      }, RESCAN_MS);
      return;
    }
  }

  // The page's picture, small, to see the colours of the paper and the ink
  // around a paragraph. Taken once the viewer has drawn the page.
  function paper(entry) {
    if (entry.paper !== undefined) {
      return entry.paper;
    }
    if (entry.page.getAttribute("data-loaded") !== "true") {
      return null; // not drawn yet: plain colours for now, a look later
    }
    entry.paper = null;
    try {
      const canvas = entry.page.querySelector(".canvasWrapper canvas");
      if (canvas?.width && canvas.height) {
        const w = Math.min(canvas.width, 500);
        const h = Math.max(1, Math.round((canvas.height * w) / canvas.width));
        const small = entry.page.ownerDocument.createElement("canvas");
        small.width = w;
        small.height = h;
        const ctx = small.getContext("2d");
        ctx.imageSmoothingEnabled = false; // pixels as they are, not blurred into grey
        ctx.drawImage(canvas, 0, 0, w, h);
        entry.paper = { w, h, data: ctx.getImageData(0, 0, w, h).data };
      }
    } catch (e) {
      // the picture can't be read: plain colours
    }
    return entry.paper;
  }

  function colors(seg) {
    const plain = { bg: "rgb(255, 255, 255)", ink: "rgb(0, 0, 0)" };
    const pic = paper(seg.entry);
    if (!pic) {
      return plain;
    }
    const { w, h, data } = pic;
    const pixel = (fx, fy) => {
      const x = Math.min(w - 1, Math.max(0, Math.round(fx * w)));
      const y = Math.min(h - 1, Math.max(0, Math.round(fy * h)));
      const i = (y * w + x) * 4;
      return data[i + 3] ? [data[i], data[i + 1], data[i + 2]] : [255, 255, 255];
    };
    const distance = (a, c) => Math.hypot(a[0] - c[0], a[1] - c[1], a[2] - c[2]);
    const b = seg.box;
    const left = b.x0 - 2 * b.padX;
    const right = b.x1 + 2 * b.padX;
    const top = b.y0 - 2 * b.padY;
    const bottom = b.y1 + 2 * b.padY;
    const middle = (b.y0 + b.y1) / 2;
    // the paper: the commonest colour just around the box
    const around = [[left, top], [right, top], [left, bottom], [right, bottom], [left, middle], [right, middle]].map(([x, y]) => pixel(x, y));
    let bg = around[0];
    let most = 0;
    for (const c of around) {
      const n = around.filter(o => distance(o, c) < 24).length;
      if (n > most) {
        most = n;
        bg = c;
      }
    }
    // the ink: inside the box, the colour farthest from the paper
    let ink = null;
    let far = 0;
    const x0 = Math.floor(b.x0 * w);
    const x1 = Math.ceil(b.x1 * w);
    const y0 = Math.floor(b.y0 * h);
    const y1 = Math.ceil(b.y1 * h);
    const step = Math.max(1, Math.round(Math.sqrt(((x1 - x0) * (y1 - y0)) / 4000)));
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const c = pixel(x / w, y / h);
        const d = distance(c, bg);
        if (d > far) {
          far = d;
          ink = c;
        }
      }
    }
    if (!ink || far < 80) {
      ink = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 128 ? [0, 0, 0] : [255, 255, 255];
    }
    const rgb = c => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    return { bg: rgb(bg), ink: rgb(ink) };
  }

  const percent = v => `${(v * 100).toFixed(4)}%`;
  const cqh = v => `${(v * 100).toFixed(4)}cqh`;
  const cqw = v => `${(v * 100).toFixed(4)}cqw`;
  const MIN_SCALE = 0.6; // a translation longer than the original is set this much smaller, at most

  // A longer translation is set smaller until it fits the box; if it still
  // doesn't, the box grows: rightwards for one line, down for a paragraph.
  function fit(block, box) {
    if (!block.clientWidth || !block.clientHeight) {
      return; // not laid out: nothing to measure
    }
    const one = box.lines < 2;
    const over = () => (one ? block.scrollWidth / block.clientWidth : block.scrollHeight / block.clientHeight);
    let scale = 1;
    for (let k = 0; k < 6; k++) {
      const o = over();
      if (!(o > 1.01) || scale <= MIN_SCALE) {
        break;
      }
      scale = Math.max(MIN_SCALE, scale / (one ? o : Math.sqrt(o)));
      block.style.setProperty("font-size", cqh(box.size * scale));
    }
    if (over() > 1.01) {
      const side = one ? "width" : "height";
      block.style.setProperty(`min-${side}`, block.style.getPropertyValue(side));
      block.style.setProperty(side, one ? "max-content" : "auto");
      block.style.setProperty("overflow", "visible");
    }
  }

  function applyPdf(p, seg, translation) {
    const entry = seg.entry;
    if (entry.dropped || !entry.layer.isConnected) {
      return false;
    }
    if (entry.overlay.parentNode !== entry.page) {
      placeOverlay(entry);
    }
    seg.undo = { block: null };
    const text = unescapeText(translation.replace(/<\/?[tx]\d+\s*\/?>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text === unescapeText(seg.source)) {
      return true; // nothing to change: a formula, a name — the page's own text stays
    }
    const b = seg.box;
    const { bg, ink } = colors(seg);
    const block = p.doc.createElement("div");
    block.className = `${OVERLAY}-block`;
    block.lang = p.to; // for hyphenation
    block.textContent = text;
    const lineHeight = b.lines > 1 && b.pitch > 0 ? Math.min(2, Math.max(1, b.pitch / b.size)) : 1;
    for (const [name, value] of Object.entries({
      position: "absolute",
      left: percent(b.x0 - b.padX),
      top: percent(b.y0 - b.padY),
      width: percent(b.x1 - b.x0 + 2 * b.padX),
      height: percent(b.y1 - b.y0 + 2 * b.padY),
      padding: `${cqh(b.padY)} ${cqw(b.padX)}`,
      margin: "0",
      "box-sizing": "border-box",
      "background-color": bg,
      color: ink,
      "font-family": seg.family,
      "font-size": cqh(b.size),
      "font-weight": "normal",
      "font-style": "normal",
      "line-height": String(lineHeight),
      "text-align": b.align,
      "text-indent": "0",
      "white-space": b.lines > 1 ? "normal" : "nowrap",
      hyphens: "auto",
      "overflow-wrap": "break-word",
      overflow: "hidden",
      "pointer-events": "auto", // its words can be selected and copied
      "user-select": "text",
      cursor: "text",
    })) {
      block.style.setProperty(name, value);
    }
    entry.overlay.append(block);
    fit(block, b);
    seg.undo.block = block;
    return true;
  }

  // ---------------------------------------------------------------- the translation of a page

  // translations by language and model: another model translates anew
  function cacheFor(to, model) {
    const key = `${to}\n${model}`;
    let cache = caches.get(key);
    if (!cache) {
      cache = new Map();
      caches.set(key, cache);
    }
    return cache;
  }

  function create(doc, to, from, model) {
    const w = doc.defaultView;
    const p = {
      doc,
      win: w,
      innerWindowId: w.windowGlobalChild.innerWindowId,
      to,
      from,
      model,
      active: true,
      paused: false,
      error: "",
      owner: new WeakMap(), // top nodes of a segment or line group → their owner
      byAnchor: new WeakMap(), // a segment's parent → its segments
      visible: new WeakSet(), // parents on screen or near it
      churn: new WeakMap(), // parent → times the page rewrote its translation
      queue: new Set(), // segments to send, on screen or near it
      batches: new Map(), // id → segments, on their way
      contextBatch: null, // one extended request at a time, leaving room for regular batches
      applied: new Set(), // segments and line groups in the order they were applied
      dirty: new Map(), // container to look at again → deep (see scan)
      timer: 0,
      sent: 0,
      reported: "",
      cache: cacheFor(to, model),
      pdfPages: new Map(), // a PDF's page element → its text layer, overlay and paragraphs
    };
    if (isPdf(doc)) {
      // the viewer scrolls its own container: "near the screen" is near what it shows
      const root = doc.getElementById("viewerContainer");
      p.io = new w.IntersectionObserver(entries => onIntersect(p, entries), { root, rootMargin: "100% 0px" });
      p.mo = new w.MutationObserver(records => onMutatePdf(p, records));
      p.mo.observe(doc.getElementById("viewer"), { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
      scanPdf(p);
      return p;
    }
    p.io = new w.IntersectionObserver(entries => onIntersect(p, entries), { rootMargin: "100% 0px" });
    p.mo = new w.MutationObserver(records => onMutate(p, records));
    p.mo.observe(doc.body, { childList: true, subtree: true, characterData: true });
    collect(p, doc.body);
    return p;
  }

  function queue(p, seg) {
    if (seg.state === "new") {
      seg.state = "queued";
      p.queue.add(seg);
    }
  }

  function onIntersect(p, entries) {
    if (!p.active) {
      return;
    }
    for (let k = 0; k < entries.length; k++) {
      const entry = entries[k];
      const set = p.byAnchor.get(entry.target);
      if (entry.isIntersecting) {
        p.visible.add(entry.target);
      } else {
        p.visible.delete(entry.target);
      }
      for (const seg of set || []) {
        if (entry.isIntersecting) {
          queue(p, seg);
        } else if (seg.state === "queued") {
          seg.state = "new"; // scrolled away before its turn
          p.queue.delete(seg);
        }
      }
    }
    pump(p);
  }

  function remember(p, source, translation) {
    const cache = p.cache;
    cache.set(source, translation);
    if (cache.size > CACHE_SIZE) {
      cache.delete(cache.keys().next().value);
    }
  }

  function finish(p, seg, translation) {
    if (seg.group) {
      // Process any page writes before discarding records from our own writes.
      const records = p.mo.takeRecords();
      if (records.length) {
        onMutate(p, records);
      }
      if (seg.state === "gone") {
        return;
      }
    }
    remember(p, seg.source, translation);
    let ok = false;
    try {
      if (seg.group) {
        ok = applyLinePiece(p, seg, translation);
      } else {
        ok = seg.pdf ? applyPdf(p, seg, translation) : apply(seg, translation);
      }
    } catch (e) {
      console.error("kit-translate:", e);
    }
    p.mo.takeRecords(); // our own changes are not the page's
    seg.state = ok ? "done" : "gone";
    if (ok && !seg.group) {
      p.applied.add(seg);
    }
  }

  function pump(p) {
    if (!p.active) {
      return;
    }
    for (const seg of p.queue) {
      const hit = p.cache.get(seg.source);
      if (hit !== undefined) {
        p.queue.delete(seg);
        finish(p, seg, hit);
      }
    }
    if (!p.paused && p.queue.size && p.batches.size < PARALLEL) {
      // the nearest to the screen first, top to bottom
      const height = p.win.innerHeight;
      const seen = new Set();
      const order = [];
      for (const seg of p.queue) {
        const { group } = seg;
        if (group && seen.has(group)) {
          continue;
        }
        // Keep all queued pieces of a run together, in original order even
        // when a missing piece is retried.
        const parts = group ? group.pieces.filter(piece => p.queue.has(piece)) : [seg];
        const size = parts.reduce((total, piece) => total + piece.source.length, 0);
        const extended = group && (size > BATCH_CHARS || parts.length > BATCH_SEGMENTS);
        if (group) {
          seen.add(group);
        }
        let r = seg.parent.getBoundingClientRect();
        if (seg.pdf) {
          // a paragraph's place on its page
          r = { top: r.top + seg.box.y0 * r.height, bottom: r.top + seg.box.y1 * r.height };
        }
        order.push({ seg, parts, size, extended, away: r.bottom < 0 ? -r.bottom : r.top > height ? r.top - height : 0, top: r.top });
      }
      order.sort((a, b) => a.away - b.away || a.top - b.top);
      let i = 0;
      while (i < order.length && p.batches.size < PARALLEL) {
        const limit = p.sent < 2 ? FIRST_CHARS : BATCH_CHARS;
        const batch = [];
        let chars = 0;
        let contextGroup = null;
        while (i < order.length && batch.length < BATCH_SEGMENTS) {
          const { seg, parts, size, extended } = order[i];
          if (p.contextBatch && (extended || p.contextBatch.group === seg.group)) {
            i++;
            continue; // use the other slots for regular requests
          }
          if (batch.length && (extended || chars + size > limit || batch.length + parts.length > BATCH_SEGMENTS)) {
            break;
          }
          i++;
          if (!seg.parent.isConnected) {
            for (const part of parts) {
              part.state = "gone";
              p.queue.delete(part);
            }
            continue;
          }
          if (extended) {
            contextGroup = seg.group;
            // A whole run has its own request unless it exceeds this cap.
            // Stop only between pieces so each reply can still stream.
            for (const part of parts) {
              if (batch.length >= BATCH_SEGMENTS || (batch.length && chars + part.source.length > LINE_BATCH_CHARS)) {
                break;
              }
              batch.push(part);
              chars += part.source.length;
            }
            break;
          }
          batch.push(...parts);
          chars += size;
        }
        if (!batch.length) {
          continue;
        }
        const id = ++batchCounter;
        if (contextGroup) {
          p.contextBatch = { id, group: contextGroup };
        }
        p.batches.set(id, batch);
        batchPages.set(id, p);
        p.sent++;
        for (const seg of batch) {
          seg.state = "pending";
          if (seg.group) {
            seg.group.sent = true; // a retry or failed reply must still count toward churn
          }
          p.queue.delete(seg);
        }
        env.send("KitTranslate:Batch", {
          id,
          innerWindowId: p.innerWindowId,
          model: p.model,
          to: p.to,
          from: p.from,
          title: p.doc.title,
          host: p.win.location.host,
          segments: batch.map(seg => seg.source),
        });
      }
    }
    report(p);
  }

  function markDirty(p, container, deep) {
    p.dirty.set(container, p.dirty.get(container) || deep);
  }

  // The page changed: new content gets translated; a segment the page rewrote
  // is translated again (its original can't be restored any more) — a few
  // times, not for every tick of a clock.
  function onMutate(p, records) {
    if (!p.active) {
      return;
    }
    const lineChanges = new Map();
    const changed = (group, node) => {
      if (!lineChanges.has(group)) {
        lineChanges.set(group, new Set());
      }
      if (node) {
        lineChanges.get(group).add(node);
      }
    };
    for (let k = 0; k < records.length; k++) {
      const r = records[k];
      const seg = ownerOf(p, r.target);
      if (seg?.pieces) {
        changed(seg, r.type === "characterData" ? r.target : null);
      } else if (seg) {
        if (seg.state === "pending" || seg.state === "done") {
          seg.undo = null;
          seg.state = "gone";
          const times = (p.churn.get(seg.parent) || 0) + 1;
          p.churn.set(seg.parent, times);
          if (times <= CHURN_LIMIT) {
            seg.nodes.forEach(node => p.owner.delete(node)); // free to be found again
            markDirty(p, seg.parent, false);
          }
        }
      } else if (r.type === "childList") {
        for (let k2 = 0; k2 < r.addedNodes.length; k2++) {
          const node = r.addedNodes[k2];
          if (node.nodeType === ELEMENT && !flowing(node)) {
            markDirty(p, node, true); // a new block: everything in it
          } else {
            markDirty(p, r.target, false); // new text in a line: the container's runs
          }
        }
      }
      if (r.type === "childList") {
        for (let k2 = 0; k2 < r.removedNodes.length; k2++) {
          const owner = p.owner.get(r.removedNodes[k2]);
          if (owner?.pieces) {
            changed(owner, null);
          }
        }
      }
    }
    for (const [group, rewritten] of lineChanges) {
      const applied = p.applied.delete(group);
      if (applied) {
        restoreLines(group, rewritten);
      }
      const set = p.byAnchor.get(group.parent);
      for (const piece of group.pieces) {
        piece.state = "gone";
        p.queue.delete(piece);
        set?.delete(piece);
      }
      const times = (p.churn.get(group.parent) || 0) + Number(group.sent || applied);
      p.churn.set(group.parent, times);
      if (times <= CHURN_LIMIT) {
        group.nodes.forEach(node => p.owner.delete(node));
        markDirty(p, group.parent, false);
      }
    }
    if (lineChanges.size) {
      p.mo.takeRecords(); // these restores are ours, too
    }
    if (p.dirty.size && !p.timer) {
      p.timer = env.setTimeout(() => rescan(p), RESCAN_MS);
    }
  }

  function rescan(p) {
    p.timer = 0;
    if (!p.active) {
      return;
    }
    const dirty = [...p.dirty].filter(([c]) => c.isConnected && c.nodeType === ELEMENT);
    p.dirty.clear();
    for (const [c, deep] of dirty) {
      const covered = dirty.some(([o, oDeep]) => oDeep && o !== c && o.contains(c));
      if (!covered && !insideOpaque(c, p.doc.body)) {
        collect(p, c, deep);
      }
    }
    pump(p);
  }

  function report(p) {
    const state = {
      active: p.active,
      busy: p.active && !p.paused && (p.batches.size > 0 || p.queue.size > 0),
      error: p.error,
      to: p.to,
      from: p.from,
      model: p.model,
    };
    const key = JSON.stringify(state);
    if (key !== p.reported) {
      p.reported = key;
      env.send("KitTranslate:State", state);
    }
  }

  function start({ to, from, model, innerWindowId, manual }) {
    const w = win();
    const doc = w?.document;
    const scheme = doc?.location?.protocol;
    if (!innerWindowId || innerWindowId !== w?.windowGlobalChild?.innerWindowId ||
        !doc?.body || !(/^https?:$/.test(scheme) || (manual && scheme === "file:"))) {
      return;
    }
    let p = pages.get(doc);
    if (p && (p.to !== to || p.model !== model)) {
      stop(p); // another language or model: from the original again
      p = null;
    }
    if (!p) {
      p = create(doc, to, from, model);
      pages.set(doc, p);
    }
    p.from = from || p.from;
    p.paused = false;
    p.error = "";
    pump(p);
  }

  function stop(p) {
    if ([...p.applied].some(seg => seg.pieces)) {
      onMutate(p, p.mo.takeRecords());
    }
    p.active = false;
    p.io.disconnect();
    p.mo.disconnect();
    env.clearTimeout(p.timer);
    for (const id of p.batches.keys()) {
      batchPages.delete(id);
    }
    p.batches.clear();
    p.queue.clear();
    for (const seg of [...p.applied].reverse()) {
      try {
        restore(seg);
      } catch (e) {
        console.error("kit-translate:", e);
      }
    }
    p.applied.clear();
    for (const entry of p.pdfPages.values()) {
      entry.dropped = true;
      entry.overlay.remove();
    }
    p.pdfPages.clear();
    pages.delete(p.doc);
    report(p);
  }

  // ---------------------------------------------------------------- the page for the window

  // Some of the page's text, for the browser to tell its language.
  function sample(roots, max = 2500) {
    let out = "";
    for (const root of roots) {
      const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
      for (let n = walker.nextNode(); n && out.length < max; n = walker.nextNode()) {
        if (OPAQUE.has(n.parentNode?.localName)) {
          continue;
        }
        const text = n.nodeValue.replace(/\s+/g, " ").trim();
        if (text.length > 1) {
          out += text + " ";
        }
      }
    }
    return out.slice(0, max);
  }

  // For the language: the page's main part when it marks one, shows it and has
  // text there — the menus around it are often in the reader's own language
  // (an English post on X, in Russian menus); the whole page otherwise.
  function pageSample(doc) {
    const main = doc.querySelector("main, [role='main']");
    const text = main?.checkVisibility() ? sample([main]) : "";
    return text.length >= 100 ? text : sample([doc.body]);
  }

  function info() {
    const w = win();
    const doc = w?.document;
    if (!doc?.body || !/^(https?|file):$/.test(w.location.protocol)) {
      return null;
    }
    const p = pages.get(doc);
    // a PDF: the text of its pages, not of the viewer, whose language is the browser's
    const pdf = isPdf(doc);
    return {
      innerWindowId: w.windowGlobalChild.innerWindowId,
      lang: pdf ? "" : doc.documentElement.getAttribute("lang") || "",
      sample: pdf ? sample(pdfLayers(doc)) : pageSample(doc),
      state: p ? { active: true, busy: false, error: p.error, to: p.to, from: p.from, model: p.model } : null,
    };
  }

  // A PDF's text appears once the viewer has drawn its first pages: the window
  // hears of it then, and once more when there is enough text to be sure of
  // the language.
  function watchPdf(doc) {
    const viewer = doc.getElementById("viewer");
    let timer = 0;
    let told = false;
    const look = () => {
      timer = 0;
      if (win()?.document !== doc) {
        observer.disconnect(); // another page in the tab
        return;
      }
      const layers = pdfLayers(doc);
      if (!layers.length) {
        return;
      }
      const enough = sample(layers).length >= 300;
      if (enough || !told) {
        told = true;
        sendInfo();
      }
      if (enough) {
        observer.disconnect();
      }
    };
    const observer = new doc.defaultView.MutationObserver(() => {
      timer ||= env.setTimeout(look, RESCAN_MS);
    });
    observer.observe(viewer, { childList: true, subtree: true });
  }

  // onlyIfShort — the sample sent before: send again only if that was short;
  // panel — the number of the panel's question, sent back with the answer
  function sendInfo(onlyIfShort, panel) {
    if (env.isPrivate()) {
      return;
    }
    try {
      const data = info();
      if (data && !(onlyIfShort && onlyIfShort.length >= 300)) {
        env.send("KitTranslate:Page", panel ? { ...data, panel } : data);
      }
      return data;
    } catch (e) {
      console.error("kit-translate:", e);
    }
  }

  let lastInfo = null;
  const topDocument = event => event.target === win()?.document;
  env.on("DOMContentLoaded", event => {
    if (topDocument(event)) {
      lastInfo = sendInfo();
      try {
        if (isPdf(event.target) && !env.isPrivate()) {
          watchPdf(event.target);
        }
      } catch (e) {
        console.error("kit-translate:", e);
      }
    }
  });
  // the page may fill itself in after its markup: one more look once it has loaded
  env.on("load", event => {
    if (topDocument(event)) {
      sendInfo(lastInfo?.sample || "");
    }
  });
  env.on("pageshow", event => {
    if (event.persisted && topDocument(event)) {
      sendInfo(); // back from the back-forward cache, maybe translated
    }
  });

  // the panel's question carries a number: the answer carries it back
  env.listen("KitTranslate:Probe", ({ panel } = {}) => sendInfo(null, panel));
  env.listen("KitTranslate:Start", data => {
    if (!env.isPrivate()) {
      try {
        start(data);
      } catch (e) {
        console.error("kit-translate:", e);
      }
    }
  });
  env.listen("KitTranslate:Restore", ({ innerWindowId } = {}) => {
    const w = win();
    if (innerWindowId && innerWindowId !== w?.windowGlobalChild?.innerWindowId) {
      return;
    }
    const doc = w?.document;
    const p = doc && pages.get(doc);
    if (p) {
      stop(p);
    } else {
      env.send("KitTranslate:State", { active: false, busy: false, error: "" });
    }
  });
  env.listen("KitTranslate:Result", ({ id, i, text }) => {
    const p = batchPages.get(id);
    const seg = p?.batches.get(id)?.[i];
    if (seg && p.active) {
      if (seg.state === "pending") {
        finish(p, seg, text);
      } else {
        remember(p, seg.source, text); // its place is gone (a PDF page drawn anew): for the next one
      }
    }
  });
  env.listen("KitTranslate:Done", ({ id, missing, error }) => {
    const p = batchPages.get(id);
    batchPages.delete(id);
    const batch = p?.batches.get(id);
    if (!batch) {
      return;
    }
    p.batches.delete(id);
    if (p.contextBatch?.id === id) {
      p.contextBatch = null;
    }
    if (!p.active) {
      return;
    }
    if (error) {
      // stop here; "Try again" in the panel sends what is left
      p.paused = true;
      p.error = error;
      for (const seg of batch) {
        if (seg.state === "pending") {
          seg.state = "queued";
          p.queue.add(seg);
        }
      }
    } else {
      for (const i of missing || []) {
        const seg = batch[i];
        if (seg?.state === "pending") {
          seg.state = ++seg.tries < 2 ? "queued" : "failed"; // left out by the model: once more
          if (seg.state === "queued") {
            p.queue.add(seg);
          }
        }
      }
    }
    pump(p);
  });
}
