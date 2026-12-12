import { buildWritingPrompt, writingRequest } from './writing-context.mjs';
const $ = id => document.getElementById(id);
const names = { idea: '选题', draft: '写作中', review: '待审稿', published: '已发文' };
const form = $('form'), editor = $('editor'), confirmation = $('confirm');
const field = name => form.elements.namedItem(name);
const today = () => dayKey(new Date());
function dayKey(d) { return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
const monthStart = () => { const x = new Date(); return new Date(x.getFullYear(),x.getMonth(),1); };
let month = monthStart(), page = 'list', items = [], ready = false, entry, baseline, saving = false;
let reopenArticle = new URLSearchParams(location.search).get('article'), prepareAfterSave = false;
let aiRequest, aiLookup, aiRoot, aiText = '', aiEpoch = 0, aiCatalog = [], suggestionMode, adopted = false;
const aiSelected = new Map();
const viewKey = 'wechat-editor:preferences';
try {
  const v = JSON.parse(localStorage.getItem(viewKey));
  if (v) {
    page = v.page === 'calendar' ? 'calendar' : 'list';
    // Search may contain article text; don't persist it in the Browser.
    if (Object.hasOwn(names, v.filter)) $('filter').value = v.filter;
    if (/^\d{4}-\d{2}-01$/.test(v.month)) { const d = new Date(`${v.month}T00:00:00`); if (Number.isFinite(+d)) month = d; }
  }
} catch { /* View preferences are optional. */ }
function preserveView() { try { localStorage.setItem(viewKey, JSON.stringify({ page, filter: $('filter').value, month: dayKey(month) })); } catch { /* Optional. */ } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') preserveView(); });
function el(tag, text, className) { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (className) n.className = className; return n; }
function empty(title, detail) { const n = el('p', undefined, 'empty'); n.append(el('b',title),document.createTextNode(detail)); return n; }
async function request(body) {
  const r = await fetch('/api/articles', body ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) } : undefined);
  if (r.status === 401) throw new Error('连接已失效。请重新打开工作台。');
  const data = await r.json(); if (!r.ok) throw new Error(data.error || '操作失败。'); return data;
}
const notify = text => { $('notice').textContent = text; };
function row(item) {
  const li=el('li'), b=el('button',undefined,'row'), f=el('span');
  f.append(el('strong',item.title));
  const checks = item.checks.filter(Boolean).length;
  const meta = [item.date ? `计划 ${item.date}` : '未排期', ...(item.version > 1 ? [`v${item.version}`] : []), ...(checks ? [`清单 ${checks}/4`] : [])];
  f.append(el('small',meta.join(' · '))); b.append(f,el('span',names[item.stage],'badge'));
  b.addEventListener('click',()=>openEditor(item)); li.append(b); return li;
}
function listRows(parent, data) { const list = el('ul',undefined,'stack'); data.forEach(x=>list.append(row(x))); parent.append(list); }
function renderList() {
  const target=$('items'); target.replaceChildren();
  if (!ready) { target.append(empty('内容库暂不可用','请等待数据加载或重试。')); return; }
  const q=$('search').value.trim().toLowerCase(), f=$('filter').value;
  const data=items.filter(x=>(f==='all'||x.stage===f)&&(!q||`${x.title}\n${x.brief}`.toLowerCase().includes(q))).sort((a,b)=>b.updated.localeCompare(a.updated));
  if(data.length) listRows(target,data); else if(q||f!=='all') target.append(empty('没有匹配的内容','试试其他关键词，或选择全部状态。')); else target.append(empty('还没有选题','点击「新建选题」，记下你的第一篇文章。'));
}
function renderCalendar() {
  const root=$('calendar'); root.replaceChildren(); const year=month.getFullYear(), m=month.getMonth();
  $('month-label').textContent=`${year} 年 ${m+1} 月`;
  const table=el('table',undefined,'month'); table.setAttribute('aria-label',`${year} 年 ${m+1} 月发文日历`);
  const head=table.createTHead().insertRow(); for (const d of '一二三四五六日') { const th=el('th',d); th.scope='col'; head.append(th); }
  const body=table.createTBody(); const offset=(month.getDay()+6)%7, days=new Date(year,m+1,0).getDate();
  const prefix=dayKey(month).slice(0,7), groups=new Map();
  items.filter(x=>x.date.startsWith(prefix)).sort((a,b)=>a.date.localeCompare(b.date)).forEach(x=>{ if(!groups.has(x.date)) groups.set(x.date,[]); groups.get(x.date).push(x); });
  for(let j=0;j<Math.ceil((offset+days)/7);j++) {
    const tr=body.insertRow();
    for(let k=0;k<7;k++) {const td=tr.insertCell(), d=j*7+k-offset+1; if(d<1||d>days)continue;
      const key=`${prefix}-${String(d).padStart(2,'0')}`; td.textContent=d;
      if(key===today()){td.classList.add('now');td.setAttribute('aria-current','date');}
      if(groups.has(key)){td.classList.add('has-plan'); td.append(el('span',`${groups.get(key).length} 篇`,'count'));}
    }
  }
  root.append(table); const agenda=el('div',undefined,'agenda');
  if(groups.size) for(const [date, articles] of groups){agenda.append(el('h3',date));listRows(agenda,articles);}
  else agenda.append(empty(ready?'本月没有排期':'暂无法显示排期','给文章填写「计划发文日期」后，会出现在日历中。'));
  root.append(agenda);
}
function render() {
  $('new').disabled=!ready;
  $('list-view').hidden=page!=='list'; $('calendar-view').hidden=page!=='calendar';
  $('list-tab').setAttribute('aria-pressed',String(page==='list')); $('calendar-tab').setAttribute('aria-pressed',String(page==='calendar'));
  $('library').setAttribute('aria-label',page==='list'?'内容库':'发文排期'); $('library').removeAttribute('aria-labelledby');
  $('ideas').textContent=ready?items.filter(x=>x.stage==='idea').length:'—';
  $('writing').textContent=ready?items.filter(x=>['draft','review'].includes(x.stage)).length:'—';
  $('planned').textContent=ready?items.filter(x=>x.date&&x.stage!=='published').length:'—';
  if(page==='list') renderList(); else renderCalendar();
  const upcoming=$('upcoming'); upcoming.replaceChildren();
  const plans=items.filter(x=>x.date>=today()&&x.stage!=='published').sort((a,b)=>a.date.localeCompare(b.date));
  if(plans.length) listRows(upcoming,plans.slice(0,4)); else upcoming.append(el('p',ready?'暂无即将发文的计划。':'排期数据尚未加载。'));
}
async function load() {
  $('retry').disabled=true; ready=false; $('new').disabled=true; notify('正在加载工作台…'); $('load-error').hidden=true;
  try { const data=await request(); items=data.items; ready=true; notify(''); }
  catch(e){ $('load-error').querySelector('span').textContent=e.message||'读取失败。';$('load-error').hidden=false;notify(''); }
  finally { $('retry').disabled=false; render(); }
  if (ready && reopenArticle) {
    const found=items.find(x=>x.id===reopenArticle);
    reopenArticle=null; history.replaceState(null,'','/dashboard');
    if(found) openEditor(found); else notify('找不到该稿件，请从内容库重新选择。');
  }
}
function values(){ return { title:field('title').value, stage:field('stage').value, date:field('date').value, brief:field('brief').value, body:field('body').value, checks:Array.from({length:4},(_,i)=>field(`check${i}`).checked) }; }
function editorError(text=''){ $('form-error').textContent=text;$('form-error').hidden=!text; }
function aiStatus(text){ $('ai-status').textContent=text; }
function updateAI(){
  const locked = !!aiRequest || saving;
  $('generate').disabled=locked; $('ai-mode').disabled=locked; $('cancel-ai').disabled=!aiRequest; $('open-ai').disabled=!aiRoot; $('apply-ai').hidden=!aiText||!!aiRequest;
  $('apply-rewrite').hidden=!aiText||!!aiRequest||suggestionMode!=='rewrite'; $('prepare-article').disabled=locked;
  $('ai-ref-search').disabled=locked; $('ai-ref-choice').disabled=locked;
  $('ai-add-ref').disabled=locked||!$('ai-ref-choice').value||aiSelected.size>=3;
  for(const button of $('ai-chips').querySelectorAll('button')) button.disabled=locked;
}
function showAI(text){ $('ai-output').textContent=text; $('ai-output').hidden=!text; }
function paintReferenceChoices(){
  const q=$('ai-ref-search').value.trim().toLowerCase();
  const found=aiCatalog.filter(x=>!aiSelected.has(x.id)&&(!q||x.title.toLowerCase().includes(q)));
  $('ai-ref-choice').replaceChildren(new Option(found.length?'选择一篇本地文章':'没有匹配的参考',''), ...found.slice(0,40).map(x=>new Option(x.title.length>70?x.title.slice(0,70)+'…':x.title,x.id)));
  $('ai-ref-status').textContent=aiCatalog.length?`已选 ${aiSelected.size}/3 篇${found.length>40?'；可搜索更多本地标题':''}。`:'本地对标库暂无文章。可不选对标，直接使用自己的账号档案。';
  const chips=$('ai-chips'); chips.replaceChildren();
  for(const [id,title] of aiSelected){
    const b=el('button',`${title.length>36?title.slice(0,36)+'…':title} ×`); b.type='button';
    b.setAttribute('aria-label',`移除参考：${title}`); b.onclick=()=>{aiSelected.delete(id);paintReferenceChoices();$('ai-ref-choice').focus();}; chips.append(b);
  }
  updateAI();
}
async function loadWritingOptions(){
  const epoch=++aiEpoch;
  $('ai-profile-status').textContent='正在读取本机档案…'; $('ai-ref-status').textContent='正在读取本地参考…';
  const [p, a]=await Promise.allSettled([writingRequest('/api/profile'),writingRequest('/api/benchmarks')]);
  if(epoch!==aiEpoch||!editor.open)return;
  $('ai-profile-status').textContent=p.status!=='fulfilled'?'档案状态暂不可读；生成前会重新读取。':p.value.configured?`将使用已保存的账号档案${p.value.fields.name?'：'+p.value.fields.name:''}。`:'尚未填写账号档案；本次只使用草稿和你选择的参考。';
  if(a.status==='fulfilled'){
    aiCatalog=a.value.items.slice().sort((x,y)=>y.published.localeCompare(x.published));
    $('ai-pick').hidden=!aiCatalog.length; paintReferenceChoices();
  }else{$('ai-ref-status').textContent='无法读取对标库。你仍可不选参考，仅按账号档案写作。';}
}
$('ai-ref-search').oninput=paintReferenceChoices;
$('ai-ref-choice').onchange=updateAI;
$('ai-add-ref').onclick=()=>{
  const match=aiCatalog.find(x=>x.id===$('ai-ref-choice').value);
  if(match&&aiSelected.size<3){aiSelected.set(match.id,match.title);paintReferenceChoices();}
};
$('ai-panel').addEventListener('toggle',()=>{if($('ai-panel').open&&editor.open&&$('ai-profile-status').textContent==='')void loadWritingOptions();});
function openEditor(item){
  if(!ready)return;
  entry=item||{id:crypto.randomUUID(),rev:0,title:'',stage:'idea',date:'',brief:'',body:'',checks:[false,false,false,false]};
  for(const key of ['title','stage','date','brief','body']) field(key).value=entry[key];
  entry.checks.forEach((c,i)=>{field(`check${i}`).checked=c;});
  baseline=JSON.stringify(values()); $('editor-title').textContent=item?`编辑文章 · v${item.version}`:'新建选题'; $('remove').hidden=!item;
  prepareAfterSave=false; adopted=false; suggestionMode=undefined;
  editorError(); aiText=''; aiRoot=undefined; $('ai-mode').value='titles'; $('ai-panel').open=false; aiStatus(''); showAI('');
  labelPrepare();
  aiEpoch++; aiCatalog=[]; aiSelected.clear(); $('ai-ref-search').value=''; $('ai-pick').hidden=true; $('ai-profile-status').textContent=''; paintReferenceChoices();
  editor.showModal(); field('title').focus();
}
function setSaving(v){saving=v;for(const name of ['save','remove','discard','close'])$(name).disabled=v;for(const input of form.querySelectorAll('input, textarea, select')) input.disabled=v;updateAI();}
function confirmAction(title, text, label, action){
  $('confirm-title').textContent=title; $('confirm-description').textContent=text; const b=$('confirm-action'); b.textContent=label;
  b.onclick=()=>{confirmation.close();void action();}; confirmation.showModal();
}
function closeEditor(){ if(saving)return; if(aiRequest){aiStatus('请先停止写作助手，或等待建议生成完成。'); $('ai-panel').open=true;return;}
  if(JSON.stringify(values())!==baseline) confirmAction('放弃未保存的修改？','返回可继续编辑，也可以放弃本次修改。','放弃修改',()=>editor.close()); else editor.close();
}
const goToPrep = id => location.assign(`/publish-prep?id=${encodeURIComponent(id)}`);
function labelPrepare(){ $('prepare-article').textContent=entry?.rev>0&&JSON.stringify(values())===baseline?'发布准备':'保存并预览'; }
form.addEventListener('input',labelPrepare);
$('prepare-article').onclick=()=>{
  if(saving||aiRequest||!entry)return;
  if(entry.rev>0 && JSON.stringify(values())===baseline){goToPrep(entry.id);return;}
  if(!form.reportValidity())return;
  prepareAfterSave=true; form.requestSubmit($('save'));
};
form.addEventListener('submit',async e=>{
  e.preventDefault(); const go=prepareAfterSave;prepareAfterSave=false;
  if(saving)return; if(aiRequest){aiStatus('请先停止写作助手，或等待建议生成完成。');return;}
  editorError();const article=values();if(!article.title.trim()){field('title').focus();editorError('请输入标题。');return;}
  setSaving(true);
  try{
    const {item}=await request({action:'save',id:entry.id,rev:entry.rev,article,source:adopted?'ai':'manual'});
    if(go){goToPrep(item.id);return;}
    const madeVersion=entry.rev>0&&item.version>entry.version;
    items=items.filter(x=>x.id!==item.id).concat(item); editor.close();render();notify(madeVersion?`已保存为 v${item.version}，旧版仍在版本历史。`:'已保存到本机。');
  }catch(err){editorError(err.message||'保存失败。');}finally{setSaving(false);}
});
$('remove').onclick=()=>{if(saving||aiRequest)return;confirmAction('删除这篇文章？','这篇稿件、所有历史版本、配图、排期和清单都会从本机移除，无法撤销。已导出文件和公众号后台内容不受影响。','删除文章',async()=>{
  setSaving(true);editorError();try{await request({action:'remove',id:entry.id,rev:entry.rev});items=items.filter(x=>x.id!==entry.id);editor.close();render();notify('已删除文章。');}catch(e){editorError(e.message||'删除失败。');}finally{setSaving(false);}
});};
$('keep').onclick=()=>confirmation.close(); $('new').onclick=()=>openEditor(); $('close').onclick=closeEditor; $('discard').onclick=closeEditor;
editor.addEventListener('cancel',e=>{e.preventDefault();closeEditor();});
$('retry').onclick=load;
$('search').oninput=renderList; $('filter').onchange=()=>{renderList();preserveView();};
function setPage(p){page=p;render();preserveView();}
$('list-tab').onclick=()=>setPage('list'); $('calendar-tab').onclick=()=>setPage('calendar');
function shift(n){month=n?new Date(month.getFullYear(),month.getMonth()+n,1):monthStart();renderCalendar();preserveView();}
$('prev').onclick=()=>shift(-1);$('next').onclick=()=>shift(1);$('today').onclick=()=>shift(0);

