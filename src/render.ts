import {
  flatFindings,
  findingAcceptance,
  locatedPath,
  type AcceptCtx,
  type LocatedFinding,
  type ManifestReport,
  type SkillRow,
} from "./manifest.js";
import { detectCollisions, detectAmbiguities, analyzeConflicts } from "./collisions.js";
import { skillHealth, type HealthStatus } from "./health.js";
import type { InstallItem } from "./install.js";
import { basename } from "node:path";
import { red, redBold, yellow, green, cyan, bold, dim } from "./color.js";

/** Color a severity mark/label: error red+bold, warning yellow, else green. */
function sev(severity: string, s: string): string {
  return severity === "error" ? redBold(s) : severity === "warning" ? yellow(s) : green(s);
}

function hmark(s: HealthStatus): string {
  return s === "ok" ? green("✓") : s === "info" ? dim("ℹ") : s === "warn" ? yellow("⚠") : redBold("✗");
}

/** Trailing tag for an accepted / stale finding — carried in the text (not just color)
 *  so it survives NO_COLOR: `[accepted: …]` for a live acceptance, a re-review note for
 *  a stale one (the file changed since it was accepted). Empty when neither applies. */
function acceptTag(a: { accepted?: string; acceptStale?: boolean }): string {
  if (a.accepted) return dim(`  [accepted: ${a.accepted}]`);
  if (a.acceptStale) return yellow(`  [acceptance stale — re-review]`);
  return "";
}

/** Trailing tag for a low-confidence finding: shown, but the install gate won't block on it
 *  (unless --strict). Carried in text so it survives NO_COLOR. Empty for high/medium/missing. */
function confTag(f: { confidence?: string }): string {
  return f.confidence === "low" ? dim(`  [low confidence — won't block]`) : "";
}

/** Dim a whole finding line when it's accepted (reviewed-OK) — never hidden, just quieted. */
function softenAccepted(line: string, a: { accepted?: string }): string {
  return a.accepted ? dim(line) : line;
}

/** Strip a trailing "in <file> line N" / "line N" the engine embeds in some messages,
 *  since the renderer shows the file + line separately (avoids "… line 1 (line 1)"). */
function cleanMsg(message: string): string {
  return message.replace(/\s+in\s+\S+\s+line\s+\d+\s*$/i, "").replace(/\s+line\s+\d+\s*$/i, "");
}

/** A numbered, choose-by-number list of skills found in a source — each with its
 *  risk and per-prompt cost, so the user picks informed (e.g. "1,4,6"). */
export function renderPickList(items: InstallItem[], label: string): string {
  const nameW = Math.max(4, ...items.map((i) => i.name.length));
  const scopeW = Math.max(10, ...items.map((i) => i.row.scopeLabel.length));
  const desc = (r: SkillRow): string => {
    const d = (r.scope.description ?? "").replace(/\s+/g, " ").trim();
    return !d ? "(no description)" : d.length > 60 ? d.slice(0, 59) + "…" : d;
  };
  const L = [
    `Skills in ${label} (${items.length} found):`,
    "",
    `  ${pad("#", 3)}  ${pad("NAME", nameW)}  ${pad("SCOPE", scopeW)}  ${pad("CHK", 5)} WHAT IT DOES`,
  ];
  items.forEach((it, i) => {
    const r = it.row;
    const check = r.errorCount ? `✗ ${r.errorCount}` : r.warnCount ? `⚠ ${r.warnCount}` : "✓";
    const checkSev = r.errorCount ? "error" : r.warnCount ? "warning" : "ok";
    // Pad on the PLAIN text, then color — ANSI codes would otherwise inflate .length and
    // break column alignment. This is the table where you scan 20 rows for the one ✗.
    L.push(
      `  ${String(i + 1).padStart(3)}  ${bold(pad(it.name, nameW))}  ${pad(r.scopeLabel, scopeW)}  ${sev(checkSev, pad(check, 5))} ${desc(r)}`
    );
  });
  return L.join("\n");
}

