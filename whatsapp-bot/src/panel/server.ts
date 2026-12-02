import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { logger } from "../logger.js";
import { DATA_DIR, TMP_DIR } from "../paths.js";
import { PAGE } from "./page.js";
import { KNOWLEDGE_DIR } from "../content/knowledge.js";

export const PASSWORD_FILE = path.join(DATA_DIR, "panel-password");

/** Reads the panel password, creating a random one the first time. */
export function panelPassword(): string {
  if (fs.existsSync(PASSWORD_FILE)) {
    const p = fs.readFileSync(PASSWORD_FILE, "utf8").trim();
    if (p.length >= 8) return p;
  }
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(12);
  const p = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PASSWORD_FILE, `${p}\n`, { mode: 0o600 });
  return p;
}

export interface PanelApi {
  state(): unknown;
  saveSettings(body: Record<string, unknown>): Promise<string | null>;
  saveChannels(body: Record<string, unknown>): Promise<string | null>;
  startLink(): Promise<string | null>;
  /** the owner opened WhatsApp on the bot number's phone */
  phoneSeen(): void;
  setPaused(paused: boolean): void;
  setGrowth(on: boolean): void;
  setGradual(on: boolean): void;
  setKnowledge(id: string, file: string): string | null;
  queue(channelId: string): unknown;
  pauseChannel(id: string, paused: boolean): string | null;
  setApprove(id: string, on: boolean): string | null;
  approve(id: number): string | null;
  pending(channelId: string): unknown;
  test(id: string): Promise<{ error?: string; results?: unknown }>;
  sendNow(id: string, prompt: string, as: string): Promise<{ text: string } | { error: string }>;
  flush(id: string): string | null;
  broadcast(text: string): string | null;
  setShabbat(id: string, on: boolean): string | null;
  uploadVideo(file: string, meta: { name: string; credit: string; caption: string; target: string }): { id: string } | string;
  deleteVideo(id: string): string | null;
  sendVideo(id: string): string | null;
  setVideoEvery(id: string, every: number): string | null;
  learn(id: string): Promise<{ error?: string; learned?: string[]; posts?: unknown }>;
  capture(): unknown;
  setMilestones(on: boolean): void;
  recheck(): string | null;
  schedule(channel: string, at: number, text: string): string | null;
  edit(id: number, text: string): string | null;
  setEvents(events: Record<string, unknown>[]): string | null;
  push(id: string, message: string): string | null;
  discard(id: number): string | null;
}

const MAX_BODY = 512 * 1024;
const MAX_VIDEO_UPLOAD = 300 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
        resolve(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8"): void {
  const data = typeof body === "string" && type.startsWith("text/") ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(data);
}

/**
 * The settings website. Protected by a password (browser login box, any
 * user name). Failed logins from one address are slowed down.
 */
