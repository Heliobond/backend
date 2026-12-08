import { createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import {
  buildImpactCertificate,
  daysInReportingPeriod,
  getImpactCertificatePublicKey,
  validateImpactCertificateKeyConfig,
} from "../lib/impactCertificate";

describe("impact certificates", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("attributes period-scaled measured output and signs the certificate", () => {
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
    // 2026-Q3 has 92 days (Jul 31 + Aug 31 + Sep 30): 10 kW * 24 h * 92 d = 22080 kWh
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

  it("scales 2026-Q1 output to 90 days instead of 365 (#848)", () => {
    expect(daysInReportingPeriod("2026-Q1")).toBe(90);
    expect(daysInReportingPeriod("2024-Q1")).toBe(91); // leap year
    const cert = buildImpactCertificate("GTEST", "2026-Q1", [
      {
        id: 1,
        power_output_kw: 10,
        funding: 100,
        certified: true,
        certification_status: "certified",
        contract_id: "vault-1",
        ledger: 1,
        data_source_id: "solar-1",
      },
    ]);
    expect(cert.projects[0].measured_output_kwh).toBe(10 * 24 * 90);
  });

  it("refuses dev fallback signing key in production and staging (#848)", () => {
    delete process.env.IMPACT_CERTIFICATE_PRIVATE_KEY;
    process.env.NODE_ENV = "production";
    expect(() => validateImpactCertificateKeyConfig()).toThrow(/IMPACT_CERTIFICATE_PRIVATE_KEY/);

    process.env.NODE_ENV = "staging";
    expect(() => getImpactCertificatePublicKey()).toThrow(/IMPACT_CERTIFICATE_PRIVATE_KEY/);
  });

  it("accepts documented base64 PKCS8 DER Ed25519 key and rejects raw 32-byte seed (#848)", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8Base64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    process.env.NODE_ENV = "production";
    process.env.IMPACT_CERTIFICATE_PRIVATE_KEY = pkcs8Base64;
    expect(() => validateImpactCertificateKeyConfig()).not.toThrow();

    process.env.IMPACT_CERTIFICATE_PRIVATE_KEY = randomBytes(32).toString("base64");
    expect(() => validateImpactCertificateKeyConfig()).toThrow(/PKCS8 DER/);
  });

  it("produces distinct content-addressed certificate_id when content changes (#848)", () => {
    const baseProject = {
      id: 1,
      power_output_kw: 10,
      funding: 100,
      certified: true,
      certification_status: "certified",
      contract_id: "vault-1",
      ledger: 42,
      data_source_id: "solar-1",
    };
    const cert1 = buildImpactCertificate("GTEST", "2026-Q1", [baseProject]);
    const cert2 = buildImpactCertificate("GTEST", "2026-Q1", [
      { ...baseProject, power_output_kw: 12 },
    ]);
    expect(cert1.certificate_id).not.toBe(cert2.certificate_id);
  });
});
