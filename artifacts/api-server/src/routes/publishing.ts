import { Router, type IRouter } from "express";
import { z } from "zod/v4";
import { getCachedGmDecision, recordGmDecision } from "./gm";
import {
  db,
  dealersTable,
  vehiclesTable,
  listingsTable,
  listingVersionsTable,
  publishingJobsTable,
  marketplaceListingsTable,
  autoPublishSettingsTable,
  pool,
  vehicleImagesTable,
  systemTimelineEventsTable,
} from "@workspace/db";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { buildMarketplaceTitle, getMarketplacePricing } from "../listings/pricing";
import {
  checkPublishGuardrails,
  isExtensionOnline,
  isFullAutoMode,
  PUBLISHER_SESSION_PREFIX,
  resolvePublishMode,
  resolveAlphaLotCity,
  ACTIVE_PUBLISHING_JOB_STATUSES,
  NOT_ELIGIBLE_STATUSES,
} from "../publishing/controlledMode";
import { getDuplicateConflictVehicleIds } from "../workers/market.worker";
import {
  enrich,
  getVehiclePhotos,
  moveJobToNeedsReviewWithoutListingUrl,
  reconcileBatchProgress,
} from "../features/publishing/infrastructure/publishingRepository";
import { ensurePhotoDirectorReadyForPublish } from "../photo/publishReadiness";
import { compactFutureAutoPublishQueue } from "../publishing/autoPublishQueueCompaction";
import { recordMarketplaceSoldAction } from "../marketplace/soldAction";
import { getDownPaymentPolicy } from "../downPayment/policy";
import { ALPHA_DEALER_ID, LUCKI_MAZDA_DEALER_ID, isVerifiedDealerPublishingVehicle } from "../lib/dealer";
import { buildFallbackMarketplaceCopy } from "../publishing/marketplaceCopy";
import { vehicleOperationalColumns } from "../lib/vehicleColumns";
import { isLuckiVehicleBlockedFromPublish } from "../inventory/luckiMarketplacePolicy";
import { resolveDealerId } from "./auth";
import { MAX_EXTERNAL_IMAGE_BYTES, readLimitedResponseBuffer } from "../lib/limitedResponseBody";

// Dealer scope: Alpha Motorsport = dealer_id 1. Alpha remains restricted to
// verified Manassas inventory; other dealers use their own persisted lot.
const DEALER_ID = 1;
const CHROME_RUNTIME_EXTENSION_ID = /^[a-p]{32}$/;
const PUBLISHER_SESSION_FILTER_SQL = `(session_id is null or session_id like '${PUBLISHER_SESSION_PREFIX}%')`;

function isChromeRuntimeExtensionId(value: string | null | undefined): boolean {
  return Boolean(value && CHROME_RUNTIME_EXTENSION_ID.test(value.trim()));
}

const LEGACY_STORAGE_EXTENSION_ID = /^ext-[0-9a-f-]{36}$/i;

const router: IRouter = Router();

type ExtensionDealerScope = {
  extensionId: string;
  dealerId: number;
};

async function getExtensionDealerScope(extensionId: string, dealerIdHint?: number): Promise<ExtensionDealerScope | null> {
  const hasDealerHint = Number.isInteger(dealerIdHint) && (dealerIdHint ?? 0) > 0;
  const result = await pool.query<{ dealer_id: number | null }>(
    hasDealerHint
      ? `select dealer_id from extension_connections where chrome_extension_id = $1 and dealer_id = $2 and ${PUBLISHER_SESSION_FILTER_SQL} order by updated_at desc limit 1`
      : `select dealer_id from extension_connections where chrome_extension_id = $1 and ${PUBLISHER_SESSION_FILTER_SQL} order by updated_at desc limit 1`,
    hasDealerHint ? [extensionId, dealerIdHint] : [extensionId],
  );
  const dealerId = Number(result.rows[0]?.dealer_id);
  return Number.isInteger(dealerId) && dealerId > 0 ? { extensionId, dealerId } : null;
}

async function getLegacyStorageDealerScope(extensionId: string, dealerIdHint?: number): Promise<ExtensionDealerScope | null> {
  if (!LEGACY_STORAGE_EXTENSION_ID.test(extensionId.trim())) return null;
  if (!Number.isInteger(dealerIdHint) || (dealerIdHint ?? 0) <= 0) return null;

  const result = await pool.query<{ dealer_id: number | null }>(
    `select dealer_id
       from extension_connections
      where dealer_id = $1
        and status = 'online'
        and last_heartbeat_at > now() - interval '5 minutes'
        and chrome_extension_id ~ '^[a-p]{32}$'
        and ${PUBLISHER_SESSION_FILTER_SQL}
      order by updated_at desc
      limit 1`,
    [dealerIdHint],
  );
  const dealerId = Number(result.rows[0]?.dealer_id);
  return Number.isInteger(dealerId) && dealerId > 0 ? { extensionId, dealerId } : null;
}

async function canLegacyStorageExtensionClaimAssignedJob(
  extensionId: string,
  job: { dealerId: number; assignedExtensionId: string | null },
): Promise<boolean> {
  if (!LEGACY_STORAGE_EXTENSION_ID.test(extensionId.trim())) return false;
  const assignedExtensionId = job.assignedExtensionId;
  if (!assignedExtensionId || !isChromeRuntimeExtensionId(assignedExtensionId)) return false;

  const result = await pool.query(
    `select 1
       from extension_connections
      where dealer_id = $1
        and chrome_extension_id = $2
        and status = 'online'
        and last_heartbeat_at > now() - interval '5 minutes'
        and ${PUBLISHER_SESSION_FILTER_SQL}
      limit 1`,
    [job.dealerId, assignedExtensionId.trim()],
  );
  return result.rowCount === 1;
}

// GET /publishing/to-remove — sold inventory that still has a Marketplace listing.
router.get("/publishing/to-remove", async (req, res) => {
  try {
    const dealerId = resolveDealerId(req, res, DEALER_ID);
    const rows = await db
      .select({ listing: marketplaceListingsTable, vehicle: vehicleOperationalColumns })
      .from(marketplaceListingsTable)
      .innerJoin(vehiclesTable, eq(vehiclesTable.id, marketplaceListingsTable.vehicleId))
      .where(and(
        eq(marketplaceListingsTable.dealerId, dealerId),
        eq(vehiclesTable.status, "Sold/Removed"),
        inArray(marketplaceListingsTable.status, ["Live", "Sold"]),
      ))
      .orderBy(desc(vehiclesTable.soldAt), desc(marketplaceListingsTable.updatedAt));
    const vehicleIds = rows.map((row) => row.vehicle.id);
    const images = vehicleIds.length > 0
      ? await db
          .select({ vehicleId: vehicleImagesTable.vehicleId, url: vehicleImagesTable.url, position: vehicleImagesTable.position })
          .from(vehicleImagesTable)
          .where(inArray(vehicleImagesTable.vehicleId, vehicleIds))
      : [];
    const imageByVehicle = new Map<number, string>();
    for (const image of images.sort((a, b) => a.position - b.position)) {
      if (!imageByVehicle.has(image.vehicleId)) imageByVehicle.set(image.vehicleId, image.url);
    }
    const events = await db
      .select({ detailJson: systemTimelineEventsTable.detailJson, createdAt: systemTimelineEventsTable.createdAt })
      .from(systemTimelineEventsTable)
      .where(eq(systemTimelineEventsTable.category, "marketplace_cleanup"))
      .orderBy(desc(systemTimelineEventsTable.createdAt))
      .limit(1000);
    const latestByListing = new Map<number, { action?: string; error?: string | null; createdAt: Date }>();
    for (const event of events) {
      if (!event.detailJson) continue;
      try {
        const detail = JSON.parse(event.detailJson) as { listingId?: number; action?: string; error?: string | null };
        if (detail.listingId && !latestByListing.has(detail.listingId)) latestByListing.set(detail.listingId, { action: detail.action, error: detail.error, createdAt: event.createdAt });
      } catch {
        // Ignore malformed historical audit rows.
      }
    }
    res.json({
      dealerId,
      items: rows.map(({ listing, vehicle }) => {
        const latest = latestByListing.get(listing.id);
        const state = latest?.action === "completed" ? "ready" : latest?.action === "failed" ? "failed" : "pending";
        return {
          id: listing.id,
          listingId: listing.id,
          vehicleId: vehicle.id,
          photoUrl: imageByVehicle.get(vehicle.id) ?? null,
          vehicleLabel: `${vehicle.year ?? ""} ${vehicle.make} ${vehicle.model}${vehicle.trim ? ` ${vehicle.trim}` : ""}`.trim(),
          vin: vehicle.vin,
          price: vehicle.price,
          detectedAt: (vehicle.soldAt ?? vehicle.updatedAt).toISOString(),
          listingUrl: listing.listingUrl,
          state,
          error: latest?.error ?? null,
          lastActionAt: latest?.createdAt.toISOString() ?? null,
        };
      }),
      count: rows.length,
    });
  } catch (err) {
    req.log.error({ err }, "GET /publishing/to-remove failed");
    res.status(500).json({ error: "Failed to load Marketplace cleanup queue" });
  }
});

// POST /publishing/listings/:id/mark-sold — operator or extension reports the Facebook action.
router.post("/publishing/listings/:id/mark-sold", async (req, res) => {
  const listingId = Number(req.params.id);
  const dealerId = resolveDealerId(req, res, DEALER_ID);
  const parsed = z.object({
    status: z.enum(["success", "failed"]),
    error: z.string().max(500).optional(),
    extensionId: z.string().max(200).optional(),
  }).safeParse(req.body ?? {});
  if (!Number.isInteger(listingId) || !parsed.success) {
    res.status(400).json({ error: "listing id and status=success|failed are required" });
    return;
  }
  const result = await recordMarketplaceSoldAction({
    listingId,
    dealerId,
    status: parsed.data.status,
    error: parsed.data.error,
    extensionId: parsed.data.extensionId,
  });
  if (!result) {
    res.status(404).json({ error: "Marketplace listing not found" });
    return;
  }
  res.json({ ok: true, ...result });
});

async function deferPublishingJobForPhotoDirector(
  jobId: number,
  reason: string,
): Promise<void> {
  await db
    .update(publishingJobsTable)
    .set({
      status: "Scheduled",
      scheduledAt: new Date(Date.now() + 10 * 60_000),
      currentStep: "Waiting for Photo Director",
      progressPercent: 0,
      failedReason: reason,
      assignedExtensionId: null,
      assignedAt: null,
      claimedByExtension: null,
    })
    .where(eq(publishingJobsTable.id, jobId));
}

