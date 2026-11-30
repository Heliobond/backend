/**
 * Shared configuration resolution and validation for creator metadata pinning (#999).
 *
 * Kept free of `../config` imports so both `src/config.ts` and
 * `src/lib/creatorOnboarding.ts` can share a single validation path without
 * circular initialization or test-mocking issues.
 */

export type MetadataPinnerMode = "http" | "deterministic";

export const METADATA_PINNER_MODES: readonly MetadataPinnerMode[] = ["http", "deterministic"];

export const DEFAULT_METADATA_PINNER_TIMEOUT_MS = 30_000;

function parseMetadataPinnerMode(raw: string | undefined): MetadataPinnerMode | undefined {
  if (!raw || !raw.trim()) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "http" || normalized === "deterministic") {
    return normalized;
  }
  throw new Error(
    `Environment variable METADATA_PINNER_MODE must be one of: ${METADATA_PINNER_MODES.join(", ")}.`,
  );
}

/**
 * Validate a configured HTTP metadata pinner endpoint URL (#999).
 * Requires an http: or https: URL with a hostname and no embedded credentials.
 */
export function validateMetadataPinnerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\p{Cc}]/u.test(trimmed)) {
    throw new Error("Environment variable METADATA_PINNER_URL must be a valid http or https URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Environment variable METADATA_PINNER_URL is not a valid URL.");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error(
      "Environment variable METADATA_PINNER_URL must be an http or https URL with a hostname and no embedded credentials.",
    );
  }
  return trimmed;
}

export interface ResolvedMetadataPinnerConfig {
  mode: MetadataPinnerMode;
  url?: string;
  authToken?: string;
  timeoutMs: number;
}

/**
 * Resolve and validate metadata pinner settings from environment variables (#999).
 *
 * - In production, a configured endpoint must use HTTPS. With no provider
 *   configured, the server starts and metadata approval fails closed.
 * - Outside production, `deterministic` mode is preserved for tests and deliberate
 *   local development unless `METADATA_PINNER_URL` or `METADATA_PINNER_MODE=http` is set.
 */
export function resolveMetadataPinnerConfig(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMetadataPinnerConfig {
  const isProduction = (env.NODE_ENV || "").trim().toLowerCase() === "production";
  const explicitMode = parseMetadataPinnerMode(env.METADATA_PINNER_MODE);
  const rawUrl = env.METADATA_PINNER_URL?.trim() || "";
  const authToken = env.METADATA_PINNER_AUTH_TOKEN?.trim() || undefined;
  const rawTimeout = env.METADATA_PINNER_TIMEOUT_MS?.trim();

  let timeoutMs = DEFAULT_METADATA_PINNER_TIMEOUT_MS;
  if (rawTimeout) {
    if (!/^\d+$/.test(rawTimeout)) {
      throw new Error(
        "Environment variable METADATA_PINNER_TIMEOUT_MS must be a positive integer.",
      );
    }
    timeoutMs = Number(rawTimeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error(
        "Environment variable METADATA_PINNER_TIMEOUT_MS must be an integer between 1 and 2147483647.",
      );
    }
  }

  if (isProduction && explicitMode === "deterministic") {
    throw new Error(
      'Environment variable METADATA_PINNER_MODE="deterministic" is not allowed in production. Configure METADATA_PINNER_URL for an HTTPS metadata pinning provider.',
    );
  }

  if (explicitMode === "deterministic") {
    return { mode: "deterministic", timeoutMs };
  }

  if (explicitMode === "http" && !rawUrl) {
    throw new Error(
      'Missing required environment variable: METADATA_PINNER_URL (required when METADATA_PINNER_MODE="http").',
    );
  }

  if (rawUrl) {
    const url = validateMetadataPinnerUrl(rawUrl);
    if (isProduction && new URL(url).protocol !== "https:") {
      throw new Error("Environment variable METADATA_PINNER_URL must use HTTPS in production.");
    }
    if (authToken && !/^[A-Za-z0-9._~+/-]+=*$/.test(authToken)) {
      throw new Error(
        "Environment variable METADATA_PINNER_AUTH_TOKEN must be a valid bearer token.",
      );
    }
    return {
      mode: "http",
      url,
      authToken,
      timeoutMs,
    };
  }

  return { mode: isProduction ? "http" : "deterministic", timeoutMs };
}
