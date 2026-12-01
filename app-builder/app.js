/* global Blockly */
import { TOOLBOX, generateCode, pageTitle } from './blocks.js';
import { buildHtml } from './runtime.js';
import { assist } from './assistant.js';
import { TEMPLATES } from './templates.js';
import { createCloud, errorText } from './cloud.js';
import { PREMIUM_BUY_TEXT } from './config.js';
import { createAI, withAssets, splitAssets, parseAnswer, withReporter, testRun } from './ai.js';
import { DEVICE_MODELS, deviceSupport, isDownloaded, load as loadDeviceModel, remove as removeDeviceModel, modelInfo } from './device-ai.js';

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
let aiAbort = null;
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
    ? '<b>✨ מצב AI</b>תאר כל משחק, אפליקציה או אתר שבא לך. ה-AI כותב את הקוד ומצייר את הגרפיקה, ואחר כך אפשר לבקש ממנו שינויים. כדי להתחיל משהו חדש לוחצים ➕ חדש.'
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

// ---------- AI: Claude writes the code, an image AI draws the pictures ----------
const PHASES = {
  thinking: '🤔 ה-AI חושב על התכנון...',
  thinkingPremium: '⭐ ה-AI המשודרג חושב לעומק... (בנייה משודרגת לוקחת 2–5 דקות)',
  writing: '✍️ כותב קוד',
  continuing: '✍️ ממשיך לכתוב...',
  drawing: '🎨 מסיים לצייר...',
  checking: '🔍 בודק את הקוד ומתקן בעיות...',
  fixing: '🔧 מתקן את השגיאה...',
  saving: '💾 שומר את המשחק בפרויקט...',
  done: '✅ מוכן!',
};

function progressBubble(server = false) {
  const div = document.createElement('div');
  div.className = 'msg bot ai-progress';
  div.innerHTML = '<div class="ai-status"></div><div class="ai-message"></div><div class="ai-images"></div><div class="ai-hint"></div>';
  if (server) div.querySelector('.ai-hint').textContent = '☁️ הבנייה רצה בשרת: אפשר לסגור את האפליקציה, והמשחק יישמר בפרויקט לבד.';
  els.chat.append(div);
  return div;
}

function showProgress(bubble, p) {
  const lines = p.lines || (p.html ? p.html.split('\n').length : 0);
  const who = {
    claude: '⭐ Claude', 'cloudflare-premium': '⭐ משודרג', 'cloudflare-top': '⭐ משודרג', 'groq-premium': '⭐ משודרג',
    'groq-ultra': '🚀 אולטרה', 'cloudflare-ultra': '🚀 אולטרה', team: '🚀 צוות', 'groq-qwen': 'Qwen 3.8', 'cloudflare-qwen': 'Qwen 3.8', 'groq-oss': 'gpt-oss', 'cloudflare-oss': 'gpt-oss', cloudflare: 'Cloudflare', cerebras: 'Cerebras', groq: 'Groq',
    openrouter: 'OpenRouter', mistral: 'Mistral', github: 'GitHub', gemini: 'Gemini', pollinations: 'Pollinations', device: 'במכשיר',
  }[p.provider];
  bubble.querySelector('.ai-status').textContent = p.phase === 'writing' && lines
    ? `${PHASES.writing}${who ? ' (' + who + ')' : ''}... ${lines} שורות`
    : p.phase === 'planning' ? '🧠 מודל 1 מתכנן את המשחק: שליטה, מסכים, ניקוד וציורים...'
    : p.phase === 'team' ? '👷 שלושה מודלים בונים במקביל: ' + (p.team || []).map(m => `${m.label} ${m.state === 'failed' ? '❌' : m.state === 'slow' ? '🐢' : m.state === 'done' ? '✅' : m.state === 'waiting' ? '⏳' : ((m.lines ?? m.text.split('\n').length) + ' שורות')}`).join(' · ')
    : p.phase === 'judging' ? '🏆 משחק בשלוש הגרסאות ובוחר את הכי טובה...'
    : p.phase === 'loading'
      ? `📥 מכין את ה-AI במכשיר... ${p.load ? Math.round(p.load.fraction * 100) + '%' : ''}`
      : p.phase === 'thinking' && p.premium ? PHASES.thinkingPremium : (PHASES[p.phase] || PHASES.thinking);
  bubble.querySelector('.ai-message').textContent = p.message;
  const box = bubble.querySelector('.ai-images');
  for (const [id, img] of Object.entries(p.images)) {
    let tile = box.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!tile) { tile = document.createElement('div'); tile.className = 'ai-img'; tile.dataset.id = id; box.append(tile); }
    tile.className = 'ai-img ' + img.status;
    tile.title = img.description + (img.error ? '\n⚠️ ' + img.error : '');
    if (img.status === 'done' && !tile.querySelector('img')) { tile.innerHTML = ''; const im = document.createElement('img'); im.src = img.url; im.alt = id; tile.append(im); }
    else if (img.status === 'drawing' || img.status === 'waiting') tile.textContent = (img.status === 'waiting' || img.note === 'horde' || img.horde ? '⏳ ' : '🎨 ') + id;
    else if (img.status === 'failed') tile.textContent = '⚠️ ' + id;
  }
  els.chat.scrollTop = els.chat.scrollHeight;
}

