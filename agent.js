// 行程助手：在浏览器里用 Anthropic 官方 SDK 直接调用 Claude，让它通过工具修改页面上的行程。
// 这个网站没有后端，所以密钥由每个使用者自己填写，只保存在他自己浏览器的 localStorage 里。
import { DAYS, CATS, MEALS, SLOTS } from './data.js?v=20261129a';

const SDK_URL = 'https://esm.sh/@anthropic-ai/sdk@1.14.0';
const MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const LS_KEY = 'cancun-agent-key';
const MAX_STEPS = 10;

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

let api = null;                 // planner functions handed over by app.js
let Anthropic = null, client = null, clientFactory = null;
let SYSTEM = '', TOOLS = [];
let messages = [];              // API transcript. Append-only: assistant turns carry thinking blocks that must go back unchanged.
let seenSig = null;             // signature of the plan the model has already been shown
let useFallbacks = true;
let busy = false, abortCtl = null, showSettings = false;
let undo = null;                // { entry, before, sigAfter } for the latest turn that changed the plan
const log = [];                 // what the chat shows: { role, text, actions, pending, error, changed, undone }

const getKey = () => { try { return localStorage.getItem(LS_KEY) || ''; } catch (e) { return ''; } };
const setKey = v => { try { if (v) localStorage.setItem(LS_KEY, v); else localStorage.removeItem(LS_KEY); } catch (e) { /* storage unavailable */ } client = null; };
const ready = () => !!(getKey() || clientFactory);

