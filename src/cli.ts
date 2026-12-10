import { parseArgs } from "node:util";
import { resolve, dirname, join, basename, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import {
  buildScopes,
  buildRow,
  exitForReport,
  reportFindings,
  flatFindings,
  failThreshold,
  type FailOn,
  type ManifestReport,
  type SkillRow,
} from "./manifest.js";
import {
  projectScope,
  userScope,
  scopeSkillNames,
  shadowNotices,
  type Scope,
} from "./scopes.js";
import { skillName } from "./collisions.js";
import { toPosix } from "./paths.js";
import { resolveSkill, type Resolved } from "./discover.js";
import {
  renderManifest,
  renderJson,
  renderCheck,
  renderCheckJson,
  renderList,
  renderBlockedFindings,
  renderPickList,
  renderPlugins,
} from "./render.js";
import { renderManifestSarif, renderPluginsSarif } from "./sarif.js";
import { setColorEnabled, redBold, dim, green, yellow, bold } from "./color.js";
import {
  loadAcceptances,
  saveAcceptances,
  hashFile,
  gitUser,
  checkAcceptance,
  acceptancesCorrupt,
  rulesFiringOn,
  ACCEPT_PATH,
  type Acceptance,
} from "./accept.js";
import { discoverPlugins, type PluginInfo } from "./plugins.js";
import {
  stageSource,
  isGitRef,
  planInstall,
  installItem,
  removeSkill,
  parseSelection,
  selectByNames,
  nameCollisions,
  type InstallItem,
} from "./install.js";

const FAIL_ON: readonly string[] = ["error", "warning", "any"];

/** Shadowing + hidden-scope hints for a single-scope view (not --all). */
function crossScopeNotices(
  flags: { global?: unknown; all?: unknown },
  projectRoot: string,
  report: ManifestReport,
  command: string
): string[] {
  if (flags.all) return [];
  const shown = report.rows.map((r) => skillName(r).toLowerCase());
  const other = scopeSkillNames(flags.global ? projectScope(projectRoot) : userScope());
  return shadowNotices({ shown, other, global: Boolean(flags.global), command });
}

/** Scopes to act on, honoring --global / --all and an optional explicit project path. */
function scopesFromFlags(
  flags: { global?: unknown; all?: unknown },
  projectRoot: string
): Scope[] {
  if (flags.all) return [projectScope(projectRoot), userScope()];
  if (flags.global) return [userScope()];
  return [projectScope(projectRoot)];
}

/** The discovery walk is bounded; if it stopped early (a huge root like `~`), say so on stderr so
 *  the user knows results may be partial and how to scope it — rather than silently truncating. */
function warnIfTruncated(report: { truncated?: boolean }, root: string, err: (s: string) => void): void {
  if (!report.truncated) return;
  err(
    `preflight: stopped scanning after too many files under ${root} — results may be incomplete.\n` +
      `  Run inside your project directory, pass a path (e.g. preflight list ./my-project), or use --global for personal skills.\n`
  );
}

/** This package's own version, read from its package.json (dist/cli.js → ../package.json)
 *  so `--version` can never drift from what npm published. */
function selfVersion(): string {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const v = JSON.parse(readFileSync(pkg, "utf8")).version;
    if (typeof v === "string") return v;
  } catch {
    /* fall through */
  }
  return "0.0.0";
}
const VERSION = selfVersion();

/** Read one line from stdin (interactive skill selection). */
function promptLine(question: string): Promise<string> {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => {
      rl.close();
      res(answer);
    });
  });
}