// GET /publishing/jobs — full queue for the UI.
router.get("/publishing/jobs", async (req, res) => {
  const dealerId = resolveDealerId(req, res, DEALER_ID);
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const location = typeof req.query.location === "string" ? req.query.location : "";

  let vehicleIdSet: Set<number> | null = null;
  if (location) {
    const matching = await db
      .select({ id: vehiclesTable.id })
      .from(vehiclesTable)
      .where(eq(vehiclesTable.lotLocation, location));
    vehicleIdSet = new Set(matching.map((v) => v.id));
  }

  const rows = await db
    .select()
    .from(publishingJobsTable)
    .where(
      and(
        eq(publishingJobsTable.dealerId, dealerId),
        status ? eq(publishingJobsTable.status, status) : undefined,
        vehicleIdSet !== null
          ? vehicleIdSet.size > 0
            ? inArray(publishingJobsTable.vehicleId, [...vehicleIdSet])
            : sql`false`
          : undefined,
      ),
    )
    .orderBy(desc(publishingJobsTable.priority), asc(publishingJobsTable.createdAt));
  res.json({ jobs: await enrich(rows) });
});

const AssignBody = z.object({ extensionId: z.string().min(1).optional() });

// POST /publishing/jobs/:id/assign — app assigns a queued job to a specific extension.
// Sets status=Assigned and records which extension is expected to claim it.
router.post("/publishing/jobs/:id/assign", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id" });
    return;
  }
  const parsed = AssignBody.safeParse(req.body ?? {});
  const extensionId = parsed.success ? (parsed.data.extensionId ?? null) : null;

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  if (extensionId) {
    const extensionScope = await getExtensionDealerScope(extensionId, job.dealerId);
    if (!extensionScope || extensionScope.dealerId !== job.dealerId) {
      res.status(403).json({ error: "Extension is not configured for this dealer", code: "EXTENSION_DEALER_MISMATCH" });
      return;
    }
  }
  const [assignVehicle] = await db.select(vehicleOperationalColumns).from(vehiclesTable).where(eq(vehiclesTable.id, job.vehicleId));
  if (assignVehicle && job.dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(assignVehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Cancelled",
      failedReason: `Lucki vehicle is sold/removed (status: "${assignVehicle.status}") — publishing job cancelled.`,
      currentStep: "Cancelled - vehicle sold",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(and(eq(publishingJobsTable.id, id), inArray(publishingJobsTable.status, [...ACTIVE_PUBLISHING_JOB_STATUSES])));
    res.status(422).json({ error: "Lucki vehicle is sold/removed and cannot be published", code: "LUCKI_SOLD_VEHICLE" });
    return;
  }
  if (!assignVehicle || assignVehicle.dealerId !== job.dealerId || !isVerifiedDealerPublishingVehicle(assignVehicle)) {
    res.status(422).json({ error: "Vehicle is not verified for this dealer's configured lot", code: "NON_VERIFIED_LOT" });
    return;
  }
  if (!["Queued", "Retry"].includes(job.status)) {
    res.status(409).json({ error: `Job is not assignable (status: ${job.status})` });
    return;
  }

  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: "Assigned",
      assignedExtensionId: extensionId,
      assignedAt: new Date(),
    })
    .where(
      and(
        eq(publishingJobsTable.id, id),
        or(eq(publishingJobsTable.status, "Queued"), eq(publishingJobsTable.status, "Retry")),
      ),
    )
    .returning();

  if (!updated) {
    res.status(409).json({ error: "Job could not be assigned" });
    return;
  }

  req.log.info({ jobId: id, extensionId }, "Publishing job assigned to extension");
  const [enriched] = await enrich([updated]);
  res.json({ job: enriched });
});

