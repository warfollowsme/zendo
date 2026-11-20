// AI assistant: connecting with an API key — Anthropic (Claude), OpenAI, or any
// OpenAI-compatible server (OpenRouter, DeepSeek, Groq, Ollama, LM Studio…).
// Imported from JS/kit-ai.uc.js as chrome://userchrome/content/kit-ai/api.sys.mjs.
//
// The key is stored encrypted in the password manager (about:logins → chrome://kit-ai, "API").
// Requests go directly to the provider and are billed at API rates, not by subscription.

import { AgentTurns, ChatGPTAgent, IMAGE_GONE, trimImages } from "chrome://userchrome/content/kit-ai/chatgpt.sys.mjs";

const LOGIN_ORIGIN = "chrome://kit-ai";
const LOGIN_REALM = "API";
const MAX_STEPS = 60;
const FALLBACK_MODELS = /^claude-(fable-5-1|opus-5-5|opus-5|sonnet-5-5)$/;
// Claude 5 models think by default, and the newer of them tie each thinking
// block to the conversation that produced it: the system prompt, the tools and
// every message before the block. Ours can change between requests of one chat
// — AGENTS.md goes into the system prompt and is re-read when a chat is
// reopened — and such a request is refused outright on newer accounts. These
// models are asked to drop the blocks that no longer fit instead (see request).
const BOUND_THINKING = /^claude-(fable|mythos|opus|sonnet|haiku)-5(-|$)/;
const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
// In a long chat the API itself sets aside old tool results (page texts, file
// contents, screenshots) once the conversation is large, keeping the latest: the
// model sees a shorter conversation, and a longer chat fits. Our own copy of
// the history stays whole.
const EDITING_BETA = "context-management-2025-06-27";

// OpenAI-compatible: one server at a time, its address in kit.ai.compatible-url.
const PREF_COMPATIBLE_URL = "kit.ai.compatible-url";
const NO_KEY = "none"; // local servers (Ollama, LM Studio) need no key

export const COMPATIBLE_PRESETS = [
  { name: "OpenRouter", url: "https://openrouter.ai/api/v1" },
  { name: "DeepSeek", url: "https://api.deepseek.com" },
  { name: "Groq", url: "https://api.groq.com/openai/v1" },
  { name: "Ollama", url: "http://localhost:11434/v1" },
  { name: "LM Studio", url: "http://localhost:1234/v1" },
];

export function compatibleURL() {
  return Services.prefs.getStringPref(PREF_COMPATIBLE_URL, "").trim().replace(/\/+$/, "");
}

// The server's name for the UI: a preset's name or the host.
export function compatibleName(url = compatibleURL()) {
  const preset = COMPATIBLE_PRESETS.find(p => p.url === url);
  if (preset) {
    return preset.name;
  }
  try {
    return new URL(url).host;
  } catch (e) {
    return "OpenAI-compatible";
  }
}

export const API_PROVIDERS = {
  anthropic: { name: "Anthropic API", url: "https://api.anthropic.com/v1", defaultModel: "claude-opus-5-5" },
  openai: { name: "OpenAI API", url: "https://api.openai.com/v1", defaultModel: "" },
  compatible: {
    get name() {
      return compatibleName();
    },
    get url() {
      return compatibleURL();
    },
    defaultModel: "",
  },
};

// Anthropic keys start with sk-ant-, other sk-… keys are OpenAI.
export function guessProvider(key) {
  return /^sk-ant-/.test(key.trim()) ? "anthropic" : "openai";
}

// ---------------------------------------------------------------- keys

async function findLogins(provider) {
  const logins = await Services.logins.searchLoginsAsync({ origin: LOGIN_ORIGIN, httpRealm: LOGIN_REALM });
  return provider ? logins.filter(l => l.username === provider) : logins;
}

export async function connected() {
  return (await findLogins())
    .map(l => l.username)
    .filter(p => API_PROVIDERS[p] && (p !== "compatible" || compatibleURL()));
}

