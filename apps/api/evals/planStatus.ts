type Plan = { title?: string; completed: boolean };

const titleStatusGap = /^[\p{Zs}:：,，、]{0,2}$/u;
const titleListJoiner = /^\s*(?:和|与|及|以及|或|、|,|，)\s*$/u;

// 识别明确的状态；把否定、部分进度与它们后面的百分数作为一个短语处理。
const statusPhrase =
  /(?<negative>(?:尚未|仍未|还未|未能|未|没有|还没)(?:全部|完全|全数)?(?:完成|达到|达))(?:\s*\d+(?:\.\d+)?\s*[%％])?|(?<positive>已经完成了?|已完成了?|完成了|全部完成|均已完成)(?:\s*(?:(?<portion>\d+(?:\.\d+)?)\s*[%％]|(?<partial>部分|一部分|一半|[\d一二三四五六七八九十]+[成项步])))?|(?<percent>\d+(?:\.\d+)?)\s*[%％]/u;

function meansFinished(match: RegExpMatchArray) {
  const { negative, partial, portion, percent, positive } = match.groups ?? {};
  if (negative || partial) return false;
  if (portion !== undefined || percent !== undefined)
    return Number(portion ?? percent) === 100;
  return Boolean(positive);
}

// 仅用于评测。多计划叙述无法逐项归属时留给人工核对。
export function conflictsWithPlanStatus(
  narrative: string,
  citations: string[],
  plans: ReadonlyMap<string, Plan>,
) {
  const cited = new Set(citations.filter((id) => plans.has(id)));
  if (![...cited].some((id) => plans.get(id)?.completed === false))
    return false;
  const byTitle = new Map<string, string[]>();
  for (const id of cited) {
    const title = plans.get(id)?.title;
    if (title) byTitle.set(title, [...(byTitle.get(title) ?? []), id]);
  }
  const titles = [...byTitle.keys()]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!titles.length) return false;
  const names = new RegExp(titles.join('|'), 'gu');
  return narrative.split(/[。！？!?；;\n]/u).some((sentence) => {
    const mentions = [...sentence.matchAll(names)];
    for (const [index, mention] of mentions.entries()) {
      const ids = byTitle.get(mention[0]);
      if (ids?.length !== 1) continue;
      // 不同计划并列后共用状态词时，无法单独归给最后一个计划。
      const previous = mentions[index - 1];
      if (previous && previous[0] !== mention[0]) {
        const between = sentence.slice(
          previous.index + previous[0].length,
          mention.index,
        );
        if (titleListJoiner.test(between)) continue;
      }
      const id = ids[0];
      const after = sentence.slice(
        mention.index + mention[0].length,
        mentions[index + 1]?.index,
      );
      const state = statusPhrase.exec(after);
      if (!state || !titleStatusGap.test(after.slice(0, state.index))) continue;
      if (id && plans.get(id)?.completed === false && meansFinished(state))
        return true;
    }
    return false;
  });
}
