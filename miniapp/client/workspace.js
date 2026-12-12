'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const route = location.pathname;
  const titles = { '/my-account': '我的账号', '/benchmarks': '对标文章库', '/cost-control': '费用控制' };
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function option(value, text) { return new Option(text, value); }
  function message(id, text = '') { $(id).textContent = text; }
  function error(id, text = '') { message(id, text); $(id).hidden = !text; }
  function empty(root, heading, detail) {
    const box = el('div', undefined, 'archive-empty');
    box.append(el('strong', heading), el('p', detail));
    root.append(box);
    return box;
  }
  async function request(path, data) {
    let response;
    try {
      response = await fetch(path, data === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    } catch { throw new Error('无法连接工作台。'); }
    if (response.status === 401) throw new Error('连接已失效，请重新打开工作台。');
    const result = await response.json().catch(() => null);
    if (!response.ok || result === null) throw new Error(result?.error || '工作台未返回有效结果。');
    return result;
  }
  function formatTime(value) {
    if (!value) return '—';
    const at = new Date(value);
    return Number.isFinite(+at) ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(at) : '—';
  }

  const profileForm = $('profile-form');
  const profileKeys = ['name', 'positioning', 'audience', 'persona', 'style', 'redLines', 'sop'];
  let profile, profileSaving = false;
  const profileInput = () => Object.fromEntries(profileKeys.map(name => [name, profileForm.elements[name].value]));
  function profileActions() {
    const dirty = profile && JSON.stringify(profileInput()) !== JSON.stringify(profile.fields);
    $('profile-save').disabled = !dirty || profileSaving;
    $('profile-reset').disabled = !dirty || profileSaving;
  }
  function paintProfile(data) {
    profile = data;
    for (const name of profileKeys) profileForm.elements[name].value = data.fields[name];
    message('profile-badge', data.configured ? `已保存 · ${formatTime(data.updated)}` : '未填写');
    $('profile-fields').disabled = false;
    profileActions();
  }
  profileForm.oninput = () => { profileActions(); message('profile-status'); error('profile-error'); };
  $('profile-reset').onclick = () => { paintProfile(profile); error('profile-error'); message('profile-status', '已恢复上次保存的内容。'); };
  profileForm.onsubmit = async e => {
    e.preventDefault();
    if (profileSaving || !profile) return;
    const fields = profileInput();
    profileSaving = true; $('profile-fields').disabled = true; profileActions(); error('profile-error');
    try {
      const data = await request('/api/profile', { fields, rev: profile.rev });
      paintProfile(data);
      message('profile-status', data.configured ? '已保存。下次 AI 写作将使用这份档案。' : '账号档案已清空。');
    } catch (e) { error('profile-error', e.message); }
    finally { profileSaving = false; $('profile-fields').disabled = false; profileActions(); }
  };

  const bodyFilter = $('body-filter');
  const stateOptions = ['all', 'body', 'catalog'];
  const pref = 'wechat-editor:benchmark-view';
  try { const saved = localStorage.getItem(pref); if (stateOptions.includes(saved)) bodyFilter.value = saved; } catch { /* Optional preference. */ }
  function saveView() { try { localStorage.setItem(pref, bodyFilter.value); } catch { /* Optional preference. */ } }
  document.addEventListener('visibilitychange', () => { if (route === '/benchmarks' && document.visibilityState === 'hidden') saveView(); });
  const selection = new Set(), accountForm = $('benchmark-account-form');
  const filterAccount = $('archive-filter'), catalogAccount = $('catalog-account'), catalogMode = $('catalog-mode'), catalogPages = $('catalog-pages');
  let data, archivePage = 0, archiveBusy = false, dialogPlan, openItem, removeAccount;
  const displayAccount = a => a?.name || a?.handle || '';
  const accountText = item => item.accounts.map(id => displayAccount(data.accounts.find(a => a.id === id))).filter(Boolean).join('、');
  const canSpend = () => data?.access === 'ready' && data.usage.remaining > 0 && !data.running && !archiveBusy;
  const detailLimit = () => data ? Math.min(data.policy.bodies, data.usage.remaining) : 0;
  function fillSelect(select, values, fallback = '') {
    const value = select.value;
    select.replaceChildren(...values);
    if (values.some(x => x.value === value)) select.value = value;
    else if (values.some(x => x.value === fallback)) select.value = fallback;
  }
  function archiveActions() {
    if (!data) return;
    const account = data.accounts.find(x => x.id === catalogAccount.value);
    const noNext = !account?.more, noLatest = !account?.updated;
    catalogMode.options[0].disabled = noNext;
    catalogMode.options[1].disabled = noLatest;
    if (noNext && !noLatest) catalogMode.value = 'latest';
    if (noLatest) catalogMode.value = 'next';
    catalogAccount.disabled = !data.accounts.length || archiveBusy;
    catalogMode.disabled = !account || archiveBusy || (noLatest && catalogMode.value === 'next');
    catalogPages.disabled = !account || archiveBusy || !canSpend();
    $('preview-catalog').disabled = !account || !canSpend();
    $('add-benchmark').disabled = archiveBusy || data.running;
    message('catalog-progress', !account ? '先添加你要研究的公众号微信号。' : !account.updated ? '尚未导入目录，将从最新文章开始。' : `最近导入：${formatTime(account.updated)}。${account.more ? '可以继续加载更早的目录。' : '已到红狐本次目录末尾。'}`);
    message('archive-access', data.access === 'ready' ? `今日还可尝试 ${data.usage.remaining} 次付费文章请求。` : '请先在红狐设置中检查本机密钥。你仍然可以浏览本地库。');
    message('selected-count', selection.size ? `已选 ${selection.size} 篇缺正文` : detailLimit() ? `可选缺正文的文章，本次最多 ${detailLimit()} 篇` : '当前额度不允许补抓正文');
    $('clear-selection').hidden = !selection.size;
    $('clear-selection').disabled = archiveBusy;
    $('preview-bodies').disabled = !selection.size || !canSpend() || selection.size > detailLimit();
  }
  function paintAccounts() {
    const root = $('benchmark-accounts'); root.replaceChildren();
    message('accounts-count', data.accounts.length);
    for (const a of data.accounts) {
      const row = el('li');
      const remove = el('button', '移除', 'danger'); remove.type = 'button';
      remove.setAttribute('aria-label', `移除对标账号 ${displayAccount(a)}`);
      remove.disabled = archiveBusy || data.running;
      remove.onclick = () => {
        removeAccount = a;
        message('remove-account-description', `将从本机对标库移除「${displayAccount(a)}」。不会向红狐发请求。`);
        $('archive-remove').showModal();
      };
      row.append(el('span', a.name && a.name !== a.handle ? `${a.name} · ${a.handle}` : a.handle), remove);
      root.append(row);
    }
  }
  function paintArticles() {
    if (!data) return;
    const found = $('archive-results'); found.replaceChildren();
    const q = $('archive-search').value.trim().toLowerCase(), account = filterAccount.value, state = bodyFilter.value;
    const matching = data.items.filter(x => (!q || x.title.toLowerCase().includes(q)) && (!account || x.accounts.includes(account)) && (state === 'all' || (state === 'body') === x.hasBody))
      .sort((a, b) => b.published.localeCompare(a.published) || a.title.localeCompare(b.title, 'zh-CN'));
    const pages = Math.ceil(matching.length / 12);
    archivePage = Math.min(archivePage, Math.max(pages - 1, 0));
    message('archive-count', `${data.items.length} 篇 · ${data.items.filter(x => x.hasBody).length} 篇有正文`);
    $('archive-pagination').hidden = pages < 2;
    message('archive-page-number', `第 ${archivePage + 1} / ${pages} 页 · ${matching.length} 篇`);
    $('archive-prev').disabled = archivePage === 0; $('archive-next').disabled = archivePage + 1 >= pages;
    if (!matching.length) {
      const filtering = Boolean(q || account || state !== 'all');
      const box = empty(found, filtering ? '没有匹配的本地文章' : '本地库还没有文章', filtering ? '试试其他关键词或清除筛选。' : data.accounts.length ? '在「导入红狐目录」预览请求并确认后，文章会出现在这里。' : '先添加对标账号，再决定是否从红狐导入目录。');
      if (filtering || !data.accounts.length) {
        const action = el('button', filtering ? '清除筛选' : '添加第一个对标账号'); action.type = 'button';
        action.onclick = () => {
          if (filtering) { $('archive-search').value = ''; filterAccount.value = ''; bodyFilter.value = 'all'; saveView(); paintArticles(); $('archive-search').focus(); }
          else { $('account-manager').open = true; accountForm.elements.handle.focus(); }
        };
        box.append(action);
      }
      return;
    }
    const list = el('ul', undefined, 'plain-list');
    for (const item of matching.slice(archivePage * 12, (archivePage + 1) * 12)) {
      const li = el('li', undefined, 'archive-row');
      if (!item.hasBody) {
        const check = el('input'); check.type = 'checkbox'; check.checked = selection.has(item.id);
        check.disabled = archiveBusy || (!check.checked && detailLimit() === 0);
        check.setAttribute('aria-label', `选择补抓正文：${item.title}`);
        check.onchange = () => {
          error('archive-error');
          if (!check.checked) selection.delete(item.id);
          else if (selection.size < detailLimit()) selection.add(item.id);
          else { check.checked = false; error('archive-error', `本次最多可选 ${detailLimit()} 篇；可先取消其他文章。`); }
          archiveActions();
        };
        li.append(check);
      }
      const button = el('button', undefined, 'open-article'); button.type = 'button';
      const title = el('span', undefined, 'row-label');
      title.append(el('strong', item.title), el('small', [accountText(item), item.published, item.hasNotes ? '有笔记' : ''].filter(Boolean).join(' · ')));
      button.append(title, el('span', item.hasBody ? '已存正文' : '仅目录', 'badge'));
      button.onclick = async () => {
        button.disabled = true;
        error('archive-error');
        try { paintArticle(await request(`/api/benchmark?id=${encodeURIComponent(item.id)}`)); $('archive-article').showModal(); }
        catch (e) { error('archive-error', e.message); }
        finally { button.disabled = false; }
      };
      li.append(button); list.append(li);
    }
    found.append(list);
  }
  async function reloadArchive(preferred) {
    data = await request('/api/benchmarks');
    const stillMissing = new Set(data.items.filter(x => !x.hasBody).map(x => x.id));
    for (const id of selection) if (!stillMissing.has(id)) selection.delete(id);
    fillSelect(filterAccount, [option('', '全部账号'), ...data.accounts.map(a => option(a.id, displayAccount(a)))]);
    fillSelect(catalogAccount, data.accounts.length ? data.accounts.map(a => option(a.id, displayAccount(a))) : [option('', '尚未添加账号')]);
    if (preferred && data.accounts.some(a => a.id === preferred)) catalogAccount.value = preferred;
    fillSelect(catalogPages, Array.from({ length: Math.max(1, Math.min(data.policy.pages, data.usage.remaining)) }, (_, i) => option(String(i + 1), `${i + 1} 页`)), '1');
    paintAccounts(); archiveActions(); paintArticles();
  }
  $('archive-search').oninput = filterAccount.onchange = bodyFilter.onchange = () => { archivePage = 0; saveView(); paintArticles(); };
  $('archive-prev').onclick = () => { archivePage--; paintArticles(); };
  $('archive-next').onclick = () => { archivePage++; paintArticles(); };
  catalogAccount.onchange = () => { catalogMode.value = 'next'; archiveActions(); };
  $('clear-selection').onclick = () => { selection.clear(); archiveActions(); paintArticles(); };
  accountForm.onsubmit = async e => {
    e.preventDefault();
    error('account-error'); message('account-status');
    const add = $('add-benchmark'); add.disabled = true;
    try {
      const { account } = await request('/api/benchmarks', { action: 'account-add', handle: accountForm.elements.handle.value, name: accountForm.elements.name.value });
      accountForm.reset();
      message('account-status', '已添加到本机，没有请求红狐。');
      await reloadArchive(account.id);
    } catch (e) { error('account-error', e.message); }
    finally { archiveActions(); }
  };
  $('remove-account-cancel').onclick = () => $('archive-remove').close();
  $('remove-account-confirm').onclick = async () => {
    const item = removeAccount;
    if (!item) return;
    const button = $('remove-account-confirm'); button.disabled = true;
    error('account-error');
    try {
      await request('/api/benchmarks', { action: 'account-remove', id: item.id });
      $('archive-remove').close();
      message('account-status', '已移除本机账号，没有请求红狐。');
      await reloadArchive();
    } catch (e) { $('archive-remove').close(); error('account-error', e.message); }
    finally { button.disabled = false; }
  };

  function paintArticle(item, keep = false) {
    openItem = item;
    message('article-detail-title', item.title);
    message('article-detail-meta', [accountText(item), item.published].filter(Boolean).join(' · '));
    $('article-source').href = item.url;
    $('article-no-body').hidden = Boolean(item.body);
    $('article-text').hidden = !item.body; message('article-text', item.body || '');
    $('article-notes-form').elements.notes.value = item.notes;
    error('notes-error'); if (!keep) message('notes-status');
  }
  $('close-article').onclick = () => $('archive-article').close();
  $('article-notes-form').onsubmit = async e => {
    e.preventDefault();
    if (!openItem) return;
    const form = e.currentTarget, button = $('save-notes'), editing = openItem.id;
    const notes = form.elements.notes.value;
    button.disabled = true; form.elements.notes.disabled = true; error('notes-error');
    try {
      const { item } = await request('/api/benchmarks', { action: 'notes', id: editing, rev: openItem.notesRev, notes });
      if (openItem?.id === editing) { paintArticle(item, true); message('notes-status', '参考笔记已保存到本机。'); }
      await reloadArchive();
    } catch (e) { if (openItem?.id === editing) error('notes-error', e.message); }
    finally { button.disabled = false; form.elements.notes.disabled = false; }
  };

  const dialog = $('archive-plan'), planForm = $('plan-form'), consent = $('body-consent'), confirm = $('plan-confirm');
  function paintPlan(p) {
    dialogPlan = p;
    message('plan-target', p.kind === 'list' ? `对标账号：${p.label}${p.label === p.handle ? '' : `（${p.handle}）`} · ${p.latest ? '检查最新目录' : p.from === 0 ? '导入首批目录' : `继续目录第 ${p.from / 20 + 1} 页`}` : `补抓所选的 ${p.maxBodies} 篇缺正文文章。`);
    message('plan-pages', `${p.maxPages} 页`); message('plan-bodies', `${p.maxBodies} 篇`);
    $('plan-articles').replaceChildren(...(p.titles || []).map(title => el('li', title)));
    $('plan-articles').hidden = !p.titles?.length;
    message('plan-note', `今天还可尝试 ${p.remaining} 次。红狐按实际请求计费，不会自动重试。${p.latest ? '检查最新目录会保留历史进度；即使没有新文章，目录请求也可能扣积分。' : ''}${p.skipped ? `另有 ${p.skipped} 篇已有正文，已跳过。` : ''}`);
    $('plan-warning').hidden = !p.priorUncertain;
    $('body-consent-label').hidden = p.kind !== 'detail';
    consent.checked = false;
    confirm.disabled = p.kind === 'detail';
    $('plan-cancel').disabled = false;
    error('plan-error');
    dialog.showModal();
  }
  async function preview(payload) {
    if (archiveBusy) return;
    archiveBusy = true; archiveActions(); error('archive-error');
    try { paintPlan(await request('/api/archive/preview', payload)); }
    catch (e) { error('archive-error', e.message); }
    finally { archiveBusy = false; archiveActions(); }
  }
  $('catalog-form').onsubmit = e => {
    e.preventDefault();
    void preview({ kind: 'list', account: catalogAccount.value, mode: catalogMode.value, pages: +catalogPages.value });
  };
  $('preview-bodies').onclick = () => { void preview({ kind: 'detail', ids: [...selection] }); };
  consent.onchange = () => { confirm.disabled = archiveBusy || !consent.checked; };
  $('plan-cancel').onclick = () => dialog.close();
  dialog.addEventListener('cancel', e => { if (archiveBusy) e.preventDefault(); });
  dialog.addEventListener('close', () => { dialogPlan = undefined; });
  planForm.onsubmit = async e => {
    e.preventDefault();
    const p = dialogPlan;
    if (!p || archiveBusy || (p.kind === 'detail' && !consent.checked)) return;
    archiveBusy = true; archiveActions(); paintArticles();
    confirm.disabled = true; consent.disabled = true; $('plan-cancel').disabled = true;
    confirm.textContent = '正在请求…'; message('archive-status', '正在处理所确认的红狐请求…'); error('archive-error');
    try {
      const x = await request('/api/archive/confirm', { token: p.token, confirmed: true, mayStore: consent.checked });
      dialog.close();
      const position = x.atEnd ? ' 已到红狐本次目录末尾。' : '';
      message('archive-status', `${p.kind === 'list' ? `目录尝试 ${x.pages} 次，新增 ${x.added} 篇，合并或跳过 ${x.seen} 条重复记录。` : `正文尝试 ${x.bodies} 次，保存 ${x.saved} 篇，跳过 ${x.skipped} 篇已有正文。`}${position}`);
      if (x.halted) error('archive-error', `本批已停止：${x.halted}`);
    } catch (e) {
      dialog.close(); message('archive-status');
      error('archive-error', `${e.message} 请先查看费用控制中的本机请求记录，勿直接重试。`);
    } finally {
      archiveBusy = false; consent.disabled = false; confirm.textContent = '确认请求红狐';
      try { await reloadArchive(); } catch { archiveActions(); paintArticles(); }
    }
  };

  const costForm = $('cost-form');
  let costs, costBusy = false;
  const costInput = () => Object.fromEntries(['pages', 'bodies', 'daily'].map(name => [name, costForm.elements[name].valueAsNumber]));
  function costActions() {
    $('cost-save').disabled = !costs || costBusy || Object.entries(costInput()).every(([key, value]) => value === costs.policy[key]);
    $('refresh-costs').disabled = costBusy;
  }
  function paintCosts(result, keepInputs = false) {
    costs = result;
    if (!keepInputs) for (const [key, value] of Object.entries(result.policy)) costForm.elements[key].value = value;
    message('cost-badge', result.policy.daily === 0 ? '已暂停文章请求' : `本机日期 ${result.usage.day}`);
    message('cost-pages', result.usage.pages); message('cost-bodies', result.usage.bodies); message('cost-remaining', result.usage.remaining);
    const root = $('cost-records'); root.replaceChildren();
    if (!result.records.length) empty(root, '还没有本机请求记录', '浏览本地库、写稿或只预览请求，都不会新增记录。');
    else {
      const list = el('ul', undefined, 'plain-list');
      for (const x of result.records) {
        const row = el('li', undefined, 'ledger-row');
        const status = x.state === 'ok' ? '成功' : x.state === 'pending' ? (result.running ? '待确认结果' : '结果不明') : '已停止';
        const label = [x.kind === 'list' ? '目录' : '正文', x.source === 'probe' ? '试查' : '归档', status].join(' · ');
        const time = el('time', formatTime(x.at)); time.dateTime = x.at;
        row.append(el('strong', label), time);
        if (x.message) row.append(el('small', x.message));
        list.append(row);
      }
      root.append(list);
    }
    $('cost-fields').disabled = false; costActions();
  }
  costForm.oninput = () => { costActions(); message('cost-status'); error('cost-error'); };
  costForm.onsubmit = async e => {
    e.preventDefault();
    if (!costs || costBusy) return;
    const policy = costInput(); costBusy = true; $('cost-fields').disabled = true; costActions(); error('cost-error');
    try {
      paintCosts(await request('/api/costs', { rev: costs.rev, policy }));
      message('cost-status', '请求上限已保存到本机，没有请求红狐。');
    } catch (e) { error('cost-error', e.message); }
    finally { costBusy = false; $('cost-fields').disabled = false; costActions(); }
  };
  $('refresh-costs').onclick = async () => {
    const hasEdits = costs && Object.entries(costInput()).some(([key, val]) => val !== costs.policy[key]);
    costBusy = true; $('cost-fields').disabled = true; costActions(); error('cost-error');
    try { paintCosts(await request('/api/costs'), hasEdits); message('cost-status', '本机记录已刷新，没有请求红狐。'); }
    catch (e) { error('cost-error', e.message); }
    finally { costBusy = false; $('cost-fields').disabled = false; costActions(); }
  };

  const page = document.querySelector(`[data-workspace="${route}"]`);
  async function initialize() {
    $('workspace-load').hidden = false; $('workspace-error').hidden = true; message('workspace-error-text');
    try {
      if (route === '/my-account') paintProfile(await request('/api/profile'));
      else if (route === '/benchmarks') await reloadArchive();
      else if (route === '/cost-control') paintCosts(await request('/api/costs'));
      page.hidden = false;
    } catch (e) { message('workspace-error-text', e.message); $('workspace-error').hidden = false; }
    finally { $('workspace-load').hidden = true; }
  }
  if (page) {
    document.title = `${titles[route]} · 微信公众号工作台`;
    document.querySelector(`.workspace-nav a[href="${route}"]`)?.setAttribute('aria-current', 'page');
    $('workspace-retry').onclick = initialize;
    void initialize();
  }
})();
