import request from "supertest";
import express, { Express } from "express";
import { createTelemetryRouter, telemetryJsonParser } from "../routes/telemetry";
import { createRateLimiter } from "../middleware/rateLimit";
import { errorHandler } from "../middleware/errors";
import { csrfProtection, resetCsrfStore } from "../middleware/csrf";
import { register } from "../lib/prometheus";
import { config } from "../config";
import {
  TELEMETRY_PATHS,
  classifyTelemetryReport,
  isErrorReport,
  isWebVitalReport,
  parseByteSize,
  redactPiiString,
  scrubPii,
  normalizeErrorKind,
  normalizeContractErrorName,
  normalizeNavigationType,
  KNOWN_ERROR_KINDS,
  KNOWN_CONTRACT_ERROR_NAMES,
  KNOWN_NAVIGATION_TYPES,
} from "../lib/telemetry";

// A syntactically valid-looking Stellar ed25519 address (G + 55 base32 chars).
const STELLAR_ADDRESS = "G" + "A".repeat(55);
const EMAIL = "victim@example.com";
// Long base64 blob resembling a serialized XDR transaction envelope.
const XDR_BLOB = "A".repeat(160);

function buildApp(limiter?: Parameters<typeof createTelemetryRouter>[0]): Express {
  const app = express();
  app.post(TELEMETRY_PATHS, telemetryJsonParser);
  app.use(express.json({ limit: config.BODY_SIZE_LIMIT }));
  app.use(csrfProtection);
  app.use(TELEMETRY_PATHS, createTelemetryRouter(limiter));
  app.get("/metrics", async (_req, res) => {
    res.set("Content-Type", register.contentType);
    res.end(await register.metrics());
  });
  app.post("/v1/other", (_req, res) => res.json({ ok: true }));
  app.use(errorHandler);
  return app;
}

async function metricsText(app: Express): Promise<string> {
  const res = await request(app).get("/metrics").expect(200);
  return res.text;
}

