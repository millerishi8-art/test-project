const MAX_CASE_OWNER_NAME = 200;

/** שם האדם שהקייס משויך אליו. נפרד משם המשתמש שנכנס לאתר. */
export function normalizeCaseOwnerName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CASE_OWNER_NAME);
}

export function caseOwnerNameError(value) {
  if (!normalizeCaseOwnerName(value)) return 'נא למלא שם בעל הקייס.';
  return '';
}
