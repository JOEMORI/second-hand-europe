// 英文介面：等翻譯完才顯示畫面，避免先閃一下中文（最多等 1.5 秒）
setTimeout(() => document.documentElement.classList.remove('i18n-pending'), 1500);
import {
  searchAll, searchMulti, browseAll, applyFilters, computeDeals, computeBrowseFlags, sortNewest, cmpPrice, fmt,
  LINK_SITES, SOURCES, DEFAULT_SOURCES, CATEGORIES, CATALOG, catGroup, STARTER_CATS, LEGACY_CATS,
  REGIONS, regionOf, countryRank, countryName, catSources, taskSource, catHow, parseWords, checkBids, vintedCond,
  mergeDupes, histKey, histRef, addToHist, pruneHist, HIST_DAYS, shipEstimate, SHIP_HOMES, siteHost, mainItems, accessoryIds, cardPhoto, updateStat,
} from './sources.js';
import { T, tr, i18nReady, translateDom, locale, getLang, relTime } from './i18n.js';
import { checkFavorites, restoreFavorite, clearSold } from './favcheck.js';
import { BACKUP_KEYS, autoBackup } from './backup.js';
import { checkUpdate, availableUpdate, waitingVersion, currentVersion, ZIP_URL, LOG_URL } from './update.js';
import { updateNow, applyWaiting, savedFolder, granted, allowAuto, canPick } from './self-update.js';

const $ = id => document.getElementById(id);
const store = chrome.storage.local;

const state = {
  rawItems: [],         // 搜尋結果（未過濾）
  items: [],            // 目前搜尋結果（已過濾）
  progress: {},         // 各平台狀態
  paging: {},           // 各平台下一頁：{ next, done }
  query: null,          // 這次搜尋的條件（載入更多、改價格時重用）
  loadingMore: false,
  onlySource: null,     // 只看某個平台
  onlyDeals: false,     // 只看疑似便宜
  naive: false,         // 目前是不是素人字詞搜尋
  deals: { median: null, n: 0, flags: {} },
  threshold: 0.3,
  selected: [...DEFAULT_SOURCES],
  favIds: new Set(),
  customCats: [],       // 使用者自訂的分類
  myCats: [],           // 「我的分類」：分類瀏覽頁上顯示的分類代號（目錄裡的或自訂的）
  gen: 0,
  seen: new Map(),      // 點過的商品：id → 時間
  hidden: new Map(),    // 隱藏的商品：id → { t, title, source, url }
  markSeen: true,       // 標記看過的商品
  homeCc: 'NL',         // 運費估算寄到哪個國家（空字串：不顯示）
  favFilter: 'all',     // 收藏頁：全部 / 降價 / 已售出
};

// ---------- 小工具 ----------
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : String(c));
  return e;
}

