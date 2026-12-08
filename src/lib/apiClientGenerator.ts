import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  existsSync,
  rmSync,
  renameSync,
  readFileSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { execSync } from "node:child_process";

export interface GenerateApiClientOptions {
  projectRoot: string;
  specPath?: string;
  clientPackageRoot?: string;
  runCommand?: (cmd: string, cwd: string) => void;
}

export function defaultRunCommand(cmd: string, cwd: string): void {
  console.log(`🔧 Running: ${cmd}`);
  try {
    execSync(cmd, { cwd, stdio: "inherit" });
  } catch (error) {
    console.error(`❌ Command failed: ${cmd}`);
    throw error;
  }
}

export function buildApiClientIndexSource(): string {
  return `/**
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
}

export function generateApiClient(options: GenerateApiClientOptions): void {
  const projectRoot = options.projectRoot;
  const specPath = options.specPath ?? resolve(projectRoot, "openapi.json");
  const clientPackageRoot =
    options.clientPackageRoot ?? resolve(projectRoot, "packages/api-client");
  const runCmd = options.runCommand ?? defaultRunCommand;

  if (!existsSync(specPath)) {
    throw new Error("openapi.json not found. Run 'npm run openapi:export' first.");
  }

  const packagesParentDir = dirname(clientPackageRoot);
  mkdirSync(packagesParentDir, { recursive: true });

  const stagingRoot = mkdtempSync(resolve(packagesParentDir, ".api-client-staging-"));
  const stagingSrcDir = resolve(stagingRoot, "src");
  const stagingTypesPath = resolve(stagingSrcDir, "types.ts");
  const stagingIndexPath = resolve(stagingSrcDir, "index.ts");
  const stagingPackageJsonPath = resolve(stagingRoot, "package.json");
  const stagingTsconfigPath = resolve(stagingRoot, "tsconfig.json");

  let backupRoot: string | null = null;
  try {
    mkdirSync(stagingSrcDir, { recursive: true });

    console.log("📦 Generating API client package in staging directory...");
    console.log("🔄 Generating TypeScript types...");
    runCmd(`bunx openapi-typescript ${specPath} -o ${stagingTypesPath}`, projectRoot);

    if (!existsSync(stagingTypesPath)) {
      throw new Error("openapi-typescript did not produce src/types.ts");
    }

    writeFileSync(stagingIndexPath, buildApiClientIndexSource(), "utf-8");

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
    writeFileSync(stagingPackageJsonPath, JSON.stringify(packageJson, null, 2), "utf-8");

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
    writeFileSync(stagingTsconfigPath, JSON.stringify(tsconfig, null, 2), "utf-8");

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
    writeFileSync(resolve(stagingRoot, "README.md"), readme, "utf-8");

    runCmd(`bunx prettier --write "${stagingSrcDir}/*.ts"`, projectRoot);

    if (existsSync(clientPackageRoot)) {
      backupRoot = `${clientPackageRoot}.backup-${process.pid}-${Date.now()}`;
      renameSync(clientPackageRoot, backupRoot);
    }

    try {
      renameSync(stagingRoot, clientPackageRoot);
    } catch (swapError) {
      if (backupRoot && existsSync(backupRoot) && !existsSync(clientPackageRoot)) {
        renameSync(backupRoot, clientPackageRoot);
        backupRoot = null;
      }
      throw swapError;
    }

    if (backupRoot && existsSync(backupRoot)) {
      rmSync(backupRoot, { recursive: true, force: true });
      backupRoot = null;
    }

    console.log("✅ API client package generated at packages/api-client");
    console.log("📝 Next: bun run api-client:build");
  } finally {
    if (existsSync(stagingRoot)) {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  }
}
