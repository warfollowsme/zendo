// Tests for the in-browser agents (resources/kit-ai/api.sys.mjs, chatgpt.sys.mjs):
// what Stop, a new message and a reopened chat do to the history that goes back
// to the model. The real agent loops run here against a scripted server that
// checks every request the way the provider would.
// Run by bin/check, or directly: node tests/agents.test.mjs
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { resolve } from "./_gecko.mjs";

// let node import the assistant's browser modules (see _gecko.mjs)
if (nodeModule.registerHooks) {
  nodeModule.registerHooks({ resolve });
} else {
  nodeModule.register("./_gecko.mjs", import.meta.url);
}

globalThis.Services = {
  logins: {
    searchLoginsAsync: async () => ["anthropic", "openai", "compatible"].map(username => ({ username, password: "test-key" })),
  },
  prefs: { getStringPref: (name, fallback) => (name === "kit.ai.compatible-url" ? "http://server.test/v1" : fallback) },
  uuid: { generateUUID: () => ({ toString: () => "{00000000-0000-0000-0000-000000000000}" }) },
};

const { AnthropicAgent, OpenAIAgent, CompatibleAgent, models } = await import("../profile/chrome/resources/kit-ai/api.sys.mjs");
const { account, logout } = await import("../profile/chrome/resources/kit-ai/chatgpt.sys.mjs");

// ---------------------------------------------------------------- scripted server

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
function deferred() {
  let resolve;
  const promise = new Promise(r => (resolve = r));
  return { promise, resolve };
}

// A window opening during sign-out can still hold an older login lookup.
{
  const savedLogins = Services.logins;
  const lookup = deferred();
  const login = { password: JSON.stringify({ email: "saved@example.test" }) };
  let first = true;
  Services.logins = {
    searchLoginsAsync() {
      if (first) {
        first = false;
        return lookup.promise;
      }
      return Promise.resolve([login]);
    },
    async removeLoginAsync() {},
  };
  try {
    const pending = account();
    await logout();
    lookup.resolve([login]);
    assert.equal(await pending, null);
    assert.equal(await account(), null);
  } finally {
    Services.logins = savedLogins;
  }
}

// replies: what each request gets, in order — { events, hang } (a stream of
// events; hang keeps it open until the request is aborted), { status, error,
// headers } or { offline } (no answer at all).
// check(body) throws when the provider would reject the request.
function server(format, replies, check) {
  const requests = [];
  const frame = {
    anthropic: e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`,
    responses: e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`,
    chat: e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`,
  }[format];
  const fetch = async (url, { body, signal, headers }) => {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const request = { url, headers, body: JSON.parse(body) };
    requests.push(request);
    try {
      check(request.body);
    } catch (e) {
      request.rejected = e.message;
      return new Response(JSON.stringify({ error: { message: e.message } }), { status: 400 });
    }
    const reply = replies.shift();
    assert.ok(reply, `unexpected request #${requests.length}: a loop that should have ended is still running`);
    if (reply.offline) {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    }
    if (reply.status) {
      return new Response(JSON.stringify({ error: { message: reply.error } }), { status: reply.status, headers: reply.headers });
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const event of reply.events) {
          controller.enqueue(encoder.encode(frame(event)));
        }
        if (reply.hang) {
          signal?.addEventListener("abort", () => controller.error(new DOMException("The operation was aborted.", "AbortError")));
        } else {
          controller.close();
        }
      },
    });
    return new Response(stream, { status: 200 });
  };
  return { requests, win: { fetch, AbortController }, left: () => replies.length };
}