// GET /publishing/jobs/assigned — extension polls for a job assigned to it.
// Returns the first Assigned job for this extensionId, or { job: null }.
router.get("/publishing/jobs/assigned", async (req, res) => {
  const extensionId = typeof req.query.extensionId === "string" ? req.query.extensionId : null;
  if (!extensionId) {
    res.status(400).json({ error: "extensionId query param is required" });
    return;
  }

  const requestedDealerId = Number(req.query.dealerId);
  const extensionScope = await getExtensionDealerScope(
    extensionId,
    Number.isInteger(requestedDealerId) && requestedDealerId > 0 ? requestedDealerId : undefined,
  );
  const legacyStorageScope = !extensionScope
    ? await getLegacyStorageDealerScope(
        extensionId,
        Number.isInteger(requestedDealerId) && requestedDealerId > 0 ? requestedDealerId : undefined,
      )
    : null;
  const effectiveExtensionScope = extensionScope ?? legacyStorageScope;
  if (!effectiveExtensionScope) {
    res.json({ job: null, code: "EXTENSION_DEALER_NOT_CONFIGURED" });
    return;
  }

  const aliases = new Set<string>([extensionId]);
  const connection = await pool.query<{ name: string }>(
    `select name from extension_connections where chrome_extension_id = $1 and ${PUBLISHER_SESSION_FILTER_SQL} limit 1`,
    [extensionId],
  );
  if (connection.rows[0]?.name) aliases.add(connection.rows[0].name);
  const onlineConnection = await pool.query<{ name: string | null; chrome_extension_id: string | null }>(
    `select name, chrome_extension_id from extension_connections where status = 'online' and dealer_id = $1 and last_heartbeat_at > now() - interval '5 minutes' and ${PUBLISHER_SESSION_FILTER_SQL} order by case when chrome_extension_id ~ '^[a-p]{32}$' then 1 else 0 end desc, last_heartbeat_at desc limit 1`,
    [effectiveExtensionScope.dealerId],
  );
  const online = onlineConnection.rows[0];
  const onlinePublisherId = online?.chrome_extension_id?.trim() || null;
  if (isChromeRuntimeExtensionId(onlinePublisherId) && onlinePublisherId !== extensionId && !legacyStorageScope) {
    res.json({ job: null, code: "PUBLISHER_EXTENSION_MISMATCH" });
    return;
  }
  if (online?.name) aliases.add(online.name);
  if (online?.chrome_extension_id) aliases.add(online.chrome_extension_id);

  // A Chrome extension reload/update can change the ID stored on an already
  // assigned job. Repair due, unclaimed assignments as soon as the current
  // online extension polls instead of waiting for the background worker's
  // next interval. This is limited to the current heartbeat ID so an arbitrary
  // caller cannot steal another extension's queue.
  if (online?.chrome_extension_id === extensionId) {
    await db
      .update(publishingJobsTable)
      .set({ assignedExtensionId: extensionId, assignedAt: new Date() })
      .where(
        and(
          eq(publishingJobsTable.status, "Assigned"),
          eq(publishingJobsTable.dealerId, effectiveExtensionScope.dealerId),
          isNull(publishingJobsTable.claimedByExtension),
          or(isNull(publishingJobsTable.scheduledAt), lte(publishingJobsTable.scheduledAt, new Date())),
          or(isNull(publishingJobsTable.assignedExtensionId), ne(publishingJobsTable.assignedExtensionId, extensionId)),
        ),
      );
  }

  const [row] = await db
    .select()
    .from(publishingJobsTable)
    .where(
      and(
        eq(publishingJobsTable.status, "Assigned"),
        eq(publishingJobsTable.dealerId, effectiveExtensionScope.dealerId),
        inArray(publishingJobsTable.assignedExtensionId, [...aliases]),
        // A Controlled extension may only receive an operator-approved job.
        // Without this guard, an older unapproved assignment can sit ahead of
        // approved batch jobs and make the extension report "No approved job".
        eq(publishingJobsTable.approvedByUser, true),
        or(isNull(publishingJobsTable.scheduledAt), lte(publishingJobsTable.scheduledAt, new Date())),
        isNull(publishingJobsTable.claimedByExtension),
        // A stale manual Publish Now job must not block an automatic batch.
        // Batch/scheduled jobs may intentionally wait longer than ten minutes.
        or(
          ne(publishingJobsTable.source, "publish_now"),
          isNull(publishingJobsTable.source),
          gte(publishingJobsTable.createdAt, new Date(Date.now() - 10 * 60 * 1000)),
        ),
      ),
    )
    .orderBy(desc(publishingJobsTable.priority), asc(publishingJobsTable.createdAt))
    .limit(1);

  if (!row) {
    res.json({ job: null });
    return;
  }
  const [vehicle] = await db.select(vehicleOperationalColumns).from(vehiclesTable).where(eq(vehiclesTable.id, row.vehicleId));
  if (!vehicle) {
    res.status(404).json({ error: "Vehicle not found for assigned job", code: "VEHICLE_NOT_FOUND" });
    return;
  }
  if (row.dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(vehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Cancelled",
      failedReason: `Lucki vehicle is sold/removed (status: "${vehicle.status}") — publishing job cancelled.`,
      currentStep: "Cancelled - vehicle sold",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(eq(publishingJobsTable.id, row.id));
    res.json({ job: null, blocked: true, code: "LUCKI_SOLD_VEHICLE" });
    return;
  }
  if (vehicle.dealerId !== row.dealerId || !isVerifiedDealerPublishingVehicle(vehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Needs Review",
      failedReason: "Vehicle is not verified for this dealer's configured lot",
      reviewReason: "NON_VERIFIED_LOT",
      currentStep: "Blocked - dealer lot verification",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(eq(publishingJobsTable.id, row.id));
    res.json({ job: null, blocked: true, code: "NON_VERIFIED_LOT" });
    return;
  }
  const photoReadiness = await ensurePhotoDirectorReadyForPublish(vehicle, req.log);
  if (!photoReadiness.ready) {
    await deferPublishingJobForPhotoDirector(row.id, photoReadiness.reason);
    req.log.info(
      { jobId: row.id, vehicleId: row.vehicleId, code: photoReadiness.code, photoJobId: photoReadiness.photoJobId ?? null },
      "Assigned publishing job deferred until Photo Director is ready",
    );
    res.json({ job: null, deferred: true, code: photoReadiness.code, reason: photoReadiness.reason });
    return;
  }
  const [enriched] = await enrich([row]);
  res.json({ job: enriched });
});

// GET /publishing/jobs/next — next claimable job for the Chrome extension.
// Sort: publish_now first (direct operator action), then by priority DESC,
// then by created_at ASC (FIFO). This prevents stale Retry jobs from
// blocking fresh publish_now jobs that share the same priority value.
router.get("/publishing/jobs/next", async (req, res) => {
  const extensionId = typeof req.query.extensionId === "string" ? req.query.extensionId : null;
  if (!extensionId) {
    res.status(400).json({ error: "extensionId query param is required", code: "EXTENSION_ID_REQUIRED" });
    return;
  }
  const requestedDealerId = Number(req.query.dealerId);
  const extensionScope = await getExtensionDealerScope(
    extensionId,
    Number.isInteger(requestedDealerId) && requestedDealerId > 0 ? requestedDealerId : undefined,
  );
  const effectiveExtensionScope = extensionScope ?? await getLegacyStorageDealerScope(
    extensionId,
    Number.isInteger(requestedDealerId) && requestedDealerId > 0 ? requestedDealerId : undefined,
  );
  if (!effectiveExtensionScope) {
    res.json({ job: null, code: "EXTENSION_DEALER_NOT_CONFIGURED" });
    return;
  }

  const now = new Date();
  const [row] = await db
    .select()
    .from(publishingJobsTable)
    .where(
      and(
        or(
          and(
            eq(publishingJobsTable.status, "Queued"),
            or(isNull(publishingJobsTable.scheduledAt), lte(publishingJobsTable.scheduledAt, now)),
          ),
          eq(publishingJobsTable.status, "Retry"),
          and(eq(publishingJobsTable.status, "Scheduled"), lte(publishingJobsTable.scheduledAt, now)),
        ),
        eq(publishingJobsTable.dealerId, effectiveExtensionScope.dealerId),
        isNull(publishingJobsTable.claimedByExtension),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${publishingJobsTable.source} = 'publish_now' THEN 0 ELSE 1 END`,
      desc(publishingJobsTable.priority),
      asc(publishingJobsTable.createdAt),
    )
    .limit(1);
  if (!row) {
    res.json({ job: null });
    return;
  }
  const [vehicle] = await db.select(vehicleOperationalColumns).from(vehiclesTable).where(eq(vehiclesTable.id, row.vehicleId));
  if (!vehicle) {
    res.status(404).json({ error: "Vehicle not found for job", code: "VEHICLE_NOT_FOUND" });
    return;
  }
  if (row.dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(vehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Cancelled",
      failedReason: `Lucki vehicle is sold/removed (status: "${vehicle.status}") — publishing job cancelled.`,
      currentStep: "Cancelled - vehicle sold",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(eq(publishingJobsTable.id, row.id));
    res.json({ job: null, blocked: true, code: "LUCKI_SOLD_VEHICLE" });
    return;
  }
  if (vehicle.dealerId !== row.dealerId || !isVerifiedDealerPublishingVehicle(vehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Needs Review",
      failedReason: "Vehicle is not verified for this dealer's configured lot",
      reviewReason: "NON_VERIFIED_LOT",
      currentStep: "Blocked - dealer lot verification",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(eq(publishingJobsTable.id, row.id));
    res.json({ job: null, blocked: true, code: "NON_VERIFIED_LOT" });
    return;
  }
  const photoReadiness = await ensurePhotoDirectorReadyForPublish(vehicle, req.log);
  if (!photoReadiness.ready) {
    await deferPublishingJobForPhotoDirector(row.id, photoReadiness.reason);
    req.log.info(
      { jobId: row.id, vehicleId: row.vehicleId, code: photoReadiness.code, photoJobId: photoReadiness.photoJobId ?? null },
      "Next publishing job deferred until Photo Director is ready",
    );
    res.json({ job: null, deferred: true, code: photoReadiness.code, reason: photoReadiness.reason });
    return;
  }
  const [enriched] = await enrich([row]);
  res.json({ job: enriched });
});

// GET /publishing/jobs/:id/payload — full data the extension needs to fill the
// Marketplace form for a (claimed) job. Grounded entirely in inventory + the
// specific listing version this job references.
//
// Never throws a bare 500: all errors are caught, logged, and returned as
// structured JSON so the extension can surface a meaningful message.
router.get("/publishing/jobs/:id/payload", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id", code: "INVALID_ID" });
    return;
  }

  try {
    const [job] = await db.select().from(publishingJobsTable).where(eq(publishingJobsTable.id, id));
    if (!job) {
      res.status(404).json({ error: "Job not found", code: "JOB_NOT_FOUND", jobId: id });
      return;
    }

    // ── Publish mode — always re-derive from server env vars ──────────────────
    // job.mode may be stale ("Assisted") if the job was created before
    // MARKETPLACE_PUBLISH_MODE=full_auto was set. Re-derive every time the
    // payload is fetched so the extension always gets the current mode.
    // resolvePublishMode(true) = same logic as publish-now (treats dealer as opted-in).
    const [autoPublishSettings] = await db
      .select({ autoClickPublish: autoPublishSettingsTable.autoClickPublish })
      .from(autoPublishSettingsTable)
      .where(eq(autoPublishSettingsTable.dealerId, job.dealerId));
    const resolvedMode = job.source === "publish_now"
      ? resolvePublishMode(true)
      : resolvePublishMode(autoPublishSettings?.autoClickPublish ?? false);
    const autoClickPublish = resolvedMode === "Controlled";
    const controlledMode = autoClickPublish;
    const publishMode = isFullAutoMode() ? "full_auto" : autoClickPublish ? "controlled" : "assisted";

    // Heal stale mode in DB so future queries and the UI show the right value.
    if (job.mode !== resolvedMode) {
      req.log.info(
        { jobId: id, oldMode: job.mode, newMode: resolvedMode, publishMode },
        "Payload: healing stale job mode to match current server config",
      );
      await db
        .update(publishingJobsTable)
        .set({ mode: resolvedMode })
        .where(eq(publishingJobsTable.id, id));
    }

    const [version] = job.listingVersionId
      ? await db
          .select()
          .from(listingVersionsTable)
          .where(eq(listingVersionsTable.id, job.listingVersionId))
      : [];
    const [vehicle] = await db.select(vehicleOperationalColumns).from(vehiclesTable).where(eq(vehiclesTable.id, job.vehicleId));
    const [dealer] = await db.select().from(dealersTable).where(eq(dealersTable.id, job.dealerId));

    if (!vehicle) {
      res.status(404).json({
        error: "Vehicle not found for job",
        code: "VEHICLE_NOT_FOUND",
        jobId: id,
        vehicleId: job.vehicleId,
      });
      return;
    }

    if (job.dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(vehicle)) {
      await db.update(publishingJobsTable).set({
        status: "Cancelled",
        failedReason: `Lucki vehicle is sold/removed (status: "${vehicle.status}") — publishing job cancelled.`,
        currentStep: "Cancelled - vehicle sold",
        claimedByExtension: null,
        assignedExtensionId: null,
        assignedAt: null,
      }).where(eq(publishingJobsTable.id, job.id));
      res.status(422).json({ error: "Lucki vehicle is sold/removed and cannot be published", code: "LUCKI_SOLD_VEHICLE" });
      return;
    }

    // ── Lot location guard ────────────────────────────────────────────────────
    const photoReadiness = await ensurePhotoDirectorReadyForPublish(vehicle, req.log);
    if (!photoReadiness.ready) {
      await deferPublishingJobForPhotoDirector(job.id, photoReadiness.reason);
      req.log.info(
        { jobId: job.id, vehicleId: vehicle.id, code: photoReadiness.code, photoJobId: photoReadiness.photoJobId ?? null },
        "Publishing payload blocked until Photo Director is ready",
      );
      res.status(409).json({
        error: photoReadiness.reason,
        code: photoReadiness.code,
        jobId: job.id,
        vehicleId: vehicle.id,
        photoJobId: photoReadiness.photoJobId ?? null,
      });
      return;
    }

    if (vehicle.dealerId !== job.dealerId || !isVerifiedDealerPublishingVehicle(vehicle)) {
      const alphaGuard = vehicle.dealerId === ALPHA_DEALER_ID;
      req.log.warn(
        { jobId: job.id, vehicleId: vehicle.id, lotLocation: vehicle.lotLocation },
        "Publishing blocked: unknown or unmapped lot location",
      );
      res.status(422).json({
        error: alphaGuard
          ? "Cannot publish: vehicle is not verified as Alpha's Manassas inventory."
          : "Cannot publish: vehicle is not verified for this dealer's configured lot.",
        code: alphaGuard ? "NON_MANASSAS_LOT" : "NON_VERIFIED_LOT",
        jobId: id,
        vehicleId: vehicle.id,
        lotLocation: vehicle.lotLocation ?? null,
      });
      return;
    }

    const lotCity = vehicle.dealerId === ALPHA_DEALER_ID
      ? resolveAlphaLotCity(vehicle.lotLocation)
      : vehicle.lotLocation;

    const images = await getVehiclePhotos(vehicle.id, vehicle.aiPhotoSetId, vehicle.aiPhotoStatus);
    const usingAiPhotos = images.some((image) => image.source === "ai");

    const downPaymentPolicy = await getDownPaymentPolicy(job.dealerId, vehicle.id);
    const pricing = getMarketplacePricing(vehicle as typeof vehiclesTable.$inferSelect, downPaymentPolicy.minimumAmount);

    // "Real prose" test: non-empty after trim, ≥ 15 chars, has a space, not all-digits.
    function isProseText(s: string | null | undefined): s is string {
      if (!s) return false;
      const t = s.trim();
      return t.length >= 15 && /\s/.test(t) && !/^\d+$/.test(t);
    }

    function ensureEmojiLead(text: string, emoji: string): string {
      const trimmed = text.trim();
      if (/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(trimmed)) return trimmed;
      return `${emoji} ${trimmed}`;
    }

    let fillTitle: string;
    let fillDescription: string;
    let fillDescriptionEs: string | null = null;
    let fillDownPayment: number | null = null;

    const yr = vehicle.year ?? "";
    const trimStr = vehicle.trim ? ` ${vehicle.trim}` : "";
    const autoTitle = `${yr} ${vehicle.make} ${vehicle.model}${trimStr}`.trim();
    const publicationDownPayment = downPaymentPolicy.minimumAmount;
    const publicationTitle = buildMarketplaceTitle(vehicle, publicationDownPayment);

    function buildEnglishSalesCopy(): string {
      const priceText = pricing.actualVehiclePrice > 0
        ? `$${pricing.actualVehiclePrice.toLocaleString("en-US")}`
        : "Call for price";
      const mileageText = vehicle.mileage != null
        ? `${vehicle.mileage.toLocaleString("en-US")} miles`
        : null;
      return [
        `🚗 ${autoTitle} available now at Alpha Motorsport.`,
        `💰 Total price: ${priceText}.`,
        mileageText ? `✅ ${mileageText}.` : null,
        "✅ Easy financing options available for qualified buyers.",
        "✅ Clean, simple buying process for serious buyers.",
        "",
        "📞 Call +1 703-763-4675 for fast details or to schedule a visit today.",
      ].filter(Boolean).join("\n");
    }

    function buildSpanishSalesCopy(): string {
      const priceText = pricing.actualVehiclePrice > 0
        ? `$${pricing.actualVehiclePrice.toLocaleString("en-US")}`
        : "Llama para precio";
      const mileageText = vehicle.mileage != null
        ? `${vehicle.mileage.toLocaleString("en-US")} millas`
        : null;
      return [
        `🚗 ${autoTitle} disponible ahora en Alpha Motorsport.`,
        `💰 Precio total: ${priceText}.`,
        mileageText ? `✅ ${mileageText}.` : null,
        "✅ Financiamiento disponible para compradores calificados.",
        "✅ Proceso fácil, claro y rápido para compradores serios.",
        "",
        "📲 Llama al +1 703-763-4675 o escríbenos para verla hoy.",
      ].filter(Boolean).join("\n");
    }

    const fallbackMarketplaceCopy = buildFallbackMarketplaceCopy({
      dealerId: job.dealerId,
      autoTitle,
      priceTextEn: pricing.actualVehiclePrice > 0
        ? `$${pricing.actualVehiclePrice.toLocaleString("en-US")}`
        : "Call for price",
      priceTextEs: pricing.actualVehiclePrice > 0
        ? `$${pricing.actualVehiclePrice.toLocaleString("en-US")}`
        : "Llama para precio",
      mileageTextEn: vehicle.mileage != null
        ? `${vehicle.mileage.toLocaleString("en-US")} miles`
        : null,
      mileageTextEs: vehicle.mileage != null
        ? `${vehicle.mileage.toLocaleString("en-US")} millas`
        : null,
      lotLocation: lotCity ?? null,
    });

    function buildBilingualMarketplaceDescription(rawEn?: string | null, rawEs?: string | null, rawCta?: string | null): string {
      const englishFallback = job.dealerId === LUCKI_MAZDA_DEALER_ID
        ? fallbackMarketplaceCopy.english
        : buildEnglishSalesCopy();
      const spanishFallback = job.dealerId === LUCKI_MAZDA_DEALER_ID
        ? fallbackMarketplaceCopy.spanish
        : buildSpanishSalesCopy();
      const english = isProseText(rawEn) ? ensureEmojiLead(rawEn, "🚗") : englishFallback;
      const spanish = isProseText(rawEs) ? ensureEmojiLead(rawEs, "🚗") : spanishFallback;
      const cta = isProseText(rawCta) ? ensureEmojiLead(rawCta, "📞") : null;
      return [
        "🇺🇸 English",
        english,
        cta,
        "",
        "🇪🇸 Español",
        spanish,
      ].filter(Boolean).join("\n");
    }

    if (version) {
      const rawEn  = version.descriptionEn?.trim() ?? "";
      const rawCta = version.callToAction?.trim()  ?? "";
      fillTitle         = publicationTitle;
      fillDescriptionEs = version.descriptionEs ?? null;
      fillDownPayment   = version.downPayment ?? null;
      fillDescription   = buildBilingualMarketplaceDescription(rawEn, fillDescriptionEs, rawCta);
    } else {
      fillTitle       = publicationTitle;
      fillDescription = buildBilingualMarketplaceDescription();
    }

    // Enrich using the healed mode so the extension always sees the correct value.
    const [enriched] = await enrich([{ ...job, mode: resolvedMode }]);

    req.log.info(
      { jobId: id, vehicleId: job.vehicleId, dealerId: job.dealerId, publishMode, resolvedMode, photoCount: images.length, hasLocation: true },
      "Payload served",
    );

    res.json({
      // ── Debug / diagnostics (top-level for easy inspection) ──────────────
      jobId: id,
      vehicleId: job.vehicleId,
      dealerId: job.dealerId,
      publishMode,          // "full_auto" | "controlled" | "assisted"
      controlledMode,       // true when the resolved job mode auto-clicks Publish
      autoClickPublish,     // true when extension should auto-click Publish
      backendEnvironment: process.env.NODE_ENV ?? "production",
      hasPhotos: images.length > 0,
      photoCount: images.length,
      hasLocation: true,
      location: lotCity,
      // ── Core payload ─────────────────────────────────────────────────────
      job: enriched,
      fill: {
        title: fillTitle,
        price: pricing.marketplaceDisplayedPrice,
        description: fillDescription,
        descriptionEs: fillDescriptionEs,
        mileage: vehicle.mileage ?? null,
        year: vehicle.year ?? null,
        make: vehicle.make,
        model: vehicle.model,
        trim: vehicle.trim ?? null,
        vin: vehicle.vin,
        bodyStyle: vehicle.bodyStyle ?? null,
        interiorColor: vehicle.interiorColor ?? null,
        condition: vehicle.condition ?? null,
        exteriorColor: vehicle.exteriorColor ?? null,
        fuelType: vehicle.fuelType ?? null,
        transmission: vehicle.transmission ?? null,
        location: lotCity,
        category: "Vehicle",
        downPayment: fillDownPayment,
        actualVehiclePrice: pricing.actualVehiclePrice,
        marketplaceDisplayedPrice: pricing.marketplaceDisplayedPrice,
        priceMode: pricing.priceMode,
        recommendedDownPayment: pricing.recommendedDownPayment,
        pricingReason: pricing.pricingReason,
      },
      usingAiPhotos,
      images: images.map((img) => {
        const url = img.url;
        if (!url) return url;
        if (url.startsWith("http://") || url.startsWith("https://")) return url;
        const proto = (req.get("x-forwarded-proto") || req.protocol).split(",")[0].trim();
        const host = req.get("host") ?? "localhost";
        const origin = `${proto}://${host}`;
        return `${origin}${url.startsWith("/") ? "" : "/"}${url}`;
      }),
    });
  } catch (err) {
    req.log.error({ jobId: id, err }, "GET /publishing/jobs/:id/payload — unhandled error");
    res.status(500).json({
      error: "Failed to build job payload",
      code: "PAYLOAD_ERROR",
      jobId: id,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
});

const ClaimBody = z.object({ extensionId: z.string().min(1) });

// POST /publishing/jobs/:id/claim — extension takes ownership of a job.
router.post("/publishing/jobs/:id/claim", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }
  const parsed = ClaimBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "extensionId is required" });
    return;
  }

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const extensionScope = await getExtensionDealerScope(parsed.data.extensionId, job.dealerId);
  const legacyAssignedExtension = !extensionScope
    ? await canLegacyStorageExtensionClaimAssignedJob(parsed.data.extensionId, job)
    : false;
  if ((!extensionScope || extensionScope.dealerId !== job.dealerId) && !legacyAssignedExtension) {
    res.status(403).json({ error: "Extension is not configured for this dealer", code: "EXTENSION_DEALER_MISMATCH" });
    return;
  }

  const [claimVehicle] = await db
    .select(vehicleOperationalColumns)
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, job.vehicleId));
  if (claimVehicle && job.dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(claimVehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Cancelled",
      failedReason: `Lucki vehicle is sold/removed (status: "${claimVehicle.status}") — publishing job cancelled.`,
      currentStep: "Cancelled - vehicle sold",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(and(eq(publishingJobsTable.id, id), inArray(publishingJobsTable.status, [...ACTIVE_PUBLISHING_JOB_STATUSES])));
    res.status(422).json({ error: "Lucki vehicle is sold/removed and cannot be published", code: "LUCKI_SOLD_VEHICLE" });
    return;
  }

  // Atomic claim: the conditional WHERE guarantees only one extension can win
  // the race even if several call claim concurrently for the same job.
  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: "Publishing",
      claimedByExtension: parsed.data.extensionId,
      startedAt: new Date(),
      attempts: job.attempts + 1,
    })
    .where(
      and(
        eq(publishingJobsTable.id, id),
        or(
          eq(publishingJobsTable.status, "Queued"),
          eq(publishingJobsTable.status, "Retry"),
          eq(publishingJobsTable.status, "Assigned"),
          and(eq(publishingJobsTable.status, "Scheduled"), lte(publishingJobsTable.scheduledAt, new Date())),
        ),
        isNull(publishingJobsTable.claimedByExtension),
      ),
    )
    .returning();

  if (!updated) {
    res.status(409).json({ error: "Job is not available to claim" });
    return;
  }

  if (updated.listingVersionId) {
    await db
      .update(listingVersionsTable)
      .set({ status: "Approved" })
      .where(eq(listingVersionsTable.id, updated.listingVersionId));
  }

  await reconcileBatchProgress(updated.batchId);

  req.log.info(
    { jobId: id, extensionId: parsed.data.extensionId, legacyAssignedExtension },
    "Publishing job claimed",
  );
  const [enriched] = await enrich([updated]);
  res.json(enriched);
});

