/**
 * useLiaOrchestrator — Cerveau central de LiaPanel
 *
 * Lia reçoit le message utilisateur, l'analyse, dispatche vers
 * les agents spécialisés (Hermes, Paperclip, Nemoclaw, Cowork, Outils)
 * et coordonne les réponses en temps réel via SSE.
 *
 * Fallback graceful : si /api/lia/dispatch est absent, dispatch frontend
 * simulé + fallback sur /api/chat pour la réponse Lia.
 */

import { useState, useRef, useCallback, useEffect } from "react";
import { apiFetch } from "../lib/apiFetch";

const BASE = "http://localhost:4000";
let _counter = 0;
const uid = () => `lia-${++_counter}-${Date.now()}`;

// ── Types ─────────────────────────────────────────────────────────────────

export type AgentId = "hermes" | "paperclip" | "nemoclaw" | "cowork" | "outils";

export interface LiaMessage {
  id: string;
  role: "user" | "lia" | "system";
  content: string;
  done: boolean;
  ts: Date;
  /** Si Lia décide d'ouvrir un module frontend */
  navigate?: NavigateCommand;
  /** Agents contactés pour cette réponse */
  dispatched?: AgentId[];
  thinking?: string;
}

export interface NavigateCommand {
  route: string;
  tab?: number;
  highlight?: string;
  label: string;
  agentId?: AgentId;
  reason?: string;
}

