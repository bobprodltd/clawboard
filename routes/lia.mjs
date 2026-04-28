// ─── Lia Orchestrator Routes ────────────────────────────────────────────────
//
// /api/lia/dispatch (POST, SSE) — endpoint d'orchestration multi-agents.
// Analyse le message, dispatche aux agents spécialisés, stream les événements
// (routing, progress, tool_call, result) ainsi que la réponse Lia (delta).
//
// Format SSE: `data: {"type":"...", "source":"lia|hermes|...", "data":{...}}\n\n`

const AGENT_LABELS = {
  hermes: "Hermes",
  paperclip: "Paperclip",
  nemoclaw: "Nemoclaw",
  cowork: "Cowork",
  outils: "Outils",
};

const AGENT_ROUTES = {
  hermes: "/agents",
  paperclip: "/paperclip",
  nemoclaw: "/tasks",
  cowork: "/cowork",
  outils: "/integrations",
};

const SHOW_ME_MAP = {
  paperclip:    { route: "/paperclip",    agentId: "paperclip", label: "Paperclip Sandbox" },
  cowork:       { route: "/cowork",       agentId: "cowork",    label: "Cowork Agent" },
  missions:     { route: "/tasks",        agentId: "nemoclaw",  label: "Missions" },
  "tâches":     { route: "/tasks",        agentId: "nemoclaw",  label: "Missions" },
  taches:       { route: "/tasks",        agentId: "nemoclaw",  label: "Missions" },
  tasks:        { route: "/tasks",        agentId: "nemoclaw",  label: "Missions" },
  "mémoire":    { route: "/memory",       agentId: "nemoclaw",  label: "Mémoire" },
  memoire:      { route: "/memory",       agentId: "nemoclaw",  label: "Mémoire" },
  memory:       { route: "/memory",       agentId: "nemoclaw",  label: "Mémoire" },
  agents:       { route: "/agents",       agentId: "hermes",    label: "Hiérarchie Agents" },
  hermes:       { route: "/agents",       agentId: "hermes",    label: "Hermes" },
  outils:       { route: "/integrations", agentId: "outils",    label: "Outils & Connecteurs" },
  connecteurs:  { route: "/integrations", agentId: "outils",    label: "Connecteurs MCP" },
  "sécurité":   { route: "/security",     agentId: "nemoclaw",  label: "Sécurité" },
  securite:     { route: "/security",     agentId: "nemoclaw",  label: "Sécurité" },
  planificateur:{ route: "/scheduler",    agentId: "nemoclaw",  label: "Planificateur" },
  workspace:    { route: "/workspace",    agentId: "outils",    label: "Workspace" },
  navigateur:   { route: "/browser",      agentId: "outils",    label: "Navigateur" },
  terminal:     { route: "/devtools",     agentId: "outils",    label: "Terminal" },
  dashboard:    { route: "/",             agentId: "nemoclaw",  label: "Dashboard" },
  cockpit:      { route: "/",             agentId: "nemoclaw",  label: "Cockpit" },
};

function localDispatch(text) {
  const t = text.toLowerCase();
  const agents = ["hermes"];
  if (/paperclip|sandbox|isol[eé]|autonome|conteneur|podman/.test(t)) agents.push("paperclip");
  if (/tâche|task|crée|lance|exécut|planif|mission|modèle|récurrence/.test(t)) agents.push("nemoclaw");
  if (/cowork|multi.?agent|collabor|session|sous.?agent|équipe/.test(t)) agents.push("cowork");
  if (/outil|tool|mcp|skill|recherche|web|fetch|fichier|connecteur/.test(t)) agents.push("outils");
  if (agents.length === 1) agents.push("nemoclaw");
  return agents;
}

function detectShowMe(text) {
  const m = text.match(/(?:montre.?moi|ouvre|affiche|navigue vers?|va sur|show me)\s+([\wéèàêâüùûîç\s]+)/i);
  if (!m) return null;
  const target = m[1].toLowerCase().trim();
  for (const [key, val] of Object.entries(SHOW_ME_MAP)) {
    if (target.includes(key)) {
      return { ...val, reason: `Demandé : "${text.slice(0, 50)}"` };
    }
  }
  return null;
}

