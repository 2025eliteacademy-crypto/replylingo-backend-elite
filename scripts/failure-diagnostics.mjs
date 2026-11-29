// Read-only report: WHY translations fail.
//
// The app attaches safe diagnostics to every audio_upload_failed /
// translation_failed event (pipeline.js -> err.diag): stage, detail
// ("timeout" or the fetch error name), http_status, file_size bucket,
// ext, uri_scheme, went_background, elapsed_ms, attempts...
// The admin dashboard only shows error_type totals; this prints the rest.
//
// Run from the backend folder (uses MONGODB_URI from .env, writes nothing):
//   node scripts/failure-diagnostics.mjs 2026-11-19 2026-11-29
//
// Dates are inclusive, in UTC. Defaults to the last 10 days.

import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config();

const [fromArg, toArg] = process.argv.slice(2);
const to = toArg ? new Date(`${toArg}T23:59:59.999Z`) : new Date();
const from = fromArg ? new Date(`${fromArg}T00:00:00Z`) : new Date(to.getTime() - 10 * 864e5);

const FAILED = ["audio_upload_failed", "translation_failed"];

function elapsedBucket(ms) {
  if (typeof ms !== "number") return "unknown";
  if (ms < 2000) return "<2s";
  if (ms < 10000) return "2-10s";
  if (ms < 30000) return "10-30s";
  if (ms < 60000) return "30-60s";
  if (ms < 90000) return "60-90s";
  if (ms < 180000) return "90-180s";
  return ">=180s";
}

function table(title, counts) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`\n== ${title} (${total})`);
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .forEach(([k, v]) => console.log(`  ${String(v).padStart(5)}  ${((v / total) * 100).toFixed(1).padStart(5)}%  ${k}`));
}

function bump(map, key) {
  const k = key === undefined || key === null || key === "" ? "(none)" : String(key);
  map[k] = (map[k] || 0) + 1;
}

await mongoose.connect(process.env.MONGODB_URI);
const events = mongoose.connection.db.collection("events");

const rows = await events
  .find(
    { eventName: { $in: FAILED }, createdAt: { $gte: from, $lte: to } },
    { projection: { eventName: 1, platform: 1, appVersion: 1, params: 1 } }
  )
  .toArray();

console.log(`Failures ${from.toISOString().slice(0, 10)} -> ${to.toISOString().slice(0, 10)}: ${rows.length}`);

const groups = {};
for (const r of rows) {
  const p = r.params || {};
  const type = p.error_type || "unknown";
  const g = (groups[type] ||= {
    event: {}, platform: {}, version: {}, stage: {}, detail: {}, http_status: {},
    file_size: {}, ext: {}, uri_scheme: {}, went_background: {}, app_state: {},
    attempts: {}, elapsed: {}, screen: {}, is_reply: {},
  });
  bump(g.event, r.eventName);
  bump(g.platform, r.platform);
  bump(g.version, r.appVersion);
  bump(g.stage, p.stage);
  bump(g.detail, p.detail);
  bump(g.http_status, p.http_status);
  bump(g.file_size, p.file_size);
  bump(g.ext, p.ext);
  bump(g.uri_scheme, p.uri_scheme);
  bump(g.went_background, p.went_background);
  bump(g.app_state, p.app_state);
  bump(g.attempts, p.attempts);
  bump(g.elapsed, elapsedBucket(p.elapsed_ms));
  bump(g.screen, p.screen);
  bump(g.is_reply, p.is_reply);
}

for (const [type, g] of Object.entries(groups).sort((a, b) => Object.values(b[1].event).reduce((x, y) => x + y, 0) - Object.values(a[1].event).reduce((x, y) => x + y, 0))) {
  console.log(`\n\n################ ${type} ################`);
  for (const [name, counts] of Object.entries(g)) table(`${type} by ${name}`, counts);
}

// Network errors per platform vs all attempts per platform (rate, not count).
const attempts = await events
  .aggregate([
    { $match: { eventName: "translation_started", createdAt: { $gte: from, $lte: to } } },
    { $group: { _id: "$platform", n: { $sum: 1 } } },
  ])
  .toArray();
console.log("\n\n== translation_started by platform");
attempts.forEach((a) => console.log(`  ${a._id}: ${a.n}`));

await mongoose.disconnect();
