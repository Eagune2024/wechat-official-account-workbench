import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { between, isRecord, reject, uuid } from './workspace-store.mjs';
import { articleLayout, imagePlan, plainArticle, renderArticle, similarArticles } from './publish-content.mjs';

export const maxImageBytes = 3 * 1024 * 1024;
const maxLocalMedia = 140 * 1024 * 1024;
const maxEditorialFile = 160_000_000;
const maxSlots = 16;
const stages = ['idea', 'draft', 'review', 'published'];
const sources = ['legacy', 'manual', 'ai', 'summary', 'media', 'restore'];
const mimes = ['image/png', 'image/jpeg', 'image/webp'];
const slotId = value => typeof value === 'string' && /^(?:cover(?:-square)?|ill-[a-z0-9]{1,64})$/.test(value);
const short = (value, max) => typeof value === 'string' && value.length <= max;
const validTitles = x => short(x.title, 120) && Boolean(x.title.trim()) && short(x.brief, 1200) && short(x.body, 30000);
const stamp = () => new Date().toISOString();
const validTime = x => typeof x === 'string' && x.length <= 60 && Number.isFinite(Date.parse(x));
const validDate = d => typeof d === 'string' && (!d || (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d));
const validChecks = checks => Array.isArray(checks) && checks.length === 4 && checks.every(c => typeof c === 'boolean');
const mediaName = name => typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f/\\]/g, '').trim().slice(0, 100) || '本机图片' : '本机图片';
const dimensionsOK = (w, h) => between(w, 1, 12000) && between(h, 1, 12000) && w * h <= 60_000_000;
const validMedia = media => isRecord(media) && Object.keys(media).length <= maxSlots && Object.entries(media).every(([key, a]) => (
  slotId(key) && isRecord(a) && uuid(a.id) && mimes.includes(a.type) && short(a.name, 100) && between(a.bytes, 1, maxImageBytes) && dimensionsOK(a.width, a.height)
));
const versionValid = x => isRecord(x) && between(x.n, 1, Number.MAX_SAFE_INTEGER - 1) && validTime(x.at) && sources.includes(x.source);
const recordOf = x => ({ n: x.n, at: x.at, source: x.source, title: x.title, brief: x.brief, body: x.body, summary: x.summary, media: x.media });
const dataOf = x => ({ title: x.title, brief: x.brief, body: x.body, summary: x.summary, media: x.media });
const infoOf = x => ({ n: x.n, at: x.at, source: x.source });
function publicArticle(a) {
  const { id, rev, updated, title, brief, body, stage, date, checks, n } = a;
  return { id, rev, updated, title, brief, body, stage, date, checks, version: n };
}
function articleInput(x) {
  if (!isRecord(x) || !validTitles(x) || !stages.includes(x.stage) || !validDate(x.date) || !validChecks(x.checks)) throw reject(400, '请检查标题、内容长度和排期日期。');
  return { title: x.title.trim(), brief: x.brief, body: x.body, stage: x.stage, date: x.date, checks: x.checks.slice() };
}
function oldDraft(x, schema) {
  if (!isRecord(x) || !uuid(x.id) || !between(x.rev, 0, Number.MAX_SAFE_INTEGER - 1) || !validTime(x.updated)) throw new Error('invalid_editorial_item');
  const base = { ...articleInput(x), id: x.id, rev: x.rev, updated: x.updated };
  if (schema === 1) return { ...base, summary: '', media: {}, n: 1, at: x.updated, source: 'legacy', history: [] };
  if (!versionValid(x) || !short(x.summary, 300) || !validMedia(x.media) || !Array.isArray(x.history) || x.history.length + 1 !== x.n) throw new Error('invalid_editorial_history');
  for (const [i, v] of x.history.entries()) {
    if (!versionValid(v) || v.n !== i + 1 || !validTitles(v) || !short(v.summary, 300) || !validMedia(v.media)) throw new Error('invalid_editorial_version');
  }
  return { ...base, ...infoOf(x), summary: x.summary, media: x.media, history: x.history.map(recordOf) };
}
function nextVersion(item, patch, source, checkReset = []) {
  const checks = (patch.checks || item.checks).map((v, i) => checkReset.includes(i) ? false : v);
  const now = stamp();
  return {
    ...item, ...patch, checks, updated: now, rev: item.rev + 1, n: item.n + 1, at: now, source,
    history: [...item.history, recordOf(item)],
  };
}
function assertRevision(article, rev) {
  if (!between(rev, 0, Number.MAX_SAFE_INTEGER - 2)) throw reject(400, '操作版本无效，请重开页面。');
  if ((article?.rev ?? 0) !== rev) throw reject(409, '这篇文章已在另一处更新。请保留未保存的输入，刷新后再操作。');
}
function checkId(id) { if (!uuid(id)) throw reject(400, '请从工作台选择一篇有效的文章。'); }
function articleAt(list, id) {
  checkId(id);
  const index = list.findIndex(x => x.id === id);
  if (index < 0) throw reject(404, '这篇文章已不在本机内容库。');
  return index;
}
function versionOf(article, n) {
  if (!between(n, 1, article.n)) throw reject(404, '找不到这个历史版本。');
  return n === article.n ? article : article.history[n - 1];
}

