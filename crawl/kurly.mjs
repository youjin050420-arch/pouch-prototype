// 컬리 메이크업 제품 모으기 (pouch-bot)
// - robots.txt: www.kurly.com은 일반 봇에게 상품 페이지(/goods/)와 사이트맵을 허용해요. api.kurly.com은 막혀 있어서 쓰지 않아요.
// - 사이트맵의 상품 번호로 상품 페이지를 하나씩 열고, 페이지에 들어 있는 상품 정보(__NEXT_DATA__)만 읽어요. 요청 간격 3초 이상.
// - 한 번에 정해진 시간만 돌고(기본 320분), 진행 상황을 data/kurly-scan.json에 저장해 다음 실행에서 이어 가요.
// - 1단계: 아직 안 본 상품 번호(새 상품부터). 2단계: 저장한 메이크업 제품 중 하루 넘게 안 본 것의 가격 다시 확인.
// - 결과: data/kurly.json (파우치 앱이 읽는 메이크업 제품 목록)
import fs from 'node:fs/promises';

const BOT = 'pouch-bot';
const UA = `Mozilla/5.0 (compatible; ${BOT}/1.0; +https://github.com/youjin050420-arch/pouch-prototype/blob/main/crawl/README.md)`;
const ORIGIN = 'https://www.kurly.com';
const BUDGET_MIN = +(process.env.BUDGET_MIN || 320);
const REFRESH_DAYS = 1;
const ROOT = new URL('..', import.meta.url);
const STATE = new URL('data/kurly-scan.json', ROOT), OUT = new URL('data/kurly.json', ROOT);
const t0 = Date.now(), left = () => BUDGET_MIN * 60e3 - (Date.now() - t0);
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
    return { status: r.status, text: await r.text() };
  } catch { return { status: 0, text: '' }; }
}

/* robots.txt (* 그룹 또는 pouch-bot 그룹): 허용 여부 + Crawl-delay */
function parseRobots(txt) {
  const groups = []; let cur = null, inUA = false;
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim(); const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/); if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') { if (!cur || !inUA) { cur = { ua: [], rules: [], delay: 0 }; groups.push(cur); } cur.ua.push(v.toLowerCase()); inUA = true; }
    else { inUA = false; if (!cur) continue; if ((k === 'allow' || k === 'disallow') && v) cur.rules.push([k === 'allow', v]); if (k === 'crawl-delay') cur.delay = +v || 0; }
  }
  const mine = groups.filter(g => g.ua.some(a => a !== '*' && BOT.startsWith(a)));
  const use = mine.length ? mine : groups.filter(g => g.ua.includes('*'));
  const rules = use.flatMap(g => g.rules), delay = Math.max(0, ...use.map(g => g.delay));
  const toRe = p => { const end = p.endsWith('$'); const body = (end ? p.slice(0, -1) : p).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'); return new RegExp('^' + body + (end ? '$' : '')); };
  const allow = path => { let best = null; for (const [a, p] of rules) if (toRe(p).test(path) && (!best || p.length > best[1].length || (p.length === best[1].length && a))) best = [a, p]; return best ? best[0] : true; };
  return { allow, delay };
}

/* 상품 페이지 읽기: Next.js가 페이지에 넣어 둔 상품 정보 */
function readPage(h) {
  const m = h.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  let p; try { p = JSON.parse(m[1]).props.pageProps.product; } catch { return null; }
  if (!p) return { gone: true }; // 판매하지 않는 상품은 정보 없이 추천 화면만 나와요
  const brand = (p.brandInfo && p.brandInfo.nameGate && p.brandInfo.nameGate.name) || ((String(p.name).match(/^\[([^\]]+)\]/) || [])[1]) || '';
  const price = +(p.discountedPrice || p.basePrice) || null;
  const deals = (p.dealProducts || []).map(d => ({ no: String(d.no), n: String(d.name || ''), p: +(d.discountedPrice || d.basePrice) || null, so: !!d.isSoldOut }));
  return {
    n: String(p.name || '').trim(), b: String(brand).trim(), p: price, l: +p.basePrice || null, i: p.mainImageUrl || '',
    so: !!p.isSoldOut, sites: p.productSites || [], path: (p.categoryNames || []).slice(1), deals
  };
}
const isMakeup = x => x.sites.includes('BEAUTY') && x.path.some(c => /메이크업/.test(c)) && !x.path.some(c => /네일|페디|소품|브러쉬|브러시|퍼프/.test(c));

