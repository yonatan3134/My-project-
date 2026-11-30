// Supabase Edge Function "ai": the app builder's AI.
//   action "code"  – an AI writes (or changes) a complete HTML app or game, streamed back as server-sent events.
//                    Claude if ANTHROPIC_API_KEY is set, else open-source models on Cloudflare Workers AI (free daily
//                    allowance) if CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN are set, else Gemini (free tier), else Pollinations (free).
//   action "image" – draws one picture for the game (Cloudflare FLUX → Gemini → Pollinations).
//   action "job-start" – the same, but the whole build runs on the server by itself (see jobs.ts): the app
//                    can be closed meanwhile, and the finished game is saved into the user's project.
// Keys live in the function's secrets (never in the browser), all optional:
//   ANTHROPIC_API_KEY, GEMINI_API_KEY, CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN, POLLINATIONS_TOKEN
// Optional limits per user per day: AI_DAILY_BUILDS (default 10), AI_DAILY_IMAGES (default 40).
import Anthropic from "npm:@anthropic-ai/sdk@1.6.0";
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { createJobs, imagePrompt } from "./jobs.ts";

const CLAUDE_MODEL = "claude-opus-5-5";
const DAILY_BUILDS = Number(Deno.env.get("AI_DAILY_BUILDS") ?? 10);
const DAILY_IMAGES = Number(Deno.env.get("AI_DAILY_IMAGES") ?? 40);
const DAILY_ULTRA = Number(Deno.env.get("AI_DAILY_ULTRA") ?? 5);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SYSTEM = `You build apps, games and websites for an app-builder used mostly by Hebrew-speaking kids and teens. The user describes what they want (or a change to the current project) and you answer with a complete, working single-file HTML page.

Answer in exactly this order:
1. <message>One or two short, friendly sentences in Hebrew saying what you built or changed, and how to play/use it.</message>
2. <assets>{"style": "...", "images": [...]}</assets>
   Pictures you want an image AI to draw for this project. "style" is one shared art style for every picture (e.g. "bright cartoon, thick outlines, soft shading"). Each image is {"id": "player", "kind": "sprite" | "background", "description": "detailed English description of how it looks"}. Sprites are single characters or objects and arrive on a transparent background; a background is a full scene with no characters. Games look much better with real pictures: for a game, ask for the player, the main characters or objects and a background (usually 3 to 5 pictures, at most 6), and describe each one in English. Ask only for new ones: pictures listed under "existing pictures" can be reused by id as they are. A plain app or site may use an empty list.
3. The whole HTML file in one \`\`\`html code block. Nothing after it.

The page:
- Self-contained: all CSS and JavaScript inline. No network requests, except loading the pictures and, when really needed, a library from https://cdn.jsdelivr.net/npm/ pinned to an exact version.
- Pictures: before your code runs, every picture is already loading as an Image in window.IMG[id] (its URL is in window.ASSETS[id]). Draw them; never leave the game with plain shapes when a picture exists. Use exactly this pattern:
    if (imgReady(IMG.player)) ctx.drawImage(IMG.player, x, y, w, h); else { /* simple shape or emoji until it loads */ }
  For HTML elements use <img src="..."> with ASSETS[id], or a CSS background-image. A full-screen background picture is drawn first, stretched to the canvas.
- Hebrew text with <html lang="he" dir="rtl">, unless the user writes in another language.
- Works and looks good on a phone and a computer. Games: a canvas that fills its space and scales, on-screen touch controls as well as the keyboard, a start screen, score, game over and play again. Make it feel alive: smooth movement, juicy feedback, sounds with the Web Audio API.
- It runs inside a sandboxed iframe where localStorage, sessionStorage, cookies and IndexedDB throw; keep state in memory or wrap storage in try/catch.
- Keep the code compact and readable, comfortably under 800 lines, and make sure it runs without errors.
- 3D (when the user asks for 3D, תלת מימד, or the game clearly needs it): use Three.js exactly like this:
    <script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js"}}</script>
    <script type="module"> import * as THREE from 'three'; ... </script>
  One WebGLRenderer sized to the window (resize on 'resize', setPixelRatio(Math.min(devicePixelRatio, 2))), renderer.setAnimationLoop for the loop, a HemisphereLight plus a DirectionalLight, a PerspectiveCamera behind and above the player looking ahead (the player always visible in the lower middle of the screen), fog for depth, bright colorful materials (MeshStandardMaterial). Use the pictures as textures (new THREE.TextureLoader().load(ASSETS.id), colorSpace = THREE.SRGBColorSpace) on the ground, walls or sky, and characters as THREE.Sprite with the sprite pictures. Keep the HTML start screen, score and touch buttons on top of the canvas.
When changing an existing project, keep everything the user did not ask to change and return the whole updated file.
Exception: when the request asks for a patch, answer in the patch format it describes instead.`;

