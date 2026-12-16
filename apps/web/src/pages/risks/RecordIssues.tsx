import { useEffect, useRef, useState } from 'react';
import {
  type RecordOrigin,
  RiskDialog,
  riskKinds,
  riskLevels,
  riskStatuses,
} from './RiskDialog.js';

type LinkedRisk = {
  id: string;
  title: string;
  kind: keyof typeof riskKinds;
  level: keyof typeof riskLevels;
  status: keyof typeof riskStatuses;
};

export function RecordIssues({
  origin,
  label,
  risks,
}: {
  origin: RecordOrigin;
  label: string;
  risks: LinkedRisk[];
}) {
  const [open, setOpen] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const id = Object.values(origin)[0];
  useEffect(() => {
    const selected = new URLSearchParams(
      window.location.hash.split('?')[1],
    ).get('record');
    if (selected?.toLowerCase() === id) {
      section.current?.focus({ preventScroll: true });
      section.current?.parentElement?.scrollIntoView({ block: 'start' });
    }
  }, [id]);
  return (
    <div ref={section} tabIndex={-1}>
      <p>关联的问题</p>
      {risks.length ? (
        <ul>
          {risks.map((risk) => (
            <li key={risk.id}>
              <a href={`#/risks/${risk.id}`}>{risk.title}</a> ·{' '}
              {riskKinds[risk.kind]} · {riskLevels[risk.level]} ·{' '}
              {riskStatuses[risk.status]}
            </li>
          ))}
        </ul>
      ) : (
        <p>暂无关联问题</p>
      )}
      <button type="button" onClick={() => setOpen(true)}>
        登记问题
      </button>
      {open && (
        <RiskDialog
          origin={{ link: origin, label }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
