#!/usr/bin/env node
// Build a sideloadable .ehpk for YOUR Home Assistant address.
//
// Even Hub only lets a packaged app talk to origins listed in app.json, and wildcards are not
// supported, so the package is tied to one Home Assistant URL (for Nabu Casa: https://<id>.ui.nabu.casa).
//
// Usage: npm run pack -- https://abc123.ui.nabu.casa
//    or: HA_URL=https://abc123.ui.nabu.casa npm run pack
//    or: put VITE_HA_BASE_URL=... in .env.local
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

function readEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const envFiles = { ...readEnvFile(".env"), ...readEnvFile(".env.production"), ...readEnvFile(".env.local"), ...readEnvFile(".env.production.local") };
if (envFiles.VITE_HA_TOKEN || process.env.VITE_HA_TOKEN) {
  console.error(
    "Refusing to pack: VITE_HA_TOKEN is set, and Vite would bake your Home Assistant token into the package.\n" +
      "Remove it from .env.local (enter the token in the app's phone settings instead), then run pack again."
  );
  process.exit(1);
}

const raw = process.argv[2] || process.env.HA_URL || envFiles.VITE_HA_BASE_URL || "";
let url;
try {
  url = new URL(raw);
} catch {
  console.error("Give your Home Assistant URL, e.g. npm run pack -- https://abc123.ui.nabu.casa");
  process.exit(1);
}
if (url.protocol !== "https:") {
  console.error(`Warning: ${url.origin} is not HTTPS. Even Hub only allows plain http for local development.`);
}

const wsOrigin = `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}`;
const manifest = JSON.parse(readFileSync("app.json", "utf8"));
const network = manifest.permissions.find((p) => p.name === "network");
network.whitelist = [url.origin, wsOrigin];
// Written next to app.json (and gitignored) so your personal URL never lands in a commit.
writeFileSync("app.local.json", `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`network whitelist: ${network.whitelist.join(", ")}`);

// On Windows npx and npm are .cmd shims, which Node only starts through a shell.
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
run("npx", ["vite", "build"]);
run("npx", ["evenhub", "pack", "app.local.json", "dist", "--output", "home-assistant.ehpk"]);
console.log("Built home-assistant.ehpk");
