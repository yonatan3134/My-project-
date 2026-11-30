// Builds that run on the server by themselves, so the app can be closed meanwhile.
// A build is a row in ai_jobs (see supabase/jobs.sql). The server works on it in short steps, each well
// inside the ~150 seconds one server request may run, saves its progress every few seconds, and starts
// the next step by calling itself. If a step is stopped halfway, a watchdog (pg_cron, every 30 seconds)
// or the app wakes the build and it carries on from what was saved.
// The AI's code is never run here (it could reach the server's keys): it is checked only by reading it.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.119.0";
import * as acorn from "npm:acorn@8.15.0";
import * as walk from "npm:acorn-walk@8.3.4";
import jpeg from "npm:jpeg-js@0.4.4";

type Emit = (text: string) => void;
export type CodeProvider = { name: string; ready: () => boolean; run: (msg: string, emit: Emit, signal: AbortSignal) => Promise<string> };
export type Img = { mime: string; b64: string; provider: string };
type ImageReq = { id: string; kind: "sprite" | "background"; description: string; style?: string };
type Plan = { message: string; assets: { style?: string; images?: unknown[] }; plan: string; provider: string };

export type JobDeps = {
  userMessage: (body: Record<string, unknown>) => string;
  chains: { normal: CodeProvider[]; ultra: CodeProvider[]; premium: CodeProvider[] };
  team: { label: string; providers: CodeProvider[] }[];
  makePlan: (prompt: string, deadline: number) => Promise<Plan>;
  drawImage: (r: ImageReq, deadline: number) => Promise<Img>;
  resting: (name: string) => boolean;
  restAfter: (name: string, why: string) => void;
  serviceKey: () => string;
  json: (status: number, body: unknown) => Response;
};

type Picture = { status: "waiting" | "drawing" | "done" | "failed"; kind: "sprite" | "background"; description: string; url?: string; provider?: string; error?: string; horde?: string; since?: number };
type Asset = { url: string; kind: string; description: string };
type Job = {
  id: string; user_id: string; project_id: string; level: string; mode: string; fix: boolean; prompt: string; code: string;
  assets: Record<string, Asset>; premium_job: string | null; status: string; stage: string; message: string; plan: string; style: string;
  images: Record<string, Picture>; pictures_set: boolean; html: string; provider: string; fixes: number; checks: Finding[]; note: string;
  cut: boolean; reply_saved: boolean; error: string; step_errors: number; leases: Record<string, { lease: string; at: number }>; first_done_at: string | null;
  created_at: string; updated_at: string;
};
type Part = { job_id: string; part: number; label: string; status: string; text: string; lines: number; provider: string; tries: number; score: number | null; error: string };
export type Finding = { level: "error" | "warn"; text: string };