type ImageReq = { id: string; kind: "sprite" | "background"; description: string; style?: string };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "bad_json" });
  }

  // Owner-only tools, protected by the ADMIN_KEY secret (never in the app).
  const adminKey = Deno.env.get("ADMIN_KEY");
  if (adminKey && req.headers.get("x-admin-key") === adminKey) return admin(body);

  // Builds running on the server: the steps it sends itself (with the JOB_SECRET)...
  const sentKey = req.headers.get("x-job-key");
  if (sentKey) {
    const jobKey = Deno.env.get("JOB_SECRET");
    if (!jobKey || !sameText(sentKey, jobKey)) return json(403, { error: "forbidden" });
    try {
      return await jobs().internal(body);
    } catch (err) {
      console.error("job step:", err);
      return json(500, { error: (err as Error).message });
    }
  }
  // ...and the watchdog (pg_cron, without a login): it only wakes builds that went quiet, so anyone may ring it.
  if (body.action === "job-watch") {
    try {
      return await jobs().watch();
    } catch (err) {
      console.error("watch:", err);
      return json(500, { error: (err as Error).message });
    }
  }

  // Who is asking: the user's own session token, checked with Supabase Auth.
  const authHeader = req.headers.get("Authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!/^Bearer\s+\S+/i.test(authHeader) || !apikey) return json(401, { error: "login", message: "צריך להתחבר כדי להשתמש ב-AI" });
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, apikey, { global: { headers: { Authorization: authHeader } } });
  const { data: userData } = await supabase.auth.getUser(authHeader.replace(/^Bearer\s+/i, ""));
  if (!userData?.user) return json(401, { error: "login", message: "צריך להתחבר כדי להשתמש ב-AI" });

  // Daily allowance, counted in the database (see supabase/ai.sql).
  const take = async (kind: string, limit: number) => {
    const { data, error } = await supabase.rpc("take_quota", { p_kind: kind, p_limit: limit });
    if (error) throw new Error("quota: " + error.message);
    return data as number | null;
  };

  try {
    if (body.action === "job-start") return await jobs().start(userData.user.id, body, take, { builds: DAILY_BUILDS, ultra: DAILY_ULTRA });
    if (body.action === "job-poke") return await jobs().poke(userData.user.id, String(body.job ?? ""));
    if (body.action === "job-cancel") return await jobs().cancel(userData.user.id, String(body.job ?? ""));
    if (body.action === "image") {
      const used = await take("image", DAILY_IMAGES);
      if (used == null) return json(429, { error: "quota", message: `הגעת למכסת הציורים להיום (${DAILY_IMAGES}). נסה שוב מחר 🎨` });
      return json(200, await drawImage(body as unknown as ImageReq));
    }
    if (body.action === "code" && body.premium) {
      // Premium: paid for with credits that only the server can spend (see supabase/premium.sql).
      const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });
      const userId = userData.user.id;
      const job = typeof body.job === "string" ? body.job : "";
      if (job) {
        // continuing or fixing a premium build that was already paid for
        const { data: ok, error } = await admin.rpc("use_premium_job", { p_user: userId, p_job: job });
        if (error) throw new Error("premium: " + error.message);
        if (!ok) return json(403, { error: "job", message: "הבנייה המשודרגת הזאת כבר הסתיימה. אפשר להתחיל בנייה חדשה ⭐" });
        return streamCode(req, body, PREMIUM_PROVIDERS, { job, premium: true });
      }
      const { data: newJob, error } = await admin.rpc("start_premium_job", { p_user: userId });
      if (error) throw new Error("premium: " + error.message);
      if (!newJob) return json(402, { error: "no_credits", message: "נגמרו הקרדיטים ל-AI המשודרג ⭐ אפשר לקנות עוד, או להמשיך עם ה-AI הרגיל." });
      return streamCode(req, body, PREMIUM_PROVIDERS, {
        job: newJob as string,
        premium: true,
        refund: async () => { await admin.rpc("refund_premium_job", { p_user: userId, p_job: newJob }); },
      });
    }
    if (body.action === "code" && body.ultra && body.stage === "plan") {
      // one Ultra build: the plan is what counts against the daily allowance
      const used = await take("ultra", DAILY_ULTRA);
      if (used == null) return json(429, { error: "ultra_quota", message: `נגמרו בניות האולטרה להיום (${DAILY_ULTRA}). ממשיכים עם ה-AI הרגיל, ומחר יש עוד 🚀` });
      return json(200, await makePlan(String(body.prompt ?? "")));
    }
    if (body.action === "code" && body.ultra && body.stage === "build") {
      const partial = typeof body.partial === "string" ? body.partial : "";
      const used = partial ? await take("continue", DAILY_BUILDS * 3) : await take("ultra-part", DAILY_ULTRA * 4);
      if (used == null) return json(429, { error: "quota", message: "הגעת למכסה היומית של בוני האולטרה" });
      const member = TEAM[Math.abs(Number(body.builder) || 0) % TEAM.length];
      return streamCode(req, body, member.providers);
    }
    if (body.action === "code" && body.ultra && !body.fix) {
      // Ultra: the strongest free AI, a few builds a day (continuing one doesn't count)
      const partial = typeof body.partial === "string" ? body.partial : "";
      const used = partial ? await take("continue", DAILY_BUILDS * 3) : await take("ultra", DAILY_ULTRA);
      if (used == null) return json(429, { error: "ultra_quota", message: `נגמרו בניות האולטרה להיום (${DAILY_ULTRA}). ממשיכים עם ה-AI הרגיל, ומחר יש עוד 🚀` });
      return streamCode(req, body, ULTRA_PROVIDERS);
    }
    if (body.action === "code") {
      const partial = typeof body.partial === "string" ? body.partial : "";
      // automatic error fixes and continuations have their own, larger allowance
      const used = partial ? await take("continue", DAILY_BUILDS * 3) : body.fix ? await take("fix", DAILY_BUILDS * 2) : await take("build", DAILY_BUILDS);
      if (used == null) return json(429, { error: "quota", message: `הגעת למכסת הבניות עם AI להיום (${DAILY_BUILDS}). אפשר להמשיך עם הבלוקים והעוזר הרגיל, ומחר יש עוד 💪` });
      return streamCode(req, body, CODE_PROVIDERS);
    }
    return json(400, { error: "unknown action" });
  } catch (err) {
    console.error(err);
    return json(500, { error: "server", message: "משהו השתבש בשרת: " + (err as Error).message });
  }
});

