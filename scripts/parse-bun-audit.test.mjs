import test from "node:test";
import assert from "node:assert/strict";
import { parseBunAuditReport, formatSummaryMarkdown } from "./parse-bun-audit.mjs";

test("fails closed on empty output even with exit code 0", () => {
  const res = parseBunAuditReport("", 0);
  assert.equal(res.ok, false);
  assert.match(res.error, /empty output/i);
});

test("fails closed on scanner crash with empty output", () => {
  const res = parseBunAuditReport("   \n", 1);
  assert.equal(res.ok, false);
  assert.match(res.error, /exited with code 1/i);
});

test("fails closed on unparseable JSON", () => {
  const res = parseBunAuditReport("not-json {", 1);
  assert.equal(res.ok, false);
  assert.match(res.error, /Failed to parse/i);
});

test("fails closed on error payload object", () => {
  const res = parseBunAuditReport(JSON.stringify({ error: "registry unreachable" }), 1);
  assert.equal(res.ok, false);
  assert.match(res.error, /error payload/i);
});

test("fails closed on unrecognized top-level schema", () => {
  const res = parseBunAuditReport(JSON.stringify({ unexpected: "string" }), 0);
  assert.equal(res.ok, false);
  assert.match(res.error, /Unrecognized bun audit report schema/i);
});

test("fails closed when empty object {} is paired with non-zero exit code", () => {
  const res = parseBunAuditReport("{}", 2);
  assert.equal(res.ok, false);
  assert.match(res.error, /exited with code 2/i);
});

test("passes on clean bun audit {} with exit code 0", () => {
  const res = parseBunAuditReport("{}", 0);
  assert.equal(res.ok, true);
  assert.equal(res.findings, 0);
  assert.equal(res.counts.high, 0);
  assert.equal(res.counts.critical, 0);
});

test("passes on moderate/low findings only", () => {
  const report = {
    pkgA: [{ severity: "moderate", title: "mod" }],
    pkgB: [{ severity: "low", title: "low" }],
  };
  const res = parseBunAuditReport(JSON.stringify(report), 1);
  assert.equal(res.ok, true);
  assert.equal(res.counts.moderate, 1);
  assert.equal(res.counts.low, 1);
});

test("warns on high severity vulnerabilities by default and fails when failOnHigh is true", () => {
  const report = {
    pkgA: [{ severity: "high", title: "high vuln" }],
  };
  const warnRes = parseBunAuditReport(JSON.stringify(report), 1);
  assert.equal(warnRes.ok, true);
  assert.equal(warnRes.counts.high, 1);
  assert.equal(warnRes.warnings.length, 1);
  assert.match(warnRes.warnings[0], /1 high/i);

  const strictRes = parseBunAuditReport(JSON.stringify(report), 1, { failOnHigh: true });
  assert.equal(strictRes.ok, false);
  assert.equal(strictRes.counts.high, 1);
  assert.match(strictRes.error, /1 high/i);
});

test("fails on critical vulnerabilities (npm metadata format)", () => {
  const report = {
    metadata: {
      vulnerabilities: { critical: 1, high: 2, moderate: 0, low: 0, info: 0 },
    },
  };
  const res = parseBunAuditReport(JSON.stringify(report), 1);
  assert.equal(res.ok, false);
  assert.equal(res.counts.critical, 1);
  assert.equal(res.counts.high, 2);
});

test("formatSummaryMarkdown renders severity table", () => {
  const md = formatSummaryMarkdown({ critical: 0, high: 1, moderate: 2, low: 3, info: 0 });
  assert.match(md, /\| High \| 1 \|/);
  assert.match(md, /\| Moderate \| 2 \|/);
});
