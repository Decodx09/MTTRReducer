"use strict";

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { glob } = require("glob");
const yaml = require("js-yaml");
const { addDocuments } = require("./vectorStore");

const DOCS_DIR   = process.env.DOCS_DIR   || "./docs";
const CHUNK_SIZE = parseInt(process.env.CHUNK_SIZE  || "1000", 10);
const OVERLAP    = parseInt(process.env.CHUNK_OVERLAP || "200", 10);
const BATCH_SIZE = 25;

function chunkText(text) {
  const chunks = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + CHUNK_SIZE, text.length);

    if (end < text.length) {
      const boundary = text.lastIndexOf("\n", end);
      if (boundary > start + CHUNK_SIZE * 0.8) {
        end = boundary + 1;
      }
    }

    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) chunks.push(chunk);

    start += CHUNK_SIZE - OVERLAP;
  }

  return chunks;
}

function processFile(filePath) {
  const ext     = path.extname(filePath).toLowerCase();
  const raw     = fs.readFileSync(filePath, "utf-8");
  const relPath = path.relative(process.cwd(), filePath);

  let text;
  if (ext === ".yaml" || ext === ".yml") {
    try {
      const parsed = yaml.load(raw);
      text = `# ${relPath}\n\n${JSON.stringify(parsed, null, 2)}`;
    } catch {
      text = raw;
    }
  } else {
    text = raw;
  }

  return chunkText(text).map((chunk, i) => ({
    text: chunk,
    metadata: {
      source:    path.basename(filePath),
      path:      relPath,
      chunkIndex: i,
      fileType:  ext.replace(".", ""),
    },
  }));
}

async function ingest() {
  const pattern = path.join(DOCS_DIR, "**/*.{yaml,yml,md}");
  const files   = await glob(pattern, { nodir: true });

  if (files.length === 0) {
    console.error(
      `No .yaml/.yml/.md files found under "${DOCS_DIR}".\n` +
      `Create the docs/ directory and add your runbooks, then re-run.`
    );
    process.exit(1);
  }

  console.log(`Found ${files.length} file(s) to ingest from "${DOCS_DIR}"`);

  const allChunks = [];
  for (const file of files) {
    const chunks = processFile(file);
    console.log(`  ${path.relative(process.cwd(), file)} → ${chunks.length} chunk(s)`);
    allChunks.push(...chunks);
  }

  console.log(`\nTotal chunks: ${allChunks.length}  |  Batch size: ${BATCH_SIZE}`);
  console.log("Uploading to ChromaDB...\n");

  const totalBatches = Math.ceil(allChunks.length / BATCH_SIZE);
  for (let i = 0; i < allChunks.length; i += BATCH_SIZE) {
    const batch      = allChunks.slice(i, i + BATCH_SIZE);
    const batchNum   = Math.floor(i / BATCH_SIZE) + 1;
    await addDocuments(batch);
    console.log(`  Batch ${batchNum}/${totalBatches} uploaded`);
  }

  console.log("\nIngestion complete. ChromaDB collection: eks-runbooks");
}

ingest().catch((err) => {
  console.error("Ingestion failed:", err.message);
  process.exit(1);
});