// A tool whose result the test releases by hand, and a UI that only records.
function harness() {
  const tool = { called: deferred(), result: deferred(), calls: 0 };
  const seen = [];
  return {
    tool,
    seen,
    callTool: async () => {
      tool.calls++;
      tool.called.resolve();
      return tool.result.promise;
    },
    ui: {
      textStart: () => seen.push("textStart"),
      textDelta: chunk => seen.push(chunk),
      textEnd: () => seen.push("textEnd"),
      tool: () => seen.push("tool"),
      toolDone: () => seen.push("toolDone"),
      status: value => seen.push(`status:${value}`),
    },
  };
}
const TOOLS = [{ name: "get_page", description: "Read the page", parameters: { type: "object", properties: {} } }];
const until = async condition => {
  for (let i = 0; i < 200 && !condition(); i++) {
    await tick();
  }
  assert.ok(condition(), "timed out waiting");
};

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
  } catch (e) {
    failed++;
    console.error(`✗ ${name}\n  ${String(e.message).split("\n").join("\n  ")}`);
  }
}

// ---------------------------------------------------------------- Anthropic

// The Messages API rules a history can break.
function checkAnthropic(body) {
  const { messages } = body;
  assert.equal(messages[0]?.role, "user", "the first message is the user's");
  assert.equal(messages.at(-1).role, "user", "the last message is the user's");
  let open = new Set();
  messages.forEach((message, i) => {
    assert.ok(Array.isArray(message.content) && message.content.length, `messages.${i}: empty content`);
    if (message.role === "assistant") {
      assert.equal(open.size, 0, `messages.${i}: tool_use ids without tool_result: ${[...open]}`);
      assert.notEqual(messages[i - 1]?.role, "assistant", `messages.${i}: two assistant messages in a row`);
      for (const block of message.content) {
        if (block.type === "thinking") {
          assert.ok(block.signature, `messages.${i}: Invalid \`signature\` in \`thinking\` block`);
        }
        if (block.type === "text") {
          assert.ok(block.text, `messages.${i}: text content blocks must be non-empty`);
        }
        if (block.type === "tool_use") {
          open.add(block.id);
        }
      }
    } else {
      for (const block of message.content) {
        if (block.type === "tool_result") {
          assert.ok(open.delete(block.tool_use_id), `messages.${i}: unexpected tool_use_id in tool_result: ${block.tool_use_id}`);
        }
      }
      assert.equal(open.size, 0, `messages.${i}: tool_use ids without tool_result: ${[...open]}`);
    }
  });
}

const A = {
  start: { type: "message_start", message: { id: "msg", role: "assistant", content: [] } },
  thinking: index => [
    { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: "Let me look." } },
    { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "SIGNED" } },
    { type: "content_block_stop", index },
  ],
  text: (index, text) => [
    { type: "content_block_start", index, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index },
  ],
  toolUse: (index, id) => [
    { type: "content_block_start", index, content_block: { type: "tool_use", id, name: "get_page", input: {} } },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index },
  ],
  end: stop_reason => [{ type: "message_delta", delta: { stop_reason } }, { type: "message_stop" }],
};
const anthropicTool = id => ({ events: [A.start, ...A.thinking(0), ...A.toolUse(1, id), ...A.end("tool_use")] });
const anthropicText = text => ({ events: [A.start, ...A.text(0, text), ...A.end("end_turn")] });

function anthropic(replies, options = {}) {
  const fake = server("anthropic", replies, checkAnthropic);
  const h = harness();
  const agent = new AnthropicAgent({ win: fake.win, instructions: "Be brief.", tools: TOOLS, callTool: h.callTool, ui: h.ui, model: "claude-opus-5-5", ...options });
  return { agent, fake, ...h };
}

await check("Anthropic: Stop during a tool, then a new message — one loop, a valid history", async () => {
  const { agent, fake, tool } = anthropic([anthropicTool("toolu_1"), anthropicText("Second answer.")]);
  const first = agent.send("first");
  await tool.called.promise;
  agent.stop();
  await agent.send("second"); // the user doesn't wait for the old tool
  tool.result.resolve([{ type: "text", text: "late page text" }]); // …which finishes now
  await first;
  await tick();
  assert.equal(fake.requests.length, 2, "the stopped turn asked the model again");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
  checkAnthropic({ messages: [...agent.history, { role: "user", content: [{ type: "text", text: "next" }] }] });
  assert.equal(agent.history.at(-1).content[0].text, "Second answer.");
});

