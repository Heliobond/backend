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

// Unary handler
async function getProjectScore(
  call: grpc.ServerUnaryCall<any, any>,
  callback: grpc.sendUnaryData<any>,
) {
  try {
    const auth = authenticateGrpc(call.metadata);
    if (!auth.success) {
      return callback(grpcAuthError(auth));
    }

    const { project_id } = call.request;
    const total = await getTotalProjects();
    if (project_id < 1 || project_id > total) {
      return callback({
        code: grpc.status.NOT_FOUND,
        details: `Project with ID ${project_id} not found`,
      });
    }

    const data = getProjectDetails(project_id);
    callback(null, data);
  } catch (error: unknown) {
    logger.error("[gRPC] GetProjectScore failed", logger.formatError(error));
    callback({
      code: grpc.status.INTERNAL,
      details: "Internal server error",
    });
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
  let snapshotTimeout: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(snapshotTimeout);
    bufferedUpdates.length = 0;
    pendingWhileDrained.length = 0;
    scoreEvents.off(SCORE_UPDATE_EVENT, listener);
    call.off("cancelled", cleanup);
    call.off("close", cleanup);
    call.off("drain", flushPending);
  };

  const fail = (code: grpc.status, details: string) => {
    if (closed) return;
    cleanup();
    // grpc-js sends status and trailers when its error listener ends the stream.
    call.emit("error", Object.assign(new Error(details), { code, details }));
  };

  const writeUpdate = (update: ScoreUpdate) => {
    const details = getProjectDetails(update.project_id);
    const canWrite = call.write(includeSnapshot ? { ...details, ...update } : details);
    // Issue #1025: Honor backpressure — if write() returns false the consumer is
    // slow. Queue the update and wait for 'drain' before writing more.
    if (!canWrite) {
      draining = true;
      pendingWhileDrained.push(update);
    }
  };

  let draining = false;
  const pendingWhileDrained: ScoreUpdate[] = [];

  const flushPending = () => {
    draining = false;
    while (pendingWhileDrained.length > 0 && !closed) {
      const next = pendingWhileDrained.shift()!;
      const details = getProjectDetails(next.project_id);
      const canWrite = call.write(includeSnapshot ? { ...details, ...next } : details);
      if (!canWrite) {
        draining = true;
        return; // wait for next drain event
      }
    }
  };

  call.on("drain", flushPending);

  const listener = (update: ScoreUpdate) => {
    if (closed) return;
    if (snapshotting) {
      if (bufferedUpdates.length >= MAX_BUFFERED_SNAPSHOT_UPDATES) {
        fail(
          grpc.status.RESOURCE_EXHAUSTED,
          "Initial snapshot could not keep up with live updates",
        );
        return;
      }
      bufferedUpdates.push(update);
      return;
    }

    // Issue #1025: If the stream is draining, queue the update (bounded).
    if (draining) {
      if (pendingWhileDrained.length >= MAX_BUFFERED_SNAPSHOT_UPDATES) {
        fail(grpc.status.RESOURCE_EXHAUSTED, "Stream consumer too slow; score update queue full");
        return;
      }
      pendingWhileDrained.push(update);
      return;
    }

    try {
      writeUpdate(update);
    } catch (error) {
      logger.error("[gRPC Stream] failed to send project details", {
        stream_type: "streamProjectScores",
        project_id: update.project_id,
        ...logger.formatError(error),
      });
      if (includeSnapshot) fail(grpc.status.INTERNAL, "Unable to send score update");
    }
  };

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
          ids.forEach((id, index) => {
            if (exists[index]) call.write(getProjectDetails(id));
          });
        }

        if (closed) return;
        call.write({ snapshot_complete: true });
        for (const update of bufferedUpdates) writeUpdate(update);
        bufferedUpdates.length = 0;
        snapshotting = false;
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

  call.on("error", (err) => {
    logger.error("[gRPC Chat] stream error", {
      stream_type: "chatProjectScores",
      error_code: (err as grpc.ServiceError).code,
      ...logger.formatError(err),
    });
  });

  call.on("data", async (request) => {
    const { project_id } = request;
    try {
      const total = await getTotalProjects();
      if (project_id < 1 || project_id > total) {
        call.write({
          project_id,
          timestamp: Date.now(),
          credit_quality: 0,
          green_impact: 0,
        });
        return;
      }

      const details = getProjectDetails(project_id);
      call.write(details);
    } catch (error: unknown) {
      logger.error("[gRPC Chat] data processing error", {
        stream_type: "chatProjectScores",
        project_id,
        ...logger.formatError(error),
      });
      const err = new Error("Internal server error") as grpc.ServiceError;
      err.code = grpc.status.INTERNAL;
      err.details = "Internal server error";
      call.emit("error", err);
    }
  });

  call.on("end", () => {
    call.end();
  });
}

export function startGrpcServer(
  port: number = 50051,
  handleBindError: (err: NodeJS.ErrnoException, port: number | string) => void = handleListenError,
): grpc.Server {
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

  server.bindAsync(`0.0.0.0:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
    if (err) {
      handleBindError(err as NodeJS.ErrnoException, port);
      return;
    }
    logger.info(`[gRPC] Server running on 0.0.0.0:${boundPort}`);
  });

  return server;
}
