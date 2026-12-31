/**
 * מנהל ראשי (סופר־אדמין) + מנהלי משנה / עובדים.
 *
 * מנהל ראשי: SUPER_ADMIN_EMAIL / ADMIN_EMAIL / ברירת מחדל.
 * מנהלי משנה: ברירת מחדל בקוד + SECONDARY_ADMIN_EMAILS + מיילים שנוספו מהפאנל.
 * מיילים שהוסרו מהצוות (קבוע בקוד או מהפאנל) לא מקבלים גישת מנהל/עובד,
 * גם אם הם עדיין מופיעים ב-env או עם role=admin במסד.
 */

/** מייל מנהל־העל הקנוני */
export const DEFAULT_PRIMARY_ADMIN_EMAIL = 'millerbitoach@gmail.com';

/**
 * כתיב שגוי של מייל המנהל הראשי. אינו מנהל ואינו עובד.
 * גם אם במסד role=admin, החשבון נחסם ומורד ללקוח רגיל.
 */
export const REVOKED_ADMIN_ALIAS_EMAILS = ['millerbituach@gmail.com'];

/**
 * עובדים לשעבר — בלי גישת מנהל או עובד.
 * החשבונות עצמם נשארים כלקוחות רגילים.
 */
export const FORMER_STAFF_EMAILS = [
  'yudigruenberg@gmail.com',
  'lapidwoldenberg@gmail.com',
  'chanakapwork@gmail.com',
];

/** מיילים שמורדים ונחסמים כמו עובדים לשעבר, כולל הכתיב השגוי של המנהל */
export const DEMOTED_ACCOUNT_EMAILS = [...FORMER_STAFF_EMAILS, ...REVOKED_ADMIN_ALIAS_EMAILS];

/** מנהלי משנה הקבועים בקוד — תמיד מורשים, אלא אם הוסרו מהצוות */
export const DEFAULT_SECONDARY_ADMIN_EMAILS = [
  'abergelyuda7@gmail.com',
  'lioranwork770@gmail.com',
  'michalhezi2@gmail.com',
  'devora5785@gmail.com',
];

let extraSecondaryEmails = [];
let extraRevokedEmails = [];
let restoredStaffEmails = [];

function normalizeEmail(email) {
  return String(email == null ? '' : email)
    .trim()
    .toLowerCase();
}

function uniqueEmails(list) {
  return [...new Set((list || []).map(normalizeEmail).filter(Boolean))];
}

/** עדכון רשימות הצוות שנשמרו בפאנל (על חשבון המנהל הראשי) */
export function applyStaffAccessOverrides(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  extraSecondaryEmails = uniqueEmails(src.extraEmails);
  extraRevokedEmails = uniqueEmails(src.revokedEmails);
  restoredStaffEmails = uniqueEmails(src.restoredEmails);
}

export function getStaffAccessOverrides() {
  return {
    extraEmails: [...extraSecondaryEmails],
    revokedEmails: [...extraRevokedEmails],
    restoredEmails: [...restoredStaffEmails],
  };
}

/** מייל מנהל־העל הקנוני — מקור אמת לפעולות רגישות (מחיקת תיקים וכו') */
export function getSuperAdminEmail() {
  const raw = process.env.SUPER_ADMIN_EMAIL || process.env.ADMIN_EMAIL || DEFAULT_PRIMARY_ADMIN_EMAIL;
  const s = typeof raw === 'string' ? raw : String(raw || '');
  return s.trim().toLowerCase();
}

/** מיילי מנהל־העל: המייל המוגדר, וברירת המחדל אם היא עדיין המנהל */
export function getSuperAdminEmailAliases() {
  const primary = getSuperAdminEmail();
  const extras = [DEFAULT_PRIMARY_ADMIN_EMAIL].map(normalizeEmail).filter(Boolean);
  return [...new Set([primary, ...extras].filter(Boolean))];
}

export function isRevokedAdminAliasEmail(email) {
  const e = normalizeEmail(email);
  if (!e || isSuperAdminEmail(e)) return false;
  return REVOKED_ADMIN_ALIAS_EMAILS.includes(e);
}

export function isSuperAdminEmail(email) {
  const e = normalizeEmail(email);
  if (!e) return false;
  return getSuperAdminEmailAliases().includes(e);
}

export function isFormerStaffEmail(email) {
  return FORMER_STAFF_EMAILS.includes(normalizeEmail(email));
}

/** הוסר מהצוות: כתיב שגוי של המנהל, עובד לשעבר שלא הוחזר, או מייל שהמנהל הראשי הסיר */
export function isRevokedStaffEmail(email) {
  const e = normalizeEmail(email);
  if (!e || isSuperAdminEmail(e)) return false;
  if (isRevokedAdminAliasEmail(e)) return true;
  if (restoredStaffEmails.includes(e)) return false;
  if (FORMER_STAFF_EMAILS.includes(e)) return true;
  return extraRevokedEmails.includes(e);
}

/** רשימת מיילים של מנהלי משנה (בלי המנהל הראשי ובלי מי שהוסר) */
export function getSecondaryAdminEmails() {
  const fromDefaults = DEFAULT_SECONDARY_ADMIN_EMAILS.map(normalizeEmail).filter(Boolean);
  const raw = process.env.SECONDARY_ADMIN_EMAILS;
  const fromEnv =
    raw != null && String(raw).trim() !== ''
      ? String(raw)
          .split(',')
          .map((s) => normalizeEmail(s))
          .filter(Boolean)
      : [];
  return uniqueEmails([...fromDefaults, ...fromEnv, ...extraSecondaryEmails]).filter(
    (email) => !isSuperAdminEmail(email) && !isRevokedStaffEmail(email)
  );
}

export function isSecondaryAdminEmail(email) {
  const e = normalizeEmail(email);
  if (!e || isSuperAdminEmail(e) || isRevokedStaffEmail(e)) return false;
  return getSecondaryAdminEmails().includes(e);
}

/**
 * עריכת מלל והוספת אדם בתיק שכבר נשלח.
 * רק מנהל ראשי.
 */
export function canEditSubmittedFormText(email) {
  return isSuperAdminEmail(email);
}

/** תיקי לקוחות רגילים: מנהל ראשי וכל עובד פעיל */
export function canAccessInsuranceCases(email) {
  if (isRevokedStaffEmail(email)) return false;
  if (isSuperAdminEmail(email)) return true;
  return isSecondaryAdminEmail(email);
}

/** גישה לפאנל /api/admin — מנהל ראשי או משנה */
export function isAnyAdminPanelEmail(email) {
  if (isRevokedStaffEmail(email)) return false;
  return isSuperAdminEmail(email) || isSecondaryAdminEmail(email);
}

/** לתאימות קוד ישן — כל מי שמורשה בפאנל הניהול */
export function getAllowedAdminEmails() {
  const primaryAliases = getSuperAdminEmailAliases();
  const sec = getSecondaryAdminEmails();
  const all = [...primaryAliases, ...sec];
  return [...new Set(all)];
}

/** מורשה בפאנל ניהול */
export function isAllowedAdminEmail(email) {
  return isAnyAdminPanelEmail(email);
}

/**
 * האם החשבון נחשב צוות לפי מייל או role.
 * מייל שהוסר מהצוות לעולם לא נחשב מנהל, גם עם role=admin.
 */
export function accountHasStaffAccess(email, role) {
  if (isRevokedStaffEmail(email)) return false;
  if (isAnyAdminPanelEmail(email)) return true;
  return String(role || '')
    .trim()
    .toLowerCase() === 'admin';
}
