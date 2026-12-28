import { randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

// FreePi free accounts authenticate with a ~90-day JWT from the device-login
// flow and call api.freepi.ai with a small set of client-fingerprint headers.
// Free completions are gated behind an ad impression: the gate surfaces either
// as a 403 "ads_required" error or — more often — as an ordinary 200 body
// carrying the "not viewing ads / abusing the service" refusal. Both are
// sniffed out of the response, answered by fetching /ads/next and reporting
// /ads/impression, then retried with the same session/turn ids and the token
// the report returned.
// API-key connections keep using the existing inference.freepi.ai endpoint
// and the default executor path.

const FREEPI_API_BASE = "https://api.freepi.ai";
const FREEPI_FALLBACK_VERSION = "0.6.45";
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
    }
    return headers;
  }

  async resolveClientVersion(token, proxyOptions, log) {
    const cached = clientVersionCache.get(token);
    if (cached && cached.expiresAt > Date.now()) return cached.version;

    try {
      const response = await proxyAwareFetch(`${FREEPI_API_BASE}/client-version`, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      }, proxyOptions);
      if (response.ok) {
        const data = await response.json();
        const version = data?.latest || data?.version || data?.min || FREEPI_FALLBACK_VERSION;
        clientVersionCache.set(token, { version, expiresAt: Date.now() + CLIENT_VERSION_TTL_MS });
        return version;
      }
    } catch (error) {
      log?.debug?.("FREEPI", `client-version fetch failed: ${error?.message || error}`);
    }
    return FREEPI_FALLBACK_VERSION;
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
      return super.execute({ model, body, stream, credentials, signal, log, proxyOptions, ...rest });
    }

    const token = credentials.accessToken;
    const version = await this.resolveClientVersion(token, proxyOptions, log);
    const meta = { version, sessionId: randomUUID(), turnId: randomUUID() };
    const creds = { ...credentials, __freepiOAuth: meta };
    const args = { model, body, stream, credentials: creds, signal, log, proxyOptions, ...rest };

    const first = await super.execute(args);

    // The gate is a body, not a status: sniff it before the response is handed
    // on, otherwise the refusal streams through as a normal completion and the
    // impression below never gets a chance to run.
    const sniffed = await sniffAdGate(first.response, AD_GATE_SNIFF_BYTES);
    if (!sniffed.gated) return { ...first, response: sniffed.response };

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
    return super.execute(args);
  }
}

export default FreePiExecutor;