function icon(name, cls = 'ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

const sourceKeyByName = name => Object.keys(SOURCES).find(k => SOURCES[k].name === name);
const colorOf = name => SOURCES[sourceKeyByName(name)]?.color || '#888';
const eurRound = n => '€ ' + Math.round(n).toLocaleString(getLang() === 'en' ? 'en-GB' : 'nl-NL');
const skeletons = n => Array.from({ length: n }, () => el('div', { class: 'card skeleton' }, el('div', { class: 'img' }), el('div', { class: 'body' }, el('i'), el('i'), el('i'))));

function flash(node, msg) {
  const tip = el('span', { class: 'flash' }, msg);
  node.after(tip);
  setTimeout(() => tip.remove(), 2000);
}

// ---------- 分頁 ----------
function showTab(name) {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  ['results', 'browse', 'new', 'favs', 'watches'].forEach(t => { $('tab-' + t).hidden = t !== name; });
  // 分類瀏覽有自己的價格列，側欄的價格只用在搜尋結果
  $('sidePrice').hidden = name === 'browse';
  setHome(name === 'results' && !state.query);
  // 頂部搜尋框只在「搜尋結果」顯示這次搜尋的關鍵字；切到其他分頁時清空，回來時再放回去
  if (name === 'results') { if (state.query && !state.query.v.multi) $('q').value = state.query.v.query || ''; }
  else $('q').value = '';
  window.scrollTo({ top: 0 });
  if (name === 'new') renderNew(true);
  if (name === 'favs') { renderFavs(); maybeCheckFavs(); }
  if (name === 'watches') renderWatches();
  // 在別的分頁改了價格或 eBay 設定：回到搜尋結果時才重新搜尋
  if (name === 'results' && state.stale) { state.stale = false; refreshSearch(); }
  if (name === 'browse' && bState.stale && bState.cat) { bState.stale = false; startBrowse(bState.cat); }
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------- 平台選擇 ----------
// 依地區分組，可以收合；有勾選平台的地區預設展開
let openRegions;
try { openRegions = new Set(JSON.parse(localStorage.getItem('openRegions') || 'null') || ['multi', 'near']); }
catch { openRegions = new Set(['multi', 'near']); }

const ccBadge = cc => el('span', { class: 'cc', title: countryName(cc) }, cc);

function renderSourcePills() {
  const box = $('sourcePills');
  const groups = REGIONS.map(r => ({
    r,
    keys: Object.keys(SOURCES).filter(k => regionOf(k) === r.key).sort((a, b) => countryRank(SOURCES[a].cc) - countryRank(SOURCES[b].cc)),
  })).filter(g => g.keys.length);
  box.replaceChildren(...groups.map(({ r, keys }) => {
    const nOn = keys.filter(k => state.selected.includes(k)).length;
    const open = openRegions.has(r.key);
    const toggle = () => {
      open ? openRegions.delete(r.key) : openRegions.add(r.key);
      try { localStorage.setItem('openRegions', JSON.stringify([...openRegions])); } catch {}
      renderSourcePills();
    };
    // 一鍵全選 / 清除這個地區的平台
    const setAll = on => {
      state.selected = on ? [...new Set([...state.selected, ...keys])] : state.selected.filter(x => !keys.includes(x));
      store.set({ selectedSources: state.selected });
      renderSourcePills();
      $('sourcePills').querySelector(`.src-all[data-region="${r.key}"]`)?.focus();
    };
    const allOn = nOn === keys.length;
    return el('div', { class: 'src-group' + (open ? ' open' : '') },
      el('div', { class: 'src-headrow' },
        el('button', { type: 'button', class: 'src-head', 'data-region': r.key, 'aria-expanded': open ? 'true' : 'false', onclick: () => { toggle(); $('sourcePills').querySelector(`.src-head[data-region="${r.key}"]`)?.focus(); } },
          el('span', { class: 'caret' }), el('span', {}, tr(r.name)),
          el('span', { class: 'src-ccs' }, [...new Set(keys.map(k => SOURCES[k].cc))].filter(c => r.key !== 'multi').join(' ')),
          nOn ? el('b', { class: 'src-n' }, String(nOn)) : null),
        el('button', {
          type: 'button', class: 'src-all', 'data-region': r.key,
          title: allOn ? T`取消勾選這個地區的所有平台` : T`勾選這個地區的所有平台`,
          onclick: () => setAll(!allOn),
        }, allOn ? T`清除` : T`全選`)),
      open ? el('div', { class: 'pills' }, keys.map(k => {
        const s = SOURCES[k];
        const on = state.selected.includes(k);
        return el('button', {
          type: 'button',
          'data-key': k,
          class: 'pill' + (on ? ' on' : ''),
          style: `--c:${s.color}`,
          title: `${countryName(s.cc)} · ${on ? T`點一下取消` : T`點一下加入`}`,
          onclick: () => {
            state.selected = on ? state.selected.filter(x => x !== k) : [...state.selected, k];
            store.set({ selectedSources: state.selected });
            renderSourcePills();
            // 重畫後把鍵盤焦點放回同一個平台
            $('sourcePills').querySelector(`.pill[data-key="${k}"]`)?.focus();
          },
        }, el('span', { class: 'dot' }), ccBadge(s.cc), el('span', { class: 'pname' }, s.name), s.cur !== 'EUR' ? el('small', { title: T`價格依匯率換算成歐元` }, s.cur) : null);
      })) : null,
    );
  }));
}

// ---------- 表單 ----------
function formValues() {
  return {
    query: $('q').value.trim(),
    min: $('min').value.trim(),
    max: $('max').value.trim(),
    exclude: $('exclude').value.trim(),
    strict: $('strict').checked,
    used: $('usedOnly').checked,
    shipOnly: $('shipOnly').checked,
    sources: [...state.selected],
    cat: $('qCat').value || '',
  };
}

function fillForm(v) {
  $('q').value = v.query || '';
  $('min').value = v.min || '';
  $('max').value = v.max || '';
  $('exclude').value = v.exclude || '';
  $('strict').checked = v.strict !== false;
  const fc = v.cat && findCat(v.cat);
  // 快捷用的分類已經不在「我的分類」裡：選單臨時加上這個分類，不要默默變成所有分類
  if (fc && ![...$('qCat').options].some(o => o.value === fc.key)) $('qCat').append(el('option', { value: fc.key, class: 'tmp' }, catName(fc)));
  $('qCat').value = fc ? fc.key : '';
  $('qCat').classList.toggle('on', !!$('qCat').value);
  if (v.sources?.length) {
    state.selected = v.sources.filter(k => SOURCES[k]);
    renderSourcePills();
  }
  renderPricePresets();
}

$('form').addEventListener('submit', e => { e.preventDefault(); runSearch(); });
$('sort').addEventListener('change', renderResults);

const priceOf = v => ({ min: v.min, max: v.max });

// override：素人字詞搜尋時傳入 { multi: [...] } 或 { query, sources, naive }，否則用表單內容
// stay：true 表示在背景重新搜尋，不切換分頁
async function runSearch(override, { stay = false } = {}) {
  const v = { ...formValues(), ...(override || {}) };
  const subs = v.multi || [{ query: v.query, sources: v.sources }];
  if (!v.multi && !v.query) return;
  if (!v.multi && !v.sources.length) { flash($('sourcePills'), T`請至少選一個平台`); return; }
  // 選了分類：只在這個分類裡搜尋（用分類瀏覽的方式，各平台在對應分類裡找這個關鍵字）
  const cat = !v.multi && v.cat ? findCat(v.cat) : null;
  if (cat && !catSources(cat, v.sources, v.query).length) { flash($('qCat'), T`勾選的平台都沒有這個分類`); return; }
  const gen = ++state.gen;
  state.stale = false;
  // 快捷或追蹤帶入的價格：記下來，之後改價格時才會正確判斷「價格有沒有變」
  // （搜尋和分類瀏覽的價格各自獨立，這裡不影響分類瀏覽）
  if (!v.multi) state.lastPriceKey = `${v.min || ''}|${v.max || ''}`;
  // 上一次的「載入更多」還在跑也不管它，新的搜尋重新開始
  state.loadingMore = false;
  $('moreLoading').hidden = true;
  delete $('more').dataset.autoAt;
  if (!stay) showTab('results');
  setHome(false);
  if (!v.multi) $('q').value = v.query;
  renderLinks(v.multi ? '' : v.query);
  state.query = { v, override };
  state.rawItems = [];
  state.items = [];
  state.paging = {};
  state.onlySource = null;
  state.onlyDeals = false;
  state.naive = !!v.naive;
  state.hist = null;
  state.histKey = !v.multi && !v.naive && v.query ? histKey(v.query, cat?.key) : null;
  const allSources = cat ? catSources(cat, v.sources, v.query) : [...new Set(subs.flatMap(s => s.sources))];
  state.progress = Object.fromEntries(allSources.map(k => [k, { status: 'loading', count: 0 }]));
  renderStatus();
  $('emptyResults').hidden = true;
  $('more').hidden = true;
  $('results').replaceChildren(...skeletons(10));

  const onProgress = (k, p) => {
    if (state.gen !== gen) return;
    state.progress[k] = p;
    renderStatus();
  };
  // isStale：你已經開始了新的搜尋時，舊的這次就不用再讀了（不開框架、不開視窗）
  // fresh：自己按的搜尋不用 5 分鐘內的舊結果，剛上架的才看得到；改價格等條件時（stay）可以重用
  const opts = { price: priceOf(v), used: v.used, fresh: !stay, isStale: () => state.gen !== gen };
  let res;
  if (v.multi) res = await searchMulti(subs, onProgress, opts);
  else if (cat) res = await browseAll(cat, v.sources, onProgress, { ...opts, q: v.query });
  else res = await searchAll(v.query, v.sources, onProgress, opts);
  if (state.gen !== gen) return;
  state.rawItems = res.items;
  state.paging = v.multi ? {} : (res.paging || {});
  applySearchFilters();
  refreshBids(gen);
  if (state.histKey) recordHist(gen);
  if (!override) { try { localStorage.setItem('lastForm', JSON.stringify(v)); } catch {} }
}

function applySearchFilters() {
  if (!state.query) return;
  const v = { ...state.query.v, ...formFiltersNow() };
  state.items = applyFilters(state.rawItems, v).filter(i => !state.hidden.has(i.id));
  renderResults();
}

// 用同一組條件重新搜尋（價格、eBay 設定改了時），不切換分頁。
// 用的是上次搜尋的關鍵字，不是搜尋框裡還沒送出的文字。
function refreshSearch() {
  if (!state.query) return;
  const { v, override } = state.query;
  runSearch(override || { query: v.query, sources: v.sources, strict: v.strict, cat: v.cat }, { stay: true });
}
// 搜尋結果分頁正在顯示就馬上重搜，否則等回到該分頁再搜
function refreshSearchWhenVisible() {
  if ($('tab-results').hidden) state.stale = true;
  else refreshSearch();
}

// 不需要重新抓資料、只要重新篩選的條件
function formFiltersNow() {
  return { min: $('min').value.trim(), max: $('max').value.trim(), exclude: $('exclude').value.trim(), shipOnly: $('shipOnly').checked };
}

async function loadMoreResults() {
  if (!state.query || state.loadingMore) return;
  const { v } = state.query;
  const keys = Object.entries(state.paging).filter(([, p]) => !p.done).map(([k]) => k);
  if (!keys.length) return;
  state.loadingMore = true;
  const gen = state.gen;
  [...new Set(keys.map(taskSource))].forEach(k => { state.progress[k] = { ...state.progress[k], status: 'loading' }; });
  renderStatus();
  $('more').hidden = true;
  $('moreLoading').hidden = false;
  const start = Object.fromEntries(keys.map(k => [k, state.paging[k].next]));
  const onP = (k, p) => {
    if (state.gen !== gen) return;
    state.progress[k] = { ...p, status: p.status };
    renderStatus();
  };
  const mopts = { price: priceOf({ ...v, ...formFiltersNow() }), used: v.used, start, isStale: () => state.gen !== gen };
  const cat = v.cat ? findCat(v.cat) : null;
  const res = cat
    ? await browseAll(cat, [...new Set(keys.map(taskSource))], onP, { ...mopts, q: v.query })
    : await searchAll(v.query, keys, onP, mopts);
  if (state.gen !== gen) return; // 期間開始了新的搜尋：不要動新搜尋的狀態
  state.loadingMore = false;
  $('moreLoading').hidden = true;
  const seen = new Set(state.rawItems.map(i => i.id));
  state.rawItems.push(...res.items.filter(i => !seen.has(i.id)));
  Object.assign(state.paging, res.paging);
  applySearchFilters();
  refreshBids(gen);
  if (state.histKey) recordHist(gen);
}

// 個人行情紀錄：讀出這個關鍵字累積的價格當行情；沒有設價格範圍時，把這次看到的價格加進去
// （設了價格範圍的結果只是一部分，加進去會讓行情偏掉）
async function recordHist(gen) {
  const key = state.histKey;
  const { priceHist = {} } = await store.get('priceHist');
  let entry = priceHist[key];
  const f = formFiltersNow();
  if (!f.min && !f.max && state.items.length) {
    entry = addToHist(entry, mainItems(mergeDupes(state.items), state.query?.v.query)); // 同一件商品刊在兩個平台只算一次，配件不記
    await store.set({ priceHist: pruneHist({ ...priceHist, [key]: entry }) });
  }
  if (state.gen !== gen || state.histKey !== key) return;
  state.hist = histRef(entry);
  renderResults();
}

// Marktplaats / 2dehands 的「出價」商品：到商品頁讀最低出價、最高出價，讀到就更新畫面
function refreshBids(gen) {
  checkBids(state.rawItems, () => { if (state.gen === gen) applySearchFilters(); }, 40, () => state.gen !== gen);
}
$('more').addEventListener('click', loadMoreResults);

function renderLinks(q) {
  const box = $('links');
  box.replaceChildren();
  if (!q) return;
  box.append(el('span', {}, T`其他平台（開新分頁）：`));
  for (const s of [...LINK_SITES].sort((a, b) => countryRank(a.cc) - countryRank(b.cc))) {
    box.append(el('a', { href: s.url(q), target: '_blank', rel: 'noopener', title: countryName(s.cc) }, ccBadge(s.cc), s.name, icon('ext', 'ico tiny')));
  }
}

function statusChips(progress, items, onlySource, onPick) {
  const counts = {};
  items.forEach(i => { counts[i.source] = (counts[i.source] || 0) + 1; });
  // 還有平台在讀取時，結果還沒合併，先顯示各平台抓到的件數
  const anyLoading = Object.values(progress).some(p => p.status === 'loading');
  return Object.entries(progress).map(([k, p]) => {
    const s = SOURCES[k];
    let text;
    if (p.status === 'loading') text = T`讀取中…`;
    else if (p.status === 'error') text = T`失敗`;
    else text = String(anyLoading && !items.length ? (p.count ?? 0) : (counts[s.name] ?? 0));
    const active = onlySource === s.name;
    return el('button', {
      type: 'button',
      class: `chip status-${p.status}${active ? ' active' : ''}`,
      style: `--c:${s.color}`,
      title: p.status === 'error' ? p.error : (active ? T`顯示全部` : T`只看 ${s.name}`),
      onclick: () => { if (p.status === 'loading') return; onPick(active ? null : s.name); },
    }, el('span', { class: 'dot' }), s.name, el('b', {}, text));
  });
}

// 失敗的平台：只顯示一行摘要，點一下才展開原因
function renderErrors(progress, box) {
  const errs = Object.entries(progress).filter(([, p]) => p.status === 'error');
  box.hidden = !errs.length;
  if (!errs.length) { box.replaceChildren(); return; }
  const open = box.dataset.open === '1';
  const names = errs.map(([k]) => SOURCES[k].name).join(getLang() === 'en' ? ', ' : '、');
  // 原因裡提到的網站（例如 vatera.hu）做成可以點的連結，點了在新分頁打開
  const linkify = text => text.split(/((?:www\.)?(?:vatera\.hu|vinted\.nl|ebay\.de))/).map((part, i) =>
    i % 2 ? el('a', { href: 'https://' + (part.startsWith('www.') ? part : 'www.' + part) + '/', target: '_blank', rel: 'noopener' }, part) : part);
  box.replaceChildren(
    el('button', { type: 'button', class: 'err-sum', onclick: () => { box.dataset.open = open ? '' : '1'; renderErrors(progress, box); } },
      el('span', { class: 'err-dot' }), T`${names} 讀取失敗`, el('span', { class: 'err-more' }, open ? T`收起` : T`看原因`)),
    ...(open ? [el('div', { class: 'errors' }, errs.map(([k, p]) => el('div', {}, linkify(T`${SOURCES[k].name}：${p.error}`))))] : []),
  );
}

function renderStatus() {
  $('status').replaceChildren(...statusChips(state.progress, state.items, state.onlySource, name => { state.onlySource = name; renderResults(); }));
  const extra = $('statusExtra');
  extra.replaceChildren();

  // 行情資訊與「只看疑似便宜」
  const done = Object.values(state.progress).every(p => p.status !== 'loading');
  if (done && state.items.length) {
    if (state.naive) {
      extra.append(el('span', { class: 'market' }, T`素人字詞搜尋：只標示素人線索`));
    } else if (state.threshold && state.deals.median != null) {
      const nDeals = Object.values(state.deals.flags).filter(f => f.kind === 'deal').length;
      extra.append(
        state.deals.hist
          ? el('span', { class: 'market first', title: T`根據你搜尋這個關鍵字時看過的 ${state.deals.n} 件商品計算（保留 ${HIST_DAYS} 天，不含配件），有運費或手續費資料的用總價` },
            T`行情中位數 ${eurRound(state.deals.median)}（累積 ${state.deals.n} 件）`)
          : el('span', { class: 'market first', title: T`根據 ${state.deals.n} 件有標價、非拍賣、非故障、非配件的商品計算，有運費或手續費資料的用總價` },
            T`行情中位數 ${eurRound(state.deals.median)}`),
        el('button', {
          type: 'button',
          class: 'chip deal-toggle' + (state.onlyDeals ? ' active' : ''),
          disabled: !nDeals,
          onclick: () => { state.onlyDeals = !state.onlyDeals; renderResults(); },
        }, T`只看疑似便宜`, el('b', {}, String(nDeals))),
      );
    } else if (state.threshold) {
      extra.append(el('span', { class: 'market' }, T`有標價的商品太少，無法估算行情`));
    }
  }
  extra.hidden = !extra.childNodes.length;
  renderErrors(state.progress, $('statusErr'));
}

function sortItems(items, mode, flags = {}) {
  const arr = [...items];
  if (mode === 'deal') {
    const pct = i => (flags[i.id]?.kind === 'deal' ? flags[i.id].pct : -1);
    return sortNewest(arr).sort((a, b) => pct(b) - pct(a));
  }
  if (mode === 'asc' || mode === 'desc') {
    const dir = mode === 'asc' ? 1 : -1;
    return arr.sort((a, b) => {
      const pa = cmpPrice(a), pb = cmpPrice(b);
      if (pa == null) return 1;
      if (pb == null) return -1;
      return (pa - pb) * dir;
    });
  }
  return sortNewest(arr);
}

function renderResults() {
  // 行情以「目前所有平台的結果」計算，不受「只看某平台」影響。
  // 素人字詞搜尋型號混雜，改用分類瀏覽的標示方式（素人線索）
  const merged = mergeDupes(state.items);
  state.deals = state.naive
    ? { median: null, n: 0, flags: computeBrowseFlags(merged).flags }
    : computeDeals(merged, state.threshold, state.hist, state.query?.v.query);
  renderStatus();
  let items = sortItems(merged, $('sort').value, state.deals.flags);
  if (state.onlySource) items = items.filter(i => fromSource(i, state.onlySource));
  if (state.onlyDeals) items = items.filter(i => state.deals.flags[i.id]?.kind === 'deal');
  $('results').replaceChildren(...items.map(it => card(it, { flag: state.deals.flags[it.id], matched: state.naive ? it.matchedQuery : null })));
  const done = Object.values(state.progress).every(p => p.status !== 'loading');
  $('emptyResults').hidden = items.length > 0 || !done;
  if (!items.length && done && Object.keys(state.progress).length) {
    $('emptyResults').replaceChildren(el('p', {}, T`沒有符合的結果`), el('p', { class: 'sub' }, T`試試放寬價格、減少排除字詞，或取消「標題須含關鍵字」。`));
  }
  const more = Object.values(state.paging).some(p => !p.done);
  $('more').hidden = !more || !done || state.loadingMore;
}

// 只看某個平台：合併的卡片只要其中一個平台符合就顯示
const fromSource = (i, name) => i.source === name || !!i.alsoOn?.some(a => a.source === name);

// 照片左上的平台標籤；同一件商品也刊在別的平台時，一起列出
function srcTag(it) {
  const more = it.alsoOn || [];
  return el('span', { class: 'tag', style: `--c:${colorOf(it.source)}`, title: more.length ? T`同一件商品也刊登在 ${more.map(a => a.source).join('、')}` : null },
    el('i'), it.source,
    ...more.map(a => [el('span', { class: 'tag-plus' }, '+'), el('i', { style: `background:${colorOf(a.source)}` }), a.source]));
}

// 收藏降價：劃掉的原價和「降價 x%」（已售出的不標）
function dropEls(it) {
  if (!(it.priceWas > it.price) || it.soldAt) return null;
  const pct = Math.round((1 - it.price / it.priceWas) * 100);
  return [el('s', { class: 'was', title: T`原本的價格` }, eurRound(it.priceWas)), el('span', { class: 'badge-drop' }, T`降價 ${pct}%`)];
}

// ---------- 看過的商品：點過的卡片變淡、標上「看過」（記住 90 天、最多 5000 件） ----------
const SEEN_DAYS = 90, SEEN_MAX = 5000;
async function markSeen(it, node) {
  if (!state.markSeen) return;
  const t = Date.now();
  const ids = [it.id, ...(it.alsoOn || []).map(a => a.id)].filter(id => !state.seen.has(id));
  if (!ids.length) return;
  ids.forEach(id => state.seen.set(id, t));
  node?.classList.add('seen');
  const { seenIds = {} } = await store.get('seenIds');
  for (const id of ids) seenIds[id] = t;
  const kept = Object.entries(seenIds).filter(([, v]) => t - v < SEEN_DAYS * 86400e3).sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX);
  await store.set({ seenIds: Object.fromEntries(kept) });
}

// ---------- 隱藏商品：之後搜尋、分類瀏覽、新上架都不再出現（最多記 2000 件） ----------
async function hideItem(it, node) {
  const t = Date.now();
  const ids = [it.id, ...(it.alsoOn || []).map(a => a.id)];
  const { hiddenItems = {} } = await store.get('hiddenItems');
  for (const id of ids) hiddenItems[id] = { t, title: it.title, source: it.source, url: it.url };
  const kept = Object.fromEntries(Object.entries(hiddenItems).sort((a, b) => b[1].t - a[1].t).slice(0, 2000));
  ids.forEach(id => state.hidden.set(id, kept[id]));
  await store.set({ hiddenItems: kept });
  node?.remove();
  const short = it.title.length > 36 ? it.title.slice(0, 35) + '…' : it.title;
  toast(T`已隱藏「${short}」`, T`復原`, () => unhide(ids));
}
async function unhide(ids) {
  const { hiddenItems = {} } = await store.get('hiddenItems');
  for (const id of ids || Object.keys(hiddenItems)) { delete hiddenItems[id]; state.hidden.delete(id); }
  await store.set({ hiddenItems: ids ? hiddenItems : {} });
  refreshLists();
}
// 隱藏 / 恢復之後重畫各個清單
function refreshLists() {
  if (state.query) applySearchFilters();
  if (bState.cat) renderBrowse();
  renderNew(false);
}

// 畫面下方的小提示，可以帶一個按鈕（例如「復原」），6 秒後自動消失
function toast(msg, actionLabel, onAction) {
  let box = $('toast');
  if (!box) { box = el('div', { id: 'toast', role: 'status' }); document.body.append(box); }
  clearTimeout(toast.timer);
  box.replaceChildren(el('span', {}, msg),
    actionLabel ? el('button', { type: 'button', onclick: () => { box.classList.remove('show'); onAction(); } }, actionLabel) : null);
  box.classList.add('show');
  toast.timer = setTimeout(() => box.classList.remove('show'), 6000);
}

// ---------- 運費估算：外國平台的商品，寄一個小包裹到你設定的國家大約多少 ----------
function shipEst(it) {
  if (!state.homeCc || it.total != null || it.shipping === 'no' || it.soldAt) return null;
  const s = srcByName(it.source);
  const n = s && !s.multi && s.cc !== 'EU' ? shipEstimate(s.cc, state.homeCc) : null;
  return n ? T`寄到${countryName(state.homeCc)}約 € ${n}（估）` : null;
}
const SHIP_TIP = () => T`用郵局寄一個小包裹（約 2 公斤以內，例如一台相機）的大約運費，實際看賣家和包裹大小；不少賣家只寄國內，要先問。`;

// 商品照片：一般螢幕用中圖、Retina 用大圖；讀不到就退回平台原本的縮圖
function photo(it, lazy = true) {
  const p = cardPhoto(it);
  if (!p) return null;
  const img = el('img', { src: p.src, alt: '', referrerpolicy: 'no-referrer', ...(lazy ? { loading: 'lazy' } : {}) });
  if (p.big !== p.src) img.srcset = `${p.src} 1x, ${p.big} 2x`;
  img.addEventListener('error', () => { img.removeAttribute('srcset'); if (it.image && it.image !== p.src) img.src = it.image; }, { once: true });
  return img;
}

function card(it, opts = {}) {
  const fav = state.favIds.has(it.id);
  const star = el('button', {
    type: 'button',
    class: 'star' + (fav ? ' on' : ''),
    title: fav ? T`取消收藏` : T`加入收藏`,
    onclick: e => { e.preventDefault(); e.stopPropagation(); toggleFav(it); },
  }, icon(fav ? 'star' : 'star-o'));

  const flag = opts.flag || it.deal;
  let badge = null;
  if (it.soldAt) badge = el('span', { class: 'badge-sold', title: T`網站上已經賣掉了` }, T`已售出`);
  else if (flag?.kind === 'deal') badge = el('span', { class: 'badge-deal', title: T`比這次搜尋結果的中位數價格便宜` }, T`低於行情 ${flag.pct}%`);
  else if (flag?.kind === 'naive') badge = el('span', { class: 'badge-naive', title: T`標題用了「${flag.word}」這類不懂行情的賣家常用的字` }, T`素人用語`);
  else if (flag?.kind === 'nobrand') badge = el('span', { class: 'badge-soft', title: T`標題沒寫品牌，可能是賣家不清楚自己在賣什麼，值得點進去看照片` }, T`未寫品牌`);
  else if (flag?.kind === 'odd') badge = el('span', { class: 'badge-muted', title: T`比行情便宜太多，多半是配件或說明書` }, T`異常低價`);
  else if (flag?.kind === 'parts') badge = el('span', { class: 'badge-muted', title: T`標題提到故障或零件` }, T`故障 / 零件`);

  const meta = [it.source === 'Vinted' ? vintedCond(it.location) : it.location, it.dateLabel].filter(Boolean).join(' · ');
  const ship = shipEst(it);
  const seen = !opts.fav && state.markSeen && state.seen.has(it.id);
  const cls = ['card', flag?.kind === 'deal' && !it.soldAt ? 'is-deal' : '', it.soldAt ? 'is-sold' : '', seen ? 'seen' : ''].filter(Boolean).join(' ');
  const hide = opts.fav ? null : el('button', {
    type: 'button', class: 'hide-btn', title: T`隱藏這件商品`, 'aria-label': T`隱藏這件商品`,
    onclick: e => { e.preventDefault(); e.stopPropagation(); hideItem(it, node); },
  }, icon('eye-off'));
  const node = el('a', { class: cls, href: it.url, target: '_blank', rel: 'noopener' },
    el('div', { class: 'img' },
      photo(it),
      srcTag(it),
      opts.fav ? null : el('span', { class: 'seen-tag' }, T`看過`),
      hide,
      star,
    ),
    el('div', { class: 'body' },
      // 價格和標記同一行；總價或當地價格一行小字
      el('div', { class: 'price-row' }, el('span', { class: 'price' }, it.priceLabel), dropEls(it), badge),
      it.total != null ? el('div', { class: 'total', title: it.totalNote || '' }, T`總價約 € ${fmt(it.total)}`) : null,
      it.localLabel ? el('div', { class: 'total', title: T`依歐洲央行匯率換算` }, T`當地價格 ${it.localLabel}`) : null,
      el('div', { class: 'title' }, it.title),
      // 列表模式才顯示：平台名稱和標示放在文字列
      el('div', { class: 'list-tags' },
        el('span', { class: 'src-inline', style: `--c:${colorOf(it.source)}` }, it.source),
        badge ? badge.cloneNode(true) : null,
        meta ? el('span', { class: 'li-meta' }, meta) : null,
        it.extra ? el('span', { class: 'li-meta' + (it.shipping === 'no' ? ' pickup' : '') }, it.extra) : null,
      ),
      // 地點、上架時間、可否寄送放同一行
      meta || it.extra ? el('div', { class: 'meta' }, meta || null, meta && it.extra ? ' · ' : null,
        it.extra ? el('span', { class: it.shipping === 'no' ? 'pickup' : '' }, it.extra) : null) : null,
      // 運費放最下面，每張卡片的標題才會對齊
      ship ? el('div', { class: 'ship-est', title: SHIP_TIP() }, ship) : null,
      opts.matched ? el('div', { class: 'meta q' }, T`字詞：${opts.matched}`) : null,
      opts.query ? el('div', { class: 'meta q' }, T`追蹤：${opts.query}`) : null,
      opts.note ? el('div', { class: 'note-line' }, T`備註：${opts.note}`) : null,
    ),
    // 列表模式的欄位：平台、價格、上架時間
    listSite(it),
    el('div', { class: 'lc-price' },
      el('b', {}, it.priceLabel),
      it.priceWas > it.price ? el('small', { class: 'was-line' }, T`原價 ${eurRound(it.priceWas)}`) : null,
      it.total != null ? el('small', { title: it.totalNote || '' }, T`總價約 € ${fmt(it.total)}`) : null,
      it.localLabel ? el('small', {}, T`當地價格 ${it.localLabel}`) : null,
      ship ? el('small', { class: 'ship-est', title: SHIP_TIP() }, ship) : null),
    listDate(it),
  );
  // 點開（包括按滑鼠中鍵開新分頁）就記成看過
  node.addEventListener('click', () => markSeen(it, node));
  node.addEventListener('auxclick', e => { if (e.button === 1) markSeen(it, node); });
  cardData.set(node, { it, badge });
  return node;
}

const srcByName = name => Object.values(SOURCES).find(s => s.name === name);
function listSite(it) {
  const s = srcByName(it.source);
  return el('div', { class: 'lc-site' }, s ? ccBadge(s.cc) : null, el('span', {}, [it.source, ...(it.alsoOn || []).map(a => a.source)].join(' + ')));
}
function listDate(it) {
  if (it.ts) {
    return el('div', { class: 'lc-date' },
      el('span', {}, new Date(it.ts).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' })),
      el('small', {}, relTime(it.ts)));
  }
  return el('div', { class: 'lc-date' }, el('span', {}, it.dateLabel || '–'));
}

// ---------- 檢視方式：格狀 / 列表（每個列出商品的分頁都可以切換） ----------
const cardData = new WeakMap();
const VIEW_LISTS = ['results', 'bResults', 'newList'];
// 列表模式上方的欄位標題；點價格、上架時間可以排序
const LIST_HEADS = { results: 'sort', bResults: 'bSort', newList: null, favList: 'favSort' };

function listHead(id) {
  const sortSel = LIST_HEADS[id] ? $(LIST_HEADS[id]) : null;
  const mode = sortSel?.value;
  const sortBtn = (label, cls, next, isOn, arrow) => sortSel
    ? el('button', { type: 'button', class: cls + (isOn ? ' on' : ''), onclick: () => { sortSel.value = next; sortSel.dispatchEvent(new Event('change')); } },
      label, isOn ? el('span', { class: 'arrow' }, arrow) : null)
    : el('span', { class: cls }, label);
  const priceNext = mode === 'asc' ? 'desc' : 'asc';
  const dateMode = id === 'favList' ? 'time' : 'new';
  return [
    el('span', {}, T`商品`), el('span', {}, ''),
    el('span', {}, T`平台`),
    sortBtn(T`價格`, 'lh-price', priceNext, mode === 'asc' || mode === 'desc', mode === 'asc' ? '▲' : '▼'),
    sortBtn(id === 'favList' ? T`收藏時間` : T`上架時間`, 'lh-date', dateMode, mode === dateMode, '▼'),
  ];
}
function renderListHeads() {
  for (const id of [...VIEW_LISTS, 'favList']) {
    const list = $(id);
    let head = list.previousElementSibling;
    if (!head?.classList.contains('list-head')) { head = el('div', { class: 'list-head', role: 'presentation' }); list.before(head); }
    const show = state.view === 'list' && list.classList.contains('list') && list.childElementCount > 0 && !list.querySelector('.empty');
    head.classList.toggle('show', show);
    if (show) {
      const cells = listHead(id);
      // 第一欄（圖片）和第二欄（標題）合併成「商品」
      head.replaceChildren(cells[0], cells[2], cells[3], cells[4]);
      head.firstChild.style.gridColumn = '1 / 3';
    }
  }
}

function applyView(view) {
  state.view = view;
  VIEW_LISTS.forEach(id => $(id).classList.toggle('list', view === 'list'));
  document.querySelectorAll('.viewtoggle:not([data-scope]) button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  renderListHeads();
}
document.querySelectorAll('.viewtoggle:not([data-scope]) button').forEach(b => b.addEventListener('click', () => {
  applyView(b.dataset.view);
  store.set({ viewMode: b.dataset.view });
}));
// 收藏有自己的檢視設定，預設列表（可以直接寫備註）
function applyFavView(view) {
  state.favView = view;
  document.querySelectorAll('.viewtoggle[data-scope=favs] button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
}
document.querySelectorAll('.viewtoggle[data-scope=favs] button').forEach(b => b.addEventListener('click', () => {
  applyFavView(b.dataset.view);
  store.set({ favView: b.dataset.view });
  renderFavs();
}));
// 清單內容變了（重新搜尋、載入更多）就更新欄位標題
for (const id of [...VIEW_LISTS, 'favList']) new MutationObserver(() => renderListHeads()).observe($(id), { childList: true });
['sort', 'bSort', 'favSort'].forEach(id => $(id).addEventListener('change', renderListHeads));

// ---------- 往下捲到底自動載入更多 ----------
// 「載入更多」按鈕出現在畫面上時自動按下去，不用一直點
const autoMore = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const btn = e.target.querySelector('button');
    if (!btn || btn.hidden || btn.disabled || e.target.closest('section').hidden) continue;
    // 上一次自動載入沒有多出任何商品（例如平台讀取失敗）：不要一直自動重試，改成你自己按
    const list = e.target.previousElementSibling?.classList.contains('grid') ? e.target.previousElementSibling : e.target.parentElement.querySelector('.grid');
    const n = String(list?.childElementCount ?? 0);
    if (btn.dataset.autoAt === n) continue;
    btn.dataset.autoAt = n;
    btn.click();
  }
}, { rootMargin: '0px 0px 600px 0px' });
['more', 'bMore'].forEach(id => autoMore.observe($(id).parentElement));
// 按鈕從隱藏變成顯示時，如果已經在畫面上，IntersectionObserver 不會再通知：重新觀察一次
for (const id of ['more', 'bMore']) {
  new MutationObserver(() => {
    if (!$(id).hidden) { autoMore.unobserve($(id).parentElement); autoMore.observe($(id).parentElement); }
  }).observe($(id), { attributes: true, attributeFilter: ['hidden'] });
}

// ---------- 收藏 ----------
async function loadFavs() {
  const { favorites = [] } = await store.get('favorites');
  state.favIds = new Set(favorites.map(f => f.id));
  $('favCount').textContent = favorites.length || '';
  return favorites;
}

async function toggleFav(it) {
  const favorites = await loadFavs();
  const next = state.favIds.has(it.id)
    ? favorites.filter(f => f.id !== it.id)
    : [{ ...it, note: '', savedAt: Date.now() }, ...favorites];
  await store.set({ favorites: next });
  await loadFavs();
  // 只更新星號，不重畫整頁
  document.querySelectorAll('.card').forEach(c => {
    if (c.getAttribute('href') !== it.url) return;
    const b = c.querySelector('.star');
    const on = state.favIds.has(it.id);
    b.classList.toggle('on', on);
    b.title = on ? T`取消收藏` : T`加入收藏`;
    b.replaceChildren(icon(on ? 'star' : 'star-o'));
  });
  if (!$('tab-favs').hidden) renderFavs();
}

const dropPct = f => (f.priceWas > f.price && !f.soldAt ? 1 - f.price / f.priceWas : 0);
const FAV_FILTERS = { all: () => true, drop: f => dropPct(f) > 0, sold: f => !!f.soldAt };

// 收藏頁上方的篩選：全部 / 降價 / 已售出（有降價或已售出的收藏才顯示）
function renderFavFilter(all) {
  const n = k => all.filter(FAV_FILTERS[k]).length;
  const counts = { all: all.length, drop: n('drop'), sold: n('sold') };
  if (!counts[state.favFilter]) state.favFilter = 'all';
  const box = $('favFilter');
  box.hidden = !counts.drop && !counts.sold;
  const labels = { all: T`全部`, drop: T`降價`, sold: T`已售出` };
  box.replaceChildren(...['all', 'drop', 'sold'].filter(k => k === 'all' || counts[k]).map(k => el('button', {
    type: 'button', class: 'chip' + (state.favFilter === k ? ' active' : ''), 'aria-pressed': String(state.favFilter === k),
    onclick: () => { state.favFilter = k; renderFavs(); },
  }, labels[k], el('b', {}, String(counts[k])))));
  $('favClearSold').hidden = !counts.sold;
  $('favClearSold').textContent = T`清除已售出（${counts.sold}）`;
}

async function renderFavs() {
  const all = await loadFavs();
  renderFavFilter(all);
  let favs = all.filter(FAV_FILTERS[state.favFilter]);
  const mode = $('favSort').value;
  if (mode === 'drop') favs = [...favs].sort((a, b) => dropPct(b) - dropPct(a));
  else if (mode !== 'time') {
    const dir = mode === 'asc' ? 1 : -1;
    favs = [...favs].sort((a, b) => cmpPrice(a) == null ? 1 : cmpPrice(b) == null ? -1 : (cmpPrice(a) - cmpPrice(b)) * dir);
  }
  // 已售出的排最後
  favs = [...favs.filter(f => !f.soldAt), ...favs.filter(f => f.soldAt)];
  const list = $('favList');
  renderRemoved();
  // 格狀：用跟搜尋結果一樣的卡片；列表：每件一列，可以直接寫備註
  const gridView = state.favView === 'grid' && favs.length;
  list.className = gridView ? 'grid favgrid' : 'favlist';
  if (gridView) {
    list.replaceChildren(...favs.map(f => card(f, { note: f.note, fav: true })));
    return;
  }
  if (!favs.length) {
    list.replaceChildren(el('div', { class: 'empty' }, el('p', {}, T`還沒有收藏`), el('p', { class: 'sub' }, T`在搜尋結果點商品圖片右上角的星號就能收藏。`)));
    return;
  }
  list.replaceChildren(...favs.map(f => {
    let timer;
    const note = el('textarea', {
      placeholder: T`備註：例如快門慢速不準、可議價到 €600、要問有沒有霉…`,
      rows: 1,
      oninput: e => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const { favorites = [] } = await store.get('favorites');
          await store.set({ favorites: favorites.map(x => x.id === f.id ? { ...x, note: e.target.value } : x) });
        }, 400);
      },
    });
    note.value = f.note || '';
    // 沒寫備註的只留一行「＋ 加備註」，點了才出現輸入框；清空後離開又收起來
    const addNote = el('button', { type: 'button', class: 'add-note', onclick: () => { addNote.hidden = true; note.hidden = false; note.focus(); } }, T`＋ 加備註`);
    note.hidden = !note.value;
    addNote.hidden = !note.hidden;
    note.addEventListener('blur', () => { if (!note.value.trim()) { note.hidden = true; addNote.hidden = false; } });
    const ship = shipEst(f);
    return el('div', { class: 'fav' + (f.soldAt ? ' sold' : '') },
      el('a', { class: 'thumb', href: f.url, target: '_blank', rel: 'noopener' }, photo(f)),
      el('div', { class: 'info' },
        el('div', { class: 'head' },
          el('span', { class: 'tag inline', style: `--c:${colorOf(f.source)}` }, f.source),
          el('a', { class: 'title', href: f.url, target: '_blank', rel: 'noopener' }, f.title),
        ),
        el('div', { class: 'price' }, f.priceLabel, f.soldAt ? el('span', { class: 'badge-sold' }, T`已售出`) : null, dropEls(f),
          f.total != null ? el('span', { class: 'total inline' }, T`總價約 € ${fmt(f.total)}`) : null,
          f.localLabel ? el('span', { class: 'total inline' }, T`當地價格 ${f.localLabel}`) : null,
          ship ? el('span', { class: 'total inline ship-est', title: SHIP_TIP() }, ship) : null),
        el('div', { class: 'meta' }, [f.location, f.extra, T`收藏於 ${new Date(f.savedAt).toLocaleDateString(locale())}`,
          f.soldAt ? T`${new Date(f.soldAt).toLocaleDateString(locale())} 發現已售出` : ''].filter(Boolean).join(' · ')),
        addNote,
        note,
      ),
      el('button', { type: 'button', class: 'ghost small icon-only', title: T`移除收藏`, onclick: () => toggleFav(f) }, icon('x')),
    );
  }));
}
$('favSort').addEventListener('change', renderFavs);
$('favClearSold').addEventListener('click', async () => {
  const n = await clearSold();
  renderFavs();
  if (n) $('favCheckStatus').textContent = T`已清除 ${n} 件已售出的收藏，30 天內可以在「最近自動移除」放回`;
});

