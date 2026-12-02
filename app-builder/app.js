/* global Blockly */
import { TOOLBOX, generateCode, pageTitle } from './blocks.js';
import { buildHtml } from './runtime.js';
import { assist } from './assistant.js';
import { TEMPLATES } from './templates.js';
import { createCloud, errorText } from './cloud.js';
import { PREMIUM_BUY_TEXT } from './config.js';
import { createAI, withAssets, splitAssets, withReporter, testRun } from './ai.js';

const PROJECTS_STORE = 'appBuilder.projects';
const CURRENT_STORE = 'appBuilder.current';

// ---------- storage ----------
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
};

const STARTER = {
  blocks: { languageVersion: 0, blocks: [
    { type: 'ui_page', x: 20, y: 20, fields: { TITLE: 'האפליקציה שלי', BG: '#f1ecff' }, inputs: { CONTENT: { block: {
      type: 'ui_title', fields: { TEXT: 'שלום עולם! 👋', NAME: 'כותרת' }, next: { block: {
        type: 'ui_button', fields: { TEXT: 'לחץ עליי', COLOR: '#6a4cff', NAME: 'כפתור' } } } } } } },
    { type: 'ev_click', x: 20, y: 200, fields: { NAME: 'כפתור' }, inputs: { DO: { block: {
      type: 'act_say', inputs: { VALUE: { block: { type: 'text', fields: { TEXT: 'כל הכבוד! 🎉' } } } }, next: { block: { type: 'act_confetti' } } } } } },
  ] },
};

// ---------- state ----------
let projects = [];
let current = null;
let loading = false;
let renderTimer = null;

const $ = (id) => document.getElementById(id);
const els = {
  main: $('main'), chat: $('chat'), prompt: $('prompt'), select: $('projectSelect'),
  frame: $('frame'), frameWrap: $('frameWrap'), code: $('code'), codeHint: $('codeHint'),
  blocksPane: $('blocksPane'), codePane: $('codePane'), codeNote: $('codeNote'), toCodeBtn: $('toCodeBtn'),
  accountBtn: $('accountBtn'), sync: $('syncStatus'), auth: $('authDialog'),
};

// ---------- cloud ----------
const SYNC_TEXT = { pending: '⏳', saving: '☁️ שומר...', saved: '☁️ נשמר', error: '⚠️ לא נשמר' };
const cloud = createCloud({
  onStatus(state, detail) {
    els.sync.textContent = SYNC_TEXT[state] || '';
    els.sync.title = state === 'error' ? detail + '\nהפרויקט שמור במכשיר, ננסה שוב בעוד רגע' : '';
    els.sync.classList.toggle('bad', state === 'error');
    if (state === 'saved') saveLocalOnly(); // remember which projects already reached the cloud
  },
});
const ai = createAI(cloud);
let aiMode = !!ai && store.get('appBuilder.aiMode2', true);
const userKey = (base) => (cloud?.user ? base + '.' + cloud.user.id : base);
const normalize = (p) => ({ mode: p.blocks ? 'blocks' : 'code', messages: [], updated: 0, ...p });
const readLocal = () => store.get(userKey(PROJECTS_STORE), []).map(normalize);
// An untouched starter project: nothing worth keeping in it yet.
const isPristine = (p) => !!p.untouched && !p.messages.length;

const ws = Blockly.inject('blockly', {
  toolbox: TOOLBOX,
  rtl: true,
  renderer: 'zelos',
  media: 'vendor/blockly/media/',
  trashcan: true,
  grid: { spacing: 24, length: 2, colour: '#e3def8', snap: true },
  zoom: { controls: true, wheel: true, startScale: 0.8, maxScale: 2, minScale: 0.3 },
  move: { scrollbars: true, drag: true, wheel: false },
});

// Show the top-right corner of the blocks (where Hebrew blocks start), not the middle.
function showStart() {
  Blockly.svgResize(ws);
  const mm = ws.getMetricsManager();
  const content = mm.getContentMetrics(true);
  const view = mm.getViewMetrics(true);
  if (!content.width) return;
  const scale = ws.scale;
  const left = content.left + content.width + 30 - view.width;
  const top = content.top - 30;
  ws.scroll(-left * scale, -top * scale);
}

function newId() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }

function createProject({ name = 'פרויקט חדש', mode = 'blocks', blocks = STARTER, html = '' } = {}) {
  const p = { id: newId(), name, mode, blocks: mode === 'blocks' ? JSON.parse(JSON.stringify(blocks)) : null, html, messages: [], updated: Date.now(), untouched: blocks === STARTER && mode === 'blocks' };
  projects.unshift(p);
  save(p);
  return p;
}

function save(p = current) {
  if (p) {
    p.updated = Date.now();
    // an untouched starter project doesn't need to reach the cloud; while the server builds a project,
    // the server writes it (the finished game is taken from there)
    if (!isPristine(p) && !p.jobId) cloud?.queue(p);
  }
  store.set(userKey(PROJECTS_STORE), projects);
  if (current) store.set(userKey(CURRENT_STORE), current.id);
}

function saveLocalOnly() {
  store.set(userKey(PROJECTS_STORE), projects);
}

// ---------- building the app ----------
function currentHtml() {
  if (current.mode === 'code') return current.html;
  return buildHtml(generateCode(ws), pageTitle(ws));
}

function render() {
  const html = currentHtml();
  if (current.mode === 'blocks') {
    current.html = html;
    els.code.value = html;
  }
  showInFrame(html);
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 400);
}

ws.addChangeListener((e) => {
  if (loading || e.isUiEvent || !current || current.mode !== 'blocks') return;
  current.blocks = Blockly.serialization.workspaces.save(ws);
  delete current.untouched;
  const title = pageTitle(ws);
  if (current.name === 'פרויקט חדש' && title && title !== 'האפליקציה שלי') { current.name = title; renderProjects(); }
  save();
  scheduleRender();
});

