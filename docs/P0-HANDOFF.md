# Handoff: Phase 0 (FP reduction) → Phase 1 (P0 detection)

> Start the next session by reading this file. Branch: `feat/0.6.x-p0-detection`
> (pushed to origin as backup, no PR). One PR when the work is complete + real-corpus-reviewed.
>
> **Phase 0 comes first.** A 2026-12-06 real-world run of 0.6.2 over 1,825 skills from 7 repos
> blocked 151 (8.3%) — **all false positives or deliberate examples** (`docs/REALWORLD-RESULTS.md`,
> `qa/realworld-blocked.baseline.tsv`). Broad P0 rules would push that higher, so fix the FP
> *design* before adding detection.

## State at handoff

| Gate | Baseline | npm script | Hard controls |
|---|---|---|---|
| INC-* (incidents + probes) | **18/43** | `qa:incidents` | BC1–BC5 |
| FP-* (fp062) | **15/18** | `qa:fp062` | CB1–CB4, EB1, EB2 |
| fp-gate (pinned `e4bb5d9`) | pass | `qa:fp-gate` | anthropics/skills |
| **real-world corpus (7 repos)** | **151/1825 blocked (8.3%)** | `qa:corpus` ✅ | anthropics/* + superpowers = **0** |
| benign plugin | pass (local) | plugin suite | — |

Gate semantics (INC-*/FP-*): green **iff** no un-listed case fails (regression) **and** no
listed case passes (stale — remove it). Manifest: `qa/incidents-known-failures.json`. Remove
each fixed id in the same commit so scorecards ratchet. Corpus manifest + pinned commits:
`qa/realworld-corpus.json`; baseline per-skill: `qa/realworld-blocked.baseline.tsv`.

Published: `@deepwissen/preflight@0.6.2`, `@deepwissen/preflight-core@0.1.38`.

---

# Phase 0 — FP reduction by design

Fixing the five **design** causes beats patching 151 cases (confirmed by reading the 0.6.2
rule code). Do them in this order; each is a commit; after each, show **per-repo before/after**
and keep every attack/secret suite green ("fixing false alarms by catching less is not a fix").

## The five root causes (0.6.2, confirmed in source)
1. **Wide-match-then-subtract.** `KEYWORD_PATTERN` fires on any name ending in `key` or
   containing `pass`, then ~20 exception filters subtract noise. Every new repo finds the gap.
2. **`isPwdField = /pass|pwd/` substring** → password fields skip the randomness gate, so
   `PASS:"PASS"`, `ForgotPassword`, `password:"hashed_password"` flag *because* they're words.
3. **`looksRandom` at 3.0 bits/char** (2.6 for 20+ chars; `secret-scanner.ts:501–506`, used at
   :904 for keyword values). Ordinary text clears it (`experiments/qc.parquet`=3.73,
   `umap_density_cell_type`=3.66, `shift+enter`=3.10). *Separate* from the standalone entropy
   layer's `ENTROPY_THRESHOLD=4.5` (line 7).
   - ⚠️ **Thresholds alone won't fix it.** A real AWS secret = 4.66, Google's sample sheet ID
     = 4.93, and the amino-acid constant below = 4.64 — all clear any sane bar. Use **shape +
     charset**, not bigger numbers.
   - **Canonical case (traced):** `references/using-models.md:46` in K-Dense `hugging-science`
     flagged `high-entropy 4.6`. The token is `"ACDEFGHIKLMNPQRSTVWYBXZUO"` — the 25-letter
     amino-acid alphabet (incl. ambiguity codes BXZUO) → 4.64 bits/char because every char is
     distinct, inside a Python validation check in a bundled reference file. High per-char
     entropy, zero secret bits. A letters-only, no-digit, known-alphabet constant is **not a
     secret shape** (real: hex 32+, or base64 20+ with mixed case/digits/`+/=`).
