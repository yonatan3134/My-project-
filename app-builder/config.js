// Supabase connection. Both values are public by design (they ship to every browser);
// the Row Level Security policies in supabase/schema.sql are what keep each user's data private.
// Never put the secret / service_role key here.
export const SUPABASE_URL = 'https://wkyytywpibqkhyysfrfy.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_zapBMHmGuMYUgI0BwkQ-uA_qXaz9Pdw';

// Shown in the "buy premium credits" window: how people can buy a code from you.
export const PREMIUM_BUY_TEXT = 'כדי לקנות קרדיטים ל-AI המשודרג, פנו למנהל האתר ותקבלו קוד.';
