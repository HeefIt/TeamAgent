import { ROLES } from '@teamhub/shared';
import { z } from 'zod';
import { authedProcedure, router } from '../../core/trpc.js';
import { centerPages } from '../center/router.js';
import { memberProfile } from '../center/service.js';
import * as org from './service.js';

const id = z.uuid();
const version = z.number().int().positive();
const name = z.string().trim().min(1).max(200);
const namedInput = z.union([
  z.object({
    name,
    id: z.undefined().optional(),
    version: z.undefined().optional(),
  }),
  z.object({ name, id, version }),
]);

export const orgRouter = router({
  markDeparted: authedProcedure
    .input(
      z
        .object({
          userId: id,
          expectedVersion: version,
          transfers: z.object({ workItemsTo: id, risksTo: id }).strict(),
          reason: z.string().trim().min(1).max(20000),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      org.markDeparted(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  memberProfile: authedProcedure
    .input(centerPages.extend({ userId: id }))
    .query(({ ctx, input }) => memberProfile(ctx.db, ctx.actor, input)),
  createUser: authedProcedure
    .input(
      z.object({
        loginName: name,
        displayName: name,
        groupId: id.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      org.createUser(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  issueOneTimePassword: authedProcedure
    .input(z.object({ userId: id, version }))
    .mutation(({ ctx, input }) =>
      org.issueOneTimePassword(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  updateRoles: authedProcedure
    .input(
      z.object({
        userId: id,
        version,
        roles: z
          .array(z.enum(ROLES))
          .max(3)
          .refine(
            (roles) => new Set(roles).size === roles.length,
            '角色不能重复',
          ),
        groupId: id.nullable().optional(),
        requiresDailyRecord: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      org.updateRoles(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  listUsers: authedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(50),
          cursor: id.optional(),
          search: z.string().trim().max(200).optional(),
          status: z.enum(['active', 'departed']).optional(),
          groupId: id.optional(),
          id: id.optional(),
        })
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => org.listUsers(ctx.db, ctx.actor, input)),
  listGroups: authedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(50),
          cursor: id.optional(),
          search: z.string().trim().max(200).optional(),
          id: id.optional(),
        })
        .default({ limit: 50 }),
    )
    .query(({ ctx, input }) => org.listGroups(ctx.db, ctx.actor, input)),
  upsertGroup: authedProcedure
    .input(
      z.intersection(
        namedInput,
        z.object({ leaderId: id.nullable().optional() }),
      ),
    )
    .mutation(({ ctx, input }) =>
      org.upsertGroup(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  upsertDomain: authedProcedure
    .input(namedInput)
    .mutation(({ ctx, input }) =>
      org.upsertDomain(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  updateMyProfile: authedProcedure
    .input(
      z.object({
        userId: id,
        version,
        domainIds: z.array(id).max(100),
        primaryDomainId: id.nullable(),
      }),
    )
    .mutation(({ ctx, input }) =>
      org.updateMyProfile(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  addUnavailability: authedProcedure
    .input(
      z.object({
        userId: id,
        startDate: z.iso.date(),
        endDate: z.iso.date(),
        kind: z.enum(['leave', 'unavailable']),
        note: z.string().max(2000).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      org.addUnavailability(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  removeUnavailability: authedProcedure
    .input(z.object({ id, version }))
    .mutation(({ ctx, input }) =>
      org.removeUnavailability(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  getCalendar: authedProcedure
    .input(z.object({ startDate: z.iso.date(), endDate: z.iso.date() }))
    .query(({ ctx, input }) => org.getCalendar(ctx.db, input)),
  setCalendar: authedProcedure
    .input(
      z.union([
        z.object({
          id: id.optional(),
          weekday: z.number().int().min(0).max(6),
          isWorkday: z.boolean(),
          version: version.nullable(),
        }),
        z.object({
          id: id.optional(),
          date: z.iso.date(),
          isWorkday: z.boolean().nullable(),
          reason: z.string().max(2000).optional(),
          version: version.nullable(),
        }),
      ]),
    )
    .mutation(({ ctx, input }) =>
      org.setCalendar(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
  setSetting: authedProcedure
    .input(
      z.object({
        key: z.string().min(1).max(100),
        value: z.string().max(200),
        version,
      }),
    )
    .mutation(({ ctx, input }) =>
      org.setSetting(ctx.db, ctx.actor, input, ctx.idempotencyKey),
    ),
});
