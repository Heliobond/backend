import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./dependency-audit.mjs", import.meta.url));

function runAudit(t, stdout, status) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mock = '#!/bin/sh\nprintf "%s" "$AUDIT_STDOUT"\nexit "$AUDIT_STATUS"\n';
  writeFileSync(join(dir, "bun"), mock, { mode: 0o755 });
  const report = join(dir, "report.json");
  const result = spawnSync(process.execPath, [script, report], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: dir + delimiter + process.env.PATH,
      GITHUB_STEP_SUMMARY: "",
      AUDIT_STDOUT: stdout,
      AUDIT_STATUS: String(status),
    },
  });

  if (stdout) assert.equal(readFileSync(report, "utf8"), stdout);
  return result;
}

function advisories(severity) {
  return JSON.stringify({ example: [{ id: 1, vulnerable_versions: "<2.0.0", severity }] });
}

test("a successful empty advisory map is a clean scan", (t) => {
  const result = runAudit(t, "{}", 0);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /\| critical \| 0 \|/);
});

test("high findings warn and critical findings block", (t) => {
  const high = runAudit(t, advisories("high"), 0);
  assert.equal(high.status, 0);
  assert.match(high.stderr, /::warning::/);

  const critical = runAudit(t, advisories("critical"), 1);
  assert.equal(critical.status, 1);
  assert.match(critical.stderr, /1 critical dependency vulnerabilities/);
});

for (const [description, stdout, status] of [
  ["empty output", "", 0],
  ["invalid JSON", "<html>", 0],
  ["an error object", '{"error":"service unavailable"}', 0],
  ["an incomplete advisory", '{"example":[{"severity":"high"}]}', 0],
  ["an unsuccessful clean scan", "{}", 1],
  ["an unsuccessful scan with only high findings", advisories("high"), 1],
  ["a scanner crash", "{}", 2],
]) {
  test(`fails on ${description}`, (t) => {
    const result = runAudit(t, stdout, status);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Dependency audit failed/);
  });
}
