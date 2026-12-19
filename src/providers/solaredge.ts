import { SolarDataProvider, SolarReading, ProjectCredentials } from "./types";
import { createHash } from "crypto";
import { logger } from "../lib/logger";

/**
 * SolarEdge Monitoring API integration.
 * Issue #653: Real solar inverter data provider.
 *
 * API Docs: https://www.solaredge.com/sites/default/files/se_monitoring_api.pdf
 *
 * Required credentials:
 * - api_key: SolarEdge API key
 * - metadata.site_id: SolarEdge site identifier
 */
export class SolarEdgeProvider implements SolarDataProvider {
  readonly name = "solaredge";
  readonly priority = 1; // Highest priority
  enabled = true;

  private readonly baseUrl = "https://monitoringapi.solaredge.com";

  async fetch(projectId: number, credentials?: ProjectCredentials): Promise<SolarReading> {
    if (!credentials?.metadata?.site_id) {
      throw new Error("SolarEdge provider requires site_id in credentials metadata");
    }

    const siteId = credentials.metadata.site_id as string;
    const apiKey = credentials.api_key;

    // Fetch current power and site details
    const [powerData, siteDetails] = await Promise.all([
      this.fetchCurrentPower(siteId, apiKey),
      this.fetchSiteDetails(siteId, apiKey),
    ]);

    const fetched_at = Date.now();
    const rawPayload = { powerData, siteDetails, fetched_at };

    // Issue #1020: Reject incomplete responses — missing or non-numeric required fields
    // produce an unavailable reading rather than synthesizing a zero.
    if (powerData.power === undefined || powerData.power === null || typeof powerData.power !== "number") {
      throw new Error("SolarEdge response missing required currentPower field");
    }
    if (!siteDetails.peakPower || typeof siteDetails.peakPower !== "number") {
      throw new Error("SolarEdge response missing required peakPower field");
    }

    // Extract metrics
    const power_output_kw = powerData.unit === "kW" ? powerData.power : powerData.power / 1000;
    // Site Details reports installed peak capacity in kWp.
    const max_power_kw = siteDetails.peakPower;
    const efficiency_pct =
      max_power_kw > 0 ? Math.min(100, (power_output_kw / max_power_kw) * 100) : 0;

    // Issue #1021: Capture provider observation time when present.
    // `observed_at` is the measurement timestamp from the provider;
    // `fetched_at` remains our retrieval time. When absent, fall back to fetched_at
    // so callers can detect staleness by comparing the two.
    const observed_at = siteDetails.lastUpdateTime
      ? new Date(siteDetails.lastUpdateTime).getTime()
      : fetched_at;

    return {
      power_output_kw: Math.round(power_output_kw * 100) / 100,
      efficiency_pct: Math.round(efficiency_pct * 100) / 100,
      max_power_kw: Math.round(max_power_kw * 100) / 100,
      timestamp: observed_at,
      provenance: {
        source: this.name,
        fetched_at,
        observed_at,
        payload_hash: createHash("sha256").update(JSON.stringify(rawPayload)).digest("hex"),
        external_ref: siteId,
      },
    };
  }

  private async fetchCurrentPower(siteId: string, apiKey: string) {
    const url = `${this.baseUrl}/site/${siteId}/currentPowerFlow.json?api_key=${apiKey}`;

    const response = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`SolarEdge API error: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as {
      siteCurrentPowerFlow?: { PV?: { currentPower?: number }; unit?: string };
    };
    logger.debug("[solaredge] Fetched current power", {
      siteId,
      power: data.siteCurrentPowerFlow?.PV?.currentPower,
    });

    const unit = data.siteCurrentPowerFlow?.unit ?? "W";
    if (unit !== "W" && unit !== "kW") {
      throw new Error(`Unsupported SolarEdge current power flow unit: ${unit}`);
    }

    // Issue #1020: Return undefined when the field is absent so the caller can
    // reject it, while preserving an explicit 0 (e.g. a night-time reading).
    const rawPower = data.siteCurrentPowerFlow?.PV?.currentPower;
    return {
      power: rawPower as number | undefined,
      unit,
    };
  }

  private async fetchSiteDetails(siteId: string, apiKey: string) {
    const url = `${this.baseUrl}/site/${siteId}/details.json?api_key=${apiKey}`;

    const response = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      throw new Error(`SolarEdge API error: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as {
      details?: { peakPower?: number; installationDate?: string; lastUpdateTime?: string };
    };
    logger.debug("[solaredge] Fetched site details", {
      siteId,
      peakPower: data.details?.peakPower,
    });

    return {
      peakPower: data.details?.peakPower,
      peakPowerUnit: "kWp",
      installationDate: data.details?.installationDate,
      lastUpdateTime: data.details?.lastUpdateTime,
    };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/version/current`, {
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch (error) {
      logger.error("[solaredge] Health check failed", { error });
      return false;
    }
  }
}
