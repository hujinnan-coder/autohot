/** Respect explicit exclusions and preferences; prefer Brotli when both have equal weight. */
export function responseEncoding(header?: string | null): "br" | "gzip" | null {
  if (!header) return null;
  const quality = new Map<string, number>();
  for (const value of header.toLowerCase().split(",")) {
    const [coding, param] = value.trim().split(/\s*;\s*/);
    const q = param === undefined ? 1 : Number(param.match(/^q=([01](?:\.\d{0,3})?)$/)?.[1]);
    quality.set(coding, q >= 0 && q <= 1 ? q : 0);
  }
  const wildcard = quality.get("*") ?? 0;
  const br = quality.get("br") ?? wildcard;
  const gzip = quality.get("gzip") ?? wildcard;
  if (Math.max(br, gzip) < (quality.get("identity") ?? 0)) return null;
  return br > 0 && br >= gzip ? "br" : gzip > 0 ? "gzip" : null;
}
