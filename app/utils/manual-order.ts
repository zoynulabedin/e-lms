/**
 * Manual orders: a batch of keys an admin generates under a short name. The
 * number is assigned here ("Demo" -> "Demo-001", then "Demo-002"), so every
 * batch is its own order. They live in the ShopifyOrder table, told apart from
 * real Shopify orders (numeric ids) by this id prefix.
 *
 * Imported by route components, so it must stay free of server-only code.
 */
export const MANUAL_ORDER_PREFIX = "manual:";
export const MANUAL_ORDER_STATUS = "issued";

export function isManualOrderId(orderId: string | null | undefined): boolean {
  return !!orderId?.startsWith(MANUAL_ORDER_PREFIX);
}

/**
 * The short name as it will be shown, or null when it can't be used. Someone
 * who types a finished number ("Demo-001") means the name it was made from.
 */
export function cleanOrderName(raw: unknown): string | null {
  const name = String(raw ?? "").trim().replace(/\s+/g, " ").replace(/[\s_-]+0\d\d$/, "").replace(/[\s_-]+$/, "");
  return /^[a-z0-9][a-z0-9 _-]{0,29}$/i.test(name) ? name : null;
}

/** Shared start of the ids of every order with this short name, in any letter case. */
export function manualOrderIdBase(name: string): string {
  return `${MANUAL_ORDER_PREFIX}${name.toLowerCase()}-`;
}

/**
 * The next order for a short name, given the orders whose ids start with its
 * base. The name stays spelled as it was: "demo" continues Demo-001 as Demo-002.
 */
export function nextManualOrder(
  name: string,
  existing: { orderId: string; orderName: string | null }[],
): { orderId: string; orderName: string } {
  const base = manualOrderIdBase(name);
  let last = 0;
  let spelled = name;
  for (const { orderId, orderName } of existing) {
    // "demo-" also starts "demo-west-001": only a plain number is this name's.
    const suffix = orderId.startsWith(base) ? orderId.slice(base.length) : "";
    if (!/^\d+$/.test(suffix) || Number(suffix) <= last) continue;
    last = Number(suffix);
    spelled = orderName?.slice(0, name.length) ?? name;
  }
  const number = String(last + 1).padStart(3, "0");
  return { orderId: base + number, orderName: `${spelled}-${number}` };
}

/** An order number as people type it: "#1001" finds 1001, "Demo - 001" Demo-001. */
export function typedOrderNumber(q: string): string {
  return q.replace(/^#/, "").replace(/\s*-\s*(\d+)$/, "-$1");
}
