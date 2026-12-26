'use strict';
/* UNIQLO／GU 台日比價 — 純前端，無第三方腳本。所有來自資料檔的文字輸出前一律經 esc() 跳脫。 */

const VERSION = '0.5.0';
const BRANDS = { uniqlo: 'UNIQLO', gu: 'GU' };
const TAX = 1.1;            // 日本消費稅 10%
const PAGE = 60;            // 每批渲染卡片數
const PUSH_DELAY = 2000;    // 點愛心後延遲寫回遠端（毫秒）
const PRUNE_MS = 90 * 864e5; // on:false 超過 90 天於寫入時清除

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https:\/\//.test(u || '') ? u : '');   // 擋掉 javascript: 之類的網址
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem(k); },
};
const nt = (n) => 'NT$' + Math.round(n).toLocaleString('en-US');
const yen = (n) => '¥' + Math.round(n).toLocaleString('en-US');
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false }) : '—');

const state = {
  brand: BRANDS[store.get('brand')] ? store.get('brand') : 'uniqlo',
  view: 'cmp',
  data: {},          // brand → { raw, items }
  liveRate: null,    // { value, time } ｜ null
  liveRateError: null,
  shown: [],         // 目前篩選結果
  rendered: 0,
};

/* ---------- 匯率 ---------- */

function rateInfo() {
  const manual = store.get('rateOverride', null);
  if (typeof manual === 'number' && manual > 0) return { value: manual, short: '手動', label: '手動覆寫（此裝置）', warn: null };
  if (state.liveRate) {
    return { value: state.liveRate.value, short: '即時', label: `open.er-api.com 即時（對方更新於 ${fmtTime(state.liveRate.time)}）`, warn: null };
  }
  const r = state.data[state.brand]?.raw.rate;
  if (!r) return null;
  return {
    value: r.JPY_TWD,
    short: state.liveRateError ? '資料檔，即時抓取失敗' : '資料檔',
    label: `資料檔內匯率（${r.source}，${fmtTime(r.updatedAt)}）`,
    warn: state.liveRateError ? `即時匯率抓取失敗（${state.liveRateError}），改用資料檔內匯率。` : null,
  };
}

async function loadLiveRate() {
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/JPY', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const v = j?.rates?.TWD;
    if (j.result !== 'success' || typeof v !== 'number' || !(v > 0)) throw new Error('回傳格式異常');
    state.liveRate = { value: v, time: j.time_last_update_unix ? new Date(j.time_last_update_unix * 1000).toISOString() : null };
    state.liveRateError = null;
  } catch (e) {
    state.liveRate = null;
    state.liveRateError = e.message;
  }
}

/* ---------- 資料 ---------- */

function toItems(raw, brand) {
  const mk = (kind, p) => {
    const jp = p.jp;
    return {
      kind, code: p.code, name: p.name || jp.name, gender: p.gender || '', tw: p.tw || null, jp,
      key: kind === 'cmp' ? `${brand}|${p.code}|${jp.id}` : `${brand}|jp|${jp.id}`,
      hay: [p.name, jp.name, p.code, jp.id, ...(jp.codes || [])].join(' ').toLowerCase(),
    };
  };
  return [...raw.products.map((p) => mk('cmp', p)), ...raw.jpOnly.map((p) => mk('jp', p))];
}

async function loadBrand(brand) {
  if (state.data[brand]) return;
  const r = await fetch(`data/${brand}.json`, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`資料檔 data/${brand}.json 讀取失敗（HTTP ${r.status}）`);
  const raw = await r.json();
  if (!Array.isArray(raw.products) || !Array.isArray(raw.jpOnly)) throw new Error('資料檔格式不符');
  state.data[brand] = { raw, items: toItems(raw, brand) };
}

/** 主要比較基準：'ex' 免稅（預設）｜'in' 含稅。存在此裝置。 */
const getBasis = () => (store.get('basis', 'ex') === 'in' ? 'in' : 'ex');

/** 每款算出含稅、免稅兩個情境（日圓、台幣、與台灣價差）；main 為主要比較基準，alt 為另一個。 */
function calc(it, rate) {
  const jpy = it.jp.price;
  const p = it.tw ? it.tw.price : null;
  const scene = (label, y) => {
    const twd = Math.round(y * rate);
    return p == null ? { label, yen: y, twd } : { label, yen: y, twd, d: p - twd, pct: (p - twd) / p };
  };
  const inc = scene('含稅', jpy);
  const ex = scene('免稅', Math.round(jpy / TAX));
  return getBasis() === 'ex' ? { jpy, main: ex, alt: inc } : { jpy, main: inc, alt: ex };
}

