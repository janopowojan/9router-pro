import { createHash, randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { FREEPI_PINNED, freepiClientVersion, freepiClientVersionSync, maxClientVersion } from "../services/clientVersions.js";

// FreePi free accounts authenticate with a ~90-day JWT from the device-login
// flow and call api.freepi.ai with a small set of client-fingerprint headers.
// Free completions are gated behind an ad impression: the gate surfaces either
// as a 403 "ads_required" error or — more often — as an ordinary 200 body
// carrying the "not viewing ads / abusing the service" refusal. Both are
// sniffed out of the response, answered by fetching /ads/next and reporting
// /ads/impression, then retried with the same session/turn ids and the token
// the report returned. A connection that has been gated once reports its
// impression up front from then on, so the refusal round-trip disappears
// (FREEPI_PROACTIVE_AD=false turns that leg off; it fails open either way).
// API-key connections keep using the existing inference.freepi.ai endpoint
// and the default executor path.

const FREEPI_API_BASE = "https://api.freepi.ai";
const FREEPI_FALLBACK_VERSION = FREEPI_PINNED;
const CLIENT_VERSION_TTL_MS = 60 * 1000;
const clientVersionCache = new Map();

function isGravityImpUrl(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && /(^|\.)trygravity\.(ai|com)$/.test(url.hostname);
  } catch {
    return false;
  }
}

function clientTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// FreePi hands the ad gate back as an ordinary 200 completion, so `response.ok`
// never reveals it and a status check alone would stream the refusal to the
// client as if it were the model's answer. These are the refusal's own strings
// (plus the ads_required error variant) — matching one means the body is a gate.
const AD_GATE_MARKERS = [
  "ads_required",
  "your device is not viewing ads",
  "requests stay paused until ads load",
];
// Bytes read before deciding a body is *not* a gate. The refusal is short and
// terminates, so it is always fully sniffed; a real completion blows past this
// limit and is handed on without waiting for it to finish.
const AD_GATE_SNIFF_BYTES = Number(process.env.FREEPI_AD_GATE_SNIFF_BYTES) || 2048;

function isAdGateText(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return AD_GATE_MARKERS.some((marker) => lower.includes(marker));
}

// Reactive (gate → report → retry) pays for the refusal round-trip on every
// request. Once a connection has been seen gated, its impression is reported
// BEFORE the first upstream call instead, so the refusal never happens.
// Fail-open: a pre-emptive token the server won't accept up front just leaves
// the reactive path below in charge — the only cost is one extra ad report.
const PROACTIVE_AD_ENABLED = process.env.FREEPI_PROACTIVE_AD !== "false";
// connectionId -> { clean }. "clean" counts consecutive ungated responses that
// ran WITHOUT a token: the gate has clearly stopped applying, so the flag is
// dropped and the connection goes back to paying only when it is gated again.
const GATED_CONNECTIONS = new Map();
const GATED_CLEAN_LIMIT = Number(process.env.FREEPI_GATED_CLEAN_LIMIT) || 2;

// Stable, non-reversible key for the gated-connection map: connectionId when
// the caller has one, otherwise a digest of the session token — the map lives
// for the whole process, so its keys must not be usable credentials.
function gatedConnectionKey(credentials, token) {
  const id = credentials?.connectionId;
  if (typeof id === "string" && id.trim()) return id.trim();
  return createHash("sha256").update(String(token || "")).digest("hex").slice(0, 32);
}

// FreePi counts concurrent *sessions* per account (max 4, CLI + Handoff
// included) and answers 409 "concurrent_session" past that. Minting a fresh
// x-session-id per request (the old behaviour) makes every agentic turn look
// like a new CLI session upstream, so a single chat burned the whole budget
// in a few steps. Instead: one stable session id per connection, reused
// across turns (only the turn id rotates), evicted after an idle TTL or when
// upstream rejects it with 409 concurrent_session.
const SESSION_TTL_MS = Number(process.env.FREEPI_SESSION_TTL_MS) || 30 * 60 * 1000;
const SESSION_CACHE_MAX = 64;
const FREEPI_SESSIONS = new Map(); // key -> { sessionId, lastUsedAt }

