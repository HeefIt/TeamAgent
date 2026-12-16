import { z } from 'zod';

export type Anomaly = { kind: string; ref: string; note: string };
const id = z.string().min(1);
const content = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, '内容不能为空');
const time = z.iso.datetime({ offset: true });
const base = { id, createdAt: time.optional(), updatedAt: time.optional() };
const optionalId = id.nullish();
const comment = z.looseObject({
  ...base,
  authorId: id,
  text: content,
  deletedAt: time.nullish(),
});
const withComments = { comments: z.array(comment).default([]) };
const user = z.looseObject({
  ...base,
  name: z.string().min(1),
  deletedAt: time.nullish(),
  // 已知但不信任的权限、凭据和界面字段；绝不用于 TeamHub 写入。
  password: z.unknown().optional(),
  passwordHash: z.unknown().optional(),
  isAdmin: z.unknown().optional(),
  visiblePeerIds: z.unknown().optional(),
  role: z.unknown().optional(),
  reportSeen: z.unknown().optional(),
  reportSeenAt: z.unknown().optional(),
  canRegister: z.unknown().optional(),
  color: z.unknown().optional(),
});
const task = z.looseObject({
  ...base,
  title: z.string().min(1),
  parentId: optionalId,
  ownerId: optionalId,
  createdById: optionalId,
  description: z.string().default(''),
  status: z.literal('active').optional(),
  order: z.unknown().optional(),
  level: z.unknown().optional(),
});
const report = z
  .looseObject({
    ...base,
    ownerId: id,
    taskId: optionalId,
    date: z.iso.date(),
    weekId: id.optional(),
    detail: z.string(),
    hours: z.number().nonnegative().nullish(),
    createdAt: time,
    createdById: optionalId,
    updatedById: optionalId,
    notes: z.string().default(''),
    resolved: z.boolean().default(false),
    solution: z.string().default(''),
    resolvedById: optionalId,
    resolvedAt: time.nullish(),
    ...withComments,
  })
  .refine(
    (r) => !r.resolved || (!!r.resolvedById && !!r.resolvedAt),
    '已解决问题缺少解决记录',
  );
const plan = z.looseObject({
  ...base,
  ownerId: id,
  createdById: optionalId,
  updatedById: optionalId,
  taskId: optionalId,
  weekId: id,
  detail: z.string(),
  completed: z.boolean().default(false),
  completedAt: time.nullish(),
  approved: z.boolean().default(false),
  comment: z.string().default(''),
  approvedById: optionalId,
  approvedAt: time.nullish(),
});
const memo = z.looseObject({
  ...base,
  createdById: id,
  updatedById: optionalId,
  scope: z.enum(['weekly', 'longTerm']),
  weekId: id.optional(),
  text: content,
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#fff3cd'),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  mentionAll: z.boolean().default(false),
  mentionUserIds: z.array(id).default([]),
  dismissedMentionByIds: z.array(id).default([]),
  mentionDoneByIds: z.array(id).default([]),
  completed: z.boolean().default(false),
  completedById: optionalId,
  completedAt: time.nullish(),
  ...withComments,
});
const event = z.looseObject({
  ...base,
  createdById: id,
  updatedById: optionalId,
  title: z.string().min(1),
  startDate: z.iso.date(),
  startTime: z
    .string()
    .regex(/^\d{2}:\d{2}(:\d{2})?$/)
    .optional(),
  endTime: z
    .string()
    .regex(/^\d{2}:\d{2}(:\d{2})?$/)
    .optional(),
  location: z.string().default(''),
  meetingLink: z.string().default(''),
  notes: z.string().default(''),
  recurrence: z.enum(['none', 'weekly']).default('none'),
  recurrenceEnd: z.iso.date().nullish(),
  participantIds: z.array(id).default([]),
  doneMentionDatesByUser: z.record(id, z.array(z.iso.date())).default({}),
  dismissedMentionDatesByUser: z.record(id, z.array(z.iso.date())).default({}),
  dismissedByIds: z.array(id).default([]),
});
const thread = z.looseObject({
  ...base,
  ownerId: id,
  date: z.iso.date(),
  weekId: id.optional(),
  createdById: optionalId,
  updatedById: optionalId,
  ownerSeenAt: time.nullish(),
  ...withComments,
  reactions: z.record(z.string().min(1), z.array(id)).default({}),
});
// 仅识别旧系统的留档字段，不将其内容或权限写入 TeamHub。
const aiReminder = z.looseObject({
  id,
  date: z.unknown().optional(),
  weekId: z.unknown().optional(),
  ownerId: z.unknown().optional(),
  severity: z.unknown().optional(),
  summary: z.unknown().optional(),
  actions: z.unknown().optional(),
  createdAt: z.unknown().optional(),
});
const auditEntry = z.looseObject({
  id,
  entityType: z.unknown().optional(),
  entityId: z.unknown().optional(),
  actorId: z.unknown().optional(),
  action: z.unknown().optional(),
  createdAt: z.unknown().optional(),
});
const collections = {
  users: user,
  tasks: task,
  dailyReports: report,
  weeklyPlans: plan,
  memos: memo,
  events: event,
  dayThreads: thread,
  aiReminders: aiReminder,
  auditLog: auditEntry,
};
const schema = z.looseObject({
  version: z.unknown().optional(),
  users: z.array(user),
  tasks: z.array(task),
  dailyReports: z.array(report),
  weeklyPlans: z.array(plan),
  memos: z.array(memo),
  events: z.array(event),
  dayThreads: z.array(thread),
  aiReminders: z.array(aiReminder).default([]),
  auditLog: z.array(auditEntry).default([]),
});
export type OaExport = z.infer<typeof schema>;
export type OaComment = z.infer<typeof comment>;

export function parseOa(value: unknown, anomalies: Anomaly[]): OaExport {
  const envelope = z.record(z.string(), z.unknown()).parse(value);
  const data = schema.parse('state' in envelope ? envelope.state : envelope);
  function unknownFields(
    row: Record<string, unknown>,
    shape: Record<string, unknown>,
    ref: string,
    path: string,
  ) {
    for (const key of Object.keys(row)) {
      if (!Object.hasOwn(shape, key))
        anomalies.push({ kind: 'unknown_field', ref, note: `${path}.${key}` });
    }
  }
  unknownFields(data, schema.shape, 'export', 'export');
  for (const [name, itemSchema] of Object.entries(collections)) {
    const rows = data[name] as {
      id: string;
      comments?: OaComment[];
    }[];
    const ids = new Set<string>();
    for (const row of rows) {
      if (ids.has(row.id)) throw new Error('同一集合的 OA 标识重复');
      ids.add(row.id);
      unknownFields(row, itemSchema.shape, row.id, name);
      for (const c of row.comments ?? [])
        unknownFields(c, comment.shape, c.id, `${name}.comments`);
    }
  }
  return data;
}