// Builds running on the server that this page follows: job id -> { projectId, bubble }
const following = new Map();
let starting = false; // a build request is on its way to the server
const buildingHere = () => starting || !!aiAbort || (!!current && [...following.values()].some(f => f.projectId === current.id));
function refreshBusy() {
  const busy = buildingHere();
  $('sendBtn').disabled = busy;
  $('stopBtn').hidden = !busy;
}
const setAiBusy = refreshBusy;

async function aiSend(text) {
  if (buildingHere()) return;
  const premium = premiumOn && !!cloud?.user;
  const ultra = aiLevel === 'ultra' && !!cloud?.user;
  if (premium && profile.credits === 0) {
    addBubble('bot', '⭐ נגמרו לך הקרדיטים ל-AI המשודרג. אפשר להפעיל קוד, או לכבות את ה-AI המשודרג ולהמשיך בחינם.');
    openCredits();
    return;
  }
  const where = premium ? 'cloud' : aiWhere();
  const deviceReady = !!device.ready[device.key];
  if (where === 'device' && !deviceReady) { openDevice(); return; }
  if (!cloud?.user && !(where === 'auto' && deviceReady)) {
    addBubble('bot', '👤 כדי להשתמש ב-AI בענן צריך להתחבר (ההרשמה בחינם). אפשר גם להוריד AI למכשיר 📱 ולבנות בלי התחברות.');
    if (cloud) openAuth('login');
    return;
  }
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

  // Signed in and online: the server builds it by itself (the app can close meanwhile).
  let startNote = '';
  if (where !== 'device' && cloud?.user && navigator.onLine) {
    starting = true;
    refreshBusy();
    try {
      await cloud.flush(); // the project, with this message, reaches the cloud before the server writes into it
      const level = premium ? 'premium' : ultra ? 'ultra' : 'normal';
      const start = await ai.startJob({ prompt: text, code, assets, projectId: target.id, level });
      target.jobId = start.job;
      saveLocalOnly();
      if (premium) loadProfile();
      followJob(start.job, target.id);
      return;
    } catch (err) {
      // the server couldn't take it (daily limit...): the AI on this device builds it, if there is one
      if (where !== 'auto' || !deviceReady || ['no_credits', 'busy'].includes(err.code)) {
        if (err.code === 'no_credits') setTimeout(openCredits, 300);
        target.messages.push({ role: 'bot', text: '⚠️ ' + (err.message || err) });
        addBubble('bot', '⚠️ ' + (err.message || err)).className = 'msg err';
        save(target);
        return;
      }
      startNote = err.message;
    } finally {
      starting = false;
      refreshBusy();
    }
  }

  const bubble = progressBubble();
  aiAbort = new AbortController();
  setAiBusy(true);
  let previewed = false;
  let shownPictures = 0;
  try {
    const res = await ai.build({
      prompt: text, code, assets, projectId: target.id, signal: aiAbort.signal,
      where: startNote ? 'device' : where, deviceKey: device.key, deviceReady, premium, ultra,
      onProgress: (p) => {
        showProgress(bubble, p);
        if (current === target && p.html) els.code.value = p.html;
        // As soon as the code is complete: save it (nothing is lost if the page closes) and show it.
        // Then every picture that arrives appears in the game.
        const codeReady = ['drawing', 'done'].includes(p.phase) && !p.patched;
        const done = { ...assets };
        for (const [id, img] of Object.entries(p.images)) if (img.status === 'done') done[id] = img;
        const pictures = Object.keys(done).length;
        if (codeReady && (!previewed || pictures > shownPictures)) {
          const html = parseAnswer(p.text).html;
          if (html.trim()) {
            if (!previewed) { target.html = withAssets(html, done); save(target); }
            previewed = true;
            shownPictures = pictures;
            if (current === target) { showInFrame(withAssets(html, done)); setMobileView('preview'); }
          }
        }
      },
    });
    target.html = withAssets(res.code, res.assets);

    // Play the game like a player would; if it hits errors, the AI fixes them (up to two rounds).
    let fixed = 0;
    let errors = [];
    for (let round = 1; round <= 2; round++) {
      bubble.querySelector('.ai-status').textContent = '🧪 בודק את המשחק...';
      errors = await testRun(target.html, els.frame.getAttribute('sandbox'));
      if (!errors.length || aiAbort.signal.aborted) break;
      bubble.querySelector('.ai-status').textContent = `🔧 מצאתי שגיאה ומתקן (${round}/2): ${errors[0].slice(0, 80)}`;
      const parts = splitAssets(target.html);
      try {
        const repair = await ai.build({
          prompt: `When the page runs and someone starts playing, it throws these JavaScript errors: ${errors.join(' | ')}. Find the cause and fix it. Keep everything else the same.`,
          code: parts.code, assets: parts.assets, projectId: target.id, signal: aiAbort.signal,
          // fixes are small patches: the free, fast AI does them even for premium builds
          where: premium ? 'auto' : where, deviceKey: device.key, deviceReady, fix: true,
          onProgress: (p) => { if (current === target && p.html) els.code.value = p.html; },
        });
        target.html = withAssets(repair.code, repair.assets);
        fixed = round;
        errors = [];
      } catch {
        break;
      }
    }
    if (fixed && !errors.length) errors = await testRun(target.html, els.frame.getAttribute('sandbox'));

    const title = (res.code.match(/<title>([^<]{1,60})<\/title>/i) || [])[1];
    if (title && ['פרויקט AI', 'פרויקט חדש'].includes(target.name)) target.name = title.trim();
    const failed = Object.entries(res.images).filter(([, i]) => i.status === 'failed');
    let reply = res.message || 'מוכן! ✨';
    if (startNote) res.note = startNote;
    if (res.note && res.provider === 'device') reply += `\n📱 הענן לא היה זמין (${res.note}), אז ה-AI שבמכשיר בנה את זה.`;
    else if (res.note) reply += `\n${res.note}`;
    if (failed.length) reply += `\n⚠️ ${failed.length > 1 ? failed.length + ' ציורים לא הצליחו' : 'ציור אחד לא הצליח'}, אז המשחק משתמש בציור פשוט במקומם. אפשר לבקש "תצייר מחדש את ה${failed[0][0]}".`;
    if (res.cut) reply += '\n⚠️ הקוד ארוך מאוד ונחתך. אפשר לבקש "תמשיך" או גרסה פשוטה יותר.';
    if (res.pending) {
      reply += '\n🎨 עוד ציורים בדרך. הם יופיעו במשחק לבד כשיהיו מוכנים.';
      res.pending.then((later) => {
        // late pictures: add them to the game as it is now (after any fixes) and save
        const now = splitAssets(target.html);
        target.html = withAssets(now.code, { ...now.assets, ...later });
        save(target);
        if (current === target) { els.code.value = target.html; showInFrame(target.html); }
        const note = document.createElement('div');
        note.className = 'msg bot';
        note.textContent = '🎨 כל הציורים מוכנים והוספתי אותם למשחק!';
        els.chat.append(note);
        els.chat.scrollTop = els.chat.scrollHeight;
      });
    }
    if (fixed && !errors.length) reply += `\n🔧 בדקתי את המשחק ותיקנתי ${fixed > 1 ? 'כמה שגיאות' : 'שגיאה'} שמצאתי.`;
    else if (errors.length) reply += `\n⚠️ נשארה שגיאה: ${errors[0].slice(0, 100)}. אפשר ללחוץ על "🔧 תקן שגיאה".`;
    else reply += '\n🧪 בדקתי: המשחק נטען ורץ בלי שגיאות.';
    target.messages.push({ role: 'bot', text: reply });
    bubble.querySelector('.ai-status').textContent = PHASES.done;
    bubble.querySelector('.ai-message').textContent = reply;
    save(target);
    if (current === target) { els.code.value = target.html; renderProjects(); showInFrame(target.html); setMobileView('preview'); }
  } catch (err) {
    const msg = aiAbort?.signal.aborted ? 'הבנייה נעצרה.' : (err.message || String(err));
    if (err.code === 'no_credits') setTimeout(openCredits, 300);
    bubble.className = 'msg err';
    bubble.textContent = '⚠️ ' + msg;
    target.messages.push({ role: 'bot', text: '⚠️ ' + msg });
    save(target);
    if (current === target && !target.html.trim()) els.code.value = '';
  } finally {
    aiAbort = null;
    setAiBusy(false);
    if (premium) loadProfile();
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
  const f = { projectId, bubble: progressBubble(true) };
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
    if (job.level === 'premium') loadProfile();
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
  if (job.level === 'premium') loadProfile();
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

// ----- AI on the device -----
const device = { key: store.get('appBuilder.deviceModel', null), ready: {}, support: null, busy: false };
const aiWhere = () => $('aiWhere').value;

async function refreshDevice() {
  device.support = device.support || await deviceSupport();
  if (!device.key) device.key = device.support.ok ? device.support.recommended : 'strong';
  if (device.support.ok) for (const m of DEVICE_MODELS) device.ready[m.key] = await isDownloaded(m.key);
  const m = modelInfo(device.key);
  $('deviceBtn').textContent = !device.support.ok ? '📱 לא נתמך כאן' : device.ready[device.key] ? `✅ ${m.name}` : '📱 הורד AI למכשיר';
}

function renderDeviceDialog() {
  const s = device.support;
  $('deviceSupport').textContent = !s ? 'בודק את המכשיר...' : s.ok
    ? `✅ המכשיר תומך ב-WebGPU${s.gpu ? ' (' + s.gpu + ')' : ''}. זיכרון: בערך ${s.memoryGB}GB.`
    : '❌ ' + s.reason;
  const box = $('deviceModels');
  box.innerHTML = '';
  for (const m of DEVICE_MODELS) {
    const l = document.createElement('label');
    const tag = device.ready[m.key] ? '✅ במכשיר' : s?.recommended === m.key ? '⭐ מומלץ לך' : '';
    l.innerHTML = `<input type="radio" name="deviceModel" value="${m.key}"><span><b></b><br><small></small></span><span class="tag"></span>`;
    l.querySelector('b').textContent = `${m.label}: ${m.name}`;
    l.querySelector('small').textContent = `${m.note} · ${m.gb}GB להורדה`;
    l.querySelector('.tag').textContent = tag;
    l.querySelector('input').checked = m.key === device.key;
    l.querySelector('input').onchange = () => { device.key = m.key; store.set('appBuilder.deviceModel', m.key); refreshDevice(); renderDeviceDialog(); };
    box.append(l);
  }
  $('deviceLoad').disabled = !s?.ok || device.busy;
  $('deviceLoad').textContent = device.ready[device.key] ? '▶️ הפעל עכשיו' : `⬇️ הורד (${modelInfo(device.key).gb}GB) והפעל`;
  $('deviceRemove').hidden = !device.ready[device.key];
}

async function openDevice() {
  $('deviceMsg').textContent = '';
  renderDeviceDialog();
  if (!$('deviceDialog').open) $('deviceDialog').showModal();
  await refreshDevice();
  renderDeviceDialog();
}

$('deviceBtn').onclick = openDevice;
$('deviceClose').onclick = () => $('deviceDialog').close();
$('deviceLoad').onclick = async () => {
  device.busy = true;
  renderDeviceDialog();
  const bar = $('deviceBar');
  bar.hidden = false;
  try {
    await loadDeviceModel(device.key, ({ fraction, text }) => {
      bar.firstElementChild.style.width = Math.round(fraction * 100) + '%';
      $('deviceMsg').textContent = `${Math.round(fraction * 100)}% · ${text.slice(0, 80)}`;
    });
    device.ready[device.key] = true;
    $('deviceMsg').textContent = `✅ ${modelInfo(device.key).name} מוכן במכשיר! עכשיו אפשר לבנות גם בלי אינטרנט.`;
    if (aiWhere() === 'cloud') { $('aiWhere').value = 'auto'; store.set('appBuilder.aiWhere', 'auto'); }
  } catch (err) {
    $('deviceMsg').textContent = '⚠️ ' + (err?.message || err);
  } finally {
    device.busy = false;
    bar.hidden = true;
    await refreshDevice();
    renderDeviceDialog();
  }
};
$('deviceRemove').onclick = async () => {
  if (!confirm(`למחוק את ${modelInfo(device.key).name} מהמכשיר? (אפשר להוריד שוב בכל זמן)`)) return;
  await removeDeviceModel(device.key);
  await refreshDevice();
  renderDeviceDialog();
};
$('aiWhere').value = store.get('appBuilder.aiWhere', 'auto');
$('aiWhere').onchange = () => {
  store.set('appBuilder.aiWhere', aiWhere());
  if (aiWhere() === 'device' && !device.ready[device.key]) openDevice();
};

// ----- premium AI: credits live on the server; this only shows them -----
const profile = { credits: null, admin: false };
// AI level: "normal" (fast, unlimited), "ultra" (strongest free AI, a few a day), "premium" (paid credits)
let aiLevel = store.get('appBuilder.aiLevel', store.get('appBuilder.premium', false) ? 'premium' : 'ultra');
let premiumOn = aiLevel === 'premium';
function setLevel(level) {
  aiLevel = level;
  premiumOn = level === 'premium';
  store.set('appBuilder.aiLevel', level);
  $('aiLevel').value = level;
  renderPremium();
}

async function loadProfile() {
  if (!cloud?.user) { profile.credits = null; profile.admin = false; renderPremium(); return; }
  const { data } = await cloud.client.from('profiles').select('premium_credits, is_admin').maybeSingle();
  profile.credits = data?.premium_credits ?? 0;
  profile.admin = !!data?.is_admin;
  renderPremium();
}

function renderPremium() {
  const b = $('premiumBtn');
  b.textContent = profile.credits == null ? '⭐ קרדיטים' : `⭐ ${profile.credits}`;
  b.title = 'קרדיטים ל-AI המשודרג: לחצו כדי להפעיל קוד או לקנות';
  b.classList.toggle('on', premiumOn && !!cloud?.user);
  $('premiumOn').checked = premiumOn;
  $('creditsBalance').textContent = profile.credits == null
    ? 'צריך להתחבר כדי להשתמש ב-AI המשודרג.'
    : `יש לך ${profile.credits} קרדיטים ⭐`;
  $('adminOpen').hidden = !profile.admin;
}

function openCredits() {
  if (!cloud?.user) { openAuth('login'); return; }
  $('redeemErr').textContent = ''; $('redeemOk').textContent = '';
  $('buyText').textContent = PREMIUM_BUY_TEXT;
  renderPremium();
  if (!$('creditsDialog').open) $('creditsDialog').showModal();
  loadProfile();
}

$('premiumBtn').onclick = openCredits;
$('creditsClose').onclick = () => $('creditsDialog').close();
$('premiumOn').onchange = () => setLevel($('premiumOn').checked ? 'premium' : 'ultra');
$('aiLevel').value = aiLevel;
$('aiLevel').onchange = () => {
  const level = $('aiLevel').value;
  if (level !== 'normal' && !cloud?.user) { $('aiLevel').value = aiLevel; openAuth('login'); return; }
  setLevel(level);
  if (level === 'premium' && !profile.credits) openCredits();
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
    $('redeemOk').textContent = `✅ הקוד הופעל! יש לך עכשיו ${data} קרדיטים.`;
    profile.credits = data;
    $('redeemCode').value = '';
    setLevel('premium');
  }
  loadProfile();
};

// The owner's screen. The buttons are only a convenience: the database refuses anyone who isn't an admin.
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
$('adminOpen').onclick = () => { $('adminMsg').textContent = ''; $('codesOut').textContent = ''; $('adminDialog').showModal(); loadCodes(); };
$('adminClose').onclick = () => $('adminDialog').close();
$('codesForm').onsubmit = async (e) => {
  e.preventDefault();
  const { data, error } = await cloud.client.rpc('create_codes', { p_count: +$('codesCount').value, p_credits: +$('codesCredits').value, p_note: $('codesNote').value.trim() || null });
  $('codesOut').textContent = error ? '⚠️ ' + errorText(error) : (data || []).join('\n');
  loadCodes();
};
$('giveForm').onsubmit = async (e) => {
  e.preventDefault();
  const { data, error } = await cloud.client.rpc('give_credits', { p_email: $('giveEmail').value.trim(), p_credits: +$('giveCredits').value });
  $('adminMsg').textContent = error ? '⚠️ ' + (/no_such_user/.test(error.message) ? 'אין משתמש עם המייל הזה' : errorText(error)) : `✅ עכשיו יש לו ${data} קרדיטים`;
  loadProfile();
};

function setAiMode(on) {
  aiMode = !!ai && on;
  store.set('appBuilder.aiMode2', aiMode);
  $('aiEngine').hidden = !aiMode;
  if (aiMode && !device.support) refreshDevice();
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
  if (aiAbort) { aiAbort.abort(); return; }
  // a build on the server: ask the server to stop it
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
