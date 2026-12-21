const { execFileSync } = require("node:child_process");
const { readdirSync } = require("node:fs");
const { resolve } = require("node:path");

const discovered = new Set(
  JSON.parse(
    execFileSync(
      process.execPath,
      [require.resolve("jest/bin/jest"), "--listTests", "--runInBand", "--json"],
      { encoding: "utf8" },
    ),
  ),
);

const missing = readdirSync("src", { recursive: true })
  .filter((file) => /(?:^|\/)__tests__\/(?:.*\/)?[^/]+\.(?:test|spec)\.ts$/.test(file))
  .filter((file) => !discovered.has(resolve("src", file)));

if (missing.length) {
  console.error("Jest did not discover these suites:\n" + missing.join("\n"));
  process.exitCode = 1;
}
