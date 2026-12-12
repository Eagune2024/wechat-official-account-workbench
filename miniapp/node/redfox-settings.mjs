import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isRedfoxKey, isSealedKey, openRedfoxKey, sealRedfoxKey, supportsRedfoxVault } from './redfox-vault.mjs';

const route = '/redfox-settings';
const sampleAccount = 'rmrbwx'; // Account ID from the official list documentation, not a saved benchmark.
const endpoint = Object.freeze({
  list: '/story/api/gzhData/queryWorkList',
  detail: '/story/api/gzhData/queryWork',
  balance: '/story/web/points/api-key/balance',
});
const pointsFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 20 });
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
const statuses = Object.freeze({
  auth: '红狐没有接受当前密钥。请检查是否启用，以及是否有该接口的权限。',
  quota: '红狐提示积分不足，本次试查未通过。',
  rate: '红狐限制了请求频率，工作台没有自动重试。',
  schema: '已收到响应，但缺少试查所需的字段或格式不符，不能据此认定接入成功。',
  provider: '红狐未返回成功结果，工作台没有自动重试。',
  unknown: '无法确认这次试查结果是否已计费。请先到红狐核对调用记录，再决定是否重试。',
  vault: '本机无法读取或保存密钥。请检查当前 Windows 用户，或尝试重新保存。',
  invalid: '请检查密钥格式，或刷新页面后重试。',
  stale: '设置已变化或已提交，请查看当前状态，勿重复提交。',
  failed: '本机设置未完成。若刚才是试查，请先核对红狐调用记录。',
  saved: '密钥已加密保存。未向红狐发送请求。',
  cleared: '已移除此工作台保存的密钥，未变更红狐账号。',
  limit: '当前费用限制不允许这次试查。没有向红狐发送文章查询。',
});
const faults = new Set(['auth', 'quota', 'rate', 'schema', 'provider', 'unknown', 'vault']);
const fail = code => ({ code });
const workId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const hasBody = x => typeof x.content === 'string' && !!x.content.trim();
const validArticle = x => {
  if (!x || !workId(x.workUuid) || typeof x.title !== 'string' || !x.title.trim() || typeof x.publishTime !== 'string' || !x.publishTime.trim() || typeof x.workUrl !== 'string') return false;
  try {
    const url = new URL(x.workUrl);
    return ['https:', 'http:'].includes(url.protocol) && url.hostname === 'mp.weixin.qq.com' && !url.username && !url.password && !url.port && (url.pathname === '/s' || url.pathname.startsWith('/s/'));
  } catch { return false; }
};

// A diagnostic, not an archive importer: only save schema evidence, never the test article content.
export function summarizeRedfoxProbe(kind, data, expectedId) {
  if (kind === 'detail') {
    if (!validArticle(data) || data.workUuid.toLowerCase() !== expectedId.toLowerCase() || !hasBody(data)) throw fail('schema');
    return { state: 'ok' };
  }
  if (!data || !Array.isArray(data.list) || data.list.length > 100 || data.list.some(x => !validArticle(x))) throw fail('schema');
  if (data.hasMore != null && typeof data.hasMore !== 'boolean' && data.hasMore !== 0 && data.hasMore !== 1) throw fail('schema');
  if (data.total != null && (!Number.isSafeInteger(data.total) || data.total < 0)) throw fail('schema');
  const missing = data.list.find(x => !hasBody(x));
  return { state: 'ok', count: data.list.length, withBody: data.list.filter(hasBody).length, sampleId: missing?.workUuid ?? null, pageFlag: data.hasMore == null ? 'absent' : typeof data.hasMore, totalFlag: data.total != null };
}

function parseBalance(data) {
  const { totalAvailablePoints: total, freeAvailablePoints: free, paidAvailablePoints: paid } = data ?? {};
  if (![total, free, paid].every(Number.isFinite)) throw fail('schema');
  return { total, free, paid };
}

