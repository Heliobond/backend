import express from "express";
import request from "supertest";
import { configureAnomalyDetection, getAnomalyConfig } from "../lib/anomaly";
import { writeAuditLog } from "../lib/audit-logger";
import { errorHandler } from "../middleware/errors";
import anomalyAdminRouter from "../routes/anomaly-admin";

jest.mock("../lib/audit-logger", () => ({ writeAuditLog: jest.fn() }));

const app = express();
app.use(express.json());
app.use("/v1/anomaly", anomalyAdminRouter);
app.use(errorHandler);

describe("PUT /v1/anomaly/config", () => {
  const original = getAnomalyConfig();

  afterEach(() => {
    configureAnomalyDetection(original);
    jest.clearAllMocks();
  });

  it.each([
    { sensitivityZScore: "high" },
    { sensitivityZScore: NaN },
    { sensitivityZScore: 0 },
    { sensitivityZScore: -1 },
    { sensitivityZScore: 1e15 },
    { trendWindowSize: 1e15 },
    { trendWindowSize: 20.5 },
    { trendWindowSize: original.minBaseline - 1 },
    { trendDeviationPct: 1e15 },
    { minBaseline: 1e15 },
    { minBaseline: original.trendWindowSize + 1 },
  ])("returns 400 and leaves configuration intact for %o", async (body) => {
    const res = await request(app).put("/v1/anomaly/config").send(body).expect(400);

    expect(res.body.error.code).toBe("bad_request");
    expect(getAnomalyConfig()).toEqual(original);
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects array bodies", async () => {
    const res = await request(app).put("/v1/anomaly/config").send([]).expect(400);
    expect(res.body.error.code).toBe("bad_request");
  });

  it("applies a partial update and records the old and new configuration", async () => {
    const changes = { trendWindowSize: 30 };
    const updated = { ...original, ...changes };
    const res = await request(app).put("/v1/anomaly/config").send(changes).expect(200);

    expect(res.body).toEqual({ ok: true, config: updated });
    expect(getAnomalyConfig()).toEqual(updated);
    expect(writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "anomaly_config_update",
        success: true,
        results: { old_config: original, new_config: updated, changes },
      }),
    );
  });
});
