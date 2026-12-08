import { Router, Request, Response, NextFunction } from "express";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { getTotalProjects } from "../lib/registry";
import { getSolarData, getSatelliteData } from "./iot";
import { computeScores } from "../lib/scoring";
import {
  createDefaultFinancialInput,
  calculateNPV,
  calculatePaybackPeriod,
} from "../lib/financial";
import { getAuditLog } from "../lib/audit";
import { ApiError, badRequest, maxProjectId } from "../middleware/errors";
import { walletChallenge } from "../middleware/walletAuth";
import { timingSafeCompare } from "../lib/timing-safe";
import { buildImpactCertificate, certificatePdf } from "../lib/impactCertificate";

const CARBON_OFFSET_FACTOR = 0.05;
const CARBON_CREDIT_FACTOR = 0.5;

const router = Router();

function validPeriod(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-Q[1-4]$/.test(value);
}

const MAX_WALLET_TIMESTAMP_AGE_MS = 5 * 60 * 1000;

function isAuthorizedAdminBearer(req: Request): boolean {
  const configuredAdminKey = process.env.ADMIN_API_KEY;
  if (!configuredAdminKey) return false;
  const authorization = req.headers.authorization ?? "";
  return timingSafeCompare(authorization, `Bearer ${configuredAdminKey}`);
}

function isVerifiedWalletOwner(req: Request, address: string): boolean {
  const wallet = req.header("x-wallet-address")?.trim();
  const signature = req.header("x-wallet-signature")?.trim();
  const timestamp = req.header("x-wallet-timestamp")?.trim();
  if (!wallet || wallet !== address || !signature || !timestamp) return false;
  if (!StrKey.isValidEd25519PublicKey(address)) return false;

  const timestampMs = Number(timestamp);
  if (
    !Number.isFinite(timestampMs) ||
    !Number.isInteger(timestampMs) ||
    Math.abs(Date.now() - timestampMs) > MAX_WALLET_TIMESTAMP_AGE_MS
  ) {
    return false;
  }

  try {
    const keypair = Keypair.fromPublicKey(address);
    const challenge = walletChallenge(timestamp, req.method, `${req.baseUrl}${req.path}`, "");
    const signatureBytes = Buffer.from(signature, "base64");
    return keypair.verify(Buffer.from(challenge, "utf8"), signatureBytes);
  } catch {
    return false;
  }
}

function assertCertificateAccess(req: Request, address: string): void {
  if (isAuthorizedAdminBearer(req) || isVerifiedWalletOwner(req, address)) {
    return;
  }
  throw new ApiError(
    403,
    "forbidden",
    "Only the authenticated wallet owner or an administrator may fetch an impact certificate.",
  );
}

// Helper to collect all project details deterministically
async function getPortfolioData() {
  const total = await getTotalProjects();
  const ids = Array.from({ length: total }, (_, i) => i + 1);

  return ids.map((id) => {
    const solar = getSolarData(id);
    const satellite = getSatelliteData(id);
    const scores = computeScores({ solar, satellite });
    // Deterministic funding based on project ID
    const funding = 250000 + ((id * 150000) % 600000);
    // Expected output based on capacity factor
    const expected_output = solar.max_power_kw * 24 * 365 * 0.2; // 20% capacity factor
    const actual_output = solar.power_output_kw * 24 * 365 * 0.2;
    const actual_vs_expected_ratio = expected_output > 0 
      ? Math.min(1.2, Math.max(0.5, actual_output / expected_output))
      : 0;

    return {
      id,
      solar,
      satellite,
      scores,
      funding,
      funding_source: "simulated",
      actual_vs_expected_ratio,
    };
  });
}

