import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { AiPanel } from '../../components/AiPanel.js';
import { CommandError } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';

type MemberOption = { userId: string; name: string };
function InventorySetting({
  setting,
  members,
  refresh,
}: {
  setting: { key: string; value: string; version: number };
  members: MemberOption[];
  refresh(): Promise<void>;
}) {
  const trpc = useTRPC();
  const [draft, setDraft] = useState<{ value: string; version: number } | null>(
    null,
  );
  const save = useCommand(
    trpc.admin.aiSettings.set.mutationOptions({
      onSuccess: async () => {
        await refresh();
        setDraft(null);
      },
    }),
  );
  const owner = setting.key === 'inventory_owner_id';
  const value = draft?.value ?? setting.value;
  const edit = (value: string) =>
    setDraft({ value, version: draft?.version ?? setting.version });
  return (
    <div>
      <label htmlFor={setting.key}>
        {owner ? '盘点负责人' : '盘点截止日期'}
      </label>
      {owner ? (
        <select
          id={setting.key}
          value={value}
          onChange={(e) => edit(e.target.value)}
          disabled={save.isPending}
        >
          <option value="" disabled>
            请选择在职成员
          </option>
          {members.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.name}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={setting.key}
          type="date"
          value={value}
          onChange={(e) => edit(e.target.value)}
          disabled={save.isPending}
        />
      )}
      <button
        type="button"
        disabled={!draft || save.isPending}
        onClick={() =>
          draft && void save.execute({ key: setting.key, ...draft })
        }
      >
        {owner ? '保存负责人' : '保存截止日期'}
      </button>
      {draft && (
        <button
          type="button"
          disabled={save.isPending}
          onClick={async () => {
            await refresh();
            setDraft(null);
          }}
        >
          重新读取
        </button>
      )}
      <CommandError command={save} />
    </div>
  );
}

function InventorySettings({
  members,
  refreshProgress,
}: {
  members: MemberOption[];
  refreshProgress(): Promise<unknown>;
}) {
  const trpc = useTRPC();
  const settings = useQuery(trpc.admin.aiSettings.get.queryOptions());
  if (settings.isPending) return <p role="status">正在读取盘点设置</p>;
  if (settings.error)
    return <p role="alert">{commandMessage(settings.error)}</p>;
  return (
    <section aria-label="盘点设置" className="card">
      <h2>盘点设置</h2>
      {settings.data
        .filter(
          (s) =>
            s.key === 'inventory_owner_id' || s.key === 'inventory_deadline',
        )
        .map((s) => (
          <InventorySetting
            key={s.key}
            setting={s}
            members={members}
            refresh={async () => {
              await Promise.all([settings.refetch(), refreshProgress()]);
            }}
          />
        ))}
    </section>
  );
}

export function InventoryPage({ admin }: { admin: boolean }) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const progress = useQuery({
    ...trpc.inventory.progress.queryOptions(),
    refetchInterval: 5000,
  });
  const [queued, setQueued] = useState<number | null>(null);
  const start = useCommand(
    trpc.inventory.start.mutationOptions({
      onSuccess: async (result) => {
        setQueued(result.queued);
        await Promise.all([
          progress.refetch(),
          client.invalidateQueries(trpc.admin.aiSettings.get.queryFilter()),
        ]);
      },
    }),
  );
  if (progress.isPending) return <p role="status">正在读取盘点进度</p>;
  if (progress.error)
    return <p role="alert">{commandMessage(progress.error)}</p>;
  const data = progress.data;
  return (
    <>
      <PageHeader title="首次盘点" />
      <p>
        盘点负责人组织成员确认与审核，候选仅供参考，正式能力和资产由人工确认。
      </p>
      <p>
        {data.startedAt
          ? `开始时间：${new Date(data.startedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
          : '尚未开始'}
      </p>
      <p>截止日期：{data.deadline ?? '未设置'}</p>
      <p>盘点负责人：{data.ownerName ?? '未设置'}</p>
      {admin && (
        <InventorySettings
          members={data.members}
          refreshProgress={progress.refetch}
        />
      )}
      <AiPanel state={data.state} subject="盘点线索">
        <section aria-label="本次挖掘任务">
          <h3>本次挖掘任务</h3>
          <p>
            排队中 {data.jobs.queued}，运行中 {data.jobs.running}，成功{' '}
            {data.jobs.succeeded}，失败 {data.jobs.failed}
          </p>
          {data.jobs.partial > 0 && <p>部分完成 {data.jobs.partial}</p>}
          {data.jobs.skipped > 0 && <p>已跳过 {data.jobs.skipped}</p>}
        </section>
        <p>挖掘逐条排队执行，成员和审核人可在“建议与候选”处理已有内容。</p>
        <a href="#/ai/suggestions">查看建议与候选</a>
        {admin && (
          <button
            type="button"
            disabled={start.isPending || data.state === 'paused'}
            onClick={() => void start.execute(undefined)}
          >
            开始全量盘点
          </button>
        )}
        <CommandError command={start} />
        {queued !== null && (
          <p role="status">已排入 {queued} 个挖掘任务，请等待后台处理。</p>
        )}
      </AiPanel>
      {data.noReviewer.length > 0 && (
        <section className="card" aria-label="没有审核人，未挖掘">
          <h2>没有审核人，未挖掘</h2>
          <ul>
            {data.noReviewer.map((target) => (
              <li key={`${target.kind}-${target.id}`}>
                {
                  { member: '成员', project: '项目', release: '版本' }[
                    target.kind
                  ]
                }
                ：{target.name}
              </li>
            ))}
          </ul>
          <p>
            请先配置小组和组长或团队管理者，并确认项目负责人在职，再重新盘点。
          </p>
        </section>
      )}
      <button type="button" onClick={() => void progress.refetch()}>
        刷新盘点进度
      </button>
      <div className="settings-grid">
        <section className="card" aria-label="审核进度">
          <h2>审核进度</h2>
          <p>按姓名排列，仅用于跟进待办。</p>
          <ul>
            {data.reviewers.map((r) => (
              <li key={r.userId}>
                {r.name}：待审核 {r.pending}
              </li>
            ))}
          </ul>
        </section>
        <section className="card" aria-label="成员确认进度">
          <h2>成员确认进度</h2>
          <p>本人留言不是审核的前置条件。</p>
          <ul>
            {data.members.map((m) => (
              <li key={m.userId}>
                {m.name}：能力候选 {m.candidates}，已留言 {m.noted}
              </li>
            ))}
          </ul>
        </section>
        <section className="card" aria-label="产品资产进度">
          <h2>产品资产进度</h2>
          <ul>
            {data.products.map((p) => (
              <li key={p.productId ?? 'unclassified'}>
                {p.name}：已收录资产 {p.confirmedAssets}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
