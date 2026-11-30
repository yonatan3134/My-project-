// AI building: Claude writes the code (streamed from the "ai" Edge Function) while an image AI
// draws the pictures. Sprites get their background removed here in the browser, then every
// picture is stored in the public "game-assets" bucket so saved and shared games keep working.
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import * as device from './device-ai.js';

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

/**
 * Applies "<<<<<<< SEARCH / ======= / >>>>>>> REPLACE" blocks to the code. Each search must be found,
 * exactly or ignoring indentation; returns null when one isn't, so the caller can ask for the whole file.
 */
export function applyPatches(code, text) {
  const re = /<<<<<<< ?SEARCH\r?\n([\s\S]*?)\r?\n?=======\r?\n([\s\S]*?)\r?\n?>>>>>>> ?REPLACE/g;
  let out = code.replace(/\r\n/g, '\n');
  let count = 0;
  for (const m of text.replace(/\r\n/g, '\n').matchAll(re)) {
    const [, search, replace] = m;
    if (!search.trim()) return null;
    const at = out.indexOf(search);
    if (at >= 0) { out = out.slice(0, at) + replace + out.slice(at + search.length); count++; continue; }
    // the same lines with different indentation or trailing spaces
    const lines = out.split('\n');
    const want = search.split('\n').map(l => l.trim());
    let found = -1;
    for (let i = 0; i + want.length <= lines.length && found < 0; i++) {
      if (want.every((w, k) => lines[i + k].trim() === w)) found = i;
    }
    if (found < 0) return null;
    lines.splice(found, want.length, ...replace.split('\n'));
    out = lines.join('\n');
    count++;
  }
  return count ? out : null;
}

/** Reads the three parts of Claude's answer, even while it is still arriving. */
export function parseAnswer(text) {
  const message = (text.match(/<message>([\s\S]*?)(<\/message>|$)/) || [])[1]?.trim() || '';
  const assetsDone = /<\/assets>/.test(text);
  let plan = null;
  if (assetsDone) {
    try { plan = JSON.parse(text.match(/<assets>([\s\S]*?)<\/assets>/)[1]); } catch { plan = { style: '', images: [] }; }
  }
  const fence = text.match(/```html\s*\n([\s\S]*?)(```|$)/i);
  const html = fence ? fence[1] : '';
  const complete = !!fence && (/```\s*$/.test(text.trim()) || /<\/html>\s*$/i.test(html.trim()));
  return { message, plan, html, complete };
}

/** The request as the on-device model sees it (it has a short memory, so this stays compact). */
function deviceRequest(prompt, code, assetList, patch = false) {
  if (!code) return `Build this: ${prompt}`;
  if (patch) return `The current project:\n\`\`\`html\n${code}\n\`\`\`\n\n${prompt}\nAnswer as a patch, not the whole file: <message>one short Hebrew sentence</message> then one block per change:\n<<<<<<< SEARCH\n(lines copied exactly from the file)\n=======\n(new lines)\n>>>>>>> REPLACE`;
  const pics = assetList.length ? `\nThe page already has pictures in window.ASSETS (keep using them): ${assetList.map(a => `${a.id} = ${a.description}`).join('; ')}` : '';
  return `The current project:\n\`\`\`html\n${code}\n\`\`\`${pics}\n\nChange requested: ${prompt}\nReturn the whole updated file.`;
}