// Content-type and dimensions are read from the image itself, never from the file name or a caller-supplied path.
function jpegDimensions(buf) {
  let cursor = 2;
  while (cursor + 4 <= buf.length) {
    if (buf[cursor++] !== 255) return null;
    while (buf[cursor] === 255) cursor++;
    const marker = buf[cursor++];
    if (marker === 0xd9 || marker === 0xda || cursor + 2 > buf.length) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const size = buf.readUInt16BE(cursor);
    if (size < 2 || cursor + size > buf.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (size < 8) return null;
      return [buf.readUInt16BE(cursor + 5), buf.readUInt16BE(cursor + 3)];
    }
    cursor += size;
  }
  return null;
}
function webpDimensions(buf) {
  if (buf.readUInt32LE(4) + 8 !== buf.length) return null;
  const kind = buf.toString('ascii', 12, 16), length = buf.readUInt32LE(16);
  if (20 + length + (length % 2) > buf.length) return null;
  if (kind === 'VP8X' && length >= 10 && !(buf[20] & 0x02)) return [buf.readUIntLE(24, 3) + 1, buf.readUIntLE(27, 3) + 1];
  if (kind === 'VP8L' && length >= 5 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (kind === 'VP8 ' && length >= 10 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff];
  }
  return null;
}
export function inspectImage(bytes, providedType) {
  if (!Buffer.isBuffer(bytes) || !between(bytes.length, 20, maxImageBytes)) throw reject(400, '请选择 3 MB 以内的 JPEG、PNG 或 WebP 图片。');
  let dimensions, type;
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) {
    type = 'image/png'; dimensions = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  } else if (bytes[0] === 255 && bytes[1] === 216 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217) {
    type = 'image/jpeg'; dimensions = jpegDimensions(bytes);
  } else if (bytes.length >= 26 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    type = 'image/webp'; dimensions = webpDimensions(bytes);
  }
  if (!dimensions || !dimensionsOK(...dimensions) || (providedType && providedType !== 'application/octet-stream' && providedType !== type)) {
    throw reject(400, '未识别到可用图片或尺寸超限。请选正常的 JPEG、PNG 或静态 WebP；不能用 SVG 或只改后缀。');
  }
  return { type, width: dimensions[0], height: dimensions[1], bytes: bytes.length };
}

function referencedMedia(list) {
  const assets = new Map();
  for (const article of list) {
    for (const v of [article, ...article.history]) for (const a of Object.values(v.media)) assets.set(a.id, a);
  }
  return assets;
}

