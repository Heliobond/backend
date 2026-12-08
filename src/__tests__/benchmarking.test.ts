import request from "supertest";
import express, { Express } from "express";
import benchmarkingRouter from "../routes/benchmarking";
import { errorHandler } from "../middleware/errors";
import {
  initBenchmarkSamples,
  recordSample,
  calculatePercentile,
  getPercentileRanking,
  clearBenchmarkSamples,
  trendVsBenchmark,
} from "../lib/benchmarking";
import { recordScoreHistory, clearHistoryStore } from "../lib/history";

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

describe("benchmarking percentile and trend math (#856)", () => {
  beforeEach(() => {
    clearBenchmarkSamples("test_metric");
    clearHistoryStore();
  });

  it("matches midpoint percentile rank formula on known fixtures", () => {
    for (const v of [10, 20, 30, 40]) {
      recordSample("test_metric", v);
    }
    // below=1, equal=1, n=4 => (1 + 0.5)/4 * 100 = 37.5 => 38
    expect(calculatePercentile(20, "test_metric")).toBe(38);
    // below=3, equal=1, n=4 => (3 + 0.5)/4 * 100 = 87.5 => 88
    expect(calculatePercentile(40, "test_metric")).toBe(88);
    // Small 2-sample set does not inflate to 0/100
    clearBenchmarkSamples("test_metric");
    recordSample("test_metric", 10);
    recordSample("test_metric", 20);
    expect(calculatePercentile(10, "test_metric")).toBe(25);
    expect(calculatePercentile(20, "test_metric")).toBe(75);
  });

  it("returns 50th percentile for an all-equal population", () => {
    for (let i = 0; i < 5; i++) {
      recordSample("test_metric", 70);
    }
    expect(calculatePercentile(70, "test_metric")).toBe(50);
  });

  it("does not self-pollute the sample population on repeated evaluations", () => {
    initBenchmarkSamples(10);
    const first = getPercentileRanking(1, "credit_quality");
    const second = getPercentileRanking(1, "credit_quality");
    const third = getPercentileRanking(1, "credit_quality");
    expect(first.total_projects_sampled).toBe(10);
    expect(second.total_projects_sampled).toBe(10);
    expect(third.total_projects_sampled).toBe(10);
    expect(second.percentile).toBe(first.percentile);
    expect(third.percentile).toBe(first.percentile);
  });

  it("computes combined_score history in trendVsBenchmark", () => {
    const now = Date.now();
    recordScoreHistory(1, 60, 50, now - 3600_000);
    recordScoreHistory(1, 70, 60, now);
    const trend = trendVsBenchmark(1, "combined_score", "combined_score");
    expect(trend.history).toHaveLength(2);
    expect(trend.history[0].value).toBe(110);
    expect(trend.history[1].value).toBe(130);
    expect(trend.trend_direction).toBe("improving");
  });
});