// ---------- 收藏：自動移除已下架的商品 ----------
async function renderRemoved() {
  const { favRemoved = [] } = await store.get('favRemoved');
  const box = $('favRemovedBox');
  box.hidden = !favRemoved.length;
  $('favRemovedCount').textContent = favRemoved.length;
  $('favRemovedList').replaceChildren(...favRemoved.map(f => el('div', { class: 'fav gone' },
    el('a', { class: 'thumb', href: f.url, target: '_blank', rel: 'noopener' }, photo(f)),
    el('div', { class: 'info' },
      el('div', { class: 'head' },
        el('span', { class: 'tag inline', style: `--c:${colorOf(f.source)}` }, f.source),
        el('a', { class: 'title', href: f.url, target: '_blank', rel: 'noopener' }, f.title),
      ),
      el('div', { class: 'price' }, f.priceLabel),
      el('div', { class: 'meta' }, [T`移除於 ${new Date(f.removedAt).toLocaleDateString(locale())}`, f.note ? T`備註：${f.note}` : ''].filter(Boolean).join(' · ')),
    ),
    el('button', { type: 'button', class: 'ghost small', onclick: async () => { await restoreFavorite(f.id); renderFavs(); } }, T`放回收藏`),
  )));
}

let favChecking = false;
async function runFavCheck(force) {
  if (favChecking) return;
  favChecking = true;
  const btn = $('favCheck'), status = $('favCheckStatus');
  btn.disabled = true;
  status.textContent = T`正在檢查收藏是否還在…`;
  let r = null;
  try {
    r = await checkFavorites({ force, limit: force ? 200 : 40, gap: 400,
      onProgress: (i, n) => { status.textContent = T`正在檢查收藏是否還在… ${i}/${n}`; } });
    if (r.busy) status.textContent = T`背景正在檢查，稍後再看`;
    else if (!r.checked) status.textContent = force ? T`沒有需要檢查的收藏` : '';
    else {
      const parts = [
        r.removed.length ? T`移除 ${r.removed.length} 件已下架的商品` : '',
        r.sold?.length ? T`${r.sold.length} 件已售出` : '',
        r.dropped?.length ? T`${r.dropped.length} 件降價` : '',
      ].filter(Boolean);
      status.textContent = parts.length ? T`檢查了 ${r.checked} 件：${parts.join(getLang() === 'en' ? ', ' : '、')}` : T`檢查了 ${r.checked} 件，都還在`;
    }
  } catch (e) {
    status.textContent = T`檢查失敗：${e?.message || e}`;
  } finally {
    favChecking = false;
    btn.disabled = false;
    // 有移除才重畫，避免正在寫的備註被打斷
    if (r?.removed?.length || r?.dropped?.length || r?.sold?.length) renderFavs(); else renderRemoved();
  }
}
$('favCheck').addEventListener('click', () => runFavCheck(true));
$('favAuto').addEventListener('change', () => store.set({ favAutoRemove: $('favAuto').checked }));
store.get('favAutoRemove').then(({ favAutoRemove = true }) => { $('favAuto').checked = favAutoRemove; });

