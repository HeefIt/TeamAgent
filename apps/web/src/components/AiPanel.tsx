import type { ReactNode } from 'react';

export function AiPanel({
  state,
  stale = false,
  subject = '摘要',
  children,
}: {
  state: 'ready' | 'paused' | 'failed' | 'none' | 'pending';
  stale?: boolean;
  subject?: string;
  children?: ReactNode;
}) {
  const labels = {
    ready: `AI ${subject}已生成`,
    pending: `AI ${subject}正在处理`,
    paused: 'AI 已暂停',
    failed: `AI ${subject}生成失败，请重试`,
    none: `暂无 AI ${subject}`,
  };
  return (
    <section className="card ai-panel" aria-label={`AI ${subject}`}>
      <div className="ai-panel-header">
        <h2>AI {subject}</h2>
        <p role="status" className="ai-panel-state" data-state={state}>
          {labels[state]}
        </p>
        {stale && <p className="ai-panel-stale">生成后有更新</p>}
      </div>
      {children}
    </section>
  );
}
