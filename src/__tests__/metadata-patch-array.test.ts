import {
  setMetadata,
  updateMetadata,
  getMetadata,
  MetadataValidationError,
} from "../lib/metadata";

describe("metadata PATCH custom validation (#1009)", () => {
  const baseInput = {
    name: "Lagos Solar Array",
    description: "Community solar installation",
    location: { label: "Lagos, Nigeria", latitude: 6.5244, longitude: 3.3792 },
    installation_date: "2024-06-15",
    custom: { installer: "HelioTech", panels: 40 },
  };

  it("rejects array-shaped custom fields on PATCH with the same error as PUT", () => {
    setMetadata(10091, baseInput);

    let putError: unknown;
    try {
      setMetadata(10092, { ...baseInput, custom: ["a", "b"] });
    } catch (err) {
      putError = err;
    }

    let patchError: unknown;
    try {
      updateMetadata(10091, { custom: ["a", "b"] });
    } catch (err) {
      patchError = err;
    }

    expect(putError).toBeInstanceOf(MetadataValidationError);
    expect(patchError).toBeInstanceOf(MetadataValidationError);
    expect((patchError as Error).message).toBe((putError as Error).message);
    // Stored metadata must remain untouched
    expect(getMetadata(10091)?.custom).toEqual({ installer: "HelioTech", panels: 40 });
  });

  it("still merges valid partial custom objects field by field on PATCH", () => {
    setMetadata(10093, baseInput);
    const updated = updateMetadata(10093, { custom: { panels: 48, verified: true } });

    expect(updated.custom).toEqual({
      installer: "HelioTech",
      panels: 48,
      verified: true,
    });
  });
});
