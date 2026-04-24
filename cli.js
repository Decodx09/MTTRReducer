#!/usr/bin/env node
"use strict";

require("dotenv").config();

const readline = require("readline");
const { Command } = require("commander");
const chalk = require("chalk");
const ora   = require("ora");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { queryDocuments, collectionSize } = require("./vectorStore");
const {
  getLiveContext,
  getPodStatuses, getPodEvents,
  getDeployments, getHPAs, getNodes,
} = require("./k8sProvider");

if (!process.env.GEMINI_API_KEY) {
  console.error(chalk.red.bold(
    "\n  ✖  GEMINI_API_KEY is not set.\n" +
    "  Copy .env.example → .env and add your key.\n"
  ));
  process.exit(1);
}

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const gemini = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  .getGenerativeModel({ model: GEMINI_MODEL });

const DEFAULT_NS = process.env.K8S_NAMESPACE || "default";

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const vlen    = (s) => String(s).replace(ANSI_RE, "").length;
const pad     = (s, w) => String(s) + " ".repeat(Math.max(0, w - vlen(s)));
const hr      = (w) => chalk.dim("─".repeat(w));
const trunc   = (s, max) => s.length > max ? s.slice(0, max - 1) + "…" : s;

const spin    = (text) => ora({ text, color: "cyan", discardStdin: false }).start();

function bar(count, total, width = 20) {
  if (total === 0) return chalk.dim("░".repeat(width));
  const f = Math.round((count / total) * width);
  return chalk.green("█".repeat(f)) + chalk.dim("░".repeat(width - f));
}

function phaseColor(phase) {
  switch ((phase || "").toLowerCase()) {
    case "running":   return chalk.green(phase);
    case "pending":   return chalk.yellow(phase);
    case "succeeded": return chalk.blue(phase);
    case "failed":    return chalk.red.bold(phase);
    default:          return chalk.gray(phase || "Unknown");
  }
}

function healthDot(ok) {
  return ok ? chalk.green("●") : chalk.red("●");
}

function sectionHeader(label, color = chalk.cyan.bold) {
  const b = "═".repeat(label.length + 4);
  console.log();
  console.log(color(`  ╔${b}╗`));
  console.log(color(`  ║  ${label}  ║`));
  console.log(color(`  ╚${b}╝`));
  console.log();
}

function banner() {
  const title    = "MTTRReducer";
  const sub      = "read-only mode";
  const inner    = `  ${title}  ·  ${sub}  `;
  const W        = inner.length;
  const rule     = "═".repeat(W);
  console.log();
  console.log("  " + chalk.cyan.bold(`╔${rule}╗`));
  console.log(
    chalk.cyan.bold("  ║  ") +
    chalk.white.bold(title) +
    chalk.dim(`  ·  ${sub}  `) +
    chalk.cyan.bold("║")
  );
  console.log("  " + chalk.cyan.bold(`╚${rule}╝`));
  console.log();
}

function renderPodTable(pods, namespace) {
  const W = [46, 11, 8, 10];
  const tableW = W.reduce((a, b) => a + b + 3, 2);
  console.log(chalk.bold("\n  Pods") + chalk.dim(" — ns: ") + chalk.cyan.bold(namespace));
  console.log(hr(tableW));
  console.log("  " + ["NAME","PHASE","READY","RESTARTS"].map((h,i) => chalk.white.bold(pad(h, W[i]))).join(chalk.dim(" │ ")));
  console.log(hr(tableW));

  for (const pod of pods) {
    const readyCount = pod.containerStatuses.filter((c) => c.ready).length;
    const total      = pod.containerStatuses.length;
    const restarts   = pod.containerStatuses.reduce((s, c) => s + (c.restartCount || 0), 0);
    const warn       = restarts > 9 ? chalk.red(" ⚠⚠") : restarts > 2 ? chalk.yellow(" ⚠") : "";
    console.log(
      "  " + [
        pad(chalk.white(trunc(pod.name, W[0])), W[0]),
        pad(phaseColor(pod.phase), W[1]),
        pad(total ? chalk.dim(`${readyCount}/${total}`) : chalk.dim("—"), W[2]),
        pad((restarts > 2 ? chalk.yellow(restarts) : chalk.dim(restarts)) + warn, W[3]),
      ].join(chalk.dim(" │ "))
    );
  }

  console.log(hr(tableW));
  const running   = pods.filter((p) => p.phase === "Running").length;
  const succeeded = pods.filter((p) => p.phase === "Succeeded").length;
  const unhealthy = pods.filter(
    (p) => p.phase !== "Running" && p.phase !== "Succeeded"
    || p.containerStatuses.some((c) => c.restartCount > 2)
  ).length;
  console.log(
    chalk.dim(`  ${pods.length} pods  ·  `) +
    chalk.green(`${running} running`) +
    (succeeded > 0 ? chalk.dim(`  ·  ${succeeded} completed`) : "") +
    chalk.dim("  ·  ") +
    (unhealthy > 0 ? chalk.yellow(`${unhealthy} unhealthy`) : chalk.green("all healthy"))
  );
  console.log();
}

