// 다이소몰 메이크업 제품 모으기 (pouch-bot)
// - robots.txt: 일반 봇은 /pd/pdr/(상품 상세)와 사이트맵만 쓰고, 요청 간격 30초(Crawl-delay)를 지켜요.
// - 목록·검색 API(fapi)는 쓰지 않아요. 사이트맵의 상품 번호로 상세 페이지를 하나씩 열어 봐요.
// - 한 번에 정해진 시간만 돌고(기본 320분), 진행 상황을 data/daiso-scan.json에 저장해 다음 실행에서 이어 가요.
// - 1단계: 아직 안 본 상품 번호(새 상품부터). 2단계: 저장한 메이크업 제품 중 7일 넘게 안 본 것의 가격 다시 확인.
// - 결과: data/daiso.json (파우치 앱이 읽는 메이크업 제품 목록, 컬러별 상품 번호를 제품 하나로 묶어요)
import fs from 'node:fs/promises';

const BOT = 'pouch-bot';
const UA = `Mozilla/5.0 (compatible; ${BOT}/1.0; +https://github.com/youjin050420-arch/pouch-prototype/blob/main/crawl/README.md)`;
const ORIGIN = 'https://www.daisomall.co.kr';
const BUDGET_MIN = +(process.env.BUDGET_MIN || 320);
const REFRESH_DAYS = 7;
const ROOT = new URL('..', import.meta.url);
const STATE = new URL('data/daiso-scan.json', ROOT), OUT = new URL('data/daiso.json', ROOT);
const t0 = Date.now(), left = () => BUDGET_MIN * 60e3 - (Date.now() - t0);
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const unent = s => String(s || '').replace(/&amp;/g, '&').replace(/&#39;|&#039;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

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

/* 상품 상세 페이지 읽기: schema.org Product + Breadcrumb */
function readPage(h) {
  let prod = null, crumbs = [];
  for (const m of h.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { const j = JSON.parse(m[1]); if (j['@type'] === 'Product') prod = j; if (j['@type'] === 'BreadcrumbList') crumbs = (j.itemListElement || []).map(x => x.name); } catch { }
  }
  if (!prod) return null;
  const off = [].concat(prod.offers || [])[0] || {};
  return {
    n: unent(prod.name), b: unent(prod.brand && (prod.brand.name || prod.brand)) || '', p: +off.price || null,
    i: [].concat(prod.image || [])[0] || '', so: /OutOfStock|SoldOut/i.test(off.availability || '') || /품절\]/.test(prod.description || ''),
    path: crumbs.slice(1, -1)
  };
}
const isMakeup = path => path[0] === '뷰티/위생' && path[1] === '메이크업';

/* 실행 */
let state = { v: 1, seen: {}, items: {}, startedAt: today };
try { state = JSON.parse(await fs.readFile(STATE, 'utf8')); } catch { }
const rb = await get(ORIGIN + '/robots.txt');
if (rb.status !== 200 || /<html/i.test(rb.text.slice(0, 500))) { console.log('robots.txt를 읽지 못해 멈춰요', rb.status); process.exit(0); }
const robots = parseRobots(rb.text), GAP = Math.max(30, robots.delay) * 1000;
console.log('crawl-delay', GAP / 1000, 's');
await sleep(GAP);

const ONLY = (process.env.ONLY || '').split(',').filter(Boolean); // 시험용: 지정한 번호만
const sm = ONLY.length ? { text: ONLY.map(n => `/pd/pdr/SCR_PDR_0001?pdNo=${n}`).join(' ') } : await get(ORIGIN + '/sitemap.xml'); if (!ONLY.length) await sleep(GAP);
const all = [...new Set([...sm.text.matchAll(/\/pd\/pdr\/SCR_PDR_0001\?pdNo=(\d+)/g)].map(m => m[1]))].sort((a, b) => b - a);
if (all.length && !ONLY.length) state.total = all.length;
const todo = all.filter(no => !(no in state.seen));
const stale = Object.entries(state.items).filter(([, x]) => !x.d || (Date.parse(today) - Date.parse(x.d)) / 864e5 >= REFRESH_DAYS).sort((a, b) => String(a[1].d).localeCompare(String(b[1].d))).map(([no]) => no);
console.log('sitemap', all.length, 'new', todo.length, 'refresh', stale.length);

let saveN = 0, done = { scanned: 0, makeup: 0, refreshed: 0, err: 0 };
async function save() { await fs.writeFile(STATE, JSON.stringify(state)); await fs.writeFile(OUT, JSON.stringify(build())); }
process.on('SIGTERM', async () => { await save(); process.exit(0); });