// ---------- projects ----------
function renderProjects() {
  els.select.innerHTML = '';
  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = (p.mode === 'code' ? '</> ' : '🧩 ') + p.name;
    opt.selected = current && p.id === current.id;
    els.select.append(opt);
  }
}

function loadBlocks(json) {
  loading = true;
  Blockly.Events.disable(); // loading isn't a change by the user
  try {
    ws.clear();
    if (json) Blockly.serialization.workspaces.load(json, ws);
  } catch (err) {
    console.error(err);
    addBubble('bot', '⚠️ חלק מהבלוקים לא נטענו.');
  } finally {
    Blockly.Events.enable();
    loading = false;
  }
  ws.clearUndo();
  showStart();
}

function loadProject(p) {
  current = p;
  store.set(userKey(CURRENT_STORE), p.id);
  renderProjects();
  renderChat();
  const isCode = p.mode === 'code';
  els.codeNote.hidden = !isCode;
  els.code.readOnly = !isCode;
  els.toCodeBtn.hidden = isCode;
  els.codeHint.textContent = isCode ? 'עורכים כאן את הקוד ישירות' : 'הקוד נוצר אוטומטית מהבלוקים (קריאה בלבד)';
  loadBlocks(isCode ? null : p.blocks);
  if (isCode) els.code.value = p.html;
  // a code project opens on its code; a blocks project on its blocks
  const tab = document.querySelector(`[data-tab="${isCode ? 'code' : 'blocks'}"]`);
  if (tab && !tab.classList.contains('on')) tab.click();
  render();
}

// ---------- assistant chat ----------
function addBubble(role, text) {
  const div = document.createElement('div');
  div.className = 'msg ' + (role === 'user' ? 'user' : 'bot');
  div.textContent = text;
  els.chat.append(div);
  els.chat.scrollTop = els.chat.scrollHeight;
  return div;
}

function renderChat() {
  els.chat.innerHTML = '';
  const w = document.createElement('div');
  w.className = 'msg bot welcome';
  w.innerHTML = aiMode
    ? '<b>✨ מצב AI</b>תאר כל משחק, אפליקציה או אתר שבא לך. צוות של 10 מודלי AI בונה אותו יחד: מתכנן, צייר, 4 בונים, שופט, 2 בודקים ומתקן. אחר כך אפשר לבקש שינויים. יש 3 הודעות בחינם כל יום. כדי להתחיל משהו חדש לוחצים ➕ חדש.'
    : '<b>🧩 תבניות מוכנות</b>כאן אני בונה מבלוקים, בלי אינטרנט, מתוך תבניות מוכנות של משחקים ואתרים. אחר כך אפשר לגרור בלוקים ולשנות הכל. כדי לבנות כל דבר שתדמיינו, עם ציורים, עברו ל-✨ AI.';
  const chips = document.createElement('div');
  chips.className = 'chips';
  const ideas = aiMode
    ? ['🏎️ מרוץ מכוניות בתלת מימד', 'משחק פלטפורמה עם נינג\'ה שקופץ בין עננים', 'משחק מרוץ מכוניות מלמעלה', 'משחק כדורגל נגד המחשב', 'משחק דרקון שיורק אש על טירות', 'אתר לחנות צעצועים', 'אפליקציה לתכנון שיעורי בית']
    : ['משחק שתופסים פירות שנופלים', 'משחק ריצה עם דינוזאור', 'משחק יריות בחלל', 'משחק ציפור שעפה', 'משחק לאסוף מטבעות ולברוח', 'משחק להתחמק מאסטרואידים', 'חידון על חיות', 'אתר למסעדת פיצה', 'משחק זיכרון', 'מה אתה יודע?'];
  for (const idea of ideas) {
    const b = document.createElement('button');
    b.className = 'chip'; b.textContent = idea;
    b.onclick = () => send(idea);
    chips.append(b);
  }
  w.append(chips);
  els.chat.append(w);
  for (const m of current.messages) addBubble(m.role, m.text);
  for (const f of following.values()) if (f.projectId === current.id) els.chat.append(f.bubble);
  els.chat.scrollTop = els.chat.scrollHeight;
  refreshBusy();
}

function send(textArg) {
  const text = (textArg ?? els.prompt.value).trim();
  if (!text) return;
  if (aiMode) { aiSend(text); return; }
  els.prompt.value = '';

  const blocksNow = current.mode === 'blocks' ? Blockly.serialization.workspaces.save(ws) : null;
  const pristine = isPristine(current);
  const result = assist(text, pristine ? null : blocksNow);

  // A brand-new app goes into a new project, so nothing the user made gets overwritten.
  if (result.fresh) {
    const keep = !pristine && (current.mode === 'code' || (blocksNow?.blocks?.blocks || []).length);
    let target = current;
    if (result.code) {
      const tpl = TEMPLATES.find(t => t.id === result.code);
      if (keep) target = createProject({ name: tpl.name.replace(/^\S+\s/, ''), mode: 'code', html: tpl.html });
      else Object.assign(target, { name: tpl.name.replace(/^\S+\s/, ''), mode: 'code', blocks: null, html: tpl.html, untouched: false });
    } else {
      const title = result.workspace.blocks.blocks.find(b => b.type === 'ui_page')?.fields?.TITLE || 'פרויקט חדש';
      if (keep) target = createProject({ name: title, blocks: result.workspace });
      else Object.assign(target, { name: title, mode: 'blocks', blocks: result.workspace, untouched: false });
    }
    target.messages.push({ role: 'user', text }, { role: 'bot', text: result.reply + (keep ? '\n\n(שמרתי את זה כפרויקט חדש, הפרויקט הקודם נשאר ברשימה)' : '') });
    save();
    loadProject(target);
    if (!result.code) { ws.cleanUp(); showStart(); }
    offerAI(text);
    return;
  }

  current.messages.push({ role: 'user', text });
  addBubble('user', text);
  if (result.workspace && current.mode === 'blocks') {
    loadBlocks(result.workspace);
    current.blocks = Blockly.serialization.workspaces.save(ws);
    render();
  } else if (result.workspace) {
    result.reply = 'הפרויקט הזה כתוב בקוד, אז אני לא יכול לשנות אותו מבלוקים. אפשר ליצור פרויקט בלוקים חדש ➕';
  }
  current.messages.push({ role: 'bot', text: result.reply });
  addBubble('bot', result.reply);
  if (/לא הבנתי/.test(result.reply)) offerAI(text);
  save();
}

