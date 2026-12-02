// Supabase Edge Function "ai": the app builder's AI. One AI for everyone: a team of ten different free models
// that build every game together (see TEAM below and jobs.ts):
//   🧠 a planner, 🎨 an artist, 👷 four builders in parallel, ⚖️ a judge, 🔍 two reviewers and 🔧 a fixer.
// Actions:
//   "job-start"  – a user asks for a game, app or site, or a change. The whole build runs on the server by itself
//                  (jobs.ts) and is saved into the user's project, so the app can be closed meanwhile.
//   "job-poke"   – the app wakes a build that went quiet; "job-cancel" – the stop button.
//   "job-watch"  – the watchdog (pg_cron, see supabase/jobs.sql) wakes builds whose step was stopped.
// Limits (supabase/messages.sql): a few messages a day per user and at most 10% of the day's AI each; after that,
// message packs the user asks to buy and the owner approves.
// Keys live in the function's secrets (never in the browser): GROQ_API_KEY, CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN,
// JOB_SECRET (the server's calls to itself); optional POLLINATIONS_TOKEN, TOGETHER_API_KEY, GEMINI_API_KEY (pictures).
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { createJobs, imagePrompt, type CodeProvider, type Team } from "./jobs.ts";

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
type Emit = (text: string) => void;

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

  // Daily counts, kept in the database (see supabase/ai.sql).
  const take = async (kind: string, limit: number) => {
    const { data, error } = await supabase.rpc("take_quota", { p_kind: kind, p_limit: limit });
    if (error) throw new Error("quota: " + error.message);
    return data as number | null;
  };

  try {
    if (body.action === "job-start") return await jobs().start(userData.user.id, body, take);
    if (body.action === "job-poke") return await jobs().poke(userData.user.id, String(body.job ?? ""));
    if (body.action === "job-cancel") return await jobs().cancel(userData.user.id, String(body.job ?? ""));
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
  if (body.action === "list-models") {
    const out: Record<string, unknown> = {};
    try {
      const res = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${Deno.env.get("GROQ_API_KEY")}` } });
      out.groq = ((await res.json()) as { data?: { id: string }[] }).data?.map((m) => m.id);
    } catch (err) { out.groq = (err as Error).message; }
    try { out.pollinations = await (await fetch("https://text.pollinations.ai/models")).json(); } catch (err) { out.pollinations = (err as Error).message; }
    return json(200, out);
  }
  if (body.action === "team") {
    // a tiny request to every model of the team, to see who answers right now
    const out: Record<string, string> = {};
    const roles: [string, CodeProvider[]][] = [
      ...TEAM.builders.map((m) => [`builder ${m.label}`, m.providers] as [string, CodeProvider[]]),
      ["editor", TEAM.editor], ["judge", TEAM.judge],
      ...TEAM.reviewers.map((m) => [`reviewer ${m.label}`, m.providers] as [string, CodeProvider[]]),
      ["fixer", TEAM.fixer],
    ];
    await Promise.all(roles.flatMap(([role, chain]) => chain.map(async (p) => {
      const t = Date.now();
      let text = "";
      try {
        await p.run("Answer in Hebrew in one short sentence: what is 2+2?", (x) => { text += x; }, AbortSignal.timeout(90_000), { system: "You are a helpful assistant.", maxTokens: 2000 });
        out[`${role} | ${p.name}`] = `ok ${Date.now() - t}ms ${text.replace(/\s+/g, " ").slice(0, 50)}`;
      } catch (err) {
        out[`${role} | ${p.name}`] = `failed ${Date.now() - t}ms ${(err as Error).message.slice(0, 120)}`;
      }
    })));
    return json(200, out);
  }
  if (body.action === "run") {
    // one team member on a real build request: how long until it writes, and how much
    const all = [...TEAM.builders.flatMap((m) => m.providers), ...TEAM.editor, ...TEAM.fixer];
    const p = all.find((x) => x.name === body.provider);
    if (!p) return json(400, { error: "no such provider", names: [...new Set(all.map((x) => x.name))] });
    const t = Date.now();
    let first = 0, text = "", stop = "", error = "";
    try {
      stop = await p.run(userMessage({ prompt: body.prompt, plan: body.plan, planImages: body.planImages }), (x) => { if (!first) first = Date.now() - t; text += x; }, AbortSignal.timeout(Number(body.ms ?? 120_000)));
    } catch (err) { error = (err as Error).message.slice(0, 300); }
    return json(200, { first, total: Date.now() - t, chars: text.length, lines: text.split("\n").length, stop, error, tail: text.slice(-80) });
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
        const text = type.startsWith("image/") ? `<image ${type}>` : (await res.text()).slice(0, 600);
        const limits = [...res.headers].filter(([k]) => k.startsWith("x-ratelimit")).map(([k, v]) => `${k.replace("x-ratelimit-", "")}=${v}`).join(" ");
        out[c.url] = `${res.status} ${Date.now() - t}ms ${limits} ${text}`;
      } catch (err) {
        out[c.url] = `error ${(err as Error).message.slice(0, 120)}`;
      }
    }
    return json(200, out);
  }
  return json(400, { error: "unknown admin action" });
}

// ---------- the builder's request ----------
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
    parts.push(`You are one of the programmers building this from the lead designer's plan. Follow the plan closely and make it the best, most polished version you can.\n<plan>\n${body.plan.slice(0, 6000)}\n</plan>`);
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

// ---------- the team: ten different free models working together ----------
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const cloudflareUrl = () => `https://api.cloudflare.com/client/v4/accounts/${Deno.env.get("CLOUDFLARE_ACCOUNT_ID")}/ai/v1/chat/completions`;

/** One model on Groq (fast, free per-minute and per-day allowance). */
function groq(model: string, extra: Record<string, unknown> = {}, maxTokens = 16000): CodeProvider {
  return {
    name: "groq:" + model.split("/").pop(),
    ready: () => !!Deno.env.get("GROQ_API_KEY"),
    run: (msg, emit, signal, o = {}) => openAIStream(GROQ_URL, { Authorization: `Bearer ${Deno.env.get("GROQ_API_KEY")}`, "Content-Type": "application/json" },
      { model, max_tokens: Math.min(o.maxTokens ?? maxTokens, maxTokens), ...extra }, msg, emit, signal, o.system),
  };
}
/** One open-source model on Cloudflare Workers AI (free daily allowance). */
function cloudflare(model: string, extra: Record<string, unknown> = {}, maxTokens = 16000): CodeProvider {
  return {
    name: "cf:" + model.split("/").pop(),
    ready: () => !!(Deno.env.get("CLOUDFLARE_ACCOUNT_ID") && Deno.env.get("CLOUDFLARE_API_TOKEN")),
    run: (msg, emit, signal, o = {}) => openAIStream(cloudflareUrl(), { Authorization: `Bearer ${Deno.env.get("CLOUDFLARE_API_TOKEN")}`, "Content-Type": "application/json" },
      { model, max_tokens: Math.min(o.maxTokens ?? maxTokens, maxTokens), ...extra }, msg, emit, signal, o.system),
  };
}
/** GPT Luna on Pollinations (free, no account: one answer every 45 seconds; POLLINATIONS_TOKEN lifts that). */
const pollinations: CodeProvider = {
  name: "pollinations",
  ready: () => true,
  run: (msg, emit, signal, o = {}) => {
    const token = Deno.env.get("POLLINATIONS_TOKEN");
    return openAIStream("https://text.pollinations.ai/openai", { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      { model: "openai", private: true, max_tokens: o.maxTokens ?? 16000 }, msg, emit, signal, o.system);
  },
};

// GLM thinks for a long time before it writes; without that it writes right away
const GLM_NO_THINKING = { chat_template_kwargs: { enable_thinking: false } };

// Every role has backups, so one busy service never stops the team. The planner (gpt-oss 120B, PLANNERS above)
// and the artist (FLUX, drawImage below) complete the ten.
const TEAM: Team = {
  builders: [
    { label: "Qwen 3.8", providers: [groq("qwen/qwen3.8-27b", { reasoning_effort: "low" }), cloudflare("@cf/qwen/qwen3.8-27b", { reasoning_effort: "low" }, 24000)] },
    // (with deep thinking it can spend all its tokens thinking and never write)
    { label: "gpt-oss 20B", providers: [groq("openai/gpt-oss-20b", { reasoning_effort: "low" }), cloudflare("@cf/openai/gpt-oss-20b", { reasoning_effort: "low" }, 24000)] },
    { label: "GPT Luna", providers: [pollinations, cloudflare("@cf/openai/gpt-oss-120b", { reasoning_effort: "medium" }, 24000)] },
    // Cloudflare's models write slowly: this one often runs out of time, and the team goes on without it
    { label: "Qwen Coder", providers: [cloudflare("@cf/qwen/qwen2.5-coder-32b-instruct", {}, 12000), cloudflare("@cf/meta/llama-4-scout-17b-16e-instruct", {}, 12000)] },
  ],
  // changes to an existing project: one strong writer (the others are its backups)
  editor: [groq("qwen/qwen3.8-27b", { reasoning_effort: "low" }), groq("openai/gpt-oss-120b", { reasoning_effort: "high" }), cloudflare("@cf/zai-org/glm-4.7-flash", GLM_NO_THINKING, 24000), cloudflare("@cf/qwen/qwen3.8-27b", { reasoning_effort: "low" }, 24000), pollinations],
  judge: [cloudflare("@cf/meta/llama-4-scout-17b-16e-instruct", {}, 800), groq("openai/gpt-oss-120b", { reasoning_effort: "low" }, 3000)],
  reviewers: [
    { label: "Mistral Small", providers: [cloudflare("@cf/mistralai/mistral-small-3.1-24b-instruct", {}, 1500), groq("openai/gpt-oss-20b", { reasoning_effort: "low" }, 4000)] },
    { label: "Llama 3.3", providers: [cloudflare("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {}, 1500), groq("openai/gpt-oss-120b", { reasoning_effort: "low" }, 4000)] },
  ],
  // small changes, so a slower model is fine here
  fixer: [cloudflare("@cf/zai-org/glm-4.7-flash", GLM_NO_THINKING, 8000), groq("openai/gpt-oss-20b", { reasoning_effort: "medium" }), groq("openai/gpt-oss-120b", { reasoning_effort: "low" })],
};

// ----- the planner: designs the game, and the pictures it needs -----
const PLAN_SYSTEM = `You are the lead game designer of a team that builds single-file HTML games and apps for Hebrew-speaking kids and teens. Four programmers will each build the project from your plan, so make it clear and concrete.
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
      return { message: (text.match(/<message>([\s\S]*?)<\/message>/) || [])[1]?.trim() ?? "", assets, plan, provider: p.name, used: PLAN_SYSTEM.length + prompt.length + text.length };
    } catch (err) {
      const why = (err as Error).message.slice(0, 200);
      errors.push(`${p.name}: ${why.match(/HTTP \d+/)?.[0] ?? why.slice(0, 40)}`);
      restAfter(`plan:${p.name}`, why);
    }
  }
  throw new Error("המתכנן לא זמין כרגע (" + errors.join(" | ") + ")");
}

/** The service key: lets the server (and only the server) change credits. */
function serviceKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}") as Record<string, string>;
    const k = keys.default ?? Object.values(keys)[0];
    if (k) return k;
  } catch { /* not set */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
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

/** Streams a chat completion from any OpenAI-compatible endpoint. */
async function openAIStream(url: string, headers: Record<string, string>, extra: Record<string, unknown>, msg: string, emit: Emit, signal: AbortSignal, system?: string): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...extra, stream: true, messages: [{ role: "system", content: system ?? SYSTEM }, { role: "user", content: msg }] }),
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

// ---------- the artist: Cloudflare FLUX, then Together, Gemini, Pollinations (AI Horde is in jobs.ts) ----------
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

// pictures from Gemini need its model list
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
  return (jobsApi ??= createJobs({ userMessage, team: TEAM, makePlan, drawImage, resting, restAfter, serviceKey, json, systemChars: SYSTEM.length }));
}
