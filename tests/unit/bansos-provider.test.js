import { describe, expect, it } from "vitest";
import bansos from "../../open-sse/providers/registry/bansos.js";
import bansosGratis from "../../open-sse/providers/registry/bansos-gratis.js";
import registry from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { parseModel } from "../../open-sse/services/model.js";

describe("bansos (local daemon) provider", () => {
  it("is registered once with the loopback daemon transport", () => {
    expect(registry.filter((p) => p.id === "bansos")).toHaveLength(1);
    expect(PROVIDERS.bansos).toBeTruthy();
    expect(bansos.transport.baseUrl).toBe("http://127.0.0.1:17070/v1/chat/completions");
    expect(bansos.transport.validateUrl).toBe("http://127.0.0.1:17070/v1/models");
    expect(bansos.modelsFetcher).toEqual({ url: "http://127.0.0.1:17070/v1/models", type: "openai" });
    expect(bansos.passthroughModels).toBe(true);
  });

  it("does not collide with bansos-gratis or steal another provider's priority", () => {
    expect(PROVIDERS["bansos-gratis"]).toBeTruthy();
    expect(bansosGratis.transport.baseUrl).toContain("bansos.gratis");
    expect(bansosGratis.id).not.toBe(bansos.id);
    // Priorities repeat across the registry in general; bansos's must be free.
    expect(registry.filter((p) => p.priority === bansos.priority)).toHaveLength(1);
    expect(bansos.alias).toBe("bansos");
  });

  it("resolves bansos/* to bansos, not ascnd (which claims bansos as an alias)", () => {
    // Regression: ascnd's aliases[] contains "bansos"; the alias map used to
    // let it overwrite the canonical bansos id, so bansos/* requests 404'd
    // with "No active credentials for provider: ascnd".
    expect(parseModel("bansos/big-pickle")).toMatchObject({ provider: "bansos", model: "big-pickle" });
    expect(parseModel("bs/deepseek-v4.1-flash-1017").provider).toBe("ascnd");
    expect(parseModel("bansos4/deepseek-v4.1-flash-1017").provider).toBe("ascnd");
  });

  it("seeds known daemon model ids that discovery then expands live", () => {
    const ids = bansos.models.map((m) => m.id);
    expect(ids).toContain("big-pickle");
    expect(ids).toContain("deepseek-v4.1-flash-free");
  });
});