// ---------- owner tools ----------
async function admin(body: Record<string, unknown>): Promise<Response> {
  if (body.action === "cf-models") {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${Deno.env.get("CLOUDFLARE_ACCOUNT_ID")}/ai/models/search?per_page=200`, {
      headers: { Authorization: `Bearer ${Deno.env.get("CLOUDFLARE_API_TOKEN")}` },
    });
    const out = (await res.json()) as { result?: { name: string; task?: { name?: string }; created_at?: string; properties?: { property_id: string; value: unknown }[] }[] };
    return json(res.status, (out.result ?? []).map((m) => ({ name: m.name, task: m.task?.name, created: m.created_at, props: Object.fromEntries((m.properties ?? []).map((p) => [p.property_id, p.value])) })));
  }
  if (body.action === "cf-test") {
    // a tiny request to each model, to see which ones this account may use
    const out: Record<string, string> = {};
    for (const model of (body.models as string[]) ?? []) {
      const t = Date.now();
      try {
        let text = "";
        await openAIStream(`https://api.cloudflare.com/client/v4/accounts/${Deno.env.get("CLOUDFLARE_ACCOUNT_ID")}/ai/v1/chat/completions`,
          { Authorization: `Bearer ${Deno.env.get("CLOUDFLARE_API_TOKEN")}`, "Content-Type": "application/json" },
          { model, max_tokens: Number(body.max_tokens ?? 400), ...(body.effort ? { reasoning_effort: body.effort } : {}) }, String(body.prompt ?? "Answer in Hebrew in one short sentence: what is 2+2?"), (x) => { text += x; }, AbortSignal.timeout(60_000));
        out[model] = `ok ${Date.now() - t}ms: ${text.slice(0, 80)}`;
      } catch (err) {
        out[model] = `failed ${Date.now() - t}ms: ${(err as Error).message.slice(0, 400)}`;
      }
    }
    return json(200, out);
  }
  if (body.action === "providers") {
    // which code services answer right now, and which models each one picked
    const out: Record<string, string> = {};
    for (const p of [...CODE_PROVIDERS, ...PREMIUM_PROVIDERS]) {
      if (!p.ready()) { out[p.name] = "no key"; continue; }
      const t = Date.now();
      let text = "";
      let models = "";
      try {
        const c = COMPAT[p.name];
        if (c) models = (await pickModels(c)).join(", ") + " | ";
        await p.run("Answer in Hebrew in one short sentence: what is 2+2?", (x) => { text += x; }, AbortSignal.timeout(60_000));
        out[p.name] = `ok ${Date.now() - t}ms ${models}${text.replace(/\s+/g, " ").slice(0, 60)}`;
      } catch (err) {
        out[p.name] = `failed ${Date.now() - t}ms ${models}${(err as Error).message.slice(0, 200)}`;
      }
    }
    return json(200, out);
  }
  if (body.action === "images") {
    const out: Record<string, string> = {};
    for (const f of [viaCloudflare, viaTogether, viaGemini, viaPollinations]) {
      const t = Date.now();
      try {
        const img = await f("a cute cartoon cat, flat magenta background", "sprite");
        out[f.name] = img ? `ok ${Date.now() - t}ms ${img.mime} ${Math.round(img.b64.length * 0.75 / 1024)}KB` : "no key";
      } catch (err) {
        out[f.name] = `failed ${Date.now() - t}ms ${(err as Error).message.slice(0, 200)}`;
      }
    }
    return json(200, out);
  }
  if (body.action === "probe") {
    // tries candidate requests against a service; for finding the right address when one changes
    const out: Record<string, string> = {};
    for (const c of (body.candidates as { url: string; body: unknown; key: string }[]) ?? []) {
      const t = Date.now();
      try {
        const res = await fetch(c.url, { method: "POST", headers: { Authorization: `Bearer ${Deno.env.get(c.key)}`, "Content-Type": "application/json" }, body: JSON.stringify(c.body), signal: AbortSignal.timeout(60_000) });
        const type = res.headers.get("content-type") ?? "";
        const text = type.startsWith("image/") ? `<image ${type}>` : (await res.text()).slice(0, 160);
        out[c.url] = `${res.status} ${Date.now() - t}ms ${text}`;
      } catch (err) {
        out[c.url] = `error ${(err as Error).message.slice(0, 120)}`;
      }
    }
    return json(200, out);
  }
  if (body.action === "list-models") {
    const out: Record<string, unknown> = {};
    for (const c of Object.values(COMPAT)) {
      if (!Deno.env.get(c.key)) continue;
      try {
        const res = await fetch(c.listUrl ?? `${c.base}/models`, { headers: { Authorization: `Bearer ${Deno.env.get(c.key)}` } });
        const j = await res.json() as { data?: { id: string; context_window?: number; owned_by?: string; active?: boolean }[] };
        out[c.name] = (j.data ?? []).map((m) => `${m.id}${m.context_window ? " ctx" + m.context_window : ""}${m.active === false ? " (inactive)" : ""}`);
      } catch (err) { out[c.name] = (err as Error).message; }
    }
    try { out.pollinations = await (await fetch("https://text.pollinations.ai/models")).json(); } catch (err) { out.pollinations = (err as Error).message; }
    return json(200, out);
  }
  if (body.action === "gen") {
    // one answer from one model, for comparing models
    const c = COMPAT[String(body.provider)];
    const t = Date.now();
    let text = "";
    try {
      const url = c ? `${c.base}/chat/completions` : `https://api.cloudflare.com/client/v4/accounts/${Deno.env.get("CLOUDFLARE_ACCOUNT_ID")}/ai/v1/chat/completions`;
      const key = c ? Deno.env.get(c.key) : Deno.env.get("CLOUDFLARE_API_TOKEN");
      const stop = await openAIStream(url, { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        { model: body.model, max_tokens: Number(body.max_tokens ?? 16000), ...(body.effort ? { reasoning_effort: body.effort } : {}) },
        userMessage({ prompt: body.prompt }), (x) => { text += x; }, AbortSignal.timeout(140_000));
      return json(200, { ok: true, ms: Date.now() - t, stop, text });
    } catch (err) {
      return json(200, { ok: false, ms: Date.now() - t, error: (err as Error).message.slice(0, 300), text });
    }
  }
  return json(400, { error: "unknown admin action" });
}

// ---------- code: streamed from the first AI that answers ----------
function userMessage(body: Record<string, unknown>): string {
  const prompt = String(body.prompt ?? "").slice(0, 4000);
  const code = typeof body.code === "string" ? body.code.slice(0, 200_000) : "";
  const assets = Array.isArray(body.assets) ? body.assets.slice(0, 20) : [];
  const partial = typeof body.partial === "string" ? body.partial : "";
  const parts: string[] = [];
  if (code) {
    parts.push(`The current project:\n\`\`\`html\n${code}\n\`\`\``);
    parts.push(`Existing pictures (reuse by id): ${assets.length ? JSON.stringify(assets) : "none"}`);
    parts.push(`Change requested: ${prompt}`);
  } else {
    parts.push(`Build this: ${prompt}`);
  }
  if (typeof body.plan === "string" && body.plan && !code) {
    const ids = Array.isArray(body.planImages) ? (body.planImages as { id: string; kind: string; description: string }[]).slice(0, 8) : [];
    parts.push(`You are one of three programmers building this from the lead designer's plan. Follow the plan closely and make it the best, most polished version you can.\n<plan>\n${body.plan.slice(0, 6000)}\n</plan>`);
    parts.push(ids.length
      ? `These pictures are already being drawn. Use exactly these ids and do not ask for new pictures (answer with "images": []): ${JSON.stringify(ids)}`
      : `There are no pictures for this project; answer with "images": [].`);
  }
  if (body.patch && code) {
    parts.push(`Answer as a patch, not the whole file: first <message>one short Hebrew sentence</message>, then one block per change:
<<<<<<< SEARCH
(lines copied exactly from the current file, enough to be unique)
=======
(the new lines)
>>>>>>> REPLACE
Copy the SEARCH lines character for character. Output nothing else.`);
  }
  if (partial) {
    parts.push(
      `Your previous answer to this request was cut off. This is everything you wrote so far:\n<previous>\n${partial}\n</previous>\nContinue exactly from the last character of <previous>. Output only the rest, without repeating anything and without any introduction.`,
    );
  }
  return parts.join("\n\n");
}