// 打開收藏頁時，上次檢查超過 1 小時就順便查一下到期的商品
async function maybeCheckFavs() {
  const { favAutoRemove = true, favCheckedAt = 0 } = await store.get(['favAutoRemove', 'favCheckedAt']);
  if (favAutoRemove && Date.now() - favCheckedAt > 3600e3) runFavCheck(false);
}

// ---------- 快捷搜尋 ----------
async function renderQuick() {
  const { quick = [] } = await store.get('quick');
  const box = $('quickList');
  if (!quick.length) {
    box.replaceChildren(el('span', { class: 'hint' }, T`還沒有快捷，搜尋後按「存成快捷」`));
    return;
  }
  box.replaceChildren(...quick.map((q, i) => {
    const qc = q.cat ? findCat(q.cat) : null;
    const extra = [qc ? catName(qc) : '', q.min || q.max ? `€${q.min || 0}–${q.max || '∞'}` : ''].filter(Boolean).join(' · ');
    return el('span', { class: 'qchip' },
      el('button', { type: 'button', class: 'qmain', title: T`套用並搜尋`, onclick: () => { fillForm(q); runSearch(); } }, q.query, extra ? el('small', {}, extra) : null),
      el('button', {
        type: 'button', class: 'qdel', title: T`刪除快捷`,
        onclick: async () => {
          const { quick = [] } = await store.get('quick');
          await store.set({ quick: quick.filter(x => !(x.query === q.query && (x.cat || '') === (q.cat || ''))) });
          renderQuick();
        },
      }, icon('x', 'ico tiny')),
    );
  }));
}

$('saveQuick').addEventListener('click', async () => {
  const v = formValues();
  if (!v.query) { $('q').focus(); return; }
  const { quick = [] } = await store.get('quick');
  const idx = quick.findIndex(q => q.query.toLowerCase() === v.query.toLowerCase() && (q.cat || '') === (v.cat || ''));
  if (idx >= 0) quick[idx] = v; else quick.push(v);
  await store.set({ quick });
  renderQuick();
  flash($('saveQuick'), T`已存`);
});

// ---------- 分類瀏覽 ----------
const bState = { cat: null, catObj: null, q: '', price: { min: '', max: '' }, priceKey: '|', raw: [], progress: {}, paging: {}, flags: {}, onlySource: null, onlyFlag: null, loading: false, gen: 0, watchAfter: null };

// 分類目錄裡的分類 + 使用者自訂分類
const findCat = key => CATEGORIES.find(c => c.key === key) || state.customCats.find(c => c.key === key) || null;
const catName = c => (c.custom ? c.name : tr(c.name));
// 「我的分類」：使用者自己挑的分類（目錄裡的或自訂的），可以自由加入、移除
const myCatList = () => state.myCats.map(findCat).filter(Boolean);
async function saveMyCats(keys) {
  state.myCats = [...new Set(keys)].filter(k => findCat(k));
  await store.set({ myCats: state.myCats });
}

// 搜尋框旁的分類選單：所有分類，或只在「我的分類」的某個分類裡搜尋
function renderQCat() {
  const sel = $('qCat');
  const cur = sel.value;
  const cats = myCatList().filter(c => !c.bargain);
  // 目前選著、但不在我的分類裡的分類（快捷帶進來的）保留在選單裡
  const extra = cur && !cats.some(c => c.key === cur) && findCat(cur);
  if (extra) cats.push(extra);
  const groups = CATALOG.map(g => [tr(g.name), cats.filter(c => c.group === g.key)]);
  groups.push([T`自訂分類`, cats.filter(c => c.custom)]);
  sel.replaceChildren(el('option', { value: '' }, T`所有分類`),
    ...groups.filter(([, list]) => list.length).map(([label, list]) => el('optgroup', { label }, ...list.map(c => el('option', { value: c.key }, catName(c))))));
  sel.value = cats.some(c => c.key === cur) ? cur : '';
  sel.classList.toggle('on', !!sel.value);
}
$('qCat').addEventListener('change', () => {
  $('qCat').classList.toggle('on', !!$('qCat').value);
  // 已經有關鍵字：換分類就直接重搜
  if ($('q').value.trim()) runSearch();
});

function renderCats() {
  renderQCat();
  const chips = myCatList().map(c => {
    const rm = el('button', { type: 'button', class: 'cat-rm', title: T`從我的分類移除`, 'aria-label': T`從我的分類移除`, onclick: e => { e.stopPropagation(); armRemove(rm, c); } }, icon('x', 'ico tiny'));
    return el('div', {
      class: 'cat' + (c.custom ? ' custom' : '') + (bState.cat === c.key ? ' on' : ''),
      role: 'button',
      tabindex: '0',
      title: c.custom ? T`關鍵字：${c.words.join(', ')}` : '',
      onclick: () => pickCat(c.key),
      onkeydown: e => {
        if (e.target !== e.currentTarget) return; // 在小按鈕上按 Enter 是那個按鈕的動作
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickCat(c.key); }
      },
    },
      icon(c.custom ? 'cat-custom' : c.ico, 'cat-ico'),
      el('strong', {}, catName(c)),
      el('small', {}, c.custom ? c.words.join(' · ') : tr(c.sub)),
      el('span', { class: 'cat-btns' },
        c.custom ? el('button', { type: 'button', class: 'cat-edit', title: T`編輯分類`, onclick: e => { e.stopPropagation(); openCatEditor(c); } }, icon('edit', 'ico tiny')) : null,
        rm),
    );
  });
  const add = el('button', { type: 'button', class: 'cat add', onclick: () => openPicker() },
    icon('plus', 'cat-ico'), el('strong', {}, T`從分類目錄加入`), el('small', {}, T`相機、音響、樂器、家具、服飾、單車…，對應到各平台自己的分類`));
  const custom = el('button', { type: 'button', class: 'cat add alt', onclick: () => openCatEditor(null) },
    icon('edit', 'cat-ico'), el('strong', {}, T`用關鍵字自訂`), el('small', {}, T`用自己的關鍵字建立分類，任何語言都可以`));
  $('catList').replaceChildren(...chips, add, custom);
  // 選了分類之後，分類卡片縮成一排小按鈕，商品可以直接看到
  $('catList').classList.toggle('compact', !!bState.cat);
  if (!bState.cat) showBrowseEmpty();
}

// 沒選分類時的提示
function showBrowseEmpty() {
  $('bEmpty').hidden = false;
  $('bEmpty').replaceChildren(icon('grid', 'empty-ico'), el('p', {}, state.myCats.length ? T`選一個分類開始瀏覽` : T`還沒有分類，按「從分類目錄加入」挑幾個常看的分類`));
}

// 移除要按兩次（第一次按鈕變成「移除？」，3 秒內再按一次才移除），避免誤刪
function armRemove(btn, c) {
  if (btn.dataset.armed) { removeMyCat(c.key); return; }
  btn.dataset.armed = '1';
  btn.replaceChildren(document.createTextNode(c.custom ? T`刪除？` : T`移除？`));
  btn.setAttribute('aria-label', c.custom ? T`再按一次刪除「${c.name}」` : T`再按一次從我的分類移除「${catName(c)}」`);
  btn.classList.add('armed');
  setTimeout(() => {
    if (!btn.isConnected) return;
    delete btn.dataset.armed;
    btn.classList.remove('armed');
    btn.setAttribute('aria-label', T`從我的分類移除`);
    btn.replaceChildren(icon('x', 'ico tiny'));
  }, 3000);
}

// 從「我的分類」移除。目錄裡的分類之後可以再加回來；自訂分類會一起刪掉。
// 追蹤清單裡用到這個分類的追蹤不受影響（追蹤自己存了分類內容）。
async function removeMyCat(key) {
  const c = findCat(key);
  // 編輯器正開著這個分類：一起關掉，不然按儲存會把刪掉的分類又存回來
  if (!$('catEditor').hidden && $('catEditor').dataset.key === key) closeCatEditor();
  if (c?.custom) state.customCats = state.customCats.filter(x => x.key !== key);
  await store.set({ customCats: state.customCats });
  await saveMyCats(state.myCats.filter(k => k !== key));
  if (bState.cat === key) resetBrowse();
  else renderCats();
  if (!$('catPicker').open) return;
  renderPicker();
}

