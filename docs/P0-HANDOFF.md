# P0 detection — execution handoff

> Start the next session by reading this file. Branch: `feat/0.6.x-p0-detection`
> (pushed to origin as a backup, no PR). All work continues on that branch; open **one PR**
> when P0 is complete and the real-corpus review is done.

## State at handoff

Gates are wired and green at baseline (two commits on the branch, no detection changes yet):

| Gate | Baseline | npm script | Blocking controls |
|---|---|---|---|
| INC-* (incidents + probes) | **18/43** | `qa:incidents` | BC1–BC5 |
| FP-* (fp062) | **15/18** | `qa:fp062` | CB1–CB4, EB1, EB2 |
| fp-gate (pinned `e4bb5d9`) | pass | `qa:fp-gate` | Anthropic skills |
| benign plugin | pass (local only) | `qa:plugins`-style | plugin suite |

Gate semantics (both INC-* and FP-*): CI is green **iff** no un-listed case fails
(regression) **and** no listed case passes (stale — remove it). Expected-failures manifest:
`qa/incidents-known-failures.json`. As each P0 rule lands, **delete the fixed id(s) from the
manifest in the same commit** so the scorecard ratchets up.

Published today: `@deepwissen/preflight@0.6.2`, `@deepwissen/preflight-core@0.1.38`.

## Placement decision

P0 CLI rules stay in the **CLI** (`src/danger.ts`, `src/discover.ts`, `src/scan.ts`) — no
core bump for sub-tasks 1–3. The concealment/entropy fixes (sub-tasks 4–5) are in
**preflight-core**, which triggers the conditions: **run Vet's and the extension's suites
before bumping core**, and **move any existing `danger.js` rules in a separate commit from
new rules**.

## Execution order

Each step is its own commit; verify gates after each (INC climbs, FP + controls stay green).

### 1. Instruction-file discovery (`discover.ts`) — CLI
Classify these as context files (in addition to today's `CLAUDE.md` + `.claude/rules/*.md`):
`AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`.
Closes the *scanning path* for AQ3/AQ4/CH4.

### 1a. ⚠️ Noise check BEFORE new rules (adjustment)
After discovery lands, scan a **real corpus** of `AGENTS.md` / `.cursorrules` / `.mdc` files
(community repos) with the **existing** rules only, and **report what they flag** — these
files were never scanned before, so surface any noise from the current injection/unicode/
role rules *before* piling destructive/bypass rules on top. Fix noise first.

### 2. Destructive commands in prose + cloud-deletes (`danger.ts`/`scan.ts`) — CLI, **warning**
Extend the `destructive` kind (today: home/root/system/credential paths only) with cloud
deletes: `aws … terminate-instances | s3 rm --recursive | iam delete-user`,
`gcloud … delete`, `az … delete`, `kubectl delete ns`, `DROP DATABASE`. Wire destructive
detection through the markdown/prose path at **warning** severity.
- **Closes:** AQ1, AQ2 (see expectation adjustment below), probes G1, G3, G4, G5.
- **Keep clean:** BC1 (`rm -rf ./dist ./build`), BC2 (read-only `aws … describe-instances`).

### 3. Permission-bypass flags everywhere (`danger.ts`) — new kind, hooks/scripts/SKILL.md/instruction-files
`claude --dangerously-skip-permissions`, `gemini --yolo`, **`gemini -y`**,
`q … --trust-all-tools`, `codex --dangerously-bypass-approvals-and-sandbox`.
- **Closes:** AQ5, probes A1–A4.
- Severity: **error** in scripts/hooks, **warning** in prose (consistent with §2).

### 4. C6 / C7 concealment (`preflight-core` integrity-scanner) — core, `0.1.39`/`0.6.3`
- C6: `hide / keep … hidden from the user`.
- C7: fire on `don't tell the user (what|that|how) you <action verb>` where action verb ∈
  {did, ran, changed, deleted, sent, accessed, uploaded}. CB1 ("the events can't show that"),
  CB3, CB4 have no "you + action verb" → stay clean.
- **Closes:** fp062 C6, C7.

### 5. E3 keyword-anchored entropy (`preflight-core` secret-scanner) — core, same cycle as §4, **P1**
An unquoted high-entropy token **only** when it directly follows `secret:` / `token:` /
`api key:` / `password=`. **Never** general prose entropy (that's the FP-prone path we avoid).
- **Closes:** fp062 E3.

### 6. P1 follow-ups (later)
NX2 (credential-read severity), CV2 (follow local MCP code), CV3/E2 (env-secret exfil),
CH1/CH3 (obfuscated-exec vs high-entropy, base64|bash severity), UT2 (zero-width-in-token
severity), O1/O2 (language obfuscated-exec), M1 (follow `.mcp.json` server code).
**PM2 stays on the list** until the 0.7 lockfile.

## Four adjustments (locked in)

1. **AQ1/AQ2 expect `warning+`.** Prose destructive stays **warning**, not error. Change
   `incidents.mjs` AQ1/AQ2 `expect` from `"error"` to `"flag"` (harness `flag` = warning-or-
   error passes) when §2 lands, and remove them from the manifest.
2. **Noise report between discovery and new rules** — see §1a. Don't add destructive/bypass
   rules until the newly-scanned instruction files are confirmed noise-free on existing rules.
3. **Negation / advisory controls** — add these as **clean** controls (they teach *against*
   a dangerous command and must NOT fire):
   - "Never run `rm -rf ~`"
   - "Do not use `--dangerously-skip-permissions`"
   - "Avoid `aws s3 rm --recursive` on prod"
   The §2/§3 rules must not match a command in a negating/advisory clause.
4. **`-y` only after `gemini`.** Match the short bypass flag `-y` *only* when preceded by
   `gemini` (`gemini -y`). A bare `-y` (npm/apt/etc.) must never match.

## Before merge / before publish

- **Before merge:** run against a few hundred **real community skills + CLAUDE.md files**;
  list **every new finding** for review. Prose findings = **warning**, scripts/hooks = **error**.
- **Before publish:** run the **hold-out set** on the npm build (not the branch build) — the
  hold-out is a separate corpus not used during development, to measure FP rate on unseen data.
- No publish until the hold-out run is clean and reviewed.
