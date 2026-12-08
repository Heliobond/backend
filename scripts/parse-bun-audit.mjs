#!/usr/bin/env node
/**
 * Fail-closed parser and policy gate for `bun audit --json` output (#852).
 *
 * Guarantees:
 * - Scanner crashes, missing files, empty output, invalid JSON, error payloads,
 *   and unrecognized schemas always fail the check (never treated as 0 vulns).
 * - Clean scans (`{}` with exit code 0, or valid `metadata.vulnerabilities` with
 *   0 high/critical) pass with an explicit summary.
 * - `critical` severity findings fail the gate; `high` severity findings emit
 *   `::warning::` by default (or fail when `--fail-on-high` is passed), matching README.md.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEVERITY_KEYS = ["critical", "high", "moderate", "low", "info"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse and validate raw `bun audit --json` stdout along with the scanner exit code.
 *
 * @param {string} rawText
 * @param {number} exitCode
 * @returns {{ ok: boolean, counts: Record<string, number>, error?: string, findings: number }}
 */
export function parseBunAuditReport(rawText, exitCode = 0, options = {}) {
  const { failOnHigh = false } = options;
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };

  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    return {
      ok: false,
      counts,
      findings: 0,
      error:
        exitCode !== 0
          ? `bun audit exited with code ${exitCode} and produced empty output`
          : "bun audit produced empty output; cannot verify dependencies were scanned",
    };
  }

  let report;
  try {
    report = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      counts,
      findings: 0,
      error: `Failed to parse bun audit JSON output (exit code ${exitCode}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isPlainObject(report)) {
    return {
      ok: false,
      counts,
      findings: 0,
      error: "Unrecognized bun audit report schema: expected top-level JSON object",
    };
  }

  if ("error" in report && report.error !== undefined && report.error !== null) {
    const detail =
      typeof report.error === "string" ? report.error : JSON.stringify(report.error);
    return {
      ok: false,
      counts,
      findings: 0,
      error: `bun audit returned an error payload: ${detail}`,
    };
  }

  // Format A: npm-audit compatible `{ metadata: { vulnerabilities: { critical, high, ... } } }`
  if ("metadata" in report) {
    const vulns = report.metadata?.vulnerabilities;
    if (!isPlainObject(vulns)) {
      return {
        ok: false,
        counts,
        findings: 0,
        error: "Unrecognized bun audit report schema: metadata.vulnerabilities must be an object",
      };
    }
    for (const key of SEVERITY_KEYS) {
      if (vulns[key] !== undefined) {
        if (typeof vulns[key] !== "number" || !Number.isFinite(vulns[key]) || vulns[key] < 0) {
          return {
            ok: false,
            counts,
            findings: 0,
            error: `Invalid vulnerability count for severity "${key}"`,
          };
        }
        counts[key] = vulns[key];
      }
    }
  } else {
    // Format B: bun audit `{ [packageName]: Advisory[] }` (or `{}` when clean)
    const entries = Object.entries(report);
    if (entries.length === 0 && exitCode !== 0) {
      return {
        ok: false,
        counts,
        findings: 0,
        error: `bun audit exited with code ${exitCode} and reported no advisories (scanner failure)`,
      };
    }
    for (const [pkg, advisories] of entries) {
      if (!Array.isArray(advisories)) {
        return {
          ok: false,
          counts,
          findings: 0,
          error: `Unrecognized bun audit report schema: expected advisory array for "${pkg}"`,
        };
      }
      for (const adv of advisories) {
        if (!isPlainObject(adv) || typeof adv.severity !== "string") {
          return {
            ok: false,
            counts,
            findings: 0,
            error: `Unrecognized advisory entry for "${pkg}": missing string severity`,
          };
        }
        const sev = adv.severity.toLowerCase();
        if (sev in counts) {
          counts[sev] += 1;
        }
      }
    }
  }

  const findings = SEVERITY_KEYS.reduce((sum, key) => sum + counts[key], 0);

  const warnings = [];
  if (counts.critical > 0) {
    return {
      ok: false,
      counts,
      findings,
      warnings,
      error: `Dependency audit failed: found ${counts.critical} critical and ${counts.high} high vulnerabilities (policy fails on critical)`,
    };
  }

  if (counts.high > 0) {
    if (failOnHigh) {
      return {
        ok: false,
        counts,
        findings,
        warnings,
        error: `Dependency audit failed: found ${counts.high} high vulnerabilities (--fail-on-high enabled)`,
      };
    }
    warnings.push(
      `Dependency audit found ${counts.high} high-severity vulnerabilities (warn-only policy; critical blocks)`,
    );
  }

  if (exitCode !== 0 && findings === 0) {
    return {
      ok: false,
      counts,
      findings,
      error: `bun audit exited with code ${exitCode} without reporting any vulnerabilities`,
    };
  }

  return { ok: true, counts, findings, warnings };
}

export function formatSummaryMarkdown(counts) {
  const lines = [
    "| Severity | Count |",
    "|----------|-------|",
    ...SEVERITY_KEYS.map(
      (sev) => `| ${sev.charAt(0).toUpperCase() + sev.slice(1)} | ${counts[sev] || 0} |`,
    ),
  ];
  return lines.join("\n") + "\n";
}

function runCli() {
  const args = process.argv.slice(2);
  const reportPath = args[0];
  const exitCodeRaw = args[1] ?? "0";
  const summaryIdx = args.indexOf("--summary");
  const summaryPath = summaryIdx !== -1 ? args[summaryIdx + 1] : undefined;
  const failOnHigh = args.includes("--fail-on-high");

  if (!reportPath) {
    console.error("::error::Usage: node scripts/parse-bun-audit.mjs <report-path> <exit-code> [--summary <path>]");
    process.exit(1);
  }

  const exitCode = Number.parseInt(exitCodeRaw, 10);
  if (Number.isNaN(exitCode)) {
    console.error(`::error::Invalid exit code argument: ${exitCodeRaw}`);
    process.exit(1);
  }

  if (!fs.existsSync(reportPath)) {
    console.error(`::error::Audit report file not found: ${reportPath} (bun audit exit code ${exitCode})`);
    process.exit(1);
  }

  const rawText = fs.readFileSync(reportPath, "utf8");
  const result = parseBunAuditReport(rawText, exitCode, { failOnHigh });

  if (summaryPath) {
    const md = formatSummaryMarkdown(result.counts);
    fs.appendFileSync(summaryPath, md + "\n", "utf8");
  }

  if (!result.ok) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }

  for (const w of result.warnings ?? []) {
    console.warn(`::warning::${w}`);
  }

  console.log(
    `Dependency audit passed: 0 critical, ${result.counts.high} high (warn-only), ${result.counts.moderate} moderate, ${result.counts.low} low, ${result.counts.info} info.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
