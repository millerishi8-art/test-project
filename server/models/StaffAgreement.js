import { getSupabaseAdmin } from '../db/supabaseClient.js';
import { createCase, findCaseById, updateCase } from './Case.js';

const TABLE = 'app_staff_agreements';

export function staffAgreementCaseId(email) {
  return `staff-agreement-${String(email || '').trim().toLowerCase()}`;
}

function isMissingTable(error) {
  const msg = String(error?.message || '').toLowerCase();
  const code = String(error?.code || '');
  return code === 'PGRST205' || code === '42P01' || msg.includes('app_staff_agreements') || msg.includes('schema cache');
}

function agreementFromCase(row) {
  const stored = row?.staffAgreement;
  return stored && typeof stored === 'object' ? stored : null;
}

async function readFromTable() {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from(TABLE).select('employee_email, data');
  if (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
  const map = new Map();
  for (const row of data || []) {
    const email = String(row.employee_email || '').trim().toLowerCase();
    const stored = row.data && typeof row.data === 'object' ? row.data : null;
    if (email && stored) map.set(email, stored);
  }
  return map;
}

async function readFromCases() {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from('app_cases').select('*').like('id', 'staff-agreement-%');
  if (error) throw error;
  const map = new Map();
  for (const row of data || []) {
    const fromData = row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {};
    const email = String(fromData.staffAgreement?.employeeEmail || row.id || '')
      .replace(/^staff-agreement-/, '')
      .trim()
      .toLowerCase();
    const stored = agreementFromCase(fromData);
    if (email && stored) map.set(email, stored);
  }
  return map;
}

/** כל ההסכמים השמורים, לפי אימייל העובד */
export async function readStaffAgreementMap() {
  const fromTable = await readFromTable();
  if (fromTable) return fromTable;
  return readFromCases();
}

async function saveToTable(email, stored) {
  const sb = getSupabaseAdmin();
  const row = {
    employee_email: email,
    data: stored,
    updated_at: new Date().toISOString(),
  };
  const { error } = await sb.from(TABLE).upsert(row, { onConflict: 'employee_email' });
  if (!error) return true;
  if (isMissingTable(error)) return false;
  throw error;
}

async function saveToCase(email, stored, ownerUserId) {
  const id = staffAgreementCaseId(email);
  const existing = await findCaseById(id);
  const owner = String(existing?.userId || ownerUserId || '').trim();
  if (!owner) {
    const err = new Error('NO_PRIMARY');
    err.code = 'NO_PRIMARY';
    throw err;
  }
  const payload = {
    id,
    userId: owner,
    recordType: 'staff_agreement',
    benefitType: 'staff_agreement',
    staffAgreement: stored,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (existing) {
    await updateCase(id, payload);
  } else {
    await createCase(payload);
  }
}

/**
 * שומר הסכם בטבלה ייעודית. אם הטבלה עוד לא קיימת, שומר ברשומה נפרדת
 * שלא מופיעה ברשימת הקייסים.
 */
export async function saveStaffAgreement(email, stored, ownerUserId) {
  const key = String(email || '').trim().toLowerCase();
  const savedInTable = await saveToTable(key, stored);
  if (savedInTable) return;
  await saveToCase(key, stored, ownerUserId);
}
