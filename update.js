// 新版本提示：插件不是從 Chrome 商店安裝，不會自動更新。
// 每天看一次 GitHub 上最新的 Release，比目前的版本新就在設定裡顯示下載連結（不會自動下載）。

const API = 'https://api.github.com/repos/JOEMORI/second-hand-europe/releases/latest';
const PAGE = 'https://github.com/JOEMORI/second-hand-europe/releases/';
const DAY = 24 * 3600e3;

const parts = v => String(v || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
export function isNewer(a, b) {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}
export const currentVersion = () => chrome.runtime.getManifest().version;

// 一天最多問一次；連不上就沿用上次的結果，下次再試
export async function checkUpdate() {
  const { updateInfo } = await chrome.storage.local.get('updateInfo');
  if (updateInfo && Date.now() - updateInfo.at < DAY) return;
  const res = await fetch(API, { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', signal: AbortSignal.timeout(10000) });
  if (!res.ok) return;
  const r = await res.json();
  if (!/^v?\d+(\.\d+)+$/.test(r.tag_name || '')) return;
  const url = String(r.html_url || '').startsWith(PAGE) ? r.html_url : PAGE;
  await chrome.storage.local.set({ updateInfo: { at: Date.now(), tag: r.tag_name.replace(/^v/i, ''), url } });
}

// 有新版本時回傳 { tag, url }，沒有就是 null
export async function availableUpdate() {
  const { updateInfo } = await chrome.storage.local.get('updateInfo');
  return updateInfo && isNewer(updateInfo.tag, currentVersion()) ? updateInfo : null;
}
