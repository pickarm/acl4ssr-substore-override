import {POLICIES,TYPES,RAW,LIVE_RAW,REPO,extractRuleInput,normalize,validate,importLines,overlaps} from './core.mjs?v=20261218-v2';
import {load,save} from './github.mjs?v=20261218-v2';
import {
  STORAGE_KEY,
  loginWithGitHub,
  normalizeAuth,
  loadStoredAuth,
  saveStoredAuth,
  clearStoredAuth,
  isTokenFresh,
  refreshAuthSession,
} from './oauth.mjs?v=20261218-v2';
import {CATALOG,CLIENTS,LOON,MIHOMO,describe,target} from './policies.mjs?v=20261218-v2';

const $=id=>document.getElementById(id);
let doc={version:1,rules:[]},base=null,auth=null,remember=true,dirty=false,busy=false,editing=null,refreshInFlight=null;
const currentToken=()=>auth?.token||'';
const isConnected=()=>Boolean(auth?.token||auth?.session);
const say=(text,error=false)=>{$('message').textContent=text;$('message').classList.toggle('error',error);};

function el(tag,text,cls){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e;}

function categoryOptions(select,all=false){
  select.replaceChildren();
  if(all){const o=el('option','所有分类');o.value='';select.append(o);}
  const sections=new Map();
  for(const [id,spec]of Object.entries(CATALOG)){
    if(!sections.has(spec.section)){const group=document.createElement('optgroup');group.label=spec.section;sections.set(spec.section,group);select.append(group);}
    const o=el('option',spec.label);o.value=id;sections.get(spec.section).append(o);
  }
}

function routingDescription(rule,client){return rule.type==='PROCESS-NAME'&&client!=='mihomo'?'不适用（进程规则仅同步 Clash/Mihomo）':describe(rule,client);}

function mappingControls(rule){
  for(const [client,groups]of Object.entries(CLIENTS)){
    const select=$(`target-${client}`);select.replaceChildren();
    const o=el('option',`跟随分类 → ${groups[CATALOG[rule.policy].targets[client]]}`);o.value='';select.append(o);
    for(const [id,label]of Object.entries(groups)){const option=el('option',label);option.value=id;select.append(option);}
    select.value=rule.targets?.[client]||'';
  }
  mappingSummary();
}

function editorRule(){return {type:$('rule-type').value,policy:$('rule-policy').value,targets:Object.fromEntries(Object.keys(CLIENTS).map(c=>[c,$(`target-${c}`).value]).filter(([,id])=>id))};}

function mappingSummary(){
  const rule=editorRule();
  for(const client of ['loon','shadowrocket'])$(`target-${client}`).disabled=rule.type==='PROCESS-NAME';
  $('mapping-summary').textContent=`Clash → ${routingDescription(rule,'mihomo')}；Loon → ${routingDescription(rule,'loon')}；小火箭 → ${routingDescription(rule,'shadowrocket')}。`;
  $('region-note').hidden=!['hk','jp','us','tw','sg','kr','netflix-nodes'].includes(target(rule,'mihomo'));
}

