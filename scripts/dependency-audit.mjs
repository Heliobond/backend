import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const counts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };

try {
  const { stdout, stderr, status, signal, error } = spawnSync(
    "bun",
    ["audit", "--json", "--audit-level=critical"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );

  const reportPath = process.argv[2];
  if (reportPath && stdout) writeFileSync(reportPath, stdout);
  if (stderr) process.stderr.write(stderr);
  if (error) throw error;
  if (status !== 0 && status !== 1) {
    throw new Error(`bun audit exited with ${signal ?? status}`);
  }

  const report = JSON.parse(stdout);
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error("Expected a package-to-advisories map");
  }

  for (const [name, advisories] of Object.entries(report)) {
    if (!Array.isArray(advisories) || advisories.length === 0) {
      throw new Error(`Invalid advisory list for ${name}`);
    }
    for (const advisory of advisories) {
      const severity = advisory?.severity;
      if (
        !Object.hasOwn(counts, severity) ||
        !Number.isInteger(advisory.id) ||
        typeof advisory.vulnerable_versions !== "string"
      ) {
        throw new Error(`Invalid advisory for ${name}`);
      }
      counts[severity]++;
    }
  }

  if (status === 1 && counts.critical === 0) {
    throw new Error("bun audit exited unsuccessfully without reporting critical findings");
  }

  const summary = [
    "## Dependency Audit",
    "",
    "| Severity | Count |",
    "| --- | ---: |",
    ...Object.entries(counts).map(([severity, count]) => `| ${severity} | ${count} |`),
    "",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);

  if (counts.high) console.warn(`::warning::Found ${counts.high} high dependency vulnerabilities`);
  if (counts.critical) {
    throw new Error(`Found ${counts.critical} critical dependency vulnerabilities`);
  }
} catch (error) {
  const message = error.message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.error(`::error::Dependency audit failed: ${message}`);
  process.exitCode = 1;
}