const PICTURE_WAIT_MS = 30000;
const TEAM_LABELS = ['Qwen 3.8', 'gpt-oss', 'GPT Luna'];
const TEAM_GRACE_MS = 40000;
const SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups';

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

  /** One streamed answer from Claude. Calls onText with each new piece; resolves with how it ended. */
  async function streamOnce(payload, onText, onStatus, signal, onJob = () => {}) {
    const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action: 'code', ...payload }), signal });
    if (!res.ok || !res.body) throw await failure(res);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let ended = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!chunk.startsWith('data: ')) continue;
        const ev = JSON.parse(chunk.slice(6));
        if (ev.t === 'text') onText(ev.v);
        else if (ev.t === 'status') onStatus(ev.v, ev.provider);
        else if (ev.t === 'done') ended = ev.stop;
        else if (ev.t === 'job') onJob(ev.v);
        else if (ev.t === 'error') throw new Error(ev.v);
      }
    }
    return ended; // null when the connection was cut before Claude finished
  }

  async function draw(img, style, signal) {
    const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action: 'image', ...img, style }), signal });
    if (!res.ok) throw await failure(res);
    return res.json();
  }

  async function store(blob, ext, projectId, id) {
    const { data } = await cloud.client.auth.getUser();
    const path = `${data.user.id}/${projectId}/${id}-${Date.now().toString(36)}.${ext}`;
    const { error } = await cloud.client.storage.from('game-assets').upload(path, blob, { contentType: blob.type, upsert: false });
    if (error) throw new Error('לא הצלחתי לשמור את הציור: ' + error.message);
    return cloud.client.storage.from('game-assets').getPublicUrl(path).data.publicUrl;
  }

  /**
   * Builds or changes a project.
   * where: "auto" (cloud, and the device model when the cloud can't), "cloud" or "device".
   * @param {{prompt: string, code?: string, assets?: object, projectId: string, signal?: AbortSignal,
   *   where?: string, deviceKey?: string, deviceReady?: boolean,
   *   onProgress: (p: {phase: string, provider: string, load: object, text: string, message: string, html: string, images: object}) => void}} opts
   */
  async function build(opts) {
    const { prompt, code = '', assets = {}, projectId, signal, onProgress, deviceKey = 'strong', deviceReady = false, fix = false, premium = false } = opts;
    let ultra = !!opts.ultra && !premium && !fix;
    // premium runs on the server only; its job number lets continuing and fixing reuse the same credit
    const where = premium ? 'cloud' : (opts.where || 'auto');
    let job = opts.job || '';
    const onJob = (j) => { job = j; };
    // fixes come back as small patches (much faster than rewriting the whole file)
    const patch = fix && !!code && !opts.full;
    let text = '';
    let phase = 'thinking';
    let provider = '';
    let load = null;
    let note = '';
    const cloudOK = !!cloud?.user && navigator.onLine;
    const images = {}; // id -> {status, url?, kind, description, error?}
    const jobs = [];
    let planSeen = false;
    let team = null;
    let planMessage = '';
    const report = () => {
      const a = parseAnswer(text);
      onProgress({ phase, provider, load, premium, team, text, message: a.message || planMessage, html: a.html, images });
    };
    const collect = () => {
      const merged = { ...assets };
      for (const [id, img] of Object.entries(images)) if (img.status === 'done') merged[id] = { url: img.url, kind: img.kind, description: img.description };
      return merged;
    };
    let queue = Promise.resolve();
    const drawOne = async (img, kind, style, inBrowser = '') => {
      const out = inBrowser === 'horde' ? await drawWithHorde(img.description, kind, style, signal)
        : inBrowser ? await drawInBrowser(img.description, kind, style, signal)
        : await draw({ id: img.id, kind, description: img.description }, style, signal);
      if (out.direct) return { url: out.direct, provider: 'pollinations' }; // could not read the picture: use it as it is
      const blob = kind === 'sprite' ? await cutOut(out) : await shrink(out, 1280, 'image/jpeg', out.provider === 'pollinations' ? 0.07 : 0);
      const link = await store(blob, kind === 'sprite' ? 'png' : 'jpg', projectId, img.id);
      return { url: link, provider: out.provider };
    };
    const startImages = (plan) => {
      const style = plan.style || '';
      for (const img of (plan.images || []).slice(0, 6)) {
        if (!img || !img.id || !img.description) continue;
        const kind = img.kind === 'background' ? 'background' : 'sprite';
        images[img.id] = { status: 'drawing', kind, description: img.description };
        // one picture at a time (free services limit how many run together), with one retry
        queue = queue.then(async () => {
          try {
            let got;
            try { got = await drawOne(img, kind, style); }
            catch (err) {
              if (signal?.aborted || err.code === 'quota') throw err;
              // the server's free services are busy: ask Pollinations straight from this browser,
              // and as a last resort the AI Horde volunteers (slow, but no limits)
              try { got = await drawOne(img, kind, style, 'pollinations'); }
              catch (e2) {
                if (signal?.aborted) throw e2;
                images[img.id] = { ...images[img.id], status: 'drawing', note: 'horde' };
                report();
                got = await drawOne(img, kind, style, 'horde');
              }
            }
            images[img.id] = { status: 'done', url: got.url, kind, description: img.description, provider: got.provider };
          } catch (err) {
            images[img.id] = { status: 'failed', kind, description: img.description, error: err.message };
          }
          report();
        });
        jobs.push(queue);
      }
    };
    const onText = (piece) => {
      if (phase !== 'writing' && phase !== 'continuing') phase = 'writing';
      text += piece;
      if (!planSeen && /<\/assets>/.test(text)) {
        planSeen = true;
        // pictures are drawn on the server, so only when the cloud is reachable
        if (cloudOK) startImages(parseAnswer(text).plan || {});
      }
      report();
    };
    const onStatus = (s, who) => { phase = s; if (who) provider = who; report(); };
    const assetList = Object.entries(assets).map(([id, a]) => ({ id, kind: a.kind, description: a.description }));

    const runCloud = async () => {
      let ended;
      try {
        ended = await streamOnce({ prompt, code, assets: assetList, fix, patch, premium, ultra, job: job || undefined }, onText, onStatus, signal, onJob);
      } catch (err) {
        // today's Ultra builds are used up: carry on with the regular AI
        if (err.code !== 'ultra_quota' || text.trim()) throw err;
        ultra = false;
        note = '🚀 ' + err.message;
        ended = await streamOnce({ prompt, code, assets: assetList, fix, patch, premium, job: job || undefined }, onText, onStatus, signal, onJob);
      }
      if (patch) return;
      // A long answer can outlast one server request: ask the AI to carry on from where it stopped.
      for (let i = 0; i < 3 && ended !== 'end_turn' && !parseAnswer(text).complete; i++) {
        phase = 'continuing';
        report();
        ended = await streamOnce({ prompt, code, assets: assetList, partial: text, fix, premium, ultra, job: job || undefined }, onText, onStatus, signal, onJob);
      }
    };
    const runDevice = async () => {
      provider = 'device';
      phase = 'loading';
      report();
      await device.generate({
        key: deviceKey,
        user: deviceRequest(prompt, code, assetList, patch),
        onText,
        onProgress: (l) => { load = l; if (phase === 'loading') report(); },
        signal,
      });
    };

    // Ultra team: a designer plans, three different models build at once, and the best version wins.
    const runTeam = async () => {
      phase = 'planning'; provider = 'team'; report();
      const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action: 'code', ultra: true, stage: 'plan', prompt }), signal });
      if (!res.ok) throw await failure(res);
      const plan = await res.json();
      planMessage = plan.message || '';
      planSeen = true;
      startImages(plan.assets || {});
      const planImages = (plan.assets?.images || []).filter(i => i && i.id).map(i => ({ id: i.id, kind: i.kind, description: i.description }));
      team = TEAM_LABELS.map(label => ({ label, text: '', state: 'waiting' }));
      phase = 'team'; report();
      let last = 0;
      const tick = () => { if (Date.now() - last > 300) { last = Date.now(); report(); } };
      // once one builder is done, the others get TEAM_GRACE_MS more; whoever is still writing then drops out
      let graceTimer = null;
      const stops = team.map(() => new AbortController());
      signal?.addEventListener('abort', () => stops.forEach(c => c.abort()));
      const firstDone = () => {
        if (graceTimer) return;
        graceTimer = setTimeout(() => team.forEach((m, i) => { if (m.state === 'writing' || m.state === 'waiting') { m.state = 'slow'; stops[i].abort(); } }), TEAM_GRACE_MS);
      };
      await Promise.all(team.map(async (m, i) => {
        const payload = { prompt, ultra: true, stage: 'build', builder: i, plan: plan.plan, planImages };
        const add = (piece) => { m.text += piece; if (m.state === 'waiting') m.state = 'writing'; tick(); };
        try {
          let ended = await streamOnce(payload, add, () => {}, stops[i].signal);
          for (let k = 0; k < 2 && ended !== 'end_turn' && !parseAnswer(m.text).complete; k++) {
            ended = await streamOnce({ ...payload, partial: m.text }, add, () => {}, stops[i].signal);
          }
          m.state = parseAnswer(m.text).complete || (ended === 'end_turn' && parseAnswer(m.text).html.trim()) ? 'done' : 'failed';
          if (m.state === 'done') firstDone();
        } catch (err) {
          if (signal?.aborted) throw err;
          if (m.state !== 'slow') { m.state = 'failed'; m.error = err.message; }
        }
        report();
      }));
      clearTimeout(graceTimer);
      const built = team.filter(m => m.state === 'done');
      if (!built.length) throw new Error(team.map(m => m.error).filter(Boolean)[0] || 'אף אחד מהבונים לא סיים');
      // the judge: play every version and score it (no errors, shows its pictures, complete, detailed)
      phase = 'judging'; report();
      const ready = collect();
      await Promise.all(built.map(async (m) => {
        const a = parseAnswer(m.text);
        m.errors = await testRun(withAssets(a.html, ready), SANDBOX);
        m.lines = a.html.split('\n').length;
        m.score = (a.complete ? 20 : -40) - m.errors.length * 25 + Math.min(m.lines, 700) / 10;
      }));
      const winner = built.sort((a, b) => b.score - a.score)[0];
      winner.state = 'winner';
      text = /<message>/.test(winner.text) ? winner.text : `<message>${planMessage}</message>\n${winner.text}`;
      const answer = parseAnswer(text);
      phase = 'drawing'; report();
      const allDone = Promise.all(jobs);
      await Promise.race([allDone, new Promise(r => setTimeout(r, PICTURE_WAIT_MS))]);
      const waiting = Object.values(images).some(i => i.status === 'drawing');
      phase = 'done'; report();
      const summary = team.map(m => `${m.label} ${m === winner ? '🏆' : m.state === 'failed' ? '❌' : m.state === 'slow' ? '🐢' : m.errors?.length ? '⚠️' : '✅'}`).join(' · ');
      return {
        message: planMessage || answer.message, code: answer.html, assets: collect(), images, cut: !answer.complete, provider: 'team', job: '', team,
        note: `🏆 שלושה מודלים בנו גרסאות במקביל (${summary}), והגרסה של ${winner.label} ניצחה.`,
        pending: waiting ? allDone.then(() => { report(); return collect(); }) : null,
      };
    };
    if (ultra && !code && cloudOK && where !== 'device') {
      try {
        return await runTeam();
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err.code === 'ultra_quota') { ultra = false; note = '🚀 ' + err.message; }
        else note = `🚀 הצוות לא הצליח הפעם (${err.message}), אז מודל אחד בנה את זה.`;
        team = null; text = ''; phase = 'thinking'; report();
      }
    }

    if (where === 'device') await runDevice();
    else if (where === 'auto' && deviceReady && !cloudOK) await runDevice();
    else {
      if (!cloudOK) throw Object.assign(new Error(navigator.onLine ? 'צריך להתחבר כדי להשתמש ב-AI בענן' : 'אין חיבור לאינטרנט'), { code: 'login' });
      try {
        await runCloud();
      } catch (err) {
        // the cloud couldn't start (daily limit, server down...): the device model takes over
        if (where !== 'auto' || !deviceReady || text.trim() || signal?.aborted) throw err;
        note = err.message;
        await runDevice();
      }
    }
    if (patch) {
      const patched = applyPatches(code, text);
      // the patch did not fit the code: ask for the whole file instead
      if (!patched) return build({ ...opts, full: true, job });
      const message = (text.match(/<message>([\s\S]*?)<\/message>/) || [])[1]?.trim() || '';
      phase = 'done';
      report();
      return { message, code: patched, assets: { ...assets }, images: {}, cut: false, provider, note, job, patched: true };
    }
    const answer = parseAnswer(text);
    if (!answer.html.trim()) throw new Error(answer.message || 'ה-AI לא החזיר קוד. נסה לנסח אחרת');
    phase = 'drawing';
    report();
    // Pictures can be slow (free services queue up). Wait a little, then finish with what's ready;
    // the rest arrive through `pending` and are added to the game when they're done.
    const allDone = Promise.all(jobs);
    await Promise.race([allDone, new Promise(r => setTimeout(r, PICTURE_WAIT_MS))]);
    const waiting = Object.values(images).some(i => i.status === 'drawing');
    phase = 'done';
    report();
    return {
      message: answer.message, code: answer.html, assets: collect(), images, cut: !answer.complete, provider, note, job,
      pending: waiting ? allDone.then(() => { report(); return collect(); }) : null,
    };
  }

  // ---------- builds that run on the server by themselves (the app may close meanwhile) ----------
  /** Asks the server to build. Answers right away with the build's number; the server does the rest. */
  async function startJob({ prompt, code = '', assets = {}, projectId, level = 'normal', fix = false }) {
    const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action: 'job-start', prompt, code, assets, projectId, level, fix }) });
    if (!res.ok) throw await failure(res);
    return res.json(); // { job, level, mode, note }
  }

  async function jobAction(action, job) {
    const res = await fetch(url, { method: 'POST', headers: await headers(), body: JSON.stringify({ action, job }) });
    if (!res.ok) throw await failure(res);
  }

  const JOB_COLUMNS = 'id,project_id,status,stage,mode,level,fix,message,images,provider,note,error,fixes,updated_at,created_at';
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

  /** What a server build is doing, in the same shape build() reports. */
  function progressOf(job, parts) {
    const team = job.mode === 'team' ? parts.map(p => ({ label: p.label, state: p.status, lines: p.lines, text: '' })) : null;
    const settled = parts.length && parts.every(p => !['waiting', 'writing'].includes(p.status));
    const writer = parts[0];
    const phase = {
      start: job.mode === 'team' ? 'planning' : job.fix ? 'fixing' : 'thinking',
      building: job.mode === 'team' ? (settled ? 'judging' : 'team') : settled ? 'checking' : job.fix ? 'fixing' : writer?.lines ? 'writing' : 'thinking',
      checking: 'checking', final: 'saving', pictures: 'drawing',
    }[job.stage] || 'done';
    return {
      phase, provider: job.mode === 'team' ? 'team' : writer?.provider || job.provider, team, premium: job.level === 'premium',
      lines: job.mode === 'team' ? 0 : writer?.lines || 0, message: job.message, images: job.images || {}, html: job.html || '',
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

  return { build, startJob, jobAction, readJob, runningJobs, watchJob, progressOf, polishPictures };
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
/** The same picture request the server sends, for drawing straight from the browser. */
function imagePrompt(desc, kind, style) {
  style = style || 'bright, friendly cartoon game art';
  return kind === 'background'
    ? `${desc}. Art style: ${style}. A wide video game background scene with no characters, no text, no letters, no logos.`
    : `${desc}. Art style: ${style}. A single game sprite, centered, the whole object visible with some empty space around it, isolated on a flat solid pure magenta (#FF00FF) background. No ground shadow, no text, no letters, no logos.`;
}

/** AI Horde: a volunteer network, free and without an account. A picture can take a minute or more. */
async function drawWithHorde(desc, kind, style, signal) {
  const base = 'https://aihorde.net/api/v2';
  const headers = { apikey: '0000000000', 'Client-Agent': 'app-builder:1.0:anonymous', 'Content-Type': 'application/json' };
  const [width, height] = kind === 'background' ? [768, 448] : [512, 512];
  const start = await fetch(`${base}/generate/async`, {
    method: 'POST', headers, signal,
    body: JSON.stringify({ prompt: imagePrompt(String(desc).slice(0, 700), kind, style), params: { width, height, steps: 20, n: 1 }, nsfw: false, censor_nsfw: true, r2: true }),
  });
  if (!start.ok) throw new Error(`AI Horde HTTP ${start.status}`);
  const { id } = await start.json();
  if (!id) throw new Error('AI Horde did not start');
  for (let i = 0; i < 30; i++) {
    await new Promise((r, j) => { const t = setTimeout(r, 5000); signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('הבנייה נעצרה.')); }); });
    const check = await (await fetch(`${base}/generate/check/${id}`, { headers, signal })).json();
    if (check.faulted) throw new Error('AI Horde failed');
    if (!check.done) continue;
    const status = await (await fetch(`${base}/generate/status/${id}`, { headers, signal })).json();
    const g = status.generations?.[0];
    if (!g?.img || g.censored) throw new Error('AI Horde returned no picture');
    if (!g.img.startsWith('http')) return { mime: 'image/webp', b64: g.img, provider: 'horde' };
    try {
      const res = await fetch(g.img, { signal });
      const blob = await res.blob();
      const b64 = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = reject; r.readAsDataURL(blob); });
      return { mime: blob.type || 'image/webp', b64, provider: 'horde' };
    } catch (err) {
      if (signal?.aborted) throw err;
      return { direct: g.img }; // the browser may not let the page read it; the game can still show it
    }
  }
  throw new Error('AI Horde took too long');
}

