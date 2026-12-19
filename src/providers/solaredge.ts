import { SolarDataProvider, SolarReading, ProjectCredentials } from "./types";
import { createHash } from "crypto";
import { logger } from "../lib/logger";

// SolarEdge overview timestamps are site-local and do not include an offset.
function observationTime(value: unknown, timeZone: unknown): number | undefined {
  if (typeof value !== "string" || typeof timeZone !== "string") return undefined;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return undefined;
  const iso = value.replace(" ", "T");
  const localAsUtc = Date.parse(iso + "Z");
  if (!Number.isFinite(localAsUtc) || new Date(localAsUtc).toISOString().slice(0, 19) !== iso) {
    return undefined;
  }

  try {
    const formatter = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const asUtc = (time: number) => Date.parse(formatter.format(time).replace(" ", "T") + "Z");
    let time = localAsUtc + (localAsUtc - asUtc(localAsUtc));
    time += localAsUtc - asUtc(time);
    return asUtc(time) === localAsUtc ? time : undefined;
  } catch {
    return undefined;
  }
}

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

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    const [powerData, siteDetails, lastUpdateTime] = await Promise.all([
      this.fetchCurrentPower(siteId, apiKey, signal),
      this.fetchSiteDetails(siteId, apiKey, signal),
      this.fetchObservationTime(siteId, apiKey, signal).catch(() => undefined),
    ]).catch((error: unknown) => {
      controller.abort();
      throw error;
    });

    const fetched_at = Date.now();
    const rawPayload = { powerData, siteDetails, lastUpdateTime, fetched_at };
    const { power, unit } = powerData;
    const { peakPower } = siteDetails;

    const power_output_kw = unit === "kW" ? power : power / 1000;
    // Site Details reports installed peak capacity in kWp.
    const max_power_kw = peakPower;
    const efficiency_pct = Math.min(100, (power_output_kw / max_power_kw) * 100);
    const observed_at = observationTime(lastUpdateTime, siteDetails.timeZone);

    return {
      power_output_kw: Number(power_output_kw.toFixed(2)),
      efficiency_pct: Math.round(efficiency_pct * 100) / 100,
      max_power_kw: Number(max_power_kw.toFixed(2)),
      timestamp: observed_at ?? fetched_at,
      provenance: {
        source: this.name,
        fetched_at,
        ...(observed_at === undefined ? {} : { observed_at }),
        payload_hash: createHash("sha256").update(JSON.stringify(rawPayload)).digest("hex"),
        external_ref: siteId,
      },
    };
  }

  private async fetchCurrentPower(siteId: string, apiKey: string, signal: AbortSignal) {
    const url = `${this.baseUrl}/site/${siteId}/currentPowerFlow.json?api_key=${apiKey}`;

    const response = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      signal,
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
    if (typeof rawPower !== "number" || !Number.isFinite(rawPower) || rawPower < 0) {
      throw new Error("SolarEdge currentPower must be a finite non-negative number");
    }
    return {
      power: rawPower,
      unit,
    };
  }

  private async fetchSiteDetails(siteId: string, apiKey: string, signal: AbortSignal) {
    const url = `${this.baseUrl}/site/${siteId}/details.json?api_key=${apiKey}`;

    const response = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      signal,
    });

    if (!response.ok) {
      throw new Error(`SolarEdge API error: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as {
      details?: { peakPower?: number; installationDate?: string; location?: { timeZone?: string } };
    };
    logger.debug("[solaredge] Fetched site details", {
      siteId,
      peakPower: data.details?.peakPower,
    });

    const peakPower = data.details?.peakPower;
    if (typeof peakPower !== "number" || !Number.isFinite(peakPower) || peakPower <= 0) {
      throw new Error("SolarEdge peakPower must be a finite positive number");
    }
    return {
      peakPower,
      peakPowerUnit: "kWp",
      installationDate: data.details?.installationDate,
      timeZone: data.details?.location?.timeZone,
    };
  }

  private async fetchObservationTime(
    siteId: string,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const url = new URL(`/site/${siteId}/overview`, this.baseUrl);
    url.searchParams.set("api_key", apiKey);
    const response = await fetch(url, { signal });
    if (!response.ok) return undefined;

    const data = (await response.json()) as { overview?: { lastUpdateTime?: unknown } };
    return data.overview?.lastUpdateTime;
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