/** The template assistant only knows a few ready-made games; this sends the same request to the real AI. */
function offerAI(text) {
  if (!ai) return;
  const b = document.createElement('button');
  b.className = 'ai-offer';
  b.textContent = '✨ תבנה בדיוק את זה עם AI';
  b.title = 'ה-AI כותב משחק חדש לפי מה שכתבת ומצייר אותו';
  b.onclick = () => { b.remove(); setAiMode(true); aiSend(text); };
  els.chat.append(b);
  els.chat.scrollTop = els.chat.scrollHeight;
}

// ---------- AI: a team of ten models builds on the server ----------
const PHASES = {
  thinking: '🤔 ה-AI חושב...',
  planning: '🧠 המתכנן (gpt-oss) מתכנן את המשחק: שליטה, מסכים, ניקוד וציורים...',
  writing: '✍️ כותב קוד',
  fixing: '🔧 המתקן מתקן את השגיאה...',
  judging: '⚖️ השופט (Llama 4) משווה בין הגרסאות ובוחר את הכי טובה...',
  reading: '🔍 קורא את הקוד ובודק אותו...',
  checking: '🔧 המתקן (GLM 4.7) מתקן את מה שנמצא...',
  saving: '💾 שומר את המשחק בפרויקט...',
  drawing: '🎨 הצייר (FLUX) מסיים לצייר...',
  done: '✅ מוכן!',
};

function progressBubble() {
  const div = document.createElement('div');
  div.className = 'msg bot ai-progress';
  div.innerHTML = '<div class="ai-status"></div><div class="ai-message"></div><div class="ai-images"></div><div class="ai-hint"></div>';
  div.querySelector('.ai-hint').textContent = '☁️ הבנייה רצה בשרת: אפשר לסגור את האפליקציה, והמשחק יישמר בפרויקט לבד.';
  els.chat.append(div);
  return div;
}

const stateIcon = (m) => m.state === 'failed' ? '❌' : m.state === 'slow' ? '🐢' : m.state === 'done' ? '✅' : m.state === 'waiting' ? '⏳' : (m.lines || 0) + ' שורות';

function showProgress(bubble, p) {
  bubble.querySelector('.ai-status').textContent = p.phase === 'writing' && p.lines
    ? `${PHASES.writing}... ${p.lines} שורות`
    : p.phase === 'team' ? `👷 ${p.team.length} בונים במקביל: ` + p.team.map(m => `${m.label} ${stateIcon(m)}`).join(' · ')
    : p.phase === 'reviewing' ? `🔍 ${p.reviewers.length > 1 ? p.reviewers.length + ' בודקים קוראים' : 'בודק קורא'} את הקוד: ` + p.reviewers.map(m => `${m.label} ${m.state === 'writing' ? '👀' : stateIcon(m)}`).join(' · ')
    : PHASES[p.phase] || PHASES.thinking;
  bubble.querySelector('.ai-message').textContent = p.message;
  const box = bubble.querySelector('.ai-images');
  for (const [id, img] of Object.entries(p.images)) {
    let tile = box.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!tile) { tile = document.createElement('div'); tile.className = 'ai-img'; tile.dataset.id = id; box.append(tile); }
    tile.className = 'ai-img ' + img.status;
    tile.title = img.description + (img.error ? '\n⚠️ ' + img.error : '');
    if (img.status === 'done' && !tile.querySelector('img')) { tile.innerHTML = ''; const im = document.createElement('img'); im.src = img.url; im.alt = id; tile.append(im); }
    else if (img.status === 'drawing' || img.status === 'waiting') tile.textContent = (img.status === 'waiting' || img.horde ? '⏳ ' : '🎨 ') + id;
    else if (img.status === 'failed') tile.textContent = '⚠️ ' + id;
  }
  els.chat.scrollTop = els.chat.scrollHeight;
}

// Builds running on the server that this page follows: job id -> { projectId, bubble }
const following = new Map();
let starting = false; // a build request is on its way to the server
const buildingHere = () => starting || (!!current && [...following.values()].some(f => f.projectId === current.id));
function refreshBusy() {
  const busy = buildingHere();
  $('sendBtn').disabled = busy;
  $('stopBtn').hidden = !busy;
}

async function aiSend(text) {
  if (buildingHere()) return;
  if (!cloud?.user) {
    addBubble('bot', '👤 כדי להשתמש ב-AI צריך להתחבר (ההרשמה בחינם).');
    if (cloud) openAuth('login');
    return;
  }
  if (!navigator.onLine) { addBubble('bot', '📡 אין חיבור לאינטרנט. ה-AI עובד בענן, אז צריך אינטרנט.'); return; }
  els.prompt.value = '';

  // Changes go into the current AI/code project; anything else starts a new one, so blocks are never overwritten.
  const fresh = current.mode !== 'code' || !current.html.trim() || /(^|\s)(חדש|חדשה)(\s|$)/.test(text);
  let target = current;
  if (fresh) {
    if (isPristine(current)) Object.assign(current, { mode: 'code', blocks: null, html: '', name: 'פרויקט AI', untouched: false });
    else target = createProject({ name: 'פרויקט AI', mode: 'code', html: '' });
    loadProject(target);
  }
  const { code, assets } = fresh ? { code: '', assets: {} } : splitAssets(target.html);
  target.messages.push({ role: 'user', text });
  addBubble('user', text);
  save(target);

  // The server builds it by itself (the app can close meanwhile).
  starting = true;
  refreshBusy();
  try {
    await cloud.flush(); // the project, with this message, reaches the cloud before the server writes into it
    const start = await ai.startJob({ prompt: text, code, assets, projectId: target.id });
    target.jobId = start.job;
    saveLocalOnly();
    followJob(start.job, target.id);
    loadProfile();
  } catch (err) {
    const msg = '⚠️ ' + (err.message || err);
    target.messages.push({ role: 'bot', text: msg });
    addBubble('bot', msg).className = 'msg err';
    save(target);
    if (err.code === 'no_messages') setTimeout(openCredits, 300);
  } finally {
    starting = false;
    refreshBusy();
  }
}

