// Tests for the AI translator's core (resources/kit-translate/engine.sys.mjs):
// languages, the reply parser as the reply streams in, the cache, and the
// requests that go to the model — through the assistant's real agents, without
// tools. Run by bin/check, or directly: node tests/translate.test.mjs
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { resolve } from "./_gecko.mjs";

if (nodeModule.registerHooks) {
  nodeModule.registerHooks({ resolve });
} else {
  nodeModule.register("./_gecko.mjs", import.meta.url);
}

const prefs = {
  "kit.ai.compatible-url": "http://server.test/v1",
  "browser.translations.mostRecentTargetLanguages": "en,ru",
};
globalThis.Services = {
  logins: {
    searchLoginsAsync: async () => ["anthropic", "openai", "compatible"].map(username => ({ username, password: "test-key" })),
  },
  prefs: {
    getStringPref: (name, fallback) => prefs[name] ?? fallback,
    setStringPref: (name, value) => (prefs[name] = value),
  },
  uuid: { generateUUID: () => ({ toString: () => "{00000000-0000-0000-0000-000000000000}" }) },
  locale: { appLocaleAsBCP47: "en-US" },
};

const t = await import("../profile/chrome/resources/kit-translate/engine.sys.mjs");

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
  } catch (e) {
    failed++;
    console.error(`✗ ${name}\n  ${String(e.stack || e.message).split("\n").join("\n  ")}`);
  }
}

// A provider that streams a reply, given as text pieces, in its own format.
function server(format, pieces) {
  const requests = [];
  const frame = {
    chat: text => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    responses: text => `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
    anthropic: text =>
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
  }[format];
  const start = {
    chat: "",
    responses: "",
    anthropic: `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
  }[format];
  const fetch = async (url, { body, signal }) => {
    requests.push({ url, body: JSON.parse(body) });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(start));
        for (const piece of pieces) {
          controller.enqueue(encoder.encode(frame(piece)));
        }
        if (format === "chat") {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      },
    });
    signal?.throwIfAborted();
    return new Response(stream, { status: 200 });
  };
  return { requests, win: { fetch, AbortController } };
}

// ---------------------------------------------------------------- languages

await check("language tags are brought to the menus' codes", () => {
  assert.equal(t.normalizeLanguage("en-US"), "en");
  assert.equal(t.normalizeLanguage("ru"), "ru");
  assert.equal(t.normalizeLanguage("zh"), "zh-Hans");
  assert.equal(t.normalizeLanguage("zh-TW"), "zh-Hant");
  assert.equal(t.normalizeLanguage("zh-Hant-HK"), "zh-Hant");
  assert.equal(t.normalizeLanguage("iw"), "he");
  assert.equal(t.normalizeLanguage("no"), "nb");
  assert.equal(t.normalizeLanguage("pt_BR"), "pt");
  assert.equal(t.normalizeLanguage("un"), "", "the detector's 'unknown'");
  assert.equal(t.normalizeLanguage(""), "");
  assert.equal(t.normalizeLanguage("not a tag!"), "");
  assert.ok(t.sameLanguage("en-GB", "en"));
  assert.ok(!t.sameLanguage("", "en"), "an unknown language is not the target");
  assert.ok(!t.sameLanguage("zh-Hans", "zh-Hant"));
  assert.equal(t.languageName("ru"), "Russian");
});

await check("the target language: the panel's, then Firefox's last one", () => {
  assert.equal(t.defaultTarget(), "ru", "the last of Firefox's recent target languages");
  prefs["kit.translate.to"] = "de";
  assert.equal(t.defaultTarget(), "de");
  delete prefs["kit.translate.to"];
});

await check("'Always translate' adds and removes a language", () => {
  t.setAlways("en-US", true);
  t.setAlways("de", true);
  t.setAlways("en", true);
  assert.deepEqual(t.alwaysLanguages(), ["de", "en"]);
  t.setAlways("de", false);
  assert.deepEqual(t.alwaysLanguages(), ["en"]);
  delete prefs["kit.translate.always"];
});

// ---------------------------------------------------------------- the reply

await check("segments are taken as their closing tags arrive, split anywhere", () => {
  const got = [];
  const reader = new t.SegmentReader(3, (i, text) => got.push([i, text]));
  const reply = "<s1>Привет, <t1>мир</t1></s1>\n<s2>Два</s2>\n<s3>Три <x2/> и всё</s3>";
  for (let i = 0; i < reply.length; i += 4) {
    reader.push(reply.slice(i, i + 4));
    if (i === 28) {
      assert.deepEqual(got, [[0, "Привет, <t1>мир</t1>"]], "the first segment arrives before the reply ends");
    }
  }
  reader.end();
  assert.deepEqual(got, [
    [0, "Привет, <t1>мир</t1>"],
    [1, "Два"],
    [2, "Три <x2/> и всё"],
  ]);
  assert.deepEqual(reader.missing(), []);
});

