#!/usr/bin/env node
// 노션 → my-archive 이전. 노션은 읽기만 하고, archive는 웹앱과 같은 API로만 씁니다.
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { convert, linkPara, notionId, notionUrl, pageRef, plain, property, split, table, textCell, toText } from './convert.mjs';

const HELP = `사용법: node notion-import.mjs <plan|run|verify> [옵션]
  plan     노션을 읽어 옮길 목록과 주의할 점만 보여 줍니다 (archive에 쓰지 않음)
  run      옮깁니다. 중단되면 같은 명령으로 이어집니다
  verify   옮긴 페이지와 파일이 archive에 제대로 있는지 확인합니다
옵션
  --page <URL|ID>   이 페이지(와 그 아래)만. 여러 번 쓸 수 있음. 없으면 접근 가능한 전체
  --into <ID>       archive의 이 페이지 아래에 넣기. 없으면 맨 위
  --overwrite       archive에서 직접 고친 페이지도 노션 내용으로 덮어쓰기
  --dir <폴더>      상태와 설정 폴더 (기본 ~/.notion-import)
설정: <폴더>/env 또는 환경 변수의 NOTION_TOKEN, ARCHIVE_URL, ARCHIVE_ID, ARCHIVE_PASSWORD`;

const { values: opt, positionals: [cmd] } = parseArgs({
  allowPositionals: true,
  options: { page: { type: 'string', multiple: true }, into: { type: 'string' }, overwrite: { type: 'boolean' }, dir: { type: 'string', default: join(homedir(), '.notion-import') }, help: { type: 'boolean' } },
});
if (opt.help || !['plan', 'run', 'verify'].includes(cmd)) { console.log(HELP); process.exit(opt.help ? 0 : 2); }