await check("Anthropic: Stop while thinking leaves no unsigned block", async () => {
  const hanging = {
    events: [
      A.start,
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm" } },
    ],
    hang: true,
  };
  const { agent, fake, seen } = anthropic([hanging, anthropicText("Fine.")]);
  const first = agent.send("first");
  await until(() => seen.includes("status:thinking…"));
  agent.stop();
  await first;
  await agent.send("second");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
  assert.equal(JSON.stringify(agent.history).includes('"thinking"'), false);
});

await check("Anthropic: Stop mid-sentence keeps the text the user saw, nothing half-made", async () => {
  const hanging = {
    events: [
      A.start,
      ...A.thinking(0),
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "The page says" } },
    ],
    hang: true,
  };
  const { agent, fake, seen } = anthropic([hanging, anthropicText("Fine.")]);
  const first = agent.send("first");
  await until(() => seen.includes("The page says"));
  agent.stop();
  await first;
  assert.deepEqual(agent.history.at(-1), { role: "assistant", content: [{ type: "text", text: "The page says" }] });
  await agent.send("second");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
});

await check("Anthropic: Stop right after the text block opened stores nothing empty", async () => {
  const hanging = { events: [A.start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }], hang: true };
  const { agent, fake, seen } = anthropic([hanging, anthropicText("Fine.")]);
  const first = agent.send("first");
  await until(() => seen.includes("textStart"));
  agent.stop();
  await first;
  await agent.send("second");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
});

await check("Anthropic: a chat broken by an older version is repaired when it is reopened", async () => {
  const saved = {
    model: "claude-opus-5-5",
    history: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "cut off" }, { type: "tool_use", id: "toolu_1", name: "get_page", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Interrupted", is_error: true }, { type: "text", text: "second" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "late" }] },
      { role: "assistant", content: [{ type: "text", text: "" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "get_page", input: {} }] },
      { role: "assistant", content: [{ type: "text", text: "Answer." }] },
    ],
  };
  const { agent, fake } = anthropic([anthropicText("Fine.")], { saved });
  await agent.send("third");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined]);
});

await check("Anthropic: thinking bound to another conversation is dropped, not fatal", async () => {
  const saved = {
    model: "claude-opus-5-5",
    history: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "OLD" }, { type: "text", text: "Answer." }] },
    ],
  };
  // the request itself asks the API to drop such blocks…
  const { agent, fake } = anthropic([anthropicText("Fine.")], { saved });
  await agent.send("second");
  assert.deepEqual(fake.requests[0].body.thinking, { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  assert.match(fake.requests[0].headers["anthropic-beta"], /thinking-binding-controls-2026-08-01/);
  assert.match(fake.requests[0].headers["anthropic-beta"], /server-side-fallback-2026-07-01/);

  // …and if the API refuses all the same, the blocks are removed and the request repeated
  const refused = anthropic(
    [
      { status: 400, error: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation." },
      anthropicText("Fine."),
    ],
    { saved: structuredClone(saved) }
  );
  await refused.agent.send("second");
  assert.equal(refused.fake.requests.length, 2);
  assert.equal(JSON.stringify(refused.fake.requests[1].body.messages).includes('"thinking"'), false);
  assert.equal(refused.agent.history.at(-1).content[0].text, "Fine.");

  // a server that doesn't know the controls: asked once more without them
  const unknown = anthropic([{ status: 400, error: "thinking.block_binding: Extra inputs are not permitted" }, anthropicText("Fine.")]);
  await unknown.agent.send("first");
  assert.equal(unknown.fake.requests.length, 2);
  assert.equal(unknown.fake.requests[1].body.thinking, undefined);

  // older models have no such check and take no thinking object from us
  const older = anthropic([anthropicText("Fine.")], { model: "claude-opus-4-8" });
  await older.agent.send("first");
  assert.equal(older.fake.requests[0].body.thinking, undefined);
  assert.doesNotMatch(older.fake.requests[0].headers["anthropic-beta"] ?? "", /thinking-binding-controls|server-side-fallback/);
});

await check("Anthropic: after a fallback, the declined attempt's thinking and calls are not echoed or run", async () => {
  const reply = {
    events: [
      A.start,
      ...A.thinking(0),
      ...A.toolUse(1, "toolu_declined"),
      { type: "content_block_start", index: 2, content_block: { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } } },
      { type: "content_block_stop", index: 2 },
      ...A.text(3, "Answer from the fallback model."),
      ...A.end("end_turn"),
    ],
  };
  const { agent, tool } = anthropic([reply]);
  await agent.send("first");
  assert.equal(tool.calls, 0);
  assert.deepEqual(agent.history.at(-1).content.map(b => b.type), ["fallback", "text"]);
});