async function readRedfox(kind, key, payload, signal, archive = false) {
  const isBalance = kind === 'balance';
  const url = new URL(endpoint[kind], 'https://redfox.hk');
  const headers = { 'X-API-KEY': key, Accept: 'application/json' };
  // RedFox's balance API requires apiKey in its query. Build it only here: no redirects,
  // URL logging, upstream messages, or forwarding that URL back to the page.
  if (isBalance) url.searchParams.set('apiKey', key);
  else headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(url.href, {
      method: isBalance ? 'GET' : 'POST', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), headers,
      ...(isBalance ? {} : { body: JSON.stringify(payload) }),
    });
  } catch { throw fail('unknown'); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const code = response.status;
    throw fail([401, 403].includes(code) ? 'auth' : code === 402 ? 'quota' : code === 429 ? 'rate' : 'provider');
  }
  if (!response.body) throw fail('schema');
  const maxBytes = isBalance ? 64_000 : 4_000_000;
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw fail('schema');
      chunks.push(chunk);
    }
  } catch (error) { throw fail(error?.code === 'schema' ? 'schema' : 'unknown'); }
  let json;
  try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail('schema'); }
  const code = json?.code;
  if (!Number.isInteger(code)) throw fail('schema');
  if (code !== 2000) throw fail([401, 403, 3103, 3105].includes(code) ? 'auth' : [3201, 3202].includes(code) ? 'quota' : [429, 4004].includes(code) ? 'rate' : 'provider');
  if (archive) {
    if (!json.data || typeof json.data !== 'object' || JSON.stringify(json.data).includes(key)) throw fail('schema');
    return json.data;
  }
  return isBalance ? parseBalance(json.data) : summarizeRedfoxProbe(kind, json.data, payload.workUuid);
}

function validReceipt(receipt, isList) {
  if (receipt === null) return true;
  if (!receipt || typeof receipt !== 'object') return false;
  if (receipt.state === 'running') return true;
  if (receipt.state === 'error') return faults.has(receipt.fault);
  if (receipt.state !== 'ok') return false;
  return !isList || (Number.isSafeInteger(receipt.count) && receipt.count >= 0 && receipt.count <= 100 && Number.isSafeInteger(receipt.withBody) && receipt.withBody >= 0 && receipt.withBody <= receipt.count && (receipt.sampleId === null || workId(receipt.sampleId)) && ['absent', 'number', 'boolean'].includes(receipt.pageFlag) && typeof receipt.totalFlag === 'boolean');
}

function formFields(action, token) {
  return `<input type="hidden" name="action" value="${action}"><input type="hidden" name="nonce" value="${token}">`;
}
function renderBalance(config, token, canWrite, { snapshot, fault, checking }) {
  const reasons = {
    auth: statuses.auth,
    vault: statuses.vault,
    rate: statuses.rate,
    schema: '红狐没有返回完整的余额字段，无法显示本次结果。',
    quota: '红狐未能读取该密钥对应的积分账户。请在红狐控制台核对账户状态。',
    provider: statuses.provider,
    unknown: '暂时无法从红狐读取余额。请检查网络连接后手动重试。',
  };
  const metric = (label, value) => `<div><dt>${label}</dt><dd>${pointsFormat.format(value)} <small>积分</small></dd></div>`;
  return `<section class="panel redfox-card" aria-labelledby="redfox-balance-title">
    <div class="section-head"><h2 id="redfox-balance-title">2. 积分余额</h2><span class="badge">红狐标注免费</span></div>
    <p id="redfox-balance-help">查询当前密钥对应的可用积分。仅在点击时请求，不会自动查询或保存余额到磁盘。</p>
    ${snapshot ? `<dl class="redfox-balance-grid" aria-label="积分余额明细">
      ${metric('可用总积分', snapshot.total)}${metric('免费积分', snapshot.free)}${metric('付费积分', snapshot.paid)}
    </dl>` : ''}
    ${fault && !checking ? `<p class="redfox-warning" role="alert">${reasons[fault]}</p>` : ''}
    <p id="redfox-balance-status" class="redfox-balance-result" role="status">${checking ? '正在向红狐查询余额…' : snapshot ? `${fault ? '本次未更新，显示上次查询结果。' : '余额查询成功。'} 查询时间：<time datetime="${snapshot.at.toISOString()}">${timeFormat.format(snapshot.at)}</time>` : !config ? '请先保存密钥。' : fault ? '尚无可用的余额结果。' : '尚未查询余额。'}</p>
    ${config && supportsRedfoxVault ? `<form action="${route}" method="post">${formFields('balance', token)}<button type="submit" aria-describedby="redfox-balance-help" ${canWrite ? '' : 'disabled'}>${checking ? '正在查询…' : snapshot ? '刷新余额' : '查询余额'}</button></form>` : ''}
  </section>`;
}

