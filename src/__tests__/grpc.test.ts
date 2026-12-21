import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import express from "express";
import { EventEmitter, once } from "events";
import request from "supertest";
import path from "path";
import { startGrpcServer } from "../grpc/server";
import * as registry from "../lib/registry";
import * as iot from "../routes/iot";
import * as scoring from "../lib/scoring";
import { clearApiKeys, generateApiKey } from "../lib/apiKeys";
import { scoreEvents, SCORE_UPDATE_EVENT } from "../lib/events";
import { apiKeyAuth } from "../middleware/apiKeyAuth";
import { publicLimiter } from "../middleware/rateLimit";

jest.mock("../lib/registry", () => ({
  getTotalProjects: jest.fn(),
  projectExists: jest.fn(),
}));
jest.mock("../routes/iot");
jest.mock("../lib/scoring");

const PROTO_PATH = path.join(__dirname, "../proto/heliobond.proto");
const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});
const heliobondProto = grpc.loadPackageDefinition(packageDefinition).heliobond as any;

describe("gRPC Service Integration", () => {
  let server: grpc.Server;
  let client: any;
  let consumerKey: string;
  let streamHandler: (call: unknown) => void;
  let unaryHandler: (call: unknown, callback: jest.Mock) => Promise<void>;
  const PORT = 50055;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = "grpc-admin-key";
    const addService = jest.spyOn(grpc.Server.prototype, "addService");
    server = startGrpcServer(PORT);
    streamHandler = addService.mock.calls[0][1].StreamProjectScores as typeof streamHandler;
    unaryHandler = addService.mock.calls[0][1].GetProjectScore as unknown as typeof unaryHandler;
    addService.mockRestore();

    client = new heliobondProto.HeliobondService(
      `localhost:${PORT}`,
      grpc.credentials.createInsecure(),
    );

    await new Promise<void>((resolve, reject) => {
      client.waitForReady(Date.now() + 5000, (err?: Error) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  });

  afterAll((done) => {
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        done();
      }
    };
    try {
      client.close();
      server.tryShutdown(() => finish());
    } catch {
      finish();
    }
    setTimeout(() => {
      try {
        server.forceShutdown();
      } catch {
        // ignore errors during forced shutdown
      }
      finish();
    }, 200);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    clearApiKeys();
    const key = generateApiKey("gRPC Consumer");
    consumerKey = key.key;

    (registry.getTotalProjects as jest.Mock).mockResolvedValue(2);
    (registry.projectExists as jest.Mock).mockResolvedValue(true);
    (iot.getSolarData as jest.Mock).mockImplementation((id: number) => ({
      power_output_kw: 650,
      efficiency_pct: 85,
      max_power_kw: 1000,
      timestamp: 12345678,
    }));
    (iot.getSatelliteData as jest.Mock).mockImplementation((id: number) => ({
      forest_density_pct: 80,
      ndvi_score: 0.8,
      timestamp: 12345678,
    }));
    (scoring.computeScores as jest.Mock).mockImplementation(() => ({
      credit_quality: 92,
      green_impact: 82,
    }));
  });

  it("should reject unary calls without authentication metadata", (done) => {
    client.GetProjectScore({ project_id: 1 }, (err: any, response: any) => {
      expect(err).toBeDefined();
      expect(err.code).toBe(grpc.status.UNAUTHENTICATED);
      expect(response).toBeUndefined();
      done();
    });
  });

  it("returns UNAUTHENTICATED for invalid credentials", (done) => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", "invalid-key");
    client.GetProjectScore({ project_id: 1 }, meta, (err: grpc.ServiceError | null) => {
      expect(err).toBeDefined();
      expect(err?.code).toBe(grpc.status.UNAUTHENTICATED);
      done();
    });
  });

  it("returns UNAUTHENTICATED on both streaming methods", async () => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", "invalid-key");
    const [streamError, chatError] = await Promise.all([
      once(client.StreamProjectScores({}, meta), "error"),
      once(client.ChatProjectScores(meta), "error"),
    ]);
    expect(streamError[0].code).toBe(grpc.status.UNAUTHENTICATED);
    expect(chatError[0].code).toBe(grpc.status.UNAUTHENTICATED);
  });

  it("returns quota exhaustion with retry guidance and shares quota with REST", async () => {
    const clock = jest
      .spyOn(Date, "now")
      .mockReturnValue(Math.floor(Date.now() / 60_000) * 60_000 + 15_000);
    try {
      const limitedKey = generateApiKey("Shared quota consumer", 2);
      const meta = new grpc.Metadata();
      meta.add("x-api-key", limitedKey.key);

      await new Promise<void>((resolve, reject) => {
        client.GetProjectScore({ project_id: 1 }, meta, (err: grpc.ServiceError | null) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });

      const restApp = express();
      restApp.get("/test", publicLimiter, apiKeyAuth, (_req, res) => res.sendStatus(204));
      await request(restApp).get("/test").set("X-API-Key", limitedKey.key).expect(204);

      const err = await new Promise<grpc.ServiceError>((resolve) => {
        client.GetProjectScore({ project_id: 1 }, meta, (error: grpc.ServiceError | null) =>
          resolve(error!),
        );
      });
      expect(err.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
      expect(Number(err.metadata.get("retry-after")[0])).toBeGreaterThan(0);
      expect(Number(err.metadata.get("grpc-retry-pushback-ms")[0])).toBeGreaterThan(0);
      const streamingFailures = await Promise.all([
        once(client.StreamProjectScores({}, meta), "error"),
        once(client.ChatProjectScores(meta), "error"),
      ]);
      for (const [failure] of streamingFailures) {
        expect(failure.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
        expect(Number(failure.metadata.get("retry-after")[0])).toBeGreaterThan(0);
        expect(Number(failure.metadata.get("grpc-retry-pushback-ms")[0])).toBeGreaterThan(0);
      }
      await request(restApp).get("/test").set("X-API-Key", limitedKey.key).expect(429);
    } finally {
      clock.mockRestore();
    }
  });

  it("should allow unary calls with valid consumer key in metadata", (done) => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", consumerKey);

    client.GetProjectScore({ project_id: 1 }, meta, (err: any, response: any) => {
      expect(err).toBeNull();
      expect(response).toEqual({
        project_id: 1,
        credit_quality: 92,
        green_impact: 82,
        power_output_kw: 650,
        efficiency_pct: 85,
        forest_density_pct: 80,
        ndvi_score: 0.8,
        timestamp: "12345678",
      });
      done();
    });
  });

  it("should stream project scores", async () => {
    const meta = new grpc.Metadata();
    meta.add("authorization", `Bearer grpc-admin-key`);

    const stream = client.StreamProjectScores({}, meta);
    const received: any[] = [];

    const firstData = new Promise<any>((resolve, reject) => {
      stream.on("error", (err: any) => {
        // Ignore cancellation error since we cancelled it ourselves
        if (err.code !== grpc.status.CANCELLED) {
          reject(err);
        }
      });

      stream.on("data", (data: any) => {
        received.push(data);
        if (received.length === 1) {
          resolve(data);
        }
      });
    });

    await new Promise<void>((resolve) => {
      const waitForListener = () => {
        if (scoreEvents.listenerCount(SCORE_UPDATE_EVENT) > 0) {
          resolve();
          return;
        }
        setImmediate(waitForListener);
      };
      waitForListener();
    });

    scoreEvents.emit(SCORE_UPDATE_EVENT, { project_id: 2 });

    const payload = await firstData;
    expect(payload.project_id).toBe(2);
    stream.cancel();
  });

  it("sends existing projects, a handoff marker, and buffered live updates in order", async () => {
    const meta = new grpc.Metadata();
    meta.add("authorization", "Bearer grpc-admin-key");

    let finishLoading!: (total: number) => void;
    const total = new Promise<number>((resolve) => {
      finishLoading = resolve;
    });
    const loading = new Promise<void>((resolve) => {
      (registry.getTotalProjects as jest.Mock).mockImplementationOnce(() => {
        resolve();
        return total;
      });
    });
    (registry.projectExists as jest.Mock).mockImplementation(async (id: number) => id !== 2);

    const stream = client.StreamProjectScores({ include_initial_snapshot: true }, meta);
    const received: any[] = [];
    const buffered = new Promise<void>((resolve, reject) => {
      stream.once("error", reject);
      stream.on("data", (data: any) => {
        received.push(data);
        if (received.length === 5) resolve();
      });
    });

    await loading;
    for (const score of [84, 85]) {
      scoreEvents.emit(SCORE_UPDATE_EVENT, {
        project_id: 3,
        credit_quality: score,
        green_impact: 82,
        timestamp: score,
      });
    }
    finishLoading(3);
    await buffered;

    expect(received.slice(0, 2).map((item) => item.project_id)).toEqual([1, 3]);
    expect(received[2].snapshot_complete).toBe(true);
    expect(
      received.slice(3).map((item) => [item.project_id, item.credit_quality, item.timestamp]),
    ).toEqual([
      [3, 84, "84"],
      [3, 85, "85"],
    ]);

    const live = once(stream, "data");
    scoreEvents.emit(SCORE_UPDATE_EVENT, { project_id: 3, credit_quality: 86 });
    expect((await live)[0]).toMatchObject({ project_id: 3, credit_quality: 86 });
    stream.cancel();
  });

  function fakeWritable(includeSnapshot: boolean) {
    const metadata = new grpc.Metadata();
    metadata.add("authorization", "Bearer grpc-admin-key");
    return Object.assign(new EventEmitter(), {
      metadata,
      request: { include_initial_snapshot: includeSnapshot },
      write: jest.fn((_row: unknown) => true),
    });
  }

  function emitScore(projectId: number) {
    scoreEvents.emit(SCORE_UPDATE_EVENT, {
      project_id: projectId,
      credit_quality: 84,
      green_impact: 82,
      timestamp: projectId,
    });
  }

  it("sends each live update once and pauses again if replay hits backpressure", () => {
    const call = fakeWritable(false);
    call.write.mockReturnValueOnce(false).mockReturnValueOnce(false);
    streamHandler(call);
    try {
      [1, 2, 3].forEach(emitScore);
      expect(call.write.mock.calls.map(([row]) => row)).toEqual([
        expect.objectContaining({ project_id: 1 }),
      ]);

      call.emit("drain");
      expect(call.write).toHaveBeenCalledTimes(2);
      call.emit("drain");
      expect(call.write.mock.calls.map(([row]) => row)).toEqual(
        [1, 2, 3].map((project_id) => expect.objectContaining({ project_id })),
      );
    } finally {
      call.emit("close");
    }
    expect(call.listenerCount("drain")).toBe(0);
  });

  it("pauses snapshot rows and the handoff marker before replaying live updates", async () => {
    const call = fakeWritable(true);
    call.write.mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(false);
    streamHandler(call);
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    try {
      emitScore(3);
      await flush();
      expect(call.write.mock.calls.map(([row]) => row)).toEqual([
        expect.objectContaining({ project_id: 1 }),
      ]);

      call.emit("drain");
      await flush();
      expect(call.write.mock.calls.map(([row]) => row)).toEqual([
        expect.objectContaining({ project_id: 1 }),
        expect.objectContaining({ project_id: 2 }),
        { snapshot_complete: true },
      ]);

      emitScore(4);
      call.emit("drain");
      expect(call.write.mock.calls.slice(3).map(([row]) => row)).toEqual(
        [3, 4].map((project_id) => expect.objectContaining({ project_id })),
      );
    } finally {
      call.emit("close");
    }
  });

  it("discards a paused queue and removes listeners when the queue reaches its limit", () => {
    const call = fakeWritable(false);
    const errors = jest.fn();
    call.on("error", errors);
    call.write.mockReturnValue(false);
    const listeners = scoreEvents.listenerCount(SCORE_UPDATE_EVENT);
    streamHandler(call);
    for (let index = 0; index < 1002; index++) emitScore(1);

    expect(call.write).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({ code: grpc.status.RESOURCE_EXHAUSTED }),
    );
    expect(call.listenerCount("drain")).toBe(0);
    expect(scoreEvents.listenerCount(SCORE_UPDATE_EVENT)).toBe(listeners);
  });

  it("rejects a snapshot above the registry scan limit", async () => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", consumerKey);
    (registry.getTotalProjects as jest.Mock).mockResolvedValueOnce(1001);

    const stream = client.StreamProjectScores({ include_initial_snapshot: true }, meta);
    const [error] = await once(stream, "error");

    expect(error.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
    expect(registry.projectExists).not.toHaveBeenCalled();
  });

  it("should not leak internal error details in unary responses", (done) => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", consumerKey);
    (scoring.computeScores as jest.Mock).mockImplementation(() => {
      throw new Error("SQLSTATE=42703: suspicious table name from internal DB");
    });

    client.GetProjectScore({ project_id: 1 }, meta, (err: any, response: any) => {
      expect(err).toBeDefined();
      expect(err.code).toBe(grpc.status.INTERNAL);
      expect(err.details).toBe("Internal server error");
      expect(response).toBeUndefined();
      done();
    });
  });

  it.each(["cancelled", "deadline"])("stops unary work when the lookup ends after %s", async (reason) => {
    const metadata = new grpc.Metadata();
    metadata.add("x-api-key", consumerKey);
    let deadline = Infinity;
    const call = Object.assign(new EventEmitter(), {
      metadata,
      request: { project_id: 1 },
      cancelled: false,
      getDeadline: () => deadline,
    });
    let finish!: (count: number) => void;
    const lookup = new Promise<number>((resolve) => { finish = resolve; });
    (registry.getTotalProjects as jest.Mock).mockReturnValueOnce(lookup);
    const callback = jest.fn();
    const pending = unaryHandler(call, callback);
    const [signal] = (registry.getTotalProjects as jest.Mock).mock.calls[0];
    expect(signal.aborted).toBe(false);

    if (reason === "cancelled") {
      call.cancelled = true;
      call.emit("cancelled");
      expect(signal.aborted).toBe(true);
    } else {
      deadline = Date.now() - 1;

    }
    finish(2);
    await pending;

    expect(scoring.computeScores).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(call.listenerCount("cancelled")).toBe(0);
  });

  it("serializes a burst of chat requests and drains them in order after client half-close", async () => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", consumerKey);
    let release!: (count: number) => void;
    let indicateStarted!: () => void;
    const started = new Promise<void>((resolve) => { indicateStarted = resolve; });
    (registry.getTotalProjects as jest.Mock).mockImplementationOnce(() => {
      indicateStarted();
      return new Promise<number>((resolve) => { release = resolve; });
    });

    const stream = client.ChatProjectScores(meta);
    const responses: number[] = [];
    stream.on("data", (row: { project_id: number }) => responses.push(row.project_id));
    const ended = once(stream, "end");
    for (const project_id of [1, 2, 1, 2]) stream.write({ project_id });
    stream.end();

    try {
      await started;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(registry.getTotalProjects).toHaveBeenCalledTimes(1);
      release(2);
      await ended;
      expect(registry.getTotalProjects).toHaveBeenCalledTimes(4);
      expect(responses).toEqual([1, 2, 1, 2]);
    } finally {
      stream.cancel();
    }
  });

  it("should handle bidirectional chat project scores", (done) => {
    const meta = new grpc.Metadata();
    meta.add("x-api-key", consumerKey);

    const stream = client.ChatProjectScores(meta);
    const received: any[] = [];

    stream.on("error", (err: any) => {
      done(err);
    });

    stream.on("data", (data: any) => {
      received.push(data);
      if (received.length === 2) {
        expect(received[0].project_id).toBe(1);
        expect(received[0].credit_quality).toBe(92);
        expect(received[1].project_id).toBe(2);
        expect(received[1].credit_quality).toBe(92);
        stream.end();
        done();
      }
    });

    stream.write({ project_id: 1 });
    stream.write({ project_id: 2 });
  });

  it("should route bind failures through the listen error handler", (done) => {
    const handleBindError = jest.fn((err: NodeJS.ErrnoException, port: number | string) => {
      try {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain("No address added");
        expect(port).toBe(PORT);
        duplicateServer.forceShutdown();
        done();
      } catch (assertionError) {
        duplicateServer.forceShutdown();
        done(assertionError);
      }
    });
    const duplicateServer = startGrpcServer(PORT, handleBindError);
  });
});

