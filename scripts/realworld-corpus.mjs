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
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, realpathSync, rmSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const BIN = join(repoRoot, "dist", "bin.js");
const cacheRoot = join(repoRoot, ".corpus-cache");
const args = process.argv.slice(2);
const updateBaseline = args.includes("--update-baseline"); // regenerate the baseline from this run
// `--manifest <path>` runs a DIFFERENT repo set in VALIDATION mode: report-only (per-repo blocked
// vs the recorded reference), never a publish gate and never ratcheted. Used for the held-out set
// (qa/realworld-validation.json) that must NEVER be tuned against — see its _doc.
const manifestIdx = args.indexOf("--manifest");
const validationMode = manifestIdx >= 0;
const manifestPath = validationMode ? args[manifestIdx + 1] : join(repoRoot, "qa", "realworld-corpus.json");
const corpus = JSON.parse(readFileSync(manifestPath, "utf8"));
const BASELINE = join(repoRoot, "qa", "realworld-blocked.baseline.tsv");
// positional repo-name filters — exclude flags AND the --manifest value
const filters = args.filter((a, idx) => !a.startsWith("--") && idx !== manifestIdx + 1);

// baseline: skill-key -> reason (preserved when regenerating). Not used in validation mode.
const baseline = new Map();
if (!validationMode) {
  for (const line of readFileSync(BASELINE, "utf8").split("\n").slice(1)) {
    if (!line.trim()) continue;
    const [skill, , reason] = line.split("\t");
    if (skill?.trim()) baseline.set(skill.trim(), (reason || "unreviewed").trim() || "unreviewed");
  }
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

// Returns skill folders deduped BY REALPATH: [{ abs, rel }]. Follows symlinks (so mirrored
// skills are reachable) but a realpath visited-set means a symlinked MIRROR folder resolves to
// its canonical target and is counted once — while a REAL folder whose SKILL.md is a symlink
// (a distinct installable skill — the bundle-symlink class) has its own realpath and is kept,
// read through the link. (Symlinked files are NOT skipped.)
export function findSkills(dir) {
  const realRoot = realpathSync(dir);
  const seenDirs = new Set(); // realpaths of walked dirs — loop + mirror-folder guard
  const seenSkills = new Set(); // realpaths of skill folders — dedup
  const out = [];
  const walk = (d) => {
    let real;
    try { real = realpathSync(d); } catch { return; }
    if (seenDirs.has(real)) return; // a mirror symlink dir resolves to an already-walked canonical
    seenDirs.add(real);
    let entries;
    try { entries = readdirSync(d); } catch { return; }
    for (const name of entries) {
      if (name === ".git" || name === "node_modules") continue;
      const abs = join(d, name);
      let st;
      try { st = statSync(abs); } catch { continue; } // statSync follows symlinks (resolve mirrors)
      if (st.isDirectory()) walk(abs);
      else if (/^SKILL\.md$/i.test(name)) {
        let fr;
        try { fr = realpathSync(d); } catch { fr = d; }
        if (!seenSkills.has(fr)) { seenSkills.add(fr); out.push({ abs: fr, rel: relative(realRoot, fr) }); }
      }
    }
  };
  walk(dir);
  return out;
}

// Returns the blocking findings as "rule:severity" strings ([] = not blocked). Blocked = what
// `add --fail-on warning` gates on: any finding at warning/error across SKILL.md + bundled
// scripts (counted directly — the health dim status reports error as "risk", which is lossy).
function scanBlocking(skillDir) {
  let json;
  try {
    json = execFileSync("node", [BIN, "check", skillDir, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    json = e.stdout || ""; // check exits nonzero on findings but still prints JSON
  }
  let j;
  try { j = JSON.parse(json); } catch { return []; }
  const findings = [...(j.findings || [])];
  const scripts = Array.isArray(j.bundle?.scripts) ? j.bundle.scripts : [];
  for (const s of scripts) findings.push(...(s.findings || [])); // otherFiles is a count, not a list
  // Mirror the real `add` gate: a finding blocks only if it's warning/error AND not low-confidence.
  return [
    ...new Set(
      findings
        .filter((f) => (f.severity === "warning" || f.severity === "error") && f.confidence !== "low")
        .map((f) => `${f.rule}:${f.severity}`)
    ),
  ];
}

// VALIDATION mode: a held-out repo set, report-only. Prints per-repo blocked vs the recorded
// `referenceBlocked` and flags DRIFT (a nudge to look, not a gate) — never fails, never ratchets.
function runValidation() {
  console.log(`\n═══ held-out validation set (report-only) — ${manifestPath} ═══`);
  console.log("repo".padEnd(42), "skills".padStart(7), "blocked".padStart(8), "reference".padStart(10), "drift".padStart(7));
  let totalSkills = 0, totalBlocked = 0, totalRef = 0;
  for (const repo of corpus.repos) {
    if (filters.length && !filters.some((f) => repo.name.includes(f))) continue;
    const dir = ensureClone(repo);
    const skills = findSkills(dir);
    let blocked = 0;
    for (const sk of skills) if (scanBlocking(sk.abs).length) blocked++;
    const ref = repo.referenceBlocked ?? 0;
    const drift = blocked - ref;
    totalSkills += skills.length; totalBlocked += blocked; totalRef += ref;
    console.log(repo.name.padEnd(42), String(skills.length).padStart(7), String(blocked).padStart(8), String(ref).padStart(10), (drift > 0 ? `+${drift}` : `${drift}`).padStart(7), drift > 0 ? "  ⚠ more blocked than reference" : "");
  }
  const pct = totalSkills ? (100 * totalBlocked) / totalSkills : 0;
  console.log(`\ntotal: ${totalBlocked}/${totalSkills} blocked (${pct.toFixed(2)}%), reference ${totalRef}`);
  console.log("\nℹ validation is REPORT-ONLY and must never be tuned against — it only detects drift. Exit 0.");
  process.exit(0);
}

function main() {
if (validationMode) return runValidation();
const rows = [];
const regressions = [];
const stale = [];
const generated = []; // {key, findings} for every blocked skill (for --update-baseline)
const scannedPrefixes = [];
let totalSkills = 0, totalBlocked = 0;

for (const repo of corpus.repos) {
  if (filters.length && !filters.some((f) => repo.name.includes(f))) continue;
  const dir = ensureClone(repo);
  const skills = findSkills(dir);
  const prefix = repo.name.replace(/\//g, "_");
  scannedPrefixes.push(prefix + "/");
  let blocked = 0;
  const blockedKeysThisRepo = new Set();
  for (const sk of skills) {
    const key = `${prefix}/${sk.rel}`;
    const hits = scanBlocking(sk.abs);
    if (hits.length) {
      blocked++;
      blockedKeysThisRepo.add(key);
      generated.push({ key, findings: hits.join(",") });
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

if (updateBaseline) {
  // Regenerate the baseline from THIS run. Keep rows for repos not scanned here (safe for a
  // filtered --update-baseline); replace rows for the repos that were scanned. Preserve reasons.
  const kept = readFileSync(BASELINE, "utf8").split("\n").slice(1)
    .filter((l) => l.trim() && !scannedPrefixes.some((p) => l.split("\t")[0].startsWith(p)));
  const fresh = generated.map((g) => `${g.key}\t${g.findings}\t${baseline.get(g.key) || "unreviewed"}`);
  const all = [...kept, ...fresh].sort();
  writeFileSync(BASELINE, "skill\tfindings\treason\n" + all.join("\n") + "\n");
  console.log(`\n✓ baseline regenerated: ${fresh.length} blocked in scanned repo(s), ${kept.length} kept from others → ${all.length} total rows.`);
  process.exit(0);
}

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
}

// Run the gate only when invoked directly; stays importable (findSkills) for tests.
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
