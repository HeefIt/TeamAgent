import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { modelText } from '../../core/agent/output.js';
import { agentRuns } from '../../core/agent/schema.js';
import type { ItemRef } from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { workItems } from '../workitems/schema.js';

const quadrants = [
  'important_urgent',
  'important',
  'urgent',
  'neither',
] as const;
const responses = ['accepted', 'adjusted', 'rejected'] as const;
export const quadrantSchema = z.enum(quadrants);
export const responseSchema = z.enum(responses);
export type Quadrant = z.infer<typeof quadrantSchema>;
export type QuadrantCell = {
  workItemId: string;
  title: string;
  due: string | null;
  quadrant: Quadrant | null;
  source: 'member' | 'ai' | 'none';
  reason: string | null;
  hint: '建议调整' | null;
  order: number | null;
  prep: boolean;
  waitingOn: ItemRef[];
};

export const nextDayOutSchema = z
  .object({
    items: z.array(
      z
        .object({
          workItemId: z.string(),
          quadrant: quadrantSchema,
          reason: modelText(z.string().trim().min(1)),
          order: z.number().int().positive().nullable(),
          prep: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
export type NextDayOut = z.infer<typeof nextDayOutSchema>;

export type QuadrantSources = {
  milestoneIds: string[];
  riskIds: string[];
  recordIds: string[];
};

export const quadrantPlacements = pgTable(
  'quadrant_placements',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    quadrant: text('quadrant', { enum: quadrants }).notNull(),
    dueAtPlacement: date('due_at_placement', { mode: 'string' }),
    placedAt: timestamp('placed_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    version: integer('version').default(1).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.workItemId] }),
    check(
      'quadrant_placements_quadrant_check',
      sql`${t.quadrant} in ('important_urgent','important','urgent','neither')`,
    ),
  ],
);

export const quadrantSuggestions = pgTable(
  'quadrant_suggestions',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    forDate: date('for_date', { mode: 'string' }).notNull(),
    runId: uuid('run_id')
      .primaryKey()
      .references(() => agentRuns.id),
    items: jsonb('items').$type<NextDayOut['items']>().notNull(),
    contextSources: jsonb('context_sources').$type<QuadrantSources>().notNull(),
    response: text('response', { enum: responses }),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('quadrant_suggestions_user_date_idx').on(
      t.userId,
      t.forDate,
      t.createdAt,
      t.runId,
    ),
    check(
      'quadrant_suggestions_response_check',
      sql`${t.response} in ('accepted','adjusted','rejected')`,
    ),
  ],
);