async function apiKey(provider) {
  const [login] = await findLogins(provider);
  if (!login) {
    throw new Error(`${API_PROVIDERS[provider].name}: no API key`);
  }
  return login.password;
}

export async function saveKey(provider, key) {
  await removeKey(provider);
  const info = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
  info.init(LOGIN_ORIGIN, null, LOGIN_REALM, provider, key.trim(), "", "");
  await Services.logins.addLoginAsync(info);
  delete cachedModels[provider];
}

export async function removeKey(provider) {
  for (const login of await findLogins(provider)) {
    await Services.logins.removeLoginAsync(login);
  }
  delete cachedModels[provider];
  if (provider === "compatible") {
    Services.prefs.clearUserPref(PREF_COMPATIBLE_URL);
  }
}

// An OpenAI-compatible server: its address and key (empty — no key needed).
// The address goes after the key: saving the key removes the old one, and with it the address.
export async function saveCompatible(url, key) {
  await saveKey("compatible", key.trim() || NO_KEY);
  Services.prefs.setStringPref(PREF_COMPATIBLE_URL, url.trim().replace(/\/+$/, ""));
}

function headers(provider, key, url = compatibleURL()) {
  if (provider === "compatible") {
    const h = { "content-type": "application/json" };
    if (key && key !== NO_KEY) {
      h.Authorization = `Bearer ${key}`;
    }
    if (/openrouter\.ai/.test(url)) {
      // OpenRouter shows the app in its stats; optional
      h["HTTP-Referer"] = "https://github.com/warfollowsme/zendo";
      h["X-Title"] = "Zendo";
    }
    return h;
  }
  if (provider === "anthropic") {
    return {
      "x-api-key": key,
      "anthropic-version": "2026-10-21",
      // the request comes from a browser: without this header the API rejects requests with an Origin
      "anthropic-dangerous-direct-browser-access": "true",
      "content-type": "application/json",
    };
  }
  return { Authorization: `Bearer ${key}`, "content-type": "application/json" };
}

async function errorText(response) {
  const body = (await response.text()).slice(0, 600);
  try {
    const json = JSON.parse(body);
    return json.error?.message || json.message || body;
  } catch (e) {
    return body;
  }
}

// ---------------------------------------------------------------- models

const cachedModels = {};

