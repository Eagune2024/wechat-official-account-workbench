import { readFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRedfoxSettings } from './redfox-settings.mjs';
import { createBenchmarkLibrary } from './benchmark-library.mjs';
import { createProfile, reject as fail } from './workspace-store.mjs';
import { createEditorial, maxImageBytes } from './editorial.mjs';

async function readBody(req, limit, overflow) {
  if (Number(req.headers['content-length']) > limit) throw fail(413, overflow);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413, overflow);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function jsonBody(req) {
  if (req.headers['content-type'] !== 'application/json' || req.headers['sec-fetch-site'] === 'cross-site') throw fail(415, '请求格式不支持。');
  const bytes = await readBody(req, 400_000, '内容超出保存上限。');
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw fail(400, '请求内容无效。'); }
}
const previewCsp = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const toInt = text => /^\d{1,15}$/.test(text || '') ? Number(text) : NaN;
const readImageName = enc => { try { return decodeURIComponent(typeof enc === 'string' ? enc.slice(0, 1800) : ''); } catch { return ''; } };

function requireSameOrigin(req) {
  const expected = new URL(`http://${req.headers.host}`).origin;
  if (req.headers.origin !== expected || req.headers['sec-fetch-site'] !== 'same-origin') throw fail(403, '请在工作台内操作。');
}

export async function start(context) {
  const files = new Map(await Promise.all([
    ['/dashboard', 'index.html', 'text/html'], ['/workbench.css', 'workbench.css', 'text/css'], ['/workbench.js', 'workbench.js', 'text/javascript'], ['/favicon.ico', '../..' + '/icon.png', 'image/png'],
    ['/my-account', 'workspace.html', 'text/html'], ['/benchmarks', 'workspace.html', 'text/html'], ['/cost-control', 'workspace.html', 'text/html'],
    ['/workspace.js', 'workspace.js', 'text/javascript'], ['/workspace.css', 'workspace.css', 'text/css'], ['/writing-context.mjs', 'writing-context.mjs', 'text/javascript'],
    ['/publish-prep', 'publish-prep.html', 'text/html'], ['/publish-prep.css', 'publish-prep.css', 'text/css'], ['/publish-prep.mjs', 'publish-prep.mjs', 'text/javascript'],
  ].map(async ([route, name, mime]) => [route, [await readFile(join(context.pluginRoot, 'miniapp/client', name)), mime]])));
  await mkdir(context.dataDir, { recursive: true });
  const editorial = await createEditorial(context);
  const profile = createProfile(context);
  const library = createBenchmarkLibrary(context);
  const redfox = createRedfoxSettings(context, library);
  const localRoutes = new Map([
    ['/api/profile', { get: () => profile.get(), post: data => profile.save(data) }],
    ['/api/benchmarks', { get: () => library.view(redfox), post: data => library.local(data) }],
    ['/api/benchmark', { get: url => library.detail(url.searchParams.get('id')) }],
    ['/api/costs', { get: () => library.costs(), post: data => library.saveCosts(data) }],
    ['/api/archive/preview', { post: data => library.plan(data, redfox) }],
    ['/api/archive/confirm', { post: data => library.run(data, redfox) }],
    ['/api/articles', { get: editorial.list, post: editorial.draftMutation }],
    ['/api/prep', { get: url => editorial.preparation(url.searchParams.get('id')), post: editorial.localMutation }],
    ['/api/prep/version', { get: url => editorial.versionDetail(url.searchParams.get('id'), toInt(url.searchParams.get('v'))) }],
    ['/api/prep/copy', { get: url => editorial.copy(url.searchParams.get('id'), url.searchParams.get('v')) }],
    ['/api/prep/similarity', { get: url => editorial.similarity(url.searchParams.get('id'), url.searchParams.get('v')) }],
    ['/api/writing-context', { post: async data => {
      const [account, references] = await Promise.all([profile.get(), library.references(data?.ids)]);
      return { profile: account.configured ? account.fields : null, references };
    } }],
  ]);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
    try {
      const url = new URL(req.url, 'http://miniapp.local');
      if (url.pathname === '/redfox-settings' && await redfox.handle(url, req, res)) return;
      const path = url.pathname;
      const asset = files.get(path);
      if (req.method === 'GET' && asset) { res.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8` }); res.end(asset[0]); return; }
      const localRoute = localRoutes.get(path);
      if (localRoute) {
        if (req.method === 'GET' && localRoute.get) { send(200, await localRoute.get(url)); return; }
        if (req.method === 'POST' && localRoute.post) {
          requireSameOrigin(req);
          send(200, await localRoute.post(await jsonBody(req)));
          return;
        }
        send(405, { error: '不支持此操作。' }); return;
      }
      if (path === '/api/prep/media') {
        if (req.method === 'GET') {
          const { bytes, type } = await editorial.asset(url.searchParams.get('asset'));
          res.writeHead(200, { 'Content-Type': type }); res.end(bytes); return;
        }
        if (req.method !== 'POST') { send(405, { error: '不支持此操作。' }); return; }
        requireSameOrigin(req);
        const type = req.headers['content-type'];
        if (!['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'].includes(type)) throw fail(415, '素材仅支持 JPEG、PNG 和 WebP。');
        const bytes = await readBody(req, maxImageBytes, '单张图片不能超过 3 MB。');
        send(200, await editorial.upload({ id: url.searchParams.get('id'), slot: url.searchParams.get('slot'), rev: toInt(url.searchParams.get('rev')), name: readImageName(req.headers['x-image-name']), type, bytes }));
        return;
      }
      if (['/prep-preview', '/prep-download'].includes(path) && req.method === 'GET') {
        const { name, html } = await editorial.document(url.searchParams.get('id'), url.searchParams.get('v'));
        res.setHeader('Content-Security-Policy', previewCsp);
        if (path === '/prep-download') res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return;
      }
      send(404, { error: '页面不存在。' });
    } catch (e) {
      if (!e.status) context.logger.error('editorial.request_failed');
      if (!res.destroyed && !res.headersSent) send(e.status ?? 500, { error: e.status ? e.message : '工作台暂时无法处理请求，请稍后再试。' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(context.listen.port, context.listen.host, () => { server.off('error', reject); resolve(); });
  });
  let disposal;
  function dispose() {
    context.signal.removeEventListener('abort', abort);
    if (!disposal) {
      redfox.dispose();
      library.dispose();
      disposal = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
    }
    return disposal;
  }
  const abort = () => { void dispose(); };
  context.signal.addEventListener('abort', abort, { once: true });
  if (context.signal.aborted) await dispose();
  return { dispose };
}
