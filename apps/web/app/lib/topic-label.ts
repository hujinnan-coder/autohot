import type { TopicLink } from "@aihot/contracts/site";

export function topicLabel(topic: TopicLink | undefined, label?: string) {
  if (!topic?.memberBrands?.length) return { "aria-label": label };
  const note = `（含旗下品牌：${topic.memberBrands.map((brand) => brand.name).join("、")}）`;
  return { title: topic.name + note, "aria-label": (label ?? topic.name) + note };
}