// ---------- prompt and tools (built once, byte-stable so the prompt cache can hit) ----------
function buildSystem() {
  const { acts, venues, out } = api.catalog();
  const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const shut = s => (s.closed && s.closed.length) ? `｜${s.closed.map(n => wd[n]).join('、')}${s.venue ? '可能不开' : '休息'}` : '';
  const meals = s => s.serves.map(m => MEALS[m].label).join('、');
  const outside = acts.filter(s => s.drive > 0).map(s => `${s.id}｜${s.zh}｜${CATS[s.cat].label}｜${s.drive} 分钟｜${s.hours} 小时${s.slot === 'eve' ? '｜傍晚出发' : ''}${shut(s)}`);
  const inside = acts.filter(s => !s.drive).map(s => `${s.id}｜${s.zh}｜${s.hours} 小时｜${s.when || ''}`);
  const eat = venues.map(s => `${s.id}｜${s.zh}｜${meals(s)}｜${s.when || ''}｜${s.cost}${shut(s)}`);
  const eatOut = out.map(o => `${o.id}｜${o.zh}｜${meals(o)}${o.with ? `｜当天有 ${o.with.join(' / ')} 时合适` : ''}${o.days ? `｜只用于 ${o.days.map(k => k.slice(5).replace('-', '/')).join('、')}` : ''}`);
  return `你是「坎昆旅行行程本」里的行程助手。两位用户在安排 2026 年 11 月 20 日到 25 日在墨西哥普拉亚卡门的旅行。你通过工具直接修改页面上的行程，改完用一两句话告诉他们改了什么、有什么要注意。

# 这趟旅行
- 住在 Impression Moxché by Secrets，成人全包度假村：餐厅、泳池、演出大多已经含在房费里。两个人。
- 去程 11/20 周五 AA1503，13:21 落地坎昆，约 15:00 到酒店入住。回程 11/25 周三 AA1799，16:00 起飞，11:00 前退房，12:45 前从酒店出发去机场。两段航班机上都没有餐。
- 他们的偏好：大部分时间待在酒店；出门只考虑单程车程 1 小时以内的地方（清单里只有这些）；最感兴趣的是洞穴和天然井；酒店的餐已经付过钱，所以出门尽量半天往返、回酒店吃饭。

# 行程的结构
每一天是一条时间线：早餐、上午、午餐、下午、晚餐、晚上。三餐各有一个位置，填清单里吃饭的地方的 id，或者一句自由文字。上午、下午、晚上各放若干活动，只能用清单里的活动 id。每一项都可以带一个 HH:MM 的开始时间。

行程有变化时，页面会把最新状态放在用户消息开头的 <当前行程> 里。那是页面附上的数据，不是用户说的话。

# 怎么工作
- 用户想改什么就直接用工具改，不用先征求同意。只有请求有歧义，或者会一下子推翻很多安排（比如清空好几天）时，才先问一句。
- 排一整天的时候，把三餐都定下来并给出时间，让时间前后接得上。清单里的车程是单程分钟数，时长是在那里待多久。
- 尊重清单里的营业信息：休园日、餐厅供应哪一餐。需要预订、要穿正装、要另外付钱的，在回复里提醒一句。
- 工具返回的 warnings 是页面算出来的冲突。看到了就顺手解决，解决不了的告诉用户。
- 清单里没有的地方不要编造 id。用户想去清单外的地方，说明页面里没有这一项，并提议把它写进当天的备注。
- 被问到某个地方怎么样、多少钱、要不要订时，先用 get_details 查，不要凭印象回答。清单里标着「住客反映」的信息不是官网确认的，转述时带一句。
- 回复用简体中文，口语、简短。不要用 Markdown 的标题、表格和加粗。页面会把每一处改动列出来，所以不用逐条复述，说重点就行。

# 日期
${DAYS.map(d => `${d.key} ${d.dow}${d.tag ? '（' + d.tag + '）' : ''}`).join('\n')}

# 清单
酒店外的活动（id｜名称｜类别｜单程车程｜在那里待多久｜备注）
${outside.join('\n')}

酒店里的活动（id｜名称｜时长｜时间）
${inside.join('\n')}

酒店里吃饭的地方（id｜名称｜供应哪几餐｜时间｜费用｜备注）
${eat.join('\n')}

不在酒店餐厅吃的选项（id｜名称｜可用于哪几餐｜备注）
${eatOut.join('\n')}`;
}
function buildTools() {
  const day = { type: 'string', enum: DAYS.map(d => d.key), description: '日期，YYYY-MM-DD' };
  const time = { type: 'string', description: '开始时间，24 小时制 HH:MM，比如 08:30' };
  const mealSpec = label => ({ type: 'object', description: `${label}。venue 填清单里吃饭的地方的 id，或者一句中文自由文字；空字符串表示清空这一餐`, properties: { venue: { type: 'string' }, time }, required: ['venue'] });
  const actList = label => ({ type: 'array', description: `${label}的活动，按先后顺序。传了就整个替换这个时段，空数组表示清空`, items: { type: 'object', properties: { id: { type: 'string', description: '清单里的活动 id' }, time }, required: ['id'] } });
  return [
    { name: 'get_plan', description: '读取六天行程的最新状态。行程有变化时页面会随用户的话一起附上，通常不需要调用；只有怀疑手里的状态过期时才用。', input_schema: { type: 'object', properties: {} } },
    { name: 'get_details', description: '查清单里某几项的完整信息：介绍、费用、小贴士、营业时间、信息是否来自官网。回答「那里怎么样」「要不要预订」「贵不贵」这类问题之前先查。', input_schema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, description: '清单里的 id，一次最多 8 个' } }, required: ['ids'] } },
    { name: 'set_day', description: '一次改好某一天的若干部分，适合排一整天或者重排一天。只传要改的字段，没传的保持原样。有任何一处不合法（id 不存在、餐厅不供应那一餐等），这一天就完全不改，并返回原因。', input_schema: { type: 'object', properties: { day, breakfast: mealSpec('早餐'), lunch: mealSpec('午餐'), dinner: mealSpec('晚餐'), morning: actList('上午'), afternoon: actList('下午'), evening: actList('晚上'), note: { type: 'string', description: '当天备注，整段替换' } }, required: ['day'] } },
    { name: 'set_meal', description: '只改某一天的某一餐。', input_schema: { type: 'object', properties: { day, meal: { type: 'string', enum: ['breakfast', 'lunch', 'dinner'] }, venue: { type: 'string', description: '吃饭的地方的 id，或一句中文自由文字；空字符串表示清空' }, time }, required: ['day', 'meal', 'venue'] } },
    { name: 'add_activity', description: '把一个活动加进某一天的上午、下午或晚上。这一天里已经有它的话，会挪到新的时段。', input_schema: { type: 'object', properties: { day, id: { type: 'string', description: '清单里的活动 id' }, slot: { type: 'string', enum: ['morning', 'afternoon', 'evening'] }, time }, required: ['day', 'id', 'slot'] } },
    { name: 'remove_activity', description: '把一个活动从某一天拿掉。', input_schema: { type: 'object', properties: { day, id: { type: 'string', description: '清单里的活动 id' } }, required: ['day', 'id'] } },
    { name: 'set_note', description: '改某一天的备注（整段替换）。清单里没有的地方、预订号、提醒事项都写在这里。', input_schema: { type: 'object', properties: { day, text: { type: 'string' } }, required: ['day', 'text'] } },
  ];
}