describe("POST /v1/telemetry (#770)", () => {
  let app: Express;

  beforeEach(() => {
    resetCsrfStore();
    register.resetMetrics();
    app = buildApp();
  });

  describe("acceptance and status codes", () => {
    it("accepts a text/plain beacon (navigator.sendBeacon) with 204", async () => {
      const res = await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "text/plain;charset=UTF-8")
        .send(JSON.stringify({ kind: "runtime", message: "boom" }));

      expect(res.status).toBe(204);
      expect(res.text).toBe("");
    });

    it("accepts an application/json error report with 204", async () => {
      const res = await request(app)
        .post("/v1/telemetry")
        .send({ kind: "unhandledrejection", message: "failed", contractErrorName: "InvalidScore" });

      expect(res.status).toBe(204);
    });

    it("returns 400 for a payload that matches neither schema", async () => {
      const res = await request(app).post("/v1/telemetry").send({ foo: "bar" });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid_telemetry");
    });

    it("returns 400 for malformed text/plain JSON", async () => {
      const res = await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "text/plain")
        .send("{not json");
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid_telemetry");
    });

    it("returns 413 for a text/plain body over the size limit", async () => {
      const oversized = JSON.stringify({ kind: "runtime", message: "x".repeat(70 * 1024) });
      const res = await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "text/plain")
        .send(oversized);

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe("payload_too_large");
    });

    it("enforces the telemetry JSON size limit without a Content-Length on the legacy alias", async () => {
      const post = request(app).post("/api/telemetry/").set("Content-Type", "application/json");
      post.write(JSON.stringify({ kind: "runtime", message: "x".repeat(70 * 1024) }));
      const res = await post.expect(413);
      expect(res.body.error.code).toBe("payload_too_large");
      expect(await metricsText(app)).toMatch(
        /frontend_telemetry_rejections_total\{[^}]*reason="size"[^}]*\} 1/,
      );
    });

    it("counts unsupported JSON charsets once", async () => {
      const res = await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "application/json; charset=iso-8859-1")
        .send('{"kind":"runtime","message":"boom"}')
        .expect(415);
      expect(res.body.error.code).toBe("unsupported_media_type");
      expect(await metricsText(app)).toMatch(
        /frontend_telemetry_rejections_total\{[^}]*reason="unsupported_content"[^}]*\} 1/,
      );
    });

    it("counts telemetry rejections under fixed reasons", async () => {
      await request(app).post("/v1/telemetry").send({ foo: "bar" }).expect(400);
      await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "application/json")
        .send("{not json")
        .expect(400);
      await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "text/plain")
        .send("x".repeat(70 * 1024))
        .expect(413);
      await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("foo=bar")
        .expect(415);

      const text = await metricsText(app);
      expect(text).toMatch(/frontend_telemetry_rejections_total\{[^}]*reason="schema"[^}]*\} 1/);
      expect(text).toMatch(
        /frontend_telemetry_rejections_total\{[^}]*reason="malformed_json"[^}]*\} 1/,
      );
      expect(text).toMatch(/frontend_telemetry_rejections_total\{[^}]*reason="size"[^}]*\} 1/);
      expect(text).toMatch(
        /frontend_telemetry_rejections_total\{[^}]*reason="unsupported_content"[^}]*\} 1/,
      );
      expect(text.match(/frontend_telemetry_rejections_total\{/g) ?? []).toHaveLength(4);
      expect(text).not.toContain("foo=bar");
      expect(text).not.toContain("not json");
    });

    it("is exempt from CSRF while other POSTs still require a token", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ kind: "runtime", message: "boom" })
        .expect(204);

      const blocked = await request(app).post("/v1/other").send({});
      expect(blocked.status).toBe(403);
      expect(blocked.body.error.code).toBe("csrf_token_missing");
    });
  });

  describe("Prometheus instrumentation", () => {
    it("reflects an accepted error beacon in /metrics", async () => {
      await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "text/plain")
        .send(
          JSON.stringify({
            kind: "runtime",
            message: "boom",
            contractErrorName: "UpdateTooFrequent",
          }),
        )
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain("frontend_errors_total");
      expect(text).toContain('kind="runtime"');
      expect(text).toContain('contract_error_name="UpdateTooFrequent"');
    });

    it("decodes overlapping codes using the reported contract source", async () => {
      for (const contractSource of ["registry", "vault"]) {
        await request(app)
          .post("/v1/telemetry")
          .send({
            kind: "contract",
            message: "contract error",
            contractSource,
            contractErrorCode: 2,
            contractErrorName: "Paused",
          })
          .expect(204);
      }
      const metrics = await metricsText(app);
      expect(metrics).toContain(
        'contract_error_name="UpdateTooFrequent",contract_source="registry"',
      );
      expect(metrics).toContain('contract_error_name="Unauthorized",contract_source="vault"');
    });

    it("records CLS in unitless buckets", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ name: "CLS", value: 0.12, rating: "needs-improvement" })
        .expect(204);
      const metrics = await metricsText(app);
      expect(metrics).toMatch(/frontend_web_vital_cls_bucket\{[^}]*le="0\.15"[^}]*\} 1/);
      expect(metrics).not.toContain('name="CLS"');
    });

    it('uses contract_error_name="none" when no contract error is present', async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ kind: "react", message: "render failed" })
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain('contract_error_name="none"');
    });

    it("records a Web Vital histogram by name and rating", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ name: "LCP", value: 2345, rating: "good" })
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain("frontend_web_vital_bucket");
      expect(text).toContain('name="LCP"');
      expect(text).toContain('rating="good"');
    });
  });

  describe("rate limiting per IP", () => {
    it("returns 429 once the per-IP limit is exceeded", async () => {
      const limited = buildApp(createRateLimiter(60_000, 1));
      await request(limited)
        .post("/v1/telemetry")
        .send({ kind: "runtime", message: "boom" })
        .expect(204);

      const res = await request(limited)
        .post("/v1/telemetry")
        .send({ kind: "runtime", message: "boom" });
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe("too_many_requests");
      expect(res.headers["retry-after"]).toBeDefined();
    });
  });

  describe("PII scrub", () => {
    it("redacts Stellar addresses, e-mail addresses, and XDR blobs", () => {
      const scrubbed = redactPiiString(`owner ${STELLAR_ADDRESS} mail ${EMAIL} xdr ${XDR_BLOB}`);
      expect(scrubbed).not.toContain(STELLAR_ADDRESS);
      expect(scrubbed).not.toContain(EMAIL);
      expect(scrubbed).not.toContain(XDR_BLOB);
      expect(scrubbed).toContain("[redacted:stellar-address]");
      expect(scrubbed).toContain("[redacted:email]");
      expect(scrubbed).toContain("[redacted:xdr]");
    });

    it("scrubs nested payload strings recursively", () => {
      const scrubbed = scrubPii({
        kind: "runtime",
        message: `failed for ${EMAIL}`,
        nested: { stack: `at ${STELLAR_ADDRESS}` },
      }) as { message: string; nested: { stack: string } };

      expect(scrubbed.message).not.toContain(EMAIL);
      expect(scrubbed.nested.stack).not.toContain(STELLAR_ADDRESS);
    });

    it("accepts a PII-laden beacon but never exports the PII in /metrics", async () => {
      const res = await request(app)
        .post("/v1/telemetry")
        .set("Content-Type", "text/plain")
        .send(
          JSON.stringify({
            kind: "contract",
            message: `tx to ${STELLAR_ADDRESS} failed, contact ${EMAIL}`,
            stack: `HostError at ${XDR_BLOB}`,
          }),
        );

      expect(res.status).toBe(204);

      const text = await metricsText(app);
      expect(text).not.toContain(STELLAR_ADDRESS);
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain(XDR_BLOB);
    });

    it("rejects a PII value (redacted) supplied as a metric label", async () => {
      const res = await request(app)
        .post("/v1/telemetry")
        .send({ kind: "runtime", message: "boom", contractErrorName: STELLAR_ADDRESS });

      expect(res.status).toBe(400);
    });
  });
});

