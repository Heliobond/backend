import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApiClient } from "../../packages/api-client/src/index";

describe("createApiClient custom fetch transport (#1033)", () => {
  it("routes requests through a supplied custom fetch with expected URL and headers", async () => {
    const received: Array<{ url: string; method: string; userId: string | null }> = [];
    const customFetch: typeof globalThis.fetch = async (input) => {
      const req = input instanceof Request ? input : new Request(String(input));
      received.push({
        url: req.url,
        method: req.method,
        userId: req.headers.get("x-user-id"),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const api = createApiClient({
      baseUrl: "https://api.heliobond.test/v1",
      headers: { "X-User-Id": "investor-42" },
      fetch: customFetch,
    });

    const res = await api.GET("/projects" as never);
    expect(res.response.status).toBe(200);
    expect(received).toEqual([
      {
        url: "https://api.heliobond.test/v1/projects",
        method: "GET",
        userId: "investor-42",
      },
    ]);
  });

  it("preserves normal platform fetch when fetch option is omitted", async () => {
    const originalFetch = globalThis.fetch;
    const mockGlobal = jest.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof globalThis.fetch;
    globalThis.fetch = mockGlobal;

    try {
      const api = createApiClient({ baseUrl: "https://api.heliobond.test/v1" });
      await api.GET("/projects" as never);
      expect(mockGlobal).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps generator template in sync with packages/api-client/src/index.ts", () => {
    const gen = readFileSync(resolve(__dirname, "../../scripts/generate-api-client.ts"), "utf-8");
    expect(gen).toContain('fetch?: ClientOptions["fetch"];');
    expect(gen).toContain("...(config.fetch ? { fetch: config.fetch } : {})");
  });
});