// ---------- Claude ----------
async function getClient() {
  if (clientFactory) return clientFactory();
  if (!Anthropic) { const mod = await import(SDK_URL); Anthropic = mod.default || mod.Anthropic; }
  // dangerouslyAllowBrowser: the key belongs to the person at this browser, who typed it in themselves; it is never shipped with the site.
  if (!client) client = new Anthropic({ apiKey: getKey(), dangerouslyAllowBrowser: true });
  return client;
}
async function createMessage(c) {
  const params = {
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    cache_control: { type: 'ephemeral' },                                              // caches the growing conversation
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],    // and the catalogue on its own, so a new chat still hits
    tools: TOOLS,
    messages,
  };
  const opts = { signal: abortCtl.signal };
  if (useFallbacks) {
    // If a safety classifier declines the request, the API re-runs it on a fallback model inside the same call.
    try { return await c.beta.messages.create({ ...params, betas: [FALLBACK_BETA], fallbacks: 'default' }, opts); }
    catch (err) {
      // Where the beta is not available the request is a 400; carry on without it instead of leaving the assistant unusable.
      if (!(Anthropic && err instanceof Anthropic.BadRequestError) || abortCtl.signal.aborted) throw err;
      useFallbacks = false;
    }
  }
  return c.messages.create(params, opts);
}
function explain(err) {
  if (abortCtl && abortCtl.signal.aborted) return '已停止。';
  const A = Anthropic;
  if (A) {
    if (err instanceof A.AuthenticationError) return '这个 API 密钥无效或已经停用。点右上角的设置重新填写。';
    if (err instanceof A.PermissionDeniedError) return '这个密钥没有使用该模型的权限。';
    if (err instanceof A.RateLimitError) return '请求太频繁，或者账户的额度用完了。稍后再试。';
    if (err instanceof A.BadRequestError) return '请求没有被接受：' + err.message;
    if (err instanceof A.InternalServerError) return 'Claude 的服务暂时繁忙，过一会儿再试。';
    if (err instanceof A.APIConnectionError) return '连不上 Anthropic 的服务器，检查一下网络。';
    if (err instanceof A.APIError) return err.type === 'billing_error' ? '账户余额不足，需要到 Anthropic 控制台充值。' : `出错了（${err.status || '未知'}）：${err.message}`;
  }
  return '出错了：' + ((err && err.message) || err);
}
function runTool(name, input, entry) {
  const a = input && typeof input === 'object' ? input : {};
  const md = k => { const d = DAYS.find(x => x.key === k); return d ? d.md : String(k); };
  const done = (label, key) => { entry.actions.push(label); return { ok: true, day: api.view(key) }; };
  switch (name) {
    case 'get_plan': return { days: api.viewAll() };
    case 'get_details': return { items: api.details((Array.isArray(a.ids) ? a.ids : []).slice(0, 8).map(String)) };
    case 'set_day': { const r = api.setDay(a.day, a); if (r.error) return r; r.did.forEach(x => entry.actions.push(`${md(a.day)} ${x}`)); return { ok: true, day: api.view(a.day) }; }
    case 'set_meal': { const r = api.setMeal(a.day, a.meal, a.venue, a.time); return r.error ? r : done(`${md(a.day)} ${MEALS[r.meal].label} → ${r.name || '清空'}`, a.day); }
    case 'add_activity': { const r = api.addActivity(a.day, a.id, a.slot, a.time); return r.error ? r : done(`${md(a.day)} ${SLOTS[r.slot].label} ＋ ${r.name}`, a.day); }
    case 'remove_activity': { const r = api.removeActivity(a.day, a.id); return r.error ? r : done(`${md(a.day)} － ${r.name}`, a.day); }
    case 'set_note': { const r = api.setNote(a.day, a.text); return r.error ? r : done(`${md(a.day)} 备注已更新`, a.day); }
    default: return { error: `没有 ${name} 这个工具` };
  }
}
async function send(text) {
  text = String(text || '').trim();
  if (!text || busy || !ready()) return;
  log.push({ role: 'user', text });
  const entry = { role: 'assistant', text: '', actions: [], pending: '正在想…' };
  log.push(entry);
  busy = true; abortCtl = new AbortController(); undo = null; render();
  const before = api.exportPlan(), sigBefore = api.signature(), startLen = messages.length;
  const say = t => { entry.text = entry.text ? entry.text + '\n\n' + t : t; };
  let progressed = false;
  try {
    // Only attach the plan when the model has not seen this exact state; earlier messages are never rewritten.
    const ctx = sigBefore !== seenSig ? `<当前行程>\n${JSON.stringify(api.viewAll())}\n</当前行程>\n\n` : '';
    messages.push({ role: 'user', content: ctx + text });
    const c = await getClient();
    let step = 0;
    for (; step < MAX_STEPS; step++) {
      const res = await createMessage(c);
      // A refusal or a cut-off answer can stop in the middle of a tool call: never keep that turn or run its tools.
      if (res.stop_reason === 'refusal') { say('这个请求模型没有接，换个说法再试试。'); break; }
      if (res.stop_reason === 'max_tokens') { say('回答太长被截断了，把要求拆小一点再试。'); break; }
      messages.push({ role: 'assistant', content: res.content });
      progressed = true;
      const said = res.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
      if (said) say(said);
      if (res.stop_reason === 'pause_turn') continue;
      const calls = res.content.filter(b => b.type === 'tool_use');
      if (res.stop_reason !== 'tool_use' || !calls.length) break;
      entry.pending = '正在改行程…'; render();
      const results = calls.map(call => { const out = runTool(call.name, call.input, entry); return { type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out), ...(out && out.error ? { is_error: true } : {}) }; });
      api.flush();
      messages.push({ role: 'user', content: results });        // every result of this step goes back in one message
      entry.pending = '正在想…'; render();
    }
    if (step === MAX_STEPS) say('这次要改的步骤比较多，先停在这里。看看行程，没改完的再跟我说。');
    if (!entry.text && !entry.actions.length) entry.text = '（没有回复）';
  } catch (err) {
    entry.error = explain(err);
  }
  if (!progressed) messages.length = startLen;                   // nothing came back: drop the question so a retry starts clean
  const sigAfter = api.signature();
  if (progressed) seenSig = sigAfter;
  if (sigAfter !== sigBefore) { undo = { entry, before, sigAfter }; entry.changed = true; }
  entry.pending = null; busy = false; abortCtl = null;
  render();
}
function newChat() {
  if (busy) return;
  messages = []; log.length = 0; seenSig = null; undo = null; useFallbacks = true; showSettings = false;
  render();
}