/* ---------- 收藏（本機＋GitHub 同步） ---------- */

const favs = store.get('favs', {}) || {};      // { key: { t, on } }
const isFav = (key) => !!favs[key]?.on;
const saveFavs = () => store.set('favs', favs);

const sync = { cfg: store.get('gh', null), sha: null, timer: null, dirty: false, stopped: false, chain: Promise.resolve() };
const syncReady = () => !!(sync.cfg?.token && sync.cfg.owner && sync.cfg.repo) && !sync.stopped;

function setSync(text, isErr) {
  const el = $('#syncStatus');
  el.textContent = text;
  el.classList.toggle('err', !!isErr);
}

class AuthError extends Error {}

function ghFetch(method, body) {
  const { owner, repo, token } = sync.cfg;
  return fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/favs.json`, {
    method, cache: 'no-store',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/** 讀遠端並與本機合併（同一 key 取 t 較新者）。回傳 { localChanged, remoteBehind }。 */
async function pull() {
  const r = await ghFetch('GET');
  let remote = {};
  if (r.status === 401) throw new AuthError();
  if (r.status === 404) sync.sha = null;            // 檔案尚未建立（repo／權限錯誤會在寫入時浮現）
  else if (!r.ok) throw new Error('讀取失敗 HTTP ' + r.status);
  else {
    const j = await r.json();
    sync.sha = j.sha;
    const text = atob((j.content || '').replace(/\s/g, ''));
    remote = (text ? JSON.parse(text) : {}).items || {};
  }
  let localChanged = false;
  for (const [k, v] of Object.entries(remote)) {
    if (typeof v?.t !== 'number' || typeof v.on !== 'boolean') continue;
    if (!favs[k] || v.t > favs[k].t) { favs[k] = { t: v.t, on: v.on }; localChanged = true; }
  }
  const remoteBehind = Object.entries(favs).some(([k, v]) => !remote[k] || v.t > remote[k].t);
  if (localChanged) { saveFavs(); onFavsChanged(); }
  return { localChanged, remoteBehind };
}

/** 寫回遠端；409／422（sha 過期）時重新讀取→合併→再寫，最多 3 次。 */
async function push() {
  for (let i = 0; i < 3; i++) {
    const now = Date.now();
    for (const [k, v] of Object.entries(favs)) if (!v.on && now - v.t > PRUNE_MS) delete favs[k];
    saveFavs();
    const body = { message: 'update favs', content: btoa(JSON.stringify({ version: 1, items: favs })) };
    if (sync.sha) body.sha = sync.sha;
    const r = await ghFetch('PUT', body);
    if (r.ok) { sync.sha = (await r.json()).content.sha; return; }
    if (r.status === 401) throw new AuthError();
    if (r.status === 409 || r.status === 422) { await pull(); continue; }
    if (r.status === 404 || r.status === 403) throw new Error('找不到 repo 或權杖沒有寫入權限');
    throw new Error('寫入失敗 HTTP ' + r.status);
  }
  throw new Error('連續 3 次寫入衝突');
}

/** 排隊執行一次同步，避免讀寫交錯。pullFirst=false 時直接寫（點愛心後）。 */
function syncNow(pullFirst) {
  if (!syncReady()) return;
  sync.chain = sync.chain.then(async () => {
    if (!syncReady()) return;
    setSync('同步中…');
    try {
      let need = sync.dirty;
      if (pullFirst) need = (await pull()).remoteBehind || need;
      if (need) await push();
      sync.dirty = false;
      setSync('收藏已同步 ' + new Date().toLocaleTimeString('zh-TW', { hour12: false }));
    } catch (e) {
      if (e instanceof AuthError) {
        sync.stopped = true;                          // 401 不重試，等使用者重新輸入
        setSync('權杖失效，請到「設定」重新輸入（收藏暫為單機）', true);
      } else {
        setSync('同步失敗：' + e.message + '（本機收藏仍保留）', true);
      }
    }
  });
}

function toggleFav(key) {
  favs[key] = { t: Date.now(), on: !isFav(key) };
  saveFavs();
  onFavsChanged();
  if (!syncReady()) return;
  sync.dirty = true;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(() => syncNow(false), PUSH_DELAY);
}

function onFavsChanged() {
  if ($('#favOnly').checked) { render(); return; }
  document.querySelectorAll('.fav').forEach((b) => b.setAttribute('aria-pressed', String(isFav(b.dataset.key))));
  updateFavCount();
}

function updateFavCount() {
  const items = state.data[state.brand]?.items || [];
  // 台灣同一編號偶有多筆上架（不同價格組），收藏 key 相同，計數以 key 去重
  $('#nFav').textContent = new Set(items.filter((it) => isFav(it.key)).map((it) => it.key)).size;
}

/* ---------- 篩選、排序、渲染 ---------- */

function applyFilters() {
  const d = state.data[state.brand];
  const rate = rateInfo()?.value;
  if (!d || !rate) return [];
  const terms = $('#q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const gender = $('#gender').value, sale = $('#sale').value;
  const jpCheaper = $('#jpCheaper').checked, favOnly = $('#favOnly').checked;
  const out = [];
  for (const it of d.items) {
    if (terms.length ? !terms.every((t) => it.hay.includes(t)) : it.kind !== state.view) continue;
    if (gender && it.gender !== gender) continue;
    const twSale = !!it.tw?.sale, jpSale = !!it.jp.sale;
    if (sale === 'tw' && !twSale) continue;
    if (sale === 'jp' && !jpSale) continue;
    if (sale === 'none' && (twSale || jpSale)) continue;
    if (favOnly && !isFav(it.key)) continue;
    const c = calc(it, rate);
    if (jpCheaper && !(c.main.d > 0)) continue;  // 依主要比較基準；僅日本商品沒有價差，一併排除
    out.push({ it, c });
  }
  const sort = $('#sort').value;
  const num = (v, missing) => (typeof v === 'number' ? v : missing);
  const keyOf = {
    jpCheap: (x) => -num(x.c.main.pct, -Infinity),
    twCheap: (x) => num(x.c.main.pct, Infinity),
    tw: (x) => num(x.it.tw?.price, Infinity),
    jp: (x) => x.c.jpy,
  }[sort];
  out.sort((a, b) => keyOf(a) - keyOf(b) || a.c.jpy - b.c.jpy);
  return out;
}

const SALE_TEXT = { limited: '期間限定', discount: '降價' };

function diffText(sc) {
  const p = (Math.abs(sc.pct) * 100).toFixed(1) + '%';
  if (sc.d > 0) return { cls: 'cheap', text: `日本便宜 ${nt(sc.d)}（${p}）` };
  if (sc.d < 0) return { cls: 'dear', text: `台灣便宜 ${nt(-sc.d)}（${p}）` };
  return { cls: '', text: '同價' };
}

function cardHtml({ it, c }, showKind) {
  const { tw, jp } = it;
  const { main, alt } = c;
  const img = safeUrl(tw?.img) || safeUrl(jp.img);
  let twHtml = '<div class="tw"><span class="lbl">台灣</span> —（台灣官網無此款）</div>';
  if (tw) {
    const until = tw.sale?.until ? ' 至 ' + new Date(tw.sale.until).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' }) : '';
    twHtml = `<div class="tw"><span class="lbl">台灣</span> <b>${nt(tw.price)}${tw.maxPrice > tw.price ? '～' + nt(tw.maxPrice) : ''}</b>`
      + (tw.origin ? `<s>${nt(tw.origin)}</s>` : '')
      + (tw.sale ? `<span class="tag">${esc(SALE_TEXT[tw.sale.type] || '特價')}${esc(until)}</span>` : '') + '</div>';
  }
  // 部分顏色降價時日本官網拆成多個價格組：以「顏色數最多」那組比較，另標示其他顏色的含稅價
  const other = [jp.minPrice < jp.price && yen(jp.minPrice), jp.maxPrice > jp.price && yen(jp.maxPrice)].filter(Boolean);
  const range = other.length ? `<div class="note">以多數顏色的價格計；部分色含稅 ${other.join('、')}</div>` : '';
  const md = tw ? diffText(main) : null;
  const ad = tw ? diffText(alt) : null;
  const links = [tw && safeUrl(tw.url) && `<a href="${esc(tw.url)}" target="_blank" rel="noopener noreferrer">台灣官網</a>`,
    safeUrl(jp.url) && `<a href="${esc(jp.url)}" target="_blank" rel="noopener noreferrer">日本官網</a>`].filter(Boolean).join('');
  return `<article class="card">
<div class="pic">${img ? `<img loading="lazy" referrerpolicy="no-referrer" alt="" src="${esc(img)}">` : ''}
<button type="button" class="fav" data-key="${esc(it.key)}" aria-pressed="${isFav(it.key)}" aria-label="收藏">♥</button>
${showKind ? `<span class="badge">${it.kind === 'cmp' ? '台日比價' : '僅日本'}</span>` : ''}</div>
<div class="body">
<h3>${esc(it.name)}</h3>
${tw ? `<p class="jpname">${esc(jp.name)}</p>` : ''}
<p class="codes">${tw ? '台 ' + esc(it.code) + '・' : ''}日 ${esc(jp.id)}${jp.codes?.length > 1 ? '（' + esc(jp.codes.join('、')) + '）' : ''}</p>
${twHtml}
<div class="jp"><span class="lbl">日本${main.label}</span> <b>${nt(main.twd)}</b> <span class="lbl">${yen(main.yen)}</span>${jp.sale ? ` <span class="tag">${esc(SALE_TEXT[jp.sale.type] || '特價')}</span>` : ''}</div>
${md ? `<div><span class="verdict ${md.cls}">${md.text}</span></div>` : ''}
<div class="alt">${alt.label} ${yen(alt.yen)} ≈ ${nt(alt.twd)}${ad ? '，' + ad.text : ''}</div>
${range}
<div class="links">${links}</div>
</div></article>`;
}

function renderMore() {
  const searching = !!$('#q').value.trim();
  const next = state.shown.slice(state.rendered, state.rendered + PAGE);
  if (!next.length) return;
  $('#list').insertAdjacentHTML('beforeend', next.map((x) => cardHtml(x, searching)).join(''));
  state.rendered += next.length;
}

function render() {
  const d = state.data[state.brand];
  document.querySelectorAll('#brands button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.brand === state.brand)));
  document.querySelectorAll('#views button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === state.view)));
  $('#list').innerHTML = '';
  state.rendered = 0;
  state.shown = applyFilters();
  if (d) {
    $('#nCmp').textContent = d.raw.products.length;
    $('#nJp').textContent = d.raw.jpOnly.length;
  }
  updateFavCount();
  renderMore();
  renderSummary();
}

const STALE_MS = 48 * 36e5;   // 資料超過 2 天沒更新就標示（每日排程可能失敗）
const shortTime = (iso) => new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** 頂部一行摘要：符合款數・資料時間・匯率。點資料開「資訊」，點匯率開「設定」。 */
function renderSummary() {
  const d = state.data[state.brand];
  const r = rateInfo();
  const searching = !!$('#q').value.trim();
  const n = state.shown.length;
  const count = !d ? '' : `${searching ? '搜尋（含僅日本）' : state.view === 'cmp' ? '台日比價' : '僅日本'}：符合 ${n.toLocaleString('en-US')} 款（以${getBasis() === 'ex' ? '免稅' : '含稅'}價比較）`
    + (n ? '' : '。沒有符合條件的商品（僅日本商品無價差，「只看日本較便宜」會排除它們）');
  const stale = d && Date.now() - new Date(d.raw.updatedAt).getTime() > STALE_MS;
  const dataChip = d
    ? `<button type="button" class="chip${stale ? ' warn' : ''}" data-open="info">資料 ${esc(shortTime(d.raw.updatedAt))}${stale ? '（超過 2 天未更新）' : ''}</button>`
    : '<button type="button" class="chip warn" data-open="info">資料 —</button>';
  const rateChip = r
    ? `<button type="button" class="chip${r.warn ? ' warn' : ''}" data-open="rate">匯率 ${esc(r.value.toFixed(4))}（${esc(r.short)}）</button>`
    : '<button type="button" class="chip warn" data-open="rate">匯率 —（資料不足）</button>';
  $('#summary').innerHTML = `<span>${esc(count)}</span>${dataChip}${rateChip}`;
  $('#ver').textContent = ` 版本 v${VERSION}`;
}

function openInfo() {
  const d = state.data[state.brand];
  const r = rateInfo();
  const st = d?.raw.stats;
  const num = (v) => (typeof v === 'number' ? v.toLocaleString('en-US') + ' 款' : '—');
  const rows = [
    ['品牌', BRANDS[state.brand]],
    ['資料更新時間', d ? fmtTime(d.raw.updatedAt) : '—（資料未載入）'],
    ['台灣商品', num(st?.tw)],
    ['日本商品', num(st?.jp)],
    ['配對成功', num(st?.matched)],
    ['僅日本', num(st?.jpOnly)],
    ['目前匯率', r ? `1 日圓 = ${r.value} 台幣` : '—（資料不足）'],
    ['匯率來源', r ? r.label : '—'],
    ...(r?.warn ? [['匯率警示', r.warn]] : []),
    ['主要比較基準', (getBasis() === 'ex' ? '免稅價' : '含稅價') + '（可在「設定」切換；排序與「只看日本較便宜」跟著它）'],
    ['免稅價', '含稅價 ÷ 1.1，四捨五入到整數。同一店舖單日購物未稅滿 ¥5,000 才適用'],
    ['價差', '台灣售價 − 日本換算價；百分比的分母為台灣售價'],
    ['日本多種價格', '部分顏色降價的款式，以顏色數最多的價格比較'],
    ['版本', 'v' + VERSION],
  ];
  $('#infoTable').innerHTML = rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('');
  $('#info').showModal();
}

function fillGenders() {
  const items = state.data[state.brand]?.items || [];
  const list = [...new Set(items.map((it) => it.gender).filter(Boolean))].sort();
  const cur = $('#gender').value;
  $('#gender').innerHTML = '<option value="">性別：全部</option>' + list.map((g) => `<option>${esc(g)}</option>`).join('');
  $('#gender').value = list.includes(cur) ? cur : '';
}

function showMsg(text) {
  $('#msg').textContent = text || '';
  $('#msg').hidden = !text;
}

async function switchBrand(brand) {
  state.brand = brand;
  store.set('brand', brand);
  showMsg('');
  try {
    await loadBrand(brand);
  } catch (e) {
    showMsg(`${BRANDS[brand]} 資料載入失敗：${e.message}`);
  }
  if (state.brand !== brand) return;   // 載入期間又切走了
  fillGenders();
  render();
}

/* ---------- 設定面板 ---------- */

function openSettings() {
  const manual = store.get('rateOverride', null);
  $('#rateOverride').value = manual ?? '';
  $('#basis').value = getBasis();
  $('#ghOwner').value = sync.cfg?.owner || '';
  $('#ghRepo').value = sync.cfg?.repo || '';
  $('#ghToken').value = '';
  $('#ghToken').placeholder = sync.cfg?.token ? '已設定（留空＝不變）' : '尚未設定';
  $('#settingsErr').hidden = true;
  $('#linkBox').hidden = true;
  $('#setupLink').value = '';
  $('#copyMsg').textContent = '';
  $('#settings').showModal();
}

function saveSettings(ev) {
  ev.preventDefault();
  const fail = (t) => { $('#settingsErr').textContent = t; $('#settingsErr').hidden = false; };
  const rv = $('#rateOverride').value.trim();
  if (rv && !(Number(rv) > 0 && Number(rv) < 1)) return fail('匯率需介於 0 與 1 之間（例：0.2135）');
  const owner = $('#ghOwner').value.trim(), repo = $('#ghRepo').value.trim();
  const token = $('#ghToken').value.trim() || sync.cfg?.token || '';
  const any = owner || repo || token;
  if (any && !(owner && repo && token)) return fail('同步需同時填寫 owner、repo 與權杖（或三者皆留空）');
  if (any && !(/^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(repo))) return fail('owner／repo 只能含英數字、-、_、.');
  if (rv) store.set('rateOverride', Number(rv)); else store.del('rateOverride');
  store.set('basis', $('#basis').value === 'in' ? 'in' : 'ex');
  if (any) { sync.cfg = { owner, repo, token }; store.set('gh', sync.cfg); } else { sync.cfg = null; store.del('gh'); }
  sync.sha = null; sync.stopped = false;
  $('#settings').close();
  initSyncStatus();
  syncNow(true);
  render();
}

function clearToken() {
  sync.cfg = null; sync.sha = null; sync.stopped = false; sync.dirty = false;
  clearTimeout(sync.timer);
  store.del('gh');
  $('#settings').close();
  initSyncStatus();
}

/* 設定連結：把 owner／repo／權杖放在網址的 # 片段（片段不會送到伺服器），另一台裝置打開即完成設定。 */

const SETUP_PREFIX = '#setup=';
const validCfg = (c) => !!c && [c.owner, c.repo].every((v) => typeof v === 'string' && /^[\w.-]+$/.test(v))
  && typeof c.token === 'string' && /^[\w-]+$/.test(c.token);

function makeSetupLink() {
  const fail = (t) => { $('#settingsErr').textContent = t; $('#settingsErr').hidden = false; };
  if (!validCfg(sync.cfg)) return fail('請先在這台裝置填好 owner、repo 與權杖並按「儲存」，再產生設定連結');
  const payload = btoa(JSON.stringify({ o: sync.cfg.owner, r: sync.cfg.repo, t: sync.cfg.token }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  $('#setupLink').value = location.origin + location.pathname + SETUP_PREFIX + payload;
  $('#settingsErr').hidden = true;
  $('#linkBox').hidden = false;
  $('#setupLink').select();
}

async function copySetupLink() {
  try {
    await navigator.clipboard.writeText($('#setupLink').value);
    $('#copyMsg').textContent = '已複製';
  } catch {
    $('#setupLink').select();
    $('#copyMsg').textContent = '無法自動複製，請手動長按／Ctrl+C 複製';
  }
}

/** 開頁時若網址帶設定連結：先把片段從網址列與瀏覽紀錄清掉，確認後才存入此裝置。 */
function applySetupLink() {
  if (!location.hash.startsWith(SETUP_PREFIX)) return;
  const raw = location.hash.slice(SETUP_PREFIX.length);
  history.replaceState(null, '', location.pathname + location.search);
  let cfg = null;
  try {
    const j = JSON.parse(atob(raw.replace(/-/g, '+').replace(/_/g, '/')));
    cfg = { owner: j.o, repo: j.r, token: j.t };
  } catch { /* 格式錯誤，下面統一回報 */ }
  if (!validCfg(cfg)) { showMsg('設定連結格式不正確，未套用。請重新產生連結。'); return; }
  const old = sync.cfg ? `\n（會取代此裝置原有的設定：${sync.cfg.owner}/${sync.cfg.repo}）` : '';
  if (!confirm(`要套用設定連結，讓這台裝置的收藏同步到 GitHub repo「${cfg.owner}/${cfg.repo}」嗎？${old}\n\n只有連結是你自己產生的才按確定。`)) return;
  sync.cfg = cfg; sync.sha = null; sync.stopped = false;
  store.set('gh', cfg);
}

function initSyncStatus() {
  setSync(syncReady() ? '收藏同步：已設定' : '收藏：單機（未設定同步）');
}

/* ---------- 啟動 ---------- */

function init() {
  $('#brands').innerHTML = Object.entries(BRANDS)
    .map(([k, n]) => `<button type="button" data-brand="${esc(k)}">${esc(n)}</button>`).join('');
  $('#brands').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) switchBrand(b.dataset.brand); });
  $('#views').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { state.view = b.dataset.view; render(); } });
  let t;
  $('#q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(render, 150); });
  for (const id of ['#gender', '#sale', '#sort', '#jpCheaper', '#favOnly']) $(id).addEventListener('change', render);
  $('#list').addEventListener('click', (e) => { const b = e.target.closest('.fav'); if (b) toggleFav(b.dataset.key); });
  new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) renderMore(); }, { rootMargin: '800px' }).observe($('#more'));
  $('#openSettings').addEventListener('click', openSettings);
  $('#openInfo').addEventListener('click', openInfo);
  $('#closeInfo').addEventListener('click', () => $('#info').close());
  $('#summary').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open]');
    if (!b) return;
    if (b.dataset.open === 'info') openInfo();
    else { openSettings(); $('#rateOverride').focus(); }
  });
  $('#closeSettings').addEventListener('click', () => $('#settings').close());
  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#clearToken').addEventListener('click', clearToken);
  $('#makeLink').addEventListener('click', makeSetupLink);
  $('#copyLink').addEventListener('click', copySetupLink);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(true); });

  applySetupLink();
  initSyncStatus();
  syncNow(true);                              // 開頁：讀遠端 → 合併
  switchBrand(state.brand);                   // 先用資料檔匯率顯示
  loadLiveRate().then(render);                // 即時匯率到了再重算
}

init();
