import express, { Request, Response, Router, RequestHandler } from "express";
import { config } from "../config";
import { errorBody } from "../middleware/errors";
import { telemetryLimiter } from "../middleware/rateLimit";
import {
  frontendErrorsTotal,
  frontendTelemetryRejectionsTotal,
  frontendWebVital,
  frontendWebVitalCls,
} from "../lib/prometheus";
import {
  classifyTelemetryReport,
  forwardTelemetryToOtlp,
  parseByteSize,
  scrubPii,
  normalizeErrorKind,
  classifyContractErrorName,
} from "../lib/telemetry";

/**
 * `POST /v1/telemetry` — ingest frontend error reports and Web Vitals (#770).
 *
 * Accepts:
 *  - `text/plain` — the browser sends a JSON string via `navigator.sendBeacon`
 *    with a `text/plain` Blob, so the JSON parser is applied here;
 *  - `application/json` — parsed before the global JSON middleware with the telemetry size limit.
 *
 * Responds `204 No Content` on success, `400` for schema failures or malformed
 * JSON, `413` when the body exceeds `TELEMETRY_BODY_SIZE_LIMIT`, and `415` for
 * unsupported content types.
 */
export const telemetryJsonParser = express.json({
  limit: Math.min(
    parseByteSize(config.BODY_SIZE_LIMIT),
    parseByteSize(config.TELEMETRY_BODY_SIZE_LIMIT),
  ),
  strict: false,
});

/** `text/plain` bodies arrive as a string; application/json is already parsed. */
function parseTelemetryBody(body: unknown): unknown {
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  return body;
}

export function createTelemetryRouter(limiter: RequestHandler = telemetryLimiter): Router {
  const router = express.Router();

  // Scoped to this route so regular JSON endpoints keep the global limit.
  const textParser = express.text({
    type: ["text/plain"],
    limit: config.TELEMETRY_BODY_SIZE_LIMIT,
  });

  router.post("/", limiter, textParser, (req: Request, res: Response) => {
    const mediaType = req.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json" && mediaType !== "text/plain") {
      frontendTelemetryRejectionsTotal.inc({ reason: "unsupported_content" });
      res
        .status(415)
        .json(errorBody("unsupported_media_type", "Telemetry content type is not supported"));
      return;
    }

    const parsed = mediaType === "text/plain" ? parseTelemetryBody(req.body) : req.body;
    if (parsed === undefined || parsed === null) {
      frontendTelemetryRejectionsTotal.inc({
        reason: parsed === null ? "schema" : "malformed_json",
      });
      res
        .status(400)
        .json(errorBody("invalid_telemetry", "Request body is not valid telemetry JSON"));
      return;
    }

    // Second scrub pass: strip Stellar keys/XDR/e-mail before anything is
    // validated into a metric label, exported, or (optionally) traced.
    const classified = classifyTelemetryReport(scrubPii(parsed));
    if (!classified) {
      frontendTelemetryRejectionsTotal.inc({ reason: "schema" });
      res
        .status(400)
        .json(errorBody("invalid_telemetry", "Telemetry payload does not match a known schema"));
      return;
    }

    if (classified.type === "error") {
      frontendErrorsTotal.inc({
        kind: normalizeErrorKind(classified.report.kind),
        contract_error_name: classifyContractErrorName(classified.report),
        contract_source: classified.report.contractSource ?? "unknown",
      });
    } else {
      // CLS is unitless; all other vitals are in milliseconds. Route each to
      // its metric-appropriate histogram so buckets stay meaningful (#1015).
      if (classified.report.name === "CLS") {
        frontendWebVitalCls.observe({ rating: classified.report.rating }, classified.report.value);
      } else {
        frontendWebVital.observe(
          { name: classified.report.name, rating: classified.report.rating },
          classified.report.value,
        );
      }
    }

    forwardTelemetryToOtlp(classified);
    res.status(204).end();
  });

  return router;
}

export default createTelemetryRouter();
