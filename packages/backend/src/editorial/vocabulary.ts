// Tag normalization and company identity over the industry pack's vocabulary (industry/taxonomy.ts),
// which the topics (industry/topics.json) are built on.
import { CATEGORIES, CATEGORY_TAGS, ENTITIES, ENTITY_TAGS, RELEASE, TAG_SYNONYMS, TOPIC_TAGS } from "@aihot/industry/taxonomy";

export { CATEGORY_TAGS, ENTITIES, ENTITY_TAGS, ITEM_TYPES, TOPIC_TAGS } from "@aihot/industry/taxonomy";

const ALLOWED_TAGS = new Set<string>([...CATEGORY_TAGS, ...TOPIC_TAGS, ...ENTITY_TAGS]);

/**
 * Known tags only, synonyms mapped, duplicates dropped, at most six; the category tag goes first, and a
 * list without one gets the pack's last category tag (其他).
 */
export function normalizeTags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,，]/g) : [];
  const tags: string[] = [];
  for (const x of raw) {
    const t = String(x ?? "").trim().replace(/^#/, "");
    const tag = TAG_SYNONYMS[t] ?? TAG_SYNONYMS[t.toLowerCase()] ?? t;
    if (tag && ALLOWED_TAGS.has(tag) && !tags.includes(tag)) tags.push(tag);
  }
  const isCategory = (t: string) => (CATEGORY_TAGS as readonly string[]).includes(t);
  const categoryIndex = tags.findIndex(isCategory);
  const category = categoryIndex >= 0 ? tags[categoryIndex]! : CATEGORY_TAGS[CATEGORY_TAGS.length - 1]!;
  return [category, ...tags.filter((t) => t !== category)].slice(0, 6);
}

/** The category boundaries the structure step reads, one line per category. */
export const CATEGORY_GUIDE = CATEGORIES.map((c) => `- ${c.key}（${c.label}）：${c.guide}`).join("\n");

/** The industry's headline launch (RELEASE): narrower than its category, which also holds prices and benchmarks. */
export const isRelease = (category: string | null, tags: readonly string[]) => RELEASE !== null && category === RELEASE.category && tags.includes(RELEASE.tag);

/** Every name the vocabulary knows a company by. */
export const entityNames = (e: (typeof ENTITIES)[string]) => [e.name, ...e.aliases, ...(e.orgNames ?? []), ...(e.otherNames ?? [])];

const key = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");

/** The entities each normalized name or id stands for. Built once: a timeline read asks for hundreds of rows. */
const ENTITIES_BY_KEY = new Map<string, Set<string>>();
for (const [id, entity] of Object.entries(ENTITIES)) {
  for (const alias of [id, ...entityNames(entity)]) {
    const normalized = key(alias);
    const ids = ENTITIES_BY_KEY.get(normalized) ?? new Set<string>();
    ids.add(id);
    ENTITIES_BY_KEY.set(normalized, ids);
  }
}

/** Exact entity/alias only: mentions embedded in a sentence are not ownership. A name of two entities is neither. */
export function entityIdentity(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const ids = ENTITIES_BY_KEY.get(key(value));
  return ids?.size === 1 ? ids.values().next().value! : null;
}

/**
 * 清单成员的跨主体判定：事件主体可解析、源名不含其任何别名、config 的归属实体也不指向它时，该源不算
 * 这次发生的当事人（12-05 余岳峰案：神龙汽车高管转述特斯拉 FSD 推送，不得借当事人轨持卡，压过更早的
 * 媒体稿）。主体不可解析（奕境、启境这类词典外品牌）或源名/owner 任一匹配 → false，维持当事人
 * （12-04 赵长江案：当事人监控清单即站长认定的当事人表态；纯人名源靠 config.owner_entity_id 归属）。
 */
export function subjectMismatch(row: { fact_subject?: string | null; source_name?: string | null; owner_entity_id?: string | null }): boolean {
  const subjectId = entityIdentity(row.fact_subject ?? null);
  if (!subjectId) return false;
  const sourceName = row.source_name ?? "";
  const entity = ENTITIES[subjectId];
  if (sourceName && entity && entityNames(entity).some((alias) => sourceName.includes(alias))) return false;
  return entityIdentity(row.owner_entity_id ?? null) !== subjectId;
}
