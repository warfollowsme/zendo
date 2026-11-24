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
//
// What is on screen goes first; the rest follows as the page is scrolled
// (IntersectionObserver), and new content (MutationObserver) is translated too.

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

  const escapeText = s => s.replace(/\s+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  const unescapeText = s => s.replace(/&(lt|gt|amp|quot|apos|nbsp|#39);/g, (m, e) => ENTITIES[e]);

  function serialize(nodes, seg) {
    let out = "";
    for (const node of nodes) {
      if (node.nodeType === TEXT) {
        out += escapeText(node.nodeValue);
      } else if (node.nodeType === ELEMENT) {
        const n = seg.map.length;
        seg.map.push(node);
        if (opaque(node) || !LETTER.test(node.textContent)) {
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
    const seg = { parent, nodes, map: [null], kinds: [null], state: "new", tries: 0, undo: null };
    seg.source = serialize(nodes, seg).replace(/\s+/g, " ").trim();
    if (!LETTER.test(seg.source.replace(/<[^>]*>|&\w+;/g, ""))) {
      return;
    }
    for (const node of nodes) {
      p.owner.set(node, seg);
    }
    out.push(seg);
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
        if (flowing(node)) {
          run.push(node);
        } else {
          flush();
          if (deep && !opaque(node)) {
            scan(p, node, out, deep);
          }
        }
      }
    }
    flush();
  }

  function collect(p, container, deep = true) {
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

  // "<t1>Hello</t1> world" → [{ n: 1, items: ["Hello"] }, " world"]
  function parse(text, seg) {
    const root = { items: [] };
    const stack = [root];
    const push = s => s && stack.at(-1).items.push(unescapeText(s));
    const re = /<(\/?)[tx](\d+)\s*(\/?)>/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      push(text.slice(last, m.index));
      last = re.lastIndex;
      const [, close, num, selfClosing] = m;
      const n = Number(num);
      const kind = seg.kinds[n];
      if (!kind) {
        continue; // a tag the segment never had
      }
      if (kind === "x") {
        if (!close) {
          stack.at(-1).items.push({ n });
        }
      } else if (selfClosing) {
        stack.at(-1).items.push({ n, items: [] });
      } else if (!close) {
        const frame = { n, items: [] };
        stack.at(-1).items.push(frame);
        stack.push(frame);
      } else {
        const at = stack.findLastIndex(f => f.n === n);
        if (at > 0) {
          stack.length = at;
        }
      }
    }
    push(text.slice(last));
    return root.items;
  }

  const textNodes = list => list.filter(n => n.nodeType === TEXT);

  function apply(seg, translation) {
    const { parent, nodes } = seg;
    if (!parent.isConnected || nodes.some(n => n.parentNode !== parent)) {
      return false; // the page has changed it meanwhile
    }
    const items = parse(translation, seg);
    const doc = parent.ownerDocument;
    const undo = { texts: new Map(), children: new Map(), created: [], after: nodes.at(-1).nextSibling };
    seg.map.forEach((el, n) => el && seg.kinds[n] === "t" && undo.children.set(el, kids(el)));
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
    const pool = textNodes(nodes);
    build(items, parent, pool, undo.after);
    pool.forEach(t => setText(t, ""));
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
    seg.map.forEach((el, n) => el && seg.kinds[n] === "t" && !used.has(el) && empty(el));
    seg.undo = undo;
    return true;
  }

  function restore(seg) {
    const undo = seg.undo;
    if (!undo) {
      return;
    }
    seg.undo = null;
    for (const node of undo.created) {
      node.remove();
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
      to,
      from,
      model,
      active: true,
      paused: false,
      error: "",
      owner: new WeakMap(), // a segment's top nodes → the segment
      byAnchor: new WeakMap(), // a segment's parent → its segments
      visible: new WeakSet(), // parents on screen or near it
      churn: new WeakMap(), // parent → times the page rewrote its translation
      queue: new Set(), // segments to send, on screen or near it
      batches: new Map(), // id → segments, on their way
      applied: [],
      dirty: new Map(), // container to look at again → deep (see scan)
      timer: 0,
      sent: 0,
      reported: "",
      cache: cacheFor(to, model),
    };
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

  function finish(p, seg, translation) {
    const cache = p.cache;
    cache.set(seg.source, translation);
    if (cache.size > CACHE_SIZE) {
      cache.delete(cache.keys().next().value);
    }
    let ok = false;
    try {
      ok = apply(seg, translation);
    } catch (e) {
      console.error("kit-translate:", e);
    }
    p.mo.takeRecords(); // our own changes are not the page's
    seg.state = ok ? "done" : "gone";
    if (ok) {
      p.applied.push(seg);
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
      const order = [...p.queue]
        .map(seg => {
          const r = seg.parent.getBoundingClientRect();
          return { seg, away: r.bottom < 0 ? -r.bottom : r.top > height ? r.top - height : 0, top: r.top };
        })
        .sort((a, b) => a.away - b.away || a.top - b.top);
      let i = 0;
      while (i < order.length && p.batches.size < PARALLEL) {
        const limit = p.sent < 2 ? FIRST_CHARS : BATCH_CHARS;
        const batch = [];
        let chars = 0;
        while (i < order.length && batch.length < BATCH_SEGMENTS) {
          const seg = order[i].seg;
          if (batch.length && chars + seg.source.length > limit) {
            break;
          }
          i++;
          if (!seg.parent.isConnected) {
            seg.state = "gone";
            p.queue.delete(seg);
            continue;
          }
          batch.push(seg);
          chars += seg.source.length;
        }
        if (!batch.length) {
          continue;
        }
        const id = ++batchCounter;
        p.batches.set(id, batch);
        batchPages.set(id, p);
        p.sent++;
        for (const seg of batch) {
          seg.state = "pending";
          p.queue.delete(seg);
        }
        env.send("KitTranslate:Batch", {
          id,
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
    for (let k = 0; k < records.length; k++) {
      const r = records[k];
      let seg = null;
      for (let n = r.target; n && n !== p.doc.body; n = n.parentNode) {
        seg = p.owner.get(n);
        if (seg) {
          break;
        }
      }
      if (seg) {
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

  function start(to, from, model) {
    const doc = win()?.document;
    if (!doc?.body || !/^(https?|file):$/.test(doc.location?.protocol)) {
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
    p.active = false;
    p.io.disconnect();
    p.mo.disconnect();
    env.clearTimeout(p.timer);
    for (const id of p.batches.keys()) {
      batchPages.delete(id);
    }
    p.batches.clear();
    p.queue.clear();
    for (const seg of p.applied.reverse()) {
      try {
        restore(seg);
      } catch (e) {
        console.error("kit-translate:", e);
      }
    }
    p.applied = [];
    pages.delete(p.doc);
    report(p);
  }

  // ---------------------------------------------------------------- the page for the window

  // Some of the page's text, for the browser to tell its language.
  function sample(body, max = 2500) {
    const walker = body.ownerDocument.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */);
    let out = "";
    for (let n = walker.nextNode(); n && out.length < max; n = walker.nextNode()) {
      if (OPAQUE.has(n.parentNode?.localName)) {
        continue;
      }
      const text = n.nodeValue.replace(/\s+/g, " ").trim();
      if (text.length > 1) {
        out += text + " ";
      }
    }
    return out.slice(0, max);
  }

  function info() {
    const w = win();
    const doc = w?.document;
    if (!doc?.body || !/^(https?|file):$/.test(w.location.protocol)) {
      return null;
    }
    const p = pages.get(doc);
    return {
      url: doc.URL,
      lang: doc.documentElement.getAttribute("lang") || "",
      sample: sample(doc.body),
      state: p ? { active: true, busy: false, error: p.error, to: p.to, from: p.from, model: p.model } : null,
    };
  }

  function sendInfo(onlyIfShort) {
    if (env.isPrivate()) {
      return;
    }
    try {
      const data = info();
      if (data && !(onlyIfShort && onlyIfShort.length >= 300)) {
        env.send("KitTranslate:Page", data);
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

  env.listen("KitTranslate:Probe", () => sendInfo());
  env.listen("KitTranslate:Start", ({ to, from, model }) => {
    if (!env.isPrivate()) {
      try {
        start(to, from, model);
      } catch (e) {
        console.error("kit-translate:", e);
      }
    }
  });
  env.listen("KitTranslate:Restore", () => {
    const doc = win()?.document;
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
    if (seg && p.active && seg.state === "pending") {
      finish(p, seg, text);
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