// ----- following a build that runs on the server -----
let frameHtml = '';

/** Takes the project as the server saved it. */
async function pullProject(id) {
  let row = null;
  try { row = await cloud.get(id); } catch { /* offline: keep what we have */ }
  let p = projects.find(x => x.id === id);
  if (!row) return p || null;
  if (!p) { p = normalize(row); projects.unshift(p); }
  else Object.assign(p, { name: row.name, mode: row.mode, blocks: row.blocks, html: row.html, messages: row.messages, updated: row.updated });
  p.synced = true;
  delete p.untouched;
  saveLocalOnly();
  renderProjects();
  return p;
}

function showProjectNow(p) {
  if (current !== p) return;
  els.code.value = p.html;
  renderChat();
  if (frameHtml !== p.html) showInFrame(p.html);
}

/**
 * Shows a server build as it goes (the game appears as soon as its code is ready, then each picture),
 * then plays the finished game once; if it hits errors, the server fixes them (up to two rounds).
 */
async function followJob(jobId, projectId, opts = {}) {
  if (following.has(jobId) || !ai) return;
  const f = { projectId, bubble: progressBubble() };
  following.set(jobId, f);
  if (current?.id !== projectId) f.bubble.remove(); // it appears when its project is opened
  refreshBusy();
  const end = () => { following.delete(jobId); f.bubble.remove(); refreshBusy(); };
  const status = (t) => { f.bubble.querySelector('.ai-status').textContent = t; };
  let shown = '';
  let switched = !!opts.quiet;
  let final;
  try {
    final = await ai.watchJob(jobId, {
      onUpdate: ({ job, parts }) => {
        showProgress(f.bubble, ai.progressOf(job, parts));
        if (job.html && current?.id === projectId) {
          const done = { ...(job.assets || {}) };
          for (const [id, img] of Object.entries(job.images || {})) if (img.status === 'done') done[id] = img;
          const key = job.html.length + ':' + Object.keys(done).length;
          if (key !== shown) {
            shown = key;
            const html = withAssets(job.html, done);
            els.code.value = html;
            showInFrame(html);
            if (!switched) { switched = true; setMobileView('preview'); }
          }
        }
      },
    });
  } catch (err) {
    end();
    const p = projects.find(x => x.id === projectId);
    if (p?.jobId === jobId) { delete p.jobId; saveLocalOnly(); }
    console.warn('build', jobId, err);
    return;
  }
  const { job } = final;
  const p = await pullProject(projectId);
  const latest = !p || !p.jobId || p.jobId === jobId;
  if (!p || !latest || [...following].some(([id, x]) => id !== jobId && x.projectId === projectId)) {
    // another build of this project is on its way: that one finishes the story
    end();
    if (p) showProjectNow(p);
    return;
  }
  if (job.status !== 'done') {
    end();
    if (job.error === 'stopped') p.messages.push({ role: 'bot', text: '⏹️ הבנייה נעצרה.' });
    delete p.jobId;
    save(p);
    showProjectNow(p);
    loadProfile();
    return;
  }
  // play it once like a player would
  status('🧪 משחק במשחק לבדוק שהכל עובד...');
  const errors = p.html.trim() ? await testRun(p.html, els.frame.getAttribute('sandbox')) : [];
  const round = opts.round || 0;
  if (errors.length && round < 2) {
    status(`🔧 מצאתי שגיאה ומתקן (${round + 1}/2): ${errors[0].slice(0, 80)}`);
    const parts = splitAssets(p.html);
    try {
      const fix = await ai.startJob({
        prompt: `When the page runs and someone starts playing, it throws these JavaScript errors: ${errors.join(' | ')}. Find the cause and fix it. Keep everything else the same.`,
        code: parts.code, assets: parts.assets, projectId, level: 'normal', fix: true,
      });
      p.jobId = fix.job;
      saveLocalOnly();
      end();
      followJob(fix.job, projectId, { round: round + 1, quiet: true });
      return;
    } catch { /* no fixes left today: say what was found */ }
  }
  // pictures from the volunteer service still have their background: cut them out here
  const polished = await ai.polishPictures(p.html, projectId).catch(() => null);
  if (polished) p.html = polished;
  p.messages.push({ role: 'bot', text: errors.length
    ? `⚠️ כשמשחקים, המשחק נתקל בשגיאה: ${errors[0].slice(0, 100)}. אפשר ללחוץ על "🔧 תקן שגיאה".`
    : round ? '🧪 שיחקתי במשחק אחרי התיקון: עכשיו הוא רץ בלי שגיאות.' : '🧪 שיחקתי במשחק: הוא נטען ורץ בלי שגיאות.' });
  delete p.jobId;
  end();
  save(p);
  showProjectNow(p);
  loadProfile();
}

/** Builds that went on while the app was closed (or that were started on another device). */
async function resumeJobs() {
  if (!cloud?.user || !ai) return;
  for (const p of projects) if (p.jobId) followJob(p.jobId, p.id, { quiet: true });
  let running = [];
  try { running = await ai.runningJobs(); } catch { return; }
  for (const j of running) {
    const p = projects.find(x => x.id === j.project_id);
    if (!p) continue;
    if (!p.jobId) { p.jobId = j.id; saveLocalOnly(); }
    followJob(j.id, p.id, { quiet: true, round: j.fix ? 1 : 0 });
  }
}

// ----- messages: a few free ones a day, and packs people buy. The server counts them; this only shows them. -----
const profile = { credits: null, admin: false, used: 0, tokens: 0, limits: { daily_messages: 3, daily_capacity: 3000000, user_share: 0.1 } };

