// 파우치 공식몰 가격 확인 봇 (하루 1회, GitHub Actions)
// - data/catalog.json에 있는 브랜드 공식몰 상품 페이지만 확인해요.
// - 실행할 때마다 robots.txt를 먼저 읽고, 허용된 경로만 요청해요.
// - 같은 사이트에는 요청 사이에 3초 이상 쉬어요. 봇 이름과 연락처를 밝혀요.
// - 결과: data/prices.json (현재 가격 + 가격이 바뀐 날만 기록한 이력)
import fs from 'node:fs/promises';

const BOT = 'pouch-bot';
const UA = `Mozilla/5.0 (compatible; ${BOT}/1.0; +https://github.com/youjin050420-arch/pouch-prototype/blob/main/crawl/README.md)`;
const GAP_MS = 3000;            // 같은 사이트 요청 간격
const HISTORY_MAX = 200;        // 상품별 이력 최대 개수
const ROOT = new URL('..', import.meta.url);
const CATALOG = new URL('data/catalog.json', ROOT), OUT = new URL('data/prices.json', ROOT);
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 날짜
const sleep = ms => new Promise(r => setTimeout(r, ms));
const unent = s => String(s || '').replace(/&amp;/g, '&').replace(/&#39;|&#039;/g, "'").replace(/&quot;/g, '"').trim();
const meta = (h, p) => unent((h.match(new RegExp(`<meta[^>]+property="${p}"[^>]+content="([^"]*)"`)) || [])[1] || '');

async function get(url) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
      const text = await r.text();
      return { status: r.status, url: r.url, text, type: r.headers.get('content-type') || '' };
    } catch { await sleep(2000); }
  }
  return { status: 0, url, text: '', type: '' };
}

/* robots.txt: 내 봇 이름 그룹이 있으면 그걸, 없으면 * 그룹을 써요. 가장 긴 규칙이 이겨요. */
function parseRobots(txt) {
  const groups = []; let cur = null, inUA = false;
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim(); const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/); if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') { if (!cur || !inUA) { cur = { ua: [], rules: [] }; groups.push(cur); } cur.ua.push(v.toLowerCase()); inUA = true; }
    else { inUA = false; if (cur && (k === 'allow' || k === 'disallow') && v) cur.rules.push([k === 'allow', v]); }
  }
  const mine = groups.filter(g => g.ua.some(a => a !== '*' && BOT.startsWith(a)));
  const rules = (mine.length ? mine : groups.filter(g => g.ua.includes('*'))).flatMap(g => g.rules);
  const toRe = p => { const end = p.endsWith('$'); const body = (end ? p.slice(0, -1) : p).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'); return new RegExp('^' + body + (end ? '$' : '')); };
  return path => { let best = null; for (const [allow, p] of rules) if (toRe(p).test(path) && (!best || p.length > best[1].length || (p.length === best[1].length && allow))) best = [allow, p]; return best ? best[0] : true; };
}
const robots = {};
async function allowed(url) {
  const u = new URL(url);
  if (!(u.origin in robots)) {
    const r = await get(u.origin + '/robots.txt'); await sleep(GAP_MS);
    // 404는 제한 없음. 접속 실패·서버 오류·HTML(봇 확인 화면 등)은 안전하게 '금지'로 봐요.
    if (r.status === 404) robots[u.origin] = () => true;
    else if (r.status !== 200 || /<html/i.test(r.text.slice(0, 500))) robots[u.origin] = () => false;
    else robots[u.origin] = parseRobots(r.text);
  }
  return robots[u.origin](u.pathname + u.search);
}

