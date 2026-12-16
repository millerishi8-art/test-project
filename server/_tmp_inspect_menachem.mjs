import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { connectToDatabase } from './db/database.js';
import { getSupabaseAdmin } from './db/supabaseClient.js';
import { findUserByEmail } from './models/User.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const EMAIL = 'workmiller770@gmail.com';

await connectToDatabase();
const sb = getSupabaseAdmin();

const user = await findUserByEmail(EMAIL);
const briefUsers = user
  ? [{ id: user.id, email: user.email, name: user.name || user.fullName || '', role: user.role || '' }]
  : [];
console.log('USERS', JSON.stringify(briefUsers, null, 2));

const ids = briefUsers.map((u) => u.id).filter(Boolean);
let cases = [];
if (ids.length) {
  const { data, error } = await sb.from('app_cases').select('id, user_id, data').in('user_id', ids);
  if (error) throw error;
  cases = data || [];
}
console.log(
  'CASES',
  JSON.stringify(
    cases.map((row) => ({
      id: row.id,
      userId: row.user_id,
      owner: row.data?.personalDetails?.caseOwnerName || row.data?.personalDetails?.fullName || '',
      form: row.data?.personalDetails?.form || row.data?.benefitType || '',
      status: row.data?.status || row.data?.detailedAdminStatus || '',
      createdAt: row.data?.createdAt || '',
    })),
    null,
    2
  )
);

let employeeCases = [];
if (ids.length) {
  const { data, error } = await sb.from('employee_cases').select('id, user_id, case_number, category, is_archived, is_paid').in('user_id', ids);
  if (error) console.log('EMPLOYEE_CASES_ERR', error.message);
  else employeeCases = data || [];
}
console.log('EMPLOYEE_CASES', JSON.stringify(employeeCases, null, 2));

const { data: allCases, error: allErr } = await sb.from('app_cases').select('id, user_id, data');
if (allErr) throw allErr;
const needle = EMAIL;
const nameNeedle = 'מנחם פפר';
const hits = [];
for (const row of allCases || []) {
  const blob = JSON.stringify(row.data || {});
  if (!blob.toLowerCase().includes(needle) && !blob.includes(nameNeedle) && !blob.includes('מנחם')) continue;
  const pd = row.data?.personalDetails || {};
  hits.push({
    id: row.id,
    userId: row.user_id,
    owner: pd.caseOwnerName || pd.fullName || '',
    completedBy: row.data?.completedBy || '',
    openedBy: row.data?.openedBy || row.data?.createdBy || '',
    hasEmail: blob.toLowerCase().includes(needle),
    hasName: blob.includes(nameNeedle),
  });
}
console.log('CASE_HITS', hits.length, 'OF', (allCases || []).length);
console.log(JSON.stringify(hits, null, 2));