await check("what the model left out or got wrong is reported, not invented", () => {
  const got = [];
  const reader = new t.SegmentReader(3, (i, text) => got.push([i, text]));
  reader.push("```\n<s1>Один</s1>\n<s1>Again</s1>\n<s9>Extra</s9>\n<s3>Три, без конца");
  reader.end();
  assert.deepEqual(got, [
    [0, "Один"],
    [2, "Три, без конца"],
  ]);
  assert.deepEqual(reader.missing(), [1]);
});

await check("a single segment sent back without its tag still counts", () => {
  const got = [];
  const reader = new t.SegmentReader(1, (i, text) => got.push(text));
  reader.push("Войти");
  reader.end();
  assert.deepEqual(got, ["Войти"]);
});

await check("the batch goes as numbered lines", () => {
  assert.equal(t.batchInput(["a &lt; b", "<t1>c</t1>"]), "<s1>a &lt; b</s1>\n<s2><t1>c</t1></s2>");
  const prompt = t.pagePrompt({ to: "ru", from: "en", title: "Docs", host: "example.com" });
  assert.match(prompt, /into Russian/);
  assert.match(prompt, /"Docs" on example\.com, mostly in English/);
  assert.match(t.textPrompt({ to: "de" }), /into German/);
});

// ---------------------------------------------------------------- requests

await check("a page batch through an OpenAI-compatible server: no tools, streamed, then cached", async () => {
  const fake = server("chat", ["<s1>При", "вет</s1>\n<s2><t1>Ссылка</t1> тут</s2>"]);
  const choice = { provider: "compatible", model: "some/model" };
  const segments = ["Hello", "<t1>Link</t1> here"];
  const got = [];
  const missing = await t.translateSegments({
    win: fake.win,
    choice,
    to: "ru",
    from: "en",
    title: "T",
    host: "h.test",
    segments,
    onSegment: (i, text) => got.push([i, text]),
  });
  assert.deepEqual(missing, []);
  assert.deepEqual(got, [
    [0, "Привет"],
    [1, "<t1>Ссылка</t1> тут"],
  ]);
  const { body, url } = fake.requests[0];
  assert.equal(url, "http://server.test/v1/chat/completions");
  assert.equal(body.model, "some/model");
  assert.ok(!("tools" in body) && !("tool_choice" in body), "a server refuses tool_choice without tools");
  assert.equal(body.messages[0].role, "system");
  assert.match(body.messages[0].content, /into Russian/);
  assert.equal(body.messages[1].content, "<s1>Hello</s1>\n<s2><t1>Link</t1> here</s2>");

  // the same text again: from the cache, and only what is new goes to the model
  const again = server("chat", ["<s1>Новое</s1>"]);
  const got2 = [];
  await t.translateSegments({
    win: again.win,
    choice,
    to: "ru",
    segments: ["Hello", "New"],
    onSegment: (i, text) => got2.push([i, text]),
  });
  assert.deepEqual(got2, [
    [0, "Привет"],
    [1, "Новое"],
  ]);
  assert.equal(again.requests.length, 1);
  assert.equal(again.requests[0].body.messages[1].content, "<s1>New</s1>");
});

await check("ChatGPT-style requests (OpenAI API): no tool fields, low effort, full-length text", async () => {
  const fake = server("responses", ["<s1>Hallo</s1>"]);
  const got = [];
  await t.translateSegments({
    win: fake.win,
    choice: { provider: "openai", model: "gpt-test-mini" },
    to: "de",
    segments: ["Hi there"],
    onSegment: (i, text) => got.push(text),
  });
  assert.deepEqual(got, ["Hallo"]);
  const { body } = fake.requests[0];
  assert.ok(!("tools" in body) && !("tool_choice" in body) && !("parallel_tool_calls" in body));
  assert.equal(body.reasoning.effort, "low");
  assert.equal(body.text.verbosity, "medium", "a translation must not be shortened");
});

await check("Anthropic requests: no tool list", async () => {
  const fake = server("anthropic", ["Bonjour", " le monde"]);
  const out = [];
  const text = await t.translateText({
    win: fake.win,
    choice: { provider: "anthropic", model: "claude-haiku-5-5" },
    to: "fr",
    text: "Hello world",
    onText: whole => out.push(whole),
  });
  assert.equal(text, "Bonjour le monde");
  assert.deepEqual(out, ["Bonjour", "Bonjour le monde"]);
  const { body } = fake.requests[0];
  assert.ok(!("tools" in body));
  assert.match(body.system[0].text, /into French/);
});

