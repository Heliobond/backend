import { SolarEdgeProvider } from "../providers/solaredge";

describe("SolarEdge incomplete response rejection (#1020)", () => {
  const originalFetch = global.fetch;
  const creds = { api_key: "test-key", metadata: { site_id: "site-1020" } };

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function mockSolarEdge(powerBody: unknown, overviewBody: unknown) {
    global.fetch = jest.fn(async (url: string) => {
      const body = url.includes("currentPowerFlow.json") ? powerBody : overviewBody;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => body,
      };
    }) as unknown as typeof fetch;
  }

  it("accepts an explicit zero-power night reading as valid", async () => {
    mockSolarEdge(
      { siteCurrentPowerFlow: { PV: { currentPower: 0 }, unit: "W" } },
      { overview: { peakPower: 5000 } },
    );

    const provider = new SolarEdgeProvider();
    const reading = await provider.fetch(1, creds);

    expect(reading.power_output_kw).toBe(0);
    expect(reading.max_power_kw).toBe(5);
    expect(reading.efficiency_pct).toBe(0);
  });

  it("rejects missing or non-numeric PV.currentPower instead of synthesizing zero", async () => {
    const provider = new SolarEdgeProvider();

    for (const badPower of [
      {},
      { siteCurrentPowerFlow: {} },
      { siteCurrentPowerFlow: { PV: {} } },
      { siteCurrentPowerFlow: { PV: { currentPower: "0" } } },
      { siteCurrentPowerFlow: { PV: { currentPower: null } } },
    ]) {
      mockSolarEdge(badPower, { overview: { peakPower: 5000 } });
      await expect(provider.fetch(1, creds)).rejects.toThrow(/missing valid numeric PV\.currentPower/i);
    }
  });

  it("rejects missing or non-numeric overview.peakPower instead of synthesizing zero", async () => {
    const provider = new SolarEdgeProvider();

    for (const badOverview of [
      {},
      { overview: {} },
      { overview: { peakPower: "5000" } },
      { overview: { peakPower: 0 } },
    ]) {
      mockSolarEdge(
        { siteCurrentPowerFlow: { PV: { currentPower: 1000 }, unit: "W" } },
        badOverview,
      );
      await expect(provider.fetch(1, creds)).rejects.toThrow(/missing valid numeric peakPower/i);
    }
  });
});
