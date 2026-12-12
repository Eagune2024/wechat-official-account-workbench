import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value);
export const reject = (status, message) => Object.assign(new Error(message), { status });
export const between = (value, lo, hi) => Number.isSafeInteger(value) && value >= lo && value <= hi;
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function workspaceStore(context, name, initial, check, maxBytes) {
  const path = join(context.dataDir, name);
  let snapshot, opening, tail = Promise.resolve();
  async function read() {
    if (snapshot) return snapshot;
    if (!opening) opening = (async () => {
      let raw;
      try { raw = await readFile(path); } catch (e) {
        if (e.code === 'ENOENT') return (snapshot = initial());
        throw e;
      }
      if (raw.length > maxBytes) throw new Error('oversize');
      const saved = JSON.parse(raw.toString('utf8'));
      if (!check(saved)) throw new Error('invalid');
      return (snapshot = saved);
    })().catch(() => { throw reject(500, '无法读取此处的本机数据，原文件未被覆盖。'); });
    return opening;
  }
  function change(update) {
    const job = tail.then(async () => {
      if (context.signal.aborted) throw reject(503, '工作台正在关闭，请重新打开后检查。');
      const draft = structuredClone(await read());
      const result = update(draft);
      draft.rev++;
      const text = JSON.stringify(draft);
      if (Buffer.byteLength(text) > maxBytes) throw reject(409, '本机存储已达到上限，未覆盖已有数据。');
      const scratch = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(scratch, text, { flag: 'wx', flush: true, mode: 0o600 });
        await rename(scratch, path);
      } catch {
        await unlink(scratch).catch(() => {});
        throw reject(500, '无法写入本机数据，未覆盖已有记录。');
      }
      snapshot = draft;
      return result;
    });
    tail = job.catch(() => {});
    return job;
  }
  return { read, change, idle: () => tail };
}

const profileFields = { name: 80, positioning: 600, audience: 600, persona: 400, style: 700, redLines: 900, sop: 1200 };
function cleanProfile(fields) {
  if (!isRecord(fields)) throw reject(400, '账号档案格式无效。');
  return Object.fromEntries(Object.entries(profileFields).map(([key, limit]) => {
    const value = fields[key];
    if (typeof value !== 'string' || value.length > limit) throw reject(400, '请检查账号档案各项的长度。');
    return [key, value.trim()];
  }));
}
const emptyProfile = () => Object.fromEntries(Object.keys(profileFields).map(key => [key, '']));
export function createProfile(context) {
  const store = workspaceStore(context, 'account-profile.json', () => ({ version: 1, rev: 0, updated: null, fields: emptyProfile() }), data => (
    data?.version === 1 && between(data.rev, 0, Number.MAX_SAFE_INTEGER - 1) && (data.updated === null || typeof data.updated === 'string') &&
    Object.entries(profileFields).every(([key, limit]) => typeof data.fields?.[key] === 'string' && data.fields[key].length <= limit)
  ), 32_000);
  const view = ({ rev, updated, fields }) => ({ rev, updated, fields: cleanProfile(fields), configured: Object.values(cleanProfile(fields)).some(Boolean) });
  return {
    async get() { return view(await store.read()); },
    async save(data) {
      const fields = cleanProfile(data?.fields);
      return store.change(draft => {
        if (draft.rev !== data.rev) throw reject(409, '档案已有新版本。请保留本次输入，重新打开页面后再编辑。');
        draft.fields = fields;
        draft.updated = Object.values(fields).some(Boolean) ? new Date().toISOString() : null;
        return view({ ...draft, rev: draft.rev + 1 });
      });
    },
  };
}
