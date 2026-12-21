import { getSolarData } from "./iot";
import { fetchSolarData, getProjectCredentials } from "../providers/registry";
import type { SolarReading } from "../providers/types";
import { fetchSatelliteWithFallback } from "./satellite-sources";
import { computeScores } from "./scoring";
import { detectAnomalies } from "./anomaly";
import { updateImpactScore, RpcDegradedError } from "./registry";
import {
  generateIdempotencyKey,
  checkIdempotency,
  completeIdempotencyKey,
  removeIdempotencyKey,
} from "./idempotency";
import { logger } from "./logger";
import { recordOracleScoreUpdate } from "./prometheus";

/** Exposed for tests — delegates to the central idempotency store. */

/**
 * Max age (ms) a solar/satellite reading may have before it is considered
 * stale and the on-chain update is skipped. Overridable via
 * STALE_READING_MAX_AGE_MS (default: 2 hours).
 */
export function maxReadingAgeMs(): number {
  const raw = process.env.STALE_READING_MAX_AGE_MS;
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    logger.warn("Invalid STALE_READING_MAX_AGE_MS, falling back to default", {
      STALE_READING_MAX_AGE_MS: raw,
    });
  }
  return 2 * 3_600_000;
}

function readingAgeMs(timestamp: unknown): number | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return null;
  return Date.now() - timestamp;
}

/** Configured projects require a current observation from a real solar provider. */
export async function getConfiguredSolarScoreInput(
  projectId: number,
): Promise<{ reading: SolarReading } | { reason: string } | undefined> {
  const credentials = getProjectCredentials(projectId);
  if (!credentials) return undefined;

  const reading = await fetchSolarData(projectId, credentials);
  const { source, observed_at, fetched_at } = reading.provenance;
  if (source === "simulator") return { reason: "configured solar provider is unavailable" };

  const age = readingAgeMs(observed_at);
  if (observed_at === undefined || age === null || observed_at > fetched_at) {
    return { reason: "solar observation time is unavailable or invalid" };
  }
  if (age > maxReadingAgeMs()) return { reason: `stale solar reading (age ${age}ms)` };
  return { reading };
}

/** Recompute scores only after checking provider freshness, fallback and anomalies. */
export async function evaluateScoreInputs(
  projectId: number,
): Promise<{ scores: ReturnType<typeof computeScores> } | { reason: string }> {
  const providerInput = await getConfiguredSolarScoreInput(projectId);
  if (providerInput && "reason" in providerInput) {
    return { reason: providerInput.reason };
  }
  const solar = providerInput?.reading ?? getSolarData(projectId);
  const satellite = await fetchSatelliteWithFallback(projectId);

  // ── Freshness gate: never push a score built on stale/degraded inputs ──
  const maxAge = maxReadingAgeMs();
  const solarAge = readingAgeMs((solar as { timestamp?: unknown }).timestamp);
  const satAge = readingAgeMs((satellite as { timestamp?: unknown }).timestamp);
  if (solarAge !== null && solarAge > maxAge) {
    logger.warn(`[score] skipping project ${projectId}: stale solar reading`, { solarAge, maxAge });
    return { reason: `stale solar reading (age ${solarAge}ms > max ${maxAge}ms)` };
  }
  if (satAge !== null && satAge > maxAge) {
    logger.warn(`[score] skipping project ${projectId}: stale satellite reading`, {
      satAge,
      maxAge,
    });
    return { reason: `stale satellite reading (age ${satAge}ms > max ${maxAge}ms)` };
  }
  const dataSource = (satellite as { dataSource?: string }).dataSource;
  if (dataSource === "conservative-fallback") {
    logger.warn(
      `[score] skipping project ${projectId}: satellite sources down, only conservative fallback available`,
    );
    return { reason: "satellite sources unavailable (conservative fallback)" };
  }
  if (dataSource === "cache") {
    logger.warn(`[score] skipping project ${projectId}: only cached satellite data available`);
    return { reason: "stale satellite data (served from cache)" };
  }

  // ── Anomaly gate: a dead feed / bad reading must not reach the ledger ──
  const anomalyResult = detectAnomalies(projectId, {
    efficiency_pct: solar.efficiency_pct,
    power_output_kw: solar.power_output_kw,
    forest_density_pct: satellite.forest_density_pct,
    ndvi_score: satellite.ndvi_score,
  });
  const blocking = anomalyResult.anomalies.filter((a) => a.severity === "high");
  if (blocking.length > 0) {
    const detail = blocking.map((a) => `${a.metric}:${a.type}`).join(", ");
    logger.warn(`[score] skipping project ${projectId}: high-severity anomaly`, { detail });
    return { reason: `anomalous reading detected (${detail})` };
  }
  for (const alert of anomalyResult.anomalies) {
    logger.warn(`[score] project ${projectId}: non-blocking anomaly`, {
      metric: alert.metric,
      type: alert.type,
      severity: alert.severity,
    });
  }

  return { scores: computeScores({ solar, satellite }) };
}

