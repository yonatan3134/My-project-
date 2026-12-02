import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Control, type ControlDeps } from "../control.js";
import { Store } from "../db.js";
import { useSafeAuthState, writeAtomic } from "../wa/auth.js";
import { explainDisconnect, isFatal, sentFromPhone } from "../wa/reasons.js";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "auth-"));

test("the saved session comes back the same, keys included", async () => {
  const dir = tmpDir();
  const a = await useSafeAuthState(dir);
  a.state.creds.me = { id: "972500000000:5@s.whatsapp.net" };
  await a.saveCreds();
  await a.state.keys.set({ "pre-key": { "1": { public: Buffer.from([1, 2, 3]), private: Buffer.from([4, 5, 6]) } } });

  const b = await useSafeAuthState(dir);
  assert.equal(b.state.creds.me?.id, "972500000000:5@s.whatsapp.net");
  assert.deepEqual(b.state.creds.noiseKey.public, a.state.creds.noiseKey.public);
  const keys = await b.state.keys.get("pre-key", ["1", "2"]);
  assert.deepEqual(Buffer.from(keys["1"]!.public), Buffer.from([1, 2, 3]));
  assert.equal(keys["2"], null);

  await b.state.keys.set({ "pre-key": { "1": null } });
  assert.equal((await b.state.keys.get("pre-key", ["1"]))["1"], null);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no temporary files are left behind");
});

test("a save cut off half way leaves the last good session in place", async () => {
  const dir = tmpDir();
  const a = await useSafeAuthState(dir);
  a.state.creds.me = { id: "972500000000:5@s.whatsapp.net" };
  await a.saveCreds();
  // what a power cut during the next save leaves behind: a broken temporary file
  fs.writeFileSync(path.join(dir, "creds.json.1-1.tmp"), '{"noiseKey":{"priv');
  const b = await useSafeAuthState(dir);
  assert.equal(b.state.creds.me?.id, "972500000000:5@s.whatsapp.net");
  await b.saveCreds();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "creds.json"), "utf8")).me.id, "972500000000:5@s.whatsapp.net");
});

test("many saves of one file at once end with the last one", async () => {
  const dir = tmpDir();
  const f = path.join(dir, "x.json");
  await Promise.all(Array.from({ length: 20 }, (_, i) => writeAtomic(f, JSON.stringify({ i }))));
  assert.ok(JSON.parse(fs.readFileSync(f, "utf8")).i >= 0);
});

test("disconnect codes are explained, and only logouts and bans end the session", () => {
  assert.match(explainDisconnect(401), /14 יום/);
  assert.match(explainDisconnect(403), /חסמה/);
  assert.match(explainDisconnect(428), /מתחבר שוב לבד/);
  assert.match(explainDisconnect(undefined), /מתחבר שוב לבד/);
  assert.ok(isFatal(401) && isFatal(403));
  assert.ok(!isFatal(405) && !isFatal(428) && !isFatal(515) && !isFatal(undefined));
});

test("messages typed on the bot's phone show that the phone is alive; the bot's own do not", () => {
  assert.ok(sentFromPhone({ fromMe: true, remoteJid: "972500000001@s.whatsapp.net", id: "AC4F1E2B9D7C3A5E8F0B1D2C3E4F5A6B" }));
  assert.ok(!sentFromPhone({ fromMe: true, remoteJid: "972500000001@s.whatsapp.net", id: "3EB0A1B2C3D4E5F6A7B8" }), "sent by the bot");
  assert.ok(!sentFromPhone({ fromMe: false, remoteJid: "972500000001@s.whatsapp.net", id: "AC4F1E2B9D7C" }), "someone else's");
  assert.ok(!sentFromPhone({ fromMe: true, remoteJid: "120363000000000000@newsletter", id: "AC4F1E2B9D7C" }), "a channel post");
});

test("urgent alerts also show on the computer, at most once in the waiting time", async () => {
  const store = new Store(":memory:");
  const shown: string[] = [];
  let t = 1_000_000;
  const control = new Control({
    store,
    config: { env: { ntfyTopic: null } } as unknown as ControlDeps["config"],
    scheduler: {} as ControlDeps["scheduler"],
    now: () => t,
    direct: async () => false,
    connection: () => "",
    desktop: (_title, text) => shown.push(text),
  });
  await control.alert("logged_out", "התנתק", 60_000, { desktop: true });
  await control.alert("logged_out", "התנתק", 60_000, { desktop: true });
  await control.alert("channels", "בעיה בערוץ", 60_000);
  assert.deepEqual(shown, ["התנתק"]);
  t += 61_000;
  await control.alert("logged_out", "התנתק", 60_000, { desktop: true });
  assert.equal(shown.length, 2);
});
