/**
 * ניקוי חד־פעמי אחרי הסרת עובדים לשעבר והסרת פיצ'ר לקוחות האשראי.
 *
 * ברירת מחדל: רק מדפיס מה יימחק / יעודכן. לא משנה כלום.
 * הרצה אמיתית: node cleanup-removed-staff-and-credit.js --apply
 *
 * לא מוחק חשבונות משתמש.
 * לא מוחק תיקי ביטוח / כרטיס / הזמנות רגילות.
 */
import './loadEnv.js';
import { connectToDatabase } from './db/database.js';
import { getSupabaseAdmin } from './db/supabaseClient.js';
import { findUserByEmail, updateUserById, mergeUserExtraData, findUserById } from './models/User.js';
import {
  FORMER_STAFF_EMAILS,
  DEMOTED_ACCOUNT_EMAILS,
  isSuperAdminEmail,
  getSuperAdminEmailAliases,
} from './utils/adminEmails.js';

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
    const columnEmail = String(data.email || '').trim().toLowerCase();
    if (columnEmail) return columnEmail;
    const dataEmail = data.data && typeof data.data === 'object' ? data.data.email : '';
    return String(dataEmail || '').trim().toLowerCase();
  }
  throw lastError || new Error(`לא ניתן לקרוא את המייל של המשתמש ${id}`);
}

async function exactAccount(email) {
  const found = await findUserByEmail(email);
  if (!found?.id) return null;
  const fresh = await findUserById(found.id);
  const stored = await storedEmailForId(found.id);
  if (!fresh?.id || stored !== email) return null;
  if (isSuperAdminEmail(stored)) return null;
  return { ...fresh, email: stored };
}
import { ROLES, isUserRoleAdmin } from './components/constants.js';
import { deleteFromSupabase } from './services/supabaseStorage.js';
import { storagePathOf } from './utils/caseMediaUrls.js';

const APPLY = process.argv.includes('--apply');

function isCreditAgreementCase(row) {
  const data = row?.data && typeof row.data === 'object' ? row.data : row || {};
  return (
    String(data.benefitType || row?.benefitType || '').toLowerCase() === 'credit_agreement' ||
    data?.personalDetails?.form === 'credit_agreement'
  );
}

function collectStoragePaths(caseRow) {
  const data = caseRow?.data && typeof caseRow.data === 'object' ? caseRow.data : caseRow || {};
  const paths = new Set();
  const add = (value) => {
    const path = storagePathOf(value);
    if (path) paths.add(path);
  };
  add(data.signatureImage);
  add(data.agentSignatureImage);
  add(data.idCardPhoto);
  add(data.idCardAnnex);
  for (const item of Array.isArray(data.attachments) ? data.attachments : []) {
    add(typeof item === 'string' ? item : item?.path);
  }
  for (const item of Array.isArray(data.attachmentMeta) ? data.attachmentMeta : []) {
    add(item?.path);
  }
  return [...paths];
}

function staffAgreementCaseId(email) {
  return `staff-agreement-${String(email || '').trim().toLowerCase()}`;
}