function tok(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

function bytes(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} kB` : `${n} B`;
}

function pad(s: string, w: number): string {
  return s.length >= w ? s.slice(0, w) : s + " ".repeat(w - s.length);
}

// Unified per-skill status vocabulary used everywhere: ✓ clean · ⚠ N · ✗ N. Color
// reinforces the symbol (which always carries the meaning for colorblind readers).
function checkLabel(r: SkillRow): string {
  const total = r.errorCount + r.warnCount;
  if (r.errorCount) return redBold(`✗ ${total} issue${total > 1 ? "s" : ""}`);
  if (r.warnCount) return yellow(`⚠ ${total} issue${total > 1 ? "s" : ""}`);
  return green("✓ clean");
}

/** One-line, answer-first summary for list/manifest: mark + counts + per-prompt cost. */
export function summaryLine(report: ManifestReport): string {
  const rows = report.rows;
  const cfgErr = report.settingsRisks.filter((h) => h.severity === "error").length;
  const cfgWarn = report.settingsRisks.filter((h) => h.severity === "warning").length;
  const cfgIssues = cfgErr + cfgWarn;
  const ctxErr = report.contextFiles.reduce((n, c) => n + c.errorCount, 0);
  const ctxIssues = report.contextFiles.reduce((n, c) => n + c.errorCount + c.warnCount, 0);
  if (rows.length === 0 && cfgIssues === 0 && ctxIssues === 0) return "✓ no skills";
  const need = rows.filter((r) => flatFindings(r).length > 0).length;
  const conflicts = detectCollisions(rows).length + detectAmbiguities(rows).length;
  const anyErr = rows.some((r) => r.errorCount > 0) || cfgErr > 0 || ctxErr > 0;
  const mark = anyErr ? redBold("✗") : need || conflicts || cfgIssues || ctxIssues ? yellow("⚠") : green("✓");
  const parts: string[] = [`${rows.length} skill${rows.length === 1 ? "" : "s"}`];
  if (need) parts.push(`${need} need${need === 1 ? "s" : ""} attention`);
  else if (!conflicts && !cfgIssues && !ctxIssues) parts.push("all clean");
  if (conflicts) parts.push(`${conflicts} conflict${conflicts === 1 ? "" : "s"}`);
  if (cfgIssues) parts.push(`${cfgIssues} config issue${cfgIssues === 1 ? "" : "s"}`);
  if (ctxIssues) parts.push(`${ctxIssues} context issue${ctxIssues === 1 ? "" : "s"}`);
  parts.push(`~${tok(report.alwaysTotal)}t/prompt`);
  return `${mark} ${parts.join(" · ")}`;
}

/** The "ALWAYS-ON CONTEXT" block — CLAUDE.md + .claude/rules/*.md the agent reads
 *  every session. Shows each file's token cost (the visibility) and any injection
 *  findings. Clean files are listed too — the cost itself is the point. */
function contextSection(report: ManifestReport, accept?: AcceptCtx): string[] {
  if (report.contextFiles.length === 0) return [];
  const flagged = report.contextFiles.filter((c) => c.errorCount || c.warnCount).length;
  const total = report.contextFiles.reduce((n, c) => n + c.alwaysTokens, 0);
  const L: string[] = [
    "",
    `ALWAYS-ON CONTEXT — files your agent reads every session  (~${tok(total)}t${flagged ? `, ${flagged} flagged` : ""})`,
  ];
  for (const c of report.contextFiles) {
    const worst = c.errorCount ? redBold("✗") : c.warnCount ? yellow("⚠") : c.findings.length ? dim("ℹ") : dim("·");
    L.push("", `  ${worst} ${c.path}   ~${tok(c.alwaysTokens)}t  (${c.kind})`);
    for (const f of c.findings) {
      const a = findingAcceptance(f.rule, c.path, accept);
      L.push(softenAccepted(`     • [${f.severity}] ${cleanMsg(f.message)}${f.line ? ` (line ${f.line})` : ""}`, a) + acceptTag(a) + confTag(f));
    }
  }
  return L;
}

/** The "CONFIG & HOOKS" block — settings.json things your agent loads automatically
 *  (hooks, apiKeyHelper, env, permissions, marketplaces). Grouped by file, worst-
 *  severity marker per file. Empty when no settings risks found. */
function configSection(report: ManifestReport, accept?: AcceptCtx): string[] {
  if (report.settingsRisks.length === 0) return [];
  const byFile = new Map<string, LocatedFinding[]>();
  for (const h of report.settingsRisks) {
    const list = byFile.get(h.file) ?? [];
    list.push(h);
    byFile.set(h.file, list);
  }
  const risky = report.settingsRisks.filter((h) => h.severity !== "info").length;
  const L: string[] = ["", `CONFIG & HOOKS — settings your agent loads automatically${risky ? `  (${risky} risky)` : ""}`];
  for (const [file, fs] of byFile) {
    const worst = fs.some((f) => f.severity === "error") ? redBold("✗") : fs.some((f) => f.severity === "warning") ? yellow("⚠") : dim("ℹ");
    L.push("", `  ${worst} ${file}`);
    for (const f of fs) {
      const a = findingAcceptance(f.rule, file, accept);
      L.push(softenAccepted(`     • [${f.severity}] ${cleanMsg(f.message)}${f.line ? ` (line ${f.line})` : ""}`, a) + acceptTag(a) + confTag(f));
    }
  }
  return L;
}

/** Render the agent-skill manifest as the human "loadout" screen. */
export function renderManifest(report: ManifestReport, accept?: AcceptCtx): string {
  const { rows } = report;
  if (rows.length === 0 && report.settingsRisks.length === 0 && report.contextFiles.length === 0) {
    return `Preflight · manifest\n${report.root}\n\nNo agent skills found (.claude/skills, commands, agents, or SKILL.md).`;
  }
  if (rows.length === 0) {
    // No skills, but context/settings risks are present — still worth surfacing.
    return [
      `preflight · ${summaryLine(report)}`,
      report.root,
      ...contextSection(report, accept),
      ...configSection(report, accept),
      "",
    ].join("\n");
  }

  const nameW = Math.max(6, ...rows.map((r) => (r.name ?? r.path).length));
  const scopeW = Math.max(14, ...rows.map((r) => r.scopeLabel.length));
  const showWhere = rows.some((r) => r.origin);
  const whereHdr = showWhere ? `${pad("WHERE", 8)}  ` : "";
  const L: string[] = [];

  L.push(`preflight · ${summaryLine(report)}`);
  L.push(report.root);
  L.push("");
  L.push("AGENT LOADOUT — what your agent is carrying");
  L.push(
    `  ${pad("SKILL", nameW)}  ${pad("SCOPE", scopeW)}  ${whereHdr}${pad("ALWAYS", 7)}  ${pad("ON-DEMAND", 9)}  CHECK`
  );
  L.push(`  ${"─".repeat(nameW + scopeW + (showWhere ? 10 : 0) + 7 + 9 + 6 + 12)}`);
  for (const r of rows) {
    const flag = r.errorCount ? " ⚠" : "  ";
    const where = showWhere ? `${pad(r.origin ?? "", 8)}  ` : "";
    L.push(
      `  ${pad((r.name ?? r.path) + flag, nameW + 2)}${pad(r.scopeLabel, scopeW)}  ${where}${pad(
        tok(r.alwaysTokens) + "t",
        7
      )}  ${pad(tok(r.onDemandTokens) + "t", 9)}  ${checkLabel(r)}`
    );
  }
  L.push("");
  L.push(
    `  always-on footprint  ~${tok(report.alwaysTotal)}t every prompt   (${rows.length} skill description${
      rows.length > 1 ? "s" : ""
    })`
  );
  L.push(`  full-load footprint  ~${tok(report.onDemandTotal)}t if every body loads`);

  const flagged = rows.filter((r) => flatFindings(r).length > 0);
  if (flagged.length) {
    L.push("");
    L.push(`NEEDS ATTENTION  (${flagged.length})`);
    for (const r of flagged) {
      L.push("");
      L.push(`  ${r.errorCount ? "✗" : "⚠"} ${r.name ?? r.path}      ${r.path}`);
      for (const { file, finding: f } of flatFindings(r)) {
        const where = file !== r.path ? `${file}: ` : "";
        const a = findingAcceptance(f.rule, locatedPath(r, file), accept);
        L.push(
          softenAccepted(`     • [${f.severity}] ${where}${cleanMsg(f.message)}${f.line ? ` (line ${f.line})` : ""}`, a) +
            acceptTag(a) +
            confTag(f)
        );
      }
      L.push(`     → preflight check ${r.name ?? r.path}`);
    }
  }

  const clean = rows.filter((r) => flatFindings(r).length === 0).map((r) => r.name ?? r.path);
  if (clean.length) {
    L.push("");
    L.push(`CLEAN  (${clean.length})  ${clean.join(" · ")}`);
  }

  const collisions = detectCollisions(rows);
  const ambiguities = detectAmbiguities(rows);
  if (collisions.length || ambiguities.length) {
    L.push("");
    L.push(`CONFLICTS  (${collisions.length + ambiguities.length})`);
    for (const c of collisions) {
      L.push("");
      if (c.sameScope) {
        L.push(`  ⚠ ${c.shadowed.length} skills named "${c.name}" in the same scope — resolution is unspecified`);
        for (const s of c.shadowed) L.push(`       ${s.path}`);
      } else {
        const losers = c.shadowed.map((s) => s.origin).join("/");
        L.push(`  ⚠ name "${c.name}" — ${c.winner!.origin} shadows ${losers} (only the ${c.winner!.origin} one runs)`);
        L.push(`       wins:     ${c.winner!.path}  (${c.winner!.origin})`);
        for (const s of c.shadowed) L.push(`       shadowed: ${s.path}  (${s.origin})`);
      }
    }
    for (const a of ambiguities) {
      L.push("");
      L.push(
        `  ⚠ "${a.a.name}" ↔ "${a.b.name}" — overlapping descriptions (${Math.round(
          a.similarity * 100
        )}%); the agent may pick either`
      );
    }
  }

  L.push(...contextSection(report, accept));
  L.push(...configSection(report, accept));

  L.push("");
  L.push("─".repeat(78));
  L.push("Footprint is static (descriptions load always, bodies on demand — not every");
  L.push(dim("prompt). Scope is what each skill DECLARES; prose can instruct more. Checks find"));
  L.push(dim("known-bad patterns — they don't certify a skill safe."));
  return L.join("\n");
}

/** Render the installed-plugin audit. */
export function renderPlugins(plugins: import("./plugins.js").PluginInfo[]): string {
  if (plugins.length === 0) return "No installed plugins found (~/.claude/plugins).";

  const need = plugins.filter((p) => p.errorCount || p.warnCount).length;
  const mark = plugins.some((p) => p.errorCount) ? redBold("✗") : need ? yellow("⚠") : green("✓");
  const markets = [...new Set(plugins.map((p) => p.marketplace))];
  const L: string[] = [
    `preflight · ${mark} ${plugins.length} plugin${plugins.length === 1 ? "" : "s"} · ${
      need ? `${need} need${need === 1 ? "s" : ""} attention` : "all clean"
    } · ${markets.length} marketplace${markets.length === 1 ? "" : "s"}`,
    "",
  ];

  const nameW = Math.max(6, ...plugins.map((p) => p.name.length));
  const srcW = Math.max(8, ...plugins.map((p) => p.source.length));
  const scopeW = Math.max(5, ...plugins.map((p) => p.scopes.join("+").length));
  L.push("INSTALLED PLUGINS");
  for (const p of plugins) {
    const bundles = [
      p.skills ? `${p.skills} skill${p.skills === 1 ? "" : "s"}` : "",
      p.commands ? `${p.commands} cmd` : "",
      p.agents ? `${p.agents} agent` : "",
      p.hasMcp ? "MCP" : "",
      p.hasHooks ? "hooks" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const check =
      (p.errorCount ? `✗ ${p.errorCount + p.warnCount}` : p.warnCount ? `⚠ ${p.warnCount}` : "✓ clean") +
      (p.enabled ? "" : "  (disabled)");
    L.push(`  ${pad(p.name, nameW)}  ${pad(p.source, srcW)}  ${pad(p.scopes.join("+") || "user", scopeW)}  ${pad(bundles, 24)}  ${check}`);
  }

  const flagged = plugins.filter((p) => p.errorCount || p.warnCount);
  if (flagged.length) {
    L.push("");
    L.push(`NEEDS ATTENTION  (${flagged.length})`);
    for (const p of flagged) {
      L.push("");
      const where = p.projectPaths.length ? `  [${p.projectPaths.join(", ")}]` : "";
      L.push(`  ${p.errorCount ? "✗" : "⚠"} ${p.name}  (${p.source} · ${p.scopes.join("+") || "user"})${where}`);
      // show the real findings, not the info-level "runs hooks on …" transparency line
      for (const { file, finding: f } of p.findings.filter((x) => x.finding.severity !== "info")) {
        L.push(`     • [${f.severity}] ${file}: ${cleanMsg(f.message)}${f.line ? ` (line ${f.line})` : ""}` + confTag(f));
      }
    }
  }

  L.push("");
  L.push("─".repeat(78));
  L.push("Reads installed_plugins.json and scans each install: bundled skills, root .mcp.json");
  L.push("and plugin.json mcpServers, hooks.json and plugin.json hooks (incl. invoked scripts).");
  L.push("A clean scan means no known-bad patterns were found — not a guarantee the plugin is safe.");
  return L.join("\n");
}

/** Compact one-line-per-skill listing of what's installed. */
export function renderList(report: ManifestReport): string {
  const { rows } = report;
  if (rows.length === 0) {
    return (
      "No agent skills installed.\n\n" +
      "Try:  preflight add anthropics/skills --dry-run   — scan a repo's skills, install nothing"
    );
  }
  const nameW = Math.max(4, ...rows.map((r) => (r.name ?? r.path).length));
  const scopeW = Math.max(10, ...rows.map((r) => r.scopeLabel.length));
  const showWhere = rows.some((r) => r.origin);
  const lines: string[] = [`preflight · ${summaryLine(report)}`, ""];
  for (const r of rows) {
    const where = showWhere ? `${pad(r.origin ?? "", 8)}  ` : "";
    lines.push(`  ${pad(r.name ?? r.path, nameW)}  ${pad(r.scopeLabel, scopeW)}  ${where}${checkLabel(r)}`);
  }
  const nConflict = detectCollisions(rows).length + detectAmbiguities(rows).length;
  if (nConflict) {
    lines.push(
      "",
      `  ⚠ ${nConflict} conflict(s) — run \`preflight manifest${showWhere ? " --all" : ""}\` for details`
    );
  }
  return lines.join("\n");
}

