import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";

export type SpawnRunner = (
  command: string,
  args: string[],
  cwd: string,
) => Pick<SpawnSyncReturns<Buffer | string>, "status" | "error" | "signal">;

export function resolveLocalTool(
  toolName: string,
  projectRoot: string,
): { command: string; prefixArgs: string[] } {
  const binName = process.platform === "win32" ? `${toolName}.cmd` : toolName;
  const localBin = resolve(projectRoot, "node_modules", ".bin", binName);
  if (existsSync(localBin)) {
    return { command: localBin, prefixArgs: [] };
  }
  return { command: "bunx", prefixArgs: [toolName] };
}

export function defaultSpawnRunner(
  command: string,
  args: string[],
  cwd: string,
): Pick<SpawnSyncReturns<Buffer | string>, "status" | "error" | "signal"> {
  return spawnSync(command, args, { cwd, stdio: "inherit", shell: false });
}

export function runToolWithArgs(
  toolName: string,
  args: string[],
  cwd: string,
  runner: SpawnRunner = defaultSpawnRunner,
): void {
  const { command, prefixArgs } = resolveLocalTool(toolName, cwd);
  const fullArgs = [...prefixArgs, ...args];
  const result = runner(command, fullArgs, cwd);

  if (result.error) {
    throw new Error(`Failed to execute ${toolName} (${command}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const reason =
      result.status !== null
        ? `exit code ${result.status}`
        : `signal ${result.signal ?? "unknown"}`;
    throw new Error(`Tool ${toolName} failed with ${reason}`);
  }
}
