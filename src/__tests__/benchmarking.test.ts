import request from "supertest";
import express, { Express } from "express";
import benchmarkingRouter from "../routes/benchmarking";
import { errorHandler } from "../middleware/errors";
import { calculatePercentile, initBenchmarkSamples, recordSample } from "../lib/benchmarking";
import { clearHistoryStore, recordScoreHistory } from "../lib/history";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/api/benchmarking", benchmarkingRouter);
  app.use(errorHandler);
  return app;
}

describe("benchmarking routes", () => {
  let app: Express;

  beforeAll(() => {
    initBenchmarkSamples(10);
  });

  beforeEach(() => {
    process.env.ADMIN_API_KEY = "test-admin-key";
    app = buildApp();
  });

  afterEach(() => {
    delete process.env.ADMIN_API_KEY;
  });

  it("GET /api/benchmarking/benchmarks — lists all benchmarks", async () => {
    const res = await request(app).get("/api/benchmarking/benchmarks").expect(200);
    expect(res.body.benchmarks).toBeInstanceOf(Array);
    expect(res.body.benchmarks.length).toBeGreaterThanOrEqual(5);
    expect(res.body.benchmarks[0]).toHaveProperty("id");
    expect(res.body.benchmarks[0]).toHaveProperty("thresholds");
  });

  it("GET /api/benchmarking/benchmarks/:id — returns a benchmark", async () => {
    const res = await request(app).get("/api/benchmarking/benchmarks/credit_quality").expect(200);
    expect(res.body.id).toBe("credit_quality");
    expect(res.body).toHaveProperty("thresholds");
  });

  it("GET /api/benchmarking/benchmarks/:id — 404 for unknown benchmark", async () => {
    const res = await request(app).get("/api/benchmarking/benchmarks/nonexistent").expect(404);
    expect(res.body.error.code).toBe("not_found");
  });

  it("POST /api/benchmarking/benchmarks — creates a custom benchmark with admin auth", async () => {
    const res = await request(app)
      .post("/api/benchmarking/benchmarks")
      .set("Authorization", "Bearer test-admin-key")
      .send({
        name: "Custom Test",
        metric: "credit_quality",
        thresholds: { poor: 10, fair: 30, good: 50, excellent: 80 },
        source: "Test Source",
      })
      .expect(201);
    expect(res.body.id).toBe("custom_test");
    expect(res.body.name).toBe("Custom Test");
  });

  it("POST /api/benchmarking/benchmarks — rejects non-admin callers", async () => {
    const res = await request(app)
      .post("/api/benchmarking/benchmarks")
      .send({
        name: "Custom Test",
        metric: "credit_quality",
        thresholds: { poor: 10, fair: 30, good: 50, excellent: 80 },
      })
      .expect(401);
    expect(res.body.error.code).toBe("unauthorized");
  });

  it("POST /api/benchmarking/benchmarks — 400 for missing fields", async () => {
    const res = await request(app)
      .post("/api/benchmarking/benchmarks")
      .set("Authorization", "Bearer test-admin-key")
      .send({ name: "Incomplete" })
      .expect(400);
    expect(res.body.error.code).toBe("bad_request");
  });

  it("POST /api/benchmarking/benchmarks — 400 for invalid metric and threshold order", async () => {
    const res = await request(app)
      .post("/api/benchmarking/benchmarks")
      .set("Authorization", "Bearer test-admin-key")
      .send({
        name: "Broken Benchmark",
        metric: "unknown_metric",
        thresholds: { poor: 80, fair: 70, good: 90, excellent: 95 },
      })
      .expect(400);
    expect(res.body.error.code).toBe("bad_request");
  });

  it("POST /api/benchmarking/benchmarks — 400 when a built-in benchmark id is reused", async () => {
    const res = await request(app)
      .post("/api/benchmarking/benchmarks")
      .set("Authorization", "Bearer test-admin-key")
      .send({
        id: "credit_quality",
        name: "Duplicate Builtin",
        metric: "credit_quality",
        thresholds: { poor: 20, fair: 40, good: 60, excellent: 80 },
      })
      .expect(400);
    expect(res.body.error.code).toBe("bad_request");
  });

  it("GET /api/benchmarking/:id — evaluates all benchmarks for a project", async () => {
    const res = await request(app).get("/api/benchmarking/1").expect(200);
    expect(res.body.project_id).toBe(1);
    expect(res.body.benchmarks).toBeInstanceOf(Array);
    expect(res.body.benchmarks.length).toBeGreaterThanOrEqual(5);
    expect(res.body.benchmarks[0]).toHaveProperty("rating");
    expect(res.body.benchmarks[0]).toHaveProperty("percentile");
  });

  it("GET /api/benchmarking/:id/percentiles — returns percentile ranking", async () => {
    const res = await request(app)
      .get("/api/benchmarking/1/percentiles?metric=credit_quality")
      .expect(200);
    expect(res.body.project_id).toBe(1);
    expect(res.body).toHaveProperty("percentile");
    expect(res.body).toHaveProperty("value");
  });

  it("GET /api/benchmarking/:id/alerts — returns benchmark alerts", async () => {
    const res = await request(app).get("/api/benchmarking/1/alerts").expect(200);
    expect(res.body.project_id).toBe(1);
    expect(res.body.alerts).toBeInstanceOf(Array);
    expect(res.body).toHaveProperty("count");
  });

  it("GET /api/benchmarking/:id/trend — returns trend vs benchmark", async () => {
    const res = await request(app)
      .get("/api/benchmarking/1/trend?metric=credit_quality&benchmark=credit_quality")
      .expect(200);
    expect(res.body.project_id).toBe(1);
    expect(res.body).toHaveProperty("current_value");
    expect(res.body).toHaveProperty("benchmark_value");
    expect(res.body).toHaveProperty("delta");
    expect(res.body).toHaveProperty("trend_direction");
  });

  it("GET /api/benchmarking/:id — 400 for invalid id", async () => {
    await request(app).get("/api/benchmarking/abc").expect(400);
  });
});

