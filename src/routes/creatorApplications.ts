/**
 * Creator onboarding HTTP surface (#771).
 *
 *  - Creator (wallet-authenticated) routes mounted at `/v1/creators`:
 *      POST /applications                        submit an application
 *      GET  /applications/:id/create-project-tx  unsigned create_project XDR
 *  - Admin (bearer-authenticated) routes mounted at `/v1/admin/creators`:
 *      GET   /applications/:id   fetch one application
 *      PATCH /applications/:id   advance the review workflow
 *
 * Nothing in this layer signs or holds a secret key; XDR builders only receive
 * public addresses. See lib/creatorOnboarding for the pure core.
 */
import { Router, Request, Response, NextFunction } from "express";
import {
  CreatorApplication,
  CreatorApplicationNotFoundError,
  CreatorConflictError,
  CreatorProviderError,
  CreatorValidationError,
  PERMANENT_WHITELIST_VALID_UNTIL,
  parseU64,
  buildCreateProjectTx,
  buildSetWhitelistTx,
  getApplication,
  listApplications,
  reviewApplication,
  submitApplicationWithIdempotency,
  CreatorApplicationStatus,
  confirmWhitelistForApplication,
  reconcileApplicationWhitelist,
  ONBOARDING_TX_PREPARATION_CONTRACT,
} from "../lib/creatorOnboarding";
import { ApiError, badRequest } from "../middleware/errors";
import { walletAuth } from "../middleware/walletAuth";
import { requireAdminBearer } from "../middleware/requireAdminBearer";
import { writeAuditLog } from "../lib/audit-logger";
import { getCorrelationId } from "../lib/correlation";
import { notify } from "../lib/notifications";
import { logger } from "../lib/logger";
import { config } from "../config";

const REVIEW_STATUSES: readonly string[] = ["in_review", "approved", "rejected"];
type ReviewStatus = Extract<CreatorApplicationStatus, "in_review" | "approved" | "rejected">;

function isReviewStatus(value: unknown): value is ReviewStatus {
  return typeof value === "string" && REVIEW_STATUSES.includes(value);
}

function fail(next: NextFunction, err: unknown): void {
  if (err instanceof CreatorValidationError) {
    next(badRequest(err.message));
    return;
  }
  if (err instanceof CreatorConflictError) {
    next(new ApiError(409, "conflict", err.message));
    return;
  }
  if (err instanceof CreatorProviderError) {
    const status = err.code === "metadata_pinning_timeout" ? 504 : 503;
    next(new ApiError(status, err.code, err.message));
    return;
  }
  if (err instanceof CreatorApplicationNotFoundError) {
    next(new ApiError(404, "not_found", err.message));
    return;
  }
  next(err);
}

function auditApplication(
  req: Request,
  action: string,
  application: CreatorApplication,
  success: boolean,
  extra: Record<string, unknown> = {},
): void {
  writeAuditLog({
    action,
    correlation_id: getCorrelationId(),
    ip: req.ip ?? null,
    user_agent: req.get("user-agent") ?? null,
    project_ids: application.project_id !== null ? [application.project_id] : [],
    success,
    results: { application_id: application.id, status: application.status, ...extra },
  });
}

/** Notify the wallet owner of a state change; delivery failures are isolated. */
async function notifyStatus(application: CreatorApplication): Promise<void> {
  try {
    await notify({
      type: "creator_application_status",
      id: `${application.id}:${application.status}`,
      address: application.wallet,
      project_id: application.project_id ?? undefined,
      data: {
        application_id: application.id,
        status: application.status,
        metadata_hash: application.metadata_hash,
        project_id: application.project_id,
      },
    });
  } catch (err) {
    logger.error("[creator-onboarding] notification failed", logger.formatError(err));
  }
}

// ── Creator routes ───────────────────────────────────────────────────────────

export const creatorApplicationsRouter = Router();
creatorApplicationsRouter.use(walletAuth);