// The key's model list; also checks that the key works (throws if not).
// url — for an OpenAI-compatible server that isn't saved yet.
export async function models(win, provider, key, url) {
  if (!key && cachedModels[provider]) {
    return cachedModels[provider];
  }
  const base = (url || API_PROVIDERS[provider].url).trim().replace(/\/+$/, "");
  const name = provider === "compatible" ? compatibleName(base) : API_PROVIDERS[provider].name;
  let response;
  try {
    response = await win.fetch(`${base}/models?limit=200`, {
      headers: headers(provider, key || (await apiKey(provider)), base),
      credentials: "omit",
    });
  } catch (e) {
    throw new Error(`${name}: no answer from ${base} (${e.message || e})`);
  }
  if (!response.ok) {
    throw new Error(`${name} (${response.status}): ${await errorText(response)}`);
  }
  const json = await response.json();
  let list = (json.data || json.models || []).map(m => ({
    id: m.id,
    name: m.display_name || m.name || m.id,
    created: m.created_at || m.created || 0,
    tools: m.supported_parameters ? m.supported_parameters.includes("tools") : undefined,
    images: m.architecture?.input_modalities ? m.architecture.input_modalities.includes("image") : undefined,
    context: m.context_length,
    batch: /batch/i.test(`${m.id} ${m.name || ""}`),
    leaving: !!m.expiration_date,
    // What the model takes, when the server tells (the Anthropic API does, in
    // "capabilities"): the request is built from this — see AnthropicAgent.request.
    //   efforts  — the effort levels it accepts ([] — none), undefined — not told;
    //   thinking — "adaptive", "enabled" (needs a token budget) or "" — none.
    efforts: m.capabilities?.effort && EFFORT_LEVELS.filter(level => m.capabilities.effort[level]?.supported),
    thinking:
      m.capabilities?.thinking &&
      (m.capabilities.thinking.types?.adaptive?.supported ? "adaptive" : m.capabilities.thinking.types?.enabled?.supported ? "enabled" : ""),
    maxTokens: m.max_tokens,
    editing: m.capabilities?.context_management?.clear_tool_uses_20250919?.supported,
  }));
  if (provider === "compatible") {
    // Hide what can't work as the assistant, when the server tells (OpenRouter does):
    // no tools (it does everything through them), a context under 128k (instructions,
    // AGENTS.md and page text alone take tens of thousands of tokens), batch
    // variants (no live replies), models about to be removed, and ones older than
    // half a year — newer generations replace them (the chosen model stays in the
    // menu anyway, see kit-ai.uc.js). The age rule is for servers that describe
    // their models, like OpenRouter, where "created" is the model's release. On a
    // local server (Ollama, LM Studio) it is the day the model was downloaded:
    // there every model stays.
    const halfYear = Date.now() / 1000 - 183 * 86400;
    const described = m => m.tools !== undefined || m.context !== undefined;
    list = list
      .filter(m => m.tools !== false && !(m.context < 128000) && !m.batch && !m.leaving && !(described(m) && m.created && m.created < halfYear))
      .sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));
  }
  if (provider === "openai") {
    // chat models only: no embeddings, speech, images, etc.
    list = list
      .filter(m => /^(gpt-|o\d|chatgpt-)/.test(m.id))
      .filter(m => !/audio|realtime|tts|transcribe|image|embedding|search|moderation|instruct/.test(m.id))
      .sort((a, b) => b.created - a.created);
  }
  if (!key) {
    cachedModels[provider] = list;
  }
  return list;
}

// ---------------------------------------------------------------- OpenAI

// The same Responses API as the ChatGPT subscription — different URL and key.
export class OpenAIAgent extends ChatGPTAgent {
  label = "OpenAI API";

  async endpoint() {
    return { url: `${API_PROVIDERS.openai.url}/responses`, headers: headers("openai", await apiKey("openai")) };
  }
}

// ---------------------------------------------------------------- Anthropic

// Messages API loop: model reply (stream) → tool calls → their
// results in one message → … Same interface as ChatGPTAgent.
export class AnthropicAgent extends AgentTurns {
  label = "Anthropic API";

  constructor({ win, instructions, tools, callTool, ui, model, effort, saved }) {
    super();
    this.win = win;
    this.instructions = instructions;
    this.tools = tools;
    this.callTool = callTool;
    this.ui = ui;
    this.model = model || saved?.model || API_PROVIDERS.anthropic.defaultModel; // the one picked in the panel, also for a reopened chat
    this.effort = effort;
    this.history = saved?.history || [];
  }

  snapshot() {
    return { model: this.model, history: this.history };
  }

