// The app's side of the AI. The AI itself (a team of ten models) runs on the server by itself
// (supabase/functions/ai): this file starts a build, follows it, plays the finished game once to look for
// errors, and keeps the pictures' tag that every project carries.
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const ASSET_TAG = /<script id="app-assets">[\s\S]*?<\/script>\s*/i;

/** The project's HTML with the pictures' addresses defined before any of its own code runs. */
export function withAssets(html, assets) {
  const urls = {};
  const info = [];
  for (const [id, a] of Object.entries(assets || {})) {
    urls[id] = a.url;
    info.push({ id, kind: a.kind, description: a.description });
  }
  const safe = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  // The pictures start loading right away into window.IMG, so a game only has to draw them.
  const tag = `<script id="app-assets">window.ASSETS = ${safe(urls)};\nwindow.ASSET_INFO = ${safe(info)};\n`
    + `window.IMG = {}; for (var k in window.ASSETS) { window.IMG[k] = new Image(); window.IMG[k].src = window.ASSETS[k]; }\n`
    + `window.imgReady = function (im) { return !!(im && im.complete && im.naturalWidth > 0); };</script>\n`;
  const clean = html.replace(ASSET_TAG, '');
  const head = clean.match(/<head[^>]*>/i);
  if (head) return clean.replace(head[0], head[0] + '\n' + tag);
  return tag + clean;
}

/** Splits a saved project back into its own code and its pictures. */
export function splitAssets(html) {
  const assets = {};
  const m = (html || '').match(ASSET_TAG);
  if (m) {
    try {
      const urls = JSON.parse(m[0].match(/window\.ASSETS = (.*?);\n/)[1]);
      const info = JSON.parse(m[0].match(/window\.ASSET_INFO = (.*?);(?:\n|<\/script>)/)[1]);
      for (const i of info) if (urls[i.id]) assets[i.id] = { url: urls[i.id], kind: i.kind, description: i.description };
    } catch { /* an edited tag: keep the code, drop the list */ }
  }
  return { code: (html || '').replace(ASSET_TAG, ''), assets };
}


