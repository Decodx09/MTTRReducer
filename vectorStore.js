"use strict";

require("dotenv").config();

const { ChromaClient } = require("chromadb");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const COLLECTION_NAME  = "eks-runbooks";
const EMBEDDING_MODEL  = process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001";
const CHROMA_URL       = process.env.CHROMA_URL || "http://localhost:8000";

class GeminiEmbeddingFunction {
  constructor(apiKey) {
    const genAI = new GoogleGenerativeAI(apiKey);
    this._model = genAI.getGenerativeModel({ model: EMBEDDING_MODEL });
  }

  async generate(texts) {
    return Promise.all(
      texts.map(async (text) => {
        const result = await this._model.embedContent(text);
        return result.embedding.values;
      })
    );
  }
}

let _collection = null;

async function getCollection() {
  if (_collection) return _collection;

  const client = new ChromaClient({ path: CHROMA_URL });
  const embeddingFn = new GeminiEmbeddingFunction(process.env.GEMINI_API_KEY);

  _collection = await client.getOrCreateCollection({
    name: COLLECTION_NAME,
    embeddingFunction: embeddingFn,
    metadata: { "hnsw:space": "cosine" },
  });

  return _collection;
}

async function addDocuments(documents) {
  const col = await getCollection();
  const ids       = documents.map((_, i) => `doc_${Date.now()}_${i}`);
  const texts     = documents.map((d) => d.text);
  const metadatas = documents.map((d) => d.metadata ?? {});
  await col.add({ ids, documents: texts, metadatas });
  console.log(`[vectorStore] Stored ${documents.length} chunks`);
}

async function queryDocuments(query, nResults = 5) {
  const col = await getCollection();
  const count = await col.count();
  if (count === 0) return [];

  const results = await col.query({ queryTexts: [query], nResults });
  return results.documents[0] ?? [];
}

async function collectionSize() {
  const col = await getCollection();
  return col.count();
}

module.exports = { addDocuments, queryDocuments, collectionSize };
