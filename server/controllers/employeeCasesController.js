import { readUsers, findUserById, findUserByEmail } from '../models/User.js';
import {
  readEmployeeCases,
  findEmployeeCaseById,
  createEmployeeCase,
  updateEmployeeCasePaid,
  archivePaidEmployeeCases,
  normalizeEmployeeCaseCategory,
} from '../models/EmployeeCase.js';
import {
  isSuperAdminEmail,
  isSecondaryAdminEmail,
  getSecondaryAdminEmails,
  isRevokedStaffEmail,
} from '../utils/adminEmails.js';
import { ensureStaffAccessLoaded } from '../utils/staffAccessStore.js';
import { getInitials } from '../utils/initials.js';
import { isUserRoleAdmin } from '../components/constants.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function looksLikeUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

/** רק טבלה חסרה באמת — לא שגיאת CHECK או עמודה, שההודעה שלהן כוללת את שם הטבלה */
function isEmployeeCasesTableMissing(error) {
  const code = String(error?.code || '');
  if (code === '42P01' || code === 'PGRST205') return true;
  if (code === '23514' || code === '42703' || code === 'PGRST204') return false;
  const msg = String(error?.message || '').toLowerCase();
  return (
    msg.includes('could not find the table') ||
    (msg.includes('employee_cases') &&
      (msg.includes('does not exist') || msg.includes('schema cache')))
  );
}

/** שמות תצוגה קבועים לעובדים (לא כולל מנהל ראשי) */
const STAFF_DISPLAY_NAMES = {
  'abergelyuda7@gmail.com': 'יהודה אברגל',
  'lioranwork770@gmail.com': 'ליאור הלוי',
  'michalhezi2@gmail.com': 'מיכל',
  'devora5785@gmail.com': 'דבורה',
};

function staffDisplayName(email, fallbackName = '') {
  const e = String(email || '').trim().toLowerCase();
  if (STAFF_DISPLAY_NAMES[e]) return STAFF_DISPLAY_NAMES[e];
  return String(fallbackName || '').trim() || e;
}

function isLockedCase(employeeCase) {
  return employeeCase?.isArchived === true;
}

function enrichCase(employeeCase, user) {
  const email = user?.email || '';
  const name = staffDisplayName(email, user?.name || '');
  return {
    ...employeeCase,
    userName: name || email || '',
    userEmail: email || '',
    initials: getInitials(name || email || ''),
  };
}

/**
 * רשימת מנהלי משנה בלבד (בלי המנהל הראשי) עם הכייסים הפעילים שלהם.
 * GET /admin/employee-cases
 */
