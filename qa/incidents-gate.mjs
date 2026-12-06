// Incident + probe gate (INC-*). Runs both scenario suites via harness.mjs and enforces an
// expected-failures manifest (incidents-known-failures.json) instead of a pass count.
//
// CI is GREEN iff:
//   - every case that FAILS is listed in the manifest  (else: REGRESSION), and
//   - every case listed in the manifest still FAILS     (else: STALE — it was fixed; remove it).
//
// Prints the N/43 scorecard. As P0 closes gaps, delete the fixed id(s) from the manifest in
// the same PR. Usage: node qa/incidents-gate.mjs "node ./dist/bin.js"
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// Default to the local built binary via an ABSOLUTE path — the harness cd's into temp
// project dirs, so a relative "./dist/bin.js" would not resolve. Override with argv[2]
// (e.g. "npx -y @deepwissen/preflight@0.6.3") to run against a published build.
const PF = process.argv[2] || `node ${join(here, "..", "dist", "bin.js")}`;
const manifest = JSON.parse(readFileSync(join(here, "incidents-known-failures.json"), "utf8"));
const expected = new Set(Object.keys(manifest).filter((k) => !k.startsWith("_")));

function runModule(mod) {
  const r = spawnSync("node", [join(here, "harness.mjs"), join(here, mod), PF], {
    encoding: "utf8",
    stdio: ["ignore", "inherit", "inherit"], // stream the per-case PASS/FAIL lines
  });
  if (r.status === 2) process.exit(2); // harness/runtime failure
  const results = JSON.parse(readFileSync(join(here, mod.replace(/\.mjs$/, ".results.json")), "utf8"));
  const ns = mod.replace(/\.mjs$/, "");
  return results.map((x) => ({ key: `${ns}:${x.id}`, pass: x.pass, desc: x.desc }));
}

const all = [...runModule("incidents.mjs"), ...runModule("probes.mjs")];
const caught = all.filter((x) => x.pass).length;

const regressions = all.filter((x) => !x.pass && !expected.has(x.key));
const stale = all.filter((x) => x.pass && expected.has(x.key));

console.log(`\n═══ INC scorecard: ${caught}/${all.length} caught ═══`);
if (regressions.length) {
  console.log(`\n✗ ${regressions.length} REGRESSION(S) — failing but not on the expected-failures list:`);
  for (const r of regressions) console.log(`    ${r.key}  ${r.desc}`);
}
if (stale.length) {
  console.log(`\n✗ ${stale.length} STALE — now PASSING but still listed; remove from incidents-known-failures.json:`);
  for (const r of stale) console.log(`    ${r.key}  ${r.desc}`);
}
if (regressions.length || stale.length) process.exit(1);
console.log("✓ gate: no regressions; expected-failures list is current.");
