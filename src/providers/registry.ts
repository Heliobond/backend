import {
  SolarDataProvider,
  SatelliteDataProvider,
  SolarReading,
  SatelliteReading,
  ProviderHealth,
  ProjectCredentials,
} from "./types";
import { SimulatorSolarProvider, SimulatorSatelliteProvider } from "./simulator";
import { SolarEdgeProvider } from "./solaredge";
import { logger } from "../lib/logger";

/**
 * Provider registry for solar and satellite data.
 * Issue #653: Pluggable provider architecture with fallback support.
 */

const solarProviders: SolarDataProvider[] = [
  new SolarEdgeProvider(),
  new SimulatorSolarProvider(), // Always available as fallback
];

const satelliteProviders: SatelliteDataProvider[] = [
  new SimulatorSatelliteProvider(), // Only simulator for now (Sentinel-2 can be added)
];

const credentialsStore = new Map<number, ProjectCredentials | null>();

export function setProjectCredentials(projectId: number, creds: ProjectCredentials): void {
  credentialsStore.set(projectId, creds);
}

export function getProjectCredentials(projectId: number): ProjectCredentials | undefined {
  const stored = credentialsStore.get(projectId);
  if (stored !== undefined) return stored ?? undefined;
  const envKey = process.env[`SOLAR_API_KEY_${projectId}`] || process.env.SOLAR_API_KEY;
  if (envKey) {
    return {
      project_id: projectId,
      api_key: envKey,
      metadata: {
        site_id:
          process.env[`SOLAR_SITE_ID_${projectId}`] ||
          process.env.SOLAR_SITE_ID ||
          String(projectId),
      },
    };
  }
  return undefined;
}

export function clearProjectCredentials(): void {
  credentialsStore.clear();
}

/**
 * Remove credentials for a single project (issue #1024).
 * Leaves all other projects' credentials intact.
 * After removal, the registry falls back to environment variables for that project,
 * unless `disableFallback` is true — in which case env-based defaults are also skipped.
 */
export function deleteProjectCredentials(projectId: number, disableFallback = false): void {
  if (disableFallback) credentialsStore.set(projectId, null);
  else credentialsStore.delete(projectId);
}

const healthMap = new Map<string, ProviderHealth>();

/**
 * Per-project failure log: keyed by `${providerName}:${projectId}`.
 * Tracks the last result per (provider, project) pair so operators
 * can distinguish a single failing project credential from a provider-wide
 * outage. API keys are never stored here.
 *
 * Cardinality is bounded by MAX_PROJECT_HEALTH_ENTRIES to prevent unbounded
 * growth. Oldest entries are evicted when the cap is reached.
 */
const MAX_PROJECT_HEALTH_ENTRIES = 500;

export interface ProjectProviderHealth {
  provider: string;
  project_id: number;
  healthy: boolean;
  last_checked: number;
  failure_count: number;
}

const projectHealthMap = new Map<string, ProjectProviderHealth>();

function projectHealthKey(providerName: string, projectId: number): string {
  return `${providerName}:${projectId}`;
}

function recordProjectHealth(provider: string, project_id: number, healthy: boolean): void {
  const key = projectHealthKey(provider, project_id);
  const previous = projectHealthMap.get(key);
  projectHealthMap.delete(key);
  if (projectHealthMap.size >= MAX_PROJECT_HEALTH_ENTRIES) {
    const oldest = projectHealthMap.keys().next().value;
    if (oldest !== undefined) projectHealthMap.delete(oldest);
  }
  projectHealthMap.set(key, {
    provider,
    project_id,
    healthy,
    last_checked: Date.now(),
    failure_count: healthy ? 0 : (previous?.failure_count ?? 0) + 1,
  });
}

function markHealthy(name: string): void {
  healthMap.set(name, {
    name,
    healthy: true,
    last_checked: Date.now(),
    failure_count: 0,
  });
}

function markUnhealthy(name: string, error: string): void {
  const existing = healthMap.get(name);
  healthMap.set(name, {
    name,
    healthy: false,
    last_checked: Date.now(),
    failure_count: (existing?.failure_count ?? 0) + 1,
    last_error: error,
  });
}

/**
 * Fetch solar data with provider fallback.
 * Tries providers in priority order (lower priority number = tried first).
 * Falls back to simulator if all real providers fail.
 */
export async function fetchSolarData(
  projectId: number,
  credentials?: ProjectCredentials,
): Promise<SolarReading> {
  const enabled = solarProviders.filter((p) => p.enabled).sort((a, b) => a.priority - b.priority);

  for (const provider of enabled) {
    try {
      logger.debug(`[solar-registry] Trying provider ${provider.name}`, { projectId });
      const reading = await provider.fetch(projectId, credentials);
      markHealthy(provider.name);
      recordProjectHealth(provider.name, projectId, true);
      logger.info(`[solar-registry] Success with ${provider.name}`, {
        projectId,
        source: reading.provenance.source,
      });
      return reading;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Credential/site failures belong to project diagnostics.
      if (provider.name !== "solaredge") markUnhealthy(provider.name, msg);
      recordProjectHealth(provider.name, projectId, false);
      logger.warn(`[solar-registry] Provider ${provider.name} failed`, { projectId, error: msg });
    }
  }

  throw new Error("All solar providers failed");
}

/**
 * Fetch satellite data with provider fallback.
 */
export async function fetchSatelliteData(
  projectId: number,
  polygon?: [number, number][],
  credentials?: ProjectCredentials,
): Promise<SatelliteReading> {
  const enabled = satelliteProviders
    .filter((p) => p.enabled)
    .sort((a, b) => a.priority - b.priority);

  for (const provider of enabled) {
    try {
      logger.debug(`[satellite-registry] Trying provider ${provider.name}`, { projectId });
      const reading = await provider.fetch(projectId, polygon, credentials);
      markHealthy(provider.name);
      recordProjectHealth(provider.name, projectId, true);
      logger.info(`[satellite-registry] Success with ${provider.name}`, {
        projectId,
        source: reading.provenance.source,
      });
      return reading;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      markUnhealthy(provider.name, msg);
      recordProjectHealth(provider.name, projectId, false);
      logger.warn(`[satellite-registry] Provider ${provider.name} failed`, {
        projectId,
        error: msg,
      });
    }
  }

  throw new Error("All satellite providers failed");
}

export function getProviderHealth(): { solar: ProviderHealth[]; satellite: ProviderHealth[] } {
  return {
    solar: solarProviders.map(
      (p) =>
        healthMap.get(p.name) ?? {
          name: p.name,
          healthy: true,
          last_checked: 0,
          failure_count: 0,
        },
    ),
    satellite: satelliteProviders.map(
      (p) =>
        healthMap.get(p.name) ?? {
          name: p.name,
          healthy: true,
          last_checked: 0,
          failure_count: 0,
        },
    ),
  };
}

/**
 * Per-project provider diagnostics.
 * Returns the last-known health record for each (provider, project) pair that
 * has been observed. Healthy projects are included so callers can confirm
 * successful activity, not only failures. No API key material is exposed.
 */
export function getProjectProviderHealth(): ProjectProviderHealth[] {
  return Array.from(projectHealthMap.values());
}

/** Clear per-project diagnostics (useful in tests). */
export function clearProjectHealth(): void {
  projectHealthMap.clear();
}

export function getSolarProviders(): SolarDataProvider[] {
  return [...solarProviders];
}

export function getSatelliteProviders(): SatelliteDataProvider[] {
  return [...satelliteProviders];
}