function update(){
  const connected=isConnected();
  document.querySelector('.panel').inert=busy;$('editor').inert=busy;$('bulk').inert=busy;
  $('publish').disabled=!dirty||busy||!base;$('reload').disabled=busy;
  $('connect').textContent=connected?(auth?.user?.login?`已连接 · ${auth.user.login}`:'已连接 · GitHub'):'连接 GitHub';
  $('quick-submit').textContent=connected&&base?'添加并同步':'加入草稿';
  $('save-draft').hidden=!(connected&&base);
  $('save-sync').textContent=connected&&base?'保存并同步到 GitHub':'保存到草稿';
  $('state').textContent=dirty?'有未保存的修改 · 保存后才同步设备':base?`已读取 · ${doc.updatedAt?new Date(doc.updatedAt).toLocaleString():'尚无修改'}`:'尚未读取成功';
  $('count').textContent=String(doc.rules.length);$('stats').replaceChildren();
  const warnings=overlaps(doc);$('warnings').hidden=!warnings.length;
  $('warnings').textContent=warnings.slice(0,4).join('；')+(warnings.length?'。不同策略的重叠规则在各客户端可能有不同的匹配结果，建议消除重叠。':'');
  for(const [label,count] of [['全部规则',doc.rules.length],['已启用',doc.rules.filter(r=>r.enabled).length],['Clash 可选分组',Object.keys(MIHOMO).length],['Loon 可选策略',Object.keys(LOON).length]]){
    const s=el('div','','stat');s.append(el('span',label),el('strong',String(count)));$('stats').append(s);
  }
  $('rows').replaceChildren();
  const q=$('search').value.trim().toLowerCase(),p=$('filter').value;
  const rows=doc.rules.filter(r=>(!p||r.policy===p)&&`${r.value} ${r.note} ${POLICIES[r.policy]} ${routingDescription(r,'mihomo')} ${routingDescription(r,'loon')}`.toLowerCase().includes(q));
  $('empty').hidden=rows.length>0;$('empty').querySelector('h3').textContent=doc.rules.length?'没有符合条件的规则':'从你的第一条规则开始';
  for(const r of [...rows].reverse()){
    const tr=el('tr','',r.enabled?'':'disabled-row');const goal=el('td',r.value,'target');goal.append(el('small',TYPES[r.type]));
    const policy=el('td','');policy.append(el('span',POLICIES[r.policy],`badge ${r.policy}`),el('small',`Clash → ${routingDescription(r,'mihomo')}`,'mapping-line'),el('small',`Loon → ${routingDescription(r,'loon')}`,'mapping-line'));
    const note=el('td',r.note||'—','note');note.title=r.note;const enabled=el('td','');const toggle=el('button',r.enabled?'已启用':'已停用','row-action');toggle.setAttribute('aria-label',`${r.enabled?'停用':'启用'} ${r.value}`);
    toggle.onclick=()=>{try{const next=structuredClone(doc);next.rules.find(x=>x.id===r.id).enabled=!r.enabled;doc=validate(next);changed();}catch(e){say(e.message,true);}};
    enabled.append(toggle);
    const actions=el('td','');const edit=el('button','编辑','row-action');edit.onclick=()=>openEditor(r);
    const del=el('button','删除','row-action delete');
    del.onclick=()=>{doc.rules=doc.rules.filter(x=>x.id!==r.id);changed();say(`已从草稿删除 ${r.value}；保存后同步。误删可重新读取或从修改历史恢复。`);};
    actions.append(edit,del);tr.append(goal,policy,note,enabled,actions);$('rows').append(tr);
  }
}

function changed(){dirty=true;update();}

function openEditor(r){
  editing=r?.id||null;
  $('editor-title').textContent=r?'编辑规则':'添加规则';
  $('rule-type').value=r?.type||'DOMAIN-SUFFIX';
  $('rule-value').value=r?.value||'';
  $('rule-policy').value=r?.policy||'direct';
  $('rule-note').value=r?.note||'';
  mappingControls(r||{policy:'direct'});
  $('editor').showModal();
}

async function ensureValidAuth({forceRefresh=false}={}){
  if(!auth)return null;
  if(!forceRefresh&&isTokenFresh(auth))return auth;
  if(!auth.session){
    if(forceRefresh||!isTokenFresh(auth)){auth=null;clearStoredAuth();update();return null;}
    return auth;
  }
  if(refreshInFlight)return refreshInFlight;
  const exec=async()=>{
    const latest=loadStoredAuth();
    if(latest&&latest.session&&latest.session!==auth.session&&isTokenFresh(latest)){
      auth=latest;update();return auth;
    }
    const sentSession=auth.session;
    try{
      const next=await refreshAuthSession(sentSession);
      auth=next;
      if(remember||loadStoredAuth())saveStoredAuth(next);
      update();
      return next;
    }catch(err){
      if(err?.reauth){
        const after=loadStoredAuth();
        if(after&&after.session&&after.session!==sentSession&&isTokenFresh(after)){
          auth=after;update();return auth;
        }
        auth=null;clearStoredAuth();update();
      }
      throw err;
    }
  };
  const promise=navigator.locks?.request?navigator.locks.request('rule-desk-auth-refresh',exec):exec();
  refreshInFlight=promise;
  try{return await promise;}
  finally{if(refreshInFlight===promise)refreshInFlight=null;}
}

