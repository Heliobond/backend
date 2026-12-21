import { Router, Request, Response, NextFunction } from "express";
import { badRequest } from "../middleware/errors";
import { indexer } from "../lib/indexer";
import { validateStellarAddress } from "../lib/vault";

const DEFAULT_ACTIVITY_LIMIT = 50;
const MAX_ACTIVITY_LIMIT = 200;
const DEFAULT_PENDING_WITHDRAWALS_LIMIT = 50;
const MAX_PENDING_WITHDRAWALS_LIMIT = 200;

const router = Router();

// GET /:address/activity — per-investor vault activity feed
router.get("/:address/activity", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const address = String(req.params.address).trim();
    try {
      validateStellarAddress(address);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : String(err));
    }

    const cursorRaw = req.query.cursor;
    if (cursorRaw !== undefined && typeof cursorRaw !== "string") {
      throw badRequest("cursor must be a string");
    }
    const cursor = typeof cursorRaw === "string" && cursorRaw.trim() ? cursorRaw.trim() : null;

    const limitRaw = req.query.limit;
    let limit = DEFAULT_ACTIVITY_LIMIT;
    if (limitRaw !== undefined) {
      const parsed = Number(limitRaw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ACTIVITY_LIMIT) {
        throw badRequest(`limit must be an integer between 1 and ${MAX_ACTIVITY_LIMIT}`);
      }
      limit = parsed;
    }

    const indexedThroughLedger = await indexer.getIndexedThroughLedger();
    const page = await indexer.getActivity(address, cursor, limit);
    res.json({
      address,
      events: page.events,
      next_cursor: page.next_cursor,
      indexed_through_ledger: indexedThroughLedger,
    });
  } catch (error) {
    next(error);
  }
});

// GET /:address/pending-withdrawals — paginated queued claims not yet claimed
router.get(
  "/:address/pending-withdrawals",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const address = String(req.params.address).trim();
      try {
        validateStellarAddress(address);
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : String(err));
      }

      const cursorRaw = req.query.cursor;
      if (cursorRaw !== undefined && typeof cursorRaw !== "string") {
        throw badRequest("cursor must be a string");
      }
      const cursor = cursorRaw?.trim() ?? null;

      const limitRaw = req.query.limit;
      let limit = DEFAULT_PENDING_WITHDRAWALS_LIMIT;
      if (limitRaw !== undefined) {
        const parsed = Number(limitRaw);
        if (
          typeof limitRaw !== "string" ||
          !/^\d+$/.test(limitRaw) ||
          !Number.isInteger(parsed) ||
          parsed < 1 ||
          parsed > MAX_PENDING_WITHDRAWALS_LIMIT
        ) {
          throw badRequest(
            `limit must be an integer between 1 and ${MAX_PENDING_WITHDRAWALS_LIMIT}`,
          );
        }
        limit = parsed;
      }

      const indexedThroughLedger = await indexer.getIndexedThroughLedger();
      const page = await indexer.getPendingWithdrawals(address, cursor, limit);
      res.json({
        address,
        pending_withdrawals: page.withdrawals,
        next_cursor: page.next_cursor,
        indexed_through_ledger: indexedThroughLedger,
      });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
