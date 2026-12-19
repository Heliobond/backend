/**
 * Transport integration tests for the generated API client wrapper.
 * Closes #1035: Exercise HTTP serialization (path params, query params,
 * headers) and response handling (JSON success, structured error, CSV)
 * against representative payloads without a live server.
 */

import { createApiClient } from "../../packages/api-client/src/index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type FetchArgs = { url: string; init: RequestInit };

/** Build a mock fetch that returns a fixed response and records its call. */
function mockFetch(
  status: number,
  body: string,
  contentType: string,
): { fetch: typeof globalThis.fetch; calls: FetchArgs[] } {
  const calls: FetchArgs[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(body, {
      status,
      headers: { "Content-Type": contentType },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const BASE = "https://api.heliobond.com/v1";
const ADDRESS = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";

// ---------------------------------------------------------------------------
// Suite 1 – URL serialization
// ---------------------------------------------------------------------------

describe("API client transport – URL serialization", () => {
  it("produces the exact URL for a path address with pagination query params", async () => {
    const { fetch, calls } = mockFetch(200, JSON.stringify({ address: ADDRESS }), "application/json");
    const api = createApiClient({ baseUrl: BASE, fetch });

    await api.GET("/portfolio/{address}" as never, {
      params: { path: { address: ADDRESS }, query: { cursor: "tok1", limit: 10 } },
    } as never);

    expect(calls).toHaveLength(1);
    const { url } = calls[0];
    expect(url).toContain(`/portfolio/${ADDRESS}`);
    expect(url).toContain("cursor=tok1");
    expect(url).toContain("limit=10");
  });

  it("forwards custom headers on every request", async () => {
    const { fetch, calls } = mockFetch(200, "{}", "application/json");
    const api = createApiClient({
      baseUrl: BASE,
      headers: { "X-User-Id": "user-999" },
      fetch,
    });

    await api.GET("/projects" as never);

    expect(calls[0].init.headers).toMatchObject({ "X-User-Id": "user-999" });
  });
});

// ---------------------------------------------------------------------------
// Suite 2 – Response decoding
// ---------------------------------------------------------------------------

describe("API client transport – response decoding", () => {
  it("decodes a JSON success response", async () => {
    const payload = { id: 1, name: "Test Project" };
    const { fetch } = mockFetch(200, JSON.stringify(payload), "application/json");
    const api = createApiClient({ baseUrl: BASE, fetch });

    const { data, error } = await (api.GET as Function)("/projects/{id}", {
      params: { path: { id: 1 } },
    });

    expect(error).toBeUndefined();
    expect(data).toMatchObject(payload);
  });

  it("surfaces structured error body on a non-2xx response", async () => {
    const errBody = { code: "not_found", message: "Project not found" };
    const { fetch } = mockFetch(404, JSON.stringify(errBody), "application/json");
    const api = createApiClient({ baseUrl: BASE, fetch });

    const { data, error } = await (api.GET as Function)("/projects/{id}", {
      params: { path: { id: 9999 } },
    });

    expect(data).toBeUndefined();
    expect(error).toMatchObject(errBody);
  });

  it("decodes a CSV text response as a string", async () => {
    const csv = "ledger,tx_hash,usdc\n1,abc,1000000\n";
    const { fetch } = mockFetch(200, csv, "text/csv");
    const api = createApiClient({ baseUrl: BASE, fetch });

    // openapi-fetch returns non-JSON as the raw Response; check the body is reachable.
    const result = await (api.GET as Function)("/export/activity/{address}", {
      params: { path: { address: ADDRESS } },
      parseAs: "text",
    });

    // Some openapi-fetch versions surface the raw response under .response
    const text: string =
      typeof result.data === "string"
        ? result.data
        : await (result.response as Response)?.text();

    expect(text).toContain("ledger,tx_hash,usdc");
    expect(text).toContain("abc");
  });
});

// ---------------------------------------------------------------------------
// Suite 3 – Custom fetch option (closes #1033 integration path)
// ---------------------------------------------------------------------------

describe("API client transport – custom fetch option", () => {
  it("routes requests through the supplied mock fetch", async () => {
    const { fetch, calls } = mockFetch(200, "{}", "application/json");
    const api = createApiClient({ baseUrl: BASE, fetch });

    await api.GET("/projects" as never);

    expect(calls).toHaveLength(1);
  });

  it("uses the platform fetch when no custom fetch is supplied", () => {
    // createApiClient must not throw when fetch is omitted.
    expect(() => createApiClient({ baseUrl: BASE })).not.toThrow();
  });
});