function renderDeploymentsTable(deployments, namespace) {
  if (deployments.length === 0) {
    console.log(chalk.dim(`\n  No deployments found in namespace: ${namespace}\n`));
    return;
  }

  const W = [38, 9, 7, 11, 14];
  console.log(chalk.bold("\n  Deployments") + chalk.dim(" — ns: ") + chalk.cyan.bold(namespace));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  console.log("  " + ["NAME","DESIRED","READY","AVAILABLE","STRATEGY"].map((h,i) => chalk.white.bold(pad(h, W[i]))).join(chalk.dim(" │ ")));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));

  for (const d of deployments) {
    const degraded = d.ready < d.desired || d.unavailable > 0;
    const readyStr = degraded
      ? chalk.yellow(`${d.ready}/${d.desired}`)
      : chalk.green(`${d.ready}/${d.desired}`);
    console.log(
      "  " + [
        pad(chalk.white(d.name), W[0]),
        pad(chalk.dim(d.desired), W[1]),
        pad(readyStr, W[2]),
        pad(degraded ? chalk.yellow(d.available) : chalk.dim(d.available), W[3]),
        pad(chalk.dim(d.strategy), W[4]),
      ].join(chalk.dim(" │ ")) +
      (degraded ? chalk.yellow("  ⚠") : "")
    );
  }

  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  const degraded = deployments.filter((d) => d.ready < d.desired || d.unavailable > 0).length;
  console.log(
    chalk.dim(`  ${deployments.length} deployments  ·  `) +
    (degraded > 0 ? chalk.yellow(`${degraded} degraded`) : chalk.green("all healthy"))
  );
  console.log();
}

function renderHPATable(hpas, namespace) {
  if (hpas.length === 0) {
    console.log(chalk.dim(`\n  No HPAs found in namespace: ${namespace}\n`));
    return;
  }

  const W = [28, 34, 5, 5, 9, 9];
  console.log(chalk.bold("\n  HorizontalPodAutoscalers") + chalk.dim(" — ns: ") + chalk.cyan.bold(namespace));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  console.log("  " + ["NAME","TARGET","MIN","MAX","CURRENT","DESIRED"].map((h,i) => chalk.white.bold(pad(h, W[i]))).join(chalk.dim(" │ ")));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));

  for (const h of hpas) {
    const atMax     = h.currentReplicas >= h.maxReplicas;
    const mismatch  = h.currentReplicas !== h.desiredReplicas;
    const currentStr = atMax
      ? chalk.yellow(h.currentReplicas)
      : chalk.white(h.currentReplicas);
    const desiredStr = mismatch
      ? chalk.yellow(h.desiredReplicas)
      : chalk.dim(h.desiredReplicas);

    console.log(
      "  " + [
        pad(chalk.white(h.name), W[0]),
        pad(chalk.dim(h.target), W[1]),
        pad(chalk.dim(h.minReplicas), W[2]),
        pad(chalk.dim(h.maxReplicas), W[3]),
        pad(currentStr, W[4]),
        pad(desiredStr, W[5]),
      ].join(chalk.dim(" │ ")) +
      (atMax ? chalk.yellow("  ⚠ at max") : "") +
      (mismatch && !atMax ? chalk.yellow("  ⚠ scaling") : "")
    );

    if (h.currentMetrics.length > 0) {
      const metrics = h.currentMetrics
        .filter((m) => m.name)
        .map((m) => `${m.name}: ${m.current}`)
        .join("  ");
      if (metrics) console.log(chalk.dim(`     ↳ ${metrics}`));
    }
  }

  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  console.log(chalk.dim(`  ${hpas.length} HPA(s)\n`));
}

