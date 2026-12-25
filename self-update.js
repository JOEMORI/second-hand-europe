// 更新插件：下載有變動的檔案，寫進插件資料夾，再重新載入。
// 第一次要選資料夾（瀏覽器規定），之後按一下就好；Chrome 給了長期允許的話，頁面沒開著時會自己更新。
// 只從這個專案的 GitHub 下載。先全部下載、核對雜湊值，都對了才開始寫，manifest.json 最後寫；中途失敗就還原。
import { RAW, checkUpdate, availableUpdate, waitingVersion, currentVersion, isNewer } from './update.js';
import { T } from './i18n.js';

const stop = t => Object.assign(new Error(t), { cancel: true });   // 你自己取消的，不算失敗
const hex = async buf => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');

// ---------- 記住選過的資料夾 ----------
const db = () => new Promise((ok, no) => {
  const r = indexedDB.open('self-update', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('h');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function handles(mode, f) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction('h', mode), q = f(t.objectStore('h'));
    t.oncomplete = () => { d.close(); ok(q.result); };
    t.onerror = () => { d.close(); no(t.error); };
  });
}
export const savedFolder = () => handles('readonly', s => s.get('dir')).then(d => d || null).catch(() => null);
const saveFolder = dir => handles('readwrite', s => s.put(dir, 'dir'));
const forgetFolder = () => handles('readwrite', s => s.delete('dir')).catch(() => {});
export const granted = async dir => (await dir.queryPermission?.({ mode: 'readwrite' }).catch(() => '') ?? 'granted') === 'granted';
// 請 Chrome 長期允許修改插件資料夾，背景才能自己更新。要在按下按鈕時呼叫
export async function allowAuto() {
  const dir = await savedFolder();
  return !!dir && (await granted(dir) || await dir.requestPermission({ mode: 'readwrite' }).catch(() => '') === 'granted');
}
export const canPick = () => typeof showDirectoryPicker === 'function';

// ---------- 讀寫檔案 ----------
async function fileAt(root, name, create) {
  const parts = name.split('/'), file = parts.pop();
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return d.getFileHandle(file, { create });
}
async function readAt(root, name) {
  try { return await (await (await fileAt(root, name, false)).getFile()).arrayBuffer(); } catch { return null; }
}
async function writeAt(root, name, data) {
  const w = await (await fileAt(root, name, true)).createWritable();
  try { await w.write(data); await w.close(); } catch (e) { await w.abort?.().catch(() => {}); throw e; }
}
// 只用在還原：把這次新增的檔案拿掉
async function removeAt(root, name) {
  const parts = name.split('/'), file = parts.pop();
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p);
  await d.removeEntry(file).catch(e => { if (e?.name !== 'NotFoundError') throw e; });
}
const own = async name => (await fetch(chrome.runtime.getURL(name), { cache: 'no-store' })).arrayBuffer();

// 選到的要是正在執行的這個插件：檔案內容跟插件自己讀到的一樣
async function isOurFolder(dir) {
  for (const n of ['manifest.json', 'background.js']) {
    const a = await readAt(dir, n);
    if (!a || await hex(a) !== await hex(await own(n))) return false;
  }
  return true;
}
async function pickFolder() {
  let dir;
  try { dir = await showDirectoryPicker({ id: 'second-hand-europe', mode: 'readwrite' }); } catch (e) {
    if (e?.name === 'AbortError') throw stop(T`沒有選資料夾，什麼都沒改`);
    throw e;
  }
  if (!await isOurFolder(dir)) throw new Error(T`這不是正在用的插件資料夾。請選裝插件時選的那一個，裡面看得到 manifest.json`);
  await saveFolder(dir);
  return dir;
}

