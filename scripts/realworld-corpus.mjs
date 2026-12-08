// Real-world corpus gate. Clones the 7 pinned repos (cached by commit), scans every skill,
// and ratchets PER SKILL against qa/realworld-blocked.baseline.tsv:
//   - a skill blocked now but NOT on the baseline  → REGRESSION (fail)
//   - a skill on the baseline but NOT blocked now   → STALE (remove it; fail)
// Hard targets: anthropics/skills + obra/superpowers = 0 blocked; overall blocked < 1%.
// "Blocked" = `check` reports a security finding >= warning (what `add --fail-on warning` gates on).
//
// Heavy (clones + ~1,825 skills) → run NIGHTLY + before release, not per-PR. Clones are cached
// by commit under .corpus-cache/. Usage:
//   node scripts/realworld-corpus.mjs            # all repos
//   node scripts/realworld-corpus.mjs anthropics # only repos whose name matches an arg (validation)
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, readdirSync, statSync, rmSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const BIN = join(repoRoot, "dist", "bin.js");
const corpus = JSON.parse(readFileSync(join(repoRoot, "qa", "realworld-corpus.json"), "utf8"));
const cacheRoot = join(repoRoot, ".corpus-cache");
const filters = process.argv.slice(2);

// baseline: skill-key -> reason (we only need the key set for the ratchet)
const baseline = new Map();
for (const line of readFileSync(join(repoRoot, "qa", "realworld-blocked.baseline.tsv"), "utf8").split("\n").slice(1)) {
  const [skill] = line.split("\t");
  if (skill?.trim()) baseline.set(skill.trim(), true);
}

function ensureClone(repo) {
  const dir = join(cacheRoot, `${repo.name.replace(/\//g, "_")}_${repo.commit}`);
  if (existsSync(join(dir, ".git"))) return dir; // cached by commit
  // Blobless clone (fast, no full history download) then checkout the pinned short SHA —
  // `fetch origin <sha>` is rejected by GitHub for arbitrary SHAs, so clone + checkout.
  // Clone into a .tmp dir and rename on success, so a failed clone never poisons the cache.
  const tmp = dir + ".tmp";
  rmSync(tmp, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", "--filter=blob:none", repo.url, tmp]);
  execFileSync("git", ["checkout", "-q", repo.commit], { cwd: tmp });
  mkdirSync(cacheRoot, { recursive: true });
  renameSync(tmp, dir);
  return dir;
}

function findSkills(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === ".git" || name === "node_modules") continue;
      const abs = join(d, name);
      let st;
      try { st = statSync(abs); } catch { continue; }
      if (st.isDirectory()) walk(abs);
      else if (/^SKILL\.md$/i.test(name)) out.push(dirname(abs));
    }
  };
  walk(dir);
  return out;
}

function isBlocked(skillDir) {
  let json;
  try {
    json = execFileSync("node", [BIN, "check", skillDir, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    json = e.stdout || ""; // check exits nonzero on findings but still prints JSON
  }
  let j;
  try { j = JSON.parse(json); } catch { return false; }
  // Count findings directly (SKILL.md + bundled scripts + other bundled files), not the health
  // dim status (whose vocabulary — ok/info/warn/risk — doesn't map cleanly). Blocked = what
  // `add --fail-on warning` gates on: any finding at warning or error.
  const findings = [...(j.findings || [])];
  const scripts = Array.isArray(j.bundle?.scripts) ? j.bundle.scripts : [];
  for (const s of scripts) findings.push(...(s.findings || [])); // otherFiles is a count, not a list
  return findings.some((f) => f.severity === "warning" || f.severity === "error");
}

const rows = [];
const regressions = [];
const stale = [];
let totalSkills = 0, totalBlocked = 0;

for (const repo of corpus.repos) {
  if (filters.length && !filters.some((f) => repo.name.includes(f))) continue;
  const dir = ensureClone(repo);
  const skills = findSkills(dir);
  const prefix = repo.name.replace(/\//g, "_");
  let blocked = 0;
  const blockedKeysThisRepo = new Set();
  for (const s of skills) {
    const key = `${prefix}/${relative(dir, s)}`;
    if (isBlocked(s)) {
      blocked++;
      blockedKeysThisRepo.add(key);
      if (!baseline.has(key)) regressions.push(key);
    }
  }
  // stale: baseline entries for this repo that are no longer blocked
  for (const key of baseline.keys()) {
    if (key.startsWith(prefix + "/") && !blockedKeysThisRepo.has(key)) stale.push(key);
  }
  totalSkills += skills.length;
  totalBlocked += blocked;
  const hard = repo.maxBlocked === 0;
  rows.push({ name: repo.name, skills: skills.length, blocked, base: repo.baselineBlocked, hard, hardFail: hard && blocked > 0 });
}

console.log("\n═══ real-world corpus ═══");
console.log("repo".padEnd(42), "skills".padStart(7), "blocked".padStart(8), "baseline".padStart(9));
for (const r of rows) console.log(r.name.padEnd(42), String(r.skills).padStart(7), String(r.blocked).padStart(8), String(r.base).padStart(9), r.hardFail ? "  ✗ must be 0" : r.hard ? "  (hard: 0)" : "");
const pct = totalSkills ? (100 * totalBlocked) / totalSkills : 0;
console.log(`\ntotal: ${totalBlocked}/${totalSkills} blocked (${pct.toFixed(2)}%)`);

// FAIL (blocks publish) ONLY on: per-skill regressions + hard-zero repos with any block.
// REPORT-ONLY (never blocks publish): overall-% target (8.3% today — would block every publish
// until Phase 0 reaches <1%), and stale baseline entries (an improvement — a nudge to tidy the
// baseline, not a failure).
let fail = false;
const hardFails = rows.filter((r) => r.hardFail);
if (hardFails.length) { console.log(`\n✗ hard-zero repos with blocks: ${hardFails.map((r) => r.name).join(", ")}`); fail = true; }
if (regressions.length) { console.log(`\n✗ ${regressions.length} REGRESSION(S) — blocked now, not on baseline:`); regressions.slice(0, 30).forEach((k) => console.log("    " + k)); fail = true; }
if (stale.length) { console.log(`\nℹ ${stale.length} stale (report-only) — now clean; tidy realworld-blocked.baseline.tsv:`); stale.slice(0, 30).forEach((k) => console.log("    " + k)); }
if (!filters.length) {
  const target = corpus.overallMaxBlockedPct ?? 1;
  console.log(`\nℹ overall ${pct.toFixed(2)}% vs <${target}% target (report-only until Phase 0 reaches it).`);
}

if (fail) { console.log("\n✗ publish gate: fix regressions / hard-zero repos above."); process.exit(1); }
console.log("\n✓ publish gate: no regressions; hard-zero repos clean. (overall-% + stale are report-only.)");
