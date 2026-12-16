import { agentRouter } from './core/agent/queue.js';
import { router } from './core/trpc.js';
import { aboutDataRouter } from './modules/aboutData/router.js';
import { agentRunsRouter } from './modules/admin/agentRuns.js';
import { aiSettingsRouter } from './modules/admin/aiSettings.js';
import { aiSummaryRouter } from './modules/aiSummary/router.js';
import { alertRouter } from './modules/alerts/router.js';
import { assetRouter } from './modules/assets/router.js';
import { authRouter } from './modules/auth/router.js';
import { baselineRouter } from './modules/baselines/router.js';
import { eventRouter } from './modules/calendar/router.js';
import { capabilityRouter } from './modules/capabilities/router.js';
import { centerRouter } from './modules/center/router.js';
import { changeRequestRouter } from './modules/changes/router.js';
import { conditionRouter } from './modules/conditions/router.js';
import { delegationRouter } from './modules/delegations/router.js';
import { deliverableRouter } from './modules/deliverables/router.js';
import { deliveryRouter } from './modules/delivery/router.js';
import { dependencyRouter } from './modules/dependencies/router.js';
import { feedbackRouter } from './modules/feedback/router.js';
import { importerRouter } from './modules/importer/router.js';
import { intakeRouter } from './modules/intake/router.js';
import { inventoryRouter } from './modules/inventory/router.js';
import { jobRouter } from './modules/jobs/router.js';
import { memoRouter } from './modules/memos/router.js';
import { milestoneRouter } from './modules/milestones/router.js';
import { notificationRouter } from './modules/notifications/router.js';
import { orgRouter } from './modules/org/router.js';
import { planRouter } from './modules/plans/router.js';
import { qaRouter } from './modules/qa/router.js';
import { quadrantRouter } from './modules/quadrant/router.js';
import { recordAssistRouter } from './modules/recordAssist/router.js';
import { recordRouter } from './modules/records/router.js';
import { riskAssistRouter } from './modules/riskAssist/router.js';
import { riskRouter } from './modules/risks/router.js';
import { productRouter, scopeRouter } from './modules/scopes/router.js';
import { suggestionRouter } from './modules/suggestions/router.js';
import { summaryRouter } from './modules/summary/router.js';
import { workItemRouter } from './modules/workitems/router.js';
import { workloadRouter } from './modules/workload/router.js';

export const appRouter = router({
  aboutData: aboutDataRouter,
  admin: router({ aiSettings: aiSettingsRouter, agentRuns: agentRunsRouter }),
  agent: agentRouter,
  alert: alertRouter,
  auth: authRouter,
  baseline: baselineRouter,
  changeRequest: changeRequestRouter,
  delegation: delegationRouter,
  org: orgRouter,
  scope: scopeRouter,
  product: productRouter,
  workItem: workItemRouter,
  condition: conditionRouter,
  deliverable: deliverableRouter,
  delivery: deliveryRouter,
  milestone: milestoneRouter,
  workload: workloadRouter,
  dependency: dependencyRouter,
  risk: riskRouter,
  riskAssist: riskAssistRouter,
  record: recordRouter,
  recordAssist: recordAssistRouter,
  plan: planRouter,
  qa: qaRouter,
  feedback: feedbackRouter,
  memo: memoRouter,
  event: eventRouter,
  capability: capabilityRouter,
  asset: assetRouter,
  notification: notificationRouter,
  job: jobRouter,
  importer: importerRouter,
  intake: intakeRouter,
  inventory: inventoryRouter,
  summary: summaryRouter,
  aiSummary: aiSummaryRouter,
  suggestion: suggestionRouter,
  center: centerRouter,
  quadrant: quadrantRouter,
});
export type AppRouter = typeof appRouter;
