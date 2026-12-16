import type { qaAnswers, WorkloadRead } from './schema.js';
import type { ToolOutcome } from './tools/registry.js';

export function createAnswerNotices() {
  const excluded = new Set<string>();
  const business = new Set<string>();
  const scopesBySource = new Map<string, Set<string>>();
  const scopeRefs = new Map<string, Set<string>>();
  const unknownScopeRefs = new Set<string>();
  const inherited = new Set<string>();
  const unknownScopeSnapshots = new Set<string>();
  const workloadReads = new Map<
    string,
    WorkloadRead & { inherited: boolean }
  >();
  function addWorkload(
    { userIds, itemIds, occupiedItemScopes }: WorkloadRead,
    inherited: boolean,
  ) {
    const read = { userIds, itemIds, occupiedItemScopes };
    // 同一工具快照可能经多个追问继承，只保留一份及其继承标记。
    const key = JSON.stringify(read);
    workloadReads.set(key, {
      ...read,
      inherited: inherited || workloadReads.get(key)?.inherited === true,
    });
  }
  function mergeSourceMap(
    target: Map<string, Set<string>>,
    snapshot: Record<string, string[]>,
  ) {
    for (const [id, scopes] of Object.entries(snapshot)) {
      const saved = target.get(id) ?? new Set<string>();
      for (const scope of scopes) saved.add(scope);
      target.set(id, saved);
    }
  }
  return {
    addTool(out: ToolOutcome) {
      if (out.workloadRead) addWorkload(out.workloadRead, false);
      for (const id of out.excludedScopeIds) excluded.add(id);
      for (const id of out.businessScopeIds) business.add(id);
      mergeSourceMap(scopesBySource, out.sourceScopes);
      mergeSourceMap(scopeRefs, out.sourceScopeRefs);
    },
    inherit({
      sourceIds,
      notices,
    }: Pick<typeof qaAnswers.$inferSelect, 'sourceIds' | 'notices'>) {
      for (const read of notices.workloadReads ?? []) addWorkload(read, true);
      for (const id of sourceIds) {
        inherited.add(id);
        if (!notices.sourceScopes?.[id]) unknownScopeSnapshots.add(id);
        if (
          !notices.sourceScopeRefs?.[id] &&
          notices.sourceScopes?.[id]?.length !== 0
        )
          unknownScopeRefs.add(id);
      }
      mergeSourceMap(scopesBySource, notices.sourceScopes ?? {});
      mergeSourceMap(scopeRefs, notices.sourceScopeRefs ?? {});
      for (const id of notices.businessScopeIds ?? []) business.add(id);
    },
    snapshot(roundLimit: boolean) {
      // 老回答可能缺少范围快照，合并时保留未知状态，不能用同一来源的新快照补证。
      for (const id of unknownScopeSnapshots) scopesBySource.delete(id);
      for (const id of unknownScopeRefs) scopeRefs.delete(id);
      const sourceScopes = Object.fromEntries(
        Array.from(scopesBySource, ([id, scopes]) => [id, [...scopes]]),
      );
      return {
        workloadReads: [...workloadReads.values()],
        roundLimit,
        excludedScopeIds: [...excluded],
        businessScopeIds: [...business],
        inheritedSourceIds: [...inherited],
        sourceScopeRefs: Object.fromEntries(
          Array.from(scopeRefs, ([id, items]) => [id, [...items]]),
        ),
        sourceScopes,
      };
    },
  };
}
