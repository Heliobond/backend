import request from "supertest";
import express, { Express } from "express";
import metadataRouter from "../routes/metadata";
import { errorHandler } from "../middleware/errors";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/metadata", metadataRouter);
  app.use(errorHandler);
  return app;
}

const valid = {
  name: "Sunfield Array A",
  description: "Rooftop installation",
  location: { label: "Lagos, Nigeria", latitude: 6.5244, longitude: 3.3792 },
  installation_date: "2025-03-01",
  custom: { warranty_years: 25, certified: true },
};

describe("project metadata routes", () => {
  let app: Express;

  beforeEach(() => {
    app = buildApp();
  });

  it("PUT /metadata/:id — stores valid metadata and includes panel_config field", async () => {
    const res = await request(app).put("/metadata/1").send(valid).expect(200);
    expect(res.body).toMatchObject({ project_id: 1, name: "Sunfield Array A" });
    expect(res.body).toHaveProperty("panel_config");
  });

  it("PUT /metadata/:id — rejects a bad installation_date", async () => {
    await request(app)
      .put("/metadata/2")
      .send({ ...valid, installation_date: "March 2025" })
      .expect(400);
  });

  it.each(["2025-02-29", "2024-02-30", "2025-04-31"])(
    "rejects the impossible installation date %s",
    async (installation_date) => {
      await request(app)
        .put("/metadata/2")
        .send({ ...valid, installation_date })
        .expect(400);
    },
  );

  it("preserves a valid leap day", async () => {
    const installation_date = "2024-02-29";
    const response = await request(app)
      .put("/metadata/2")
      .send({ ...valid, installation_date })
      .expect(200);
    expect(response.body.installation_date).toBe(installation_date);
  });

  it("PUT /metadata/:id — rejects missing location label", async () => {
    await request(app)
      .put("/metadata/2")
      .send({ ...valid, location: { latitude: 1 } })
      .expect(400);
  });

  it("PUT /metadata/:id — rejects a non-scalar custom field", async () => {
    await request(app)
      .put("/metadata/2")
      .send({ ...valid, custom: { nested: { a: 1 } } })
      .expect(400);
  });

  it("rejects oversized names and custom field payloads", async () => {
    await request(app)
      .put("/metadata/1")
      .send({ ...valid, name: "x".repeat(256) })
      .expect(400);
    await request(app)
      .put("/metadata/1")
      .send({
        ...valid,
        custom: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i])),
      })
      .expect(400);
  });

  it("PATCH /metadata/:id — merges custom fields", async () => {
    await request(app).put("/metadata/3").send(valid).expect(200);
    const res = await request(app)
      .patch("/metadata/3")
      .send({ custom: { inverter: "SMA" } })
      .expect(200);
    expect(res.body.custom).toMatchObject({ warranty_years: 25, inverter: "SMA" });
  });

  it("GET /metadata/:id — 404 when unset", async () => {
    await request(app).get("/metadata/999").expect(404);
  });
});
