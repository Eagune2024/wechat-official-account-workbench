// Run from the package with: node --experimental-test-module-mocks --test tests/editorial.test.mjs
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile as actualRead } from 'node:fs/promises';
import { createServer as actualServer, request as http } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(pluginRoot, '__virtual_editorial_store__');
const files = new Map(), errors = [];
let server, external = 0, rejectRename = false;
const pathOf = name => join(dataDir, name);
const missing = () => Object.assign(new Error('fixture not found'), { code: 'ENOENT' });
mock.module('node:fs/promises', { namedExports: {
  async readFile(path, encoding) {
    if (!path.startsWith(dataDir)) return actualRead(path, encoding);
    if (!files.has(path)) throw missing();
    const data = Buffer.from(files.get(path));
    return encoding ? data.toString(encoding) : data;
  },
  async mkdir(path) { assert.ok(path.startsWith(dataDir)); },
  async writeFile(path, data, flags) {
    assert.ok(path.startsWith(dataDir)); assert.equal(flags.flag, 'wx'); assert.equal(flags.flush, true);
    if (files.has(path)) throw Object.assign(new Error('already present'), { code: 'EEXIST' });
    files.set(path, Buffer.from(data));
  },
  async rename(src, dest) {
    assert.ok(src.startsWith(dataDir) && dest.startsWith(dataDir) && files.has(src));
    if (rejectRename && dest === pathOf('editorial.json')) throw Object.assign(new Error('fixture failed rename'), { code: 'EIO' });
    files.set(dest, files.get(src)); files.delete(src);
  },
  async unlink(path) { assert.ok(path.startsWith(dataDir)); if (!files.delete(path)) throw missing(); },
} });
mock.module('node:http', { namedExports: { createServer(...args) { return (server = actualServer(...args)); } } });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { external++; throw new Error('These tests must not reach external services'); };
const { start } = await import('../miniapp/node/server.mjs');
const { inspectImage } = await import('../miniapp/node/editorial.mjs');

