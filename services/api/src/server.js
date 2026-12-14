#!/usr/bin/env node
// AnyJob API entrypoint. Usage: node src/server.js   (env: PORT, HOST, ANYJOB_DATA_DIR, ...)
import { loadConfig, createApp } from "./app.js";

const config = loadConfig();
const app = await createApp(config);
// Fresh boot on ephemeral storage (e.g. Render free spin-down wake): repopulate
// the demo board so first visitors don't land on an empty board. No-op if jobs exist.
try { if (app.seedDemoIfEmpty()) console.log("[anyjob-api] demo board auto-seeded (empty store)"); }
catch (e) { console.error("[anyjob-api] auto-seed failed:", e.message); }
app.startSweeper(1000);
const addr = await app.listen();
console.log(`[anyjob-api] listening on http://${addr.address}:${addr.port} mode=${config.escrowMode} store=${app.store.backend} program=${config.programId} verifier=${config.verifierAddress}`);

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => { console.log(`[anyjob-api] ${sig} — shutting down`); await app.close(); process.exit(0); });
}
