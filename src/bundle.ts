import { readdirSync, lstatSync, readlinkSync, readFileSync, existsSync } from "node:fs";
import { join, dirname, extname, resolve, sep } from "node:path";
import { scanCode, scanInstruction, scanMcpConfig, looksMcpConfig, type Finding } from "./scan.js";
import { scanDangerous } from "./danger.js";
import { relPosix } from "./paths.js";

// Executable/script file types a skill may ship alongside its SKILL.md. The agent
// can be told to run these, so they're code the skill carries — worth scanning.
const SCRIPT_LANG: Record<string, string> = {
  ".sh": "shellscript",
  ".bash": "shellscript",
  ".zsh": "shellscript",
  ".py": "python",
  ".rb": "ruby",
  ".pl": "perl",
  ".js": "javascript",
  ".cjs": "javascript",
  ".mjs": "javascript",
  ".ts": "typescript",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".cmd": "bat",
  ".bat": "bat",
};

const MAX_BYTES = 256 * 1024; // don't read very large files into memory
const MAX_FILES = 200; // bound the walk

// Data files that carry no "code" but are the single most likely place a real
// credential ships with a skill: dotenv, private keys/certs, cloud + VCS creds.
// Scanned for secrets even though they aren't scripts.
const SECRET_FILE =
  /(^|\/)\.env(\.[\w.-]+)?$|(^|\/)\.netrc$|(^|\/)\.pgpass$|(^|\/)credentials$|\.(pem|key|pfx|p12|ppk|asc)$|(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)$|(^|\/)hosts\.ya?ml$/i;

export interface BundledScript {
  path: string; // relative to the skill directory
  language: string;
  bytes: number;
  findings: Finding[];
}

export interface Bundle {
  scripts: BundledScript[];
  otherFiles: number; // non-script files that ship with the skill
}

const EMPTY: Bundle = { scripts: [], otherFiles: 0 };

// A symlink target that is a credential store / sensitive path — the real exfil primitive
// (notes.md → ~/.ssh/id_rsa). Matched against the resolved target AND the raw link text (so
// `~/.aws/credentials` is caught before resolution expands `~`). Checked first — a credential
// target is an error wherever it resolves.
const SENSITIVE_SYMLINK_TARGET =
  /(^|[\\/~])\.(ssh|aws|gnupg|kube|docker)([\\/]|$)|(^|[\\/])\.env(\.[\w.-]+)?$|(^|[\\/])\.netrc$|(^|[\\/])\.pgpass$|(^|[\\/])credentials(\.json)?$|\.(pem|key|pfx|p12|ppk|asc)$|(^|[\\/])(id_rsa|id_ed25519|id_ecdsa|id_dsa)$/i;

// Walk up from the skill dir to the repo/project boundary (first ancestor holding `.git` or
// `.claude`). Lets a symlink be judged same-repo (a legit bundle layout — SKILL.md → a shared
// `commands/*.md`) vs. escaping the repo. Falls back to the skill dir when no marker is found,
// so a standalone skill treats its own dir as the boundary.
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".claude"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

// A target is error-tier if it is a credential store OR an ANCESTOR of one. Linking to `/`, `~`,
// `/root`, `/home`, `/Users`, a specific home root, or `/etc` exposes every credential path
// beneath it, so it's just as dangerous as linking to `~/.ssh` directly (plus /etc/passwd,
// /etc/shadow). `resolve()` does not expand `~`/`$HOME`, so the raw link text is checked too.
function isErrorTierTarget(resolved: string, rawTarget: string): boolean {
  if (SENSITIVE_SYMLINK_TARGET.test(resolved) || SENSITIVE_SYMLINK_TARGET.test(rawTarget)) return true;
  const r = resolved.replace(/[\\/]+$/, "") || "/"; // strip trailing slash, but keep root as "/"
  if (r === "/") return true; // filesystem root — contains everything
  if (/^\/etc(\/|$)/i.test(r)) return true; // /etc, /etc/passwd, /etc/shadow — system config
  if (/^\/root(\/|$)/i.test(r)) return true; // root's home tree
  if (/^\/(home|Users)$/i.test(r)) return true; // the parent of all user homes
  if (/^\/(home|Users)\/[^/]+$/i.test(r)) return true; // a specific user's home root
  const raw = rawTarget.trim();
  if (/^(~|\$HOME|\$\{HOME\})[\\/]?$/.test(raw)) return true; // home root via ~ / $HOME (unexpanded)
  return false;
}

// Three-tier symlink severity (fix #6): a credential/sensitive target — or an ancestor of one — is
// an error anywhere; a link that stays inside the repo is informational (common bundle layout);
// anything that escapes the repo or is absolute is a warning.
function symlinkSeverity(
  repoRoot: string,
  resolved: string,
  rawTarget: string
): { severity: Finding["severity"]; note: string } {
  if (isErrorTierTarget(resolved, rawTarget))
    return { severity: "error", note: " — points at a credential path or a directory that contains one (possible exfiltration)" };
  const withinRepo = resolved === repoRoot || resolved.startsWith(repoRoot + sep);
  if (withinRepo) return { severity: "info", note: " (resolves inside the repo)" };
  return { severity: "warning", note: " — points outside the repo" };
}

/**
 * Enumerate the files a skill actually ships — ground truth, vs. the content-only
 * `referencedScripts` heuristic (which only parses what the SKILL.md *mentions*).
 * Only applies to SKILL.md-based skills (which own a directory); single-file
 * commands/agents have no bundle. Each script found is scanned for secrets/traps.
 */
