import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import path from "path";
import { getSolarData, getSatelliteData } from "../routes/iot";
import { computeScores } from "../lib/scoring";
import { getTotalProjects, projectExists } from "../lib/registry";
import { incrementUsage, resolveAuthContext } from "../lib/apiKeys";
import { scoreEvents, SCORE_UPDATE_EVENT } from "../lib/events";
import { handleListenError } from "../lib/listen-errors";
import { logger } from "../lib/logger";
import type { ScoreUpdate } from "../lib/websocket";

const PROTO_PATH = path.join(__dirname, "../proto/heliobond.proto");

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});

const heliobondProto = grpc.loadPackageDefinition(packageDefinition).heliobond as any;
const MAX_INITIAL_SNAPSHOT_PROJECTS = 1000;
const MAX_BUFFERED_SNAPSHOT_UPDATES = 1000;
const SNAPSHOT_TIMEOUT_MS = 15_000;
const SNAPSHOT_BATCH_SIZE = 8;

type GrpcAuthResult =
  | { success: true }
  | {
      success: false;
      reason: "missing" | "invalid" | "quota_exhausted";
      error: string;
      retryAfterSeconds?: number;
    };

function authenticateGrpc(metadata: grpc.Metadata): GrpcAuthResult {
  const { providedKey, isAdmin, keyRecord, rateLimited } = resolveAuthContext({
    authorization: metadata.get("authorization")[0],
    "x-api-key": metadata.get("x-api-key")[0],
  });
  if (isAdmin) return { success: true };

  if (!providedKey) {
    return {
      success: false,
      reason: "missing",
      error: "Missing API key in metadata (authorization or x-api-key)",
    };
  }

  if (!keyRecord) {
    return { success: false, reason: "invalid", error: "Invalid or revoked API key" };
  }

  if (rateLimited) {
    return {
      success: false,
      reason: "quota_exhausted",
      error: "Rate limit exceeded for this API key. Please retry later.",
      retryAfterSeconds: Math.max(1, Math.ceil((60_000 - (Date.now() % 60_000)) / 1000)),
    };
  }

  incrementUsage(keyRecord.id);
  return { success: true };
}

function grpcAuthError(auth: Extract<GrpcAuthResult, { success: false }>): grpc.ServiceError {
  const err = new Error(auth.error) as grpc.ServiceError;
  err.code =
    auth.reason === "quota_exhausted"
      ? grpc.status.RESOURCE_EXHAUSTED
      : grpc.status.UNAUTHENTICATED;
  err.details = auth.error;
  err.metadata = new grpc.Metadata();
  if (auth.retryAfterSeconds !== undefined) {
    err.metadata.add("retry-after", String(auth.retryAfterSeconds));
    err.metadata.add("grpc-retry-pushback-ms", String(auth.retryAfterSeconds * 1000));
  }
  return err;
}

// Helper to get score details for a project
function getProjectDetails(id: number) {
  const solar = getSolarData(id);
  const satellite = getSatelliteData(id);
  const scores = computeScores({ solar, satellite });
  return {
    project_id: id,
    credit_quality: scores.credit_quality,
    green_impact: scores.green_impact,
    power_output_kw: solar.power_output_kw,
    efficiency_pct: solar.efficiency_pct,
    forest_density_pct: satellite.forest_density_pct,
    ndvi_score: satellite.ndvi_score,
    timestamp: Math.max(solar.timestamp, satellite.timestamp),
  };
}

function callLifetime(call: {
  cancelled: boolean;
  getDeadline(): grpc.Deadline;
  on(event: "cancelled", listener: () => void): unknown;
  off(event: "cancelled", listener: () => void): unknown;
}) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const deadline = Number(call.getDeadline());
  const expired = () => call.cancelled || Date.now() >= Number(call.getDeadline());
  call.on("cancelled", cancel);
  const remaining = deadline - Date.now();
  const timer = remaining > 0 && remaining <= 2_147_483_647
    ? setTimeout(cancel, remaining)
    : undefined;
  if (expired()) cancel();

  return {
    signal: controller.signal,
    stopped: () => controller.signal.aborted || expired(),
    close: () => {
      cancel();
      clearTimeout(timer);
      call.off("cancelled", cancel);
    },
  };
}

// Unary handler
async function getProjectScore(
  call: grpc.ServerUnaryCall<any, any>,
  callback: grpc.sendUnaryData<any>,
) {
  const lifetime = callLifetime(call);
  try {
    if (lifetime.stopped()) return;
    const auth = authenticateGrpc(call.metadata);
    if (!auth.success) return callback(grpcAuthError(auth));

    const { project_id } = call.request;
    const total = await getTotalProjects(lifetime.signal);
    if (lifetime.stopped()) return;
    if (project_id < 1 || project_id > total) {
      return callback({
        code: grpc.status.NOT_FOUND,
        details: `Project with ID ${project_id} not found`,
      });
    }

    const data = getProjectDetails(project_id);
    if (!lifetime.stopped()) callback(null, data);
  } catch (error: unknown) {
    if (lifetime.stopped()) return;
    logger.error("[gRPC] GetProjectScore failed", logger.formatError(error));
    callback({ code: grpc.status.INTERNAL, details: "Internal server error" });
  } finally {
    lifetime.close();
  }
}

