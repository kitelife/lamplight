#!/usr/bin/env node
// Saves a desktop-webview screenshot to a PNG file.
// Usage: node shot.mjs <targetId> <out.png>
const targetId = process.argv[2];
const out = process.argv[3];
if (!targetId || !out) {
  console.error("usage: node shot.mjs <targetId> <out.png>");
  process.exit(1);
}
const { execFileSync } = await import("node:child_process");
const raw = execFileSync("lunar", [
  "desktop-webview", "take_screenshot", "--targetId", targetId,
], { maxBuffer: 64 << 20, encoding: "utf8" });
const json = JSON.parse(raw);
if (!json.ok) {
  console.error(json);
  process.exit(1);
}
const url = json.data ?? json.screenshot ?? "";
const b64 = url.replace(/^data:image\/\w+;base64,/, "");
const { writeFileSync } = await import("node:fs");
writeFileSync(out, Buffer.from(b64, "base64"));
console.log("saved", out);