export interface ScoreUpdateSuccess {
  status: "success";
  projectId: number;
  creditQuality: number;
  greenImpact: number;
  txHash: string;
}

export interface ScoreUpdateDeferred {
  status: "deferred";
  projectId: number;
  creditQuality: number;
  greenImpact: number;
}

export interface ScoreUpdateError {
  status: "error";
  projectId: number;
  error: string;
}

export interface ScoreUpdateSkipped {
  status: "skipped";
  projectId: number;
  reason: string;
}

export type ScoreUpdateResult =
  ScoreUpdateSuccess | ScoreUpdateDeferred | ScoreUpdateSkipped | ScoreUpdateError;

/**
 * Fetch IoT + satellite data, compute impact scores, and submit to the
 * Soroban contract for a single project. Returns a discriminated result
 * so callers can decide what side-effects (audit, webhooks, history, etc.)
 * to apply — the service itself stays side-effect-free.
 */
export async function updateScoreForProject(projectId: number): Promise<ScoreUpdateResult> {
  // Generate a deterministic idempotency key for this project/hour and pass it
  // to updateImpactScore, which will reject duplicates via the central store.
  const idempotencyKey = generateIdempotencyKey(projectId);

  // Check at the service layer first — this catches duplicates even when the
  // underlying updateImpactScore is mocked in tests.
  const decision = await checkIdempotency(idempotencyKey);
  if (decision.isDuplicate) {
    return {
      status: "error",
      projectId,
      error:
        `duplicate submission rejected — key="${idempotencyKey}" ` +
        `first seen at ${new Date(decision.recordedAt).toISOString()}`,
    };
  }

  try {
    const evaluation = await evaluateScoreInputs(projectId);
    if ("reason" in evaluation) {
      await removeIdempotencyKey(idempotencyKey, decision.reservation);
      return { status: "skipped", projectId, reason: evaluation.reason };
    }
    const { scores } = evaluation;

    let txHash: string;
    try {
      txHash = await updateImpactScore(
        projectId,
        scores.credit_quality,
        scores.green_impact,
        idempotencyKey,
      );
      await completeIdempotencyKey(idempotencyKey, decision.reservation);
      recordOracleScoreUpdate(projectId);
    } catch (updateErr) {
      if (updateErr instanceof RpcDegradedError) {
        await removeIdempotencyKey(idempotencyKey, decision.reservation);
        return {
          status: "deferred",
          projectId,
          creditQuality: scores.credit_quality,
          greenImpact: scores.green_impact,
        };
      }
      throw updateErr;
    }

    return {
      status: "success",
      projectId,
      creditQuality: scores.credit_quality,
      greenImpact: scores.green_impact,
      txHash,
    };
  } catch (err) {
    await removeIdempotencyKey(idempotencyKey, decision.reservation);
    return { status: "error", projectId, error: String(err) };
  }
}
