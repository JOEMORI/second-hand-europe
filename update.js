// 檢查新版本。插件不是從 Chrome 商店安裝，Chrome 不會自動更新，所以自己看：
// GitHub 上的 version.json 寫著最新版本、更新重點、每個檔案的雜湊值。下載和安裝在 self-update.js。

const REPO = 'JOEMORI/second-hand-europe';
export const RAW = `https://raw.githubusercontent.com/${REPO}/`;
export const ZIP_URL = `https://github.com/${REPO}/archive/refs/heads/main.zip`;
export const LOG_URL = `https://github.com/${REPO}/blob/main/CHANGELOG.md`;
const HOUR = 3600e3;

const parts = v => String(v || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
export function isNewer(a, b) {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}
export const currentVersion = () => chrome.runtime.getManifest().version;

// 檔名只接受一般的相對路徑，不能跳出插件資料夾，也不能是隱藏檔
const safePath = p => /^[A-Za-z0-9_-][\w.-]*(\/[A-Za-z0-9_-][\w.-]*)*$/.test(p);
export function parseInfo(j) {
  if (!/^\d+(\.\d+)+$/.test(j?.version || '') || !/^[0-9a-f]{40}$/.test(j.commit || '')) return null;
  const files = Object.entries(j.files || {});
  if (!j.files?.['manifest.json'] || files.length > 500 || !files.every(([p, h]) => safePath(p) && /^[0-9a-f]{64}$/.test(h))) return null;
  return { version: j.version, commit: j.commit, files: j.files, date: String(j.date || ''), zh: String(j.zh || '').slice(0, 200), en: String(j.en || '').slice(0, 200) };
}

// 去 GitHub 看最新版本。maxAge：這麼久以內查過就不再查。連不上就沿用上次的結果
export async function checkUpdate(maxAge = 6 * HOUR) {
  const { updateInfo } = await chrome.storage.local.get('updateInfo');
  if (updateInfo?.info && Date.now() - updateInfo.at < maxAge) return updateInfo.info;
  const res = await fetch(RAW + 'main/version.json', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const info = parseInfo(await res.json());
  if (!info) throw new Error('version.json');
  await chrome.storage.local.set({ updateInfo: { at: Date.now(), info } });
  return info;
}

// 有新版本時回傳資料，沒有就是 null
export async function availableUpdate() {
  const { updateInfo } = await chrome.storage.local.get('updateInfo');
  return updateInfo?.info && isNewer(updateInfo.info.version, currentVersion()) ? updateInfo.info : null;
}

// 資料夾裡的檔案已經是新版、只差重新載入（例如手動覆蓋過檔案）：回傳那個版本
export async function waitingVersion() {
  try {
    const m = await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json();
    return isNewer(m.version, currentVersion()) ? m.version : null;
  } catch { return null; }
}