/** Resolve the @deepwissen/preflight-core version actually in use, for --version. */
function engineVersion(): string | null {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i++) {
      const pkg = join(dir, "node_modules", "@deepwissen", "preflight-core", "package.json");
      if (existsSync(pkg)) {
        const v = JSON.parse(readFileSync(pkg, "utf8")).version;
        return typeof v === "string" ? v : null;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

const HELP = `preflight — see and scan the skills your AI agent carries, before you trust them.

A "skill" is a file your Claude Code agent loads and obeys (in .claude/skills/). You
install them from the internet — so preflight lets you SEE what you have, SCAN each
for risks (secrets, prompt-injection, over-broad access), and CHOOSE what to keep.
Everything runs locally — nothing is sent anywhere, and a clean scan never means "safe".

Using npx? Prefix every command below with "npx @deepwissen/preflight" (e.g.
  npx @deepwissen/preflight list).

New here? Try:
  preflight list              What skills do I have?
  preflight check <name>      Is an installed skill safe?  (shows a HEALTH verdict)
  preflight check ./folder    Inspect a skill you downloaded, BEFORE you install it
  preflight add owner/repo    Scan a repo's skills, then pick which to install

Examples:
  preflight list --all                        project AND personal (~/.claude) skills
  preflight check ./downloaded-skill          inspect a skill folder before installing it
  preflight add anthropics/skills --pick 1,3  clone, scan, install just #1 and #3
  preflight manifest --fail-on warning        fail CI if a committed skill is risky
  preflight plugins                           audit your installed plugins too

Commands:
  list [path]        Quick list of your skills (name · scope · check).
  manifest [path]    Full inventory — scope, token cost, and a scan of each.
  check <skill|path>  Drill into one skill — an installed name, or any folder/file
                      path to vet a skill BEFORE installing. Shows scope, cost, findings.
  add <source>       Scan skills from a path or owner/repo, then choose what to install.
  remove <name>      Move an installed skill to .preflight-trash/ (needs --yes).
  accept <rule>@<file>  Record a scoped, reviewed exception for one finding (see below).
  plugins            Audit installed plugins (~/.claude/plugins): where each came from + a scan.

Scope (list / manifest / check / add / remove):
  (default)          this project's skills — ./.claude/skills
  --global           your personal skills — ~/.claude/skills
  --all              both at once (list / manifest), with a WHERE column

Accepting a false positive (instead of --force):
  preflight accept <rule>@<file> --reason "…" [--expires YYYY-MM-DD]
                     Record that THIS finding on THIS file is reviewed-OK. Pins the file's
                     content hash (re-flags if it changes) into .preflight/accepted.json —
                     commit it so the exception is reviewed in a PR. A reason is required.
  preflight accept --list      Show acceptances and which are active / stale / expired.
  preflight accept --prune     Drop stale-hash and expired acceptances.
  Accepted findings are shown dimmed and excluded from --fail-on — never silently hidden.
  Applies to add too: re-adding a skill you already accepted (same content) isn't re-blocked.
  The acceptance file is read ONLY from your project root, never from scanned/cloned content.

Options:
  --json             Machine-readable output
  --sarif            SARIF 2.1.0 → GitHub code scanning annotations
  --fail-on <level>  Exit non-zero on: error (default) | warning | any
  --strict           Also block on low-confidence findings (keyword/entropy guesses).
                     By default these are shown but never block the gate; --strict makes
                     them block, for CI teams that want the stricter posture. Low-confidence
                     findings are warnings, so on check/manifest pair it with
                     --fail-on warning (the default --fail-on error wouldn't gate them anyway).
  --only <names>     (add) install only these skills, comma-separated
  --pick <nums>      (add) install these by number: 1,4,6 / 1-3 / all
  --force            (add) install despite findings
  --overwrite        (add) replace a skill that's already installed
  --dry-run          (add) scan and report, install nothing
  --yes              (remove) actually move the skill to trash
  -v, --version      Print version
  -h, --help         Print this help

Exit codes:
  0  ok — nothing met the threshold (incl. a dry-run / remove-preview that found nothing to gate)
  1  findings met the threshold (list / manifest / check / add gate)
  2  usage error (bad flag, no such path, no/unknown name, or a refusal needing a flag like --overwrite)

For CI, gate the whole project with \`manifest\` (scans everything); \`check\` is for one
named skill and exits 2 without a name:
  preflight manifest --fail-on warning

A scan finds known-bad patterns but never certifies a skill "safe" — a clean result
means nothing was *found*, not that nothing is there.
Docs: https://github.com/deepwissen/preflight`;

function runManifest(argv: string[], out: (s: string) => void, err: (s: string) => void): number {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        sarif: { type: "boolean" },
        global: { type: "boolean" },
        all: { type: "boolean" },
        "fail-on": { type: "string", default: "error" },
        strict: { type: "boolean" }, // also block on low-confidence findings (CI teams who want it)
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }

  const failOn = String(values["fail-on"]);
  if (!FAIL_ON.includes(failOn)) {
    err(`preflight: --fail-on must be one of ${FAIL_ON.join(", ")}\n`);
    return 2;
  }

  const projectRoot = resolve(positionals[0] ?? ".");
  if (!values.global && !existsSync(projectRoot)) {
    err(`preflight: no such path: ${projectRoot}\n`);
    return 2;
  }

  const report = buildScopes(scopesFromFlags(values, projectRoot));
  warnIfTruncated(report, projectRoot, err);
  // Scoped acceptance: read-only from the PROJECT ROOT (never staged/scanned content).
  const accept = { acceptances: loadAcceptances(projectRoot), projectRoot };
  if (acceptancesCorrupt(projectRoot)) {
    err(
      yellow(`⚠ ${ACCEPT_PATH} is not valid JSON — ignoring all acceptances; every finding will fire.\n`)
    );
  }
  if (values.sarif) {
    out(renderManifestSarif(report, accept) + "\n");
  } else if (values.json) {
    out(renderJson(report, accept) + "\n");
  } else {
    out(renderManifest(report, accept) + "\n");
    const nAccepted = reportFindings(report, accept).filter((f) => f.accepted).length;
    if (nAccepted) out(dim(`  ${nAccepted} finding(s) accepted via ${ACCEPT_PATH} (excluded from --fail-on)`) + "\n");
    const notices = crossScopeNotices(values, projectRoot, report, "manifest");
    if (notices.length) out(notices.join("\n") + "\n");
  }
  return exitForReport(report, failOn as FailOn, accept, values.strict === true);
}

function runCheck(argv: string[], out: (s: string) => void, err: (s: string) => void): number {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        sarif: { type: "boolean" },
        global: { type: "boolean" },
        all: { type: "boolean" },
        "fail-on": { type: "string", default: "error" },
        strict: { type: "boolean" }, // also block on low-confidence findings (CI teams who want it)
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }

  const failOn = String(values["fail-on"]);
  if (!FAIL_ON.includes(failOn)) {
    err(`preflight: --fail-on must be one of ${FAIL_ON.join(", ")}\n`);
    return 2;
  }

  const arg = positionals[0];
  if (!arg) {
    err("preflight check: name a skill — preflight check <name|path>\n");
    return 2;
  }

  let resolved: Resolved | null = null;
  let lastErr: { error: string; candidates?: string[] } | null = null;
  for (const s of scopesFromFlags(values, resolve("."))) {
    const r = resolveSkill(s.scanRoot, arg, s.skip);
    if ("error" in r) lastErr = r;
    else {
      resolved = r;
      break;
    }
  }
  if (!resolved) {
    err(`preflight: ${lastErr?.error ?? `no skill matching "${arg}"`}\n`);
    for (const c of lastErr?.candidates ?? []) err(`    - ${c}\n`);
    return 2;
  }

  const row = buildRow(resolved.absPath, resolved.displayPath);
  const report: ManifestReport = {
    root: ".",
    rows: [row],
    contextFiles: [],
    alwaysTotal: row.alwaysTokens,
    onDemandTotal: row.onDemandTokens,
    settingsRisks: [],
  };
  // Scoped acceptance also applies to `check` — read-only from the project root.
  const projectRoot = resolve(".");
  const accept = { acceptances: loadAcceptances(projectRoot), projectRoot };
  out(
    (values.sarif
      ? renderManifestSarif(report, accept)
      : values.json
        ? renderCheckJson(row, accept)
        : renderCheck(row, accept)) + "\n"
  );
  return exitForReport(report, failOn as FailOn, accept, values.strict === true);
}

