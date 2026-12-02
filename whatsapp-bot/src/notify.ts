import { spawn } from "node:child_process";
import { logger } from "./logger.js";

/**
 * Shows an urgent message on the machine the bot runs on, so the owner sees
 * it even when WhatsApp itself is the thing that broke:
 * a window on Windows (OK opens the settings website), a notification on
 * Android with Termux:API installed. Elsewhere it does nothing.
 */
export function notifyDesktop(title: string, text: string, url: string): void {
  try {
    if (process.platform === "win32") {
      const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms",
        `$o = [System.Windows.Forms.MessageBoxOptions]'DefaultDesktopOnly, RtlReading, RightAlign'`,
        `$r = [System.Windows.Forms.MessageBox]::Show(${q(`${text}\n\nללחוץ OK כדי לפתוח את אתר ההגדרות.`)}, ${q(title)}, [System.Windows.Forms.MessageBoxButtons]::OKCancel, [System.Windows.Forms.MessageBoxIcon]::Warning, [System.Windows.Forms.MessageBoxDefaultButton]::Button1, $o)`,
        `if ($r -eq 'OK') { Start-Process ${q(url)} }`,
      ].join("; ");
      spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      })
        .on("error", () => {})
        .unref();
      return;
    }
    if (process.env.PREFIX?.includes("com.termux")) {
      spawn("termux-notification", ["--title", title, "--content", text, "--priority", "high", "--action", `termux-open-url ${url}`], {
        detached: true,
        stdio: "ignore",
      })
        .on("error", () => {})
        .unref();
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "could not show a notification on this computer");
  }
}
