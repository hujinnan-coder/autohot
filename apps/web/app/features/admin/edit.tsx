import { useState } from "react";
import { Button } from "./ui";

// Revalidation can follow a different action (e.g. pausing a source) while the form is dirty.
// Adopt untouched server fields, keep edits, and ask only when both sides changed the same field.
export function useEditDraft<Row, T extends object>(row: Row, fields: (row: Row) => T, labels: Record<keyof T, string>) {
  const [base, setBase] = useState(row);
  const [draft, setDraft] = useState(() => fields(row));
  const [conflicts, setConflicts] = useState<(keyof T)[]>([]);
  const latest = fields(row);
  if (base !== row) {
    const old = fields(base);
    const next = { ...draft };
    const clashes: (keyof T)[] = [];
    for (const k of Object.keys(old) as (keyof T)[]) {
      const saved = JSON.stringify(latest[k]);
      const prior = JSON.stringify(old[k]);
      const mine = JSON.stringify(draft[k]);
      if (mine === prior || mine === saved) next[k] = latest[k];
      else if (saved !== prior || conflicts.includes(k)) clashes.push(k);
    }
    setBase(row);
    setDraft(next);
    setConflicts(clashes);
  }
  function resolve(k: keyof T, accept: boolean) {
    if (accept) setDraft({ ...draft, [k]: latest[k] });
    setConflicts(conflicts.filter(key => key !== k));
  }
  const display = (v: unknown) => typeof v === "boolean" ? (v ? "开" : "关") : String(v ?? "") || "空";
  const differences = conflicts.length ? (
    <div role="alert" className="my-3 space-y-3 rounded-card bg-amber/10 p-3 text-[13px] text-ink">
      <p>其他人也改了以下内容。你的草稿还在，请选择要保留的版本。</p>
      {conflicts.map(k => (
        <div key={String(k)}>
          <strong>{labels[k]}</strong>
          <div className="mt-1 grid gap-2 sm:grid-cols-2">
            {[false, true].map(accept => (
              <div key={String(accept)} className="min-w-0">
                <pre className="mb-1 max-h-44 overflow-y-auto whitespace-pre-wrap break-all rounded-control bg-surface p-2">{display(accept ? latest[k] : draft[k])}</pre>
                <Button onClick={() => resolve(k, accept)}>{accept ? "采用新值" : "保留我的"}</Button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  ) : null;
  return { draft, setDraft, differences, reset: () => { setDraft(latest); setConflicts([]); } };
}
