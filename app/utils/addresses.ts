/**
 * The email addresses in a typed or pasted list, in lower case and each once.
 * They are separated by commas, semicolons, spaces or lines, with or without
 * what is copied along: names from a mail program ("Doe, Jane"
 * <jane@school.org>) or a spreadsheet row, bullets, quotes, mailto:. Any other
 * word is a slip and stays in the list, for the caller to refuse.
 */
export function readAddresses(raw: unknown): string[] {
  const lines = clean(String(raw ?? "")).split("\n");
  const words = lines.flatMap((line) => {
    if (line.includes("\t")) return wordsOf(line).filter(isAddress);
    const parts = line.split(/[<>]/); // outside, inside, outside, ...
    return parts.flatMap((part, i) => {
      // Between the last ";" and a "<" is a name.
      const name = i % 2 === 0 && i < parts.length - 1 ? part.lastIndexOf(";") + 1 : part.length;
      return [...wordsOf(part.slice(0, name)), ...wordsOf(part.slice(name)).filter(isAddress)];
    });
  });
  return [...new Set(words)];
}

/**
 * The addresses already entered together with those of an uploaded list, which
 * has one learner per row, with or without other columns and a header row.
 * `rows` are the numbers of the rows without any address, to look at again.
 */
export function addFromFile(entered: string, text: string): { emails: string[]; added: number; rows: number[] } | null {
  if (text.includes("\0")) return null; // an Excel workbook or another file that is not plain text
  const before = readAddresses(entered);
  const rows: number[] = [];
  const found = clean(text).split(/\r\n?|\n/).flatMap((row, i) => {
    const words = wordsOf(row).filter(isAddress);
    const complete = words.filter((word) => word.includes("@"));
    // The first row without an address is the header.
    if (!words.length && i > 0 && /[\p{L}\p{N}]/u.test(row)) rows.push(i + 1);
    return complete.length ? complete : words;
  });
  const emails = [...new Set([...before, ...found])];
  return { emails, added: emails.length - before.length, rows };
}

/** In lower case, without the invisible characters that are copied along. */
const clean = (text: string) => text.toLowerCase().replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "");

/** Not a name. Also true for an address whose "@" was forgotten: that must not go unnoticed. */
const isAddress = (word: string) => /@|\.\p{L}{2,}$/u.test(word);

/** The words of a text without the quotes, brackets, bullets, numbers or full stops around them. */
function wordsOf(text: string): string[] {
  return text.split(/[\s,;]+/).map((word) => {
    let start = 0;
    let end = word.length;
    while (start < end && !/[\p{L}\p{N}@_+]/u.test(word[start])) start++;
    while (end > start && !/[\p{L}\p{N}@]/u.test(word[end - 1])) end--;
    return word.slice(start, end).replace(/^mailto:/, "");
  }).filter((word) => /\p{L}/u.test(word));
}
