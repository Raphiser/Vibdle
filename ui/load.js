// Windows refuses about one in 10,000 new loopback connections, and a page
// without one of its files is broken. Load it again before the rest runs.
(() => {
  const key = 'vibdle.reloads', limit = 3;
  let failed = false;
  addEventListener('error', ({ target }) => {
    if (failed || !(target instanceof HTMLScriptElement || target.rel === 'stylesheet')) return;
    failed = true;
    try {
      const count = Number(sessionStorage.getItem(key)) || 0;
      if (count >= limit) return;
      sessionStorage.setItem(key, count + 1);
    } catch { return; } // Without a count this could reload forever.
    window.stop();
    location.reload();
  }, true);
  addEventListener('load', () => {
    try { if (!failed) sessionStorage.removeItem(key); } catch {}
  });
})();
