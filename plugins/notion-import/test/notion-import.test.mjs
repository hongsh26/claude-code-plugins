// 실행: my-archive를 npm install 해 둔 뒤
//   MY_ARCHIVE_DIR=<my-archive 경로> node --test plugins/notion-import/test/*.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const APP = process.env.MY_ARCHIVE_DIR;
if (!APP) throw new Error('MY_ARCHIVE_DIR에 my-archive 저장소 경로를 넣어 주세요.');
const CLI = fileURLToPath(new URL('../skills/notion-import/scripts/notion-import.mjs', import.meta.url));
const app = createRequire(join(APP, 'package.json'));
const { unstable_startWorker } = app('wrangler');
const { getSchema, Node } = app('@tiptap/core');
const { default: StarterKit } = app('@tiptap/starter-kit');
const { TaskList, TaskItem } = app('@tiptap/extension-list');
const { TableKit } = app('@tiptap/extension-table');
const { Details, DetailsSummary, DetailsContent } = app('@tiptap/extension-details');
const { Mathematics } = app('@tiptap/extension-mathematics');
const { default: Image } = app('@tiptap/extension-image');

// src/editor.js와 같은 구성. 브라우저 전용 부분(katex, 메뉴)만 뺐습니다.
const atom = (name, attrs) => Node.create({ name, group: 'block', atom: true, addAttributes: () => attrs });
const schema = getSchema([StarterKit.configure({ heading: { levels: [1, 2, 3] } }), TaskList, TaskItem.configure({ nested: true }), TableKit,
  Details.configure({ persist: true }), DetailsSummary, DetailsContent, Mathematics, Image, atom('fileBlock', { id: {}, name: {}, size: {} }), atom('pageLink', { id: {} })]);

/* ---------- 가짜 노션 ---------- */
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const hex = (n) => uid(n).replace(/-/g, '');
const t = (plain_text, annotations = {}, href = null) => ({ type: 'text', plain_text, annotations, href });
let seq = 1000;
const B = (type, data = {}, children) => ({ object: 'block', id: uid(++seq), type, [type]: data, has_children: !!children, kids: children });
const R = (type, text, children, more) => B(type, { rich_text: Array.isArray(text) ? text : [t(text)], ...more }, children);
let N, w, base, notion, hits, limited, failFile;
const file = (path, expired) => ({ type: 'file', caption: [], file: { url: `${N}/s3/${path}?sig=${expired ? 'old' : 'new'}`, expiry_time: new Date(Date.now() + (expired ? -1 : 1) * 3600_000).toISOString() } });
const pages = {}, dbs = {}, blocks = {};
const page = (n, title, parent, kids, props = {}, icon) => {
  pages[uid(n)] = { object: 'page', id: uid(n), parent, icon: icon ? { type: 'emoji', emoji: icon } : null, properties: { 이름: { id: 'title', type: 'title', title: [t(title)] }, ...props } };
  blocks[uid(n)] = kids;
};
const index = (list) => list.forEach((b) => { blocks[b.id] ??= b.kids || []; b.self = b; byId[b.id] = b; index(b.kids || []); });
const byId = {};
const rowIn = { type: 'data_source_id', data_source_id: uid(31), database_id: uid(3) };

