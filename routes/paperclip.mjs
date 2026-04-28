// ─── Paperclip Routes (Orchestrator: Frontend ↔ Nemoclaw) ──────────────────
// Paperclip est l'agent orchestrateur central qui gère:
// - La synchronisation Frontend ↔ Nemoclaw
// - Le partage d'état via Redis
// - Les événements temps réel (SSE)
// - Les sessions de coworking
// - Les approvals humaines

import { randomBytes } from "crypto";
import { createSessionLogger } from "../src/lib/auditLog.js";
import { retryWithBackoff, categorizeError } from "../src/lib/retry.js";

// Risk assessment: determine if task needs approval
function assessRisk(task) {
  const riskKeywords = ['rm ', 'delete', 'drop', 'truncate', 'exec', 'shell', 'bash', 'chmod'];
  const taskStr = (task || '').toLowerCase();

  if (riskKeywords.some(kw => taskStr.includes(kw))) {
    return 'high';
  }
  if (taskStr.includes('write') || taskStr.includes('file')) {
    return 'medium';
  }
  return 'low';
}

export function register(router, ctx) {
  const {
    pool,
    sseClients,
    AGENTS,
    redisClient,
    cacheGet,
    cacheSet,
    cacheDel,
    runAgenticLoop,
  } = ctx;

  // Pick best available model based on configured API keys
  function pickModel() {
    const apiKeys = ctx.state.apiKeys || {};
    if (apiKeys.anthropic || process.env.ANTHROPIC_API_KEY) return "claude-sonnet-4-6";
    if (apiKeys.nvidia || process.env.NVIDIA_API_KEY) return "meta/llama-3.3-70b-instruct";
    if (apiKeys.openai || process.env.OPENAI_API_KEY) return "gpt-4o-mini";
    if (apiKeys.gemini || process.env.GEMINI_API_KEY) return "gemini-2.0-flash";
    if (apiKeys.openrouter || process.env.OPENROUTER_API_KEY) return "openrouter/meta-llama/llama-3.3-70b-instruct";
    return "claude-sonnet-4-6";
  }

  // ─── Sessions Paperclip ──────────────────────────────────────────────────

  // GET /api/paperclip/sessions — liste toutes les sessions actives
  router.get("/api/paperclip/sessions", async ({ json }) => {
    try {
      const sessionIds = (await cacheGet("paperclip:sessions")) || [];
      const list = [];

      for (const sessionId of sessionIds) {
        const session = await cacheGet(`paperclip:session:${sessionId}`);
        if (session) {
          list.push({
            id: session.id,
            state: session.state,
            frontend_agent: session.frontend_agent,
            backend_agent: session.backend_agent,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            progress: session.progress || 0,
            messages: session.messages || [],
          });
        }
      }
      json(200, list);
    } catch (e) {
      console.error("[Paperclip] GET /sessions error:", e.message);
      json(500, { error: e.message });
    }
  });

  // POST /api/paperclip/sessions — crée une nouvelle session orchestrée
  router.post("/api/paperclip/sessions", ({ json, body }) => {
    body(async (b) => {
      try {
        const sessionId = `paperclip_${randomBytes(8).toString("hex")}`;
        const session = {
          id: sessionId,
          state: "idle", // idle | thinking | executing | waiting | completed
          frontend_agent: b.frontend_agent || "AgentChat",
          backend_agent: b.backend_agent || "nemoclaw-sandbox",
          task: b.task || null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          progress: 0,
          messages: [],
          results: null,
        };

        await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

        // Add to sessions list
        const sessionIds = (await cacheGet("paperclip:sessions")) || [];
        if (!sessionIds.includes(sessionId)) {
          sessionIds.push(sessionId);
          await cacheSet("paperclip:sessions", sessionIds, 3600);
        }

        // Log session creation
        const logger = createSessionLogger(pool, sessionId);
        await logger.sessionCreated({
          frontend_agent: session.frontend_agent,
          backend_agent: session.backend_agent,
          task: session.task,
        });

        json(201, session);
      } catch (e) {
        json(500, { error: e.message });
      }
    });
  });

  // GET /api/paperclip/sessions/:id — détails d'une session
  router.get(
    /^\/api\/paperclip\/sessions\/([a-z0-9_]+)$/,
    async ({ json, params }) => {
      try {
        const sessionId = params[1];
        const session = await cacheGet(`paperclip:session:${sessionId}`);
        if (!session) return json(404, { error: "Session not found" });
        json(200, session);
      } catch (e) {
        json(500, { error: e.message });
      }
    }
  );

  // GET /api/paperclip/sessions/:id/memory — mémoire d'une session
  router.get(
    /^\/api\/paperclip\/sessions\/([a-z0-9_]+)\/memory$/,
    async ({ json, params }) => {
      try {
        const sessionId = params[1];
        const memory = await cacheGet(`memory:session:${sessionId}`);
        if (!memory) return json(200, { sessionId, worklog: [], learnings: [], errors: [] });
        json(200, memory);
      } catch (e) {
        json(500, { error: e.message });
      }
    }
  );

  // POST /api/paperclip/sessions/:id/message — envoyer un message orchestré
  router.post(
    /^\/api\/paperclip\/sessions\/([a-z0-9_]+)\/message$/,
    ({ json, body, params }) => {
      body(async (b) => {
        try {
          const sessionId = params[1];
          const session = await cacheGet(`paperclip:session:${sessionId}`);
          if (!session) return json(404, { error: "Session not found" });

          const logger = createSessionLogger(pool, sessionId);

          // 1. Ajouter le message utilisateur
          const userMessage = {
            id: randomBytes(8).toString("hex"),
            role: "user",
            content: b.content,
            agent: b.agent || session.frontend_agent,
            timestamp: new Date().toISOString(),
          };

          session.messages.push(userMessage);
          const previousState = session.state;
          session.state = "thinking";
          session.updatedAt = new Date().toISOString();
          await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

          // Log message received and state change
          await logger.messageReceived(b.content, b.agent || session.frontend_agent);
          await logger.stateChanged(previousState, "thinking");

          // Log to session memory
          const sessionMemory = await cacheGet(`memory:session:${sessionId}`) || {
            sessionId,
            createdAt: new Date().toISOString(),
            worklog: [],
            learnings: [],
            errors: [],
          };
          sessionMemory.worklog.push({
            timestamp: new Date().toISOString(),
            action: "message_received",
            result: `User: ${b.content.substring(0, 100)}...`,
          });
          await cacheSet(`memory:session:${sessionId}`, sessionMemory, 86400);

          // Broadcast: message + state change
          const msgEvent = `event: message\ndata: ${JSON.stringify(userMessage)}\n\n`;
          const stateEvent = `event: state\ndata: ${JSON.stringify({ sessionId, state: "thinking" })}\n\n`;

          if (sseClients.paperclip) {
            for (const client of sseClients.paperclip) {
              try {
                client.write(msgEvent);
                client.write(stateEvent);
              } catch {
                sseClients.paperclip?.delete(client);
              }
            }
          }

          // 2. Async: real LLM thinking via runAgenticLoop (with graceful fallback)
          (async () => {
            try {
              // Build chat history from session for context
              const llmHistory = session.messages
                .filter(m => m.role === "user" || m.role === "assistant")
                .slice(-10)
                .map(m => ({ role: m.role, content: String(m.content || "") }));

              const paperclipSystem = `Tu es Paperclip, un agent autonome en sandbox Podman pour ClawBoard. Tu analyses chaque demande, planifies les étapes, et tu utilises tes outils (read_file, write_file, exec_command, web_fetch, etc.) pour exécuter la tâche en isolation. Réponds en français, concis. Indique clairement quelles actions tu vas entreprendre.`;

              let assistantContent;
              try {
                const result = await runAgenticLoop(
                  [{ role: "system", content: paperclipSystem }, ...llmHistory],
                  pickModel(),
                  {},
                );
                assistantContent = result?.message || "Tâche en cours d'analyse…";
              } catch (llmErr) {
                assistantContent = `⚠️ Analyse partielle (LLM indisponible : ${llmErr.message}). Préparation de l'exécution via Nemoclaw.`;
              }

              const assistantMessage = {
                id: randomBytes(8).toString("hex"),
                role: "assistant",
                content: assistantContent,
                agent: "paperclip-orchestrator",
                timestamp: new Date().toISOString(),
              };

              session.messages.push(assistantMessage);
              const prevState = session.state;
              session.state = "executing";
              session.progress = 50;
              session.retryCount = 0;
              session.updatedAt = new Date().toISOString();
              await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

              // Log state transition to executing
              await logger.stateChanged(prevState, "executing", 50);

              // Broadcast: assistant message
              const assistantEvent = `event: message\ndata: ${JSON.stringify(assistantMessage)}\n\n`;
              const execStateEvent = `event: state\ndata: ${JSON.stringify({ sessionId, state: "executing", progress: 50 })}\n\n`;

              if (sseClients.paperclip) {
                for (const client of sseClients.paperclip) {
                  try {
                    client.write(assistantEvent);
                    client.write(execStateEvent);
                  } catch {
                    sseClients.paperclip?.delete(client);
                  }
                }
              }

              // Check task risk and request approval if needed
              const taskRisk = assessRisk(b.content);
              let requiresApproval = taskRisk === 'high' || taskRisk === 'medium';
              let approvalId = null;

              if (requiresApproval) {
                // Create approval request
                approvalId = `appr_${randomBytes(8).toString("hex")}`;
                const approval = {
                  id: approvalId,
                  type: "task_execution",
                  status: "pending",
                  payload: {
                    sessionId,
                    task: b.content,
                    risk: taskRisk,
                    timestamp: new Date().toISOString(),
                  },
                };

                await cacheSet(`approval:${approvalId}`, approval, 86400);

                // Update session state to waiting
                session.state = "waiting";
                session.approvalId = approvalId;
                session.updatedAt = new Date().toISOString();
                await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

                // Broadcast approval request
                const approvalMsg = {
                  id: `approval_${Date.now()}`,
                  role: "system",
                  content: `⚠️ ${taskRisk.toUpperCase()}-RISK task requires approval: "${b.content}"`,
                  agent: "paperclip",
                  timestamp: new Date().toISOString(),
                };
                session.messages.push(approvalMsg);

                const approvalEvent = `event: approval\ndata: ${JSON.stringify(approval)}\n\n`;
                const waitStateEvent = `event: state\ndata: ${JSON.stringify({
                  sessionId,
                  state: "waiting",
                  approvalId,
                })}\n\n`;

                if (sseClients.paperclip) {
                  for (const client of sseClients.paperclip) {
                    try {
                      client.write(approvalEvent);
                      client.write(waitStateEvent);
                    } catch {
                      sseClients.paperclip?.delete(client);
                    }
                  }
                }
              }

              // Execute task with retry logic (only if approved or low-risk)
              let executionResult;
              let lastRetryError;
              try {
                // If approval needed, wait for it (poll every 500ms, timeout 24h)
                if (requiresApproval) {
                  let approved = false;
                  let attempts = 0;
                  const maxAttempts = 172800; // 24h at 500ms intervals

                  while (!approved && attempts < maxAttempts) {
                    const approvalStatus = await cacheGet(`approval:${approvalId}:status`);
                    if (approvalStatus === "approved") {
                      approved = true;
                      break;
                    }
                    if (approvalStatus === "rejected") {
                      throw new Error(`Approval rejected for task: ${b.content}`);
                    }
                    await new Promise(r => setTimeout(r, 500));
                    attempts++;
                  }

                  if (!approved) {
                    throw new Error(`Approval timeout for task: ${b.content}`);
                  }

                  // Resume execution
                  session.state = "executing";
                  session.progress = 50;
                  await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

                  const resumeMsg = {
                    id: `resume_${Date.now()}`,
                    role: "system",
                    content: "✅ Approval granted, executing task...",
                    agent: "paperclip",
                    timestamp: new Date().toISOString(),
                  };
                  session.messages.push(resumeMsg);

                  const resumeEvent = `event: message\ndata: ${JSON.stringify(resumeMsg)}\n\n`;
                  const execStateEvent = `event: state\ndata: ${JSON.stringify({
                    sessionId,
                    state: "executing",
                    progress: 50,
                  })}\n\n`;

                  if (sseClients.paperclip) {
                    for (const client of sseClients.paperclip) {
                      try {
                        client.write(resumeEvent);
                        client.write(execStateEvent);
                      } catch {
                        sseClients.paperclip?.delete(client);
                      }
                    }
                  }
                }

                executionResult = await retryWithBackoff(
                  async () => {
                    // Simulate Nemoclaw execution (would call actual API here)
                    await new Promise(r => setTimeout(r, 1000));
                    return { status: "success", output: "Task completed" };
                  },
                  {
                    maxRetries: 3,
                    label: `Paperclip:Execute[${sessionId}]`,
                    onRetry: async ({ attempt, delay }) => {
                      session.retryCount = attempt + 1;
                      session.updatedAt = new Date().toISOString();
                      await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

                      // Broadcast retry event
                      const retryEvent = `event: retry\ndata: ${JSON.stringify({
                        sessionId,
                        attempt: attempt + 1,
                        delay,
                      })}\n\n`;
                      if (sseClients.paperclip) {
                        for (const client of sseClients.paperclip) {
                          try {
                            client.write(retryEvent);
                          } catch {
                            sseClients.paperclip?.delete(client);
                          }
                        }
                      }
                    },
                  }
                );
              } catch (err) {
                lastRetryError = err;
                const { category } = categorizeError(err);
                throw new Error(`Execution failed after retries: ${category} - ${err.message}`);
              }

              const execState = session.state;
              session.state = "completed";
              session.progress = 100;
              session.results = executionResult;
              session.updatedAt = new Date().toISOString();
              await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

              // Log completion
              await logger.stateChanged(execState, "completed", 100);
              await logger.taskCompleted(session.results);

              // Log completion to memory
              const memoryAtCompletion = await cacheGet(`memory:session:${sessionId}`) || {};
              memoryAtCompletion.worklog = (memoryAtCompletion.worklog || []);
              memoryAtCompletion.learnings = (memoryAtCompletion.learnings || []);
              memoryAtCompletion.worklog.push({
                timestamp: new Date().toISOString(),
                action: "task_completed",
                result: JSON.stringify(session.results).substring(0, 200),
              });
              if (session.retryCount > 0) {
                memoryAtCompletion.learnings.push({
                  timestamp: new Date().toISOString(),
                  topic: "Retry Patterns",
                  insight: `Task required ${session.retryCount} retries before success`,
                });
              }
              await cacheSet(`memory:session:${sessionId}`, memoryAtCompletion, 86400);

              const completeStateEvent = `event: state\ndata: ${JSON.stringify({ sessionId, state: "completed", progress: 100 })}\n\n`;
              const resultEvent = `event: result\ndata: ${JSON.stringify(session.results)}\n\n`;

              if (sseClients.paperclip) {
                for (const client of sseClients.paperclip) {
                  try {
                    client.write(completeStateEvent);
                    client.write(resultEvent);
                  } catch {
                    sseClients.paperclip?.delete(client);
                  }
                }
              }
            } catch (err) {
              console.error(`[Paperclip] Error in async flow: ${err.message}`);
              const { category } = categorizeError(err);
              session.state = "error";
              session.errorCategory = category;
              session.updatedAt = new Date().toISOString();
              await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

              // Log error with retry count
              await logger.taskFailed(err, session.retryCount || 0);

              // Log error to memory
              const memoryAtError = await cacheGet(`memory:session:${sessionId}`) || {};
              memoryAtError.errors = (memoryAtError.errors || []);
              memoryAtError.errors.push({
                timestamp: new Date().toISOString(),
                error: err.message,
                context: `Retries: ${session.retryCount || 0}, Category: ${category}`,
              });
              await cacheSet(`memory:session:${sessionId}`, memoryAtError, 86400);

              const errorEvent = `event: error\ndata: ${JSON.stringify({
                sessionId,
                error: err.message,
                category,
                retryCount: session.retryCount || 0,
              })}\n\n`;
              if (sseClients.paperclip) {
                for (const client of sseClients.paperclip) {
                  try {
                    client.write(errorEvent);
                  } catch {
                    sseClients.paperclip?.delete(client);
                  }
                }
              }
            }
          })();

          json(201, { ok: true, message: userMessage, sessionId });
        } catch (e) {
          json(500, { error: e.message });
        }
      });
    }
  );

  // GET /api/paperclip/sessions/:id/stream — SSE stream d'une session
  router.get(
    /^\/api\/paperclip\/sessions\/([a-z0-9_]+)\/stream$/,
    ({ res, params }) => {
      const sessionId = params[1];

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      res.write("\n");

      if (!sseClients.paperclip) sseClients.paperclip = new Set();
      sseClients.paperclip.add(res);
      console.log(`[Paperclip] SSE Client connected for session ${sessionId}. Total clients: ${sseClients.paperclip.size}`);

      // Heartbeat to keep connection alive and detect closed sockets
      const pingInterval = setInterval(() => {
        try {
          res.write("event: ping\ndata: {}\n\n");
        } catch (err) {
          console.warn(`[Paperclip] Failed to send ping to SSE client for ${sessionId}: ${err.message}`);
          clearInterval(pingInterval);
          sseClients.paperclip?.delete(res);
        }
      }, 15000);

      res.on("close", () => {
        clearInterval(pingInterval);
        sseClients.paperclip?.delete(res);
        console.log(`[Paperclip] SSE Client disconnected for session ${sessionId}. Remaining: ${sseClients.paperclip.size}`);
      });
    }
  );

  // POST /api/paperclip/sessions/:id/execute — exécuter une tâche via Nemoclaw
  router.post(
    /^\/api\/paperclip\/sessions\/([a-z0-9_]+)\/execute$/,
    ({ json, body, params }) => {
      body(async (b) => {
        try {
          const sessionId = params[1];
          const session = await cacheGet(`paperclip:session:${sessionId}`);
          if (!session) return json(404, { error: "Session not found" });

          const logger = createSessionLogger(pool, sessionId);
          const prevState = session.state;

          session.state = "executing";
          session.progress = 0;
          session.task = b.task || null;

          await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

          // Log task started
          await logger.taskStarted(b.task || "Execute current task");
          await logger.stateChanged(prevState, "executing", 0);

          // Broadcast state change
          const stateEvent = `event: state\ndata: ${JSON.stringify({
            sessionId,
            state: "executing",
          })}\n\n`;
          if (sseClients.paperclip) {
            for (const client of sseClients.paperclip) {
              try {
                client.write(stateEvent);
              } catch {
                sseClients.paperclip.delete(client);
              }
            }
          }

          json(202, { ok: true, sessionId, state: "executing" });
        } catch (e) {
          json(500, { error: e.message });
        }
      });
    }
  );

  // DELETE /api/paperclip/sessions/:id — terminer une session
  router.delete(
    /^\/api\/paperclip\/sessions\/([a-z0-9_]+)$/,
    async ({ json, params }) => {
      try {
        const sessionId = params[1];
        const logger = createSessionLogger(pool, sessionId);

        // Log session closure
        await logger.sessionClosed("user_request");

        // Consolidate session memory into MEMORY.md
        const sessionMemory = await cacheGet(`memory:session:${sessionId}`);
        if (sessionMemory && (sessionMemory.learnings.length > 0 || sessionMemory.errors.length > 0)) {
          // TODO: Call memory consolidation endpoint
          // This would persist learnings to MEMORY.md for future reference
          console.log(`[Paperclip] Session ${sessionId} has ${sessionMemory.learnings.length} learnings to consolidate`);
        }

        // Remove from sessions list
        const sessionIds = (await cacheGet("paperclip:sessions")) || [];
        const filtered = sessionIds.filter(id => id !== sessionId);
        await cacheSet("paperclip:sessions", filtered, 3600);

        await cacheDel(`paperclip:session:${sessionId}`);
        await cacheDel(`memory:session:${sessionId}`);
        json(200, { ok: true });
      } catch (e) {
        json(500, { error: e.message });
      }
    }
  );

  // ─── Coordination Frontend/Nemoclaw ──────────────────────────────────────

  // GET /api/paperclip/state — état partagé coordonné
  router.get("/api/paperclip/state", async ({ json }) => {
    try {
      const state = {
        sessions: await cacheGet("paperclip:sessions:*"),
        activeAgents: AGENTS || [],
        memoryReady: !!redisClient,
      };
      json(200, state);
    } catch (e) {
      json(500, { error: e.message });
    }
  });

  // POST /api/paperclip/sync — force une synchronisation d'état
  router.post("/api/paperclip/sync", ({ json, body }) => {
    body(async (b) => {
      try {
        const { sessionId, data } = b;
        if (!sessionId) return json(400, { error: "sessionId required" });

        const session = await cacheGet(`paperclip:session:${sessionId}`);
        if (!session) return json(404, { error: "Session not found" });

        // Fusion de l'état
        Object.assign(session, data);
        session.updatedAt = new Date().toISOString();

        await cacheSet(`paperclip:session:${sessionId}`, session, 3600);

        // Broadcast
        const syncEvent = `event: sync\ndata: ${JSON.stringify({
          sessionId,
          data,
        })}\n\n`;
        if (sseClients.paperclip) {
          for (const client of sseClients.paperclip) {
            try {
              client.write(syncEvent);
            } catch {
              sseClients.paperclip.delete(client);
            }
          }
        }

        json(200, { ok: true });
      } catch (e) {
        json(500, { error: e.message });
      }
    });
  });

  // ─── Debugging ───────────────────────────────────────────────────────────

  // GET /api/paperclip/health — vérifier l'état de Paperclip
  router.get("/api/paperclip/health", async ({ json }) => {
    try {
      const health = {
        ok: true,
        redis: !!redisClient,
        agents: AGENTS?.length || 0,
        timestamp: new Date().toISOString(),
      };
      json(200, health);
    } catch (e) {
      json(503, { ok: false, error: e.message });
    }
  });
}