async function loadProfile() {
  if (!cloud?.user) { profile.credits = null; profile.admin = false; renderMessages(); return; }
  const today = new Date().toISOString().slice(0, 10); // the server's day (UTC)
  const [{ data: me }, { data: usage }, { data: limits }] = await Promise.all([
    cloud.client.from('profiles').select('premium_credits, is_admin').maybeSingle(),
    cloud.client.from('ai_usage').select('kind, count').eq('day', today).in('kind', ['message', 'tokens']),
    cloud.client.from('ai_settings').select('daily_messages, daily_capacity, user_share').maybeSingle(),
  ]);
  profile.credits = me?.premium_credits ?? 0;
  profile.admin = !!me?.is_admin;
  profile.used = usage?.find(u => u.kind === 'message')?.count ?? 0;
  profile.tokens = usage?.find(u => u.kind === 'tokens')?.count ?? 0;
  if (limits) profile.limits = limits;
  renderMessages();
  if (profile.admin) checkRequests();
}

function renderMessages() {
  const L = profile.limits;
  const free = Math.max(0, L.daily_messages - profile.used);
  const share = L.daily_capacity * L.user_share;
  const pct = share ? Math.min(100, Math.round(profile.tokens / share * 100)) : 0;
  $('msgLeft').textContent = profile.credits == null ? '👤 התחברו כדי להשתמש ב-AI'
    : `💬 ${free}/${L.daily_messages} היום` + (pct >= 100 ? ' · נגמר ה-10% של היום' : '') + (profile.credits ? ` · ⭐ ${profile.credits} קנויות` : '');
  $('msgLeft').title = `השתמשת היום ב-${pct}% מהחלק שלך ב-AI`;
  $('dailyMsgs').textContent = L.daily_messages;
  $('sharePct').textContent = Math.round(L.user_share * 100) + '%';
  $('creditsBalance').textContent = profile.credits == null ? 'צריך להתחבר כדי להשתמש ב-AI.'
    : `נשארו לך היום ${free} הודעות בחינם${profile.credits ? `, ועוד ${profile.credits} הודעות שקנית ⭐` : ''}.`;
  $('usageBar').style.width = pct + '%';
  $('usageText').textContent = profile.credits == null ? '' : `השתמשת היום ב-${pct}% מהחלק שלך ב-AI (${Math.round(L.user_share * 100)}% מכל ה-AI של היום).`;
  $('adminOpen').hidden = !profile.admin;
}

async function loadMyRequests() {
  const box = $('myRequests');
  box.innerHTML = '';
  const { data } = await cloud.client.from('purchase_requests').select('pack, status, created_at').order('created_at', { ascending: false }).limit(5);
  for (const r of data || []) {
    const row = document.createElement('div');
    if (r.status !== 'pending') row.className = 'done';
    row.textContent = `${r.pack} הודעות · ${new Date(r.created_at).toLocaleDateString('he-IL')} · ${{ pending: '⏳ מחכה לאישור', approved: '✅ אושר', rejected: '❌ לא אושר' }[r.status] || r.status}`;
    box.append(row);
  }
}

function openCredits() {
  if (!cloud?.user) { openAuth('login'); return; }
  for (const id of ['redeemErr', 'redeemOk', 'buyErr', 'buyOk']) $(id).textContent = '';
  $('buyText').textContent = PREMIUM_BUY_TEXT;
  renderMessages();
  if (!$('creditsDialog').open) $('creditsDialog').showModal();
  loadProfile();
  loadMyRequests();
}

$('buyBtn').onclick = openCredits;
$('creditsClose').onclick = () => $('creditsDialog').close();
$('buyForm').onsubmit = async (e) => {
  e.preventDefault();
  $('buyErr').textContent = ''; $('buyOk').textContent = '';
  const pack = Number(new FormData(e.target).get('pack'));
  const { error } = await cloud.client.rpc('request_purchase', { p_pack: pack, p_note: $('buyNote').value.trim() });
  if (error) {
    $('buyErr').textContent = /too_many/.test(error.message) ? 'כבר יש לך 3 בקשות שמחכות לאישור.' : errorText(error);
    return;
  }
  $('buyOk').textContent = `📩 הבקשה ל-${pack} הודעות נשלחה למנהל. אחרי שהוא יאשר, ההודעות יתווספו לך לבד.`;
  $('buyNote').value = '';
  loadMyRequests();
};
$('redeemForm').onsubmit = async (e) => {
  e.preventDefault();
  $('redeemErr').textContent = ''; $('redeemOk').textContent = '';
  const code = $('redeemCode').value.trim();
  if (!code) return;
  const { data, error } = await cloud.client.rpc('redeem_code', { p_code: code });
  if (error) { $('redeemErr').textContent = errorText(error); return; }
  if (data === -1) $('redeemErr').textContent = 'הקוד לא נכון, או שכבר השתמשו בו.';
  else if (data === -2) $('redeemErr').textContent = 'יותר מדי ניסיונות היום. נסה שוב מחר.';
  else {
    $('redeemOk').textContent = `✅ הקוד הופעל! יש לך עכשיו ${data} הודעות שקנית.`;
    profile.credits = data;
    $('redeemCode').value = '';
  }
  loadProfile();
};

// The owner's screen. The buttons are only a convenience: the database refuses anyone who isn't an admin.
let knownPending = -1;
async function checkRequests() {
  const { data, error } = await cloud.client.rpc('list_purchase_requests');
  if (error) return [];
  const pending = (data || []).filter(r => r.status === 'pending');
  $('adminBadge').textContent = $('adminBadge2').textContent = pending.length || '';
  // a new request arrived: tell the owner here in the chat
  if (knownPending >= 0 && pending.length > knownPending) addBubble('bot', `🛎️ בקשת קנייה חדשה: ${pending[0].email} רוצה ${pending[0].pack} הודעות. אפשר לאשר ב-⭐ ← 🛠️ ניהול.`);
  else if (knownPending < 0 && pending.length) addBubble('bot', `🛎️ יש ${pending.length} בקשות קנייה שמחכות לאישור שלך (⭐ ← 🛠️ ניהול).`);
  knownPending = pending.length;
  return data || [];
}
setInterval(() => { if (profile.admin) checkRequests(); }, 120000);