export const listEmployeeCases = async (req, res) => {
  try {
    await ensureStaffAccessLoaded();
    const [cases, users] = await Promise.all([readEmployeeCases({ includeArchived: false }), readUsers()]);
    const userById = new Map(users.map((u) => [String(u.id), u]));
    const userByEmail = new Map(
      users.map((u) => [String(u.email || '').trim().toLowerCase(), u])
    );

    /*
     * כל עובד שהוא מנהל משנה: גם המיילים הקבועים, וגם כל חשבון עם role=admin
     * (גם עובד שנוסף אחר כך) — בלי המנהל הראשי.
     * השם לתצוגה הוא השם השמור בחשבון, אלא אם יש שם קבוע למייל המוכר.
     */
    const managers = [];
    const seenEmails = new Set();
    const addManager = (email, user) => {
      const normalized = String(email || '').trim().toLowerCase();
      if (!normalized || seenEmails.has(normalized) || isSuperAdminEmail(normalized) || isRevokedStaffEmail(normalized)) return;
      seenEmails.add(normalized);
      const name = staffDisplayName(normalized, user?.name || '');
      const userId = user?.id != null ? String(user.id) : null;
      managers.push({
        /* לעולם לא מחזירים מייל כ-id (user_id הוא UUID) */
        id: userId,
        name,
        email: normalized,
        initials: getInitials(name || normalized),
        isPrimaryAdmin: false,
        userAccountMissing: !userId,
        cases: [],
      });
    };
    for (const email of getSecondaryAdminEmails()) {
      addManager(email, userByEmail.get(email));
    }
    for (const user of users) {
      if (!isUserRoleAdmin(user?.role)) continue;
      addManager(user?.email, user);
    }

    const managerByUserId = new Map();
    const managerByEmail = new Map();
    for (const m of managers) {
      managerByEmail.set(String(m.email).toLowerCase(), m);
      if (m.id && looksLikeUuid(m.id)) managerByUserId.set(String(m.id), m);
    }

    for (const c of cases) {
      const user = userById.get(String(c.userId));
      const email = String(user?.email || '').trim().toLowerCase();
      /* כייסים של המנהל הראשי לא מוצגים במעקב תשלומים לעובדים */
      if (isSuperAdminEmail(email)) continue;

      const enriched = enrichCase(c, user);
      const manager =
        managerByUserId.get(String(c.userId)) ||
        (email ? managerByEmail.get(email) : null);

      if (manager) {
        manager.cases.push(enriched);
      } else if (isSecondaryAdminEmail(email)) {
        /* fallback – לא אמור לקרות אם המייל ברשימה */
        const name = staffDisplayName(email, enriched.userName);
        const orphan = {
          id: c.userId,
          name,
          email,
          initials: getInitials(name),
          isPrimaryAdmin: false,
          cases: [enriched],
        };
        managers.push(orphan);
        managerByUserId.set(String(c.userId), orphan);
        managerByEmail.set(email, orphan);
      }
    }

    for (const m of managers) {
      m.cases.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      m.unpaidCount = m.cases.filter((c) => !c.isPaid).length;
      m.paidCount = m.cases.filter((c) => c.isPaid).length;
      m.casesCount = m.cases.length;
    }

    managers.sort((a, b) => {
      if (b.casesCount !== a.casesCount) return b.casesCount - a.casesCount;
      return String(a.name || a.email).localeCompare(String(b.name || b.email), 'he');
    });

    /*
     * מנהל ראשי רואה את כל העובדים.
     * עובד רואה רק את הכייסים והתשלומים של עצמו.
     */
    const viewerEmail = String(req.user?.email || '').trim().toLowerCase();
    const isPrimary = isSuperAdminEmail(viewerEmail);
    const visibleManagers = isPrimary
      ? managers
      : managers.filter((m) => m.email === viewerEmail);
    const visibleCases = visibleManagers.flatMap((m) => m.cases);
    const unpaidTotal = visibleCases.filter((c) => !c.isPaid).length;
    const paidPendingArchive = visibleCases.filter((c) => c.isPaid).length;

    return res.json({
      managers: visibleManagers,
      totals: {
        casesCount: visibleCases.length,
        unpaidCount: unpaidTotal,
        paidPendingArchive,
      },
      canManagePayouts: isPrimary,
    });
  } catch (error) {
    console.error('listEmployeeCases error:', error);
    if (isEmployeeCasesTableMissing(error)) {
      return res.status(503).json({
        error: 'טבלת employee_cases עדיין לא קיימת. הרץ את server/db/employee_cases_schema.sql ב-Supabase.',
        code: 'TABLE_MISSING',
      });
    }
    return res.status(500).json({ error: 'שגיאה בשליפת כייסי העובדים' });
  }
};

const WORK_TIME_FIELDS = [
  { key: 'documents', category: 'הגשת טפסים' },
  { key: 'interview', category: 'ראיונות' },
  { key: 'opening', category: 'פתיחת כייס' },
];

