/**
 * טוען ושומר את רשימות הצוות מהפאנל (על חשבון המנהל הראשי).
 * בלי הטעינה הזו נשארות ברירות המחדל והסרת העובדים לשעבר שבקוד.
 */
import { readUsers, findUserByEmail, findUserById, mergeUserExtraData } from '../models/User.js';
import { getSupabaseAdmin } from '../db/supabaseClient.js';
import {
  applyStaffAccessOverrides,
  getStaffAccessOverrides,
  getSuperAdminEmail,
  getSuperAdminEmailAliases,
  isSuperAdminEmail,
  REVOKED_ADMIN_ALIAS_EMAILS,
} from './adminEmails.js';

const CACHE_MS = 10_000;
let lastLoadAt = 0;
let loadInFlight = null;
let loadGeneration = 0;
let lastLoadOk = false;

function normalizeEmail(email) {
  return String(email || '')
    .trim()
    .toLowerCase();
}

function uniqueEmails(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(normalizeEmail).filter(Boolean))];
}

async function storedEmailForId(id) {
  const sb = getSupabaseAdmin();
  let lastError = null;
  for (const columns of ['email, data', 'email', 'data']) {
    const { data, error } = await sb.from('app_users').select(columns).eq('id', id).maybeSingle();
    if (error) {
      lastError = error;
      continue;
    }
    if (!data) return '';
    const columnEmail = normalizeEmail(data.email);
    if (columnEmail) return columnEmail;
    const dataEmail = data.data && typeof data.data === 'object' ? data.data.email : '';
    return normalizeEmail(dataEmail);
  }
  throw lastError || new Error(`email lookup failed for ${id}`);
}

async function userWithStoredEmail(email) {
  const found = await findUserByEmail(email);
  if (!found?.id) return null;
  const fresh = await findUserById(found.id);
  const stored = await storedEmailForId(found.id);
  if (!fresh?.id || stored !== normalizeEmail(email)) return null;
  return { ...fresh, email: stored };
}

async function findPrimaryAdminUser() {
  const aliases = getSuperAdminEmailAliases();
  for (const email of aliases) {
    const user = await userWithStoredEmail(email);
    if (user?.id && isSuperAdminEmail(user.email)) return user;
  }
  const users = await readUsers();
  for (const user of users) {
    if (!user?.id) continue;
    const stored = normalizeEmail(user.email) || (await storedEmailForId(user.id));
    if (isSuperAdminEmail(stored)) return { ...user, email: stored };
  }
  return null;
}

function hasStaffOverrides(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (Array.isArray(value.extraEmails) || Array.isArray(value.revokedEmails) || Array.isArray(value.restoredEmails))
  );
}

/** רשימות צוות שנשמרו בעבר על הכתיב השגוי, בלי לתת לחשבון הזה הרשאת מנהל */
async function overridesFromRevokedAlias() {
  for (const email of REVOKED_ADMIN_ALIAS_EMAILS) {
    const user = await userWithStoredEmail(email);
    if (hasStaffOverrides(user?.staffAccessOverrides)) return user.staffAccessOverrides;
  }
  return null;
}

export async function ensureStaffAccessLoaded(force = false) {
  if (!force && lastLoadOk && Date.now() - lastLoadAt < CACHE_MS) {
    return { ok: true, ...getStaffAccessOverrides() };
  }
  if (loadInFlight) {
    const current = await loadInFlight;
    if (!force) return current;
  }
  const generation = ++loadGeneration;
  loadInFlight = (async () => {
    try {
      const primary = await findPrimaryAdminUser();
      if (generation !== loadGeneration) {
        return { ok: lastLoadOk, ...getStaffAccessOverrides() };
      }
      const stored = hasStaffOverrides(primary?.staffAccessOverrides)
        ? primary.staffAccessOverrides
        : (await overridesFromRevokedAlias()) || primary?.staffAccessOverrides || {};
      applyStaffAccessOverrides(stored);
      lastLoadAt = Date.now();
      lastLoadOk = true;
      return { ok: true, ...getStaffAccessOverrides() };
    } catch (error) {
      console.error('ensureStaffAccessLoaded error:', error?.message || error);
      if (generation === loadGeneration) lastLoadOk = false;
      return { ok: generation === loadGeneration ? false : lastLoadOk, ...getStaffAccessOverrides() };
    } finally {
      if (generation === loadGeneration) loadInFlight = null;
    }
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
  loadGeneration += 1;
  loadInFlight = null;
  await mergeUserExtraData(primary.id, { staffAccessOverrides: cleaned });
  applyStaffAccessOverrides(cleaned);
  lastLoadAt = Date.now();
  lastLoadOk = true;
  return cleaned;
}

export function primaryAdminEmail() {
  return getSuperAdminEmail();
}