const STEP_MS = 110_000; // how long one step works (a server request may run ~150 s)
const STALE_S = 60; // a step that hasn't said "still working" for this long has stopped
const TEAM_GRACE_MS = 40_000; // once one builder finishes, the others get this much longer
const MAX_TRIES = 4; // a writer's first try plus continuations
const MAX_FIXES = 2;
const JOB_MAX_MS = 25 * 60_000;
const PICTURES_MAX_MS = 12 * 60_000;
const HORDE_MAX_MS = 4 * 60_000;

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
/** Keeps working after the answer was sent. */
function later(p: Promise<unknown>) {
  const safe = p.catch((err) => console.error("background:", err));
  try { EdgeRuntime?.waitUntil(safe); } catch { /* not on Supabase: the promise just runs */ }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const lineCount = (s: string) => (s ? s.split("\n").length : 0);

// ---------- the answer format (the same as in the app, ai.js) ----------
export function parseAnswer(text: string) {
  const message = (text.match(/<message>([\s\S]*?)(<\/message>|$)/) || [])[1]?.trim() || "";
  let plan: { style?: string; images?: unknown[] } | null = null;
  if (/<\/assets>/.test(text)) {
    try { plan = JSON.parse((text.match(/<assets>([\s\S]*?)<\/assets>/) || [])[1] ?? "{}"); } catch { plan = { style: "", images: [] }; }
  }
  const fence = text.match(/```html\s*\n([\s\S]*?)(```|$)/i);
  const html = fence ? fence[1] : "";
  const complete = !!fence && (/```\s*$/.test(text.trim()) || /<\/html>\s*$/i.test(html.trim()));
  return { message, plan, html, complete };
}

/**
 * The start of a continuation, cleaned: models sometimes open a new code block there, or repeat the
 * last lines they already wrote. Both would break the file.
 */
export function joinContinuation(prev: string, next: string): string {
  let n = /```html\s*\n/i.test(prev) ? next.replace(/^\s*```[a-z]*[ \t]*\n/i, "") : next;
  const tail = prev.slice(-300);
  for (let k = Math.min(tail.length, n.length); k >= 12; k--) {
    if (tail.endsWith(n.slice(0, k))) { n = n.slice(k); break; }
  }
  return n;
}

/** Applies "<<<<<<< SEARCH / ======= / >>>>>>> REPLACE" blocks; null when one of them doesn't fit the code. */
export function applyPatches(code: string, text: string): string | null {
  const re = /<<<<<<< ?SEARCH\r?\n([\s\S]*?)\r?\n?=======\r?\n([\s\S]*?)\r?\n?>>>>>>> ?REPLACE/g;
  let out = code.replace(/\r\n/g, "\n");
  let count = 0;
  for (const m of text.replace(/\r\n/g, "\n").matchAll(re)) {
    const [, search, replace] = m;
    if (!search.trim()) return null;
    const at = out.indexOf(search);
    if (at >= 0) { out = out.slice(0, at) + replace + out.slice(at + search.length); count++; continue; }
    // the same lines with different indentation or trailing spaces
    const lines = out.split("\n");
    const want = search.split("\n").map((l) => l.trim());
    let found = -1;
    for (let i = 0; i + want.length <= lines.length && found < 0; i++) {
      if (want.every((w, k) => lines[i + k].trim() === w)) found = i;
    }
    if (found < 0) return null;
    lines.splice(found, want.length, ...replace.split("\n"));
    out = lines.join("\n");
    count++;
  }
  return count ? out : null;
}

const ASSET_TAG = /<script id="app-assets">[\s\S]*?<\/script>\s*/i;

/** The page with the pictures' addresses defined before its own code (the same tag the app writes). */
export function withAssets(html: string, assets: Record<string, Asset>) {
  const urls: Record<string, string> = {};
  const info: { id: string; kind: string; description: string }[] = [];
  for (const [id, a] of Object.entries(assets || {})) {
    urls[id] = a.url;
    info.push({ id, kind: a.kind, description: a.description });
  }
  const safe = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  const tag = `<script id="app-assets">window.ASSETS = ${safe(urls)};\nwindow.ASSET_INFO = ${safe(info)};\n` +
    `window.IMG = {}; for (var k in window.ASSETS) { window.IMG[k] = new Image(); window.IMG[k].src = window.ASSETS[k]; }\n` +
    `window.imgReady = function (im) { return !!(im && im.complete && im.naturalWidth > 0); };</script>\n`;
  const clean = html.replace(ASSET_TAG, "");
  const head = clean.match(/<head[^>]*>/i);
  if (head) return clean.replace(head[0], head[0] + "\n" + tag);
  return tag + clean;
}

export function splitAssets(html: string) {
  const assets: Record<string, Asset> = {};
  const m = (html || "").match(ASSET_TAG);
  if (m) {
    try {
      const urls = JSON.parse(m[0].match(/window\.ASSETS = (.*?);\n/)![1]);
      const info = JSON.parse(m[0].match(/window\.ASSET_INFO = (.*?);(?:\n|<\/script>)/)![1]) as { id: string; kind: string; description: string }[];
      for (const i of info) if (urls[i.id]) assets[i.id] = { url: urls[i.id], kind: i.kind, description: i.description };
    } catch { /* an edited tag: keep the code, drop the list */ }
  }
  return { code: (html || "").replace(ASSET_TAG, ""), assets };
}

function cleanAssets(v: unknown): Record<string, Asset> {
  const out: Record<string, Asset> = {};
  if (!v || typeof v !== "object") return out;
  for (const [id, a] of Object.entries(v as Record<string, Partial<Asset>>).slice(0, 20)) {
    if (!/^[\w-]{1,40}$/.test(id) || !a || typeof a.url !== "string" || !/^https:\/\//.test(a.url)) continue;
    out[id] = { url: a.url.slice(0, 500), kind: a.kind === "background" ? "background" : "sprite", description: String(a.description ?? "").slice(0, 800) };
  }
  return out;
}

function pictureList(assets: { images?: unknown[] } | null | undefined): Record<string, Picture> {
  const out: Record<string, Picture> = {};
  for (const raw of (assets?.images ?? []).slice(0, 6)) {
    const img = raw as { id?: unknown; kind?: unknown; description?: unknown };
    if (!img || typeof img.id !== "string" || !/^[\w-]{1,40}$/.test(img.id) || !img.description) continue;
    out[img.id] = { status: "waiting", kind: img.kind === "background" ? "background" : "sprite", description: String(img.description).slice(0, 800) };
  }
  return out;
}

// ---------- checking the code by reading it (it is never run on the server) ----------
const PAGE_GLOBALS = new Set([
  ...Object.getOwnPropertyNames(globalThis),
  ..."window self top parent frames document navigator location history screen performance console alert confirm prompt print open close focus blur stop scroll scrollTo scrollBy requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback getComputedStyle matchMedia getSelection postMessage addEventListener removeEventListener dispatchEvent Image Audio Option AudioContext webkitAudioContext OfflineAudioContext OscillatorNode GainNode AudioBuffer OffscreenCanvas Path2D ImageData DOMParser XMLSerializer IntersectionObserver ResizeObserver MutationObserver FontFace Notification speechSynthesis SpeechSynthesisUtterance localStorage sessionStorage indexedDB innerWidth innerHeight outerWidth outerHeight devicePixelRatio scrollX scrollY pageXOffset pageYOffset HTMLElement HTMLCanvasElement HTMLImageElement Element Node Event CustomEvent KeyboardEvent MouseEvent PointerEvent TouchEvent imgReady IMG ASSETS ASSET_INFO createImageBitmap Vibration vibrate"
    .split(" "),
]);

type Script = { code: string; line: number; kind: "script" | "module" | "importmap" };

function scriptsOf(html: string): { scripts: Script[]; external: string[] } {
  const scripts: Script[] = [];
  const external: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const m of html.matchAll(re)) {
    const attrs = m[1];
    const src = attrs.match(/\bsrc\s*=\s*["']?([^"'\s>]+)/i);
    if (src) { external.push(src[1]); continue; }
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1]?.toLowerCase() ?? "";
    const kind = type === "module" ? "module" : type === "importmap" ? "importmap" : !type || /javascript|ecmascript/.test(type) ? "script" : null;
    if (!kind) continue; // shaders, templates and the like
    const start = (m.index ?? 0) + m[0].indexOf(">") + 1;
    scripts.push({ code: m[2], line: html.slice(0, start).split("\n").length, kind });
  }
  return { scripts, external };
}

// deno-lint-ignore no-explicit-any
type AnyNode = any;

function patternNames(p: AnyNode, out: Set<string>) {
  if (!p) return;
  if (p.type === "Identifier") out.add(p.name);
  else if (p.type === "ObjectPattern") p.properties.forEach((q: AnyNode) => patternNames(q.type === "RestElement" ? q.argument : q.value, out));
  else if (p.type === "ArrayPattern") p.elements.forEach((q: AnyNode) => patternNames(q, out));
  else if (p.type === "AssignmentPattern") patternNames(p.left, out);
  else if (p.type === "RestElement") patternNames(p.argument, out);
}

/** Problems that would stop the page: syntax errors, functions that don't exist, a library that isn't loaded, unused pictures. */
export function staticCheck(html: string, pictureIds: string[]): Finding[] {
  const found: Finding[] = [];
  if (!html.trim()) return [{ level: "error", text: "The page is empty." }];
  const { scripts, external } = scriptsOf(html);
  const declared = new Set<string>();
  const guarded = new Set<string>();
  const calls: { name: string; line: number }[] = [];
  let importmap: Record<string, string> = {};
  const imports: { from: string; line: number }[] = [];

  for (const s of scripts.filter((x) => x.kind === "importmap")) {
    try { importmap = { ...importmap, ...(JSON.parse(s.code).imports ?? {}) }; }
    catch (err) { found.push({ level: "error", text: `The <script type="importmap"> on line ${s.line} is not valid JSON (${(err as Error).message}).` }); }
  }
  for (const s of scripts.filter((x) => x.kind !== "importmap")) {
    let ast: AnyNode;
    try {
      ast = acorn.parse(s.code, { ecmaVersion: "latest", sourceType: s.kind === "module" ? "module" : "script", locations: true, allowHashBang: true });
    } catch (err) {
      const e = err as Error & { loc?: { line: number; column: number } };
      const line = e.loc ? s.line + e.loc.line - 1 : s.line;
      const text = e.loc ? (s.code.split("\n")[e.loc.line - 1] ?? "").trim().slice(0, 120) : "";
      found.push({ level: "error", text: `SyntaxError: ${e.message.replace(/\s*\(\d+:\d+\)$/, "")} on line ${line}${text ? `: ${text}` : ""}` });
      continue;
    }
    walk.full(ast, (node: AnyNode) => {
      switch (node.type) {
        case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
          if (node.id) declared.add(node.id.name);
          node.params.forEach((p: AnyNode) => patternNames(p, declared));
          break;
        case "ClassDeclaration": case "ClassExpression": if (node.id) declared.add(node.id.name); break;
        case "VariableDeclarator": patternNames(node.id, declared); break;
        case "CatchClause": patternNames(node.param, declared); break;
        case "ImportSpecifier": case "ImportDefaultSpecifier": case "ImportNamespaceSpecifier": declared.add(node.local.name); break;
        case "ImportDeclaration": imports.push({ from: String(node.source.value), line: s.line + node.loc.start.line - 1 }); break;
        case "ImportExpression": if (node.source.type === "Literal") imports.push({ from: String(node.source.value), line: s.line + node.loc.start.line - 1 }); break;
        case "AssignmentExpression":
          if (node.left.type === "Identifier") declared.add(node.left.name);
          else if (node.left.type === "MemberExpression" && !node.left.computed && node.left.object.type === "Identifier" && ["window", "self", "globalThis"].includes(node.left.object.name)) declared.add(node.left.property.name);
          break;
        case "UnaryExpression": if (node.operator === "typeof" && node.argument.type === "Identifier") guarded.add(node.argument.name); break;
        case "CallExpression": if (node.callee.type === "Identifier") calls.push({ name: node.callee.name, line: s.line + node.loc.start.line - 1 }); break;
      }
    });
  }
  // elements with an id are page globals too
  for (const m of html.matchAll(/\bid\s*=\s*["']([\w$-]+)["']/g)) declared.add(m[1]);

  // a function that is called but exists nowhere (only when no outside script could define it)
  if (!external.some((src) => !/three/i.test(src))) {
    const missing = new Map<string, number>();
    for (const c of calls) {
      if (declared.has(c.name) || guarded.has(c.name) || PAGE_GLOBALS.has(c.name) || missing.has(c.name)) continue;
      missing.set(c.name, c.line);
    }
    for (const [name, line] of [...missing].slice(0, 4)) found.push({ level: "error", text: `ReferenceError: ${name}() is called on line ${line} but is never defined.` });
  }

  // bare module names need the importmap
  for (const imp of imports) {
    if (/^(\.|\/|https?:)/.test(imp.from)) continue;
    const mapped = importmap[imp.from] || Object.keys(importmap).some((k) => k.endsWith("/") && imp.from.startsWith(k));
    if (!mapped) found.push({ level: "error", text: `The module on line ${imp.line} imports "${imp.from}", but no <script type="importmap"> maps it (it will not load).` });
  }
  const usesThree = /\bTHREE\s*\./.test(html);
  const loadsThree = imports.some((i) => /three/i.test(i.from)) || external.some((src) => /three/i.test(src));
  if (usesThree && !loadsThree) found.push({ level: "error", text: "The code uses THREE but never loads Three.js." });

  // getElementById('x') when nothing ever has id "x"
  const missingIds = new Set<string>();
  for (const m of html.matchAll(/getElementById\(\s*['"]([\w$-]+)['"]\s*\)|querySelector\(\s*['"]#([\w$-]+)['"]\s*\)/g)) {
    const id = m[1] ?? m[2];
    if (missingIds.has(id)) continue;
    const esc = id.replace(/[$-]/g, "\\$&");
    const made = new RegExp(`\\bid\\s*=\\s*\\\\?["'\`]?${esc}\\b|\\.id\\s*=\\s*["'\`]${esc}["'\`]|setAttribute\\(\\s*["']id["']\\s*,\\s*["'\`]${esc}["'\`]`).test(html);
    if (!made) missingIds.add(id);
  }
  for (const id of [...missingIds].slice(0, 3)) found.push({ level: "warn", text: `document.getElementById('${id}') finds nothing: no element ever has id="${id}", so using it throws a TypeError.` });

  // pictures that were drawn but are never used
  const code = scripts.map((s) => s.code).join("\n");
  if (pictureIds.length && !/\b(IMG|ASSETS)\b/.test(code) && !/ASSETS/.test(html.replace(ASSET_TAG, ""))) {
    found.push({ level: "warn", text: `The game never uses its pictures (${pictureIds.join(", ")}): in 2D draw them with if (imgReady(IMG.id)) ctx.drawImage(IMG.id, x, y, w, h); in 3D use ASSETS.id as textures or THREE.Sprite.` });
  }
  if (!/<\/html>\s*$/i.test(html.trim())) found.push({ level: "warn", text: "The file seems cut off: it does not end with </html>." });
  return found;
}

const badness = (f: Finding[]) => f.reduce((n, x) => n + (x.level === "error" ? 3 : 1), 0);

// ---------- pictures: decoding, background removal, encoding (no outside image library) ----------
type RGBA = { w: number; h: number; px: Uint8ClampedArray };
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const toB64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

async function zlib(bytes: Uint8Array, mode: "inflate" | "deflate"): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(mode === "inflate" ? new DecompressionStream("deflate") : new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(bytes: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export async function decodePng(bytes: Uint8Array): Promise<RGBA> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0) !== 0x89504e47) throw new Error("not a PNG");
  let w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  for (let o = 8; o < bytes.length;) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...bytes.subarray(o + 4, o + 8));
    const data = bytes.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") { w = dv.getUint32(o + 8); h = dv.getUint32(o + 12); depth = data[8]; color = data[9]; interlace = data[12]; }
    else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    o += 12 + len;
  }
  if (depth !== 8 || interlace) throw new Error(`PNG kind not supported (depth ${depth}, interlace ${interlace})`);
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
  if (!channels) throw new Error("PNG color type not supported");
  const all = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let at = 0;
  for (const d of idat) { all.set(d, at); at += d.length; }
  const raw = await zlib(all, "inflate");
  const stride = w * channels;
  const img = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = img.subarray(y * stride, (y + 1) * stride);
    const prev = y ? img.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[i] = v & 0xff;
    }
  }
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, j = 0; i < w * h; i++, j += channels) {
    if (color === 6) { px[i * 4] = img[j]; px[i * 4 + 1] = img[j + 1]; px[i * 4 + 2] = img[j + 2]; px[i * 4 + 3] = img[j + 3]; }
    else if (color === 2) { px[i * 4] = img[j]; px[i * 4 + 1] = img[j + 1]; px[i * 4 + 2] = img[j + 2]; px[i * 4 + 3] = 255; }
    else if (color === 0 || color === 4) { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = img[j]; px[i * 4 + 3] = color === 4 ? img[j + 1] : 255; }
    else { const k = img[j]; px[i * 4] = palette![k * 3]; px[i * 4 + 1] = palette![k * 3 + 1]; px[i * 4 + 2] = palette![k * 3 + 2]; px[i * 4 + 3] = trns && k < trns.length ? trns[k] : 255; }
  }
  return { w, h, px };
}

