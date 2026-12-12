import { randomUUID } from 'node:crypto';
import { between, isRecord, reject, uuid, workspaceStore } from './workspace-store.mjs';

const PAGE_SIZE = 20;
const maxAccounts = 60, maxArticles = 1600, maxBody = 120_000;
const bounds = { pages: 3, bodies: 5, daily: 30 };
const defaultPolicy = { pages: 2, bodies: 3, daily: 10 };
const accountId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const workId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const short = (value, n) => typeof value === 'string' && value.length <= n;
const kindOK = kind => kind === 'list' || kind === 'detail';
const schema = () => ({ code: 'schema' });
const faults = {
  auth: '红狐没有接受当前密钥或此接口权限。', quota: '红狐提示积分不足。', rate: '红狐限制了请求频率。',
  schema: '红狐返回的数据不完整或与所选文章不符。', provider: '红狐没有返回成功结果。',
  unknown: '请求结果或计费状态不明。请先去红狐核对调用记录。',
  too_large: '返回的正文超出本地长度上限，未保存为正文。', empty_body: '接口未返回正文。摘要不会当作正文保存。',
  local: '请求已尝试，但无法保存本次结果。请先核对本地库和红狐调用记录。',
};

function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function stamp() { return new Date().toISOString(); }
function validPolicy(p) { return between(p?.pages, 1, bounds.pages) && between(p.bodies, 0, bounds.bodies) && between(p.daily, 0, bounds.daily); }
function originalLink(value) {
  if (!short(value, 2048)) throw schema();
  let url;
  try { url = new URL(value); } catch { throw schema(); }
  if (!['https:', 'http:'].includes(url.protocol) || url.hostname !== 'mp.weixin.qq.com' || url.port || url.username || url.password) throw schema();
  const root = `https://mp.weixin.qq.com${url.pathname}`;
  if (/^\/s\/[A-Za-z0-9_-]+$/.test(url.pathname)) return { url: root, link: root };
  if (url.pathname !== '/s' && !url.pathname.startsWith('/s/')) throw schema();
  const key = new URLSearchParams();
  for (const field of ['__biz', 'mid', 'idx']) {
    const all = url.searchParams.getAll(field);
    if (all.length === 1 && short(all[0], 128) && all[0].trim()) key.set(field, all[0]);
  }
  if (url.pathname === '/s' && key.size === 3) {
    const link = `${root}?${key}`;
    const sn = url.searchParams.get('sn');
    if (sn && /^[a-f\d]{16,128}$/i.test(sn)) key.set('sn', sn);
    return { url: `${root}?${key}`, link };
  }
  // Preserve other validated WeChat article URLs without treating the bare /s route as an identity.
  const query = new URLSearchParams(url.search);
  for (const field of ['scene', 'from', 'isappinstalled', 'clicktime', 'enterid', 'sessionid', 'ascene', 'subscene', 'key', 'pass_ticket', 'exportkey', 'wxtoken']) query.delete(field);
  query.sort();
  const canonical = query.size ? `${root}?${query}` : root;
  if (canonical.length > 2048) throw schema();
  return { url: canonical, link: ['/s', '/s/'].includes(url.pathname) && !query.size ? null : canonical };
}
function parseMetadata(value) {
  if (!isRecord(value) || !workId(value.workUuid) || !short(value.title, 500) || !value.title.trim() || !short(value.publishTime, 80) || !value.publishTime.trim()) throw schema();
  return { work: value.workUuid, title: value.title.trim(), published: value.publishTime.trim(), ...originalLink(value.workUrl) };
}
function parsePage(data, offset) {
  if (!Array.isArray(data?.list) || data.list.length > PAGE_SIZE) throw schema();
  const { hasMore, total } = data;
  if (hasMore != null && ![true, false, 0, 1].includes(hasMore)) throw schema();
  if (total != null && !between(total, 0, Number.MAX_SAFE_INTEGER)) throw schema();
  const items = data.list.map(parseMetadata); // Deliberately discard any content or summaries in list responses.
  const more = hasMore != null ? Boolean(hasMore) : total != null ? offset + PAGE_SIZE < total : items.length === PAGE_SIZE;
  if (more && !items.length) throw schema();
  return { items, more, total: total ?? null };
}
function parseBody(data, work) {
  if (parseMetadata(data).work.toLowerCase() !== work.toLowerCase()) throw schema();
  if (data.content != null && typeof data.content !== 'string') throw schema();
  const body = data.content?.trim();
  if (!body) throw { code: 'empty_body' };
  if (body.length > maxBody) throw { code: 'too_large' };
  return body;
}
function validOriginal(value) {
  try { return originalLink(value).url === value; } catch { return false; }
}
function validStore(data) {
  return data?.version === 1 && between(data.rev, 0, Number.MAX_SAFE_INTEGER - 1) && validPolicy(data.policy) &&
    Array.isArray(data.accounts) && data.accounts.length <= maxAccounts && data.accounts.every(x => (
      uuid(x?.id) && accountId(x.handle) && short(x.name, 80) && between(x.next, 0, 10_000_000) && typeof x.more === 'boolean' && (x.updated === null || short(x.updated, 40))
    )) && Array.isArray(data.articles) && data.articles.length <= maxArticles && data.articles.every(x => (
      uuid(x?.id) && short(x.title, 500) && short(x.published, 80) && validOriginal(x.url) &&
      Array.isArray(x.works) && x.works.length > 0 && x.works.length <= 16 && x.works.every(workId) &&
      Array.isArray(x.links) && x.links.length <= 16 && x.links.every(validOriginal) &&
      Array.isArray(x.accounts) && x.accounts.length > 0 && x.accounts.length <= maxAccounts && x.accounts.every(uuid) &&
      short(x.notes, 800) && between(x.notesRev, 0, Number.MAX_SAFE_INTEGER - 1) && (x.body === null || short(x.body, maxBody))
    )) && Array.isArray(data.ledger) && data.ledger.length <= 120 && data.ledger.every(x => (
      uuid(x?.id) && short(x.at, 40) && /^\d{4}-\d{2}-\d{2}$/.test(x.day) && kindOK(x.kind) && ['archive', 'probe'].includes(x.source) &&
      ['pending', 'ok', 'error'].includes(x.state) && (x.fault === null || Object.hasOwn(faults, x.fault))
    ));
}
function usage(data, day = dayKey()) {
  const today = data.ledger.filter(x => x.day === day);
  const pages = today.filter(x => x.kind === 'list').length, bodies = today.length - pages;
  return { day, pages, bodies, remaining: Math.max(0, data.policy.daily - today.length) };
}
function remember(values, value, same = (a, b) => a === b) {
  if (!values.some(x => same(x, value))) {
    if (values.length === 16) throw schema();
    values.push(value);
  }
}
const sameWork = (a, b) => a.toLowerCase() === b.toLowerCase();
function mergePage(draft, account, page, offset, refresh) {
  let added = 0, seen = 0;
  for (const item of page.items) {
    const matches = draft.articles.filter(x => x.works.some(w => sameWork(w, item.work)) || (item.link && x.links.includes(item.link)));
    let target = matches[0];
    if (target) {
      seen++;
      for (const alias of matches.slice(1)) {
        // If the provider links two incompatible local entries, do not silently discard either's work.
        if ((target.body && alias.body && target.body !== alias.body) || (target.notes && alias.notes && target.notes !== alias.notes)) throw schema();
        alias.works.forEach(w => remember(target.works, w, sameWork));
        alias.links.forEach(link => remember(target.links, link));
        target.accounts = [...new Set([...target.accounts, ...alias.accounts])];
        if (!target.body) target.body = alias.body;
        if (!target.notes && alias.notes) { target.notes = alias.notes; target.notesRev++; }
        draft.articles.splice(draft.articles.indexOf(alias), 1);
      }
      remember(target.works, item.work, sameWork);
      if (item.link) remember(target.links, item.link);
      if (!target.accounts.includes(account.id)) target.accounts.push(account.id);
    } else {
      if (draft.articles.length >= maxArticles) throw reject(409, '对标文章库已达本地条数上限。');
      target = { id: randomUUID(), works: [item.work], links: item.link ? [item.link] : [], accounts: [account.id], notes: '', notesRev: 0, body: null };
      draft.articles.push(target);
      added++;
    }
    Object.assign(target, { title: item.title, published: item.published, url: item.url });
  }
  const next = offset + PAGE_SIZE;
  if (!refresh || next >= account.next) {
    account.next = next;
    account.more = page.more;
  } else if (!page.more) {
    account.more = false;
  } else if (page.total !== null && page.total > account.next) {
    account.more = true;
  }
  // Revisiting recent pages never moves the saved historical cursor backwards.
  account.updated = stamp();
  return { added, seen };
}
function archError(error) {
  if (error?.status) return error;
  if (error?.code === 'busy') return reject(409, '红狐的另一项操作尚未完成，请等待后重新预览。');
  if (error?.code === 'stale') return reject(409, '红狐设置已变化，请重新预览。本次未发送请求。');
  if (error?.code === 'vault') return reject(409, '当前无法读取红狐密钥，请在红狐设置中检查。');
  return reject(500, '无法完成本次操作。若已确认拉取，请先查看费用控制中的本机记录。');
}

