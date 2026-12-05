// Translator: the core behind the address bar's translate button and the
// "Translate Selection" menu item (JS/kit-translate.uc.js). The prompt, the
// parser of the model's reply, a cache, and the call to the model through the
// AI assistant's connections — ChatGPT by subscription, Claude Code, API keys
// (resources/kit-ai/). Imported as chrome://userchrome/content/kit-translate/engine.sys.mjs.
//
// A page goes to the model in batches of segments (see page.sys.mjs): one
// segment a line, <s1>…</s1>, with the inline markup as numbered tags <t1>…</t1>
// and <x2/>. The reply comes back in the same form and is streamed: each
// segment is put on the page as soon as its closing tag arrives.

import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import { ChatGPTAgent, account as chatgptAccount, models as chatgptModels } from "chrome://userchrome/content/kit-ai/chatgpt.sys.mjs";
import {
  AnthropicAgent,
  CompatibleAgent,
  OpenAIAgent,
  compatibleName,
  connected as apiConnected,
  models as apiModels,
} from "chrome://userchrome/content/kit-ai/api.sys.mjs";
import { lineTextCodec } from "chrome://userchrome/content/kit-translate/page.sys.mjs";

const { isLinePiece, readPiece, readInline } = lineTextCodec();

export const PREF_MODEL = "kit.translate.model"; // "provider:model", empty — a default for manual translation
export const PREF_TO = "kit.translate.to"; // target language, empty — guessed (defaultTarget)
export const PREF_ALWAYS = "kit.translate.always"; // languages translated on their own, "en,de"

// ---------------------------------------------------------------- languages

// Offered in the menus; a language a page is detected in is added to them.
export const LANGUAGES = [
  "ar", "bg", "bn", "ca", "cs", "da", "de", "el", "en", "es", "et", "fa", "fi", "fr", "he", "hi", "hr", "hu", "hy",
  "id", "it", "ja", "ka", "kk", "ko", "lt", "lv", "ms", "nb", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sq", "sr",
  "sv", "th", "tr", "uk", "ur", "uz", "vi", "zh-Hans", "zh-Hant",
];

// A language tag as the menus know it: "en-US" → "en", "zh-TW" → "zh-Hant",
// "zh" → "zh-Hans", "iw" → "he", "no" → "nb"; "" — not a language.
export function normalizeLanguage(tag) {
  let locale;
  try {
    locale = new Intl.Locale(String(tag || "").trim().replace(/_/g, "-"));
  } catch (e) {
    return "";
  }
  const lang = locale.language;
  // "un" — what the language detector says when it can't tell
  if (!lang || ["und", "un", "zxx", "xx"].includes(lang)) {
    return "";
  }
  if (lang === "zh") {
    const traditional = locale.script === "Hant" || (!locale.script && ["TW", "HK", "MO"].includes(locale.region));
    return traditional ? "zh-Hant" : "zh-Hans";
  }
  return { iw: "he", in: "id", no: "nb", nn: "nb" }[lang] || lang;
}

export function sameLanguage(a, b) {
  return !!a && normalizeLanguage(a) === normalizeLanguage(b);
}

// "ru" → "Russian" (in English, like the rest of the UI and the prompt)
export function languageName(code) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code;
  } catch (e) {
    return code;
  }
}

// The language to translate into: the one chosen in the panel; before that the
// last one picked in Firefox's own translator, the system's, the browser's.
export function defaultTarget() {
  const saved = normalizeLanguage(Services.prefs.getStringPref(PREF_TO, ""));
  if (saved) {
    return saved;
  }
  const recent = Services.prefs.getStringPref("browser.translations.mostRecentTargetLanguages", "").split(",").reverse();
  let system = [];
  try {
    system = Cc["@mozilla.org/intl/ospreferences;1"].getService(Ci.mozIOSPreferences).systemLocales;
  } catch (e) {}
  for (const tag of [...recent, ...system, Services.locale.appLocaleAsBCP47]) {
    const code = normalizeLanguage(tag);
    if (code) {
      return code;
    }
  }
  return "en";
}