export function createAI(cloud) {
  const url = SUPABASE_URL + '/functions/v1/ai';

  async function headers() {
    if (!cloud) throw Object.assign(new Error('הענן לא מחובר'), { code: 'login' });
    const { data } = await cloud.client.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw Object.assign(new Error('צריך להתחבר כדי להשתמש ב-AI'), { code: 'login' });
    return { Authorization: 'Bearer ' + token, apikey: SUPABASE_KEY, 'Content-Type': 'application/json' };
  }

  async function failure(res) {
    let body = {};
    try { body = await res.json(); } catch { /* not JSON */ }
    const msg = body.message || (res.status === 404 ? 'שרת ה-AI עוד לא הותקן ב-Supabase' : `שגיאה מהשרת (${res.status})`);
    return Object.assign(new Error(msg), { code: body.error || res.status });
  }

  async function store(blob, ext, projectId, id) {
    const { data } = await cloud.client.auth.getUser();
    const path = `${data.user.id}/${projectId}/${id}-${Date.now().toString(36)}.${ext}`;
    const { error } = await cloud.client.storage.from('game-assets').upload(path, blob, { contentType: blob.type, upsert: false });
    if (error) throw new Error('לא הצלחתי לשמור את הציור: ' + error.message);
    return cloud.client.storage.from('game-assets').getPublicUrl(path).data.publicUrl;
  }

  // ---------- builds that run on the server by themselves (the app may close meanwhile) ----------
  /** Asks the server to build. Answers right away with the build's number; the server does the rest. */
  async function startJob({ prompt, code = '', assets = {}, projectId, fix = false }) {
    const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action: 'job-start', prompt, code, assets, projectId, fix }) });
    if (!res.ok) throw await failure(res);
    return res.json(); // { job, mode, paid, team }
  }

  async function jobAction(action, job) {
    const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action, job }) });
    if (!res.ok) throw await failure(res);
  }

  const JOB_COLUMNS = 'id,project_id,status,stage,mode,paid,fix,message,images,provider,note,error,fixes,team,updated_at,created_at';
  async function readJob(id, withCode = false) {
    const [{ data: job, error }, { data: parts }] = await Promise.all([
      cloud.client.from('ai_jobs').select(JOB_COLUMNS + (withCode ? ',html,assets' : '')).eq('id', id).maybeSingle(),
      cloud.client.from('ai_job_parts').select('part,label,status,lines,provider,score').eq('job_id', id).order('part'),
    ]);
    if (error) throw error;
    return { job, parts: parts || [] };
  }

  /** The builds of this account that are still running (started here or on another device). */
  async function runningJobs() {
    const since = new Date(Date.now() - 30 * 60000).toISOString();
    const { data } = await cloud.client.from('ai_jobs').select('id,project_id,fix').eq('status', 'running').gt('created_at', since);
    return data || [];
  }

  /**
   * Follows a server build. onUpdate({job, parts}) runs on every change (job.html is there once the code
   * is ready); resolves with the last state when the build ends. A build that went quiet gets a nudge.
   */
  async function watchJob(id, { onUpdate = () => {}, signal } = {}) {
    let stamp = '', changed = Date.now(), poked = 0, codeKey = '', code = null;
    for (;;) {
      if (signal?.aborted) throw new Error('הבנייה נעצרה.');
      let r;
      try {
        r = await readJob(id);
      } catch {
        await new Promise(res => setTimeout(res, 4000)); // offline for a moment
        continue;
      }
      if (!r.job) throw new Error('הבנייה לא נמצאה');
      const { job } = r;
      if (job.updated_at !== stamp) { stamp = job.updated_at; changed = Date.now(); }
      else if (job.status === 'running' && Date.now() - changed > 45000 && Date.now() - poked > 30000) {
        poked = Date.now();
        jobAction('job-poke', id).catch(() => {});
      }
      // the code itself only when it changed (it is the biggest part)
      const ready = ['checking', 'final', 'pictures', 'done'].includes(job.stage);
      const key = ready ? `${job.stage}:${job.fixes}` : '';
      if (ready && key !== codeKey) {
        const { data } = await cloud.client.from('ai_jobs').select('html,assets').eq('id', id).maybeSingle();
        if (data) { code = data; codeKey = key; }
      }
      if (code) { job.html = code.html; job.assets = code.assets; }
      onUpdate(r);
      if (job.status !== 'running') return r;
      await new Promise(res => setTimeout(res, 2000));
    }
  }

  /** What a server build is doing: the team's roles, for the progress bubble. */
  function progressOf(job, parts) {
    const builders = parts.filter(p => p.part < 100);
    const reviewers = parts.filter(p => p.part >= 100);
    const settled = builders.length && builders.every(p => !['waiting', 'writing'].includes(p.status));
    const writer = builders[0];
    const phase = {
      start: job.mode === 'team' ? 'planning' : job.fix ? 'fixing' : 'thinking',
      building: settled ? (job.mode === 'team' ? 'judging' : 'reading') : job.mode === 'team' ? 'team' : job.fix ? 'fixing' : writer?.lines ? 'writing' : 'thinking',
      reviewing: 'reviewing', checking: 'checking', final: 'saving', pictures: 'drawing',
    }[job.stage] || 'done';
    const people = (list) => list.map(p => ({ label: p.label, state: p.status, lines: p.lines, text: '' }));
    return {
      phase, provider: writer?.provider || job.provider, team: job.mode === 'team' ? people(builders) : null, reviewers: people(reviewers),
      lines: job.mode === 'team' ? 0 : writer?.lines || 0, message: job.message, images: job.images || {}, html: job.html || '', paid: job.paid,
    };
  }

  /** Pictures from the AI Horde volunteers arrive as WebP, which the server can't cut out: the browser does it. */
  async function polishPictures(html, projectId) {
    const { code, assets } = splitAssets(html);
    let changed = false;
    for (const [id, a] of Object.entries(assets)) {
      if (a.kind !== 'sprite' || !/\.webp(\?|$)/i.test(a.url)) continue;
      try {
        const blob = await (await fetch(a.url)).blob();
        const b64 = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = reject; r.readAsDataURL(blob); });
        const png = await cutOut({ mime: blob.type || 'image/webp', b64, provider: 'horde' });
        assets[id] = { ...a, url: await store(png, 'png', projectId, id) };
        changed = true;
      } catch (err) { console.warn('picture', id, err); }
    }
    return changed ? withAssets(code, assets) : null;
  }

  return { startJob, jobAction, readJob, runningJobs, watchJob, progressOf, polishPictures };
}

