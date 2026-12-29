import { describe, expect, it } from "vitest";
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.js";
import { openaiToOpenAIResponsesResponse } from "../../open-sse/translator/response/openai-responses.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { initState } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { toNamespaceToolMap } from "../../open-sse/translator/concerns/toolNamespaces.js";

// Scoped namespace flattening for CodeBuddy Intl (cbai/minimax-m4,
// deepseek-v4.1-flash-sg). Adapted from pixelbrow720/9router-compat-patches.
const fn = (name) => ({
  type: "function",
  name,
  description: `Tool ${name}`,
  parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
});
const group = (name) => ({ type: "namespace", name, description: `ns ${name}`, tools: [fn("check")] });

const TOOLS = [
  group("first"),
  group("second"),
  fn("check"),
  fn("first__check"), // collides with the first group's flattened alias
  { type: "custom", name: "apply_patch", description: "patch" },
  { type: "web_search" },
];
const INPUT = [{ type: "message", role: "user", content: [{ type: "input_text", text: "test" }] }];
const RAW = { input: INPUT, tools: TOOLS, stream: true, tool_choice: "auto" };
const OPTS = { provider: "codebuddy-intl" };

function translate(raw = RAW, model = "minimax-m4", opts = OPTS) {
  return openaiResponsesToOpenAIRequest(model, structuredClone(raw), true, {}, opts);
}

