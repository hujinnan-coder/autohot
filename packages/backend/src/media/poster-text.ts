// The poster and Satori use the same two Noto Sans SC files. ASCII advances in
// 1/1000 em (U+0020…007E), from charToGlyph().advanceWidth in assets/og-fonts.
type Weight = 400 | 700;
const advances = {
  400: [224,323,474,555,555,921,680,278,338,338,467,555,278,347,278,392,555,555,555,555,555,555,555,555,555,555,278,278,555,555,555,474,946,608,657,638,688,589,552,689,728,293,535,646,543,812,723,742,633,742,635,596,599,721,575,878,573,531,603,338,392,338,555,559,606,563,618,510,620,554,325,564,607,275,275,552,284,926,610,606,620,620,388,468,377,607,521,802,498,521,475,338,270,338,555],
  700: [227,370,574,590,590,963,740,325,378,378,507,590,325,370,325,387,590,590,590,590,590,590,590,590,590,590,325,325,590,590,590,514,1007,641,681,656,714,615,585,717,757,330,568,686,578,853,749,770,667,770,682,624,625,748,619,915,627,580,613,378,387,378,590,567,626,591,644,527,644,581,372,597,640,304,306,604,315,964,641,626,644,644,436,495,421,637,576,863,562,574,511,378,296,378,590],
};
const words = new Intl.Segmenter("zh", { granularity: "word" });
const glyphs = new Intl.Segmenter("zh", { granularity: "grapheme" });
const closing = /^[，。！？：；、）”’》】」』％,.!?:;%)\]]/;
const opening = /[（“‘《【「『(\[]$/;

// Keep decimals, ranges, test cycles and units together. Split an oversized
// group only when even an otherwise empty line cannot hold it.
const groups = new RegExp([
  /(?:CLTC|WLTC|WLTP|EPA)\s*(?:纯电)?(?:续航)?\s*\d+(?:\.\d+)?\s*(?:公里|千米|km)/,
  /(?:\d+(?:\.\d+)?\s*(?:万|亿)?(?:元|公里|%|％)?\s*[-–—~～至]\s*)?\d+(?:\.\d+)?\s*(?:(?:万亿|万|亿)?元(?:起售?)?|万辆|万台|万公里|公里|千米|度电|千瓦时|千瓦|牛·?米|马力|辆|台|年|月|日|倍|折|万|亿|%|％|kWh|kW|km|mm|MPa|V|L)/,
  /[A-Za-z0-9]+(?:[+./_-][A-Za-z0-9]+)*(?:\s+(?:Pro|Max|Ultra|Plus|GT|Performance|EV|DM-i)\b)*\+?/,
  /新能源汽?车|指导价|起售价/,
].map(rule => rule.source).join("|"), "gi");

function* units(value: string) {
  let pos = 0;
  for (const match of value.matchAll(groups)) {
    for (const w of words.segment(value.slice(pos, match.index))) yield w.segment;
    yield match[0];
    pos = match.index + match[0].length;
  }
  for (const w of words.segment(value.slice(pos))) yield w.segment;
}

function* tokens(text: string) {
  let part = "", space = "";
  for (const word of units(text.replace(/\s+/g, " ").trim())) {
    if (word === " ") { space = word; continue; }
    if (part && (closing.test(word) || opening.test(part))) part += space + word;
    else {
      if (part) yield part;
      part = space + word;
    }
    space = "";
  }
  if (part) yield part;
}

export function posterLines(value: string, width: number, size: number, maxRows: number, weight: Weight = 400) {
  const limit = Math.floor(width * 1000 / size);
  const measure = (s: string) => {
    let sum = 0;
    for (const ch of s) sum += advances[weight][ch.charCodeAt(0) - 32] ?? 1000;
    return sum;
  };
  const join = (line: string[]) => line.join("").trimStart();
  const rows: string[][] = [[]];
  for (const token of tokens(value)) {
    const parts = measure(token.trimStart()) <= limit ? [token] : Array.from(glyphs.segment(token), p => p.segment);
    for (const part of parts) {
      const row = rows.at(-1)!;
      if (measure(join([...row, part])) <= limit) row.push(part);
      else if (rows.length < maxRows) rows.push([part]);
      else {
        while (row.length && measure(join(row) + "…") > limit) row.pop();
        const result = rows.map(join);
        result[result.length - 1] = join(row).replace(/[，；、：,;:\s]+$/, "") + "…";
        return result;
      }
    }
  }
  // Balance display lines. For prose only move a word off the previous row
  // when the last line would otherwise be stranded.
  for (let i = rows.length - 1; i > 0; i--) {
    const a = rows[i - 1], b = rows[i];
    while (a.length > 1 && (weight === 700 || measure(join(b)) < limit / 4)) {
      const next = join([a.at(-1)!, ...b]);
      if (measure(next) >= measure(join(a)) || closing.test(next)) break;
      b.unshift(a.pop()!);
    }
  }
  return rows.map(join).filter(Boolean);
}

/** Fit a display heading or paragraph to a reserved box. Finish on a whole
 * sentence if possible, without silently dropping the end of a partial claim. */
export function fitPosterText(value: string, width: number, height: number, largest: number, smallest: number, weight: Weight = 400) {
  for (let size = largest; ; size = Math.max(smallest, size - 2)) {
    const leading = Math.round(size * (weight === 700 ? 1.26 : 1.49));
    const rows = posterLines(value, width, size, Math.max(1, Math.floor(height / leading)), weight);
    const cut = rows.at(-1)?.endsWith("…");
    if (cut && size > smallest) continue;
    if (cut && weight === 400) {
      const text = rows.join("\n");
      const end = Math.max(text.lastIndexOf("。"), text.lastIndexOf("！"), text.lastIndexOf("？"));
      if (end > text.length * 0.55) rows.splice(0, rows.length, ...text.slice(0, end + 1).split("\n"));
    }
    return { text: rows.join("\n"), size, leading, height: rows.length * leading };
  }
}