$('generate').onclick=async()=>{
  const agent=window.miniapp?.agent; if(aiRequest||saving)return;
  if(!agent?.run){aiStatus('当前环境不支持 AI 写作。你仍可在工作台手动写稿。');return;}
  const {title,brief,body}=values();const mode=$('ai-mode').value;
  if((mode==='rewrite'&&!body.trim())||(mode!=='rewrite'&&!title.trim()&&!brief.trim())){aiStatus(mode==='rewrite'?'请先输入要改写的正文。':'请先输入标题或选题备注。');return;}
  const requestId=crypto.randomUUID(); aiRequest=requestId;aiText='';aiRoot=undefined;showAI(''); aiStatus('正在读取本机写作资料…'); updateAI();
  let lookupFailed=false;
  try{
    aiLookup=new AbortController();
    let context;
    try { context=await writingRequest('/api/writing-context',{ids:[...aiSelected.keys()]},aiLookup.signal); }
    catch(e){ lookupFailed=true; throw e; }
    if(aiLookup.signal.aborted){aiStatus('已停止。');return;}
    aiLookup=undefined;
    const text=buildWritingPrompt(mode,{title,brief,body},context);
    aiStatus(context.profile?'正在按已保存的账号档案生成建议…':'正在生成建议…');
    const r=await agent.run({text,requestId},{onEvent(event){
      if(aiRequest!==requestId)return;
      if(event.type==='turn.started'){aiRoot=event.sessionId;updateAI();}
      if(event.type==='permission.requested'){
        // Writing has no authorized tool operations. Decline this out-of-scope request using its own IDs.
        void agent.reply({sessionId:event.sessionId,requestId:event.requestId,decision:'deny'}).catch(()=>{if(aiRequest===requestId)agent.cancel(requestId);});
      }
      if(event.type==='text.delta'){const live=$('ai-output').textContent;showAI((live+event.text).slice(0,60000));}
    }});
    aiRoot=r.sessionId||aiRoot;
    if(r.pendingQuestion){aiStatus('AI 请求了解更多信息。可查看 AI 会话，或补充选题备注后重新生成。');showAI('');}
    else if(r.status==='finished'&&r.text?.trim()){aiText=r.text.trim();suggestionMode=mode;showAI(aiText);aiStatus('建议已生成，尚未写入正文。');}
    else if(r.status==='aborted'){aiStatus('已停止。');showAI('');} else {aiStatus('未生成可用建议。可查看 AI 会话了解详情。');showAI('');}
  }catch(e){
    const problems={PERMISSION_DENIED:'AI 写作权限已关闭。可在此 Mini App 的插件设置中重新启用。',NOT_PERMITTED:'当前工作台无法调用 AI。',RESULT_UNKNOWN:'无法确认生成结果，请先查看 AI 会话。',CANCELLED:'已停止。',BUSY:'AI 正忙，请稍后再试。'};
    aiStatus(aiLookup?.signal.aborted?'已停止。':lookupFailed?`未启动 AI：${e?.message||'本机写作资料暂不可读。'}`:Object.hasOwn(problems,e?.code)?problems[e.code]:'生成失败。请检查 MCode 的模型设置后再试。');showAI('');
  }finally{aiRequest=undefined;aiLookup=undefined;updateAI();}
};
$('cancel-ai').onclick=()=>{if(aiRequest){if(aiLookup)aiLookup.abort();else window.miniapp?.agent?.cancel(aiRequest); aiStatus('正在停止…');}};
$('open-ai').onclick=async()=>{if(aiRoot)try{await window.miniapp.agent.open(aiRoot);}catch{aiStatus('当前无法打开 AI 会话。');}};
function adoptSuggestion(replace){
  const body=field('body'); if(!aiText||saving||aiRequest)return;
  const next=!replace&&body.value?(body.value+'\n\n'+aiText):aiText;
  if(next.length>body.maxLength){aiStatus('采用后超过正文长度上限，请手动选取部分建议。');return;}
  body.value=next;body.focus();adopted=true;aiText='';updateAI();labelPrepare();
  aiStatus(entry.rev>0?'已放入编辑器。保存后会建立新版本，原稿保留。':'已放入编辑器，点击「保存」后才会写入本机。');
}
$('apply-ai').onclick=()=>adoptSuggestion(false);
$('apply-rewrite').onclick=()=>adoptSuggestion(true);
void load();