  // Makes the history one the API accepts, before each turn. After a stop
  // mid-turn the last tool calls have no results: they get "Interrupted". And
  // a chat saved by an older version may hold what a stop used to leave behind
  // — a thinking block cut off before its signature, an empty text, a tool
  // result given twice — each of which made every later request fail.
  repairHistory() {
    const interrupted = id => ({ type: "tool_result", tool_use_id: id, content: "Interrupted", is_error: true });
    const repaired = [];
    let open = new Set(); // tool calls of the last assistant message, not answered yet
    const answerOpen = () => {
      if (open.size) {
        repaired.push({ role: "user", content: [...open].map(interrupted) });
        open = new Set();
      }
    };
    for (const message of this.history) {
      let content = Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content ?? "") }];
      if (message.role === "assistant") {
        answerOpen();
        content = content.filter(b => !(b.type === "thinking" && !b.signature) && !(b.type === "text" && !b.text));
        if (content.length) {
          open = new Set(content.filter(b => b.type === "tool_use").map(b => b.id));
          repaired.push({ ...message, content });
        }
      } else {
        // a result answers a call of the message right before it, once; results come first
        content = content.filter(b => b.type !== "tool_result" || open.delete(b.tool_use_id));
        content = [...[...open].map(interrupted), ...content];
        open = new Set();
        if (content.length) {
          repaired.push({ ...message, content });
        }
      }
    }
    answerOpen();
    this.history = repaired;
  }

  // Removes every thinking block from the history: the API refused them (they
  // belong to another conversation, or are damaged). true — there were some.
  dropThinking() {
    let dropped = false;
    for (const message of this.history) {
      if (message.role === "assistant" && Array.isArray(message.content)) {
        const kept = message.content.filter(b => b.type !== "thinking" && b.type !== "redacted_thinking");
        dropped ||= kept.length !== message.content.length;
        message.content = kept;
      }
    }
    if (dropped) {
      this.repairHistory(); // a message that was nothing but thinking goes too
    }
    return dropped;
  }

  // content — a string or ready blocks (text, image, document)
  async send(content) {
    const turn = this.begin();
    this.repairHistory();
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const last = this.history.at(-1);
    if (last?.role === "user") {
      last.content.push(...blocks); // after an interrupted turn — append to the same tool_result
    } else {
      this.history.push({ role: "user", content: blocks });
    }
    for (let step = 0; step < MAX_STEPS; step++) {
      const calls = await this.respond(turn);
      if (!calls.length || this.over(turn)) {
        return;
      }
      const results = [];
      for (const call of calls) {
        results.push(await this.runTool(call, turn));
        if (this.over(turn)) {
          return; // stopped while the tool ran: the next send() answers the open calls (repairHistory)
        }
      }
      this.history.push({ role: "user", content: results });
    }
    throw new Error(`Too many steps in a row (${MAX_STEPS}) — stopped`);
  }

  async runTool(call, turn) {
    this.ui.tool(call.id, call.name, call.input || {});
    if (call.badInput) {
      this.ui.toolDone(call.id, true);
      return { type: "tool_result", tool_use_id: call.id, content: "INVALID_JSON: the tool input was not valid JSON", is_error: true };
    }
    try {
      const content = await this.callTool(call.name, call.input || {}, { signal: turn.abort.signal });
      this.ui.toolDone(call.id, false);
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: content.map(c =>
          c.type === "image"
            ? { type: "image", source: { type: "base64", media_type: c.mimeType, data: c.data } }
            : { type: "text", text: c.text || "(empty)" }
        ),
      };
    } catch (e) {
      this.ui.toolDone(call.id, true);
      return { type: "tool_result", tool_use_id: call.id, content: `Error: ${e?.message || e}`, is_error: true };
    }
  }

  async request(turn) {
    // what this model takes, from the list of models ({} — not known: as before)
    const takes = cachedModels.anthropic?.find(m => m.id === this.model) || {};
    const body = {
      model: this.model,
      max_tokens: Math.min(64000, takes.maxTokens || 64000),
      stream: true,
      system: [{ type: "text", text: this.instructions, cache_control: { type: "ephemeral" } }],
      messages: this.history,
      cache_control: { type: "ephemeral" },
    };
    // a request without tools (a translation) sends no tool list
    if (this.tools.length) {
      body.tools = this.tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        eager_input_streaming: true,
      }));
    }
    // An effort level the model doesn't take is a 400 on every request: older
    // models take fewer levels (no "xhigh" before Opus 4.7) or none at all
    // (Haiku 4.5, Sonnet 4.5). Then the model's own default is used.
    if (this.effort && (!takes.efforts || takes.efforts.includes(this.effort))) {
      body.output_config = { effort: this.effort };
    }
    const requestHeaders = headers("anthropic", await apiKey("anthropic"));
    const betas = [];
    // Newer models may reject a request with a safety filter (stop_reason
    // "refusal"); with fallbacks the API retries it on a suitable model itself.
    // What of such a reply goes back into the history — see respond().
    if (FALLBACK_MODELS.test(this.model)) {
      body.fallbacks = "default";
      betas.push("server-side-fallback-2026-07-01");
    }
    // Thinking blocks that no longer fit this conversation (see BOUND_THINKING)
    // are dropped by the API instead of failing the request. "adaptive" is what
    // these models do without the field as well.
    if (BOUND_THINKING.test(this.model)) {
      if (!this.plainThinking) {
        body.thinking = { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } };
        betas.push(BINDING_BETA);
      }
    } else if (takes.thinking === "adaptive") {
      // Opus 4.8, 4.7, 4.6 and Sonnet 4.6 think only when asked to: without
      // this they answered straight away, noticeably worse on anything hard
      body.thinking = { type: "adaptive" };
    }
    // old tool results are set aside by the API (see EDITING_BETA), unless the
    // model is known not to do that or the server has refused it
    if (takes.editing !== false && !this.plainContext) {
      body.context_management = { edits: [{ type: "clear_tool_uses_20250919" }] };
      betas.push(EDITING_BETA);
    }
    if (betas.length) {
      requestHeaders["anthropic-beta"] = betas.join(",");
    }
    return this.win.fetch(`${API_PROVIDERS.anthropic.url}/messages`, {
      method: "POST",
      headers: requestHeaders,
      credentials: "omit",
      signal: turn.abort.signal,
      body: JSON.stringify(body),
    });
  }

  // One model reply. Response blocks (text, thinking, calls) are collected as they
  // arrive and go into the history when the reply is complete — thinking must be
  // sent back unchanged, and never half of it.
  // The tool screenshots in the history, oldest first (see trimImages).
  toolImages() {
    const images = [];
    for (const message of this.history) {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block.type === "tool_result" && Array.isArray(block.content)) {
          block.content.forEach((part, i) => {
            if (part.type === "image" && part.source?.data) {
              images.push({ size: part.source.data.length, drop: () => (block.content[i] = { type: "text", text: IMAGE_GONE }) });
            }
          });
        }
      }
    }
    return images;
  }

  async respond(turn, retries = 0) {
    trimImages(this.toolImages(), this.imageLimit);
    let response;
    try {
      response = await this.fetchRetry(turn, () => this.request(turn));
    } catch (e) {
      if (this.over(turn)) {
        return [];
      }
      throw e;
    }
    if (!response.ok) {
      const message = await errorText(response);
      if (response.status === 400 && retries < 2) {
        // a server that doesn't know the thinking controls: go on without them
        if (!this.plainThinking && /block_binding|thinking-binding-controls/i.test(message)) {
          this.plainThinking = true;
          return this.respond(turn, retries + 1);
        }
        // …or can't set old tool results aside
        if (!this.plainContext && /context[_-]management|clear_tool_uses/i.test(message)) {
          this.plainContext = true;
          return this.respond(turn, retries + 1);
        }
        // thinking blocks it won't take back (another conversation, a damaged
        // signature): the conversation matters more than they do
        if (/thinking/i.test(message) && /signature|different conversation/i.test(message) && this.dropThinking()) {
          return this.respond(turn, retries + 1);
        }
      }
      if (response.status === 429) {
        throw new Error(`${this.label} rate limit: ${message}`);
      }
      throw new Error(`${this.label} responded ${response.status}: ${message}`);
    }

    const blocks = [];
    const whole = new Set(); // indexes of the blocks that arrived to their end
    const partialJson = [];
    let stopReason = null;
    let textOpen = false;
    const handle = event => {
      switch (event.type) {
        case "content_block_start": {
          const block = { ...event.content_block };
          blocks[event.index] = block;
          if (block.type === "text") {
            block.text = block.text || "";
            this.ui.textStart();
            textOpen = true;
            if (block.text) {
              this.ui.textDelta(block.text);
            }
          } else if (block.type === "thinking" || block.type === "redacted_thinking") {
            this.ui.status("thinking…");
          } else if (block.type === "tool_use") {
            partialJson[event.index] = "";
          }
          break;
        }
        case "content_block_delta": {
          const block = blocks[event.index];
          const delta = event.delta || {};
          if (delta.type === "text_delta") {
            block.text += delta.text;
            this.ui.textDelta(delta.text);
          } else if (delta.type === "thinking_delta") {
            block.thinking = (block.thinking || "") + delta.thinking;
          } else if (delta.type === "signature_delta") {
            block.signature = (block.signature || "") + delta.signature;
          } else if (delta.type === "input_json_delta") {
            partialJson[event.index] += delta.partial_json;
          }
          break;
        }
        case "content_block_stop": {
          const block = blocks[event.index];
          whole.add(event.index);
          if (block?.type === "text" && textOpen) {
            this.ui.textEnd();
            textOpen = false;
          } else if (block?.type === "tool_use") {
            const raw = partialJson[event.index];
            try {
              block.input = raw ? JSON.parse(raw) : block.input || {};
            } catch (e) {
              block.input = {};
              block.badInput = true;
            }
          }
          this.ui.status(this.model);
          break;
        }
        case "message_delta":
          stopReason = event.delta?.stop_reason || stopReason;
          break;
        case "error":
          throw new Error(event.error?.message || `${this.label} error`);
      }
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const data = chunk
            .split("\n")
            .filter(l => l.startsWith("data:"))
            .map(l => l.slice(5).trim())
            .join("\n");
          if (data) {
            handle(JSON.parse(data));
          }
        }
        if (done) {
          break;
        }
      }
    } catch (e) {
      if (!this.over(turn)) {
        throw e;
      }
    } finally {
      if (textOpen) {
        this.ui.textEnd();
      }
    }

    if (this.over(turn)) {
      // Stopped mid-reply. The text the user saw stays; nothing half-made does:
      // a thinking block without its signature or a call that was never
      // finished would be refused with every later request.
      const text = blocks.filter(b => b?.type === "text" && b.text).map(b => ({ type: "text", text: b.text }));
      if (this.stoppedOnly(turn) && text.length) {
        this.history.push({ role: "assistant", content: text });
      }
      return [];
    }
    if (stopReason === "refusal") {
      // declined mid-reply, and no fallback took over: the partial reply is dropped
      throw new Error(`${this.model} declined to answer this request.`);
    }
    // Only blocks that arrived whole, and no empty text. If the API switched to
    // a fallback model mid-reply, the declined attempt's thinking and tool
    // calls — those before the last "fallback" block — are neither sent back
    // nor run; its text is.
    const arrived = blocks.filter((b, i) => b && whole.has(i) && !(b.type === "text" && !b.text));
    const boundary = arrived.findLastIndex(b => b.type === "fallback");
    const content = arrived.filter((b, i) => i > boundary || !["thinking", "redacted_thinking", "tool_use"].includes(b.type));
    const calls = content.filter(b => b.type === "tool_use");
    // badInput is only our marker, it doesn't go into the history
    const clean = content.map(({ badInput, ...b }) => b);
    if (clean.length) {
      this.history.push({ role: "assistant", content: clean });
    }
    if (stopReason === "max_tokens" && calls.length) {
      // the call may have been cut off midway — don't run it
      for (const call of calls) {
        call.badInput = true;
      }
    }
    return calls;
  }
}

