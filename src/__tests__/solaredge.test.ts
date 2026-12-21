import { SolarEdgeProvider } from "../providers/solaredge";
import { clearProjectCredentials, setProjectCredentials } from "../providers/registry";
import { updateScoreForProject } from "../lib/scoreService";
import { resetIdempotencyState } from "./fixtures/idempotency-store";
import * as ledger from "../lib/registry";
import * as satellite from "../lib/satellite-sources";

jest.mock("../config", () => {
  const actual = jest.requireActual("../config");
  return { ...actual, config: { ...actual.config, PROJECT_REGISTRY_CONTRACT_ID: "test-contract" } };
});

const credentials = { project_id: 1, api_key: "test-key", metadata: { site_id: "0" } };

function mockSolarEdge({
  power = "4.9",
  capacity = "9.8",
  unit = "kW",
  timestamp = "2025-06-15 08:55:00",
}: { power?: string; capacity?: string; unit?: string; timestamp?: string | null } = {}) {
  return jest.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    switch (path) {
      case "/site/0/details.json":
        return new Response(
          `{"details":{${capacity === "" ? "" : `"peakPower":${capacity},`}"location":{"timeZone":"America/New_York"}}}`,
        );
      case "/site/0/currentPowerFlow.json":
        return new Response(
          `{"siteCurrentPowerFlow":{"unit":"${unit}","PV":{${power === "" ? "" : `"currentPower":${power}`}}}}`,
        );
      case "/site/0/overview":
        return Response.json({ overview: timestamp === null ? {} : { lastUpdateTime: timestamp } });
      default:
        throw new Error(`Unexpected SolarEdge endpoint: ${path}`);
    }
  });
}

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(Date.parse("2025-06-15T13:00:00Z"));
});

afterEach(() => {
  clearProjectCredentials();
  resetIdempotencyState();
  jest.restoreAllMocks();
});

it.each([
  { unit: "kW", power: "4.9" },
  { unit: "W", power: "4900" },
])(
  "normalizes $unit power against installed capacity and preserves both timestamps",
  async (flow) => {
    const fetchMock = mockSolarEdge(flow);
    const reading = await new SolarEdgeProvider().fetch(1, credentials);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const observed = Date.parse("2025-06-15T12:55:00Z");
    expect(reading).toMatchObject({
      max_power_kw: 9.8,
      power_output_kw: 4.9,
      efficiency_pct: 50,
      timestamp: observed,
      provenance: { observed_at: observed, fetched_at: Date.now() },
    });
  },
);

it("keeps a measured zero-power night reading", async () => {
  mockSolarEdge({ power: "0" });
  await expect(new SolarEdgeProvider().fetch(1, credentials)).resolves.toMatchObject({
    power_output_kw: 0,
    efficiency_pct: 0,
  });
});

it.each(["", '"4.9"', "null", "1e999", "-1"])("rejects invalid current power %s", async (power) => {
  mockSolarEdge({ power });
  await expect(new SolarEdgeProvider().fetch(1, credentials)).rejects.toThrow("currentPower");
});

it.each(["", '"9.8"', "null", "1e999", "0", "-1"])(
  "rejects invalid capacity %s",
  async (capacity) => {
    mockSolarEdge({ capacity });
    await expect(new SolarEdgeProvider().fetch(1, credentials)).rejects.toThrow("peakPower");
  },
);

it.each([null, "bad date", "2025-02-30 08:55:00"])(
  "keeps retrieval time separate when observation time %s is missing or invalid",
  async (timestamp) => {
    mockSolarEdge({ timestamp });
    const reading = await new SolarEdgeProvider().fetch(1, credentials);

    expect(reading.timestamp).toBe(Date.now());
    expect(reading.provenance).not.toHaveProperty("observed_at");
  },
);

it.each([
  ["2025-06-15 05:00:00", {}, "stale solar reading"],
  [null, {}, "observation time"],
  ["2025-06-15 08:55:00", { power: "" }, "provider is unavailable"],
] as const)(
  "skips ledger scoring when the configured observation %s is unusable",
  async (timestamp, options, reason) => {
    mockSolarEdge({ ...options, timestamp });
    setProjectCredentials(1, credentials);
    const submit = jest.spyOn(ledger, "updateImpactScore").mockResolvedValue("tx");

    await expect(updateScoreForProject(1)).resolves.toMatchObject({
      status: "skipped",
      reason: expect.stringContaining(reason),
    });
    expect(submit).not.toHaveBeenCalled();
  },
);

it("uses fresh configured SolarEdge observations in ledger scoring", async () => {
  mockSolarEdge();
  setProjectCredentials(1, credentials);
  jest.spyOn(satellite, "fetchSatelliteWithFallback").mockResolvedValue({
    timestamp: Date.now(),
    forest_density_pct: 50,
    ndvi_score: 0.5,
    source: "sentinel-2",
    dataSource: "live",
  });
  const submit = jest.spyOn(ledger, "updateImpactScore").mockResolvedValue("tx");

  await expect(updateScoreForProject(1)).resolves.toMatchObject({
    status: "success",
    txHash: "tx",
  });
  expect(submit).toHaveBeenCalledTimes(1);
});

it("aborts every outstanding SolarEdge request when a required response fails validation", async () => {
  const aborted: string[] = [];
  jest.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/currentPowerFlow.json")) {
      return Response.json({ siteCurrentPowerFlow: { unit: "kW", PV: {} } });
    }
    return new Promise<Response>((_resolve, reject) => {
      options?.signal?.addEventListener(
        "abort",
        () => {
          aborted.push(path);
          reject(options.signal?.reason);
        },
        { once: true },
      );
    });
  });

  await expect(new SolarEdgeProvider().fetch(1, credentials)).rejects.toThrow("currentPower");
  expect(aborted).toEqual(["/site/0/details.json", "/site/0/overview"]);
});
