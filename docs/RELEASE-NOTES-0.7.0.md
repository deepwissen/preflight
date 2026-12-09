# Release notes — preflight 0.7.0 / preflight-core 0.2.0

A coordinated release that lands **Phase 0 false-positive reduction** with **zero loss of real
detection** (every attack/secret regression control stays green; the hard-zero repos anthropics/skills
and obra/superpowers stayed at 0 throughout).

### How much it cuts false alarms — be honest about the number

- On the **7 tuning repos** (1,825 skills): 151 → 37 blocked (8.3% → 2.03%). This number is partly
  overfit — it only holds on the repos Phase 0 was tuned against.
- On **10 held-out repos** Phase 0 never saw (2,238 skills: Microsoft, OpenAI, Hugging Face, Trail
  of Bits, Vercel, …): **13.7% → 8.5% blocked (−38%), with 0 newly blocked skills.**
- **Public claim: "cuts false alarms by ~38–75% depending on the repo"** — NOT "down to 2%". The 2%
  is a tuning-set figure; the honest cross-repo number is ~38% (and up to ~75% on individual repos).

A permanent held-out validation set (`qa/realworld-validation.json`, 4 of those repos) is included
so future rounds can't overfit the same way — it is report-only and must never be tuned against.

### Pre-publish regressions found and fixed (vs 0.6.2)

Two small regressions were caught in review and fixed before this release:

1. **Security** — a documented example could hide a real key on the same line
   (`Example AKIAIOSFODNN7EXAMPLE, real AKIA…` reported nothing). Layer 1 now iterates every match
   per line and applies the allowlist per match. Must-fire test added.
2. **Symlink-to-ancestor** — a symlink to `/` (or `~`, `/etc`, `/root`, a home root) was a warning,
   so `manifest`/CI exited 0. These *contain* credential paths, so they are now error-tier, same as
   `~/.ssh` (plus `/etc/passwd`, `/etc/shadow`).

Also in this release: `--json` now emits explicit `confidence` (matching SARIF), and `--help`/README
note that `--strict` needs `--fail-on warning` on `check`/`manifest`.

## ⚠️ Read this first — CI behavior change

**Low-confidence findings no longer block by default.** Keyword and entropy secret matches are
heuristics with a known false-positive tail; they are now **shown but non-blocking**. Precise
findings (provider tokens, private keys, dangerous commands, prompt injection) still block exactly
as before.

- If your CI wants the old "any guess fails the build" behavior, add **`--strict`**:
  `preflight manifest --fail-on warning --strict`.
- Confidence is emitted in JSON/SARIF as `properties.confidence`; the terminal tags low-confidence
  findings `[low confidence — won't block]`.
- This is why the CLI bumps to a **minor** version (0.7.0), and core to **0.2.0** (its output
  contract gains the `confidence` field).

## What changed

See `CHANGELOG.md` (CLI) and `preflight-core/CHANGELOG.md` (engine) for the full list. Summary:
confidence gating, whole-word keyword matching, self-referential-value and alphabet-constant
exemptions, quoted-injection downgrade, an **exact-value** documented-example allowlist, three-tier
bundled-symlink severity, and permission-list / pipe-to-interpreter context fixes.

## Publish sequence (coordinated — core first)

The CLI 0.7.0 depends on `@deepwissen/preflight-core@^0.2.0`, which must be on the registry first.

1. **Pre-publish gate:** run Vet's and the extension's suites against the new core (both consume it),
   plus the full regression suites and a fresh set of unseen repos against the local builds.
2. Publish **`@deepwissen/preflight-core@0.2.0`**.
3. In the CLI, `npm install` (resolves `^0.2.0` from the registry, regenerating the lockfile), build,
   and run the suites once more.
4. Publish **`@deepwissen/preflight@0.7.0`**.

### Local builds for pre-publish testing

Because 0.2.0 is not yet on the registry, the CLI is built against a local core pack:

```bash
# in preflight-core/
npm run build && npm pack          # → deepwissen-preflight-core-0.2.0.tgz
# in preflight/
npm install ../preflight-core/deepwissen-preflight-core-0.2.0.tgz --no-save
npm run build
```

`package.json` already declares `^0.2.0`; the lockfile still references 0.1.38 and regenerates at
step 3 once core is published. The forward-compat cast in `scan.ts` is retained so the CLI builds on
either core version; it can be removed as a cosmetic cleanup after 0.2.0 ships.

## Corpus gate / baseline

`qa/realworld-blocked.baseline.tsv` was regenerated to the post-Phase-0 state (37 blocked). The
publish gate fails only on per-skill **regressions** vs this baseline and on any block in a hard-zero
repo (anthropics/skills, obra/superpowers = 0). `anthropics/claude-plugins-official` remains a
**per-skill baseline** (4 of its blocks are the deferred general-prose/docs-example class) — it is
**not** flipped to hard-zero until Phase 1 clears those. The remaining 37 are that deferred class
plus a role-key-echo / connection-string tail — Phase-1 follow-ups, not regressions.

## Next false-alarm round (Phase 1 — after this release)

Measured on the held-out repos; these are the biggest remaining sources of avoidable blocks:

- **`agent-broad-command-allow` for `Bash` in `allowed-tools` (42 skills).** `Bash` is one of the
  most common tools a skill declares; it shouldn't block install on its own. Should become a warning
  / low confidence, not an error. (The tuning corpus had only 1 such skill, so Phase 0 never saw it.)
- **Prose `User:` dialogue lines (57 findings).** `role-key-echo` on `User:`/`user:` at the start of
  a prose line in a dialogue example. Fix #5 handled code fences but not prose dialogue.
- **Config references to credential paths.** e.g. Terraform's
  `shared_credentials_files = ["~/.aws/credentials"]` read as credential theft.

Correctly-blocked content on the held-out set (keep blocking): ~13 offensive-security/pentest skills
(reverse shells, RCE payloads) and ~22 real `curl | bash` install instructions.
