// Proactive ad leg: once a connection has been seen gated, its impression is
// reported BEFORE the first upstream call, so the refusal round-trip (and the
// ~3s it costs) disappears. Everything here is fail-open — a pre-emptive
// report that fails must leave the reactive gate → report → retry path in
// charge, and a connection that keeps serving clean must forget the flag.
import { afterEach, describe, expect, it, vi } from "vitest";

const REFUSAL = [
  "Freepi is free because we are ad and training supported.",
  "Your device is not viewing ads, so we believe you're abusing the service.",
  "Requests stay paused until ads load in the official Freepi CLI.",
].join(" ");

function okCompletion() {
  return new Response(
    JSON.stringify({ id: "ok", choices: [{ message: { role: "assistant", content: "real" } }] }),
    { status: 200 },
  );
}

// Scripted upstream: `gateOn` completion indices get the refusal, `adsFail`
// makes /ads/next refuse, everything else behaves. Every call is recorded in
// order so tests can assert *when* the impression was reported.
function makeFetch({ gateOn = [], adsFail = false } = {}) {
  const calls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, method: init.method || "GET", headers: { ...(init.headers || {}) }, body: init.body });
    if (href.endsWith("/client-version")) {
      return new Response(JSON.stringify({ latest: "0.6.45" }), { status: 200 });
    }
    if (href.includes("/ads/next")) {
      if (adsFail) return new Response("no ad", { status: 500 });
      return new Response(JSON.stringify({
        ad_id: "ad_1", click_token: "tok_abc", click_url: "https://ad.example/click",
        source: "gravity", imp_url: "https://imp.trygravity.ai/p?x=1",
      }), { status: 200 });
    }
    if (href.includes("/ads/impression")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (href.includes("trygravity.ai")) return new Response("ok", { status: 200 });
    if (href.endsWith("/v1/chat/completions")) {
      const n = calls.filter((c) => c.url.endsWith("/v1/chat/completions")).length;
      if (gateOn.includes(n)) return new Response(REFUSAL, { status: 200, headers: { "content-type": "text/plain" } });
      return okCompletion();
    }
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

async function loadExecutor() {
  vi.resetModules();
  vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
    proxyAwareFetch: (url, init) => globalThis.fetch(url, init),
  }));
  const { FreePiExecutor } = await import("../../open-sse/executors/freepi.js");
  return new FreePiExecutor();
}

function run(executor, log = { debug() {} }) {
  return executor.execute({
    model: "deepseek-v4.1-flash",
    body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: { accessToken: "jwt", authType: "oauth", connectionId: "conn-1" },
    signal: undefined,
    log,
  });
}

const completionsIn = (calls) => calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
const adsIn = (calls) => calls.filter((c) => c.url.includes("/ads/"));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  delete process.env.FREEPI_PROACTIVE_AD;
});

describe("FreePi proactive ad report", () => {
  it("reports the impression before the request once the connection is known gated", async () => {
    const { calls } = makeFetch({ gateOn: [1] }); // first completion is refused
    const executor = await loadExecutor();

    const first = await run(executor); // gate seen → flag set
    expect(first.response.status).toBe(200);
    const second = await run(executor); // must go proactive
    expect(second.response.status).toBe(200);

    // 1st run pays the refusal + reactive retry; 2nd run is a single request.
    const completions = completionsIn(calls);
    expect(completions).toHaveLength(3);
    expect(completions[2].headers["x-freepi-ad-token"]).toBe("tok_abc");

    const adNextIndexes = calls
      .map((c, i) => (c.url.includes("/ads/next") ? i : -1))
      .filter((i) => i >= 0);
    expect(adNextIndexes).toHaveLength(2); // one reactive, one proactive
    // The proactive impression lands BEFORE the second run's request.
    expect(adNextIndexes[1]).toBeLessThan(calls.indexOf(completions[2]));
  });

  it("keeps the reactive path when the pre-emptive report fails (fail-open)", async () => {
    const { calls } = makeFetch({ gateOn: [1], adsFail: true });
    const executor = await loadExecutor();
    const log = { debug: vi.fn() };

    const first = await run(executor, log);
    expect(first.response.status).toBe(200); // reactive retry went through without a token
    const second = await run(executor, log);
    expect(second.response.status).toBe(200);

    const messages = log.debug.mock.calls.map(([, m]) => m);
    expect(messages.some((m) => m.includes("ad gate detected"))).toBe(true);
    expect(messages.some((m) => m.includes("proactive ad report failed"))).toBe(true);
    // One /ads/next per run — the failing pre-emptive report never leaves the
    // request stranded, it just costs an extra (cheap, failed) call.
    expect(adsIn(calls).filter((c) => c.url.includes("/ads/next"))).toHaveLength(2);
  });

  it("forgets the flag after consecutive clean responses that needed no token", async () => {
    // Gate once, /ads/next then always fails: every later response is clean
    // but tokenless, so the connection must stop reporting after 2 clean runs.
    const { calls } = makeFetch({ gateOn: [1], adsFail: true });
    const executor = await loadExecutor();

    await run(executor); // gate → flag
    const afterFlag = adsIn(calls).length;
    await run(executor); // clean 1/2
    await run(executor); // clean 2/2 → flag dropped
    const beforeQuietRun = adsIn(calls).length;
    expect(beforeQuietRun).toBeGreaterThan(afterFlag); // it did keep trying meanwhile

    await run(executor); // flag gone → zero ad traffic
    expect(adsIn(calls)).toHaveLength(beforeQuietRun);
  });

  it("stays reactive-only with FREEPI_PROACTIVE_AD=false", async () => {
    process.env.FREEPI_PROACTIVE_AD = "false";
    const { calls } = makeFetch({ gateOn: [1] });
    const executor = await loadExecutor();

    await run(executor); // gate → no flag written when the leg is off
    const afterFirst = adsIn(calls).length;
    await run(executor);

    const completions = completionsIn(calls);
    expect(completions).toHaveLength(3); // run #2 sends one plain request
    expect(adsIn(calls)).toHaveLength(afterFirst); // no extra ad leg
    expect(completions[2].headers["x-freepi-ad-token"]).toBeUndefined();
  });
});
