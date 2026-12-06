import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, basename } from "node:path";
import { toPosix } from "./paths.js";
import { scanSkill, scanInstruction, scanMcpConfig, type Finding } from "./scan.js";
import { scanDangerous } from "./danger.js";
import { scanSettings } from "./hooks.js";

/** One accepted finding: a human decided THIS rule on THIS file at THIS content is OK. */
export interface Acceptance {
  rule: string;
  file: string; // repo-root-relative, POSIX separators
  hash: string; // "sha256:…" of the file's content when it was accepted
  reason: string;
  expires?: string; // optional ISO date (YYYY-MM-DD); after it, the acceptance lapses
  acceptedBy?: string;
  acceptedAt?: string;
}

interface AcceptanceFile {
  version: number;
  accepted: Acceptance[];
}

export const ACCEPT_PATH = ".preflight/accepted.json";

/**
 * Load acceptances from the PROJECT ROOT ONLY — never from staged/cloned/scanned
 * content. This is the invariant that stops a malicious skill from shipping its own
 * `.preflight/accepted.json` to pre-accept its payload: the file governs *your*
 * decisions about what *you* install; it never travels with the thing being vetted.
 */
export function loadAcceptances(projectRoot: string): Acceptance[] {
  const file = join(projectRoot, ".preflight", "accepted.json");
  if (!existsSync(file)) return [];
  let parsed: AcceptanceFile;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as AcceptanceFile;
  } catch {
    return []; // malformed — treat as no acceptances (caller may warn separately)
  }
  if (!parsed || !Array.isArray(parsed.accepted)) return [];
  return parsed.accepted.filter(
    (a) =>
      a &&
      typeof a.rule === "string" &&
      typeof a.file === "string" &&
      typeof a.hash === "string" &&
      typeof a.reason === "string" &&
      a.reason.trim() !== "" // a hand-edited whitespace-only reason is not a reason — drop it
  );
}

/**
 * True if a `.preflight/accepted.json` exists at the project root but isn't valid JSON.
 * loadAcceptances fails closed (returns []) on a corrupt file; callers use this to tell the
 * user *why* their acceptances aren't applying instead of silently ignoring the file.
 */
export function acceptancesCorrupt(projectRoot: string): boolean {
  const file = join(projectRoot, ".preflight", "accepted.json");
  if (!existsSync(file)) return false;
  try {
    JSON.parse(readFileSync(file, "utf8"));
    return false;
  } catch {
    return true;
  }
}

/** "sha256:<hex>" of a file's bytes, or null if it can't be read. */
export function hashFile(absPath: string): string | null {
  try {
    return "sha256:" + createHash("sha256").update(readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

/** Write the acceptance list back to <projectRoot>/.preflight/accepted.json. */
export function saveAcceptances(projectRoot: string, list: Acceptance[]): void {
  const dir = join(projectRoot, ".preflight");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "accepted.json"), JSON.stringify({ version: 1, accepted: list }, null, 2) + "\n");
}

/** The committer's name from git, for the audit trail — best-effort, never fails. */
export function gitUser(): string | undefined {
  try {
    return execFileSync("git", ["config", "user.name"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export type AcceptVerdict =
  | { status: "accepted"; reason: string } // suppress from the gate (shown dimmed)
  | { status: "stale"; reason: string } // file changed since acceptance → fire + re-review note
  | { status: "expired"; reason: string } // past its expiry → fire again
  | null; // no matching acceptance

/**
 * Does an acceptance cover (rule, file)? Only `accepted` suppresses the finding from the
 * gate; `stale`/`expired`/null let it fire. `absPath` is where the file's content is read
 * to hash it (so the acceptance self-invalidates when the file changes). `today` is
 * injectable for testing.
 */
export function checkAcceptance(
  rule: string,
  file: string,
  absPath: string,
  acceptances: Acceptance[],
  today: string = new Date().toISOString().slice(0, 10)
): AcceptVerdict {
  const posix = toPosix(file);
  const a = acceptances.find((x) => x.rule === rule && toPosix(x.file) === posix);
  if (!a) return null;
  if (hashFile(absPath) !== a.hash) return { status: "stale", reason: a.reason };
  // Expiry fails closed: a present-but-unparseable date (e.g. a hand-written
  // `expires: "never"`) is treated as expired, so it can't grant a permanent pass. The
  // accept command rejects malformed dates up front; this guards the file reader the same way.
  if (a.expires !== undefined && a.expires !== "") {
    const wellFormed = /^\d{4}-\d{2}-\d{2}$/.test(a.expires) && !Number.isNaN(Date.parse(a.expires));
    if (!wellFormed || a.expires < today) return { status: "expired", reason: a.reason };
  }
  return { status: "accepted", reason: a.reason };
}

/**
 * The set of rule ids that actually fire on a single project file — used by the `accept`
 * command to refuse an acceptance for a rule that doesn't apply (which would otherwise sit
 * in accepted.json forever, suppressing nothing). Routes the file to the same scanner the
 * gate uses: SKILL.md → scanSkill, CLAUDE.md / .claude/rules → scanInstruction,
 * .mcp.json / .claude.json → scanMcpConfig, anything else (bundled scripts) → scanDangerous.
 */
export function rulesFiringOn(file: string, absPath: string): Set<string> {
  let content: string;
  try {
    content = readFileSync(absPath, "utf8");
  } catch {
    return new Set();
  }
  const posix = toPosix(file);
  const base = basename(posix);
  let findings: Finding[];
  if (/^SKILL\.md$/i.test(base)) findings = scanSkill(posix, content);
  else if (/(^|\/)settings(\.local)?\.json$/i.test(posix))
    findings = scanSettings(absPath); // hook-*/agent-*/settings-* rules (reads the file itself)
  else if (/(^|\/)CLAUDE(\.local)?\.md$/i.test(posix) || /(^|\/)\.claude\/rules\//.test(posix))
    findings = scanInstruction(posix, content);
  else if (/(^|\/)\.mcp\.json$/i.test(posix) || /(^|\/)\.claude\.json$/i.test(posix))
    findings = scanMcpConfig(posix, content);
  else findings = scanDangerous(content, posix, "script");
  return new Set(findings.map((f) => f.rule));
}