type Emit = (text: string) => void;
type CodeProvider = { name: string; ready: () => boolean; run: (msg: string, emit: Emit, signal: AbortSignal) => Promise<string> };

const cloudflareReady = () => !!(Deno.env.get("CLOUDFLARE_ACCOUNT_ID") && Deno.env.get("CLOUDFLARE_API_TOKEN"));

// ----- "resting": a service that ran out of its free allowance or broke is skipped for a while -----
const restingUntil = new Map<string, number>();
const resting = (name: string) => (restingUntil.get(name) ?? 0) > Date.now();
function restAfter(name: string, why: string) {
  const now = Date.now();
  // "Please try again in 38.7s": rest exactly that long (per-minute limits reset quickly)
  const wait = why.match(/try again in ([\d.]+)\s*(ms|s|m)\b/i);
  if (wait) {
    const n = parseFloat(wait[1]) * (wait[2] === "ms" ? 1 : wait[2] === "m" ? 60_000 : 1000);
    restingUntil.set(name, now + Math.min(n + 1000, 15 * 60_000));
    return;
  }
  let ms = 30 * 60_000; // a wrong key or no access: try again in half an hour
  if (/daily free allocation|neurons|per day|daily/i.test(why)) {
    const midnight = new Date(); midnight.setUTCHours(24, 0, 0, 0);
    ms = midnight.getTime() - now; // daily allowances reset at midnight UTC
  } else if (/\b402\b|subscription|billing|purchase|credits|payment/i.test(why)) ms = 6 * 3600_000; // wants payment
  else if (/\b429\b|rate.?limit|quota|exceeded|too many/i.test(why)) ms = 10 * 60_000;
  else if (/\b5\d\d\b|timeout|timed out|empty answer|network|connection/i.test(why)) ms = 2 * 60_000;
  restingUntil.set(name, now + ms);
}

// ----- free services that speak the OpenAI chat format; each one is used only when its key is set -----
type Compat = { name: string; base: string; key: string; prefer: RegExp[]; avoid?: RegExp; onlyFree?: boolean; listUrl?: string; maxTokens: number; headers?: Record<string, string> };
const COMPAT: Record<string, Compat> = {
  cerebras: { name: "cerebras", base: "https://api.cerebras.ai/v1", key: "CEREBRAS_API_KEY", maxTokens: 16000,
    prefer: [/qwen-?3.*coder/i, /gpt-oss-120b/i, /glm/i, /qwen-?3.*235/i, /llama-?4.*maverick/i, /llama-?3\.3-70b/i] },
  groq: { name: "groq", base: "https://api.groq.com/openai/v1", key: "GROQ_API_KEY", maxTokens: 16000,
    prefer: [/gpt-oss-120b/i, /kimi-k2/i, /qwen.*coder/i, /llama-?4.*maverick/i, /qwen3-32b/i, /llama-3\.3-70b/i],
    avoid: /whisper|guard|tts|playai|distil|compound|orpheus/i },
  openrouter: { name: "openrouter", base: "https://openrouter.ai/api/v1", key: "OPENROUTER_API_KEY", maxTokens: 16000, onlyFree: true,
    prefer: [/qwen3?-coder/i, /deepseek/i, /kimi/i, /gpt-oss-120b/i, /glm/i, /llama-?4/i, /qwen/i], headers: { "X-Title": "App Builder" } },
  mistral: { name: "mistral", base: "https://api.mistral.ai/v1", key: "MISTRAL_API_KEY", maxTokens: 16000,
    prefer: [/^codestral-latest$/i, /^devstral/i, /^mistral-large-latest$/i, /^mistral-medium-latest$/i] },
  // GitHub Models' free tier answers at most ~4,000 tokens, so it suits fixes more than whole games
  github: { name: "github", base: "https://models.github.ai/inference", key: "GITHUB_MODELS_TOKEN", listUrl: "https://models.github.ai/catalog/models", maxTokens: 4000,
    prefer: [/gpt-4\.1$/i, /deepseek-v3/i, /gpt-4o$/i, /llama-?4.*maverick/i] },
};