function runList(argv: string[], out: (s: string) => void, err: (s: string) => void): number {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        global: { type: "boolean" },
        all: { type: "boolean" },
        json: { type: "boolean" },
        sarif: { type: "boolean" },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }
  const projectRoot = resolve(positionals[0] ?? ".");
  if (!values.global && !existsSync(projectRoot)) {
    err(`preflight: no such path: ${projectRoot}\n`);
    return 2;
  }
  const report = buildScopes(scopesFromFlags(values, projectRoot));
  warnIfTruncated(report, projectRoot, err);
  // --json / --sarif are documented as global output formats; honor them on list too
  // (same report as manifest, lighter human view by default).
  if (values.sarif) {
    out(renderManifestSarif(report) + "\n");
    return 0;
  }
  if (values.json) {
    out(renderJson(report) + "\n");
    return 0;
  }
  out(renderList(report) + "\n");
  const notices = crossScopeNotices(values, projectRoot, report, "list");
  if (notices.length) out(notices.join("\n") + "\n");
  return 0;
}

async function runAdd(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void
): Promise<number> {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        force: { type: "boolean" },
        overwrite: { type: "boolean" },
        "dry-run": { type: "boolean" },
        global: { type: "boolean" },
        only: { type: "string" },
        pick: { type: "string" },
        "fail-on": { type: "string", default: "warning" },
        strict: { type: "boolean" }, // also block on low-confidence findings
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }

  const failOn = String(values["fail-on"]);
  if (!FAIL_ON.includes(failOn)) {
    err(`preflight: --fail-on must be one of ${FAIL_ON.join(", ")}\n`);
    return 2;
  }
  if (values.only !== undefined && values.pick !== undefined) {
    err("preflight add: use --only or --pick, not both\n");
    return 2;
  }
  const src = positionals[0];
  if (!src) {
    err("preflight add: name a source — preflight add <path|owner/repo>\n");
    return 2;
  }

  let staging;
  try {
    staging = stageSource(src);
  } catch (e) {
    err(`preflight: could not stage "${src}": ${(e as Error).message.split("\n")[0]}\n`);
    return 2;
  }

  const target = values.global ? userScope() : projectScope();
  // A clean error instead of an EEXIST/ENOTDIR stack trace when .claude/skills exists
  // but is a file (or any non-directory) — install would crash trying to mkdir into it.
  if (existsSync(target.skillsDir) && !statSync(target.skillsDir).isDirectory()) {
    err(`preflight: ${target.skillsDir} exists but is not a directory — remove or move it, then retry\n`);
    return 2;
  }
  try {
    const items = planInstall(staging.dir, target.skillsDir);
    if (items.length === 0) {
      err(`preflight: no skills (SKILL.md) found in "${src}"\n`);
      return 2;
    }

    // --- choose which skills to install (not the whole repo) ---
    let selected: InstallItem[];
    if (values.only !== undefined) {
      const names = String(values.only).split(",").map((s) => s.trim()).filter(Boolean);
      const r = selectByNames(items, names);
      if (r.notFound.length) {
        err(`preflight: not found in "${src}": ${r.notFound.join(", ")}\n`);
        out(renderPickList(items, src) + "\n");
        return 2;
      }
      if (r.ambiguous.length) {
        err(
          `preflight: ambiguous — ${r.ambiguous.join(", ")} match${r.ambiguous.length > 1 ? "" : "es"} more than one skill ` +
            `(same name, different folders — one would shadow the other). Use --pick to choose by number.\n`
        );
        out(renderPickList(items, src) + "\n");
        return 2;
      }
      selected = r.selected;
    } else if (values.pick !== undefined) {
      const r = parseSelection(String(values.pick), items.length);
      if ("error" in r) {
        err(`preflight: ${r.error}\n`);
        return 2;
      }
      selected = r.indices.map((i) => items[i]);
    } else if (items.length === 1) {
      selected = items;
    } else {
      out(renderPickList(items, src) + "\n");
      if (process.stdin.isTTY) {
        const answer = await promptLine("\nInstall which? (e.g. 1,4,6 or 1-3 · all · none): ");
        const r = parseSelection(answer, items.length);
        if ("error" in r) {
          err(`preflight: ${r.error}\n`);
          return 2;
        }
        selected = r.indices.map((i) => items[i]);
      } else {
        out("\nChoose skills to install:  --pick 1,4,6  (or --pick all)  ·  --only <names>\n");
        return 0;
      }
    }

    if (selected.length === 0) {
      out("nothing selected — nothing installed.\n");
      return 0;
    }

    // Refuse to install two skills that share an install folder — the second would
    // silently overwrite the first (a name-shadow vector). Structural, so --force can't override.
    const collisions = nameCollisions(selected);
    if (collisions.length) {
      err(
        `preflight: blocked — ${collisions.join(", ")} name${collisions.length > 1 ? "" : "s"} more than one selected skill; ` +
          `they'd install to the same folder and shadow each other. Install them one at a time.\n`
      );
      return 2;
    }

    // Refuse to install a skill that ships an escaping symlink (a read primitive whose
    // target can change after install) — even with --force. Structural, not a finding gate.
    const linked = selected.filter((s) =>
      s.row.bundle.scripts.some((sc) => sc.findings.some((f) => f.rule === "bundle-symlink"))
    );
    if (linked.length) {
      err(
        `preflight: blocked — ${linked.map((s) => s.name).join(", ")} ship${linked.length > 1 ? "" : "s"} a symlink ` +
          `pointing outside the skill (a read primitive). Refusing even with --force — remove the link.\n`
      );
      return 2;
    }

    // --- gate the chosen skills, then install ---
    // Scoped acceptance applies to `add` too, but matched to where each skill WILL
    // install (destDir, repo-root-relative) and hashed from the STAGED content that
    // gets copied there — so re-adding a skill you already reviewed-and-accepted at the
    // same content isn't re-blocked. The acceptance file is read ONLY from the project
    // root (loadAcceptances below), never from the staged pack: a bundled
    // .preflight/accepted.json can never pre-clear its own payload.
    const projectRoot = resolve(".");
    const acceptances = loadAcceptances(projectRoot);
    const rankOf = (sv: string): number => (sv === "error" ? 3 : sv === "warning" ? 2 : 1);
    const threshold = failThreshold(failOn as FailOn);
    // For one staged skill: resolve a finding's acceptance by install path + staged hash.
    const acceptFor = (item: InstallItem) => (file: string, rule: string) => {
      if (!acceptances.length) return {};
      const within = file === item.row.path ? basename(item.row.path) : file;
      const installedFile = toPosix(relative(projectRoot, join(item.destDir, within)));
      const v = checkAcceptance(rule, installedFile, join(item.srcDir, within), acceptances);
      if (v?.status === "accepted") return { accepted: v.reason };
      if (v?.status === "stale") return { acceptStale: true };
      return {};
    };
    const liveFindings = (item: InstallItem): ReturnType<typeof flatFindings> => {
      const a = acceptFor(item);
      return flatFindings(item.row).filter(({ file, finding }) => !a(file, finding.rule).accepted);
    };
    const strict = values.strict === true;
    const blocks = (finding: { severity: string; confidence?: string }): boolean =>
      rankOf(finding.severity) >= threshold && (strict || finding.confidence !== "low"); // low shown, not blocking
    const gated = selected.some((s) => liveFindings(s).some(({ finding }) => blocks(finding)));
    const bad = selected.filter((s) => liveFindings(s).some(({ finding }) => finding.severity !== "info"));
    const badNames = bad.map((s) => s.name).join(", ");
    // Skills whose findings were fully cleared by an acceptance — reported, not hidden.
    const nAccepted = selected.reduce((n, s) => {
      const a = acceptFor(s);
      return n + flatFindings(s.row).filter(({ file, finding }) => a(file, finding.rule).accepted).length;
    }, 0);
    const acceptNote = nAccepted
      ? dim(`  ${nAccepted} finding(s) accepted via ${ACCEPT_PATH} (excluded from the gate)\n`)
      : "";
    const rowAccept = new Map(selected.map((s) => [s.row, acceptFor(s)] as const));

    // The real on-disk path to inspect, for a LOCAL source (a cloned repo is staged
    // in a temp dir that's gone after this runs, so there's no stable path to point
    // at — the findings inline are the whole answer there). Mirrors stageSource's
    // root choice so `preflight check <path>` is one copy-paste.
    const localRoot = isGitRef(src) ? null : statSync(resolve(src)).isFile() ? dirname(resolve(src)) : resolve(src);
    const inspectPath = new Map(
      bad.map((s) => [
        s.row,
        localRoot ? join(localRoot, relative(join(staging.dir, basename(localRoot)), s.srcDir)) : undefined,
      ] as const)
    );
    const blocked = (): string =>
      renderBlockedFindings(bad.map((s) => s.row), (r) => inspectPath.get(r), (r) => rowAccept.get(r)!);

    // A dry run installs nothing either way — report what WOULD happen, with the
    // findings inline, never "--force to install anyway".
    if (values["dry-run"]) {
      if (gated) {
        out(
          `\ndry run — would be BLOCKED: ${badNames} ha${bad.length > 1 ? "ve" : "s"} findings at/above "${failOn}" (nothing installed):\n` +
            blocked() +
            `\n` +
            acceptNote
        );
      } else {
        out(
          `\ndry run — would install ${selected.length}: ${selected.map((s) => s.name).join(", ")} (nothing installed)\n` +
            acceptNote
        );
      }
      return gated ? 1 : 0;
    }

    if (gated && !values.force) {
      err(
        `\n${redBold(`preflight: blocked — ${badNames} ha${bad.length > 1 ? "ve" : "s"} findings at/above "${failOn}":`)}\n` +
          blocked() +
          acceptNote +
          `\n\n  Inspect before trusting it with preflight check (path above, or <name> once installed). ` +
          `Install anyway (not recommended) with --force.\n`
      );
      return 1;
    }

    const clash = selected.filter((s) => s.exists);
    if (clash.length && !values.overwrite) {
      // A refusal-to-overwrite is a usage error (needs --overwrite), not a
      // findings-threshold hit — exit 2, not 1.
      err(`preflight: already installed: ${clash.map((s) => s.name).join(", ")} (use --overwrite)\n`);
      return 2;
    }
    for (const item of selected) installItem(item, { overwrite: Boolean(values.overwrite) });
    out(
      `\ninstalled ${selected.length} skill(s) into ${target.name} scope (${target.skillsDir}): ${selected
        .map((s) => s.name)
        .join(", ")}\n` + acceptNote
    );
    return 0;
  } finally {
    staging.cleanup();
  }
}