export async function encodePng(img: RGBA): Promise<Uint8Array> {
  const { w, h, px } = img;
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    // "sub" filter: neighbouring pixels are similar, so this packs much smaller
    const o = y * (w * 4 + 1);
    raw[o] = 1;
    for (let i = 0; i < w * 4; i++) raw[o + 1 + i] = (px[y * w * 4 + i] - (i >= 4 ? px[y * w * 4 + i - 4] : 0)) & 0xff;
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr[8] = 8; ihdr[9] = 6;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", await zlib(raw, "deflate")), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function decodeAny(out: Img): Promise<RGBA | null> {
  const bytes = fromB64(out.b64);
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return await decodePng(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const d = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
    return { w: d.width, h: d.height, px: new Uint8ClampedArray(d.data.buffer, d.data.byteOffset, d.data.byteLength) };
  }
  return null; // webp and others: kept as they are
}

/** Smaller copy (each new pixel is the average of the pixels it covers); cropBottom cuts a strip off the bottom. */
export function shrink(img: RGBA, max: number, cropBottom = 0): RGBA {
  const srcH = Math.round(img.h * (1 - cropBottom));
  const k = Math.min(1, max / Math.max(img.w, srcH));
  const w = Math.max(1, Math.round(img.w * k)), h = Math.max(1, Math.round(srcH * k));
  if (k === 1 && srcH === img.h) return img;
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y / k), y1 = Math.max(y0 + 1, Math.min(srcH, Math.floor((y + 1) / k)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x / k), x1 = Math.max(x0 + 1, Math.min(img.w, Math.floor((x + 1) / k)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
        const i = (yy * img.w + xx) * 4;
        r += img.px[i]; g += img.px[i + 1]; b += img.px[i + 2]; a += img.px[i + 3]; n++;
      }
      const o = (y * w + x) * 4;
      px[o] = r / n; px[o + 1] = g / n; px[o + 2] = b / n; px[o + 3] = a / n;
    }
  }
  return { w, h, px };
}

/**
 * Removes a sprite's flat background (the same steps as in the app): the border's color (magenta was asked for)
 * is flood-filled in from the edges, the edge gets soft alpha without the background's tint, then it is cropped.
 */