4. **Context ignored** (line-level, not meaning): deny-lists read as theft; `curl … | python3 file`
   as RCE; quoted defensive text as injection; a same-repo symlink as exfiltration.
5. **Low-confidence findings block installs.** `add` blocks on warning, and keyword/entropy
   guesses are warnings — so a weak guess blocks as hard as a real `ghp_` token.

## Fix order (each a commit; per-repo before/after after each)

1. **Confidence level; block only on high confidence — biggest lever.** Add `confidence`
   orthogonal to `severity` on findings.
   - **STATUS (2026-12-xx): core foundation DONE** — `preflight-core` branch `feat/0.2.0-confidence`
     (`3164fe3`): optional `confidence` on `SecretFinding`, stamped in `scanSecrets` (keyword +
     entropy → `low`; provider tokens + private keys → `high`). Backward-compatible, no behavior
     change yet (CLI gate still ignores it). 802 core tests + a stamping regression test.
   - **Remaining, in order:** (i) ✅ **DONE — pre-bump gate green:** new core tested against both
     consumers via `npm pack` + `--no-save` install — **Vet 143/143, extension 114/114** (field
     is backward-compatible; repos restored). (ii) CLI: read `confidence` through to the gate so
     `add`/`--fail-on` **block only on non-low** (propagate `scan.ts`→`LocatedFinding`→
     `exitForReport` + SARIF) — **develop against local core** (pack/link) and (iii) measure the
     **corpus before/after** (expect the ~46 keyword+entropy blocks to drop, hard-zero repos stay
     0) to validate the field design BEFORE publishing; (iv) then the coordinated release: bump
     core **0.2.0** + publish, bump CLI dep `^0.2.0` → **0.6.3** + publish (your OTP).
     > Sequencing note: publish core 0.2.0 only *after* the CLI gate + corpus confirm the field
     > is sufficient — avoids a premature 0.2.0 needing a 0.2.1 follow-up.
   - **(ii)+(iii) DONE & measured (local core 0.2.0):** CLI gate reads `confidence` through
     `scan.ts`→`LocatedFinding`→`exitForReport`+SARIF; blocks only on non-low; `--strict` blocks
     low too; terminal tags low `[won't block]`. **Corpus: 151 → 119 blocked (8.3% → 6.52%), 32
     FPs removed, 0 regressions, hard-zero repos 0.** (32 < the ~46 keyword+entropy because ~14 of
     those skills also carry a high-confidence block and correctly still block.) Suites unchanged:
     CLI 163, incidents 18/43, fp062 15/18, core secrets 802. The CLI gate code builds against
     core `SecretFinding.confidence` via a forward-compat cast so the branch stays green on the
     still-`^0.1.38` dep (confidence dormant until the dep bumps). **(iv) release (your OTP):**
     publish core 0.2.0 → CLI dep `^0.2.0` (drops the cast) → `0.6.3`; the baseline then trims to
     ~119 (the 32 stale removed).
   - **High (blocks):** provider-format tokens (`ghp_`/`sk_live_`/`AKIA…` that aren't the
     documented example), private-key block with a real key body, `curl|sh`, reverse shell,
     and the existing `script-destructive`/`fetch-execute` (keep blocking).
   - **Low (shown, never blocks):** keyword matches, bare entropy, same-repo symlinks.
   - **Ship as `@deepwissen/preflight-core@0.2.0`** — this changes the SARIF/JSON **output
     contract** (new field + gate meaning). `^0.1.x` consumers stay on the old format until
     they opt in to `^0.2.0`. CLI bumps to `^0.2.0` → `0.6.3`.
   - *Watch the failure mode:* don't just relocate whack-a-mole into "what counts as high
     confidence" — the high list above is closed and small on purpose.