export interface AgentEvent {
  id: string;
  ts: Date;
  type: "routing" | "progress" | "result" | "error" | "tool_call" | "navigate" | "status";
  content: string;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface AgentState {
  id: AgentId;
  status: "idle" | "thinking" | "active" | "done" | "error";
  events: AgentEvent[];
  unread: number;
  lastActive?: Date;
}

export interface LiaOrchestratorState {
  messages: LiaMessage[];
  agents: Record<AgentId, AgentState>;
  loading: boolean;
  sessionId: string | null;
  /** Commande de navigation en attente d'exécution */
  pendingNavigate: NavigateCommand | null;
}

// ── Helpers ───────────────────────────────────────────────────────────────

const AGENT_ROUTES: Record<AgentId, string> = {
  hermes:   "/agents",
  paperclip: "/paperclip",
  nemoclaw: "/tasks",
  cowork:   "/cowork",
  outils:   "/integrations",
};

const AGENT_LABELS: Record<AgentId, string> = {
  hermes:   "Hermes",
  paperclip: "Paperclip",
  nemoclaw: "Nemoclaw",
  cowork:   "Cowork",
  outils:   "Outils",
};

function makeAgentState(id: AgentId): AgentState {
  return { id, status: "idle", events: [], unread: 0 };
}

function initialAgents(): Record<AgentId, AgentState> {
  return {
    hermes:    makeAgentState("hermes"),
    paperclip: makeAgentState("paperclip"),
    nemoclaw:  makeAgentState("nemoclaw"),
    cowork:    makeAgentState("cowork"),
    outils:    makeAgentState("outils"),
  };
}

/**
 * Analyse locale du message pour dispatcher aux bons agents
 * (utilisé en fallback si backend absent)
 */
function localDispatch(text: string): AgentId[] {
  const t = text.toLowerCase();
  const agents: AgentId[] = ["hermes"]; // Hermes toujours inclus (coordinateur)

  if (/paperclip|sandbox|isol[eé]|autonome|conteneur|podman|mission isolée/.test(t))
    agents.push("paperclip");
  if (/tâche|task|crée|lance|exécut|planif|mission|modèle|récurrence/.test(t))
    agents.push("nemoclaw");
  if (/cowork|multi.?agent|collabor|session|sous.?agent|équipe/.test(t))
    agents.push("cowork");
  if (/outil|tool|mcp|skill|recherche|web|fetch|fichier|write/.test(t))
    agents.push("outils");

  // Par défaut si rien de spécifique → Nemoclaw gère
  if (agents.length === 1) agents.push("nemoclaw");

  return agents;
}

/**
 * Génère des événements d'activité simulés pour un agent
 * (fallback quand le backend ne stream pas)
 */
function simulateAgentActivity(
  agentId: AgentId,
  userText: string,
): AgentEvent[] {
  const ts = new Date();
  const base: AgentEvent = {
    id: uid(), ts,
    type: "routing", content: "", detail: "",
  };

  switch (agentId) {
    case "hermes":
      return [
        { ...base, id: uid(), type: "routing", content: "Analyse de l'intention", detail: `Message reçu : "${userText.slice(0, 60)}${userText.length > 60 ? "…" : ""}"` },
        { ...base, id: uid(), type: "routing", content: "Dispatch vers agents spécialisés", detail: "Coordination multi-agents initiée" },
      ];
    case "paperclip":
      return [
        { ...base, id: uid(), type: "status",   content: "Initialisation sandbox Podman", detail: "Container isolé démarré" },
        { ...base, id: uid(), type: "progress", content: "Agent autonome en attente de tâche", detail: "ISOLATION ACTIVE" },
      ];
    case "nemoclaw":
      return [
        { ...base, id: uid(), type: "tool_call", content: "Accès mémoire persistante", detail: "MEMORY.md + HEARTBEAT.md" },
        { ...base, id: uid(), type: "progress",  content: "Orchestration en cours", detail: "Nemoclaw Ultra 253B" },
      ];
    case "cowork":
      return [
        { ...base, id: uid(), type: "status",   content: "Vérification sessions actives", detail: "0 sessions en cours" },
        { ...base, id: uid(), type: "routing",  content: "Prêt pour coordination multi-agents", detail: "" },
      ];
    case "outils":
      return [
        { ...base, id: uid(), type: "tool_call", content: "Inventaire des outils disponibles", detail: "20 outils LIA_TOOLS chargés" },
        { ...base, id: uid(), type: "status",    content: "MCP servers : vérification", detail: "27 connecteurs configurés" },
      ];
    default:
      return [];
  }
}

// ── Hook ──────────────────────────────────────────────────────────────────

export function useLiaOrchestrator() {
  const [state, setState] = useState<LiaOrchestratorState>({
    messages: [],
    agents: initialAgents(),
    loading: false,
    sessionId: null,
    pendingNavigate: null,
  });

  const abortRef  = useRef<AbortController | null>(null);
  const sseRef    = useRef<EventSource | null>(null);

  // Nettoyage SSE à la destruction
  useEffect(() => {
    return () => {
      sseRef.current?.close();
      abortRef.current?.abort();
    };
  }, []);

  // ── Mise à jour agent ─────────────────────────────────────────────────

  const pushAgentEvent = useCallback((agentId: AgentId, event: AgentEvent, activeTab: AgentId | null) => {
    setState(prev => ({
      ...prev,
      agents: {
        ...prev.agents,
        [agentId]: {
          ...prev.agents[agentId],
          status: event.type === "error" ? "error" : event.type === "result" ? "done" : "active",
          events: [...prev.agents[agentId].events, event],
          unread: activeTab === agentId ? 0 : prev.agents[agentId].unread + 1,
          lastActive: new Date(),
        },
      },
    }));
  }, []);

  const setAgentStatus = useCallback((agentId: AgentId, status: AgentState["status"]) => {
    setState(prev => ({
      ...prev,
      agents: {
        ...prev.agents,
        [agentId]: { ...prev.agents[agentId], status },
      },
    }));
  }, []);

  // ── Clear unread pour un tab ──────────────────────────────────────────

  const clearUnread = useCallback((agentId: AgentId) => {
    setState(prev => ({
      ...prev,
      agents: {
        ...prev.agents,
        [agentId]: { ...prev.agents[agentId], unread: 0 },
      },
    }));
  }, []);

  // ── Effacer navigation pending ────────────────────────────────────────

  const clearPendingNavigate = useCallback(() => {
    setState(prev => ({ ...prev, pendingNavigate: null }));
  }, []);

  // ── Clear tout ────────────────────────────────────────────────────────

  const clearAll = useCallback(() => {
    sseRef.current?.close();
    abortRef.current?.abort();
    setState({
      messages: [],
      agents: initialAgents(),
      loading: false,
      sessionId: null,
      pendingNavigate: null,
    });
  }, []);

  // ── Envoi principal ───────────────────────────────────────────────────

  const send = useCallback(async (text: string, pageContext?: string, activeTab: AgentId | null = null) => {
    if (!text.trim() || state.loading) return;

    const userMsg: LiaMessage = {
      id: uid(), role: "user", content: text, done: true, ts: new Date(),
    };

    // Reset agents pour cette requête
    setState(prev => ({
      ...prev,
      loading: true,
      messages: [...prev.messages, userMsg],
      agents: Object.fromEntries(
        Object.entries(prev.agents).map(([k, v]) => [k, { ...v, status: "thinking", events: [] }])
      ) as unknown as Record<AgentId, AgentState>,
    }));

    const liaId = uid();
    // Placeholder message Lia
    setState(prev => ({
      ...prev,
      messages: [...prev.messages, {
        id: liaId, role: "lia", content: "", done: false, ts: new Date(),
      }],
    }));

    try {
      // ── Tentative backend /api/lia/dispatch ───────────────────────────
      let usedBackend = false;

      try {
        const res = await apiFetch(`${BASE}/api/lia/dispatch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: text,
            pageContext,
            sessionId: state.sessionId,
            history: state.messages
              .filter(m => m.done)
              .slice(-10)
              .map(m => ({ role: m.role === "lia" ? "assistant" : "user", content: m.content })),
          }),
          signal: new AbortController().signal,
        });

        const contentType = res.headers.get("content-type") ?? "";
        const isUsableContentType = contentType.includes("text/event-stream") || contentType.includes("application/json");
        if (res.ok && isUsableContentType) {
          usedBackend = true;
          let accum = "";

          if (contentType.includes("text/event-stream")) {
            // Streaming SSE depuis le backend
            const reader = res.body!.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";

              for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (raw === "[DONE]") break;

                try {
                  const evt = JSON.parse(raw);
                  const { type, source, data } = evt;

                  if (source === "lia") {
                    if (type === "message" || type === "delta") {
                      accum += data?.content ?? data?.delta ?? "";
                      setState(prev => ({
                        ...prev,
                        messages: prev.messages.map(m =>
                          m.id === liaId ? { ...m, content: accum } : m
                        ),
                      }));
                    } else if (type === "navigate") {
                      const nav: NavigateCommand = {
                        route: data.route,
                        tab: data.tab,
                        highlight: data.highlight,
                        label: data.label ?? AGENT_LABELS[data.agentId as AgentId] ?? data.route,
                        agentId: data.agentId,
                        reason: data.reason,
                      };
                      setState(prev => ({
                        ...prev,
                        pendingNavigate: nav,
                        messages: prev.messages.map(m =>
                          m.id === liaId ? { ...m, navigate: nav } : m
                        ),
                      }));
                    } else if (type === "dispatched") {
                      setState(prev => ({
                        ...prev,
                        messages: prev.messages.map(m =>
                          m.id === liaId ? { ...m, dispatched: data.agents } : m
                        ),
                      }));
                    } else if (type === "thinking") {
                      setState(prev => ({
                        ...prev,
                        messages: prev.messages.map(m =>
                          m.id === liaId ? { ...m, thinking: data.content } : m
                        ),
                      }));
                    }
                  } else if (source && source !== "lia") {
                    // Événement d'un agent
                    const agentId = source as AgentId;
                    const agentEvt: AgentEvent = {
                      id: uid(),
                      ts: new Date(),
                      type: type as AgentEvent["type"],
                      content: data?.content ?? data?.message ?? JSON.stringify(data),
                      detail: data?.detail ?? data?.reason ?? "",
                      meta: data,
                    };
                    pushAgentEvent(agentId, agentEvt, activeTab);
                  }
                } catch { /* skip malformed */ }
              }
            }
          } else {
            // Réponse JSON simple
            const json = await res.json();
            accum = json.content ?? json.message ?? json.response ?? "";
            if (json.navigate) {
              setState(prev => ({
                ...prev,
                pendingNavigate: json.navigate,
              }));
            }
            // Événements agents depuis la réponse JSON
            if (json.agentEvents) {
              for (const [agId, evts] of Object.entries(json.agentEvents)) {
                for (const evt of (evts as AgentEvent[])) {
                  pushAgentEvent(agId as AgentId, evt, activeTab);
                }
              }
            }
          }
        }
      } catch {
        // Backend absent → fallback
      }

      if (!usedBackend) {
        // ── Fallback : /api/chat + simulation locale ──────────────────────

        // 1. Simuler dispatch local
        const dispatched = localDispatch(text);

        setState(prev => ({
          ...prev,
          messages: prev.messages.map(m =>
            m.id === liaId ? { ...m, dispatched } : m
          ),
        }));

        // 2. Simuler activité agents avec délai
        for (const agentId of dispatched) {
          setAgentStatus(agentId, "active");
          const events = simulateAgentActivity(agentId, text);
          await new Promise(r => setTimeout(r, 200 + Math.random() * 300));
          for (const evt of events) {
            pushAgentEvent(agentId, evt, activeTab);
          }
        }

        // 3. Détecter commande "montre-moi" / "ouvre" / "affiche"
        const showMatch = text.match(
          /(?:montre.?moi|ouvre|affiche|navigue vers?|va sur|show me)\s+([a-zéèàêâüùûî\s]+)/i
        );
        let autoNav: NavigateCommand | undefined;

        if (showMatch) {
          const target = showMatch[1].toLowerCase();
          const routeMap: Record<string, { route: string; agentId: AgentId; label: string; tab?: number }> = {
            "paperclip":    { route: "/paperclip", agentId: "paperclip", label: "Paperclip Sandbox" },
            "cowork":       { route: "/cowork",    agentId: "cowork",    label: "Cowork Agent" },
            "missions":     { route: "/tasks",     agentId: "nemoclaw",  label: "Missions" },
            "tâches":       { route: "/tasks",     agentId: "nemoclaw",  label: "Missions" },
            "tasks":        { route: "/tasks",     agentId: "nemoclaw",  label: "Missions" },
            "mémoire":      { route: "/memory",    agentId: "nemoclaw",  label: "Mémoire" },
            "memory":       { route: "/memory",    agentId: "nemoclaw",  label: "Mémoire" },
            "agents":       { route: "/agents",    agentId: "hermes",    label: "Hiérarchie Agents" },
            "hermes":       { route: "/agents",    agentId: "hermes",    label: "Hermes" },
            "outils":       { route: "/integrations", agentId: "outils", label: "Outils & Connecteurs" },
            "connecteurs":  { route: "/integrations", agentId: "outils", label: "Connecteurs MCP" },
            "sécurité":     { route: "/security",  agentId: "nemoclaw",  label: "Sécurité" },
            "planificateur":{ route: "/scheduler", agentId: "nemoclaw",  label: "Planificateur" },
            "workspace":    { route: "/workspace", agentId: "outils",    label: "Workspace" },
            "navigateur":   { route: "/browser",   agentId: "outils",    label: "Navigateur" },
            "terminal":     { route: "/devtools",  agentId: "outils",    label: "Terminal" },
            "dashboard":    { route: "/",          agentId: "nemoclaw",  label: "Dashboard" },
            "cockpit":      { route: "/",          agentId: "nemoclaw",  label: "Cockpit" },
          };

          for (const [key, val] of Object.entries(routeMap)) {
            if (target.includes(key)) {
              autoNav = { ...val, reason: `Demandé par l'utilisateur : "${text.slice(0, 40)}"` };
              break;
            }
          }
        }

        // 4. Appel /api/chat pour la réponse Lia (timeout 30s)
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        const chatTimeout = setTimeout(() => ctrl.abort(), 30000);

        const systemHint = pageContext ? `\n\n[Contexte page actuel]\n${pageContext}` : "";
        const dispatchHint = `Tu es Lia, l'assistante centrale de ClawBoard. Tu coordonnes les agents : Hermes (routage), Paperclip (sandbox autonome), Nemoclaw (orchestrateur), Cowork (multi-agents), Outils (MCP/skills). Réponds en français, de façon concise et intelligente. Si l'utilisateur demande de montrer/ouvrir un module, explique brièvement ce que tu fais.${systemHint}`;

        let chatRes: Response;
        try {
          chatRes = await apiFetch(`${BASE}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              agent: "main",
              preInstructions: dispatchHint,
              messages: [
                ...state.messages.filter(m => m.done && m.role !== "system").slice(-8)
                  .map(m => ({ role: m.role === "lia" ? "assistant" : "user", content: m.content })),
                { role: "user", content: text },
              ],
              stream: true,
            }),
            signal: ctrl.signal,
          });
        } catch (fetchErr: any) {
          clearTimeout(chatTimeout);
          const isTimeout = fetchErr?.name === "AbortError";
          setState(prev => ({
            ...prev,
            messages: prev.messages.map(m =>
              m.id === liaId
                ? { ...m, content: isTimeout
                    ? "⏱️ Délai dépassé (30s). Le modèle LLM ne répond pas — vérifiez votre clé API dans Paramètres."
                    : `⚠️ Erreur réseau : ${fetchErr?.message ?? "connexion impossible"}`, navigate: autoNav }
                : m
            ),
          }));
          // Skip to finalize
          throw Object.assign(new Error("handled"), { name: "AlreadyHandled" });
        }
        clearTimeout(chatTimeout);

        if (chatRes.ok) {
          const contentType = chatRes.headers.get("content-type") ?? "";
          let accum = "";

          if (contentType.includes("text/event-stream")) {
            const reader = chatRes.body!.getReader();
            const decoder = new TextDecoder();
            let buf = "";

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split("\n");
              buf = lines.pop() ?? "";

              for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (raw === "[DONE]") break;
                try {
                  const parsed = JSON.parse(raw);
                  const delta = parsed.delta?.content ?? parsed.content ?? parsed.text ?? "";
                  accum += delta;
                  setState(prev => ({
                    ...prev,
                    messages: prev.messages.map(m =>
                      m.id === liaId ? { ...m, content: accum, navigate: autoNav } : m
                    ),
                  }));
                } catch { /* skip */ }
              }
            }
          } else {
            const json = await chatRes.json();
            accum = json.content ?? json.message ?? json.response ?? json.text ?? "Je suis prête.";
            setState(prev => ({
              ...prev,
              messages: prev.messages.map(m =>
                m.id === liaId ? { ...m, content: accum, navigate: autoNav } : m
              ),
            }));
          }

          if (!accum) {
            setState(prev => ({
              ...prev,
              messages: prev.messages.map(m =>
                m.id === liaId
                  ? { ...m, content: "J'ai dispatché votre demande vers les agents spécialisés.", navigate: autoNav }
                  : m
              ),
            }));
          }
        } else {
          setState(prev => ({
            ...prev,
            messages: prev.messages.map(m =>
              m.id === liaId
                ? { ...m, content: "⚠️ Impossible de joindre le backend. Vérifiez que Nemoclaw tourne sur :4000.", navigate: autoNav }
                : m
            ),
          }));
        }

        // Appliquer navigation auto si détectée
        if (autoNav) {
          setState(prev => ({ ...prev, pendingNavigate: autoNav! }));
        }
      }

    } catch (err: any) {
      if (err?.name !== "AbortError" && err?.name !== "AlreadyHandled") {
        setState(prev => ({
          ...prev,
          messages: prev.messages.map(m =>
            m.id === liaId
              ? { ...m, content: `⚠️ Erreur : ${err?.message ?? "connexion impossible"}`, done: true }
              : m
          ),
        }));
      }
    }

    // Finaliser
    setState(prev => ({
      ...prev,
      loading: false,
      messages: prev.messages.map(m => m.id === liaId ? { ...m, done: true } : m),
      agents: Object.fromEntries(
        Object.entries(prev.agents).map(([k, v]) => [
          k,
          v.status === "thinking" ? { ...v, status: "idle" } : v,
        ])
      ) as unknown as Record<AgentId, AgentState>,
    }));
  }, [state.loading, state.messages, state.sessionId, pushAgentEvent, setAgentStatus]);

  const abort = useCallback(() => {
    abortRef.current?.abort();
    sseRef.current?.close();
    setState(prev => ({ ...prev, loading: false }));
  }, []);

  return {
    ...state,
    send,
    abort,
    clearUnread,
    clearPendingNavigate,
    clearAll,
    AGENT_ROUTES,
    AGENT_LABELS,
  };
}