export function alwaysLanguages() {
  return Services.prefs.getStringPref(PREF_ALWAYS, "").split(",").map(normalizeLanguage).filter(Boolean);
}

export function setAlways(code, on) {
  const list = alwaysLanguages().filter(c => c !== normalizeLanguage(code));
  if (on) {
    list.push(normalizeLanguage(code));
  }
  Services.prefs.setStringPref(PREF_ALWAYS, list.join(","));
}

// ---------------------------------------------------------------- prompts

export function pagePrompt({ to, from, title, host, linePieces }) {
  const target = languageName(to);
  const page = [title ? `"${title}"` : "", host ? `on ${host}` : ""].filter(Boolean).join(" ");
  return [
    `You are a professional translator. You translate a web page into ${target}.`,
    `The page${page ? ` is ${page}` : ""}${from ? `, mostly in ${languageName(from)}` : ""}. Its text comes in batches of segments, in reading order.`,
    "",
    "Input: one segment a line, wrapped in a numbered tag: <s1>…</s1>, <s2>…</s2> and so on.",
    "Reply: every segment, in the same order, one a line, wrapped in the same tag with the same number: <s1>translation</s1>. Nothing else: no notes, no code fences, no empty lines.",
    "",
    "Rules:",
    "- Inside a segment, <t1>…</t1> marks a link or emphasis and <x2/> stands for an image, code or a line break. Translate the words inside <t…> tags as well, and keep every tag with its number around the words it marks in your translation. Don't add, drop or renumber tags.",
    "- Every tag of a segment must be in its translation, even when you rebuild the sentence: <s1><t1>Machine translation</t1> is the use of <t2>software</t2>.</s1> comes back as <s1><t1>…</t1> … <t2>…</t2>.</s1>, the bold term still in <t1>.",
    ...(linePieces ? [
      "- A piece with <t0> has numbered slots for text that must stay in place. Keep its <tN>…</tN> and <xN/> tags in the same order, with all translated text inside its slots.",
      "- In these pieces, <br/> is a line break. Keep each <br/> in its slot between the corresponding translated lines, and write the whole reply segment on one line.",
      "- Read consecutive pieces in context and keep the tone, terms and references consistent across them.",
    ] : []),
    `- Write natural ${target}, the way a native speaker would put it, keeping the meaning, tone and register. Short segments are mostly buttons, menu items and headings: translate them as such.`,
    "- Leave names of people, brands and products, code, file names, URLs, e-mail addresses, numbers and units as they are, unless they have a common translated form.",
    `- A segment that is already in ${target}, or has nothing to translate, comes back unchanged.`,
    "- Keep &lt; &gt; &amp; as they are.",
  ].join("\n");
}

export function textPrompt({ to }) {
  const target = languageName(to);
  return [
    `You are a professional translator. Translate the text the user sends into ${target}.`,
    "Reply with the translation only: no notes, no quotes around it, no code fences.",
    `Keep line breaks and lists. Write natural ${target}, keeping the meaning, tone and register.`,
    `If the text is already in ${target}, reply with it unchanged.`,
  ].join("\n");
}

export function batchInput(segments) {
  return segments.map((s, i) => `<s${i + 1}>${s}</s${i + 1}>`).join("\n");
}

// Picks the segments out of the reply as it streams in. onSegment(index, text)
// is called once for each segment whose closing tag has arrived.
export class SegmentReader {
  constructor(count, onSegment, accepts = () => true) {
    this.count = count;
    this.onSegment = onSegment;
    this.accepts = accepts;
    this.text = "";
    this.pos = 0;
    this.got = new Set();
  }

  push(chunk) {
    this.text += chunk;
    const re = /<s(\d+)>([\s\S]*?)<\/s\1>/g;
    re.lastIndex = this.pos;
    let m;
    while ((m = re.exec(this.text))) {
      this.pos = re.lastIndex;
      this.take(Number(m[1]) - 1, m[2]);
    }
  }

