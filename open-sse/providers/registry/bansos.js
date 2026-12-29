// 9Router Pro custom provider: local bansos-go daemon
// (github.com/jamesandrs/bansos-router-go) — free keyless models behind one
// OpenAI-compatible loopback endpoint (Zen/Kilo/LLM7/OVH + combos), with the
// daemon's own retry/fallback and optional Zen egress proxy rotation.
// Distinct from `bansos-gratis` (bs3/), which calls the hosted bansos.gratis
// API directly. The daemon usually needs no API key; any value works if a
// key is required locally. Model ids pass through from the daemon's live
// /v1/models catalog.
export default {
  id: "bansos",
  priority: 155,
  alias: "bansos",
  uiAlias: "bansos",
  display: {
    name: "Bansos (local daemon)",
    icon: "hub",
    color: "#F59E0B",
    textIcon: "BS",
    website: "https://github.com/jamesandrs/bansos-router-go",
    notice: {
      text: "Runs against a local bansos-go daemon (default http://127.0.0.1:17070). Start it first: `bansos-go start`. Models are discovered live from the daemon.",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "http://127.0.0.1:17070/v1/chat/completions",
    validateUrl: "http://127.0.0.1:17070/v1/models",
  },
  models: [
    { id: "big-pickle", name: "Big Pickle (Bansos)" },
    { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free (Bansos)" },
    { id: "nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL Free (Bansos)" },
  ],
  modelsFetcher: { url: "http://127.0.0.1:17070/v1/models", type: "openai" },
  passthroughModels: true,
};
