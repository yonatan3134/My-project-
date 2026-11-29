// AI that runs on the user's own device: open-source models (Qwen) through WebLLM and WebGPU.
// The model downloads once into the browser's storage and then works without internet or login.
// Generation runs in a Web Worker so the page stays responsive.

const LIB = './vendor/web-llm/index.js';

// Each model in two builds: f16 for GPUs that support 16-bit shaders, f32 for the rest.
export const DEVICE_MODELS = [
  { key: 'strong', name: 'Qwen 3.5 4B', label: 'חזק', note: 'הכי טוב, למחשבים', gb: 2.4, f16: 'Qwen3.5-4B-q4f16_1-MLC', f32: 'Qwen3.5-4B-q4f32_1-MLC', ctx: 16384 },
  { key: 'coder', name: 'Qwen 2.5 Coder 3B', label: 'מתכנת', note: 'מתמחה בקוד', gb: 1.7, f16: 'Qwen2.5-Coder-3B-Instruct-q4f16_1-MLC', f32: 'Qwen2.5-Coder-3B-Instruct-q4f32_1-MLC', ctx: 12288 },
  { key: 'light', name: 'Qwen 3.5 2B', label: 'קל', note: 'לטלפונים חזקים', gb: 1.1, f16: 'Qwen3.5-2B-q4f16_1-MLC', f32: 'Qwen3.5-2B-q4f32_1-MLC', ctx: 12288 },
  { key: 'tiny', name: 'Qwen 3.5 0.8B', label: 'קטנטן', note: 'מהיר אבל חלש', gb: 0.4, f16: 'Qwen3.5-0.8B-q4f16_1-MLC', f32: 'Qwen3.5-0.8B-q4f32_1-MLC', ctx: 8192 },
];

export const DEVICE_SYSTEM = `You build small web games and apps. The user writes in Hebrew. Answer in exactly this order and nothing else:
<message>One short Hebrew sentence about what you built.</message>
<assets>{"style": "cartoon", "images": []}</assets>
\`\`\`html
...the complete HTML file...
\`\`\`

Rules for the HTML file:
- One self-contained file with inline CSS and JavaScript. No external files.
- <html lang="he" dir="rtl">, Hebrew text.
- Games use a <canvas> that fills the window, requestAnimationFrame, keyboard AND big on-screen touch buttons, a start screen, a score, game over and a restart button.
- Draw with canvas shapes and emoji (ctx.font = "40px serif"; ctx.fillText("🐱", x, y)). If the request lists pictures in window.ASSETS, they are already loading in window.IMG: if (imgReady(IMG.id)) ctx.drawImage(IMG.id, x, y, w, h); else draw the emoji.
- Never use localStorage.
- Keep it short and complete: under 250 lines. Finish the whole file.

Use this structure for games:
\`\`\`html
<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>שם המשחק</title><style>html,body{margin:0;height:100%;overflow:hidden;font-family:sans-serif;background:#111}canvas{display:block}
.pad{position:fixed;bottom:12px;left:0;right:0;display:flex;justify-content:center;gap:12px}.pad button{font-size:28px;width:70px;height:60px;border:0;border-radius:14px}</style></head>
<body><canvas id="c"></canvas><div class="pad"><button id="L">⬅️</button><button id="A">⏫</button><button id="R">➡️</button></div>
<script>
const c=document.getElementById('c'),ctx=c.getContext('2d');let W,H;function size(){W=c.width=innerWidth;H=c.height=innerHeight}size();addEventListener('resize',size);
const keys={};addEventListener('keydown',e=>{keys[e.key]=true;if(state!=='play')start()});addEventListener('keyup',e=>keys[e.key]=false);
const hold=(id,k)=>{const b=document.getElementById(id);b.onpointerdown=()=>{keys[k]=true;if(state!=='play')start()};b.onpointerup=b.onpointerleave=()=>keys[k]=false};hold('L','ArrowLeft');hold('R','ArrowRight');hold('A',' ');
let state='menu',score=0;
function start(){state='play';score=0;/* reset the game here */}
function update(dt){/* move things, check collisions, if lost: state='over' */}
function draw(){ctx.fillStyle='#87ceeb';ctx.fillRect(0,0,W,H);/* draw everything */ctx.fillStyle='#fff';ctx.font='24px sans-serif';ctx.fillText('ניקוד: '+score,W-140,40);
if(state!=='play'){ctx.textAlign='center';ctx.font='36px sans-serif';ctx.fillText(state==='menu'?'לחצו כדי להתחיל':'נגמר המשחק! '+score,W/2,H/2);ctx.textAlign='start'}}
c.onpointerdown=()=>{if(state!=='play')start()};
let last=performance.now();function loop(t){const dt=Math.min(.05,(t-last)/1000);last=t;if(state==='play')update(dt);draw();requestAnimationFrame(loop)}requestAnimationFrame(loop);
</script></body></html>
\`\`\``;