/** שעות ודקות מהטופס → דקות. ריק = לא למלא. ערך לא תקין = 'invalid' */
function readWorkMinutes(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0 || value > 24 * 60) return 'invalid';
    return value;
  }
  const hoursRaw = value.hours === '' || value.hours == null ? 0 : Number(value.hours);
  const minutesRaw = value.minutes === '' || value.minutes == null ? 0 : Number(value.minutes);
  if (!Number.isInteger(hoursRaw) || !Number.isInteger(minutesRaw)) return 'invalid';
  if (hoursRaw === 0 && minutesRaw === 0) return null;
  if (hoursRaw < 0 || hoursRaw > 24 || minutesRaw < 0 || minutesRaw > 59) return 'invalid';
  const total = hoursRaw * 60 + minutesRaw;
  if (total <= 0 || total > 24 * 60) return 'invalid';
  return total;
}

/**
 * מנהל רושם כייס חדש (שם בעל הכייס + קטגוריה, או זמני עבודה).
 * POST /admin/employee-cases  body: { ownerName | caseNumber, category?, times? }
 */
export const createEmployeeCaseEntry = async (req, res) => {
  try {
    const actorId = req.user?.id;
    if (!actorId) {
      return res.status(401).json({ error: 'משתמש לא מאומת' });
    }

    const caseNumber = String(req.body?.ownerName || req.body?.caseNumber || '').trim();
    if (!caseNumber) {
      return res.status(400).json({ error: 'חובה להזין שם בעל הכייס' });
    }

    const times = req.body?.times;
    const entries = [];
    if (times && typeof times === 'object') {
      for (const field of WORK_TIME_FIELDS) {
        const minutes = readWorkMinutes(times[field.key]);
        if (minutes === 'invalid') {
          return res.status(400).json({ error: 'זמן לא תקין. עד 24 שעות, ודקות בין 0 ל־59.' });
        }
        if (minutes) entries.push({ category: field.category, durationMinutes: minutes });
      }
    }

    if (entries.length === 0) {
      const category = normalizeEmployeeCaseCategory(req.body?.category);
      if (!category) {
        return res.status(400).json({
          error: 'נא למלא לפחות זמן אחד: הגשת מסמכים, ראיון או פתיחת כייס',
        });
      }
      entries.push({ category, durationMinutes: null });
    }

    const user = await findUserById(actorId);
    const created = [];
    for (const entry of entries) {
      const row = await createEmployeeCase({
        userId: actorId,
        caseNumber,
        category: entry.category,
        durationMinutes: entry.durationMinutes,
        isCompleted: true,
      });
      created.push(enrichCase(row, user));
    }

    return res.status(201).json({
      message: created.length > 1 ? `נרשמו ${created.length} זמני עבודה` : 'הכייס נרשם בהצלחה',
      case: created[0],
      cases: created,
    });
  } catch (error) {
    console.error('createEmployeeCaseEntry error:', error);
    if (error?.message === 'INVALID_CATEGORY') {
      return res.status(400).json({ error: 'קטגוריה לא תקינה' });
    }
    if (error?.message === 'MISSING_CASE_NUMBER') {
      return res.status(400).json({ error: 'חובה להזין שם בעל הכייס' });
    }
    if (isEmployeeCasesTableMissing(error)) {
      return res.status(503).json({
        error: 'טבלת employee_cases עדיין לא קיימת. הרץ את server/db/employee_cases_schema.sql ב-Supabase.',
        code: 'TABLE_MISSING',
      });
    }
    return res.status(500).json({ error: 'שגיאה ברישום הכייס' });
  }
};

/**
 * מנהל-על מסמן כייס כשולם / לא שולם (רק לפני ארכוב).
 * PATCH /admin/employee-cases/:id/paid  body: { isPaid: boolean }
 */