function renderEventsTable(events, namespace) {
  console.log(chalk.bold("\n  Warning Events") + chalk.dim(" — ns: ") + chalk.cyan.bold(namespace));
  if (events.length === 0) {
    console.log(chalk.dim("  No warning events. Cluster looks clean.\n"));
    return;
  }
  const W = [44, 18, 7];
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  console.log("  " + ["OBJECT","REASON","COUNT"].map((h,i) => chalk.white.bold(pad(h, W[i]))).join(chalk.dim(" │ ")));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  for (const ev of events) {
    console.log(
      "  " + [
        pad(chalk.white(ev.involvedObject), W[0]),
        pad(chalk.yellow(ev.reason), W[1]),
        pad(chalk.dim(ev.count ?? "—"), W[2]),
      ].join(chalk.dim(" │ "))
    );
    if (ev.message) {
      const msg = ev.message.slice(0, 92);
      console.log(chalk.dim(`     ↳ ${msg}${ev.message.length > 92 ? "…" : ""}`));
    }
  }
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  console.log(chalk.dim(`  ${events.length} warning event(s)\n`));
}

function renderNodesTable(nodes) {
  if (nodes.length === 0) {
    console.log(chalk.dim("\n  No nodes found.\n"));
    return;
  }
  const W = [38, 8, 18, 14, 8, 10];
  console.log(chalk.bold("\n  Nodes") + chalk.dim(" — cluster-wide"));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  console.log("  " + ["NAME","READY","INSTANCE TYPE","ZONE","CPU","MEMORY"].map((h,i) => chalk.white.bold(pad(h, W[i]))).join(chalk.dim(" │ ")));
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  for (const n of nodes) {
    console.log(
      "  " + [
        pad(chalk.white(n.name), W[0]),
        pad(healthDot(n.ready) + " " + (n.ready ? chalk.green("Yes") : chalk.red("No")), W[1]),
        pad(chalk.dim(n.instanceType), W[2]),
        pad(chalk.dim(n.zone), W[3]),
        pad(chalk.dim(n.allocatable.cpu), W[4]),
        pad(chalk.dim(n.allocatable.memory), W[5]),
      ].join(chalk.dim(" │ "))
    );
  }
  console.log(hr(W.reduce((a, b) => a + b + 3, 2)));
  const notReady = nodes.filter((n) => !n.ready).length;
  console.log(
    chalk.dim(`  ${nodes.length} nodes  ·  `) +
    (notReady > 0 ? chalk.red(`${notReady} not ready`) : chalk.green("all ready"))
  );
  console.log();
}