function freepiSessionIdFor(key) {
  const now = Date.now();
  const cached = FREEPI_SESSIONS.get(key);
  if (cached && now - cached.lastUsedAt < SESSION_TTL_MS) {
    cached.lastUsedAt = now;
    return cached.sessionId;
  }
  if (cached) FREEPI_SESSIONS.delete(key);
  while (FREEPI_SESSIONS.size >= SESSION_CACHE_MAX) {
    FREEPI_SESSIONS.delete(FREEPI_SESSIONS.keys().next().value); // oldest first
  }
  const sessionId = randomUUID();
  FREEPI_SESSIONS.set(key, { sessionId, lastUsedAt: now });
  return sessionId;
}

function evictFreepiSession(key) {
  FREEPI_SESSIONS.delete(key);
}

// Per-connection concurrency gate for *starting* upstream calls. The slot
// is held from acquire until the upstream response is established (headers +
// ad-gate sniff), then released before the body streams to the client:
// holding it for the whole stream would deadlock/leak whenever a caller
// abandons a response unread, and with the stable session id above a
// still-streaming call no longer counts as an extra upstream session
// anyway. Excess calls queue FIFO (respecting the caller's abort signal)
// instead of racing upstream into a 409.
const MAX_CONCURRENT = Math.max(1, Number(process.env.FREEPI_MAX_CONCURRENT) || 2);
const CONCURRENCY_SLOTS = new Map(); // key -> { active, waiters: [] }

function concurrencySlot(key) {
  let slot = CONCURRENCY_SLOTS.get(key);
  if (!slot) {
    slot = { active: 0, waiters: [] };
    CONCURRENCY_SLOTS.set(key, slot);
  }
  return slot;
}

function acquireFreepiSlot(key, signal) {
  const slot = concurrencySlot(key);
  if (slot.active < MAX_CONCURRENT) {
    slot.active++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        reject(signal.reason || new Error("Aborted while waiting for a FreePi slot"));
        return;
      }
      waiter.onAbort = () => {
        const idx = slot.waiters.indexOf(waiter);
        if (idx >= 0) slot.waiters.splice(idx, 1);
        reject(signal.reason || new Error("Aborted while waiting for a FreePi slot"));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    slot.waiters.push(waiter);
  });
}

function releaseFreepiSlot(key) {
  const slot = CONCURRENCY_SLOTS.get(key);
  if (!slot) return;
  const waiter = slot.waiters.shift();
  if (waiter) {
    if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve(); // slot transfers to the waiter — active count unchanged
    return;
  }
  slot.active = Math.max(0, slot.active - 1);
  if (slot.active === 0 && slot.waiters.length === 0) CONCURRENCY_SLOTS.delete(key);
}

async function isConcurrentSession409(response) {
  if (response?.status !== 409) return false;
  try {
    const text = await response.clone().text();
    return text.includes("concurrent_session");
  } catch {
    return false;
  }
}

// What an ungated response says about a connection that was gated before:
// with a token, the pre-emptive report worked and stays worth doing; without
// one, the server served us anyway, so count it towards forgetting the flag.
function settleGatedConnection({ key, gated, hadToken, log }) {
  if (!gated) return;
  if (hadToken) {
    gated.clean = 0;
    return;
  }
  gated.clean += 1;
  if (gated.clean >= GATED_CLEAN_LIMIT) {
    GATED_CONNECTIONS.delete(key);
    log?.debug?.("FREEPI", `ad gate — connection served ${gated.clean}× clean without an ad report, dropping the proactive flag`);
  } else {
    log?.debug?.("FREEPI", `ad gate — connection clean ${gated.clean}/${GATED_CLEAN_LIMIT} without an ad report`);
  }
}