function extractIdempotencyKey(req: Request): string | undefined {
  const primary = req.headersDistinct["idempotency-key"] ?? [];
  const fallback = req.headersDistinct["x-idempotency-key"] ?? [];
  if (primary.length > 1 || fallback.length > 1) {
    throw badRequest("Duplicate Idempotency-Key headers are not allowed");
  }
  const [rawPrimary] = primary;
  const [rawFallback] = fallback;
  if (
    rawPrimary !== undefined &&
    rawFallback !== undefined &&
    rawPrimary.trim() !== rawFallback.trim()
  ) {
    throw badRequest("Conflicting Idempotency-Key and X-Idempotency-Key headers");
  }
  return rawPrimary ?? rawFallback;
}

/** GET /v1/creators/applications — list applications owned by the authenticated wallet. */
creatorApplicationsRouter.get(
  "/applications",
  (req: Request, res: Response, next: NextFunction) => {
    const wallet = req.walletAddress;
    if (!wallet) return next(new ApiError(401, "unauthorized", "Wallet authentication required"));
    res.set("Cache-Control", "private, no-store");
    res.json(
      paginateApplications(
        listApplications().filter((app) => app.wallet === wallet),
        req,
      ),
    );
  },
);

/** POST /v1/creators/applications — submit project metadata for review. */
creatorApplicationsRouter.post(
  "/applications",
  (req: Request, res: Response, next: NextFunction) => {
    try {
      const wallet = req.walletAddress;
      if (!wallet) throw new ApiError(401, "unauthorized", "Wallet authentication required");
      const idempotencyKey = extractIdempotencyKey(req);
      const { application, replayed } = submitApplicationWithIdempotency(wallet, req.body ?? {}, {
        idempotencyKey,
      });
      if (replayed) {
        auditApplication(req, "creator.application.submit_replayed", application, true);
        res.set("Idempotent-Replayed", "true");
        res.status(200).json(application);
        return;
      }
      auditApplication(req, "creator.application.submitted", application, true);
      void notifyStatus(application);
      res.status(201).json(application);
    } catch (err) {
      fail(next, err);
    }
  },
);

/**
 * GET /v1/creators/applications/:id/create-project-tx — unsigned
 * `create_project` XDR for the creator's wallet to sign and submit.
 */
creatorApplicationsRouter.get(
  "/applications/:id/create-project-tx",
  (req: Request, res: Response, next: NextFunction) => {
    try {
      const application = getApplication(String(req.params.id));
      if (!application) throw new CreatorApplicationNotFoundError(String(req.params.id));
      if (application.wallet !== req.walletAddress) {
        throw new ApiError(403, "forbidden", "This application belongs to another wallet");
      }
      if (
        application.status !== "approved" ||
        !application.metadata_hash ||
        !application.metadata_uri
      ) {
        throw new ApiError(
          409,
          "conflict",
          "Application must be approved (and metadata pinned) before a project transaction can be built",
        );
      }
      if (!application.ready_for_registration || !application.whitelist_confirmed) {
        throw new ApiError(
          409,
          "conflict",
          "Application is approved but creator wallet is not yet confirmed on-chain as whitelisted for project registration",
        );
      }
      const contractId = config.PROJECT_REGISTRY_CONTRACT_ID;
      if (!contractId) {
        throw new ApiError(
          503,
          "service_unavailable",
          "Project registry contract is not configured",
        );
      }

      const sequence = String(req.query.sequence ?? "0");
      if (!/^\d+$/.test(sequence) || sequence.length > 19)
        throw badRequest("sequence must be a non-negative integer string up to 19 digits");
      // #996: carry maturity_date as an exact bigint end to end. Converting to
      // a JS number would silently round values above Number.MAX_SAFE_INTEGER.
      const maturityRaw = String(req.query.maturity_date ?? "0");
      if (!/^\d+$/.test(maturityRaw)) {
        throw badRequest("maturity_date must be a non-negative integer (unix seconds)");
      }
      let maturityDate: bigint;
      try {
        maturityDate = parseU64(maturityRaw, "maturity_date");
      } catch {
        throw badRequest("maturity_date exceeds maximum allowed range (u64)");
      }

      const xdr = buildCreateProjectTx({
        contractId,
        sourceAccount: application.wallet,
        sequence,
        creator: application.wallet,
        uri: application.metadata_uri,
        maturityDate,
        metadataHash: application.metadata_hash,
      });

      res.json({
        application_id: application.id,
        project_id: application.project_id,
        metadata_hash: application.metadata_hash,
        metadata_uri: application.metadata_uri,
        // Decimal string so u64 values above 2^53 survive JSON clients (#996).
        maturity_date: maturityDate.toString(),
        unsigned_xdr: xdr,
        signed: false,
        prepared: false,
        preparation: ONBOARDING_TX_PREPARATION_CONTRACT,
      });
    } catch (err) {
      fail(next, err);
    }
  },
);