const DIR = opt.dir, MAX = 1_700_000, TABLE_ROWS = 300;
mkdirSync(DIR, { recursive: true, mode: 0o700 });
if (existsSync(join(DIR, 'env'))) process.loadEnvFile(join(DIR, 'env'));
const need = (k) => process.env[k] || fail(`${k}이(가) 없습니다. ${join(DIR, 'env')} 파일에 적어 주세요.`);
function fail(m) { console.error('오류: ' + m); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 노션 (읽기 전용) ---------- */
const NOTION = process.env.NOTION_API || 'https://api.notion.com'; // 바꾸는 것은 테스트용
class NotionError extends Error { constructor(status, code, m) { super(`노션 ${status} ${code}: ${m}`); this.status = status; this.code = code; } }
let nextAt = 0;
async function notion(method, path, body) {
  const token = need('NOTION_TOKEN');
  for (let n = 1; ; n++) {
    const wait = nextAt - Date.now(); nextAt = Math.max(Date.now(), nextAt) + (process.env.NOTION_API ? 0 : 340); // 평균 초당 3회 제한
    if (wait > 0) await sleep(wait);
    let r, e;
    try {
      r = await fetch(NOTION + '/v1' + path, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', 'content-type': 'application/json' } });
      if (r.ok) return await r.json();
      const d = await r.json().catch(() => ({}));
      e = new NotionError(r.status, d.code || '', d.message || '');
    } catch (x) { e = x; }
    if (n >= 6 || (r && !r.ok && r.status !== 429 && r.status < 500)) throw e;
    await sleep((+r?.headers.get('retry-after') || 2 ** (n - 1)) * 1000);
  }
}
async function all(method, path, body = {}) {
  const out = [];
  for (let cursor; ;) {
    const page = { page_size: 100, ...(cursor && { start_cursor: cursor }) };
    const r = method === 'GET' ? await notion('GET', `${path}?${new URLSearchParams(page)}`) : await notion('POST', path, { ...body, ...page });
    out.push(...r.results);
    if (!r.has_more) return out;
    cursor = r.next_cursor;
  }
}
const gone = (e) => e instanceof NotionError && [400, 403, 404].includes(e.status);

// nodes: 노션 id → { id, kind, title, icon, parent, blocks, props, rows, warnings }  (넣은 순서 = 만들 순서)
const nodes = new Map();
const emoji = (i) => (i?.type === 'emoji' ? i.emoji : '');
const titleOf = (props) => plain(Object.values(props || {}).find((p) => p.type === 'title')?.title);
function add(id, parent, data) {
  const node = { id, parent, warnings: new Set(), ...data };
  nodes.set(id, node);
  process.stderr.write(`\r노션 읽는 중… ${nodes.size}개`);
  return node;
}
// 먼저 맨 위로 읽힌 페이지가 나중에 누군가의 하위로 밝혀지면 제자리로 옮깁니다.
function adopt(id, parent) {
  const n = nodes.get(id);
  if (!n) return false;
  if (n.parent === null && parent) {
    for (let p = parent; p; p = nodes.get(p)?.parent) if (p === id) return true;
    n.parent = parent;
  }
  return true;
}
async function crawlPage(page, parent) {
  if (adopt(page.id, parent)) return;
  const node = add(page.id, parent, { kind: 'page', title: titleOf(page.properties), icon: emoji(page.icon), props: page.properties });
  if (page.parent.type === 'data_source_id' || page.parent.type === 'database_id') {
    for (const p of Object.values(node.props)) if (p.type === 'relation' && p.has_more) {
      p.relation = (await all('GET', `/pages/${page.id}/properties/${p.id}`)).map((x) => x.relation);
    }
  } else node.props = null;
  node.blocks = await crawlBlocks(page.id, node);
}
async function crawlBlocks(id, node) {
  const list = await all('GET', `/blocks/${id}/children`);
  for (const b of list) {
    if (b.type === 'child_page' || b.type === 'child_database') {
      try { b.type === 'child_page' ? await crawlPage(await notion('GET', `/pages/${b.id}`), node.id) : await crawlDb(b.id, node.id); }
      catch (e) { if (!gone(e)) throw e; node.warnings.add(`접근할 수 없는 하위 ${b.type === 'child_page' ? '페이지' : '데이터베이스(연결된 보기일 수 있음)'}: ${b[b.type].title || b.id}`); }
    } else if (b.has_children) {
      try { b.children = await crawlBlocks(b.id, node); }
      catch (e) {
        const src = b.synced_block?.synced_from?.block_id;
        if (!gone(e)) throw e;
        try { b.children = src ? await crawlBlocks(src, node) : []; } catch (e2) { if (!gone(e2)) throw e2; b.children = []; }
        if (!b.children.length) node.warnings.add(`내용을 읽지 못한 블록: ${b.type}`);
      }
    }
  }
  return list;
}
async function crawlDb(id, parent) {
  if (adopt(id, parent)) return;
  const db = await notion('GET', `/databases/${id}`);
  const node = add(id, parent, { kind: 'db', title: plain(db.title), icon: emoji(db.icon), description: db.description, sources: [] });
  if (!db.data_sources?.length) node.warnings.add('데이터 원본을 읽을 수 없는 데이터베이스(연결된 보기이거나 원본이 공유되지 않음)');
  for (const s of db.data_sources || []) {
    let src, rows;
    try { src = await notion('GET', `/data_sources/${s.id}`); rows = await all('POST', `/data_sources/${s.id}/query`); }
    catch (e) { if (!gone(e)) throw e; node.warnings.add(`읽을 수 없는 데이터 원본: ${s.name || s.id}`); continue; }
    node.sources.push({ name: s.name, columns: Object.values(src.properties), rows: rows.filter((r) => r.object === 'page') });
    for (const r of rows) {
      if (r.object === 'data_source') { if (r.parent?.database_id) await crawlDb(r.parent.database_id, id); }
      else if (!r.parent.database_id || r.parent.database_id === id) await crawlPage(r, id); // 연결된 보기의 행은 원본 쪽에서 옮깁니다.
    }
  }
}
async function crawl() {
  if (opt.page) {
    for (const p of opt.page) {
      const id = notionId(p) || fail(`노션 페이지 주소나 ID가 아닙니다: ${p}`);
      let page;
      try { page = await notion('GET', `/pages/${id}`); } catch (e) { if (!gone(e)) throw e; }
      try { page ? await crawlPage(page, null) : await crawlDb(id, null); }
      catch (e) { if (!gone(e)) throw e; fail(`${p}\n  노션 통합에 공유되지 않았거나 없는 페이지입니다. 노션 페이지의 ••• → 연결에서 통합을 추가해 주세요. (${e.message})`); }
    }
  } else {
    const found = (await all('POST', '/search')).filter((x) => !x.in_trash && !x.archived).map((x) => (x.object === 'data_source'
      ? { id: x.parent.database_id, parent: x.database_parent || { type: 'unknown' } } : { id: x.id, page: x, parent: x.parent }));
    const ids = new Set(found.map((x) => x.id));
    const up = (p) => p.page_id || p.database_id;
    const rank = (x) => (x.parent.type === 'workspace' ? 0 : up(x.parent) && !ids.has(up(x.parent)) ? 1 : 2);
    for (const x of found.sort((a, b) => rank(a) - rank(b))) {
      if (nodes.has(x.id)) continue;
      try { x.page ? await crawlPage(x.page, null) : await crawlDb(x.id, null); } catch (e) { if (!gone(e)) throw e; console.error(`\n건너뜀 ${x.id}: ${e.message}`); }
    }
  }
  process.stderr.write('\n');
  if (!nodes.size) fail('옮길 페이지가 없습니다. 노션 통합에 페이지를 공유했는지 확인해 주세요.');
  // 부모가 항상 먼저 오게 정렬합니다.
  const kids = Map.groupBy(nodes.values(), (n) => n.parent), order = [];
  const walk = (n) => { order.push(n); (kids.get(n.id) || []).forEach(walk); };
  (kids.get(null) || []).forEach(walk);
  return { order, kids };
}

/* ---------- archive ---------- */
let base, cookie;
async function connect() {
  const u = new URL(need('ARCHIVE_URL'));
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) fail('ARCHIVE_URL은 https여야 합니다.');
  base = u.origin;
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { origin: base }, body: JSON.stringify({ id: need('ARCHIVE_ID'), password: need('ARCHIVE_PASSWORD') }) })
    .catch((e) => fail(`archive에 연결할 수 없습니다: ${base} (${e.cause?.code || e.message})`));
  if (!r.ok) fail('archive 로그인: ' + ((await r.json().catch(() => ({}))).error || r.status));
  cookie = r.headers.get('set-cookie').split(';')[0];
}
async function api(method, path, body, retry = method !== 'POST') {
  for (let n = 1; ; n++) {
    let r, e;
    try {
      r = await fetch(base + '/api' + path, { method, headers: { origin: base, cookie }, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
      const d = await r.json();
      if (r.ok) return d;
      e = Object.assign(new Error(d.error), { status: r.status });
    } catch (x) { e = x; }
    if (!retry || n >= 4 || (r && r.status < 500)) throw e;
    await sleep(n * 1000);
  }
}

/* ---------- 상태: 노션 id ↔ archive id ---------- */
const STATE = join(DIR, 'state.json');
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { archive: null, pages: {}, files: {} };
const save = () => { writeFileSync(STATE + '.tmp', JSON.stringify(state, null, 1)); renameSync(STATE + '.tmp', STATE); };
function bindState() {
  if (state.archive && state.archive !== base) fail(`${STATE}는 ${state.archive}로 옮긴 기록입니다. 다른 archive로 옮기려면 --dir로 새 폴더를 쓰세요.`);
  state.archive = base; save();
}

/* ---------- 파일 ---------- */
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip' };
const IMAGE = /^image\/(png|jpe?g|gif|webp|avif|svg\+xml)$/;
const baseName = (url) => { const s = new URL(url).pathname.split('/').pop(); try { return decodeURIComponent(s); } catch { return s; } };
const sourceOf = (f) => f[f.type] || {};
async function fresh(src) {
  const s = sourceOf(src);
  if (src.type !== 'file' || Date.parse(s.expiry_time) > Date.now() + 60_000) return s.url;
  if (src.blockId) { const b = await notion('GET', `/blocks/${src.blockId}`); return b[b.type].file.url; }
  const p = await notion('GET', `/pages/${src.pageId}`), path = new URL(s.url).pathname;
  return Object.values(p.properties).flatMap((x) => x.files || []).find((f) => f.file && new URL(f.file.url).pathname === path)?.file.url || s.url;
}
async function transfer(src, pageId) {
  const url = await fresh(src), tmp = join(DIR, 'tmp-' + randomUUID());
  if (!/^https?:/.test(url)) throw new Error('내려받을 수 없는 주소');
  try {
    let type;
    for (let n = 1; ; n++) {
      let r;
      try {
        r = await fetch(url);
        if (!r.ok) throw new Error(`내려받기 실패 (${r.status})`);
        type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (r.body) await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp)); else writeFileSync(tmp, '');
        break;
      } catch (e) { if (n === 3 || (r && !r.ok && r.status < 500 && r.status !== 429)) throw e; await sleep(n * 1000); }
    }
    const name = src.name || baseName(url) || src.kind;
    if (!type || /octet-stream$/.test(type)) type = TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    if (src.type === 'external' && src.kind === 'image' && !IMAGE.test(type)) throw new Error('이미지가 아닌 응답');
    const { size } = await stat(tmp);
    const up = await api('POST', '/files', { name, type, size, page_id: pageId });
    const fh = await open(tmp);
    try {
      const parts = [];
      for (let n = 1, at = 0; n === 1 || at < size; n++, at += up.part_size) {
        const buf = Buffer.alloc(Math.min(up.part_size, size - at));
        for (let got = 0; got < buf.length;) got += (await fh.read(buf, got, buf.length - got, at + got)).bytesRead || fail('임시 파일을 읽지 못했습니다.');
        parts.push(await api('PUT', `/files/${up.id}/part/${n}`, buf));
      }
      return await api('POST', `/files/${up.id}/complete`, { parts });
    } catch (e) { await api('DELETE', `/files/${up.id}`).catch(() => {}); throw e; } finally { await fh.close(); }
  } finally { rmSync(tmp, { force: true }); }
}
const isWeb = (src) => src.type === 'external' && src.kind !== 'image'; // 유튜브 같은 외부 주소는 링크로 둡니다.
async function fileNodes(src, pageId, node) {
  const s = sourceOf(src);
  if (!s.url) { node.warnings.add(`주소가 없는 파일: ${src.name || src.kind}`); return []; }
  if (isWeb(src)) return [linkPara(src.name || s.url, s.url)];
  const u = new URL(s.url), key = src.type === 'external' ? s.url : u.host + u.pathname;
  let f = state.files[key];
  if (!f) {
    try { f = await transfer(src, pageId); }
    catch (e) {
      const name = src.name || baseName(s.url);
      node.warnings.add(`파일을 옮기지 못함: ${name} (${e.message})`);
      return [linkPara(`[옮기지 못한 파일: ${name}]`, src.type === 'external' ? s.url : notionUrl(src.blockId || src.pageId))];
    }
    state.files[key] = { id: f.id, name: f.name, type: f.type, size: f.size }; save();
  }
  return [IMAGE.test(f.type) ? { type: 'image', attrs: { src: `/api/files/${f.id}`, alt: f.name } } : { type: 'fileBlock', attrs: { id: f.id, name: f.name, size: f.size } }];
}

