import { SolarEdgeProvider, normalizePowerToKw } from "../providers/solaredge";

describe("SolarEdge power unit normalization (#1018)", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("yields the same power_output_kw for equivalent W, kW, and MW responses", async () => {
    expect(normalizePowerToKw(2500, "W")).toBeCloseTo(2.5, 6);
    expect(normalizePowerToKw(2.5, "kW")).toBeCloseTo(2.5, 6);
    expect(normalizePowerToKw(0.0025, "MW")).toBeCloseTo(2.5, 6);

    const provider = new SolarEdgeProvider();
    const creds = { project_id: 1, provider: "solaredge", api_key: "test-key", metadata: { site_id: "site-1" } };

    const makeMockFetch = (currentPower: number, unit: string) =>
      jest.fn(async (url: string) => {
        if (url.includes("currentPowerFlow.json")) {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            json: async () => ({
              siteCurrentPowerFlow: { PV: { currentPower }, unit },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            overview: { peakPower: 5000 },
          }),
        };
      });

    global.fetch = makeMockFetch(2500, "W") as unknown as typeof fetch;
    const fromWatts = await provider.fetch(1, creds);

    global.fetch = makeMockFetch(2.5, "kW") as unknown as typeof fetch;
    const fromKw = await provider.fetch(1, creds);

    expect(fromWatts.power_output_kw).toBe(2.5);
    expect(fromKw.power_output_kw).toBe(2.5);
    expect(fromWatts.efficiency_pct).toBe(fromKw.efficiency_pct);
  });

  it("rejects unsupported units with a clear diagnostic error", async () => {
    const provider = new SolarEdgeProvider();
    const creds = { project_id: 1, provider: "solaredge", api_key: "test-key", metadata: { site_id: "site-2" } };

    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("currentPowerFlow.json")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            siteCurrentPowerFlow: { PV: { currentPower: 10 }, unit: "GW" },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ overview: { peakPower: 5000 } }),
      };
    }) as unknown as typeof fetch;

    await expect(provider.fetch(1, creds)).rejects.toThrow(/unsupported power unit.*GW/i);
  });
});