function runRemove(argv: string[], out: (s: string) => void, err: (s: string) => void): number {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { yes: { type: "boolean" }, global: { type: "boolean" } },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }
  const name = positionals[0];
  if (!name) {
    err("preflight remove: name a skill — preflight remove <name>\n");
    return 2;
  }
  const target = values.global ? userScope() : projectScope();
  const res = removeSkill(target.scanRoot, name, { yes: Boolean(values.yes), skip: target.skip });
  if ("error" in res) {
    err(`preflight: ${res.error}\n`);
    return 2;
  }
  if ("wouldRemove" in res) {
    // A successful preview — the command did exactly what a no---yes remove should.
    // That's not a usage error; exit 0 (like a dry run that found nothing to gate).
    out(
      `would remove ${res.wouldRemove} (${res.files} file(s)). Re-run with --yes to move it to .preflight-trash/.\n`
    );
    return 0;
  }
  out(`removed ${res.removed} → .preflight-trash/\n`);
  return 0;
}

/** Live status of a stored acceptance against the file as it is on disk right now. */
function acceptanceStatus(a: Acceptance, projectRoot: string, today: string): "active" | "stale" | "expired" {
  const abs = a.file.startsWith("~/") ? join(homedir(), a.file.slice(2)) : join(projectRoot, a.file);
  if (hashFile(abs) !== a.hash) return "stale";
  if (a.expires && a.expires < today) return "expired";
  return "active";
}