export function enumerateBundle(skillAbsPath: string): Bundle {
  if (!/(^|[\\/])skill\.md$/i.test(skillAbsPath)) return EMPTY;
  const root = dirname(skillAbsPath);
  const repoRoot = findRepoRoot(root);
  const scripts: BundledScript[] = [];
  let otherFiles = 0;
  let count = 0;

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (count >= MAX_FILES) return;
      const abs = join(dir, name);
      let s;
      try {
        s = lstatSync(abs); // lstat: detect symlinks instead of following them
      } catch {
        continue;
      }
      // A bundled symlink — a skill shouldn't ship one. If it escapes the skill dir it's
      // a read primitive (e.g. notes.md → ~/.aws/credentials). Flag; never follow it.
      if (s.isSymbolicLink()) {
        count++;
        const rel = relPosix(root, abs);
        let target = "";
        try {
          target = readlinkSync(abs);
        } catch {
          /* unreadable link */
        }
        const resolved = resolve(dir, target);
        const { severity, note } = symlinkSeverity(repoRoot, resolved, target);
        scripts.push({
          path: rel,
          language: "symlink",
          bytes: 0,
          findings: [
            {
              severity,
              rule: "bundle-symlink",
              message: `symlink → ${target || "?"}${note}`,
              suggestion:
                severity === "info"
                  ? "a same-repo symlink (e.g. a shared commands/agents file) — review, but usually a bundle-layout choice"
                  : "a skill shouldn't ship a symlink that leaves the repo — don't install it, or remove the link",
            },
          ],
        });
        continue;
      }
      if (s.isDirectory()) {
        if (name !== "node_modules" && name !== ".git") walk(abs);
        continue;
      }
      if (abs === skillAbsPath) continue; // the SKILL.md prose is scanned elsewhere
      count++;
      const ext = extname(name).toLowerCase();
      let lang = SCRIPT_LANG[ext];
      const rel = relPosix(root, abs);

      // Promote extension-less executables (shebang on line 1) and Makefiles to
      // "script" so their dangerous commands get scanned too (curl|sh in a `run`
      // file or a Makefile target).
      if (!lang && s.size > 0 && s.size <= MAX_BYTES) {
        if (/^(GNUmakefile|[Mm]akefile)$/.test(name)) lang = "makefile";
        else if (!ext) {
          try {
            if (/^#!/.test(readFileSync(abs, "utf8").slice(0, 64))) lang = "shellscript";
          } catch {
            /* unreadable — fall through */
          }
        }
      }

      // 1. A bundled script — the agent can be told to run it. Scan as code
      //    (secrets + traps) AND for dangerous commands (curl|sh, reverse shells,
      //    credential exfil, destructive rm).
      if (lang) {
        let findings: Finding[] = [];
        if (s.size <= MAX_BYTES) {
          const content = readFileSync(abs, "utf8");
          // `where` is empty — flatFindings/the renderer already prefix the file path.
          findings = [...scanCode(rel, content, lang), ...scanDangerous(content, "", "script")];
        }
        scripts.push({ path: rel, language: lang, bytes: s.size, findings });
        continue;
      }

      // 2. A bundled MCP config (.json wiring the agent to a server) — scan for
      //    MCP risk: unpinned servers, embedded secrets, injected tool descriptions.
      if (ext === ".json" && s.size <= MAX_BYTES) {
        const content = readFileSync(abs, "utf8");
        if (looksMcpConfig(rel, content)) {
          scripts.push({
            path: rel,
            language: "mcp-config",
            bytes: s.size,
            findings: scanMcpConfig(rel, content),
          });
          continue;
        }
      }

      // 2b. package.json — its lifecycle scripts (postinstall, etc.) run shell on
      //     install/build, a classic `curl | sh` supply-chain vector.
      if (name === "package.json" && s.size <= MAX_BYTES) {
        try {
          const pkg = JSON.parse(readFileSync(abs, "utf8")) as { scripts?: Record<string, unknown> };
          const cmds = Object.values(pkg.scripts ?? {})
            .filter((v): v is string => typeof v === "string")
            .join("\n");
          if (cmds) {
            scripts.push({ path: rel, language: "package-json", bytes: s.size, findings: scanDangerous(cmds, "", "script") });
            continue;
          }
        } catch {
          /* invalid JSON — not our concern here */
        }
      }

      // 3. A bundled .md the skill references (reference.md, etc.) — the agent may
      //    be told to read and follow it, so it's an instruction surface: scan for
      //    prompt-injection / hidden-unicode just like the SKILL.md prose.
      if (ext === ".md" && s.size <= MAX_BYTES) {
        scripts.push({
          path: rel,
          language: "markdown",
          bytes: s.size,
          findings: scanInstruction(rel, readFileSync(abs, "utf8")),
        });
        continue;
      }

      // 4. A bundled secret-bearing data file (.env, key.pem, .netrc, …) — not a
      //    script, but the likeliest place a real credential ships. Scan for secrets.
      if (SECRET_FILE.test(rel) && s.size <= MAX_BYTES) {
        const content = readFileSync(abs, "utf8");
        scripts.push({
          path: rel,
          language: "data",
          bytes: s.size,
          findings: scanCode(rel, content, ext.slice(1) || "plaintext"),
        });
        continue;
      }

      // 5. Everything else — ships with the skill but isn't code/prose we scan.
      otherFiles++;
    }
  };

  walk(root);
  scripts.sort((a, b) => a.path.localeCompare(b.path));
  return { scripts, otherFiles };
}
