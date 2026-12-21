#!/usr/bin/env bash
set -euo pipefail

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/tools"
cp .github/release-tools/package.json "$scratch/tools/"
npm install --prefix "$scratch/tools" --include=dev \
  --ignore-scripts --package-lock=false --no-audit --no-fund
cp .releaserc.json "$scratch"
cd "$scratch"

git init -q -b main
git config user.name "Release dry run"
git config user.email "release-dry-run@example.com"
git add .releaserc.json
git -c commit.gpgsign=false commit -qm "chore: initial release"
git -c tag.gpgsign=false tag v1.0.0
git -c commit.gpgsign=false commit --allow-empty -qm "fix: validate the release pipeline"
git clone -q --bare . "$scratch/remote.git"

# Run on the scratch repository's main branch, even inside a pull request job.
env -u GITHUB_ACTIONS -u CI node --input-type=module - "$scratch/tools/node_modules/.bin/semantic-release" <<'JS'
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const cli = pathToFileURL(realpathSync(process.argv[2]));
const require = createRequire(cli);
const { default: release } = await import(new URL("../index.js", cli));
const config = JSON.parse(readFileSync(".releaserc.json", "utf8"));

const pluginNames = config.plugins.map((plugin) => Array.isArray(plugin) ? plugin[0] : plugin);
assert.deepEqual(pluginNames, [
  "@semantic-release/commit-analyzer",
  "@semantic-release/release-notes-generator",
  "@semantic-release/github",
]);
for (const name of pluginNames) {
  await import(pathToFileURL(require.resolve(name)));
}

// GitHub's verifyConditions requires a write token even in dry-run mode.
const result = await release({
  dryRun: true,
  noCi: true,
  repositoryUrl: pathToFileURL(realpathSync("remote.git")).href,
  plugins: config.plugins.slice(0, -1),
});
assert.equal(result.nextRelease.version, "1.0.1");
assert.match(result.nextRelease.notes, /validate the release pipeline/);
JS
test -z "$(git tag --list v1.0.1)"
