import {
  setMetadata,
  updateMetadata,
  getMetadata,
  MetadataValidationError,
} from "../lib/metadata";

describe("metadata installation_date calendar validation (#1007)", () => {
  const baseInput = {
    name: "Accra Solar Park",
    description: "Grid-tied solar park",
    location: { label: "Accra, Ghana" },
    installation_date: "2024-06-01",
  };

  it("rejects non-leap-year February 29 and dates beyond month length", () => {
    setMetadata(10071, baseInput);

    const impossibleDates = [
      "2025-02-29",
      "1900-02-29",
      "2024-02-30",
      "2025-04-31",
      "2025-06-31",
      "2025-09-31",
      "2025-11-31",
      "2025-13-01",
      "2025-00-10",
      "2025-01-00",
    ];

    for (const badDate of impossibleDates) {
      expect(() => setMetadata(10072, { ...baseInput, installation_date: badDate })).toThrow(
        MetadataValidationError,
      );
      expect(() => updateMetadata(10071, { installation_date: badDate })).toThrow(
        MetadataValidationError,
      );
    }

    expect(getMetadata(10071)?.installation_date).toBe("2024-06-01");
  });

  it("accepts real leap days and retains the YYYY-MM-DD wire representation", () => {
    const leap2024 = setMetadata(10073, { ...baseInput, installation_date: "2024-02-29" });
    expect(leap2024.installation_date).toBe("2024-02-29");

    const leap2000 = updateMetadata(10073, { installation_date: "2000-02-29" });
    expect(leap2000.installation_date).toBe("2000-02-29");
  });
});