// 回到還沒選分類的畫面
function resetBrowse() {
  bState.cat = null; bState.catObj = null; bState.gen++; bState.loading = false; bState.raw = []; bState.progress = {}; bState.paging = {};
  setBrowseQuery('');
  $('bSearch').hidden = true;
  $('bWatch').hidden = true;
  $('bMore').hidden = true;
  $('bMoreLoading').hidden = true;
  $('bResults').replaceChildren();
  renderCats();
  renderBrowse();
  showBrowseEmpty();
}

// ---------- 分類目錄（加入分類） ----------
const pk = { q: '', sel: null };
// 搜尋用的文字：中文、英文名稱、荷蘭文 / 德文原文和別名，去掉重音、不分大小寫
const foldText = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const catHay = c => foldText([c.name, tr(c.name), c.sub, tr(c.sub), c.kw, tr(catGroup(c.group)?.name || ''), catGroup(c.group)?.name].join(' '));
function pickerMatches(q) {
  const words = foldText(q).split(/\s+/).filter(Boolean);
  if (!words.length) return CATEGORIES;
  return CATEGORIES.filter(c => { const h = catHay(c); return words.every(w => h.includes(w)); });
}

function openPicker(q = '') {
  pk.q = q;
  pk.sel = null;
  $('pkQ').value = q;
  renderPicker();
  $('catPicker').showModal();
  $('pkQ').focus();
}
$('pkQ').addEventListener('input', () => { pk.q = $('pkQ').value; pk.sel = null; renderPicker(); });
$('pkQ').addEventListener('keydown', e => {
  // Enter：選第一個結果
  if (e.key === 'Enter') { e.preventDefault(); const first = pickerMatches(pk.q)[0]; if (first) { pk.sel = first.key; renderPicker(); } }
});
$('pkClose').addEventListener('click', () => $('catPicker').close());
// 點對話框外面（灰色背景）也關閉
$('catPicker').addEventListener('click', e => { if (e.target === $('catPicker')) $('catPicker').close(); });

function renderPicker() {
  const list = pickerMatches(pk.q);
  if (!list.some(c => c.key === pk.sel)) pk.sel = pk.q.trim() && list.length ? list[0].key : null;
  const item = c => el('button', {
    type: 'button',
    class: 'pk-item' + (pk.sel === c.key ? ' on' : ''),
    'data-key': c.key,
    'aria-pressed': String(pk.sel === c.key),
    onclick: () => selectPickerItem(c.key),
  },
    pk.q.trim() ? el('span', { class: 'pk-crumb' }, `${tr(catGroup(c.group).name)} ›`) : null,
    el('strong', {}, tr(c.name), state.myCats.includes(c.key) ? el('span', { class: 'pk-have' }, T`已加入`) : null),
    el('small', {}, tr(c.sub)),
  );
  const rows = [];
  if (pk.q.trim()) {
    rows.push(el('p', { class: 'pk-count' }, list.length ? T`${list.length} 個結果` : T`找不到符合的分類`));
    rows.push(...list.map(item));
  } else {
    for (const g of CATALOG) {
      rows.push(el('p', { class: 'pk-group' }, tr(g.name)));
      rows.push(...CATEGORIES.filter(c => c.group === g.key).map(item));
    }
  }
  const q = pk.q.trim();
  rows.push(el('div', { class: 'pk-miss' },
    el('span', {}, T`找不到想要的？`),
    el('button', { type: 'button', class: 'linkbtn', onclick: () => { $('catPicker').close(); openCatEditor(null, q); } }, q ? T`改用關鍵字自訂「${q}」` : T`用關鍵字自訂分類`)));
  $('pkList').replaceChildren(...rows);
  renderPickerDetail();
}

// 點左邊的分類：只換選取狀態和右邊的說明，不重畫清單（鍵盤操作時焦點才不會跑掉）
function selectPickerItem(key) {
  pk.sel = key;
  for (const b of $('pkList').querySelectorAll('.pk-item')) {
    const on = b.dataset.key === key;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  renderPickerDetail();
}

function renderPickerDetail() {
  const box = $('pkDetail');
  const c = pk.sel && findCat(pk.sel);
  if (!c) { box.replaceChildren(el('p', { class: 'pk-hint' }, T`點左邊的分類，看看在各平台會怎麼找`)); return; }
  const have = state.myCats.includes(c.key);
  const keys = state.selected.filter(k => SOURCES[k]);
  const label = { cat: T`平台分類`, word: T`當地關鍵字`, none: T`不搜尋` };
  const rows = keys.map(k => {
    const h = catHow(c, k);
    const text = h.kind === 'cat'
      ? (h.needQ ? T`平台分類（只在你輸入品牌或型號時搜尋）` : h.words ? T`平台分類 ＋ 關鍵字「${h.words}」` : T`平台分類`)
      : h.kind === 'word' ? h.words : (c.bargain ? '' : T`這個平台沒有對應分類，不搜尋`);
    return [el('span', { class: 'pk-src' }, el('i', { style: `--c:${SOURCES[k].color}` }), SOURCES[k].name),
      el('span', { class: 'pk-how ' + h.kind }, el('b', {}, label[h.kind] || ''), text ? ' · ' : '', text)];
  }).flat();
  const used = catSources(c, keys).length;
  box.replaceChildren(
    el('span', { class: 'pk-crumb' }, `${tr(catGroup(c.group).name)} › ${tr(c.name)}`),
    el('h3', {}, T`加入後會這樣找`),
    keys.length
      ? el('p', { class: 'pk-sum' }, T`你勾選的 ${keys.length} 個平台中，${used} 個會搜尋這個分類`)
      : el('p', { class: 'pk-sum warn' }, T`請先在左側勾選至少一個平台`),
    el('div', { class: 'pk-cover' }, ...rows),
    have ? null : el('label', { class: 'pk-watch' }, el('input', { type: 'checkbox', id: 'pkWatch' }), T`加入後也開始追蹤這個分類的新上架`),
    el('div', { class: 'pk-actions' },
      el('button', { type: 'button', class: 'ghost', onclick: () => $('catPicker').close() }, T`取消`),
      el('button', { type: 'button', class: 'primary', onclick: () => addFromPicker(c) }, have ? T`瀏覽「${tr(c.name)}」` : T`加入「${tr(c.name)}」並瀏覽`)),
  );
}

async function addFromPicker(c) {
  const watch = $('pkWatch')?.checked;
  if (!state.myCats.includes(c.key)) await saveMyCats([...state.myCats, c.key]);
  $('catPicker').close();
  showTab('browse');
  if (bState.cat !== c.key) setBrowseQuery('');
  // 追蹤：等這次瀏覽讀完，直接用讀到的商品當成「已看過」，不用再對每個平台多讀一次
  bState.watchAfter = watch ? c.key : null;
  startBrowse(c.key);
}

// 點分類卡片：換分類時清掉分類內的關鍵字
// 再點一次同一個分類：重新讀最新的
function pickCat(key) {
  const again = bState.cat === key;
  if (!again) setBrowseQuery('');
  startBrowse(key, null, again);
}

// 分類裡的關鍵字（選填）
function setBrowseQuery(q) {
  bState.q = q;
  $('bQ').value = q;
  $('bQClear').hidden = !q;
}
$('bSearch').addEventListener('submit', e => {
  e.preventDefault();
  setBrowseQuery($('bQ').value.trim());
  if (bState.cat) startBrowse(bState.cat, null, true);
});
$('bQClear').addEventListener('click', () => {
  setBrowseQuery('');
  if (bState.cat) startBrowse(bState.cat);
});

// ---------- 自訂分類編輯 ----------
function openCatEditor(cat, prefill = '') {
  const box = $('catEditor');
  box.hidden = false;
  box.dataset.key = cat?.key || '';
  $('ceTitle').textContent = cat ? T`編輯分類` : T`新增分類`;
  $('ceName').value = cat?.name || prefill;
  $('ceWords').value = cat ? cat.words.join(', ') : prefill;
  $('ceExclude').value = cat?.exclude || '';
  $('ceDelete').hidden = !cat;
  $('ceDelete').textContent = T`刪除分類`;
  $('ceDelete').dataset.armed = '';
  $('ceMsg').textContent = '';
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  $('ceName').focus();
}
function closeCatEditor() { $('catEditor').hidden = true; }

async function saveCustomCats(list) {
  state.customCats = list;
  await store.set({ customCats: list });
  // 新建的自訂分類放進「我的分類」；刪掉的拿掉
  await saveMyCats([...state.myCats, ...list.map(c => c.key)]);
}

$('ceCancel').addEventListener('click', closeCatEditor);
$('catEditor').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('ceName').value.trim();
  const words = parseWords($('ceWords').value);
  if (!name) { $('ceMsg').textContent = T`請輸入分類名稱`; $('ceName').focus(); return; }
  if (!words.length) { $('ceMsg').textContent = T`請至少輸入一個關鍵字`; $('ceWords').focus(); return; }
  const key = $('catEditor').dataset.key || 'c_' + Date.now().toString(36);
  const cat = { key, name, words, exclude: $('ceExclude').value.trim(), custom: true };
  const list = state.customCats.some(c => c.key === key) ? state.customCats.map(c => (c.key === key ? cat : c)) : [...state.customCats, cat];
  await saveCustomCats(list);
  // 追蹤中的同一個分類也改用新的關鍵字
  const { watches = [] } = await store.get('watches');
  if (watches.some(w => w.category === key)) {
    // 關鍵字變了：下次檢查時把新關鍵字搜到的現有商品當成已看過，不要一次通知一大堆；現在起才上架的照樣通知
    await store.set({ watches: watches.map(w => (w.category === key ? { ...w, customCat: { name, words, exclude: cat.exclude }, seededNames: [], srcStat: {}, seedAt: Date.now() } : w)) });
  }
  closeCatEditor();
  if (key !== bState.cat) setBrowseQuery('');
  startBrowse(key);
});
$('ceDelete').addEventListener('click', async () => {
  const btn = $('ceDelete');
  // 按兩次才刪除，避免誤刪
  if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = T`再按一次確定刪除`; return; }
  const key = $('catEditor').dataset.key;
  closeCatEditor();
  await removeMyCat(key);
});

function catExclude() {
  return [bState.catObj?.exclude, $('exclude').value.trim()].filter(Boolean).join(', ');
}

// key：分類代號；fallback：找不到時用的分類物件（追蹤清單裡已刪除的自訂分類）；fresh：不用 5 分鐘內的舊結果
async function startBrowse(key, fallback, fresh = false) {
  if (!state.selected.length) { flash($('catList'), T`請在上方至少選一個平台`); return; }
  const cat = findCat(key) || fallback;
  if (!cat) return;
  if (bState.watchAfter !== key) bState.watchAfter = null;
  bState.cat = key;
  bState.catObj = cat;
  // 素人賣家分類：預設用「撿漏優先」排序
  if (cat.bargain) $('bSort').value = 'bargain';
  bState.stale = false;
  bState.gen++;
  bState.loading = false;
  bState.raw = [];
  bState.flags = {};
  bState.paging = {};
  bState.onlySource = null;
  bState.onlyFlag = null;
  delete $('bMore').dataset.autoAt;
  const keys = catSources(cat, state.selected, bState.q);
  bState.progress = Object.fromEntries(keys.map(k => [k, { status: 'loading', count: 0 }]));
  renderCats();
  $('bSearch').hidden = false;
  $('bQ').placeholder = T`在「${catName(cat)}」裡搜尋，例如品牌或型號（選填）`;
  $('bWatch').hidden = false;
  $('bEmpty').hidden = true;
  $('bResults').replaceChildren(...skeletons(10));
  await loadBrowse(keys, {}, fresh);
}

async function loadBrowse(keys, start, fresh = false) {
  if (bState.loading) return;
  bState.loading = true;
  const gen = bState.gen;
  keys.forEach(k => { bState.progress[k] = { ...bState.progress[k], status: 'loading' }; });
  $('bMore').hidden = true;
  $('bMoreLoading').hidden = !Object.keys(start).length;
  renderBrowseStatus();
  const res = await browseAll(bState.catObj, keys, (k, p) => {
    if (bState.gen !== gen) return;
    bState.progress[k] = p;
    renderBrowseStatus();
  }, { price: browsePrice(), start, q: bState.q, fresh, isStale: () => bState.gen !== gen });
  if (bState.gen !== gen) return; // 中途換了分類或價格
  bState.loading = false;
  $('bMoreLoading').hidden = true;
  const seen = new Set(bState.raw.map(i => i.id));
  bState.raw.push(...res.items.filter(i => !seen.has(i.id)));
  Object.assign(bState.paging, res.paging);
  renderBrowse();
  if (bState.watchAfter && bState.watchAfter === bState.cat && !Object.keys(start).length) {
    bState.watchAfter = null;
    addBrowseWatch(res);
  }
  checkBids(bState.raw, () => { if (bState.gen === gen) renderBrowse(); }, 40, () => bState.gen !== gen);
}

// 撿漏標示：素人用語、未寫品牌
const isClue = f => f?.kind === 'naive' || f?.kind === 'nobrand';

function browseFiltered() {
  const { min, max } = browsePrice();
  return applyFilters(bState.raw, { query: bState.q, min, max, exclude: catExclude(), strict: !!bState.q && $('strict').checked, shipOnly: $('shipOnly').checked });
}

function browseItems() {
  const all = mergeDupes(browseFiltered().filter(i => !state.hidden.has(i.id)));
  // 標示以「所有平台、目前篩選後」的結果計算
  bState.flags = computeBrowseFlags(all).flags;
  let items = all;
  if (bState.onlySource) items = items.filter(i => fromSource(i, bState.onlySource));
  if (bState.onlyFlag === 'clue') items = items.filter(i => isClue(bState.flags[i.id]));
  const mode = $('bSort').value;
  if (mode === 'bargain') {
    const score = i => {
      const f = bState.flags[i.id];
      if (f?.kind === 'naive') return 500;
      if (f?.kind === 'nobrand') return 100;
      return 0;
    };
    return sortNewest(items).sort((a, b) => score(b) - score(a));
  }
  return sortItems(items, mode);
}