// ---------- testing a game for errors ----------
// Runs first in the page: reports JavaScript errors to the builder and, in test mode, presses
// "start", taps the middle and tries the keys, so errors that only appear while playing show up too.
const REPORTER = `<script id="app-reporter">(function(){
var test=/*TEST*/false,errs=[];
function add(m){m=String(m).slice(0,300);if(errs.indexOf(m)<0&&errs.length<5){errs.push(m);try{parent.postMessage({type:'app-error',message:m,test:test},'*')}catch(e){}}}
addEventListener('error',function(e){add((e.message||'Error')+(e.lineno?' (line '+e.lineno+')':''))});
addEventListener('unhandledrejection',function(e){add('Unhandled promise: '+(e.reason&&e.reason.message||e.reason))});
if(!test)return;
var shown=false,isPic=function(s){var a=window.ASSETS||{};for(var k in a){if(a[k]&&String(s).indexOf(a[k])>=0)return true}return false};
try{var P=CanvasRenderingContext2D.prototype,di=P.drawImage;P.drawImage=function(im){try{if(im&&im.src&&isPic(im.src))shown=true}catch(e){}return di.apply(this,arguments)}}catch(e){}
['WebGLRenderingContext','WebGL2RenderingContext'].forEach(function(n){try{var G=window[n]&&window[n].prototype;if(!G)return;['texImage2D','texSubImage2D'].forEach(function(f){var o=G[f];if(o)G[f]=function(){try{for(var i=0;i<arguments.length;i++){var a=arguments[i];if(a&&a.src&&isPic(a.src))shown=true}}catch(e){}return o.apply(this,arguments)}})}catch(e){}});
function picsShown(){if(shown)return true;var els=document.querySelectorAll('*');for(var i=0;i<els.length;i++){var e=els[i];if(e.tagName=='IMG'&&isPic(e.src))return true;var bg=getComputedStyle(e).backgroundImage;if(bg&&bg!='none'&&isPic(bg))return true}return false}
addEventListener('load',function(){setTimeout(function(){try{
var b=[].slice.call(document.querySelectorAll('button,[role=button]')).find(function(x){return /התחל|שחק|start|play|go|▶/i.test(x.textContent)});
if(b)b.click();
var x=innerWidth/2,y=innerHeight/2,t=document.elementFromPoint(x,y)||document.body;
['pointerdown','mousedown','touchstart','pointerup','mouseup','click'].forEach(function(n){try{t.dispatchEvent(n.indexOf('touch')==0?new Event(n,{bubbles:true}):new MouseEvent(n,{bubbles:true,clientX:x,clientY:y}))}catch(e){}});
['ArrowRight','ArrowLeft',' ','ArrowUp','Enter'].forEach(function(k,i){setTimeout(function(){document.dispatchEvent(new KeyboardEvent('keydown',{key:k,code:k==' '?'Space':k,bubbles:true}));setTimeout(function(){document.dispatchEvent(new KeyboardEvent('keyup',{key:k,code:k==' '?'Space':k,bubbles:true}))},200)},i*250)});
}catch(e){add(e&&e.message||e)}setTimeout(function(){
if(Object.keys(window.ASSETS||{}).length&&!picsShown())add('The game never shows the pictures: in 2D draw them with ctx.drawImage(IMG.id, x, y, w, h) when imgReady(IMG.id), keeping the simple shape only until the picture has loaded; in 3D use them as textures or THREE.Sprite');
try{parent.postMessage({type:'app-test-done',errors:errs},'*')}catch(e){}},2600)},600)});
})();</script>\n`;

/** The page with the error reporter in front of everything else. */
export function withReporter(html, test = false) {
  const tag = test ? REPORTER.replace('/*TEST*/false', 'true') : REPORTER;
  const head = html.match(/<head[^>]*>/i);
  return head ? html.replace(head[0], head[0] + '\n' + tag) : tag + html;
}