/* ---------- 페이지 본문 만들기 ---------- */
async function build(node) {
  const pageId = state.pages[node.id].id;
  const ctx = { pageId: node.id, link: (id) => state.pages[id]?.id || null, warn: (m) => node.warnings.add(m), file: (src) => fileNodes(src, pageId, node) };
  const out = [];
  if (node.kind === 'page') {
    if (node.props) {
      const rows = [];
      for (const [name, p] of Object.entries(node.props)) {
        const v = p.type === 'title' ? [] : await property(p, ctx);
        if (v.length) rows.push([textCell(name, true), { nodes: v }]);
      }
      if (rows.length) out.push(table(rows));
    }
    out.push(...await convert(node.blocks, ctx));
  } else {
    if (node.description?.length) out.push(...await convert([{ type: 'paragraph', paragraph: { rich_text: node.description } }], ctx));
    for (const s of node.sources) {
      if (node.sources.length > 1) out.push({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: s.name || '이름 없음' }] });
      const cols = s.columns.filter((c) => c.type !== 'title' && c.type !== 'button');
      const head = [textCell(s.columns.find((c) => c.type === 'title')?.name || '이름', true), ...cols.map((c) => textCell(c.name, true))];
      const body = [];
      for (const r of s.rows) {
        const props = nodes.get(r.id)?.props || r.properties, byId = Object.fromEntries(Object.values(props).map((p) => [p.id, p]));
        const cells = [{ nodes: [pageRef(r.id, titleOf(props), ctx)] }];
        // 표에는 첨부 파일 대신 개수만 적습니다. 실물은 행 페이지에 있습니다.
        for (const c of cols) { const p = byId[c.id]; cells.push(!p ? textCell('') : p.type === 'files' ? textCell(p.files.length ? `파일 ${p.files.length}개` : '') : { nodes: await property(p, ctx) }); }
        body.push(cells);
      }
      for (let i = 0; i === 0 || i < body.length; i += TABLE_ROWS) out.push(table([head, ...body.slice(i, i + TABLE_ROWS)]));
    }
  }
  return out;
}

