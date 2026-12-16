import { z } from 'zod';
import {
  collectReferences,
  droppedCitations,
} from '../../core/agent/citations.js';
import { parseModelOutput } from '../../core/agent/output.js';
import type { BatchConsolidation } from '../../core/agent/run.js';
import { type MiningCandidate, mergeMiningCandidates } from './shared.js';

const candidateReferences = new Set(['sourceCandidateIds']);

export function miningConsolidation<T extends MiningCandidate>(
  limit: number,
  textFields: Record<string, z.ZodType<string>>,
  rules: string,
): BatchConsolidation<{ candidates: T[] }> {
  const text = z.object(textFields);
  const schema = z.object({
    candidates: z.array(
      z.object({
        ...textFields,
        sourceCandidateIds: z.array(z.string()).min(1),
      }),
    ),
  });
  return {
    prepare({ candidates }, aliasById) {
      if (candidates.length <= 1) return;
      const issued = new Map<string, T>();
      const data = {
        candidates: candidates.map((candidate, i) => {
          const id = `c${i + 1}`;
          issued.set(id, candidate);
          const description = Object.fromEntries(
            Object.entries(text.parse(candidate)).map(([key, value]) => [
              key,
              value.slice(0, 300),
            ]),
          );
          const evidenceIds = candidate.evidenceIds.map((source) => {
            const ref = aliasById.get(source);
            if (!ref) throw new Error('整理依据不属于运行输入');
            return ref;
          });
          return { id, ...description, evidenceIds };
        }),
      };
      return {
        instructions: `只整理清单内的候选，合并实质相同的候选，删去证据薄弱的候选，最多保留 ${limit} 条。可以全部删去。
仅返回 JSON：{candidates:[{${Object.keys(textFields).join(',')},sourceCandidateIds}]}。sourceCandidateIds 列出本条保留或合并的候选别名（c 开头），每个候选只能使用一次。
保留依据支持的名称和描述，不增加事实。依据由系统取并集，不输出依据或其他来源。${rules}`,
        data,
        candidateIds: [...issued.keys()],
        parse(json) {
          const parsed = parseModelOutput(schema, json, ['candidates']);
          const renamedSources: T[] = [];
          const used = new Set<string>();
          const dropped = droppedCitations(
            collectReferences(parsed.discarded, candidateReferences),
            [...issued.keys()],
          );
          let invalidItems = parsed.discarded.length;
          for (const row of parsed.output.candidates) {
            const { sourceCandidateIds, ...description } = row;
            const ids = [...new Set(sourceCandidateIds)];
            const sources: T[] = [];
            for (const id of ids) {
              const source = issued.get(id);
              if (source) sources.push(source);
              else dropped.add(id);
            }
            if (
              sources.length !== ids.length ||
              ids.some((id) => used.has(id))
            ) {
              invalidItems++;
              continue;
            }
            for (const id of ids) used.add(id);
            for (const source of sources)
              renamedSources.push({ ...source, ...description });
          }
          // 一次合并同时覆盖模型声明的同义项和改名后碰巧同名的条目。
          const kept = mergeMiningCandidates(renamedSources);
          return {
            output: { candidates: kept },
            invalidItems,
            droppedCitations: [...dropped],
            allInvalid: parsed.submitted > 0 && !kept.length,
          };
        },
      };
    },
    limit(output) {
      const truncated = Math.max(0, output.candidates.length - limit);
      if (!truncated) return { output, truncated };
      const ranked = [...output.candidates].sort(
        (a, b) => b.evidenceIds.length - a.evidenceIds.length,
      );
      return { output: { candidates: ranked.slice(0, limit) }, truncated };
    },
  };
}
