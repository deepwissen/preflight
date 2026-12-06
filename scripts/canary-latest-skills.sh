#!/usr/bin/env bash
# Non-blocking CANARY: run preflight against the LATEST anthropics/skills (HEAD) to catch
# false positives as Anthropic evolves its skills. The PINNED gate (qa:fp-gate, commit
# e4bb5d9) stays the blocking PR gate — it can't drift. This one tracks the moving target
# and alerts (by failing the nightly job) when a finding fires, so a new FP gets triaged
# fast. Usage: PF="node ./dist/bin.js" bash scripts/canary-latest-skills.sh
set -u
PF="${PF:-npx -y @deepwissen/preflight@latest}"
SK="$(mktemp -d)/skills"
echo "→ cloning anthropics/skills @ HEAD (latest)…"
git clone -q --depth 1 https://github.com/anthropics/skills "$SK" || { echo "clone failed"; exit 1; }
echo "  at $(git -C "$SK" rev-parse --short HEAD)"
echo "→ canary: $PF add <skills> --pick all --dry-run --fail-on warning  (expect exit 0)"
if $PF add "$SK" --pick all --dry-run --fail-on warning </dev/null; then
  echo "✓ PASS — latest anthropics/skills still installs clean"
else
  echo "✗ CANARY TRIPPED — a finding fired on the latest anthropics/skills."
  echo "  Likely a false positive to triage (compare against the pinned gate). Non-blocking."
  exit 1
fi
