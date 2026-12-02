/** The settings website: one page, Hebrew, right to left. All data comes from /api/state. */
export const PAGE = `<!doctype html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>הבוט שלי</title>
<style>
  :root { --bg:#f4f1fb; --card:#fff; --ink:#1f1b2e; --muted:#6b6580; --brand:#7c3aed; --brand2:#ec4899; --ok:#16a34a; --bad:#dc2626; --warn:#d97706; --line:#e7e2f3; }
  @media (prefers-color-scheme: dark) { :root { --bg:#14111f; --card:#1e1a2e; --ink:#f1edfb; --muted:#a79fc2; --line:#2e2843; } }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,"Segoe UI",Arial,sans-serif; background:var(--bg); color:var(--ink); }
  header { background:linear-gradient(120deg,var(--brand),var(--brand2)); color:#fff; padding:22px 16px 46px; text-align:center; }
  header h1 { margin:0; font-size:26px; } header p { margin:6px 0 0; opacity:.9; }
  main { max-width:860px; margin:-30px auto 40px; padding:0 16px; display:grid; gap:16px; }
  .card { background:var(--card); border-radius:18px; padding:18px; box-shadow:0 4px 18px rgba(80,40,160,.08); border:1px solid var(--line); }
  .card h2 { margin:0 0 12px; font-size:19px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .stat { flex:1 1 120px; background:var(--bg); border-radius:14px; padding:12px; text-align:center; }
  .stat b { display:block; font-size:24px; } .stat span { color:var(--muted); font-size:13px; }
  label { display:block; font-size:14px; margin:10px 0 4px; color:var(--muted); }
  input, select, textarea { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:10px; font:inherit; background:var(--card); color:var(--ink); }
  textarea { min-height:60px; resize:vertical; }
  button { border:0; border-radius:12px; padding:11px 18px; font:inherit; font-weight:600; cursor:pointer; background:var(--brand); color:#fff; }
  button.light { background:var(--bg); color:var(--ink); border:1px solid var(--line); }
  button.danger { background:transparent; color:var(--bad); padding:6px 10px; }
  button:disabled { opacity:.5; cursor:default; }
  .pill { display:inline-block; padding:4px 10px; border-radius:99px; font-size:13px; font-weight:600; }
  .pill.ok { background:#dcfce7; color:#166534; } .pill.bad { background:#fee2e2; color:#991b1b; } .pill.warn { background:#fef3c7; color:#92400e; }
  .code { font-size:38px; letter-spacing:6px; font-weight:800; direction:ltr; text-align:center; background:var(--bg); border-radius:14px; padding:14px; margin:10px 0; }
  .hint { color:var(--muted); font-size:14px; line-height:1.5; }
  .ch { border:1px solid var(--line); border-radius:14px; padding:12px; margin-bottom:10px; }
  .ch .top { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .ch .top input[type=text] { flex:1; }
  .ch details { margin-top:6px; } .ch summary { cursor:pointer; color:var(--muted); font-size:14px; }
  .grid3 { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; } @media (max-width:600px) { .grid3 { grid-template-columns:1fr 1fr; } }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; } @media (max-width:600px) { .grid2 { grid-template-columns:1fr; } }
  #toast { position:fixed; bottom:20px; left:50%; transform:translateX(-50%); background:#1f1b2e; color:#fff; padding:12px 18px; border-radius:12px; display:none; z-index:9; }
  ul.events { margin:0; padding:0 18px 0 0; color:var(--muted); font-size:14px; }
  .ltr { direction:ltr; text-align:left; }
  .post { border-bottom:1px solid var(--line); padding:9px 0; display:flex; gap:8px; align-items:flex-start; }
  .post:last-child { border-bottom:0; }
  .post .t { flex:1; white-space:pre-wrap; word-break:break-word; font-size:15px; }
  .post small { color:var(--muted); display:block; }
  .grow { font-size:12px; font-weight:700; } .grow.up { color:var(--ok); } .grow.down { color:var(--bad); }
</style>
</head>
<body>
<header><h1>🤖 הבוט של הערוצים</h1><p id="sub">טוען...</p></header>
<main>
  <section class="card">
    <h2>מצב עכשיו</h2>
    <div class="row" id="stats"></div>
    <div class="row" style="margin-top:12px"><button id="pauseBtn" class="light"></button><button id="gradualBtn" class="light"></button></div>
    <p class="hint" id="gradualHint" style="margin:6px 0 0"></p>
    <ul class="events" id="events" style="margin-top:12px"></ul>
  </section>

  <section class="card">
    <h2>📢 הודעה לכל הערוצים</h2>
    <p class="hint">נשלחת כמו שכתבת לכל הערוצים שהבוט מנהל בהם (חוץ מערוצים עצורים), אחד אחרי השני, בהפרש של חצי דקה עד דקה.</p>
    <textarea id="bcText" placeholder="למשל: 🎉 הגענו ל-10,000 עוקבים בכל הערוצים! תודה לכולכם ❤️"></textarea>
    <div class="row" style="margin-top:8px"><button id="bcBtn">📢 לשלוח לכל הערוצים</button></div>
  </section>

  <section class="card">
    <h2>📹 ספריית סרטונים</h2>
    <p class="hint">סרטונים שמותר לך לפרסם: שלך, או של יוצרים שנתנו לך רשות. כל סרטון יוצא פעם אחת בכל ערוץ, תמיד עם הקרדיט. כמה פעמים הבוט משלב סרטון קובעים בניהול של כל ערוץ.</p>
    <label>קובצי וידאו (אפשר לבחור עד 20 בבת אחת)</label><input id="vFile" type="file" accept="video/*" multiple>
    <div class="grid2"><div><label>קרדיט (חובה, לכל הסרטונים שנבחרו)</label><input id="vCredit"></div><div><label>לאיזה ערוץ</label><select id="vTarget"></select></div></div>
    <label>כיתוב (לא חובה)</label><input id="vCaption" placeholder="ריק = כיתוב קצר אוטומטי">
    <label><input type="checkbox" id="vOk" style="width:auto"> יש לי רשות לפרסם את הסרטון הזה</label>
    <div class="row" style="margin-top:8px"><button id="vUpload">⬆️ להעלות</button><span class="hint" id="vMsg"></span></div>
    <div id="vList" style="margin-top:10px"></div>
  </section>

  <section class="card">
    <h2>🗓️ הודעה מתוזמנת</h2>
    <p class="hint">נכתבת עכשיו ויוצאת בדיוק בזמן שבוחרים, לערוץ אחד או לכולם.</p>
    <div class="grid2"><div><label>ערוץ</label><select id="schCh"></select></div><div><label>מתי</label><input id="schAt" type="datetime-local"></div></div>
    <label>ההודעה</label><textarea id="schText"></textarea>
    <div class="row" style="margin-top:8px"><button id="schBtn">🗓️ לתזמן</button></div>
    <div id="schList" style="margin-top:8px"></div>
  </section>

  <section class="card">
    <h2>📅 ספירה לאחור לאירועים</h2>
    <p class="hint">שבוע לפני האירוע, כל יום פוסט "עוד X ימים ל...", וביום עצמו "היום!". למשל עונה חדשה בבראול או גמר האח הגדול.</p>
    <div id="evList"></div>
    <div class="grid2"><div><label>שם האירוע</label><input id="evName" placeholder="למשל: העונה החדשה בבראול"></div><div><label>תאריך</label><input id="evDate" type="date"></div></div>
    <div class="grid2"><div><label>ערוץ</label><select id="evCh"></select></div><div><label>מאיזו שעה לפרסם</label><input id="evHour" type="number" min="0" max="23" value="17"></div></div>
    <label>טקסט נוסף (לא חובה)</label><input id="evText">
    <div class="row" style="margin-top:8px"><button class="light" id="evAdd">➕ להוסיף אירוע</button></div>
  </section>

  <section class="card" id="pendingCard" style="display:none">
    <h2>✅ מחכים לאישור שלך</h2>
    <p class="hint">בערוצים שבהם הפעלת "אישור לפני פרסום". ✅ = יפורסם בזמן הבא של הערוץ. 🗑 = נמחק.</p>
    <div id="pending"></div>
  </section>

  <section class="card">
    <h2>👀 הפוסטים הבאים</h2>
    <p class="hint">מה הבוט עומד לפרסם. פוסט שלא מתאים, מוחקים לפני שהוא יוצא.</p>
    <div class="row"><select id="qCh" style="flex:1"></select><button class="light" id="flushBtn">🚀 לשלוח עכשיו את כל התור</button></div>
    <div id="queue" style="margin-top:10px"></div>
  </section>

  <section class="card">
    <h2>📤 פורסמו לאחרונה</h2>
    <div id="recent"></div>
  </section>

  <section class="card">
    <h2>🚀 מצב צמיחה</h2>
    <p class="hint">מתאים את הבוט למה שעוזר לערוצים לגדול בוואטסאפ:</p>
    <ul class="hint" style="margin:0 0 12px;padding-right:18px">
      <li>יותר סקרים, סוג הפוסט שמקבל הכי הרבה תגובות</li>
      <li>פוסטים שמזמינים להגיב באימוג'י או לשלוח לחבר</li>
      <li>שקט בלילה (00:00-07:00), כשכולם ישנים</li>
      <li>פעם ביום כל ערוץ ממליץ על ערוץ אחר שלך, עם קישור</li>
    </ul>
    <button id="growthBtn"></button>
    <label style="margin-top:12px"><input type="checkbox" id="msBox" style="width:auto"> 🎉 לחגוג מספרים עגולים של עוקבים (100, 500, 1,000...) בפוסט בערוץ</label>
  </section>

  <section class="card">
    <h2>🧠 מודלים</h2>
    <p class="hint">הבוט עובר לבד למודל הבא ברשימה כשמודל לא זמין.</p>
    <div id="models"></div>
    <p class="hint" id="imgs" style="margin-top:10px"></p>
  </section>

  <section class="card">
    <h2>📱 חיבור לוואטסאפ</h2>
    <div id="wa"></div>
  </section>

  <section class="card">
    <h2>🔑 מפתח ומספרים</h2>
    <label>מפתח Gemini <span id="keyState"></span></label>
    <input id="geminiKey" type="password" class="ltr" placeholder="להשאיר ריק כדי לא לשנות" autocomplete="off">
    <div class="grid2">
      <div><label>המספר של הבוט (למשל 972501234567)</label><input id="botPhone" class="ltr" inputmode="numeric"></div>
      <div><label>המספר שלך, לפקודות ולדוחות</label><input id="ownerPhone" class="ltr" inputmode="numeric"></div>
    </div>
    <details style="margin-top:10px"><summary class="hint">עוד הגדרות (לא חובה)</summary>
      <label>שם להתראות באפליקציית ntfy</label><input id="ntfyTopic" class="ltr" placeholder="שם ארוך וקשה לניחוש">
      <label>מפתח Claude, כגיבוי כש-Gemini לא זמין <span id="claudeState"></span></label><input id="anthropicKey" type="password" class="ltr" placeholder="להשאיר ריק כדי לא לשנות" autocomplete="off">
      <label>Cloudflare לתמונות AI בחינם (Account ID) <span id="cfState"></span></label><input id="cfAccount" class="ltr" placeholder="להשאיר ריק כדי לא לשנות">
      <label>Cloudflare API Token</label><input id="cfToken" type="password" class="ltr" placeholder="להשאיר ריק כדי לא לשנות" autocomplete="off">
      <label>מפתח Pexels לרקעים <span id="pexelsState"></span></label><input id="pexelsKey" type="password" class="ltr" placeholder="להשאיר ריק כדי לא לשנות" autocomplete="off">
    </details>
    <div class="row" style="margin-top:14px"><button id="saveSettings">שמירה</button><span class="hint">אחרי שמירה הבוט מופעל מחדש (כ-10 שניות)</span></div>
  </section>

  <section class="card">
    <h2>📢 ערוצים</h2>
    <p class="hint">הבוט חייב להיות מנהל בכל ערוץ. הסדר כאן הוא הסדר שבו ערוצים נכנסים לפעולה בהתחלה ההדרגתית.</p>
    <details style="margin-bottom:12px"><summary>📋 הדבקת רשימה מעודכנת מוואטסאפ</summary>
      <p class="hint">מדביקים כאן את ההודעה עם הקישורים ("כדי לעקוב אחרי הערוץ ... ב-WhatsApp: https://..."). ערוצים קיימים שומרים את ההגדרות שלהם.</p>
      <textarea id="importText" style="min-height:90px" class="ltr"></textarea>
      <div class="row" style="margin-top:8px"><button class="light" id="importBtn">לעדכן את הרשימה</button></div>
    </details>
    <div id="channels"></div>
    <div class="row"><button class="light" id="recheckBtn">🔄 לבדוק שוב את כל הערוצים בוואטסאפ</button></div>
    <div class="row"><button class="light" id="addCh">➕ ערוץ חדש</button><button id="saveCh">שמירת הערוצים</button></div>
  </section>
</main>
<div id="toast"></div>
<script>
const MODES = { creative:"AI כותב חופשי (חידות, סקרים, בדיחות)", fandom:"מעריצים: סקרים + חדשות אמיתיות", news:"רק חדשות אמיתיות", invasion:"ערוץ הפלישה", off:"כבוי" };
let S = null, editing = false;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
function toast(t) { const el = $("toast"); el.textContent = t; el.style.display = "block"; clearTimeout(toast.t); toast.t = setTimeout(() => el.style.display = "none", 4000); }
async function post(path, body) {
  const r = await fetch(path, { method:"POST", headers:{ "Content-Type":"application/json", "X-Panel":"1" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("שגיאה " + r.status));
  return j;
}
function waitRestart(msg) {
  toast(msg + " הבוט מופעל מחדש...");
  editing = false;
  setTimeout(load, 9000); setTimeout(load, 16000);
}

function render() {
  const s = S;
  $("sub").textContent = s.connection === "open" ? "מחובר ופועל 24/7" : "צריך להשלים הגדרה";
  const pill = (ok, t) => '<span class="pill ' + (ok ? "ok" : "bad") + '">' + t + "</span>";
  $("stats").innerHTML = [
    ["וואטסאפ", s.connection === "open" ? "✅" : "❌"],
    ["פורסמו היום", s.today.sent],
    ["מחכים בתור", s.today.ready],
    ["ערוצים פעילים", s.activeChannels + "/" + s.postingChannels],
    ["עוקבים בסך הכול", s.channels.reduce((a, c) => a + (c.followers || 0), 0).toLocaleString("he-IL")],
    ["קריאות AI היום", s.usage.calls],
    ...(s.pendingTotal ? [["מחכים לאישור", s.pendingTotal]] : []),
  ].map(([t, v]) => '<div class="stat"><b>' + esc(v) + "</b><span>" + t + "</span></div>").join("");
  $("growthBtn").textContent = s.growth ? "✅ מצב צמיחה פועל · לכבות" : "🚀 להפעיל מצב צמיחה";
  $("growthBtn").className = s.growth ? "light" : "";
  $("gradualBtn").textContent = s.gradual ? "🐢 התחלה הדרגתית: פועלת · לכבות" : "🐢 התחלה הדרגתית: כבויה · להפעיל";
  $("gradualHint").textContent = s.gradual
    ? "בימים הראשונים רק חלק מהערוצים מפרסמים, ועד 4 פוסטים ביום בכל ערוץ. זה מוריד את הסיכון שוואטסאפ תחסום את המספר. כשהיא כבויה, כל הערוצים מפרסמים בקצב המלא."
    : "כל הערוצים מפרסמים בקצב המלא.";
  $("pauseBtn").textContent = s.paused ? "▶️ להחזיר את הפרסומים" : "⏸ לעצור את כל הפרסומים";
  $("recent").innerHTML = s.recent.length ? s.recent.map((r) =>
    '<div class="post"><div class="t">' + esc(r.text) + "<small>" + esc(r.channel) + " · " + new Date(r.at).toLocaleTimeString("he-IL", { hour:"2-digit", minute:"2-digit" }) + "</small></div></div>").join("")
    : '<p class="hint">עוד לא פורסם כלום.</p>';
  const qSel = $("qCh"), keep = qSel.value;
  const posting = s.channels.filter((c) => c.enabled && ["creative", "fandom", "news"].includes(c.mode));
  qSel.innerHTML = posting.map((c) => '<option value="' + esc(c.id) + '">' + esc(c.name) + " (" + c.ready + ")</option>").join("");
  if (keep && posting.some((c) => c.id === keep)) qSel.value = keep;
  if (!loadQueue.loaded) { loadQueue.loaded = true; loadQueue(); }
  $("pendingCard").style.display = s.pendingTotal ? "" : "none";
  $("msBox").checked = s.milestones;
  const chOpts = '<option value="all">📢 כל הערוצים</option>' + s.channels.filter((c) => c.enabled && c.mode !== "off").map((c) => '<option value="' + esc(c.id) + '">' + esc(c.name) + "</option>").join("");
  const VST = { processing: "⏳ מכין", ready: "✅ מוכן", error: "❌ שגיאה" };
  $("vList").innerHTML = s.videos.map((v) => '<div class="post"><div class="t">🎬 ' + esc(v.name) + "<small>" + VST[v.status] + (v.error ? " – " + esc(v.error) : "") +
    " · קרדיט: " + esc(v.credit) + " · " + esc(v.target === "all" ? "כל הערוצים" : ((s.channels.find((c) => c.id === v.target) || {}).name || v.target)) +
    (v.seconds ? " · " + v.seconds + " שנ׳" : "") + " · פורסם ב-" + v.posted + " ערוצים</small></div>" +
    (v.status === "ready" ? '<button class="light vsend" data-id="' + v.id + '" style="padding:6px 10px" title="לשלוח עכשיו">📤</button>' : "") +
    '<button class="danger vdel" data-id="' + v.id + '" title="למחוק">🗑</button></div>').join("") || '<p class="hint">אין עדיין סרטונים.</p>';
  document.querySelectorAll("#vList .vsend").forEach((b) => b.onclick = async () => { if (!confirm("לשלוח את הסרטון עכשיו לכל הערוצים שהוא מיועד להם?")) return; try { await post("/api/video-send", { id: b.dataset.id }); toast("📤 הסרטון בדרך"); } catch (e) { toast(e.message); } });
  document.querySelectorAll("#vList .vdel").forEach((b) => b.onclick = async () => { if (!confirm("למחוק את הסרטון מהספרייה?")) return; try { await post("/api/video-delete", { id: b.dataset.id }); load(); } catch (e) { toast(e.message); } });
  for (const id of ["schCh", "evCh", "vTarget"]) { const el = $(id), v = el.value; if (!el.dataset.filled || el.options.length !== s.channels.length + 1) { el.innerHTML = chOpts; el.dataset.filled = "1"; if (v) el.value = v; } }
  $("schList").innerHTML = s.scheduled.map((x) => '<div class="post"><div class="t">' + esc(x.text) + "<small>" + esc(x.channel) + " · " + new Date(x.at).toLocaleString("he-IL", { weekday:"short", day:"numeric", month:"numeric", hour:"2-digit", minute:"2-digit" }) + '</small></div><button class="danger" data-ids="' + x.ids.join(",") + '">🗑</button></div>').join("");
  document.querySelectorAll("#schList button").forEach((b) => b.onclick = async () => {
    try { for (const id of b.dataset.ids.split(",")) await post("/api/discard", { id: Number(id) }); toast("בוטל"); load(); } catch (e) { toast(e.message); }
  });
  $("evList").innerHTML = s.events.map((e, i) => '<div class="post"><div class="t">📅 ' + esc(e.name) + "<small>" + esc(e.date) + " · " + esc(e.channel === "all" ? "כל הערוצים" : (s.channels.find((c) => c.id === e.channel) || {}).name || e.channel) + " · מ-" + e.hour + ':00</small></div><button class="danger" data-i="' + i + '">🗑</button></div>').join("");
  document.querySelectorAll("#evList button").forEach((b) => b.onclick = async () => { const list = S.events.filter((_, i) => i !== Number(b.dataset.i)); try { await post("/api/events", { events: list }); load(); } catch (e) { toast(e.message); } });
  if (s.pendingTotal && s.pendingTotal !== loadPending.last) { loadPending.last = s.pendingTotal; loadPending(); }
  $("events").innerHTML = s.problems.map((p) => "<li>" + esc(p) + "</li>").join("");
  $("keyState").innerHTML = s.hasKey ? pill(true, "שמור") : pill(false, "חסר");
  $("claudeState").innerHTML = s.hasClaude ? pill(true, "שמור") : "";
  $("models").innerHTML = s.models.map((m, i) => '<div class="post"><div class="t ltr">' + (i + 1) + ". " + esc(m.name) +
    (m.problem ? '<small style="color:var(--bad)">' + esc(m.problem) + "</small>" : m.lastUsedAt ? "<small>עובד ✓</small>" : "<small>מוכן</small>") + "</div></div>").join("");
  const PN = { gemini:"Gemini", cloudflare:"Cloudflare", pollinations:"Pollinations (חינם)", horde:"AI Horde (חינם, איטי)" };
  $("imgs").innerHTML = "🎨 תמונות AI היום: " + s.images.today + " · שירותים לפי הסדר:<br>" +
    s.images.providers.map((p, i) => (i + 1) + ". " + PN[p.name] + ' – <span style="color:' + (p.status.startsWith("עובד") ? "var(--ok)" : p.status.startsWith("שגיאה") ? "var(--bad)" : "var(--muted)") + '">' + esc(p.status) + "</span>").join("<br>");
  $("cfState").innerHTML = s.hasCloudflare ? pill(true, "שמור") : "";
  $("pexelsState").innerHTML = s.hasPexels ? pill(true, "שמור") : "";

  let wa = "";
  if (s.connection === "open") wa = pill(true, "מחובר") + ' <span class="hint">הבוט מחובר ל-' + esc(s.botPhone) + "</span>";
  else if (s.pairingCode) wa = '<p>בטלפון של הבוט: וואטסאפ ← ⋮ ← <b>מכשירים מקושרים</b> ← <b>קישור מכשיר</b> ← <b>קישור באמצעות מספר טלפון</b>, ומקלידים:</p><div class="code">' + esc(s.pairingCode) + '</div><p class="hint">הקוד מתחלף אחרי כדקה. העמוד מתעדכן לבד.</p>';
  else if (s.linking) wa = '<p class="hint">מבקש קוד מוואטסאפ...</p>';
  else if (!s.linked) wa = (s.linkError ? '<p style="color:var(--bad)">' + esc(s.linkError) + "</p>" : "") + (s.botPhone
      ? '<p class="hint">הבוט עוד לא מחובר. לוחצים, ומקבלים קוד של 8 תווים להקליד בטלפון של הבוט.</p><button id="linkBtn">לקבל קוד חיבור</button>'
      : '<p class="hint">קודם ממלאים למטה את המספר של הבוט ושומרים.</p>');
  else wa = pill(false, "מתחבר מחדש...") + (s.waProblem ? '<p class="hint">' + esc(s.waProblem) + "</p>" : ' <span class="hint">' + esc(s.connection) + "</span>");
  const ph = s.phone;
  if (s.connection === "open" && ph && ph.days !== null) {
    const late = ph.days >= ph.warnDays;
    wa += '<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line)"><span class="pill ' + (late ? "bad" : ph.days >= 7 ? "warn" : "ok") + '">📱 הטלפון של מספר הבוט: ' + (ph.days === 0 ? "פעיל היום" : "נראה פעיל לפני " + ph.days + " ימים") + "</span>" +
      '<p class="hint">וואטסאפ מנתקת את הבוט אם הטלפון של מספר הבוט לא מתחבר לוואטסאפ ' + ph.limitDays + " יום. משאירים אותו דלוק, בטעינה ועם וויפיי, ופותחים בו את וואטסאפ לפחות פעם בשבוע." +
      (late ? ' <b style="color:var(--bad)">צריך לפתוח אותו עכשיו!</b>' : "") + "</p>" +
      '<button id="phoneBtn" class="light">✅ פתחתי עכשיו את וואטסאפ בטלפון של הבוט</button></div>';
  }
  if (s.lastLogout && !s.linkError) wa += '<p class="hint" style="margin-top:10px">⚠️ הניתוק האחרון (' + new Date(s.lastLogout.at).toLocaleString("he-IL", { day:"numeric", month:"numeric", hour:"2-digit", minute:"2-digit" }) + ", קוד " + esc(String(s.lastLogout.code ?? "?")) + "): " + esc(s.lastLogout.text) + "</p>";
  if (s.disconnects && s.disconnects.length) wa += '<details id="waLog" style="margin-top:8px"' + (document.querySelector("#waLog[open]") ? " open" : "") + '><summary class="hint">ניתוקים אחרונים (' + s.disconnects.length + ')</summary><div class="hint ltr" style="font-size:12px">' +
    s.disconnects.map((d) => esc(new Date(d.at).toLocaleString("he-IL", { day:"numeric", month:"numeric", hour:"2-digit", minute:"2-digit" }) + " · " + (d.code ?? "?") + " · " + d.reason)).join("<br>") + "</div></details>";
  $("wa").innerHTML = wa;
  if ($("phoneBtn")) $("phoneBtn").onclick = async () => { try { await post("/api/phone-seen"); toast("מעולה! הספירה התחילה מחדש"); load(); } catch (e) { toast(e.message); } };
  if ($("linkBtn")) $("linkBtn").onclick = async () => { try { await post("/api/link"); toast("מבקש קוד..."); setTimeout(load, 2500); } catch (e) { toast(e.message); } };

  if (!editing) {
    $("botPhone").value = s.botPhone || ""; $("ownerPhone").value = s.ownerPhone || ""; $("ntfyTopic").value = s.ntfyTopic || "";
    // the page refreshes every few seconds; never redraw the list while a channel's settings are open
    if (!document.querySelector(".ch details[open]")) renderChannels(s.channels);
  }
}

function renderChannels(list) {
  const dc = S.defaultCycle;
  $("channels").innerHTML = list.map((c, i) => {
    let status = "";
    if (c.mode !== "off" && c.enabled) {
      if (c.role === "OWNER" || c.role === "ADMIN") status = '<span class="pill ok">✓ מנהל</span>';
      else if (c.role) status = '<span class="pill bad">לא מנהל</span>';
      else if (S.connection === "open") status = '<span class="pill warn">לא נבדק</span>';
    }
    const opts = Object.entries(MODES).map(([k, v]) => '<option value="' + k + '"' + (k === c.mode ? " selected" : "") + ">" + v + "</option>").join("");
    const cy = c.cycle || {}, sp = c.special || {};
    const live = c.id && c.enabled && c.mode !== "off";
    return '<div class="ch" data-i="' + i + '" data-id="' + esc(c.id || "") + '">' +
      '<div class="top">' +
      (live ? '<button class="light run" style="padding:6px 10px" title="פועל / עצור">' + (c.paused ? "⏸ עצור" : "▶️ פועל") + "</button>" : "") +
      '<input type="text" class="name" value="' + esc(c.name) + '" placeholder="שם הערוץ">' + status +
      (c.followers != null ? '<span class="hint" title="עוקבים">👥 ' + c.followers.toLocaleString("he-IL") + "</span>" +
        (c.followersWeek ? '<span class="grow ' + (c.followersWeek > 0 ? "up" : "down") + '">' + (c.followersWeek > 0 ? "+" : "") + c.followersWeek + " בשבוע</span>" : "") : "") +
      (c.sentToday ? '<span class="hint">' + c.sentToday + " היום</span>" : "") +
      '<button class="danger del" title="מחיקה מהבוט">✕</button></div>' +
      (c.why ? '<div class="hint" style="margin:4px 0 0;color:' + (c.why.ok ? "var(--muted)" : "var(--bad)") + '">' + (c.why.ok ? "🟢 " : "🔴 ") + esc(c.why.status) +
        (c.why.next ? " · הפוסט הבא בסביבות " + new Date(c.why.next).toLocaleString("he-IL", { weekday:"short", hour:"2-digit", minute:"2-digit" }) : "") + "</div>" : "") +
      '<details' + (c.id ? "" : " open") + '><summary>⚙️ ניהול הערוץ</summary>' +
      '<label><input type="checkbox" class="en" style="width:auto"' + (c.enabled ? " checked" : "") + '> הבוט מנהל את הערוץ הזה</label>' +
      '<label>קישור לערוץ</label><input class="invite ltr" value="' + esc(!c.invite ? "" : c.invite.startsWith("http") ? c.invite : "https://whatsapp.com/channel/" + c.invite) + '" placeholder="https://whatsapp.com/channel/...">' +
      '<label>סוג</label><select class="mode">' + opts + "</select>" +
      '<label>על מה הערוץ (ה-AI כותב לפי זה)</label><textarea class="topic">' + esc(c.topic) + "</textarea>" +
      '<label>מילות חיפוש לחדשות אמיתיות, מופרדות בפסיק</label><input class="queries" value="' + esc((c.queries || []).join(", ")) + '">' +
      '<label>🎬 ערוצי יוטיוב: סרטון חדש שלהם יפורסם כאן עם קישור (למשל @BrawlStars, מופרדים בפסיק)</label><input class="yt ltr" value="' + esc((c.youtube || []).join(", ")) + '">' +
      '<h3 style="font-size:15px;margin:14px 0 0">⏰ כל כמה זמן</h3>' +
      '<p class="hint" style="margin:4px 0">ריק = ההגדרה הכללית (' + dc.postsPerBurst + " פוסטים, כל " + dc.intervalMinutes + " דק׳, ואז הפסקה של " + dc.pauseMinutes + " דק׳)</p>" +
      '<div class="grid3"><div><label>פוסטים ברצף</label><input class="cyB" type="number" min="1" value="' + esc(cy.postsPerBurst ?? "") + '"></div>' +
      '<div><label>דקות בין פוסטים</label><input class="cyI" type="number" min="5" value="' + esc(cy.intervalMinutes ?? "") + '"></div>' +
      '<div><label>דקות הפסקה</label><input class="cyP" type="number" min="0" value="' + esc(cy.pauseMinutes ?? "") + '"></div></div>' +
      '<label>מקסימום פוסטים ביום (ריק = בלי הגבלה מיוחדת)</label><input class="max" type="number" min="1" value="' + esc(c.maxPerDay ?? "") + '">' +
      (c.cap ? '<p class="hint" style="margin:4px 0">כרגע עד ' + c.cap + " ביום (כולל התחלה הדרגתית)</p>" : "") +
      '<h3 style="font-size:15px;margin:14px 0 0">⭐ הודעה מיוחדת</h3>' +
      '<div class="grid3"><div><label>כל כמה פוסטים</label><input class="spE" type="number" min="2" placeholder="למשל 3" value="' + esc(sp.every ?? "") + '"></div></div>' +
      '<label>טקסט קבוע שיישלח כמו שהוא (למשל "תעקבו ותזמינו חברים!")</label><textarea class="spT">' + esc(sp.text ?? "") + "</textarea>" +
      '<label>או: הוראה ל-AI (למשל "חידה קשה במיוחד" או "סקר על הדמות הכי אהובה")</label><textarea class="spP">' + esc(sp.prompt ?? "") + "</textarea>" +
      (live ? '<h3 style="font-size:15px;margin:14px 0 0">🛡️ אישור לפני פרסום</h3><label><input type="checkbox" class="appr" style="width:auto"' + (c.approve ? " checked" : "") + '> כל פוסט מחכה לאישור שלי באתר לפני שהוא יוצא</label>' : "") +
      (live ? '<label style="margin-top:10px">📹 סרטון מספריית הסרטונים אחרי כל <input type="number" class="vevery" min="0" max="50" style="width:70px;display:inline-block" value="' + (c.videoEvery ?? 4) + '"> פוסטים (0 = בלי)</label>' : "") +
      (live ? '<label style="margin-top:10px"><input type="checkbox" class="shab" style="width:auto"' + (c.shabbat ? " checked" : "") + '> 🕯️ לא לפרסם בשבת (משישי אחה"צ עד מוצאי שבת, בערך)</label>' : "") +
      '<h3 style="font-size:15px;margin:14px 0 0">📈 מה עובד בערוץ</h3>' + perfHtml(c.perf) +
      (live && S.knowledgeFiles.length ? '<h3 style="font-size:15px;margin:14px 0 0">📚 קובץ ידע לחידות</h3>' +
        '<p class="hint" style="margin:4px 0">כשבוחרים קובץ, רוב הפוסטים בערוץ הופכים לחידות, טריוויה ו"מי אני?" מתוך הקובץ, והתשובה יוצאת אחרי חצי שעה.</p>' +
        '<div class="row"><select class="kb" style="flex:1"><option value="">ללא</option>' +
        S.knowledgeFiles.map((k) => '<option value="' + esc(k.name) + '"' + (k.name === c.knowledge ? " selected" : "") + ">" + esc(k.title) + "</option>").join("") +
        "</select>" + S.knowledgeFiles.filter((k) => k.pdf).map((k) => '<a class="hint" target="_blank" href="/knowledge/' + esc(k.name) + '.pdf">📄 לפתוח את ' + esc(k.title) + "</a>").join(" ") + "</div>" : "") +
      (live ? '<h3 style="font-size:15px;margin:14px 0 0">⚡ לשלוח עכשיו</h3><div class="row"><select class="nowas" style="width:auto"><option value="post">פוסט</option><option value="quiz">🏆 בוחן (תשובה נכונה אחת)</option><option value="question">❓ שאלה (ניסיוני)</option></select><input class="nowp" value="חידה" style="flex:1;min-width:140px" placeholder="על מה, למשל: חידה / בראולרים / בדיחה"><button class="sendnow">⚡ שלח עכשיו</button></div><div class="nowres hint"></div>' : "") +
      (live ? '<h3 style="font-size:15px;margin:14px 0 0">🔍 ללמוד מהטלפון</h3><p class="hint" style="margin:4px 0">לסוגי פוסטים שהבוט עוד לא יודע לשלוח (שאלה, סטטוס): מפרסמים אחד כזה מהטלפון בערוץ הזה ולוחצים. הבוט קורא איך האפליקציה שלחה אותו ומעתיק את הצורה. במשך 10 דקות אחרי הלחיצה הוא גם רושם כל מה שוואטסאפ שולחת על ערוצים.</p><div class="row"><button class="light learn">🔍 ללמוד מהפוסטים האחרונים בערוץ</button></div><div class="learnres hint"></div>' : "") +
      (live ? '<div class="row" style="margin-top:12px"><button class="push">📣 לדחוף את הערוץ בכל הערוצים</button><button class="light test">🧪 לשלוח 6 פוסטי בדיקה</button></div><div class="testres hint"></div>' : "") +
      "</details></div>";
  }).join("");
  document.querySelectorAll(".ch .del").forEach((b) => b.onclick = () => {
    if (!confirm("למחוק את הערוץ מהבוט? (הערוץ עצמו בוואטסאפ לא נמחק)")) return;
    editing = true; b.closest(".ch").remove();
  });
  document.querySelectorAll(".ch .run").forEach((b) => b.onclick = async () => {
    const id = b.closest(".ch").dataset.id, c = S.channels.find((x) => x.id === id);
    try { await post("/api/channel-pause", { id, paused: !c.paused }); c.paused = !c.paused; b.textContent = c.paused ? "⏸ עצור" : "▶️ פועל"; toast(c.paused ? "הערוץ נעצר" : "הערוץ פועל"); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll(".ch .appr").forEach((b) => b.onchange = async () => {
    const id = b.closest(".ch").dataset.id;
    try { await post("/api/approve-mode", { id, on: b.checked }); toast(b.checked ? "מעכשיו כל פוסט בערוץ מחכה לאישור שלך" : "הערוץ מפרסם לבד"); } catch (e) { toast(e.message); b.checked = !b.checked; }
  });
  document.querySelectorAll(".ch .test").forEach((b) => b.onclick = async () => {
    const box = b.closest(".ch"), out = box.querySelector(".testres");
    if (!confirm("לשלוח עכשיו 6 הודעות בדיקה (טקסט, סקר, בוחן, שאלה, תמונה, סרטון) לערוץ הזה? העוקבים יראו אותן.")) return;
    b.disabled = true; out.textContent = "שולח... (עד דקה)";
    try {
      const r = await fetch("/api/test", { method:"POST", headers:{ "Content-Type":"application/json", "X-Panel":"1" }, body: JSON.stringify({ id: box.dataset.id }) });
      const j = await r.json();
      out.innerHTML = j.error ? '<span style="color:var(--bad)">' + esc(j.error) + "</span>" :
        j.results.map((x) => (x.ok ? "✅ " : "❌ ") + esc(x.kind) + (x.ok ? "" : " – " + esc(x.error || ""))).join("<br>") +
        "<br>עכשיו פותחים את הערוץ בטלפון ובודקים מה באמת הופיע. מה שסומן ✅ ולא מופיע, וואטסאפ לא הציגה.";
    } catch (e) { out.textContent = e.message; }
    b.disabled = false;
  });
  document.querySelectorAll(".ch .vevery").forEach((el) => el.onchange = async () => {
    const id = el.closest(".ch").dataset.id;
    try { await post("/api/video-every", { id, every: Number(el.value) }); toast(Number(el.value) ? "📹 סרטון אחרי כל " + el.value + " פוסטים" : "בלי סרטונים מהספרייה בערוץ הזה"); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll(".ch .shab").forEach((b) => b.onchange = async () => {
    const id = b.closest(".ch").dataset.id;
    try { await post("/api/shabbat", { id, on: b.checked }); toast(b.checked ? "🕯️ הערוץ לא יפרסם בשבת" : "הערוץ יפרסם גם בשבת"); } catch (e) { toast(e.message); b.checked = !b.checked; }
  });
  document.querySelectorAll(".ch .kb").forEach((sel) => sel.onchange = async () => {
    const id = sel.closest(".ch").dataset.id;
    try { await post("/api/knowledge", { id, file: sel.value }); const c = S.channels.find((x) => x.id === id); if (c) c.knowledge = sel.value; toast(sel.value ? "📚 מעכשיו הערוץ כותב חידות מהקובץ" : "הערוץ חזר לכתוב כרגיל"); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll(".ch .sendnow").forEach((b) => b.onclick = async () => {
    const box = b.closest(".ch"), out = box.querySelector(".nowres");
    b.disabled = true; out.textContent = "ה-AI כותב... (עד חצי דקה)";
    try {
      const r = await fetch("/api/send-now", { method:"POST", headers:{ "Content-Type":"application/json", "X-Panel":"1" }, body: JSON.stringify({ id: box.dataset.id, prompt: box.querySelector(".nowp").value, as: box.querySelector(".nowas").value }) });
      const j = await r.json();
      out.innerHTML = j.error ? '<span style="color:var(--bad)">' + esc(j.error) + "</span>" : "✅ יוצא לערוץ תוך דקה: " + esc(j.text);
    } catch (e) { out.textContent = e.message; }
    b.disabled = false;
  });
  document.querySelectorAll(".ch .learn").forEach((b) => b.onclick = async () => {
    const box = b.closest(".ch"), out = box.querySelector(".learnres");
    b.disabled = true; out.textContent = "קורא מהערוץ...";
    try {
      const r = await fetch("/api/learn", { method:"POST", headers:{ "Content-Type":"application/json", "X-Panel":"1" }, body: JSON.stringify({ id: box.dataset.id }) });
      const j = await r.json();
      if (j.error) out.innerHTML = '<span style="color:var(--bad)">' + esc(j.error) + "</span>";
      else {
        const cap = await (await fetch("/api/capture", { cache:"no-store" })).json();
        out.innerHTML = (j.learned.length ? "✅ נלמד: " + esc(j.learned.join(", ")) + (j.learned.includes("question") ? ". מעכשיו הבוט שולח שאלות בדיוק בצורה הזו." : "") : "לא נמצא סוג פוסט חדש בפוסטים האחרונים.") +
          "<br>הפוסטים האחרונים: " + j.posts.map((p) => esc(p.kind) + (p.type ? " (" + esc(p.type) + ")" : "")).join(" · ") +
          '<details><summary>פרטים מלאים (לצילום מסך)</summary><pre class="ltr" style="white-space:pre-wrap;font-size:11px;max-height:300px;overflow:auto">' + esc(JSON.stringify(cap, null, 1)) + "</pre></details>";
      }
    } catch (e) { out.textContent = e.message; }
    b.disabled = false;
  });
  document.querySelectorAll(".ch .push").forEach((b) => b.onclick = async () => {
    const id = b.closest(".ch").dataset.id, c = S.channels.find((x) => x.id === id);
    const msg = prompt("📣 הודעה שתישלח בכל הערוצים האחרים עם קישור ל-" + c.name + "\\n(להשאיר ריק להודעה מוכנה)", "");
    if (msg === null) return;
    try { await post("/api/push", { id, message: msg }); toast("📣 נשלח לתור. ההודעות ייצאו אחת-אחת ב-20 הדקות הקרובות"); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll(".ch input, .ch select, .ch textarea").forEach((el) => el.addEventListener("input", () => editing = true));
}

const KIND_NAMES = { text:"טקסט", poll:"סקר", image:"תמונה", video:"סרטון" };
function perfHtml(perf) {
  const rows = Object.entries(perf || {}).filter(([, p]) => p && p.n > 0).sort((a, b) => b[1].avg - a[1].avg);
  if (!rows.length) return '<p class="hint" style="margin:4px 0">עוד אין נתונים. הבוט בודק כל שעה כמה תגובות וצפיות קיבל כל פוסט.</p>';
  return '<p class="hint" style="margin:4px 0">ממוצע תגובות לפוסט ב-30 הימים האחרונים. הבוט כותב יותר ממה שמצליח.</p>' +
    rows.map(([k, p]) => '<div class="hint">' + (KIND_NAMES[k] || k) + ": ❤️ " + p.avg.toFixed(1) + " · 👁 " + Math.round(p.views) + " (" + p.n + " פוסטים)</div>").join("");
}

function collectChannels() {
  const n = (el, sel) => el.querySelector(sel).value.trim();
  return [...document.querySelectorAll(".ch")].map((el) => ({
    id: el.dataset.id || null,
    name: n(el, ".name"),
    invite: n(el, ".invite"),
    mode: el.querySelector(".mode").value,
    topic: n(el, ".topic"),
    queries: n(el, ".queries").split(",").map((q) => q.trim()).filter(Boolean),
    youtube: n(el, ".yt").split(",").map((q) => q.trim()).filter(Boolean),
    enabled: el.querySelector(".en").checked,
    maxPerDay: n(el, ".max"),
    cycle: n(el, ".cyB") && n(el, ".cyI") ? { postsPerBurst: n(el, ".cyB"), intervalMinutes: n(el, ".cyI"), pauseMinutes: n(el, ".cyP") || 0 } : null,
    special: n(el, ".spE") ? { every: n(el, ".spE"), text: n(el, ".spT"), prompt: n(el, ".spP") } : null,
  }));
}

/** Reads the "to follow the channel X on WhatsApp: link" lines WhatsApp produces when sharing channels. */
function importList() {
  const text = $("importText").value;
  const re = /(?:הערוץ|channel)\\s+(.+?)\\s+(?:ב-|on )WhatsApp:?\\S*\\s*https:\\/\\/whatsapp\\.com\\/channel\\/([A-Za-z0-9]+)/g;
  const found = [];
  for (const m of text.matchAll(re)) found.push({ name: m[1].replace(/[​-‏]/g, "").trim(), invite: m[2] });
  if (found.length === 0) {
    for (const m of text.matchAll(/https:\\/\\/whatsapp\\.com\\/channel\\/([A-Za-z0-9]+)/g)) found.push({ name: "", invite: m[1] });
  }
  if (found.length === 0) { toast("לא מצאתי קישורים לערוצים בטקסט"); return; }
  const current = collectChannels();
  const byInvite = new Map(current.map((c) => [c.invite.replace(/^.*channel\\//, ""), c]));
  const keep = new Set(found.map((f) => f.invite));
  const removed = current.filter((c) => c.id && !keep.has(c.invite.replace(/^.*channel\\//, "")));
  const added = found.filter((f) => !byInvite.has(f.invite));
  let list = found.map((f) => {
    const old = byInvite.get(f.invite);
    if (old) return { ...old, name: f.name || old.name };
    return { id: null, name: f.name || "ערוץ חדש", invite: "https://whatsapp.com/channel/" + f.invite, mode: "creative", topic: f.name, queries: [], youtube: [], enabled: true };
  });
  if (removed.length && !confirm("ברשימה החדשה חסרים " + removed.length + " ערוצים:\\n" + removed.map((r) => "• " + r.name).join("\\n") + "\\n\\nלהסיר אותם מהבוט?")) {
    list = list.concat(removed);
  }
  editing = true;
  renderChannels(list);
  toast("נמצאו " + found.length + " ערוצים, " + added.length + " חדשים. בודקים ולוחצים \\"שמירת הערוצים\\"");
}

$("importBtn").onclick = importList;
$("addCh").onclick = () => {
  editing = true;
  const list = collectChannels();
  list.push({ id: null, name: "", invite: "", mode: "creative", topic: "", queries: [], youtube: [], enabled: true });
  renderChannels(list);
  window.scrollTo(0, document.body.scrollHeight);
};
$("saveCh").onclick = async () => {
  try { await post("/api/channels", { channels: collectChannels() }); waitRestart("הערוצים נשמרו."); } catch (e) { toast(e.message); }
};
$("saveSettings").onclick = async () => {
  const body = { botPhone: $("botPhone").value, ownerPhone: $("ownerPhone").value, ntfyTopic: $("ntfyTopic").value };
  if ($("geminiKey").value.trim()) body.geminiKey = $("geminiKey").value.trim();
  if ($("pexelsKey").value.trim()) body.pexelsKey = $("pexelsKey").value.trim();
  if ($("anthropicKey").value.trim()) body.anthropicKey = $("anthropicKey").value.trim();
  if ($("cfAccount").value.trim()) body.cfAccount = $("cfAccount").value.trim();
  if ($("cfToken").value.trim()) body.cfToken = $("cfToken").value.trim();
  try { await post("/api/settings", body); $("geminiKey").value = ""; $("pexelsKey").value = ""; $("anthropicKey").value = ""; waitRestart("נשמר."); } catch (e) { toast(e.message); }
};
["botPhone", "ownerPhone", "ntfyTopic"].forEach((id) => $(id).addEventListener("input", () => editing = true));
$("growthBtn").onclick = async () => { try { await post("/api/growth", { on: !S.growth }); toast(S.growth ? "מצב צמיחה כבוי" : "מצב צמיחה הופעל 🚀"); load(); } catch (e) { toast(e.message); } };
$("gradualBtn").onclick = async () => {
  if (S.gradual && !confirm("לכבות את ההתחלה ההדרגתית? כל הערוצים יתחילו לפרסם בקצב המלא, וזה מעלה את הסיכון שוואטסאפ תחסום את מספר הבוט.")) return;
  try { await post("/api/gradual", { on: !S.gradual }); load(); } catch (e) { toast(e.message); }
};
$("pauseBtn").onclick = async () => { try { await post("/api/pause", { paused: !S.paused }); load(); } catch (e) { toast(e.message); } };

async function loadQueue() {
  const id = $("qCh").value;
  if (!id) { $("queue").innerHTML = ""; return; }
  try {
    const r = await fetch("/api/queue?channel=" + encodeURIComponent(id), { cache:"no-store" });
    const list = await r.json();
    $("queue").innerHTML = list.length ? list.map((p) =>
      '<div class="post"><div class="t">' + esc(p.text) + '</div><button class="light ed" data-id="' + p.id + '" data-kind="' + esc(p.kind) + '" title="לערוך" style="padding:6px 10px">✏️</button><button class="danger" data-id="' + p.id + '" title="למחוק">🗑</button></div>').join("")
      : '<p class="hint">אין כרגע פוסטים בתור. הבוט כותב חדשים תוך כמה דקות.</p>';
    document.querySelectorAll("#queue .ed").forEach((b) => b.onclick = async (ev) => {
      ev.stopPropagation();
      const cur = b.closest(".post").querySelector(".t").textContent;
      const isPoll = b.dataset.kind === "poll";
      const t = prompt(isPoll ? "עריכת סקר. כותבים: שאלה | תשובה 1 | תשובה 2" : "עריכת הפוסט:", isPoll ? "" : cur);
      if (t === null) return;
      try { await post("/api/edit", { id: Number(b.dataset.id), text: t }); toast("נשמר ✏️"); loadQueue(); } catch (e) { toast(e.message); }
    });
    document.querySelectorAll("#queue button.danger[data-id]").forEach((b) => b.onclick = async () => {
      try { await post("/api/discard", { id: Number(b.dataset.id) }); b.closest(".post").remove(); toast("נמחק"); } catch (e) { toast(e.message); }
    });
  } catch { $("queue").innerHTML = '<p class="hint">לא הצלחתי לטעון</p>'; }
}
$("qCh").onchange = loadQueue;
["vCredit", "vCaption"].forEach((id) => $(id).addEventListener("input", () => editing = true));
$("vUpload").onclick = async () => {
  const files = [...$("vFile").files];
  if (!files.length) { toast("בחר קובץ וידאו"); return; }
  if (files.length > 20) { toast("עד 20 סרטונים בכל פעם"); return; }
  if (!$("vCredit").value.trim()) { toast("צריך קרדיט"); return; }
  if (!$("vOk").checked) { toast("צריך לאשר שיש לך רשות לפרסם"); return; }
  $("vUpload").disabled = true;
  let ok = 0;
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    $("vMsg").textContent = "מעלה " + (i + 1) + " מתוך " + files.length + ": " + f.name + " (" + Math.round(f.size / 1048576) + "MB)";
    const q = new URLSearchParams({ name: f.name, credit: $("vCredit").value.trim(), caption: $("vCaption").value.trim(), target: $("vTarget").value });
    try {
      const r = await fetch("/api/video-upload?" + q, { method:"POST", headers:{ "X-Panel":"1", "Content-Type":"application/octet-stream" }, body: f });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "שגיאה");
      ok++;
    } catch (e) { failed.push(f.name + ": " + e.message); }
  }
  $("vMsg").textContent = "✅ הועלו " + ok + " מתוך " + files.length + ". הבוט מכין אותם לוואטסאפ אחד אחרי השני." + (failed.length ? " ❌ " + failed.join(" · ") : "");
  $("vFile").value = ""; $("vCaption").value = ""; $("vOk").checked = false; editing = false; load();
  $("vUpload").disabled = false;
};
$("msBox").onchange = async () => { try { await post("/api/milestones", { on: $("msBox").checked }); } catch (e) { toast(e.message); } };
$("recheckBtn").onclick = async () => { try { await post("/api/recheck"); toast("🔄 הבוט בודק את כל הערוצים מחדש. זה לוקח דקה-שתיים"); } catch (e) { toast(e.message); } };
["schText", "schAt", "evName", "evDate", "evText", "evHour"].forEach((id) => $(id).addEventListener("input", () => editing = true));
$("schBtn").onclick = async () => {
  const at = new Date($("schAt").value).getTime();
  try { await post("/api/schedule", { channel: $("schCh").value, at, text: $("schText").value }); $("schText").value = ""; editing = false; toast("🗓️ תוזמן"); load(); } catch (e) { toast(e.message); }
};
$("evAdd").onclick = async () => {
  const ev = { name: $("evName").value, date: $("evDate").value, channel: $("evCh").value, hour: Number($("evHour").value || 17), text: $("evText").value };
  if (!ev.name || !ev.date) { toast("צריך שם ותאריך"); return; }
  try { await post("/api/events", { events: S.events.concat([ev]) }); $("evName").value = ""; $("evText").value = ""; editing = false; toast("📅 נוסף"); load(); } catch (e) { toast(e.message); }
};
$("bcText").addEventListener("input", () => editing = true);
$("bcBtn").onclick = async () => {
  const text = $("bcText").value.trim();
  if (!text) { toast("כתוב קודם הודעה"); return; }
  const n = S.channels.filter((c) => c.enabled && c.mode !== "off" && (c.role === "OWNER" || c.role === "ADMIN") && !c.paused).length;
  if (!confirm("לשלוח את ההודעה הזו ל-" + n + " ערוצים?\\n\\n" + text)) return;
  try { await post("/api/broadcast", { text }); $("bcText").value = ""; editing = false; toast("📢 ההודעה בדרך לכל הערוצים"); } catch (e) { toast(e.message); }
};
$("flushBtn").onclick = async () => {
  const id = $("qCh").value, c = S.channels.find((x) => x.id === id);
  if (!id || !confirm("לשלוח עכשיו את כל " + (c ? c.ready : "") + " הפוסטים שבתור של " + (c ? c.name : "") + "? הם ייצאו אחד אחרי השני, בהפרש של חצי דקה עד דקה.")) return;
  try { await post("/api/flush", { id }); toast("🚀 התור בדרך לערוץ"); setTimeout(loadQueue, 1500); } catch (e) { toast(e.message); }
};

async function loadPending() {
  try {
    const list = await (await fetch("/api/pending", { cache:"no-store" })).json();
    $("pending").innerHTML = list.map((p) =>
      '<div class="post"><div class="t">' + esc(p.text) + "<small>" + esc(p.channel) + (p.special ? " · ⭐ מיוחדת" : "") + "</small></div>" +
      '<button class="light ok" data-id="' + p.id + '" title="לאשר" style="padding:6px 10px">✅</button>' +
      '<button class="danger no" data-id="' + p.id + '" title="למחוק">🗑</button></div>').join("") || '<p class="hint">אין</p>';
    document.querySelectorAll("#pending .ok").forEach((b) => b.onclick = async () => {
      try { await post("/api/approve", { id: Number(b.dataset.id) }); b.closest(".post").remove(); toast("אושר ✅"); } catch (e) { toast(e.message); }
    });
    document.querySelectorAll("#pending .no").forEach((b) => b.onclick = async () => {
      try { await post("/api/discard", { id: Number(b.dataset.id) }); b.closest(".post").remove(); toast("נמחק"); } catch (e) { toast(e.message); }
    });
  } catch { }
}

async function load() {
  try {
    const r = await fetch("/api/state", { cache:"no-store" });
    if (!r.ok) throw new Error();
    S = await r.json(); render();
  } catch { $("sub").textContent = "הבוט לא עונה כרגע (אולי באמצע הפעלה מחדש)"; }
}
load();
// the numbers refresh every few seconds; while you type, the fields you are editing are left alone
setInterval(load, 4000);
setInterval(loadQueue, 30000);
setInterval(() => { if (S && S.pendingTotal) loadPending(); }, 30000);
</script>
</body>
</html>`;