// GET /dashboard — Investor Dashboard Data
router.get("/dashboard", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const portfolio = await getPortfolioData();
    if (portfolio.length === 0) {
      return res.json({
        portfolio_summary: {
          total_projects: 0,
          total_power_output_kw: 0,
          avg_credit_quality: 0,
          avg_green_impact: 0,
          total_portfolio_value: 0,
          total_carbon_offsets_tonnes: 0,
        },
        recent_activities: [],
      });
    }

    const totalPower = portfolio.reduce((acc, p) => acc + p.solar.power_output_kw, 0);
    const totalCreditQuality = portfolio.reduce((acc, p) => acc + p.scores.credit_quality, 0);
    const totalGreenImpact = portfolio.reduce((acc, p) => acc + p.scores.green_impact, 0);
    const totalFunding = portfolio.reduce((acc, p) => acc + p.funding, 0);
    // Formula for carbon offsets: power_output_kw * green_impact * constant factor
    const totalCarbonOffsets = portfolio.reduce(
      (acc, p) => acc + p.solar.power_output_kw * p.scores.green_impact * CARBON_OFFSET_FACTOR,
      0,
    );

    const recentAuditLogs = getAuditLog().slice(-5).reverse();

    res.json({
      portfolio_summary: {
        total_projects: portfolio.length,
        total_power_output_kw: Math.round(totalPower * 100) / 100,
        avg_credit_quality: Math.round((totalCreditQuality / portfolio.length) * 100) / 100,
        avg_green_impact: Math.round((totalGreenImpact / portfolio.length) * 100) / 100,
        total_portfolio_value: totalFunding,
        total_carbon_offsets_tonnes: Math.round(totalCarbonOffsets * 100) / 100,
      },
      recent_activities: recentAuditLogs,
    });
  } catch (error) {
    next(error);
  }
});

// GET /:address/impact-certificate — verifiable investor impact certificate
router.get(
  "/:address/impact-certificate",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const address = String(req.params.address).trim();
      const period = req.query.period;
      const format = req.query.format === undefined ? "json" : req.query.format;
      if (!address || address.length > 128)
        throw badRequest("address must be a non-empty wallet address");
      if (!validPeriod(period)) throw badRequest("period must use YYYY-Q1 through YYYY-Q4 format");
      if (format !== "json" && format !== "pdf") throw badRequest("format must be json or pdf");
      assertCertificateAccess(req, address);

      const portfolio = await getPortfolioData();
      const projects = portfolio.map((project) => ({
        id: project.id,
        power_output_kw: project.solar.power_output_kw,
        funding: project.funding,
        certified: project.id % 3 !== 0,
        certification_status: project.id % 3 !== 0 ? "certified" : "uncertified",
        contract_id: `project_registry:project-${project.id}`,
        ledger: project.id,
        data_source_id: `iot:solar:${project.id}`,
      }));
      const certificate = buildImpactCertificate(address, period, projects);
      if (format === "pdf") {
        res
          .type("application/pdf")
          .set("Content-Disposition", `attachment; filename="${certificate.certificate_id}.pdf"`)
          .send(certificatePdf(certificate));
        return;
      }
      res.json(certificate);
    } catch (error) {
      next(error);
    }
  },
);

// GET /performance-report — Performance Reports
router.get("/performance-report", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const portfolio = await getPortfolioData();
    const reports = portfolio.map((p) => {
      let status: "Optimal" | "Underperforming" | "Critical" = "Optimal";
      if (p.actual_vs_expected_ratio < 0.8) {
        status = "Critical";
      } else if (p.actual_vs_expected_ratio < 0.95) {
        status = "Underperforming";
      }

      return {
        project_id: p.id,
        efficiency_pct: p.solar.efficiency_pct,
        power_output_kw: p.solar.power_output_kw,
        ndvi_score: p.satellite.ndvi_score,
        actual_vs_expected_ratio: Math.round(p.actual_vs_expected_ratio * 100) / 100,
        performance_status: status,
      };
    });

    res.json({
      generated_at: Date.now(),
      projects: reports,
    });
  } catch (error) {
    next(error);
  }
});