/** Render a single skill's detailed check view (the manifest drill-in). */
export function renderCheck(row: SkillRow, accept?: AcceptCtx): string {
  const s = row.scope;
  const L: string[] = [];
  L.push(`Preflight · check — ${row.name ?? row.path}`);
  L.push(row.path);
  L.push("");
  L.push(`  ${row.name ?? row.path}${s.description ? ` — ${s.description}` : ""}`);

  const health = skillHealth(row);
  const vcolor = health.verdict === "healthy" ? green : health.verdict === "needs attention" ? yellow : redBold;
  const vmark = vcolor(health.verdict === "healthy" ? "✓" : health.verdict === "needs attention" ? "⚠" : "✗");
  // "healthy" overstates what a static scan proves — it found nothing, which isn't the same
  // as safe. Word the verdict as what was actually checked.
  const vlabel = health.verdict === "healthy" ? "no known risky patterns" : health.verdict;
  L.push("");
  L.push(`HEALTH: ${vmark} ${vcolor(vlabel)}`);
  for (const d of health.dims) {
    L.push(`  ${hmark(d.status)} ${pad(d.key, 9)} ${d.note}`);
  }

  L.push("");
  L.push("SCOPE (declared)");
  if (!s.declaredTools) {
    L.push("  (no allowed-tools — may inherit the session's full tool access)");
  } else {
    L.push(`  tools:    ${s.tools.map((t) => t.raw).join(", ") || "(none)"}`);
    if (s.broad) {
      L.push(`  ⚠ broad:  ${s.broadGrants.join(", ")}  — unrestricted; can act beyond this skill's job`);
    }
  }
  if (s.mcpServers.length) L.push(`  MCP:      ${s.mcpServers.join(", ")}`);
  if (s.referencedScripts.length) {
    L.push(`  scripts:  ${s.referencedScripts.join(", ")}  (runs bundled code — review it)`);
  }

  L.push("");
  L.push("FOOTPRINT");
  L.push(`  ~${tok(row.alwaysTokens)}t always     name + description, loaded every prompt`);
  L.push(`  ~${tok(row.onDemandTokens)}t on demand  full body, loaded when the skill is invoked`);

  const b = row.bundle;
  if (b.scripts.length || b.otherFiles) {
    L.push("");
    const other = b.otherFiles ? `, ${b.otherFiles} other file${b.otherFiles > 1 ? "s" : ""}` : "";
    L.push(`BUNDLED FILES (${b.scripts.length} scanned${other})`);
    const pathW = Math.max(20, ...b.scripts.map((sc) => sc.path.length)) + 2; // grow to fit long paths
    for (const sc of b.scripts) {
      const errs = sc.findings.filter((f) => f.severity === "error").length;
      const st = errs
        ? `✗ ${sc.findings.length} issue${sc.findings.length > 1 ? "s" : ""}`
        : sc.findings.length
          ? `⚠ ${sc.findings.length} issue${sc.findings.length > 1 ? "s" : ""}`
          : "✓ clean";
      L.push(`  ${pad(sc.path, pathW)}${pad(bytes(sc.bytes), 9)}  ${st}`);
    }
  }

  const flat = flatFindings(row);
  L.push("");
  if (flat.length === 0) {
    L.push("FINDINGS (0)");
    L.push("  ✓ nothing flagged — but a clean scan means nothing was found, not that");
    L.push("    nothing is there; scope above is declared-only.");
  } else {
    L.push(`FINDINGS (${flat.length})`);
    for (const { file, finding: f } of flat) {
      const mark = f.severity === "error" ? "✗" : f.severity === "warning" ? "⚠" : "ℹ";
      const where = file !== row.path ? ` in ${bold(file)}` : "";
      const a = findingAcceptance(f.rule, locatedPath(row, file), accept);
      L.push("");
      L.push(
        softenAccepted(
          `  ${sev(f.severity, `${mark} [${f.severity}]`)} ${bold(f.rule)}${f.line ? `  (line ${f.line})` : ""}${where}`,
          a
        ) + acceptTag(a) + confTag(f)
      );
      L.push(softenAccepted(`    ${cleanMsg(f.message)}`, a));
      if (f.suggestion) L.push(`    ${cyan(`→ ${f.suggestion}`)}`);
    }
  }
  return L.join("\n");
}