describe("telemetry helpers (#770)", () => {
  describe("parseByteSize", () => {
    it("parses kb, mb, b and bare numbers", () => {
      expect(parseByteSize("64kb")).toBe(64 * 1024);
      expect(parseByteSize("1mb")).toBe(1024 * 1024);
      expect(parseByteSize("512b")).toBe(512);
      expect(parseByteSize("100")).toBe(100);
    });

    it("falls back to 64 KiB for unparseable values", () => {
      expect(parseByteSize("not-a-size")).toBe(64 * 1024);
    });
  });

  describe("schema guards", () => {
    it("accepts a minimal ErrorReport", () => {
      expect(isErrorReport({ kind: "runtime", message: "boom" })).toBe(true);
    });

    it("rejects an ErrorReport missing kind or message", () => {
      expect(isErrorReport({ message: "boom" })).toBe(false);
      expect(isErrorReport({ kind: "runtime" })).toBe(false);
      expect(isErrorReport({ kind: "runtime", message: "" })).toBe(false);
    });

    it("accepts a WebVitalReport and rejects unknown names/ratings", () => {
      expect(isWebVitalReport({ name: "CLS", value: 0.1, rating: "good" })).toBe(true);
      expect(isWebVitalReport({ name: "NOPE", value: 1, rating: "good" })).toBe(false);
      expect(isWebVitalReport({ name: "LCP", value: 1, rating: "great" })).toBe(false);
      expect(isWebVitalReport({ name: "LCP", value: -1, rating: "good" })).toBe(false);
    });

    it.each([
      { id: "x".repeat(65) },
      { delta: -1 },
      { delta: Infinity },
      { navigationType: "bad type" },
      { timestamp: 0 },
      { timestamp: 4_102_444_800_001 },
    ])("rejects unbounded optional Web Vital fields %o", (fields) => {
      expect(isWebVitalReport({ name: "CLS", value: 0, rating: "good", ...fields })).toBe(false);
    });

    it("classifies errors before web vitals", () => {
      expect(classifyTelemetryReport({ kind: "runtime", message: "boom" })?.type).toBe("error");
      expect(classifyTelemetryReport({ name: "INP", value: 200, rating: "good" })?.type).toBe(
        "web-vital",
      );
      expect(classifyTelemetryReport({ hello: "world" })).toBeNull();
    });
  });

  describe("label normalization (#issue-3)", () => {
    describe("normalizeErrorKind", () => {
      it("returns known kinds unchanged", () => {
        for (const kind of KNOWN_ERROR_KINDS) {
          expect(normalizeErrorKind(kind)).toBe(kind);
        }
      });

      it('maps unknown kinds to "unknown"', () => {
        expect(normalizeErrorKind("custom_error_type")).toBe("unknown");
        expect(normalizeErrorKind("weird-kind")).toBe("unknown");
        expect(normalizeErrorKind("FutureErrorType")).toBe("unknown");
      });

      it("bounds series even with many distinct unknown values", () => {
        const unknownKinds = ["type1", "type2", "type3", "custom", "future"];
        const normalized = unknownKinds.map(normalizeErrorKind);
        const uniqueNormalized = new Set(normalized);
        expect(uniqueNormalized.size).toBe(1);
        expect(uniqueNormalized.has("unknown")).toBe(true);
      });
    });

    describe("normalizeContractErrorName", () => {
      it('returns "none" for undefined', () => {
        expect(normalizeContractErrorName(undefined)).toBe("none");
      });

      it("returns known contract error names unchanged", () => {
        for (const name of KNOWN_CONTRACT_ERROR_NAMES) {
          expect(normalizeContractErrorName(name)).toBe(name);
        }
      });

      it('maps unknown contract error names to "unknown"', () => {
        expect(normalizeContractErrorName("InvalidScore")).toBe("unknown");
        expect(normalizeContractErrorName("CustomError")).toBe("unknown");
        expect(normalizeContractErrorName("FutureContractError")).toBe("unknown");
      });

      it("bounds series even with many distinct unknown values", () => {
        const unknownNames = [
          "Error1",
          "Error2",
          "Error3",
          "CustomError",
          "FutureError",
          "InvalidScore",
        ];
        const normalized = unknownNames.map(normalizeContractErrorName);
        const uniqueNormalized = new Set(normalized);
        expect(uniqueNormalized.size).toBe(1);
        expect(uniqueNormalized.has("unknown")).toBe(true);
      });
    });

    it("known registry contract errors remain distinguishable", () => {
      const registryErrors = [
        "NotWhitelisted",
        "UpdateTooFrequent",
        "ProjectArchived",
        "Paused",
        "ProjectNotFound",
        "ScoresOutOfRange",
      ];
      for (const name of registryErrors) {
        expect(normalizeContractErrorName(name)).toBe(name);
      }
    });

    it("known vault contract errors remain distinguishable", () => {
      const vaultErrors = ["VaultPaused", "Unauthorized", "InsufficientBalance"];
      for (const name of vaultErrors) {
        expect(normalizeContractErrorName(name)).toBe(name);
      }
    });
  });

  describe("navigation type normalization (#issue-4)", () => {
    it('returns "unknown" for undefined', () => {
      expect(normalizeNavigationType(undefined)).toBe("unknown");
    });

    it("returns known navigation types unchanged", () => {
      for (const type of KNOWN_NAVIGATION_TYPES) {
        expect(normalizeNavigationType(type)).toBe(type);
      }
    });

    it("preserves standard Navigation Timing API types", () => {
      expect(normalizeNavigationType("navigate")).toBe("navigate");
      expect(normalizeNavigationType("reload")).toBe("reload");
      expect(normalizeNavigationType("back_forward")).toBe("back_forward");
      expect(normalizeNavigationType("back-forward")).toBe("back-forward");
      expect(normalizeNavigationType("prerender")).toBe("prerender");
      expect(normalizeNavigationType("restore")).toBe("restore");
    });

    it('maps unknown navigation types to "unknown"', () => {
      expect(normalizeNavigationType("custom")).toBe("unknown");
      expect(normalizeNavigationType("weird-type")).toBe("unknown");
      expect(normalizeNavigationType("FutureNavType")).toBe("unknown");
    });

    it("bounds attributes even with many distinct unknown values", () => {
      const unknownTypes = ["type1", "type2", "type3", "custom", "future"];
      const normalized = unknownTypes.map(normalizeNavigationType);
      const uniqueNormalized = new Set(normalized);
      expect(uniqueNormalized.size).toBe(1);
      expect(uniqueNormalized.has("unknown")).toBe(true);
    });
  });
});

