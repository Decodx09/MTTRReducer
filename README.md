# MTTRReducer

An AI-powered Kubernetes troubleshooting assistant that combines live cluster state with your runbook documentation to give fast, grounded incident guidance — without ever touching the cluster.

## How it works

```
Your question
     │
     ▼
ChromaDB (semantic search over your runbooks)
     +
Live K8s state (pods, deployments, HPAs, nodes, events, logs)
     │
     ▼
Gemini 2.5 Flash (advisory only — read-only guardrail enforced)
     │
     ▼
Root cause + recommended kubectl command
```

1. **Ingest** — your runbooks (`.md` / `.yaml`) are chunked, embedded via Gemini, and stored in ChromaDB.
2. **Query** — on every question, the top-K relevant chunks are retrieved and merged with a live snapshot of your cluster.
3. **Answer** — Gemini produces a diagnosis and a ready-to-run `kubectl` command. A regex guardrail blocks any response that claims to have executed something.

## Interfaces

| Interface | Command | Description |
|-----------|---------|-------------|
| Interactive REPL | `node cli.js` | Conversational shell with live cluster commands |
| HTTP API | `node index.js` | REST server (`POST /ask`) for integration |

---

## Prerequisites

- Node.js 18+
- Docker (for ChromaDB)
- A Kubernetes cluster with a valid kubeconfig (`kubectl` working)
- A Gemini API key — [get one here](https://aistudio.google.com/app/apikey)

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
GEMINI_API_KEY=your_key_here
CHROMA_URL=http://127.0.0.1:8000
K8S_NAMESPACE=default
PORT=3000
DOCS_DIR=./docs
```

### 3. Start ChromaDB

```bash
docker run -d -p 8000:8000 --name chromadb chromadb/chroma
```

### 4. Ingest your runbooks

Drop `.md` or `.yaml` runbook files into `./docs/`, then:

```bash
npm run ingest
```

---

## Usage

### Interactive REPL (recommended)

```bash
node cli.js
```

```
  eks› please check my pods
  eks› why is the payment service crashing?
  eks› what's the HPA status?
  eks› :ns production          # switch namespace
  eks› :pods                   # pod table
  eks› :deployments            # deployment table
  eks› :hpa                    # HPA table
  eks› :events                 # warning events
  eks› :nodes                  # node table
  eks› :stats                  # full health summary
  eks› :help                   # all commands
  eks› :quit
```

### HTTP API

```bash
node index.js
```

```bash
curl -X POST http://localhost:3000/ask \
  -H "Content-Type: application/json" \
  -d '{"query": "why are my pods crash-looping?", "namespace": "production"}'
```

Response shape:

```json
{
  "query": "...",
  "namespace": "production",
  "answer": "**Root Cause:** ...\n**Remediation Command:** ...",
  "guardrail": {
    "mode": "read-only",
    "executionBlocked": true,
    "disclaimer": "..."
  },
  "meta": {
    "ragChunksUsed": 3,
    "podsAnalyzed": 12,
    "warningEvents": 2,
    "logsCollected": 1,
    "capturedAt": "2026-04-24T10:00:00.000Z"
  }
}
```

---

## Switching clusters

```bash
# List available contexts
kubectl config get-contexts

# Switch to local k3d cluster
kubectl config use-context k3d-microservices

# Switch back to EKS
kubectl config use-context arn:aws:eks:us-east-1:<account>:cluster/prod-cluster
```

For EKS, refresh credentials when they expire:

```bash
aws eks update-kubeconfig --region us-east-1 --name prod-cluster
```

---

## Project structure

```
MTTRReduction/
├── cli.js          # Interactive REPL
├── index.js        # Express HTTP API server
├── k8sProvider.js  # Read-only K8s client (pods, deployments, HPAs, nodes, events, logs)
├── vectorStore.js  # ChromaDB client + Gemini embedding function
├── ingest.js       # Runbook chunker and uploader
├── docs/           # Your runbooks (.md, .yaml)
└── .env            # Environment config (git-ignored)
```

---

## Safety

MTTRReducer is **strictly read-only**:

- `k8sProvider.js` wraps every K8s API client in a `Proxy` that blocks all mutating methods at runtime — only `list*` and `read*` calls are permitted.
- A regex guardrail scans every LLM response and rejects it if the model implies it executed a cluster action.
- All remediation commands are **recommendations** — nothing is ever applied automatically.

---

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `GEMINI_API_KEY` | — | **Required.** Gemini API key |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model for answers |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-001` | Gemini model for embeddings |
| `CHROMA_URL` | `http://localhost:8000` | ChromaDB instance URL |
| `K8S_NAMESPACE` | `default` | Default Kubernetes namespace |
| `PORT` | `3000` | HTTP API port |
| `DOCS_DIR` | `./docs` | Directory to ingest runbooks from |
| `CHUNK_SIZE` | `1000` | Characters per runbook chunk |
| `CHUNK_OVERLAP` | `200` | Overlap between chunks |