const CompleteBody = z.object({
  extensionId: z.string().min(1),
  listingUrl: z.string().url().optional(),
});

// POST /publishing/jobs/:id/complete — extension reports success.
// Idempotent: Facebook publish is the source of truth. Never returns 409 after a
// successful Facebook publish. Accepts any non-terminal status so a mid-flight
// status transition never blocks completion.
router.post("/publishing/jobs/:id/complete", async (req, res) => {
  const id = Number(req.params.id);
  const parsed = CompleteBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "extensionId is required; listingUrl must be a valid URL" });
    return;
  }
  const { extensionId, listingUrl } = parsed.data;

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  // Debug: always log pre-update state for post-mortem analysis.
  req.log.info({
    jobId: id,
    currentStatus: job.status,
    claimedByExtension: job.claimedByExtension,
    extensionId,
    listingUrl: listingUrl ?? null,
    attempts: job.attempts,
  }, "complete: pre-update state");

  // Ownership: only the extension that claimed the job may finalize it.
  // Skip ownership check if the job was never claimed (safety valve for edge cases).
  if (job.claimedByExtension && job.claimedByExtension !== extensionId) {
    req.log.warn({ jobId: id, claimedByExtension: job.claimedByExtension, extensionId },
      "complete: ownership mismatch");
    res.status(403).json({ error: "Job is claimed by another extension" });
    return;
  }

  // ── Already Published → idempotent 200 ───────────────────────────────────
  // Covers duplicate complete calls (e.g. retry after a network timeout).
  if (job.status === "Published") {
    if (!job.listingUrl && !listingUrl) {
      req.log.warn({ jobId: id, extensionId },
        "complete: Published job has no listing URL; moving to Needs Review");
      await moveJobToNeedsReviewWithoutListingUrl(job);
      res.status(422).json({
        error: "Published job has no Marketplace listing URL and was moved to Needs Review",
        code: "PUBLISHED_WITHOUT_LISTING_URL",
        needsReview: true,
        jobId: id,
      });
      return;
    }
    if (!job.listingUrl && listingUrl) {
      req.log.warn({ jobId: id, extensionId, listingUrl },
        "complete: Published job missing URL; backfilling live listing URL");
    } else {
      req.log.info({ jobId: id, extensionId }, "complete: already Published — idempotent 200");
      const [cleaned] = await db
        .update(publishingJobsTable)
        .set({ needsReview: false, reviewReason: null })
        .where(eq(publishingJobsTable.id, id))
        .returning();
      const [enriched] = await enrich([cleaned ?? job]);
      res.json(enriched);
      return;
    }
  }

  // A sold sync can cancel a Lucki job while the extension is still finishing
  // the browser flow. Never let that late listing URL resurrect the job as
  // Published; the post-publication sold flow remains handled by the sync.
  const [completionVehicle] = await db
    .select(vehicleOperationalColumns)
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, job.vehicleId));
  if (completionVehicle && job.dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(completionVehicle)) {
    await db.update(publishingJobsTable).set({
      status: "Cancelled",
      failedReason: `Lucki vehicle is sold/removed (status: "${completionVehicle.status}") — late completion rejected.`,
      currentStep: "Cancelled - vehicle sold",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    }).where(and(eq(publishingJobsTable.id, id), ne(publishingJobsTable.status, "Published")));
    res.status(422).json({ error: "Lucki vehicle is sold/removed; late publish completion rejected", code: "LUCKI_SOLD_VEHICLE" });
    return;
  }

  if (!listingUrl) {
    req.log.warn({ jobId: id, status: job.status, extensionId },
      "complete: listingUrl missing; refusing to mark Published without live listing proof");
    await moveJobToNeedsReviewWithoutListingUrl(job);
    res.status(422).json({
      error: "listingUrl is required to mark a job Published",
      code: "MISSING_LISTING_URL",
      needsReview: true,
      jobId: id,
    });
    return;
  }

  // ── Terminal non-Published (Failed / Cancelled / Needs Review) ───────────
  // If the extension provides a listingUrl, Facebook published successfully —
  // trust that as the source of truth and force-mark Published.
  // If no listingUrl, we cannot confirm the publish; move to Needs Review so
  // the operator can resolve manually without blocking the queue.
  const TERMINAL_NON_PUBLISHED = ["Failed", "Cancelled", "Needs Review"];
  if (TERMINAL_NON_PUBLISHED.includes(job.status)) {
    if (!listingUrl) {
      req.log.warn({ jobId: id, status: job.status, extensionId },
        "complete: terminal job with no listingUrl — moving to Needs Review");
      await db
        .update(publishingJobsTable)
        .set({
          status: "Needs Review",
          needsReview: true,
          reviewReason: `Published on Facebook but result recording failed — job was "${job.status}" when complete was called`,
        })
        .where(eq(publishingJobsTable.id, id));
      res.json({
        ok: true,
        needsReview: true,
        message:
          `Job moved to Needs Review (was "${job.status}"). ` +
          "Verify the Facebook listing manually and use Mark Published in the extension.",
      });
      return;
    }
    // Has listingUrl → Facebook published → fall through to the publish block.
    req.log.warn({ jobId: id, status: job.status, extensionId, listingUrl },
      "complete: terminal job has listingUrl — Facebook is source of truth; force-publishing");
  }

  // ── Mark Published (any active state, or terminal-but-has-listingUrl) ────
  // Use an ID-only WHERE since ownership was already verified above.
  // This accepts any intermediate status (Queued, Claimed, Filling Form,
  // Publishing, Clicking Publish, Capturing URL, Retry, etc.) without 409.
  const now = new Date();
  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: "Published",
      completedAt: now,
      failedReason: null,
      needsReview: false,
      reviewReason: null,
      listingUrl: listingUrl ?? job.listingUrl,
      progressPercent: 100,
      currentStep: "Published on Marketplace",
    })
    .where(eq(publishingJobsTable.id, id))
    .returning();

  if (!updated) {
    req.log.error({ jobId: id, extensionId }, "complete: update returned 0 rows — job may have been deleted");
    res.status(500).json({ error: "Failed to update job — it may have been deleted" });
    return;
  }

  const [currentVehicle] = await db
    .select({ status: vehiclesTable.status })
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, updated.vehicleId))
    .limit(1);
  if (currentVehicle && !NOT_ELIGIBLE_STATUSES.has(currentVehicle.status)) {
    await db
      .update(vehiclesTable)
      .set({ status: "Published" })
      .where(eq(vehiclesTable.id, updated.vehicleId));
  } else {
    req.log.warn(
      { jobId: id, vehicleId: updated.vehicleId, vehicleStatus: currentVehicle?.status ?? null },
      "complete: preserved terminal vehicle status instead of overwriting it with Published",
    );
  }

  // Upsert listing record. Keyed by (vehicle_id, channel) so concurrent
  // completions cannot create duplicates.
  const conflictSet: { status: string; externalUrl?: string; publishedAt: Date; publishedByExtensionId?: string } = {
    status: "Published",
    publishedAt: now,
    publishedByExtensionId: extensionId,
  };
  if (listingUrl) conflictSet.externalUrl = listingUrl;
  await db
    .insert(listingsTable)
    .values({
      vehicleId: updated.vehicleId,
      channel: "marketplace",
      status: "Published",
      externalUrl: listingUrl ?? null,
      publishedAt: now,
      publishedByExtensionId: extensionId,
    })
    .onConflictDoUpdate({
      target: [listingsTable.vehicleId, listingsTable.channel],
      set: conflictSet,
    });

  // Create or update the Sales AI marketplace_listings record so the published
  // vehicle immediately appears in Sales AI → Marketplace Listings.
  await db
    .insert(marketplaceListingsTable)
    .values({
      vehicleId: updated.vehicleId,
      dealerId: updated.dealerId,
      listingUrl: listingUrl ?? null,
      publishedAt: now,
      status: "Live",
    })
    .onConflictDoUpdate({
      target: [marketplaceListingsTable.vehicleId],
      set: {
        listingUrl: listingUrl ?? null,
        publishedAt: now,
        status: "Live",
      },
    });

  await reconcileBatchProgress(updated.batchId);

  try {
    const compaction = await compactFutureAutoPublishQueue({
      dealerId: updated.dealerId,
      completedBatchId: updated.batchId,
      now,
    });
    if (compaction.shiftedBatches > 0) {
      req.log.info({ jobId: id, ...compaction }, "complete: compacted future auto-publish queue");
    }
  } catch (err) {
    // The Facebook publication is already confirmed. Queue compaction must
    // never turn a successful publish response into a false failure.
    req.log.error({ err, jobId: id, batchId: updated.batchId }, "complete: failed to compact future auto-publish queue");
  }

  req.log.info({ jobId: id, listingUrl, previousStatus: job.status }, "complete: job Published successfully");
  const [enriched] = await enrich([updated]);
  res.json(enriched);
});

