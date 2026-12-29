// Also used before npm install by scripts/init-env.ts. Keep this module dependency-free.
export function firstImportLimit(value: unknown) {
  return Number(value ?? 30);
}

export function firstImportPlan(sources: { kind: string; limit?: unknown }[]) {
  let pending = 0, articles = 0;
  for (const { kind, limit } of sources) {
    if (kind === "mp_account" || kind === "external") continue;
    pending++;
    articles += firstImportLimit(limit);
  }
  return { pending, articles };
}
