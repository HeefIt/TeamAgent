import type { executePlan } from './execute.js';
import type { ResolvedPlan } from './plan.js';

export function buildExecutionReport(
  preview: ResolvedPlan['preview'],
  { stepResults, ...summary }: Awaited<ReturnType<typeof executePlan>>,
) {
  const steps = preview.map((step, index) => {
    const result = stepResults[index] ?? 'pending';
    if (summary.failedAt && step.kind === 'cancelItem') {
      const { reason: _reason, ...fields } = step;
      return { ...fields, result };
    }
    return { ...step, result };
  });
  return {
    dryRun: false,
    steps,
    errors: summary.failedAt ? [summary.failedAt.error] : [],
    ...summary,
  };
}
