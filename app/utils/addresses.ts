/**
 * The email addresses in a typed or pasted list, in lower case and each once.
 * They are separated by commas, semicolons, spaces or lines, with or without
 * what is copied along: names from a mail program ("Doe, Jane"
 * <jane@school.org>) or a spreadsheet row, bullets, quotes, mailto:. Any other
 * word is a slip and stays in the list, for the caller to refuse.
 */
export function readAddresses(raw: unknown): string[] {
  const lines = String(raw ?? "")
    .toLowerCase()
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060]/g, "") // invisible, copied along
    .split("\n");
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
