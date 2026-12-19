import { SolarEdgeProvider } from "../providers/solaredge";

describe("SolarEdge site capacity", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { unit: "kW", currentPower: 4.9 },
    { unit: "W", currentPower: 4900 },
  ])("computes efficiency from live power reported in $unit", async (flow) => {
    // Site Details example, p. 10 of the SolarEdge Monitoring Server API guide.
    // https://solar.ece.ksu.edu/downloads/guides/SolarEdge.pdf#page=10
    const details = { details: { id: 0, peakPower: 9.8, installationDate: "2012-08-16" } };
    const fetchMock = jest.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/site/0/details.json") return Response.json(details);
      if (path === "/site/0/currentPowerFlow.json") {
        return Response.json({
          siteCurrentPowerFlow: { unit: flow.unit, PV: { currentPower: flow.currentPower } },
        });
      }
      throw new Error(`Unexpected SolarEdge endpoint: ${path}`);
    });

    const reading = await new SolarEdgeProvider().fetch(1, {
      project_id: 1,
      api_key: "test-key",
      metadata: { site_id: "0" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reading).toMatchObject({ max_power_kw: 9.8, power_output_kw: 4.9, efficiency_pct: 50 });
  });
});