describe("gRPC transport credentials", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { GRPC_TLS_CERT: "cert" },
    { GRPC_TLS_KEY: "key" },
    { GRPC_TLS_CA: "ca" },
  ])("fails startup for incomplete TLS configuration %o", (settings) => {
    const env = { ...process.env };
    delete env.GRPC_TLS_CERT;
    delete env.GRPC_TLS_KEY;
    delete env.GRPC_TLS_CA;
    jest.replaceProperty(process, "env", { ...env, ...settings });

    expect(() => startGrpcServer(0)).toThrow("requires both GRPC_TLS_CERT and GRPC_TLS_KEY");
  });

  it("signals readiness only after bind succeeds", () => {
    const bind = jest.spyOn(grpc.Server.prototype, "bindAsync").mockImplementation(() => {});
    const onBound = jest.fn();
    const onError = jest.fn();
    const server = startGrpcServer(0, onError, onBound);

    expect(onBound).not.toHaveBeenCalled();
    const callback = bind.mock.calls[0][2];
    callback(null, 50051);
    expect(onBound).toHaveBeenCalledWith(server);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(["", "ca"])("passes the configured certificates and client authentication mode to gRPC (%s)", (ca) => {
    jest.replaceProperty(process, "env", {
      ...process.env,
      GRPC_TLS_CERT: "cert",
      GRPC_TLS_KEY: "key",
      GRPC_TLS_CA: ca,
    });
    const credentials = grpc.ServerCredentials.createInsecure();
    const createSsl = jest.spyOn(grpc.ServerCredentials, "createSsl").mockReturnValue(credentials);
    const bind = jest.spyOn(grpc.Server.prototype, "bindAsync").mockImplementation(() => {});

    startGrpcServer(0);

    expect(createSsl).toHaveBeenCalledWith(
      ca ? Buffer.from(ca) : null,
      [{ cert_chain: Buffer.from("cert"), private_key: Buffer.from("key") }],
      Boolean(ca),
    );
    expect(bind).toHaveBeenCalledWith("0.0.0.0:0", credentials, expect.any(Function));
  });
});