async function download(info, name) {
  const res = await fetch(RAW + info.commit + '/' + name, { credentials: 'omit', signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = await res.arrayBuffer();
  if (await hex(buf) !== info.files[name]) throw new Error('hash ' + name);
  return buf;
}

// 把新版寫進資料夾，回傳換了幾個檔案
export async function install(dir, info) {
  const old = new Map(), todo = [];
  for (const [name, hash] of Object.entries(info.files)) {
    const now = await readAt(dir, name);
    if (now && await hex(now) === hash) continue;
    old.set(name, now);
    todo.push(name);
  }
  // 全部下載好、核對過，才開始寫
  const fresh = new Map(), queue = [...todo];
  try {
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let n; (n = queue.shift());) fresh.set(n, await download(info, n));
    }));
    if (fresh.has('manifest.json') && JSON.parse(new TextDecoder().decode(fresh.get('manifest.json'))).version !== info.version) throw new Error('version');
  } catch (e) {
    console.warn('update download', e);
    throw new Error(T`下載沒有完成，什麼都沒改。看一下網路，等幾分鐘再試`);
  }
  const order = todo.filter(n => n !== 'manifest.json').concat(todo.includes('manifest.json') ? 'manifest.json' : []);
  const done = [];
  try {
    for (const n of order) {
      done.push(n);
      await writeAt(dir, n, fresh.get(n));
      const back = await readAt(dir, n);
      if (!back || await hex(back) !== info.files[n]) throw new Error('write ' + n);
    }
    // 插件自己讀到的也要是新版。不是的話，表示選到的是另一份一模一樣的備份
    if (await waitingVersion() !== info.version) {
      await forgetFolder();
      throw Object.assign(new Error('other folder'), { other: true });
    }
  } catch (e) {
    console.warn('update write', e);
    let ok = true;
    for (const n of done.reverse()) {
      try { if (old.get(n)) await writeAt(dir, n, old.get(n)); else await removeAt(dir, n); } catch { ok = false; }
    }
    if (e.other) throw new Error(T`選到的是另一份備份，已經還原。請再按一次，選 Chrome 正在用的那個資料夾`);
    throw new Error(ok ? T`檔案寫不進去，已經還原成原本的版本` : T`有些檔案沒有還原，請用手動更新蓋過去`);
  }
  return order.length;
}

// 重新載入插件。會關掉插件的頁面，reopen：載入後再打開
async function reload(reopen) {
  if (reopen) await chrome.storage.local.set({ reopen: Date.now() });
  chrome.runtime.reload();
}
const finish = async (info, auto) => {
  await chrome.storage.local.set({ updated: { version: info.version, zh: info.zh, en: info.en, auto } });
  await reload(!auto);
};

// 檔案已經是新版，只差重新載入
export async function applyWaiting(version, auto = false) {
  const u = await availableUpdate();
  await finish(u?.version === version ? u : { version }, auto);
}

// 按「現在更新」。要在按下按鈕時呼叫，瀏覽器才會讓我們問資料夾的權限
export async function updateNow(onStep = () => {}) {
  let dir = await savedFolder();
  if (dir && !await granted(dir) && await dir.requestPermission({ mode: 'readwrite' }) !== 'granted') throw stop(T`沒有取得修改檔案的權限，什麼都沒改`);
  if (dir && !await isOurFolder(dir)) dir = null;   // 資料夾搬走了
  if (!dir) dir = await pickFolder();
  onStep(T`更新中…`);
  // 畫面上的版本可能是一陣子前查的，再看一次最新的
  const info = await checkUpdate(0).catch(() => availableUpdate());
  if (!info || !isNewer(info.version, currentVersion())) throw stop(T`已經是最新版`);
  const w = await waitingVersion();
  if (w && !isNewer(info.version, w)) return applyWaiting(w);
  await install(dir, info);
  await finish(info, false);
}

// 背景自動更新：插件頁面沒開著時才做，不會打斷你
const pageOpen = async () => (await chrome.runtime.getContexts({ contextTypes: ['TAB'] })).length > 0;
export async function autoUpdate() {
  const { autoUpdate: on = true } = await chrome.storage.local.get('autoUpdate');
  await checkUpdate().catch(() => {});
  if (!on || await pageOpen()) return;
  // 資料夾裡已經是新版：等 10 秒確定檔案都放好了，再重新載入
  const w = await waitingVersion();
  if (w) {
    await new Promise(r => setTimeout(r, 10000));
    if (await waitingVersion() !== w || await pageOpen()) return;
    return applyWaiting(w, true);
  }
  const info = await availableUpdate(), dir = info && await savedFolder();
  if (!dir || !await granted(dir) || !await isOurFolder(dir)) return;
  await install(dir, info);
  if (!await pageOpen()) await finish(info, true);
}
