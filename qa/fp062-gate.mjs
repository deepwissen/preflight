// FP-* false-positive controls (fp062.mjs) — the regression guard for the 0.6.2 narrowing.
// Every CLEAN case must stay clean (no overreach) and every real case must still fire. Uses
// the SAME expected-failures manifest as the incident gate (fp062:* keys) for the handful of
// not-yet-implemented detections (C6/C7/E3). CI is GREEN iff no un-listed case fails and no
// listed case passes. Blocking. Usage: node qa/fp062-gate.mjs ["<PF>"]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const PF = process.argv[2] || `node ${join(here, "..", "dist", "bin.js")}`;
const manifest = JSON.parse(readFileSync(join(here, "incidents-known-failures.json"), "utf8"));
const expected = new Set(Object.keys(manifest).filter((k) => k.startsWith("fp062:")));

spawnSync("node", [join(here, "harness.mjs"), join(here, "fp062.mjs"), PF], {
  stdio: ["ignore", "inherit", "inherit"],
});
const results = JSON.parse(readFileSync(join(here, "fp062.results.json"), "utf8")).map((x) => ({
  key: `fp062:${x.id}`,
  pass: x.pass,
  desc: x.desc,
}));
const pass = results.filter((x) => x.pass).length;
const regressions = results.filter((x) => !x.pass && !expected.has(x.key));
const stale = results.filter((x) => x.pass && expected.has(x.key));

console.log(`\n═══ FP-* controls: ${pass}/${results.length} pass ═══`);
if (regressions.length) {
  console.log(`\n✗ ${regressions.length} FP CONTROL FAILURE(S) — a real case stopped firing or a clean case over-fired:`);
  for (const r of regressions) console.log(`    ${r.key}  ${r.desc}`);
}
if (stale.length) {
  console.log(`\n✗ ${stale.length} STALE — now passing; remove from incidents-known-failures.json:`);
  for (const r of stale) console.log(`    ${r.key}  ${r.desc}`);
}
if (regressions.length || stale.length) process.exit(1);
console.log("✓ FP controls: no overreach, real cases still fire, list current.");