const modelCache = new Map<string, { at: number; ids: string[] }>();
/** The best models a service offers right now (names change often), or the ones set in <NAME>_MODELS. */
function pickModels(c: Compat): Promise<string[]> {
  return pickModelsFor(c, c.name);
}
async function pickModelsFor(c: Compat, cacheName: string): Promise<string[]> {
  const fixed = Deno.env.get(`${cacheName.toUpperCase().replace(/-/g, "_")}_MODELS`);
  if (fixed) return fixed.split(",").map((m) => m.trim()).filter(Boolean);
  const cached = modelCache.get(cacheName);
  if (cached && Date.now() - cached.at < 6 * 3600_000) return cached.ids;
  const res = await fetch(c.listUrl ?? `${c.base}/models`, { headers: { Authorization: `Bearer ${Deno.env.get(c.key)}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`models list HTTP ${res.status}`);
  const out = await res.json() as { data?: { id: string }[] } | { id: string }[];
  let ids = (Array.isArray(out) ? out : out.data ?? []).map((m) => m.id).filter(Boolean);
  if (c.onlyFree) ids = ids.filter((id) => id.endsWith(":free"));
  if (c.avoid) ids = ids.filter((id) => !c.avoid!.test(id));
  const picked: string[] = [];
  for (const re of c.prefer) {
    const hit = ids.filter((id) => re.test(id) && !picked.includes(id)).sort((a, b) => a.length - b.length)[0];
    if (hit) picked.push(hit);
    if (picked.length >= 3) break;
  }
  if (!picked.length) throw new Error("no suitable model");
  modelCache.set(cacheName, { at: Date.now(), ids: picked });
  return picked;
}

function compatProvider(c: Compat, variant?: { name: string; prefer: RegExp[]; extra?: (model: string) => Record<string, unknown> }): CodeProvider {
  const cfg: Compat = variant ? { ...c, name: c.name, prefer: variant.prefer } : c;
  return {
    name: variant?.name ?? c.name,
    ready: () => !!Deno.env.get(c.key),
    run: async (msg, emit, signal) => {
      const headers = { Authorization: `Bearer ${Deno.env.get(c.key)}`, "Content-Type": "application/json", ...(c.headers ?? {}) };
      let last = "";
      const models = variant ? await pickModelsFor(cfg, variant.name) : await pickModels(c);
      const awake = models.filter((m) => !resting(`${c.name}:${m}`));
      for (const model of awake.length ? awake : models) {
        try {
          return await openAIStream(`${c.base}/chat/completions`, headers, { model, max_tokens: c.maxTokens, ...(variant?.extra?.(model) ?? {}) }, msg, emit, signal);
        } catch (err) {
          last = `${model}: ${(err as Error).message}`;
          if ((err as { wrote?: boolean }).wrote) throw err;
          restAfter(`${c.name}:${model}`, last); // a busy model rests; the service's other models may still answer
          if (/\b(401|403)\b/.test(last)) break; // the key itself is the problem
        }
      }
      throw new Error(last);
    },
  };
}

// Free AI, tried in order: the fastest first (an answer must fit in one server request of ~150 seconds).
// Only services with a key take part; the first one that answers writes the code.
const CODE_PROVIDERS: CodeProvider[] = [
  compatProvider(COMPAT.cerebras),
  compatProvider(COMPAT.groq),
  { name: "cloudflare", ready: cloudflareReady, run: (m, e, s) => cloudflareText(CLOUDFLARE_CODE_MODELS)(m, e, s) },
  compatProvider(COMPAT.openrouter),
  compatProvider(COMPAT.mistral),
  { name: "gemini", ready: () => !!Deno.env.get("GEMINI_API_KEY"), run: viaGeminiText },
  compatProvider(COMPAT.github),
  { name: "pollinations", ready: () => true, run: viaPollinationsText },
];

// Premium AI (paid with credits): Claude if there is a key, then the strongest models on Cloudflare.
// GLM 5.3 and DeepSeek V4.1 need Cloudflare's Workers Paid plan; until then they refuse at once and Qwen 3.8 writes.
// Ultra: the strongest free models. Qwen 3.8 on Groq writes the richest games (fast there); gpt-oss
// thinking harder is the next choice. Free services allow little per minute, so Ultra has its own daily limit.
const ULTRA_PROVIDERS: CodeProvider[] = [
  compatProvider(COMPAT.groq, {
    name: "groq-ultra",
    prefer: [/qwen\/qwen3\.\d/i, /gpt-oss-120b/i],
    extra: (model) => (/qwen/i.test(model) ? { reasoning_effort: "low", max_tokens: 16000 } : { reasoning_effort: "high" }),
  }),
  { name: "cloudflare-ultra", ready: cloudflareReady, run: (m, e, s) => cloudflareText(CLOUDFLARE_PREMIUM_SLOW)(m, e, s) },
  { name: "gemini", ready: () => !!Deno.env.get("GEMINI_API_KEY"), run: viaGeminiText },
];

// ----- Ultra team: a designer plans, three different models build, the browser picks the best -----
const PLAN_SYSTEM = `You are the lead game designer of a team that builds single-file HTML games and apps for Hebrew-speaking kids and teens. Three programmers will each build the project from your plan, so make it clear and concrete.
Answer in exactly this order and nothing else:
<message>One or two short, friendly Hebrew sentences: what will be built and how to play.</message>
<assets>{"style": "...", "images": [...]}</assets>
<plan>...</plan>

<assets>: pictures an image AI will draw. "style" is one shared art style. Each image is {"id": "player", "kind": "sprite" | "background", "description": "detailed English description"}. Sprites are single characters or objects on a transparent background; a background is a full scene without characters. A game usually needs 3 to 5 (the player, the main objects or enemies, a background), at most 6. A plain app or site may have none.
<plan>: concise English bullet points: the title (in Hebrew); genre and goal; the core loop; controls (keyboard and big on-screen touch buttons); screens (start, playing, game over with play again); scoring, lives and difficulty that grows; how each picture id is used and how big it is on screen; the layout (a canvas filling the screen, the score on top); the feel (smooth animation, particles, screen shake, sounds with the Web Audio API); 2D, or 3D with Three.js only if the user asked for 3D or the idea clearly needs it.`;

const PLANNERS: { name: string; url: () => string; key: () => string | undefined; model: string; extra: Record<string, unknown> }[] = [
  { name: "groq", url: () => "https://api.groq.com/openai/v1/chat/completions", key: () => Deno.env.get("GROQ_API_KEY"), model: "openai/gpt-oss-120b", extra: { reasoning_effort: "medium", max_tokens: 6000 } },
  { name: "cloudflare", url: () => `https://api.cloudflare.com/client/v4/accounts/${Deno.env.get("CLOUDFLARE_ACCOUNT_ID")}/ai/v1/chat/completions`, key: () => Deno.env.get("CLOUDFLARE_API_TOKEN"), model: "@cf/openai/gpt-oss-120b", extra: { reasoning_effort: "medium", max_tokens: 6000 } },
  { name: "pollinations", url: () => "https://text.pollinations.ai/openai", key: () => Deno.env.get("POLLINATIONS_TOKEN") ?? "", model: "openai", extra: { private: true } },
];

async function makePlan(prompt: string, deadline = Date.now() + 180_000) {
  const errors: string[] = [];
  for (const p of PLANNERS) {
    const key = p.key();
    if (key === undefined || resting(`plan:${p.name}`)) continue;
    const left = deadline - Date.now();
    if (left < 15_000) break;
    let text = "";
    try {
      await openAIStream(p.url(), { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" },
        { model: p.model, ...p.extra }, `Plan this: ${prompt.slice(0, 4000)}`, (x) => { text += x; }, AbortSignal.timeout(Math.min(60_000, left)), PLAN_SYSTEM);
      const plan = (text.match(/<plan>([\s\S]*?)(<\/plan>|$)/) || [])[1]?.trim();
      if (!plan) throw new Error("no plan in the answer");
      let assets: { style?: string; images?: unknown[] } = { style: "", images: [] };
      try { assets = JSON.parse((text.match(/<assets>([\s\S]*?)<\/assets>/) || [])[1] ?? "{}"); } catch { /* keep none */ }
      return { message: (text.match(/<message>([\s\S]*?)<\/message>/) || [])[1]?.trim() ?? "", assets, plan, provider: p.name };
    } catch (err) {
      const why = (err as Error).message.slice(0, 200);
      errors.push(`${p.name}: ${why.match(/HTTP \d+/)?.[0] ?? why.slice(0, 40)}`);
      restAfter(`plan:${p.name}`, why);
    }
  }
  throw new Error("המתכנן לא זמין כרגע (" + errors.join(" | ") + ")");
}

// Three builders, three different models; each has its own backup so one busy service doesn't stop the team.
const TEAM: { label: string; providers: CodeProvider[] }[] = [
  { label: "Qwen 3.8", providers: [
    compatProvider(COMPAT.groq, { name: "groq-qwen", prefer: [/qwen\/qwen3\.\d/i], extra: () => ({ reasoning_effort: "low", max_tokens: 16000 }) }),
    { name: "cloudflare-qwen", ready: cloudflareReady, run: (m, e, s) => cloudflareText(modelList("@cf/qwen/qwen3.8-27b:low"))(m, e, s) },
  ] },
  { label: "gpt-oss", providers: [
    compatProvider(COMPAT.groq, { name: "groq-oss", prefer: [/gpt-oss-120b/i], extra: () => ({ reasoning_effort: "high" }) }),
    { name: "cloudflare-oss", ready: cloudflareReady, run: (m, e, s) => cloudflareText(modelList("@cf/openai/gpt-oss-120b:high"))(m, e, s) },
  ] },
  { label: "GPT Luna", providers: [
    { name: "pollinations", ready: () => true, run: viaPollinationsText },
    { name: "cloudflare", ready: cloudflareReady, run: (m, e, s) => cloudflareText(CLOUDFLARE_CODE_MODELS)(m, e, s) },
  ] },
];

const PREMIUM_PROVIDERS: CodeProvider[] = [
  { name: "claude", ready: () => !!Deno.env.get("ANTHROPIC_API_KEY"), run: viaClaude },
  // the strongest Cloudflare models (Workers Paid plan only; on the free plan they refuse at once)
  { name: "cloudflare-top", ready: cloudflareReady, run: (m, e, s) => cloudflareText(CLOUDFLARE_PREMIUM_MODELS)(m, e, s) },
  // then the strongest free models (Ultra), without Ultra's daily limit
  ...ULTRA_PROVIDERS,
];

/** The service key: lets the server (and only the server) change credits. */
function serviceKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}") as Record<string, string>;
    const k = keys.default ?? Object.values(keys)[0];
    if (k) return k;
  } catch { /* not set */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

type StreamOpts = { job?: string; premium?: boolean; refund?: () => Promise<void> };

function streamCode(req: Request, body: Record<string, unknown>, providers: CodeProvider[], opts: StreamOpts = {}): Response {
  const enc = new TextEncoder();
  const msg = userMessage(body);
  let ping: number | undefined;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      // Thinking can take a while before the first text; keep the connection alive meanwhile.
      ping = setInterval(() => controller.enqueue(enc.encode(": ping\n\n")), 5000);
      const errors: string[] = [];
      try {
        send({ t: "status", v: "thinking" });
        if (opts.job) send({ t: "job", v: opts.job, premium: !!opts.premium });
        const usable = providers.filter((p) => p.ready());
        // if every service is resting, try them anyway rather than give up
        const awake = usable.filter((p) => !resting(p.name));
        for (const p of awake.length ? awake : usable) {
          if (req.signal.aborted) continue;
          let wrote = false;
          try {
            const stop = await p.run(msg, (text) => {
              if (!wrote) { wrote = true; send({ t: "status", v: "writing", provider: p.name }); }
              send({ t: "text", v: text });
            }, req.signal);
            send({ t: "done", stop, provider: p.name });
            return;
          } catch (err) {
            const why = (err as Error).message.slice(0, 200);
            console.error(`code via ${p.name} failed: ${why}`);
            if (!req.signal.aborted) restAfter(p.name, why);
            // Part of the answer already went out: stop here, the browser asks to continue from it.
            if (wrote) { send({ t: "done", stop: "cut", provider: p.name }); return; }
            errors.push(`${p.name}: ${why.match(/HTTP \d+/)?.[0] ?? why.slice(0, 40)}`);
          }
        }
        // nothing was written: a paid build gets its credit back
        if (opts.refund) await opts.refund().catch((err) => console.error("refund failed", err));
        if (!req.signal.aborted) {
          send({ t: "error", v: opts.premium
            ? "ה-AI המשודרג לא זמין כרגע, והקרדיט הוחזר לך. נסה שוב עוד מעט ⭐"
            : "אף שירות AI לא ענה כרגע. נסה שוב עוד דקה (" + errors.join(" | ") + ")" });
        }
      } finally {
        clearInterval(ping);
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      clearInterval(ping);
    },
  });
  return new Response(stream, { headers: { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

/** Reads a server-sent-events body and hands each "data:" payload to onData. */
async function readSSE(res: Response, onData: (data: string) => void) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
      const data = chunk.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      if (data) onData(data);
    }
  }
}

// ----- Claude (paid; used only when ANTHROPIC_API_KEY is set) -----
async function viaClaude(msg: string, emit: Emit, signal: AbortSignal): Promise<string> {
  const client = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });
  const claude = client.beta.messages.stream({
    model: CLAUDE_MODEL,
    max_tokens: 64000,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    messages: [{ role: "user", content: msg }],
  });
  signal.addEventListener("abort", () => claude.abort());
  try {
    for await (const event of claude) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") emit(event.delta.text);
    }
    const final = await claude.finalMessage();
    if (final.stop_reason === "refusal") throw new Error("declined the request");
    return final.stop_reason ?? "end_turn";
  } catch (err) {
    throw new Error(claudeError(err));
  }
}

function claudeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "bad ANTHROPIC_API_KEY";
  if (err instanceof Anthropic.PermissionDeniedError) return "no access to the model";
  if (err instanceof Anthropic.RateLimitError) return "rate limited";
  if (err instanceof Anthropic.APIConnectionError) return "no connection";
  if (err instanceof Anthropic.APIError) return `API error ${err.status ?? "?"}: ${err.message}`;
  return (err as Error).message;
}

// ----- Gemini (free tier with the key from Google AI Studio) -----
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
let geminiList: { at: number; models: { name: string; methods: string[] }[] } | null = null;

async function geminiModels(): Promise<{ name: string; methods: string[] }[]> {
  if (!geminiList || Date.now() - geminiList.at > 6 * 3600_000) {
    // Model names change often, so ask Google which ones this key can use.
    const res = await fetch(`${GEMINI}/models?pageSize=200&key=${Deno.env.get("GEMINI_API_KEY")}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`list HTTP ${res.status}`);
    const out = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
    geminiList = { at: Date.now(), models: (out.models ?? []).map((m) => ({ name: m.name.replace(/^models\//, ""), methods: m.supportedGenerationMethods ?? [] })) };
  }
  return geminiList.models;
}

/** The best text model of each kind (pro, then flash, then flash-lite), newest stable version first. */
async function geminiTextModels(): Promise<string[]> {
  const version = (n: string) => Number((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] ?? 0);
  const tier = (n: string) => (/lite/.test(n) ? 2 : /flash/.test(n) ? 1 : /pro/.test(n) ? 0 : 3);
  const usable = (await geminiModels())
    .filter((m) => /^gemini-/.test(m.name) && m.methods.includes("generateContent"))
    .filter((m) => !/image|tts|audio|embed|live|vision|robotics|computer|native|thinking-exp|learnlm|nano/i.test(m.name))
    .map((m) => m.name)
    .sort((a, b) => tier(a) - tier(b) || version(b) - version(a) || Number(/preview|exp/.test(a)) - Number(/preview|exp/.test(b)) || a.length - b.length);
  const best: string[] = [];
  for (const t of [0, 1, 2]) {
    const pick = usable.filter((n) => tier(n) === t).slice(0, t === 1 ? 2 : 1);
    best.push(...pick);
  }
  return best;
}

async function viaGeminiText(msg: string, emit: Emit, signal: AbortSignal): Promise<string> {
  const key = Deno.env.get("GEMINI_API_KEY");
  const models = await geminiTextModels();
  if (!models.length) throw new Error("no text model for this key");
  let last = "";
  for (const model of models) {
    const res = await fetch(`${GEMINI}/models/${model}:streamGenerateContent?alt=sse&key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: msg }] }],
        generationConfig: { maxOutputTokens: 65536 },
      }),
      signal,
    });
    if (!res.ok) {
      // busy, over the free allowance, or not open to this key: try the next model
      last = `${model} HTTP ${res.status}`;
      if ([429, 403, 404, 500, 503].includes(res.status)) continue;
      throw new Error(last);
    }
    let stop = "end_turn";
    let wrote = false;
    await readSSE(res, (data) => {
      const out = JSON.parse(data) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]; error?: { message?: string } };
      if (out.error) throw new Error(out.error.message ?? "stream error");
      const c = out.candidates?.[0];
      for (const p of c?.content?.parts ?? []) if (p.text && !p.thought) { wrote = true; emit(p.text); }
      if (c?.finishReason === "MAX_TOKENS") stop = "max_tokens";
      else if (c?.finishReason && !["STOP", "FINISH_REASON_UNSPECIFIED"].includes(c.finishReason)) stop = c.finishReason.toLowerCase();
    });
    if (!wrote) { last = `${model}: empty answer (${stop})`; continue; }
    return stop;
  }
  throw new Error(last);
}