  // At the end of the reply: a last segment without its closing tag, or a
  // single segment sent back without any tags, still counts.
  end() {
    const tail = this.text.slice(this.pos).match(/<s(\d+)>([\s\S]*)$/);
    if (tail) {
      this.take(Number(tail[1]) - 1, tail[2]);
    } else if (this.count === 1 && !this.got.size && !/<s\d+>/.test(this.text)) {
      this.take(0, this.text.replace(/^```\w*\n?|\n?```$/g, ""));
    }
  }

  take(index, text) {
    text = text.trim();
    if (index >= 0 && index < this.count && !this.got.has(index) && text && this.accepts(index, text)) {
      this.got.add(index);
      this.onSegment(index, text);
    }
  }

  missing() {
    return [...Array(this.count).keys()].filter(i => !this.got.has(i));
  }
}

// ---------------------------------------------------------------- models

// Order of preference: services that answer at once first, Claude Code (a
// program started for each request — a couple of seconds more) last.
const ORDER = ["chatgpt", "anthropic", "openai", "compatible", "claude"];
const NAMES = { chatgpt: "ChatGPT", claude: "Claude Code", anthropic: "Anthropic API", openai: "OpenAI API" };
const AGENTS = { chatgpt: ChatGPTAgent, openai: OpenAIAgent, anthropic: AnthropicAgent, compatible: CompatibleAgent };
// Translation needs little reasoning, and it would only delay the text.
// An OpenAI-compatible model may not take the setting at all.
const EFFORT = { chatgpt: "low", openai: "low", anthropic: "low" };
const PARALLEL = { claude: 2 }; // requests at once for each connection, 3 for the rest
const CLAUDE_MODELS = ["haiku", "sonnet", "opus", "fable"];
const FAST = /mini|nano|haiku|flash|lite|spark/i;

export function providerName(provider) {
  return provider === "compatible" ? compatibleName() : NAMES[provider] || provider;
}

// The connections the assistant panel has: [provider], in ORDER.
export async function connectedProviders({ background = false } = {}) {
  const found = [];
  if (Services.prefs.getStringPref("kit.ai.claude-connected", "")) {
    found.push("claude");
  }
  if (background) {
    // Login searches decrypt credentials and can open a primary password prompt.
    try {
      await Services.logins.initializationPromise;
      if (!Services.logins.isLoggedIn) {
        return found;
      }
    } catch (e) {
      console.error("kit-translate: password manager unavailable", e);
      return found;
    }
  }
  try {
    if (await chatgptAccount()) {
      found.push("chatgpt");
    }
  } catch (e) {
    console.error("kit-translate:", e);
  }
  try {
    found.push(...(await apiConnected()));
  } catch (e) {
    console.error("kit-translate:", e);
  }
  return ORDER.filter(p => found.includes(p));
}

function recentModels(provider) {
  try {
    return JSON.parse(Services.prefs.getStringPref("kit.ai.recent-models", "{}"))[provider] || [];
  } catch (e) {
    return [];
  }
}

// The models offered for one connection, [{ id, name }], fastest first where
// the names tell; never throws (an empty list).
export async function providerModels(win, provider) {
  try {
    switch (provider) {
      case "claude":
        return CLAUDE_MODELS.map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) }));
      case "chatgpt":
        return await chatgptModels(win);
      case "compatible": {
        const ids = [Services.prefs.getStringPref("kit.ai.compatible-model", ""), ...recentModels("compatible")];
        return [...new Set(ids.filter(Boolean))].map(id => ({ id, name: id }));
      }
      default: {
        const list = await apiModels(win, provider);
        return list.slice(0, 10).map(m => ({ id: m.id, name: m.name || m.id }));
      }
    }
  } catch (e) {
    console.error("kit-translate:", e);
    return [];
  }
}

