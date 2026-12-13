// Which connections the web server takes as a proxy in front of it. A proxy names the visitor in
// X-Forwarded-For; a visitor that reaches the web server itself and is believed could name any address and
// slip past the api's per-visitor limits (sign-in attempts, feedback). So the header is read for a connection
// from an address in TRUSTED_PROXIES only: addresses or CIDR blocks, and left unset this machine's own
// loopback, where a reverse proxy on the host connects from (docs/deploy.md,「Web 端口谁能连」).
import { isIP } from "node:net";

export interface Range {
  family: 4 | 6;
  /** The first address of the block. */
  base: bigint;
  /** How many addresses the block holds. */
  size: bigint;
}

/**
 * An address in one form. A proxy may add the sender's port to the address it names (192.0.2.1:5678,
 * [2001:db8::1]:5678): the port is not part of the address. IPv4-mapped IPv6 (`::ffff:192.0.2.1`, how a
 * server listening on `::` reports an IPv4 peer) is that IPv4 address, a zone (`%eth0`) is dropped, and
 * letters are lower-cased. Null when the text is not an address.
 */
export function normalizeAddress(text: string): string | null {
  const zone = text.indexOf("%");
  const bare = (zone < 0 ? text : text.slice(0, zone)).toLowerCase();
  const withPort = /^\[([0-9a-f:.]+)\](?::\d{1,5})?$/.exec(bare) ?? /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/.exec(bare);
  const address = withPort ? withPort[1]! : bare;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  const plain = mapped ? mapped[1]! : address;
  return isIP(plain) ? plain : null;
}

/** The address as a number: 32 bits for IPv4, 128 for IPv6. The two never match each other. */
function addressBits(text: string): { family: 4 | 6; value: bigint } | null {
  const address = normalizeAddress(text);
  if (address === null) return null;
  if (isIP(address) === 4) {
    return { family: 4, value: address.split(".").reduce((value, octet) => (value << 8n) | BigInt(octet), 0n) };
  }
  if (isIP(address) !== 6) return null;
  const [left = "", right = "", extra] = address.split("::");
  if (extra !== undefined) return null;
  const groups = (side: string): number[] => {
    if (!side) return [];
    const parts = side.split(":");
    const last = parts.pop()!;
    // The last group may be an IPv4 address (2001:db8::192.0.2.1): two groups.
    if (last.includes(".")) {
      const [a = 0, b = 0, c = 0, d = 0] = last.split(".").map(Number);
      return [...parts.map((part) => Number.parseInt(part, 16)), (a << 8) | b, (c << 8) | d];
    }
    return [...parts.map((part) => Number.parseInt(part, 16)), Number.parseInt(last, 16)];
  };
  const head = groups(left);
  const tail = groups(right);
  const zeros = Array<number>(8 - head.length - tail.length).fill(0);
  return { family: 6, value: [...head, ...zeros, ...tail].reduce((value, group) => (value << 16n) | BigInt(group), 0n) };
}

/** One entry of TRUSTED_PROXIES: an address, or a block in CIDR notation. Anything else, and a /0 block, give null. */
export function parseRange(entry: string): Range | null {
  const [text = "", prefix, extra] = entry.split("/");
  const bits = addressBits(text);
  if (!bits || extra !== undefined) return null;
  const width = bits.family === 4 ? 32 : 128;
  const length = prefix === undefined ? width : /^\d{1,3}$/.test(prefix) ? Number(prefix) : 0;
  // A /0 block is every address there is: it would believe anyone, so it counts as unreadable. So does a
  // length the family does not have.
  if (length < 1 || length > width) return null;
  const host = BigInt(width - length);
  return { family: bits.family, base: (bits.value >> host) << host, size: 1n << host };
}

const LOOPBACK: readonly Range[] = [
  { family: 4, base: 127n << 24n, size: 1n << 24n }, // 127.0.0.0/8
  { family: 6, base: 1n, size: 1n }, // ::1
];

/**
 * The proxies TRUSTED_PROXIES names, comma- or space-separated. Left empty: this machine's own loopback.
 * Throws on an entry that is not an address or a block: the server does not start with a list it cannot read.
 */
export function parseTrustedProxies(text: string | undefined): readonly Range[] {
  const entries = (text ?? "").split(/[\s,]+/).filter(Boolean);
  if (!entries.length) return LOOPBACK;
  return entries.map((entry) => {
    const range = parseRange(entry);
    if (!range) throw new Error(`TRUSTED_PROXIES names "${entry}", which is not an IP address or CIDR block (a /0 block is refused: it names every address)`);
    return range;
  });
}

/** Whether `address` lies in one of the blocks, in either form an address may come in (normalizeAddress). */
export function isTrustedProxy(ranges: readonly Range[], address: string | null): boolean {
  if (address === null) return false;
  const bits = addressBits(address);
  if (!bits) return false;
  return ranges.some((range) => range.family === bits.family && bits.value >= range.base && bits.value < range.base + range.size);
}