export function startPanel(api: PanelApi, port: number): http.Server {
  const password = Buffer.from(panelPassword());
  const fails = new Map<string, { n: number; until: number }>();

  const authorized = (req: http.IncomingMessage): boolean => {
    const header = req.headers.authorization ?? "";
    if (!header.startsWith("Basic ")) return false;
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const given = Buffer.from(decoded.slice(decoded.indexOf(":") + 1));
    return given.length === password.length && crypto.timingSafeEqual(given, password);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const ip = req.socket.remoteAddress ?? "?";
      const f = fails.get(ip);
      if (f && f.until > Date.now()) return send(res, 429, "יותר מדי ניסיונות. נסה שוב בעוד רבע שעה.", "text/plain; charset=utf-8");
      // on the bot's own computer the page opens without a password; from anywhere else it is required
      const local = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
      if (!local && !authorized(req)) {
        if (req.headers.authorization) {
          const n = (f?.n ?? 0) + 1;
          fails.set(ip, { n, until: n >= 10 ? Date.now() + 15 * 60_000 : 0 });
        }
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="bot", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
        return res.end("צריך סיסמה. בשרת: bot password");
      }
      fails.delete(ip);

      const url = new URL(req.url ?? "/", "http://panel");
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE, "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, api.state());
      const pdf = url.pathname.match(/^\/knowledge\/([a-z0-9-]+)\.pdf$/);
      if (req.method === "GET" && pdf) {
        const file = path.join(KNOWLEDGE_DIR, `${pdf[1]}.pdf`);
        if (!fs.existsSync(file)) return send(res, 404, { error: "not found" });
        res.writeHead(200, { "Content-Type": "application/pdf", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(file));
      }
      if (req.method === "GET" && url.pathname === "/api/capture") return send(res, 200, api.capture());
      if (req.method === "GET" && url.pathname === "/api/pending") return send(res, 200, api.pending(url.searchParams.get("channel") ?? ""));
      if (req.method === "GET" && url.pathname === "/api/queue") return send(res, 200, api.queue(url.searchParams.get("channel") ?? ""));

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        // a custom header cannot be added by another website, so this blocks cross-site requests
        if (req.headers["x-panel"] !== "1") return send(res, 403, { error: "forbidden" });
        if (url.pathname === "/api/video-upload") {
          // the file itself is the body; details come in the address
          const tmp = path.join(TMP_DIR, `upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
          fs.mkdirSync(TMP_DIR, { recursive: true });
          let size = 0;
          let tooBig = false;
          const out = fs.createWriteStream(tmp);
          await new Promise<void>((resolve, reject) => {
            req.on("data", (c: Buffer) => {
              size += c.length;
              if (size > MAX_VIDEO_UPLOAD) {
                tooBig = true;
                req.unpipe(out);
                req.resume();
              }
            });
            req.pipe(out);
            req.on("end", () => out.end(resolve));
            req.on("error", reject);
          });
          if (tooBig || size === 0) {
            fs.rmSync(tmp, { force: true });
            return send(res, 400, { error: tooBig ? "הקובץ גדול מדי (עד 300MB)" : "הקובץ ריק" });
          }
          const q = url.searchParams;
          const r = api.uploadVideo(tmp, { name: q.get("name") ?? "video", credit: q.get("credit") ?? "", caption: q.get("caption") ?? "", target: q.get("target") ?? "all" });
          if (typeof r === "string") fs.rmSync(tmp, { force: true });
          return send(res, typeof r === "string" ? 400 : 200, typeof r === "string" ? { error: r } : r);
        }
        let body: Record<string, unknown>;
        try {
          body = await readBody(req);
        } catch (err) {
          return send(res, 400, { error: (err as Error).message });
        }
        let error: string | null = null;
        switch (url.pathname) {
          case "/api/settings":
            error = await api.saveSettings(body);
            break;
          case "/api/channels":
            error = await api.saveChannels(body);
            break;
          case "/api/link":
            error = await api.startLink();
            break;
          case "/api/pause":
            api.setPaused(body.paused === true);
            break;
          case "/api/test": {
            const r = await api.test(String(body.id ?? ""));
            return send(res, r.error ? 400 : 200, r);
          }
          case "/api/send-now": {
            const r = await api.sendNow(String(body.id ?? ""), String(body.prompt ?? "").slice(0, 300), String(body.as ?? "post"));
            return send(res, "error" in r ? 400 : 200, r);
          }
          case "/api/learn": {
            const r = await api.learn(String(body.id ?? ""));
            return send(res, r.error ? 400 : 200, r);
          }
          case "/api/video-delete":
            error = api.deleteVideo(String(body.id ?? ""));
            break;
          case "/api/video-send":
            error = api.sendVideo(String(body.id ?? ""));
            break;
          case "/api/video-every":
            error = api.setVideoEvery(String(body.id ?? ""), Number(body.every));
            break;
          case "/api/shabbat":
            error = api.setShabbat(String(body.id ?? ""), body.on === true);
            break;
          case "/api/phone-seen":
            api.phoneSeen();
            break;
          case "/api/milestones":
            api.setMilestones(body.on === true);
            break;
          case "/api/recheck":
            error = api.recheck();
            break;
          case "/api/schedule":
            error = api.schedule(String(body.channel ?? ""), Number(body.at), String(body.text ?? "").slice(0, 3000));
            break;
          case "/api/edit":
            error = api.edit(Number(body.id), String(body.text ?? "").slice(0, 3000));
            break;
          case "/api/events":
            error = api.setEvents(Array.isArray(body.events) ? (body.events as Record<string, unknown>[]).slice(0, 50) : []);
            break;
          case "/api/broadcast":
            error = api.broadcast(String(body.text ?? "").slice(0, 3000));
            break;
          case "/api/flush":
            error = api.flush(String(body.id ?? ""));
            break;
          case "/api/approve-mode":
            error = api.setApprove(String(body.id ?? ""), body.on === true);
            break;
          case "/api/approve":
            error = api.approve(Number(body.id));
            break;
          case "/api/channel-pause":
            error = api.pauseChannel(String(body.id ?? ""), body.paused === true);
            break;
          case "/api/push":
            error = api.push(String(body.id ?? ""), String(body.message ?? "").slice(0, 600));
            break;
          case "/api/discard":
            error = api.discard(Number(body.id));
            break;
          case "/api/knowledge":
            error = api.setKnowledge(String(body.id ?? ""), String(body.file ?? ""));
            break;
          case "/api/gradual":
            api.setGradual(body.on === true);
            break;
          case "/api/growth":
            api.setGrowth(body.on === true);
            break;
          default:
            return send(res, 404, { error: "not found" });
        }
        return send(res, error ? 400 : 200, error ? { error } : { ok: true });
      }
      send(res, 404, { error: "not found" });
    })().catch((err: Error) => {
      logger.error({ err: err.message }, "panel request failed");
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    });
  });
  server.on("error", (err: Error) => logger.error({ err: err.message, port }, "the settings website could not start"));
  // PANEL_HOST=127.0.0.1 keeps the page on this computer only (used on Windows, so no firewall prompt appears)
  const host = process.env.PANEL_HOST || undefined;
  server.listen(port, host, () => logger.info({ port, host: host ?? "all" }, "settings website is up"));
  return server;
}