async function loadAdmin() {
  const list = await checkRequests();
  const box = $('requestsList');
  box.innerHTML = '';
  if (!list.length) box.textContent = 'אין בקשות עדיין.';
  for (const r of list.slice(0, 30)) {
    const row = document.createElement('div');
    if (r.status !== 'pending') row.className = 'done';
    const who = document.createElement('p'); who.className = 'who'; who.textContent = r.email;
    const what = document.createElement('span');
    what.textContent = `${r.pack} הודעות · ${new Date(r.created_at).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}${r.note ? ' · ' + r.note : ''}${r.status !== 'pending' ? (r.status === 'approved' ? ' · ✅' : ' · ❌') : ''}`;
    row.append(who, what);
    if (r.status === 'pending') {
      for (const [label, approve] of [['✅ אשר', true], ['❌ דחה', false]]) {
        const b = document.createElement('button');
        b.className = approve ? 'btn' : 'btn-ghost btn-danger';
        b.textContent = label;
        b.onclick = async () => {
          b.disabled = true;
          const { data, error } = await cloud.client.rpc('decide_purchase', { p_id: r.id, p_approve: approve });
          $('adminMsg').textContent = error ? '⚠️ ' + errorText(error) : approve ? `✅ ${r.email} קיבל ${r.pack} הודעות (יש לו עכשיו ${data}).` : '❌ הבקשה נדחתה.';
          loadAdmin();
        };
        row.append(b);
      }
    }
    box.append(row);
  }
  const { data: u } = await cloud.client.rpc('usage_today');
  const t = u?.[0];
  const L = profile.limits;
  if (t) $('usageToday').textContent = `${t.builds} בניות, ${t.messages} הודעות, ${t.users} משתמשים. ה-AI שנוצל היום: ${Number(t.tokens).toLocaleString('he-IL')} טוקנים, ${Math.round(t.tokens / L.daily_capacity * 100)}% מהמכסה היומית (${Number(L.daily_capacity).toLocaleString('he-IL')}). כל משתמש יכול עד ${Math.round(L.user_share * 100)}%.`;
  $('limitMsgs').value = L.daily_messages;
  $('limitCapacity').value = L.daily_capacity;
  loadCodes();
}
async function loadCodes() {
  const { data, error } = await cloud.client.rpc('list_codes');
  const box = $('codesList');
  box.innerHTML = '';
  if (error) { box.textContent = errorText(error); return; }
  for (const c of data || []) {
    const row = document.createElement('div');
    if (c.redeemed) row.className = 'used';
    const a = document.createElement('span'); a.dir = 'ltr'; a.textContent = c.code;
    const b = document.createElement('span'); b.textContent = `${c.credits} ⭐${c.note ? ' · ' + c.note : ''}${c.redeemed ? ' · נוצל' : ''}`;
    row.append(a, b);
    box.append(row);
  }
}
$('adminOpen').onclick = () => { $('adminMsg').textContent = ''; $('codesOut').textContent = ''; $('adminDialog').showModal(); loadAdmin(); };
$('adminClose').onclick = () => $('adminDialog').close();
$('limitsForm').onsubmit = async (e) => {
  e.preventDefault();
  const { error } = await cloud.client.rpc('set_ai_settings', { p_messages: +$('limitMsgs').value, p_capacity: +$('limitCapacity').value });
  $('adminMsg').textContent = error ? '⚠️ ' + errorText(error) : '✅ נשמר.';
  await loadProfile();
  loadAdmin();
};
$('codesForm').onsubmit = async (e) => {
  e.preventDefault();
  const { data, error } = await cloud.client.rpc('create_codes', { p_count: +$('codesCount').value, p_credits: +$('codesCredits').value, p_note: $('codesNote').value.trim() || null });
  $('codesOut').textContent = error ? '⚠️ ' + errorText(error) : (data || []).join('\n');
  loadCodes();
};
$('giveForm').onsubmit = async (e) => {
  e.preventDefault();
  const { data, error } = await cloud.client.rpc('give_credits', { p_email: $('giveEmail').value.trim(), p_credits: +$('giveCredits').value });
  $('adminMsg').textContent = error ? '⚠️ ' + (/no_such_user/.test(error.message) ? 'אין משתמש עם המייל הזה' : errorText(error)) : `✅ עכשיו יש לו ${data} הודעות שקנה`;
  loadProfile();
};

function setAiMode(on) {
  aiMode = !!ai && on;
  store.set('appBuilder.aiMode2', aiMode);
  $('aiEngine').hidden = !aiMode;
  document.querySelectorAll('[data-ai]').forEach(b => b.classList.toggle('on', (b.dataset.ai === 'on') === aiMode));
  els.prompt.placeholder = aiMode ? 'תאר כל משחק או אפליקציה... למשל: משחק נינג\'ה שקופץ בין גגות' : 'מה לבנות? למשל: משחק שתופסים בו חתולים';
  if (current) renderChat();
}

function setMobileView(view) {
  const b = document.querySelector(`[data-view="${view}"]`);
  if (b && getComputedStyle(document.querySelector('nav.mobile')).display !== 'none') b.click();
}

$('aiTab').hidden = !ai;
document.querySelectorAll('[data-ai]').forEach(b => b.onclick = () => setAiMode(b.dataset.ai === 'on'));
$('stopBtn').onclick = () => {
  // ask the server to stop the build
  for (const [id, f] of following) if (f.projectId === current?.id) ai.jobAction('job-cancel', id).catch((err) => addBubble('bot', '⚠️ ' + err.message));
};
setAiMode(aiMode);

// ---------- wiring ----------
$('sendBtn').onclick = () => send();
els.prompt.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});