async function refresh(){
  if(dirty&&!confirm('放弃当前未保存草稿，重新读取 GitHub？可先导出备份。'))return;
  busy=true;update();
  let notice='';
  try{
    if(auth&&!isTokenFresh(auth)&&auth.session){
      try{await ensureValidAuth();}
      catch(e){notice=e?.reauth?'原登录授权已过期，当前为只读模式；保存前请重新连接 GitHub。':'登录续期暂时受阻，已先读取公开规则，本地持久登录状态已保留。';}
    }
    let result;
    try{
      result=await load(currentToken());
    }catch(e){
      if(e?.status===401&&isConnected()){
        if(auth?.session){
          try{await ensureValidAuth({forceRefresh:true});result=await load(currentToken());}
          catch(re){notice=re?.reauth?'原登录授权已过期，当前为只读模式；保存前请重新连接 GitHub。':'登录续期暂时受阻，已读取公开规则。';result=await load('');}
        }else{
          auth=null;clearStoredAuth();
          notice='原访问令牌已过期，已清除并读取公开规则；保存前请重新连接。';
          result=await load('');
        }
      }else{throw e;}
    }
    base=result;doc=result.doc;dirty=false;
    if(notice)say(notice,false);
    else if(auth?.session)say(`已读取 GitHub，并已自动保持登录（${auth.user?.login||'pickarm'}）。`);
    else if(auth?.token)say('已读取 GitHub，当前已连接访问令牌，可直接编辑保存。');
    else say('已读取 GitHub。可以编辑；保存时需连接 GitHub。');
  }catch(e){
    say(`读取失败：${e.message}。请检查网络，或连接 GitHub 后重试。`,true);
  }finally{busy=false;update();}
}

async function publishNow(){
  if(!base){say('尚未读取 GitHub 规则源，请先点击“重新读取”。',true);return false;}
  let active=null;
  try{active=await ensureValidAuth();}
  catch(e){
    if(e?.reauth){say(`登录授权已失效：${e.message}；草稿仍保留。`,true);$('auth').showModal();return false;}
    say(`登录续期暂时失败：${e.message}；草稿仍保留，请稍后重试。`,true);return false;
  }
  if(!active?.token){$('auth').showModal();return false;}
  busy=true;update();say('正在将规则源与订阅文件一起保存到 GitHub…');
  try{
    let result;
    try{result=await save(doc,active.token,base);}
    catch(e){
      if(e?.status===401&&auth?.session){
        active=await ensureValidAuth({forceRefresh:true});
        result=await save(doc,active.token,base);
      }else{
        if(e?.status===401&&!auth?.session){auth=null;clearStoredAuth();}
        throw e;
      }
    }
    base=result;doc=result.doc;dirty=false;
    say('已保存到 GitHub！如果客户端已切换极速地址，现在刷新规则即可立即生效。');
    return true;
  }catch(e){
    say(`保存失败：${e.message}；草稿仍保留，可导出备份。`,true);
    return false;
  }finally{busy=false;update();}
}

function applyEditorRule(){
  const type=$('rule-type').value;
  const {value,extracted}=extractRuleInput($('rule-value').value,type);
  if(extracted)$('rule-value').value=value;
  const old=doc.rules.find(r=>r.id===editing);
  const r=normalize({...old,...editorRule(),type,value,note:$('rule-note').value});
  const next={...doc,rules:editing?doc.rules.map(x=>x.id===editing?r:x):[...doc.rules,r]};
  doc=validate(next);
  changed();
  $('editor').close();
  return {r,extracted};
}

$('rule-value').addEventListener('blur',()=>{
  const {value,extracted}=extractRuleInput($('rule-value').value,$('rule-type').value);
  if(extracted)$('rule-value').value=value;
});