function build() {
  const img = B('image', file('그림%201.png', true));
  page(1, '연구 노트', { type: 'workspace' }, [
    R('heading_1', '큰 제목'), R('heading_4', '작은 제목'), R('heading_2', '접는 제목', [R('paragraph', '안쪽')], { is_toggleable: true }),
    R('paragraph', [t('굵게', { bold: true }), t('코드', { code: true }), { type: 'equation', plain_text: 'x^2', equation: { expression: 'x^2' } }, t('줄1\n줄2'),
      t('내부', {}, `/${hex(2)}?pvs=4`), t('밖', {}, `https://www.notion.so/Out-${hex(99)}`), { type: 'mention', plain_text: '하위', mention: { type: 'page', page: { id: uid(2) } } }]),
    R('paragraph', ''),
    R('bulleted_list_item', '가', [R('numbered_list_item', '하나'), R('numbered_list_item', '둘')]), R('bulleted_list_item', '나'),
    R('to_do', '끝난 일', undefined, { checked: true }), R('to_do', '남은 일'),
    R('toggle', [t('손실 '), { type: 'equation', plain_text: 'L', equation: { expression: 'L' } }]),
    R('quote', '인용', [R('paragraph', '이어서')]), R('callout', '주의', undefined, { icon: { type: 'emoji', emoji: '💡' } }),
    B('code', { rich_text: [t('int main() {\n}')], language: 'c++', caption: [t('예제')] }),
    B('equation', { expression: String.raw`\mathcal{L}` }), B('divider'),
    B('table', { has_column_header: true, has_row_header: false }, [B('table_row', { cells: [[t('모델')], [t('F1')]] }), B('table_row', { cells: [[t('A')], []] })]),
    B('column_list', {}, [B('column', {}, [R('paragraph', '왼쪽')]), B('column', {}, [R('paragraph', '오른쪽')])]),
    img, B('pdf', file('논문.pdf')), B('file', { ...file('빈.txt'), name: '빈.txt' }), B('file', { ...file('broken.bin'), name: 'broken.bin' }),
    B('video', { type: 'external', external: { url: 'https://youtu.be/x' }, caption: [] }), B('bookmark', { url: 'https://arxiv.org/abs/1', caption: [] }),
    B('table_of_contents'), B('unsupported', { block_type: 'ai_block' }), B('new_kind', {}),
    B('toggle', { rich_text: [t('안에 페이지')] }, [{ ...B('child_page', { title: '하위' }), id: uid(2) }]),
    { ...B('child_database', { title: '실험' }), id: uid(3) }, { ...B('child_database', { title: '연결된 보기' }), id: uid(77) },
  ], {}, '🧪');
  page(2, '하위', { type: 'block_id', block_id: 'x' }, [B('link_to_page', { type: 'page_id', page_id: uid(1) })]);
  dbs[uid(3)] = { object: 'database', id: uid(3), title: [t('실험')], description: [t('설명')], icon: null, data_sources: [{ id: uid(31), name: '실험' }] };
  const cols = { 이름: ['title', 'title'], F1: ['a', 'number'], 상태: ['b', 'status'], 관련: ['c', 'relation'], 첨부: ['d', 'files'], 날짜: ['e', 'date'], 합: ['f', 'rollup'], 식: ['g', 'formula'], 통과: ['h', 'checkbox'] };
  dbs.columns = Object.fromEntries(Object.entries(cols).map(([name, [id, type]]) => [name, { id, name, type }]));
  const props = (f1, rel, more) => ({ F1: { id: 'a', type: 'number', number: f1 }, 상태: { id: 'b', type: 'status', status: { name: '완료' } }, 관련: { id: 'c', type: 'relation', relation: [{ id: rel }], has_more: more },
    첨부: { id: 'd', type: 'files', files: [{ name: 'r.csv', type: 'file', file: file('r.csv', true).file }] }, 날짜: { id: 'e', type: 'date', date: { start: '2026-01-02', end: null } },
    합: { id: 'f', type: 'rollup', rollup: { type: 'array', array: [{ type: 'title', title: [t('묶음')] }] } }, 식: { id: 'g', type: 'formula', formula: { type: 'string', string: '좋음' } }, 통과: { id: 'h', type: 'checkbox', checkbox: false } });
  page(4, '실험 A', rowIn, [R('paragraph', '행 본문')], props(0, uid(5), true));
  page(5, '실험 B', rowIn, [], props(0.9, uid(4), false));
  const big = 'ㄱ'.repeat(300_000); // 900KB 문단 3개 → 두 페이지 이상
  page(6, '아주 긴 글', { type: 'workspace' }, [R('paragraph', big), R('paragraph', big), R('paragraph', big)]);
  for (const id of Object.keys(pages)) index(blocks[id]);
  byId[img.id].fresh = file('그림%201.png');
}
const strip = ({ kids, self, fresh, ...b }) => b;

