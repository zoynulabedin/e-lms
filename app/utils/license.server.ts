import type { Prisma } from "@prisma/client";
import { prisma } from "./db.server";
import { normalizeLicenseKey, type RevokeReason } from "./license";
import { MANUAL_ORDER_PREFIX } from "./manual-order";

/**
 * Shared licence helpers for the server. One implementation of "who already
 * holds this course" and "make the enrolment exist", so redeem, the admin
 * grant/restore actions and the Shopify webhook can't drift apart.
 */

type Tx = Prisma.TransactionClient;

const CANONICAL_KEY = /^LIC-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

/**
 * Resolves what a learner typed to the STORED key string, or null.
 *
 * Exact match first (after normalizeLicenseKey). Keys minted before the
 * unambiguous alphabet can contain 0/O and 1/I/L, which people mistype from
 * paper, so a miss is retried with those characters folded together - but a
 * fuzzy hit is only accepted when it is unique, so it can never pick between
 * two real keys.
 */
export async function resolveLicenseKey(raw: unknown): Promise<string | null> {
  const key = normalizeLicenseKey(raw);
  if (!key) return null;

  const exact = await prisma.license.findUnique({ where: { key }, select: { key: true } });
  if (exact) return exact.key;
  if (!CANONICAL_KEY.test(key)) return null;

  const rows = await prisma.$queryRaw<Array<{ key: string }>>`
    SELECT key FROM "License"
    WHERE translate(key, 'OIL', '011') = translate(${key}, 'OIL', '011')
    LIMIT 2
  `;
  return rows.length === 1 ? rows[0].key : null;
}

/**
 * Inside a transaction: locks the user row, then returns an ACTIVE licence the
 * user already holds for the course (other than `exceptLicenseId`), or null.
 *
 * The row lock serialises every "give this user the course" path for the same
 * user, so two keys for one course redeemed at the same moment cannot both
 * succeed - the second sees the first and is refused instead of burning a key.
 */
export async function lockUserAndFindActiveLicense(
  tx: Tx,
  userId: string,
  courseId: string,
  exceptLicenseId?: string,
): Promise<{ id: string; key: string } | null> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  return tx.license.findFirst({
    where: {
      userId,
      courseId,
      status: "ACTIVE",
      ...(exceptLicenseId ? { NOT: { id: exceptLicenseId } } : {}),
    },
    select: { id: true, key: true },
  });
}

/**
 * One license per learner and course: whoever reserves one for this address
 * waits here until the others doing the same at this moment are done, and then
 * sees theirs. Look for an existing license (seatOf) after this call.
 */
export const lockSeat = (tx: Tx, organizationId: string, courseId: string, email: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${organizationId} ${courseId} ${email}`}, 0))`;

/** Enrollment + Progress rows that redeeming a key has always created (bookkeeping only; access is the licence). */
export async function ensureEnrollment(tx: Tx, userId: string, courseId: string): Promise<void> {
  await tx.enrollment.upsert({
    where: { userId_courseId: { userId, courseId } },
    update: {},
    create: { userId, courseId },
  });
  await tx.progress.upsert({
    where: { userId_courseId: { userId, courseId } },
    update: {},
    create: { userId, courseId },
  });
}

/** A manual order is nothing but its keys: once the last one is deleted, it goes too. Returns how many went. */
export function deleteEmptyManualOrders(): Promise<number> {
  return prisma.$executeRaw`
    DELETE FROM "ShopifyOrder" o
    WHERE o."orderId" LIKE ${`${MANUAL_ORDER_PREFIX}%`}
      AND NOT EXISTS (SELECT 1 FROM "License" l WHERE l."shopifyOrderId" = o."orderId")
  `;
}

/** The `data` for revoking a licence, with the reason recorded. */
export function revokedFields(reason: RevokeReason) {
  return { status: "REVOKED" as const, revokedAt: new Date(), revokedReason: reason };
}