/**
 * `accept` — author/inspect scoped exceptions in <projectRoot>/.preflight/accepted.json.
 *   preflight accept <rule>@<file> --reason "…" [--expires YYYY-MM-DD]
 *   preflight accept --list     show each acceptance + whether it is active / stale / expired
 *   preflight accept --prune    drop stale-hash and expired entries
 * The file is ALWAYS the project root's — never staged/cloned content (the core invariant).
 */
function runAccept(argv: string[], out: (s: string) => void, err: (s: string) => void): number {
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        reason: { type: "string" },
        expires: { type: "string" },
        list: { type: "boolean" },
        prune: { type: "boolean" },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }

  const projectRoot = resolve(".");
  const today = new Date().toISOString().slice(0, 10);
  const list = loadAcceptances(projectRoot);

  if (values.list) {
    if (!list.length) {
      out(`No acceptances recorded in ${ACCEPT_PATH}.\n`);
      return 0;
    }
    out(`Acceptances in ${ACCEPT_PATH}:\n`);
    for (const a of list) {
      const s = acceptanceStatus(a, projectRoot, today);
      const tag =
        s === "active" ? green("● active") : s === "expired" ? yellow("○ expired") : redBold("○ stale");
      const exp = a.expires ? dim(`  expires ${a.expires}`) : "";
      out(`  ${tag}  ${bold(a.rule)} @ ${a.file}${exp}\n`);
      out(`       ${dim(a.reason)}\n`);
    }
    return 0;
  }

  if (values.prune) {
    const kept = list.filter((a) => acceptanceStatus(a, projectRoot, today) === "active");
    const dropped = list.length - kept.length;
    if (dropped === 0) {
      out(`Nothing to prune — all ${list.length} acceptance(s) are active.\n`);
      return 0;
    }
    saveAcceptances(projectRoot, kept);
    out(`Pruned ${dropped} stale/expired acceptance(s); ${kept.length} remain in ${ACCEPT_PATH}.\n`);
    return 0;
  }

  // Write path: preflight accept <rule>@<file> --reason "…" [--expires …]
  const spec = positionals[0];
  const at = spec ? spec.indexOf("@") : -1;
  if (!spec || at <= 0 || at === spec.length - 1) {
    err(`preflight accept: usage — preflight accept <rule>@<file> --reason "<why>" [--expires YYYY-MM-DD]\n`);
    return 2;
  }
  const rule = spec.slice(0, at);
  const file = toPosix(spec.slice(at + 1));
  const reason = typeof values.reason === "string" ? values.reason.trim() : "";
  if (!reason) {
    err(`preflight accept: --reason "<why>" is required — an acceptance must say why it's safe\n`);
    return 2;
  }
  const expires = typeof values.expires === "string" ? values.expires.trim() : "";
  if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(expires)))) {
    err(`preflight accept: --expires must be an ISO date (YYYY-MM-DD)\n`);
    return 2;
  }
  if (expires && expires < today) {
    err(`preflight accept: --expires ${expires} is in the past — an expired acceptance suppresses nothing\n`);
    return 2;
  }
  // Only project files can be accepted. Reject Windows separators, `..` escapes and
  // absolute paths, then (for anything that exists) reject a symlink whose *real* target
  // leaves the project — so an acceptance can't be minted for a file the gate never scans,
  // or for a link out to /etc.
  const abs = resolve(projectRoot, file);
  const rel = relative(projectRoot, abs);
  let outside = file.includes("\\") || rel === "" || rel.split("/").includes("..") || isAbsolute(rel);
  if (!outside && existsSync(abs)) {
    try {
      const realRel = relative(realpathSync(projectRoot), realpathSync(abs));
      outside = realRel.startsWith("..") || isAbsolute(realRel);
    } catch {
      outside = false; // unreadable target → the existence/hash checks below handle it
    }
  }
  if (outside) {
    err(`preflight accept: ${file} is outside the project — only files under the project root can be accepted\n`);
    return 2;
  }
  if (!existsSync(abs)) {
    err(`preflight accept: no such file in this project: ${file}\n`);
    return 2;
  }
  // The rule must actually fire on this file; otherwise the acceptance is dead weight that
  // suppresses nothing and hides the fact that the user accepted the wrong rule.
  if (!rulesFiringOn(file, abs).has(rule)) {
    err(`preflight accept: ${bold(rule)} does not fire on ${file} — nothing to accept (check the rule id)\n`);
    return 2;
  }
  const hash = hashFile(abs);
  if (!hash) {
    err(`preflight accept: can't read ${file} to hash it\n`);
    return 2;
  }
  const entry: Acceptance = {
    rule,
    file,
    hash,
    reason,
    ...(expires ? { expires } : {}),
    ...(gitUser() ? { acceptedBy: gitUser() } : {}),
    acceptedAt: today,
  };
  // Replace any existing acceptance for the same rule+file (re-accepting a changed file).
  const next = list.filter((a) => !(a.rule === rule && toPosix(a.file) === file));
  next.push(entry);
  saveAcceptances(projectRoot, next);
  out(
    `Accepted ${bold(rule)} on ${file} → ${ACCEPT_PATH}.\n` +
      dim(`  Commit ${ACCEPT_PATH} so the exception is reviewed in a PR.\n`)
  );
  return 0;
}

