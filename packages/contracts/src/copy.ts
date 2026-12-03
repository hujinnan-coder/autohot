// The facts table of a page copy file (site/pages/): "| 版本 | 2026-12-10 |" rows, read by name. The web shows
// the table on the page, and the reader accounts record the 版本 a reader agreed to: both read it here, so the
// version on the page and the version in the record cannot drift apart.

/**
 * The rows of a page copy's facts table by name; the header and the separator row are left out. The
 * facts table is the file's first table: a table quoted further down is page content, whatever it says.
 * A name twice in the table is an error, since either row could be the one meant.
 */
export function copyMeta(md: string): Record<string, string> {
  const meta: Record<string, string> = {};
  let inTable = false;
  for (const line of md.split("\n")) {
    if (!line.startsWith("|")) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const row = /^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$/.exec(line);
    if (!row || row[1] === "项" || /^-+$/.test(row[1]!)) continue;
    if (row[1]! in meta) throw new Error(`the facts table names ${row[1]} twice`);
    meta[row[1]!] = row[2]!;
  }
  return meta;
}
