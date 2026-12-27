// The back office's charts, drawn as SVG in the page's own colours: a bar for each count and, on the daily
// one, a line for the readers behind it. A bar says its own number on hover, and on a phone, where nothing
// hovers, where it is touched; an empty range draws its axis.
import { useState } from "react";
import { pct } from "@aihot/web/features/admin/format";

export interface Bar {
  label: string;
  value: number;
  /** The readers behind the count, drawn as a line over the bars. */
  readers?: number;
  hint: string;
}

export function Bars({ bars, name }: { bars: Bar[]; name: string }) {
  const W = 720, H = 168, TOP = 8, BOTTOM = 28, SIDE = 6;
  // The bar last pointed at or touched, said in words under the chart.
  const [selected, setSelected] = useState<string | null>(null);
  const said = bars.find((bar) => bar.label === selected)?.hint;
  const most = Math.max(1, ...bars.map((b) => Math.max(b.value, b.readers ?? 0)));
  const step = (W - SIDE * 2) / Math.max(1, bars.length);
  const width = Math.max(1, Math.min(step * 0.64, 26));
  const x = (i: number) => SIDE + step * i + step / 2;
  const y = (value: number) => TOP + (H - TOP - BOTTOM) * (1 - value / most);
  const every = Math.max(1, Math.ceil(bars.length / 10));
  const read = bars.some((b) => b.readers);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={name}>
        <line x1={SIDE} x2={W - SIDE} y1={y(0)} y2={y(0)} className="stroke-line" />
        {read && (
          <path
            d={bars.map((b, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(b.readers ?? 0).toFixed(1)}`).join(" ")}
            fill="none" className="stroke-ink" strokeOpacity={0.5} strokeWidth={1.5} strokeLinejoin="round"
          />
        )}
        {bars.map((b, i) => (
          <rect key={i} x={x(i) - width / 2} y={y(b.value)} width={width} height={Math.max(0, y(0) - y(b.value))} rx={2} className={`transition-colors ${selected === b.label ? "fill-accent" : "fill-accent/75"}`}>
            <title>{b.hint}</title>
          </rect>
        ))}
        {/* A column the full height of the chart behind each bar: a bar too short to touch still answers. */}
        {bars.map((b, i) => (
          <rect key={`h${i}`} x={x(i) - step / 2} y={TOP} width={step} height={H - TOP - BOTTOM} fill="transparent" onPointerEnter={() => setSelected(b.label)} onPointerDown={() => setSelected(b.label)} />
        ))}
        {bars.map((b, i) => ((i % every === 0 || i === bars.length - 1) && (
          // On a phone the letters are twice as large and every other one is left out: six fit where eleven do not.
          <text key={`t${i}`} x={x(i)} y={H - 6} textAnchor="middle" fontSize={11} className={`${Math.round(i / every) % 2 ? "hidden sm:inline" : ""} fill-ink-4 text-[22px] sm:text-[11px]`}>{b.label}</text>
        )))}
      </svg>
      <div className="min-h-5 text-[12.5px] text-ink-3">{said ?? "指到或点一根柱子看数值"}</div>
      <details className="text-[13px] text-ink-2">
        <summary className="cursor-pointer py-1">{name} · 查看数值</summary>
        <ol>{bars.map((bar, i) => <li key={i}>{bar.hint}</li>)}</ol>
      </details>
    </div>
  );
}

/** A change against the range before it, coloured by whether it is good; nothing when there was nothing before. */
export function Delta({ current, previous, lowerIsBetter = false }: { current: number; previous: number; lowerIsBetter?: boolean }) {
  if (!previous) return <span className="text-ink-4">上一周期没有数据</span>;
  const change = (current - previous) / previous;
  const good = lowerIsBetter ? change <= 0 : change >= 0;
  return (
    <span className={change === 0 ? "text-ink-4" : good ? "text-ok" : "text-hot"}>
      较上一周期 {change > 0 ? "+" : ""}{pct(change)}
    </span>
  );
}
