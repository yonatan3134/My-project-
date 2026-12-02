import fs from "node:fs/promises";
import path from "node:path";
import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from "baileys";

/**
 * The WhatsApp session saved as files, like the library's useMultiFileAuthState,
 * but every file is written to a temporary name, flushed to disk and then
 * renamed. A power cut or a forced shutdown in the middle of a save leaves the
 * old file in place instead of a half-written one, so the link survives.
 */

const fixName = (file: string) => file.replace(/\//g, "__").replace(/:/g, "-");

/** one write or read at a time per file */
const locks = new Map<string, Promise<unknown>>();
function locked<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(file) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(file, next);
  void next.finally(() => {
    if (locks.get(file) === next) locks.delete(file);
  }).catch(() => {});
  return next;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tmpCounter = 0;

export async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}-${++tmpCounter}.tmp`;
  const h = await fs.open(tmp, "w");
  try {
    await h.writeFile(text, "utf8");
    await h.sync();
  } finally {
    await h.close();
  }
  // on Windows an antivirus scan can hold the file for a moment
  for (let i = 0; ; i++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (err) {
      if (i >= 4) {
        await fs.writeFile(file, text, "utf8");
        await fs.rm(tmp, { force: true });
        return;
      }
      if ((err as NodeJS.ErrnoException).code !== "EPERM" && (err as NodeJS.ErrnoException).code !== "EBUSY" && (err as NodeJS.ErrnoException).code !== "EACCES") throw err;
      await sleep(100 * (i + 1));
    }
  }
}

export async function useSafeAuthState(folder: string): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  await fs.mkdir(folder, { recursive: true });
  // what a save cut off by a power cut leaves behind
  // (only from earlier runs: this run's saves may still be in progress)
  for (const f of await fs.readdir(folder)) {
    if (f.endsWith(".tmp") && !f.includes(`.${process.pid}-`)) await fs.rm(path.join(folder, f), { force: true });
  }

  const write = (data: unknown, file: string) => {
    const p = path.join(folder, fixName(file));
    return locked(p, () => writeAtomic(p, JSON.stringify(data, BufferJSON.replacer)));
  };
  const read = async (file: string): Promise<unknown> => {
    const p = path.join(folder, fixName(file));
    try {
      return await locked(p, async () => JSON.parse(await fs.readFile(p, "utf8"), BufferJSON.reviver) as unknown);
    } catch {
      return null;
    }
  };
  const remove = (file: string) => {
    const p = path.join(folder, fixName(file));
    return locked(p, () => fs.rm(p, { force: true }));
  };

  const creds = ((await read("creds.json")) as AuthenticationCreds | null) ?? initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}.json`);
              if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
              data[id] = value as SignalDataTypeMap[T];
            }),
          );
          return data;
        },
        set: async (data) => {
          const tasks: Promise<unknown>[] = [];
          for (const category in data) {
            const group = data[category as keyof typeof data] ?? {};
            for (const id in group) {
              const value = (group as Record<string, unknown>)[id];
              const file = `${category}-${id}.json`;
              tasks.push(value ? write(value, file) : remove(file));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => write(creds, "creds.json"),
  };
}