export async function createEditorial(context) {
  const store = join(context.dataDir, 'editorial.json');
  const mediaDir = join(context.dataDir, 'editorial-media');
  const mediaPath = id => join(mediaDir, `${id}.asset`);
  let items = [];
  try {
    const data = JSON.parse(await readFile(store, 'utf8'));
    if (!data || ![1, 2].includes(data.version) || !Array.isArray(data.items) || data.items.length > 1000) throw new Error('invalid_editorial_store');
    items = data.items.map(x => oldDraft(x, data.version));
    if (new Set(items.map(x => x.id)).size !== items.length) throw new Error('duplicate_editorial_ids');
  } catch (e) { if (e.code !== 'ENOENT') throw new Error('editorial_store_unreadable'); }
  let queue = Promise.resolve();
  function commit(mutate) {
    const job = queue.then(async () => {
      if (context.signal.aborted) throw reject(503, '工作台正在关闭，请重新打开后检查。');
      const next = items.slice();
      const rollback = [];
      const scratch = `${store}.${randomUUID()}.tmp`;
      let result;
      try {
        result = await mutate(next, rollback);
        const raw = JSON.stringify({ version: 2, items: next });
        if (Buffer.byteLength(raw) > maxEditorialFile) throw reject(409, '本地草稿和版本记录已达到存储上限，未覆盖已有内容。');
        await writeFile(scratch, raw, { flag: 'wx', flush: true, mode: 0o600 });
        await rename(scratch, store);
      } catch (e) {
        await unlink(scratch).catch(() => {});
        for (const path of rollback) await unlink(path).catch(() => {});
        throw e;
      }
      items = next;
      return result;
    });
    queue = job.catch(() => {});
    return job;
  }
  const get = id => items[articleAt(items, id)];
  const previewData = item => ({
    ...publicArticle(item), summary: item.summary, media: item.media, slots: imagePlan(item), layout: articleLayout(item),
    versions: [infoOf(item), ...item.history.slice().reverse().map(infoOf)],
  });
  const sourceOf = data => data.source === 'ai' ? 'ai' : 'manual';
  async function draftMutation(data) {
    if (!isRecord(data) || !['save', 'remove'].includes(data.action)) throw reject(400, '文章操作无效。');
    checkId(data.id);
    const fields = data.action === 'save' ? articleInput(data.article) : null;
    let removed;
    const result = await commit(next => {
      const at = next.findIndex(x => x.id === data.id), old = next[at];
      assertRevision(old, data.rev);
      if (!fields) {
        if (!old) throw reject(404, '这篇文章已不存在。');
        removed = old;
        next.splice(at, 1);
        return { removed: true };
      }
      const now = stamp();
      let item;
      if (!old) {
        if (next.length >= 1000) throw reject(409, '已达到 1000 篇本地文章上限。');
        item = { ...fields, id: data.id, rev: 1, updated: now, n: 1, at: now, source: sourceOf(data), summary: '', media: {}, history: [] };
        next.push(item);
      } else {
        const changed = ['title', 'brief', 'body'].filter(key => old[key] !== fields[key]);
        if (!changed.length) item = { ...old, ...fields, rev: old.rev + 1, updated: now };
        else {
          const reset = changed.includes('body') ? [1, 2, 3] : [3];
          if (changed.includes('title')) reset.push(0);
          item = nextVersion(old, fields, sourceOf(data), reset);
        }
        next[at] = item;
      }
      return { item: publicArticle(item) };
    });
    if (removed) {
      const stillUsed = referencedMedia(items);
      for (const id of referencedMedia([removed]).keys()) if (!stillUsed.has(id)) await unlink(mediaPath(id)).catch(() => {});
    }
    return result;
  }
  async function localMutation(data) {
    if (!isRecord(data) || !['summary', 'checks', 'detach', 'move', 'restore'].includes(data.action)) throw reject(400, '发布准备操作无效。');
    const { action, id, rev } = data;
    return commit(next => {
      const at = articleAt(next, id), old = next[at];
      assertRevision(old, rev);
      let item = old;
      if (action === 'summary') {
        if (!short(data.summary, 300)) throw reject(400, '摘要最多 300 字。');
        if (old.summary !== data.summary.trim()) item = nextVersion(old, { summary: data.summary.trim() }, 'summary', [0, 3]);
      } else if (action === 'checks') {
        if (!validChecks(data.checks)) throw reject(400, '核对项格式无效。');
        item = { ...old, checks: data.checks.slice(), rev: old.rev + 1, updated: stamp() };
      } else if (action === 'restore') {
        const v = versionOf(old, data.version);
        if (v.n === old.n) throw reject(409, '这已经是当前版本。');
        item = nextVersion(old, dataOf(v), 'restore', [0, 1, 2, 3]);
      } else {
        if (!slotId(data.slot) || !Object.hasOwn(old.media, data.slot)) throw reject(404, '这个图位没有已保存的素材。');
        const media = { ...old.media };
        if (action === 'move') {
          if (!slotId(data.target) || !imagePlan(old).some(s => s.id === data.target) || Object.hasOwn(media, data.target)) throw reject(409, '请选择当前方案中的空图位。');
          media[data.target] = media[data.slot];
        }
        delete media[data.slot];
        item = nextVersion(old, { media }, 'media', [2, 3]);
      }
      next[at] = item;
      return previewData(item);
    });
  }
  async function upload({ id, rev, slot, name, type, bytes }) {
    const detected = inspectImage(bytes, type);
    if (!slotId(slot)) throw reject(400, '图位无效。');
    return commit(async (next, rollback) => {
      const at = articleAt(next, id), old = next[at];
      assertRevision(old, rev);
      if (!imagePlan(old).some(x => x.id === slot)) throw reject(409, '这处图位已变化。请刷新并选择当前图位。');
      if (!Object.hasOwn(old.media, slot) && Object.keys(old.media).length >= maxSlots) throw reject(409, '这篇稿件附有太多素材，请先移除或重新安放未归位的图。');
      const used = [...referencedMedia(next).values()].reduce((size, x) => size + x.bytes, 0);
      if (used + bytes.length > maxLocalMedia) throw reject(409, '本机已留存的文章素材达到 140 MB 上限，本次没有替换原图。');
      const asset = { id: randomUUID(), name: mediaName(name), ...detected };
      await mkdir(mediaDir, { recursive: true });
      const path = mediaPath(asset.id);
      try { await writeFile(path, bytes, { flag: 'wx', flush: true, mode: 0o600 }); }
      catch (e) { if (e.code !== 'EEXIST') await unlink(path).catch(() => {}); throw e; }
      rollback.push(path);
      const item = nextVersion(old, { media: { ...old.media, [slot]: asset } }, 'media', [2, 3]);
      next[at] = item;
      return previewData(item);
    });
  }
  function versionDetail(id, n) {
    const current = get(id), old = versionOf(current, n);
    return { selected: recordOf(old), current: recordOf(current), rev: current.rev };
  }
  async function readAsset(meta) {
    try {
      const bytes = await readFile(mediaPath(meta.id));
      if (bytes.length !== meta.bytes) throw new Error('media_size_mismatch');
      return { bytes, type: meta.type };
    } catch { throw reject(409, '有本机图件文件缺失。请移除这条素材记录或重新添加图片。'); }
  }
  async function asset(id) {
    if (!uuid(id)) throw reject(404, '图片不存在。');
    const meta = referencedMedia(items).get(id);
    if (!meta) throw reject(404, '图片不存在。');
    return readAsset(meta);
  }
  function viewRevision(id, expectedVersion) {
    const item = get(id);
    if (expectedVersion != null && expectedVersion !== String(item.n)) throw reject(409, '稿件已有新版本，请刷新发布准备后再操作。');
    return item;
  }
  async function document(id, expectedVersion) {
    const item = viewRevision(id, expectedVersion), sources = {};
    for (const s of imagePlan(item)) {
      const meta = item.media[s.id];
      if (!meta || s.kind === 'square') continue;
      const { bytes, type } = await readAsset(meta);
      sources[s.id] = `data:${type};base64,${bytes.toString('base64')}`;
    }
    const name = item.title.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ').trim().slice(0, 56) || '公众号文章';
    return { name: `${name} v${item.n}.html`, html: renderArticle(item, sources) };
  }
  return {
    list: url => ({ items: url?.searchParams.get('view') === 'index' ? items.map(x => ({ id: x.id, title: x.title, stage: x.stage, date: x.date, updated: x.updated, version: x.n })) : items.map(publicArticle) }), draftMutation,
    preparation: id => previewData(get(id)), localMutation, upload, asset, document, versionDetail,
    copy: (id, version) => { const x = viewRevision(id, version); return { title: x.title, summary: x.summary, text: plainArticle(x) }; },
    similarity: (id, version) => {
      const current = viewRevision(id, version), rest = items.filter(x => x.id !== id && x.body.trim());
      const byUpdated = (a, b) => b.updated.localeCompare(a.updated);
      const recentPublished = rest.filter(x => x.stage === 'published').sort(byUpdated).slice(0, 8);
      const recentDrafts = rest.filter(x => x.stage !== 'published').sort(byUpdated).slice(0, 12);
      return similarArticles(current, [...recentPublished, ...recentDrafts]);
    },
  };
}
