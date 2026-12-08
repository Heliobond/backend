#!/usr/bin/env tsx
/**
 * Generate the API client package from the OpenAPI spec.
 * This creates TypeScript types and a fetch client using openapi-typescript and openapi-fetch.
 * Usage: bun run api-client:generate
 */

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateApiClient } from "../src/lib/apiClientGenerator";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, "..");

try {
  generateApiClient({ projectRoot });
} catch (error) {
  console.error("❌ Failed to generate API client:", error);
  process.exit(1);
}