// Server streaming handler (pushes real-time score updates)
function streamProjectScores(call: grpc.ServerWritableStream<any, any>) {
  const auth = authenticateGrpc(call.metadata);
  if (!auth.success) {
    call.emit("error", grpcAuthError(auth));
    return;
  }

  const includeSnapshot = call.request.include_initial_snapshot === true;
  let snapshotting = includeSnapshot;
  const bufferedUpdates: ScoreUpdate[] = [];
  let closed = false;
  let draining = false;
  let resumeSnapshot: (() => void) | undefined;
  let snapshotTimeout: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(snapshotTimeout);
    bufferedUpdates.length = 0;
    resumeSnapshot?.();
    resumeSnapshot = undefined;
    scoreEvents.off(SCORE_UPDATE_EVENT, listener);
    call.off("cancelled", cleanup);
    call.off("close", cleanup);
    call.off("drain", onDrain);
  };

  const fail = (code: grpc.status, details: string) => {
    if (closed) return;
    cleanup();
    // grpc-js sends status and trailers when its error listener ends the stream.
    call.emit("error", Object.assign(new Error(details), { code, details }));
  };

  const write = (row: ReturnType<typeof getProjectDetails> | { snapshot_complete: true }) => {
    // A false result still accepted this row. Only subsequent rows must wait.
    draining = !call.write(row);
  };

  const writeUpdate = (update: ScoreUpdate) => {
    try {
      const details = getProjectDetails(update.project_id);
      write(includeSnapshot ? { ...details, ...update } : details);
    } catch (error) {
      logger.error("[gRPC Stream] failed to send project details", {
        stream_type: "streamProjectScores",
        project_id: update.project_id,
        ...logger.formatError(error),
      });
      if (includeSnapshot) fail(grpc.status.INTERNAL, "Unable to send score update");
    }
  };

  const flushUpdates = () => {
    while (!closed && !draining && bufferedUpdates.length > 0) {
      writeUpdate(bufferedUpdates.shift()!);
    }
  };

  const onDrain = () => {
    draining = false;
    const resume = resumeSnapshot;
    resumeSnapshot = undefined;
    resume?.();
    if (!snapshotting) flushUpdates();
  };

  const listener = (update: ScoreUpdate) => {
    if (closed) return;
    if (snapshotting || draining) {
      if (bufferedUpdates.length >= MAX_BUFFERED_SNAPSHOT_UPDATES) {
        fail(grpc.status.RESOURCE_EXHAUSTED, "Stream consumer too slow; score update queue full");
        return;
      }
      bufferedUpdates.push(update);
      return;
    }
    writeUpdate(update);
  };

  call.on("drain", onDrain);

  scoreEvents.on(SCORE_UPDATE_EVENT, listener);
  call.on("cancelled", cleanup);
  call.on("close", cleanup);
  call.on("error", (err) => {
    logger.error("[gRPC Stream] stream error", {
      stream_type: "streamProjectScores",
      error_code: (err as grpc.ServiceError).code,
      ...logger.formatError(err),
    });
    cleanup();
  });

  if (includeSnapshot) {
    snapshotTimeout = setTimeout(() => {
      fail(grpc.status.DEADLINE_EXCEEDED, "Initial snapshot took too long to load");
    }, SNAPSHOT_TIMEOUT_MS);
    void (async () => {
      try {
        const total = await getTotalProjects();
        if (total > MAX_INITIAL_SNAPSHOT_PROJECTS) {
          fail(
            grpc.status.RESOURCE_EXHAUSTED,
            `Initial snapshot is limited to ${MAX_INITIAL_SNAPSHOT_PROJECTS} projects`,
          );
          return;
        }

        for (let first = 1; first <= total && !closed; first += SNAPSHOT_BATCH_SIZE) {
          const ids = Array.from(
            { length: Math.min(SNAPSHOT_BATCH_SIZE, total - first + 1) },
            (_, offset) => first + offset,
          );
          const exists = await Promise.all(ids.map(projectExists));
          if (closed) return;
          for (const [index, id] of ids.entries()) {
            if (!exists[index]) continue;
            write(getProjectDetails(id));
            if (draining) {
              await new Promise<void>((resolve) => {
                resumeSnapshot = resolve;
              });
            }
            if (closed) return;
          }
        }

        if (closed) return;
        write({ snapshot_complete: true });
        snapshotting = false;
        flushUpdates();
        clearTimeout(snapshotTimeout);
      } catch (error) {
        if (closed) return;
        logger.error("[gRPC Stream] initial snapshot failed", logger.formatError(error));
        fail(grpc.status.INTERNAL, "Unable to load initial score snapshot");
      }
    })();
  }
}

