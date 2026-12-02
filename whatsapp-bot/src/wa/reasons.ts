/**
 * What a WhatsApp disconnect code means, in words the owner can act on.
 * Code 0 is the bot's own: the saved session is missing or unreadable.
 */

export const PHONE_WARN_DAYS = 10;
/** WhatsApp logs out linked devices when the main phone has not connected for this long */
export const PHONE_LIMIT_DAYS = 14;

export function explainDisconnect(code: number | undefined): string {
  switch (code) {
    case 0:
      return "קובץ החיבור של הבוט חסר או פגום (למשל אחרי הפסקת חשמל באמצע שמירה). צריך לחבר מחדש עם קוד.";
    case 401:
      return `וואטסאפ הוציאה את הבוט מהמכשירים המקושרים. הסיבה הנפוצה: הטלפון של מספר הבוט לא התחבר לוואטסאפ ${PHONE_LIMIT_DAYS} יום (חוק של וואטסאפ). סיבה אחרת: מישהו לחץ "התנתקות" על המכשיר בטלפון.`;
    case 403:
      return "וואטסאפ חסמה או הגבילה את מספר הבוט. פותחים את וואטסאפ בטלפון של הבוט ורואים מה כתוב שם.";
    case 405:
      return "וואטסאפ דחתה את גרסת החיבור. הבוט יבקש את הגרסה החדשה לבד; אם זה חוזר, מעדכנים את הבוט.";
    case 440:
      return "מכשיר אחר תפס את החיבור של הבוט. בודקים שהבוט לא רץ פעמיים (למשל גם במחשב וגם בטלפון).";
    case 500:
      return "קובץ החיבור נפגם. אם זה חוזר, מחברים מחדש עם קוד.";
    case 408:
    case 428:
    case 503:
    case 515:
      return "ניתוק רגיל של הרשת. הבוט מתחבר שוב לבד.";
    default:
      return "ניתוק מהרשת. הבוט מתחבר שוב לבד.";
  }
}

/** Codes that end the session: the bot cannot fix them by reconnecting. */
export function isFatal(code: number | undefined): boolean {
  return code === 401 || code === 403;
}

/** Message ids the bot (or WhatsApp Web) makes start with 3EB0; ids made on a phone do not. */
export function sentFromPhone(key: { fromMe?: boolean | null; remoteJid?: string | null; id?: string | null }): boolean {
  if (!key.fromMe || !key.id || !key.remoteJid) return false;
  if (key.remoteJid.endsWith("@newsletter") || key.remoteJid === "status@broadcast") return false;
  return !key.id.startsWith("3EB0");
}