export function createBenchmarkLibrary(context) {
  const store = workspaceStore(context, 'benchmarks.json', () => ({ version: 1, rev: 0, policy: { ...defaultPolicy }, accounts: [], articles: [], ledger: [] }), validStore, 16_000_000);
  const plans = new Map();
  let running = false;
  function idleOnly() { if (running) throw reject(409, '正在归档，请等待本次请求结束。'); }
  function edit(fn) { idleOnly(); return store.change(d => { idleOnly(); return fn(d); }); }
  const find = (data, id) => data.articles.find(x => x.id === id);
  const brief = ({ id, title, published, url, accounts, body, notes }) => ({ id, title, published, url, accounts, hasBody: Boolean(body), hasNotes: Boolean(notes) });
  const publicArticle = ({ id, title, published, url, accounts, body, notes, notesRev }) => ({ id, title, published, url, accounts, body, notes, notesRev });
  const namesFor = (d, item) => item.accounts.map(id => d.accounts.find(x => x.id === id)).filter(Boolean).map(x => x.name || x.handle);
  const receiptMessage = x => x.state === 'pending' ? faults.unknown : x.fault ? faults[x.fault] : '';
  function ledgerView(d) {
    return { rev: d.rev, policy: d.policy, usage: usage(d), running, records: d.ledger.slice(-18).reverse().map(x => ({ at: x.at, kind: x.kind, source: x.source, state: x.state, message: receiptMessage(x) })) };
  }
  function book(kind, source, day) {
    return store.change(d => {
      const used = usage(d);
      if (day && used.day !== day) throw reject(409, '本机日期已变化，请重新预览费用。');
      if (!used.remaining || (kind === 'detail' && d.policy.bodies === 0)) throw reject(409, '费用控制当前不允许这次请求。没有发起新的查询。');
      const id = randomUUID();
      d.ledger.push({ id, at: stamp(), day: used.day, kind, source, state: 'pending', fault: null });
      if (d.ledger.length > 120) {
        const old = d.ledger.findIndex(x => x.day !== used.day);
        d.ledger.splice(old < 0 ? 0 : old, 1);
      }
      return id;
    });
  }
  function mark(d, id, fault) {
    const row = d.ledger.find(x => x.id === id);
    if (!row) throw new Error('missing_local_receipt');
    Object.assign(row, { state: fault ? 'error' : 'ok', fault });
  }
  async function plan(body, redfox) {
    idleOnly();
    const [d, access] = await Promise.all([store.read(), redfox.archiveStatus()]);
    idleOnly();
    if (access.state !== 'ready') throw archError({ code: 'vault' });
    const u = usage(d);
    let job;
    if (body?.kind === 'list') {
      const account = d.accounts.find(x => x.id === body.account);
      if (!account || !['next', 'latest'].includes(body.mode)) throw reject(400, '请选择有效的对标账号。');
      if (!between(body.pages, 1, d.policy.pages)) throw reject(400, '目录页数超出费用控制设定。');
      if (body.mode === 'next' && !account.more) throw reject(409, '已到红狐本次目录末尾，可手动从最新重新检查。');
      job = { kind: 'list', maxPages: body.pages, maxBodies: 0, account: account.id, label: account.name || account.handle, handle: account.handle, from: body.mode === 'latest' ? 0 : account.next, latest: body.mode === 'latest' };
    } else if (body?.kind === 'detail') {
      const ids = body.ids;
      if (!Array.isArray(ids) || !between(ids.length, 1, bounds.bodies) || !ids.every(uuid) || new Set(ids).size !== ids.length) throw reject(400, '请选择要补抓的文章。');
      const items = ids.map(id => find(d, id));
      if (items.some(x => !x)) throw reject(409, '选中的文章已变化，请重新选取。');
      const missing = items.filter(x => !x.body);
      if (!missing.length) throw reject(409, '所选文章已有正文，不会重复请求。');
      if (missing.length > d.policy.bodies) throw reject(400, '正文篇数超出费用控制设定。');
      job = { kind: 'detail', maxPages: 0, maxBodies: missing.length, ids: missing.map(x => x.id), titles: missing.map(x => x.title), skipped: items.length - missing.length };
    } else throw reject(400, '未知的归档操作。');
    if (job.maxPages + job.maxBodies > u.remaining) throw reject(409, `按当前设定，今天最多还可尝试 ${u.remaining} 次。请减少数量或调整费用控制。`);
    for (const [id, p] of plans) if (p.expires < Date.now()) plans.delete(id);
    if (plans.size >= 48) plans.delete(plans.keys().next().value);
    const token = randomUUID();
    plans.set(token, { job, day: u.day, rev: d.rev, keyRev: access.rev, expires: Date.now() + 5 * 60_000 });
    return { ...job, token, remaining: u.remaining, priorUncertain: d.ledger.slice(-8).some(x => x.state === 'pending' || x.fault === 'unknown' || x.fault === 'local') };
  }
  async function run(body, redfox) {
    idleOnly();
    const token = body?.token;
    const p = plans.get(token);
    if (!uuid(token) || !p || p.expires < Date.now()) throw reject(409, '确认已失效或已经提交。请查看记录，不要重复确认。');
    const job = p.job;
    if (body.confirmed !== true || (job.kind === 'detail' && body.mayStore !== true)) throw reject(400, '请先明确确认请求上限，以及正文留存权限。');
    plans.delete(token);
    running = true;
    const result = { pages: 0, bodies: 0, added: 0, seen: 0, saved: 0, skipped: job.skipped || 0, halted: '', atEnd: false };
    try {
      await store.idle();
      const d = await store.read();
      if (d.rev !== p.rev || dayKey() !== p.day) throw reject(409, '本地库、费用设定或日期已变化，请重新预览。没有发起查询。');
      const deadline = AbortSignal.any([context.signal, AbortSignal.timeout(34_000)]);
      await redfox.withArchive(p.keyRev, async request => {
        const count = job.maxPages || job.maxBodies;
        for (let i = 0; i < count; i++) {
          if (deadline.aborted) { result.halted = '达到本次等待时间上限。未发起剩余请求。'; break; }
          const snapshot = await store.read();
          const offset = job.from + i * PAGE_SIZE;
          const entry = job.kind === 'detail' ? find(snapshot, job.ids[i]) : null;
          if (job.kind === 'detail' && !entry) { result.halted = '选中的记录已变化，已停止。'; break; }
          if (entry?.body) { result.skipped++; continue; }
          const payload = entry ? { workUuid: entry.works[0] } : { account: job.handle, offset, sortType: '_2' };
          let id;
          try { id = await book(job.kind, 'archive', p.day); }
          catch (e) { result.halted = e.status ? e.message : faults.local; break; }
          if (entry) result.bodies++; else result.pages++;
          try {
            const raw = await request(job.kind, payload, deadline);
            if (entry) {
              const text = parseBody(raw, payload.workUuid);
              await store.change(draft => { find(draft, entry.id).body = text; mark(draft, id, null); });
              result.saved++;
            } else {
              const page = parsePage(raw, offset);
              const counts = await store.change(draft => {
                const stats = mergePage(draft, draft.accounts.find(x => x.id === job.account), page, offset, job.latest);
                mark(draft, id, null);
                return stats;
              });
              result.added += counts.added; result.seen += counts.seen;
              if (!page.more) { result.atEnd = true; break; }
            }
          } catch (e) {
            const fault = Object.hasOwn(faults, e?.code) ? e.code : 'local';
            await store.change(draft => mark(draft, id, fault)).catch(() => {});
            result.halted = (e?.status ? e.message + ' ' : '') + faults[fault];
            break;
          }
        }
      });
      return result;
    } catch (e) { throw archError(e); }
    finally { running = false; }
  }
  return {
    async view(redfox) {
      const [d, access] = await Promise.all([store.read(), redfox.archiveStatus()]);
      return { accounts: d.accounts, items: d.articles.map(brief), policy: d.policy, usage: usage(d), access: access.state, running };
    },
    async costs() { return ledgerView(await store.read()); },
    async saveCosts(input) {
      const { pages, bodies, daily } = input?.policy ?? {};
      if (!validPolicy({ pages, bodies, daily })) throw reject(400, '请检查目录、正文和每日请求次数的范围。');
      await edit(d => {
        if (d.rev !== input.rev) throw reject(409, '费用记录或设定已变化，请重新打开页面再保存。');
        d.policy = { pages, bodies, daily };
      });
      return ledgerView(await store.read());
    },
    async detail(id) {
      const item = uuid(id) && find(await store.read(), id);
      if (!item) throw reject(404, '这篇对标文章不在本机库中。');
      return publicArticle(item);
    },
    async references(ids) {
      if (!Array.isArray(ids) || ids.length > 3 || !ids.every(uuid) || new Set(ids).size !== ids.length) throw reject(400, '每次最多选择 3 篇不同的参考文章。');
      if (!ids.length) return [];
      const d = await store.read();
      return ids.map(id => {
        const item = find(d, id);
        if (!item) throw reject(409, '所选参考已不在本机库中，请重新选择。');
        return { title: item.title, accounts: namesFor(d, item), notes: item.notes };
      });
    },
    async local(input) {
      const op = input?.action;
      if (op === 'account-add') {
        const handle = typeof input.handle === 'string' ? input.handle.trim() : '';
        if (!accountId(handle) || !short(input.name, 80)) throw reject(400, '请填写公众号微信号（字母、数字、下划线或连字符），名称最多 80 字。');
        return edit(d => {
          if (d.accounts.some(x => x.handle.toLowerCase() === handle.toLowerCase())) throw reject(409, '该公众号已在本机对标账号中。');
          if (d.accounts.length >= maxAccounts) throw reject(409, '对标账号已达本地数量上限。');
          const account = { id: randomUUID(), handle, name: input.name.trim(), next: 0, more: true, updated: null };
          d.accounts.push(account);
          return { account };
        });
      }
      if (op === 'account-remove') return edit(d => {
        if (!d.accounts.some(x => x.id === input.id)) throw reject(404, '对标账号已不存在。');
        d.accounts = d.accounts.filter(x => x.id !== input.id);
        for (const item of d.articles) item.accounts = item.accounts.filter(id => id !== input.id);
        d.articles = d.articles.filter(x => x.accounts.length);
        return { removed: true };
      });
      if (op === 'notes') {
        if (!short(input.notes, 800)) throw reject(400, '参考笔记最多 800 字。');
        return edit(d => {
          const item = find(d, input.id);
          if (!item) throw reject(404, '该文章已不在本机库中。');
          if (item.notesRev !== input.rev) throw reject(409, '参考笔记已有新版本，请重新打开文章。');
          item.notes = input.notes.trim(); item.notesRev++;
          return { item: publicArticle(item) };
        });
      }
      throw reject(400, '未知的本机操作。');
    },
    plan, run,
    async reserveProbe(kind) { return book(kind, 'probe'); },
    async finishProbe(id, error) {
      const fault = error ? (Object.hasOwn(faults, error.code) ? error.code : 'unknown') : null;
      await store.change(d => mark(d, id, fault));
    },
    dispose() { plans.clear(); },
  };
}