export function cutOut(src: RGBA, provider: string, max = 384): RGBA {
  const img = shrink(src, max);
  const { w, h } = img;
  const px = new Uint8ClampedArray(img.px);
  const border: number[] = [];
  for (let x = 0; x < w; x++) border.push(x, x + (h - 1) * w);
  for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
  const med = (ch: number) => { const v = border.map((i) => px[i * 4 + ch]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const bg = [med(0), med(1), med(2)];
  if (provider === "pollinations") {
    for (let y = Math.floor(h * 0.92); y < h; y++) for (let x = Math.floor(w * 0.7); x < w; x++) {
      const i = (y * w + x) * 4; px[i] = bg[0]; px[i + 1] = bg[1]; px[i + 2] = bg[2];
    }
  }
  const dist = (i: number) => Math.hypot(px[i * 4] - bg[0], px[i * 4 + 1] - bg[1], px[i * 4 + 2] - bg[2]);
  const HARD = 70, SOFT = 150;
  const seen = new Uint8Array(w * h);
  const queue: number[] = [];
  for (const i of border) if (!seen[i] && dist(i) < HARD) { seen[i] = 1; queue.push(i); }
  while (queue.length) {
    const i = queue.pop()!;
    px[i * 4 + 3] = 0;
    const x = i % w, y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
      if (j >= 0 && !seen[j]) {
        seen[j] = 1;
        if (dist(j) < HARD) queue.push(j);
        else seen[j] = 2;
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (seen[i] !== 2) continue;
    const d = dist(i);
    if (d < SOFT) px[i * 4 + 3] = Math.round(255 * Math.max(0.15, (d - HARD) / (SOFT - HARD)));
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const spill = Math.min(r, b) - g;
    if (spill > 0) { px[i * 4] = r - spill * 0.7; px[i * 4 + 2] = b - spill * 0.7; }
  }
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (px[(y * w + x) * 4 + 3] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return img; // nothing left: keep the picture as it was
  const pad = 4;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) out.set(px.subarray(((y + y0) * w + x0) * 4, ((y + y0) * w + x1 + 1) * 4), y * cw * 4);
  return { w: cw, h: ch, px: out };
}

/** The picture as it will be stored: sprites as a cut-out PNG, backgrounds as JPEG. */
export async function preparePicture(out: Img, kind: string): Promise<{ bytes: Uint8Array; mime: string; ext: string }> {
  const raw = fromB64(out.b64);
  const img = await decodeAny(out).catch((err) => { console.error("decode:", err); return null; });
  if (!img) return { bytes: raw, mime: out.mime.startsWith("image/") ? out.mime : "image/webp", ext: (out.mime.split("/")[1] || "webp").replace("jpeg", "jpg") };
  if (kind === "sprite") return { bytes: await encodePng(cutOut(img, out.provider)), mime: "image/png", ext: "png" };
  // backgrounds: Pollinations stamps its name at the bottom, so a strip is cut off there
  const small = shrink(img, 1280, out.provider === "pollinations" ? 0.07 : 0);
  if (small === img && out.mime === "image/jpeg") return { bytes: raw, mime: "image/jpeg", ext: "jpg" };
  const enc = jpeg.encode({ data: small.px, width: small.w, height: small.h }, 85);
  return { bytes: new Uint8Array(enc.data), mime: "image/jpeg", ext: "jpg" };
}

/** The picture request, the same one the app sends. */
export function imagePrompt(desc: string, kind: string, style: string) {
  style = style || "bright, friendly cartoon game art";
  return kind === "background"
    ? `${desc}. Art style: ${style}. A wide video game background scene with no characters, no text, no letters, no logos.`
    : `${desc}. Art style: ${style}. A single game sprite, centered, the whole object visible with some empty space around it, isolated on a flat solid pure magenta (#FF00FF) background. No ground shadow, no text, no letters, no logos.`;
}

// AI Horde: volunteers draw for free without an account. Slow, so a picture can take several steps.
const HORDE = "https://aihorde.net/api/v2";
const HORDE_HEADERS = { apikey: "0000000000", "Client-Agent": "app-builder:1.0:anonymous", "Content-Type": "application/json" };
async function hordeStart(prompt: string, kind: string): Promise<string> {
  const [width, height] = kind === "background" ? [768, 448] : [512, 512];
  const res = await fetch(`${HORDE}/generate/async`, {
    method: "POST", headers: HORDE_HEADERS, signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ prompt: prompt.slice(0, 1000), params: { width, height, steps: 20, n: 1 }, nsfw: false, censor_nsfw: true, r2: true }),
  });
  if (!res.ok) throw new Error(`AI Horde HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 120)}`);
  const { id } = await res.json() as { id?: string };
  if (!id) throw new Error("AI Horde did not start");
  return id;
}
async function hordeWait(id: string, until: number): Promise<Img | null> {
  while (Date.now() < until) {
    await sleep(5000);
    const check = await (await fetch(`${HORDE}/generate/check/${id}`, { headers: HORDE_HEADERS, signal: AbortSignal.timeout(15_000) })).json() as { done?: boolean; faulted?: boolean };
    if (check.faulted) throw new Error("AI Horde failed");
    if (!check.done) continue;
    const status = await (await fetch(`${HORDE}/generate/status/${id}`, { headers: HORDE_HEADERS, signal: AbortSignal.timeout(15_000) })).json() as { generations?: { img?: string; censored?: boolean }[] };
    const g = status.generations?.[0];
    if (!g?.img || g.censored) throw new Error("AI Horde returned no picture");
    if (!g.img.startsWith("http")) return { mime: "image/webp", b64: g.img, provider: "horde" };
    const res = await fetch(g.img, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`AI Horde picture HTTP ${res.status}`);
    return { mime: res.headers.get("content-type") || "image/webp", b64: toB64(new Uint8Array(await res.arrayBuffer())), provider: "horde" };
  }
  return null;
}

const failedNote = (n: number, first: string) =>
  `⚠️ ${n > 1 ? n + " ציורים לא הצליחו" : "ציור אחד לא הצליח"}, אז המשחק משתמש בציור פשוט במקומם. אפשר לבקש "תצייר מחדש את ה${first}".`;

// ---------- the builds ----------
export function createJobs(deps: JobDeps) {
  let client: SupabaseClient | null = null;
  const db = () => (client ??= createClient(Deno.env.get("SUPABASE_URL")!, deps.serviceKey(), { auth: { persistSession: false } }));
  const selfUrl = () => Deno.env.get("JOB_SELF_URL") ?? `${Deno.env.get("SUPABASE_URL")}/functions/v1/ai`;
  const active = new Set<string>();

  /** Calls this same function (a new server request, with its own time) for one step. */
  async function call(body: Record<string, unknown>) {
    const key = Deno.env.get("JOB_SECRET");
    if (!key) throw new Error("JOB_SECRET is not set");
    const res = await fetch(selfUrl(), { method: "POST", headers: { "Content-Type": "application/json", "x-job-key": key }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    await res.body?.cancel();
    return res.status;
  }

  // If this server copy is about to be shut down, ask for the builds it was working on to carry on elsewhere.
  try {
    addEventListener("beforeunload", () => { for (const id of active) call({ action: "job-tick", job: id }).catch(() => {}); });
  } catch { /* not available */ }

  async function getJob(id: string): Promise<Job | null> {
    const { data, error } = await db().from("ai_jobs").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error("job: " + error.message);
    return data as Job | null;
  }
  async function getParts(id: string): Promise<Part[]> {
    const { data, error } = await db().from("ai_job_parts").select("*").eq("job_id", id).order("part");
    if (error) throw new Error("parts: " + error.message);
    return (data ?? []) as Part[];
  }
  const update = async (id: string, values: Partial<Job>) => {
    const { error } = await db().from("ai_jobs").update({ ...values, updated_at: now() }).eq("id", id);
    if (error) throw new Error("update: " + error.message);
  };
  const setImage = (id: string, imgId: string, value: Picture) => db().rpc("job_set_image", { p_job: id, p_id: imgId, p_value: value });

  /** Says "still working" every 10 s while a step runs; onLost when the step no longer owns its task. */
  function heartbeat(id: string, task: string, lease: string, onBeat: (r: { ok: boolean; first_done_at?: string | null }) => void) {
    const t = setInterval(async () => {
      try {
        const { data } = await db().rpc("job_touch", { p_job: id, p_task: task, p_lease: lease });
        onBeat((data ?? { ok: false }) as { ok: boolean; first_done_at?: string | null });
      } catch (err) { console.error("touch:", err); }
    }, 10_000);
    return () => clearInterval(t);
  }

  // ----- the project in the cloud -----
  function reply(job: Job, images: Record<string, Picture>) {
    let r = job.fix ? "🔧 " + (job.message || "תיקנתי את השגיאה שהמשחק נתקל בה.") : job.message || "מוכן! ✨";
    if (job.note) r += "\n" + job.note;
    const failed = Object.entries(images).filter(([, i]) => i.status === "failed");
    if (failed.length) r += `\n${failedNote(failed.length, failed[0][0])}`;
    if (job.cut) r += "\n⚠️ הקוד ארוך מאוד ונחתך. אפשר לבקש \"תמשיך\" או גרסה פשוטה יותר.";
    if (Object.values(images).some((i) => i.status === "waiting" || i.status === "drawing")) r += "\n🎨 עוד ציורים בדרך. הם יופיעו במשחק לבד כשיהיו מוכנים.";
    if (job.fixes && !job.checks.some((f) => f.level === "error")) r += "\n🔍 בדקתי את הקוד ותיקנתי בעיות שמצאתי.";
    return r;
  }
  const donePictures = (images: Record<string, Picture>) => {
    const out: Record<string, Asset> = {};
    for (const [id, i] of Object.entries(images)) if (i.status === "done" && i.url) out[id] = { url: i.url, kind: i.kind, description: i.description };
    return out;
  };

  /**
   * Writes the build into the user's project. With the job's code (code: true) or, when only pictures
   * arrived, into the code the project has now (it may have been fixed meanwhile). Pictures the project
   * already has are kept, so builds of the same project never drop each other's pictures.
   */
  async function saveProject(job: Job, opts: { code: boolean; message?: string; pictures?: boolean }) {
    const sb = db();
    const { data: row, error } = await sb.from("projects").select("name, html, messages").eq("owner", job.user_id).eq("id", job.project_id).maybeSingle();
    if (error) throw new Error("project: " + error.message);
    const current = splitAssets(row?.html ?? "");
    const assets = { ...current.assets, ...(opts.code ? job.assets : {}), ...donePictures(job.images) };
    const code = opts.code ? job.html : current.code;
    if (!code.trim() && !opts.message) return;
    const messages = Array.isArray(row?.messages) ? [...row!.messages] as { role: string; text: string }[] : [];
    if (opts.message) {
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      if (!job.fix && lastUser?.text !== job.prompt) messages.push({ role: "user", text: job.prompt });
      messages.push({ role: "bot", text: opts.message });
    }
    if (opts.pictures) {
      // all the pictures are in: the reply that said "more pictures on the way" now says how it went
      const bot = [...messages].reverse().find((m) => m.role === "bot" && m.text.includes("🎨 עוד ציורים בדרך"));
      if (bot) {
        const failed = Object.entries(job.images).filter(([, i]) => i.status === "failed");
        const lines = bot.text.split("\n").filter((l) => !l.startsWith("🎨 עוד ציורים בדרך") && !/^⚠️ (\d+ ציורים לא הצליחו|ציור אחד לא הצליח)/.test(l));
        if (failed.length) lines.push(failedNote(failed.length, failed[0][0]));
        if (failed.length < Object.keys(job.images).length) lines.push(failed.length ? "🎨 שאר הציורים מוכנים והוספתי אותם למשחק!" : "🎨 כל הציורים מוכנים והוספתי אותם למשחק!");
        bot.text = lines.join("\n");
      }
    }
    const title = (job.html.match(/<title>([^<]{1,60})<\/title>/i) || [])[1]?.trim();
    const name = !row || ["פרויקט AI", "פרויקט חדש"].includes(row.name) ? (opts.code && title) || row?.name || "פרויקט AI" : row.name;
    const html = code.trim() ? withAssets(code, assets) : row?.html ?? "";
    const { error: e2 } = await sb.from("projects").upsert(
      { owner: job.user_id, id: job.project_id, name, mode: "code", blocks: null, html, messages, updated_at: now() },
      { onConflict: "owner,id" },
    );
    if (e2) throw new Error("save project: " + e2.message);
  }

  async function fail(job: Job, message: string, detail = "") {
    const { data } = await db().from("ai_jobs").update({ status: "failed", stage: "failed", error: message + (detail ? ` (${detail})` : ""), leases: {}, updated_at: now() })
      .eq("id", job.id).eq("status", "running").select("id");
    if (!data?.length) return; // already ended
    let text = "⚠️ " + message;
    if (job.premium_job && !job.html) {
      await db().rpc("refund_premium_job", { p_user: job.user_id, p_job: job.premium_job });
      text += " הקרדיט הוחזר לך ⭐";
    }
    await saveProject(job, { code: false, message: text }).catch((err) => console.error("fail message:", err));
  }

  // ----- deciding what to do next -----
  async function tick(id: string) {
    const job = await getJob(id);
    if (!job || job.status !== "running") return;
    const age = Date.now() - Date.parse(job.created_at);
    if (age > JOB_MAX_MS) return fail(job, "הבנייה לקחה יותר מדי זמן ונעצרה. נסה שוב, אולי עם בקשה קצרה יותר.");
    const free = (task: string) => { const l = job.leases?.[task]; return !l || l.at < Date.now() / 1000 - STALE_S; };
    const tasks: string[] = [];
    if (job.stage === "start") {
      if (job.mode === "team") tasks.push("plan");
      else { await db().rpc("job_advance", { p_job: id, p_from: ["start"], p_to: "building" }); job.stage = "building"; }
    }
    if (job.stage === "building") {
      const parts = await getParts(id);
      let open = parts.filter((p) => p.status === "waiting" || p.status === "writing");
      if (job.mode === "team" && job.first_done_at && Date.now() - Date.parse(job.first_done_at) > TEAM_GRACE_MS && open.length) {
        await db().from("ai_job_parts").update({ status: "slow", updated_at: now() }).eq("job_id", id).in("status", ["waiting", "writing"]);
        open = [];
      }
      if (open.length) tasks.push(...open.map((p) => `build:${p.part}`));
      else tasks.push("judge");
    }
    if (job.stage === "checking") tasks.push("check");
    const drawing = Object.values(job.images).some((i) => i.status === "waiting" || i.status === "drawing");
    if (job.stage === "final" || (job.stage === "pictures" && (!drawing || age > PICTURES_MAX_MS))) tasks.push("finish");
    if (drawing && job.stage !== "start") tasks.push("draw");
    await Promise.all(tasks.filter(free).map((task) => call({ action: "job-task", job: id, task }).catch((err) => console.error("start step:", err))));
  }

  /** One step. Takes the task first, so two steps never do the same work. */
  async function step(id: string, task: string): Promise<boolean> {
    const lease = crypto.randomUUID();
    const { data: ok, error } = await db().rpc("job_claim", { p_job: id, p_task: task, p_lease: lease, p_stale: STALE_S });
    if (error) throw new Error("claim: " + error.message);
    if (!ok) return false;
    later((async () => {
      active.add(id);
      let broke = false;
      try {
        if (task === "plan") await taskPlan(id, lease);
        else if (task.startsWith("build:")) await taskBuild(id, Number(task.slice(6)), lease);
        else if (task === "judge") await taskJudge(id);
        else if (task === "check") await taskCheck(id, lease);
        else if (task === "finish") await taskFinish(id);
        else if (task === "draw") await taskDraw(id, lease);
      } catch (err) {
        broke = true;
        console.error(`job ${id} ${task}:`, err);
        // a step that keeps breaking stops the build instead of trying forever
        const job = await getJob(id).catch(() => null);
        if (job && job.step_errors >= 4) await fail(job, "משהו השתבש בשרת בזמן הבנייה. נסה שוב.", (err as Error).message.slice(0, 120));
        else if (job) await db().from("ai_jobs").update({ step_errors: job.step_errors + 1 }).eq("id", id);
      } finally {
        await db().rpc("job_release", { p_job: id, p_task: task, p_lease: lease });
        active.delete(id);
        if (broke) await sleep(3000);
        await tick(id).catch((err) => console.error("tick:", err));
      }
    })());
    return true;
  }

  // ----- the steps -----
  async function taskPlan(id: string, lease: string) {
    const job = await getJob(id);
    if (!job || job.stage !== "start") return;
    const stop = heartbeat(id, "plan", lease, () => {});
    try {
      const plan = await deps.makePlan(job.prompt, Date.now() + STEP_MS);
      const images = pictureList(plan.assets);
      const { error } = await db().from("ai_job_parts").upsert(deps.team.map((m, i) => ({ job_id: id, part: i, label: m.label })));
      if (error) throw new Error("parts: " + error.message);
      await update(id, { message: plan.message, plan: plan.plan, style: String(plan.assets?.style ?? "").slice(0, 300), images, pictures_set: true, provider: "team" });
    } catch (err) {
      // no planner answered: one model builds it on its own
      console.error("plan:", err);
      await db().from("ai_job_parts").upsert({ job_id: id, part: 0, label: "" });
      await update(id, { mode: "single", note: "🚀 המתכנן לא היה זמין הפעם, אז מודל אחד בנה את זה." });
    } finally {
      stop();
    }
    await db().rpc("job_advance", { p_job: id, p_from: ["start"], p_to: "building" });
  }

  async function taskBuild(id: string, n: number, lease: string) {
    const sb = db();
    const job = await getJob(id);
    if (!job || job.stage !== "building") return;
    const { data: part } = await sb.from("ai_job_parts").select("*").eq("job_id", id).eq("part", n).maybeSingle() as { data: Part | null };
    if (!part || !["waiting", "writing"].includes(part.status)) return;
    if (part.tries >= MAX_TRIES) {
      const a = parseAnswer(part.text);
      await sb.from("ai_job_parts").update({ status: a.html.trim() ? "done" : "failed", error: a.html.trim() ? "" : part.error || "no answer", updated_at: now() }).eq("job_id", id).eq("part", n);
      return;
    }
    await sb.from("ai_job_parts").update({ status: "writing", tries: part.tries + 1, updated_at: now() }).eq("job_id", id).eq("part", n);
    const team = job.mode === "team";
    const usePlan = !!job.plan && !job.code;
    const chain = team ? deps.team[n % deps.team.length].providers
      : job.fix || job.mode === "patch" ? deps.chains.normal
      : deps.chains[job.level as "normal" | "ultra" | "premium"] ?? deps.chains.normal;
    const body: Record<string, unknown> = {
      prompt: job.prompt, code: job.code,
      assets: Object.entries(job.assets).map(([aid, a]) => ({ id: aid, kind: a.kind, description: a.description })),
      plan: usePlan ? job.plan : undefined,
      planImages: usePlan ? Object.entries(job.images).map(([iid, i]) => ({ id: iid, kind: i.kind, description: i.description })) : undefined,
      patch: job.mode === "patch",
      partial: part.text || undefined,
    };
    const msg = deps.userMessage(body);
    let text = part.text;
    let saved = text;
    // a continuation's first words are held back until they can be cleaned (see joinContinuation)
    let head: string | null = text ? "" : null;
    const add = (piece: string) => {
      if (head !== null) {
        head += piece;
        if (head.length < 300) return;
        text += joinContinuation(text, head);
        head = null;
      } else text += piece;
      checkPictures();
    };
    let lost = false, slow = false;
    let picturesSet = job.pictures_set;
    const save = async (extra: Partial<Part> = {}) => {
      const { data } = await sb.from("ai_job_parts").update({ text, lines: lineCount(parseAnswer(text).html || text), updated_at: now(), ...extra })
        .eq("job_id", id).eq("part", n).eq("status", "writing").select("part");
      if (!data?.length) lost = true; // stopped meanwhile (too slow, or the build was stopped)
      saved = text;
    };
    const checkPictures = () => {
      // a single writer asks for its pictures at the start of its answer: start drawing them right away
      if (picturesSet || team || job.mode === "patch" || !/<\/assets>/.test(text)) return;
      picturesSet = true;
      const images = pictureList(parseAnswer(text).plan);
      const style = String(parseAnswer(text).plan?.style ?? "").slice(0, 300);
      (async () => {
        const { data } = await sb.from("ai_jobs").update({ images, style, pictures_set: true, updated_at: now() }).eq("id", id).eq("pictures_set", false).select("id");
        if (data?.length && Object.keys(images).length) await call({ action: "job-task", job: id, task: "draw" });
      })().catch((err) => console.error("pictures:", err));
    };
    checkPictures();

    const deadline = Date.now() + STEP_MS;
    const usable = chain.filter((p) => p.ready());
    let ended: string | null = null;
    let by = "";
    let lastError = "";
    // When nobody answers (free services allow only so much per minute), wait a little and ask again.
    for (let round = 0; ended === null && !lost && !slow && Date.now() < deadline - 30_000; round++) {
      if (round) {
        for (let w = 0; w < 15 && !lost && !slow; w++) await sleep(1000);
        if (lost || slow) break;
      }
      const awake = usable.filter((p) => !deps.resting(p.name));
      for (const p of awake.length ? awake : usable) {
        if (Date.now() > deadline - 20_000 || lost || slow) break;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), deadline - Date.now());
        const saver = setInterval(() => { if (text !== saved) save().catch(() => {}).then(() => { if (lost) ctrl.abort(); }); }, 3000);
        const stopBeat = heartbeat(id, `build:${n}`, lease, (r) => {
          if (!r.ok) lost = true;
          else if (team && r.first_done_at && Date.now() - Date.parse(r.first_done_at) > TEAM_GRACE_MS) slow = true;
          if (lost || slow) ctrl.abort();
        });
        let wrote = false;
        try {
          ended = await p.run(msg, (piece) => { wrote = true; add(piece); }, ctrl.signal);
          by = p.name;
          break;
        } catch (err) {
          const why = (err as Error).message.slice(0, 200);
          if (wrote) { ended = "cut"; by = p.name; break; }
          if (!ctrl.signal.aborted) deps.restAfter(p.name, why);
          lastError = `${p.name}: ${why.match(/HTTP \d+/)?.[0] ?? why.slice(0, 60)}`;
          console.error(`job ${id} build:${n} via ${p.name}: ${why}`);
        } finally {
          clearTimeout(timer);
          clearInterval(saver);
          stopBeat();
        }
      }
    }
    if (head) { text += joinContinuation(text, head); head = null; }
    if (lost) return;
    if (slow) { await save({ status: "slow" }); return; }
    if (ended === null) {
      // nobody answered this time
      if (text) await save({ error: lastError });
      else await save({ status: part.tries + 1 >= 2 ? "failed" : "waiting", error: lastError });
      return;
    }
    const a = parseAnswer(text);
    const finished = job.mode === "patch" || a.complete || (ended === "end_turn" && !!a.html.trim());
    if (!finished) { await save({ provider: by }); return; } // cut off: the next step carries on from here
    await save({ status: "done", provider: by, error: "" });
    if (team) await sb.from("ai_jobs").update({ first_done_at: now(), updated_at: now() }).eq("id", id).is("first_done_at", null);
  }

  async function taskJudge(id: string) {
    const sb = db();
    const job = await getJob(id);
    if (!job || job.stage !== "building") return;
    const parts = await getParts(id);
    if (parts.some((p) => p.status === "waiting" || p.status === "writing")) return;
    const done = parts.filter((p) => p.status === "done");
    if (!done.length) {
      const why = parts.map((p) => p.error).filter(Boolean)[0] ?? "";
      if (job.mode === "team" && !job.note.includes("מודל אחד")) {
        // the whole team failed: one model tries on its own (with the same plan and pictures)
        await sb.from("ai_job_parts").delete().eq("job_id", id);
        await sb.from("ai_job_parts").insert({ job_id: id, part: 0 });
        await update(id, { mode: "single", level: "ultra", note: "🚀 הצוות לא הצליח הפעם, אז מודל אחד בנה את זה.", first_done_at: null });
        return;
      }
      return fail(job, job.premium_job ? "ה-AI המשודרג לא זמין כרגע. נסה שוב עוד מעט." : "אף שירות AI לא ענה כרגע. נסה שוב עוד דקה.", why);
    }
    const ids = [...Object.keys(job.assets), ...Object.keys(job.images)];
    if (job.mode === "patch") {
      const patched = applyPatches(job.code, done[0].text);
      if (!patched) {
        // the small changes didn't fit the code: write the whole file instead
        await sb.from("ai_job_parts").update({ status: "waiting", text: "", lines: 0, tries: 0, updated_at: now() }).eq("job_id", id).eq("part", 0);
        await update(id, { mode: "single" });
        return;
      }
      await update(id, { html: patched, message: parseAnswer(done[0].text).message, provider: done[0].provider, stage: "checking" });
      return;
    }
    let winner = done[0];
    if (job.mode === "team") {
      for (const p of done) {
        const a = parseAnswer(p.text);
        const f = staticCheck(a.html, ids);
        const errors = f.filter((x) => x.level === "error").length;
        p.score = (a.complete ? 20 : -40) - errors * 25 - (f.length - errors) * 8 + Math.min(lineCount(a.html), 700) / 10;
        await sb.from("ai_job_parts").update({ score: p.score, findings: f }).eq("job_id", id).eq("part", p.part);
        if ((p.score ?? -1e9) > (winner.score ?? -1e9)) winner = p;
      }
      const icon = (p: Part) => p === winner ? "🏆" : p.status === "failed" ? "❌" : p.status === "slow" ? "🐢" : (p.score ?? 0) < 0 ? "⚠️" : "✅";
      const summary = parts.map((p) => `${p.label} ${icon(done.find((d) => d.part === p.part) ?? p)}`).join(" · ");
      const note = `🏆 שלושה מודלים בנו גרסאות במקביל (${summary}), והגרסה של ${winner.label} ניצחה.`;
      job.note = job.note ? job.note + "\n" + note : note;
    }
    const a = parseAnswer(winner.text);
    if (!a.html.trim()) return fail(job, a.message || "ה-AI לא החזיר קוד. נסה לנסח אחרת.");
    await update(id, {
      html: a.html, message: job.mode === "team" && job.message ? job.message : a.message || job.message,
      provider: job.mode === "team" ? "team" : winner.provider, note: job.note, cut: !a.complete, stage: "checking",
    });
  }

  async function taskCheck(id: string, lease: string) {
    const job = await getJob(id);
    if (!job || job.stage !== "checking") return;
    const ids = [...Object.keys(job.assets), ...Object.keys(job.images)];
    const found = staticCheck(job.html, ids);
    const errors = found.filter((f) => f.level === "error");
    const want = errors.length ? job.fixes < MAX_FIXES : found.length > 0 && job.fixes < 1;
    if (!want) { await update(id, { checks: found, stage: "final" }); return; }
    // the free, fast AI fixes exactly these, as small changes to the code
    const prompt = `Checking the code by reading it (without running it) found these problems:\n${found.map((f) => "- " + f.text).join("\n")}\nFind the cause of each and fix it. Keep everything else the same.`;
    const msg = deps.userMessage({ prompt, code: job.html, assets: [], patch: true });
    let text = "";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), STEP_MS);
    const stopBeat = heartbeat(id, "check", lease, (r) => { if (!r.ok) ctrl.abort(); });
    try {
      const usable = deps.chains.normal.filter((p) => p.ready());
      const awake = usable.filter((p) => !deps.resting(p.name));
      for (const p of awake.length ? awake : usable) {
        if (ctrl.signal.aborted) break;
        try {
          await p.run(msg, (piece) => { text += piece; }, ctrl.signal);
          break;
        } catch (err) {
          if (text) break;
          if (!ctrl.signal.aborted) deps.restAfter(p.name, (err as Error).message);
        }
      }
    } finally {
      clearTimeout(timer);
      stopBeat();
    }
    let html = job.html;
    let checks = found;
    const patched = text ? applyPatches(job.html, text) : null;
    if (patched) {
      const after = staticCheck(patched, ids);
      if (badness(after) < badness(found)) { html = patched; checks = after; }
    }
    await update(id, { html, checks, fixes: job.fixes + 1 }); // stays at "checking": the next step looks again
  }

  async function taskFinish(id: string) {
    const job = await getJob(id);
    if (!job || !["final", "pictures"].includes(job.stage)) return;
    const age = Date.now() - Date.parse(job.created_at);
    const drawing = Object.entries(job.images).filter(([, i]) => i.status === "waiting" || i.status === "drawing");
    if (job.stage === "pictures" && drawing.length && age < PICTURES_MAX_MS) return;
    if (job.stage === "pictures" && drawing.length) {
      for (const [imgId, i] of drawing) {
        job.images[imgId] = { status: "failed", kind: i.kind, description: i.description, error: "took too long" };
        await setImage(id, imgId, job.images[imgId]);
      }
    }
    if (!job.reply_saved) {
      await saveProject(job, { code: true, message: reply(job, job.images) });
      await update(id, { reply_saved: true });
    } else {
      await saveProject(job, { code: false, pictures: true });
    }
    const still = Object.values(job.images).some((i) => i.status === "waiting" || i.status === "drawing");
    if (still) await update(id, { stage: "pictures" });
    else await update(id, { stage: "done", status: "done", leases: {} });
  }

  async function taskDraw(id: string, lease: string) {
    const deadline = Date.now() + STEP_MS;
    let lost = false;
    const stopBeat = heartbeat(id, "draw", lease, (r) => { if (!r.ok) lost = true; });
    try {
      while (!lost && Date.now() < deadline - 30_000) {
        const job = await getJob(id);
        if (!job || job.status !== "running") return;
        const entries = Object.entries(job.images);
        const next = entries.find(([, i]) => i.status === "drawing") ?? entries.find(([, i]) => i.status === "waiting");
        if (!next) return;
        const [imgId, img] = next;
        const since = img.since ?? Date.now();
        if (img.status === "waiting") await setImage(id, imgId, { ...img, status: "drawing", since });
        try {
          let out: Img | null = null;
          if (!img.horde) {
            try { out = await deps.drawImage({ id: imgId, kind: img.kind, description: img.description, style: job.style }, deadline - 25_000); }
            catch (err) { console.error(`picture ${imgId}:`, (err as Error).message); }
          }
          if (!out) {
            // the free services are busy: the AI Horde volunteers draw it (slow, but no limits)
            const horde = img.horde ?? await hordeStart(imagePrompt(img.description, img.kind, job.style), img.kind);
            out = await hordeWait(horde, deadline - 20_000);
            if (!out) {
              if (Date.now() - since > HORDE_MAX_MS) throw new Error("AI Horde took too long");
              await setImage(id, imgId, { ...img, status: "drawing", since, horde });
              return; // the next step keeps waiting for it
            }
          }
          const pic = await preparePicture(out, img.kind);
          const path = `${job.user_id}/${job.project_id}/${imgId}-${Date.now().toString(36)}.${pic.ext}`;
          const { error } = await db().storage.from("game-assets").upload(path, pic.bytes, { contentType: pic.mime, upsert: false });
          if (error) throw new Error("upload: " + error.message);
          const url = db().storage.from("game-assets").getPublicUrl(path).data.publicUrl;
          await setImage(id, imgId, { status: "done", url, kind: img.kind, description: img.description, provider: out.provider });
        } catch (err) {
          await setImage(id, imgId, { status: "failed", kind: img.kind, description: img.description, error: (err as Error).message.slice(0, 200) });
        }
        // the game is already saved: add the new picture to it
        const fresh = await getJob(id);
        if (fresh?.stage === "pictures") await saveProject(fresh, { code: false });
      }
    } finally {
      stopBeat();
    }
  }

  // ----- what the server's front door calls -----
  return {
    /** The user asks for a build. Answers right away with the build's number; the work goes on without the app. */
    async start(userId: string, body: Record<string, unknown>, take: (kind: string, limit: number) => Promise<number | null>, limits: { builds: number; ultra: number }) {
      const prompt = String(body.prompt ?? "").trim().slice(0, 4000);
      const projectId = String(body.projectId ?? "");
      if (!prompt || !/^[\w-]{1,64}$/.test(projectId)) return deps.json(400, { error: "bad_request", message: "בקשה לא תקינה" });
      const code = typeof body.code === "string" ? body.code.slice(0, 200_000) : "";
      const assets = cleanAssets(body.assets);
      const fix = !!body.fix && !!code;
      let level = fix ? "normal" : ["normal", "ultra", "premium"].includes(String(body.level)) ? String(body.level) : "normal";
      const sb = db();
      const { count } = await sb.from("ai_jobs").select("id", { count: "exact", head: true })
        .eq("user_id", userId).eq("status", "running").gt("created_at", new Date(Date.now() - JOB_MAX_MS).toISOString());
      if ((count ?? 0) >= 2) return deps.json(429, { error: "busy", message: "כבר רצות אצלך שתי בניות. חכה שאחת מהן תסתיים 🙂" });
      let note = "";
      let premiumJob: string | null = null;
      const quota = () => deps.json(429, { error: "quota", message: `הגעת למכסת הבניות עם AI להיום (${limits.builds}). אפשר להמשיך עם הבלוקים והעוזר הרגיל, ומחר יש עוד 💪` });
      if (level === "premium") {
        const { data, error } = await sb.rpc("start_premium_job", { p_user: userId });
        if (error) throw new Error("premium: " + error.message);
        if (!data) return deps.json(402, { error: "no_credits", message: "נגמרו הקרדיטים ל-AI המשודרג ⭐ אפשר לקנות עוד, או להמשיך עם ה-AI הרגיל." });
        premiumJob = data as string;
      } else if (fix) {
        if ((await take("fix", limits.builds * 2)) == null) return quota();
      } else if (level === "ultra") {
        if ((await take("ultra", limits.ultra)) == null) {
          level = "normal";
          note = `🚀 נגמרו בניות האולטרה להיום (${limits.ultra}), אז ה-AI הרגיל בנה את זה. מחר יש עוד.`;
          if ((await take("build", limits.builds)) == null) return quota();
        }
      } else if ((await take("build", limits.builds)) == null) return quota();

      const mode = fix ? "patch" : level === "ultra" && !code ? "team" : "single";
      const { data: job, error } = await sb.from("ai_jobs")
        .insert({ user_id: userId, project_id: projectId, level, mode, fix, prompt, code, assets, premium_job: premiumJob, note }).select("id").single();
      if (error || !job) {
        if (premiumJob) await sb.rpc("refund_premium_job", { p_user: userId, p_job: premiumJob });
        throw new Error("job: " + (error?.message ?? "not created"));
      }
      if (mode !== "team") await sb.from("ai_job_parts").insert({ job_id: job.id, part: 0 });
      later(tick(job.id));
      return deps.json(200, { job: job.id, level, mode, note });
    },

    /** The app sees a build that has been quiet for a while: wake it. */
    async poke(userId: string, jobId: string) {
      const { data } = await db().from("ai_jobs").select("id").eq("id", jobId).eq("user_id", userId).eq("status", "running").maybeSingle();
      if (data) await tick(jobId);
      return deps.json(200, { ok: true });
    },

    /** The user pressed stop. */
    async cancel(userId: string, jobId: string) {
      const job = await getJob(jobId);
      if (!job || job.user_id !== userId) return deps.json(404, { error: "not_found" });
      if (job.status === "running") {
        await update(jobId, { status: "failed", stage: "stopped", error: "stopped", leases: {} });
        if (job.premium_job && !job.html) await db().rpc("refund_premium_job", { p_user: userId, p_job: job.premium_job });
      }
      return deps.json(200, { ok: true });
    },

    /** The watchdog (pg_cron): builds whose step was stopped carry on. Does nothing for builds that are moving. */
    async watch() {
      const { data } = await db().from("ai_jobs").select("id").eq("status", "running").lt("updated_at", new Date(Date.now() - 50_000).toISOString()).limit(20);
      for (const j of data ?? []) await tick(j.id).catch((err) => console.error("watch:", err));
      return deps.json(200, { woke: data?.length ?? 0 });
    },

    /** Requests the server sends itself (with the JOB_SECRET). */
    async internal(body: Record<string, unknown>) {
      const id = String(body.job ?? "");
      if (!/^[0-9a-f-]{36}$/.test(id)) return deps.json(400, { error: "bad job" });
      if (body.action === "job-tick") { await tick(id); return deps.json(200, { ok: true }); }
      if (body.action === "job-task") return deps.json(202, { started: await step(id, String(body.task ?? "")) });
      return deps.json(400, { error: "unknown" });
    },
  };
}