function renderStats(pods, events, deployments, hpas, nodes, namespace) {
  const total   = pods.length;
  const byPhase = { Running: 0, Pending: 0, Failed: 0, Other: 0 };
  const highRestarts = [];

  for (const pod of pods) {
    const phase = pod.phase || "Other";
    byPhase[phase] != null ? byPhase[phase]++ : byPhase.Other++;
    const r = pod.containerStatuses.reduce((s, c) => s + (c.restartCount || 0), 0);
    if (r > 2) highRestarts.push({ name: pod.name, restarts: r });
  }
  highRestarts.sort((a, b) => b.restarts - a.restarts);

  console.log(chalk.bold("\n  Cluster Stats") + chalk.dim(" — ns: ") + chalk.cyan.bold(namespace));
  console.log(hr(58));

  console.log(chalk.dim("\n  Pods"));
  for (const [label, count, color] of [
    ["Running", byPhase.Running, chalk.green],
    ["Pending", byPhase.Pending, chalk.yellow],
    ["Failed",  byPhase.Failed,  chalk.red],
    ["Other",   byPhase.Other,   chalk.gray],
  ]) {
    if (count === 0 && label !== "Running") continue;
    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
    console.log(
      "  " + pad(color(label), 10) + "  " +
      bar(count, total) + "  " +
      chalk.white.bold(pad(count, 3)) + chalk.dim(` / ${total}`) +
      "  " + chalk.dim(`(${pct}%)`)
    );
  }

  if (deployments.length > 0) {
    const degraded = deployments.filter((d) => d.ready < d.desired || d.unavailable > 0).length;
    console.log(
      chalk.dim("\n  Deployments: ") + chalk.white.bold(deployments.length) +
      "  ·  " + (degraded > 0 ? chalk.yellow(`${degraded} degraded`) : chalk.green("all healthy"))
    );
  }

  if (hpas.length > 0) {
    console.log(chalk.dim("\n  HPAs:"));
    for (const h of hpas) {
      const atMax = h.currentReplicas >= h.maxReplicas;
      const line =
        `    ${chalk.dim("·")} ${chalk.white(h.name)}` +
        chalk.dim(` → target: ${h.target}`) +
        `  ${chalk.dim("replicas:")} ${atMax ? chalk.yellow(h.currentReplicas) : chalk.white(h.currentReplicas)}` +
        chalk.dim(`/${h.maxReplicas}`) +
        (atMax ? chalk.yellow("  ⚠ at max") : "");
      console.log(line);
    }
  }

  if (nodes.length > 0) {
    const notReady = nodes.filter((n) => !n.ready).length;
    console.log(
      chalk.dim("\n  Nodes: ") + chalk.white.bold(nodes.length) +
      "  ·  " + (notReady > 0 ? chalk.red(`${notReady} not ready`) : chalk.green("all ready"))
    );
  }

  console.log(
    chalk.dim("\n  Warning events: ") +
    (events.length > 0 ? chalk.yellow.bold(events.length) : chalk.green("0"))
  );

  if (highRestarts.length > 0) {
    console.log(chalk.dim("\n  High restart counts (> 2):"));
    for (const { name, restarts } of highRestarts) {
      console.log(`    ${chalk.dim("·")} ${chalk.white(name)}  ${chalk.dim("→")}  ${chalk.yellow.bold(restarts)} restarts`);
    }
  }
  console.log();
}

