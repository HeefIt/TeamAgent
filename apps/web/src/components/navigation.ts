import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '../trpc.js';

export const routeTitles: Record<string, string> = {
  '/': '工作中心',
  '/records': '工作记录',
  '/records/list': '记录列表',
  '/records/feedback': '工作反馈',
  '/work': '我的任务',
  '/weekly': '周计划',
  '/scopes': '项目与版本',
  '/risks': '风险与问题',
  '/alerts': '告警',
  '/memos': '备忘',
  '/calendar': '日程',
  '/summaries': '每日汇总',
  '/ask': '问答',
  '/ai/suggestions': '建议与候选',
  '/capabilities': '我的经验',
  '/capabilities/groups': '组员经验',
  '/capabilities/search': '能力反查',
  '/assets': '产品与资产',
  '/notifications': '通知',
  '/departures': '离职移交',
  '/intake': '承接评估',
  '/inventory': '首次盘点',
  '/admin': '系统设置',
};
export const primary = {
  '/': '今天',
  '/work': '工作',
  '/ask': '问答',
  '/manage': '管理',
};
export function sectionOf(path: string) {
  if (/^\/(records|memos|calendar)(\/|$)/.test(path) || path === '/')
    return '/';
  if (
    /^\/(work|scopes|workitems|change-requests|weekly|risks|summaries|assets|capabilities\/search|ai\/suggestions|intake)(\/|$)/.test(
      path,
    )
  )
    return '/work';
  if (/^\/ask(\/|$)/.test(path)) return '/ask';
  if (
    /^\/(manage|center|members|capabilities\/groups|inventory|admin)(\/|$)/.test(
      path,
    )
  )
    return '/manage';
}

// 与小组、项目总览使用相同的授权范围，不从账号名称或项目列表推断。
export function useManagement(enabled: boolean, team: boolean) {
  const trpc = useTRPC();
  const groups = useQuery(
    trpc.summary.targets.queryOptions(
      { kind: 'group', limit: 1 },
      { enabled, gcTime: 0, refetchInterval: 60_000 },
    ),
  );
  const scopes = useQuery(
    trpc.summary.targets.queryOptions(
      { kind: 'scope', limit: 1 },
      { enabled, gcTime: 0, refetchInterval: 60_000 },
    ),
  );
  const group = !groups.error && !!groups.data?.items.length;
  const scope = !scopes.error && !!scopes.data?.items.length;
  const pending = !team && (groups.isPending || scopes.isPending);
  const entry = team
    ? '/center/team'
    : pending
      ? undefined
      : group
        ? '/center/groups'
        : scope
          ? '/center/scopes'
          : undefined;
  return {
    group,
    scope,
    team,
    entry,
    pending,
    failed: !!(groups.error || scopes.error),
    retry: () => {
      if (groups.error) void groups.refetch();
      if (scopes.error) void scopes.refetch();
    },
  };
}
export type Management = ReturnType<typeof useManagement>;
