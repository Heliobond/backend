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
