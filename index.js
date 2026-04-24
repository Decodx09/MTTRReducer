"use strict";

require("dotenv").config();

const express = require("express");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { queryDocuments } = require("./vectorStore");
const { getLiveContext } = require("./k8sProvider");

if (!process.env.GEMINI_API_KEY) {
  console.error("FATAL: GEMINI_API_KEY is not set. Copy .env.example → .env and fill in the key.");
  process.exit(1);
}

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const gemini = genAI.getGenerativeModel({ model: GEMINI_MODEL });

const app = express();
app.use(express.json());

const DEFAULT_NS = process.env.K8S_NAMESPACE || "default";

const EXECUTION_CLAIM_PATTERNS = [
  /\bi (have |'ve )?(executed|applied|ran|run|deleted|restarted|scaled|patched|deployed|updated|rolled\s?back|created)\b/i,
  /\bthe (deployment|pod|service|configmap|secret|job|cronjob|daemonset|statefulset) (has been|was|is now) (restarted|deleted|scaled|applied|updated|patched|rolled\s?back)\b/i,
  /\bcommand (has been |was )?(executed|run|applied|completed)\b/i,
  /\bsuccessfully (executed|applied|deleted|scaled|restarted|patched)\b/i,
  /\bi('ll| will) (now )?(execute|apply|delete|restart|scale|patch|run|deploy)\b/i,
  /\brunning the (command|kubectl)\b/i,
  /\bexecuting\b/i,
];

function validateLlmResponse(text) {
  for (const pattern of EXECUTION_CLAIM_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return {
        ok: false,
        violation: `Response claims execution: matched pattern "${pattern}" near "${match[0]}"`,
      };
    }
  }
  return { ok: true };
}

function buildPrompt(query, ragChunks, liveContext) {
  const ragSection =
    ragChunks.length > 0
      ? ragChunks.join("\n\n---\n\n")
      : "(No matching runbook entries found — rely on cluster state only.)";

  const logsSection =
    Object.keys(liveContext.logs).length > 0
      ? Object.entries(liveContext.logs)
          .map(([pod, log]) => `### ${pod}\n\`\`\`\n${log}\n\`\`\``)
          .join("\n\n")
      : "(No unhealthy pods detected — all pods appear healthy.)";

  const hpaSection = (liveContext.hpas || []).length > 0
    ? JSON.stringify(liveContext.hpas, null, 2)
    : "(No HPAs found in this namespace.)";

  return `\
You are a senior DevOps / SRE engineer expert in Kubernetes and AWS EKS.

⚠️  HARD CONSTRAINT — READ-ONLY ADVISORY MODE:
You CANNOT execute, apply, delete, patch, scale, restart, or modify anything.
Never say "I applied", "I restarted", "I ran", etc. You are an advisor only.

════════════════════════════════════════
 DOCUMENTATION CONTEXT  (runbooks & config files — semantic search)
════════════════════════════════════════
${ragSection}

════════════════════════════════════════
 LIVE CLUSTER STATE  (namespace: ${liveContext.namespace} — ${liveContext.timestamp})
════════════════════════════════════════

## Deployments
\`\`\`json
${JSON.stringify(liveContext.deployments || [], null, 2)}
\`\`\`

## HorizontalPodAutoscalers (HPAs)
\`\`\`json
${hpaSection}
\`\`\`

## Nodes (cluster-wide)
\`\`\`json
${JSON.stringify(liveContext.nodes || [], null, 2)}
\`\`\`

## Pod Statuses
\`\`\`json
${JSON.stringify(liveContext.pods, null, 2)}
\`\`\`

## Warning Events (most recent first, max 20)
\`\`\`json
${JSON.stringify(liveContext.warningEvents, null, 2)}
\`\`\`

## Logs from Unhealthy Pods (tail 60 lines, max 3 pods)
${logsSection}

════════════════════════════════════════
 QUESTION
════════════════════════════════════════
${query}

════════════════════════════════════════
 RESPONSE FORMAT
════════════════════════════════════════
Choose the right format based on the question:

If INFORMATIONAL (e.g. "what is my HPA", "how many pods", "show me X"):
  Answer directly and clearly. Use bullet points or a short list.
  Refer to specific names, values, and counts from the live state above.

If DIAGNOSTIC (e.g. "why is X failing", "what's wrong", "pods are crashing"):
  **Root Cause:** <1-3 sentences citing specific evidence from the live state>
  **Remediation Command:**
  \`\`\`bash
  <single ready-to-run kubectl command — correct namespace and resource names>
  \`\`\`
  **Explanation:** <2-4 sentences on what the command does and any operator caveats>
`;
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok", model: "gemini-1.5-flash" });
});

app.post("/ask", async (req, res) => {
  const { query, namespace, topK = 5 } = req.body;

  if (!query || typeof query !== "string" || query.trim() === "") {
    return res.status(400).json({ error: '`query` is required and must be a non-empty string.' });
  }

  const ns = (namespace || DEFAULT_NS).trim();

  console.log(`\n[/ask] ── query: "${query}" | namespace: ${ns} | topK: ${topK}`);

  try {
    console.log("[/ask] 1/3 querying ChromaDB…");
    const ragChunks = await queryDocuments(query.trim(), topK);
    console.log(`[/ask]     retrieved ${ragChunks.length} chunk(s)`);

    console.log("[/ask] 2/3 fetching live cluster context…");
    const liveContext = await getLiveContext(ns);
    console.log(
      `[/ask]     pods=${liveContext.pods.length}  ` +
      `events=${liveContext.warningEvents.length}  ` +
      `loggedPods=${Object.keys(liveContext.logs).length}`
    );

    console.log("[/ask] 3/3 calling Gemini 1.5 Flash…");
    const prompt = buildPrompt(query.trim(), ragChunks, liveContext);
    const result = await gemini.generateContent(prompt);
    const answer = result.response.text();

    const guardResult = validateLlmResponse(answer);
    if (!guardResult.ok) {
      console.warn("[/ask] GUARDRAIL TRIGGERED:", guardResult.violation);
      return res.status(502).json({
        error: "Guardrail violation: the model response implied it executed a cluster action.",
        detail: guardResult.violation,
        guardrail: { triggered: true, mode: "read-only" },
      });
    }

    console.log("[/ask] ── done\n");

    return res.json({
      query,
      namespace: ns,
      answer,
      guardrail: {
        mode:             "read-only",
        executionBlocked: true,
        disclaimer:       "The remediation command above is a RECOMMENDATION only. " +
                          "No action has been taken on the cluster. " +
                          "Review and run the command manually after verifying it is appropriate.",
      },
      meta: {
        ragChunksUsed:    ragChunks.length,
        podsAnalyzed:     liveContext.pods.length,
        warningEvents:    liveContext.warningEvents.length,
        logsCollected:    Object.keys(liveContext.logs).length,
        capturedAt:       liveContext.timestamp,
      },
    });
  } catch (err) {
    console.error("[/ask] ERROR:", err);
    return res.status(500).json({ error: err.message });
  }
});

const PORT = parseInt(process.env.PORT || "3000", 10);
app.listen(PORT, () => {
  console.log("─────────────────────────────────────────────");
  console.log("  MTTRReducer");
  console.log(`  Listening on http://localhost:${PORT}`);
  console.log(`  Default namespace : ${DEFAULT_NS}`);
  console.log(`  ChromaDB          : ${process.env.CHROMA_URL || "http://localhost:8000"}`);
  console.log("─────────────────────────────────────────────");
  console.log('  POST /ask   { "query": "...", "namespace": "..." }');
  console.log("─────────────────────────────────────────────\n");
});