const FailBody = z.object({
  extensionId: z.string().min(1),
  reason: z.string().optional(),
});
const MAX_ATTEMPTS = 3;

// POST /publishing/jobs/:id/fail — extension reports failure (eligible for retry).
router.post("/publishing/jobs/:id/fail", async (req, res) => {
  const id = Number(req.params.id);
  const parsed = FailBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "extensionId is required" });
    return;
  }
  const { extensionId } = parsed.data;
  const reason = parsed.data.reason ?? null;

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  // Ownership: only the extension that claimed the job may fail it.
  if (job.claimedByExtension && job.claimedByExtension !== extensionId) {
    res.status(403).json({ error: "Job is claimed by another extension" });
    return;
  }

  const nextStatus = job.attempts >= MAX_ATTEMPTS ? "Failed" : "Retry";
  // Atomic, ownership-scoped transition: accepts Publishing, Filling Form, or
  // Ready for Review so the operator/extension can fail from any in-progress state.
  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: nextStatus,
      failedReason: reason,
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    })
    .where(
      and(
        eq(publishingJobsTable.id, id),
        or(
          eq(publishingJobsTable.status, "Publishing"),
          eq(publishingJobsTable.status, "Filling Form"),
          eq(publishingJobsTable.status, "Ready for Review"),
          eq(publishingJobsTable.status, "Auto Publishing"),
          eq(publishingJobsTable.status, "Opening Facebook"),
        ),
        eq(publishingJobsTable.claimedByExtension, extensionId),
      ),
    )
    .returning();

  if (!updated) {
    res.status(409).json({ error: "Job is not in a publishing state" });
    return;
  }

  await reconcileBatchProgress(updated.batchId);

  req.log.warn({ jobId: id, reason, nextStatus }, "Publishing job failed");
  const [enriched] = await enrich([updated]);
  res.json(enriched);
});

const CancelBody = z.object({ reason: z.string().optional() });
const RescheduleBody = z.object({ scheduledAt: z.string().min(1) });

// POST /publishing/jobs/:id/cancel — operator cancels a job from the dashboard.
// Moves the job to Failed so it is removed from the active queue.
router.post("/publishing/jobs/:id/cancel", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id" });
    return;
  }
  const parsed = CancelBody.safeParse(req.body ?? {});
  const reason =
    parsed.success ? (parsed.data.reason ?? "Cancelled by operator") : "Cancelled by operator";

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  if (["Published", "Failed"].includes(job.status)) {
    res.status(409).json({ error: `Cannot cancel a ${job.status} job` });
    return;
  }

  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: "Cancelled",
      failedReason: reason,
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
    })
    .where(eq(publishingJobsTable.id, id))
    .returning();

  await reconcileBatchProgress(updated.batchId);

  req.log.info({ jobId: id, reason }, "Publishing job cancelled by operator");
  const [enriched] = await enrich([updated]);
  res.json({ job: enriched });
});

