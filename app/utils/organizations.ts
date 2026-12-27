type Named = { name: string };

/** Tells whether another of the records has the same name. */
export function sharedNames(records: Named[]): (record: Named) => boolean {
  const key = (record: Named) => record.name.trim().toLowerCase();
  const sameName = new Map<string, number>();
  for (const record of records) sameName.set(key(record), (sameName.get(key(record)) ?? 0) + 1);
  return (record) => (sameName.get(key(record)) ?? 0) > 1;
}

/**
 * Records not linked to Shopify that share their name with another record:
 * probably the same organization, waiting to be merged.
 */
export function unmatchedRecords<T extends { name: string; shopifyCustomerId: string | null }>(records: T[]): T[] {
  const shared = sharedNames(records);
  return records.filter((record) => !record.shopifyCustomerId && shared(record));
}

type OrgRecord = Named & { shopifyCustomerId: string | null; contactEmail: string | null; createdAt: Date | string };

/** Where a record comes from: "Shopify customer 123 · created 12/18/2026". */
export function recordOrigin(o: Omit<OrgRecord, "name" | "contactEmail">): string {
  const created = new Date(o.createdAt).toLocaleDateString("en-US", { timeZone: "UTC" });
  return `${o.shopifyCustomerId ? `Shopify customer ${o.shopifyCustomerId}` : "Not linked to Shopify"} · created ${created}`;
}

/** Tells two records with the same name apart. */
export function describeRecord(o: OrgRecord): string {
  return `${o.name} · ${o.contactEmail ?? "no contact email"} · ${recordOrigin(o)}`;
}
