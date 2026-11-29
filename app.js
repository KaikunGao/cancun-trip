import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail, signOut, updateProfile } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { getFirestore, collection, doc, getDoc, setDoc, addDoc, updateDoc, onSnapshot, arrayUnion, arrayRemove } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js?v=20261129a';
import { HOTEL, DAYS, CATS, SITES as ALL_SITES, OUT_MEALS, MEALS, SLOTS, SUGGEST, PRESET_NAME, byId, outById } from './data.js?v=20261129a';
import { initAgent } from './agent.js?v=20261129a';

// 只考虑单程车程 1 小时以内的地方；更远的保留在 data.js 里但不在页面上出现
const MAX_DRIVE = 60;
const SITES = ALL_SITES.filter(s => s.drive <= MAX_DRIVE);
const ACTS = SITES.filter(s => !s.venue);      // 可以排进上午 / 下午 / 晚上的活动
const VENUES = SITES.filter(s => s.venue);     // 酒店里吃饭的地方，只能排进三餐
const MEAL_KEYS = ['b', 'l', 'd'], SLOT_KEYS = ['am', 'pm', 'eve'];

// ---------- helpers ----------
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDrive = m0 => { const m = Math.round(m0 / 5) * 5; return m === 0 ? '在酒店' : m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时${m % 60 ? ' ' + (m % 60) + ' 分' : ''}`; };
const fmtHours = h => `${h} 小时`;
const km = (a, b) => { const R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLon = (b.lon - a.lon) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s)); };
const outing = s => Math.round((s.hours + s.drive * 2 / 60) * 2) / 2;   // door-to-door hours, half-hour steps
const isHalf = s => s.drive > 0 && outing(s) <= 5.5;
const dayByKey = Object.fromEntries(DAYS.map(d => [d.key, d]));
const PALETTE = ['#0d8a86', '#a3622a', '#7a4fb3', '#2a74c2', '#bf355e', '#3f8a3c', '#c97a1f', '#2e7a4e'];
const colorFor = str => { let h = 0; for (const c of String(str || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; };
const initialOf = (name, email) => { const s = (name || email || '?').trim(); return s ? s[0].toUpperCase() : '?'; };
const lsGet = k => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage unavailable */ } };
let toastTimer = null;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2000); }
function copyText(text, okMsg) {
  const done = () => toast(okMsg);
  const fallback = () => { const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择文字'); } ta.remove(); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
}
function timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts; if (diff < 60e3) return '刚刚'; if (diff < 3600e3) return `${Math.round(diff / 60e3)} 分钟前`;
  const d = new Date(ts), now = new Date(); const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === now.toDateString() ? `今天 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// ---------- state ----------
// 每天一条时间线：早餐 → 上午 → 午餐 → 下午 → 晚餐 → 晚上。
// meals[m] 是餐厅 id（酒店餐厅或 OUT_MEALS）或一句自由文字；am / pm / eve 是活动 id；times 的 key 是 'b' / 'l' / 'd' 或活动 id。
const LS_PLAN = 'cancun-plan-v3', LS_UI = 'cancun-ui-v2';
const validTime = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const looksLikeId = v => /^[a-z]+(-[a-z0-9]+)+$/.test(v);
const mealOpt = v => (byId[v] && byId[v].venue) ? byId[v] : (outById[v] || null);   // null = 自由文字
const mealName = v => { const o = mealOpt(v); return o ? o.zh : v; };
const mealShort = v => { const o = mealOpt(v); return o ? (o.short || o.zh) : v; };
const emptyDay = () => ({ meals: { b: '', l: '', d: '' }, am: [], pm: [], eve: [], times: {}, note: '' });
const defaultSlot = (s, day) => (s.slot === 'eve' || s.dslot === 'eve') ? 'eve' : s.dslot ? s.dslot : (day.am.length ? 'pm' : 'am');
function normalizeDay(raw) {
  const day = emptyDay();
  if (Array.isArray(raw)) raw = { items: raw };          // 最早的格式：一天就是一个 id 列表
  if (!raw || typeof raw !== 'object') return day;
  const seen = new Set();
  const okAct = id => typeof id === 'string' && byId[id] && !byId[id].venue && !seen.has(id);
  const hasSlots = SLOT_KEYS.some(k => Array.isArray(raw[k]));
  if (hasSlots) for (const k of SLOT_KEYS) for (const id of (Array.isArray(raw[k]) ? raw[k] : [])) if (okAct(id)) { seen.add(id); day[k].push(id); }
  if (raw.meals && typeof raw.meals === 'object') for (const m of MEAL_KEYS) { const v = raw.meals[m]; if (typeof v === 'string') day.meals[m] = v.trim().slice(0, 60); }
  if (!hasSlots && Array.isArray(raw.items)) {            // 旧数据：餐厅挪进三餐，其余按顺序分到上午 / 下午 / 晚上
    for (const id of raw.items) {
      const s = typeof id === 'string' ? byId[id] : null; if (!s) continue;
      if (s.venue) { const m = [...s.serves].reverse().find(x => !day.meals[x]); if (m) day.meals[m] = id; }
      else if (okAct(id)) { seen.add(id); day[defaultSlot(s, day)].push(id); }
    }
  }
  if (raw.times && typeof raw.times === 'object') for (const k of Object.keys(raw.times).sort()) { const v = raw.times[k]; if (validTime(v) && ((MEAL_KEYS.includes(k) && day.meals[k]) || seen.has(k))) day.times[k] = v; }
  if (typeof raw.note === 'string') day.note = raw.note.slice(0, 2000);
  return day;
}
const emptyPlan = () => ({ days: Object.fromEntries(DAYS.map(d => [d.key, emptyDay()])), meta: {}, updatedAt: 0 });
const normalize = raw => {
  const p = emptyPlan();
  if (raw && typeof raw === 'object') {
    for (const d of DAYS) {
      const day = normalizeDay(raw.days && raw.days[d.key]);
      if (!day.note && raw.notes && typeof raw.notes[d.key] === 'string') day.note = raw.notes[d.key].slice(0, 2000);
      p.days[d.key] = day;
      const m = raw.meta && raw.meta[d.key];
      if (m && typeof m === 'object') p.meta[d.key] = { updatedAt: Number(m.updatedAt) || 0, updatedBy: typeof m.updatedBy === 'string' ? m.updatedBy : null };
    }
    p.updatedAt = Number(raw.updatedAt) || 0;
  }
  return p;
};
let plan = normalize(lsGet(LS_PLAN) || lsGet('cancun-plan-v2') || lsGet('cancun-plan-v1'));
let ui = Object.assign({ cat: 'all', sort: 'cat', unplanned: false, half: false, eve: false, open: null }, lsGet(LS_UI) || {});
const actsOf = key => SLOT_KEYS.flatMap(k => plan.days[key][k]);
const inDay = (key, id) => actsOf(key).includes(id) || MEAL_KEYS.some(m => plan.days[key].meals[m] === id);
const plannedDays = id => DAYS.filter(d => inDay(d.key, id));

// cloud state
let db = null, fbAuth = null, me = null, myEmail = null, tripId = null, tripDoc = null, dbReadOnly = false;
let members = {};            // uid -> { email, name, color, lastSeen }
let unsubDays = null, unsubTrip = null, unsubMembers = null, presenceTimer = null, saveTimer = null;
const configured = () => !!(firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId);
const memberByEmail = email => Object.values(members).find(m => m && m.email === email) || null;
const nameFor = email => { if (!email) return ''; if (email === myEmail && me && me.displayName) return me.displayName; const m = memberByEmail(email); return (m && m.name) || email.split('@')[0]; };
const isOnline = m => !!(m && Date.now() - (m.lastSeen || 0) < 90000);

// ---------- router ----------
const VIEWS = ['overview', 'plan', 'sites', 'hotel', 'people'];
function currentView() { const h = location.hash.replace('#', ''); return VIEWS.includes(h) ? h : 'overview'; }
function showView() {
  const v = currentView();
  $$('.view').forEach(s => { s.hidden = s.dataset.view !== v; });
  $$('.nav a, .tabbar a').forEach(a => { if (a.dataset.view === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  window.scrollTo({ top: 0 });
}
window.addEventListener('hashchange', showView);

// ---------- persistence: localStorage always, one Firestore document per day when signed in ----------
const sigOf = day => JSON.stringify([day.meals.b, day.meals.l, day.meals.d, day.am, day.pm, day.eve, Object.keys(day.times).sort().map(k => [k, day.times[k]]), day.note || '']);
const daySig = k => sigOf(plan.days[k]);
const lastSig = {}; DAYS.forEach(d => { lastSig[d.key] = daySig(d.key); });
const dirty = new Set();
function setSync(mode, text) { const s = $('#sync'); s.className = 'sync ' + mode; s.textContent = text; }
function pruneTimes(day) { const keep = new Set([...SLOT_KEYS.flatMap(k => day[k]), ...MEAL_KEYS.filter(m => day.meals[m])]); for (const k of Object.keys(day.times)) if (!keep.has(k)) delete day.times[k]; }
function commit() {
  const now = Date.now();
  for (const d of DAYS) { pruneTimes(plan.days[d.key]); const sig = daySig(d.key); if (sig !== lastSig[d.key]) { lastSig[d.key] = sig; plan.meta[d.key] = { updatedAt: now, updatedBy: myEmail }; dirty.add(d.key); } }
  plan.updatedAt = now;
  lsSet(LS_PLAN, plan);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(pushDirty, 600);
}
const writing = new Set(), queued = new Set();
async function pushDay(key) {
  if (!(db && tripId && me) || dbReadOnly) return;
  if (writing.has(key)) { queued.add(key); return; }
  writing.add(key);
  const meta = plan.meta[key] || {}, day = plan.days[key];
  // items 是给旧版页面看的扁平列表；新版只读 am / pm / eve / meals / times
  const body = { v: 3, am: [...day.am], pm: [...day.pm], eve: [...day.eve], meals: { ...day.meals }, times: { ...day.times }, items: actsOf(key), note: day.note || '', updatedAt: meta.updatedAt || Date.now(), updatedBy: meta.updatedBy || myEmail || null };
  try { await setDoc(doc(db, 'trips', tripId, 'days', key), body); dirty.delete(key); setSync('cloud', '已同步到云端'); }
  catch (e) {
    if (e && e.code === 'permission-denied') { dbReadOnly = true; setSync('local', '没有这份行程的编辑权限 · 改动只保存在本机'); }
    else setSync('cache', '云端暂时无法保存 · 已存本机');
  }
  writing.delete(key);
  if (queued.has(key)) { queued.delete(key); pushDay(key); }
}
function pushDirty() { for (const k of [...dirty]) pushDay(k); }
function applyRemoteDay(key, data) {
  const remote = normalizeDay(data);
  const updatedAt = Number(data.updatedAt) || 0, updatedBy = typeof data.updatedBy === 'string' ? data.updatedBy : null;
  const localAt = (plan.meta[key] && plan.meta[key].updatedAt) || 0;
  if (updatedAt < localAt) { if (!dbReadOnly) dirty.add(key); return false; }
  const same = daySig(key) === sigOf(remote);
  plan.meta[key] = { updatedAt, updatedBy };
  if (same) return false;
  plan.days[key] = remote; lastSig[key] = daySig(key); dirty.delete(key);
  return true;
}

// ---------- cloud: auth, trip, members ----------
const authMsg = e => ({
  'auth/invalid-credential': '邮箱或密码不对。第一次使用请点「注册新账号」。',
  'auth/wrong-password': '密码不对。',
  'auth/user-not-found': '这个邮箱还没注册，点「注册新账号」。',
  'auth/email-already-in-use': '这个邮箱已经注册过了，直接登录即可。',
  'auth/weak-password': '密码至少 6 位。',
  'auth/invalid-email': '邮箱格式不对。',
  'auth/too-many-requests': '尝试太多次了，稍后再试。',
  'auth/network-request-failed': '网络不通，稍后再试。',
})[e && e.code] || (e && e.message) || '出错了';

function connectCloud() {
  if (!configured()) { setSync('local', '云端未配置 · 保存在这台设备'); renderPeople(); renderSideFoot(); return; }
  try { const app = initializeApp(firebaseConfig); fbAuth = getAuth(app); db = getFirestore(app); }
  catch (e) { setSync('local', 'Firebase 配置有误 · 保存在这台设备'); renderPeople(); renderSideFoot(); return; }
  onAuthStateChanged(fbAuth, async user => {
    me = user; myEmail = user && user.email ? user.email.toLowerCase() : null;
    if (user) { try { await openTrip(); } catch (e) { setSync('local', '打开云端行程失败 · ' + (e.code || e.message || '')); } }
    else { closeTrip(); setSync('local', '未登录 · 保存在这台设备'); }
    renderPeople(); renderSideFoot(); renderNameBanner(); renderPlanner();
  });
}
async function openTrip() {
  closeTrip();
  const invRef = doc(db, 'invites', myEmail);
  let ids = [];
  try { const inv = await getDoc(invRef); if (inv.exists() && Array.isArray(inv.data().trips)) ids = inv.data().trips; } catch (e) { /* none yet */ }
  let found = null;
  for (const id of ids) { try { const t = await getDoc(doc(db, 'trips', id)); if (t.exists() && (t.data().members || []).includes(myEmail)) { found = t; break; } } catch (e) { /* not a member */ } }
  if (found) tripId = found.id;
  else {
    const ref = await addDoc(collection(db, 'trips'), { name: '坎昆旅行 2026.11.20–25', ownerUid: me.uid, ownerEmail: myEmail, members: [myEmail], createdAt: Date.now() });
    await setDoc(invRef, { trips: arrayUnion(ref.id) }, { merge: true });
    tripId = ref.id;
  }
  dbReadOnly = false;
  unsubTrip = onSnapshot(doc(db, 'trips', tripId), s => { tripDoc = s.exists() ? s.data() : null; renderPeople(); renderSideFoot(); }, () => {});
  let first = true;
  const timer = setTimeout(() => setSync('cache', '云端连接慢 · 先用本机版本'), 10000);
  unsubDays = onSnapshot(collection(db, 'trips', tripId, 'days'), qs => {
    if (!qs.metadata.fromCache) clearTimeout(timer);
    let changed = false;
    qs.docs.forEach(d => { if (plan.days[d.id] !== undefined) changed = applyRemoteDay(d.id, d.data() || {}) || changed; });
    if (changed) { lsSet(LS_PLAN, plan); renderAll(); }
    if (first && !qs.metadata.fromCache) {
      first = false;
      for (const x of DAYS) { if (!qs.docs.some(d => d.id === x.key) && daySig(x.key) !== sigOf(emptyDay())) { plan.meta[x.key] = plan.meta[x.key] || { updatedAt: plan.updatedAt || Date.now(), updatedBy: myEmail }; dirty.add(x.key); } }
    }
    if (dirty.size && !dbReadOnly) { clearTimeout(saveTimer); saveTimer = setTimeout(pushDirty, 300); }
    setSync(qs.metadata.fromCache ? 'cache' : 'cloud', qs.metadata.fromCache ? '同步中…' : '已同步到云端');
  }, () => { clearTimeout(timer); setSync('local', '云端不可用 · 保存在这台设备'); });
  // my member record doubles as presence: heartbeat every 30 s while the tab is visible
  beat(); presenceTimer = setInterval(beat, 30000);
  document.addEventListener('visibilitychange', beat);
  unsubMembers = onSnapshot(collection(db, 'trips', tripId, 'members'), qs => {
    members = {}; qs.docs.forEach(d => { members[d.id] = d.data(); });
    renderPeople(); renderSideFoot(); renderPlanner();
  }, () => {});
}
function beat() {
  if (!(db && tripId && me) || document.visibilityState !== 'visible') return;
  setDoc(doc(db, 'trips', tripId, 'members', me.uid), { email: myEmail, name: me.displayName || '', color: colorFor(myEmail), lastSeen: Date.now() }, { merge: true }).catch(() => {});
}
function closeTrip() {
  if (unsubDays) unsubDays(); if (unsubTrip) unsubTrip(); if (unsubMembers) unsubMembers();
  clearInterval(presenceTimer); document.removeEventListener('visibilitychange', beat);
  unsubDays = unsubTrip = unsubMembers = null; tripId = null; tripDoc = null; members = {};
}
async function saveName(name) {
  name = String(name || '').trim().slice(0, 20); if (!name || !me) return;
  try { await updateProfile(me, { displayName: name }); me = fbAuth.currentUser; beat(); toast(`用户名已设为 ${name}`); renderNameBanner(); renderPeople(); renderSideFoot(); renderPlanner(); }
  catch (e) { toast('保存用户名失败：' + (e.code || e.message)); }
}
async function invite(email) {
  email = String(email || '').trim().toLowerCase(); if (!email || !tripId) return;
  if (((tripDoc && tripDoc.members) || []).includes(email)) { toast('这个邮箱已经是成员了'); return; }
  try {
    await updateDoc(doc(db, 'trips', tripId), { members: arrayUnion(email) });
    await setDoc(doc(db, 'invites', email), { trips: arrayUnion(tripId) }, { merge: true });
    toast(`已邀请 ${email}，对方用这个邮箱注册登录即可`);
  } catch (e) { toast('邀请失败：' + (e.code || e.message)); }
}

// ---------- people view, side foot, name banner ----------
function renderPeople() {
  const box = $('#people-body'); if (!box) return;
  if (!configured()) { box.innerHTML = `<div class="card"><p class="status-line">云端登录还没配置，改动只保存在这台设备。</p></div>`; return; }
  if (!me) {
    box.innerHTML = `<div class="card auth">
      <p class="status-line">用邮箱登录后，两个人可以共同编辑同一份行程。</p>
      <form id="login-form" class="auth">
        <input type="email" id="login-email" placeholder="你的邮箱" autocomplete="email" required>
        <input type="password" id="login-pass" placeholder="密码（至少 6 位）" autocomplete="current-password" minlength="6" required>
        <div class="auth-actions"><button class="btn primary" type="submit">登录</button><button class="btn" type="button" data-act="signup">注册新账号</button><button class="btn" type="button" data-act="reset-pass">忘记密码</button></div>
        <p class="sub">第一次用先填邮箱和密码点「注册新账号」。登录后在这里输入朋友的邮箱邀请 TA。</p>
      </form></div>`;
    return;
  }
  const list = (tripDoc && Array.isArray(tripDoc.members)) ? tripDoc.members : [myEmail];
  const isOwner = !!(tripDoc && tripDoc.ownerUid === me.uid);
  const rows = list.map(email => {
    const m = email === myEmail ? { email, name: me.displayName || '', lastSeen: Date.now() } : memberByEmail(email);
    const name = email === myEmail ? (me.displayName || '你') : (m && m.name) || email.split('@')[0];
    const st = email === myEmail ? '<span class="st on"><span class="dot on"></span>在线（你）</span>'
      : !m ? '<span class="st">还没登录过</span>'
      : isOnline(m) ? '<span class="st on"><span class="dot on"></span>在线</span>' : `<span class="st"><span class="dot"></span>${esc(timeAgo(m.lastSeen))}在线</span>`;
    const remove = isOwner && email !== myEmail ? `<button class="x" data-act="remove-member" data-email="${esc(email)}" aria-label="移除">✕</button>` : '';
    return `<div class="member-row"><span class="avatar" style="--c:${colorFor(email)}">${esc(initialOf(name, email))}</span><div class="who"><b>${esc(name)}</b><span>${esc(email)}</span></div>${st}${remove}</div>`;
  }).join('');
  box.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h2 class="card-title">我的资料</h2>
        <div class="me" style="margin-bottom:12px"><span class="avatar" style="--c:${colorFor(myEmail)}">${esc(initialOf(me.displayName, myEmail))}</span><div class="who"><b>${esc(me.displayName || '还没有用户名')}</b><span class="sub">${esc(myEmail)}</span></div></div>
        <form id="profile-form" class="name-form"><input id="profile-name" maxlength="20" placeholder="用户名" value="${esc(me.displayName || '')}" autocomplete="nickname" required><button class="btn primary" type="submit">保存</button></form>
        <div class="auth-actions" style="margin-top:14px"><button class="btn" type="button" data-act="signout">退出登录</button></div>
      </div>
      <div class="card">
        <h2 class="card-title">成员</h2>
        <div id="members">${rows}</div>
        <form id="invite-form" class="invite-form"><input type="email" id="invite-email" placeholder="朋友的邮箱" autocomplete="off" required><button class="btn primary" type="submit">邀请</button></form>
        <p class="sub" style="margin-top:8px">对方用被邀请的邮箱注册并登录后，看到的就是这份行程。两人同时改同一天时，后保存的覆盖先保存的；改不同的天互不影响。</p>
      </div>
    </div>`;
}
function renderSideFoot() {
  const box = $('#side-foot'); if (!box) return;
  if (!configured() || !me) { box.innerHTML = `<a class="btn" href="#people">登录以共同编辑</a><p class="sub" style="opacity:.75;color:inherit">未登录时改动只保存在这台设备</p>`; return; }
  const others = ((tripDoc && tripDoc.members) || []).filter(e => e !== myEmail);
  const online = others.map(memberByEmail).filter(isOnline);
  const line = !others.length ? '还没有邀请同伴' : online.length ? `<span class="dot on"></span>${esc(nameFor(online[0].email))} 在线` : `<span class="dot"></span>${esc(nameFor(others[0]))} 不在线`;
  box.innerHTML = `<div class="me"><span class="avatar" style="--c:${colorFor(myEmail)}">${esc(initialOf(me.displayName, myEmail))}</span><div class="who"><b>${esc(me.displayName || myEmail)}</b><span>${line}</span></div></div><a class="btn" href="#people">同伴与设置</a>`;
}
let nameDismissed = false;
function renderNameBanner() {
  const b = $('#name-banner'); if (!b) return;
  b.hidden = !(configured() && me && !me.displayName && !nameDismissed);
}

// ---------- map ----------
const B = { lonMin: -87.9, lonMax: -86.55, latMin: 20.1, latMax: 21.2 }, MW = 900, MH = 780;
const P = (lat, lon) => [((lon - B.lonMin) / (B.lonMax - B.lonMin) * MW).toFixed(1), ((B.latMax - lat) / (B.latMax - B.latMin) * MH).toFixed(1)];
const poly = pts => pts.map(p => P(p[0], p[1]).join(',')).join(' ');
function renderMap() {
  const coastN = [[21.70, -88.75], [21.62, -88.60], [21.60, -88.20], [21.55, -87.95], [21.48, -87.70], [21.45, -87.45], [21.50, -87.25], [21.60, -87.08]];
  const coastE = [[21.52, -86.95], [21.45, -86.80], [21.25, -86.76], [21.14, -86.74], [21.03, -86.78], [20.93, -86.83], [20.85, -86.87], [20.76, -86.93], [20.70, -86.96], [20.63, -87.07], [20.58, -87.12], [20.50, -87.23], [20.39, -87.31], [20.32, -87.36], [20.21, -87.43], [20.10, -87.46], [19.95, -87.47], [19.95, -88.75]];
  const cozumel = [[20.59, -86.75], [20.52, -86.80], [20.42, -86.86], [20.30, -86.96], [20.27, -87.00], [20.32, -87.03], [20.42, -87.00], [20.51, -86.96], [20.57, -86.84]];
  const holbox = [[21.52, -87.42], [21.54, -87.28], [21.56, -87.15]];
  const mujeres = [[21.27, -86.75], [21.20, -86.72]];
  const road180 = [[21.05, -86.85], [20.98, -87.20], [20.90, -87.60], [20.78, -88.00], [20.72, -88.20], [20.69, -88.45], [20.68, -88.57]];
  const roadCoba = [[20.21, -87.46], [20.35, -87.60], [20.49, -87.73], [20.60, -87.95], [20.69, -88.20]];
  const labels = [[21.16, -86.85, '坎昆', 1], [20.63, -87.12, '普拉亚卡门', 1], [20.21, -87.50, '图卢姆（1 小时以外）', 0], [20.42, -86.80, '科苏梅尔', 0], [20.85, -86.84, '莫雷洛斯港', 0], [20.40, -87.36, '阿库马尔', 0], [20.50, -87.28, '阿文图拉斯港', 0]];
  let svg = `<svg viewBox="0 0 ${MW} ${MH}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="周边景点示意图">`;
  svg += `<polygon class="m-land" points="${poly([...coastN, ...coastE])}"/><polygon class="m-land" points="${poly(cozumel)}"/>`;
  svg += `<polyline class="m-land" points="${poly(holbox)}" stroke-width="5" stroke-linecap="round"/><polyline class="m-land" points="${poly(mujeres)}" stroke-width="4" stroke-linecap="round"/>`;
  svg += `<polyline class="m-road" points="${poly(road180)}"/><polyline class="m-road" points="${poly(roadCoba)}"/>`;
  for (const [lat, lon, t, big] of labels) { const [x, y] = P(lat, lon); svg += `<text class="m-label${big ? ' big' : ''}" x="${x}" y="${y}" text-anchor="${lon < -87.9 || lon > -86.9 && lat > 21 ? 'end' : 'start'}" dy="${big ? -10 : 14}">${t}</text>`; }
  for (const s of SITES) { if (!s.drive) continue; const [x, y] = P(s.lat, s.lon); svg += `<circle class="m-dot" data-id="${s.id}" cx="${x}" cy="${y}" r="5.5" fill="${CATS[s.cat].color}"><title>${esc(s.zh)} · 车程 ${fmtDrive(s.drive)}</title></circle>`; }
  const [hx, hy] = P(HOTEL.lat, HOTEL.lon);
  svg += `<path class="m-hotel" transform="translate(${hx} ${hy})" d="M0,-9 L2.6,-2.8 L9,-2.8 L3.8,1.2 L5.6,7.6 L0,3.8 L-5.6,7.6 L-3.8,1.2 L-9,-2.8 L-2.6,-2.8 Z"><title>酒店 · Impression Moxché</title></path><text class="m-label big" x="${hx}" y="${hy}" dx="12" dy="4">酒店</text>`;
  svg += `<g id="m-tip" style="display:none"><rect class="m-tip-bg" rx="4" height="20"/><text class="m-tip" dy="14" dx="6"></text></g></svg>`;
  $('#map').innerHTML = svg;
  $('#legend').innerHTML = Object.entries(CATS).filter(([k]) => k !== 'rest').map(([k, c]) => `<span style="--c:${c.color}">${c.label}</span>`).join('') + '<span style="--c:var(--sun)">★ 酒店</span>';
  const tip = $('#m-tip');
  $('#map').addEventListener('pointerover', e => { const d = e.target.closest('.m-dot'); if (!d) return; const s = byId[d.dataset.id];
    const t = tip.querySelector('text'); t.textContent = `${s.zh} · ${fmtDrive(s.drive)}`; tip.style.display = '';
    const w = t.getComputedTextLength() + 12; const x = Math.min(parseFloat(d.getAttribute('cx')) + 10, MW - w - 4), y = parseFloat(d.getAttribute('cy')) - 26;
    tip.querySelector('rect').setAttribute('width', w); tip.setAttribute('transform', `translate(${x} ${Math.max(y, 2)})`); });
  $('#map').addEventListener('pointerout', e => { if (e.target.closest('.m-dot')) tip.style.display = 'none'; });
}
function refreshMapDots() { $$('.m-dot').forEach(d => d.classList.toggle('planned', plannedDays(d.dataset.id).length > 0)); }

// ---------- site cards ----------
function renderFilters() {
  const chips = [['all', '全部', null], ...Object.entries(CATS).filter(([k]) => k !== 'rest' && SITES.some(s => s.cat === k)).map(([k, c]) => [k, c.label, c.color])];
  $('#filters').innerHTML = chips.map(([k, label, color]) => `<button class="chip" data-act="cat" data-cat="${k}" aria-pressed="${ui.cat === k}" ${color ? `style="--c:${color}"` : ''}>${color ? '<span class="sw"></span>' : ''}${label}</button>`).join('')
    + `<span class="spacer"></span>
       <button class="chip" data-act="flag" data-flag="half" aria-pressed="${ui.half}">半天可回酒店</button>
       <button class="chip" data-act="flag" data-flag="eve" aria-pressed="${ui.eve}">傍晚出发</button>
       <button class="chip" data-act="flag" data-flag="unplanned" aria-pressed="${ui.unplanned}">只看未安排</button>
       <select id="f-sort" aria-label="排序"><option value="cat" ${ui.sort === 'cat' ? 'selected' : ''}>按类别</option><option value="drive" ${ui.sort === 'drive' ? 'selected' : ''}>按车程</option><option value="hours" ${ui.sort === 'hours' ? 'selected' : ''}>按所需时间</option></select>`;
}
function visibleSites() {
  let list = SITES.filter(s => s.cat !== 'rest').filter(s => ui.cat === 'all' || s.cat === ui.cat);
  if (ui.unplanned) list = list.filter(s => plannedDays(s.id).length === 0);
  if (ui.half) list = list.filter(isHalf);
  if (ui.eve) list = list.filter(s => s.slot === 'eve' && s.drive > 0);
  const order = Object.keys(CATS);
  if (ui.sort === 'drive') list.sort((a, b) => a.drive - b.drive);
  else if (ui.sort === 'hours') list.sort((a, b) => a.hours - b.hours);
  else list.sort((a, b) => order.indexOf(a.cat) - order.indexOf(b.cat) || a.drive - b.drive);
  return list;
}
// six day buttons for an activity; a venue gets one button per day and meal it serves
function dayPickHtml(s) {
  if (s.venue) return `<div class="daypick meals" style="--cols:${s.serves.length === 1 ? 2 : s.serves.length}" role="group" aria-label="选择哪天哪一餐">${DAYS.map(d => s.serves.map(m => { const on = plan.days[d.key].meals[m] === s.id; const shut = s.closed && s.closed.includes(d.wd);
    return `<button data-act="toggle-meal" data-id="${s.id}" data-day="${d.key}" data-meal="${m}" aria-pressed="${on}" title="${shut ? esc(s.closedNote || '') : ''}"><span class="d">${d.md}</span><span class="w">${MEALS[m].label}${shut ? ' · 休' : ''}</span></button>`; }).join('')).join('')}</div>`;
  return `<div class="daypick" role="group" aria-label="选择日期">${DAYS.map(d => { const on = inDay(d.key, s.id); const shut = s.closed && s.closed.includes(d.wd);
    return `<button data-act="toggle" data-id="${s.id}" data-day="${d.key}" aria-pressed="${on}" title="${shut ? esc(s.closedNote || '') : ''}"><span class="d">${d.md}</span><span class="w">${d.dow}${d.tag ? ' · ' + d.tag : shut ? ' · 休' : ''}</span></button>`; }).join('')}</div>`;
}
function badgesHtml(s) {
  return DAYS.flatMap(d => s.venue ? MEAL_KEYS.filter(m => plan.days[d.key].meals[m] === s.id).map(m => `${d.md} ${MEALS[m].label[0]}`) : (inDay(d.key, s.id) ? [d.md] : []))
    .map(x => `<span class="pbadge">${x}</span>`).join('');
}
function cardHtml(s) {
  const c = CATS[s.cat]; const pd = plannedDays(s.id);
  const maps = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.q || s.en)}`;
  const open = ui.open === s.id;
  return `<article class="scard" id="card-${s.id}" style="--c:${c.color}">
    <div class="top"><div><div class="cat">${c.label}</div><h3>${esc(s.zh)}</h3><div class="en">${esc(s.en)}</div></div>
      <div class="planned-badges">${badgesHtml(s)}</div></div>
    <div class="meta">${s.drive ? `<span>车程 <b>${fmtDrive(s.drive)}</b></span>` : ''}<span>约 <b>${fmtHours(s.hours)}</b></span>${s.drive ? `<span>来回共 <b>${fmtHours(outing(s))}</b></span>` : ''}</div>
    <div class="meta"><span>费用 <b style="font-weight:400">${esc(s.cost)}</b></span></div>
    <p class="blurb">${esc(s.blurb)}</p>
    <div class="tagrow">${isHalf(s) ? '<span class="tag good">半天往返</span>' : ''}${s.slot === 'eve' && s.drive > 0 ? '<span class="tag good">傍晚出发</span>' : ''}${(s.tags || []).map(t => `<span class="tag">${esc(t)}</span>`).join('')}${s.closedNote ? `<span class="tag warn">${esc(s.closedNote)}</span>` : ''}${s.warn ? `<span class="tag warn">${esc(s.warn)}</span>` : ''}</div>
    ${s.tips && s.tips.length ? `<details class="more"><summary>详情 & 小贴士</summary><ul>${s.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul></details>` : ''}
    <div class="foot">
      <div class="links">${s.link ? `<a href="${s.link}" target="_blank" rel="noopener">官网 ↗</a>` : ''}<a href="${maps}" target="_blank" rel="noopener">地图 ↗</a></div>
      <button class="add" data-act="pick" data-id="${s.id}" aria-expanded="${open}">${pd.length ? '调整日期' : '加入行程'}</button>
    </div>
    ${open ? dayPickHtml(s) : ''}
  </article>`;
}
function renderCards() {
  const list = visibleSites();
  $('#cards').innerHTML = list.length ? list.map(cardHtml).join('') : `<div class="empty">这个筛选下没有景点了。</div>`;
  renderHotelTiles();
}
function tileHtml(s) {
  const pd = plannedDays(s.id); const open = ui.open === s.id;
  const inc = /^含|已含|含一次/.test(s.cost), extra = /加价|US\$/.test(s.cost);
  const kind = s.venue ? s.serves.map(m => MEALS[m].label).join(' · ') : (s.dslot === 'eve' ? '晚上' : '酒店活动');
  return `<article class="htile" id="card-${s.id}" style="--tone:${s.tone || 'var(--cat-rest)'}">
    <div class="cover"><svg aria-hidden="true"><use href="#p-${s.icon || 'umbrella'}"/></svg>
      <span class="kind">${kind}</span>
      <div class="badges">${badgesHtml(s)}</div></div>
    <div class="body">
      <h3>${esc(s.zh)}</h3>
      <div class="when">${esc(s.when || '')}${!s.venue && s.hours ? ` · 约 ${fmtHours(s.hours)}` : ''}</div>
      <div class="tagrow">${inc ? '<span class="tag good">含</span>' : ''}${extra ? '<span class="tag warn">加价</span>' : ''}${s.closedNote ? `<span class="tag warn">${esc(s.closedNote)}</span>` : ''}${s.verified === false ? '<span class="tag warn">官网未列 · 住客反映</span>' : s.verified === 'partial' ? '<span class="tag">部分细节待确认</span>' : ''}</div>
      <div class="cost" title="${esc(s.cost)}">${esc(s.cost)}</div>
      <div class="foot"><button class="add" data-act="pick" data-id="${s.id}" aria-expanded="${open}">${pd.length ? '调整' : '加入'}</button>${s.link ? `<a href="${s.link}" target="_blank" rel="noopener">官方页面 ↗</a>` : ''}</div>
    </div>
    ${open ? dayPickHtml(s) : ''}
    ${s.tips && s.tips.length ? `<details class="more"><summary>说明 & 贴士</summary><ul>${s.tips.map(x => `<li>${esc(x)}</li>`).join('')}</ul><p class="sub" style="margin-top:6px">${esc(s.blurb)}</p></details>` : ''}
  </article>`;
}
function renderHotelTiles() {
  const box = $('#hotel-tiles'); if (!box) return;
  box.innerHTML = `<div class="card-head"><h2 class="card-title">吃：三餐去哪儿</h2><span class="sub">点「加入」选哪天的哪一餐</span></div>
    <div class="htiles">${VENUES.map(tileHtml).join('')}</div>
    <div class="card-head" style="margin-top:28px"><h2 class="card-title">玩：泳池、SPA、演出</h2><span class="sub">点「加入」选一天，会排进上午、下午或晚上</span></div>
    <div class="htiles">${ACTS.filter(s => s.cat === 'rest').map(tileHtml).join('')}</div>`;
}

// ---------- planner: operations on one day ----------
function removeAct(key, id, keepTime) {
  const day = plan.days[key]; let hit = false;
  for (const k of SLOT_KEYS) { const i = day[k].indexOf(id); if (i >= 0) { day[k].splice(i, 1); hit = true; } }
  if (hit && !keepTime) delete day.times[id];
  return hit;
}
function addAct(key, id, slot, time) {
  const day = plan.days[key], s = byId[id]; if (!s || s.venue) return null;
  removeAct(key, id, true);
  const k = SLOT_KEYS.includes(slot) ? slot : defaultSlot(s, day);
  day[k].push(id);
  if (validTime(time)) day.times[id] = time;
  return k;
}
function moveAct(key, id, dir) {
  const day = plan.days[key]; const k = SLOT_KEYS.find(x => day[x].includes(id)); if (!k) return;
  const arr = day[k], i = arr.indexOf(id), j = i + dir, si = SLOT_KEYS.indexOf(k);
  if (j >= 0 && j < arr.length) { [arr[i], arr[j]] = [arr[j], arr[i]]; return; }
  const next = SLOT_KEYS[si + dir]; if (!next) return;          // past the edge of a block: hop into the neighbouring block
  arr.splice(i, 1); if (dir < 0) day[next].push(id); else day[next].unshift(id);
}
function setMeal(key, m, value, time) {
  const day = plan.days[key]; const v = String(value || '').trim().slice(0, 60);
  day.meals[m] = v;
  if (!v) delete day.times[m];
  else if (validTime(time)) day.times[m] = time;
  else if (!day.times[m]) day.times[m] = MEALS[m].time;
}
// a sensible default for one empty meal, given what else is on that day
const B_ROT = ['v-seaside', 'v-observatory', 'v-market'];
const L_ROT = ['h-seasoul', 'v-cielo', 'v-seaside', 'v-bamboo', 'v-barefoot'];
const D_ROT = ['h-ember', 'h-dos-almas', 'h-suki', 'h-teodoro', 'h-bisou', 'v-allora', 'v-bamboo', 'v-cielo', 'v-seaside'];
function suggestMeal(d, m) {
  const day = plan.days[d.key]; const acts = actsOf(d.key); const idx = DAYS.indexOf(d);
  const used = new Set(DAYS.flatMap(x => MEAL_KEYS.map(k => plan.days[x.key].meals[k])).filter(Boolean));
  const open = id => { const o = mealOpt(id); return o && !(o.closed && o.closed.includes(d.wd)); };
  const outFor = ids => OUT_MEALS.find(o => o.serves.includes(m) && o.with && o.with.some(w => ids.includes(w)));
  const isOut = id => byId[id].drive > 0;
  if (m === 'b') {
    if (d.tag === '抵达日') return ['o-ord', '06:30'];
    if (acts.includes('h-sunrise')) return ['v-seaside', '07:30'];
    return day.am.some(isOut) ? ['v-market', '07:30'] : [B_ROT[idx % B_ROT.length], '08:30'];
  }
  if (m === 'l') {
    if (d.tag === '抵达日') return ['v-barefoot', '15:30'];
    if (d.tag === '退房日') return ['v-market', '11:45'];
    const amOut = day.am.filter(isOut), pmOut = day.pm.filter(isOut);
    if ((amOut.length && pmOut.length) || [...amOut, ...pmOut].some(id => outing(byId[id]) >= 7)) { const o = outFor([...pmOut, ...amOut]); return [o ? o.id : 'o-snack', '13:30']; }
    const hint = acts.map(id => byId[id].hint && byId[id].hint.l).find(Boolean); if (hint) return [hint, '13:00'];
    return [L_ROT.find(id => !used.has(id) && open(id)) || L_ROT[idx % L_ROT.length], amOut.length ? '14:00' : '13:00'];
  }
  if (d.tag === '退房日') return ['o-home', '20:30'];
  const incl = ['o-fuego', 'o-joya', 'o-xcaret'].map(id => outById[id]).find(o => o.with.some(w => acts.includes(w))); if (incl) return [incl.id, '18:30'];
  return [D_ROT.find(id => !used.has(id) && open(id)) || D_ROT.find(open), d.tag === '抵达日' ? '19:30' : '19:00'];
}
function fillMeals() {
  let n = 0;
  for (const d of DAYS) for (const m of MEAL_KEYS) if (!plan.days[d.key].meals[m]) { const [v, t] = suggestMeal(d, m); setMeal(d.key, m, v, t); n++; }
  return n;
}

// ---------- planner: stats, warnings ----------
function dayStats(d) {
  const day = plan.days[d.key]; const sites = actsOf(d.key).map(id => byId[id]);
  const out = sites.filter(s => s.drive > 0);
  const onsite = out.reduce((a, s) => a + s.hours, 0);
  let travel = 0, maxGap = 0;
  if (out.length) {
    travel = out[0].drive + out[out.length - 1].drive;
    for (let i = 1; i < out.length; i++) travel += km(out[i - 1], out[i]) * 1.3 / 55 * 60;
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) maxGap = Math.max(maxGap, km(out[i], out[j]));
  }
  const total = onsite + travel / 60;
  const warns = [];
  if (out.length && total > d.cap) warns.push({ bad: total > d.cap + 3, text: d.tag === '抵达日' ? '抵达日 15:00 才入住，这天只适合傍晚去一个近的地方' : d.tag === '退房日' ? '退房日 16:00 起飞，12:45 前得出发去机场，只够顺路停一处' : `这一天外出约 ${total.toFixed(0)} 小时，太满了，建议减到 ${d.cap} 小时以内` });
  if (maxGap > 90) warns.push({ bad: false, text: '当天景点之间相距超过 90 公里，路上会很赶' });
  for (const s of sites) { if (s.closed && s.closed.includes(d.wd)) warns.push({ bad: true, text: `${s.zh}：${s.closedNote || '这天不开放'}` }); if (s.drive > MAX_DRIVE) warns.push({ bad: false, text: `${s.zh}：单程超过 1 小时` }); }
  for (const m of MEAL_KEYS) { const o = mealOpt(day.meals[m]); if (o && o.closed && o.closed.includes(d.wd)) warns.push({ bad: false, text: `${MEALS[m].label} ${o.zh}：${o.closedNote || '这天可能不开'}` }); }
  const lunch = mealOpt(day.meals.l);
  if (lunch && lunch.venue && day.am.some(id => byId[id].drive > 0) && day.pm.some(id => byId[id].drive > 0)) warns.push({ bad: false, text: '上午和下午都在外面，午餐来不及回酒店吃，改成在外面吃更顺' });
  if (d.tag === '抵达日' && day.am.length) warns.push({ bad: true, text: '抵达日上午还在飞机上（13:21 落地），上午排不了活动' });
  if (d.tag === '退房日' && (day.pm.length || day.eve.length)) warns.push({ bad: true, text: '退房日 12:45 就要出发去机场，下午和晚上排不了活动' });
  if (sites.some(s => s.id === 'rio-secreto') && (d.wd === 0 || d.wd === 6)) warns.push({ bad: false, text: 'Río Secreto 周末只有 9/11/13 点三场，记得提前订' });
  const meals = MEAL_KEYS.filter(m => day.meals[m]).length;
  return { hours: onsite, travel, total, out: out.length, acts: sites.length, meals, warns };
}
function emptyHint(d, k) {
  if (d.tag === '抵达日') return k === 'am' ? '08:24 芝加哥起飞，13:21 落地坎昆' : k === 'pm' ? '约 15:00 到酒店入住，安顿一下' : '在酒店休息，倒倒时差';
  if (d.tag === '退房日') return k === 'am' ? '收拾行李，11:00 前退房' : k === 'pm' ? '12:45 前出发去机场，16:00 起飞' : '19:20 落地芝加哥';
  return '在酒店自由活动';
}
function nearbyFor(d) {
  const ids = actsOf(d.key); if (!ids.length) return [];
  const clusters = new Set(ids.map(id => byId[id].cluster));
  return ACTS.filter(s => !ids.includes(s.id) && clusters.has(s.cluster) && s.cluster !== 'hotel' && plannedDays(s.id).length === 0 && !(s.closed && s.closed.includes(d.wd))).slice(0, 3);
}
// what the assistant sees for one day
function dayView(key) {
  const d = dayByKey[key], day = plan.days[key], st = dayStats(d);
  const meal = m => day.meals[m] ? { venue: day.meals[m], name: mealName(day.meals[m]), time: day.times[m] || null } : null;
  const acts = k => day[k].map(id => ({ id, name: byId[id].zh, time: day.times[id] || null, drive_min: byId[id].drive, hours: byId[id].hours }));
  return { date: key, weekday: d.dow, ...(d.tag ? { tag: d.tag } : {}), breakfast: meal('b'), morning: acts('am'), lunch: meal('l'), afternoon: acts('pm'), dinner: meal('d'), evening: acts('eve'), note: day.note || '', warnings: st.warns.map(w => w.text) };
}

// ---------- planner: rendering ----------
// 24 小时制的文本框（浏览器自带的时间框会跟着系统语言变成「上午 / 下午」，又宽又不统一）
const timeInput = (key, tkey, label, disabled) => `<input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" class="tm" value="${plan.days[key].times[tkey] || ''}" data-day="${key}" data-tkey="${tkey}" aria-label="${esc(label)}的时间，24 小时制" ${disabled ? 'disabled' : ''}>`;
// accepts 8:30, 08:30, 0830, 830, 8 -> 'HH:MM'; '' clears; anything else -> null
function parseTime(raw) {
  const s = String(raw || '').trim(); if (!s) return '';
  const m = s.replace(/[：.．\s]/g, ':').match(/^(\d{1,2}):(\d{1,2})$/);
  const digits = s.replace(/\D/g, '');
  let h, min;
  if (m) { h = +m[1]; min = +m[2]; }
  else if (/^\d+$/.test(s) && digits.length <= 2) { h = +digits; min = 0; }
  else if (/^\d+$/.test(s) && digits.length <= 4) { h = +digits.slice(0, -2); min = +digits.slice(-2); }
  else return null;
  return (h <= 23 && min <= 59) ? `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` : null;
}
function mealRowHtml(d, m) {
  const day = plan.days[d.key], v = day.meals[m], o = v ? mealOpt(v) : null;
  const hay = o ? `${o.cost || ''} ${o.when || ''} ${(o.tags || []).join(' ')}` : '';
  const tags = !o ? '' : `${/加价/.test(hay) ? '<span class="tag warn">加价</span>' : ''}${/要订|需预订/.test(hay) ? '<span class="tag">要订</span>' : ''}${/正装|Formal/.test(hay) ? '<span class="tag">正装</span>' : ''}${o.venue ? '' : '<span class="tag">不在酒店</span>'}`;
  return `<div class="mrow${v ? '' : ' unset'}">
    ${timeInput(d.key, m, MEALS[m].label, !v)}
    <span class="mlab">${MEALS[m].label}</span>
    <div class="mmain"><button class="mpick" data-act="open-meal" data-day="${d.key}" data-meal="${m}">${v ? esc(mealName(v)) : '还没定，点这里选'}</button>${tags ? `<span class="mtags">${tags}</span>` : ''}</div>
    ${v ? `<button class="xs" data-act="clear-meal" data-day="${d.key}" data-meal="${m}" aria-label="清空${MEALS[m].label}">✕</button>` : ''}
  </div>`;
}
function slotHtml(d, k) {
  const ids = plan.days[d.key][k], si = SLOT_KEYS.indexOf(k);
  return `<div class="sblock">
    <div class="shead"><span class="slab">${SLOTS[k].label}</span><button class="sadd" data-act="open-sheet" data-day="${d.key}" data-slot="${k}"><svg><use href="#i-plus"/></svg>添加</button></div>
    ${ids.length ? `<ol class="items">${ids.map((id, i) => { const s = byId[id]; const first = si === 0 && i === 0, last = si === SLOT_KEYS.length - 1 && i === ids.length - 1;
      return `<li class="item" style="--c:${CATS[s.cat].color}">
        ${timeInput(d.key, id, s.zh)}
        <div style="min-width:0"><div class="n">${esc(s.zh)}</div><div class="m">${fmtDrive(s.drive)} · ${fmtHours(s.hours)}${s.drive > MAX_DRIVE ? ' · <span style="color:var(--sun)">超过 1 小时</span>' : ''}</div></div>
        <div class="ctl"><button data-act="move" data-day="${d.key}" data-id="${id}" data-dir="-1" ${first ? 'disabled' : ''} aria-label="上移">↑</button><button data-act="move" data-day="${d.key}" data-id="${id}" data-dir="1" ${last ? 'disabled' : ''} aria-label="下移">↓</button><button class="x" data-act="remove" data-day="${d.key}" data-id="${id}" aria-label="移除">✕</button></div>
      </li>`; }).join('')}</ol>` : `<div class="sempty">${emptyHint(d, k)}</div>`}
  </div>`;
}
let plannerStale = false;
function renderPlanner(force) {
  // 正在某一天里打字或选时间时不重画，免得焦点被抢走；失焦后补画
  const ae = document.activeElement, days = $('#days');
  if (!force && ae && days.contains(ae) && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT')) { plannerStale = true; return; }
  plannerStale = false;
  const stats = DAYS.map(dayStats);
  const total = stats.reduce((a, s) => a + s.acts, 0), meals = stats.reduce((a, s) => a + s.meals, 0);
  $$('.nav-count').forEach(e => { e.textContent = total ? total : ''; });
  const outDays = stats.filter(s => s.out).length;
  $('#plan-sum').textContent = (total || meals) ? `出门 ${outDays} 天，其余 ${DAYS.length - outDays} 天在酒店 · 三餐已定 ${meals} / ${DAYS.length * 3}` : '还没排任何项目。先用一套推荐，或者从每天的三餐和「添加」开始。';
  days.innerHTML = DAYS.map((d, di) => {
    const day = plan.days[d.key], st = stats[di], near = nearbyFor(d), m = plan.meta[d.key];
    return `<section class="day" aria-label="${d.md} ${d.dow}">
      <div class="day-head"><span class="date">${d.md}</span><span class="dow">${d.dow}</span>${d.tag ? `<span class="daytag">${d.tag}</span>` : ''}
        <span class="load ${st.out && st.total > d.cap ? 'over' : ''}" title="含往返车程">${st.out ? `外出 ≈ ${st.total.toFixed(1)} 小时 · 车程 ${Math.round(st.travel)} 分` : '整天在酒店'} · 三餐 ${st.meals}/3</span>
        ${m && m.updatedAt ? `<span class="who">${m.updatedBy ? esc(m.updatedBy === myEmail ? '你' : nameFor(m.updatedBy)) + '改于 ' : '改于 '}${timeAgo(m.updatedAt)}</span>` : ''}</div>
      ${d.note ? `<div class="day-note">${esc(d.note)}</div>` : ''}
      <div class="tl">${mealRowHtml(d, 'b')}${slotHtml(d, 'am')}${mealRowHtml(d, 'l')}${slotHtml(d, 'pm')}${mealRowHtml(d, 'd')}${slotHtml(d, 'eve')}</div>
      ${st.warns.length ? `<div class="warns">${st.warns.map(w => `<div class="warn ${w.bad ? 'bad' : ''}">⚠ <span>${esc(w.text)}</span></div>`).join('')}</div>` : ''}
      ${near.length ? `<div class="nearby">顺路还可以加：${near.map(s => `<button data-act="quick" data-id="${s.id}" data-day="${d.key}">+ ${esc(s.zh)}</button>`).join('')}</div>` : ''}
      <textarea id="note-${d.key}" data-day="${d.key}" rows="1" placeholder="备注：预订号、出发时间、要带的东西…">${esc(day.note || '')}</textarea>
    </section>`;
  }).join('');
  renderMiniDays();
}
function renderMiniDays() {
  $('#mini-days').innerHTML = DAYS.map(d => {
    const day = plan.days[d.key], ids = actsOf(d.key);
    const restLabel = d.tag === '抵达日' ? '抵达 · 住进酒店' : d.tag === '退房日' ? '退房 · 去机场' : '酒店日';
    const body = !ids.length ? `<span class="rest">${restLabel}</span>` : `<ul>${ids.slice(0, 3).map(id => `<li>${esc(byId[id].zh)}</li>`).join('')}${ids.length > 3 ? `<li>…还有 ${ids.length - 3} 项</li>` : ''}</ul>`;
    const meals = MEAL_KEYS.filter(m => day.meals[m]).map(m => `${MEALS[m].label[0]} ${esc(mealShort(day.meals[m]))}`).join(' · ');
    return `<a class="mini" href="#plan"><span class="d">${d.md}<small>${d.dow}${d.tag ? ' · ' + d.tag : ''}</small></span>${body}${meals ? `<span class="mini-meals">${meals}</span>` : ''}</a>`;
  }).join('');
}
function renderAll(force) { renderCards(); renderPlanner(force); refreshMapDots(); }

function planText() {
  const lines = ['坎昆旅行行程 2026.11.20–11.25', 'Impression Moxché by Secrets · Carr. Cancún-Tulum km 294, Corasol, Playa del Carmen', ''];
  for (const d of DAYS) {
    const day = plan.days[d.key]; const t = k => day.times[k] ? day.times[k] + ' ' : '';
    lines.push(`${d.md} ${d.dow}${d.tag ? '（' + d.tag + '）' : ''}`);
    const meal = m => { if (day.meals[m]) lines.push(`  ${t(m)}${MEALS[m].label}：${mealName(day.meals[m])}`); };
    const slot = k => { for (const id of day[k]) { const s = byId[id]; lines.push(`  ${t(id)}${s.zh}${s.drive ? `（车程 ${fmtDrive(s.drive)}，约 ${fmtHours(s.hours)}）` : ''}`); } };
    meal('b'); slot('am'); meal('l'); slot('pm'); meal('d'); slot('eve');
    if (!actsOf(d.key).length && !MEAL_KEYS.some(m => day.meals[m])) lines.push('  （在酒店）');
    if (day.note) lines.push(`  备注：${day.note}`);
    lines.push('');
  }
  return lines.join('\n');
}
function showConfirm(text, onYes) {
  const slot = $('#confirm-slot');
  slot.innerHTML = `<div class="confirm"><span>${esc(text)}</span><span class="acts"><button class="btn" data-act="confirm-no">取消</button><button class="btn primary" data-act="confirm-yes">确定</button></span></div>`;
  slot.querySelector('[data-act="confirm-yes"]').onclick = () => { slot.innerHTML = ''; onYes(); };
  slot.querySelector('[data-act="confirm-no"]').onclick = () => { slot.innerHTML = ''; };
}
const hasPlan = () => DAYS.some(d => actsOf(d.key).length || MEAL_KEYS.some(m => plan.days[d.key].meals[m]));
function applySuggest(preset) {
  const src = SUGGEST[preset] || SUGGEST.light;
  for (const d of DAYS) { const note = plan.days[d.key].note; plan.days[d.key] = normalizeDay(src[d.key]); plan.days[d.key].note = note; }
  commit(); renderAll(true);
  toast(preset === 'full' ? '已填入「多出去玩」，三餐和时间都排好了，可以随意调整' : '已填入「酒店为主」：两次半天出门，三餐和时间都排好了');
}

// ---------- picker sheet: activities for a block, or a place to eat for a meal ----------
let sheet = null, sheetCat = 'all', sheetQ = '';   // sheet = { mode: 'act', day, slot } | { mode: 'meal', day, meal }
function openSheet(next) {
  sheet = next; sheetCat = 'all'; sheetQ = '';
  const d = dayByKey[sheet.day];
  $('#sheet-title').textContent = sheet.mode === 'meal' ? `${d.md} ${d.dow} 的${MEALS[sheet.meal].label}` : `添加到 ${d.md} ${d.dow} ${SLOTS[sheet.slot].label}`;
  $('#sheet-q').value = ''; $('#sheet-q').placeholder = sheet.mode === 'meal' ? '搜索餐厅…' : '搜索景点或酒店活动…';
  $('#sheet').hidden = false; document.body.style.overflow = 'hidden';
  renderSheet();
}
function closeSheet() { $('#sheet').hidden = true; document.body.style.overflow = ''; sheet = null; }
function renderSheet() {
  if (!sheet) return;
  const d = dayByKey[sheet.day], day = plan.days[sheet.day], q = sheetQ.trim().toLowerCase();
  const chip = (k, label, color) => `<button class="chip" data-act="sheet-cat" data-cat="${k}" aria-pressed="${sheetCat === k}" ${color ? `style="--c:${color}"` : ''}>${color ? '<span class="sw"></span>' : ''}${label}</button>`;
  if (sheet.mode === 'meal') {
    const m = sheet.meal, cur = day.meals[m], acts = actsOf(sheet.day);
    $('#sheet-filters').innerHTML = chip('all', '全部') + chip('hotel', '酒店里') + chip('out', '在外面');
    const outs = OUT_MEALS.filter(o => o.serves.includes(m) && (!o.days || o.days.includes(sheet.day)));
    const related = outs.filter(o => o.with && o.with.some(w => acts.includes(w)));
    const hotel = VENUES.filter(v => v.serves.includes(m));
    let list = sheetCat === 'hotel' ? hotel : sheetCat === 'out' ? outs : [...related, ...hotel, ...outs.filter(o => !related.includes(o))];
    if (q) list = list.filter(o => `${o.zh} ${o.en || ''} ${(o.tags || []).join(' ')}`.toLowerCase().includes(q));
    const row = o => { const on = cur === o.id; const shut = o.closed && o.closed.includes(d.wd); const other = o.venue ? DAYS.filter(x => x.key !== sheet.day && MEAL_KEYS.some(k => plan.days[x.key].meals[k] === o.id)) : [];
      return `<div class="pick" style="--c:${o.venue ? (o.tone || 'var(--cat-rest)') : 'var(--muted)'}"><div style="min-width:0"><div class="n">${esc(o.zh)}</div><div class="m">${o.venue ? esc(o.when || '') : (related.includes(o) ? '和今天的行程顺路' : '不在酒店')}${shut ? ' · <span style="color:var(--sun)">' + esc(o.closedNote || '这天可能不开') + '</span>' : ''}${other.length ? ' · 已排 ' + other.map(x => x.md).join('/') : ''}</div></div><button data-act="meal-pick" data-id="${o.id}" aria-pressed="${on}">${on ? '已选 ✓' : '选这个'}</button></div>`; };
    $('#sheet-list').innerHTML = `<form class="free" id="meal-free"><input id="meal-free-text" maxlength="60" placeholder="或者自己写一句，比如：阳台上吃水果" value="${cur && !mealOpt(cur) ? esc(cur) : ''}"><button class="btn" type="submit">用这个</button></form>`
      + (list.length ? list.map(row).join('') : `<div class="empty">没有匹配的餐厅</div>`);
    return;
  }
  const cats = Object.entries(CATS).filter(([k]) => ACTS.some(s => s.cat === k));
  $('#sheet-filters').innerHTML = chip('all', '全部') + cats.map(([k, c]) => chip(k, c.label, c.color)).join('');
  let list = ACTS.filter(s => sheetCat === 'all' || s.cat === sheetCat);
  if (q) list = list.filter(s => (s.zh + ' ' + s.en + ' ' + (s.tags || []).join(' ')).toLowerCase().includes(q));
  const order = Object.keys(CATS);
  list.sort((a, b) => order.indexOf(a.cat) - order.indexOf(b.cat) || a.drive - b.drive);
  $('#sheet-list').innerHTML = list.length ? list.map(s => { const here = day[sheet.slot].includes(s.id), elsewhere = !here && inDay(sheet.day, s.id); const shut = s.closed && s.closed.includes(d.wd); const other = plannedDays(s.id).filter(x => x.key !== sheet.day);
    return `<div class="pick" style="--c:${CATS[s.cat].color}"><div style="min-width:0"><div class="n">${esc(s.zh)}</div><div class="m">${fmtDrive(s.drive)} · ${fmtHours(s.hours)}${shut ? ' · <span style="color:var(--sun)">' + esc(s.closedNote || '这天不开放') + '</span>' : ''}${elsewhere ? ' · 当天别的时段已排' : ''}${other.length ? ' · 已排 ' + other.map(x => x.md).join('/') : ''}</div></div><button data-act="toggle" data-id="${s.id}" data-day="${sheet.day}" data-slot="${sheet.slot}" aria-pressed="${here}">${here ? '已加入 ✓' : elsewhere ? '挪到这里' : '加入'}</button></div>`; }).join('')
    : `<div class="empty">没有匹配的项目</div>`;
}

// ---------- what the assistant can do (validated; nothing here redraws, the assistant calls flush once per step) ----------
const SLOT_ALIAS = { morning: 'am', afternoon: 'pm', evening: 'eve', am: 'am', pm: 'pm', eve: 'eve' };
const MEAL_ALIAS = { breakfast: 'b', lunch: 'l', dinner: 'd', b: 'b', l: 'l', d: 'd' };
function checkMeal(m, venue, time) {
  if (time != null && time !== '' && !validTime(time)) return `时间 ${time} 格式不对，要 HH:MM`;
  if (venue == null || venue === '') return null;
  if (typeof venue !== 'string') return 'venue 要是字符串';
  const o = mealOpt(venue);
  if (o) return o.serves.includes(m) ? null : `${o.zh} 不供应${MEALS[m].label}，只供应${o.serves.map(x => MEALS[x].label).join('、')}`;
  if (byId[venue]) return `${byId[venue].zh} 是活动不是吃饭的地方，请放进 morning / afternoon / evening`;
  if (looksLikeId(venue)) return `清单里没有 ${venue} 这个 id；自由文字请直接写中文`;
  return null;
}
function checkAct(id, time) {
  if (time != null && time !== '' && !validTime(time)) return `时间 ${time} 格式不对，要 HH:MM`;
  const s = typeof id === 'string' ? byId[id] : null;
  if (!s) return `清单里没有 ${id} 这个活动`;
  if (s.venue) return `${s.zh} 是吃饭的地方，请放进 breakfast / lunch / dinner`;
  if (s.drive > MAX_DRIVE) return `${s.zh} 单程超过 1 小时，他们不考虑`;
  return null;
}
const plannerApi = {
  catalog: () => ({ acts: ACTS, venues: VENUES, out: OUT_MEALS }),
  view: key => plan.days[key] ? dayView(key) : null,
  viewAll: () => DAYS.map(d => dayView(d.key)),
  signature: () => DAYS.map(d => daySig(d.key)).join('|'),
  exportPlan: () => JSON.parse(JSON.stringify(plan.days)),
  importPlan(days) { for (const d of DAYS) plan.days[d.key] = normalizeDay(days[d.key]); commit(); renderAll(true); },
  flush() { commit(); renderAll(true); if (sheet) renderSheet(); },
  details(ids) {
    return ids.map(id => { const s = byId[id] && byId[id].drive <= MAX_DRIVE ? byId[id] : null, o = outById[id];
      if (s) return { id, name: s.zh, en: s.en, kind: s.venue ? '吃饭的地方' : s.drive ? '酒店外的活动' : '酒店内的活动', ...(s.venue ? { serves: s.serves.map(m => MEALS[m].label) } : {}), ...(s.drive ? { drive_min: s.drive } : {}), hours: s.hours, when: s.when || undefined, cost: s.cost, about: s.blurb, tips: s.tips || [], closed_note: s.closedNote || undefined, booking: s.link || undefined, source: s.verified === 'official' ? '官网' : s.verified === 'partial' ? '部分细节来自住客反映' : s.verified === false ? '只有住客提到，官网未列' : undefined };
      if (o) return { id, name: o.zh, kind: '在外面吃的选项', serves: o.serves.map(m => MEALS[m].label) };
      return { id, error: '清单里没有这一项' }; });
  },
  setMeal(key, meal, venue, time) {
    const m = MEAL_ALIAS[meal]; if (!plan.days[key]) return { error: `没有 ${key} 这一天` }; if (!m) return { error: 'meal 要是 breakfast / lunch / dinner' };
    const err = checkMeal(m, venue, time); if (err) return { error: err };
    setMeal(key, m, venue || '', time);
    return { ok: true, meal: m, name: venue ? mealName(venue) : '' };
  },
  addActivity(key, id, slot, time) {
    if (!plan.days[key]) return { error: `没有 ${key} 这一天` };
    const k = SLOT_ALIAS[slot]; if (!k) return { error: 'slot 要是 morning / afternoon / evening' };
    const err = checkAct(id, time); if (err) return { error: err };
    addAct(key, id, k, time);
    return { ok: true, slot: k, name: byId[id].zh };
  },
  removeActivity(key, id) {
    if (!plan.days[key]) return { error: `没有 ${key} 这一天` };
    return removeAct(key, id) ? { ok: true, name: byId[id].zh } : { error: `${key} 这天没有排 ${id}` };
  },
  setNote(key, text) { if (!plan.days[key]) return { error: `没有 ${key} 这一天` }; plan.days[key].note = String(text || '').slice(0, 2000); return { ok: true }; },
  setDay(key, spec) {
    const day = plan.days[key]; if (!day) return { error: `没有 ${key} 这一天` };
    spec = spec && typeof spec === 'object' ? spec : {};
    const errs = [], mealNames = [['breakfast', 'b'], ['lunch', 'l'], ['dinner', 'd']], slotNames = [['morning', 'am'], ['afternoon', 'pm'], ['evening', 'eve']];
    for (const [name, m] of mealNames) if (spec[name]) { const e = checkMeal(m, spec[name].venue, spec[name].time); if (e) errs.push(`${name}：${e}`); }
    const listed = new Set();
    for (const [name] of slotNames) if (name in spec) {
      if (!Array.isArray(spec[name])) { errs.push(`${name} 要是数组`); continue; }
      for (const a of spec[name]) { const e = checkAct(a && a.id, a && a.time); if (e) errs.push(`${name}：${e}`); else if (listed.has(a.id)) errs.push(`${byId[a.id].zh} 在同一天出现了两次`); else listed.add(a.id); }
    }
    if (errs.length) return { error: errs.join('；') };      // 有一处不对就整天不动，避免改到一半
    const did = [];
    for (const [name, m] of mealNames) if (name in spec) { const v = spec[name] ? spec[name].venue : ''; setMeal(key, m, v || '', spec[name] && spec[name].time); did.push(`${MEALS[m].label} → ${v ? mealName(v) : '清空'}`); }
    for (const [name, k] of slotNames) if (name in spec) {
      for (const id of [...day[k]]) if (!listed.has(id)) removeAct(key, id);
      day[k] = [];
      for (const a of spec[name]) addAct(key, a.id, k, a.time);
      did.push(`${SLOTS[k].label} → ${spec[name].length ? spec[name].map(a => byId[a.id].zh).join('、') : '清空'}`);
    }
    if (typeof spec.note === 'string') { day.note = spec.note.slice(0, 2000); did.push('备注已更新'); }
    return { ok: true, did };
  },
};

// ---------- events ----------
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const a = b.dataset.act;
  if (a === 'copy-addr') copyText($('#addr').textContent, '地址已复制');
  else if (a === 'cat') { ui.cat = b.dataset.cat; lsSet(LS_UI, ui); renderFilters(); renderCards(); }
  else if (a === 'flag') { const f = b.dataset.flag; ui[f] = !ui[f]; lsSet(LS_UI, ui); renderFilters(); renderCards(); }
  else if (a === 'pick') { ui.open = ui.open === b.dataset.id ? null : b.dataset.id; renderCards(); }
  else if (a === 'toggle') { const { id, day, slot } = b.dataset; const md = dayByKey[day].md; const d = plan.days[day];
    if (slot ? d[slot].includes(id) : inDay(day, id)) { removeAct(day, id); toast(`已从 ${md} 移除`); } else { const k = addAct(day, id, slot); toast(`已加入 ${md} ${SLOTS[k].label}`); }
    commit(); renderAll(true); if (sheet) renderSheet(); }
  else if (a === 'toggle-meal') { const { id, day, meal } = b.dataset; const on = plan.days[day].meals[meal] === id;
    setMeal(day, meal, on ? '' : id); commit(); renderAll(true); toast(on ? `已清空 ${dayByKey[day].md} ${MEALS[meal].label}` : `${dayByKey[day].md} ${MEALS[meal].label}：${byId[id].zh}`); }
  else if (a === 'quick') { const { id, day } = b.dataset; if (!inDay(day, id)) { addAct(day, id); commit(); renderAll(true); toast(`已加入 ${byId[id].zh}`); } }
  else if (a === 'remove') { removeAct(b.dataset.day, b.dataset.id); commit(); renderAll(true); }
  else if (a === 'move') { moveAct(b.dataset.day, b.dataset.id, +b.dataset.dir); commit(); renderPlanner(true); }
  else if (a === 'open-meal') openSheet({ mode: 'meal', day: b.dataset.day, meal: b.dataset.meal });
  else if (a === 'clear-meal') { setMeal(b.dataset.day, b.dataset.meal, ''); commit(); renderAll(true); }
  else if (a === 'meal-pick') { if (!sheet) return; const { day, meal } = sheet; setMeal(day, meal, b.dataset.id); commit(); closeSheet(); renderAll(true); toast(`${dayByKey[day].md} ${MEALS[meal].label}：${mealName(b.dataset.id)}`); }
  else if (a === 'fill-meals') { const n = fillMeals(); if (n) { commit(); renderAll(true); toast(`补上了 ${n} 顿，都可以再改`); } else toast('三餐已经都定好了'); }
  else if (a === 'suggest') { const preset = b.dataset.preset || 'light';
    if (hasPlan()) showConfirm(`会覆盖现在的安排（备注会保留），确定填入「${PRESET_NAME[preset]}」？`, () => applySuggest(preset)); else applySuggest(preset); }
  else if (a === 'clear') showConfirm('清空全部六天的安排？备注会保留。', () => { for (const d of DAYS) { const note = plan.days[d.key].note; plan.days[d.key] = emptyDay(); plan.days[d.key].note = note; } commit(); renderAll(true); toast('已清空'); });
  else if (a === 'copy-plan') copyText(planText(), '行程文字已复制，可以直接粘贴到微信');
  else if (a === 'open-sheet') openSheet({ mode: 'act', day: b.dataset.day, slot: b.dataset.slot });
  else if (a === 'close-sheet') closeSheet();
  else if (a === 'sheet-cat') { sheetCat = b.dataset.cat; renderSheet(); }
  else if (a === 'signup') { const email = $('#login-email').value.trim(), pass = $('#login-pass').value;
    if (!email || pass.length < 6) { toast('填好邮箱和至少 6 位的密码再点注册'); return; }
    try { await createUserWithEmailAndPassword(fbAuth, email, pass); toast('注册成功，已登录'); } catch (err) { toast(authMsg(err)); } }
  else if (a === 'reset-pass') { const email = $('#login-email').value.trim(); if (!email) { toast('先填邮箱'); return; }
    try { await sendPasswordResetEmail(fbAuth, email); toast('重置密码的邮件已发出，请查收'); } catch (err) { toast(authMsg(err)); } }
  else if (a === 'signout') { try { await signOut(fbAuth); toast('已退出'); } catch (err) { toast(authMsg(err)); } }
  else if (a === 'remove-member') { const email = b.dataset.email; if (!email || !tripId) return;
    try { await updateDoc(doc(db, 'trips', tripId), { members: arrayRemove(email) }); toast(`已移除 ${email}`); } catch (err) { toast('移除失败：' + (err.code || err.message)); } }
});
document.addEventListener('submit', async e => {
  const f = e.target;
  if (f.id === 'login-form') { e.preventDefault(); try { await signInWithEmailAndPassword(fbAuth, $('#login-email').value.trim(), $('#login-pass').value); toast('已登录'); } catch (err) { toast(authMsg(err)); } }
  else if (f.id === 'invite-form') { e.preventDefault(); const inp = $('#invite-email'); await invite(inp.value); inp.value = ''; }
  else if (f.id === 'name-form') { e.preventDefault(); await saveName($('#name-input').value); }
  else if (f.id === 'profile-form') { e.preventDefault(); await saveName($('#profile-name').value); }
  else if (f.id === 'meal-free') { e.preventDefault(); if (!sheet) return; const v = $('#meal-free-text').value.trim(); if (!v) return; const { day, meal } = sheet;
    setMeal(day, meal, v); commit(); closeSheet(); renderAll(true); toast(`${dayByKey[day].md} ${MEALS[meal].label}：${v}`); }
});
let noteTimer = null;
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'f-sort') { ui.sort = t.value; lsSet(LS_UI, ui); renderCards(); return; }
  if (t.classList.contains('tm') && t.dataset.day) {
    const day = plan.days[t.dataset.day], k = t.dataset.tkey, v = parseTime(t.value);
    if (v === null) { t.value = day.times[k] || ''; toast('时间写成 24 小时制，比如 08:30 或 1930'); return; }
    if (v) day.times[k] = v; else delete day.times[k];
    t.value = v; commit();
  }
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'sheet-q') { sheetQ = t.value; renderSheet(); return; }
  if (t.tagName === 'TEXTAREA' && t.dataset.day) { plan.days[t.dataset.day].note = t.value.slice(0, 2000); clearTimeout(noteTimer); noteTimer = setTimeout(commit, 800); }
});
$('#days').addEventListener('focusout', () => { if (plannerStale) setTimeout(() => renderPlanner(), 0); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
$('#sheet').addEventListener('click', e => { if (e.target === $('#sheet')) closeSheet(); });
document.addEventListener('click', e => {
  const dot = e.target.closest('.m-dot'); if (!dot) return;
  const id = dot.dataset.id;
  if (ui.cat !== 'all' && byId[id].cat !== ui.cat) { ui.cat = 'all'; lsSet(LS_UI, ui); renderFilters(); }
  if (ui.unplanned && plannedDays(id).length) { ui.unplanned = false; lsSet(LS_UI, ui); renderFilters(); }
  renderCards();
  const card = $('#card-' + id); if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash'); }
});

// ---------- boot ----------
renderMap(); renderFilters(); renderAll(true); renderSideFoot(); renderPeople(); showView(); connectCloud();
initAgent(plannerApi);