await check("Anthropic: the request asks a model only for what it takes", async () => {
  // the list of models as the API gives it, with what each one supports
  const yes = { supported: true };
  const no = { supported: false };
  const effort = levels => ({ supported: levels.length > 0, ...Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map(l => [l, levels.includes(l) ? yes : no])) });
  const thinking = type => ({ supported: !!type, types: { adaptive: type === "adaptive" ? yes : no, enabled: type === "enabled" ? yes : no } });
  const list = {
    data: [
      { id: "claude-opus-5-5", max_tokens: 128000, capabilities: { effort: effort(["low", "medium", "high", "xhigh", "max"]), thinking: thinking("adaptive") } },
      { id: "claude-opus-4-8", max_tokens: 128000, capabilities: { effort: effort(["low", "medium", "high", "xhigh", "max"]), thinking: thinking("adaptive") } },
      { id: "claude-sonnet-4-6", max_tokens: 128000, capabilities: { effort: effort(["low", "medium", "high", "max"]), thinking: thinking("adaptive") } },
      { id: "claude-haiku-4-5", max_tokens: 32000, capabilities: { effort: effort([]), thinking: thinking("enabled") } },
    ],
  };
  const listed = await models({ fetch: async () => new Response(JSON.stringify(list)) }, "anthropic");
  assert.deepEqual(listed.find(m => m.id === "claude-sonnet-4-6").efforts, ["low", "medium", "high", "max"]);
  assert.deepEqual(listed.find(m => m.id === "claude-haiku-4-5").efforts, []);

  const body = async (model, effort) => {
    const { agent, fake } = anthropic([anthropicText("Fine.")], { model, effort });
    await agent.send("first");
    return fake.requests[0].body;
  };
  // a level the model has
  assert.deepEqual((await body("claude-opus-4-8", "xhigh")).output_config, { effort: "xhigh" });
  // "xhigh" came with Opus 4.7; Haiku 4.5 has no effort at all: sending it is a 400
  assert.equal((await body("claude-sonnet-4-6", "xhigh")).output_config, undefined);
  assert.deepEqual((await body("claude-sonnet-4-6", "max")).output_config, { effort: "max" });
  assert.equal((await body("claude-haiku-4-5", "high")).output_config, undefined);
  // these think only when asked to
  assert.deepEqual((await body("claude-opus-4-8")).thinking, { type: "adaptive" });
  assert.deepEqual((await body("claude-sonnet-4-6")).thinking, { type: "adaptive" });
  // adaptive is not for this one, and a budget is not ours to pick: as before, none
  assert.equal((await body("claude-haiku-4-5")).thinking, undefined);
  // Claude 5: as before
  assert.equal((await body("claude-opus-5-5")).thinking.block_binding.prefix_mismatch_behavior, "drop_block");
  // the reply may not be longer than the model can make it
  assert.equal((await body("claude-haiku-4-5")).max_tokens, 32000);
  assert.equal((await body("claude-opus-4-8")).max_tokens, 64000);
  // a model the list doesn't know: nothing is assumed
  assert.deepEqual((await body("claude-some-future-model", "high")).output_config, { effort: "high" });
});