describe("benchmark rank and history", () => {
  beforeEach(() => {
    initBenchmarkSamples(0);
    clearHistoryStore();
  });

  it("uses midranks and gives every tied sample half weight", () => {
    const metric = "credit_quality";
    expect(calculatePercentile(60, metric)).toBe(0);
    recordSample(metric, 60);
    expect(calculatePercentile(60, metric)).toBe(50);
    recordSample(metric, 60);
    expect(calculatePercentile(60, metric)).toBe(50);
    recordSample(metric, 20);
    recordSample(metric, 80);
    expect(calculatePercentile(60, metric)).toBe(50);
    expect(calculatePercentile(80, metric)).toBe(88);
    expect(calculatePercentile(90, metric)).toBe(100);
  });

  it("keeps evaluation and alerts from adding samples", async () => {
    const app = buildApp();
    const path = "/api/benchmarking/1/percentiles?metric=credit_quality";
    recordSample("credit_quality", 42);
    const first = await request(app).get(path).expect(200);
    await request(app).get("/api/benchmarking/1").expect(200);
    await request(app).get("/api/benchmarking/1/alerts").expect(200);
    const second = await request(app).get(path).expect(200);

    expect(second.body).toEqual(first.body);
    expect(second.body.total_projects_sampled).toBe(1);
  });

  it("returns a combined trend from both historical scores", async () => {
    const now = Date.now();
    recordScoreHistory(1, 49, 51, now - 1000);
    recordScoreHistory(1, 51, 56, now);
    const res = await request(buildApp())
      .get("/api/benchmarking/1/trend?metric=combined_score&benchmark=combined_score")
      .expect(200);

    expect(res.body.history).toEqual([
      { timestamp: now - 1000, value: 100 },
      { timestamp: now, value: 107 },
    ]);
    expect(res.body.trend_direction).toBe("improving");
  });
});
