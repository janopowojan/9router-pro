// Freecode daily allowance: GET /api/workspace/usage?view=today (DPoP auth).
// Desktop UI reads today.usedRatio (0..1); parse defensively since the
// internal shape is unversioned. Ported from ZamRouter's usage/zamrouter.js.
import { freecodeApiGet } from "../freecodeAuth.js";

export async function getFreecodeUsage(c) {
  if (!c.accessToken) return { plan: "Freecode", message: "No Freecode token available" };
  const { ok, status, data } = await freecodeApiGet(c, "/api/workspace/usage?view=today");
  if (!ok) {
    if (status === 401 || status === 403) {
      return { plan: "Freecode", message: "Freecode session expired. Reconnect the provider." };
    }
    throw new Error(`Freecode usage error: ${status}`);
  }
  const today = data?.today || data?.usage?.today || data || {};
  const usedRatio = typeof today.usedRatio === "number" ? today.usedRatio
    : typeof today.used_ratio === "number" ? today.used_ratio : null;
  if (usedRatio === null) {
    return { plan: "Freecode", message: "Daily allowance active (no cap reported)." };
  }
  const usedPct = Math.min(100, Math.max(0, Math.round(usedRatio * 100)));
  return {
    plan: "Freecode",
    quotas: {
      "Daily allowance": {
        used: usedPct,
        total: 100,
        remaining: 100 - usedPct,
        remainingPercentage: 100 - usedPct,
        resetAt: today.resetAt || today.resetsAt || today.reset_at || null,
        unit: "%",
        unlimited: false,
      },
    },
  };
}
