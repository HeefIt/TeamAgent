import { authedProcedure, router } from '../../core/trpc.js';
import { ABOUT_DATA } from './content.js';
import { enabledAboutFeatures } from './service.js';

export const aboutDataRouter = router({
  get: authedProcedure.query(async ({ ctx }) => ({
    ...ABOUT_DATA,
    ai: await enabledAboutFeatures(ctx.db),
  })),
});