// ---------------------------------------------------------------- OpenAI-compatible

// Chat Completions loop (POST {url}/chat/completions), the format of OpenRouter,
// DeepSeek, Groq, Ollama, LM Studio…: model reply (stream) → tool calls → a
// "tool" message for each → … Same interface as ChatGPTAgent. The model must
// support tools (function calling): the assistant does everything through them.
const TOOL_IMAGES = "Images returned by the tools above:"; // opens the user message that carries them

export class CompatibleAgent extends AgentTurns {
  constructor({ win, instructions, tools, callTool, ui, model, effort, saved }) {
    super();
    this.win = win;
    this.instructions = instructions;
    this.tools = tools;
    this.callTool = callTool;
    this.ui = ui;
    this.model = model || saved?.model;
    this.effort = effort;
    this.history = saved?.history || [];
  }

  get label() {
    return compatibleName();
  }

  snapshot() {
    return { model: this.model, history: this.history };
  }

  // Every tool call needs a "tool" message after it, or the next request is
  // rejected. After a stop mid-turn, add the missing ones.
  repairHistory() {
    const index = this.history.findLastIndex(m => m.role === "assistant");
    const calls = this.history[index]?.tool_calls;
    if (!calls) {
      return;
    }
    const answered = new Set(this.history.slice(index + 1).filter(m => m.role === "tool").map(m => m.tool_call_id));
    for (const call of calls) {
      if (!answered.has(call.id)) {
        this.history.push({ role: "tool", tool_call_id: call.id, content: "Interrupted" });
      }
    }
  }