// PATCH /publishing/jobs/:id/schedule - operator changes the planned publish time.
router.patch("/publishing/jobs/:id/schedule", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id" });
    return;
  }

  const parsed = RescheduleBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "scheduledAt is required", issues: parsed.error.issues });
    return;
  }

  const scheduledAt = new Date(parsed.data.scheduledAt);
  if (Number.isNaN(scheduledAt.getTime())) {
    res.status(400).json({ error: "Invalid scheduledAt value" });
    return;
  }

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  if (!["Queued", "Scheduled", "Retry"].includes(job.status)) {
    res.status(409).json({ error: `Cannot reschedule a ${job.status} job` });
    return;
  }

  const nextStatus = scheduledAt.getTime() > Date.now() + 1000 ? "Scheduled" : "Queued";
  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: nextStatus,
      scheduledAt,
      currentStep: nextStatus === "Scheduled" ? "Scheduled" : "Queued",
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
      startedAt: null,
    })
    .where(eq(publishingJobsTable.id, id))
    .returning();

  req.log.info({ jobId: id, scheduledAt: scheduledAt.toISOString(), nextStatus }, "Publishing job rescheduled by operator");
  const [enriched] = await enrich([updated]);
  res.json({ job: enriched });
});

const NeedsReviewBody = z.object({
  reason: z.string().optional(),
});

// POST /publishing/jobs/:id/needs-review — operator repair path for a job that
// was incorrectly marked Published without a real Facebook listing URL.
router.post("/publishing/jobs/:id/needs-review", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id" });
    return;
  }
  const parsed = NeedsReviewBody.safeParse(req.body ?? {});
  const reason = parsed.success
    ? parsed.data.reason ?? "Manually moved to Needs Review by operator"
    : "Manually moved to Needs Review by operator";

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const updated = await moveJobToNeedsReviewWithoutListingUrl(job, reason);
  if (!updated) {
    res.status(500).json({ error: "Failed to move job to Needs Review" });
    return;
  }

  req.log.warn({ jobId: id, vehicleId: job.vehicleId, reason }, "Publishing job moved to Needs Review");
  const [enriched] = await enrich([updated]);
  res.json({ job: enriched });
});

const QueueBody = z.object({
  scheduledAt: z.string().optional(),
  priority: z.number().int().optional(),
});

// POST /listing-versions/:id/queue — approve a version and enqueue a job.
router.post("/listing-versions/:id/queue", async (req, res) => {
  const versionId = Number(req.params.id);
  const parsed = QueueBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid queue request" });
    return;
  }

  const [version] = await db
    .select()
    .from(listingVersionsTable)
    .where(eq(listingVersionsTable.id, versionId));
  if (!version) {
    res.status(404).json({ error: "Listing version not found" });
    return;
  }

  const scheduledAt = parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : null;
  const priority = parsed.data.priority ?? 0;

  const [job] = await db.transaction(async (tx) => {
    await tx
      .update(listingVersionsTable)
      .set({ status: "Approved" })
      .where(eq(listingVersionsTable.id, versionId));
    return tx
      .insert(publishingJobsTable)
      .values({
        listingVersionId: version.id,
        vehicleId: version.vehicleId,
        dealerId: version.dealerId,
        status: "Queued",
        priority,
        scheduledAt: scheduledAt && !Number.isNaN(scheduledAt.getTime()) ? scheduledAt : null,
        source: "queue_from_listing",
        approvedByUser: true,
      })
      .returning();
  });

  await db
    .update(vehiclesTable)
    .set({ status: "Ready to Publish" })
    .where(eq(vehiclesTable.id, version.vehicleId));

  req.log.info({ versionId, jobId: job.id }, "Listing version queued for publishing");
  const [enriched] = await enrich([job]);
  res.json(enriched);
});

// ── Bulk Schedule ─────────────────────────────────────────────────────────────

const BulkScheduleBody = z.object({
  vehicleIds: z.array(z.number().int().positive()).min(1).max(100),
  scheduledAt: z.string().optional(),
  spacingMinutes: z.number().int().min(0).max(120).optional().default(30),
  priority: z.number().int().min(0).max(100).optional().default(50),
  notes: z.string().optional(),
  // Vehicle IDs the operator has explicitly acknowledged and overridden a HOLD/RECONSIDER decision for
  gmOverrides: z.array(z.number().int()).optional().default([]),
});