function renderBrowseStatus() {
  const items = browseFiltered();
  $('bStatus').replaceChildren(...statusChips(bState.progress, items, bState.onlySource, name => { bState.onlySource = name; renderBrowse(); }));
  // 撿漏篩選
  const extra = $('bStatusExtra');
  extra.replaceChildren();
  const done = Object.values(bState.progress).every(p => p.status !== 'loading');
  if (done && items.length && bState.flags) {
    const nClue = items.filter(i => isClue(bState.flags[i.id])).length;
    const toggle = (key, label, n, title) => el('button', {
      type: 'button',
      class: 'chip flag-toggle ' + key + (bState.onlyFlag === key ? ' active' : ''),
      disabled: !n,
      title,
      onclick: () => { bState.onlyFlag = bState.onlyFlag === key ? null : key; renderBrowse(); },
    }, label, el('b', {}, String(n)));
    extra.append(
      el('span', { class: 'market first' }, T`撿漏`),
      toggle('clue', T`素人線索`, nClue, T`標題有素人用語，或沒寫品牌`),
    );
  }
  extra.hidden = !extra.childNodes.length;
  renderErrors(bState.progress, $('bStatusErr'));
}

function renderBrowse() {
  if (!bState.cat) { renderBrowseStatus(); return; }
  const items = browseItems();
  renderBrowseStatus();
  // 多組字詞的分類（素人賣家、自訂分類）：卡片上標出是哪個字詞搜到的
  const showMatch = bState.catObj?.bargain || (bState.catObj?.custom && bState.catObj.words.length > 1);
  $('bResults').replaceChildren(...items.map(it => card(it, { flag: bState.flags[it.id], matched: showMatch ? it.matchedQuery : null })));
  $('bEmpty').hidden = items.length > 0 || bState.loading;
  if (!items.length && !bState.loading) $('bEmpty').replaceChildren(el('p', {}, T`沒有符合的商品`), el('p', { class: 'sub' }, T`試試放寬價格範圍或減少排除字詞。`));
  const more = Object.values(bState.paging).some(p => !p.done);
  $('bMore').hidden = !more || bState.loading;
}

$('bMore').addEventListener('click', () => {
  const ids = Object.entries(bState.paging).filter(([, p]) => !p.done).map(([id]) => id);
  if (!ids.length) return;
  loadBrowse([...new Set(ids.map(taskSource))], Object.fromEntries(ids.map(id => [id, bState.paging[id].next])));
});
$('bSort').addEventListener('change', renderBrowse);

// 排除字詞、只看可寄送：不用重新抓資料，只要重新篩選
['exclude', 'shipOnly'].forEach(id => $(id).addEventListener('change', () => {
  if (id === 'shipOnly') store.set({ shipOnly: $('shipOnly').checked });
  if (bState.cat) renderBrowse();
  if (state.query) applySearchFilters();
}));

// eBay 只看二手：需要重新向 eBay 要資料
$('usedOnly').addEventListener('change', () => {
  store.set({ usedOnly: $('usedOnly').checked });
  if (state.query && !state.query.v.multi) refreshSearchWhenVisible();
});

// ---------- 價格篩選：搜尋用側欄的價格，分類瀏覽用自己的價格，兩邊互不影響 ----------
const PRICE_PRESETS = [
  { label: '不限', min: '', max: '' },
  { label: '€50 以下', min: '', max: '50' },
  { label: '€50–150', min: '50', max: '150' },
  { label: '€150–500', min: '150', max: '500' },
  { label: '€500–1500', min: '500', max: '1500' },
  { label: '€1500 以上', min: '1500', max: '' },
];

function browsePrice() {
  return { ...bState.price };
}

function renderPricePresets(syncInputs = true) {
  const { min, max } = browsePrice();
  if (syncInputs) { $('bMin').value = min; $('bMax').value = max; }
  $('pricePresets').replaceChildren(...PRICE_PRESETS.map(p => el('button', {
    type: 'button',
    class: 'seg-btn' + (p.min === min && p.max === max ? ' on' : ''),
    onclick: () => setPrice(p.min, p.max, true),
  }, tr(p.label))));
}

// 分類瀏覽的價格：改了就重新向平台要資料（價格由平台篩選，每頁都符合條件）
let priceTimer;
function setPrice(min, max, now) {
  bState.price = { min, max };
  renderPricePresets(now);
  clearTimeout(priceTimer);
  const apply = () => {
    const key = `${min}|${max}`;
    if (key === bState.priceKey) return;
    bState.priceKey = key;
    if (bState.cat) {
      if ($('tab-browse').hidden) bState.stale = true;
      else startBrowse(bState.cat);
    }
  };
  if (now) apply(); else priceTimer = setTimeout(apply, 700);
}

// 搜尋的價格（側欄）：只影響搜尋結果
function setSearchPrice() {
  const key = `${$('min').value.trim()}|${$('max').value.trim()}`;
  if (key === state.lastPriceKey) return;
  state.lastPriceKey = key;
  if (state.query) {
    if (state.query.v.multi) applySearchFilters();
    else refreshSearchWhenVisible();
  }
}

['bMin', 'bMax'].forEach(id => $(id).addEventListener('input', () => setPrice($('bMin').value.trim(), $('bMax').value.trim(), false)));
['min', 'max'].forEach(id => $(id).addEventListener('change', setSearchPrice));

$('bWatch').addEventListener('click', () => addBrowseWatch());
// 追蹤目前瀏覽的分類（含分類內關鍵字和價格）。seed：已經讀好的結果，有的話就不用再讀一次
async function addBrowseWatch(seed) {
  const cat = bState.catObj;
  if (!cat) return;
  const btn = $('bWatch');
  const sources = catSources(cat, state.selected, bState.q);
  if (!sources.length) { flash(btn, T`請至少選一個平台`); return; }
  const { min, max } = browsePrice();
  const catQuery = bState.q;
  const exclude = catExclude(), shipOnly = $('shipOnly').checked; // 搜尋期間你可能換了分類：先記下來
  // 同一個分類、同樣的平台和價格已經在追蹤：不要重複加
  const same = w => w.category === cat.key && (w.catQuery || '') === catQuery && (w.min || '') === min && (w.max || '') === max && [...(w.sources || [])].sort().join() === [...sources].sort().join();
  if ((await store.get('watches')).watches?.some(same)) { flash(btn, T`已經在追蹤了`); return; }
  btn.disabled = true;
  const res = seed || await browseAll(cat, sources, null, { price: { min, max }, pages: 1, q: catQuery });
  // 搜尋要花一點時間，期間清單可能有變：搜完再讀最新的清單
  const { watches = [] } = await store.get('watches');
  if (watches.some(same)) { btn.disabled = false; flash(btn, T`已經在追蹤了`); return; }
  watches.push({
    id: Date.now().toString(36),
    query: catQuery ? T`分類：${catName(cat)} · ${catQuery}` : T`分類：${catName(cat)}`,
    category: cat.key,
    catQuery: catQuery || undefined,
    customCat: cat.custom ? { name: cat.name, words: cat.words, exclude: cat.exclude } : undefined,
    sources,
    min, max, exclude, strict: false, shipOnly,
    ...firstSeen(res),
  });
  await store.set({ watches });
  btn.disabled = false;
  flash(btn, T`已加入追蹤`);
}

$('dealThreshold').addEventListener('change', e => {
  state.threshold = Number(e.target.value);
  store.set({ dealThreshold: state.threshold });
  state.onlyDeals = false;
  if (state.items.length) renderResults();
  if (bState.cat) renderBrowse();
});

// ---------- 追蹤 ----------
// 加入追蹤時的起點。seededNames：已經記下現有商品的平台；讀取失敗或一件都沒有的不在裡面，
// 之後第一次讀到時，只列出加入追蹤之後才上架的（background.js）。srcStat：各平台讀取紀錄
const firstSeen = ({ items, errors, status }) => ({
  seen: items.map(i => i.id),
  seededNames: [...new Set(items.map(i => i.source))],
  srcStat: updateStat({}, status),
  lastChecked: Date.now(),
  lastError: status ? '' : errors.join(' / '),
});
$('watchBtn').addEventListener('click', async () => {
  const v = formValues();
  if (!v.query) { $('q').focus(); return; }
  if (!v.sources.length) { flash($('watchBtn'), T`請至少選一個平台`); return; }
  const btn = $('watchBtn');
  // 選了分類：追蹤「這個分類裡的這個關鍵字」
  const cat = v.cat ? findCat(v.cat) : null;
  if (cat) {
    const sources = catSources(cat, v.sources, v.query);
    if (!sources.length) { flash(btn, T`勾選的平台都沒有這個分類`); return; }
    const sameCat = w => w.category === cat.key && (w.catQuery || '').toLowerCase() === v.query.toLowerCase() &&
      (w.min || '') === v.min && (w.max || '') === v.max && [...(w.sources || [])].sort().join() === [...sources].sort().join();
    if ((await store.get('watches')).watches?.some(sameCat)) { flash(btn, T`已經在追蹤了`); return; }
    btn.disabled = true;
    const res = await browseAll(cat, sources, null, { price: priceOf(v), pages: 1, q: v.query });
    const { watches = [] } = await store.get('watches');
    if (watches.some(sameCat)) { btn.disabled = false; flash(btn, T`已經在追蹤了`); return; }
    watches.push({
      id: Date.now().toString(36),
      query: T`分類：${catName(cat)} · ${v.query}`,
      category: cat.key, catQuery: v.query,
      customCat: cat.custom ? { name: cat.name, words: cat.words, exclude: cat.exclude } : undefined,
      sources, min: v.min, max: v.max, exclude: [cat.exclude, v.exclude].filter(Boolean).join(', '), strict: v.strict, shipOnly: v.shipOnly,
      ...firstSeen(res),
    });
    await store.set({ watches });
    btn.disabled = false;
    flash(btn, T`已加入追蹤`);
    return;
  }
  const sameWatch = w => !w.category && !w.multi && (w.query || '').toLowerCase() === v.query.toLowerCase() &&
    (w.min || '') === v.min && (w.max || '') === v.max && [...(w.sources || [])].sort().join() === [...v.sources].sort().join();
  if ((await store.get('watches')).watches?.some(sameWatch)) { flash(btn, T`已經在追蹤了`); return; }
  btn.disabled = true;
  // 先搜一次，把目前已有的商品記為「看過」，之後只通知真正新上架的
  const res = await searchAll(v.query, v.sources, null, { price: priceOf(v), used: v.used, pages: 1 });
  const { watches = [] } = await store.get('watches');
  if (watches.some(sameWatch)) { btn.disabled = false; flash(btn, T`已經在追蹤了`); return; }
  const { cat: _c, ...vw } = v;
  watches.push({ id: Date.now().toString(36), ...vw, ...firstSeen(res) });
  await store.set({ watches });
  btn.disabled = false;
  flash(btn, T`已加入追蹤`);
});

// 追蹤的名稱在顯示時才翻譯，切換語言後也會跟著變
function watchLabel(w) {
  if (w.category) {
    const cat = findCat(w.category) || (w.customCat && { ...w.customCat, custom: true });
    const name = cat ? catName(cat) : w.category;
    return w.catQuery ? T`分類：${name} · ${w.catQuery}` : T`分類：${name}`;
  }
  if (w.multi) return T`素人賣家字詞（全部）`;
  return w.query;
}

// 追蹤的平台連續 3 次讀不到才用紅字提示，附上打開網站的按鈕；一兩次多半是暫時的，
// 只在「上次檢查」後面註明哪個平台沒讀到。新商品多到沒讀完的，註明 24 小時
const missedNow = w => Object.entries(w.srcStat || {}).filter(([k, st]) => SOURCES[k] && st.fails > 0 && st.fails < FAILS_SHOWN).map(([k]) => SOURCES[k].name);
const nameList = a => a.join(getLang() === 'en' ? ', ' : '、');
const FAILS_SHOWN = 3;
const shortTime = ts => new Date(ts).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
function watchNotes(w) {
  const out = [];
  for (const [k, st] of Object.entries(w.srcStat || {})) {
    const s = SOURCES[k];
    if (!s) continue;
    if (st.fails >= FAILS_SHOWN) {
      const host = siteHost(k);
      out.push(el('div', { class: 'errors watch-err', title: st.error || '' },
        el('span', {}, st.ok ? T`${s.name} 連續 ${st.fails} 次讀不到，上次成功 ${shortTime(st.ok)}` : T`${s.name} 連續 ${st.fails} 次讀不到`),
        host ? el('a', { href: `https://www.${host}/`, target: '_blank', rel: 'noopener', title: T`在 Chrome 打開一次，有驗證就完成它，下次檢查多半就讀得到` }, T`打開 ${host}`, icon('ext', 'ico tiny')) : null));
    } else if (st.gapAt && Date.now() - st.gapAt < 86400e3) {
      out.push(el('div', { class: 'meta' }, T`${s.name} 新商品太多，${shortTime(st.gapAt)} 那次只讀到最近 ${st.gapN} 件，更早的可能沒列出`));
    }
  }
  return out;
}