  // content — a string or ready parts (text, image_url)
  async send(content) {
    const turn = this.begin();
    this.repairHistory();
    this.history.push({ role: "user", content });
    for (let step = 0; step < MAX_STEPS; step++) {
      const calls = await this.respond(turn);
      if (!calls.length || this.over(turn)) {
        return;
      }
      // a tool message holds text only, so images (screenshots) follow in a user message
      const images = [];
      for (const call of calls) {
        const message = await this.runTool(call, images, turn);
        if (this.over(turn)) {
          return; // stopped while the tool ran: the next send() answers the open calls (repairHistory)
        }
        this.history.push(message);
      }
      if (images.length) {
        this.history.push({ role: "user", content: [{ type: "text", text: TOOL_IMAGES }, ...images] });
      }
    }
    throw new Error(`Too many steps in a row (${MAX_STEPS}) — stopped`);
  }

  async runTool(call, images, turn) {
    this.ui.tool(call.id, call.name, call.input || {});
    if (call.badInput) {
      this.ui.toolDone(call.id, true);
      return { role: "tool", tool_call_id: call.id, content: "INVALID_JSON: the tool arguments were not valid JSON" };
    }
    try {
      const content = await this.callTool(call.name, call.input || {}, { signal: turn.abort.signal });
      this.ui.toolDone(call.id, false);
      // a text-only model (DeepSeek and many others) rejects the whole request with an image
      const vision = cachedModels.compatible?.find(m => m.id === this.model)?.images !== false;
      const texts = content.map(c => {
        if (c.type === "image") {
          if (!vision) {
            return "(an image was returned, but this model doesn't take images — use page text instead)";
          }
          images.push({ type: "image_url", image_url: { url: `data:${c.mimeType};base64,${c.data}` } });
          return "(image: see the next message)";
        }
        return c.text || "(empty)";
      });
      return { role: "tool", tool_call_id: call.id, content: texts.join("\n") };
    } catch (e) {
      this.ui.toolDone(call.id, true);
      return { role: "tool", tool_call_id: call.id, content: `Error: ${e?.message || e}` };
    }
  }

