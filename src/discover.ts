import { readdirSync, statSync, lstatSync, existsSync, readFileSync } from "node:fs";
import { relPosix } from "./paths.js";
import { join, resolve, basename, dirname } from "node:path";
import { isSkillScopeFile, extractSkillScope } from "@deepwissen/preflight-core";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  ".preflight-trash",
]);

// Bounds on the tree walk — so `preflight list`/`manifest` run from a huge directory (e.g. your
// home folder `~`, whose `~/Library` alone is hundreds of thousands of files) stops fast instead of
// crawling forever. Real project trees are far under these (node_modules/dist/etc. are skipped).
const MAX_WALK_DEPTH = 24; // deep enough for any real .claude/skills/<name>/references layout
const MAX_WALK_ENTRIES = 50_000; // readdir entries visited before we stop and warn

/** Shared across a run's walks so the total entry budget is enforced once and truncation surfaces. */
export interface WalkBudget {
  visited: number;
  truncated: boolean;
}

/** Walk a project tree and return the paths (relative to `root`) that `keep` accepts. Bounded by
 *  depth + a shared entry budget; sets `budget.truncated` when the bound is hit (partial results). */
function walkFiles(
  root: string,
  skip: Set<string>,
  keep: (rel: string) => boolean,
  budget: WalkBudget = { visited: 0, truncated: false }
): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (budget.truncated) return;
    if (depth > MAX_WALK_DEPTH) {
      budget.truncated = true;
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // unreadable dir — skip
    }
    for (const name of entries) {
      if (++budget.visited > MAX_WALK_ENTRIES) {
        budget.truncated = true;
        return; // bail out of the whole walk — don't crawl a home-folder-sized tree
      }
      const abs = join(dir, name);
      let s;
      try {
        s = lstatSync(abs); // lstat, NOT stat: never follow a symlink. A link to `/`
      } catch {
        continue; // or a self/parent loop would otherwise walk forever (DoS).
      }
      if (s.isSymbolicLink()) continue; // flagged by the bundle scanner; never traversed here
      if (s.isDirectory()) {
        if (!skip.has(name)) walk(abs, depth + 1);
      } else {
        const rel = relPosix(root, abs);
        if (keep(rel)) out.push(rel);
      }
    }
  };
  walk(root, 0);
  return out.sort();
}

const SKILL_MD = /(^|\/)skill\.md$/i;
const COMMAND_OR_AGENT = /(^|\/)\.claude\/(commands|agents)\/.*\.md$/i;

/**
 * Is this file itself a skill/command/agent ROW — a thing the agent loads as a unit?
 * SKILL.md (a skill owns a directory) and single-file .claude/commands|agents/*.md.
 * A helper .md nested under .claude/skills/<name>/ (reference.md, etc.) is NOT a row —
 * it's scanned via the owning skill's bundle (enumerateBundle), so it isn't double-listed
 * and `check <name>` isn't made ambiguous by it. (The engine's isSkillScopeFile matches
 * any .md under .claude/skills for scope extraction; this is the stricter row filter.)
 */
export function isSkillRow(rel: string): boolean {
  return SKILL_MD.test(rel) || COMMAND_OR_AGENT.test(rel);
}

/**
 * Walk a project tree and return the skill/command/agent ROWS the agent carries —
 * SKILL.md anywhere (incl. plugin-bundled / npx-installed) and
 * .claude/{commands,agents}/**.md. Returns paths relative to `root`.
 */
export function findSkillFiles(
  root: string,
  extraSkip: Iterable<string> = [],
  claudeRoot = false,
  budget?: WalkBudget
): string[] {
  // In the user scope the walk root IS ~/.claude, so commands/agents sit at the top
  // (commands/x.md), not under a .claude/ prefix — match those too.
  const match = claudeRoot
    ? (rel: string): boolean => isSkillRow(rel) || /^(commands|agents)\/.+\.md$/i.test(rel)
    : isSkillRow;
  return walkFiles(root, new Set([...SKIP_DIRS, ...extraSkip]), match, budget);
}

// Always-on instruction/context files the agent reads every session, but which grant no tools:
// CLAUDE.md (memory), a .claude/rules/*.md, or the cross-tool agent-instruction files other
// coding agents read — AGENTS.md, GEMINI.md, Cursor's .cursorrules / .cursor/rules/*.mdc, and
// GitHub Copilot's copilot-instructions.md. Keeping these in scope is what lets the destructive-
// directive / injection checks see a wiper prompt planted in a non-Claude instruction file.
const CONTEXT_PATH =
  /(^|\/)(?:CLAUDE(?:\.local)?|AGENTS|GEMINI|copilot-instructions)\.md$|(^|\/)\.cursorrules$|\.mdc$/i;
const RULE_PATH = /(^|\/)\.claude\/rules\/.*\.md$|^rules\/.+\.md$/i; // project .claude/rules, or user-scope top-level rules/

/** Classify an always-on context file: "rule", "context" (CLAUDE.md), or null. */
export function contextKind(path: string): "rule" | "context" | null {
  if (RULE_PATH.test(path)) return "rule";
  if (CONTEXT_PATH.test(path)) return "context";
  return null;
}

/** Walk a project tree for always-on context files (CLAUDE.md, .claude/rules/*.md). */
export function findContextFiles(
  root: string,
  extraSkip: Iterable<string> = [],
  claudeRoot = false,
  budget?: WalkBudget
): string[] {
  return walkFiles(
    root,
    new Set([...SKIP_DIRS, ...extraSkip]),
    (rel) => contextKind(rel) !== null || (claudeRoot && /^rules\/.+\.md$/i.test(rel)),
    budget
  );
}

export interface Resolved {
  absPath: string;
  displayPath: string;
}

function relOrAbs(root: string, abs: string): string {
  const r = relPosix(root, abs);
  return r && !r.startsWith("..") ? r : abs;
}

/**
 * Resolve a `preflight check` argument to a single skill file. Accepts a direct
 * path (to a SKILL.md or a skill directory) or a skill identifier — matched against
 * each skill's declared `name`, its containing directory, or its filename.
 */
export function resolveSkill(
  root: string,
  arg: string,
  extraSkip: Iterable<string> = []
): Resolved | { error: string; candidates?: string[] } {
  // 1. A direct path (relative to cwd) to a skill file or a skill directory.
  const direct = resolve(arg);
  if (existsSync(direct)) {
    const st = statSync(direct);
    if (st.isFile() && isSkillScopeFile(direct)) {
      return { absPath: direct, displayPath: relOrAbs(root, direct) };
    }
    if (st.isDirectory() && existsSync(join(direct, "SKILL.md"))) {
      const sk = join(direct, "SKILL.md");
      return { absPath: sk, displayPath: relOrAbs(root, sk) };
    }
  }

  // 2. An identifier: match declared name / directory / filename.
  const matches: Resolved[] = [];
  for (const rel of findSkillFiles(root, extraSkip)) {
    const abs = join(root, rel);
    const name = extractSkillScope(rel, readFileSync(abs, "utf8")).name;
    const dir = basename(dirname(rel));
    const file = basename(rel).replace(/\.md$/i, "");
    if (name === arg || dir === arg || file === arg) matches.push({ absPath: abs, displayPath: rel });
  }
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return { error: `no skill matching "${arg}" found under ${root}` };
  return {
    error: `"${arg}" is ambiguous — it matches ${matches.length} skills; pass a path instead`,
    candidates: matches.map((m) => m.displayPath),
  };
}
