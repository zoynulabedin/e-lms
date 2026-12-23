-- One-time data fixes for the new order views. No schema change, and running it
-- again changes nothing.

-- Licenses an admin gave to an organization before each batch got an order of
-- its own ("Demo-001") are counted for the organization, but appear under no
-- order. Every such batch becomes a manual order, "Manual-001" onwards: one
-- organization, one course, licenses made within a minute of each other. The
-- order date is the first license's.
WITH "marked" AS (
    SELECT "id", "organizationId", "courseId", "createdAt",
        CASE WHEN "createdAt" - lag("createdAt") OVER "batch_order" <= INTERVAL '1 minute' THEN 0 ELSE 1 END AS "starts"
    FROM "License"
    WHERE "organizationId" IS NOT NULL AND "shopifyOrderId" IS NULL
    WINDOW "batch_order" AS (PARTITION BY "organizationId", "courseId" ORDER BY "createdAt", "id")
),
"seats" AS (
    SELECT *, sum("starts") OVER (PARTITION BY "organizationId", "courseId" ORDER BY "createdAt", "id") AS "batch"
    FROM "marked"
),
"batches" AS (
    SELECT "organizationId", "courseId", "batch", min("createdAt") AS "createdAt", count(*)::int AS "quantity",
        row_number() OVER (ORDER BY min("createdAt"), "organizationId", "courseId")
            + (SELECT coalesce(max(substring("orderId" FROM '^manual:manual-([0-9]+)$')::int), 0) FROM "ShopifyOrder") AS "number"
    FROM "seats"
    GROUP BY "organizationId", "courseId", "batch"
),
"orders" AS (
    SELECT *, 'Manual-' || lpad("number"::text, greatest(3, length("number"::text)), '0') AS "orderName"
    FROM "batches"
),
"created" AS (
    INSERT INTO "ShopifyOrder" ("orderId", "orderName", "processedAt", "financialStatus", "organizationId", "lineItems")
    SELECT lower('manual:' || o."orderName"), o."orderName", o."createdAt", 'issued', o."organizationId",
        jsonb_build_array(jsonb_build_object('title', c."title", 'quantity', o."quantity", 'courseIds', jsonb_build_array(o."courseId")))
    FROM "orders" o
    JOIN "Course" c ON c."id" = o."courseId"
)
UPDATE "License" l
SET "shopifyOrderId" = lower('manual:' || o."orderName"), "shopifyOrderName" = o."orderName"
FROM "seats" s
JOIN "orders" o USING ("organizationId", "courseId", "batch")
WHERE l."id" = s."id";

-- Orders refunded before the refund was written on the order still say "paid".
-- Same rule as recordRefundState in app/utils/shopify-orders.server.ts:
-- refunded once every unit of every line is back; an order from before its
-- lines were kept, once every license was taken back by a refund.
UPDATE "ShopifyOrder" o
SET "financialStatus" = CASE WHEN
    CASE WHEN jsonb_typeof(o."lineItems") = 'array' AND o."lineItems" <> '[]' THEN NOT EXISTS (
        SELECT 1
        FROM jsonb_to_recordset(o."lineItems") AS "line"("lineItemId" text, "quantity" numeric)
        WHERE "line"."quantity" > coalesce((
            SELECT sum("back"."quantity")
            FROM "ShopifyRefund" r
            CROSS JOIN LATERAL jsonb_to_recordset(
                CASE WHEN jsonb_typeof(r."lineItems") = 'array' THEN r."lineItems" ELSE '[]' END
            ) AS "back"("lineItemId" text, "quantity" numeric)
            WHERE r."orderId" = o."orderId" AND "back"."lineItemId" = "line"."lineItemId"
        ), 0)
    )
    ELSE EXISTS (SELECT 1 FROM "License" l WHERE l."shopifyOrderId" = o."orderId")
        AND NOT EXISTS (
            SELECT 1 FROM "License" l
            WHERE l."shopifyOrderId" = o."orderId" AND l."revokedReason" IS DISTINCT FROM 'REFUND'
        )
    END
    THEN 'refunded' ELSE 'partially_refunded' END
WHERE o."financialStatus" = 'paid'
    AND EXISTS (SELECT 1 FROM "ShopifyRefund" r WHERE r."orderId" = o."orderId");
