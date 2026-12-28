import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("FreePi OAuth ad gate", () => {
  it("reports an impression and retries with x-freepi-ad-token", async () => {
    const calls = [];
    const fetchMock = vi.fn(async (url, init = {}) => {
      const href = String(url);
      calls.push({
        url: href,
        method: init.method || "GET",
        headers: { ...(init.headers || {}) },
        body: init.body,
      });
      if (href.endsWith("/client-version")) {
        return new Response(JSON.stringify({ latest: "0.6.45" }), { status: 200 });
      }
      if (href.includes("/ads/next")) {
        return new Response(JSON.stringify({
          ad_id: "ad_1",
          click_token: "tok_abc",
          click_url: "https://ad.example/click",
          source: "gravity",
          imp_url: "https://imp.trygravity.ai/p?x=1",
          creative: { headline: "h", cta: "c" },
        }), { status: 200 });
      }
      if (href.includes("/ads/impression")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (href.includes("trygravity.ai")) {
        return new Response("ok", { status: 200 });
      }
      if (href.endsWith("/v1/chat/completions")) {
        const completions = calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
        if (completions.length === 1) {
          return new Response(JSON.stringify({
            error: { code: "ads_required", message: "ads_required" },
          }), { status: 403 });
        }
        return new Response(JSON.stringify({ id: "ok", choices: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    vi.resetModules();
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: (url, init) => fetchMock(url, init),
    }));
    const { FreePiExecutor } = await import("../../open-sse/executors/freepi.js");
    const executor = new FreePiExecutor();
    const result = await executor.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { accessToken: "jwt", authType: "oauth" },
      signal: undefined,
      log: { debug() {} },
    });

    expect(result.response.status).toBe(200);

    const completions = calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
    expect(completions).toHaveLength(2);
    expect(completions[0].headers["x-freepi-ad-token"]).toBeUndefined();
    expect(completions[1].headers["x-freepi-ad-token"]).toBe("tok_abc");

    const impression = calls.find((c) => c.url.includes("/ads/impression"));
    expect(impression).toBeTruthy();
    const impBody = JSON.parse(impression.body);
    expect(impBody).toMatchObject({
      ad_id: "ad_1",
      click_token: "tok_abc",
      imp_fired: true,
    });

    expect(calls.some((c) => c.url.includes("trygravity.ai"))).toBe(true);

    const adNext = calls.find((c) => c.url.includes("/ads/next"));
    const sessionId = adNext.headers["x-session-id"];
    const turnId = adNext.headers["x-turn-id"];
    expect(sessionId).toBeTruthy();
    expect(turnId).toBeTruthy();
    expect(impression.headers["x-session-id"]).toBe(sessionId);
    expect(completions[1].headers["x-session-id"]).toBe(sessionId);
    expect(completions[1].headers["x-turn-id"]).toBe(turnId);
  });
});