/** Compact per-skill findings list for the add gate and dry-run — shows the user
 *  WHY a skill is blocked inline, instead of leaving `--force` as the only visible
 *  way forward. Points each skill at `preflight check <path>` for the full report. */
export function renderBlockedFindings(
  rows: SkillRow[],
  pathFor?: (r: SkillRow) => string | undefined,
  acceptFor?: (r: SkillRow) => (file: string, rule: string) => { accepted?: string; acceptStale?: boolean }
): string {
  const L: string[] = [];
  for (const r of rows) {
    const fs = flatFindings(r);
    if (!fs.length) continue;
    const annotate = acceptFor?.(r);
    L.push(`  ${bold(r.name ?? r.path)}  (${fs.length} finding${fs.length > 1 ? "s" : ""})`);
    for (const { file, finding: f } of fs) {
      const mark = f.severity === "error" ? "✗" : f.severity === "warning" ? "⚠" : "ℹ";
      // Always name the file for consistency — SKILL.md: like a bundle's scripts/x.py:
      // (a finding in the skill's own file carries the full path; show just the basename).
      const where = file === r.path ? basename(file) : file;
      const a = annotate?.(file, f.rule) ?? {};
      L.push(
        softenAccepted(
          `     ${sev(f.severity, `${mark} [${f.severity}]`)} ${where}: ${cleanMsg(f.message)}${f.line ? ` (line ${f.line})` : ""}`,
          a
        ) + acceptTag(a) + confTag(f)
      );
    }
    const p = pathFor?.(r);
    if (p) L.push(cyan(`     → inspect: preflight check ${p}`));
  }
  return L.join("\n");
}