// The default model of a connection for translating: a fast one when the list
// has it (mini, haiku…), else the one chosen for the assistant.
export function defaultModel(provider, models) {
  if (provider === "claude") {
    return "haiku";
  }
  const assistant = Services.prefs.getStringPref(
    { chatgpt: "kit.ai.openai-model", anthropic: "kit.ai.anthropic-model", openai: "kit.ai.openai-api-model", compatible: "kit.ai.compatible-model" }[
      provider
    ],
    ""
  );
  return models.find(m => FAST.test(m.id))?.id || assistant || models[0]?.id || "";
}

export function modelChoice(value) {
  const cut = value.indexOf(":");
  return cut > 0 ? { provider: value.slice(0, cut), model: value.slice(cut + 1) } : null;
}

// Used to show a default in the panel. Automatic starts require a saved choice.
export async function currentChoice(win, connected, { savedOnly = false } = {}) {
  connected ??= await connectedProviders();
  const saved = modelChoice(Services.prefs.getStringPref(PREF_MODEL, ""));
  if (saved?.model && connected.includes(saved.provider)) {
    return saved;
  }
  if (savedOnly || !connected.length) {
    return null;
  }
  const first = connected[0];
  return { provider: first, model: defaultModel(first, await providerModels(win, first)) };
}

export function saveChoice({ provider, model }) {
  Services.prefs.setStringPref(PREF_MODEL, `${provider}:${model}`);
}

// A limit on requests at once, for each connection: a long page sends many
// batches, and a provider answers a flood with "too many requests".
class Gate {
  constructor(size) {
    this.size = size;
    this.running = 0;
    this.waiting = [];
  }

