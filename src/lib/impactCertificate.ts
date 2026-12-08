import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";

export type CertificateFormat = "json" | "pdf";

export interface ImpactProjectInput {
  id: number;
  power_output_kw: number;
  funding: number;
  certified: boolean;
  certification_status: string;
  contract_id: string;
  ledger: number;
  data_source_id: string;
}

export interface ImpactCertificate {
  certificate_id: string;
  schema_version: "1.0";
  investor_address: string;
  period: string;
  generated_at: string;
  methodology: {
    output_unit: "kWh";
    avoided_emissions_unit: "tCO2e";
    grid_emission_factor_kg_per_kwh: number;
    attribution: "time-weighted pool share";
    note: string;
  };
  projects: Array<{
    project_id: number;
    certified: boolean;
    certification_status: string;
    measured_output_kwh: number;
    pool_share_bps: number;
    attributed_output_kwh: number;
    avoided_emissions_tco2e: number;
    source: { contract_id: string; ledger: number; data_source_id: string };
  }>;
  carbon_credit_balance: {
    amount: number;
    unit: "tCO2e";
    source: { contract_id: string; ledger: number };
  };
  signature: { algorithm: "Ed25519"; value: string; public_key_url: string };
}

const GRID_EMISSION_FACTOR_KG_PER_KWH = 0.442;
const PRIVATE_KEY_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const PKCS8_ED25519_DER_LENGTH = PRIVATE_KEY_PREFIX.length + 32; // 48 bytes
const PUBLIC_KEY_URL = "/.well-known/heliobond-impact-key";
const RESTRICTED_ENVIRONMENTS = new Set(["production", "staging"]);

/**
 * Returns the exact number of calendar days in a reporting period (`YYYY-Q[1-4]` or `YYYY`).
 */
export function daysInReportingPeriod(period: string): number {
  const quarterMatch = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarterMatch) {
    const year = Number(quarterMatch[1]);
    const quarter = Number(quarterMatch[2]);
    const startMonth = (quarter - 1) * 3;
    const startMs = Date.UTC(year, startMonth, 1);
    const endMs = Date.UTC(year, startMonth + 3, 1);
    return Math.round((endMs - startMs) / 86_400_000);
  }
  const yearMatch = /^(\d{4})$/.exec(period);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    const startMs = Date.UTC(year, 0, 1);
    const endMs = Date.UTC(year + 1, 0, 1);
    return Math.round((endMs - startMs) / 86_400_000);
  }
  throw new Error(`Unsupported reporting period "${period}"; expected YYYY-Q[1-4] or YYYY`);
}

function privateKey() {
  const configured = process.env.IMPACT_CERTIFICATE_PRIVATE_KEY?.trim();
  const nodeEnv = (process.env.NODE_ENV ?? "development").toLowerCase();

  if (!configured) {
    if (RESTRICTED_ENVIRONMENTS.has(nodeEnv)) {
      throw new Error(
        `IMPACT_CERTIFICATE_PRIVATE_KEY must be configured in ${nodeEnv}; refusing to use development fallback signing key`,
      );
    }
    const devSeed = createHash("sha256")
      .update("heliobond-impact-certificate-development-key")
      .digest();
    const der = Buffer.concat([PRIVATE_KEY_PREFIX, devSeed]);
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  }

  const decoded = Buffer.from(configured, "base64");
  if (
    decoded.length !== PKCS8_ED25519_DER_LENGTH ||
    !decoded.subarray(0, PRIVATE_KEY_PREFIX.length).equals(PRIVATE_KEY_PREFIX)
  ) {
    throw new Error(
      "IMPACT_CERTIFICATE_PRIVATE_KEY must be a base64-encoded Ed25519 PKCS8 DER private key (48 bytes)",
    );
  }
  return createPrivateKey({ key: decoded, format: "der", type: "pkcs8" });
}

/** Validate the signing key configuration eagerly at startup. */
export function validateImpactCertificateKeyConfig(): void {
  privateKey();
}

export function getImpactCertificatePublicKey(): string {
  return createPublicKey(privateKey()).export({ format: "der", type: "spki" }).toString("base64");
}

function round(value: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function canonicalPayload(certificate: Omit<ImpactCertificate, "signature">): string {
  return JSON.stringify(certificate);
}

export function buildImpactCertificate(
  investorAddress: string,
  period: string,
  projects: ImpactProjectInput[],
): ImpactCertificate {
  const periodDays = daysInReportingPeriod(period);
  const totalFunding = projects.reduce((sum, project) => sum + Math.max(project.funding, 0), 0);
  const rows = projects.map((project) => {
    const share = totalFunding > 0 ? Math.max(project.funding, 0) / totalFunding : 0;
    const outputKwh = Math.max(project.power_output_kw, 0) * 24 * periodDays;
    return {
      project_id: project.id,
      certified: project.certified,
      certification_status: project.certification_status,
      measured_output_kwh: round(outputKwh, 3),
      pool_share_bps: Math.round(share * 10000),
      attributed_output_kwh: round(outputKwh * share, 3),
      avoided_emissions_tco2e: round(
        (outputKwh * share * GRID_EMISSION_FACTOR_KG_PER_KWH) / 1000,
        6,
      ),
      source: {
        contract_id: project.contract_id,
        ledger: project.ledger,
        data_source_id: project.data_source_id,
      },
    };
  });

  const contentHash = createHash("sha256")
    .update(JSON.stringify({ investorAddress, period, rows }))
    .digest("hex")
    .slice(0, 24);

  const unsigned = {
    certificate_id: `impact-${contentHash}`,
    schema_version: "1.0" as const,
    investor_address: investorAddress,
    period,
    generated_at: new Date().toISOString(),
    methodology: {
      output_unit: "kWh" as const,
      avoided_emissions_unit: "tCO2e" as const,
      grid_emission_factor_kg_per_kwh: GRID_EMISSION_FACTOR_KG_PER_KWH,
      attribution: "time-weighted pool share" as const,
      note: `Measured output over the ${periodDays}-day reporting period is attributed by each project's investment share; only certified projects are treated as verified impact.`,
    },
    projects: rows,
    carbon_credit_balance: {
      amount: round(
        rows
          .filter((row) => row.certified)
          .reduce((sum, row) => sum + row.avoided_emissions_tco2e, 0),
        6,
      ),
      unit: "tCO2e" as const,
      source: {
        contract_id: "investment_vault",
        ledger: Math.max(0, ...projects.map((project) => project.ledger)),
      },
    },
  };
  const signature = sign(null, Buffer.from(canonicalPayload(unsigned)), privateKey()).toString(
    "base64",
  );
  return {
    ...unsigned,
    signature: { algorithm: "Ed25519", value: signature, public_key_url: PUBLIC_KEY_URL },
  };
}

export function certificatePdf(certificate: ImpactCertificate): Buffer {
  const lines = [
    "HelioBond Verifiable Impact Certificate",
    `Certificate: ${certificate.certificate_id}`,
    `Investor: ${certificate.investor_address}`,
    `Period: ${certificate.period}`,
    `Signature: ${certificate.signature.value}`,
    ...certificate.projects.map(
      (project) =>
        `Project ${project.project_id}: ${project.attributed_output_kwh} kWh, ${project.avoided_emissions_tco2e} tCO2e, certified=${project.certified}`,
    ),
  ];
  const escaped = lines.map((line) =>
    line.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)"),
  );
  const content = `BT /F1 10 Tf 40 760 Td ${escaped.map((line) => `(${line}) Tj 0 -16 Td`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  objects.forEach((object, index) => {
    offsets[index + 1] = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n `)
    .join(
      "\n",
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}