let lib = null;
let engine = null;
let loadedId = null;

async function webllm() {
  lib = lib || await import(LIB);
  return lib;
}

/** Can this device run a model, and which one fits it best? */
export async function deviceSupport() {
  if (!('gpu' in navigator)) return { ok: false, reason: 'הדפדפן הזה לא תומך ב-WebGPU. נסו Chrome או Edge מעודכנים במחשב.' };
  let adapter = null;
  try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch { /* no adapter */ }
  if (!adapter) return { ok: false, reason: 'לא נמצא כרטיס גרפי שאפשר להשתמש בו במכשיר הזה.' };
  const f16 = adapter.features.has('shader-f16');
  const mem = navigator.deviceMemory || 4;
  const phone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  const recommended = phone ? (mem >= 8 ? 'light' : 'tiny') : (mem >= 8 ? 'strong' : mem >= 6 ? 'coder' : 'light');
  return { ok: true, f16, memoryGB: mem, phone, recommended, gpu: adapter.info?.description || adapter.info?.vendor || '' };
}

export function modelInfo(key) {
  return DEVICE_MODELS.find(m => m.key === key) || DEVICE_MODELS[0];
}

async function modelId(key) {
  const s = await deviceSupport();
  const m = modelInfo(key);
  return s.ok && s.f16 ? m.f16 : m.f32;
}

export async function isDownloaded(key) {
  try {
    const { hasModelInCache } = await webllm();
    return await hasModelInCache(await modelId(key));
  } catch { return false; }
}

/** Downloads (first time) and starts the model. onProgress gets {fraction 0..1, text}. */
export async function load(key, onProgress = () => {}, maxCtx = Infinity) {
  const id = await modelId(key);
  if (engine && loadedId === id) return engine;
  const { CreateWebWorkerMLCEngine } = await webllm();
  if (engine) { try { await engine.unload(); } catch { /* already gone */ } engine = null; }
  const make = (ctx) => CreateWebWorkerMLCEngine(
    new Worker(new URL('./device-ai-worker.js', import.meta.url), { type: 'module' }),
    id,
    { initProgressCallback: (r) => onProgress({ fraction: r.progress ?? 0, text: r.text ?? '' }) },
    { context_window_size: ctx },
  );
  // A long memory (context) needs more graphics memory; when the device can't, try shorter ones.
  let ctx = Math.min(modelInfo(key).ctx, maxCtx);
  for (;;) {
    try {
      engine = await make(ctx);
      break;
    } catch (err) {
      const msg = String(err?.message || err);
      if (ctx > 2048 && /memory|allocat|OOM|buffer|lost|Instance reference/i.test(msg)) { ctx = Math.floor(ctx / 2); continue; }
      throw err;
    }
  }
  loadedId = id;
  engine.ctx = ctx;
  return engine;
}

export async function remove(key) {
  const { deleteModelAllInfoInCache } = await webllm();
  const id = await modelId(key);
  if (loadedId === id && engine) { try { await engine.unload(); } catch { /* fine */ } engine = null; loadedId = null; }
  await deleteModelAllInfoInCache(id);
}

/**
 * Writes an answer on the device. Same answer format as the cloud AI.
 * Resolves with how it ended: "end_turn", "max_tokens" or "cut".
 */
export async function generate({ key, user, onText, onProgress, signal }) {
  const e = await load(key, onProgress);
  const budget = (e.ctx || 8192) - Math.ceil((DEVICE_SYSTEM.length + user.length) / 3) - 64;
  if (budget < 1500) throw Object.assign(new Error('הפרויקט גדול מדי בשביל ה-AI שבמכשיר. נסו את הענן ☁️ או פרויקט חדש.'), { code: 'too_big' });
  const stop = () => { try { e.interruptGenerate(); } catch { /* done */ } };
  signal?.addEventListener('abort', stop);
  let inThink = false;
  let finish = 'end_turn';
  try {
    const chunks = await e.chat.completions.create({
      messages: [{ role: 'system', content: DEVICE_SYSTEM }, { role: 'user', content: user }],
      stream: true,
      temperature: 0.4,
      top_p: 0.9,
      max_tokens: Math.min(budget, 9000),
      extra_body: { enable_thinking: false },
    });
    for await (const chunk of chunks) {
      let piece = chunk.choices?.[0]?.delta?.content || '';
      // some models still think out loud first; that part isn't the answer
      if (piece.includes('<think>')) { inThink = true; piece = piece.split('<think>')[0]; }
      if (inThink) {
        const end = piece.indexOf('</think>');
        if (end < 0) continue;
        inThink = false;
        piece = piece.slice(end + 8);
      }
      if (piece) onText(piece);
      const f = chunk.choices?.[0]?.finish_reason;
      if (f === 'length') finish = 'max_tokens';
      else if (f === 'abort') finish = 'cut';
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  if (signal?.aborted) throw new Error('הבנייה נעצרה.');
  return finish;
}