// ---------------------------------------------------------------- OpenAI (Responses API)

// function_call ↔ function_call_output pairing; a reasoning item needs the item it led to.
function checkResponses(body) {
  const items = body.input;
  const calls = new Map();
  items.forEach((item, i) => {
    if (item.type === "function_call") {
      calls.set(item.call_id, 0);
    } else if (item.type === "function_call_output") {
      assert.ok(calls.has(item.call_id), `input.${i}: no function_call for ${item.call_id}`);
      calls.set(item.call_id, calls.get(item.call_id) + 1);
    } else if (item.type === "reasoning") {
      assert.ok(["message", "function_call"].includes(items[i + 1]?.type), `input.${i}: reasoning item without its following item`);
    }
  });
  for (const [id, outputs] of calls) {
    assert.equal(outputs, 1, `function_call ${id} has ${outputs} outputs`);
  }
}
const R = {
  reasoning: { type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", encrypted_content: "x", summary: [] } },
  call: id => ({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${id}`, call_id: id, name: "get_page", arguments: "{}" } }),
  message: text => [
    { type: "response.output_item.added", item: { type: "message", id: "msg_1" } },
    { type: "response.output_text.delta", delta: text },
    { type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] } },
  ],
  completed: { type: "response.completed", response: { output: [] } },
};

function openai(replies) {
  const fake = server("responses", replies, checkResponses);
  const h = harness();
  const agent = new OpenAIAgent({ win: fake.win, instructions: "Be brief.", tools: TOOLS, callTool: h.callTool, ui: h.ui, model: "gpt-test" });
  return { agent, fake, ...h };
}

await check("OpenAI: Stop during a tool, then a new message — one loop, a valid history", async () => {
  const { agent, fake, tool } = openai([
    { events: [R.reasoning, R.call("call_1"), R.completed] },
    { events: [...R.message("Second answer."), R.completed] },
  ]);
  const first = agent.send("first");
  await tool.called.promise;
  agent.stop();
  await agent.send("second");
  tool.result.resolve([{ type: "text", text: "late page text" }]);
  await first;
  await tick();
  assert.equal(fake.requests.length, 2, "the stopped turn asked the model again");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
  checkResponses({ input: agent.history });
});

await check("OpenAI: Stop mid-reply leaves no reasoning item without its message", async () => {
  const hanging = { events: [R.reasoning, { type: "response.output_item.added", item: { type: "message", id: "msg_1" } }, { type: "response.output_text.delta", delta: "The page" }], hang: true };
  const { agent, fake, seen } = openai([hanging, { events: [...R.message("Fine."), R.completed] }]);
  const first = agent.send("first");
  await until(() => seen.includes("The page"));
  agent.stop();
  await first;
  await agent.send("second");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
  checkResponses({ input: agent.history });
});

// ---------------------------------------------------------------- OpenAI-compatible (Chat Completions)

function checkChat(body) {
  const messages = body.messages.slice(1); // without the system message
  let open = new Set();
  messages.forEach((message, i) => {
    if (message.role === "tool") {
      assert.ok(open.delete(message.tool_call_id), `messages.${i}: tool message without its call: ${message.tool_call_id}`);
      return;
    }
    assert.equal(open.size, 0, `messages.${i}: tool calls without a tool message: ${[...open]}`);
    if (message.role === "assistant") {
      assert.ok(message.content || message.tool_calls?.length, `messages.${i}: empty assistant message`);
      for (const call of message.tool_calls || []) {
        assert.doesNotThrow(() => JSON.parse(call.function.arguments), `messages.${i}: tool call arguments are not JSON`);
      }
      open = new Set((message.tool_calls || []).map(call => call.id));
    }
  });
  assert.equal(open.size, 0, `tool calls without a tool message: ${[...open]}`);
}
const C = {
  call: id => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: "get_page", arguments: "{}" } }] } }] }),
  text: content => ({ choices: [{ delta: { content } }] }),
  finish: finish_reason => ({ choices: [{ delta: {}, finish_reason }] }),
};

function compatible(replies) {
  const fake = server("chat", replies, checkChat);
  const h = harness();
  const agent = new CompatibleAgent({ win: fake.win, instructions: "Be brief.", tools: TOOLS, callTool: h.callTool, ui: h.ui, model: "local-test" });
  return { agent, fake, ...h };
}

await check("OpenAI-compatible: Stop during a tool, then a new message — one loop, a valid history", async () => {
  const { agent, fake, tool } = compatible([
    { events: [C.call("call_1"), C.finish("tool_calls"), "[DONE]"] },
    { events: [C.text("Second answer."), C.finish("stop"), "[DONE]"] },
  ]);
  const first = agent.send("first");
  await tool.called.promise;
  agent.stop();
  await agent.send("second");
  tool.result.resolve([{ type: "text", text: "late page text" }]);
  await first;
  await tick();
  assert.equal(fake.requests.length, 2, "the stopped turn asked the model again");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
  checkChat({ messages: [{ role: "system" }, ...agent.history] });
});

await check("OpenAI-compatible: Stop mid-reply keeps the text, not a half-made tool call", async () => {
  const hanging = { events: [C.text("The page"), { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "get_page", arguments: '{"ta' } }] } }] }], hang: true };
  const { agent, fake, seen } = compatible([hanging, { events: [C.text("Fine."), C.finish("stop"), "[DONE]"] }]);
  const first = agent.send("first");
  await until(() => seen.includes("The page"));
  agent.stop();
  await first;
  assert.deepEqual(agent.history.at(-1), { role: "assistant", content: "The page" });
  await agent.send("second");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
});

await check("OpenAI-compatible: broken tool arguments are answered, not sent back as they came", async () => {
  const broken = { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "get_page", arguments: '{"tab": 3' } }] } }] };
  const { agent, fake, tool } = compatible([
    { events: [broken, C.finish("tool_calls"), "[DONE]"] },
    { events: [C.text("Fine."), C.finish("stop"), "[DONE]"] },
  ]);
  await agent.send("first");
  assert.equal(tool.calls, 0, "a call with broken arguments ran");
  assert.deepEqual(fake.requests.map(r => r.rejected), [undefined, undefined]);
  assert.match(agent.history.find(m => m.role === "tool").content, /INVALID_JSON/);
});

await check("OpenAI-compatible: a local server keeps its models, however long ago they were downloaded", async () => {
  const old = Math.floor(Date.now() / 1000) - 400 * 86400;
  const list = async data => (await models({ fetch: async () => new Response(JSON.stringify({ data })) }, "compatible", "key", "http://server.test/v1")).map(m => m.id);
  // Ollama, LM Studio: "created" is the day of the download
  assert.deepEqual(await list([{ id: "qwen3:32b", created: old }, { id: "llama4", created: old }]), ["llama4", "qwen3:32b"]);
  // OpenRouter describes its models: there an old one has been replaced by newer
  assert.deepEqual(
    await list([
      { id: "old/model", created: old, context_length: 200000, supported_parameters: ["tools"] },
      { id: "new/model", created: old + 390 * 86400, context_length: 200000, supported_parameters: ["tools"] },
    ]),
    ["new/model"]
  );
});

await check("a reopened chat goes on with the model picked in the panel", async () => {
  for (const make of [
    saved => new AnthropicAgent({ win: {}, model: "claude-opus-5-5", saved }),
    saved => new OpenAIAgent({ win: {}, model: "gpt-new", saved }),
    saved => new CompatibleAgent({ win: {}, model: "local-new", saved }),
  ]) {
    const agent = make({ model: "model-of-last-month", history: [{ role: "user", content: [{ type: "text", text: "hello" }] }] });
    assert.notEqual(agent.model, "model-of-last-month");
    assert.equal(agent.history.length, 1);
  }
  assert.equal(new CompatibleAgent({ win: {}, saved: { model: "saved-model" } }).model, "saved-model", "nothing picked: the chat's own");
});

// ---------------------------------------------------------------- a busy provider

const busy = { status: 529, error: "Overloaded" };
for (const [name, make, fine] of [
  ["Anthropic", anthropic, () => anthropicText("Fine.")],
  ["OpenAI", openai, () => ({ events: [...R.message("Fine."), R.completed] })],
  ["OpenAI-compatible", compatible, () => ({ events: [C.text("Fine."), C.finish("stop"), "[DONE]"] })],
]) {
  await check(`${name}: a busy provider or a dropped connection is asked again`, async () => {
    const { agent, fake, seen } = make([busy, { offline: true }, fine()]);
    agent.retryDelays = [1, 1];
    await agent.send("first");
    assert.equal(fake.requests.length, 3);
    assert.ok(seen.some(s => /trying again/.test(s)), "the wait is shown");
    assert.ok(JSON.stringify(agent.history).includes("Fine."));
  });

  await check(`${name}: it gives up after the third failure, with the provider's words`, async () => {
    const { agent, fake } = make([busy, busy, busy]);
    agent.retryDelays = [1, 1];
    await assert.rejects(agent.send("first"), /529.*Overloaded/s);
    assert.equal(fake.requests.length, 3);
  });

  await check(`${name}: a rate limit is waited out only when the provider says it is short`, async () => {
    const soon = make([{ status: 429, error: "Slow down", headers: { "retry-after": "1" } }, fine()]);
    soon.agent.retryDelays = [1, 1];
    await soon.agent.send("first");
    assert.equal(soon.fake.requests.length, 2);

    for (const headers of [undefined, { "retry-after": "3600" }]) {
      const later = make([{ status: 429, error: "Usage limit reached", headers }]);
      later.agent.retryDelays = [1, 1];
      await assert.rejects(later.agent.send("first"), /limit/i);
      assert.equal(later.fake.requests.length, 1, "asked again although the limit lasts");
    }
  });

  await check(`${name}: an error that asking again can't fix is not repeated`, async () => {
    const { agent, fake } = make([{ status: 404, error: "No such model" }]);
    agent.retryDelays = [1, 1];
    await assert.rejects(agent.send("first"), /404/);
    assert.equal(fake.requests.length, 1);
  });

  await check(`${name}: Stop ends the wait for another try`, async () => {
    const { agent, fake, seen } = make([busy]);
    agent.retryDelays = [60000, 60000];
    const first = agent.send("first");
    await until(() => seen.some(s => /trying again/.test(s)));
    agent.stop();
    await first; // returns at once, not in a minute
    assert.equal(fake.requests.length, 1);
  });
}

// ---------------------------------------------------------------- a long chat

const picture = n => "A".repeat(n); // stands for base64
for (const [name, make, toolReply, fine, count] of [
  [
    "Anthropic",
    anthropic,
    i => anthropicTool(`toolu_${i}`),
    () => anthropicText("Fine."),
    body => JSON.stringify(body.messages).split('"type":"image"').length - 1,
  ],
  [
    "OpenAI",
    openai,
    i => ({ events: [R.call(`call_${i}`), R.completed] }),
    () => ({ events: [...R.message("Fine."), R.completed] }),
    body => JSON.stringify(body.input).split('"type":"input_image"').length - 1,
  ],
  [
    "OpenAI-compatible",
    compatible,
    i => ({ events: [C.call(`call_${i}`), C.finish("tool_calls"), "[DONE]"] }),
    () => ({ events: [C.text("Fine."), C.finish("stop"), "[DONE]"] }),
    body => JSON.stringify(body.messages).split('"type":"image_url"').length - 1,
  ],
]) {
  await check(`${name}: old screenshots give way to a line of text, the latest stay`, async () => {
    const steps = 12;
    const { agent, fake } = make([...Array.from({ length: steps }, (_, i) => toolReply(i)), fine()]);
    agent.imageLimit = 5000; // room for five screenshots of 1000
    agent.callTool = async () => [{ type: "text", text: "a screenshot" }, { type: "image", mimeType: "image/jpeg", data: picture(1000) }];
    await agent.send("take a dozen screenshots");
    assert.deepEqual(fake.requests.map(r => r.rejected).filter(Boolean), []);
    const counts = fake.requests.map(r => count(r.body));
    assert.ok(Math.max(...counts) <= 6, `a request carried ${Math.max(...counts)} screenshots`);
    assert.ok(counts.at(-1) >= 2, "the latest screenshots were dropped too");
    const last = JSON.stringify(fake.requests.at(-1).body);
    assert.ok(last.includes("an earlier screenshot"), "nothing tells the model a screenshot was there");
    // dropped oldest first: the newest is still a picture
    assert.ok(JSON.stringify(agent.history.at(-2) ?? "").includes(picture(1000)) || JSON.stringify(agent.history.slice(-3)).includes(picture(1000)));
  });
}

await check("Anthropic: in a long chat the API sets old tool results aside", async () => {
  const { agent, fake } = anthropic([anthropicText("Fine.")]);
  await agent.send("first");
  assert.deepEqual(fake.requests[0].body.context_management, { edits: [{ type: "clear_tool_uses_20250919" }] });
  assert.match(fake.requests[0].headers["anthropic-beta"], /context-management-2025-06-27/);
  // a server that doesn't do that is asked once more without it, and not again
  const plain = anthropic([{ status: 400, error: "context_management: Extra inputs are not permitted" }, anthropicText("Fine."), anthropicText("Again.")]);
  await plain.agent.send("first");
  await plain.agent.send("second");
  assert.equal(plain.fake.requests.length, 3);
  assert.equal(plain.fake.requests[1].body.context_management, undefined);
  assert.equal(plain.fake.requests[2].body.context_management, undefined);
});

// ---------------------------------------------------------------- every agent

for (const [name, make, reply] of [
  ["Anthropic", anthropic, { events: [A.start], hang: true }],
  ["OpenAI", openai, { events: [], hang: true }],
  ["OpenAI-compatible", compatible, { events: [], hang: true }],
]) {
  await check(`${name}: a stop passes its signal to the tool that is running`, async () => {
    const fake = server(name === "Anthropic" ? "anthropic" : name === "OpenAI" ? "responses" : "chat", [
      name === "Anthropic" ? anthropicTool("toolu_1") : name === "OpenAI" ? { events: [R.call("call_1"), R.completed] } : { events: [C.call("call_1"), C.finish("tool_calls"), "[DONE]"] },
    ], () => {});
    const h = harness();
    let signal;
    const Agent = { Anthropic: AnthropicAgent, OpenAI: OpenAIAgent, "OpenAI-compatible": CompatibleAgent }[name];
    const agent = new Agent({
      win: fake.win,
      instructions: "",
      tools: TOOLS,
      ui: h.ui,
      model: "claude-opus-4-8",
      callTool: (toolName, args, options) => {
        signal = options?.signal;
        h.tool.called.resolve();
        return h.tool.result.promise;
      },
    });
    const first = agent.send("first");
    await h.tool.called.promise;
    assert.equal(signal?.aborted, false);
    agent.stop();
    assert.equal(signal.aborted, true, "the tool isn't told to stop");
    h.tool.result.resolve([{ type: "text", text: "late" }]);
    await first;
  });
  void make;
  void reply;
}

if (failed) {
  console.error(`agent tests: ${failed} failed`);
  process.exit(1);
}
console.log("agent tests passed");