/** GET /v1/creators/applications/:id — fetch application and registration readiness for creator (#1004). */
creatorApplicationsRouter.get(
  "/applications/:id",
  (req: Request, res: Response, next: NextFunction) => {
    try {
      const application = getApplication(String(req.params.id));
      if (!application) throw new CreatorApplicationNotFoundError(String(req.params.id));
      if (application.wallet !== req.walletAddress) {
        throw new ApiError(403, "forbidden", "This application belongs to another wallet");
      }
      res.json(application);
    } catch (err) {
      fail(next, err);
    }
  },
);

/** POST /v1/creators/applications/:id/reconcile-whitelist — reconcile whitelist readiness against on-chain registry (#1004). */
creatorApplicationsRouter.post(
  "/applications/:id/reconcile-whitelist",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const application = getApplication(String(req.params.id));
      if (!application) throw new CreatorApplicationNotFoundError(String(req.params.id));
      if (application.wallet !== req.walletAddress) {
        throw new ApiError(403, "forbidden", "This application belongs to another wallet");
      }
      const updated = await reconcileApplicationWhitelist(application.id);
      auditApplication(req, "creator.application.whitelist_reconciled", updated, true);
      res.json(updated);
    } catch (err) {
      fail(next, err);
    }
  },
);

// ── Admin routes ─────────────────────────────────────────────────────────────

export const creatorAdminRouter = Router();
creatorAdminRouter.use(requireAdminBearer);

function applicationId(req: Request): string {
  const id = String(req.params.id ?? "").trim();
  if (!id) throw badRequest("application id is required");
  return id;
}

function paginateApplications(allApps: CreatorApplication[], req: Request) {
  const limitRaw = req.query.limit;
  const offsetRaw = req.query.offset;
  const limit = limitRaw !== undefined ? Math.min(100, Math.max(1, Number(limitRaw) || 20)) : 20;
  const offset = offsetRaw !== undefined ? Math.max(0, Number(offsetRaw) || 0) : 0;
  const paginated = allApps.slice(offset, offset + limit);
  return {
    applications: paginated,
    total: allApps.length,
    offset,
    limit,
    hasMore: offset + paginated.length < allApps.length,
  };
}

/** GET /v1/admin/creators/applications — list applications. */
creatorAdminRouter.get("/applications", (req: Request, res: Response) => {
  res.json(paginateApplications(listApplications(), req));
});

/** GET /v1/admin/creators/applications/:id — fetch one application. */
creatorAdminRouter.get("/applications/:id", (req: Request, res: Response, next: NextFunction) => {
  try {
    const application = getApplication(applicationId(req));
    if (!application) throw new CreatorApplicationNotFoundError(applicationId(req));
    res.json(application);
  } catch (err) {
    fail(next, err);
  }
});

/**
 * PATCH /v1/admin/creators/applications/:id — advance the review workflow.
 * Body: `{ status, actor?, note?, whitelister?, whitelister_sequence?,
 * whitelist_valid_until? }`.
 * On `approved` the response includes the unsigned `set_whitelist_tx` when a
 * `whitelister` public address is supplied. `whitelist_valid_until` is the
 * entry's expiry in unix seconds (decimal string or integer); omitted or `0`
 * means a permanent whitelist (#995). A review that loses a race with a
 * concurrent review returns 409 (#997).
 */