els.select.onchange = () => {
  const p = projects.find(x => x.id === els.select.value);
  if (p) loadProject(p);
};
$('newBtn').onclick = () => loadProject(createProject());
$('newBlocksBtn').onclick = () => loadProject(createProject());
$('renameBtn').onclick = () => {
  const name = prompt('שם חדש לפרויקט:', current.name);
  if (name && name.trim()) { current.name = name.trim(); delete current.untouched; save(); renderProjects(); }
};
$('deleteBtn').onclick = () => {
  if (!confirm(`למחוק את "${current.name}"?`)) return;
  const gone = current.id;
  projects = projects.filter(p => p.id !== gone);
  cloud?.remove(gone);
  if (!projects.length) createProject();
  saveLocalOnly();
  loadProject(projects[0]);
};

$('undoBtn').onclick = () => ws.undo(false);
$('redoBtn').onclick = () => ws.undo(true);
$('tidyBtn').onclick = () => ws.cleanUp();

document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-tab]').forEach(x => x.classList.toggle('on', x === b));
  const code = b.dataset.tab === 'code';
  els.codePane.hidden = !code;
  els.blocksPane.hidden = code;
  if (!code) showStart();
});
document.querySelectorAll('[data-device]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-device]').forEach(x => x.classList.toggle('on', x === b));
  els.frameWrap.classList.toggle('phone', b.dataset.device === 'phone');
});
document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-view]').forEach(x => x.classList.toggle('on', x === b));
  els.main.className = 'v-' + b.dataset.view;
  if (b.dataset.view === 'work') showStart();
});
window.addEventListener('resize', () => Blockly.svgResize(ws));

els.code.addEventListener('input', () => {
  if (current.mode !== 'code') return;
  current.html = els.code.value;
  save();
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => { showInFrame(current.html); }, 800);
});
els.toCodeBtn.onclick = () => {
  if (!confirm('להמיר את הפרויקט לקוד חופשי? אחרי זה לא תוכל לערוך אותו בבלוקים (העותק בבלוקים יישמר כפרויקט נפרד).')) return;
  const copy = createProject({ name: current.name + ' (קוד)', mode: 'code', html: currentHtml() });
  loadProject(copy);
  document.querySelector('[data-tab="code"]').click();
};

$('runBtn').onclick = () => { els.frame.srcdoc = ''; render(); };