/** Tag each of a skill's findings (its own + bundled scripts') with acceptance status,
 *  so JSON consumers see `accepted`/`acceptStale` next to the finding they belong to. */
function annotatedRowFindings(row: SkillRow, accept?: AcceptCtx): {
  findings: Array<LocatedFinding | object>;
  bundle: object;
} {
  // Always emit an explicit `confidence` in JSON (default "high"), matching SARIF's
  // properties.confidence — so consumers can gate on it without guessing that a missing field = high.
  const tag = (file: string, f: { rule: string }): object => ({
    ...f,
    confidence: (f as { confidence?: string }).confidence ?? "high",
    ...findingAcceptance(f.rule, locatedPath(row, file), accept),
  });
  return {
    findings: row.findings.map((f) => tag(row.path, f) as LocatedFinding),
    bundle: {
      ...row.bundle,
      scripts: row.bundle.scripts.map((sc) => ({ ...sc, findings: sc.findings.map((f) => tag(sc.path, f)) })),
    },
  };
}

/** Machine-readable single-skill check. */
export function renderCheckJson(row: SkillRow, accept?: AcceptCtx): string {
  const { findings, bundle } = annotatedRowFindings(row, accept);
  return JSON.stringify(
    {
      path: row.path,
      name: row.name,
      health: skillHealth(row),
      scope: {
        label: row.scopeLabel,
        declaredTools: row.scope.declaredTools,
        tools: row.scope.tools.map((t) => t.raw),
        broad: row.scope.broad,
        broadGrants: row.scope.broadGrants,
        mcpServers: row.scope.mcpServers,
        referencedScripts: row.scope.referencedScripts,
      },
      alwaysTokens: row.alwaysTokens,
      onDemandTokens: row.onDemandTokens,
      findings,
      bundle,
    },
    null,
    2
  );
}