before(async () => {
  hits = {};
  notion = createServer(async (req, res) => {
    const u = new URL(req.url, N), send = (s, d, h = {}) => { res.writeHead(s, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(d)); };
    let body = ''; for await (const c of req) body += c;
    if (u.pathname.startsWith('/s3/')) {
      assert.equal(req.headers.authorization, undefined, '파일 서버에는 토큰을 보내지 않는다');
      const n = decodeURIComponent(u.pathname.slice(4)); hits[n] = (hits[n] || 0) + 1;
      if (u.searchParams.get('sig') === 'old' || (n === 'broken.bin' && failFile)) { res.writeHead(403); return res.end(); }
      res.writeHead(200, { 'content-type': n.endsWith('.png') ? 'image/png' : 'binary/octet-stream' }); return res.end(n === '빈.txt' ? '' : 'data:' + n);
    }
    assert.equal(req.headers.authorization, 'Bearer tok');
    assert.ok(req.method === 'GET' || /\/(query|search)$/.test(u.pathname), '노션에는 쓰지 않는다');
    if (!limited) { limited = true; return send(429, { code: 'rate_limited' }, { 'retry-after': '1' }); }
    const [, , a, id, sub, pid] = u.pathname.split('/');
    const list = (r) => { const at = +(u.searchParams.get('start_cursor') || (body && JSON.parse(body).start_cursor) || 0), end = at + 7; return send(200, { results: r.slice(at, end), has_more: end < r.length, next_cursor: end < r.length ? String(end) : null }); };
    if (a === 'search') return list([pages[uid(4)], pages[uid(2)], { object: 'data_source', id: uid(31), parent: { type: 'database_id', database_id: uid(3) }, database_parent: { type: 'page_id', page_id: uid(1) } }, pages[uid(6)], pages[uid(1)], pages[uid(5)]]);
    if (a === 'data_sources') return sub ? list([pages[uid(4)], pages[uid(5)]]) : send(200, { properties: dbs.columns });
    if (a === 'databases' && dbs[id]) return send(200, dbs[id]);
    if (a === 'pages' && sub === 'properties') { assert.equal(pid, 'c'); return list([{ relation: { id: uid(5) } }, { relation: { id: uid(1) } }]); }
    if (a === 'pages' && pages[id]) {
      const p = structuredClone(pages[id]); for (const f of p.properties.첨부?.files || []) f.file = file('r.csv').file; return send(200, p);
    }
    if (a === 'blocks' && sub && blocks[id]) return list(blocks[id].map(strip));
    if (a === 'blocks' && byId[id]) return send(200, { ...strip(byId[id]), ...(byId[id].fresh && { image: byId[id].fresh }) });
    send(404, { code: 'object_not_found', message: 'x' });
  });
  await new Promise((r) => notion.listen(0, '127.0.0.1', r));
  N = `http://127.0.0.1:${notion.address().port}`;
  build();
  const text = (value) => ({ type: 'plain_text', value });
  w = await unstable_startWorker({ config: join(APP, 'wrangler.jsonc'), envFiles: [], bindings: { AUTH_ID: text('me'), AUTH_PASSWORD: text('correct-horse-1') },
    dev: { persist: false, server: { port: 0 }, inspector: false, logLevel: 'error' } });
  base = (await w.url).origin;
});
const dir = mkdtempSync(join(tmpdir(), 'notion-import-'));
after(async () => { rmSync(dir, { recursive: true, force: true }); notion.close(); await w.dispose(); });

const cli = (...args) => new Promise((done) => execFile(process.execPath, [CLI, ...args, '--dir', dir],
  { env: { PATH: process.env.PATH, NOTION_API: N, NOTION_TOKEN: 'tok', ARCHIVE_URL: base, ARCHIVE_ID: 'me', ARCHIVE_PASSWORD: 'correct-horse-1' } },
  (e, out, err) => done({ code: e?.code ?? 0, out, err })));
let cookie;
async function api(method, path, body) {
  const r = await fetch(base + '/api' + path, { method, headers: { origin: base, cookie }, body: body && JSON.stringify(body) });
  if (path === '/login') cookie = r.headers.get('set-cookie').split(';')[0];
  return path.startsWith('/files/') ? r : r.json();
}
const get = async (title) => api('GET', '/pages/' + (await api('GET', '/pages')).find((p) => p.title === title).id);
const find = (n, type, out = []) => { if (n.type === type) out.push(n); (n.content || []).forEach((c) => find(c, type, out)); return out; };

