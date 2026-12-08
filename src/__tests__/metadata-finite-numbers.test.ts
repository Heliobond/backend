import {
  setMetadata,
  updateMetadata,
  getMetadata,
  MetadataValidationError,
} from "../lib/metadata";

describe("metadata finite numeric validation (#1008)", () => {
  const validInput = {
    name: "Nairobi Microgrid",
    description: "Solar microgrid",
    location: { label: "Nairobi, Kenya", latitude: -1.2921, longitude: 36.8219 },
    installation_date: "2024-03-10",
    custom: { capacity_kw: 250, active: true, tier: "gold" },
  };

  it("rejects NaN and Infinity in custom fields without mutating stored metadata", () => {
    setMetadata(10081, validInput);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => updateMetadata(10081, { custom: { capacity_kw: bad } })).toThrow(
        MetadataValidationError,
      );
      expect(() => setMetadata(10082, { ...validInput, custom: { metric: bad } })).toThrow(
        MetadataValidationError,
      );
    }

    expect(getMetadata(10081)?.custom).toEqual({
      capacity_kw: 250,
      active: true,
      tier: "gold",
    });
  });

  it("rejects NaN and Infinity in location coordinates without mutating stored metadata", () => {
    setMetadata(10083, validInput);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        updateMetadata(10083, { location: { label: "Nairobi, Kenya", latitude: bad } }),
      ).toThrow(MetadataValidationError);
      expect(() =>
        updateMetadata(10083, { location: { label: "Nairobi, Kenya", longitude: bad } }),
      ).toThrow(MetadataValidationError);
    }

    expect(getMetadata(10083)?.location).toEqual({
      label: "Nairobi, Kenya",
      latitude: -1.2921,
      longitude: 36.8219,
    });
  });

  it("accepts finite boundary coordinates and scalar custom values", () => {
    const saved = setMetadata(10084, {
      ...validInput,
      location: { label: "Boundary", latitude: -90, longitude: 180 },
      custom: { zero: 0, negative: -42.5, flag: false, note: "ok" },
    });

    expect(saved.location).toEqual({ label: "Boundary", latitude: -90, longitude: 180 });
    expect(saved.custom).toEqual({ zero: 0, negative: -42.5, flag: false, note: "ok" });
  });
});
