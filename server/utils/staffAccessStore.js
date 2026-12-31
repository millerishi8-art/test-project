/**
 * טוען ושומר את רשימות הצוות מהפאנל (על חשבון המנהל הראשי).
 * בלי הטעינה הזו נשארות ברירות המחדל והסרת העובדים לשעבר שבקוד.
 */
import { readUsers, findUserByEmail, mergeUserExtraData } from '../models/User.js';
import {
  applyStaffAccessOverrides,
  getStaffAccessOverrides,
  getSuperAdminEmail,
  getSuperAdminEmailAliases,
  isSuperAdminEmail,
} from './adminEmails.js';

const CACHE_MS = 10_000;
let lastLoadAt = 0;
let loadInFlight = null;

function normalizeEmail(email) {
  return String(email || '')
    .trim()
    .toLowerCase();
}

function uniqueEmails(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(normalizeEmail).filter(Boolean))];
}

async function findPrimaryAdminUser() {
  const aliases = getSuperAdminEmailAliases();
  for (const email of aliases) {
    const user = await findUserByEmail(email);
    if (user?.id) return user;
  }
  const users = await readUsers();
  return users.find((user) => isSuperAdminEmail(user?.email)) || null;
}

export async function ensureStaffAccessLoaded(force = false) {
  if (!force && Date.now() - lastLoadAt < CACHE_MS) return getStaffAccessOverrides();
  if (loadInFlight) return loadInFlight;
  loadInFlight = (async () => {
    try {
      const primary = await findPrimaryAdminUser();
      applyStaffAccessOverrides(primary?.staffAccessOverrides || {});
      lastLoadAt = Date.now();
    } catch (error) {
      console.error('ensureStaffAccessLoaded error:', error?.message || error);
      applyStaffAccessOverrides({});
    } finally {
      loadInFlight = null;
    }
    return getStaffAccessOverrides();
  })();
  return loadInFlight;
}

export async function saveStaffAccessOverrides(next) {
  const primary = await findPrimaryAdminUser();
  if (!primary?.id) {
    const err = new Error('NO_PRIMARY');
    err.code = 'NO_PRIMARY';
    throw err;
  }
  const cleaned = {
    extraEmails: uniqueEmails(next?.extraEmails).filter((email) => !isSuperAdminEmail(email)),
    revokedEmails: uniqueEmails(next?.revokedEmails).filter((email) => !isSuperAdminEmail(email)),
    restoredEmails: uniqueEmails(next?.restoredEmails).filter((email) => !isSuperAdminEmail(email)),
  };
  await mergeUserExtraData(primary.id, { staffAccessOverrides: cleaned });
  applyStaffAccessOverrides(cleaned);
  lastLoadAt = Date.now();
  return cleaned;
}

export function primaryAdminEmail() {
  return getSuperAdminEmail();
}