// Walk the response body until a gate marker shows up or the sniff budget runs
// out, then hand back a stream that replays every byte already read. A non-gate
// response therefore reaches the client byte-identical, and a gated one is
// consumed here instead of being forwarded.
async function sniffAdGate(response, limitBytes) {
  const body = response?.body;
  if (!body || typeof body.getReader !== "function") {
    // Nothing streamable — fall back to the buffered text when we can read it.
    let text = "";
    try {
      text = await response.clone().text();
    } catch { /* unreadable body, treat as not gated */ }
    return isAdGateText(text) ? { gated: true } : { gated: false, response };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  let bytes = 0;
  let ended = false;

  while (bytes < limitBytes) {
    let chunk;
    try {
      chunk = await reader.read();
    } catch {
      break; // upstream died mid-sniff — replay what we already have
    }
    if (chunk.done) {
      ended = true;
      break;
    }
    bytes += chunk.value.byteLength;
    buffered += decoder.decode(chunk.value, { stream: true });
    if (isAdGateText(buffered)) {
      try {
        await reader.cancel();
      } catch { /* already released */ }
      return { gated: true };
    }
  }
  if (!ended) buffered += decoder.decode(); // flush a split multibyte tail

  const replay = buffered;
  let replayed = false;
  const stream = new ReadableStream({
    async pull(controller) {
      if (!replayed) {
        replayed = true;
        if (replay) {
          controller.enqueue(encoder.encode(replay));
          return;
        }
      }
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return {
    gated: false,
    response: new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  };
}

export class FreePiExecutor extends BaseExecutor {
  constructor(provider = "freepi") {
    super("freepi", PROVIDERS.freepi);
    this.provider = provider;
  }

  isOAuth(credentials) {
    return !!credentials?.accessToken && (credentials?.authType === "oauth" || !credentials?.apiKey);
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null, ...rest) {
    if (this.isOAuth(credentials)) return `${FREEPI_API_BASE}/v1/chat/completions`;
    return super.buildUrl(model, stream, urlIndex, credentials, ...rest);
  }

  buildHeaders(credentials, stream = true, url, model, body) {
    const headers = super.buildHeaders(credentials, stream, url, model, body);
    const fp = credentials?.__freepiOAuth;
    if (fp) {
      headers["x-client-version"] = fp.version;
      headers["x-session-id"] = fp.sessionId;
      headers["x-turn-id"] = fp.turnId;
      // "none" tells FreePi this call is made without the CLI's ad banner.
      // Without it the server returns the "not viewing ads / abusing the
      // service" refusal body in place of a real completion.
      headers["x-ad-context"] = "none";
      // The server binds a completion to the ad that was reported via
      // /ads/impression by the click_token it returned from /ads/next.
      // Without this header the retry keeps getting ads_required.
      if (fp.adToken) headers["x-freepi-ad-token"] = fp.adToken;
    } else {
      // API-key lane has no authenticated /client-version to ask; send the
      // newest published CLI version (dynamic resolver, pinned fallback),
      // stashed by execute() as _freepiClientVersion on this credentials clone.
      headers["x-client-version"] =
        credentials?.providerSpecificData?._freepiClientVersion || freepiClientVersionSync();
    }
    return headers;
  }

  async resolveClientVersion(token, proxyOptions, log) {
    const cached = clientVersionCache.get(token);
    if (cached && cached.expiresAt > Date.now()) return cached.version;

    // Never downgrade below the newest published CLI release (ZamRouter
    // v0.8.5 dynamic resolver); the authenticated endpoint can lag it.
    const published = await freepiClientVersion().catch(() => FREEPI_FALLBACK_VERSION);
    try {
      const response = await proxyAwareFetch(`${FREEPI_API_BASE}/client-version`, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      }, proxyOptions);
      if (response.ok) {
        const data = await response.json();
        const reported = data?.latest || data?.version || data?.min || FREEPI_FALLBACK_VERSION;
        const version = maxClientVersion(published, reported);
        clientVersionCache.set(token, { version, expiresAt: Date.now() + CLIENT_VERSION_TTL_MS });
        return version;
      }
    } catch (error) {
      log?.debug?.("FREEPI", `client-version fetch failed: ${error?.message || error}`);
    }
    return published;
  }

  async reportAd({ token, version, sessionId, turnId, signal, proxyOptions }) {
    const baseHeaders = {
      Authorization: `Bearer ${token}`,
      "x-session-id": sessionId,
      "x-turn-id": turnId,
      "x-client-version": version,
      "x-client-os": process.platform,
      "x-client-arch": process.arch,
      "x-client-timezone": clientTimezone(),
      "x-client-locale": "en-US",
      "x-ad-context": "none",
    };

    try {
      const adRes = await proxyAwareFetch(`${FREEPI_API_BASE}/ads/next?slot=banner`, {
        method: "GET",
        headers: { ...baseHeaders, "x-ad-layout": "2", "x-ad-trigger": "user_message" },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
      }, proxyOptions);
      if (!adRes.ok) return null;
      const ad = await adRes.json();
      const adId = ad?.ad_id;
      const clickToken = ad?.click_token;
      if (!adId || !clickToken) return null;

      let impFired = false;
      if (ad?.source === "gravity" && isGravityImpUrl(ad?.imp_url)) {
        impFired = true;
        try {
          await proxyAwareFetch(ad.imp_url, {
            method: "GET",
            signal: AbortSignal.timeout(3000),
          }, proxyOptions);
        } catch { /* still report the impression below */ }
      }

      const impRes = await proxyAwareFetch(`${FREEPI_API_BASE}/ads/impression`, {
        method: "POST",
        headers: { ...baseHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ ad_id: adId, click_token: clickToken, imp_fired: impFired }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
      }, proxyOptions);
      return impRes.ok ? clickToken : null;
    } catch {
      return null;
    }
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, ...rest }) {
    if (!this.isOAuth(credentials)) {
      const version = await freepiClientVersion().catch(() => FREEPI_FALLBACK_VERSION);
      const creds = {
        ...credentials,
        providerSpecificData: {
          ...(credentials?.providerSpecificData || {}),
          _freepiClientVersion: version,
        },
      };
      return super.execute({ model, body, stream, credentials: creds, signal, log, proxyOptions, ...rest });
    }

    const token = credentials.accessToken;
    const version = await this.resolveClientVersion(token, proxyOptions, log);
    const key = gatedConnectionKey(credentials, token);
    // Stable per-connection session (see FREEPI_SESSIONS above): only the
    // turn id rotates per request. A fresh sessionId per execute() is what
    // made one chat exhaust the account's 4 concurrent sessions.
    const meta = { version, sessionId: freepiSessionIdFor(key), turnId: randomUUID() };
    const creds = { ...credentials, __freepiOAuth: meta };
    const args = { model, body, stream, credentials: creds, signal, log, proxyOptions, ...rest };

    await acquireFreepiSlot(key, signal);
    const gated = PROACTIVE_AD_ENABLED ? GATED_CONNECTIONS.get(key) : undefined;
    if (gated && !signal?.aborted) {
      log?.debug?.("FREEPI", "known ad-gated connection — reporting impression before the request");
      const upFront = await this.reportAd({
        token,
        version,
        sessionId: meta.sessionId,
        turnId: meta.turnId,
        signal,
        proxyOptions,
      });
      if (upFront) {
        meta.adToken = upFront;
        log?.debug?.("FREEPI", "ad gate — sending request with x-freepi-ad-token (proactive)");
      } else {
        log?.debug?.("FREEPI", "ad gate — proactive ad report failed, sending request without token");
      }
    }

    try {
      const first = await super.execute(args);

      // 409 concurrent_session: upstream still counts sessions/envs we think
      // are gone. Evict our cached id so the next call rotates to a fresh
      // one, and hand the response back untouched — retrying immediately
      // against the same account just earns another 409; the caller/combo
      // layer decides on fallback.
      if (await isConcurrentSession409(first.response)) {
        evictFreepiSession(key);
        log?.debug?.("FREEPI", "409 concurrent_session — evicted cached session id, returning response without retry");
        releaseFreepiSlot(key);
        return { ...first, response: first.response };
      }

      // The gate is a body, not a status: sniff it before the response is handed
      // on, otherwise the refusal streams through as a normal completion and the
      // impression below never gets a chance to run.
      const sniffed = await sniffAdGate(first.response, AD_GATE_SNIFF_BYTES);
      if (!sniffed.gated) {
        settleGatedConnection({ key, gated, hadToken: !!meta.adToken, log });
        releaseFreepiSlot(key);
        return { ...first, response: sniffed.response };
      }

      if (PROACTIVE_AD_ENABLED) GATED_CONNECTIONS.set(key, { clean: 0 });
      log?.debug?.("FREEPI", "ad gate detected — reporting impression and retrying once");
      const adToken = await this.reportAd({
        token,
        version,
        sessionId: meta.sessionId,
        turnId: meta.turnId,
        signal,
        proxyOptions,
      });
      if (adToken) meta.adToken = adToken;
      log?.debug?.("FREEPI", adToken
        ? "ad gate — retrying with x-freepi-ad-token"
        : "ad gate — ad report failed, retrying without token");
      const retry = await super.execute(args);
      if (await isConcurrentSession409(retry.response)) {
        evictFreepiSession(key);
        log?.debug?.("FREEPI", "409 concurrent_session on ad retry — evicted cached session id");
      }
      releaseFreepiSlot(key);
      return { ...retry, response: retry.response };
    } catch (error) {
      releaseFreepiSlot(key); // no body to hold the slot open
      throw error;
    }
  }
}

export default FreePiExecutor;