describe("Prometheus label normalization integration", () => {
  let app: Express;

  beforeEach(() => {
    resetCsrfStore();
    register.resetMetrics();
    app = buildApp();
  });

  describe("error kind normalization", () => {
    it("normalizes unknown error kinds in metrics", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ kind: "custom_unknown_kind", message: "test error" })
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain('kind="unknown"');
      expect(text).not.toContain('kind="custom_unknown_kind"');
    });

    it("normalizes unknown contract error names in metrics", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ kind: "contract", message: "error", contractErrorName: "InvalidScore" })
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain('contract_error_name="unknown"');
      expect(text).not.toContain('contract_error_name="InvalidScore"');
    });

    it("preserves known error kinds in metrics", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ kind: "runtime", message: "test" })
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain('kind="runtime"');
    });

    it("preserves known contract error names in metrics", async () => {
      await request(app)
        .post("/v1/telemetry")
        .send({ kind: "contract", message: "error", contractErrorName: "UpdateTooFrequent" })
        .expect(204);

      const text = await metricsText(app);
      expect(text).toContain('contract_error_name="UpdateTooFrequent"');
    });

    it("produces bounded series for many unknown kinds", async () => {
      const unknownKinds = ["kind1", "kind2", "kind3", "kind4", "kind5"];
      for (const kind of unknownKinds) {
        await request(app).post("/v1/telemetry").send({ kind, message: "test" }).expect(204);
      }

      const text = await metricsText(app);
      // All unknown kinds should map to the same series
      const unknownKindMatches = text.match(/kind="unknown"/g);
      expect(unknownKindMatches).toBeDefined();
      expect(unknownKindMatches!.length).toBeGreaterThan(0);

      // Should not create individual series for each unknown kind
      for (const kind of unknownKinds) {
        expect(text).not.toContain(`kind="${kind}"`);
      }
    });

    it("produces bounded series for many unknown contract error names", async () => {
      const unknownNames = ["Error1", "Error2", "Error3", "Error4", "Error5"];
      for (const name of unknownNames) {
        await request(app)
          .post("/v1/telemetry")
          .send({ kind: "contract", message: "error", contractErrorName: name })
          .expect(204);
      }

      const text = await metricsText(app);
      // All unknown names should map to the same series
      const unknownNameMatches = text.match(/contract_error_name="unknown"/g);
      expect(unknownNameMatches).toBeDefined();
      expect(unknownNameMatches!.length).toBeGreaterThan(0);

      // Should not create individual series for each unknown name
      for (const name of unknownNames) {
        expect(text).not.toContain(`contract_error_name="${name}"`);
      }
    });
  });
});
