// 同源阻塞脚本：在 CSS 和 React 之前确定首帧外观。
(() => {
  const root = document.documentElement;
  let saved;
  try {
    saved = localStorage.getItem('teamhub.theme');
  } catch {
    // 禁用存储时仍跟随系统。
  }
  if (saved === 'light' || saved === 'dark') {
    root.dataset.theme = saved;
    return;
  }
  const system = matchMedia('(prefers-color-scheme: dark)');
  const follow = () => {
    root.dataset.theme = system.matches ? 'dark' : 'light';
  };
  follow();
  system.addEventListener('change', follow);
  document.addEventListener(
    'teamhub:appearance',
    () => system.removeEventListener('change', follow),
    { once: true },
  );
})();
