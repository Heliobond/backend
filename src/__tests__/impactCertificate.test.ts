import { createPublicKey, verify } from "node:crypto";
import { buildImpactCertificate, getImpactCertificatePublicKey } from "../lib/impactCertificate";

describe("impact certificates", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(["production", "staging"])("requires a signing seed in %s", (NODE_ENV) => {
    jest.replaceProperty(process, "env", { NODE_ENV });
    expect(() => getImpactCertificatePublicKey()).toThrow(
      "IMPACT_CERTIFICATE_PRIVATE_KEY is required",
    );
  });

  it("accepts a base64 seed and rejects PKCS8", () => {
    const seed = Buffer.alloc(32, 1).toString("base64");
    jest.replaceProperty(process, "env", {
      NODE_ENV: "production",
      IMPACT_CERTIFICATE_PRIVATE_KEY: seed,
    });
    expect(getImpactCertificatePublicKey()).toBeTruthy();
    process.env.IMPACT_CERTIFICATE_PRIVATE_KEY = Buffer.from(
      "302e020100300506032b657004220420" + "01".repeat(32),
      "hex",
    ).toString("base64");
    expect(() => getImpactCertificatePublicKey()).toThrow("32-byte Ed25519 seed");
  });

  it("uses the quarter's actual length and hashes changed content", () => {
    const project = {
      id: 1,
      power_output_kw: 1,
      funding: 100,
      certified: true,
      certification_status: "certified",
      contract_id: "vault",
      ledger: 42,
      data_source_id: "solar",
    };
    jest.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-05-01T00:00:00.000Z");
    const certificate = buildImpactCertificate("GTEST", "2026-Q1", [project]);
    expect(certificate.projects[0].measured_output_kwh).toBe(90 * 24);
    expect(
      buildImpactCertificate("GTEST", "2024-Q1", [project]).projects[0].measured_output_kwh,
    ).toBe(91 * 24);
    expect(buildImpactCertificate("GTEST", "2026-Q1", [project]).certificate_id).toBe(
      certificate.certificate_id,
    );
    expect(
      buildImpactCertificate("GTEST", "2026-Q1", [{ ...project, ledger: 43 }]).certificate_id,
    ).not.toBe(certificate.certificate_id);
  });

  it("attributes measured output and signs the certificate", () => {
    const certificate = buildImpactCertificate("GTEST", "2026-Q3", [
      {
        id: 1,
        power_output_kw: 10,
        funding: 100,
        certified: true,
        certification_status: "certified",
        contract_id: "vault-1",
        ledger: 42,
        data_source_id: "solar-1",
      },
    ]);
    expect(certificate.projects[0].measured_output_kwh).toBe(22080);
    expect(certificate.projects[0].pool_share_bps).toBe(10000);
    expect(certificate.signature.value).toBeTruthy();
    const publicKey = createPublicKey({
      key: Buffer.from(getImpactCertificatePublicKey(), "base64"),
      format: "der",
      type: "spki",
    });
    expect(publicKey).toBeTruthy();

    const { signature, ...unsigned } = certificate;
    expect(
      verify(
        null,
        Buffer.from(JSON.stringify(unsigned)),
        publicKey,
        Buffer.from(signature.value, "base64"),
      ),
    ).toBe(true);

    const tampered = { ...unsigned, period: "2026-Q4" };
    expect(
      verify(
        null,
        Buffer.from(JSON.stringify(tampered)),
        publicKey,
        Buffer.from(signature.value, "base64"),
      ),
    ).toBe(false);
  });
});
