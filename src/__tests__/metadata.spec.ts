import request from "supertest";
import express, { Express } from "express";
import metadataRouter from "../routes/metadata";
import { getMetadata, setMetadata, updateMetadata } from "../lib/metadata";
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

  it("rejects an array on PATCH with the same error as PUT", async () => {
    const before = await request(app).put("/metadata/4").send(valid).expect(200);
    const put = await request(app)
      .put("/metadata/4")
      .send({ ...valid, custom: [1] })
      .expect(400);
    const patch = await request(app)
      .patch("/metadata/4")
      .send({ custom: [1] })
      .expect(400);
    expect(patch.body.error.message).toBe(put.body.error.message);
    const after = await request(app).get("/metadata/4").expect(200);
    expect(after.body).toEqual(before.body);
  });

  it.each(["latitude", "longitude", "custom"])(
    "rejects non-finite %s on PUT and PATCH",
    (field) => {
      const before = setMetadata(5, valid);
      for (const value of [NaN, Infinity, -Infinity]) {
        const patch =
          field === "custom"
            ? { custom: { rating: value } }
            : { location: { ...valid.location, [field]: value } };
        expect(() => setMetadata(5, { ...valid, ...patch })).toThrow();
        expect(() => updateMetadata(5, patch)).toThrow();
        expect(getMetadata(5)).toEqual(before);
      }
    },
  );

  it("round-trips finite coordinate limits and rejects overflowing JSON numbers", async () => {
    const payload = {
      ...valid,
      location: { label: "Boundary", latitude: -90, longitude: 180 },
      custom: { rating: 1.5, certified: false, inverter: "SMA" },
    };
    await request(app).put("/metadata/6").send(payload).expect(200);
    await request(app)
      .patch("/metadata/6")
      .set("Content-Type", "application/json")
      .send('{"custom":{"rating":1e309}}')
      .expect(400);
    const after = await request(app).get("/metadata/6").expect(200);
    expect(after.body).toMatchObject(payload);
  });

  it("GET /metadata/:id — 404 when unset", async () => {
    await request(app).get("/metadata/999").expect(404);
  });

  describe("custom field deletion", () => {
    it("PATCH with custom_delete removes specified keys", async () => {
      await request(app)
        .put("/metadata/10")
        .send({
          ...valid,
          custom: { warranty_years: 25, certified: true, inverter: "SMA" },
        })
        .expect(200);

      const res = await request(app)
        .patch("/metadata/10")
        .send({ custom_delete: ["certified"] })
        .expect(200);

      expect(res.body.custom).toEqual({ warranty_years: 25, inverter: "SMA" });
      expect(res.body.custom).not.toHaveProperty("certified");
    });

    it("PATCH with custom_delete preserves unrelated fields", async () => {
      await request(app)
        .put("/metadata/11")
        .send({
          ...valid,
          custom: { a: 1, b: 2, c: 3, d: 4 },
        })
        .expect(200);

      const res = await request(app)
        .patch("/metadata/11")
        .send({ custom_delete: ["b", "d"] })
        .expect(200);

      expect(res.body.custom).toEqual({ a: 1, c: 3 });
    });

    it("PATCH can delete and add custom fields simultaneously", async () => {
      await request(app)
        .put("/metadata/12")
        .send({
          ...valid,
          custom: { old_field: "old", keep_field: "keep" },
        })
        .expect(200);

      const res = await request(app)
        .patch("/metadata/12")
        .send({
          custom: { new_field: "new" },
          custom_delete: ["old_field"],
        })
        .expect(200);

      expect(res.body.custom).toEqual({
        keep_field: "keep",
        new_field: "new",
      });
      expect(res.body.custom).not.toHaveProperty("old_field");
    });

    it("PATCH with custom_delete for non-existent key succeeds silently", async () => {
      await request(app)
        .put("/metadata/13")
        .send({
          ...valid,
          custom: { existing: "value" },
        })
        .expect(200);

      const res = await request(app)
        .patch("/metadata/13")
        .send({ custom_delete: ["non_existent_key"] })
        .expect(200);

      expect(res.body.custom).toEqual({ existing: "value" });
    });

    it("rejects custom_delete if not an array", async () => {
      await request(app).put("/metadata/14").send(valid).expect(200);

      await request(app)
        .patch("/metadata/14")
        .send({ custom_delete: "not_an_array" })
        .expect(400);

      await request(app)
        .patch("/metadata/14")
        .send({ custom_delete: { key: "value" } })
        .expect(400);
    });

    it("rejects custom_delete if array contains non-strings", async () => {
      await request(app).put("/metadata/15").send(valid).expect(200);

      await request(app)
        .patch("/metadata/15")
        .send({ custom_delete: ["valid", 123] })
        .expect(400);

      await request(app)
        .patch("/metadata/15")
        .send({ custom_delete: [null, "valid"] })
        .expect(400);
    });

    it("rejects custom_delete if array contains empty strings", async () => {
      await request(app).put("/metadata/16").send(valid).expect(200);

      await request(app)
        .patch("/metadata/16")
        .send({ custom_delete: ["valid", ""] })
        .expect(400);

      await request(app)
        .patch("/metadata/16")
        .send({ custom_delete: ["  "] })
        .expect(400);
    });

    it("validates custom field limits after deletion and addition", async () => {
      // Create metadata at field limit
      const customFields = Object.fromEntries(
        Array.from({ length: 50 }, (_, i) => [`field${i}`, i]),
      );
      await request(app)
        .put("/metadata/17")
        .send({ ...valid, custom: customFields })
        .expect(200);

      // Try to delete one and add two (should fail)
      await request(app)
        .patch("/metadata/17")
        .send({
          custom_delete: ["field0"],
          custom: { newField1: 1, newField2: 2 },
        })
        .expect(400);

      // Delete one and add one (should succeed)
      const res = await request(app)
        .patch("/metadata/17")
        .send({
          custom_delete: ["field0"],
          custom: { newField: 999 },
        })
        .expect(200);

      expect(res.body.custom).toHaveProperty("newField");
      expect(res.body.custom).not.toHaveProperty("field0");
      expect(Object.keys(res.body.custom).length).toBe(50);
    });

    it("PATCH deletion fails atomically on validation error", async () => {
      await request(app)
        .put("/metadata/18")
        .send({
          ...valid,
          custom: { field1: "value1", field2: "value2" },
        })
        .expect(200);

      // Try to delete a field but provide invalid custom data
      await request(app)
        .patch("/metadata/18")
        .send({
          custom_delete: ["field1"],
          custom: { invalid: null },
        })
        .expect(400);

      // Verify original data is unchanged
      const res = await request(app).get("/metadata/18").expect(200);
      expect(res.body.custom).toEqual({ field1: "value1", field2: "value2" });
    });

    it("PUT does not support custom_delete (replacement semantics)", async () => {
      await request(app)
        .put("/metadata/19")
        .send({
          ...valid,
          custom: { field1: "value1" },
        })
        .expect(200);

      // PUT with custom_delete should ignore it and replace entirely
      const res = await request(app)
        .put("/metadata/19")
        .send({
          ...valid,
          custom: { field2: "value2" },
          custom_delete: ["field1"],
        })
        .expect(200);

      // PUT replaces, so only field2 should exist
      // custom_delete is ignored in validateMetadata
      expect(res.body.custom).toEqual({ field2: "value2" });
      expect(res.body.custom).not.toHaveProperty("field1");
    });
  });

  describe("defensive snapshots", () => {
    it("getMetadata returns a defensive copy - mutating location does not affect store", () => {
      const original = setMetadata(20, valid);
      const retrieved = getMetadata(20);

      expect(retrieved).toBeDefined();
      expect(retrieved?.location.label).toBe("Lagos, Nigeria");

      // Mutate the retrieved location
      if (retrieved) {
        retrieved.location.label = "MUTATED";
        retrieved.location.latitude = 999;
      }

      // Verify store is unchanged
      const afterMutation = getMetadata(20);
      expect(afterMutation?.location.label).toBe("Lagos, Nigeria");
      expect(afterMutation?.location.latitude).toBe(6.5244);
    });

    it("getMetadata returns a defensive copy - mutating custom fields does not affect store", () => {
      setMetadata(21, valid);
      const retrieved = getMetadata(21);

      expect(retrieved).toBeDefined();
      expect(retrieved?.custom.warranty_years).toBe(25);

      // Mutate the retrieved custom fields
      if (retrieved) {
        retrieved.custom.warranty_years = 999;
        retrieved.custom.new_field = "injected";
        delete retrieved.custom.certified;
      }

      // Verify store is unchanged
      const afterMutation = getMetadata(21);
      expect(afterMutation?.custom.warranty_years).toBe(25);
      expect(afterMutation?.custom.certified).toBe(true);
      expect(afterMutation?.custom).not.toHaveProperty("new_field");
    });

    it("listMetadata returns defensive copies - mutations do not affect store", () => {
      setMetadata(22, { ...valid, name: "Project 22" });
      setMetadata(23, { ...valid, name: "Project 23" });

      const list = listMetadata();
      const project22 = list.find((m) => m.project_id === 22);
      const project23 = list.find((m) => m.project_id === 23);

      expect(project22).toBeDefined();
      expect(project23).toBeDefined();

      // Mutate retrieved items
      if (project22) {
        project22.name = "MUTATED 22";
        project22.location.label = "MUTATED LOCATION";
        project22.custom.warranty_years = 999;
      }
      if (project23) {
        project23.custom.certified = false;
        project23.custom.injected = "bad";
      }

      // Verify store is unchanged
      const after22 = getMetadata(22);
      const after23 = getMetadata(23);

      expect(after22?.name).toBe("Project 22");
      expect(after22?.location.label).toBe("Lagos, Nigeria");
      expect(after22?.custom.warranty_years).toBe(25);
      expect(after22?.custom).not.toHaveProperty("injected");

      expect(after23?.name).toBe("Project 23");
      expect(after23?.custom.certified).toBe(true);
      expect(after23?.custom).not.toHaveProperty("injected");
    });

    it("validated updates still update timestamps and appear in snapshots", async () => {
      // Create initial metadata
      const initial = await request(app)
        .put("/metadata/24")
        .send(valid)
        .expect(200);

      const initialTimestamp = initial.body.updated_at;

      // Wait a bit to ensure timestamp difference
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Perform a validated update
      const updated = await request(app)
        .patch("/metadata/24")
        .send({ custom: { new_field: "added" } })
        .expect(200);

      const updatedTimestamp = updated.body.updated_at;

      // Verify timestamp was updated
      expect(updatedTimestamp).not.toBe(initialTimestamp);
      expect(new Date(updatedTimestamp).getTime()).toBeGreaterThan(
        new Date(initialTimestamp).getTime(),
      );

      // Verify the update appears in subsequent reads
      const afterUpdate = await request(app).get("/metadata/24").expect(200);
      expect(afterUpdate.body.custom).toMatchObject({
        warranty_years: 25,
        certified: true,
        new_field: "added",
      });
      expect(afterUpdate.body.updated_at).toBe(updatedTimestamp);
    });

    it("multiple getMetadata calls return independent copies", () => {
      setMetadata(25, valid);

      const copy1 = getMetadata(25);
      const copy2 = getMetadata(25);

      expect(copy1).toBeDefined();
      expect(copy2).toBeDefined();

      // Mutate first copy
      if (copy1) {
        copy1.location.label = "MUTATED COPY 1";
        copy1.custom.warranty_years = 111;
      }

      // Verify second copy is unaffected
      expect(copy2?.location.label).toBe("Lagos, Nigeria");
      expect(copy2?.custom.warranty_years).toBe(25);

      // Verify store is unaffected
      const fromStore = getMetadata(25);
      expect(fromStore?.location.label).toBe("Lagos, Nigeria");
      expect(fromStore?.custom.warranty_years).toBe(25);
    });

    it("setMetadata does not pollute store with external mutations after return", () => {
      const returned = setMetadata(26, valid);

      // Mutate the returned object
      returned.name = "MUTATED NAME";
      returned.location.label = "MUTATED LOCATION";
      returned.custom.warranty_years = 999;
      returned.custom.injected = "bad";

      // Verify store was not affected by post-return mutations
      const fromStore = getMetadata(26);
      expect(fromStore?.name).toBe("Sunfield Array A");
      expect(fromStore?.location.label).toBe("Lagos, Nigeria");
      expect(fromStore?.custom.warranty_years).toBe(25);
      expect(fromStore?.custom).not.toHaveProperty("injected");
    });

    it("updateMetadata does not pollute store with external mutations after return", async () => {
      await request(app).put("/metadata/27").send(valid).expect(200);

      const updated = await request(app)
        .patch("/metadata/27")
        .send({ custom: { new_field: "value" } })
        .expect(200);

      // Simulate external mutation of response
      updated.body.location.label = "MUTATED";
      updated.body.custom.warranty_years = 999;

      // Verify store is unaffected
      const fromStore = await request(app).get("/metadata/27").expect(200);
      expect(fromStore.body.location.label).toBe("Lagos, Nigeria");
      expect(fromStore.body.custom.warranty_years).toBe(25);
    });
  });
});
