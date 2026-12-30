// Keep this entry independent of the application module graph. A failure in
// any imported view must not also remove the recovery controls.
function loadStyles(document) {
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/styles.css';
    // A dynamically appended stylesheet does not block the HTML's first paint.
    link.fetchPriority = 'high';
    link.onload = () => resolve();
    link.onerror = () => reject(new Error('STYLES_UNAVAILABLE'));
    document.head.append(link);
  });
}

const retryKey = 'reachbot.startup.retried';
function canRetry(win) {
  // A fresh document clears failed imports, including failed dependencies.
  // Without a durable guard, leave retrying to the user instead of looping.
  try {
    const storage = win.sessionStorage;
    if (storage.getItem(retryKey)) return false;
    storage.setItem(retryKey, '1');
    return storage.getItem(retryKey) === '1';
  } catch { return false; }
}

export async function startPage(win, loadApp = () => import('./app.js')) {
  const doc = win.document;
  const status = doc.getElementById('startup');
  const message = doc.getElementById('startup-message');
  const retry = doc.getElementById('startup-retry');
  const workbench = doc.getElementById('workbench');
  retry.hidden = false;
  retry.onclick = event => {
    event.preventDefault();
    if (workbench.hidden) win.location.reload();
  };
  const slow = win.setTimeout(() => {
    message.textContent = '加载时间较长，可以继续等待或重新加载。';
  }, 8000);
  try {
    // Both entries share one module instance. The import lets us catch errors
    // anywhere in the dependency graph, even before app.js can execute.
    const [, app] = await Promise.all([loadStyles(doc), loadApp()]);
    message.textContent = '正在读取工作台数据…';
    // The adapter handles API timeouts and retries, and can show a read error.
    await app.initialRead;
  } catch {
    if (canRetry(win)) {
      message.textContent = '工作台加载中断，正在重试…';
      win.location.reload();
    } else {
      status.setAttribute('role', 'alert');
      message.textContent = '工作台未能加载，请确认本机服务正在运行后重试。';
    }
    return;
  } finally {
    win.clearTimeout(slow);
  }
  try { win.sessionStorage.removeItem(retryKey); } catch { /* optional */ }
  status.hidden = true;
  workbench.hidden = false;
}

if (typeof window !== 'undefined') void startPage(window);