await check("a stopped translation ends with an AbortError", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    t.translateText({
      win: server("chat", ["x"]).win,
      choice: { provider: "compatible", model: "m" },
      to: "ru",
      text: "Hi",
      signal: controller.signal,
    }),
    { name: "AbortError" }
  );
});

await check("the choice of model: the saved one if connected, else the first connection", async () => {
  prefs["kit.translate.model"] = "anthropic:claude-sonnet-5-5";
  assert.deepEqual(await t.currentChoice(null, ["chatgpt", "anthropic"]), { provider: "anthropic", model: "claude-sonnet-5-5" });
  prefs["kit.translate.model"] = "claude:haiku";
  assert.deepEqual(await t.currentChoice(null, ["compatible"]), { provider: "compatible", model: "" });
  prefs["kit.ai.compatible-model"] = "vendor/model";
  assert.deepEqual(await t.currentChoice(null, ["compatible"]), { provider: "compatible", model: "vendor/model" });
  assert.equal(await t.currentChoice(null, []), null);
  assert.equal(t.defaultModel("chatgpt", [{ id: "big" }, { id: "big-mini" }]), "big-mini");
  assert.equal(t.defaultModel("claude", []), "haiku");
  delete prefs["kit.translate.model"];
  delete prefs["kit.ai.compatible-model"];
});

// ---------------------------------------------------------------- PDF paragraphs

const { pdfParagraphs } = await import("../profile/chrome/resources/kit-translate/page.sys.mjs");
// a piece of a PDF text layer: its text and box (left, top, width, font size)
const piece = (text, x0, y0, w, size = 10) => ({ text, x0, y0, x1: x0 + w, y1: y0 + size });

await check("a PDF page: lines into paragraphs, two columns", () => {
  const paras = pdfParagraphs([
    piece("arXiv:2001.00001v1 [cs.CV]", 10, 100, 10, 200), // up the margin
    piece("1 Introduction", 50, 100, 70, 12),
    piece("Automated video analysis is an increas-", 50, 120, 200),
    piece("ingly important area of research", 50, 132, 180),
    piece("1", 230.2, 130, 4, 6), // a superscript
    piece(" ", 234.2, 132, 3),
    piece("and", 237.5, 132, 12.5),
    piece("con", 50, 144, 15),
    piece("tent is everywhere.", 65.5, 144, 85), // one word in two pieces
    piece("There is an urgency to develop", 60, 156, 190), // an indented first line
    piece("new techniques.", 50, 168, 70),
    piece("Video compression is prevalent in", 300, 120, 200), // the next column
    piece("digital society.", 300, 132, 70),
    piece("After a blank line.", 300, 160, 150),
  ]);
  assert.deepEqual(
    paras.map(p => p.text),
    [
      "1 Introduction",
      "Automated video analysis is an increasingly important area of research1 and content is everywhere.",
      "There is an urgency to develop new techniques.",
      "Video compression is prevalent in digital society.",
      "After a blank line.",
    ]
  );
  const [, first, second] = paras;
  assert.deepEqual([first.x0, first.y0, first.x1, first.y1], [50, 120, 250, 154]);
  assert.equal(first.size, 10, "the size of the text, not of the superscript");
  assert.equal(first.pitch, 12);
  assert.equal(first.lines, 3);
  assert.equal(first.align, "justify");
  assert.equal(second.x0, 50, "the box takes in the lines under the indent");
  assert.equal(second.align, "left");
});

await check("a PDF page: list items and their hanging lines, a heading before a paragraph", () => {
  assert.deepEqual(
    pdfParagraphs([
      piece("[1] Smith J (2019) A rather long title of a", 50, 300, 200),
      piece("paper in a journal that goes on and", 62, 312, 188),
      piece("on. J Vis 12:1–9", 62, 324, 80),
      piece("[2] Jones K (2020) Another title", 50, 336, 150),
    ]).map(p => p.text),
    ["[1] Smith J (2019) A rather long title of a paper in a journal that goes on and on. J Vis 12:1–9", "[2] Jones K (2020) Another title"]
  );
  assert.deepEqual(
    pdfParagraphs([
      piece("Abstract", 50, 400, 40),
      piece("Video tampering detection remains an open", 50, 412, 200),
      piece("problem in digital forensics.", 50, 424, 130),
      piece("Keywords CNN · Compression · Deep learning", 50, 436, 200),
    ]).map(p => p.text),
    ["Abstract", "Video tampering detection remains an open problem in digital forensics.", "Keywords CNN · Compression · Deep learning"]
  );
});

if (failed) {
  console.error(`translator tests: ${failed} failed`);
  process.exit(1);
}
console.log("translator tests passed");