for (const [no, phase] of [...todo.map(n => [n, 'new']), ...stale.map(n => [n, 'refresh'])]) {
  if (left() < GAP + 60e3) break;
  const path = `/pd/pdr/SCR_PDR_0001?pdNo=${no}`;
  if (!robots.allow(path)) { state.seen[no] = 0; continue; }
  const r = await get(ORIGIN + path); await sleep(GAP);
  if (r.status === 404) { state.seen[no] = 0; if (state.items[no]) state.items[no].st = 'gone'; continue; }
  const x = r.status === 200 ? readPage(r.text) : null;
  if (!x) { done.err++; if (phase === 'new' && r.status === 200) state.seen[no] = 0; continue; }
  if (!isMakeup(x.path)) { state.seen[no] = 0; delete state.items[no]; done.scanned++; continue; }
  state.seen[no] = 1;
  const old = state.items[no] || {}, h = (old.h || []).slice();
  if (x.p && (!h.length || h[h.length - 1][1] !== x.p)) h.push([today, x.p]);
  state.items[no] = { n: x.n, b: x.b, p: x.p, i: x.i, c: x.path[2] || '', st: x.so ? 'soldout' : 'ok', d: today, since: old.since || today, h: h.slice(-50) };
  phase === 'new' ? (done.scanned++, done.makeup++) : done.refreshed++;
  if (++saveN % 40 === 0) await save();
}
state.lastRun = new Date().toISOString();
await save();
console.log(JSON.stringify({ ...done, seen: Object.keys(state.seen).length, total: state.total, makeup: Object.keys(state.items).length }));

/* 컬러별 상품 번호 → 제품 하나로 묶기 */
function build() {
  const CAT = { '립메이크업': '립스틱', '베이스메이크업': '파운데이션', '아이메이크업': '아이섀도', '치크/하이라이터': '블러셔' };
  const guess = (n, c) => /컨실러/.test(n) ? '컨실러' : /쿠션|파운데이션|팩트|파우더|비비|BB/i.test(n) ? '파운데이션' : /라이너/.test(n) ? '아이라이너' : /브로우|눈썹/.test(n) ? '아이브로우' : /블러셔|블러쉬|치크/.test(n) ? '블러셔' : /섀도|쉐도|새도|팔레트|글리터/.test(n) ? '아이섀도' : /립|틴트|글로스|밤/.test(n) ? '립스틱' : (CAT[c] || '기타');
  const strip = (n, b) => String(n).replace(new RegExp('^' + b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+', 'i'), '').replace(/^\[[^\]]*\]\s*/, '').trim();
  const rows = Object.entries(state.items).filter(([, x]) => x.st !== 'gone').map(([no, x]) => ({ no, ...x, b: x.b && x.b !== '다이소' ? x.b : '다이소', w: strip(x.n, x.b || '').split(/\s+/) }));
  const groups = {}; for (const r of rows) (groups[r.b + '|' + r.c] ||= []).push(r);
  const out = [];
  for (const list of Object.values(groups)) {
    list.sort((a, b) => a.w.join(' ').localeCompare(b.w.join(' '), 'ko'));
    const used = new Set();
    for (let i = 0; i < list.length; i++) {
      if (used.has(i)) continue;
      const a = list[i]; let best = null;
      // 이름 앞부분이 같은 다른 상품 = 같은 제품의 다른 컬러
      for (let j = 0; j < list.length; j++) {
        if (j === i || used.has(j)) continue; const b = list[j]; let k = 0;
        while (k < a.w.length && k < b.w.length && a.w[k] === b.w[k]) k++;
        if (k >= 2 && k >= a.w.length - 3 && k >= b.w.length - 3 && k < a.w.length && k < b.w.length) best = best === null ? k : Math.max(best, k);
      }
      const members = best === null ? [a] : list.filter((b, j) => !used.has(j) && b.w.slice(0, best).join(' ') === a.w.slice(0, best).join(' ') && b.w.length > best);
      list.forEach((b, j) => { if (members.includes(b)) used.add(j); });
      const name = best === null ? a.w.join(' ') : a.w.slice(0, best).join(' ');
      const first = members.slice().sort((x, y) => +x.no - +y.no)[0];
      out.push({
        s: '다이소몰', b: a.b, n: name, c: guess(name, a.c), p: Math.min(...members.map(m => m.p || 1e9)) === 1e9 ? null : Math.min(...members.map(m => m.p || 1e9)),
        i: first.i, u: `${ORIGIN}/pd/pdr/SCR_PDR_0001?pdNo=${first.no}`, a: members.map(m => m.no), d: members.map(m => m.d).sort().pop(),
        st: members.every(m => m.st === 'soldout') ? 'soldout' : 'ok', h: first.h,
        k: best === null ? [] : members.map(m => [m.w.slice(best).join(' '), m.i, '', m.no])
      });
    }
  }
  out.sort((x, y) => x.b.localeCompare(y.b, 'ko') || x.n.localeCompare(y.n, 'ko'));
  return { v: 1, date: today, progress: { seen: Object.keys(state.seen).length, total: state.total || 0 }, items: out };
}
