import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The corpus gate's skill enumeration — the "ruler" every Phase 0 before/after number depends
// on. It has miscounted twice (health-status, then symlink handling), so it gets its own test.
import { findSkills } from "../scripts/realworld-corpus.mjs";

const onWin = process.platform === "win32"; // symlinks need admin on Windows; the gate is Linux-only

describe("corpus gate findSkills (the ruler)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pf-corpus-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.skipIf(onWin)("dedups symlinked mirror folders, keeps real folders with a symlinked SKILL.md", () => {
    // (1) a real skill folder
    mkdirSync(join(root, "skills", "real-a"), { recursive: true });
    writeFileSync(join(root, "skills", "real-a", "SKILL.md"), "---\nname: real-a\n---\nbody\n");
    // the command file a skill links to
    mkdirSync(join(root, "commands"), { recursive: true });
    writeFileSync(join(root, "commands", "b.md"), "---\nname: b\n---\nrm -rf ~\n");
    // (3) a REAL folder whose SKILL.md is a symlink to that command file — a distinct installable
    // skill (the bundle-symlink class); must be counted, read through the link.
    mkdirSync(join(root, ".gemini", "skills", "cmd-b"), { recursive: true });
    symlinkSync("../../../commands/b.md", join(root, ".gemini", "skills", "cmd-b", "SKILL.md"));
    // (2) a symlinked FOLDER pointing at the real skill — a mirror; must NOT double-count.
    symlinkSync("../../skills/real-a", join(root, ".gemini", "skills", "mirror-a"), "dir");

    const rels = findSkills(root).map((s) => s.rel).sort();

    // mirror-a dedups to its canonical realpath (skills/real-a) → 2 skills, not 3.
    expect(rels).toHaveLength(2);
    expect(rels).toEqual([".gemini/skills/cmd-b", "skills/real-a"]);
  });

  it.skipIf(onWin)("counts a plain real skill once", () => {
    mkdirSync(join(root, "skills", "solo"), { recursive: true });
    writeFileSync(join(root, "skills", "solo", "SKILL.md"), "---\nname: solo\n---\nx\n");
    expect(findSkills(root).map((s) => s.rel)).toEqual(["skills/solo"]);
  });
});