/* ---------- 명령 ---------- */
const name = (n) => (n.icon ? n.icon + ' ' : '') + (n.title || '제목 없음');
async function plan() {
  const { order, kids } = await crawl();
  let blocks = 0, files = 0;
  const count = (list) => { for (const b of list || []) { blocks++; const s = b[b.type]; if (['image', 'video', 'audio', 'pdf', 'file'].includes(b.type) && !isWeb({ ...s, kind: b.type })) files++; if (b.type === 'unsupported' || b.type === 'transcription' || b.type === 'meeting_notes') nodeOf.warnings.add(`지원하지 않는 블록: ${s.block_type || b.type}`); count(b.children); } };
  let nodeOf;
  for (const n of order) { nodeOf = n; count(n.blocks); files += Object.values(n.props || {}).flatMap((p) => p.files || []).filter((f) => f.type === 'file').length; }
  const show = (n, depth) => {
    const c = kids.get(n.id) || [];
    console.log('  '.repeat(depth) + `- ${name(n)}${n.kind === 'db' ? ` [데이터베이스, ${c.length}행]` : ''}${state.pages[n.id] ? ' (옮긴 적 있음)' : ''}`);
    if (n.kind === 'db' && c.length > 5) { c.slice(0, 3).forEach((x) => show(x, depth + 1)); console.log('  '.repeat(depth + 1) + `… 외 ${c.length - 3}행`); }
    else c.forEach((x) => show(x, depth + 1));
  };
  (kids.get(null) || []).forEach((n) => show(n, 0));
  console.log(`\n페이지 ${order.filter((n) => n.kind === 'page').length}개, 데이터베이스 ${order.filter((n) => n.kind === 'db').length}개, 블록 ${blocks}개, 파일 ${files}개`);
  warnings(order);
}
function warnings(order) {
  const bad = order.filter((n) => n.warnings.size);
  if (bad.length) console.log(`\n확인할 점 (${bad.length}개 페이지)\n` + bad.map((n) => `- ${name(n)}\n${[...n.warnings].map((w) => '    · ' + w).join('\n')}`).join('\n'));
}
async function run() {
  await connect(); bindState();
  if (opt.into) await api('GET', '/pages/' + opt.into);
  const { order } = await crawl();
  const remote = new Map((await api('GET', '/pages')).map((p) => [p.id, p]));
  const done = { 만듦: 0, 고침: 0, '그대로': 0 }, skipped = [];
  const create = async (key, title, parent_id) => {
    const p = await api('POST', '/pages', { title, parent_id });
    remote.set(p.id, p); state.pages[key] = { id: p.id, version: p.version, title }; save();
  };
  // 1단계: 빈 페이지를 모두 만들어 서로 가리킬 id를 확보합니다.
  for (const n of order) {
    const mine = state.pages[n.id];
    if (mine) { const r = remote.get(mine.id); if (!r || r.trashed_at) n.skip = 'archive에서 지운 페이지'; continue; }
    if (n.parent && nodes.get(n.parent).skip) { n.skip = '상위 페이지를 archive에서 지움'; continue; }
    await create(n.id, n.title, n.parent ? state.pages[n.parent].id : opt.into ?? null);
  }
  // 2단계: 본문과 파일을 채웁니다.
  let i = 0;
  for (const n of order) {
    process.stderr.write(`\r옮기는 중… ${++i}/${order.length}`);
    if (n.skip) { skipped.push([n, n.skip]); continue; }
    try {
      const chunks = split(await build(n), MAX);
      for (let c = 1; c < chunks.length; c++) {
        const key = `${n.id}#${c + 1}`;
        if (!state.pages[key]) await create(key, `${n.title || '제목 없음'} (${c + 1})`, state.pages[n.id].id);
        chunks[0].push({ type: 'pageLink', attrs: { id: state.pages[key].id } });
      }
      const results = [];
      for (let c = 0; c < chunks.length; c++) results.push(await put(c ? `${n.id}#${c + 1}` : n.id, c ? `${n.title || '제목 없음'} (${c + 1})` : n.title, n.icon, chunks[c], remote));
      if (results.includes('충돌')) skipped.push([n, 'archive에서 직접 고친 페이지 (--overwrite로 덮어쓰기)']);
      else done[results[0]]++;
    } catch (e) { skipped.push([n, '실패: ' + e.message]); }
  }
  process.stderr.write('\n');
  console.log(Object.entries(done).map(([k, v]) => `${k} ${v}`).join(', ') + `, 건너뜀 ${skipped.length}`);
  for (const [n, why] of skipped) console.log(`- ${name(n)}: ${why}`);
  warnings(order);
  if (skipped.some(([, w]) => w.startsWith('실패'))) process.exitCode = 1;
}
async function put(key, title, icon, content, remote) {
  const mine = state.pages[key], doc = { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
  const hash = createHash('sha256').update(JSON.stringify([title, icon, doc])).digest('hex');
  if (mine.hash === hash) return '그대로';
  const r = remote.get(mine.id);
  if (!r || r.trashed_at) throw new Error('archive에서 지운 페이지');
  let version = r.version;
  if (version !== mine.version && !opt.overwrite) {
    // 저장 직후 끊겨 기록만 못 남긴 경우인지 확인합니다.
    const cur = await api('GET', '/pages/' + mine.id);
    if (JSON.stringify(cur.content) !== JSON.stringify(doc)) return '충돌';
    version = cur.version;
  }
  const first = !mine.hash, res = await api('PUT', '/pages/' + mine.id, { version, title, icon, content: doc, text: toText(doc) });
  Object.assign(mine, { version: res.version, hash, title }); save();
  return first ? '만듦' : '고침';
}
async function verify() {
  await connect(); bindState();
  const files = new Map((await api('GET', '/files')).map((f) => [f.id, f])), remote = new Map((await api('GET', '/pages')).map((p) => [p.id, p]));
  const bad = []; let ok = 0, edited = 0;
  for (const p of Object.values(state.pages)) {
    const r = remote.get(p.id), label = p.title || '제목 없음';
    if (!r || r.trashed_at) { bad.push(`${label}: archive에 없음(지웠거나 휴지통)`); continue; }
    if (!p.hash) { bad.push(`${label}: 본문이 아직 안 들어감 (run을 다시 실행)`); continue; }
    if (r.version !== p.version) edited++;
    const lost = [], body = JSON.stringify((await api('GET', '/pages/' + p.id)).content);
    for (const [, id] of body.matchAll(/"src":"\/api\/files\/([\w-]+)"/g)) if (!files.has(id)) lost.push(id);
    for (const [, id] of body.matchAll(/"type":"fileBlock","attrs":\{"id":"([\w-]+)"/g)) if (!files.has(id)) lost.push(id);
    lost.length ? bad.push(`${label}: 없는 파일 ${lost.length}개`) : ok++;
  }
  for (const f of Object.values(state.files)) if (files.has(f.id) && files.get(f.id).size !== f.size) bad.push(`${f.name}: 파일 크기가 다름`);
  console.log(`정상 ${ok}/${Object.keys(state.pages).length}개 페이지 (이전 뒤 archive에서 고친 것 ${edited}개), 파일 ${Object.keys(state.files).length}개`);
  bad.forEach((b) => console.log('- ' + b));
  if (bad.length) process.exitCode = 1;
}
await { plan, run, verify }[cmd]().catch((e) => fail(e.message));
