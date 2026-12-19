// A choropleth of where the range's readers are: one shape per province, the more readers the deeper the fill.
// The shapes are a trimmed snapshot of China's provinces (DataV.GeoAtlas, simplified here to 80 KB), drawn with a
// plain equirectangular projection; the numbers are the same ones the provinces board ranks.
import provinces from "./china-provinces.json";
import type { TrafficRow } from "../types.ts";

type Ring = number[][];
type Shape = { name: string; geometry: { type: string; coordinates: unknown } };

const CHINA = (provinces as { features: Shape[] }).features;

/** The outer ring of a polygon or of each polygon of a multipolygon. */
function* outers(geometry: Shape["geometry"]): Iterable<Ring> {
  if (geometry.type === "Polygon") yield (geometry.coordinates as Ring[])[0];
  else if (geometry.type === "MultiPolygon") for (const poly of geometry.coordinates as Ring[][]) yield poly[0];
}

const bounds = (() => {
  let minLng = 180, maxLng = -180, minLat = 90, maxLat = -90;
  for (const shape of CHINA) for (const ring of outers(shape.geometry)) for (const [lng, lat] of ring) {
    minLng = Math.min(minLng, lng); maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
  }
  return { minLng, maxLng, minLat, maxLat };
})();

const WIDTH = 600;
const KX = WIDTH / (bounds.maxLng - bounds.minLng);
// Latitudes run shorter than longitudes; squeeze by the middle latitude's cosine so the land keeps its shape.
const KY = KX * Math.cos((((bounds.minLat + bounds.maxLat) / 2) * Math.PI) / 180);
const HEIGHT = Math.round((bounds.maxLat - bounds.minLat) * KY);
const px = (lng: number) => Math.round((lng - bounds.minLng) * KX * 10) / 10;
const py = (lat: number) => Math.round((bounds.maxLat - lat) * KY * 10) / 10;

/** One SVG path per shape, its outer ring joined (computed once: the shapes never change). */
const paths = new Map<string, string>(
  CHINA.map((shape) => {
    let d = "";
    for (const ring of outers(shape.geometry)) {
      ring.forEach(([lng, lat], i) => { d += `${i ? "L" : "M"}${px(lng)} ${py(lat)}`; });
      d += "Z";
    }
    return [shape.name, d];
  }),
);

/** A place label as it matches a province, whatever suffix the database wrote ("广西壮族自治区" → "广西"). */
const short = (name: string) => name.replace(/(维吾尔|壮族|回)?自治区$|特别行政区$|[省市]$/, "");

/** The map: readers per province, the deeper the fill the more of them. Hover numbers are the provinces board's. */
export function ChinaMap({ rows }: { rows: readonly TrafficRow[] }) {
  const uvOf = new Map<string, number>();
  for (const r of rows) {
    const key = short(r.label);
    uvOf.set(key, (uvOf.get(key) ?? 0) + r.uv);
  }
  const provinces = new Set([...paths.keys()].map(short));
  const most = Math.max(1, ...[...provinces].map(p => uvOf.get(p) ?? 0));
  const onMap = rows.reduce((n, r) => n + (provinces.has(short(r.label)) ? r.uv : 0), 0);
  return (
    <div>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="h-auto w-full" role="img" aria-label="读者所在省份的分布地图">
        {[...paths].map(([name, d]) => {
          const uv = uvOf.get(short(name));
          return (
            <path key={name} d={d} aria-label={`${name} ${uv ?? 0} 位读者`} className={uv ? "fill-accent" : "fill-ink"}
              strokeLinejoin="round"
              style={uv ? { fillOpacity: 0.12 + 0.73 * Math.sqrt(uv / most) } : { fillOpacity: 0.06 }} />
          );
        })}
      </svg>
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-4">
        颜色越深读者越多，图上共 {onMap} 位。境外的与查不到省份的读者不在图上，数字见旁边与下面的榜单。
      </p>
      <details className="text-[13px] text-ink-2">
        <summary className="cursor-pointer py-1">查看全部地区读者数</summary>
        <ul>{rows.map(r => <li key={r.key}>{r.label} · {r.uv} 位</li>)}</ul>
      </details>
    </div>
  );
}
