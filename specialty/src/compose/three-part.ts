import type { LoadedConfig } from "../lib/config.ts";
import type { EditionItem } from "../lib/types.ts";

// 先对全部合格事件归并，再按栏目分配一次。新登记和前沿线索用快讯呈现。
export function threePartSections(items: EditionItem[], config: LoadedConfig) {
  const limits = config.threePart!;
  const major = config.selection.report.globalEvents;
  const general: EditionItem[] = [], specialty: EditionItem[] = [], flash: EditionItem[] = [];
  for (const item of items) {
    if (item.eventType === "trial_start" || item.placement === "frontier") flash.push(item);
    else if (item.placement === "global") general.push(item);
    else specialty.push(item);
  }
  const priority = (item: EditionItem) => Number(major.includes(item.eventType ?? ""));
  general.sort((a, b) => priority(b) - priority(a));
  flash.push(...general.splice(limits.general), ...specialty.splice(limits.specialty));
  flash.sort((a, b) => b.score - a.score);
  return [
    { id: "general", name: "综合动态", itemIds: general.map(i => i.itemId) },
    { id: "specialty", name: "专科信息", itemIds: specialty.map(i => i.itemId) },
    { id: "flash", name: "快讯", itemIds: flash.slice(0, limits.flash).map(i => i.itemId) }
  ];
}
