# Release notes — preflight 0.7.0 / preflight-core 0.2.0

A coordinated release that lands **Phase 0 false-positive reduction**: a real-world run over 1,825
skills from 7 public repos went from **151 blocked (8.3%) → 37 (2.03%)** with **zero loss of real
detection** (every attack/secret regression control stays green; the hard-zero repos anthropics/skills
and obra/superpowers stayed at 0 throughout).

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
