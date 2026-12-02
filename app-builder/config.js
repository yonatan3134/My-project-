// Supabase connection. Both values are public by design (they ship to every browser);
// the Row Level Security policies in supabase/schema.sql are what keep each user's data private.
// Never put the secret / service_role key here.
export const SUPABASE_URL = 'https://wkyytywpibqkhyysfrfy.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_zapBMHmGuMYUgI0BwkQ-uA_qXaz9Pdw';

// Shown in the "more messages" window: how people pay you for a message pack (write your own way to pay here).
// After they pay and send a request, you approve it in ⭐ → 🛠️ ניהול and the messages are added to them.
export const PREMIUM_BUY_TEXT = 'בוחרים חבילה ושולחים בקשה. המנהל יאשר אותה אחרי התשלום, וההודעות יתווספו לחשבון שלכם לבד.';
