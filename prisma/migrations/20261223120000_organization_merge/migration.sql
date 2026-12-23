-- Organization merging: contacts carried over from a merged record, and history.
-- Additive only: one new column with a default and one new table.

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN "additionalContacts" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "OrganizationMerge" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "mergedOrganizationId" TEXT NOT NULL,
    "mergedName" TEXT NOT NULL,
    "mergedContactEmail" TEXT,
    "mergedShopifyCustomerId" TEXT,
    "licenses" INTEGER NOT NULL,
    "orders" INTEGER NOT NULL,
    "managers" INTEGER NOT NULL,
    "mergedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizationMerge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrganizationMerge_organizationId_idx" ON "OrganizationMerge"("organizationId");

-- AddForeignKey
ALTER TABLE "OrganizationMerge" ADD CONSTRAINT "OrganizationMerge_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;