/* 실행 */
let state = { v: 1, seen: {}, items: {}, startedAt: today };
try { state = JSON.parse(await fs.readFile(STATE, 'utf8')); } catch { }
const rb = await get(ORIGIN + '/robots.txt');
if (rb.status !== 200 || /<html/i.test(rb.text.slice(0, 500))) { console.log('robots.txt를 읽지 못해 멈춰요', rb.status); process.exit(0); }
const robots = parseRobots(rb.text), GAP = Math.max(3, robots.delay) * 1000;
console.log('gap', GAP / 1000, 's');
await sleep(GAP);

// 사이트맵: 실행할 때마다 상품 번호 목록을 새로 읽어요 (상태 파일에는 번호 목록을 남기지 않아요)
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean); // 시험용: 지정한 번호만
let all = ONLY;
if (!ONLY.length) {
  const idx = await get(ORIGIN + '/sitemap/index-sitemap.xml'); await sleep(GAP);
  const maps = [...idx.text.matchAll(/<loc>([^<]*\/sitemap\/goods-\d+\.xml)<\/loc>/g)].map(m => m[1]);
  const ids = new Set();
  for (const u of maps) { if (!robots.allow(new URL(u).pathname)) continue; const r = await get(u); await sleep(GAP); for (const m of r.text.matchAll(/\/goods\/(\d+)/g)) ids.add(m[1]); }
  all = [...ids].sort((a, b) => b - a);
  delete state.ids; delete state.smDate;
}
state.total = ONLY.length ? state.total : all.length;
const todo = all.filter(no => !(no in state.seen));
const stale = Object.entries(state.items).filter(([, x]) => x.st !== 'gone' && (!x.d || (Date.parse(today) - Date.parse(x.d)) / 864e5 >= REFRESH_DAYS)).sort((a, b) => String(a[1].d).localeCompare(String(b[1].d))).map(([no]) => no);
console.log('goods', all.length, 'new', todo.length, 'refresh', stale.length);

let saveN = 0; const done = { scanned: 0, makeup: 0, refreshed: 0, gone: 0, err: 0 };
async function save() { await fs.writeFile(STATE, JSON.stringify(state)); await fs.writeFile(OUT, JSON.stringify(build())); }
process.on('SIGTERM', async () => { await save(); process.exit(0); });

// 새 상품을 먼저 보되, 저장한 메이크업 제품 가격 확인도 실행마다 조금씩 섞어요 (새 상품 20개마다 1개)
const queue = []; { let s = 0; todo.forEach((n, i) => { queue.push([n, 'new']); if (i % 20 === 19 && s < stale.length) queue.push([stale[s++], 'refresh']); }); stale.slice(s).forEach(n => queue.push([n, 'refresh'])); }
// 판매 안 함/오류가 100개 넘게 이어지면 접속이 막힌 것으로 보고, 그 구간은 '확인함'에서 빼고 멈춰요
let streak = [], n = 0;
const miss = no => { streak.push(no); if (streak.length >= 100) { streak.forEach(x => { delete state.seen[x]; }); console.log('읽지 못한 페이지가 100개 넘게 이어져서 멈춰요'); return true; } return false; };
for (const [no, phase] of queue) {
  if (left() < GAP + 60e3) break;
  if (++n % 500 === 0) console.log(n, JSON.stringify(done));
  const path = `/goods/${no}`;
  if (!robots.allow(path)) { state.seen[no] = 0; continue; }
  const r = await get(ORIGIN + path); await sleep(GAP);
  if (r.status === 404) { state.seen[no] = 0; if (state.items[no]) state.items[no].st = 'gone'; done.gone++; continue; }
  const x = r.status === 200 ? readPage(r.text) : null;
  if (!x) { done.err++; if (r.status === 429 || r.status === 403) { console.log('요청이 막혀서 멈춰요', r.status); break; } if (miss(no)) break; continue; }
  if (x.gone) { state.seen[no] = 0; if (state.items[no]) { state.items[no].st = 'gone'; state.items[no].d = today; } done.gone++; if (miss(no)) break; continue; }
  streak = [];
  if (!isMakeup(x)) { state.seen[no] = 0; delete state.items[no]; done.scanned++; continue; }
  state.seen[no] = 1;
  const old = state.items[no] || {}, h = (old.h || []).slice();
  if (x.p && (!h.length || h[h.length - 1][1] !== x.p)) h.push([today, x.p]);
  state.items[no] = { n: x.n, b: x.b, p: x.p, l: x.l, i: x.i, c: x.path[x.path.length - 1] || '', st: x.so ? 'soldout' : 'ok', d: today, since: old.since || today, h: h.slice(-100),
    k: x.deals.length > 1 ? x.deals.map(d => [d.n, d.p, d.so ? 1 : 0, d.no]) : [] };
  phase === 'new' ? (done.scanned++, done.makeup++) : done.refreshed++;
  if (++saveN % 40 === 0) await save();
}
state.lastRun = new Date().toISOString();
await save();
console.log(JSON.stringify({ ...done, seen: Object.keys(state.seen).length, total: state.total, makeup: Object.keys(state.items).length }));

