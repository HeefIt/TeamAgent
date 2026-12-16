import { useQuery } from '@tanstack/react-query';
import { Fragment, useLayoutEffect } from 'react';
import type {
  AboutBlock,
  AboutFeatureKey,
  AboutSection,
} from '../../../../api/src/modules/aboutData/content.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';

const enabledTitle = '目前开着的 AI 功能';

function featureId(feature: AboutFeatureKey) {
  return `about-data-${feature}`;
}

function EnabledFeatures({
  section,
  ai,
}: {
  section: AboutSection;
  ai: { enabled: boolean; features: AboutFeatureKey[] };
}) {
  const features = section.blocks
    .filter((block) => block.kind === 'feature')
    .filter(
      (block) => block.feature !== null && ai.features.includes(block.feature),
    );

  return (
    <section
      className="about-data-features"
      aria-labelledby="about-data-enabled-features"
    >
      <h3 id="about-data-enabled-features">{enabledTitle}</h3>
      {!ai.enabled ? (
        <p>AI 目前整体暂停，下面各项都不会生成新内容。</p>
      ) : features.length === 0 ? (
        <p>目前没有开着的 AI 功能。</p>
      ) : (
        <ul>
          {features.map(({ feature, title }) => (
            <li key={feature}>
              <button
                type="button"
                onClick={() => {
                  if (feature === null) return;
                  const target = document.getElementById(featureId(feature));
                  target?.focus({ preventScroll: true });
                  target?.scrollIntoView({ block: 'start' });
                }}
              >
                {title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function NoticeBlock({
  block,
  emphasizeEnabled,
}: {
  block: AboutBlock;
  emphasizeEnabled: boolean;
}) {
  if (block.kind === 'list')
    return (
      <ul>
        {block.items.map(({ lead, text }) => (
          <li key={lead ?? text}>
            {lead && <strong>{lead}</strong>}
            {text}
          </li>
        ))}
      </ul>
    );

  if (block.kind === 'paragraph') {
    const start = emphasizeEnabled ? block.text.indexOf(enabledTitle) : -1;
    if (start === -1) return <p>{block.text}</p>;
    return (
      <p>
        {block.text.slice(0, start)}
        <strong>{enabledTitle}</strong>
        {block.text.slice(start + enabledTitle.length)}
      </p>
    );
  }

  const qualifierStart =
    block.feature === null ? block.title.indexOf('（') : -1;
  return (
    <p
      id={block.feature === null ? undefined : featureId(block.feature)}
      tabIndex={block.feature === null ? undefined : -1}
    >
      <strong>
        {qualifierStart === -1
          ? block.title
          : block.title.slice(0, qualifierStart)}
      </strong>
      {qualifierStart !== -1 && block.title.slice(qualifierStart)}：{block.text}
    </p>
  );
}

export function AboutDataPage() {
  const trpc = useTRPC();
  const query = useQuery(trpc.aboutData.get.queryOptions());
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  if (query.error)
    return (
      <>
        <p role="alert">{commandMessage(query.error)}</p>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          重试
        </button>
      </>
    );

  const notice = query.data;
  if (!notice) return <p role="status">正在读取 AI 与数据说明</p>;

  return (
    <article className="about-data">
      <PageHeader title={notice.title} />
      <p className="muted">
        第 {notice.version} 版 · {notice.date}
      </p>
      <p>{notice.intro}</p>
      {notice.sections.map((section) => (
        <section key={section.id}>
          <h2>{section.title}</h2>
          {section.blocks.map((block, index) => {
            const afterOpening =
              section.listsEnabledFeatures === true && index === 0;
            return (
              <Fragment
                key={block.kind === 'list' ? block.items[0]?.text : block.text}
              >
                <NoticeBlock block={block} emphasizeEnabled={afterOpening} />
                {afterOpening && (
                  <EnabledFeatures section={section} ai={notice.ai} />
                )}
              </Fragment>
            );
          })}
        </section>
      ))}
    </article>
  );
}