// GET /financial-summary — Financial Summaries
router.get("/financial-summary", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const portfolio = await getPortfolioData();
    const projectFinancials = portfolio.map((p) => {
      const input = createDefaultFinancialInput(p.solar.max_power_kw, p.solar.efficiency_pct);
      const npvResult = calculateNPV(input);
      const paybackResult = calculatePaybackPeriod(input);

      // ROI = Net benefit over lifetime / installation cost
      const lifetimeYears = input.project_lifetime_years;
      const totalBenefits = npvResult.discounted_cash_flows.reduce(
        (acc, cf) => acc + cf.revenue,
        0,
      );
      const totalOpsCosts = npvResult.discounted_cash_flows.reduce(
        (acc, cf) => acc + cf.maintenance_cost,
        0,
      );
      const netBenefits = totalBenefits - totalOpsCosts + (input.salvage_value ?? 0);
      const roi =
        input.installation_cost > 0
          ? (netBenefits - input.installation_cost) / input.installation_cost
          : 0;

      return {
        project_id: p.id,
        installation_cost: Math.round(input.installation_cost * 100) / 100,
        npv: Math.round(npvResult.npv * 100) / 100,
        payback_period_years: paybackResult.reaches_payback
          ? Math.round(paybackResult.payback_years * 10) / 10
          : null,
        roi_pct: Math.round(roi * 1000) / 10,
      };
    });

    if (projectFinancials.length === 0) {
      return res.json({
        portfolio_financials: {
          total_installation_cost: 0,
          total_npv: 0,
          avg_payback_period_years: null,
          avg_roi_pct: 0,
        },
        projects: [],
      });
    }

    const totalCost = projectFinancials.reduce((acc, p) => acc + p.installation_cost, 0);
    const totalNpv = projectFinancials.reduce((acc, p) => acc + p.npv, 0);
    const validPaybacks = projectFinancials.filter((p) => p.payback_period_years !== null) as Array<
      (typeof projectFinancials)[0] & { payback_period_years: number }
    >;
    const avgPayback =
      validPaybacks.length > 0
        ? validPaybacks.reduce((acc, p) => acc + p.payback_period_years, 0) / validPaybacks.length
        : null;
    const avgRoi =
      projectFinancials.reduce((acc, p) => acc + p.roi_pct, 0) / projectFinancials.length;

    res.json({
      portfolio_financials: {
        total_installation_cost: Math.round(totalCost * 100) / 100,
        total_npv: Math.round(totalNpv * 100) / 100,
        avg_payback_period_years: avgPayback !== null ? Math.round(avgPayback * 10) / 10 : null,
        avg_roi_pct: Math.round(avgRoi * 10) / 10,
      },
      projects: projectFinancials,
    });
  } catch (error) {
    next(error);
  }
});

// GET /compliance-report — Compliance Reports
router.get("/compliance-report", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 50;
    const rawOffset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
    const limit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 50));
    const offset = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);

    const portfolio = await getPortfolioData();
    const reports = portfolio.map((p) => {
      // ESG status based on credit quality and green impact
      const score = (p.scores.credit_quality + p.scores.green_impact) / 2;
      let status: "Compliant" | "Warning" | "Non-Compliant" = "Compliant";
      if (score < 50) {
        status = "Non-Compliant";
      } else if (score < 70) {
        status = "Warning";
      }

      // Carbon credits: simulated registry entry
      const carbonCredits = Math.round(
        p.solar.power_output_kw * p.scores.green_impact * CARBON_CREDIT_FACTOR,
      );

      return {
        project_id: p.id,
        green_impact: p.scores.green_impact,
        ndvi_score: p.satellite.ndvi_score,
        carbon_credits_issued: carbonCredits,
        compliance_status: status,
      };
    });

    const totalCredits = reports.reduce((acc, r) => acc + r.carbon_credits_issued, 0);
    const avgGreenImpact =
      portfolio.length > 0
        ? portfolio.reduce((acc, p) => acc + p.scores.green_impact, 0) / portfolio.length
        : 0;

    let portfolioStatus: "Compliant" | "Warning" | "Non-Compliant" = "Compliant";
    if (avgGreenImpact < 50) {
      portfolioStatus = "Non-Compliant";
    } else if (avgGreenImpact < 70) {
      portfolioStatus = "Warning";
    }

    res.json({
      portfolio_compliance: {
        portfolio_esg_score: Math.round(avgGreenImpact * 100) / 100,
        total_carbon_credits_issued: totalCredits,
        portfolio_status: portfolioStatus,
      },
      projects: reports,
      audit_logs: getAuditLog({ limit, offset }),
    });
  } catch (error) {
    next(error);
  }
});

