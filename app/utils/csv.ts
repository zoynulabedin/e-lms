/**
 * One CSV cell. Quotes it, and neutralises spreadsheet formula injection: a
 * user can name themselves "=HYPERLINK(...)" and Excel would run it on open.
 */
export function csvCell(v: unknown): string {
  let str = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  return `"${str.replace(/"/g, '""')}"`;
}
