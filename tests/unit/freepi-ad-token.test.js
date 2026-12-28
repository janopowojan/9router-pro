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

  // FreePi returns this refusal as a plain 200, so a `response.ok` check waves
  // it through to the client as if it were the model's answer and the ad flow
  // never runs. This is the shape that reached production.
  const REFUSAL = [
    "Freepi is free because we are ad and training supported.",
    "We give usage out based on where users are located, with some countries",
    "having more usage based on advertisers' preference.",
    "Your device is not viewing ads, so we believe you're abusing the service.",
    "Requests stay paused until ads load in the official Freepi CLI.",
    "Update with `npx free-pi-cli@latest` and start a new session.",
  ].join(" ");

  function mockAdEndpoints(calls) {
    return (url, init = {}) => {
      const href = String(url);
      calls.push({ url: href, method: init.method || "GET", headers: { ...(init.headers || {}) }, body: init.body });
      if (href.endsWith("/client-version")) {
        return new Response(JSON.stringify({ latest: "0.6.45" }), { status: 200 });
      }
      if (href.includes("/ads/next")) {
        return new Response(JSON.stringify({
          ad_id: "ad_9", click_token: "tok_xyz", click_url: "https://ad.example/click",
          source: "gravity", imp_url: "https://imp.trygravity.ai/p?x=9",
        }), { status: 200 });
      }
      if (href.includes("/ads/impression")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (href.includes("trygravity.ai")) {
        return new Response("ok", { status: 200 });
      }
      return null;
    };
  }

  it("runs the ad flow when the refusal arrives as a 200 body", async () => {
    const calls = [];
    const endpoint = mockAdEndpoints(calls);
    const fetchMock = vi.fn(async (url, init = {}) => {
      const direct = endpoint(url, init);
      if (direct) return direct;
      if (String(url).endsWith("/v1/chat/completions")) {
        const completions = calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
        if (completions.length === 1) {
          return new Response(REFUSAL, { status: 200, headers: { "content-type": "text/plain" } });
        }
        return new Response(JSON.stringify({ id: "ok", choices: [{ message: { role: "assistant", content: "real" } }] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    vi.resetModules();
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: (url, init) => fetchMock(url, init),
    }));
    const { FreePiExecutor } = await import("../../open-sse/executors/freepi.js");
    const result = await new FreePiExecutor().execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { accessToken: "jwt", authType: "oauth" },
      signal: undefined,
      log: { debug() {} },
    });

    const completions = calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
    expect(completions).toHaveLength(2);
    expect(completions[0].headers["x-freepi-ad-token"]).toBeUndefined();
    expect(completions[1].headers["x-freepi-ad-token"]).toBe("tok_xyz");
    expect(calls.some((c) => c.url.includes("/ads/impression"))).toBe(true);

    // The refusal must never reach the client — the retry's body does.
    expect(result.response.status).toBe(200);
    const body = await result.response.text();
    expect(body).not.toContain("abusing the service");
    expect(body).toContain("real");
  });

  it("streams an ordinary 200 through untouched, without calling the ad endpoints", async () => {
    const calls = [];
    const fetchMock = vi.fn(async (url) => {
      const href = String(url);
      calls.push({ url: href });
      if (href.endsWith("/client-version")) {
        return new Response(JSON.stringify({ latest: "0.6.45" }), { status: 200 });
      }
      if (href.endsWith("/v1/chat/completions")) {
        const sse = [
          'data: {"choices":[{"delta":{"role":"assistant","content":"hello"}}]}',
          "",
          'data: [DONE]',
          "",
        ].join("\n");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    vi.resetModules();
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: (url, init) => fetchMock(url, init),
    }));
    const { FreePiExecutor } = await import("../../open-sse/executors/freepi.js");
    const result = await new FreePiExecutor().execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
      stream: true,
      credentials: { accessToken: "jwt", authType: "oauth" },
      signal: undefined,
      log: { debug() {} },
    });

    expect(result.response.status).toBe(200);
    expect(calls.filter((c) => c.url.includes("/ads/"))).toHaveLength(0);
    // Every byte of the stream survives the sniff, in order.
    const text = await result.response.text();
    expect(text).toContain('"content":"hello"');
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });
});