export const setEmployeeCasePaid = async (req, res) => {
  try {
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    if (!isSuperAdminEmail(actorEmail)) {
      return res.status(403).json({ error: 'רק מנהל המערכת הראשי יכול לשנות סטטוס תשלום' });
    }

    const { id } = req.params;
    const existing = await findEmployeeCaseById(id);
    if (!existing) {
      return res.status(404).json({ error: 'כייס לא נמצא' });
    }
    if (isLockedCase(existing)) {
      return res.status(403).json({
        error: 'הכייס נעול לאחר ארכוב – לא ניתן לשנות או למחוק אותו',
        code: 'CASE_LOCKED',
      });
    }

    const isPaid = req.body?.isPaid === true || req.body?.isPaid === 'true';
    const updated = await updateEmployeeCasePaid(id, {
      isPaid,
      paidAt: isPaid ? new Date().toISOString() : null,
    });

    const user = await findUserById(updated.userId);
    return res.json({
      message: isPaid ? 'הכייס סומן כשולם' : 'סימון התשלום בוטל',
      case: enrichCase(updated, user),
    });
  } catch (error) {
    console.error('setEmployeeCasePaid error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון סטטוס התשלום' });
  }
};

/**
 * מנהל-על מאפס/מארכב כייסים ששולמו של מנהל ספציפי (לא את כולם יחד).
 * POST /admin/employee-cases/reset-paid
 * Body: { userId: UUID } או { managerEmail } – חובה משתמש קיים ב-DB.
 */
export const resetPaidEmployeeCases = async (req, res) => {
  try {
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    if (!isSuperAdminEmail(actorEmail)) {
      return res.status(403).json({
        error: 'רק מנהל המערכת הראשי יכול לאפס/לארכב כייסים ששולמו',
      });
    }

    let userId = String(req.body?.userId || '').trim();
    const managerEmail = String(req.body?.managerEmail || '').trim().toLowerCase();

    /* אם נשלח מייל בטעות כ-userId – מנסים לפתור למשתמש; אחרת שגיאה ברורה */
    if (userId && !looksLikeUuid(userId)) {
      const maybeEmail = userId.includes('@') ? userId.toLowerCase() : '';
      const emailToResolve = managerEmail || maybeEmail;
      if (!emailToResolve) {
        return res.status(400).json({
          error: 'מזהה מנהל לא תקין. נדרש userId מסוג UUID.',
          code: 'INVALID_USER_ID',
        });
      }
      const byEmail = await findUserByEmail(emailToResolve);
      if (!byEmail?.id) {
        return res.status(400).json({
          error: `לא נמצא חשבון משתמש למנהל ${emailToResolve}. יש ליצור את המשתמש לפני איפוס.`,
          code: 'MANAGER_USER_MISSING',
        });
      }
      userId = String(byEmail.id);
    } else if (!userId && managerEmail) {
      const byEmail = await findUserByEmail(managerEmail);
      if (!byEmail?.id) {
        return res.status(400).json({
          error: `לא נמצא חשבון משתמש למנהל ${managerEmail}. יש ליצור את המשתמש לפני איפוס.`,
          code: 'MANAGER_USER_MISSING',
        });
      }
      userId = String(byEmail.id);
    }

    if (!userId || !looksLikeUuid(userId)) {
      return res.status(400).json({
        error: 'חובה לבחור מנהל לאיפוס עם userId תקין (UUID).',
        code: 'INVALID_USER_ID',
      });
    }

    const managerUser = await findUserById(userId);
    if (!managerUser) {
      return res.status(400).json({
        error: 'לא נמצא חשבון משתמש למנהל זה במערכת. יש ליצור/לקשר את המשתמש לפני איפוס.',
        code: 'MANAGER_USER_MISSING',
      });
    }

    const archived = await archivePaidEmployeeCases({ userId });
    return res.json({
      message:
        archived.length === 0
          ? 'אין כייסים ששולמו לאיפוס עבור מנהל זה'
          : `${archived.length} כייסים ששולמו של המנהל הועברו לארכיון וננעלו`,
      archivedCount: archived.length,
      archivedIds: archived.map((c) => c.id),
      userId,
    });
  } catch (error) {
    console.error('resetPaidEmployeeCases error:', error);
    return res.status(500).json({ error: 'שגיאה באיפוס הכייסים ששולמו' });
  }
};