/** Plays the game for a few seconds in a hidden frame; resolves with the errors it hit. */
export function testRun(html, sandbox) {
  return new Promise((resolve) => {
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', sandbox);
    f.setAttribute('aria-hidden', 'true');
    // inside the window (hidden frames outside it run their animation slowly or not at all)
    f.style.cssText = 'position:fixed;left:0;bottom:0;width:360px;height:640px;opacity:0;pointer-events:none;z-index:-1;border:0';
    const finish = (errors) => { removeEventListener('message', onMsg); f.remove(); resolve(errors); };
    const onMsg = (e) => { if (e.source === f.contentWindow && e.data?.type === 'app-test-done') finish(e.data.errors || []); };
    addEventListener('message', onMsg);
    setTimeout(() => finish([]), 15000); // could not tell: don't guess
    f.srcdoc = withReporter(html, true);
    document.body.append(f);
  });
}

// ---------- pictures ----------
function loadImage(out) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('הציור שהתקבל פגום'));
    img.src = `data:${out.mime};base64,${out.b64}`;
  });
}

/**
 * Removes a sprite's flat background: whatever color the border has (magenta was asked for),
 * flood-filled in from the edges so the same color inside the character stays. Edges get soft
 * alpha and lose the background's tint, then the picture is cropped to the character.
 */
export async function cutOut(out, max = 384) {
  const img = await loadImage(out);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const w = Math.round(img.width * k), h = Math.round(img.height * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, w, h);
  const data = g.getImageData(0, 0, w, h);
  const px = data.data;

  // background color: the median of the border pixels
  const border = [];
  for (let x = 0; x < w; x++) border.push(x, x + (h - 1) * w);
  for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
  const med = (ch) => { const v = border.map(i => px[i * 4 + ch]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const bg = [med(0), med(1), med(2)];
  // Pollinations stamps its name in the bottom-right corner: paint it over with the background first
  if (out.provider === 'pollinations') {
    for (let y = Math.floor(h * 0.92); y < h; y++) for (let x = Math.floor(w * 0.7); x < w; x++) {
      const i = (y * w + x) * 4; px[i] = bg[0]; px[i + 1] = bg[1]; px[i + 2] = bg[2];
    }
  }
  const dist = (i) => Math.hypot(px[i * 4] - bg[0], px[i * 4 + 1] - bg[1], px[i * 4 + 2] - bg[2]);

  const HARD = 70, SOFT = 150;
  const seen = new Uint8Array(w * h);
  const queue = [];
  for (const i of border) if (!seen[i] && dist(i) < HARD) { seen[i] = 1; queue.push(i); }
  while (queue.length) {
    const i = queue.pop();
    px[i * 4 + 3] = 0;
    const x = i % w, y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
      if (j >= 0 && !seen[j]) {
        seen[j] = 1;
        if (dist(j) < HARD) queue.push(j);
        else seen[j] = 2; // edge of the character
      }
    }
  }
  // soften the edge and take out the background's tint
  for (let i = 0; i < w * h; i++) {
    if (seen[i] !== 2) continue;
    const d = dist(i);
    if (d < SOFT) px[i * 4 + 3] = Math.round(255 * Math.max(0.15, (d - HARD) / (SOFT - HARD)));
    const r = px[i * 4], gg = px[i * 4 + 1], b = px[i * 4 + 2];
    const spill = Math.min(r, b) - gg;
    if (spill > 0) { px[i * 4] = r - spill * 0.7; px[i * 4 + 2] = b - spill * 0.7; }
  }
  g.putImageData(data, 0, 0);

  // crop to what's left
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (px[(y * w + x) * 4 + 3] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const out2 = document.createElement('canvas');
  if (x1 < 0) { out2.width = w; out2.height = h; out2.getContext('2d').drawImage(img, 0, 0, w, h); }
  else {
    const pad = 4;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
    out2.width = x1 - x0 + 1; out2.height = y1 - y0 + 1;
    out2.getContext('2d').drawImage(c, x0, y0, out2.width, out2.height, 0, 0, out2.width, out2.height);
  }
  return new Promise(r => out2.toBlob(r, 'image/png'));
}