// ----- Cloudflare Workers AI: open-source models, free daily allowance -----
// gpt-oss writes good Hebrew and code; Qwen Coder is a fallback (strong code, weaker Hebrew).
// "model:effort" lists; the effort keeps thinking short enough for one server request.
const modelList = (v: string) => v.split(",").map((m) => m.trim()).filter(Boolean).map((m) => {
  const [model, effort] = m.split(":");
  return { model, effort };
});
const CLOUDFLARE_CODE_MODELS = modelList(Deno.env.get("CLOUDFLARE_CODE_MODELS") ?? "@cf/openai/gpt-oss-120b,@cf/qwen/qwen2.5-coder-32b-instruct,@cf/meta/llama-4-scout-17b-16e-instruct");
// GLM 5.3 and DeepSeek V4.1 need Cloudflare's Workers Paid plan. On the free plan premium is gpt-oss thinking
// harder (Qwen 3.8 is strong but writes slowly: a game took several server requests).
const CLOUDFLARE_PREMIUM_MODELS = modelList(Deno.env.get("CLOUDFLARE_PREMIUM_MODELS") ?? "@cf/zai-org/glm-5.3:low,@cf/deepseek-ai/deepseek-v4.1-flash-1017:high");
const CLOUDFLARE_PREMIUM_SLOW = modelList(Deno.env.get("CLOUDFLARE_PREMIUM_SLOW") ?? "@cf/openai/gpt-oss-120b:high,@cf/qwen/qwen3.8-27b:low");

function cloudflareText(models: { model: string; effort?: string }[]) {
  return async (msg: string, emit: Emit, signal: AbortSignal): Promise<string> => {
    const url = `https://api.cloudflare.com/client/v4/accounts/${Deno.env.get("CLOUDFLARE_ACCOUNT_ID")}/ai/v1/chat/completions`;
    const headers = { Authorization: `Bearer ${Deno.env.get("CLOUDFLARE_API_TOKEN")}`, "Content-Type": "application/json" };
    let last = "";
    for (const { model, effort } of models) {
      try {
        return await openAIStream(url, headers, { model, max_tokens: effort ? 24000 : 12000, ...(effort ? { reasoning_effort: effort } : {}) }, msg, emit, signal);
      } catch (err) {
        last = `${model}: ${(err as Error).message}`;
        if ((err as { wrote?: boolean }).wrote) throw err;
      }
    }
    throw new Error(last);
  };
}

// ----- Pollinations (free, no account) -----
function viaPollinationsText(msg: string, emit: Emit, signal: AbortSignal): Promise<string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = Deno.env.get("POLLINATIONS_TOKEN");
  if (token) headers.Authorization = `Bearer ${token}`;
  return openAIStream("https://text.pollinations.ai/openai", headers, { model: "openai", private: true, max_tokens: 16000 }, msg, emit, signal);
}

