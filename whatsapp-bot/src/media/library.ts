import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Store } from "../db.js";
import { DATA_DIR } from "../paths.js";
import type { VideoClip } from "./video.js";

/**
 * Videos the owner uploads on the website because they may publish them
 * (their own, or a creator's who gave permission). Each video is posted
 * once per channel, always with the credit the owner entered.
 */

export const VIDEO_DIR = path.join(DATA_DIR, "videos");
/** WhatsApp accepts larger files, but big ones upload slowly and fail more often. */
const MAX_FINAL_BYTES = 60 * 1024 * 1024;

export interface LibraryVideo {
  id: string;
  name: string;
  credit: string;
  caption: string;
  /** "all" or a channel id */
  target: string;
  status: "processing" | "ready" | "error";
  error: string;
  seconds: number;
  width: number;
  height: number;
  created_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  credit TEXT NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT 'all',
  status TEXT NOT NULL DEFAULT 'processing',
  error TEXT NOT NULL DEFAULT '',
  seconds REAL NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS video_posts (
  video_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, channel_id)
);
`;

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-3000)));
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} took too long`));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, out, err });
    });
  });
}

export class VideoLibrary {
  /** conversions run one at a time, so ten uploads at once do not choke a weak computer */
  private chain: Promise<void> = Promise.resolve();

  constructor(private store: Store) {
    store.db.exec(SCHEMA);
    fs.mkdirSync(VIDEO_DIR, { recursive: true });
    // a conversion cut off by a restart cannot be resumed: its upload is gone
    store.db
      .prepare("UPDATE videos SET status = 'error', error = ? WHERE status = 'processing'")
      .run("הבוט הופעל מחדש באמצע ההכנה. צריך להעלות את הסרטון שוב.");
  }

  file(id: string): string {
    return path.join(VIDEO_DIR, `${id}.mp4`);
  }

  private thumb(id: string): string {
    return path.join(VIDEO_DIR, `${id}.jpg`);
  }

  list(): (LibraryVideo & { posted: number })[] {
    return this.store.db
      .prepare("SELECT v.*, (SELECT COUNT(*) FROM video_posts p WHERE p.video_id = v.id) AS posted FROM videos v ORDER BY created_at DESC")
      .all() as (LibraryVideo & { posted: number })[];
  }

  get(id: string): LibraryVideo | null {
    return (this.store.db.prepare("SELECT * FROM videos WHERE id = ?").get(id) as LibraryVideo | undefined) ?? null;
  }

  /** Adds an uploaded file and converts it in the background to a form WhatsApp plays everywhere. */
  add(uploaded: string, meta: { name: string; credit: string; caption: string; target: string }, now = Date.now()): string {
    const id = `v${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.store.db
      .prepare("INSERT INTO videos (id, name, credit, caption, target, status, created_at) VALUES (?, ?, ?, ?, ?, 'processing', ?)")
      .run(id, meta.name.slice(0, 120), meta.credit.slice(0, 120), meta.caption.slice(0, 1000), meta.target, now);
    this.chain = this.chain.then(() => this.process(id, uploaded));
    return id;
  }

  private set(id: string, fields: Partial<Pick<LibraryVideo, "status" | "error" | "seconds" | "width" | "height">>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    this.store.db.prepare(`UPDATE videos SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => fields[k] as string | number), id);
  }

  private async process(id: string, uploaded: string): Promise<void> {
    const out = this.file(id);
    try {
      // up to 720p, H.264 with sound, at most 3 minutes
      const conv = await run(
        "ffmpeg",
        ["-y", "-i", uploaded, "-t", "180", "-vf", "scale='min(720,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "27", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", out],
        15 * 60_000,
      );
      if (conv.code !== 0) throw new Error(`the video could not be converted: ${conv.err.split("\n").filter(Boolean).slice(-1)[0] ?? ""}`);
      const size = fs.statSync(out).size;
      if (size > MAX_FINAL_BYTES) throw new Error(`the video is too big after converting (${Math.round(size / 1048576)}MB); shorter videos work better`);
      const probe = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", out], 60_000);
      const info = JSON.parse(probe.out || "{}") as { streams?: { width?: number; height?: number }[]; format?: { duration?: string } };
      await run("ffmpeg", ["-y", "-ss", "1", "-i", out, "-frames:v", "1", "-vf", "scale=320:-2", this.thumb(id)], 60_000).catch(() => null);
      this.set(id, {
        status: "ready",
        seconds: Math.round(Number(info.format?.duration ?? 0)),
        width: info.streams?.[0]?.width ?? 0,
        height: info.streams?.[0]?.height ?? 0,
      });
    } catch (err) {
      fs.rmSync(out, { force: true });
      this.set(id, { status: "error", error: (err as Error).message.slice(0, 300) });
    } finally {
      fs.rmSync(uploaded, { force: true });
    }
  }

  remove(id: string): void {
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(this.thumb(id), { force: true });
    this.store.db.prepare("DELETE FROM videos WHERE id = ?").run(id);
    this.store.db.prepare("DELETE FROM video_posts WHERE video_id = ?").run(id);
  }

  /** The oldest ready video meant for this channel that it has not had yet. */
  nextFor(channelId: string): LibraryVideo | null {
    return (
      (this.store.db
        .prepare(
          `SELECT * FROM videos v WHERE status = 'ready' AND (target = 'all' OR target = ?)
           AND NOT EXISTS (SELECT 1 FROM video_posts p WHERE p.video_id = v.id AND p.channel_id = ?) ORDER BY created_at LIMIT 1`,
        )
        .get(channelId, channelId) as LibraryVideo | undefined) ?? null
    );
  }

  markPosted(id: string, channelId: string, now = Date.now()): void {
    this.store.db.prepare("INSERT OR IGNORE INTO video_posts (video_id, channel_id, sent_at) VALUES (?, ?, ?)").run(id, channelId, now);
  }

  /** The text under the video: the owner's caption (or a short default) and always the credit. */
  caption(v: LibraryVideo): string {
    return `${v.caption.trim() || "🎬 סרטון חדש! מה דעתכם? 🔥"}\n\n📹 קרדיט: ${v.credit}`;
  }

  clip(id: string): VideoClip {
    const v = this.get(id);
    if (!v || v.status !== "ready" || !fs.existsSync(this.file(id))) throw new Error("the video is not in the library any more");
    const thumb = fs.existsSync(this.thumb(id)) ? fs.readFileSync(this.thumb(id)).toString("base64") : "";
    return { mp4: fs.readFileSync(this.file(id)), thumbnail: thumb, seconds: v.seconds, width: v.width, height: v.height };
  }
}