async function renderWatches() {
  const { watches = [], interval = 30 } = await store.get(['watches', 'interval']);
  $('interval').value = String(interval);
  const list = $('watchList');
  if (!watches.length) {
    list.replaceChildren(el('div', { class: 'empty' }, el('p', {}, T`還沒有追蹤項目`), el('p', { class: 'sub' }, T`在上方輸入關鍵字、選好平台和價格後按「加入追蹤」。`)));
    return;
  }
  list.replaceChildren(...watches.map(w => {
    const price = w.min || w.max ? `€${w.min || 0} – ${w.max ? '€' + w.max : T`不限`}` : T`價格不限`;
    const checked = w.lastChecked ? new Date(w.lastChecked).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : T`尚未檢查`;
    const missed = missedNow(w);
    const last = T`上次檢查 ${checked}` + (missed.length ? T`（${nameList(missed)} 沒讀到）` : '');
    return el('div', { class: 'watch' + (w.paused ? ' paused' : '') },
      el('div', { class: 'info' },
        el('div', { class: 'head' }, el('strong', {}, watchLabel(w)), w.paused ? el('span', { class: 'badge' }, T`已暫停`) : null),
        el('div', { class: 'srcs' }, (w.sources || []).map(k => SOURCES[k] && el('span', { class: 'tag inline', style: `--c:${SOURCES[k].color}` }, SOURCES[k].name))),
        w.multi ? el('div', { class: 'meta' }, T`字詞：${w.multi.map(s => s.query).join(', ')}`) : null,
        el('div', { class: 'meta' }, [price, w.exclude ? T`排除：${w.exclude}` : '', w.strict ? T`標題須含關鍵字` : '', w.shipOnly ? T`隱藏只能面交` : '', last].filter(Boolean).join(' · ')),
        ...watchNotes(w),
        w.lastError ? el('div', { class: 'errors' }, w.lastError) : null,
      ),
      el('div', { class: 'actions' },
        el('button', {
          type: 'button', class: 'ghost small',
          onclick: () => {
            if (w.category) {
              // 用這個追蹤自己的價格和分類內關鍵字瀏覽
              bState.price = { min: w.min || '', max: w.max || '' };
              bState.priceKey = `${bState.price.min}|${bState.price.max}`;
              setBrowseQuery(w.catQuery || '');
              renderPricePresets();
              showTab('browse');
              startBrowse(w.category, w.customCat && { ...w.customCat, key: w.category, custom: true }, true);
            }
            else if (w.multi) runSearch({ multi: w.multi, min: w.min, max: w.max, exclude: w.exclude, strict: false, naive: true });
            else { fillForm(w); runSearch(); }
          },
        }, T`搜尋`),
        el('button', { type: 'button', class: 'ghost small', onclick: () => updateWatch(w.id, x => ({ ...x, paused: !x.paused })) }, w.paused ? T`恢復` : T`暫停`),
        el('button', { type: 'button', class: 'ghost small danger', onclick: () => updateWatch(w.id, () => null) }, T`刪除`),
      ),
    );
  }));
}

async function updateWatch(id, fn) {
  const { watches = [] } = await store.get('watches');
  await store.set({ watches: watches.map(w => (w.id === id ? fn(w) : w)).filter(Boolean) });
  renderWatches();
}

$('interval').addEventListener('change', e => store.set({ interval: Number(e.target.value) }));

// ---------- 系統通知（Mac / Windows 的通知中心） ----------
$('notifyOn').addEventListener('change', () => store.set({ notifyOn: $('notifyOn').checked }));
$('notifySticky').addEventListener('change', () => store.set({ notifySticky: $('notifySticky').checked }));
$('notifyMode').addEventListener('change', () => store.set({ notifyMode: $('notifyMode').value }));
$('notifyDealsOnly').addEventListener('change', () => store.set({ notifyDealsOnly: $('notifyDealsOnly').checked }));
store.get(['notifyOn', 'notifySticky', 'notifyMode', 'notifyDealsOnly']).then(({ notifyOn = true, notifySticky = false, notifyMode = 'each', notifyDealsOnly = false }) => {
  $('notifyOn').checked = notifyOn;
  $('notifySticky').checked = notifySticky;
  $('notifyMode').value = notifyMode === 'summary' ? 'summary' : 'each';
  $('notifyDealsOnly').checked = notifyDealsOnly;
});
$('notifyTest').addEventListener('click', async () => {
  const msg = $('notifyMsg');
  let r = null;
  try { r = await chrome.runtime.sendMessage({ type: 'testNotify' }); } catch {}
  if (r?.level && r.level !== 'granted') msg.textContent = T`Chrome 擋住了這個插件的通知，請到 chrome://settings/content/notifications 允許`;
  else if (r?.id) msg.textContent = T`已送出。沒看到的話，請看右邊 ⓘ 裡打開 Mac 通知的說明`;
  else msg.textContent = T`送不出通知：${r?.error || ''}`;
});

$('checkNow').addEventListener('click', async () => {
  const btn = $('checkNow');
  btn.disabled = true;
  btn.textContent = T`檢查中…`;
  let r = null;
  try { r = await chrome.runtime.sendMessage({ type: 'checkNow' }); } catch {}
  btn.disabled = false;
  btn.textContent = r?.found ? T`找到 ${r.found} 件新上架` : T`沒有新上架`;
  // 自己按的檢查：有平台沒讀到就馬上說，不用等連續 3 次
  const failed = r?.failed || [];
  if (failed.length) btn.textContent += failed.length > 2 ? T`（${failed.length} 個平台沒讀到）` : T`（${nameList(failed)} 沒讀到）`;
  clearTimeout(btn._resetTimer);
  btn._resetTimer = setTimeout(() => { btn.textContent = T`立即檢查`; }, failed.length ? 6000 : 2500);
  renderWatches();
  renderNew(false);
});

// ---------- 新上架 ----------
// 標示是檢查當時算的。配件的判斷後來改進過，之前誤標「低於行情」的配件在這裡拿掉
function cleanDeals(items) {
  const byQuery = new Map(), drop = new Set();
  for (const i of items) byQuery.set(i.query, [...(byQuery.get(i.query) || []), i]);
  for (const [q, list] of byQuery) if (list.some(i => i.deal)) for (const id of accessoryIds(list, q)) drop.add(id);
  return items.map(i => (i.deal && i.deal.kind !== 'parts' && drop.has(i.id) ? { ...i, deal: undefined } : i));
}
async function renderNew(markViewed) {
  const { newItems: stored = [] } = await store.get('newItems');
  const newItems = cleanDeals(stored.filter(i => !state.hidden.has(i.id)));
  const unseen = newItems.filter(i => !i.viewed).length;
  $('newCount').textContent = unseen || '';
  if (!newItems.length) {
    $('newList').replaceChildren(el('div', { class: 'empty' }, el('p', {}, T`目前沒有新上架`), el('p', { class: 'sub' }, T`加入追蹤之後才上架的商品會出現在這裡。`)));
  } else {
    $('newList').replaceChildren(...mergeDupes(newItems).map(i => card(i, { query: i.query, matched: i.matchedQuery })));
  }
  renderHome(newItems, unseen);
  if (markViewed && unseen) {
    await store.set({ newItems: stored.map(i => ({ ...i, viewed: true })) });
    chrome.action.setBadgeText({ text: '' });
  }
}

$('clearNew').addEventListener('click', async () => {
  await store.set({ newItems: [] });
  chrome.action.setBadgeText({ text: '' });
  renderNew(false);
});

chrome.storage.onChanged.addListener(c => {
  if (c.newItems) renderNew(!$('tab-new').hidden);
  // 另一個分頁改了我的分類或自訂分類：跟著更新，不然這個分頁之後存檔會把改動蓋回去
  if (c.customCats && JSON.stringify(c.customCats.newValue || []) !== JSON.stringify(state.customCats)) {
    state.customCats = (c.customCats.newValue || []).filter(x => x?.key && x.name && Array.isArray(x.words) && x.words.length).map(x => ({ ...x, custom: true }));
  }
  if (c.myCats && JSON.stringify(c.myCats.newValue || []) !== JSON.stringify(state.myCats)) {
    state.myCats = (c.myCats.newValue || []).filter(k => findCat(k));
    if (bState.cat && !findCat(bState.cat)) resetBrowse(); else renderCats();
  }
  if (c.seenIds) state.seen = new Map(Object.entries(c.seenIds.newValue || {}));
  if (c.hiddenItems) state.hidden = new Map(Object.entries(c.hiddenItems.newValue || {}));
  if (c.favorites) {
    loadFavs();
    // 背景自動移除了商品、標了已售出或降價：重畫收藏清單（只改備註時不重畫，避免打字打到一半被打斷）
    const ids = v => (v || []).map(f => f.id + (f.soldAt ? '/s' : '') + (f.priceWas ? '/' + f.price : '')).join();
    if (!$('tab-favs').hidden && !favChecking && ids(c.favorites.newValue) !== ids(c.favorites.oldValue)) renderFavs();
  }
  if (c.favRemoved && !$('tab-favs').hidden) renderRemoved();
});

// ---------- 首頁：還沒搜尋時顯示大搜尋框、快捷和追蹤的新上架 ----------
function setHome(on) {
  document.body.classList.toggle('is-home', !!on);
}
async function renderHome(newItems, unseen) {
  if (!newItems) {
    ({ newItems = [] } = await store.get('newItems'));
    newItems = cleanDeals(newItems.filter(i => !state.hidden.has(i.id)));
    unseen = newItems.filter(i => !i.viewed).length;
  }
  $('homeCount').textContent = unseen || '';
  const shown = mergeDupes(newItems).slice(0, 8);
  $('homeList').replaceChildren(...shown.map(i => card(i, { query: i.query, matched: i.matchedQuery })));
  $('homeAll').hidden = !newItems.length;
  const empty = $('homeEmpty');
  empty.hidden = !!newItems.length;
  if (!newItems.length) {
    const { watches = [] } = await store.get('watches');
    empty.replaceChildren(
      el('p', {}, watches.length ? T`追蹤的項目還沒有新上架` : T`還沒有追蹤項目`),
      el('p', { class: 'sub' }, watches.length ? T`有新上架時會出現在這裡。` : T`搜尋後按「加入追蹤」，之後新上架的商品會出現在這裡。`));
  }
}
$('homeAll').addEventListener('click', () => showTab('new'));

// ---------- 設定面板（側欄最底下的齒輪） ----------
function setSettings(open) {
  $('settingsPanel').hidden = !open;
  $('settingsBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) $('settingsPanel').querySelector('input, select, button:not(.ibtn)')?.focus();
}
$('settingsBtn').addEventListener('click', () => setSettings($('settingsPanel').hidden));
$('settingsClose').addEventListener('click', () => { setSettings(false); $('settingsBtn').focus(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (document.querySelector('.ibtn.open')) { closeInfos(); return; }
  if (!$('settingsPanel').hidden) { setSettings(false); $('settingsBtn').focus(); }
});
// 點面板外面就關閉（點選檔案的對話框不算）
document.addEventListener('mousedown', e => {
  if ($('settingsPanel').hidden) return;
  if (e.target.closest('#settingsPanel, #settingsBtn')) return;
  setSettings(false);
});

// 行情紀錄：顯示累積了幾個關鍵字，按兩次清除
async function renderHistInfo() {
  const { priceHist = {} } = await store.get('priceHist');
  const n = Object.keys(priceHist).length;
  $('histInfo').textContent = n ? T`${n} 個關鍵字` : T`還沒有紀錄`;
  $('histClear').disabled = !n;
  $('histClear').textContent = T`清除`;
  delete $('histClear').dataset.armed;
}
$('settingsBtn').addEventListener('click', () => { if (!$('settingsPanel').hidden) { renderHistInfo(); renderHiddenInfo(); renderBackupInfo(); renderUpdate(); } });

// ---------- 版本、更新 ----------
// 有新版時最上面出現一條提示，按「現在更新」就換好檔案、重新打開；設定裡也有按鈕
const upd = { busy: false, msg: '', failed: false };
async function renderUpdate() {
  if (upd.busy) return;
  const [info, waiting, { updated, updHide, autoUpdate = true }] = await Promise.all([availableUpdate(), waitingVersion(), store.get(['updated', 'updHide', 'autoUpdate'])]);
  const v = waiting || info?.version;
  $('verInfo').textContent = 'v' + currentVersion();
  $('autoUpdate').checked = autoUpdate;
  $('settingsBtn').classList.toggle('has-update', !!v);
  $('gearNote').textContent = v ? T`有新版本` : T`搜尋・備份・語言`;
  $('updBtn').textContent = v ? T`更新到 v${v}` : T`檢查更新`;
  $('updBtn').className = v ? 'primary small' : 'ghost small';
  const dir = await savedFolder();
  const bar = $('updBar'), note = u => (getLang() === 'en' ? u?.en : u?.zh) || '';
  if (v && (updHide !== v || upd.msg)) {
    const ok = waiting || (dir && await granted(dir));
    const hint = upd.msg || (ok ? '' : !canPick() ? T`這個瀏覽器不能從插件更新，請手動下載後覆蓋原本的資料夾`
      : !dir ? T`第一次要選插件的資料夾，就是裝插件時選的那一個。Chrome 問能不能修改檔案時選允許。`
      : T`Chrome 會問能不能修改檔案，選「每次造訪都允許」，以後就會自己更新。`);
    bar.replaceChildren(...[
      el('div', { class: 'upd-text' },
        el('p', {}, el('b', {}, waiting ? T`新版 v${v} 已經放好，重新載入就能用` : T`有新版 v${v}`), info?.version === v && note(info) ? el('span', {}, note(info)) : null),
        hint ? el('p', { class: 'upd-hint' + (upd.failed ? ' bad' : ''), role: 'status' }, hint) : null),
      !waiting && (upd.failed || !canPick()) ? el('a', { class: 'upd-link', href: ZIP_URL, target: '_blank', rel: 'noopener' }, T`手動下載`) : null,
      waiting || canPick() ? el('button', { type: 'button', class: 'primary small', id: 'updGo', onclick: runUpdate }, waiting ? T`重新載入` : T`現在更新`) : null,
      el('button', { type: 'button', class: 'ghost small', onclick: async () => { upd.msg = ''; upd.failed = false; await store.set({ updHide: v }); renderUpdate(); } }, T`稍後`),
    ].filter(Boolean));
    bar.hidden = false;
  } else if (updated?.version === currentVersion()) {
    // 選過資料夾，但 Chrome 還沒長期允許：多一個按鈕，按一下以後就會自己更新
    const ask = autoUpdate && dir && !await granted(dir);
    bar.replaceChildren(...[
      el('div', { class: 'upd-text' },
        el('p', {}, el('b', {}, updated.auto ? T`已自動更新到 v${updated.version}` : T`已更新到 v${updated.version}`), note(updated) ? el('span', {}, note(updated)) : null),
        ask ? el('p', { class: 'upd-hint' }, T`想要以後自己更新，按右邊的按鈕，Chrome 詢問時選「每次造訪都允許」。`) : null),
      el('a', { class: 'upd-link', href: LOG_URL, target: '_blank', rel: 'noopener' }, T`更新內容`),
      ask ? el('button', { type: 'button', class: 'primary small', id: 'updAuto', onclick: async () => { await allowAuto(); renderUpdate(); } }, T`以後自動更新`) : null,
      el('button', { type: 'button', class: 'ghost small', onclick: async () => { await chrome.storage.local.remove('updated'); renderUpdate(); } }, T`知道了`),
    ].filter(Boolean));
    bar.hidden = false;
  } else bar.hidden = true;
}
async function runUpdate() {
  if (upd.busy) return;
  upd.busy = true; upd.msg = ''; upd.failed = false;
  const btns = [$('updBtn'), $('updGo')].filter(Boolean);
  btns.forEach(b => { b.disabled = true; });
  const say = t => btns.forEach(b => { b.textContent = t; });
  try {
    const w = await waitingVersion();
    if (w) await applyWaiting(w); else await updateNow(say);
    say(T`重新打開中…`);
    return;   // 插件重新載入，這個頁面會關掉
  } catch (e) {
    upd.msg = String(e?.message || e);
    upd.failed = !e?.cancel;
  }
  upd.busy = false;
  btns.forEach(b => { b.disabled = false; });
  renderUpdate();
}
$('updBtn').addEventListener('click', async () => {
  const btn = $('updBtn');
  if (await availableUpdate() || await waitingVersion()) { runUpdate(); return; }
  btn.disabled = true;
  btn.textContent = T`檢查中…`;
  const info = await checkUpdate(0).catch(() => null);
  btn.disabled = false;
  await renderUpdate();
  if (!info) $('verInfo').textContent = T`連不上 GitHub，等一下再試`;
  else if (!await availableUpdate()) $('verInfo').textContent = T`v${currentVersion()}，已經是最新版`;
});
$('autoUpdate').addEventListener('change', async e => {
  const on = e.target.checked;
  store.set({ autoUpdate: on });
  if (on) await allowAuto();
  renderUpdate();
});
// 分頁一直開著：切回來時看一下有沒有新版
const lookForUpdate = maxAge => checkUpdate(maxAge).catch(() => {}).then(renderUpdate);
document.addEventListener('visibilitychange', () => { if (!document.hidden) lookForUpdate(3600e3); });

// 標記看過的商品
$('markSeen').addEventListener('change', () => {
  state.markSeen = $('markSeen').checked;
  store.set({ markSeen: state.markSeen });
  refreshLists();
});

// 運費估算寄到哪個國家
// （國家名稱要等語言設定讀好才知道用哪種語言，初始化時才填）
function fillHomeCc() {
  $('homeCc').append(...SHIP_HOMES.map(cc => el('option', { value: cc }, countryName(cc)))
    .sort((a, b) => a.textContent.localeCompare(b.textContent, locale())));
}
$('homeCc').addEventListener('change', () => {
  state.homeCc = $('homeCc').value;
  store.set({ homeCc: state.homeCc });
  refreshLists();
  if (!$('tab-favs').hidden) renderFavs();
});

// 隱藏的商品：顯示件數，按兩次全部恢復
function renderHiddenInfo() {
  const n = state.hidden.size;
  $('hiddenInfo').textContent = n ? T`${n} 件` : T`沒有`;
  $('hiddenClear').disabled = !n;
  $('hiddenClear').textContent = T`全部恢復`;
  delete $('hiddenClear').dataset.armed;
}
$('hiddenClear').addEventListener('click', async () => {
  const btn = $('hiddenClear');
  if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = T`再按一次恢復`; return; }
  await unhide(null);
  renderHiddenInfo();
});

// 自動備份：每週存一份到「下載」資料夾
async function renderBackupInfo() {
  const { autoBackup: on = true, autoBackupAt = 0 } = await store.get(['autoBackup', 'autoBackupAt']);
  $('autoBackup').checked = on;
  $('autoBackupInfo').textContent = autoBackupAt ? T`上次 ${new Date(autoBackupAt).toLocaleDateString(locale())}` : '';
}
$('autoBackup').addEventListener('change', async () => {
  await store.set({ autoBackup: $('autoBackup').checked });
  // 剛打開、又超過一週沒備份：馬上存一份
  if ($('autoBackup').checked) await autoBackup().catch(e => console.warn('auto backup', e));
  renderBackupInfo();
});
$('histClear').addEventListener('click', async () => {
  const btn = $('histClear');
  if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = T`再按一次清除`; return; }
  await store.remove('priceHist');
  state.hist = null;
  if (state.items.length) renderResults();
  renderHistInfo();
});