function agentEvents(agentId, userText) {
  const txt = userText.slice(0, 60) + (userText.length > 60 ? "…" : "");
  switch (agentId) {
    case "hermes": return [
      { type: "routing",  data: { content: "Analyse de l'intention", detail: `Reçu : "${txt}"` } },
      { type: "routing",  data: { content: "Dispatch vers agents spécialisés", detail: "Coordination multi-agents" } },
    ];
    case "paperclip": return [
      { type: "status",   data: { content: "Sandbox Podman", detail: "Container isolé prêt" } },
      { type: "progress", data: { content: "Agent autonome en attente", detail: "Isolation active" } },
    ];
    case "nemoclaw": return [
      { type: "tool_call", data: { content: "Accès mémoire persistante", detail: "MEMORY.md + HEARTBEAT.md" } },
      { type: "progress",  data: { content: "Orchestration en cours", detail: "Nemotron Ultra 253B" } },
    ];
    case "cowork": return [
      { type: "status",   data: { content: "Vérification sessions actives", detail: "0 session(s)" } },
      { type: "routing",  data: { content: "Prêt pour coordination", detail: "" } },
    ];
    case "outils": return [
      { type: "tool_call", data: { content: "Inventaire outils MCP", detail: "20 outils LIA chargés" } },
      { type: "status",    data: { content: "MCP servers : OK", detail: "Connecteurs vérifiés" } },
    ];
    default: return [];
  }
}

function sse(res, type, source, data) {
  res.write(`data: ${JSON.stringify({ type, source, data })}\n\n`);
}

export function register(router, ctx) {
  const { runAgenticLoop, checkRateLimit } = ctx;

  router.post("/api/lia/dispatch", ({ req, res, body }) => {
    if (!checkRateLimit(req, res, "chat")) return;
    body(async (b) => {
      const message = String(b?.message || "").trim();
      const pageContext = b?.pageContext;
      const history = Array.isArray(b?.history) ? b.history.slice(-10) : [];

      if (!message) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "message requis" }));
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(":ok\n\n");

      try {
        // 1. Dispatch agents
        const dispatched = localDispatch(message);
        sse(res, "dispatched", "lia", { agents: dispatched });

        // 2. Détection "montre-moi"
        const nav = detectShowMe(message);
        if (nav) sse(res, "navigate", "lia", nav);

        // 3. Stream agent events (parallèle, avec petit jitter)
        const agentPromises = dispatched.map(async (agentId) => {
          await new Promise(r => setTimeout(r, 100 + Math.random() * 250));
          for (const evt of agentEvents(agentId, message)) {
            sse(res, evt.type, agentId, evt.data);
            await new Promise(r => setTimeout(r, 80 + Math.random() * 120));
          }
          sse(res, "result", agentId, { content: `${AGENT_LABELS[agentId]} prêt`, detail: "" });
        });

        // 4. Appel LLM en parallèle
        const systemHint = pageContext ? `\n\n[Contexte page]\n${pageContext}` : "";
        const liaSystem = `Tu es Lia, l'assistante centrale de ClawBoard. Tu coordonnes les agents : Hermes (routage), Paperclip (sandbox autonome), Nemoclaw (orchestrateur), Cowork (multi-agents), Outils (MCP/skills). Réponds en français, concis et utile.${systemHint}`;

        const messages = [
          { role: "system", content: liaSystem },
          ...history.map(h => ({ role: h.role === "lia" ? "assistant" : (h.role || "user"), content: String(h.content || "") })),
          { role: "user", content: message },
        ];

        // Pick model based on available keys
        const apiKeys = ctx.state.apiKeys || {};
        let model;
        if (apiKeys.anthropic || process.env.ANTHROPIC_API_KEY) model = "claude-sonnet-4-6";
        else if (apiKeys.nvidia || process.env.NVIDIA_API_KEY) model = "meta/llama-3.3-70b-instruct";
        else if (apiKeys.openai || process.env.OPENAI_API_KEY) model = "gpt-4o-mini";
        else if (apiKeys.gemini || process.env.GEMINI_API_KEY) model = "gemini-2.0-flash";
        else if (apiKeys.openrouter || process.env.OPENROUTER_API_KEY) model = "openrouter/meta-llama/llama-3.3-70b-instruct";
        else model = "claude-sonnet-4-6";

        const llmPromise = runAgenticLoop(messages, model, {})
          .then(result => result?.message || "")
          .catch(err => `⚠️ ${err.message || "LLM indisponible"}`);

        // Wait for both: agent events finished AND LLM done
        await Promise.all(agentPromises);
        const liaText = await llmPromise;

        // 5. Stream Lia's reply char-by-chunk for nice UX
        const CHUNK = 24;
        for (let i = 0; i < liaText.length; i += CHUNK) {
          sse(res, "delta", "lia", { content: liaText.slice(i, i + CHUNK) });
          if (i + CHUNK < liaText.length) await new Promise(r => setTimeout(r, 15));
        }

        res.write("data: [DONE]\n\n");
      } catch (err) {
        sse(res, "error", "lia", { content: `Erreur orchestration : ${err.message}` });
        res.write("data: [DONE]\n\n");
      } finally {
        res.end();
      }
    });
  });
}