/* 앱이 읽는 목록 */
function build() {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const strip = (n, b) => String(n).replace(/^\[[^\]]*\]\s*/, '').replace(b ? new RegExp('^' + esc(b) + '\\s+', 'i') : /^$/, '').trim();
  const guess = (n, c) => /컨실러/.test(n) ? '컨실러' : /쿠션|파운데이션|팩트|파우더|비비|BB|프라이머|베이스/i.test(n) ? '파운데이션' : /라이너/.test(n) ? '아이라이너' : /브로우|눈썹/.test(n) ? '아이브로우' : /마스카라/.test(n) ? '마스카라' : /블러셔|블러쉬|치크/.test(n) ? '블러셔' : /하이라이터|셰이딩|쉐딩|컨투어/.test(n) ? '하이라이터' : /섀도|쉐도|새도|팔레트|글리터/.test(n) ? '아이섀도' : /립|틴트|글로스|루즈/.test(n) ? '립스틱' : /립/.test(c) ? '립스틱' : /아이/.test(c) ? '아이섀도' : /베이스/.test(c) ? '파운데이션' : '기타';
  // 이름에서 '13종', '(택1)', 괄호 설명을 빼요
  const tidy = n => String(n).replace(/\([^)]*\)/g, ' ').replace(/,?\s*택\s*1/g, ' ').replace(/,?\s*\d+\s*종(?![가-힣])/g, ' ').replace(/\s*,\s*$/, '').replace(/\s+/g, ' ').trim();
  const cp = t => t.toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
  const out = Object.entries(state.items).filter(([, x]) => x.st !== 'gone').map(([no, x]) => {
    const name = tidy(strip(x.n, x.b)) || strip(x.n, x.b), cn = cp(name);
    // 옵션 이름에서 상품 이름과 겹치는 앞부분을 빼고 컬러 이름만 남겨요
    const k = (x.k || []).map(([dn, dp, dso, dno]) => { const full = tidy(strip(dn, x.b)).replace(/^-\s*/, ''); const w = full.split(/\s+/); let i = 0, acc = '';
      while (i < w.length - 1) { const nx = acc + cp(w[i]); if (nx && cn.includes(nx)) { acc = nx; i++; } else break; }
      return [w.slice(i).join(' ').replace(/^-\s*/, '').replace(/\s*\d+(\.\d+)?\s*(g|ml|mL)$/i, '').trim() || full, '', '', dno, dp || null, dso || 0]; });
    return { s: '컬리', b: x.b || '컬리', n: name, c: guess(name, x.c), p: x.p, l: x.l && x.l > x.p ? x.l : undefined, i: x.i, u: `${ORIGIN}/goods/${no}`, a: [no], d: x.d, since: x.since, st: x.st, h: x.h, k,
      // 기획·세트·리필 포함 상품은 단품과 가격을 비교하지 않도록 표시해요
      set: /기획|세트|증정|1\+1|리필|더블|듀오|\+/.test(x.n) ? 1 : undefined };
  });
  out.sort((x, y) => x.b.localeCompare(y.b, 'ko') || x.n.localeCompare(y.n, 'ko'));
  return { v: 1, date: today, progress: { seen: Object.keys(state.seen).length, total: state.total || 0 }, items: out };
}