creatorAdminRouter.patch(
  "/applications/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = applicationId(req);
      const body = req.body ?? {};
      if (!isReviewStatus(body.status)) {
        throw badRequest(`status must be one of: ${REVIEW_STATUSES.join(", ")}`);
      }
      const actor =
        typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "admin";
      const note = typeof body.note === "string" ? body.note : undefined;

      const existing = getApplication(id);
      if (!existing) throw new CreatorApplicationNotFoundError(id);

      // Build (and validate) the whitelist transaction *before* mutating the
      // application so an invalid whitelister cannot leave it approved.
      let setWhitelistTx: string | undefined;
      let whitelistValidUntil: bigint | undefined;
      if (body.status === "approved" && typeof body.whitelister === "string" && body.whitelister) {
        const sequence =
          typeof body.whitelister_sequence === "string" ? body.whitelister_sequence : "0";
        if (!/^\d+$/.test(sequence)) {
          throw badRequest("whitelister_sequence must be a non-negative integer string");
        }
        // Unix seconds; omitted or 0 = permanent. Invalid values surface as a
        // CreatorValidationError and therefore a 400 (#995).
        const validUntil = parseU64(
          body.whitelist_valid_until ?? PERMANENT_WHITELIST_VALID_UNTIL,
          "whitelist_valid_until",
        );
        whitelistValidUntil = validUntil;
        const contractId = config.PROJECT_REGISTRY_CONTRACT_ID;
        if (!contractId) {
          throw new ApiError(
            503,
            "service_unavailable",
            "Project registry contract is not configured",
          );
        }
        setWhitelistTx = buildSetWhitelistTx({
          contractId,
          sourceAccount: body.whitelister,
          sequence,
          account: existing.wallet,
          status: true,
          validUntil,
        });
      }

      const application = await reviewApplication(id, body.status, actor, note, {
        signal: res.locals.abortSignal as AbortSignal | undefined,
      });

      auditApplication(req, "creator.application.reviewed", application, true, {
        transition: body.status,
        actor,
      });
      await notifyStatus(application);

      res.json(
        setWhitelistTx
          ? {
              ...application,
              set_whitelist_tx: setWhitelistTx,
              set_whitelist_valid_until: String(
                whitelistValidUntil ?? PERMANENT_WHITELIST_VALID_UNTIL,
              ),
              set_whitelist_prepared: false,
              set_whitelist_preparation: ONBOARDING_TX_PREPARATION_CONTRACT,
            }
          : application,
      );
    } catch (err) {
      fail(next, err);
    }
  },
);

/** POST /v1/admin/creators/applications/:id/confirm-whitelist — record on-chain whitelist confirmation (#1004). */
creatorAdminRouter.post(
  "/applications/:id/confirm-whitelist",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = applicationId(req);
      const body = req.body ?? {};
      const txHash =
        typeof body.tx_hash === "string" && body.tx_hash.trim() ? body.tx_hash.trim() : undefined;
      const actor =
        typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "admin";
      const note = typeof body.note === "string" ? body.note : undefined;

      const application = confirmWhitelistForApplication(id, {
        txHash,
        actor,
        note,
      });

      auditApplication(req, "creator.application.whitelist_confirmed", application, true, {
        actor,
        tx_hash: txHash,
      });
      await notifyStatus(application);

      res.json(application);
    } catch (err) {
      fail(next, err);
    }
  },
);

/** POST /v1/admin/creators/applications/:id/reconcile-whitelist — reconcile application against on-chain registry state (#1004). */
creatorAdminRouter.post(
  "/applications/:id/reconcile-whitelist",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = applicationId(req);
      const application = await reconcileApplicationWhitelist(id);

      auditApplication(req, "creator.application.whitelist_reconciled", application, true);
      await notifyStatus(application);

      res.json(application);
    } catch (err) {
      fail(next, err);
    }
  },
);