// ----- errors in the running app: show a fix button -----
let frameErrors = [];
function showInFrame(html) {
  frameHtml = html;
  frameErrors = [];
  $('fixBtn').hidden = true;
  els.frame.srcdoc = withReporter(html);
}
addEventListener('message', (e) => {
  if (e.source !== els.frame.contentWindow || e.data?.type !== 'app-error') return;
  if (!frameErrors.includes(e.data.message)) frameErrors.push(e.data.message);
  $('fixBtn').hidden = current?.mode !== 'code';
  $('fixBtn').title = frameErrors.join('\n');
});
$('fixBtn').onclick = () => {
  if (!aiMode) setAiMode(true);
  aiSend(`תקן את השגיאה במשחק: ${frameErrors.slice(0, 3).join(' | ')}`);
};
$('downloadBtn').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([currentHtml()], { type: 'text/html' }));
  a.download = (current.name.replace(/[\\/:*?"<>|]/g, '').trim() || 'app') + '.html';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('openBtn').onclick = () => {
  // The app runs inside a sandboxed iframe so it can't reach this page's saved projects.
  const win = window.open('', '_blank');
  if (!win) return;
  win.document.title = current.name;
  win.document.body.style.margin = '0';
  const frame = win.document.createElement('iframe');
  frame.setAttribute('sandbox', els.frame.getAttribute('sandbox'));
  frame.style.cssText = 'border:0;width:100vw;height:100vh;display:block';
  frame.srcdoc = currentHtml();
  win.document.body.append(frame);
};

// ---------- accounts & syncing ----------
function openSaved() {
  if (!projects.length) createProject();
  const savedId = store.get(userKey(CURRENT_STORE), null);
  loadProject(projects.find(p => p.id === savedId) || projects[0]);
}

// Projects made before signing in move into the account, so nothing is lost.
function adoptGuestProjects() {
  const guest = store.get(PROJECTS_STORE, []).map(normalize).filter(p => !isPristine(p));
  if (!guest.length) return 0;
  const have = new Set(projects.map(p => p.id));
  for (const p of guest) if (!have.has(p.id)) { p.synced = false; projects.push(p); }
  store.set(PROJECTS_STORE, []);
  saveLocalOnly();
  return guest.length;
}

async function syncFromCloud() {
  let remote;
  try {
    remote = await cloud.list();
  } catch (err) {
    els.sync.textContent = SYNC_TEXT.error;
    els.sync.title = errorText(err);
    return;
  }
  const remoteById = new Map(remote.map(r => [r.id, { ...r, synced: true }]));
  const merged = [];
  const toUpload = [];
  for (const l of projects) {
    const r = remoteById.get(l.id);
    if (r) {
      const pick = r.updated >= l.updated ? r : l;
      if (l.jobId) pick.jobId = l.jobId; // the server is building it
      merged.push(pick);
      if (l.updated > r.updated && !l.jobId) toUpload.push(l);
      remoteById.delete(l.id);
    }
    else if (l.synced) { /* deleted on another device */ }
    else if (!isPristine(l) || !remote.length) { merged.push(l); if (!isPristine(l)) toUpload.push(l); }
  }
  merged.push(...remoteById.values());
  merged.sort((a, b) => b.updated - a.updated);
  const currentId = current?.id;
  const before = current;
  projects = merged;
  if (toUpload.length) {
    els.sync.textContent = SYNC_TEXT.saving;
    const error = await cloud.upload(toUpload);
    if (error) { els.sync.textContent = SYNC_TEXT.error; els.sync.title = errorText(error); }
    else { toUpload.forEach(p => { p.synced = true; }); els.sync.textContent = SYNC_TEXT.saved; }
  } else els.sync.textContent = SYNC_TEXT.saved;
  saveLocalOnly();
  const same = projects.find(p => p.id === currentId);
  if (!same) openSaved();
  else if (same !== before) loadProject(same);
  else renderProjects();
}

async function setUser(user) {
  cloud.setUser(user);
  els.sync.textContent = '';
  els.sync.title = '';
  projects = readLocal();
  const moved = user ? adoptGuestProjects() : 0;
  openSaved();
  renderAccount();
  loadProfile();
  if (user) {
    await syncFromCloud();
    if (moved) addBubble('bot', `☁️ העברתי ${moved} פרויקטים לחשבון שלך. עכשיו הם יופיעו בכל מכשיר שתתחבר ממנו.`);
    resumeJobs();
  }
}

function renderAccount() {
  els.accountBtn.hidden = !cloud;
  const u = cloud?.user;
  els.accountBtn.textContent = u ? '👤 ' + u.email.split('@')[0] : '👤 התחברות';
  els.accountBtn.title = u ? u.email : 'התחברות ושמירה בענן';
}

// ----- the sign-in dialog -----
const A = {
  title: $('authTitle'), note: $('authNote'), email: $('authEmail'), pass: $('authPass'), err: $('authErr'),
  ok: $('authOk'), submit: $('authSubmit'), alt: $('authAlt'), forgot: $('authForgot'), signOut: $('authSignOut'),
  form: $('authForm'), who: $('authWho'),
};
let authMode = 'login';
const AUTH_MODES = {
  login: { title: '👤 התחברות', submit: 'התחבר', alt: 'אין לך חשבון? להרשמה', note: 'מתחברים כדי לשמור את הפרויקטים בענן ולפתוח אותם מכל מכשיר.' },
  signup: { title: '✨ הרשמה', submit: 'צור חשבון', alt: 'כבר יש לך חשבון? להתחברות', note: 'ההרשמה בחינם. אחרי ההרשמה יגיע אליך מייל לאישור.' },
  reset: { title: '🔑 שכחתי סיסמה', submit: 'שלח לי קישור', alt: 'חזרה להתחברות', note: 'נשלח לך מייל עם קישור לבחירת סיסמה חדשה.' },
  newpass: { title: '🔑 סיסמה חדשה', submit: 'שמור סיסמה', alt: '', note: 'בחר סיסמה חדשה לחשבון שלך.' },
  account: { title: '👤 החשבון שלי', submit: '', alt: '', note: 'הפרויקטים שלך נשמרים בענן ויופיעו בכל מכשיר שתתחבר ממנו.' },
};
function openAuth(mode) {
  authMode = mode;
  const m = AUTH_MODES[mode];
  A.title.textContent = m.title;
  A.note.textContent = m.note;
  A.err.textContent = ''; A.ok.textContent = '';
  A.form.hidden = mode === 'account';
  A.email.hidden = mode === 'newpass';
  A.pass.hidden = mode === 'reset';
  A.pass.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  A.submit.textContent = m.submit;
  A.alt.textContent = m.alt; A.alt.hidden = !m.alt;
  A.forgot.hidden = mode !== 'login';
  A.signOut.hidden = mode !== 'account';
  A.who.textContent = mode === 'account' ? cloud.user.email : '';
  if (!els.auth.open) els.auth.showModal();
  setTimeout(() => (mode === 'newpass' ? A.pass : A.email).focus(), 50);
}

els.accountBtn.onclick = () => openAuth(cloud.user ? 'account' : 'login');
A.alt.onclick = () => openAuth(authMode === 'login' ? 'signup' : 'login');
A.forgot.onclick = () => openAuth('reset');
$('authClose').onclick = () => els.auth.close();
A.signOut.onclick = async () => {
  A.signOut.disabled = true;
  const error = await cloud.signOut();
  A.signOut.disabled = false;
  if (error) { A.err.textContent = errorText(error); return; }
  els.auth.close();
};
A.form.onsubmit = async (e) => {
  e.preventDefault();
  const email = A.email.value.trim();
  const password = A.pass.value;
  A.err.textContent = ''; A.ok.textContent = '';
  if (authMode !== 'newpass' && !/^\S+@\S+\.\S+$/.test(email)) { A.err.textContent = 'כתוב כתובת מייל תקינה'; return; }
  if (authMode !== 'reset' && password.length < 6) { A.err.textContent = 'הסיסמה צריכה להיות לפחות 6 תווים'; return; }
  A.submit.disabled = true;
  try {
    if (authMode === 'login') {
      const error = await cloud.signIn(email, password);
      if (error) A.err.textContent = errorText(error); else els.auth.close();
    } else if (authMode === 'signup') {
      const res = await cloud.signUp(email, password);
      if (res.error) A.err.textContent = errorText(res.error);
      else if (res.needsConfirm) A.ok.textContent = '📧 שלחנו לך מייל. לחץ על הקישור שבו כדי לאשר את החשבון, ואז התחבר.';
      else els.auth.close();
    } else if (authMode === 'reset') {
      const error = await cloud.resetPassword(email);
      if (error) A.err.textContent = errorText(error); else A.ok.textContent = '📧 אם יש חשבון עם המייל הזה, נשלח אליו קישור.';
    } else if (authMode === 'newpass') {
      const error = await cloud.newPassword(password);
      if (error) A.err.textContent = errorText(error); else { A.ok.textContent = '✅ הסיסמה עודכנה'; setTimeout(() => els.auth.close(), 1200); }
    }
  } finally {
    A.submit.disabled = false;
  }
};

// ---------- start ----------
async function start() {
  if (cloud) {
    let user = null;
    try { user = await cloud.session(); } catch { /* offline: keep working locally */ }
    await setUser(user);
    cloud.onAuth((event, u) => {
      if ((u?.id ?? null) !== (cloud.user?.id ?? null)) setUser(u).then(() => { if (event === 'PASSWORD_RECOVERY') openAuth('newpass'); });
      else if (event === 'PASSWORD_RECOVERY') openAuth('newpass');
    });
  } else {
    projects = readLocal();
    openSaved();
    renderAccount();
  }
}
start();
