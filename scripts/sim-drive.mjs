#!/usr/bin/env node
// Drive a running Even Hub simulator through its automation API (start it with `npm run sim`).
// Usage:
//   node scripts/sim-drive.mjs shot <name>        save docs/sim/<name>.png (576x288 glasses render)
//   node scripts/sim-drive.mjs input <gesture>    click | double_click | up | down
//   node scripts/sim-drive.mjs console [n]        print the last n app console lines
// Env: EVEN_SIM_BASE (default http://127.0.0.1:9898)
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.EVEN_SIM_BASE ?? "http://127.0.0.1:9898";
const SHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "sim");
const [cmd, arg] = process.argv.slice(2);

async function call(path, init) {
  const res = await fetch(`${BASE}${path}`, init);
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res;
}

if (cmd === "shot") {
  const png = new Uint8Array(await (await call("/api/screenshot/glasses")).arrayBuffer());
  mkdirSync(SHOT_DIR, { recursive: true });
  const path = join(SHOT_DIR, `${arg ?? `shot-${Date.now()}`}.png`);
  writeFileSync(path, png);
  console.log(path);
} else if (cmd === "input") {
  await call("/api/input", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: arg }),
  });
  console.log(`sent ${arg}`);
} else if (cmd === "console") {
  const data = await (await call("/api/console?since_id=0")).json();
  for (const e of (data.entries ?? []).slice(-Number(arg ?? 30))) console.log(`[${e.level ?? "log"}] ${e.message}`);
} else {
  console.error("usage: sim-drive.mjs shot <name> | input <click|double_click|up|down> | console [n]");
  process.exit(2);
}