// ---------- ⓘ 說明：滑鼠滑過或鍵盤移到時顯示；觸控螢幕點一下打開、再點一下關閉 ----------
function closeInfos(except) {
  document.querySelectorAll('.ibtn.open').forEach(b => { if (b !== except) b.classList.remove('open'); });
}
document.addEventListener('click', e => {
  const b = e.target.closest('.ibtn');
  closeInfos(b);
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  b.classList.toggle('open');
}, true);

// ---------- 備份 ----------

$('exportBtn').addEventListener('click', async () => {
  const data = await store.get(BACKUP_KEYS);
  const blob = new Blob([JSON.stringify({ app: 'gear-search', version: 1, exportedAt: new Date().toISOString(), data }, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `gear-search-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  flash($('exportBtn'), T`已匯出`);
});

$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const json = JSON.parse(await file.text());
    const data = json?.app === 'gear-search' ? json.data : null;
    if (!data || typeof data !== 'object') throw new Error('format');
    // 逐項檢查格式，壞掉或被改過的備份不能讓插件之後打不開
    const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
    const list = (v, ok) => (Array.isArray(v) ? v.filter(x => isObj(x) && ok(x)) : []);
    const clean = {
      favorites: list(data.favorites, x => typeof x.id === 'string' && typeof x.title === 'string'),
      watches: list(data.watches, x => typeof x.id === 'string' && (x.query || x.category || x.multi)),
      quick: list(data.quick, x => typeof x.query === 'string' && x.query.trim()),
      customCats: list(data.customCats, x => typeof x.key === 'string' && x.name && Array.isArray(x.words) && x.words.length),
      newItems: list(data.newItems, x => typeof x.id === 'string' && typeof x.title === 'string'),
      favRemoved: list(data.favRemoved, x => typeof x.id === 'string' && typeof x.title === 'string'),
    };
    if (Array.isArray(data.myCats)) clean.myCats = data.myCats.filter(k => typeof k === 'string');
    if (typeof data.favAutoRemove === 'boolean') clean.favAutoRemove = data.favAutoRemove;
    if (typeof data.notifyOn === 'boolean') clean.notifyOn = data.notifyOn;
    if (typeof data.notifySticky === 'boolean') clean.notifySticky = data.notifySticky;
    if (data.notifyMode === 'each' || data.notifyMode === 'summary') clean.notifyMode = data.notifyMode;
    if (typeof data.notifyDealsOnly === 'boolean') clean.notifyDealsOnly = data.notifyDealsOnly;
    if (data.viewMode === 'grid' || data.viewMode === 'list') clean.viewMode = data.viewMode;
    if (data.favView === 'grid' || data.favView === 'list') clean.favView = data.favView;
    if (Array.isArray(data.selectedSources)) clean.selectedSources = data.selectedSources.filter(k => SOURCES[k]);
    if (typeof data.dealThreshold === 'number') clean.dealThreshold = data.dealThreshold;
    if (typeof data.interval === 'number' && data.interval >= 15) clean.interval = data.interval;
    if (data.lang === 'zh' || data.lang === 'en') clean.lang = data.lang;
    if (typeof data.usedOnly === 'boolean') clean.usedOnly = data.usedOnly;
    if (typeof data.shipOnly === 'boolean') clean.shipOnly = data.shipOnly;
    if (isObj(data.hiddenItems)) clean.hiddenItems = Object.fromEntries(Object.entries(data.hiddenItems).filter(([, v]) => isObj(v) && typeof v.t === 'number').slice(0, 2000));
    if (typeof data.markSeen === 'boolean') clean.markSeen = data.markSeen;
    if (data.homeCc === '' || SHIP_HOMES.includes(data.homeCc)) clean.homeCc = data.homeCc;
    for (const k of ['quietOn', 'autoBackup', 'autoUpdate']) if (typeof data[k] === 'boolean') clean[k] = data[k];
    for (const k of ['quietFrom', 'quietTo']) if (Number.isInteger(data[k]) && data[k] >= 0 && data[k] <= 23) clean[k] = data[k];
    const n = clean.favorites.length, w = clean.watches.length, q = clean.quick.length;
    const c = clean.customCats.length;
    if (!confirm(T`要匯入備份嗎？目前的收藏、追蹤、快捷和自訂分類會被取代。\n備份內容：${n} 件收藏、${w} 個追蹤、${q} 個快捷、${c} 個自訂分類`)) return;
    await store.set(clean);
    location.reload();
  } catch {
    flash($('importBtn'), T`檔案格式不對`);
  }
});

// ---------- 勿擾時段：這段時間不跳通知，結束後併成一則彙總 ----------
for (const id of ['quietFrom', 'quietTo']) {
  $(id).append(...Array.from({ length: 24 }, (_, h) => el('option', { value: h }, String(h).padStart(2, '0') + ':00')));
}
async function loadQuiet() {
  const { quietOn = false, quietFrom = 23, quietTo = 8 } = await store.get(['quietOn', 'quietFrom', 'quietTo']);
  $('quietOn').checked = quietOn;
  $('quietFrom').value = quietFrom;
  $('quietTo').value = quietTo;
  $('quietFrom').disabled = $('quietTo').disabled = !quietOn;
}
['quietOn', 'quietFrom', 'quietTo'].forEach(id => $(id).addEventListener('change', async () => {
  await store.set({ quietOn: $('quietOn').checked, quietFrom: Number($('quietFrom').value), quietTo: Number($('quietTo').value) });
  loadQuiet();
}));
loadQuiet();

// ---------- 語言 ----------
$('langSel').addEventListener('change', async e => {
  await store.set({ lang: e.target.value });
  location.reload();
});

// ---------- 初始化 ----------
(async () => {
  await i18nReady;
  translateDom();
  renderUpdate();
  lookForUpdate(5 * 60e3);
  document.documentElement.classList.remove('i18n-pending');
  $('langSel').value = getLang();
  const { selectedSources, dealThreshold, usedOnly, shipOnly, viewMode, favView, customCats } = await store.get(['selectedSources', 'dealThreshold', 'usedOnly', 'shipOnly', 'viewMode', 'favView', 'customCats']);
  {
    const { seenIds = {}, hiddenItems = {}, markSeen = true, homeCc = 'NL' } = await store.get(['seenIds', 'hiddenItems', 'markSeen', 'homeCc']);
    state.seen = new Map(Object.entries(seenIds));
    state.hidden = new Map(Object.entries(hiddenItems));
    state.markSeen = markSeen;
    state.homeCc = homeCc === '' || SHIP_HOMES.includes(homeCc) ? homeCc : 'NL';
    $('markSeen').checked = markSeen;
    fillHomeCc();
    $('homeCc').value = state.homeCc;
  }
  if (Array.isArray(customCats)) state.customCats = customCats.filter(c => c?.key && c.name && Array.isArray(c.words) && c.words.length).map(c => ({ ...c, custom: true }));
  // 我的分類。v1.5 以前沒有這個設定：用過插件的人保留原本看到的分類，第一次用的人給幾個不同領域的範例
  {
    const { myCats } = await store.get('myCats');
    let keys = myCats;
    if (!Array.isArray(keys)) {
      const old = await store.get(['watches', 'favorites', 'selectedSources', 'customCats', 'quick', 'newItems']);
      keys = Object.values(old).some(v => v != null) ? LEGACY_CATS : STARTER_CATS;
    }
    // 自訂分類一定在我的分類裡（例如從備份還原的）
    const next = [...new Set([...keys, ...state.customCats.map(c => c.key)])].filter(k => findCat(k));
    state.myCats = next;
    if (JSON.stringify(next) !== JSON.stringify(myCats)) await store.set({ myCats: next });
  }
  setHome(!state.query && !$('tab-results').hidden);
  applyView(viewMode === 'list' ? 'list' : 'grid');
  applyFavView(favView === 'grid' ? 'grid' : 'list');
  // 工具列固定在搜尋框下方：量出搜尋框區塊的高度
  const head = document.querySelector('.mainhead');
  const setHead = () => document.documentElement.style.setProperty('--head-h', head.offsetHeight + 'px');
  new ResizeObserver(setHead).observe(head);
  setHead();
  if (typeof dealThreshold === 'number') state.threshold = dealThreshold;
  $('dealThreshold').value = String(state.threshold);
  $('usedOnly').checked = usedOnly !== false;
  $('shipOnly').checked = shipOnly === true;
  renderCats();
  if (Array.isArray(selectedSources)) state.selected = selectedSources.filter(k => SOURCES[k]);
  // 第一次打開：有勾選平台的地區預設展開
  try { if (!localStorage.getItem('openRegions')) state.selected.forEach(k => openRegions.add(regionOf(k))); } catch {}
  renderSourcePills();
  try {
    const last = JSON.parse(localStorage.getItem('lastForm') || 'null');
    // 打開時只沿用排除字詞等設定；關鍵字、分類和價格範圍不沿用，首頁的搜尋框保持空白
    if (last) fillForm({ ...last, query: '', cat: '', min: '', max: '', sources: null });
  } catch {}
  renderPricePresets();
  state.lastPriceKey = `${$('min').value.trim()}|${$('max').value.trim()}`;
  // 舊版「追蹤全部素人字詞」改成追蹤「素人賣家」分類（保留已看過的商品）
  {
    const { watches = [] } = await store.get('watches');
    if (watches.some(w => w.multi)) {
      await store.set({ watches: watches.map(w => {
        if (!w.multi) return w;
        const { multi, query, ...rest } = w;
        return { ...rest, category: 'naive', query: T`分類：${tr('素人賣家')}`, sources: w.sources?.length ? w.sources : [...DEFAULT_SOURCES], strict: false, seededNames: [], srcStat: {}, seedAt: Date.now() };
      }) });
    }
  }
  await loadFavs();
  renderQuick();
  renderNew(false);
  // 點通知時頁面已經開著：只會改網址的 #，在這裡切到「新上架」。
  // 切過去後把 # 清掉，下次再點通知網址才會再改變
  const openNewFromHash = () => {
    if (location.hash !== '#new') return;
    showTab('new');
    history.replaceState(null, '', location.pathname);
  };
  openNewFromHash();
  window.addEventListener('hashchange', openNewFromHash);
  $('q').focus();
})();