// ---------- interface ----------
const ICON = {
  spark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>',
  fresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 0 1 13.7-5.7L20 8.5"/><path d="M20 4v4.5h-4.5"/><path d="M20 12a8 8 0 0 1-13.7 5.7L4 15.5"/><path d="M4 20v-4.5h4.5"/></svg>',
  key: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3M14 9l2 2"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};
const SUGGESTIONS = ['把每天的早中晚三餐都排齐，尽量不重复', '11/23 想整天待在酒店，帮我从早到晚排满', '哪天去 Río Secreto 最合适？帮我排进去', '最后一晚想吃顿好的，有什么推荐'];
const clean = t => String(t || '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, '');

function keyCard() {
  const card = el('div', 'agent-card');
  const key = getKey();
  if (key) {
    card.append(el('b', null, '助手设置'), el('p', null, `模型：Claude Opus 5.5。密钥已保存在这台设备上，尾号 ${key.slice(-4)}。`));
    const row = el('div', 'agent-row');
    const clear = el('button', 'btn danger', '清除密钥'); clear.type = 'button'; clear.dataset.agent = 'clear-key';
    const shut = el('button', 'btn', '收起'); shut.type = 'button'; shut.dataset.agent = 'settings';
    row.append(clear, shut); card.append(row);
    return card;
  }
  card.append(
    el('b', null, '先填一个 Claude API 密钥'),
    el('p', null, '助手用 Claude 来理解你说的话，然后直接改页面上的行程。这个网页没有自己的服务器，所以要用你自己的 Anthropic API 密钥，按用量计费，改一次行程大约几美分。'),
    el('p', null, '密钥只保存在这台设备的浏览器里，不会上传到行程的云端，朋友那边看不到，也用不了。你发的话和当前的行程会直接发给 Anthropic。'),
  );
  const form = el('form', 'agent-keyform'); form.id = 'agent-key-form';
  const input = el('input'); input.type = 'password'; input.id = 'agent-key'; input.placeholder = 'sk-ant-…'; input.autocomplete = 'off'; input.spellcheck = false; input.required = true;
  const save = el('button', 'btn primary', '保存'); save.type = 'submit';
  form.append(input, save);
  const link = el('a', null, '去 Anthropic 控制台创建密钥 ↗'); link.href = 'https://platform.claude.com/settings/keys'; link.target = '_blank'; link.rel = 'noopener';
  card.append(form, link);
  return card;
}
function welcome() {
  const box = el('div', 'agent-welcome');
  box.append(el('p', null, '想怎么改，直接说。我会改好页面上的行程，每一处改动都列出来，不满意可以一键撤销。'));
  const chips = el('div', 'agent-chips');
  for (const s of SUGGESTIONS) { const b = el('button', 'chip', s); b.type = 'button'; b.dataset.agent = 'suggest'; chips.append(b); }
  box.append(chips);
  return box;
}
function bubble(e) {
  if (e.role === 'user') return el('div', 'msg user', e.text);
  const box = el('div', 'msg bot');
  if (e.text) box.append(el('div', 'msg-text', clean(e.text)));
  if (e.actions.length) { const ul = el('ul', 'msg-acts'); for (const a of e.actions) ul.append(el('li', null, a)); box.append(ul); }
  if (e.pending) box.append(el('div', 'msg-pending', e.pending));
  if (e.error) box.append(el('div', 'msg-error', e.error));
  if (e.changed) {
    const live = undo && undo.entry === e && api.signature() === undo.sigAfter;
    const b = el('button', 'btn msg-undo', e.undone ? '已撤销' : '撤销这次修改'); b.type = 'button'; b.dataset.agent = 'undo';
    b.disabled = !live || !!e.undone || busy;
    if (!live && !e.undone) b.title = '之后行程又改过，不能一键撤销了';
    box.append(b);
  }
  return box;
}
function render() {
  const body = $('#agent-body'), form = $('#agent-form'); if (!body) return;
  const ok = ready();
  body.textContent = '';
  form.hidden = !ok;
  if (!ok || showSettings) body.append(keyCard());
  if (ok && !log.length) body.append(welcome());
  for (const e of log) body.append(bubble(e));
  const sendBtn = $('#agent-send'); sendBtn.textContent = busy ? '停止' : '发送';
  body.scrollTop = body.scrollHeight;
}
function toggle(open) {
  const panel = $('#agent'); panel.hidden = !open; $('#agent-fab').hidden = open;
  document.body.classList.toggle('agent-open', open);
  if (open) { render(); if (ready()) $('#agent-input').focus(); }
}
function mount() {
  const fab = el('button', 'fab'); fab.id = 'agent-fab'; fab.type = 'button'; fab.setAttribute('aria-label', '打开行程助手');
  fab.innerHTML = ICON.spark + '<span>助手</span>';
  const panel = el('aside', 'agent'); panel.id = 'agent'; panel.hidden = true; panel.setAttribute('aria-label', '行程助手');
  panel.innerHTML = `<header class="agent-head"><div class="agent-title"><b>行程助手</b><span>说一句话，直接帮你改行程</span></div>
    <div class="agent-tools"><button type="button" class="icon-btn" data-agent="new" title="新对话" aria-label="新对话">${ICON.fresh}</button><button type="button" class="icon-btn" data-agent="settings" title="密钥设置" aria-label="密钥设置">${ICON.key}</button><button type="button" class="icon-btn" data-agent="close" aria-label="关闭">${ICON.close}</button></div></header>
    <div class="agent-body" id="agent-body"></div>
    <form class="agent-form" id="agent-form"><textarea id="agent-input" rows="1" maxlength="2000" placeholder="比如：11/23 晚餐换成日料，七点"></textarea><button class="btn primary" type="submit" id="agent-send">发送</button></form>`;
  document.body.append(fab, panel);

  fab.addEventListener('click', () => toggle(true));
  panel.addEventListener('click', e => {
    const b = e.target.closest('[data-agent]'); if (!b) return;
    const a = b.dataset.agent;
    if (a === 'close') toggle(false);
    else if (a === 'new') newChat();
    else if (a === 'settings') { showSettings = !showSettings; render(); }
    else if (a === 'clear-key') { setKey(''); showSettings = false; newChat(); }
    else if (a === 'suggest') send(b.textContent);
    else if (a === 'undo' && undo && !busy) { const u = undo; undo = null; api.importPlan(u.before); u.entry.undone = true; seenSig = null; render(); }
  });
  panel.addEventListener('submit', e => {
    e.preventDefault();
    if (e.target.id === 'agent-key-form') { const v = $('#agent-key').value.trim(); if (v) { setKey(v); showSettings = false; render(); $('#agent-input').focus(); } return; }
    if (busy) { if (abortCtl) abortCtl.abort(); return; }
    const input = $('#agent-input'); const v = input.value; input.value = ''; input.style.height = '';
    send(v);
  });
  const input = panel.querySelector('#agent-input');
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); panel.querySelector('#agent-form').requestSubmit(); } });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden && !busy) toggle(false); });
}

export function initAgent(plannerApi) {
  api = plannerApi;
  SYSTEM = buildSystem();
  TOOLS = buildTools();
  mount();
}
// Tests and local previews can swap in a stand-in client so the whole loop runs without a key or a network call.
export function __setClientFactory(fn) { clientFactory = fn; client = null; render(); }
export const __debug = { system: () => SYSTEM, tools: () => TOOLS, transcript: () => messages };
