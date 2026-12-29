// Locks the RETRY body snippet: a retried non-2xx logs WHY (a capped excerpt
// of the failed body) while a response that goes back to the caller keeps its
// body byte-intact — the snippet must only ever be read once the retry is
// certain, never on the veto/exhausted paths.
import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the network layer so we can script upstream responses.
const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

// Read the snippet fast so the "stream that never terminates" case can't slow
// the suite. Set before the dynamic import — module-level env is read at load.
process.env.RETRY_ERROR_BODY_SNIPPET_TIMEOUT_MS = "100";
process.env.RETRY_ERROR_BODY_SNIPPET_BYTES = "512";

const { BaseExecutor } = await import("../../open-sse/executors/base.js");

function makeExec(config) {
  return new BaseExecutor("test", config);
}

function res(status, body = null) {
  return body == null
    ? { status, headers: { get: () => "" } }
    : new Response(body, { status });
}

function makeLog() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function retryLines(log) {
  return log.debug.mock.calls
    .filter(([tag]) => tag === "RETRY")
    .map(([, msg]) => msg);
}

const creds = { apiKey: "k" };

beforeEach(() => fetchMock.mockReset());

describe("BaseExecutor.execute — failed body is logged on retry", () => {
  it("appends the response body to the RETRY line", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 1, delayMs: 0 } } });
    fetchMock
      .mockResolvedValueOnce(res(502, "upstream socket hosed"))
      .mockResolvedValueOnce(res(200, "ok"));
    const log = makeLog();
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds, log });
    expect(out.response.status).toBe(200);
    const line = retryLines(log).find((m) => m.includes("status 502"));
    expect(line).toContain("body: upstream socket hosed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("flattens newlines and caps the excerpt", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 1, delayMs: 0 } } });
    const huge = `Bad Gateway\n${"x".repeat(4000)}`;
    fetchMock
      .mockResolvedValueOnce(res(502, huge))
      .mockResolvedValueOnce(res(200, "ok"));
    const log = makeLog();
    await ex.execute({ model: "m", body: {}, stream: false, credentials: creds, log });
    const line = retryLines(log).find((m) => m.includes("status 502"));
    expect(line).not.toContain("\n");
    const excerpt = line.split("body: ")[1];
    expect(excerpt.length).toBeLessThanOrEqual(513); // 512 + ellipsis
  });

  it("does not read the body when no retry is scheduled (attempts: 0)", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 429: { attempts: 0 } } });
    fetchMock.mockResolvedValueOnce(res(429, "quota exceeded"));
    const log = makeLog();
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds, log });
    expect(out.response.status).toBe(429);
    expect(await out.response.text()).toBe("quota exceeded");
    expect(retryLines(log)).toHaveLength(0);
  });

  it("keeps the final (attempts-exhausted) response body readable", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 1, delayMs: 0 } } });
    fetchMock
      .mockResolvedValueOnce(res(502, "first failure"))
      .mockResolvedValueOnce(res(502, "second failure"));
    const log = makeLog();
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds, log });
    expect(out.response.status).toBe(502);
    expect(await out.response.text()).toBe("second failure");
    // the retried body WAS logged, the exhausted one was not consumed
    const line = retryLines(log).find((m) => m.includes("status 502"));
    expect(line).toContain("body: first failure");
  });

  it("never stalls the retry on a non-2xx body that never terminates", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 1, delayMs: 0 } } });
    const hang = new Response(
      new ReadableStream({ pull() { /* enqueues nothing, never closes */ } }),
      { status: 502 },
    );
    fetchMock
      .mockResolvedValueOnce(hang)
      .mockResolvedValueOnce(res(200, "ok"));
    const log = makeLog();
    const t0 = Date.now();
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds, log });
    expect(out.response.status).toBe(200);
    // 100ms snippet deadline + margin — nowhere near the old 1.5s default.
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("leaves network-error retries (no response) without a body fragment", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 1, delayMs: 0 } } });
    fetchMock
      .mockImplementationOnce(async () => { throw new Error("ECONNRESET"); })
      .mockResolvedValueOnce(res(200, "ok"));
    const log = makeLog();
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds, log });
    expect(out.response.status).toBe(200);
    const line = retryLines(log).find((m) => m.includes("ECONNRESET"));
    expect(line).toBeDefined();
    expect(line).not.toContain("body:");
  });
});