async function run() {
  await connectToDatabase();
  const sb = getSupabaseAdmin();

  console.log(APPLY ? 'מצב ביצוע: השינויים ייכתבו למסד.' : 'מצב תצוגה בלבד: שום דבר לא יימחק. להרצה אמיתית הוסף --apply');
  console.log('עובדים לשעבר:', FORMER_STAFF_EMAILS.join(', '));
  console.log('חשבונות להורדת הרשאת מנהל:', DEMOTED_ACCOUNT_EMAILS.join(', '));
  console.log('');

  const formerUsers = [];
  for (const email of DEMOTED_ACCOUNT_EMAILS) {
    const user = await exactAccount(email);
    formerUsers.push({ email, user });
    if (!user) {
      console.log(`- חשבון לא נמצא בהתאמה מדויקת: ${email} (אין מה להוריד במסד; הקוד כבר חוסם את המייל)`);
      continue;
    }
    console.log(
      `- חשבון נשאר כלקוח: ${email} | id=${user.id} | role נוכחי=${user.role || 'user'}${
        isUserRoleAdmin(user.role) ? ' → יוגדר user' : ''
      }`
    );
  }

  const { data: caseRows, error: casesErr } = await sb.from('app_cases').select('*');
  if (casesErr) throw casesErr;
  const creditCases = (caseRows || []).filter(isCreditAgreementCase);
  console.log('');
  console.log(`תיקי לקוחות אשראי למחיקה: ${creditCases.length}`);
  for (const row of creditCases) {
    const data = row.data && typeof row.data === 'object' ? row.data : {};
    const paths = collectStoragePaths(row);
    console.log(
      `  - תיק אשראי ${row.id} | לקוח ${data.personalDetails?.fullName || data.signatoryName || row.user_id} | קבצים: ${
        paths.length ? paths.join(', ') : 'אין'
      }`
    );
  }

  const staffCaseIds = FORMER_STAFF_EMAILS.map(staffAgreementCaseId);
  const staffCaseRows = (caseRows || []).filter((row) => staffCaseIds.includes(String(row.id)));
  console.log('');
  console.log(`רשומות הסכם עבודה ישנות ב-app_cases לעובדים לשעבר: ${staffCaseRows.length}`);
  for (const row of staffCaseRows) console.log(`  - ${row.id}`);

  let agreementTableRows = [];
  const agreementsQuery = await sb
    .from('app_staff_agreements')
    .select('employee_email')
    .in('employee_email', FORMER_STAFF_EMAILS);
  if (agreementsQuery.error) {
    const msg = String(agreementsQuery.error.message || '').toLowerCase();
    if (!msg.includes('app_staff_agreements') && agreementsQuery.error.code !== '42P01' && agreementsQuery.error.code !== 'PGRST205') {
      throw agreementsQuery.error;
    }
    console.log('טבלת app_staff_agreements לא קיימת — מדלגים.');
  } else {
    agreementTableRows = agreementsQuery.data || [];
    console.log(`הסכמי עבודה בטבלה לעובדים לשעבר: ${agreementTableRows.length}`);
    for (const row of agreementTableRows) console.log(`  - ${row.employee_email}`);
  }

  const formerIds = formerUsers
    .filter((item) => FORMER_STAFF_EMAILS.includes(item.email))
    .map((item) => item.user?.id)
    .filter(Boolean);
  let employeeCaseRows = [];
  if (formerIds.length > 0) {
    const employeeQuery = await sb.from('employee_cases').select('id, user_id, case_number').in('user_id', formerIds);
    if (employeeQuery.error) {
      const msg = String(employeeQuery.error.message || '').toLowerCase();
      if (!msg.includes('employee_cases') && employeeQuery.error.code !== '42P01' && employeeQuery.error.code !== 'PGRST205') {
        throw employeeQuery.error;
      }
      console.log('טבלת employee_cases לא קיימת — מדלגים.');
    } else {
      employeeCaseRows = employeeQuery.data || [];
    }
  }
  console.log(`כייסי מעקב עובדים של העובדים לשעבר: ${employeeCaseRows.length}`);
  for (const row of employeeCaseRows) console.log(`  - ${row.id} | ${row.case_number || ''}`);

  const payoutsQuery = await sb.from('app_payouts').select('id, employee_email, amount').in('employee_email', FORMER_STAFF_EMAILS);
  let payoutRows = [];
  if (payoutsQuery.error) {
    const msg = String(payoutsQuery.error.message || '').toLowerCase();
    if (!msg.includes('app_payouts') && payoutsQuery.error.code !== '42P01' && payoutsQuery.error.code !== 'PGRST205') {
      throw payoutsQuery.error;
    }
    console.log('טבלת app_payouts לא קיימת — מדלגים.');
  } else {
    payoutRows = payoutsQuery.data || [];
  }
  console.log(`רשומות תשלום לעובדים לשעבר: ${payoutRows.length}`);
  for (const row of payoutRows) console.log(`  - ${row.id} | ${row.employee_email} | ${row.amount}`);

  console.log('');
  console.log('לא יימחקו: חשבונות המשתמש, תיקי ביטוח, ותיקי לקוחות רגילים.');

  if (!APPLY) {
    console.log('');
    console.log('סיום תצוגה. אם הרשימה נכונה, הרץ שוב עם --apply');
    process.exit(0);
  }

  for (const { email, user } of formerUsers) {
    if (!user?.id) continue;
    if (isUserRoleAdmin(user.role)) {
      const updated = await updateUserById(user.id, { role: ROLES.USER });
      if (!updated || isUserRoleAdmin(updated.role)) {
        throw new Error(`לא הצלחתי להוריד הרשאת מנהל מ-${email}`);
      }
      console.log(`עודכן role=user: ${email}`);
    }
    if (user.staffAgreement) {
      try {
        await mergeUserExtraData(user.id, { staffAgreement: null });
        console.log(`הוסר staffAgreement מחשבון ${email}`);
      } catch (err) {
        console.warn(`לא ניתן לעדכן staffAgreement ב-${email}:`, err?.message || err);
      }
    }
  }

  for (const row of creditCases) {
    for (const path of collectStoragePaths(row)) {
      const ok = await deleteFromSupabase(path);
      console.log(ok ? `נמחק קובץ ${path}` : `לא נמחק קובץ (או שכבר חסר) ${path}`);
    }
    const { error } = await sb.from('app_cases').delete().eq('id', row.id);
    if (error) throw error;
    console.log(`נמחק תיק אשראי ${row.id}`);
  }

  for (const row of staffCaseRows) {
    const { error } = await sb.from('app_cases').delete().eq('id', row.id);
    if (error) throw error;
    console.log(`נמחקה רשומת הסכם ${row.id}`);
  }

  if (agreementTableRows.length > 0) {
    const { error } = await sb.from('app_staff_agreements').delete().in('employee_email', FORMER_STAFF_EMAILS);
    if (error) throw error;
    console.log('נמחקו הסכמי עבודה של העובדים לשעבר מהטבלה');
  }

  if (employeeCaseRows.length > 0) {
    const { error } = await sb.from('employee_cases').delete().in(
      'id',
      employeeCaseRows.map((row) => row.id)
    );
    if (error) throw error;
    console.log('נמחקו כייסי מעקב של העובדים לשעבר');
  }

  if (payoutRows.length > 0) {
    const { error } = await sb.from('app_payouts').delete().in('employee_email', FORMER_STAFF_EMAILS);
    if (error) throw error;
    console.log('נמחקו רשומות תשלום של העובדים לשעבר');
  }

  const aliases = getSuperAdminEmailAliases();
  let primary = null;
  for (const email of aliases) {
    primary = await findUserByEmail(email);
    if (primary?.id) break;
  }
  if (primary?.staffAgreementVault && typeof primary.staffAgreementVault === 'object') {
    const vault = { ...primary.staffAgreementVault };
    let changed = false;
    for (const email of FORMER_STAFF_EMAILS) {
      if (vault[email]) {
        delete vault[email];
        changed = true;
      }
    }
    if (changed) {
      await mergeUserExtraData(primary.id, { staffAgreementVault: vault });
      console.log('הוסרו הסכמי העובדים לשעבר מכספת המנהל הראשי');
    }
  } else if (primary?.id) {
    const fresh = await findUserById(primary.id);
    if (fresh && isSuperAdminEmail(fresh.email)) {
      /* אין כספת — אין מה לנקות */
    }
  }

  console.log('הניקוי הסתיים. החשבונות נשארו, ותיקי הביטוח לא נמחקו.');
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