$('save-draft').onclick=()=>{
  try{
    const {r,extracted}=applyEditorRule();
    say(extracted?`已自动提取域名 ${r.value} 并加入草稿，点击“保存到 GitHub”同步。`:'已加入草稿，点击“保存到 GitHub”同步。');
  }catch(e){alert(e.message);}
};

$('rule-form').onsubmit=async e=>{
  e.preventDefault();
  let applied;
  try{applied=applyEditorRule();}catch(err){alert(err.message);return;}
  if(isConnected()&&base){await publishNow();}
  else{say(applied.extracted?`已自动提取域名 ${applied.r.value} 并加入草稿，点击“保存到 GitHub”同步。`:'已加入草稿，点击“保存到 GitHub”同步。');}
};

$('quick-add').onsubmit=async e=>{
  e.preventDefault();
  const policy=$('quick-policy').value;
  const {value,extracted}=extractRuleInput($('quick-value').value,'DOMAIN-SUFFIX');
  try{
    const r=normalize({type:'DOMAIN-SUFFIX',value,policy,note:''});
    doc=validate({...doc,rules:[...doc.rules,r]});
    $('quick-value').value='';
    changed();
    if(isConnected()&&base){await publishNow();}
    else{say(extracted?`已自动提取域名 ${r.value} 并加入草稿，请保存。`:`已将 ${r.value} 加入草稿，请点击“保存到 GitHub”。`);}
  }catch(err){say(err.message,true);}
};

for(const id of ['add','empty-add'])$(id).onclick=()=>openEditor();
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>$(b.dataset.close).close());
$('search').oninput=update;$('filter').onchange=update;$('reload').onclick=refresh;
$('connect').onclick=()=>{$('remember').checked=remember;$('auth').showModal();};

$('github-login').onclick=async()=>{
  $('github-login').disabled=true;
  try{
    const result=await loginWithGitHub();
    remember=$('remember').checked;
    const expiresAt=Number.isFinite(result.expiresAt)?result.expiresAt:(Number.isFinite(result.expiresIn)&&result.expiresIn>0?Date.now()+result.expiresIn*1000:null);
    auth=normalizeAuth({mode:'oauth',token:result.token,session:result.session||null,expiresAt,sessionExpiresAt:Number.isFinite(result.sessionExpiresAt)?result.sessionExpiresAt:null,user:result.user});
    if(remember)saveStoredAuth(auth);else clearStoredAuth();
    $('token').value='';$('auth').close();
    if(auth.session&&remember)say(`已通过 GitHub 登录（${result.user.login}），已开启长期保持登录与自动续期。`);
    else if(remember)say(`已通过 GitHub 登录（${result.user.login}）。当前后端尚未开启自动续期，短期内有效。`);
    else say(`已通过 GitHub 登录（${result.user.login}），仅在当前页面有效。`);
    if(!base)await refresh();else update();
  }catch(e){say(e.message,true);}
  finally{$('github-login').disabled=false;}
};

$('token-link').href='https://github.com/settings/personal-access-tokens/new?name=Rule%20Desk&description=Manage%20personal%20proxy%20rules';

$('authorize').onclick=async()=>{
  const candidate=$('token').value.trim();
  if(!candidate)return say('请填写 GitHub 访问令牌。',true);
  $('authorize').disabled=true;
  try{
    const {request}=await import('./github.mjs?v=20261218-v2');
    const repo=await request('',candidate);
    if(!repo.permissions?.push)throw Error('该令牌没有此仓库的写权限');
    remember=$('remember').checked;
    auth=normalizeAuth({mode:'pat',token:candidate,session:null,expiresAt:null,sessionExpiresAt:null,user:null});
    if(remember)saveStoredAuth(auth);else clearStoredAuth();
    $('token').value='';$('auth').close();
    say(remember?'GitHub 已连接，访问令牌已保存在当前浏览器。':'GitHub 已连接，凭据仅在当前页面内存中保存。');
    if(!base)await refresh();else update();
  }catch(e){alert(e.message);}
  finally{$('authorize').disabled=false;}
};