function runPlugins(argv: string[], out: (s: string) => void, err: (s: string) => void): number {
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args: argv,
      allowPositionals: false,
      options: { json: { type: "boolean" }, sarif: { type: "boolean" }, "fail-on": { type: "string", default: "error" } },
    }).values;
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }
  const failOn = String(values["fail-on"]);
  if (!FAIL_ON.includes(failOn)) {
    err(`preflight: --fail-on must be one of ${FAIL_ON.join(", ")}\n`);
    return 2;
  }
  let plugins: PluginInfo[];
  try {
    plugins = discoverPlugins();
  } catch (e) {
    err(`preflight: ${(e as Error).message}\n`);
    return 2;
  }
  out(
    (values.sarif
      ? renderPluginsSarif(plugins)
      : values.json
        ? JSON.stringify({ plugins }, null, 2)
        : renderPlugins(plugins)) + "\n"
  );
  // Exit non-zero when a plugin finding meets the --fail-on threshold.
  const threshold = failThreshold(failOn as FailOn);
  const rank = (p: PluginInfo): number => (p.errorCount ? 3 : p.warnCount ? 2 : p.findings.length ? 1 : 0);
  return plugins.some((p) => rank(p) >= threshold) ? 1 : 0;
}

export async function run(
  argv: string[],
  out: (s: string) => void = (s) => void process.stdout.write(s),
  err: (s: string) => void = (s) => void process.stderr.write(s)
): Promise<number> {
  // Machine output must never carry ANSI codes (SARIF upload, JSON/CI parsers).
  if (argv.includes("--json") || argv.includes("--sarif")) setColorEnabled(false);
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help") {
    out(HELP + "\n");
    return 0;
  }
  if (sub === "-v" || sub === "--version") {
    const engine = engineVersion();
    out(VERSION + (engine ? ` (engine @deepwissen/preflight-core ${engine})` : "") + "\n");
    return 0;
  }
  if (sub === "list") return runList(argv.slice(1), out, err);
  if (sub === "manifest") return runManifest(argv.slice(1), out, err);
  if (sub === "check") return runCheck(argv.slice(1), out, err);
  if (sub === "add") return runAdd(argv.slice(1), out, err);
  if (sub === "remove") return runRemove(argv.slice(1), out, err);
  if (sub === "accept") return runAccept(argv.slice(1), out, err);
  if (sub === "plugins") return runPlugins(argv.slice(1), out, err);
  err(`preflight: unknown command "${sub}" (try: preflight --help)\n`);
  return 2;
}