  async request(turn, plain) {
    const body = {
      model: this.model,
      stream: true,
      messages: [{ role: "system", content: this.instructions }, ...this.history],
    };
    // a request without tools (a translation): servers refuse tool_choice without tools
    if (this.tools.length) {
      body.tools = this.tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
      body.tool_choice = "auto";
    }
    if (this.effort && !plain) {
      body.reasoning_effort = this.effort;
    }
    const [login] = await findLogins("compatible");
    return this.win.fetch(`${compatibleURL()}/chat/completions`, {
      method: "POST",
      headers: headers("compatible", login?.password),
      credentials: "omit",
      signal: turn.abort.signal,
      body: JSON.stringify(body),
    });
  }

  // The tool screenshots in the history, oldest first (see trimImages). The
  // user's own attached images are not among them.
  toolImages() {
    const images = [];
    for (const message of this.history) {
      if (message.role === "user" && Array.isArray(message.content) && message.content[0]?.text === TOOL_IMAGES) {
        message.content.forEach((part, i) => {
          if (part.type === "image_url") {
            images.push({ size: part.image_url.url.length, drop: () => (message.content[i] = { type: "text", text: IMAGE_GONE }) });
          }
        });
      }
    }
    return images;
  }

  // One model reply: text and tool calls arrive in pieces (deltas) and are put together.
  async respond(turn) {
    trimImages(this.toolImages(), this.imageLimit);
    let response;
    try {
      response = await this.fetchRetry(turn, () => this.request(turn));
      if (response.status === 400 && this.effort) {
        // a model without reasoning may not accept reasoning_effort — retry without it
        const message = await errorText(response.clone());
        if (/reasoning/i.test(message)) {
          response = await this.request(turn, true);
        }
      }
    } catch (e) {
      if (this.over(turn)) {
        return [];
      }
      throw e;
    }
    if (!response.ok) {
      const message = await errorText(response);
      if (response.status === 429) {
        throw new Error(`${this.label} rate limit: ${message}`);
      }
      if (/tool|function/i.test(message) && response.status < 500) {
        throw new Error(`${this.model} on ${this.label} can't call tools (function calling), and the assistant needs them — pick another model. (${message})`);
      }
      throw new Error(`${this.label} responded ${response.status}: ${message}`);
    }

    let text = "";
    let textOpen = false;
    let finish = null;
    const calls = [];
    const handle = event => {
      if (event.error) {
        throw new Error(event.error.message || `${this.label} error`);
      }
      const choice = event.choices?.[0];
      const delta = choice?.delta || {};
      if (delta.reasoning || delta.reasoning_content) {
        this.ui.status("thinking…");
      }
      if (delta.content) {
        if (!textOpen) {
          this.ui.textStart();
          textOpen = true;
        }
        text += delta.content;
        this.ui.textDelta(delta.content);
      }
      for (const piece of delta.tool_calls || []) {
        const slot = (calls[piece.index ?? calls.length] ||= { id: "", name: "", args: "" });
        slot.id ||= piece.id || "";
        slot.name += piece.function?.name || "";
        slot.args += piece.function?.arguments || "";
      }
      finish = choice?.finish_reason || finish;
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          // ": OPENROUTER PROCESSING" and other comments, empty lines between events
          if (line.startsWith("data:")) {
            const data = line.slice(5).trim();
            if (data && data !== "[DONE]") {
              handle(JSON.parse(data));
            }
          }
        }
        if (done) {
          break;
        }
      }
    } catch (e) {
      if (!this.over(turn)) {
        throw e;
      }
    } finally {
      if (textOpen) {
        this.ui.textEnd();
      }
      this.ui.status(this.model);
    }

    if (this.over(turn)) {
      // Stopped mid-reply: the text the user saw stays, a tool call that may be
      // half-made does not.
      if (this.stoppedOnly(turn) && text) {
        this.history.push({ role: "assistant", content: text });
      }
      return [];
    }

    const toolCalls = calls.filter(Boolean).map((c, i) => {
      const call = { id: c.id || `call_${Date.now()}_${i}`, name: c.name, input: {} };
      try {
        call.input = c.args ? JSON.parse(c.args) : {};
      } catch (e) {
        call.badInput = true;
      }
      // the call may have been cut off midway — don't run it
      if (finish === "length") {
        call.badInput = true;
      }
      return { call, raw: c.args || "{}" };
    });
    if (text || toolCalls.length) {
      const message = { role: "assistant", content: text || null };
      if (toolCalls.length) {
        message.tool_calls = toolCalls.map(({ call, raw }) => ({
          id: call.id,
          type: "function",
          // arguments that aren't JSON (cut off, or malformed) must not go back
          // as they came: a strict server then refuses every later request
          function: { name: call.name, arguments: call.badInput ? "{}" : raw },
        }));
      }
      this.history.push(message);
    }
    return toolCalls.map(t => t.call);
  }
}