/** Draws with Pollinations from the user's own browser (free, no account), when the server can't. */
async function drawInBrowser(desc, kind, style, signal) {
  const [w, h] = kind === 'background' ? [1024, 576] : [768, 768];
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(imagePrompt(String(desc).slice(0, 800), kind, style))}?width=${w}&height=${h}&nologo=true&safe=true&private=true&model=flux&seed=${Math.floor(Math.random() * 1e6)}`;
  let res;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    // the browser may not let the page read the picture; a game can still show it
    return { direct: url };
  }
  if (!res.ok) throw new Error(`Pollinations HTTP ${res.status}`);
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) throw new Error('Pollinations answered without a picture');
  const b64 = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(new Error('could not read the picture'));
    r.readAsDataURL(blob);
  });
  return { mime: blob.type, b64, provider: 'pollinations' };
}

function loadImage(out) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('הציור שהתקבל פגום'));
    img.src = `data:${out.mime};base64,${out.b64}`;
  });
}

/** Scales a picture down; cropBottom (0..1) cuts a strip off the bottom, where some services stamp their name. */
async function shrink(out, max, type, cropBottom = 0) {
  const img = await loadImage(out);
  const srcH = Math.round(img.height * (1 - cropBottom));
  const k = Math.min(1, max / Math.max(img.width, srcH));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(srcH * k);
  c.getContext('2d').drawImage(img, 0, 0, img.width, srcH, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, type, 0.85));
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
