#!/usr/bin/env tsx
/**
 * Generate the API client package from the OpenAPI spec.
 * This creates TypeScript types and a fetch client using openapi-typescript and openapi-fetch.
 * Usage: bun run api-client:generate
 */

import {
  mkdirSync,
  writeFileSync,
  existsSync,
  rmSync,
  readFileSync,
  mkdtempSync,
  renameSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, "..");
const specPath = resolve(projectRoot, "openapi.json");
const clientPackageRoot = resolve(projectRoot, "packages/api-client");
function runCommand(args: string[]): void {
  execFileSync("bunx", ["--no-install", ...args], { cwd: projectRoot, stdio: "inherit" });
}

function main(): void {
  mkdirSync(dirname(clientPackageRoot), { recursive: true });
  const staging = mkdtempSync(resolve(dirname(clientPackageRoot), ".api-client-"));
  const tmpRoot = resolve(staging, "next");
  const backup = resolve(staging, "previous");
  const tmpSrcDir = resolve(tmpRoot, "src");
  const lock = resolve(dirname(clientPackageRoot), ".api-client-publish-lock");

  try {
    // Ensure the spec exists
    if (!existsSync(specPath)) {
      console.error("❌ openapi.json not found. Run 'npm run openapi:export' first.");
      process.exitCode = 1;
      return;
    }

    // Build the entire client package in a temporary directory.
    mkdirSync(tmpSrcDir, { recursive: true });
    const tmpTypesPath = resolve(tmpSrcDir, "types.ts");
    const tmpIndexPath = resolve(tmpSrcDir, "index.ts");
    const tmpPackageJsonPath = resolve(tmpRoot, "package.json");
    const tmpTsconfigPath = resolve(tmpRoot, "tsconfig.json");

    console.log("📦 Generating API client package...");

    // Generate TypeScript types using openapi-typescript
    console.log("🔄 Generating TypeScript types...");
    runCommand(["openapi-typescript", specPath, "-o", tmpTypesPath]);

    // Create the main index.ts that exports the client
    const indexContent = `/**
 * Heliobond API Client
 * Auto-generated from OpenAPI spec. Do not edit manually.
 * Run 'bun run api-client:generate' in the backend to regenerate.
 */

import type { paths } from "./types.js";
import createClient, { type Middleware, type Client } from "openapi-fetch";

/**
 * Configuration options for the API client
 */
export interface ApiClientConfig {
  /** Base URL of the API (e.g., 'https://api.heliobond.com/v1') */
  baseUrl: string;
  /** Optional middleware for request/response interception */
  middleware?: Middleware[];
  /** Default headers to include with every request */
  headers?: Record<string, string>;
  /**
   * Custom fetch implementation.
   * Supply a mock or interceptor in tests; omit to use the platform default.
   */
  fetch?: NonNullable<Parameters<typeof createClient>[0]>["fetch"];
}

/**
 * Create a typed API client for the Heliobond backend
 * @param config - Client configuration
 * @returns Typed fetch client with full TypeScript support
 */
export function createApiClient(config: ApiClientConfig): Client<paths> {
  const client = createClient<paths>({
    baseUrl: config.baseUrl,
    headers: config.headers,
    fetch: config.fetch,
  });

  if (config.middleware) {
    config.middleware.forEach((mw) => client.use(mw));
  }

  return client;
}

/**
 * Default export for convenience
 */
export default createApiClient;

/**
 * Re-export types for consumers
 */
export type { paths } from "./types.js";
`;

    writeFileSync(tmpIndexPath, indexContent, "utf-8");

    // Create package.json for the client package. The version follows the spec.
    const specVersion = JSON.parse(readFileSync(specPath, "utf-8")).info.version as string;
    const packageJson = {
      name: "@heliobond/api-client",
      version: specVersion,
      description: "Type-safe API client for Heliobond backend",
      license: "Apache-2.0",
      type: "module",
      main: "dist/index.js",
      types: "dist/index.d.ts",
      exports: {
        ".": {
          types: "./dist/index.d.ts",
          default: "./dist/index.js",
        },
      },
      files: ["dist"],
      scripts: {
        build: "tsc",
        prepublishOnly: "npm run build",
      },
      peerDependencies: {
        "openapi-fetch": "^0.13.0",
      },
      devDependencies: {
        typescript: "^6.0.3",
        "openapi-fetch": "^0.13.0",
      },
      publishConfig: {
        registry: "https://npm.pkg.github.com/",
        access: "restricted",
      },
      repository: {
        type: "git",
        url: "https://github.com/heliobond/backend.git",
        directory: "packages/api-client",
      },
    };

    writeFileSync(tmpPackageJsonPath, JSON.stringify(packageJson, null, 2), "utf-8");

    // Create tsconfig.json for the client package
    const tsconfig = {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: ["ES2022"],
        outDir: "./dist",
        rootDir: "./src",
        strict: true,
        esModuleInterop: true,
        skipLibCheck: true,
        declaration: true,
        declarationMap: true,
        sourceMap: true,
        resolveJsonModule: true,
        isolatedModules: true,
        noEmit: false,
      },
      include: ["src/**/*"],
      exclude: ["node_modules", "dist"],
    };

    writeFileSync(tmpTsconfigPath, JSON.stringify(tsconfig, null, 2), "utf-8");

    // Create README for the client package
    const readme = `# @heliobond/api-client

Type-safe API client for the Heliobond backend, generated from the OpenAPI specification.

## Installation

\`\`\`bash
npm install @heliobond/api-client openapi-fetch
\`\`\`

## Usage

\`\`\`typescript
import { createApiClient } from "@heliobond/api-client";

const api = createApiClient({
  baseUrl: "https://api.heliobond.com/v1",
  headers: {
    "X-User-Id": "user-123", // For admin endpoints
  },
});

// Fully typed API calls
const projects = await api.GET("/projects");
const project = await api.GET("/projects/{id}", { params: { path: { id: 1 } } });
const portfolio = await api.GET("/portfolio/{address}", {
  params: { path: { address: "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR" } },
});
\`\`\`

## Regenerating

This package is auto-generated from the backend's OpenAPI spec. To regenerate:

1. In the backend repo: \`bun run openapi:export\`
2. Then: \`bun run api-client:generate\`
3. Then: \`bun run api-client:build\`
4. Then: \`bun run api-client:publish\` (requires npm auth)

## Versioning

The client version follows the backend's OpenAPI spec version (info.version).
`;

    writeFileSync(resolve(tmpRoot, "README.md"), readme, "utf-8");

    runCommand(["prettier", "--write", tmpTypesPath, tmpIndexPath]);

    // Stage on the same filesystem and serialize publication. If the second
    // rename fails, restore the previous package before releasing the lock.
    mkdirSync(lock);
    try {
      if (existsSync(clientPackageRoot)) renameSync(clientPackageRoot, backup);
      try {
        renameSync(tmpRoot, clientPackageRoot);
      } catch (error) {
        if (existsSync(backup)) renameSync(backup, clientPackageRoot);
        throw error;
      }
      rmSync(backup, { recursive: true, force: true });
    } finally {
      rmSync(lock, { recursive: true });
    }

    console.log("✅ API client package generated at packages/api-client");
    console.log("📝 Next: bun run api-client:build");
  } catch (error) {
    console.error("❌ Failed to generate API client:", error);
    process.exitCode = 1;
  } finally {
    if (!existsSync(backup)) rmSync(staging, { recursive: true, force: true });
    else console.error(`Previous API client preserved at ${backup}`);
  }
}

main();