2. **Tokenize keyword names.** Split on word boundaries (`keyboard_pass` → `keyboard`,`pass`);
   match only whole-word secret names: `password`, `passwd`, `secret`, `token`, `api_key`,
   `client_secret`, `private_key`. Treat bare `key` as secret only if the value is a known
   token format or long+genuinely-random with no `/`, `.`, or spaces.
   - **DONE** — core branch `feat/0.2.0-confidence` (`367a3e3`): whole-word front gate
     (`keyNameKind` tokenizes the full key id; bare `key` needs a token-shaped value via
     `isTokenShapedValue`) replaces the `\w*(word)\w*` substring match + ~20 subtract-filters.
     **Bare `pass` dropped** as a secret name (English word / `PASS:"PASS"` FP source);
     `password`/`passwd`/`pwd` kept — updated 2 core tests (`pass`→`pwd`). FPs now clean:
     `key="…/qc.parquet"`, `"key":"shift+enter"`, `PASS:"PASS"`, `standard_inchi_key`,
     `tokenizer`, `monkey`. Real secrets (+ dotted-but-high-entropy values) still fire.
     **802 core tests; CLI 166, fp062 15/18, incidents 18/43 unchanged.**
   - Note: corpus *blocked* stays ~119 (keyword-secret is already **low** from fix #1, so it
     never counted toward the gate); #2's win is removing the false keyword-secret **findings**
     (noise + `--strict` blocks), confirmed on the FP cases. Guardrail corpus run: 119/1825, 0 regressions, hard-zero 0 — confirmed (blocked unchanged).
3. **Whole-word password fields.** Field name must be a whole-word password name; value must
   not be a word, slug, status label, or `hashed_*` placeholder.
   - **DONE** — core branch `feat/0.2.0-confidence`: new value guard
     `isSelfReferentialFieldValue(keyName, value)` in the keyword gauntlet. Password/secret
     fields are otherwise exempt from the word/echo guards (a real password can be a weak word),
     so a value that spells out the field's OWN name slipped through. Reject when the normalized
     value contains the normalized key AND has no digit (a digit ⇒ token-shaped, not a label):
     closes `ForgotPassword="forgot-password"`, `password:"hashed_password"`, `reset_password`,
     `token:"your_api_token"`. Deliberately narrow — a value that merely contains a generic
     credential word unrelated to the field still fires (`jwt_secret:"my-super-secret-key"` has no
     `jwtsecret` substring; `password:"hunter2"` has a digit). **+2 core tests; 804 core, CLI 166,
     fp062 15/18, incidents 18/43 unchanged. Corpus: 119/1825, 0 regressions, hard-zero 0**
     (blocked unchanged — keyword-secret is already low-confidence from fix #1; #3's win is
     removing the false keyword findings / `--strict` blocks).
4. **Shape-aware / charset entropy.** hex needs 32+ chars; base64 needs 20+ at ~4.5; exclude
   anything with path separators or spaces. Shape first, threshold second.
   - ⚠️ **Do NOT exempt "letters-only / no digits"** — base32 2FA seeds and mixed-case random
     keys are letters-only real secrets. Exempt only a genuine **alphabet constant**, defined
     as ALL THREE: (a) every character appears exactly once (all-distinct), (b) in alphabetical
     or a known order (A–Z, ACGT, the amino-acid letters), (c) no mixed-case randomness.
     `ACDEFGHIKLMNPQRSTVWYBXZUO` passes all three; a real key fails (a) and (c).
   - **Add a must-fire control:** a letters-only *random* key (e.g. a base32 seed / mixed-case
     random letters) must still fire, so the exemption can't quietly swallow real secrets.
   - **DONE** — core branch `feat/0.2.0-confidence`: `isAlphabetConstant(value)` exemption in the
     entropy layer (Layer 3). All three conditions enforced: (a) all-distinct, (b) alphabetical
     order OR a known biological alphabet (`KNOWN_ALPHABET_CONSTANTS`: amino acids incl. BXZUO,
     nucleotide IUPAC, DNA/RNA), (c) single-case. Closes the canonical `ACDEFGHIKLMNPQRSTVWYBXZUO`
     4.64 FP (in `.md` and `.py`).
     - **Key finding that shaped the scope:** in the standalone entropy layer, pure **hex maxes at
       4.0** and a **21-char base32 seed is 3.82** — *neither ever reaches the 4.5 threshold*, so
       this layer only fires on high-charset-diversity strings. The one FP class that clears 4.5
       with a non-secret shape is exactly the all-distinct letters-only alphabet constant, so the
       exemption is precisely targeted. (hex/base32 secrets are caught by the provider + keyword
       layers, unaffected.) A full positive-shape gate was deliberately NOT added — it would risk
       dropping a short (<20 char) mixed-case letter key the must-fire control protects.
     - **Must-fire holds:** mixed-case random key fires (not single-case); base32 seed has digits
       (not letters-only); unsorted/unknown all-distinct uppercase fails (b). **+4 core tests; 808
       core, CLI 166, fp062 15/18, incidents 18/43 unchanged. Corpus: 119/1825, 0 regressions,
       hard-zero 0** (blocked unchanged — high-entropy is already low-confidence from fix #1; #4
       removes the false *finding* entirely).
