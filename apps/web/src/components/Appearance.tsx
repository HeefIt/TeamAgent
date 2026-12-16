import { useSyncExternalStore } from 'react';

const root = document.documentElement;
function observeTheme(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(root, { attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}
function selectTheme(value: 'light' | 'dark') {
  document.dispatchEvent(new Event('teamhub:appearance'));
  root.dataset.theme = value;
  try {
    localStorage.setItem('teamhub.theme', value);
  } catch {
    // 存储不可用不影响本页切换。
  }
}
export function Appearance() {
  const theme = useSyncExternalStore(observeTheme, () => root.dataset.theme);
  return (
    <fieldset className="appearance">
      <legend>外观</legend>
      <button
        type="button"
        aria-pressed={theme === 'light'}
        onClick={() => selectTheme('light')}
      >
        浅色
      </button>
      <button
        type="button"
        aria-pressed={theme === 'dark'}
        onClick={() => selectTheme('dark')}
      >
        深色
      </button>
    </fieldset>
  );
}
