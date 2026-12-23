/**
 * Records not linked to Shopify that share their name with another record:
 * probably the same organization, waiting to be merged.
 */
export function unmatchedRecords<T extends { name: string; shopifyCustomerId: string | null }>(records: T[]): T[] {
  const key = (record: T) => record.name.trim().toLowerCase();
  const sameName = new Map<string, number>();
  for (const record of records) sameName.set(key(record), (sameName.get(key(record)) ?? 0) + 1);
  return records.filter((record) => !record.shopifyCustomerId && sameName.get(key(record))! > 1);
}

/** Tells two records with the same name apart. */
export function describeRecord(o: { name: string; shopifyCustomerId: string | null; contactEmail: string | null }): string {
  return `${o.name} · ${o.shopifyCustomerId ? "Shopify" : "not linked to Shopify"} · ${o.contactEmail ?? "no contact"}`;
}