function render(config, token, message, busy, balance) {
  const canWrite = supportsRedfoxVault && !busy;
  const list = config?.list, detail = config?.detail;
  function label(receipt) {
    if (!receipt) return '';
    const message = receipt.state === 'running' ? (busy ? '正在试查，请不要重复提交。' : statuses.unknown) : receipt.state === 'error' ? statuses[receipt.fault] : '';
    return message ? `<p class="redfox-warning" role="status">${message}</p>` : '';
  }
  const testList = config && canWrite && (list?.state !== 'ok' || list.count === 0);
  const testDetail = canWrite && list?.state === 'ok' && list.sampleId && detail?.state !== 'ok';
  const probeOk = list?.state === 'ok' && list.count > 0 && (!list.sampleId || detail?.state === 'ok');
  const notice = ['vault', 'invalid', 'stale', 'failed', 'limit'].includes(message) || (message === 'saved' && config) || (message === 'cleared' && !config) ? statuses[message] : '';
  const noticeRole = ['saved', 'cleared'].includes(message) ? 'status' : 'alert';
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>红狐设置 · 微信公众号工作台</title><link rel="stylesheet" href="/workbench.css"></head>
<body>
<header class="mast"><a class="redfox-back" href="/dashboard">微信公众号工作台</a><span class="local">本地设置</span></header>
<main class="redfox-page">
  <header class="heading"><div><h1>红狐设置</h1><p>管理本机密钥、查询积分余额和验证历史文章接口。</p></div></header>
  ${notice ? `<p class="redfox-notice" role="${noticeRole}">${notice}</p>` : ''}
  <section class="panel redfox-card" aria-labelledby="redfox-key-title">
    <div class="section-head"><h2 id="redfox-key-title">1. 保存密钥</h2><span class="badge">${config ? (probeOk ? '已保存 · 试查通过' : '已保存 · 待验证') : '未设置'}</span></div>
    <p id="redfox-key-help">只在这台电脑上为当前 Windows 用户加密保存，不回显密钥。保存不会向红狐发请求，也不扣积分。</p>
    ${supportsRedfoxVault ? `<form action="${route}" method="post" autocomplete="off">
      ${formFields('save', token)}
      <label for="redfox-key">${config ? '替换 Redfox API Key' : 'Redfox API Key'}<input id="redfox-key" name="key" type="password" required maxlength="512" autocomplete="off" spellcheck="false" aria-describedby="redfox-key-help" ${canWrite ? '' : 'disabled'}></label>
      <button class="primary" type="submit" ${canWrite ? '' : 'disabled'}>${config ? '保存新密钥' : '保存密钥'}</button>
    </form>` : '<p role="alert" class="redfox-warning">密钥加密存储目前仅支持 Windows；不会降级为明文保存。</p>'}
    ${config && canWrite ? `<details><summary>移除本机密钥</summary><p>仅删除此工作台的密钥和试查记录，不影响红狐账户或工作台已有草稿。</p><form action="${route}" method="post">${formFields('clear', token)}<button type="submit" class="danger">确认移除本机密钥</button></form></details>` : ''}
  </section>
  ${renderBalance(config, token, canWrite, balance)}
  <section class="panel redfox-card" aria-labelledby="redfox-probe-title">
    <h2 id="redfox-probe-title">3. 验证文章接口</h2>
    <p>试查使用红狐文档里的示例账号 ${sampleAccount}，不设为你的对标账号，也不导入测试文章。每次确认最多向红狐发 1 次查询，可能扣积分；实际按红狐账户计价。没有自动重试。</p>
    ${!config ? '<p class="redfox-notice" role="status">先保存密钥，再决定是否试查。</p>' : ''}
    <div class="redfox-check"><h3>文章目录</h3>
      ${list?.state === 'ok' ? (list.count ? `<p role="status">目录试查通过：返回 ${list.count} 条有效文章记录，其中 ${list.withBody} 条随目录返回正文。</p><details><summary>接口字段验证记录</summary><p>已确认作品 ID、标题、发布时间和原文链接。分页标记：${list.pageFlag === 'absent' ? '未返回' : list.pageFlag === 'boolean' ? '布尔值' : '数字'}；总数：${list.totalFlag ? '数字' : '未返回'}。</p></details>` : '<p role="status">红狐返回了空目录。登录鉴权已通过，但尚无代表文章可验证。</p>') : label(list)}
      ${testList ? `<form action="${route}" method="post">${formFields('list', token)}<button type="submit">${list ? '确认再次试查一页目录' : '确认试查一页目录'}</button></form>` : ''}
    </div>
    <div class="redfox-check"><h3>正文样本</h3>
      ${list?.state !== 'ok' || !list.count ? '<p>目录试查返回有效记录后再验证正文。</p>' : !list.sampleId ? '<p role="status">这页文章已包含正文，不需要为样本额外查询。</p>' : detail?.state === 'ok' ? '<p role="status">正文试查通过：已确认详情接口返回对应作品的正文文本。</p>' : '<p>从这页目录中选一条缺正文的记录，单独验证一次详情接口。</p>'}
      ${label(detail)}
      ${testDetail ? `<form action="${route}" method="post">${formFields('detail', token)}<button type="submit">${detail ? '确认再次试查一篇正文' : '确认试查一篇正文'}</button></form>` : ''}
    </div>
  </section>
  <footer>余额查询不占文章请求额度。文章试查和归档共用 <a class="text-link" href="/cost-control">费用控制</a> 的每日请求上限。</footer>
</main></body></html>`;
}

async function formBody(request) {
  if (request.headers['content-type'] !== 'application/x-www-form-urlencoded' || request.headers['sec-fetch-site'] !== 'same-origin') throw fail('invalid');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) throw fail('invalid');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function createRedfoxSettings(context, spending) {
  const controller = new AbortController();
  const signal = AbortSignal.any([context.signal, controller.signal]);
  const storage = join(context.dataDir, 'redfox-setup.json');
  const tokens = new Map();
  // A read-only view of the last query, not part of the persisted credentials or probe receipts.
  const balance = { snapshot: null, fault: null, checking: false };
  let busy = false;
  async function readConfig() {
    let data;
    try { data = JSON.parse(await readFile(storage, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw fail('vault');
    }
    if (!data || data.version !== 1 || !isSealedKey(data.sealed) || !workId(data.rev) || !validReceipt(data.list, true) || !validReceipt(data.detail, false)) throw fail('vault');
    return data;
  }
  async function commit(config) {
    const stored = { ...config, rev: randomUUID() };
    const path = `${storage}.${stored.rev}.tmp`;
    try {
      await writeFile(path, JSON.stringify(stored), { flag: 'wx', flush: true, mode: 0o600 });
      await rename(path, storage);
    } catch { await unlink(path).catch(() => {}); throw fail('failed'); }
    return stored;
  }
  function resetBalance() {
    balance.snapshot = null;
    balance.fault = null;
    balance.checking = false;
  }
  const unlock = config => openRedfoxKey(config.sealed, signal).catch(() => { throw fail('vault'); });
  async function execute(config, command, fields) {
    if (!supportsRedfoxVault || signal.aborted) throw fail('vault');
    if (command === 'save') {
      const key = fields.get('key')?.trim();
      fields.delete('key');
      if (!isRedfoxKey(key)) throw fail('invalid');
      const sealed = await sealRedfoxKey(key, signal).catch(() => { throw fail('vault'); });
      await commit({ version: 1, sealed, list: null, detail: null });
      resetBalance();
      return 'saved';
    }
    if (!config) throw fail('invalid');
    if (command === 'clear') {
      await unlink(storage);
      resetBalance();
      return 'cleared';
    }
    if (command === 'balance') {
      balance.checking = true;
      balance.fault = null;
      try {
        const points = await readRedfox('balance', await unlock(config), undefined, signal);
        balance.snapshot = { ...points, at: new Date() };
      } catch (error) {
        balance.fault = faults.has(error?.code) ? error.code : 'unknown';
      } finally { balance.checking = false; }
      return '';
    }
    if (command !== 'list' && command !== 'detail') throw fail('invalid');
    if (command === 'list' && config.list?.state === 'ok' && config.list.count > 0) throw fail('stale');
    if (command === 'detail' && (config.list?.state !== 'ok' || !config.list.sampleId || config.detail?.state === 'ok')) throw fail('stale');
    const key = await unlock(config);
    const payload = command === 'list' ? { account: sampleAccount, offset: 0, sortType: '_2' } : { workUuid: config.list.sampleId };
    // Persist the attempt before making a billable call. An interrupted process is not a retry signal.
    const previous = config[command];
    config = await commit({ ...config, [command]: { state: 'running' } });
    let budgetId;
    try { budgetId = await spending.reserveProbe(command); }
    catch (error) {
      await commit({ ...config, [command]: previous });
      if (error.status === 409) return 'limit';
      throw error;
    }
    let receipt, fault;
    try { receipt = await readRedfox(command, key, payload, signal); }
    catch (error) { fault = error; receipt = { state: 'error', fault: faults.has(error?.code) ? error.code : 'unknown' }; }
    await commit({ ...config, [command]: receipt });
    await spending.finishProbe(budgetId, fault);
    return '';
  }
  function view(response, config, message) {
    const token = randomUUID();
    if (tokens.size >= 64) tokens.delete(tokens.keys().next().value);
    tokens.set(token, { rev: config?.rev, expires: Date.now() + 20 * 60_000 });
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(render(config, token, message, busy, config ? balance : {}));
  }
  const reply = (response, result) => {
    response.writeHead(303, { Location: route + (result ? `?result=${result}` : '') });
    response.end();
  };
  return {
    async archiveStatus() {
      try {
        const config = await readConfig();
        if (!supportsRedfoxVault) return { state: 'unavailable' };
        return config ? { state: 'ready', rev: config.rev } : { state: 'missing' };
      } catch { return { state: 'unavailable' }; }
    },
    async withArchive(rev, operation) {
      if (busy) throw fail('busy');
      if (!supportsRedfoxVault || signal.aborted) throw fail('vault');
      busy = true;
      try {
        const config = await readConfig();
        if (!config || config.rev !== rev) throw fail('stale');
        const key = await unlock(config);
        return await operation((kind, payload, deadline) => {
          if (!['list', 'detail'].includes(kind)) throw fail('schema');
          return readRedfox(kind, key, payload, AbortSignal.any([signal, deadline]), true);
        });
      } finally { busy = false; }
    },
    async handle(url, request, response) {
      if (url.pathname !== route) return false;
      response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
      response.setHeader('Referrer-Policy', 'same-origin');
      if (request.method === 'GET') {
        try { view(response, await readConfig(), url.searchParams.get('result') ?? ''); }
        catch { view(response, null, 'vault'); }
        return true;
      }
      if (request.method !== 'POST') { response.writeHead(405, { Allow: 'GET, POST' }); response.end(); return true; }
      if (busy || signal.aborted) { reply(response, 'stale'); return true; }
      busy = true;
      try {
        const origin = new URL(`http://${request.headers.host}`).origin;
        if (request.headers.origin !== origin) throw fail('invalid');
        const fields = await formBody(request);
        const token = fields.get('nonce');
        const proof = tokens.get(token);
        tokens.delete(token);
        if (!proof || proof.expires < Date.now()) throw fail('stale');
        let config;
        try { config = await readConfig(); } catch (error) {
          if (fields.get('action') !== 'save') throw error;
          config = null;
        }
        if (config?.rev !== proof.rev) throw fail('stale');
        reply(response, await execute(config, fields.get('action'), fields));
      } catch (error) { reply(response, ['vault', 'invalid', 'stale'].includes(error?.code) ? error.code : 'failed'); }
      finally { busy = false; }
      return true;
    },
    dispose() { controller.abort(); tokens.clear(); },
  };
}
