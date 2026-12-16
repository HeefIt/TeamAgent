import { type Item, itemStatuses, progressText } from './shared.js';

export const closureStates = {
  open: '未申请关闭',
  pending: '关闭申请中',
  closed: '已关闭',
};

export function MilestoneLine({ items }: { items: Item[] }) {
  const milestones = items
    .filter((item) => item.type === 'milestone')
    .sort(
      (a, b) =>
        (a.plannedDue ?? '9999').localeCompare(b.plannedDue ?? '9999') ||
        a.title.localeCompare(b.title),
    );
  return (
    <section aria-label="里程碑线" className="card">
      <h2>里程碑线</h2>
      {milestones.length === 0 ? (
        <p>暂无里程碑</p>
      ) : (
        <ol className="milestone-line">
          {milestones.map((item) => (
            <li key={item.id} data-status={item.status}>
              <strong>{item.title}</strong>
              {item.referenced && <span className="reference-badge">引用</span>}
              <p>{item.plannedDue ?? '未设置到期日'}</p>
              <p>
                状态：{itemStatuses[item.status]}
                {item.needsRecheck ? ' · 需复核' : ''}
              </p>
              <p>进度：{progressText(item.progress)}</p>
              {item.closureState && <p>{closureStates[item.closureState]}</p>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