$('disconnect').onclick=()=>{
  auth=null;$('token').value='';clearStoredAuth();$('auth').close();update();
  say('已退出登录并清除本浏览器保存的凭据。');
};

$('publish').onclick=publishNow;
$('import').onclick=()=>$('bulk').showModal();

$('do-import').onclick=()=>{
  try{
    const text=$('bulk-text').value.trim();
    if(!text)throw Error('请粘贴要导入的规则');
    const incoming=text.startsWith('{')?validate(JSON.parse(text)).rules:importLines(text,$('bulk-policy').value);
    const next=validate({...doc,rules:[...doc.rules,...incoming]});
    doc=next;changed();$('bulk').close();$('bulk-text').value='';
    say(`已导入 ${incoming.length} 条到草稿，请保存到 GitHub。`);
  }catch(e){alert(e.message);}
};

$('export').onclick=()=>{
  const blob=new Blob([JSON.stringify(doc,null,2)+'\n'],{type:'application/json'});
  const url=URL.createObjectURL(blob);const a=document.createElement('a');
  a.href=url;a.download=`personal-rules-${new Date().toISOString().slice(0,10)}.json`;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);say('已导出当前草稿备份。');
};

function linkRow(parent,label,url){
  const row=el('div','','link-row'),input=document.createElement('input');
  input.value=url;input.readOnly=true;input.setAttribute('aria-label',label);
  const copy=el('button','复制','outline');
  copy.onclick=async()=>{try{await navigator.clipboard.writeText(url);copy.textContent='已复制';}catch{input.select();say('请手动复制已选中的地址。');}};
  row.append(input,copy);$(parent).append(row);
}

const linkClient=document.createElement('select'),linkGroup=document.createElement('select'),linkUrl=el('div','');
linkClient.setAttribute('aria-label','订阅客户端');linkGroup.setAttribute('aria-label','订阅分组');linkUrl.id='selected-rule-link';
for(const [id,label]of Object.entries({mihomo:'Clash / Mihomo',loon:'Loon',shadowrocket:'小火箭'})){const o=el('option',label);o.value=id;linkClient.append(o);}
$('rule-links').append(linkClient,linkGroup,linkUrl);

function currentBaseUrl(){return $('link-source').value==='raw'?RAW:LIVE_RAW;}
function showLink(){linkUrl.replaceChildren();linkRow(linkUrl.id,'所选分组订阅地址',`${currentBaseUrl()}/${linkClient.value}/${linkGroup.value}.list`);}
function groupLinks(){linkGroup.replaceChildren();for(const [id,label]of Object.entries(CLIENTS[linkClient.value])){const o=el('option',label);o.value=id;linkGroup.append(o);}showLink();}
function renderLinks(){
  const prefix=currentBaseUrl();
  $('loon-link').replaceChildren();
  linkRow('loon-link','Loon 接入片段',`${prefix}/loon-snippet.conf`);
  $('loon-link').append($('loon-migration').content.cloneNode(true));
  $('sr-link').replaceChildren();
  linkRow('sr-link','Shadowrocket 接入片段',`${prefix}/shadowrocket-snippet.conf`);
  showLink();
}

$('link-source').onchange=renderLinks;
linkClient.onchange=groupLinks;linkGroup.onchange=showLink;
groupLinks();renderLinks();

for(const id of ['subscriptions','setup'])$(id).onclick=()=>$('links').showModal();
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});
window.addEventListener('storage',e=>{if(e.key===STORAGE_KEY){auth=loadStoredAuth();update();}});

categoryOptions($('quick-policy'));$('quick-policy').value='proxy';
categoryOptions($('rule-policy'));categoryOptions($('bulk-policy'));categoryOptions($('filter'),true);
$('rule-type').onchange=mappingSummary;
$('rule-policy').onchange=()=>mappingControls(editorRule());
for(const client of Object.keys(CLIENTS))$(`target-${client}`).onchange=mappingSummary;

function boot(){
  const stored=loadStoredAuth();
  if(stored){auth=stored;remember=true;}
  refresh();
}
boot();