router.post("/publishing/bulk-schedule", async (req, res) => {
  const parsed = BulkScheduleBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid bulk-schedule request" });
    return;
  }
  const { vehicleIds, scheduledAt: scheduledAtStr, spacingMinutes, priority, notes: _notes, gmOverrides } = parsed.data;
  const gmOverrideSet = new Set(gmOverrides);

  const vehicleOrder = new Map(vehicleIds.map((id, index) => [id, index]));
  const dealerId = resolveDealerId(req, res, DEALER_ID);
  const vehicles = (await db
    .select(vehicleOperationalColumns)
    .from(vehiclesTable)
    .where(and(inArray(vehiclesTable.id, vehicleIds), eq(vehiclesTable.dealerId, dealerId))))
    .sort(
      (a, b) =>
        (vehicleOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (vehicleOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );

  if (vehicles.length === 0) {
    res.status(404).json({ error: "No matching vehicles found" });
    return;
  }

  // Resolve mode once for the whole batch: Controlled only if the global
  // launch switch AND the dealer's autoClickPublish setting both allow it.
  const [dealerSettings] = await db
    .select()
    .from(autoPublishSettingsTable)
    .where(eq(autoPublishSettingsTable.dealerId, dealerId));
  const mode = resolvePublishMode(dealerSettings?.autoClickPublish ?? false);
  const isImmediate = !scheduledAtStr;

  // Skip vehicles that already have an active publishing job
  const activeJobs = await db
    .select({ vehicleId: publishingJobsTable.vehicleId })
    .from(publishingJobsTable)
    .where(
      and(
        inArray(publishingJobsTable.vehicleId, vehicleIds),
        inArray(publishingJobsTable.status, [...ACTIVE_PUBLISHING_JOB_STATUSES]),
      ),
    );
  const alreadyQueued = new Set(activeJobs.map((j) => j.vehicleId));
  const duplicateConflictIds = await getDuplicateConflictVehicleIds(dealerId);
  const extensionOnline = mode === "Controlled" && isImmediate ? await isExtensionOnline(dealerId) : true;

  // ── GM Coach + lot-location + duplicate-conflict + extension guardrails ────
  // Block any vehicle the GM has flagged HOLD or RECONSIDER unless the operator
  // explicitly acknowledged and overrode the decision; block unmapped lots and
  // Market Agent duplicate-listing conflicts; require an online extension
  // before dispatching Controlled Mode jobs immediately.
  const gmBlocked: { vehicleId: number; recommendation: string; confidence: number }[] = [];
  const otherBlocked: { vehicleId: number; code: string; reason: string }[] = [];
  let eligible = vehicles.filter((v) => {
    if (alreadyQueued.has(v.id)) return false;

    if (["Published", "Sold/Removed", "Sold", "Removed", "Archived"].includes(v.status) ||
        (dealerId === LUCKI_MAZDA_DEALER_ID && isLuckiVehicleBlockedFromPublish(v))) {
      otherBlocked.push({ vehicleId: v.id, code: "NOT_ELIGIBLE_STATUS", reason: `Vehicle status is "${v.status}"` });
      return false;
    }
    if (mode === "Controlled" && !extensionOnline) {
      otherBlocked.push({ vehicleId: v.id, code: "EXTENSION_OFFLINE", reason: "Extension offline" });
      return false;
    }
    if (!isVerifiedDealerPublishingVehicle(v)) {
      const alphaGuard = v.dealerId === ALPHA_DEALER_ID;
      otherBlocked.push({
        vehicleId: v.id,
        code: alphaGuard ? "NON_MANASSAS_LOT" : "NON_VERIFIED_LOT",
        reason: alphaGuard
          ? `Vehicle is not verified as Alpha's Manassas inventory (lot: "${v.lotLocation ?? "unknown"}")`
          : `Vehicle is not verified for this dealer's configured lot (lot: "${v.lotLocation ?? "unknown"}")`,
      });
      return false;
    }

    const gm = getCachedGmDecision(v.id);
    const overridden = gmOverrideSet.has(v.id);

    req.log.info({
      vehicleId: v.id,
      gmRecommendation: gm?.recommendation ?? "NO_REVIEW",
      gmConfidence: gm?.confidence ?? null,
      gmOverride: overridden,
      finalPublish: !gm || gm.recommendation === "PUBLISH" || overridden,
    }, "GM guardrail bulk-schedule check");

    const vLabel = `${v.year ?? ""} ${v.make} ${v.model}`.trim();
    if (gm && (gm.recommendation === "HOLD" || gm.recommendation === "RECONSIDER") && !overridden) {
      gmBlocked.push({ vehicleId: v.id, recommendation: gm.recommendation, confidence: gm.confidence });
      void recordGmDecision({
        vehicleId: v.id,
        vehicleLabel: vLabel,
        gmRecommendation: gm.recommendation,
        gmConfidence: gm.confidence,
        operatorAction: "batch_blocked",
        overridden: false,
        finalPublishStatus: "batch_blocked",
        notes: "Blocked during bulk-schedule",
      });
      return false;
    }
    if (duplicateConflictIds.has(v.id) && !overridden) {
      otherBlocked.push({ vehicleId: v.id, code: "DUPLICATE_LISTING_CONFLICT", reason: "Market Agent flagged a duplicate-listing conflict" });
      return false;
    }
    if (gm) {
      void recordGmDecision({
        vehicleId: v.id,
        vehicleLabel: vLabel,
        gmRecommendation: gm.recommendation,
        gmConfidence: gm.confidence,
        operatorAction: overridden ? "overridden" : "batch_published",
        overridden,
        finalPublishStatus: "published",
        notes: "Included in bulk-schedule",
      });
    }
    return true;
  });

  if (gmBlocked.length > 0) {
    req.log.warn({ gmBlocked }, "Bulk-schedule blocked vehicles due to GM Coach recommendation");
  }
  if (otherBlocked.length > 0) {
    req.log.warn({ otherBlocked }, "Bulk-schedule blocked vehicles due to lot/duplicate/extension guardrails");
  }

  const photoBlocked: { vehicleId: number; code: string; reason: string; photoJobId: number | null }[] = [];
  const photoReady: typeof eligible = [];
  for (const vehicle of eligible) {
    const photoReadiness = await ensurePhotoDirectorReadyForPublish(vehicle, req.log);
    if (photoReadiness.ready) {
      photoReady.push(vehicle);
      continue;
    }
    photoBlocked.push({
      vehicleId: vehicle.id,
      code: photoReadiness.code,
      reason: photoReadiness.reason,
      photoJobId: photoReadiness.photoJobId ?? null,
    });
  }
  eligible = photoReady;
  if (photoBlocked.length > 0) {
    req.log.info({ photoBlocked }, "Bulk-schedule deferred vehicles until Photo Director is ready");
  }

  const skipped = vehicles.length - eligible.length - gmBlocked.length - otherBlocked.length - photoBlocked.length;

  if (eligible.length === 0) {
    res.status(202).json({ enqueued: 0, skipped, gmBlocked, otherBlocked, photoBlocked });
    return;
  }

  const baseTime = scheduledAtStr ? new Date(scheduledAtStr) : new Date();
  const nowMs = Date.now();
  const enqueued: number[] = [];
  const claimableNow: number[] = [];

  for (let i = 0; i < eligible.length; i++) {
    const vehicle = eligible[i]!;
    const scheduledAt = new Date(baseTime.getTime() + i * spacingMinutes * 60_000);
    const jobDueNow = scheduledAt.getTime() <= nowMs + 1000;

    const [job] = await db
      .insert(publishingJobsTable)
      .values({
        vehicleId: vehicle.id,
        dealerId: vehicle.dealerId,
        listingVersionId: null,
        mode,
        status: jobDueNow ? "Queued" : "Scheduled",
        priority,
        scheduledAt,
        source: "bulk_schedule",
        approvedByUser: true,
      })
      .returning({ id: publishingJobsTable.id });

    enqueued.push(job!.id);
    if (jobDueNow) claimableNow.push(job!.id);
  }

  // If this is an immediate batch (not scheduled) and an extension is online,
  // assign the newly created jobs directly to the extension so the extension
  // can pick them up immediately without requiring the operator to press
  // "Check For Approved Job" in the popup.
  if (claimableNow.length > 0 && extensionOnline) {
    try {
      const conn = await pool.query(
        `select id, name, chrome_extension_id from extension_connections where status = 'online' and dealer_id = $1 and last_heartbeat_at > now() - interval '5 minutes' and ${PUBLISHER_SESSION_FILTER_SQL} order by case when chrome_extension_id ~ '^[a-p]{32}$' then 1 else 0 end desc, last_heartbeat_at desc limit 1`,
        [dealerId],
      );
      const row = conn.rows[0];
      if (row) {
        const extensionId = row.chrome_extension_id ?? row.name ?? null;
        if (extensionId) {
          await db
            .update(publishingJobsTable)
            .set({ status: "Assigned", assignedExtensionId: extensionId, assignedAt: new Date() })
            .where(inArray(publishingJobsTable.id, claimableNow));
          req.log.info({ assigned: claimableNow.length, extensionId }, "Bulk-schedule: assigned due jobs to online extension");
        }
      }
    } catch (err) {
      req.log.warn({ err }, "Bulk-schedule: failed to auto-assign jobs to extension — will remain queued");
    }
  }

  req.log.info(
    { vehicleIds: eligible.map((v) => v.id), enqueued: enqueued.length, skipped },
    "Bulk publishing jobs scheduled",
  );
  res.status(202).json({ enqueued: enqueued.length, skipped, photoBlocked });
});

// ── Publish Now ────────────────────────────────────────────────────────────────
// Creates a high-priority Controlled-mode job for a single vehicle, bypassing
// the listing-version approval flow. Listing copy is auto-generated at payload
// time if no version exists. Rejects when an active job already exists.

const PublishNowBody = z.object({
  vehicleId: z.number().int().positive(),
  gmOverride: z.boolean().optional().default(false),
});

router.post("/publishing/jobs/publish-now", async (req, res) => {
  const parsed = PublishNowBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "vehicleId is required" });
    return;
  }
  const { vehicleId, gmOverride } = parsed.data;
  const dealerId = resolveDealerId(req, res, DEALER_ID);

  const [vehicle] = await db
    .select(vehicleOperationalColumns)
    .from(vehiclesTable)
    .where(and(eq(vehiclesTable.id, vehicleId), eq(vehiclesTable.dealerId, dealerId)));
  if (!vehicle) {
    res.status(404).json({ error: "Vehicle not found" });
    return;
  }

  // Publish Now bypasses batching but never bypasses the guardrails: real
  // inventory, mapped lot location, GM Coach, duplicate conflicts, and (for
  // Controlled Mode) an online extension all must pass before a job is created.
  const mode = resolvePublishMode(true);

  // Cancel stale direct Publish Now jobs (>10 min old) before creating a new
  // one. Scheduled/batch jobs have their own lifecycle and may be intentionally
  // older than ten minutes while waiting for their configured slot. A manual
  // Publish Now action must never cancel the rest of a valid batch.
  const STALE_THRESHOLD = new Date(Date.now() - 10 * 60 * 1000);
  await db
    .update(publishingJobsTable)
    .set({ status: "Cancelled", failedReason: "Auto-cancelled: stale job older than 10 minutes" })
    .where(
      and(
        eq(publishingJobsTable.dealerId, dealerId),
        eq(publishingJobsTable.source, "publish_now"),
        inArray(publishingJobsTable.status, [...ACTIVE_PUBLISHING_JOB_STATUSES]),
        lt(publishingJobsTable.createdAt, STALE_THRESHOLD),
      ),
    );

  // If a RECENT active job already exists, return it (idempotent)
  const [existing] = await db
    .select()
    .from(publishingJobsTable)
    .where(
      and(
        eq(publishingJobsTable.vehicleId, vehicleId),
        eq(publishingJobsTable.dealerId, dealerId),
        inArray(publishingJobsTable.status, [...ACTIVE_PUBLISHING_JOB_STATUSES]),
      ),
    )
    .limit(1);
  if (existing) {
    const [enriched] = await enrich([existing]);
    req.log.info({ vehicleId, jobId: existing.id, source: "publish_now_resume" }, "Publish Now: existing active job returned (idempotent)");
    res.status(200).json({
      jobId: existing.id,
      job: enriched,
      resumed: true,
      message: `Publishing already in progress — resuming job #${existing.id}`,
    });
    return;
  }

  const guardrail = await checkPublishGuardrails({
    vehicle: { id: vehicle.id, dealerId: vehicle.dealerId, status: vehicle.status, soldAt: vehicle.soldAt, lotLocation: vehicle.lotLocation, sourceRaw: vehicle.sourceRaw },
    gmOverride,
    requireExtensionOnline: mode === "Controlled",
  });
  if (!guardrail.ok) {
    req.log.warn({ vehicleId, code: guardrail.code, reason: guardrail.reason }, "Publish Now blocked by guardrail");
    res.status(422).json({ error: guardrail.reason, code: guardrail.code });
    return;
  }

  const photoReadiness = await ensurePhotoDirectorReadyForPublish(vehicle, req.log);
  if (!photoReadiness.ready) {
    const [job] = await db
      .insert(publishingJobsTable)
      .values({
        vehicleId,
    dealerId,
        listingVersionId: null,
        mode,
        status: "Scheduled",
        scheduledAt: new Date(Date.now() + 10 * 60_000),
        currentStep: "Waiting for Photo Director",
        failedReason: photoReadiness.reason,
        priority: 100,
        progressPercent: 0,
        source: "publish_now",
        approvedByUser: true,
      })
      .returning();

    req.log.info(
      { vehicleId, jobId: job.id, code: photoReadiness.code, photoJobId: photoReadiness.photoJobId ?? null },
      "Publish Now job created and deferred until Photo Director is ready",
    );
    const [enriched] = await enrich([job]);
    res.status(202).json({
      jobId: job.id,
      job: enriched,
      deferred: true,
      queuedPhotoDirector: photoReadiness.code === "PHOTO_DIRECTOR_QUEUED",
      code: photoReadiness.code,
      message: photoReadiness.reason,
      photoJobId: photoReadiness.photoJobId ?? null,
    });
    return;
  }

  const [job] = await db
    .insert(publishingJobsTable)
    .values({
      vehicleId,
      dealerId,
      listingVersionId: null,
      mode,
      status: "Queued",
      priority: 100,
      progressPercent: 0,
      source: "publish_now",
      approvedByUser: true,
    })
    .returning();

  req.log.info({ vehicleId, jobId: job.id, source: "publish_now", mode }, "Publish Now job created");
  // If Controlled Mode and an extension is online, assign the new job immediately
  // so the extension will pick it up without manual intervention.
  if (mode === "Controlled") {
    try {
      const conn = await pool.query(
        `select id, name, chrome_extension_id from extension_connections where status = 'online' and dealer_id = $1 and last_heartbeat_at > now() - interval '5 minutes' and ${PUBLISHER_SESSION_FILTER_SQL} order by case when chrome_extension_id ~ '^[a-p]{32}$' then 1 else 0 end desc, last_heartbeat_at desc limit 1`,
        [dealerId],
      );
      const row = conn.rows[0];
      if (row) {
        const extensionId = row.chrome_extension_id ?? row.name ?? null;
        if (extensionId) {
          await db
            .update(publishingJobsTable)
            .set({ status: "Assigned", assignedExtensionId: extensionId, assignedAt: new Date() })
            .where(eq(publishingJobsTable.id, job.id));
          req.log.info({ jobId: job.id, extensionId }, "Publish Now: job assigned to online extension");
        }
      }
    } catch (err) {
      req.log.warn({ err }, "Publish Now: failed to auto-assign job to extension — will remain queued");
    }
  }

  const [enriched] = await enrich([job]);
  res.status(201).json({ jobId: job.id, job: enriched });
});

