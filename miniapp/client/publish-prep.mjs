const $ = id => document.getElementById(id);
const qs = new URLSearchParams(location.search);
const id = qs.get('id');
const labels = { idea: '选题', draft: '写作中', review: '待审稿', published: '已发文（手动记录）' };
const reasons = { legacy: '升级前已有稿件', manual: '手动保存', ai: '人工采用 AI 建议', summary: '编辑摘要', media: '调整配图', restore: '恢复旧版本' };
const tabs = ['preview', 'images', 'versions', 'similarity'];
let page = tabs.includes(qs.get('tab')) ? qs.get('tab') : 'preview';
let article, choices = [], busy = false, comparison, viewed, previewVersion, similarityFor = null, queuedRestore;
let readingVersion = 0;
const summary = $('prep-summary'), checksForm = $('preflight-form'), restoreDialog = $('restore-dialog');
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' });
const route = (path, extra = {}) => `${path}?${new URLSearchParams({ id: id || '', ...extra })}`;
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function action(label, fn, cls) {
  const node = el('button', label, cls); node.type = 'button'; node.onclick = fn; return node;
}
function notice(text = '', error = '') {
  $('prep-status').textContent = text;
  $('prep-error').textContent = error; $('prep-error').hidden = !error;
}
function empty(root, title, text, link) {
  const box = el('div', undefined, 'archive-empty');
  box.append(el('strong', title), el('p', text));
  if (link) box.append(link);
  root.replaceChildren(box);
}
async function fetchLocal(path, options) {
  const response = await fetch(path, options).catch(() => { throw new Error('无法连接本机工作台。'); });
  if (response.status === 401) throw new Error('连接已失效，请重新打开工作台。');
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || '工作台未完成这次操作。');
  }
  return response;
}
const read = async (path, options) => (await fetchLocal(path, options)).json();
const write = data => read('/api/prep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, rev: article.rev, ...data }) });
const ownSummary = () => Boolean(article && summary.value !== article.summary);
const readChecks = () => Array.from({ length: 4 }, (_, i) => checksForm.elements[`check${i}`].checked);
const ownChecks = () => Boolean(article && readChecks().some((v, i) => v !== article.checks[i]));
const dateLabel = at => validTime(at) ? timeFormat.format(new Date(at)) : '—';
const validTime = at => typeof at === 'string' && Number.isFinite(Date.parse(at));
function localOptions() {
  if (!article) return;
  const draft = ownSummary() || ownChecks();
  $('summary-count').textContent = `${summary.value.length}/300${ownSummary() ? ' · 未保存' : ''}`;
  $('discard-prep').hidden = !draft; $('discard-prep').disabled = busy;
  $('save-summary').disabled = busy || !ownSummary();
  $('save-preflight').disabled = busy || !ownChecks();
  $('download-html').disabled = busy || ownSummary() || !article.body.trim();
  $('copy-text').disabled = busy || !article.body.trim();
  $('copy-summary').disabled = busy || ownSummary() || !article.summary;
  $('compare-version').disabled = busy || article.versions.length < 2;
  $('version-choice').disabled = busy || article.versions.length < 2;
  $('restore-version').disabled = busy || draft || !comparison || comparison.rev !== article.rev || comparison.selected.n === article.version;
  $('run-similarity').disabled = busy || !article.body.trim();
  summary.disabled = busy;
  for (const e of checksForm.querySelectorAll('input')) e.disabled = busy;
  for (const b of document.querySelectorAll('.slot-card button')) b.disabled = busy || (b.dataset.needsFile === '1' && !b.form?.elements.image?.files.length);
}
function openPane(which) {
  if (!tabs.includes(which)) return;
  page = which;
  for (const tab of tabs) {
    $(`${tab}-tab`).setAttribute('aria-pressed', String(tab === which));
    $(`pane-${tab}`).hidden = tab !== which;
  }
  if (id) history.replaceState(null, '', route('/publish-prep', { tab: which }));
  if (which === 'preview') updatePreview();
  if (which === 'versions' && article?.versions.length > 1 && !viewed) void compare();
}
for (const tab of tabs) $(`${tab}-tab`).onclick = () => openPane(tab);
function previewLines(node, lines) {
  for (const [index, line] of lines.entries()) {
    if (index) node.append(el('br'));
    let cursor = 0;
    for (const match of line.matchAll(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g)) {
      node.append(line.slice(cursor, match.index), el('strong', match[1] ?? match[2]));
      cursor = match.index + match[0].length;
    }
    node.append(line.slice(cursor));
  }
  return node;
}
function previewImage(content, slot, label) {
  const ref = article.media[slot];
  if (!ref) return;
  const figure = el('figure'), image = el('img');
  image.alt = label; image.width = ref.width; image.height = ref.height;
  image.onerror = () => figure.replaceChildren(el('p', '本机图片无法预览。请检查或重新添加素材。', 'article-image-missing'));
  image.src = `/api/prep/media?asset=${encodeURIComponent(ref.id)}`;
  figure.append(image); content.append(figure);
}
function updatePreview() {
  if (page !== 'preview' || !article || previewVersion === article.version) return;
  const viewport = $('article-preview'), content = el('article');
  const { title, summary: blurb, blocks } = article.layout;
  previewImage(content, 'cover', '横版封面');
  content.append(el('h3', title, 'article-title'));
  if (blurb) content.append(previewLines(el('p', undefined, 'article-summary'), blurb.split('\n')));
  for (const block of blocks) {
    if (block.kind === 'image') previewImage(content, block.slot, block.label);
    else if (block.kind === 'heading') {
      const level = block.level;
      content.append(previewLines(el(level === 1 ? 'h4' : level === 2 ? 'h5' : 'h6', undefined, `article-heading level-${level}`), [block.text]));
    } else if (block.kind === 'ordered' || block.kind === 'unordered') {
      const list = el(block.kind === 'ordered' ? 'ol' : 'ul');
      if (block.kind === 'ordered') list.start = block.number;
      for (const line of block.lines) list.append(previewLines(el('li'), [line]));
      content.append(list);
    } else if (block.kind === 'paragraph' || block.kind === 'quote') {
      content.append(previewLines(el(block.kind === 'quote' ? 'blockquote' : 'p'), block.lines));
    }
  }
  viewport.replaceChildren(content); viewport.scrollTop = 0; previewVersion = article.version;
}
function paintPreflight() {
  const rows = [
    ['标题', article.title ? '已填写' : '返编辑器填写标题', !article.title],
    ['正文', article.body.trim() ? '已填写' : '返回编辑器补正文后再导出', !article.body.trim()],
    ['摘要', article.summary ? '已保存' : '可在上方填写并保存', !article.summary],
    ['主封面', article.media.cover ? '已安放；发文时在后台单独设置封面' : '到「封面与插图」添加主封面', !article.media.cover],
  ];
  const sections = article.slots.filter(s => s.kind === 'illustration');
  if (sections.length) rows.push(['插图', `${sections.filter(s => article.media[s.id]).length}/${sections.length} 个建议图位已安放（可选）`, false]);
  const loose = Object.keys(article.media).filter(k => !article.slots.some(s => s.id === k)).length;
  if (loose) rows.push(['未归位', `${loose} 张不在当前图位，不会随正文导出`, true]);
  const missing = rows.filter(x => x[2]).length;
  $('preflight-badge').textContent = missing ? `有 ${missing} 项待核实` : article.checks.every(Boolean) ? '本机已核对' : '待人工核对';
  $('preflight-list').replaceChildren(...rows.map(([name, value, missing]) => {
    const li = el('li'); li.append(el('span', name), el('span', value, `ready-state${missing ? ' needs' : ''}`)); return li;
  }));
}
function paint(snapshot, keep = {}) {
  const previousN = article?.version;
  const pendingSummary = keep.summary && ownSummary() ? summary.value : null;
  const pendingChecks = keep.checks && ownChecks() ? readChecks().map((v, i) => v !== article.checks[i] && !keep.checks.includes(i) ? v : snapshot.checks[i]) : null;
  article = snapshot;
  $('prep-article-title').textContent = article.title;
  $('prep-version-badge').textContent = `v${article.version}`;
  $('prep-stage').textContent = labels[article.stage];
  $('prep-date').textContent = article.date ? `排期 ${article.date}` : '未排期';
  $('back-workbench').href = `/dashboard?article=${encodeURIComponent(id)}`;
  $('back-workbench').textContent = '返回编辑稿件';
  summary.value = pendingSummary ?? article.summary;
  (pendingChecks ?? article.checks).forEach((v, i) => { checksForm.elements[`check${i}`].checked = v; });
  paintPreflight(); paintImages(); paintVersionChoices(previousN);
  if (similarityFor !== article.version) {
    similarityFor = null;
    empty($('similarity-results'), '还没有检查这版稿件', '点击「检查相似稿」，查看相似的本机稿件和重合段落。');
  }
  localOptions(); updatePreview();
}
async function mutation(make, message, keep) {
  if (!article || busy) return;
  busy = true; notice(); localOptions();
  try { const data = await make(); paint(data, keep); notice(message); return data; }
  catch (e) { notice('', e.message); return null; }
  finally { busy = false; localOptions(); }
}
summary.oninput = checksForm.onchange = localOptions;
$('discard-prep').onclick = () => {
  if (!article || busy) return;
  summary.value = article.summary;
  article.checks.forEach((v, i) => { checksForm.elements[`check${i}`].checked = v; });
  localOptions(); notice('已恢复本机已保存的内容。');
};
document.addEventListener('click', e => {
  if (!article || !(e.target instanceof Element) || !e.target.closest('a[href]') || !(busy || ownSummary() || ownChecks())) return;
  e.preventDefault(); notice('', busy ? '当前操作尚未完成，请稍等。' : '请先保存或放弃本页未保存的修改，再打开其他页面。');
});
$('summary-form').onsubmit = e => {
  e.preventDefault(); if (!ownSummary()) return;
  const value = summary.value;
  void mutation(() => write({ action: 'summary', summary: value }), '摘要已保存，预览会显示已保存版本。请重新核对标题与摘要。', { checks: [0, 3] });
};
checksForm.onsubmit = e => {
  e.preventDefault(); if (!ownChecks()) return;
  const checks = readChecks();
  void mutation(() => write({ action: 'checks', checks }), '核对已保存，没有提交公众号。', { summary: true });
};

function fileCards(placement, attached) {
  const card = el('article', undefined, 'slot-card'), head = el('div', undefined, 'section-head');
  head.append(el('h3', placement.label), el('span', `${placement.ratio} · ${placement.dimensions}`, 'badge'));
  card.append(head, el('p', placement.placement, 'supporting'), el('p', placement.hint, 'slot-hint'));
  if (attached) {
    const image = el('img', undefined, 'slot-visual');
    image.alt = `${placement.label}本机图片`; image.src = `/api/prep/media?asset=${encodeURIComponent(attached.id)}`;
    image.onerror = () => { image.hidden = true; card.insertBefore(el('p', '本机图片文件不可用，可重新添加。', 'slot-advice'), image.nextSibling); };
    card.append(image, el('p', `${attached.name} · ${attached.width} × ${attached.height}`, 'supporting'));
    const ideal = placement.kind === 'cover' ? 2.35 : placement.kind === 'square' ? 1 : 16 / 9;
    if (Math.abs(attached.width / attached.height / ideal - 1) > .12) card.append(el('p', '实际比例与建议不同，请核对裁切可用范围。', 'slot-advice'));
    const extras = el('div', undefined, 'slot-extras');
    extras.append(action('从当前版本移除', () => mutation(() => write({ action: 'detach', slot: placement.id }), '已从当前版本移除这张图，旧版本仍保留。', { summary: true, checks: [2, 3] })));
    card.append(extras);
  } else card.append(el('p', placement.optional ? '暂无图片（可选）' : '尚未添加图片', 'supporting'));
  const deeper = el('details'); deeper.append(el('summary', '验收清单'));
  const checks = el('ul'); for (const row of placement.checklist) checks.append(el('li', row)); deeper.append(checks); card.append(deeper);
  const form = el('form', undefined, 'slot-form'), label = el('label', attached ? `替换${placement.label}` : `选择${placement.label}图片`);
  const input = el('input'); input.type = 'file'; input.name = 'image'; input.accept = 'image/jpeg,image/png,image/webp'; label.append(input);
  const submit = el('button', attached ? '保存替换' : '添加图片'); submit.type = 'submit'; submit.dataset.needsFile = '1'; submit.disabled = true;
  input.onchange = localOptions;
  form.append(label, submit); card.append(form);
  form.onsubmit = e => {
    e.preventDefault();
    const file = input.files[0]; if (busy || !file) return;
    if (!file.size || file.size > 3 * 1024 * 1024) { notice('', '请选择 3 MB 以内的非空图片。'); return; }
    const type = ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ? file.type : 'application/octet-stream';
    void mutation(async () => {
      if (typeof createImageBitmap === 'function') {
        const decoded = await createImageBitmap(file).catch(() => null);
        if (!decoded) throw new Error('无法预览这张图片，请检查是否为正常的 JPEG、PNG 或 WebP。');
        decoded.close();
      }
      return read(route('/api/prep/media', { slot: placement.id, rev: article.rev }), { method: 'POST', headers: { 'Content-Type': type, 'X-Image-Name': encodeURIComponent(file.name.toWellFormed()) }, body: file });
    }, '图片已保存到本机，没有调用生图或红狐。请核对裁切与使用授权。', { summary: true, checks: [2, 3] });
  };
  return card;
}
function paintImages() {
  const slots = article.slots, assigned = slots.filter(x => article.media[x.id]).length;
  $('image-count').textContent = `${assigned}/${slots.length} 处已安放`;
  $('image-slots').replaceChildren(...slots.map(s => fileCards(s, article.media[s.id])));
  const unused = Object.entries(article.media).filter(([key]) => !slots.some(s => s.id === key));
  $('loose-media').hidden = !unused.length;
  $('loose-list').replaceChildren(...unused.map(([key, item]) => {
    const card = el('article', undefined, 'slot-card');
    card.append(el('h3', item.name), el('p', `${item.width} × ${item.height} · 不随当前正文导出`, 'supporting'));
    const image = el('img', undefined, 'slot-visual'); image.alt = '尚未安放的本机图片'; image.src = `/api/prep/media?asset=${encodeURIComponent(item.id)}`; card.append(image);
    const available = slots.filter(s => !article.media[s.id]);
    if (available.length) {
      const move = el('form', undefined, 'move-form'), label = el('label', '安放到'), select = el('select');
      select.append(...available.map(s => new Option(s.label, s.id))); label.append(select);
      const save = el('button', '移动到图位'); save.type = 'submit'; move.append(label, save); card.append(move);
      move.onsubmit = e => { e.preventDefault(); const target = select.value; void mutation(() => write({ action: 'move', slot: key, target }), '图片已安放到当前图位。', { summary: true, checks: [2, 3] }); };
    }
    const extras = el('div', undefined, 'slot-extras'); extras.append(action('从当前版本移除', () => mutation(() => write({ action: 'detach', slot: key }), '已从当前版本移除这张图，旧版本仍保留。', { summary: true, checks: [2, 3] }))); card.append(extras);
    return card;
  }));
}

function paintVersionChoices(previous) {
  const select = $('version-choice'), prior = select.value;
  const candidates = article.versions.filter(v => v.n !== article.version);
  $('version-count').textContent = `${article.versions.length} 个版本`;
  select.replaceChildren(...(candidates.length ? candidates.map(v => new Option(`v${v.n} · ${reasons[v.source] || '已保存'} · ${dateLabel(v.at)}`, String(v.n))) : [new Option('没有早期版本', '')]));
  if (candidates.some(v => String(v.n) === prior)) select.value = prior;
  if (previous !== article.version || comparison?.rev !== article.rev) {
    readingVersion++;
    comparison = null; viewed = false;
    if (!candidates.length) empty($('version-comparison'), '当前只有一版', '编辑保存正文、摘要或配图后，可以在这里对照旧稿。');
    else empty($('version-comparison'), '选择一个旧版本对照', '点击「查看差异」，查看和当前版本的变化。');
  }
}
function diffSets(a, b) {
  const oldMatch = new Set(), newMatch = new Set();
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) { oldMatch.add(start); newMatch.add(start); start++; }
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { oldMatch.add(--endA); newMatch.add(--endB); }
  const h = endA - start, w = endB - start;
  if (h && w && (h + 1) * (w + 1) <= 60_000) {
    const grid = new Uint16Array((h + 1) * (w + 1)), stride = w + 1;
    for (let i = h - 1; i >= 0; i--) for (let j = w - 1; j >= 0; j--) {
      grid[i * stride + j] = a[i + start] === b[j + start] ? 1 + grid[(i + 1) * stride + j + 1] : Math.max(grid[(i + 1) * stride + j], grid[i * stride + j + 1]);
    }
    for (let i = 0, j = 0; i < h && j < w;) {
      if (a[i + start] === b[j + start]) { oldMatch.add(start + i++); newMatch.add(start + j++); }
      else if (grid[(i + 1) * stride + j] >= grid[i * stride + j + 1]) i++;
      else j++;
    }
  }
  return [oldMatch, newMatch];
}
function diffSide(title, lines, matched, changedClass) {
  const box = el('section', undefined, 'diff-side'), text = el('div', undefined, 'diff-text');
  text.tabIndex = 0; text.setAttribute('aria-label', title);
  const positions = new Set();
  if (lines.length <= 260) for (let i = 0; i < lines.length; i++) positions.add(i);
  else {
    for (let i = 0; i < lines.length && positions.size < 235; i++) if (!matched.has(i)) {
      for (let j = Math.max(0, i - 2); j < Math.min(lines.length, i + 3); j++) positions.add(j);
    }
    for (let j = 0; j < 3; j++) { positions.add(j); positions.add(lines.length - j - 1); }
  }
  let previous = -1;
  for (const i of [...positions].sort((x, y) => x - y)) {
    if (i > previous + 1) text.append(el('span', `… 省略 ${i - previous - 1} 行 …`, 'diff-line diff-skip'));
    text.append(el('span', lines[i], `diff-line${matched.has(i) ? '' : ` ${changedClass}`}`)); previous = i;
  }
  box.append(el('h3', title), text); return box;
}
function paintDifference({ selected, current }) {
  const root = $('version-comparison');
  const fields = [['title', '标题'], ['brief', '选题备注'], ['summary', '摘要']].filter(([key]) => selected[key] !== current[key]);
  const slots = new Set([...Object.keys(selected.media), ...Object.keys(current.media)]);
  const changedMedia = [...slots].filter(s => selected.media[s]?.id !== current.media[s]?.id);
  const overview = el('div', undefined, 'callout diff-overview');
  overview.append(el('strong', `v${selected.n} → 当前 v${current.n}`), el('p', [selected.body !== current.body ? '正文有变化' : '正文相同', ...fields.map(([, label]) => `${label}有变化`), ...(changedMedia.length ? [`${changedMedia.length} 个图位素材有变化`] : [])].join(' · ')));
  root.replaceChildren(overview);
  for (const [key, name] of fields) {
    const row = el('div', undefined, 'diff-field');
    row.append(el('strong', name), el('p', `旧版：${selected[key] || '（未填写）'}`), el('p', `当前：${current[key] || '（未填写）'}`)); root.append(row);
  }
  if (changedMedia.length) {
    const row = el('div', undefined, 'diff-field'); row.append(el('strong', '配图'));
    for (const change of changedMedia) row.append(el('p', `${article.slots.find(s => s.id === change)?.label || '旧版图位'}：${selected.media[change]?.name || '无'} → ${current.media[change]?.name || '无'}`));
    root.append(row);
  }
  if (selected.body !== current.body) {
    const a = selected.body.split(/\r?\n/), b = current.body.split(/\r?\n/), [oldMatch, newMatch] = diffSets(a, b);
    const box = el('div', undefined, 'diff-shell');
    box.append(diffSide(`旧版正文 · v${selected.n}`, a, oldMatch, 'diff-old'), diffSide(`当前正文 · v${current.n}`, b, newMatch, 'diff-new'));
    root.append(el('p', '侧边带色线的行发生了变化。', 'supporting'), box);
  }
}
async function compare() {
  const choice = $('version-choice').value;
  if (busy || !choice) return;
  const token = ++readingVersion;
  comparison = null; viewed = true; localOptions();
  empty($('version-comparison'), '正在读取版本', '只读取本机历史。');
  try {
    const found = await read(route('/api/prep/version', { v: choice }));
    if (token !== readingVersion) return;
    if (found.rev !== article.rev) throw new Error('稿件已在别处更新，请重开发布准备。');
    comparison = found; paintDifference(found);
  } catch (e) { if (token === readingVersion) empty($('version-comparison'), '无法读取差异', e.message); }
  finally { if (token === readingVersion) localOptions(); }
}
$('version-choice').onchange = compare;
$('compare-version').onclick = compare;
$('restore-version').onclick = () => {
  if (!comparison || busy || ownSummary() || ownChecks()) return;
  queuedRestore = { version: comparison.selected.n, rev: comparison.rev };
  $('restore-description').textContent = `将 v${queuedRestore.version} 的内容和配图保存为新的当前版本。`;
  $('restore-error').hidden = true;
  restoreDialog.showModal();
};
$('restore-cancel').onclick = () => { if (!busy) restoreDialog.close(); };
restoreDialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
$('restore-confirm').onclick = async () => {
  if (!queuedRestore || busy) return;
  const button = $('restore-confirm'); button.disabled = true; $('restore-cancel').disabled = true;
  const selected = queuedRestore;
  try {
    const data = await mutation(() => read('/api/prep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, rev: selected.rev, action: 'restore', version: selected.version }) }), '已恢复为新的当前版本。原版本、排期和发文状态保留。');
    if (data) { restoreDialog.close(); queuedRestore = null; await compare(); }
    else { $('restore-error').textContent = $('prep-error').textContent; $('restore-error').hidden = false; }
  } finally { button.disabled = false; $('restore-cancel').disabled = false; }
};

function marked(line, match) {
  const at = match ? line.indexOf(match) : -1;
  if (at < 0) return [document.createTextNode(line)];
  return [document.createTextNode(line.slice(0, at)), el('mark', match), document.createTextNode(line.slice(at + match.length))];
}
function commonRun(a, b) {
  const left = a.slice(0, 210), right = b.slice(0, 210);
  const row = new Uint16Array(right.length + 1);
  let max = 0, end = 0;
  for (let i = 0; i < left.length; i++) for (let j = right.length; j > 0; j--) {
    row[j] = left[i] === right[j - 1] ? row[j - 1] + 1 : 0;
    if (row[j] > max) { max = row[j]; end = i + 1; }
  }
  return max >= 6 ? left.slice(end - max, end) : '';
}
$('run-similarity').onclick = async () => {
  if (busy || !article?.body.trim()) return;
  const version = article.version, root = $('similarity-results');
  busy = true; localOptions();
  empty(root, '正在检查本机稿件', '不会调用红狐或 AI。');
  try {
    const r = await read(route('/api/prep/similarity', { v: version }));
    similarityFor = version;
    if (!r.compared) { empty(root, '没有可比对的稿件', '本机只有这一篇含正文的稿件。'); return; }
    if (!r.matches.length) { empty(root, '没有发现明显文字重合', `已比较 ${r.compared} 篇近期本机稿件。这是文字提示，不是语义或原创性判断。`); return; }
    root.replaceChildren(el('p', `已比较 ${r.compared} 篇近期本机稿件。下面标记可见的共用文字；结果仅供人工判断。`, 'callout image-policy'));
    for (const f of r.matches) {
      const card = el('section', undefined, 'match-card'), head = el('div', undefined, 'section-head');
      head.append(el('strong', f.title), el('span', `重合提示 ${f.score}%`, 'badge'));
      card.append(head, el('p', labels[f.stage] || '本机稿件', 'supporting'));
      for (const x of f.overlaps) {
        const match = commonRun(x.current, x.other), box = el('div', undefined, 'excerpt'), a = el('p'), b = el('p');
        a.append(el('b', '当前稿'), ...marked(x.current, match)); b.append(el('b', '历史稿'), ...marked(x.other, match)); box.append(a, b); card.append(box);
      }
      const go = el('a', '打开历史稿', 'text-link'); go.href = `/publish-prep?id=${encodeURIComponent(f.id)}`; card.append(go); root.append(card);
    }
  } catch (e) { empty(root, '未完成相似度检查', e.message); }
  finally { busy = false; localOptions(); }
};

async function copyField(field) {
  busy = true; localOptions(); notice(); $('copy-fallback').hidden = true;
  try {
    const result = await read(route('/api/prep/copy', { v: article.version }));
    const text = result[field];
    if (!text) { notice('', '没有可复制的已保存内容。'); return; }
    try { await navigator.clipboard.writeText(text); notice(field === 'text' ? '已复制纯文本正文，不含排版或图片。' : '已复制摘要。'); }
    catch {
      $('copy-result').value = text; $('copy-fallback').hidden = false;
      $('copy-result').focus(); $('copy-result').select(); notice('自动复制不可用，可以手动复制选中的文本。');
    }
  } catch (e) { notice('', e.message); }
  finally { busy = false; localOptions(); }
}
$('copy-text').onclick = () => copyField('text');
$('copy-summary').onclick = () => copyField('summary');
$('download-html').onclick = async () => {
  if (busy || !article || ownSummary()) return;
  busy = true; localOptions(); notice();
  try {
    const r = await fetchLocal(route('/prep-download', { v: article.version }));
    const asset = URL.createObjectURL(await r.blob()), link = el('a');
    const name = r.headers.get('Content-Disposition')?.split("UTF-8''")[1];
    link.href = asset; link.download = name ? decodeURIComponent(name) : `公众号稿件 v${article.version}.html`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(asset), 10_000);
    notice('已交给浏览器下载排版 HTML。只生成文件，没有提交公众号。');
  } catch (e) { notice('', e.message); }
  finally { busy = false; localOptions(); }
};

function paintChooser() {
  const target = $('chooser-results'), q = $('chooser-search').value.trim().toLowerCase();
  const visible = choices.filter(x => !q || x.title.toLowerCase().includes(q));
  $('chooser-count').textContent = `${visible.length}/${choices.length} 篇`;
  if (!visible.length) {
    const link = el('a', '返回工作台', 'control-link'); link.href = '/dashboard';
    empty(target, q ? '没有匹配的本机稿件' : '还没有可准备的稿件', q ? '换一个标题关键词。' : '在工作台新建并保存一篇草稿后，就能在这里预览与导出。', q ? undefined : link);
    return;
  }
  const list = el('ul', undefined, 'plain-list chooser-list');
  for (const row of visible) {
    const item = el('li', undefined, 'chooser-row'), label = el('span'), link = el('a', '准备稿件', 'control-link');
    link.href = `/publish-prep?id=${encodeURIComponent(row.id)}`; link.setAttribute('aria-label', `准备稿件：${row.title}`);
    label.append(el('strong', row.title), el('small', `v${row.version} · ${labels[row.stage]} · ${row.date ? '排期 ' + row.date : '未排期'}`));
    item.append(label, link); list.append(item);
  }
  target.replaceChildren(list);
}
$('chooser-search').oninput = paintChooser;
async function init() {
  $('prep-loading').hidden = false; $('prep-load-error').hidden = true;
  try {
    if (id) {
      paint(await read(route('/api/prep')));
      openPane(page);
      $('prep-work').hidden = false;
    } else {
      const data = await read('/api/articles?view=index'); choices = data.items.slice().sort((a, b) => b.updated.localeCompare(a.updated));
      paintChooser(); $('prep-chooser').hidden = false;
    }
  } catch (e) { $('prep-load-message').textContent = e.message; $('prep-load-error').hidden = false; }
  finally { $('prep-loading').hidden = true; }
}
$('prep-retry').onclick = init;
void init();
