import type { ProgressGroup } from './schema.js';
import { hiddenScopeTitle } from './signals.js';

const splitThreshold = { daily: 3, weekly: 6 };
export const maxScopeGroups = 5;

export function scopeGroupHints(
  records: { scopeId: string | null }[],
  kind: keyof typeof splitThreshold,
) {
  const counts = new Map<string, number>();
  for (const { scopeId } of records)
    if (scopeId) counts.set(scopeId, (counts.get(scopeId) ?? 0) + 1);
  return [...counts].map(([scopeId, recordCount]) => ({
    scopeId,
    recordCount,
    needsSplit: recordCount > splitThreshold[kind],
  }));
}

type Group = ProgressGroup & {
  themeWithoutScopeName?: boolean;
};

export function progressTheme(title: string, scopeName: string | undefined) {
  const trimmed = title.trim();
  const prefix = `${scopeName} · `;
  const theme =
    scopeName && trimmed.startsWith(prefix)
      ? trimmed.slice(prefix.length).trim()
      : trimmed;
  return !theme || theme === scopeName ? '其他' : theme;
}

function scopedTitle(scopeName: string | undefined, theme: string) {
  return scopeName ? `${scopeName} · ${theme}` : theme;
}

export function groupProgress(
  proposed: ProgressGroup[],
  records: { id: string; scopeId: string | null }[],
  splitScopes: Set<string>,
  groupScopes: ReadonlyMap<string, readonly string[]>,
  names: ReadonlyMap<string, string>,
  issueIds: Set<string>,
) {
  const cited = new Set<string>();
  const groups = new Map<string, Group>();
  const byScope = new Map<string, Group[]>();
  const other = new Map<string | null, Set<string>>();
  let droppedGroups = 0;

  function addOther(scopeId: string | null, ids: string[]) {
    const refs = other.get(scopeId) ?? new Set<string>();
    for (const id of ids) refs.add(id);
    other.set(scopeId, refs);
  }

  for (const group of proposed) {
    const citations = [...new Set(group.citations)];
    if (!citations.length) {
      droppedGroups++;
      continue;
    }
    for (const id of citations) cited.add(id);
    // 归属取自模型撰写这组文字时所引的全部来源。
    const scopes = new Set(
      citations.flatMap((id) => groupScopes.get(id) ?? []),
    );
    const issueOnly = citations.every((id) => issueIds.has(id));
    const crossProject = scopes.size > 1;
    const scopeId =
      !issueOnly && scopes.size === 1 ? ([...scopes][0] ?? null) : null;
    const scopeName = scopeId ? names.get(scopeId) : undefined;
    const split = scopeId !== null && splitScopes.has(scopeId);
    let title = group.title;
    if (crossProject) title = '跨项目';
    else if (issueOnly) title = '问题处理';
    else if (split) {
      const theme = progressTheme(title, scopeName);
      if (theme === '其他') {
        addOther(scopeId, citations);
        continue;
      }
      title = scopedTitle(scopeName, theme);
    } else if (scopeId) title = scopeName ?? hiddenScopeTitle;
    const key =
      crossProject || issueOnly
        ? `separate:${groups.size}`
        : JSON.stringify([scopeId, title]);
    const previous = groups.get(key);
    if (previous) {
      previous.text += `；${group.text}`;
      previous.citations = [...new Set([...previous.citations, ...citations])];
    } else {
      const entry: Group = {
        scopeId,
        title,
        text: group.text,
        citations,
        ...(split && !scopeName && { themeWithoutScopeName: true }),
      };
      groups.set(key, entry);
      if (scopeId) {
        const list = byScope.get(scopeId) ?? [];
        list.push(entry);
        byScope.set(scopeId, list);
      }
    }
  }
  for (const { id, scopeId } of records)
    if (!cited.has(id)) addOther(scopeId, [id]);

  const merged = new Set<Group>();
  for (const [scopeId, list] of byScope) {
    if (list.length + Number(other.has(scopeId)) <= maxScopeGroups) continue;
    // 同条数时保留模型靠前的主题。给「其他」预留一组。
    const ranked = [...list].sort(
      (a, b) => b.citations.length - a.citations.length,
    );
    for (const g of ranked.slice(maxScopeGroups - 1)) {
      addOther(scopeId, g.citations);
      merged.add(g);
    }
  }
  const progress = [...groups.values()].filter((g) => !merged.has(g));
  for (const [scopeId, ids] of other) {
    const name = scopeId ? names.get(scopeId) : undefined;
    const title = scopedTitle(name, '其他');
    const text = `另有 ${ids.size} 条记录，见引用`;
    // 阈值内的项目仍只有一组，保留已有概括，并补上漏引提示。
    const single =
      scopeId && !splitScopes.has(scopeId) && byScope.get(scopeId)?.[0];
    if (single) {
      single.title = title;
      single.text += `\n${text}`;
      single.citations.push(...ids);
      single.themeWithoutScopeName = !name;
      continue;
    }
    progress.push({
      scopeId,
      title,
      ...(scopeId && !name && { themeWithoutScopeName: true }),
      text,
      citations: [...ids],
    });
  }
  return { progress, droppedGroups };
}
