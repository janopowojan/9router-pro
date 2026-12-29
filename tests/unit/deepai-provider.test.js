import { describe, expect, it, vi } from "vitest";
import deepai from "../../open-sse/providers/registry/deepai.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// proxyAwareFetch captures global fetch at import time (its documented test
// seam), so the stub must be installed BEFORE importing the executor.
let upstreamHandler = async () => new Response("pong", { status: 200 });
let seen = {};
global.fetch = vi.fn(async (url, init) => {
  seen = { url: String(url), headers: init.headers, body: init.body };
  return upstreamHandler(url, init);
});
const { DeepAIExecutor } = await import("../../open-sse/executors/deepai.js");
const { getExecutor } = await import("../../open-sse/executors/index.js");

const TOOL_BODY = {
  messages: [{ role: "user", content: "Run pwd" }],
  tools: [{
    type: "function",
    function: {
      name: "shell",
      description: "run shell",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  }],
};

describe("deepai (dai/*) provider registration", () => {
  it("registers noAuth free provider with the MD5-signature endpoint shape", () => {
    expect(getExecutor("deepai")).toBeInstanceOf(DeepAIExecutor);
    expect(getExecutor("dai")).toBeInstanceOf(DeepAIExecutor);
    expect(deepai.noAuth).toBe(true);
    expect(deepai.alias).toBe("dai");
    expect(deepai.models.map((m) => m.id)).toContain("deepseek-v4.1-flash");
    expect(deepai.models.map((m) => m.id)).toContain("glm-5.3-flash");
    expect(deepai.models.length).toBeGreaterThanOrEqual(11);
  });

  it("capabilities: text-only (no vision/search/reasoning), tools bridged", () => {
    const caps = getCapabilitiesForModel("deepai", "deepseek-v4.1-flash");
    expect(caps).toMatchObject({ vision: false, search: false, reasoning: false, tools: true });
    const viaAlias = getCapabilitiesForModel("dai", "glm-5.3-flash");
    expect(viaAlias.vision).toBe(false);
  });
});

describe("DeepAIExecutor", () => {
  it("signs with a per-request reversed-MD5 tryit key and posts form chatHistory", async () => {
    upstreamHandler = async () => new Response("pong", { status: 200 });
    const ex = new DeepAIExecutor();
    const { response } = await ex.execute({
      model: "deepseek-v4.1-flash",
      body: { messages: [{ role: "user", content: "ping" }] },
      stream: false,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      object: "chat.completion",
      choices: [{ message: { content: "pong" } }],
    });
    expect(seen.url).toBe("https://api.deepai.org/hacking_is_a_serious_crime");
    expect(seen.headers["api-key"]).toMatch(/^tryit-\d{11}-[0-9a-f]{32}$/);
    const form = new URLSearchParams(seen.body);
    expect(form.get("chat_style")).toBe("chat");
    expect(JSON.parse(form.get("chatHistory"))).toEqual([{ role: "user", content: "ping" }]);
  });

  it("bridges tool calls in non-streaming JSON replies", async () => {
    upstreamHandler = async () => new Response('```tool_call\n{"name":"shell","arguments":{"command":"pwd"}}\n```', { status: 200 });
    const ex = new DeepAIExecutor();
    const { response } = await ex.execute({ model: "glm-5.3-flash", body: TOOL_BODY, stream: false });
    const json = await response.json();
    const msg = json.choices[0].message;
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(msg.tool_calls).toHaveLength(1);
    expect(msg.tool_calls[0].function).toEqual({ name: "shell", arguments: '{"command":"pwd"}' });
    expect(msg.tool_calls[0].id).toMatch(/^call_/);
  });

  it("bridges tool calls in streaming SSE replies", async () => {
    upstreamHandler = async () => new Response('```tool_call\n{"name":"shell","arguments":{"command":"pwd"}}\n```', { status: 200 });
    const ex = new DeepAIExecutor();
    const { response } = await ex.execute({ model: "glm-5.3-flash", body: TOOL_BODY, stream: true });
    const text = await response.text();
    expect(text).toContain('"finish_reason":"tool_calls"');
    expect(text).toContain('"name":"shell"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
  });

  it("maps upstream HTTP errors to an upstream_error body", async () => {
    upstreamHandler = async () => new Response("nope", { status: 429 });
    const ex = new DeepAIExecutor();
    const { response } = await ex.execute({
      model: "standard",
      body: { messages: [{ role: "user", content: "ping" }] },
      stream: false,
    });
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "HTTP_429" } });
  });
});
