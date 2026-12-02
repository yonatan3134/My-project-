import { EventEmitter } from "node:events";
import makeWASocket, { Browsers, DisconnectReason, fetchLatestWaWebVersion, makeCacheableSignalKeyStore, type WAMessage, type WASocket, type WAVersion } from "baileys";
import { waLogger, logger } from "../logger.js";
import { AUTH_DIR, ensureDirs } from "../paths.js";
import { useSafeAuthState } from "./auth.js";
import { isFatal, sentFromPhone } from "./reasons.js";

export type WaStatus = "idle" | "connecting" | "open" | "closed" | "logged_out";

export interface WaClientOptions {
  /** phone number of the bot account, digits only; enables linking with an 8-character code instead of a QR */
  pairingPhone?: string | null;
  /** the main bot never starts a new link by itself; only `npm run link` does */
  allowLinking: boolean;
}

/** Delays between reconnect attempts. The last value repeats for as long as the connection stays down. */
const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

function statusCode(err: unknown): number | undefined {
  return (err as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
}

/** A logout is believed only after this many refusals in a row; one can be a hiccup on WhatsApp's side. */
const FATAL_STRIKES = 3;

/**
 * WhatsApp stops accepting old client versions now and then. Ask for the
 * current one (at most once a day, or right after a refusal) and fall back to
 * the version built into the library.
 */
let versionCache: { at: number; version: WAVersion | undefined } | null = null;
async function currentVersion(force: boolean): Promise<WAVersion | undefined> {
  if (!force && versionCache && Date.now() - versionCache.at < 24 * 3_600_000) return versionCache.version;
  const r = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const version = r?.isLatest ? r.version : versionCache?.version;
  versionCache = { at: Date.now(), version };
  return version;
}

/**
 * Keeps one WhatsApp connection alive: saves the session to disk, reconnects
 * with a growing delay, and reports when the account has been logged out and
 * a person has to link it again.
 *
 * Events: "socket" (WASocket), "open", "close" (reason, code), "logged_out" (reason, code),
 * "qr" (string), "pairing_code" (string), "message" (WAMessage), "phone_active".
 */
export class WaClient extends EventEmitter {
  sock: WASocket | null = null;
  status: WaStatus = "idle";
  lastOpenAt = 0;
  lastCloseAt = 0;
  lastCloseCode: number | undefined;
  lastCloseReason = "";
  private attempt = 0;
  private strikes = 0;
  private refreshVersion = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private opts: WaClientOptions) {
    super();
  }

  get isOpen(): boolean {
    return this.status === "open" && this.sock !== null;
  }

  async start(): Promise<void> {
    ensureDirs();
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const sock = this.sock;
    this.sock = null;
    if (sock) await sock.end(undefined).catch(() => {});
    this.status = "closed";
  }

  /** Resolves true once connected, false when the time runs out or the account is logged out. */
  waitOpen(timeoutMs: number): Promise<boolean> {
    if (this.isOpen) return Promise.resolve(true);
    if (this.status === "logged_out") return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (v: boolean) => {
        clearTimeout(t);
        this.off("open", onOpen);
        this.off("logged_out", onOut);
        resolve(v);
      };
      const onOpen = () => done(true);
      const onOut = () => done(false);
      const t = setTimeout(() => done(false), timeoutMs);
      this.once("open", onOpen);
      this.once("logged_out", onOut);
    });
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.status = "connecting";
    const { state, saveCreds } = await useSafeAuthState(AUTH_DIR);
    const version = await currentVersion(this.refreshVersion);
    this.refreshVersion = false;
    if (this.stopped) return;
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, waLogger) },
      logger: waLogger,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      shouldSyncHistoryMessage: () => false,
    });
    this.sock = sock;
    let pairingRequested = false;
    this.emit("socket", sock);

    sock.ev.on("creds.update", () => void saveCreds().catch((err: Error) => logger.error({ err: err.message }, "could not save the WhatsApp session")));

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (messages.some((m) => sentFromPhone(m.key))) this.emit("phone_active");
      if (type !== "notify") return;
      for (const m of messages) this.emit("message", m as WAMessage);
    });

    sock.ev.on("connection.update", (u) => {
      if (this.sock !== sock) return; // an older socket that is being torn down
      const { connection, lastDisconnect, qr } = u;

      if (qr) {
        if (!this.opts.allowLinking) {
          // The bot has no saved session. Do not sit in a QR loop; a person has to run the link step.
          this.loggedOut("the bot is not linked to a WhatsApp account", 0);
          return;
        }
        if (this.opts.pairingPhone && !sock.authState.creds.registered) {
          if (!pairingRequested) {
            pairingRequested = true;
            sock
              .requestPairingCode(this.opts.pairingPhone)
              .then((code) => this.emit("pairing_code", code))
              .catch((err: Error) => logger.error({ err: err.message }, "could not get a pairing code"));
          }
        } else {
          this.emit("qr", qr);
        }
      }

      if (connection === "open") {
        this.status = "open";
        this.attempt = 0;
        this.strikes = 0;
        this.lastOpenAt = Date.now();
        logger.info("WhatsApp connected");
        this.emit("open");
      }

      if (connection === "close") {
        const code = statusCode(lastDisconnect?.error);
        const reason = `${code ?? "?"} ${lastDisconnect?.error?.message ?? ""}`.trim();
        this.lastCloseAt = Date.now();
        this.lastCloseCode = code;
        this.lastCloseReason = reason;
        this.sock = null;
        if (isFatal(code)) {
          this.strikes++;
          // while linking there is nothing to protect; a refusal is final
          if (this.opts.allowLinking || this.strikes >= FATAL_STRIKES) {
            this.loggedOut(reason, code);
            return;
          }
        }
        if (code === 405) this.refreshVersion = true;
        this.status = "closed";
        this.emit("close", reason, code);
        if (this.stopped) return;
        // 515 is WhatsApp asking for an immediate reconnect (normal right after linking).
        // 440 means another device took over this session, so wait longer before taking it back.
        const delay =
          code === DisconnectReason.restartRequired
            ? 500
            : isFatal(code)
              ? 20_000
            : code === DisconnectReason.connectionReplaced
              ? 60_000
              : (BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)] ?? 60_000);
        this.attempt++;
        logger.warn({ reason, retryInMs: delay }, "WhatsApp disconnected, reconnecting");
        this.timer = setTimeout(() => {
          this.connect().catch((err: Error) => {
            logger.error({ err: err.message }, "reconnect failed");
            this.status = "closed";
            this.timer = setTimeout(() => void this.connect().catch(() => {}), 60_000);
          });
        }, delay);
      }
    });
  }

  private loggedOut(reason: string, code: number | undefined): void {
    this.status = "logged_out";
    const sock = this.sock;
    this.sock = null;
    if (sock) void sock.end(undefined).catch(() => {});
    logger.error({ reason }, "WhatsApp session is gone; the bot must be linked again");
    this.emit("logged_out", reason, code);
  }
}
