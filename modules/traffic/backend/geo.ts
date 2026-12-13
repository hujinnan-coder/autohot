// Where a reader's network is: the offline ip2region database that ships with its npm package (a snapshot of
// lionsoul2014/ip2region, Apache-2.0 OR MIT; IPv4 and IPv6, about 48 MB together). The address is looked up as
// the event is taken in and is not kept: only the country, the province, the city and the carrier are. Until
// the files are read (or when they cannot be, in a build without them) an event has no place, and nothing else
// waits on it.
export interface Place { country: string | null; region: string | null; city: string | null; isp: string | null }

const NONE: Place = { country: null, region: null, city: null, isp: null };
let lookup: ((ip: string) => Place) | null = null;
let loading: Promise<void> | null = null;

// The database says who runs a network in its own words ("联通", "阿里", "Google LLC"); what is counted is the
// carrier or the cloud, the same however it is named. A network named otherwise keeps its own name.
const NETWORKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/教育|cernet|edu/i, "教育网"], [/电信|chinanet|telecom/i, "电信"], [/联通|unicom/i, "联通"], [/移动|cmnet|铁通|tietong/i, "移动"], [/广电|broadcast/i, "广电"],
  [/阿里|alibaba|aliyun/i, "阿里云"], [/腾讯|tencent/i, "腾讯云"], [/百度|baidu/i, "百度云"], [/华为|huawei/i, "华为云"], [/金山|kingsoft|ksyun/i, "金山云"],
  [/京东|\bjd\b/i, "京东云"], [/字节|bytedance|火山|volc|抖/i, "火山引擎"], [/amazon|aws\b/i, "AWS"], [/microsoft|azure/i, "Microsoft"], [/google/i, "Google"],
  [/apple/i, "Apple"], [/cloudflare/i, "Cloudflare"], [/oracle/i, "Oracle"], [/meta|facebook/i, "Meta"], [/fastly|akamai|edgio|limelight|cdn/i, "CDN"],
];
/** The cloud or carrier behind a network's name, as counted. */
export function networkOf(name: string | null | undefined): string | null {
  if (!name || name === "0") return null;
  return NETWORKS.find(([pattern]) => pattern.test(name))?.[1] ?? name.slice(0, 40);
}
/** What the database has for a field, or nothing: it writes "0" where it knows none. */
const known = (value: string | null | undefined): string | null => value && value !== "0" ? value : null;

/** Starts reading the database (once) and resolves when it is ready or has been given up on. */
export function geoReady(): Promise<void> {
  loading ??= (async () => {
    try {
      const { IP2Region } = await import("ip2region/node");
      const query = await IP2Region.open({ families: [4, 6] });
      lookup = (ip: string) => {
        // A lookup is half a microsecond: each address is read on its own, never rounded to its network.
        const found = query.lookup(ip);
        return found ? {
          country: known(found.country?.code), region: known(found.subdivisions?.[0]?.name), city: known(found.city?.name), isp: networkOf(found.isp),
        } : NONE;
      };
    } catch (error) {
      // A build or platform without the reader keeps counting; the back office shows places as unknown.
      console.warn(JSON.stringify({ level: "warn", msg: "traffic: ip2region unavailable, places are not recorded", error: String(error).slice(0, 200) }));
    }
  })();
  return loading;
}

/** An IPv4 address as plain dotted quad, or null for anything else (IPv6, the site's own network, garbage). */
export function publicIPv4(ip: string | null | undefined): string | null {
  let value = (ip ?? "").trim().toLowerCase();
  if (value.startsWith("::ffff:")) value = value.slice(7);
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  if (bytes.some((byte) => byte < 0 || byte > 255)) return null;
  const [a, b] = bytes as [number, number];
  const own = a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  return own ? null : value;
}

/** An IPv6 address as the URL parser writes it (its one shortest form), or null for what is not one. */
function canonical6(value: string): string | null {
  try { return new URL(`http://[${value}]/`).hostname.slice(1, -1); } catch { return null; }
}

/** A public IPv6 address in its shortest form; IPv4-mapped addresses are looked up as IPv4, and the
 *  unspecified, loopback, unique-local, site-local, link-local and multicast ones are not places. */
export function publicIPv6(value: string | null | undefined): string | null {
  const ip = (value ?? "").trim().toLowerCase();
  if (!ip.includes(":")) return null;
  const six = canonical6(ip.replace(/^\[|\]$/g, ""));
  if (!six || six.startsWith("::ffff:") || six === "::" || six === "::1" || /^(f[cd]|fe[89abc]|ff)/.test(six)) return null;
  return six;
}

/** An IPv6 address's eight groups, the "::" filled in. */
function groups(six: string): string[] {
  const [head, tail] = six.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail.split(":");
  return [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
}

/** The IPv4 address in an IPv6 one written `::ffff:a:b`, or null. */
function mapped(six: string): string | null {
  const hex = six.startsWith("::ffff:") ? six.slice(7).split(":") : [];
  if (hex.length !== 2) return null;
  const [high, low] = hex.map((part) => parseInt(part, 16)) as [number, number];
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** The network an address is on, as a reader is counted by it: an IPv4 address itself, an IPv6 one by its first
 *  64 bits (a home's and a phone's addresses change inside them), anything else as it came. */
export function networkAddress(ip: string | null | undefined): string {
  const value = (ip ?? "").trim().toLowerCase();
  if (!value.includes(":")) return value;
  const six = canonical6(value.replace(/^\[|\]$/g, ""));
  if (!six) return value;
  if (!six.startsWith("::ffff:")) return groups(six).slice(0, 4).join(":");
  return six.includes(".") ? six.slice(7) : mapped(six) ?? value;
}

/** Whether a request came from a visitor rather than from the site's own network: an address of the Internet,
 *  IPv4 (publicIPv4) or IPv6 (publicIPv6, IPv4-mapped ones included through their IPv4 form). */
export function isVisitor(ip: string | null | undefined): boolean {
  const value = (ip ?? "").trim().toLowerCase();
  if (!value) return false;
  if (!value.includes(":")) return publicIPv4(value) !== null;
  if (publicIPv6(value)) return true;
  const six = canonical6(value.replace(/^\[|\]$/g, ""));
  if (!six?.startsWith("::ffff:")) return false;
  return publicIPv4(six.includes(".") ? six.slice(7) : mapped(six)) !== null;
}

/** The place of a public IPv4 or IPv6 address; none when the address is unusable or the database is not read. */
export function placeOf(ip: string | null | undefined): Place {
  const address = publicIPv4(ip) ?? publicIPv6(ip);
  if (!address || !lookup) return NONE;
  try {
    return lookup(address);
  } catch {
    return NONE;
  }
}

/** Whether the database is read and places are being recorded. */
export function geoLoaded(): boolean {
  return lookup !== null;
}