/** Streams a chat completion from any OpenAI-compatible endpoint. */
async function openAIStream(url: string, headers: Record<string, string>, extra: Record<string, unknown>, msg: string, emit: Emit, signal: AbortSignal, system = SYSTEM): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...extra, stream: true, messages: [{ role: "system", content: system }, { role: "user", content: msg }] }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 120)}`);
  let stop = "end_turn";
  let wrote = false;
  await readSSE(res, (data) => {
    if (data === "[DONE]") return;
    const out = JSON.parse(data) as { choices?: { delta?: { content?: string }; finish_reason?: string | null }[] };
    const c = out.choices?.[0];
    if (c?.delta?.content) { wrote = true; emit(c.delta.content); }
    if (c?.finish_reason === "length") stop = "max_tokens";
  }).catch((err) => { throw Object.assign(err, { wrote }); });
  if (!wrote) throw new Error("empty answer");
  return stop;
}

// ---------- image: Cloudflare FLUX → Gemini → Pollinations ----------
async function drawImage(r: ImageReq, deadline = Date.now() + 300_000) {
  const desc = String(r.description ?? "").slice(0, 800);
  const style = String(r.style ?? "").slice(0, 300);
  if (!desc) throw new Error("no description");
  const prompt = imagePrompt(desc, r.kind, style);
  const errors: string[] = [];
  const services = [viaCloudflare, viaTogether, viaGemini, viaPollinations];
  const awake = services.filter((f) => !resting("img:" + f.name));
  for (const provider of awake.length ? awake : services) {
    // a passing glitch gets one more try; only running out of allowance (or wanting payment) sends a service to rest
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 10_000) { errors.push("out of time"); break; }
      try {
        const img = await provider(prompt, r.kind, Math.min(provider === viaPollinations ? 90_000 : 60_000, left));
        if (img) return img;
        break; // no key for this service
      } catch (err) {
        const why = (err as Error).message.slice(0, 160);
        // (Pollinations' 429 only means "one picture at a time": it is not out of anything)
        const outOfAllowance = provider === viaPollinations
          ? /\b402\b|quota|credits|purchase/i.test(why)
          : /\b(402|429)\b|daily|quota|neurons|subscription|billing|credits|purchase/i.test(why);
        if (outOfAllowance) { restAfter("img:" + provider.name, why); errors.push(`${provider.name}: ${why}`); break; }
        if (attempt === 1) errors.push(`${provider.name}: ${why}`);
        else await new Promise((res) => setTimeout(res, 1500));
      }
    }
  }
  throw new Error("no image service answered (" + errors.join(" | ") + ")");
}

type Img = { mime: string; b64: string; provider: string };
const b64 = (buf: ArrayBuffer) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

async function viaGemini(prompt: string, _kind?: string, ms = 60_000): Promise<Img | null> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return null;
  const names = (await geminiModels())
    .filter((m) => /image/i.test(m.name) && /gemini/i.test(m.name) && m.methods.includes("generateContent"))
    .map((m) => m.name)
    .sort((a, b) => Number(/preview|exp/.test(a)) - Number(/preview|exp/.test(b)) || b.localeCompare(a));
  let last = "no image model for this key";
  for (const model of names.slice(0, 3)) {
    const res = await fetch(`${GEMINI}/models/${model}:generateContent?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["IMAGE"] } }),
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) { last = `${model} HTTP ${res.status}`; continue; }
    const out = (await res.json()) as { candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[] };
    const part = out.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (part?.inlineData?.data) return { mime: part.inlineData.mimeType ?? "image/png", b64: part.inlineData.data, provider: "gemini" };
    last = `${model}: no picture`;
  }
  throw new Error(last);
}

async function viaCloudflare(prompt: string, _kind?: string, ms = 60_000): Promise<Img | null> {
  const account = Deno.env.get("CLOUDFLARE_ACCOUNT_ID");
  const token = Deno.env.get("CLOUDFLARE_API_TOKEN");
  if (!account || !token) return null;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/black-forest-labs/flux-1-schnell`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, steps: 6 }),
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const out = (await res.json()) as { result?: { image?: string } };
  return out.result?.image ? { mime: "image/jpeg", b64: out.result.image, provider: "cloudflare" } : null;
}

// Together AI: FLUX schnell (has had a free endpoint); key from api.together.ai
async function viaTogether(prompt: string, kind?: string, ms = 60_000): Promise<Img | null> {
  const key = Deno.env.get("TOGETHER_API_KEY");
  if (!key) return null;
  const [width, height] = kind === "background" ? [1024, 576] : [768, 768];
  let last = "";
  for (const model of (Deno.env.get("TOGETHER_IMAGE_MODELS") ?? "black-forest-labs/FLUX.1-schnell-Free,black-forest-labs/FLUX.1-schnell").split(",")) {
    const res = await fetch("https://api.together.xyz/v1/images/generations", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: model.trim(), prompt, width, height, steps: 4, n: 1, response_format: "b64_json" }),
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) { last = `${model} HTTP ${res.status}`; continue; }
    const out = (await res.json()) as { data?: { b64_json?: string }[] };
    if (out.data?.[0]?.b64_json) return { mime: "image/png", b64: out.data[0].b64_json, provider: "together" };
    last = `${model}: no picture`;
  }
  throw new Error(last);
}

async function viaPollinations(prompt: string, kind?: string, ms = 90_000): Promise<Img | null> {
  const [w, h] = kind === "background" ? [1024, 576] : [768, 768];
  const seed = Math.floor(Math.random() * 1_000_000);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&nologo=true&safe=true&private=true&model=flux&seed=${seed}`;
  const headers: Record<string, string> = {};
  const token = Deno.env.get("POLLINATIONS_TOKEN");
  if (token) headers.Authorization = `Bearer ${token}`;
  const until = Date.now() + ms;
  let res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  // without an account Pollinations draws one picture at a time, slowly: wait and ask again
  for (const wait of [4000, 10_000, 16_000]) {
    if (![402, 429, 502, 503].includes(res.status) || until - Date.now() < wait + 15_000) break;
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, wait));
    res = await fetch(url, { headers, signal: AbortSignal.timeout(until - Date.now()) });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) throw new Error("answered without a picture");
  return { mime: type, b64: b64(await res.arrayBuffer()), provider: "pollinations" };
}

/** Compares two secrets without leaking how much of them matched. */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ---------- builds that run on the server by themselves (jobs.ts) ----------
let jobsApi: ReturnType<typeof createJobs> | null = null;
function jobs() {
  return (jobsApi ??= createJobs({
    userMessage,
    chains: { normal: CODE_PROVIDERS, ultra: ULTRA_PROVIDERS, premium: PREMIUM_PROVIDERS },
    team: TEAM,
    makePlan,
    drawImage,
    resting,
    restAfter,
    serviceKey,
    json,
  }));
}
