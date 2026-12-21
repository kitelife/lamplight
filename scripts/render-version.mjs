/**
 * Guards the Markdown render cache version. A cached page is only reused
 * while both the source hash and RENDER_VERSION match, so changing the
 * rendering pipeline without bumping the version leaves readers on stale
 * HTML. This script hashes the pipeline sources and compares them with the
 * recorded hash and the version in src/markdown-cache.ts.
 *
 *   node scripts/render-version.mjs --check   # fail when stale (CI/build)
 *   node scripts/render-version.mjs --write   # record current hash (after bump)
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Every source that can change the Markdown document rendered or cached.
const PIPELINE_FILES = [
  "src/markdown-cache.ts",
  "src/markdown-doc.ts",
  "src/markdown-callout.ts",
  "src/markdown-emphasis.ts",
  "src/markdown-lists.ts",
  "src/markdown-math.ts",
  "src/mermaid-math.ts",
  "src/mermaid-source.ts",
  "src/sanitize.ts",
  "src/sanitize-rules.ts",
  "src/html-clean.ts",
  "src/math-render.ts",
  "src/svg-embed.ts",
  "src/katex-runtime.ts",
  "src/tex-macros.ts",
  "src/prism-theme.css",
];

const cacheFile = join(root, "src/markdown-cache.ts");
const recordFile = join(root, "scripts/render-version.json");
const versionMatch = /const RENDER_VERSION = "([^"]+)"/.exec(readFileSync(cacheFile, "utf8"));
if (!versionMatch) {
  console.error("render-version: RENDER_VERSION not found in src/markdown-cache.ts");
  process.exit(1);
}
const version = versionMatch[1];

const hash = createHash("sha256");
for (const rel of PIPELINE_FILES) {
  const full = join(root, rel);
  hash.update(rel + "\0");
  hash.update(readFileSync(full));
  hash.update("\0");
}
const digest = hash.digest("hex");

const mode = process.argv[2] ?? "--check";
if (mode === "--write") {
  const previous = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : null;
  if (previous && previous.hash !== digest && previous.version === version) {
    console.error(
      `render-version: pipeline changed but RENDER_VERSION is still "${version}". Bump it in src/markdown-cache.ts first.`,
    );
    process.exit(1);
  }
  writeFileSync(recordFile, JSON.stringify({ version, hash: digest }, null, 2) + "\n");
  console.log(`render-version: recorded version ${version} (${digest.slice(0, 12)})`);
  process.exit(0);
}

if (!existsSync(recordFile)) {
  console.error("render-version: scripts/render-version.json is missing; run with --write after bumping RENDER_VERSION");
  process.exit(1);
}
const record = JSON.parse(readFileSync(recordFile, "utf8"));
if (record.hash !== digest) {
  console.error(
    "render-version: the Markdown rendering pipeline changed. Bump RENDER_VERSION in src/markdown-cache.ts, then run `node scripts/render-version.mjs --write`.",
  );
  process.exit(1);
}
if (record.version !== version) {
  console.error(
    `render-version: RENDER_VERSION is "${version}" but the recorded pipeline version is "${record.version}". Run \`node scripts/render-version.mjs --write\`.`,
  );
  process.exit(1);
}
console.log(`render-version: ok (version ${version})`);