test('plan은 archive에 아무것도 쓰지 않는다', async () => {
  await api('POST', '/login', { id: 'me', password: 'correct-horse-1' });
  const r = await cli('plan');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /페이지 5개, 데이터베이스 1개/);
  assert.match(r.out, /연결된 보기/); assert.match(r.out, /new_kind/);
  assert.match(r.out, /파일 5개/, '두 행이 함께 쓰는 r.csv는 한 번만 센다');
  assert.equal((await api('GET', '/pages')).length, 0);
});
test('전체를 옮기면 구조가 같고 모든 본문이 에디터 스키마에 맞는다', async () => {
  failFile = true;
  const r = await cli('run');
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /broken\.bin/); assert.match(r.out, /ai_block/); assert.match(r.out, /new_kind/);
  const list = await api('GET', '/pages'), by = Object.fromEntries(list.map((p) => [p.title, p]));
  assert.equal(by['연구 노트'].parent_id, null);
  assert.equal(by['하위'].parent_id, by['연구 노트'].id);
  assert.equal(by['실험'].parent_id, by['연구 노트'].id);
  assert.equal(by['실험 A'].parent_id, by['실험'].id);
  assert.equal(by['아주 긴 글 (2)'].parent_id, by['아주 긴 글'].id);
  assert.equal(by['연구 노트'].icon, '🧪');
  for (const p of list) schema.nodeFromJSON((await api('GET', '/pages/' + p.id)).content).check();

  const doc = (await get('연구 노트')).content, s = JSON.stringify(doc);
  assert.ok(find(doc, 'text').some((n) => n.marks?.[0].attrs?.href === '#/p/' + by['하위'].id), '내부 링크');
  assert.ok(s.includes('https://www.notion.so/Out-'), '범위 밖 링크는 노션으로');
  assert.deepEqual(find(doc, 'inlineMath')[0].attrs, { latex: 'x^2' });
  assert.equal(find(doc, 'codeBlock')[0].attrs.language, 'cpp');
  assert.equal(find(doc, 'orderedList')[0].content.length, 2);
  assert.deepEqual(find(doc, 'taskItem').map((n) => n.attrs.checked), [true, false]);
  assert.equal(find(doc, 'image').length, 1, '만료된 주소를 새로 받아 옮긴다');
  const f = await api('GET', find(doc, 'image')[0].attrs.src.slice(4));
  assert.equal(await f.text(), 'data:그림 1.png'); assert.equal(f.headers.get('content-type'), 'image/png');
  assert.deepEqual(find(doc, 'fileBlock').map((n) => [n.attrs.name, n.attrs.size > 0]), [['논문.pdf', true], ['빈.txt', false]]);

  const row = (await get('실험 A')).content;
  assert.deepEqual(find(row, 'pageLink').map((n) => n.attrs.id), [by['실험 B'].id, by['연구 노트'].id], '25개 넘는 관계는 끝까지 읽는다');
  assert.equal(find(row, 'fileBlock')[0].attrs.name, 'r.csv');
  assert.ok(find(row, 'text').some((n) => n.text === '0'), '숫자 0도 남는다');
  assert.equal((await api('GET', '/search?q=' + encodeURIComponent('행 본문'))).pages.length, 1);
  assert.equal((await cli('verify')).code, 0);
});
test('다시 실행하면 중복 없이 실패한 파일과 바뀐 것만 반영한다', async () => {
  const n = (await api('GET', '/pages')).length;
  failFile = false; hits = {};
  let r = await cli('run');
  assert.match(r.out, /만듦 0, 고침 1, 그대로 5, 건너뜀 0/);
  assert.deepEqual(Object.keys(hits), ['broken.bin']);
  assert.equal((await api('GET', '/pages')).length, n);
  r = await cli('run');
  assert.match(r.out, /만듦 0, 고침 0, 그대로 6, 건너뜀 0/);
});
test('archive에서 고치거나 지운 페이지는 건드리지 않는다', async () => {
  const p = await get('하위'), mine = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '내가 고침' }] }] };
  await api('PUT', '/pages/' + p.id, { version: p.version, title: '하위', icon: '', content: mine, text: '내가 고침' });
  blocks[uid(2)].push(R('paragraph', '노션에서 추가'));
  const b = await get('실험 B'); await api('DELETE', '/pages/' + b.id);
  let r = await cli('run', '--page', `https://www.notion.so/x-${hex(1)}?pvs=4`);
  assert.match(r.out, /직접 고친 페이지/); assert.match(r.out, /지운 페이지/);
  assert.deepEqual((await get('하위')).content, mine);
  assert.ok((await api('GET', '/pages/' + b.id)).trashed_at);
  r = await cli('run', '--page', uid(2), '--overwrite');
  assert.match(JSON.stringify((await get('하위')).content), /노션에서 추가/);
  assert.equal((await cli('verify')).code, 1, '지운 페이지를 알려 준다');
});
test('공유되지 않은 페이지는 이유를 알려 준다', async () => {
  const r = await cli('run', '--page', uid(99));
  assert.equal(r.code, 1); assert.match(r.err, /공유되지 않았거나/);
});
