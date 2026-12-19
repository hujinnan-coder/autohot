/** Keep only routing data. A feedback draft may outlive search analytics. */
export function feedbackPage(raw: string | null | undefined): string | null {
  const value = raw?.trim().slice(0, 500);
  if (!value || /^\/[\\/]/.test(value)) return null;
  const relative = value.startsWith("/");
  if (!relative && !/^https?:\/\//i.test(value)) return null;
  const url = URL.parse(value, "https://feedback.invalid");
  if (!url || (relative && url.origin !== "https://feedback.invalid")) return null;
  const route = url.pathname;
  if (/^\/[\\/]/.test(route)) return null;
  const suffix = route === "/leaderboard" && url.searchParams.get("from") === "feedback" ? "?from=feedback" : "";
  return (relative ? "" : url.origin) + route + suffix;
}