const EXECUTION_CLAIM_PATTERNS = [
  /\bi (have |'ve )?(executed|applied|ran|run|deleted|restarted|scaled|patched|deployed|updated|rolled\s?back|created)\b/i,
  /\bthe (deployment|pod|service|hpa|configmap|job|daemonset|statefulset) (has been|was|is now) (restarted|deleted|scaled|applied|updated|patched|rolled\s?back)\b/i,
  /\bcommand (has been |was )?(executed|run|applied|completed)\b/i,
  /\bsuccessfully (executed|applied|deleted|scaled|restarted|patched)\b/i,
  /\bi('ll| will) (now )?(execute|apply|delete|restart|scale|patch|run|deploy)\b/i,
  /\brunning the (command|kubectl)\b/i,
  /\bexecuting\b/i,
];

function validateLlmResponse(text) {
  for (const p of EXECUTION_CLAIM_PATTERNS) {
    const m = text.match(p);
    if (m) return { ok: false, match: m[0] };
  }
  return { ok: true };
}

function renderMarkdown(text) {
  const fmt = (s) =>
    s
      .replace(/\*\*(.*?)\*\*/g, (_, t) => chalk.white.bold(t))
      .replace(/`([^`]+)`/g, (_, t) => chalk.cyan(t));

  const paragraphs = text.trim().split(/\n{2,}/);
  for (const para of paragraphs) {
    const lines = para.trim().split("\n");
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      if (/^#{1,3}\s/.test(t)) {
        console.log("\n  " + chalk.white.bold(t.replace(/^#+\s/, "")));
      } else if (/^[-*•]\s/.test(t)) {
        console.log("    " + chalk.dim("›") + "  " + fmt(t.replace(/^[-*•]\s/, "")));
      } else {
        console.log("  " + fmt(t));
      }
    }
    console.log();
  }
}

function formatAnswer(answer) {
  const rootCause   = answer.match(/\*\*Root Cause:\*\*\s*([\s\S]*?)(?=\n\*\*|$)/i)?.[1]?.trim();
  const codeBlock   = answer.match(/```(?:bash|sh|shell)?\s*([\s\S]*?)```/)?.[1]?.trim();
  const explanation = answer.match(/\*\*Explanation:\*\*\s*([\s\S]*?)(?=\n\*\*|$)/i)?.[1]?.trim();

  if (rootCause || codeBlock || explanation) {
    if (rootCause) {
      sectionHeader("ROOT CAUSE", chalk.red.bold);
      console.log("  " + rootCause.replace(/\n/g, "\n  "));
    }
    if (codeBlock) {
      sectionHeader("REMEDIATION COMMAND", chalk.green.bold);
      console.log(chalk.bgBlack.greenBright("  $ " + codeBlock.replace(/\n/g, "\n  $ ")));
    }
    if (explanation) {
      sectionHeader("EXPLANATION", chalk.blue.bold);
      console.log("  " + explanation.replace(/\n/g, "\n  "));
    }
    console.log();
  } else {
    renderMarkdown(answer);
  }
}

function buildPrompt(query, ragChunks, liveCtx) {
  const ragSection = ragChunks.length
    ? ragChunks.join("\n\n---\n\n")
    : "(No matching runbook entries — rely on live state only.)";

  const logsSection = Object.keys(liveCtx.logs).length
    ? Object.entries(liveCtx.logs)
        .map(([pod, log]) => `### ${pod}\n\`\`\`\n${log}\n\`\`\``)
        .join("\n\n")
    : "(No unhealthy pods.)";

  const hpaSection = liveCtx.hpas.length
    ? JSON.stringify(liveCtx.hpas, null, 2)
    : "(No HPAs found in this namespace.)";

  return `\
You are a senior DevOps / SRE engineer expert in Kubernetes and AWS EKS.
You have full visibility into the live cluster state provided below.

⚠️  HARD CONSTRAINT — READ-ONLY ADVISORY MODE:
You CANNOT execute, apply, delete, patch, scale, restart, or modify anything.
Never say "I applied", "I restarted", "I ran", etc. You are an advisor only.

════════════════════════════════════════
 DOCUMENTATION CONTEXT (runbooks — semantic search)
════════════════════════════════════════
${ragSection}

════════════════════════════════════════
 LIVE CLUSTER STATE (namespace: ${liveCtx.namespace} — ${liveCtx.timestamp})
════════════════════════════════════════

## Deployments
\`\`\`json
${JSON.stringify(liveCtx.deployments, null, 2)}
\`\`\`

## HorizontalPodAutoscalers (HPAs)
\`\`\`json
${hpaSection}
\`\`\`

## Nodes (cluster-wide)
\`\`\`json
${JSON.stringify(liveCtx.nodes, null, 2)}
\`\`\`

## Pod Statuses
\`\`\`json
${JSON.stringify(liveCtx.pods, null, 2)}
\`\`\`

## Warning Events
\`\`\`json
${JSON.stringify(liveCtx.warningEvents, null, 2)}
\`\`\`

## Logs from Unhealthy Pods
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
  Answer directly and clearly. Use bullet points or a short table if listing multiple items.
  Refer to specific names, values, and counts from the live state above.

If DIAGNOSTIC (e.g. "why is X failing", "what's wrong", "pods are crashing"):
  Use this exact format:
  **Root Cause:** <1-3 sentences citing specific evidence from the live state>
  **Remediation Command:**
  \`\`\`bash
  <single ready-to-run kubectl command with correct namespace and resource names>
  \`\`\`
  **Explanation:** <2-4 sentences on what the command does and any caveats>`;
}

async function runQuery(query, namespace, topK = 5) {
  const spinner = spin("Querying runbooks…");

  let ragChunks = [];
  try {
    ragChunks = await queryDocuments(query, topK);
    spinner.text = `Fetching live context from ${namespace}…`;
  } catch (err) {
    const msg = err.message || "";
    if (msg.includes("ECONNREFUSED") || msg.includes("fetch failed")) {
      spinner.warn(chalk.yellow("ChromaDB not reachable — run: docker start chromadb"));
    } else if (msg.includes("embed") || msg.includes("404") || msg.includes("API")) {
      spinner.warn(chalk.yellow(`Embedding error — check GEMINI_EMBEDDING_MODEL in .env (current: ${process.env.GEMINI_EMBEDDING_MODEL || "text-embedding-004"})`));
    } else {
      spinner.warn(chalk.yellow(`Runbook context skipped — ${msg.slice(0, 80)}`));
    }
    spinner.start();
  }

  let liveCtx;
  try {
    liveCtx = await getLiveContext(namespace);
    spinner.text = "Asking Gemini…";
  } catch (err) {
    spinner.fail(chalk.red(`K8s error: ${err.message}`));
    return;
  }

  let answer;
  try {
    const result = await gemini.generateContent(buildPrompt(query, ragChunks, liveCtx));
    answer = result.response.text();
  } catch (err) {
    spinner.fail(chalk.red(`Gemini error: ${err.message}`));
    return;
  }

  const guard = validateLlmResponse(answer);
  if (!guard.ok) {
    spinner.fail(chalk.red(`Guardrail triggered — model claimed execution: "${guard.match}"`));
    return;
  }

  spinner.succeed(
    chalk.green("Done") +
    chalk.dim(
      `  ·  ${ragChunks.length} chunks  ·  ` +
      `${liveCtx.pods.length} pods  ·  ` +
      `${liveCtx.hpas.length} HPAs  ·  ` +
      `${liveCtx.deployments.length} deployments`
    )
  );

  formatAnswer(answer);
}

async function cmdPods(namespace) {
  const sp = spin(`pods in ${namespace}…`);
  try { const r = await getPodStatuses(namespace); sp.stop(); renderPodTable(r, namespace); }
  catch (e) { sp.fail(chalk.red(e.message)); }
}

async function cmdDeployments(namespace) {
  const sp = spin(`deployments in ${namespace}…`);
  try { const r = await getDeployments(namespace); sp.stop(); renderDeploymentsTable(r, namespace); }
  catch (e) { sp.fail(chalk.red(e.message)); }
}

async function cmdHPA(namespace) {
  const sp = spin(`HPAs in ${namespace}…`);
  try { const r = await getHPAs(namespace); sp.stop(); renderHPATable(r, namespace); }
  catch (e) { sp.fail(chalk.red(e.message)); }
}

async function cmdEvents(namespace) {
  const sp = spin(`events in ${namespace}…`);
  try { const r = await getPodEvents(namespace); sp.stop(); renderEventsTable(r, namespace); }
  catch (e) { sp.fail(chalk.red(e.message)); }
}

async function cmdNodes() {
  const sp = spin("nodes…");
  try { const r = await getNodes(); sp.stop(); renderNodesTable(r); }
  catch (e) { sp.fail(chalk.red(e.message)); }
}

async function cmdStats(namespace) {
  const sp = spin(`stats for ${namespace}…`);
  try {
    const [pods, events, deps, hpas, nodes] = await Promise.all([
      getPodStatuses(namespace), getPodEvents(namespace),
      getDeployments(namespace), getHPAs(namespace), getNodes(),
    ]);
    sp.stop();
    renderStats(pods, events, deps, hpas, nodes, namespace);
  } catch (e) { sp.fail(chalk.red(e.message)); }
}

function printReplHelp(ns) {
  console.log(chalk.dim("\n  ── Data commands ─────────────────────────────────────────"));
  console.log(chalk.dim("  :pods              ") + "  Pod status table");
  console.log(chalk.dim("  :deployments       ") + "  Deployment table");
  console.log(chalk.dim("  :hpa               ") + "  HorizontalPodAutoscaler table");
  console.log(chalk.dim("  :events            ") + "  Warning events");
  console.log(chalk.dim("  :stats             ") + "  Full health summary");
  console.log(chalk.dim("  :nodes             ") + "  Node table (cluster-wide)");
  console.log(chalk.dim("\n  ── Session commands ───────────────────────────────────────"));
  console.log(chalk.dim("  :ns <name>         ") + `  Switch namespace (current: ${chalk.cyan(ns)})`);
  console.log(chalk.dim("  :help              ") + "  Show this help");
  console.log(chalk.dim("  :quit / Ctrl-C     ") + "  Exit");
  console.log(chalk.dim("\n  ── Ask anything ───────────────────────────────────────────"));
  console.log(chalk.dim("  <any English>      ") + "  Ask the AI (e.g. \"what's my HPA status?\")");
  console.log();
}

async function cmdInteractive(initialNamespace) {
  banner();
  let ns = initialNamespace;
  console.log(
    chalk.dim("  namespace: ") + chalk.cyan.bold(ns) +
    chalk.dim("   model: ") + chalk.dim(GEMINI_MODEL) +
    chalk.dim("   :help for commands\n")
  );

  const rl = readline.createInterface({
    input:       process.stdin,
    output:      process.stdout,
    prompt:      chalk.cyan("  eks› "),
    historySize: 100,
  });

  rl.prompt();

  rl.on("line", async (raw) => {
    const line = raw.trim();
    try {
      if (!line) return;

      if (line === ":quit" || line === ":exit") {
        console.log(chalk.dim("\n  Goodbye.\n"));
        rl.close(); process.exit(0);
      }
      if (line === ":help")        { printReplHelp(ns);       return; }
      if (line === ":pods")        { await cmdPods(ns);        return; }
      if (line === ":deployments") { await cmdDeployments(ns); return; }
      if (line === ":hpa")         { await cmdHPA(ns);         return; }
      if (line === ":events")      { await cmdEvents(ns);      return; }
      if (line === ":stats")       { await cmdStats(ns);       return; }
      if (line === ":nodes")       { await cmdNodes();         return; }

      if (line.startsWith(":ns ")) {
        const next = line.slice(4).trim();
        if (!next) console.log(chalk.red("  Usage: :ns <namespace>\n"));
        else { ns = next; console.log(chalk.cyan(`\n  Namespace → ${chalk.bold(ns)}\n`)); }
        return;
      }

      if (line.startsWith(":")) {
        console.log(chalk.red(`  Unknown: ${line}  (type :help)\n`));
        return;
      }

      await runQuery(line, ns);
    } catch (err) {
      console.error(chalk.red(`\n  Error: ${err.message}\n`));
    } finally {
      rl.prompt();
    }
  });

  rl.on("close", () => process.exit(0));
}

if (process.argv.length <= 2) {
  cmdInteractive(DEFAULT_NS);
} else {
  const program = new Command();
  program
    .name("mttreducer")
    .description("MTTRReducer — AI-powered EKS troubleshooter (read-only)")
    .version("1.0.0");

  program.command("ask [question]", { isDefault: true })
    .description("Ask the AI (default)")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .option("-k, --top-k <n>", "RAG chunks", "5")
    .action(async (question, opts) => {
      if (!question?.trim()) { program.help(); return; }
      banner();
      console.log(chalk.dim("  Query: ") + chalk.white.bold(question) + "\n" + chalk.dim("  ns:    ") + chalk.cyan(opts.namespace) + "\n");
      await runQuery(question.trim(), opts.namespace, parseInt(opts.topK, 10));
    });

  program.command("pods")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .action((o) => cmdPods(o.namespace));

  program.command("deployments")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .action((o) => cmdDeployments(o.namespace));

  program.command("hpa")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .action((o) => cmdHPA(o.namespace));

  program.command("events")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .action((o) => cmdEvents(o.namespace));

  program.command("nodes")
    .action(() => cmdNodes());

  program.command("stats")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .action((o) => cmdStats(o.namespace));

  program.command("interactive").alias("i")
    .option("-n, --namespace <ns>", "namespace", DEFAULT_NS)
    .action((o) => cmdInteractive(o.namespace));

  program.parse(process.argv);
}