/** Machine-readable manifest. */
export function renderJson(report: ManifestReport, accept?: AcceptCtx): string {
  return JSON.stringify(
    {
      root: report.root,
      alwaysTotal: report.alwaysTotal,
      onDemandTotal: report.onDemandTotal,
      conflicts: analyzeConflicts(report.rows),
      skills: report.rows.map((r) => {
        const { findings, bundle } = annotatedRowFindings(r, accept);
        return {
          path: r.path,
          name: r.name,
          scope: {
            label: r.scopeLabel,
            declaredTools: r.scope.declaredTools,
            tools: r.scope.tools.map((t) => t.raw),
            broad: r.scope.broad,
            broadGrants: r.scope.broadGrants,
            mcpServers: r.scope.mcpServers,
            referencedScripts: r.scope.referencedScripts,
          },
          alwaysTokens: r.alwaysTokens,
          onDemandTokens: r.onDemandTokens,
          findings,
          bundle,
        };
      }),
      // config/hook/MCP findings (settings.json, .mcp.json) and always-on context
      // (CLAUDE.md, rules) — the same findings SARIF and the exit code include. These
      // were missing, so a JSON consumer saw a clean project with e.g. a curl|sh hook.
      config: report.settingsRisks.map((h) => ({ ...h, ...findingAcceptance(h.rule, h.file, accept) })),
      context: report.contextFiles.map((c) => ({
        path: c.path,
        kind: c.kind,
        alwaysTokens: c.alwaysTokens,
        findings: c.findings.map((f) => ({ ...f, ...findingAcceptance(f.rule, c.path, accept) })),
      })),
    },
    null,
    2
  );
}
