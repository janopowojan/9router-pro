import { describe, expect, it } from "vitest";
import antseed from "../../open-sse/providers/registry/antseed.js";
import registry from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { parseModel } from "../../open-sse/services/model.js";
// Resolves a registry model id to the upstream id sent to the buyer proxy.
// PROVIDER_MODELS is keyed by registry alias, hence "as" below.
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";

describe("antseed (local buyer proxy) provider", () => {
  it("is registered once with the loopback buyer transport", () => {
    expect(registry.filter((p) => p.id === "antseed")).toHaveLength(1);
    expect(PROVIDERS.antseed).toBeTruthy();
    expect(antseed.transport.baseUrl).toBe("http://127.0.0.1:8378/v1/chat/completions");
    expect(antseed.transport.validateUrl).toBe("http://127.0.0.1:8377/v1/models");
    expect(antseed.modelsFetcher).toEqual({ url: "http://127.0.0.1:8377/v1/models", type: "openai" });
    expect(antseed.passthroughModels).toBe(true);
    expect(antseed.noAuth).toBe(true);
    expect(antseed.alias).toBe("as");
  });

  it("priority is free in this registry", () => {
    expect(registry.filter((p) => p.priority === antseed.priority)).toHaveLength(1);
  });

  it("resolves as/* and antseed/* to antseed", () => {
    expect(parseModel("as/deepseek-v4-flash")).toMatchObject({ provider: "antseed", model: "deepseek-v4-flash" });
    expect(parseModel("antseed/claude-haiku-5-5")).toMatchObject({ provider: "antseed", model: "claude-haiku-5-5" });
  });

  it("maps seed model ids to seller upstream ids (<seller>@<model>)", () => {
    const haiku = antseed.models.find((m) => m.id === "claude-haiku-5-5");
    expect(haiku.upstreamModelId).toBe("d19ffae0e85b5230422019926b2f37ec0f1f41f3@claude-haiku-5-5");
    expect(getModelUpstreamId("as", "claude-haiku-5-5")).toBe(haiku.upstreamModelId);
    const qwen = antseed.models.find((m) => m.id === "Qwen/Qwen3-8B");
    expect(qwen.upstreamModelId).toContain("@Qwen/Qwen3-8B");
    expect(getModelUpstreamId("as", "Qwen/Qwen3-8B")).toBe(qwen.upstreamModelId);
  });
});
