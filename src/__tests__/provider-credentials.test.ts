import {
  clearProjectCredentials,
  deleteProjectCredentials,
  getProjectCredentials,
  setProjectCredentials,
} from "../providers/registry";

afterEach(() => {
  clearProjectCredentials();
  jest.restoreAllMocks();
});

it("distinguishes deleting an override from revoking environment fallback for one project", () => {
  jest.replaceProperty(process, "env", { ...process.env, SOLAR_API_KEY: "fallback" });
  const first = { project_id: 1, api_key: "first" };
  const second = { project_id: 2, api_key: "second" };
  setProjectCredentials(1, first);
  setProjectCredentials(2, second);
  deleteProjectCredentials(1);

  expect(getProjectCredentials(1)?.api_key).toBe("fallback");
  expect(getProjectCredentials(2)).toEqual(second);

  deleteProjectCredentials(1, true);
  expect(getProjectCredentials(1)).toBeUndefined();
  expect(getProjectCredentials(2)).toEqual(second);

  setProjectCredentials(1, first);
  expect(getProjectCredentials(1)).toEqual(first);
});

it("keeps project failures visible independently and bounds successful entries", async () => {
  const providers = await import("../providers/registry");
  const solar = providers.getSolarProviders().find((provider) => provider.name === "solaredge")!;
  const reading = {
    power_output_kw: 1,
    max_power_kw: 2,
    efficiency_pct: 50,
    timestamp: 1,
    provenance: { source: "solaredge", fetched_at: 1, payload_hash: "fixture" },
  };
  providers.clearProjectHealth();
  jest.spyOn(solar, "fetch").mockImplementation(async (id) => {
    if (id === 1) throw new Error("private provider error");
    return reading;
  });

  try {
    await providers.fetchSolarData(1);
    await providers.fetchSolarData(2);
    expect(providers.getProjectProviderHealth()).toContainEqual(
      expect.objectContaining({ project_id: 1, provider: "solaredge", healthy: false }),
    );
    expect(JSON.stringify(providers.getProjectProviderHealth())).not.toContain(
      "private provider error",
    );

    for (let id = 3; id <= 502; id++) await providers.fetchSolarData(id);
    expect(providers.getProjectProviderHealth()).toHaveLength(500);
  } finally {
    providers.clearProjectHealth();
  }
});
