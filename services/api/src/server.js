#!/usr/bin/env node
// AnyJob API entrypoint. Usage: node src/server.js   (env: PORT, HOST, ANYJOB_DATA_DIR, ...)
import { loadConfig, createApp } from "./app.js";

const config = loadConfig();
const app = await createApp(config);
app.startSweeper(1000);
const addr = await app.listen();
console.log(`[anyjob-api] listening on http://${addr.address}:${addr.port} mode=${config.escrowMode} store=${app.store.backend} program=${config.programId} verifier=${config.verifierAddress}`);

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => { console.log(`[anyjob-api] ${sig} — shutting down`); await app.close(); process.exit(0); });
}
