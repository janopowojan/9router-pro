// Stable session id: one x-session-id per connection across turns (only
// x-turn-id rotates), 409 concurrent_session evicts it, and the per-
// connection concurrency gate holds its slot until the response body ends.
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  delete process.env.FREEPI_MAX_CONCURRENT;
});

function makeFetch(handler) {
  const calls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, method: init.method || "GET", headers: { ...(init.headers || {}) }, body: init.body });
    if (href.endsWith("/client-version")) {
      return new Response(JSON.stringify({ latest: "0.6.45" }), { status: 200 });
    }
    if (href.endsWith("/v1/chat/completions")) return handler(calls);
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

function run(executor, connectionId = "conn-1") {
  return executor.execute({
    model: "deepseek-v4.1-flash",
    body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: { accessToken: "jwt", authType: "oauth", connectionId },
    signal: undefined,
    log: { debug() {} },
  });
}

const completionsIn = (calls) => calls.filter((c) => c.url.endsWith("/v1/chat/completions"));
const okJson = () => new Response(JSON.stringify({ id: "ok", choices: [] }), { status: 200 });

describe("FreePi stable session + concurrency gate", () => {
  it("reuses one x-session-id per connection and rotates only x-turn-id", async () => {
    const { calls } = makeFetch(() => okJson());
    const executor = await loadExecutor();

    const first = await run(executor);
    await first.response.text();
    const second = await run(executor);
    await second.response.text();
    const other = await run(executor, "conn-2");
    await other.response.text();

    const [a, b, c] = completionsIn(calls);
    expect(a.headers["x-session-id"]).toBeTruthy();
    expect(b.headers["x-session-id"]).toBe(a.headers["x-session-id"]);
    expect(b.headers["x-turn-id"]).not.toBe(a.headers["x-turn-id"]);
    expect(c.headers["x-session-id"]).not.toBe(a.headers["x-session-id"]);
  });

  it("evicts the cached session on 409 concurrent_session (no blind retry)", async () => {
    let n = 0;
    const { calls } = makeFetch(() => {
      n++;
      if (n === 1) {
        return new Response(JSON.stringify({ code: "concurrent_session", message: "already got 4 Freepi sessions" }), { status: 409 });
      }
      return okJson();
    });
    const executor = await loadExecutor();

    const first = await run(executor);
    expect(first.response.status).toBe(409);
    await first.response.text();
    expect(completionsIn(calls)).toHaveLength(1); // not retried upstream

    const second = await run(executor);
    await second.response.text();
    const [a, b] = completionsIn(calls);
    expect(b.headers["x-session-id"]).not.toBe(a.headers["x-session-id"]); // rotated
  });

  it("queues excess concurrent calls until the in-flight call is established upstream", async () => {
    process.env.FREEPI_MAX_CONCURRENT = "1";
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    let firstCall = true;
    const { calls } = makeFetch(async () => {
      if (firstCall) {
        firstCall = false;
        await firstGate; // upstream headers delayed — call still in flight
      }
      return okJson();
    });
    const executor = await loadExecutor();

    const firstPromise = run(executor);
    await new Promise((r) => setTimeout(r, 20));
    expect(completionsIn(calls)).toHaveLength(1);

    const secondPromise = run(executor);
    await new Promise((r) => setTimeout(r, 50));
    expect(completionsIn(calls)).toHaveLength(1); // queued, no second upstream call yet

    releaseFirst(); // first call establishes upstream -> slot frees
    const first = await firstPromise;
    await first.response.text();
    const second = await secondPromise;
    expect(second.response.status).toBe(200);
    await second.response.text();
    expect(completionsIn(calls)).toHaveLength(2);
  });
});