// POST /publishing/jobs/:id/retry — operator manually resets a Failed job back to Queued.
// Resets attempts to 0 so the extension can try again from scratch.
router.post("/publishing/jobs/:id/retry", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id" });
    return;
  }

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  if (!["Failed", "Retry"].includes(job.status)) {
    res.status(409).json({ error: `Only Failed or Retry jobs can be manually retried (status: ${job.status})` });
    return;
  }
  if (job.dealerId === LUCKI_MAZDA_DEALER_ID) {
    const [retryVehicle] = await db
      .select(vehicleOperationalColumns)
      .from(vehiclesTable)
      .where(eq(vehiclesTable.id, job.vehicleId));
    if (retryVehicle && isLuckiVehicleBlockedFromPublish(retryVehicle)) {
      await db.update(publishingJobsTable).set({
        status: "Cancelled",
        failedReason: `Lucki vehicle is sold/removed (status: "${retryVehicle.status}") — retry blocked.`,
        currentStep: "Cancelled - vehicle sold",
      }).where(eq(publishingJobsTable.id, id));
      res.status(422).json({ error: "Lucki vehicle is sold/removed and cannot be retried", code: "LUCKI_SOLD_VEHICLE" });
      return;
    }
  }

  const [updated] = await db
    .update(publishingJobsTable)
    .set({
      status: "Queued",
      attempts: 0,
      claimedByExtension: null,
      assignedExtensionId: null,
      assignedAt: null,
      failedReason: null,
    })
    .where(eq(publishingJobsTable.id, id))
    .returning();

  req.log.info({ jobId: id }, "Publishing job manually retried by operator");
  const [enriched] = await enrich([updated]);
  res.json({ job: enriched });
});

// GET /publishing/jobs/:id/progress — lightweight polling endpoint for the progress modal.
router.get("/publishing/jobs/:id/progress", async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) {
    res.status(400).json({ error: "Invalid job id" });
    return;
  }
  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }
  const [vehicle] = await db
    .select(vehicleOperationalColumns)
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, job.vehicleId));
  const vehicleLabel = vehicle
    ? `${vehicle.year ?? ""} ${vehicle.make} ${vehicle.model}${vehicle.trim ? ` ${vehicle.trim}` : ""}`.trim()
    : null;

  res.json({
    id: job.id,
    mode: job.mode,
    status: job.status,
    currentStep: job.currentStep ?? null,
    progressPercent: job.progressPercent,
    failedReason: job.failedReason ?? null,
    listingUrl: job.listingUrl ?? null,
    vehicleId: job.vehicleId,
    vehicleLabel,
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    completedAt: job.completedAt ? job.completedAt.toISOString() : null,
    createdAt: job.createdAt.toISOString(),
  });
});

// ── Photo Proxy ───────────────────────────────────────────────────────────────
// GET /publishing/jobs/:id/photo/:index
// Downloads the vehicle image at `index` server-side and streams the raw bytes.
// The extension calls this instead of fetching CDN URLs directly, which avoids
// CORS failures and CDN authentication issues entirely.

function sniffImageContentType(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) {
    return "image/gif";
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(buffer.toString("ascii", 8, 12))) {
    return "image/avif";
  }
  return null;
}

router.get("/publishing/jobs/:id/photo/:index", async (req, res) => {
  const id = Number(req.params.id);
  const index = Number(req.params.index);

  if (Number.isNaN(id) || Number.isNaN(index) || index < 0) {
    res.status(400).json({ error: "Invalid job id or photo index" });
    return;
  }

  const [job] = await db
    .select()
    .from(publishingJobsTable)
    .where(eq(publishingJobsTable.id, id));
  if (!job) {
    res.status(404).json({ error: "Job not found" });
    return;
  }

  const [vehicle] = await db
    .select({ id: vehiclesTable.id, aiPhotoSetId: vehiclesTable.aiPhotoSetId, aiPhotoStatus: vehiclesTable.aiPhotoStatus })
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, job.vehicleId));

  const images = await getVehiclePhotos(
    vehicle?.id ?? job.vehicleId,
    vehicle?.aiPhotoSetId ?? null,
    vehicle?.aiPhotoStatus ?? null,
  );

  const image = images[index];
  if (!image || !image.url) {
    res.status(404).json({ error: `No image at index ${index} (vehicle has ${images.length} images)` });
    return;
  }

  // Resolve relative URLs to absolute using the incoming request's origin
  const proto = (req.get("x-forwarded-proto") || req.protocol).split(",")[0].trim();
  const host = req.get("host") ?? "localhost";
  const origin = `${proto}://${host}`;
  const imageUrl = image.url.startsWith("http")
    ? image.url
    : `${origin}${image.url.startsWith("/") ? "" : "/"}${image.url}`;

  req.log.info({ jobId: id, index, imageUrl }, "Photo proxy: fetching image");

  let upstream: Response | null = null;
  let fetchError: unknown = null;
  const retryDelaysMs = [0, 300, 900];
  for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
    const delayMs = retryDelaysMs[attempt]!;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      upstream = await fetch(imageUrl, {
        signal: AbortSignal.timeout(20_000),
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; DealerPilotBot/1.0)",
          "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        },
      });
      fetchError = null;
    } catch (err) {
      fetchError = err;
      if (attempt < retryDelaysMs.length - 1) {
        req.log.warn({ jobId: id, index, attempt: attempt + 1 }, "Photo proxy: upstream fetch failed; retrying");
        continue;
      }
    }

    if (!fetchError && upstream?.ok) break;
    const retryableStatus = upstream != null && [429, 502, 503, 504].includes(upstream.status);
    if (attempt < retryDelaysMs.length - 1 && (fetchError || retryableStatus)) {
      req.log.warn(
        { jobId: id, index, attempt: attempt + 1, status: upstream?.status ?? null },
        "Photo proxy: upstream returned a transient error; retrying",
      );
      continue;
    }
    break;
  }

  if (fetchError) {
    const msg = fetchError instanceof Error ? fetchError.message : String(fetchError);
    req.log.error({ jobId: id, index, imageUrl, err: msg }, "Photo proxy: fetch threw after retries");
    res.status(502).json({ error: `Backend could not fetch image after retries: ${msg}` });
    return;
  }

  if (!upstream) {
    req.log.error({ jobId: id, index, imageUrl }, "Photo proxy: no upstream response after retries");
    res.status(502).json({ error: "Backend could not fetch image after retries" });
    return;
  }

  if (!upstream.ok) {
    req.log.warn({ jobId: id, index, imageUrl, status: upstream.status }, "Photo proxy: upstream non-200");
    res.status(502).json({ error: `Upstream image returned HTTP ${upstream.status} for ${imageUrl}` });
    return;
  }

  let buffer: Buffer;
  try {
    buffer = await readLimitedResponseBuffer(upstream, MAX_EXTERNAL_IMAGE_BYTES);
  } catch (error) {
    req.log.warn({ jobId: id, index, err: error }, "Photo proxy: upstream image exceeded download limit or failed");
    res.status(502).json({ error: "Upstream image could not be read within the 25 MB limit" });
    return;
  }
  const declaredContentType = (upstream.headers.get("content-type") || "").toLowerCase();
  const contentType = declaredContentType || sniffImageContentType(buffer) || "";
  if (!contentType.startsWith("image/")) {
    req.log.warn(
      { jobId: id, index, imageUrl, status: upstream.status, contentType: declaredContentType, bytes: buffer.length },
      "Photo proxy: upstream returned non-image content",
    );
    res.status(502).json({ error: `Upstream image returned non-image content type ${contentType || "(missing)"}` });
    return;
  }

  res.set({
    "Content-Type": contentType,
    "Content-Length": String(buffer.length),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.send(buffer);
  req.log.info({ jobId: id, index, bytes: buffer.length, contentType }, "Photo proxy: served OK");
});

// ── Clear Queue ───────────────────────────────────────────────────────────────
// POST /publishing/jobs/clear-queue
// Dashboard admin action: cancels ALL in-flight jobs older than N minutes.
// Covers Queued, Scheduled, Retry, Claimed, and Publishing — never touches Published.

const ClearQueueBody = z.object({
  olderThanMinutes: z.number().int().min(0).max(1440).optional().default(10),
  dealerId: z.number().int().positive().optional().default(DEALER_ID),
});

router.post("/publishing/jobs/clear-queue", async (req, res) => {
  const parsed = ClearQueueBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  const { olderThanMinutes, dealerId } = parsed.data;
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000);

  const conditions = [
    inArray(publishingJobsTable.status, [...ACTIVE_PUBLISHING_JOB_STATUSES]),
    lt(publishingJobsTable.createdAt, cutoff),
    eq(publishingJobsTable.dealerId, dealerId),
  ];

  const cleared = await db
    .update(publishingJobsTable)
    .set({ status: "Cancelled", failedReason: `Cleared by operator (clear-queue, >${olderThanMinutes} min)` })
    .where(and(...conditions))
    .returning({ id: publishingJobsTable.id });

  req.log.info({ count: cleared.length, olderThanMinutes }, "Queue cleared by operator");
  res.json({ cleared: cleared.length, ids: cleared.map((j) => j.id) });
});

// ── Cancel Stale Jobs ─────────────────────────────────────────────────────────
// POST /publishing/jobs/cancel-stale
// Cancels all Queued/Scheduled jobs older than `olderThanMinutes` (default 60).
// Safety valve for the dashboard — never touches jobs in progress (Publishing/Claimed).

const CancelStaleBody = z.object({
  dealerId: z.number().int().positive().optional().default(DEALER_ID),
  olderThanMinutes: z.number().int().min(1).max(1440).optional().default(60),
});

router.post("/publishing/jobs/cancel-stale", async (req, res) => {
  const parsed = CancelStaleBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  const { dealerId, olderThanMinutes } = parsed.data;
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000);

  const conditions = [
    inArray(publishingJobsTable.status, ["Queued", "Scheduled"]),
    lt(publishingJobsTable.createdAt, cutoff),
    eq(publishingJobsTable.dealerId, dealerId),
  ];

  const cancelled = await db
    .update(publishingJobsTable)
    .set({ status: "Cancelled", failedReason: `Cancelled by cancel-stale after ${olderThanMinutes} min` })
    .where(and(...conditions))
    .returning({ id: publishingJobsTable.id, vehicleId: publishingJobsTable.vehicleId });

  req.log.info({ count: cancelled.length, olderThanMinutes, dealerId }, "Stale jobs cancelled");
  res.json({ cancelled: cancelled.length, ids: cancelled.map((j) => j.id) });
});

export default router;
