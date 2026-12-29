// 노션 블록 → my-archive 본문(Tiptap JSON). 허용되는 노드는 my-archive의 src/editor.js에 있는 확장 목록과 같아야 합니다.
// ctx: { link(notionId) → archive 페이지 id | null, file(src) → 노드 배열, warn(메시지) }

export const notionId = (s) => {
  const path = String(s || '').split(/[?#]/)[0];
  const m = path.match(/[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}(?=\/?$)/i);
  return m && m[0].replace(/-/g, '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
};
export const notionUrl = (id) => 'https://www.notion.so/' + id.replace(/-/g, '');
export const plain = (rich) => (rich || []).map((r) => r.plain_text ?? '').join('');

const NOTION_HOST = /^https?:\/\/([\w-]+\.)*(notion\.so|notion\.site|notion\.com)\//i;
const LANG = { 'plain text': null, 'c++': 'cpp', 'c#': 'csharp', shell: 'bash', html: 'xml', 'objective-c': 'objectivec', 'visual basic': 'vbnet', 'java/c/c++/c#': 'java' };
const MEDIA = new Set(['image', 'video', 'audio', 'pdf', 'file']);
const LIST = {
  bulleted_list_item: ['bulletList', 'listItem'], numbered_list_item: ['orderedList', 'listItem'], to_do: ['taskList', 'taskItem'],
};

const textNode = (text, marks) => ({ type: 'text', text, ...(marks?.length && { marks }) });
const para = (content = []) => ({ type: 'paragraph', ...(content.length && { content }) });
export const linkPara = (label, href) => para([textNode(label || href, [{ type: 'link', attrs: { href } }])]);
const pageLink = (id) => ({ type: 'pageLink', attrs: { id } });

function href(url, ctx) {
  if (!url) return null;
  if (url.startsWith('/') || NOTION_HOST.test(url)) {
    const id = notionId(url), to = id && ctx.link(id);
    if (to) return '#/p/' + to;
    return url.startsWith('/') ? 'https://www.notion.so' + url : url;
  }
  return url;
}

export function inline(rich, ctx) {
  const out = [];
  for (const r of rich || []) {
    if (r.type === 'equation') { if (r.equation.expression) out.push({ type: 'inlineMath', attrs: { latex: r.equation.expression } }); continue; }
    const a = r.annotations || {};
    const target = r.type === 'mention' && ['page', 'database'].includes(r.mention.type)
      ? href(notionUrl(r.mention[r.mention.type].id), ctx) : href(r.href, ctx);
    const marks = [];
    // 에디터의 code 표시는 다른 표시와 함께 쓸 수 없어서, 링크가 있으면 링크를 남깁니다.
    if (a.code && !target) marks.push({ type: 'code' });
    else {
      if (target) marks.push({ type: 'link', attrs: { href: target } });
      if (a.bold) marks.push({ type: 'bold' });
      if (a.italic) marks.push({ type: 'italic' });
      if (a.underline) marks.push({ type: 'underline' });
      if (a.strikethrough) marks.push({ type: 'strike' });
    }
    (r.plain_text ?? '').split('\n').forEach((t, i) => {
      if (i) out.push({ type: 'hardBreak' });
      if (t) out.push(textNode(t, marks));
    });
  }
  return out;
}

// 토글 제목에는 글자만 들어갈 수 있습니다.
const summary = (rich, ctx) => {
  const content = inline(rich, ctx).map((n) => (n.type === 'inlineMath' ? textNode(`$${n.attrs.latex}$`) : n.type === 'hardBreak' ? textNode(' ') : n));
  return { type: 'detailsSummary', ...(content.length && { content }) };
};
const orEmpty = (nodes) => (nodes.length ? nodes : [para()]);

export function pageRef(id, title, ctx) {
  const to = ctx.link(id);
  if (to) return pageLink(to);
  ctx.warn(`옮기지 않은 페이지라 노션 링크로 남김: ${title || id}`);
  return linkPara(title || '노션 페이지', notionUrl(id));
}

export async function convert(blocks, ctx) {
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i], list = LIST[b.type];
    if (list) {
      const items = [], start = b[b.type].list_start_index;
      for (; i < blocks.length && blocks[i].type === b.type; i++) {
        const it = blocks[i], d = it[it.type];
        items.push({ type: list[1], ...(b.type === 'to_do' && { attrs: { checked: !!d.checked } }), content: [para(inline(d.rich_text, ctx)), ...await convert(it.children || [], ctx)] });
      }
      i--;
      out.push({ type: list[0], ...(start > 1 && { attrs: { start } }), content: items });
    } else out.push(...await one(b, ctx));
  }
  return out;
}

async function one(b, ctx) {
  const t = b.type, d = b[t] || {};
  const kids = () => convert(b.children || [], ctx);
  if (MEDIA.has(t)) {
    const nodes = await ctx.file({ ...d, kind: t, blockId: b.id });
    const cap = inline(d.caption, ctx);
    return cap.length ? [...nodes, para(cap)] : nodes;
  }
  const h = /^heading_(\d)$/.exec(t);
  if (h) {
    if (d.is_toggleable || b.children?.length) return [details(d.rich_text, await kids(), ctx)];
    const content = inline(d.rich_text, ctx);
    return [{ type: 'heading', attrs: { level: Math.min(3, +h[1]) }, ...(content.length && { content }) }];
  }
  switch (t) {
    case 'paragraph': return [para(inline(d.rich_text, ctx)), ...await kids()];
    case 'toggle': return [details(d.rich_text, await kids(), ctx)];
    case 'quote': return [{ type: 'blockquote', content: [para(inline(d.rich_text, ctx)), ...await kids()] }];
    case 'callout': {
      const icon = d.icon?.type === 'emoji' ? [textNode(d.icon.emoji + ' ')] : [];
      return [{ type: 'blockquote', content: [para([...icon, ...inline(d.rich_text, ctx)]), ...await kids()] }];
    }
    case 'code': {
      const text = plain(d.rich_text), lang = d.language in LANG ? LANG[d.language] : d.language || null, cap = inline(d.caption, ctx);
      return [{ type: 'codeBlock', attrs: { language: lang }, ...(text && { content: [textNode(text)] }) }, ...(cap.length ? [para(cap)] : [])];
    }
    case 'equation': return d.expression ? [{ type: 'blockMath', attrs: { latex: d.expression } }] : [];
    case 'divider': return [{ type: 'horizontalRule' }];
    case 'table': return b.children?.length ? [table(b.children.map((r, y) => r.table_row.cells.map((c, x) => ({
      head: (d.has_column_header && !y) || (d.has_row_header && !x), nodes: [para(inline(c, ctx))] }))))] : [];
    case 'bookmark': case 'embed': case 'link_preview': {
      const cap = plain(d.caption);
      return d.url ? [linkPara(cap || d.url, d.url)] : [];
    }
    case 'child_page': case 'child_database': return [pageRef(b.id, d.title, ctx)];
    case 'link_to_page': {
      const id = d.page_id || d.database_id;
      if (id) return [pageRef(id, '', ctx)];
      ctx.warn('댓글로 가는 링크는 옮기지 않음'); return [];
    }
    case 'column_list': case 'column': case 'synced_block': case 'tab': return kids();
    case 'breadcrumb': case 'table_of_contents': return [];
    default: {
      ctx.warn(`지원하지 않는 블록: ${d.block_type || t}`);
      return [linkPara(`[옮기지 못한 블록: ${d.block_type || t}]`, notionUrl(b.id)), ...await kids()];
    }
  }
}
const details = (rich, body, ctx) => ({ type: 'details', attrs: { open: false }, content: [summary(rich, ctx), { type: 'detailsContent', content: orEmpty(body) }] });

export const table = (rows) => ({
  type: 'table', content: rows.map((r) => ({ type: 'tableRow', content: r.map((c) => ({ type: c.head ? 'tableHeader' : 'tableCell', content: orEmpty(c.nodes) })) })),
});
export const textCell = (s, head = false) => ({ head, nodes: [para(s ? [textNode(s)] : [])] });

/* ---------- 데이터베이스 속성 ---------- */
const day = (d) => (d ? [d.start, d.end].filter(Boolean).map((s) => s.replace('T', ' ').replace(/:\d\d\.000/, '')).join(' → ') : '');
export async function property(p, ctx) {
  const v = p[p.type], say = (s) => (s || s === 0 ? [para([textNode(String(s))])] : []);
  switch (p.type) {
    case 'title': case 'rich_text': { const c = inline([v].flat(), ctx); return c.length ? [para(c)] : []; }
    case 'number': case 'email': case 'phone_number': case 'string': return say(v);
    case 'checkbox': case 'boolean': return say(v == null ? '' : v ? '☑' : '☐');
    case 'select': case 'status': return say(v?.name);
    case 'multi_select': return say(v.map((o) => o.name).join(', '));
    case 'date': return say(day(v));
    case 'created_time': case 'last_edited_time': return say(day({ start: v }));
    case 'people': return say([v].flat().map((u) => u.name || '이름 없음').join(', '));
    case 'created_by': case 'last_edited_by': return say(v?.name);
    case 'url': return v ? [linkPara(v, href(v, ctx))] : [];
    case 'unique_id': return say(v?.number == null ? '' : (v.prefix ? v.prefix + '-' : '') + v.number);
    case 'verification': return say(v?.state);
    case 'place': return say(v?.name || v?.address);
    case 'relation': return v.map((r) => pageRef(r.id, '', ctx));
    case 'files': return (await Promise.all(v.map((f) => ctx.file({ ...f, kind: 'file', pageId: ctx.pageId })))).flat();
    case 'formula': return v ? property(v, ctx) : [];
    case 'rollup':
      if (v.type === 'array') { const out = []; for (const x of v.array) out.push(...await property(x, ctx)); return out; }
      return property(v, ctx);
    case 'button': return [];
    default: ctx.warn(`지원하지 않는 속성: ${p.type}`); return [];
  }
}

/* ---------- 검색용 글과 크기 ---------- */
export function toText(node) {
  if (node.type === 'text') return node.text;
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'inlineMath' || node.type === 'blockMath') return node.attrs.latex;
  if (node.type === 'fileBlock') return node.attrs.name;
  const inlineKids = ['paragraph', 'heading', 'codeBlock', 'detailsSummary'].includes(node.type);
  return (node.content || []).map(toText).filter(Boolean).join(inlineKids ? '' : '\n');
}
export const bytes = (v) => Buffer.byteLength(JSON.stringify(v));

// 서버의 한 페이지 한도(1.8MB)를 넘으면 최상위 블록 경계에서 나눕니다.
export function split(nodes, max) {
  const out = [[]]; let size = 0;
  for (const n of nodes) {
    const s = bytes(n) + 1;
    if (size + s > max && out.at(-1).length) { out.push([]); size = 0; }
    out.at(-1).push(n); size += s;
  }
  return out;
}
