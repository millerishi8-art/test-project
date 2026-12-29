/**
 * חישוב תאריך חידוש לכייס — תואם ל־client/src/utils/caseProcessingStages.js
 */

const STAGE_LABEL_BY_NUMBER = {
  1: 'נפתחה בקשה',
  2: 'הגשת טפסים',
  3: 'נעשה ראיון',
  4: 'הכייס סגור',
  5: 'הכייס אושר',
  6: 'אימות מסמכים',
};

const LEGACY_STAGE_LABELS_HE = {
  'הוגשו טפסים': 2,
  'נפתחה הבקשה באתר מחכה לראיון אישי': 1,
  'נפתח הבקשה באתר מחכה לראיון אישי': 1,
  'נעשה ראיון מחכה להגשת טפסים': 3,
  'הוגשו טפסים מחכה לאישור הממשלה': 2,
  'הממשלה סגרה את הכייס': 4,
  'אושר על ידי הממשלה': 5,
};

export function isCreditAgreementCase(c) {
  return (
    String(c?.benefitType || '').toLowerCase() === 'credit_agreement' ||
    c?.personalDetails?.form === 'credit_agreement'
  );
}

function explicitStageNumberFromLabel(label) {
  const d = String(label || '').trim();
  if (!d) return 0;
  for (const [num, text] of Object.entries(STAGE_LABEL_BY_NUMBER)) {
    if (d === text) return Number(num);
  }
  return LEGACY_STAGE_LABELS_HE[d] || 0;
}

export function getProcessingStageNumber(c) {
  if (!c) return 0;
  const marked = explicitStageNumberFromLabel(c.detailedAdminStatus);
  if (marked) return marked;

  const s = (c.status || '').toLowerCase();
  if (s === 'approved') return 5;
  if (s === 'closed' || s === 'rejected') return 4;
  if (s === 'submitted') return 0;
  if (s === 'pending') return 1;
  return 0;
}

function isGovernmentFinalDecision(c) {
  if (!c) return false;
  const n = getProcessingStageNumber(c);
  return n === 4 || n === 5;
}

/** יופיע במסלול חידוש עד מחיקת התיק, או אחרי שנקבע לו תאריך בכפתור החידוש */
export function isOnSixMonthRenewalTrack(c) {
  if (!c) return false;
  if (isCreditAgreementCase(c)) return false;
  if (c.futureRenewalScheduled === true) return true;
  if (c.adminConfirmedCompleted) return true;
  return isGovernmentFinalDecision(c);
}

export function caseProcessStartedAt(c) {
  const raw = c?.processStartedAt || c?.processingTimerStartedAt || '';
  const time = new Date(raw).getTime();
  if (!time || Number.isNaN(time)) return '';
  return new Date(time).toISOString();
}

export function explicitCaseRenewalDate(c) {
  if (c?.futureRenewalScheduled === true && c?.renewalDate) return c.renewalDate;
  const approved = String(c?.approvedBenefits?.renewalDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(approved)) {
    return approved.length === 10 ? `${approved}T12:00:00.000Z` : approved;
  }
  return '';
}

export function effectiveCaseRenewalDate(c) {
  const explicit = explicitCaseRenewalDate(c);
  if (explicit) return explicit;
  const start = caseProcessStartedAt(c);
  if (!start) return '';
  const date = new Date(start);
  date.setMonth(date.getMonth() + 6);
  return date.toISOString();
}

/** YYYY-MM-DD לפי לוח ישראל, בלי 01.01.1970 לתאריך ריק */
export function renewalYmdIsrael(value) {
  if (value == null || value === '') return '';
  const date = new Date(value);
  const time = date.getTime();
  if (!time || Number.isNaN(time)) return '';
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
}

export function caseOwnerDisplayName(c, user) {
  const owner = String(c?.personalDetails?.caseOwnerName || c?.caseOwnerName || '').trim();
  if (owner) return owner;
  const full = String(c?.personalDetails?.fullName || '').trim();
  if (full) return full;
  const userName = String(c?.userName || user?.name || '').trim();
  return userName || 'לקוח';
}