describe("codebuddy namespace tools — request flattening", () => {
  it("flattens namespace groups to unique flat aliases, keeps plain/custom, drops hosted", () => {
    const out = translate();
    const names = out.tools.map((t) => t.function.name);
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(5);
    expect(names.every((n) => /^[\w-]{1,64}$/.test(n))).toBe(true);
    expect(names[0]).not.toBe(names[3]); // first__check collision hashed
    expect(names[1]).toBe("second__check");
    expect(names[2]).toBe("check");
    expect(out.tools[1].function.parameters).toEqual(fn("check").parameters);
    // Lookup rides as translator metadata on the body (chatCore extracts and
    // deletes it before the executor builds the wire request), never in tools.
    expect(out._namespaceToolMap).toBeTruthy();
    expect(JSON.stringify(out.tools)).not.toContain("namespace");
    expect(out._customToolNames).toContain("apply_patch");
  });

  it("serializes the lookup and converts a namespaced tool_choice", () => {
    const out = translate({ ...RAW, tool_choice: { type: "function", namespace: "first", name: "check" } });
    const map = toNamespaceToolMap(out._namespaceToolMap);
    expect(map.get("second__check")).toEqual({ namespace: "second", name: "check", custom: false });
    expect(out.tool_choice).toEqual({ type: "function", function: { name: map.get(out.tool_choice.function.name) ? out.tool_choice.function.name : "" } });
    expect(map.get(out.tool_choice.function.name)).toEqual({ namespace: "first", name: "check", custom: false });
  });

  it("is inert outside the scoped provider/models", () => {
    const other = translate(RAW, "minimax-m4", { provider: "openai-compatible-x" });
    expect(other._namespaceToolMap).toBeUndefined();
    const otherModel = translate(RAW, "glm-5.2", OPTS);
    expect(otherModel._namespaceToolMap).toBeUndefined();
  });

  it("second turn: namespaced history calls + additional_tools rename to the same aliases", () => {
    const out = translate({
      tools: [],
      input: [
        { type: "additional_tools", tools: TOOLS },
        ...INPUT,
        { type: "function_call", call_id: "a", namespace: "first", name: "check", arguments: '{"q":"A"}' },
        { type: "function_call", call_id: "b", namespace: "second", name: "check", arguments: '{"q":"B"}' },
        { type: "custom_tool_call", call_id: "c", name: "apply_patch", input: "patch text" },
        { type: "function_call_output", call_id: "a", output: "done" },
        { type: "function_call_output", call_id: "b", output: "done" },
        { type: "custom_tool_call_output", call_id: "c", output: "done" },
      ],
    });
    const names = out.tools.map((t) => t.function.name);
    const callMsg = out.messages.find((m) => m.tool_calls);
    const flat = callMsg.tool_calls.map((t) => t.function.name);
    expect(flat[1]).toBe("second__check");
    expect(flat[0]).toBe(names[0]);
    expect(flat[2]).toBe("apply_patch");
    expect(out.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(["a", "b", "c"]);
    expect(names).toHaveLength(5);
  });
});

const call = (index, id, name, args) => ({ index, id, type: "function", function: { name, arguments: args } });
const piece = (index, args) => ({ index, function: { arguments: args } });
const chunk = (delta, finish = null) => ({
  id: "chatcmpl-mini", object: "chat.completion.chunk", created: 1700000000, model: "minimax-m4",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

describe("codebuddy namespace tools — response restore", () => {
  function streamEvents() {
    const out = translate();
    const names = out.tools.map((t) => t.function.name);
    const state = initState(FORMATS.OPENAI_RESPONSES);
    state.model = "minimax-m4";
    state.customToolNames = new Set(out._customToolNames || []);
    state.namespaceToolMap = toNamespaceToolMap(out._namespaceToolMap);
    const rows = [
      chunk({ role: "assistant", reasoning_content: "brief" }),
      chunk({ content: "Intro" }),
      chunk({ tool_calls: [call(0, "a", names[0], '{"q":'), call(1, "b", names[1], '{"q":')] }),
      chunk({ tool_calls: [piece(1, '"B"}'), piece(0, '"A"}')] }),
      chunk({ tool_calls: [call(2, "c", "apply_patch", '{"input":"patch text"}')] }),
      chunk({}, "tool_calls"),
    ];
    const events = [...rows, null].flatMap((r) => openaiToOpenAIResponsesResponse(r, state) || []);
    return { events: events.map((e) => e.data), names };
  }

  it("streaming: restores namespace/name, parallel indices, custom tool, completed output", () => {
    const { events } = streamEvents();
    const completed = events.filter((e) => e.type === "response.completed");
    expect(completed).toHaveLength(1);
    // Completed output carries the recorded tool items (reasoning/message are
    // streamed as their own events; tool output_index is the chunk index).
    const output = completed[0].response.output;
    expect(output.map((o) => o.type)).toEqual(["function_call", "function_call", "custom_tool_call"]);
    expect(output[2].input).toBe("patch text");
    for (const [idx, ns, q] of [[0, "first", "A"], [1, "second", "B"]]) {
      const item = output[idx];
      expect(item.name).toBe("check");
      expect(item.namespace).toBe(ns);
      expect(item.call_id).toBe(idx === 0 ? "a" : "b");
      expect(JSON.parse(item.arguments).q).toBe(q);
      for (const type of ["response.output_item.added", "response.output_item.done"]) {
        const ev = events.find((e) => e.type === type && e.output_index === idx && e.item?.type?.includes("function_call"));
        expect(ev.item.namespace).toBe(ns);
        expect(ev.item.name).toBe("check");
      }
      const deltas = events.filter((e) => e.type === "response.function_call_arguments.delta" && e.output_index === idx).map((e) => e.delta).join("");
      expect(deltas).toBe(item.arguments);
    }
    expect(events.filter((e) => e.type === "response.output_item.added" && ["function_call", "custom_tool_call"].includes(e.item?.type)).map((e) => e.output_index)).toEqual([0, 1, 2]);
  });

  it("streaming: reassembles a flat alias split across chunks before announcing the call", () => {
    const out = translate();
    const state = initState(FORMATS.OPENAI_RESPONSES);
    state.model = "minimax-m4";
    state.customToolNames = new Set(out._customToolNames || []);
    state.namespaceToolMap = toNamespaceToolMap(out._namespaceToolMap);
    const rows = [
      chunk({ tool_calls: [call(0, "z", "second__", "")] }),
      chunk({ tool_calls: [call(0, null, "check", "{}")] }),
      chunk({}, "tool_calls"),
    ];
    const events = [...rows, null].flatMap((r) => openaiToOpenAIResponsesResponse(r, state) || []).map((e) => e.data);
    const completed = events.find((e) => e.type === "response.completed");
    expect(completed.response.output[0].namespace).toBe("second");
    expect(completed.response.output[0].name).toBe("check");
    const added = events.find((e) => e.type === "response.output_item.added");
    expect(added.item.name).toBe("check");
  });

  it("non-streaming: restores namespace/name and custom input", () => {
    const out = translate();
    const names = out.tools.map((t) => t.function.name);
    const body = {
      id: "chatcmpl-1", created: 1700000000, model: "minimax-m4",
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant", content: null,
          tool_calls: [
            { id: "a", type: "function", function: { name: names[0], arguments: '{"q":"A"}' } },
            { id: "b", type: "function", function: { name: names[1], arguments: '{"q":"B"}' } },
            { id: "c", type: "function", function: { name: "apply_patch", arguments: '{"input":"patch text"}' } },
          ],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    };
    const converted = translateNonStreamingResponse(body, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, new Set(out._customToolNames || []), toNamespaceToolMap(out._namespaceToolMap));
    const byCall = Object.fromEntries(converted.output.filter((o) => o.call_id).map((o) => [o.call_id, o]));
    expect(byCall.a).toMatchObject({ namespace: "first", name: "check" });
    expect(byCall.b).toMatchObject({ namespace: "second", name: "check" });
    expect(byCall.c.input).toBe("patch text");
  });
});
