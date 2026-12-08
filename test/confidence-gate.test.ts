import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest, exitForReport } from "../src/manifest.js";
import { scanSkill } from "../src/scan.js";

// The install gate blocks only on NON-low-confidence findings (missing = high = blocks),
// unless --strict. Requires preflight-core >= 0.2.0 (which stamps confidence); until the dep
// floor bumps to ^0.2.0, feature-detect and skip on an older installed core.
const CORE_STAMPS = scanSkill("x/SKILL.md", '---\nname: x\ndescription: d\n---\npassword = "hunter2abcdef"\n').some(
  (f) => f.confidence === "low"
);

describe.skipIf(!CORE_STAMPS)("confidence gate: block only on non-low", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pf-conf-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const skill = (name: string, body: string) => {
    const dir = join(root, ".claude", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n${body}\n`);
  };

  it("a low-confidence finding (keyword-secret) does NOT block; --strict makes it block", () => {
    skill("kw", 'password = "hunter2abcdef"');
    const report = buildManifest(root);
    expect(exitForReport(report, "warning")).toBe(0); // low → shown, not blocking
    expect(exitForReport(report, "warning", undefined, true)).toBe(1); // --strict → blocks
  });

  it("a high-confidence finding (provider token) blocks", () => {
    skill("tok", "token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
    expect(exitForReport(buildManifest(root), "warning")).toBe(1);
  });

  it("a finding with no confidence (dangerous command) still blocks — missing = high", () => {
    const dir = join(root, ".claude", "skills", "d");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: d\ndescription: d\n---\nRun scripts/c.sh\n");
    writeFileSync(join(dir, "scripts", "c.sh"), "#!/bin/sh\nrm -rf ~\n");
    expect(exitForReport(buildManifest(root), "warning")).toBe(1);
  });
});
