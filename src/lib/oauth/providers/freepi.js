// FreePi device-code login. Unlike the generic RFC 8628 flow, FreePi's backend
// issues its own session_id + poll_secret pair from POST /auth/github/device;
// the poll_secret must stay server-side and is replayed to POST /auth/token.
// The issued credential is a ~90-day JWT with no refresh grant.

const FREEPI_OAUTH_BASE = "https://api.freepi.ai";
const FREEPI_TOKEN_TTL_FALLBACK_S = 90 * 24 * 60 * 60;

const freepi = {
  config: {
    baseUrl: FREEPI_OAUTH_BASE,
    deviceCodeUrl: `${FREEPI_OAUTH_BASE}/auth/github/device`,
    tokenUrl: `${FREEPI_OAUTH_BASE}/auth/token`,
  },
  flowType: "device_code",

  requestDeviceCode: async (config) => {
    const response = await fetch(config.deviceCodeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ poll_secret: true }),
    });
    if (!response.ok) {
      const error = await response.text().catch(() => "");
      throw new Error(`FreePi device login failed (${response.status}): ${error}`);
    }
    const data = await response.json();
    // FreePi refuses to issue a token until the terms receipt is recorded for
    // this sign-in session (POST /auth/consent). The CLI does this right after
    // starting the device flow, before the first poll.
    if (data?.session_id) {
      const consent = await fetch(`${config.baseUrl}/auth/consent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ session_id: data.session_id, consent_version: "4" }),
      });
      if (!consent.ok) {
        const error = await consent.text().catch(() => "");
        throw new Error(`FreePi consent failed (${consent.status}): ${error}`);
      }
    }
    return {
      device_code: data.session_id,
      user_code: data.user_code,
      verification_uri: data.verification_uri,
      verification_uri_complete: data.verification_uri_complete,
      interval: data.interval,
      expires_in: data.expires_in,
      _pollSecret: data.poll_secret,
    };
  },

  pollToken: async (config, deviceCode, _codeVerifier, extraData) => {
    const report = {};
    try {
      const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
      if (timeZone) report.timezone = timeZone;
      if (locale) report.locale = locale;
    } catch { /* optional metadata */ }

    const payload = {
      session_id: deviceCode,
      ...(extraData?._pollSecret ? { poll_secret: extraData._pollSecret } : {}),
      ...report,
    };
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    let data;
    try {
      data = await response.json();
    } catch {
      data = { error: "invalid_response", error_description: await response.text().catch(() => "") };
    }

    if (!response.ok) {
      return { ok: false, data };
    }
    if (data?.token) {
      return { ok: true, data: { ...data, access_token: data.token } };
    }
    if (data?.status === "pending") {
      return {
        ok: true,
        data: { error: "authorization_pending", error_description: data?.message || "Waiting for FreePi sign-in" },
      };
    }
    if (data?.code === "consent_required") {
      return {
        ok: true,
        data: { error: "consent_required", error_description: data?.message || "FreePi account consent is required" },
      };
    }
    return { ok: false, data };
  },

  mapTokens: (tokens) => {
    let expiresIn = FREEPI_TOKEN_TTL_FALLBACK_S;
    try {
      const payload = JSON.parse(Buffer.from(String(tokens.access_token).split(".")[1], "base64url").toString("utf8"));
      if (Number.isFinite(payload?.exp)) {
        expiresIn = Math.max(60, payload.exp - Math.floor(Date.now() / 1000));
      }
    } catch { /* fall back to the documented ~90-day TTL */ }

    return {
      accessToken: tokens.access_token,
      refreshToken: null,
      expiresIn,
    };
  },
};

export default freepi;