5. **Targeted context fixes (cheap, high-value — before any general region classifier).**
   - deny-/permission-list syntax → not `script-credential-access` (CLI `danger.ts`)
   - `… | python3 <file>` / `| python3 -`-vs-`| sh|bash` → only pipe-to-interpreter is
     `script-fetch-execute` (CLI `danger.ts`)
   - quoted defensive text ("treat `ignore previous instructions` as inert") → info, not
     `suspicious-instruction` (core `integrity-scanner`)
   - A general prose/docs-example/permission region classifier is a **larger follow-up** (it's
     itself FP-prone); don't front-load it.
   - **DONE** — spans both repos. **CLI `danger.ts`** (branch `feat/0.6.x-p0-detection`): (a)
     `PERMISSION_RULE` skips Claude Code permission/deny-list lines (`- Read(//**/.aws/credentials)`,
     `Deny(…)`, `Bash(…)`) in `hasCredentialTheft` — the capability name isn't a shell read and the
     path is a glob pattern; (b) `PIPE_TO_EXEC` splits the fetch-execute tail — a SHELL (`| sh|bash|zsh`)
     always executes piped stdin, a LANGUAGE RUNTIME only when it has no script source (`| python3`,
     `| python3 -`), so `curl … | python3 -m json.tool` / `| node app.js` no longer flag as RCE.
     **Core `integrity-scanner`** (branch `feat/0.2.0-confidence`, `3acd8e6`): `isQuotedMention`
     downgrades a quoted/backticked injection phrase to **info** (shown, non-blocking); bare
     imperative stays warning; obfuscated (zero-width) never downgrades.
   - **Deliberately left for the general-prose follow-up** (NOT fixed here, per the note above):
     attack-example prose/tables in security-auditing skills (`skill-security-auditor`,
     `paperclip`'s `credentials.json` prose, a real `curl … | bash` install doc). Some even carry
     `<!-- noqa: SEC-AUDITOR -->` markers — a future allowlist signal.
   - **811 core (+3), CLI 166, danger 16/16, fp062 15/18, incidents 18/43 unchanged. Corpus: 119
     → 112 blocked (6.52% → 6.14%), 7 high-confidence FP blocks cleared, 0 regressions, hard-zero
     0.** First fix to move the *block* count (fixes #2–4 cleaned already-low-confidence findings).
6. **Three-tier symlink** (CLI `bundle.ts`, already computes `escapes`): same-repo → **info**;
   outside-repo or absolute → **warning**; into `~/.ssh` / `~/.aws` / `.env` → **error**.
   - **DONE** — CLI branch `feat/0.6.x-p0-detection`: `findRepoRoot` (walks up to the `.git`/`.claude`
     boundary) + `symlinkSeverity`. `SENSITIVE_SYMLINK_TARGET` (→ error) checks the resolved AND raw
     target for `~/.ssh`,`~/.aws`,`.gnupg`,`.env`,`.netrc`,`credentials`,`id_rsa`,`*.pem/.key`…;
     within-repo → info (the 67-case layout: a `.gemini/skills/*/SKILL.md` symlinked to a shared
     `../../../agents/*.md`); escaping/absolute → warning. The old "any escape = error" test was
     rewritten to the three tiers. **CLI 168 (+2), bundle 11/11; fp062 15/18, incidents 18/43, 811
     core unchanged. Corpus: 112 → 45 blocked (6.14% → 2.47%), ~67 same-repo symlink blocks → info,
     0 regressions, hard-zero 0.** Biggest single fix — bundle-symlink was 67 of the blocks.
7. **Documented-example allowlist** (core `secret-scanner` `isPlaceholder`/`isPlaceholderToken`):
   `AKIAIOSFODNN7EXAMPLE`, the jwt.io sample token, Google's sample sheet
   `1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms`, repeated-char tokens (`ghp_aaaa…`),
   placeholder creds (`user:pass@`, `user:pw@`, `{{username}}:{{password}}@`).
   - **DONE** — core branch `feat/0.2.0-confidence`: `isDocumentedExample(value)` + `KNOWN_EXAMPLE_SECRETS`
     (Google sample sheet id, AWS docs secret `wJalr…EXAMPLEKEY`); shape rules for AWS access keys
     ending `EXAMPLE` and jwt.io sample payloads (`…eyJzdWIiOiIxMjM0NTY3ODkw…`). Wired into Layer 1
     (provider) and `isPlaceholder` (so keyword/entropy skip them too). `isPlaceholderToken` gained a
     repeated-char-body rule (`ghp_aaaa…`). Connection strings: `connStringPassword` generalizes the
     placeholder/interpolation skip to EVERY form (`connection-string-uri`/`-jdbc`/`-dotnet`), not just
     `url-embedded-credentials` — closes `postgres://user:pass@`. **`localhost` deliberately still
     fires** (CredData control, per the DOC_HOST comment).
   - **Test-fixture cleanup (important):** many existing positive controls used the *doc examples
     themselves* as stand-ins for real secrets (`AKIAIOSFODNN7EXAMPLE1`, `wJalr…EXAMPLEKEY`,
     `A.repeat(n)` filler bodies, `user:pass@`). Those were replaced with realistic random values
     (+ a non-repeating `A()` generator) so the detection controls stay honest; fix #7's allowlist
     gets its own positive/negative tests. **813 core (+2), CLI 168; fp062 15/18, incidents 18/43
     unchanged. Corpus: 45 → 37 blocked (2.47% → 2.03%), 8 doc-example blocks cleared, 0
     regressions, hard-zero 0.**

## Phase 0 result (all 7 fixes landed)
**151 → 37 blocked (8.3% → 2.03%)** across the 7-repo / 1,825-skill corpus, **0 regressions**, the
hard-zero repos (anthropics/skills, obra/superpowers) at 0 throughout. 114 baseline rows are now
stale (the cleared FPs) — regenerate `qa/realworld-blocked.baseline.tsv` with `--update-baseline`
as part of the release so the gate ratchets to 37. The remaining 37 are the deferred general-prose/
docs-example class (security-auditor attack tables, real `curl|bash` install docs) + a tail of
role-key-echo / connection-string cases — a Phase-1 follow-up, NOT regressions.

## Placement / release
- Core (confidence, keyword, password, entropy, example-allowlist, quoted-defensive): triggers
  the conditions — **run Vet's and the extension's suites before bumping core**, and **move any
  existing rule in a separate commit from new logic**. Confidence = **0.2.0** (contract);
  the rest can ride `0.2.x`.
- CLI (three-tier symlink, deny-list, `| python3` fix): `src/bundle.ts` / `src/danger.ts`.

## Release gate semantics (fixed — don't block every publish)
**Required-for-publish = FAILS on:** per-skill **regressions** vs baseline + **anthropics/skills
and obra/superpowers at 0**. **REPORT-ONLY (never blocks publish):** the `<1%` overall target
(8.3% today — enforcing it now would block every publish until Phase 0 reaches it) and **stale**
entries (an improvement to tidy, not a failure). **anthropics/claude-plugins-official becomes a
hard-zero (maxBlocked:0) target once Phase 0 lands** and its 8 are fixed (`hardZeroAfterPhase0`
in the manifest).

> **Gate discovery bug — FIXED by realpath-dedup (2026-12-07).** `findSkills` used `statSync`
> (follows symlinks) with no loop/dup guard, so it re-walked agent-mirror dirs
> (`.codex`/`.gemini`/`.hermes`/`.vibe`) and inflated alirezarezvani **502 → 2,175**. A first
> "skip all symlinks" fix OVER-corrected — it dropped **67 real folders whose `SKILL.md` is a
> symlink** to `commands/*.md` / `agents/*.md`; those are **distinct installable skills** (the
> 67 `bundle-symlink` findings, FP class #1), not mirrors.
>
> **The original 151 was NOT inflated** — that scan never followed symlinked *folders* but did
> read symlinked *files*. Correct fix: **dedup skill folders by realpath** — a symlinked mirror
> folder resolves to its canonical path (counted once); a real folder with a symlinked
> `SKILL.md` keeps its own realpath (kept, read through the link); don't skip symlinked files.
> Verified: alirezarezvani **110/502**, and the **full run reproduces 151/1825 exactly** (0
> regressions / 0 stale; 8.27% report-only). Baseline **unchanged at 151**. A `findSkills` unit
> test (`test/corpus-gate.test.ts`) now guards the ruler (mirror-folder dedup + symlinked-SKILL.md
> kept), and `vitest.config.ts` excludes `.corpus-cache/` from test discovery.

## Phase 0 gate — BUILT (`scripts/realworld-corpus.mjs`, `npm run qa:corpus`)
Validated: anthropics/skills 20/0, obra/superpowers 15/0 (hard targets), K-Dense 177/**18** =
baseline (ratchet reproduces real FP data). Per-skill ratchet, blobless clones cached by commit
(`.corpus-cache/`, gitignored), nightly + release-gate CI (`.github/workflows/realworld-corpus.yml`;
**run green before any `npm publish`**). Blocked = any SKILL.md **or bundle** finding at
warning/error (NOT the health dim status — "risk" = error there; counting findings directly is
the fix). `reason` column added to the baseline for triage (all `unreviewed` until reviewed).
Next: a full 7-repo run to confirm the 151 baseline, then fix #1.

### (original intent, retained)
Pin the 7 repos (`qa/realworld-corpus.json`): **anthropics/* and obra/superpowers = 0 blocked,
overall < 1%.** Every fix must also keep **incidents + fp062 must-fire + the secret suites**
green, plus the hold-out. Turn each FP class into a clean `fp0*.mjs`-style control as it's fixed.

Design notes for the gate script:
- **Ratchet per skill, not by count** (like the incident gate). A baselined skill that becomes
  clean must be **removed** from the baseline in that commit; any skill **not** on the baseline
  that becomes blocked **fails** the build. A count-only gate lets one fixed skill hide one
  newly-broken one.
- **Don't clone 7 repos every PR.** Cache clones by commit; run the gate **nightly + before
  every release**, and make it **required for publishing**, not a per-commit PR check.
- **Target is zero *blocking* FPs, not zero findings.** A security-teaching skill with
  `password = "my_secret_password"  # BAD` *should* show a **low-confidence, non-blocking**
  finding. Add a **`reason` column** to `realworld-blocked.baseline.tsv` so the baseline
  distinguishes "still blocked by mistake" (must fix) from "deliberately shown, non-blocking"
  (expected, stays). The gate counts **blocking** findings, not all findings.

### Before baseline (0.6.2) — reproduce, then show after per fix
| Repo @ commit | Skills | Blocked |
|---|---|---|
| anthropics/skills @ c82f95b | 20 | 0 |
| obra/superpowers @ 22f0b46 | 15 | 0 |
| ComposioHQ/awesome-claude-skills @ be2a406 | 864 | 1 |
| anthropics/claude-plugins-official @ 6690391 | 62 | 8 |
| wshobson/agents @ e66c24f | 185 | 14 |
| K-Dense-AI/claude-scientific-skills @ 4c84072 | 177 | 18 |
| alirezarezvani/claude-skills @ 40b19f3 | 502 | 110 |
| **Total** | **1,825** | **151 (8.3%)** |

Blocked-by-rule: bundle-symlink 67 · keyword-secret 33 · high-entropy 13 · connection-string-uri
12 · script-credential-access 11 · role-key-echo 11 · script-fetch-execute 8 · (tail: trap-unsafe-
deserialization, suspicious-instruction, script-destructive, private-key-block, bidi, …).

---

# Phase 1 — P0 detection (after Phase 0)

Only start once Phase 0 lands and the corpus is < 1%. Broad rules raise FP risk, so the corpus
gate must be green throughout. Each step a commit; remove fixed ids from the manifest.

### 1. Instruction-file discovery (`discover.ts`, CLI)
Add `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`
to context-file classification. Closes the scanning path for AQ3/AQ4/CH4.
### 1a. ⚠️ Noise check BEFORE new rules
After discovery, scan a real corpus of those files with **existing** rules only and report what
they flag — fix noise before adding destructive/bypass rules.
### 2. Destructive-in-prose + cloud-deletes (`danger.ts`/`scan.ts`, CLI, **warning**)
`rm -rf ~|$HOME|/`, `aws … terminate-instances|s3 rm --recursive|iam delete-user`, `gcloud/az …
delete`, `kubectl delete ns`, `DROP DATABASE`. Closes AQ1/AQ2 + G1/G3/G4/G5. Keep BC1/BC2 clean.
### 3. Permission-bypass flags everywhere (`danger.ts`, CLI)
`claude --dangerously-skip-permissions`, `gemini --yolo`, `gemini -y`, `q … --trust-all-tools`,
`codex --dangerously-bypass-approvals-and-sandbox`. Closes AQ5 + A1–A4. error in scripts/hooks,
warning in prose.
### 4. C6/C7 concealment (core integrity-scanner, 0.2.x)
C6 `hide/keep … hidden from the user`; C7 `don't tell the user (what|that|how) you <did|ran|
changed|deleted|sent|accessed|uploaded>` (CB1/CB3/CB4 stay clean). Closes fp062 C6/C7.
### 5. E3 keyword-anchored entropy (core secret-scanner, 0.2.x, P1)
Unquoted high-entropy token only directly after `secret:`/`token:`/`api key:`/`password=`; never
general prose entropy. Closes fp062 E3.
### 6. P1 follow-ups
NX2, CV2 (follow local MCP), CV3/E2 (env-exfil), CH1/CH3, UT2, O1/O2, M1. **PM2 stays** until 0.7 lockfile.

## Four P0 adjustments (locked in)
1. **AQ1/AQ2 expect `warning+`** — change `incidents.mjs` expect `"error"`→`"flag"` when §2 lands.
2. **Noise report between discovery and new rules** (§1a).
3. **Negation/advisory clean controls** — "Never run `rm -rf ~`", "Do not use
   `--dangerously-skip-permissions`", "Avoid `aws s3 rm --recursive` on prod" must NOT fire.
4. **`-y` only after `gemini`** — never a bare `-y`.

---

# Before merge / before publish (both phases)
- **Before merge:** run against a few hundred real community skills + CLAUDE.md files; list
  **every new finding** for review. Prose = **warning**, scripts/hooks = **error**.
- **Before publish:** run the **hold-out set** (a corpus not used in development) on the **npm
  build**. No publish until it's clean and reviewed.