// Bidirectional streaming handler
function chatProjectScores(call: grpc.ServerDuplexStream<any, any>) {
  const auth = authenticateGrpc(call.metadata);
  if (!auth.success) {
    call.emit("error", grpcAuthError(auth));
    return;
  }

  const lifetime = callLifetime(call);
  let processing = false;
  let draining = false;
  let inputEnded = false;

  const cleanup = () => {
    lifetime.close();
    call.off("data", onData);
    call.off("end", onEnd);
    call.off("drain", onDrain);
    call.off("cancelled", cleanup);
    call.off("close", cleanup);
  };

  const advance = () => {
    if (lifetime.stopped() || processing || draining) return;
    if (inputEnded) {
      cleanup();
      call.end();
    } else {
      call.resume();
    }
  };

  const onDrain = () => {
    draining = false;
    advance();
  };

  const onEnd = () => {
    inputEnded = true;
    advance();
  };

  // Process a single request through lookup and write before reading the next.
  const onData = async ({ project_id }: { project_id: number }) => {
    call.pause();
    if (lifetime.stopped()) return;
    processing = true;
    try {
      const total = await getTotalProjects(lifetime.signal);
      if (lifetime.stopped()) return;
      const response = project_id < 1 || project_id > total
        ? { project_id, timestamp: Date.now(), credit_quality: 0, green_impact: 0 }
        : getProjectDetails(project_id);
      draining = !call.write(response);
    } catch (error: unknown) {
      if (lifetime.stopped()) return;
      logger.error("[gRPC Chat] data processing error", {
        stream_type: "chatProjectScores",
        project_id,
        ...logger.formatError(error),
      });
      call.emit("error", Object.assign(new Error("Internal server error"), {
        code: grpc.status.INTERNAL,
        details: "Internal server error",
      }));
    } finally {
      processing = false;
      advance();
    }
  };

  call.on("error", cleanup);
  call.on("cancelled", cleanup);
  call.on("close", cleanup);
  call.on("end", onEnd);
  call.on("drain", onDrain);
  call.on("data", onData);
}

/**
 * Resolve gRPC server credentials from environment variables.
 *
 * When GRPC_TLS_CERT and GRPC_TLS_KEY are set the server starts with TLS.
 * When GRPC_TLS_CA is also set mutual TLS (mTLS) is enabled.
 * Otherwise the server runs in plaintext mode and logs a deliberate warning.
 * Certificate key material is never logged.
 */
function resolveGrpcCredentials(): grpc.ServerCredentials {
  const certPem = process.env.GRPC_TLS_CERT?.trim();
  const keyPem = process.env.GRPC_TLS_KEY?.trim();
  const caPem = process.env.GRPC_TLS_CA?.trim();

  if (certPem || keyPem || caPem) {
    if (!certPem || !keyPem) {
      throw new Error("gRPC TLS requires both GRPC_TLS_CERT and GRPC_TLS_KEY");
    }
    const keyCertPairs = [{ cert_chain: Buffer.from(certPem), private_key: Buffer.from(keyPem) }];
    const rootCerts = caPem ? Buffer.from(caPem) : null;
    const checkClientCert = Boolean(caPem);
    logger.info(`[gRPC] TLS enabled${checkClientCert ? " (mTLS)" : ""}`);
    return grpc.ServerCredentials.createSsl(rootCerts, keyCertPairs, checkClientCert);
  }

  // Explicit plaintext mode — trusted-proxy deployments terminate TLS externally.
  logger.warn(
    "[gRPC] Running in plaintext (insecure) mode. Set GRPC_TLS_CERT and GRPC_TLS_KEY to enable TLS.",
  );
  return grpc.ServerCredentials.createInsecure();
}

export function startGrpcServer(
  port: number = 50051,
  handleBindError: (err: NodeJS.ErrnoException, port: number | string) => void = handleListenError,
  onBound?: (server: grpc.Server) => void,
): grpc.Server {
  const credentials = resolveGrpcCredentials();
  const server = new grpc.Server({
    "grpc.keepalive_time_ms": 120000,
    "grpc.keepalive_timeout_ms": 20000,
    "grpc.keepalive_permit_without_calls": 1,
    "grpc.max_connection_idle_ms": 300000,
  });

  server.addService(heliobondProto.HeliobondService.service, {
    GetProjectScore: getProjectScore,
    StreamProjectScores: streamProjectScores,
    ChatProjectScores: chatProjectScores,
  });

  server.bindAsync(`0.0.0.0:${port}`, credentials, (err, boundPort) => {
    if (err) {
      handleBindError(err as NodeJS.ErrnoException, port);
      return;
    }
    logger.info(`[gRPC] Server running on 0.0.0.0:${boundPort}`);
    onBound?.(server);
  });

  return server;
}