/* 상품 페이지별 가격 읽기 */
async function readCafe24(url) {
  const r = await get(url);
  // 다른 주소(해외 사이트, 접속 확인 화면 등)로 넘어가면 판매 종료가 아니라 확인 실패로 봐요
  if (r.status === 200 && r.url && new URL(r.url).host.replace(/^www\./, '') !== new URL(url).host.replace(/^www\./, '')) return { st: 'err', code: 'redirect' };
  if (r.status === 404 || (r.status === 200 && !/product_no=|\/product\//.test(r.url))) return { st: 'gone' };
  if (r.status !== 200) return { st: 'err', code: r.status };
  const list = +meta(r.text, 'product:price:amount') || null, sale = +meta(r.text, 'product:sale_price:amount') || null;
  const soldout = /product:availability"\s+content="(oos|out of stock)"/i.test(r.text);
  // 가격을 숨기고 100원 같은 자리값만 둔 몰(예: 다른 몰에서 파는 브랜드)은 가격 없음으로 봐요
  const p = sale > 100 ? sale : list > 100 ? list : null;
  return p ? { st: soldout ? 'soldout' : 'ok', p, l: list > 100 ? list : null } : { st: 'err', code: 'noprice' };
}
async function readWoo(url) { // 에뛰드(우커머스): 상품 JSON-LD의 offers
  const r = await get(url);
  if (r.status === 404) return { st: 'gone' };
  if (r.status !== 200) return { st: 'err', code: r.status };
  let p = null, oos = false;
  for (const m of r.text.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/g)) { try { const j = JSON.parse(m[1]); const prod = [].concat(j['@graph'] || j).find(x => x['@type'] === 'Product'); if (!prod) continue; const o = [].concat(prod.offers || [])[0] || {}; p = +(o.price || o.lowPrice || (o.priceSpecification || [])[0]?.price) || null; oos = /OutOfStock/i.test(o.availability || ''); } catch { } }
  return p ? { st: oos ? 'soldout' : 'ok', p, l: p } : { st: 'err', code: 'noprice' };
}
async function readEspoir(url) {
  const r = await get(url);
  if (r.status === 404 || (r.status === 200 && !/shop_prd_view/.test(r.url))) return { st: 'gone' };
  if (r.status !== 200) return { st: 'err', code: r.status };
  const p = +((r.text.match(/id="fb_n_price" value="(\d+)"/) || [])[1]) || null;
  return p ? { st: 'ok', p, l: p } : { st: 'err', code: 'noprice' };
}
async function readTonymoly(url) {
  const r = await get(url);
  if (r.status === 404) return { st: 'gone' };
  if (r.status !== 200) return { st: 'err', code: r.status };
  // 정가(n_prd_list_price)와 화면에 보이는 할인가(price-after, 기본 컬러의 n_opt_dc_price)를 함께 읽어요.
  const l = +((r.text.match(/"n_prd_list_price":(\d+)/) || [])[1]) || null;
  let p = +String((r.text.match(/class="price-after"><span class="sum">([\d,]+)</) || [])[1] || '').replace(/,/g, '') || null;
  if (!p) { const d = r.text.match(/\{[^{}]*"v_flag_default":"Y"[^{}]*\}/); const m = d && d[0].match(/"n_opt_dc_price":(\d+)/); p = m ? +m[1] : null; }
  if (!p || (l && p > l)) p = l;
  return p ? { st: 'ok', p, l: l || p } : { st: 'err', code: 'noprice' };
}
async function readClubclio(url) {
  const id = (url.match(/goodsView\/(\d+)/) || [])[1];
  const r = await get(url);
  if (r.status !== 200) return { st: r.status === 404 ? 'gone' : 'err', code: r.status };
  if (/판매중지된 상품|판매가 중지된|존재하지 않는 상품/.test(r.text)) return { st: 'gone' };
  const list = +meta(r.text, 'product:price:amount') || null;
  let p = null;
  const optUrl = `https://clubclio.co.kr/controller/product/loadOptionDatas/${id}`;
  if (id && await allowed(optUrl)) {
    await sleep(GAP_MS);
    const o = await get(optUrl); const raw = o.text.match(/var devOptionData\s*=\s*(\{[^\n]*?\});/);
    if (raw) { try { const ps = (JSON.parse(raw[1]).options || []).map(x => +x.option_dcprice).filter(x => x > 0); if (ps.length) p = Math.min(...ps); } catch { } }
  }
  return (p || list) ? { st: 'ok', p: p || list, l: list } : { st: 'err', code: 'noprice' };
}
const readerFor = url => /clubclio\.co\.kr/.test(url) ? readClubclio : /etude\.com/.test(url) ? readWoo : /espoir\.com/.test(url) ? readEspoir : /tonymoly\.com/.test(url) ? readTonymoly : readCafe24;

/* 실행 */
const catalog = JSON.parse(await fs.readFile(CATALOG, 'utf8'));
let prev = { items: {} }; try { prev = JSON.parse(await fs.readFile(OUT, 'utf8')); } catch { }
const urls = [...new Set(catalog.items.map(x => x.u).filter(Boolean))];
const byHost = {}; for (const u of urls) (byHost[new URL(u).host] ||= []).push(u);
const items = { ...prev.items }, stat = { ok: 0, changed: 0, gone: 0, blocked: 0, err: 0 };

await Promise.all(Object.entries(byHost).map(async ([host, list]) => {
  for (const url of list) {
    const old = items[url] || { h: [] };
    if (!(await allowed(url))) { items[url] = { ...old, st: 'blocked', d: today }; stat.blocked++; continue; }
    const res = await readerFor(url)(url); await sleep(GAP_MS);
    if (res.st === 'err') { items[url] = { ...old, st: old.p ? (old.st === 'gone' && res.code === 'redirect' ? 'ok' : old.st) : 'err', err: res.code, tried: today }; stat.err++; continue; }
    if (res.st === 'gone') { items[url] = { ...old, st: 'gone', d: today }; stat.gone++; continue; }
    const h = (old.h || []).slice(); const last = h[h.length - 1];
    if (!last || last[1] !== res.p) { h.push([today, res.p]); if (last) stat.changed++; }
    while (h.length > HISTORY_MAX) h.shift();
    const ps = h.map(x => x[1]), lo = Math.min(...ps), hi = Math.max(...ps);
    items[url] = { st: res.st, p: res.p, l: res.l || null, d: today, since: old.since || today, h, lo, loD: (h.filter(x => x[1] === lo).pop() || [])[0], hi };
    stat.ok++;
  }
  // 한 사이트 상품이 전부 '판매 종료'로 나오면 사이트가 접속을 막거나 바뀐 것으로 보고 이전 상태로 되돌려요
  if (list.length >= 5 && list.every(u => items[u] && items[u].st === 'gone' && items[u].d === today)) list.forEach(u => { const o = prev.items[u]; if (o) items[u] = { ...o, st: o.st === 'gone' ? 'ok' : o.st, err: 'all-gone', tried: today }; });
  console.log(host, 'done', list.length);
}));

// 카탈로그에서 빠진 상품은 지워요
for (const k of Object.keys(items)) if (!urls.includes(k)) delete items[k];
const out = { v: 1, updated: new Date().toISOString(), date: today, bot: UA, stat, items };
await fs.writeFile(OUT, JSON.stringify(out));
console.log(JSON.stringify(stat));
