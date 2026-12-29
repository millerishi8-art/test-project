import cron from 'node-cron';
import { connectToDatabase } from '../db/database.js';
import { readCases } from '../models/Case.js';
import { readUsers } from '../models/User.js';
import { getSuperAdminEmail } from '../utils/adminEmails.js';
import { sendRenewalDigestEmail } from '../services/email.js';
import { todayIsraelYyyyMmDd, daysBetweenYmd } from '../utils/deferredPaymentDates.js';
import {
  isOnSixMonthRenewalTrack,
  effectiveCaseRenewalDate,
  renewalYmdIsrael,
  caseOwnerDisplayName,
} from '../utils/caseRenewal.js';

function formatHeDate(ymd) {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-');
  if (!y || !m || !d) return ymd;
  return `${d}.${m}.${y}`;
}

function bucketForDays(days) {
  if (days < 0) return 'overdue';
  if (days === 0) return 'today';
  if (days <= 7) return 'week';
  if (days <= 30) return 'month';
  return 'later';
}

/**
 * ריצה יומית: מייל למנהל הראשי עם רשימת כייסים שצריכים חידוש ומתי.
 */
export async function runRenewalDigestJob() {
  await connectToDatabase();
  const [cases, users] = await Promise.all([readCases(), readUsers()]);
  const todayIl = todayIsraelYyyyMmDd();
  const usersById = new Map((users || []).map((u) => [String(u.id), u]));

  const items = [];
  for (const c of cases || []) {
    if (!isOnSixMonthRenewalTrack(c) || c.isRenewed === true) continue;
    const renewalIso = effectiveCaseRenewalDate(c) || c.renewalDate || '';
    const ymd = renewalYmdIsrael(renewalIso);
    if (!ymd) continue;
    const user = usersById.get(String(c.userId || ''));
    const days = daysBetweenYmd(todayIl, ymd);
    items.push({
      caseId: c.id,
      ownerName: caseOwnerDisplayName(c, user),
      accountName: String(user?.name || c.userName || '').trim(),
      email: String(user?.email || c.userEmail || '').trim(),
      phone: String(c.personalDetails?.phone || user?.phone || '').trim(),
      status: String(c.detailedAdminStatus || c.status || '').trim(),
      renewalYmd: ymd,
      renewalLabel: formatHeDate(ymd),
      days,
      bucket: bucketForDays(days),
    });
  }

  items.sort((a, b) => {
    if (a.renewalYmd !== b.renewalYmd) return a.renewalYmd < b.renewalYmd ? -1 : 1;
    return a.ownerName.localeCompare(b.ownerName, 'he');
  });

  const adminEmail = getSuperAdminEmail();
  const sent = await sendRenewalDigestEmail(adminEmail, { todayIl, items });
  const summary = `[RenewalDigest] ${todayIl} items=${items.length} sent=${sent ? 1 : 0}`;
  console.log(summary);
  return { ok: true, todayIl, count: items.length, sent, items };
}

/** מתזמן cron להרצה מקומית / שרת שרץ ברציפות (לא ב-Vercel serverless) */
export function scheduleRenewalDigest() {
  const expr = (process.env.RENEWAL_DIGEST_CRON || '10 6 * * *').trim() || '10 6 * * *';

  cron.schedule(
    expr,
    async () => {
      try {
        await runRenewalDigestJob();
      } catch (e) {
        console.error('[RenewalDigest] job error:', e?.message || e);
      }
    },
    { timezone: process.env.CRON_TZ || 'Asia/Jerusalem' }
  );

  console.log(`[RenewalDigest] Scheduled cron "${expr}" (${process.env.CRON_TZ || 'Asia/Jerusalem'})`);
}
