// AntSeed usage: free allowance comes from the local AntSeed buyer proxy
// (GET /v1/models on 127.0.0.1:8377 — each model lists peers with a freeTier
// base allowance per address). Used counts come from the local usageHistory
// table (last 24h). Ported from ZamRouter's usage handlers.
import os from "node:os";
import path from "node:path";

const ANTSEED_REGISTRY_MODELS = [
  "claude-haiku-5-5", "deepseek-ai/DeepSeek-OCR", "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
  "deepseek-v4-1-flash", "deepseek-v4-flash", "gemma-4-e4b", "glm-4-flash-250414",
  "glm-4.1v-thinking-flash", "glm-4.6v-flash", "glm-4.7-flash", "glm-4v-flash",
  "glm-5.3-flash", "glm-z1-flash", "google-gemma-4-26b-a4b-it", "google-gemma-4-31b-it",
  "gpt-oss-120b", "llama-3.1-8b", "minimax-m3-1-flash", "mistral-nemo",
  "mistral-small-3-2-24b-instruct", "nvidia-nemotron-3-5-lightning-30b-a3b",
  "PaddlePaddle/PaddleOCR-VL-1.5", "Qwen/Qwen2.5-7B-Instruct", "Qwen/Qwen3-8B",
  "Qwen/Qwen3.5-4B", "qwen3-235b-instruct", "tencent/Hunyuan-MT-7B",
  "THUDM/GLM-4-9B-0414", "THUDM/GLM-Z1-9B-0414",
];

export async function getAntSeedUsage() {
  try {
    const res = await fetch("http://127.0.0.1:8377/v1/models", {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`buyer HTTP ${res.status}`);
    const data = await res.json();
    const used = {};
    const oldest = {};
    let oldestAll = null;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const dataDir = process.env.DATA_DIR || path.join(os.homedir(), ".9router");
      const db = new DatabaseSync(path.join(dataDir, "db", "data.sqlite"), { readOnly: true });
      db.prepare(
        "select model,count(*) c,min(timestamp) mn from usageHistory where provider=? and timestamp>=? group by model",
      )
        .all("antseed", new Date(Date.now() - 864e5).toISOString())
        .forEach((x) => {
          used[x.model] = x.c;
          oldest[x.model] = x.mn;
          if (x.mn && (!oldestAll || x.mn < oldestAll)) oldestAll = x.mn;
        });
      db.close();
    } catch {
      // usage history is best-effort; allowance still reported
    }
    const byId = {};
    (data.data || []).forEach((m) => {
      byId[m.id] = m;
      (m.aliases || []).forEach((alias) => {
        byId[alias] = byId[alias] || m;
      });
    });
    const quotas = {};
    let totalAllowance = 0;
    let totalUsed = 0;
    ANTSEED_REGISTRY_MODELS.forEach((id) => {
      const model = byId[id];
      if (!model) return;
      let allow = 0;
      (model.peers || []).forEach((peer) => {
        const base = peer.freeTier && peer.freeTier.base;
        if (base && !base.stakersOnly && base.maxRequestsPerAddress) {
          allow = Math.max(allow, base.maxRequestsPerAddress);
        }
      });
      const u = used[id] || 0;
      if (allow > 0) {
        totalAllowance += allow;
        totalUsed += u;
        quotas[id] = {
          used: u,
          total: allow,
          remaining: Math.max(0, allow - u),
          remainingPercentage: Math.round((Math.max(0, allow - u) / allow) * 100),
          resetAt: new Date((oldest[id] ? Date.parse(oldest[id]) : Date.now()) + 864e5).toISOString(),
          unit: "req/24h",
          unlimited: false,
        };
      }
    });
    return {
      plan: "AntSeed Free",
      quotas: {
        "Free allowance (24h)": {
          used: totalUsed,
          total: totalAllowance,
          remaining: Math.max(0, totalAllowance - totalUsed),
          remainingPercentage: totalAllowance
            ? Math.round((Math.max(0, totalAllowance - totalUsed) / totalAllowance) * 100)
            : 0,
          resetAt: new Date((oldestAll ? Date.parse(oldestAll) : Date.now()) + 864e5).toISOString(),
          unit: "req/24h",
          unlimited: false,
        },
        ...quotas,
      },
    };
  } catch (e) {
    return { message: `AntSeed buyer unreachable: ${e.message}` };
  }
}
