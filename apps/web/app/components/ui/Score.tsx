import { ITEM_COPY } from "@aihot/site";

/**
 * The AI score as a small pill, tinted by tier instead of drawn as a bar: strong picks (85+) in a wash of
 * warm red, solid ones (70+) in the accent, the rest as quiet text. The score itself is unchanged.
 */
const TIERS = [
  { min: 85, className: "bg-hot/10 text-hot ring-hot/25" },
  { min: 70, className: "bg-accent-soft text-accent ring-accent/20" },
  { min: 0, className: "text-ink-4 ring-line-soft" },
];

/** The score readers see: none when the site keeps scores from them. */
export function shownScore(score: number | null): number | null {
  return ITEM_COPY.showScore ? score : null;
}

/** "AI 评分 · 88" on desktop cards; `compactOnPhone` keeps only the number (phones). */
export function ScoreLabel({ score, compactOnPhone = false }: { score: number | null; compactOnPhone?: boolean }) {
  const shown = shownScore(score);
  if (shown === null) return null;
  const value = Math.round(shown);
  const tier = TIERS.find((t) => value >= t.min)!;
  return (
    <span
      title={`AI 评分 ${value}/100`}
      aria-label={`AI 评分 ${value} 分`}
      className={`score-label ${tier.className}`}
    >
      <span className={compactOnPhone ? "score-caption max-lg:hidden" : "score-caption"}>AI 评分</span>
      <span className={compactOnPhone ? "score-divider max-lg:hidden" : "score-divider"} aria-hidden="true" />
      <span className="mono score-value">{value}</span>
    </span>
  );
}
