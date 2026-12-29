// Namespace tool flattening for Responses -> Chat on CodeBuddy Intl models.
//
// Codex declares tools in namespace groups ({type:"namespace", name, tools:[...]}).
// Chat Completions has no namespace concept, so scoped models flatten each child
// to a single wire name (`ns__tool`, hash-suffixed on collision) and the response
// translators map the flat name back to {namespace, name} — the lookup lives only
// in router-translator state, never in the wire JSON. Adapted from
// pixelbrow720/9router-compat-patches (lib/9r-codebuddy-bridge.cjs), scoped to
// the same provider/models it was verified on; `deepseek-v4.1-flash` is included
// alongside the `-sg` id because that is the id this gateway's catalog publishes.
import { createHash } from "node:crypto";

const SCOPED_PROVIDER = "codebuddy-intl";
const SCOPED_MODELS = new Set(["minimax-m4", "deepseek-v4.1-flash-sg", "deepseek-v4.1-flash"]);

export function baseModelId(model) {
  const base = String(model || "").replace(/\([^()]+\)\s*$/, "");
  return base.includes("/") ? base.split("/").pop() : base;
}

export function isNamespaceToolScoped(provider, model) {
  const p = provider === "cbai" ? SCOPED_PROVIDER : provider;
  return p === SCOPED_PROVIDER && SCOPED_MODELS.has(baseModelId(model));
}

const toolName = (t) => t?.function?.name || t?.name;
const pairKey = (ns, name) => JSON.stringify([ns, name]);

// Build alias -> {namespace, name, custom} lookup for every namespace child in
// `tools` (body.tools plus any additional_tools pulled from the input items).
// `usedNames` seeds names already taken by flat tools / history calls so a
// flattened alias never collides with a plain tool the client also declared.
export function buildNamespaceLookup(tools, usedNames = new Set()) {
  const used = new Set(usedNames);
  for (const t of tools || []) {
    if (t?.type !== "namespace") {
      const n = toolName(t);
      if (n) used.add(n);
    }
  }
  const lookup = new Map();
  const byPair = new Map();
  const alias = (ns, name) => {
    const key = pairKey(ns, name);
    if (byPair.has(key)) return byPair.get(key);
    const stem = `${ns}__${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    let candidate = stem;
    for (let i = 0; used.has(candidate) || candidate.length > 64 || (i === 0 && stem !== `${ns}__${name}`); i++) {
      const hash = createHash("sha256").update(`${key}:${i}`).digest("hex").slice(0, 16);
      candidate = `${stem.slice(0, 46)}__${hash}`;
    }
    used.add(candidate);
    byPair.set(key, candidate);
    return candidate;
  };
  for (const group of tools || []) {
    if (group?.type !== "namespace" || !group.name || !Array.isArray(group.tools)) continue;
    for (const child of group.tools) {
      const name = toolName(child);
      if (!name || !["function", "custom"].includes(child.type)) continue;
      const flat = alias(group.name, name);
      if (!lookup.has(flat)) lookup.set(flat, { namespace: group.name, name, custom: child.type === "custom" });
    }
  }
  return { lookup, alias };
}

// Accept a Map, serialized entries ([[alias, entry], ...]) or a plain object;
// normalize to a Map (or null when there is nothing to restore).
export function toNamespaceToolMap(input) {
  if (!input) return null;
  if (input instanceof Map) return input.size ? input : null;
  if (Array.isArray(input)) {
    const m = new Map(input.filter((e) => Array.isArray(e) && e[0]));
    return m.size ? m : null;
  }
  if (typeof input === "object") {
    const m = new Map(Object.entries(input));
    return m.size ? m : null;
  }
  return null;
}

export function serializeNamespaceToolMap(map) {
  return map?.size ? [...map.entries()] : null;
}

export function resolveNamespaceEntry(map, flatName) {
  const m = map instanceof Map ? map : toNamespaceToolMap(map);
  return (flatName && m?.get(flatName)) || null;
}
