import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTRPC } from '../trpc.js';

const introStorageKey = 'teamhub.aboutDataIntroShown';

function reserveIntroSpace(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  const { style } = dialog.ownerDocument.body;
  const heightProperty = '--about-data-intro-height';
  const measure = () =>
    style.setProperty(
      heightProperty,
      `${dialog.getBoundingClientRect().height}px`,
    );
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(dialog, { box: 'border-box' });
  return () => {
    observer.disconnect();
    style.removeProperty(heightProperty);
  };
}

export function AboutDataIntro({ path }: { path: string }) {
  const trpc = useTRPC();
  const [needsIntro, setNeedsIntro] = useState(() => {
    try {
      return window.localStorage.getItem(introStorageKey) !== '1';
    } catch {
      return false;
    }
  });
  const [intro, setIntro] = useState<string | null>(null);
  const onNoticePage = path === '/about-data';
  const notice = useQuery(
    trpc.aboutData.get.queryOptions(undefined, {
      enabled: needsIntro && !onNoticePage,
    }),
  );

  useEffect(() => {
    if (onNoticePage) {
      setNeedsIntro(false);
      setIntro(null);
      try {
        window.localStorage.setItem(introStorageKey, '1');
      } catch {
        // 浏览器禁止写入时不弹提示。
      }
      return;
    }
    if (!needsIntro || !notice.isSuccess) return;

    setNeedsIntro(false);
    try {
      if (window.localStorage.getItem(introStorageKey) === '1') return;
      window.localStorage.setItem(introStorageKey, '1');
      setIntro(notice.data.intro);
    } catch {
      // 浏览器禁止读取或写入时不弹提示。
    }
  }, [needsIntro, notice.data, notice.isSuccess, onNoticePage]);

  // 在页面末尾关闭提示时保留当前视口的下沿，切换页面后释放多余空间。
  const [bottom, setBottom] = useState(0);
  useEffect(() => {
    if (!bottom) return;
    function release() {
      setBottom(0);
    }
    window.addEventListener('hashchange', release);
    window.addEventListener('resize', release);
    return () => {
      window.removeEventListener('hashchange', release);
      window.removeEventListener('resize', release);
    };
  }, [bottom]);
  if (onNoticePage || intro === null)
    return bottom
      ? createPortal(
          <div aria-hidden="true" style={{ height: bottom }} />,
          document.body,
        )
      : null;
  return createPortal(
    <dialog
      open
      ref={reserveIntroSpace}
      className="about-data-intro"
      aria-label="AI 与数据说明"
    >
      <p>{intro}</p>
      <div className="about-data-intro-actions">
        <a href="#/about-data">查看说明</a>
        <button
          type="button"
          onClick={() => {
            const end =
              document.getElementById('root')?.getBoundingClientRect().bottom ??
              innerHeight;
            setBottom(Math.ceil(Math.max(0, innerHeight - end)));
            setIntro(null);
          }}
        >
          关闭提示
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