// POST /custom-report — Custom Report Generation
router.post("/custom-report", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { project_ids, sections } = req.body;

    if (project_ids !== undefined) {
      if (!Array.isArray(project_ids)) {
        throw badRequest("project_ids must be an array of positive integers");
      }
      if (project_ids.length > 20) {
        throw badRequest("project_ids cannot exceed 20 projects");
      }
      if (!project_ids.every((n) => Number.isInteger(n) && n >= 1)) {
        throw badRequest("project_ids must contain only positive integers");
      }
      const max = maxProjectId();
      if (!project_ids.every((n) => Number.isInteger(n) && n <= max)) {
        throw badRequest(`project_ids must not exceed maximum project id ${max}`);
      }
    }

    if (sections !== undefined) {
      if (!Array.isArray(sections)) {
        throw badRequest("sections must be an array of strings");
      }
      const validSections = ["financials", "performance", "compliance", "scores"];
      if (!sections.every((s) => typeof s === "string" && validSections.includes(s))) {
        throw badRequest(`sections must contain only: ${validSections.join(", ")}`);
      }
    }

    const portfolio = await getPortfolioData();
    const filterIds = project_ids as number[] | undefined;
    const filterSections = (sections as string[] | undefined) ?? ["scores"];

    const filteredPortfolio = filterIds
      ? portfolio.filter((p) => filterIds.includes(p.id))
      : portfolio;

    const reportProjects = filteredPortfolio.map((p) => {
      const pReport: any = { project_id: p.id };

      if (filterSections.includes("scores")) {
        pReport.scores = {
          credit_quality: p.scores.credit_quality,
          green_impact: p.scores.green_impact,
        };
      }

      if (filterSections.includes("performance")) {
        let status: "Optimal" | "Underperforming" | "Critical" = "Optimal";
        if (p.actual_vs_expected_ratio < 0.8) {
          status = "Critical";
        } else if (p.actual_vs_expected_ratio < 0.95) {
          status = "Underperforming";
        }

        pReport.performance = {
          efficiency_pct: p.solar.efficiency_pct,
          power_output_kw: p.solar.power_output_kw,
          actual_vs_expected_ratio: Math.round(p.actual_vs_expected_ratio * 100) / 100,
          performance_status: status,
        };
      }

      if (filterSections.includes("financials")) {
        const input = createDefaultFinancialInput(p.solar.max_power_kw, p.solar.efficiency_pct);
        const npvResult = calculateNPV(input);
        const paybackResult = calculatePaybackPeriod(input);

        pReport.financials = {
          installation_cost: Math.round(input.installation_cost * 100) / 100,
          npv: Math.round(npvResult.npv * 100) / 100,
          payback_period_years: paybackResult.reaches_payback
            ? Math.round(paybackResult.payback_years * 10) / 10
            : null,
        };
      }

      if (filterSections.includes("compliance")) {
        const score = (p.scores.credit_quality + p.scores.green_impact) / 2;
        let status: "Compliant" | "Warning" | "Non-Compliant" = "Compliant";
        if (score < 50) {
          status = "Non-Compliant";
        } else if (score < 70) {
          status = "Warning";
        }

        pReport.compliance = {
          green_impact: p.scores.green_impact,
          compliance_status: status,
          carbon_credits_issued: Math.round(p.solar.power_output_kw * p.scores.green_impact * 0.5),
        };
      }

      return pReport;
    });

    res.json({
      generated_at: Date.now(),
      project_count: reportProjects.length,
      projects: reportProjects,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
