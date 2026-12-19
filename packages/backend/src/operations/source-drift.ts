// Daily read-only comparison and quality counters. The scheduler stores only the resulting report.
import { readFileSync } from "node:fs";
import path from "node:path";
import { ALERTS } from "@aihot/site";
import { REPO_ROOT } from "../config.ts";
import { FUTURE_TOLERANCE_MS } from "../content/materials.ts";
import { sql } from "../db.ts";
import { sourceDriftOf, type DriftSide } from "../sources/drift.ts";

export async function checkSourceDrift() {
  const database = await sql<DriftSide[]>`
    SELECT s.id, s.name, s.kind, s.tier, s.enabled, s.config, s.tags, s.participation_mode, s.site_fulltext, s.syndicate_fulltext,
      jsonb_strip_nulls(jsonb_build_object('tier', tier_edit.previous)) ||
        CASE WHEN edit.after->'config' = s.config AND coalesce(edit.after->>'kind', s.kind) = s.kind
          THEN jsonb_build_object('config', edit.before->'config', 'kind', edit.before->'kind')
          ELSE '{}'::jsonb END AS "adminBefore"
    FROM sources s LEFT JOIN LATERAL (
      SELECT before, after FROM audit_log
      WHERE subject = 'source:' || s.id AND action = 'source.update' AND after ? 'config'
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) edit ON true
    LEFT JOIN LATERAL (
      SELECT CASE WHEN after->>'tier' = s.tier THEN before->>'tier' END AS previous FROM audit_log
      WHERE subject = 'source:' || s.id AND action = 'source.update' AND after ? 'tier'
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) tier_edit ON true`;
  const { sources } = JSON.parse(readFileSync(path.join(REPO_ROOT, "industry/sources.json"), "utf8")) as { sources: DriftSide[] };
  const drift = sourceDriftOf(database, sources.map(entry => ({
    tags: [], tier: "T2", participation_mode: "editorial", site_fulltext: false, syndicate_fulltext: false,
    ...entry, enabled: entry.enabled !== false,
  })));
  return { ...drift, quality: await sourceQuality() };
}

/** 避免读入正文、地址、错误原文和配置。无样本时完整率留空。 */
export async function sourceQuality() {
  return sql`
    SELECT s.id, s.last_ok_at, r.status, r.duration_ms, q.*
    FROM sources s
    LEFT JOIN LATERAL (
      SELECT status, round(extract(epoch FROM finished_at - started_at) * 1000) AS duration_ms
      FROM fetch_runs WHERE source_id = s.id AND finished_at IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1
    ) r ON true
    CROSS JOIN LATERAL (
      SELECT count(*) AS received_24h,
        count(*) FILTER (WHERE published_at IS NOT NULL AND
          (nullif(btrim(body_text),'') IS NOT NULL OR nullif(btrim(excerpt),'') IS NOT NULL)) AS usable_24h,
        round(count(*) FILTER (WHERE body_status = 'ok' AND nullif(btrim(body_text),'') IS NOT NULL)::numeric
          / nullif(count(*) FILTER (WHERE body_status <> 'none'), 0), 4) AS body_ratio,
        count(*) FILTER (WHERE published_at IS NULL) AS undated_24h,
        count(*) FILTER (WHERE published_at_claim > discovered_at + ${FUTURE_TOLERANCE_MS/1000} * interval '1 second') AS future_24h
      FROM articles WHERE source_id = s.id AND discovered_at >= now() - interval '24 hours' AND discovered_at <= now()
    ) q
    WHERE s.enabled AND (s.tier = 'T1' OR s.id = ANY(${ALERTS.watchSources}::text[]))
    ORDER BY s.id`;
}