  async run(fn) {
    if (this.running >= this.size) {
      await new Promise(resolve => this.waiting.push(resolve));
    }
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}
const gates = {};
const gate = provider => (gates[provider] ??= new Gate(PARALLEL[provider] || 3));

function abortError() {
  return new DOMException("The translation was stopped", "AbortError");
}

// One request: instructions + input → the reply's text. onText(chunk) gets it
// as it streams in. signal stops it.
export async function complete({ win, provider, model, instructions, input, onText, signal }) {
  if (signal?.aborted) {
    throw abortError();
  }
  if (provider === "claude") {
    return claudeComplete({ model, instructions, input, onText, signal });
  }
  const Agent = AGENTS[provider];
  if (!Agent) {
    throw new Error(`Unknown connection: ${provider}`);
  }
  if (!model) {
    throw new Error(`${providerName(provider)}: choose a model in the translate panel`);
  }
  let text = "";
  const agent = new Agent({
    win,
    instructions,
    tools: [],
    callTool: async () => [],
    model,
    effort: EFFORT[provider],
    verbosity: "medium",
    ui: {
      textStart() {},
      textDelta(chunk) {
        text += chunk;
        onText?.(chunk);
      },
      textEnd() {},
      tool() {},
      toolDone() {},
      status() {},
    },
  });
  const stop = () => agent.stop();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await agent.send(input);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  if (signal?.aborted) {
    throw abortError();
  }
  return text;
}

// Claude Code for one request: `claude -p` without tools, the prompt on stdin
// (not on the command line, which every program on the computer can read), in
// a folder with no CLAUDE.md — the repository's would only add to the bill.
async function claudeComplete({ model, instructions, input, onText, signal }) {
  const { KitAI } = ChromeUtils.importESModule("chrome://userscripts/content/kit-ai.sys.mjs");
  const command = await KitAI.findClaude();
  if (signal?.aborted) {
    throw abortError();
  }
  if (!command) {
    throw new Error("Claude Code (the claude command) was not found. Install it or set the path in about:config → kit.ai.claude-path");
  }
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt",
    instructions,
  ];
  if (model) {
    args.push("--model", model);
  }
  const proc = await Subprocess.call({
    command,
    arguments: args,
    workdir: PathUtils.tempDir,
    environment: { PATH: KitAI.searchPath() },
    environmentAppend: true,
    stderr: "pipe",
  });
  const kill = () => proc.kill();
  if (signal?.aborted) {
    await kill();
    throw abortError();
  }
  signal?.addEventListener("abort", kill, { once: true });
  let stderr = "";
  const readStderr = (async () => {
    const dec = new TextDecoder();
    for (;;) {
      const buf = await proc.stderr.read().catch(() => null);
      if (!buf || !buf.byteLength) {
        break;
      }
      stderr = (stderr + dec.decode(buf, { stream: true })).slice(-2000);
    }
  })();
  let text = "";
  let failure = "";
  try {
    await proc.stdin.write(new TextEncoder().encode(input));
    await proc.stdin.close();
    const dec = new TextDecoder();
    let pending = "";
    const handle = line => {
      let event;
      try {
        event = JSON.parse(line);
      } catch (e) {
        return;
      }
      const e = event.event;
      if (event.type === "stream_event" && e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
        text += e.delta.text;
        onText?.(e.delta.text);
      } else if (event.type === "result" && event.is_error) {
        failure = String(event.result || event.subtype || "error");
      }
    };
    for (;;) {
      const buf = await proc.stdout.read().catch(() => null);
      if (!buf || !buf.byteLength) {
        break;
      }
      pending += dec.decode(buf, { stream: true });
      let nl;
      while ((nl = pending.indexOf("\n")) >= 0) {
        handle(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
    }
    handle(pending);
    const { exitCode } = await proc.wait();
    await readStderr;
    if (signal?.aborted) {
      throw abortError();
    }
    if (failure || (exitCode && !text)) {
      throw new Error(`Claude Code: ${(failure || stderr.trim() || `exited with code ${exitCode}`).slice(0, 400)}`);
    }
    return text;
  } finally {
    signal?.removeEventListener("abort", kill);
  }
}

// ---------------------------------------------------------------- translating

// Translations already made: the same menu on every page of a site, the page
// translated again after "Show original". Kept while the browser runs.
const CACHE_SIZE = 5000;
const cache = new Map(); // `${to}\n${source}` → translation, oldest first

function cached(to, source) {
  const key = `${to}\n${source}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function remember(to, source, translation) {
  cache.set(`${to}\n${source}`, translation);
  if (cache.size > CACHE_SIZE) {
    cache.delete(cache.keys().next().value);
  }
}

// One batch of a page: segments (markup with <tN>/<xN/>) → onSegment(index,
// translation) as each arrives. Returns the indexes the model left out.
export async function translateSegments({ win, choice, to, from, title, host, segments, onSegment, signal }) {
  const todo = [];
  segments.forEach((source, i) => {
    const hit = cached(to, source);
    if (hit !== undefined) {
      onSegment(i, hit);
    } else {
      todo.push(i);
    }
  });
  if (!todo.length) {
    return [];
  }
  const sources = todo.map(i => segments[i]);
  const reader = new SegmentReader(
    todo.length,
    (n, translation) => {
      const i = todo[n];
      remember(to, segments[i], translation);
      onSegment(i, translation);
    },
    (n, translation) => {
      const source = sources[n];
      return isLinePiece(source) ? readPiece(source, translation) !== null :
        !source.includes("<t") || readInline(source, translation) !== null;
    }
  );
  await gate(choice.provider).run(() =>
    complete({
      win,
      ...choice,
      instructions: pagePrompt({ to, from, title, host, linePieces: sources.some(isLinePiece) }),
      input: batchInput(sources),
      onText: chunk => reader.push(chunk),
      signal,
    })
  );
  reader.end();
  return reader.missing().map(n => todo[n]);
}

// Selected text → its translation; onText(whole text so far) while it streams.
export async function translateText({ win, choice, to, text, onText, signal }) {
  let out = "";
  await gate(choice.provider).run(() =>
    complete({
      win,
      ...choice,
      instructions: textPrompt({ to }),
      input: text,
      onText: chunk => {
        out += chunk;
        onText?.(out);
      },
      signal,
    })
  );
  return out.trim();
}
