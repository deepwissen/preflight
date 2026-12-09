# Changelog

All notable changes to `@deepwissen/preflight` are documented here.

## 0.7.0

### ⚠️ Behavior change — what fails CI

**Low-confidence findings no longer block by default.** The keyword and entropy secret matches are
heuristics with a known false-positive tail; they are now stamped **low confidence** and are
**shown but non-blocking** — `manifest`/`check`/`add` and `--fail-on` no longer exit non-zero on
them. Precise findings (provider-format tokens like `ghp_…`/`AKIA…`, private keys, dangerous
commands, prompt injection) are unchanged and still block.

If your CI relied on the old behavior (any keyword/entropy guess failing the build), add
**`--strict`** to restore it:

```bash
preflight manifest --fail-on warning --strict
```

This is why the minor version bumps to **0.7.0**. The confidence level is also emitted in JSON and
SARIF output as `properties.confidence`, and low-confidence findings are tagged
`[low confidence — won't block]` in the terminal.

### False-positive reduction (Phase 0)

Requires `@deepwissen/preflight-core@^0.2.0`. A real-world run over 1,825 skills from 7 public repos
blocked 151 (8.3%) on the previous release — all false positives or deliberate examples. This
release reduces that to **37 (2.03%)** with **zero loss of real detection** (every attack/secret
control stays green). The fixes:

- Confidence gating (above) + `--strict` escape hatch.
- Whole-word secret-keyword matching; self-referential field values (`password:"hashed_password"`)
  treated as labels; shape-aware entropy (alphabet constants exempt); quoted prompt-injection
  phrases reported as info; an **exact-value** documented-example allowlist (`AKIAIOSFODNN7EXAMPLE`,
  the jwt.io demo token, `postgres://user:pass@`, …). *(All in `preflight-core@0.2.0` — see its
  changelog.)*
- **Three-tier bundled-symlink severity** (`bundle.ts`): a symlink into a credential path
  (`~/.ssh`, `~/.aws`, `.env`, `id_rsa`, `*.pem`) is an **error**; one resolving inside the repo (a
  shared `commands`/`agents` file — a common bundle layout) is **info**; one escaping the repo or
  absolute is a **warning**. Previously every bundled symlink was a hard error.
- **Targeted context fixes** (`danger.ts`): Claude Code permission/deny-list lines
  (`Read(//**/.aws/credentials)`) are no longer read as credential theft; `curl … | python3 -m
  json.tool` / `| node app.js` is no longer read as remote-code-execution (only a shell pipe or
  stdin-as-script runtime is).

## 0.6.x and earlier

Prior releases — `manifest`/`list`/`add`/`remove`, scope & collision detection, SARIF output,
accept-file, and the security scan.
