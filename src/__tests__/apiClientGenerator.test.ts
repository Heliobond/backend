import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateApiClient } from "../lib/apiClientGenerator";

describe("generateApiClient atomic staging (#1031)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "heliobond-atomic-gen-"));
    writeFileSync(
      join(root, "openapi.json"),
      JSON.stringify({ openapi: "3.0.3", info: { title: "Test", version: "1.2.3" }, paths: {} }),
      "utf-8",
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves existing generated files byte-identical when type generation fails", () => {
    const clientRoot = join(root, "packages", "api-client");
    const srcDir = join(clientRoot, "src");
    mkdirSync(srcDir, { recursive: true });
    const existingTypes = "export interface paths { '/existing': {}; }\n";
    const existingIndex = "export const existing = true;\n";
    writeFileSync(join(srcDir, "types.ts"), existingTypes, "utf-8");
    writeFileSync(join(srcDir, "index.ts"), existingIndex, "utf-8");

    expect(() =>
      generateApiClient({
        projectRoot: root,
        specPath: join(root, "openapi.json"),
        clientPackageRoot: clientRoot,
        runCommand: (cmd) => {
          if (cmd.includes("openapi-typescript")) {
            throw new Error("simulated openapi-typescript failure");
          }
        },
      }),
    ).toThrow("simulated openapi-typescript failure");

    expect(readFileSync(join(srcDir, "types.ts"), "utf-8")).toBe(existingTypes);
    expect(readFileSync(join(srcDir, "index.ts"), "utf-8")).toBe(existingIndex);
  });

  it("atomically replaces existing output when all steps succeed", () => {
    const clientRoot = join(root, "packages", "api-client");
    mkdirSync(join(clientRoot, "src"), { recursive: true });
    writeFileSync(join(clientRoot, "src", "stale.ts"), "stale", "utf-8");

    generateApiClient({
      projectRoot: root,
      specPath: join(root, "openapi.json"),
      clientPackageRoot: clientRoot,
      runCommand: (cmd) => {
        const match = cmd.match(/-o\s+([^\s]+)/);
        if (match) {
          writeFileSync(match[1], "export interface paths {}\n", "utf-8");
        }
      },
    });

    expect(existsSync(join(clientRoot, "src", "stale.ts"))).toBe(false);
    expect(readFileSync(join(clientRoot, "src", "types.ts"), "utf-8")).toBe(
      "export interface paths {}\n",
    );
    expect(JSON.parse(readFileSync(join(clientRoot, "package.json"), "utf-8")).version).toBe(
      "1.2.3",
    );
  });
});