const a = randomUUID(), b = randomUUID(), c = randomUUID();
const overlap = '结合七天记录梳理用户从收到通知到实际动手之间的阻力，再将任务按紧急性和耗时分组。';
const originalBody = `## 步骤一\n\n${overlap}\n\n- 第一件事\n- 第二件事\n\n> 提醒只呈现可检查的事实。\n\n**重点** <script>fixture()</script>`;
const related = `## 步骤一\n\n${overlap}\n\n结论不同但方法相同。`;
const stamp = '2026-12-12T01:00:00.000Z';
const legacy = (id, title, body, stage = 'review') => ({ id, title, body, brief: '本机合成测试素材', stage, date: '2026-12-28', checks: [true, true, true, true], updated: stamp, rev: 8 });
const old = legacy(a, '测试：一周工作记录', originalBody);
const legacyJson = JSON.stringify({ version: 1, items: [old, legacy(b, '相关历史记录', related, 'published'), legacy(c, old.title, '## 步骤一\n\n观察雪山冰川、岩层风蚀和远距离候鸟。')] });
const profile = { version: 1, rev: 1, updated: stamp, fields: { name: '保留的本机账号', positioning: '', audience: '', persona: '', style: '', redLines: '不虚构数据', sop: '' } };
const img = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWJkAAAAASUVORK5CYII=', 'base64');
const launch = () => start({ pluginRoot, dataDir, listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal, logger: { error: x => errors.push(x) } });
function request(path, { body, status = 200, origin = true, type = 'application/json' } = {}) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const headers = body === undefined ? {} : {
      'content-type': type, 'x-image-name': encodeURIComponent('合成验收图.png'),
      origin: origin ? `http://127.0.0.1:${port}` : 'https://not-local.invalid', 'sec-fetch-site': origin ? 'same-origin' : 'cross-site',
    };
    const req = http({ hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', headers }, response => {
      const chunks = [];
      response.on('data', x => chunks.push(x)); response.on('error', reject);
      response.on('end', () => {
        try {
          const bytes = Buffer.concat(chunks), text = bytes.toString('utf8');
          assert.ok([status].flat().includes(response.statusCode), `${path}: ${response.statusCode} ${text.slice(0, 200)}`);
          resolve({ status: response.statusCode, headers: response.headers, bytes, text, json: (response.headers['content-type'] || '').includes('json') ? JSON.parse(text) : null });
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
}
const get = async (p, status) => (await request(p, { status })).json;
const post = async (p, body, status, origin) => (await request(p, { body, status, origin })).json;
const prep = (id = a) => get(`/api/prep?id=${id}`);
const patch = (body, status) => post('/api/prep', { id: a, ...body }, status);
const upload = (slot, rev, bytes = img, status = 200, type = 'image/png') => request(`/api/prep/media?id=${a}&slot=${slot}&rev=${rev}`, { body: bytes, status, type });
const doc = (kind, v, status) => request(`/prep-${kind}?id=${a}&v=${v}`, { status });

test('editorial workspace upgrades old drafts in place; preparation remains offline', async t => {
  files.set(pathOf('editorial.json'), Buffer.from(legacyJson));
  files.set(pathOf('account-profile.json'), Buffer.from(JSON.stringify(profile)));
  let app = await launch();
  try {
    await t.test('existing drafts and local profile remain available without migrating merely on read', async () => {
      for (const r of ['/dashboard', '/publish-prep', '/publish-prep.css', '/publish-prep.mjs', '/my-account', '/benchmarks', '/cost-control']) assert.ok((await request(r)).text.length);
      assert.deepEqual((await get('/api/articles')).items.find(x => x.id === a), { ...old, version: 1 });
      assert.ok((await get('/api/articles?view=index')).items.every(x => !Object.hasOwn(x, 'body')));
      const initial = await prep();
      assert.equal(initial.versions[0].source, 'legacy');
      assert.equal(initial.slots.find(s => s.kind === 'square').id, 'cover-square');
      assert.deepEqual(initial.layout.blocks.map(x => x.kind), ['heading', 'image', 'paragraph', 'unordered', 'quote', 'paragraph']);
      assert.equal(initial.layout.blocks[1].slot, initial.slots.find(s => s.kind === 'illustration').id);
      assert.equal(initial.layout.blocks[2].lines[0], overlap);
      assert.equal(files.get(pathOf('editorial.json')).toString(), legacyJson);
      assert.deepEqual((await get('/api/profile')).fields, profile.fields);
    });
    await t.test('a meaningful shared paragraph yields excerpt hits only against the related local article', async () => {
      const result = await get(`/api/prep/similarity?id=${a}&v=1`);
      assert.equal(result.compared, 2);
      assert.deepEqual(result.matches.map(x => x.id), [b]);
      assert.ok(result.matches[0].overlaps.some(pair => pair.current.includes('从收到通知到实际动手之间的阻力') && pair.other.includes('从收到通知到实际动手之间的阻力')));
      assert.equal(files.get(pathOf('editorial.json')).toString(), legacyJson);
    });
    await t.test('summary, image, export, version rebuild, rollback and concurrent edits', async () => {
      await post('/api/prep', { id: a, rev: 8, action: 'summary', summary: 'outside' }, 403, false);
      await post('/api/articles', { id: a, rev: 8, action: 'save', article: old }, 403, false);
      const first = await patch({ rev: 8, action: 'summary', summary: '第一版摘要：本机验收。' });
      assert.equal(first.version, 2); assert.deepEqual(first.checks, [false, true, true, false]);
      assert.equal(JSON.parse(files.get(pathOf('editorial.json'))).version, 2);
      assert.equal((await prep(b)).body, related);
      await patch({ rev: 8, action: 'summary', summary: '不能覆盖' }, 409);
      const copy = await get(`/api/prep/copy?id=${a}&v=2`);
      assert.ok(copy.text.includes('第一件事') && !copy.text.includes('**重点**') && !copy.text.includes('data:image'));
      assert.equal(copy.summary, '第一版摘要：本机验收。');
      await get(`/api/prep/copy?id=${a}&v=1`, 409);
      assert.deepEqual(inspectImage(img, 'image/png'), { type: 'image/png', width: 1, height: 1, bytes: img.length });
      assert.throws(() => inspectImage(Buffer.alloc(3 * 1024 * 1024 + 1), 'image/png'));
      const slot = first.slots.find(s => s.kind === 'illustration').id;
      await upload(slot, first.rev, Buffer.from('<svg></svg>'), 415, 'image/svg+xml');
      await upload(slot, first.rev, img, 400, 'image/jpeg'); await upload('ill-nonexistent', first.rev, img, 409);
      rejectRename = true;
      try { await upload(slot, first.rev, img, 500); } finally { rejectRename = false; }
      assert.ok(![...files.keys()].some(x => x.endsWith('.asset') || x.endsWith('.tmp')));
      assert.equal((await prep()).rev, first.rev);
      const placed = (await upload(slot, first.rev)).json, asset = placed.media[slot].id;
      assert.equal(placed.version, 3); assert.equal(placed.media[slot].name, '合成验收图.png');
      assert.deepEqual((await request(`/api/prep/media?asset=${asset}`)).bytes, img);
      await request('/api/prep/media?asset=..%5Ceditorial.json', { status: 404 });
      const preview = await doc('preview', 3), download = await doc('download', 3);
      assert.equal(preview.text, download.text); assert.ok(download.headers['content-disposition'].includes("filename*=UTF-8''"));
      assert.ok(preview.headers['content-security-policy'].includes("img-src data:"));
      assert.ok(preview.text.includes('data:image/png;base64,') && preview.text.includes('第一版摘要') && preview.text.includes('第一件事'));
      assert.ok(preview.text.includes('&lt;script&gt;') && !/<\s*script\b/i.test(preview.text));
      assert.ok(preview.text.includes('style="font-size:21px;') && !/<\s*style\b/i.test(preview.text));
      assert.ok(!/\b(?:src|href)=["'](?:https?:|file:|\/)/i.test(preview.text));
      const saved = (await post('/api/articles', { action: 'save', id: a, rev: placed.rev, source: 'ai', article: { ...old, body: originalBody.replace('步骤一', '已换小节'), date: '2026-12-30', stage: 'published' } })).item;
      assert.equal(saved.version, 4);
      const changed = await prep(); assert.equal(changed.versions[0].source, 'ai'); assert.ok(!changed.slots.some(s => s.id === slot) && changed.media[slot]);
      assert.ok(!(await doc('download', 4)).text.includes('data:image/png;base64,')); await doc('download', 3, 409);
      const comparison = await get(`/api/prep/version?id=${a}&v=3`);
      assert.equal(comparison.current.n, 4); assert.equal(comparison.selected.body, originalBody);
      const moved = await patch({ rev: changed.rev, action: 'move', slot, target: 'cover' });
      assert.equal(moved.version, 5); assert.equal(moved.media.cover.id, asset); assert.ok(!Object.hasOwn(moved.media, slot));
      const restored = await patch({ rev: moved.rev, action: 'restore', version: 3 });
      assert.deepEqual([restored.version, restored.stage, restored.date, restored.body], [6, 'published', '2026-12-30', originalBody]);
      assert.equal(restored.media[slot].id, asset); assert.deepEqual(restored.checks, [false, false, false, false]);
      assert.equal((await get(`/api/prep/version?id=${a}&v=5`)).selected.media.cover.id, asset);
      const after = await patch({ rev: restored.rev, action: 'checks', checks: [true, false, true, false] }); assert.equal(after.version, 6);
      const writes = await Promise.all(['并发测试甲', '并发测试乙'].map(summary => request('/api/prep', { body: { id: a, rev: after.rev, action: 'summary', summary }, status: [200, 409] })));
      assert.deepEqual(writes.map(x => x.status).sort(), [200, 409]);
      const persisted = await prep(); await app.dispose(); app = await launch(); assert.deepEqual(await prep(), persisted);
      assert.equal((await get('/api/profile')).configured, true); assert.equal((await get('/api/costs')).usage.pages, 0);
      await post('/api/articles', { action: 'remove', id: a, rev: persisted.rev });
      assert.equal((await get('/api/articles')).items.length, 2); await request(`/api/prep/media?asset=${asset}`, { status: 404 });
      assert.ok(![...files.keys()].some(x => x.endsWith('.asset'))); assert.deepEqual(errors, ['editorial.request_failed']);
    });
    assert.equal(external, 0);
  } finally { await app.dispose(); globalThis.fetch = realFetch; }
});
