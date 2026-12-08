import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToolWithArgs, type SpawnRunner } from "../lib/apiClientExec";

describe("runToolWithArgs argument-based execution (#1032)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "heliobond space path "));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves exact paths containing spaces as discrete arguments without shell splitting", () => {
    const specPath = join(root, "my openapi spec.json");
    const outPath = join(root, "packages", "api client", "src", "types.ts");
    mkdirSync(join(root, "packages", "api client", "src"), { recursive: true });
    writeFileSync(specPath, "{}", "utf-8");

    const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
    const mockRunner: SpawnRunner = (command, args, cwd) => {
      calls.push({ command, args, cwd });
      return { status: 0, error: undefined, signal: null };
    };

    runToolWithArgs("openapi-typescript", [specPath, "-o", outPath], root, mockRunner);

    expect(calls).toHaveLength(1);
    expect(calls[0].cwd).toBe(root);
    expect(calls[0].args).toContain(specPath);
    expect(calls[0].args).toContain(outPath);
    expect(calls[0].args.slice(-3)).toEqual([specPath, "-o", outPath]);
  });

  it("throws a clear error when the tool exits with a non-zero status code", () => {
    const failingRunner: SpawnRunner = () => ({ status: 2, error: undefined, signal: null });
    expect(() =>
      runToolWithArgs("prettier", ["--write", "src/index.ts"], root, failingRunner),
    ).toThrow("Tool prettier failed with exit code 2");
  });

  it("throws a clear error when spawning the tool fails", () => {
    const errorRunner: SpawnRunner = () => ({
      status: null,
      error: new Error("ENOENT"),
      signal: null,
    });
    expect(() =>
      runToolWithArgs("openapi-typescript", ["openapi.json"], root, errorRunner),
    ).toThrow("Failed to execute openapi-typescript");
  });
});
