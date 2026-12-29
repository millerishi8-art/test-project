import nodemailer from 'nodemailer';

import { recipientBounceRisk } from '../utils/emailAddress.js';

/** Uses process.env.EMAIL_USER and process.env.EMAIL_PASS for Gmail; or SMTP_* for custom SMTP. */
function getConfig() {
  const EMAIL_USER = (process.env.EMAIL_USER || '').trim();
  const EMAIL_PASS = (process.env.EMAIL_PASS || '').trim();
  const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
  const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
  const SMTP_SECURE = process.env.SMTP_SECURE === 'true';
  const SMTP_USER = (process.env.SMTP_USER || '').trim();
  const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
  const EMAIL_FROM = (process.env.EMAIL_FROM || '').trim() || EMAIL_USER || SMTP_USER;
  // קישורי מייל חייבים לדומיין הציבורי — לא localhost (אחרת הנמען לא יכול לפתוח).
  const PRODUCTION_SITE_URL = 'https://www.miller-bitoach.com';
  const rawBase = (process.env.APP_BASE_URL || '').trim();
  const vercelUrl = (process.env.VERCEL_URL || '').trim();
  let APP_BASE_URL = rawBase;
  if (!APP_BASE_URL && vercelUrl) {
    APP_BASE_URL = vercelUrl.startsWith('http') ? vercelUrl : `https://${vercelUrl}`;
  }
  if (!APP_BASE_URL) {
    APP_BASE_URL =
      process.env.NODE_ENV === 'production' || process.env.VERCEL === '1'
        ? PRODUCTION_SITE_URL
        : 'http://localhost:3000';
  }
  // אם בטעות הוגדר localhost בפרודקשן — דורסים לדומיין החי
  if (
    (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') &&
    /localhost|127\.0\.0\.1/i.test(APP_BASE_URL)
  ) {
    APP_BASE_URL = PRODUCTION_SITE_URL;
  }

  const useGmail = Boolean(EMAIL_USER && EMAIL_PASS);
  const useSmtp = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);
  const isConfigured = useGmail || useSmtp;

  return {
    EMAIL_USER,
    EMAIL_PASS,
    SMTP_HOST,
    SMTP_PORT,
    SMTP_SECURE,
    SMTP_USER,
    SMTP_PASS,
    EMAIL_FROM,
    APP_BASE_URL,
    isConfigured,
    useGmail,
    useSmtp,
  };
}

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;
  const config = getConfig();
  if (!config.isConfigured) return null;

  try {
    if (config.useGmail) {
      transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: config.EMAIL_USER,
          pass: config.EMAIL_PASS,
        },
      });
    } else {
      transporter = nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_SECURE,
        auth: {
          user: config.SMTP_USER,
          pass: config.SMTP_PASS,
        },
      });
    }
    return transporter;
  } catch (err) {
    console.error('[Email] Failed to create transporter:', err?.message || err);
    return null;
  }
}

export function isEmailConfigured() {
  const config = getConfig();
  if (!config.isConfigured) return false;
  return getTransporter() !== null;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * שם תצוגה + כתובת. כתובת ה-From עצמה נשארת תיבת השליחה (חובה ב-Gmail),
 * כדי שהאימות של גוגל לא יישבר.
 */
function formatFromAddress(config) {
  const addr = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!addr) return '';
  if (addr.includes('<')) return addr;
  const displayName = (process.env.EMAIL_FROM_NAME || 'מילר ביטוח').trim() || 'מילר ביטוח';
  return `"${displayName.replace(/"/g, '')}" <${addr}>`;
}

/**
 * הודעת אימות אישית: עדיפות גבוהה (Outlook / Apple Mail) בלי ניסוח שיווקי
 * שדוחף את Gmail לקידומי מכירות או לספאם.
 */
function transactionalMailFields(config, recipient) {
  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  return {
    from: formatFromAddress(config),
    replyTo: fromAddress,
    to: recipient,
    envelope: {
      from: fromAddress,
      to: recipient,
    },
    headers: {
      Importance: 'high',
      'X-Priority': '1',
      'X-MSMail-Priority': 'High',
      Priority: 'urgent',
      'X-Auto-Response-Suppress': 'OOF, AutoReply',
    },
  };
}

/**
 * Send 6-digit verification code email (no link).
 * Never throws – returns false on failure and logs errors.
 */
export async function sendVerificationCodeEmail(to, name, code) {



  const config = getConfig();
  if (!config.isConfigured) {

    console.warn('[Email] Not configured. Set EMAIL_USER and EMAIL_PASS (for Gmail) in server/.env.');
    return false;
  }

  const transport = getTransporter();
  if (!transport) {
    console.error('[Email] Transporter not available.');
    return false;
  }

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress) {
    console.error('[Email] No from address (EMAIL_USER or SMTP_USER).');
    return false;
  }

  const codeStr = String(code || '').trim().replace(/\D/g, '').slice(0, 6) || '000000';
  const recipient = String(to || '').trim().toLowerCase();
  if (!recipient || !recipient.includes('@')) {
    console.error('[Email] Verification aborted: missing/invalid recipient. to=', to);
    return false;
  }
  const bounceRisk = await recipientBounceRisk(recipient);
  if (bounceRisk) {
    console.error(
      '[Email] Verification not sent. A bad address would bounce the code back to the system mailbox.',
      recipient,
      bounceRisk.code
    );
    return false;
  }
  const safeName = escapeHtml((name || '').trim() || 'שלום');
  const verifyUrl = `${config.APP_BASE_URL.replace(/\/+$/, '')}/verify-email`;
  console.log('[Email] Sending verification code to', recipient, '| from:', fromAddress);
  const subject = 'קוד האימות להרשמה באתר מילר ביטוח';
  const html = `
    <div dir="rtl" style="font-family: Arial, Helvetica, sans-serif; max-width: 520px; color: #1a1a1a; line-height: 1.55;">
      <p style="margin: 0 0 12px;">שלום ${safeName},</p>
      <p style="margin: 0 0 12px;">נרשמת עכשיו לאתר <strong>מילר ביטוח</strong>. כדי לסיים את ההרשמה ולהתחבר, הזן את קוד האימות הבא:</p>
      <p style="margin: 16px 0; font-size: 32px; font-weight: 700; letter-spacing: 6px; font-family: Consolas, Monaco, monospace;">${codeStr}</p>
      <p style="margin: 0 0 12px;">הקוד תקף ל-15 דקות. אפשר להזין אותו כאן:<br /><a href="${verifyUrl}">${verifyUrl}</a></p>
      <p style="margin: 0 0 12px;">אם לא נרשמת לאתר, אפשר להתעלם מההודעה הזו.</p>
      <p style="margin: 20px 0 0; color: #555; font-size: 13px;">מילר ביטוח · miller-bitoach.com<br />הודעת אימות אישית לחשבון שנפתח זה עתה.</p>
    </div>
  `;
  const text = `שלום ${(name || '').trim() || ''},\n\nנרשמת לאתר מילר ביטוח. קוד האימות להשלמת ההרשמה: ${codeStr}\n\nהקוד תקף ל-15 דקות.\nהזנת הקוד: ${verifyUrl}\n\nאם לא נרשמת, אפשר להתעלם מההודעה.\n\nמילר ביטוח · https://www.miller-bitoach.com`;

  const mailOptions = {
    ...transactionalMailFields(config, recipient),
    subject,
    text,
    html,
  };

  try {
    const info = await transport.sendMail(mailOptions);
    console.log('[Email] Verification code email sent successfully to', recipient, '| accepted:', info?.accepted);
    return true;
  } catch (err) {
    const msg = err?.message || String(err);
    const errCode = err?.code || err?.responseCode;
    console.error('[Email] Send verification code failed – full error for Vercel/debug:', {
      message: msg,
      code: errCode,
      response: err?.response,
      responseCode: err?.responseCode,
      command: err?.command,
      stack: err?.stack,
    });
    if (errCode) console.error('[Email] Error code:', errCode);
    if (err?.response) console.error('[Email] SMTP response:', err.response);
    if (errCode === 534 || msg.includes('Application-specific password') || msg.includes('app password') || msg.includes('Authentication')) {
      console.error('[Email] Gmail requires an App Password (EMAIL_PASS). Use process.env.EMAIL_USER and process.env.EMAIL_PASS.');
    }
    return false;
  }
}

/**
 * נרמול כתובת נמען – חייבת להיות כתובת אמיתית של הלקוח, לא תיבת השליחה של המערכת.
 */
function normalizeRecipientEmail(to) {
  return String(to || '')
    .trim()
    .toLowerCase();
}

/**
 * Send 6-digit password reset code email.
 * Never throws – returns false on failure and logs errors.
 * חשוב: תמיד נשלח לכתובת שהלקוח הזין (to), עם envelope מפורש – לא לתיבת EMAIL_USER.
 */
export async function sendPasswordResetCodeEmail(to, name, code) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send password reset code.');
    return false;
  }

  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress) return false;

  const recipient = normalizeRecipientEmail(to);
  if (!recipient || !recipient.includes('@')) {
    console.error('[Email] Password reset aborted: missing/invalid recipient. to=', to);
    return false;
  }
  const bounceRisk = await recipientBounceRisk(recipient);
  if (bounceRisk) {
    console.error(
      '[Email] Password reset not sent. A bad address would bounce the code back to the system mailbox.',
      recipient,
      bounceRisk.code
    );
    return false;
  }

  const systemMailbox = normalizeRecipientEmail(config.EMAIL_USER || config.SMTP_USER);
  if (systemMailbox && recipient === systemMailbox) {
    /* מותר רק אם הלקוח באמת ביקש איפוס לתיבה הזו (מנהל וכו') – לא חוסמים, רק מתריעים */
    console.warn('[Email] Password reset recipient equals system EMAIL_USER:', recipient);
  }

  const codeStr = String(code || '').trim().replace(/\D/g, '').slice(0, 6) || '000000';
  const safeName = escapeHtml((name || '').trim() || 'שלום');
  console.log('[Email] Sending password reset code to', recipient, '| from:', fromAddress);
  const subject = 'קוד לאיפוס הסיסמה באתר מילר ביטוח';
  const html = `
    <div dir="rtl" style="font-family: Arial, Helvetica, sans-serif; max-width: 520px; color: #1a1a1a; line-height: 1.55;">
      <p style="margin: 0 0 12px;">שלום ${safeName},</p>
      <p style="margin: 0 0 12px;">ביקשת לאפס את הסיסמה באתר <strong>מילר ביטוח</strong>. קוד האיפוס:</p>
      <p style="margin: 16px 0; font-size: 32px; font-weight: 700; letter-spacing: 6px; font-family: Consolas, Monaco, monospace;">${codeStr}</p>
      <p style="margin: 0 0 12px;">הזן את הקוד בדף ההתחברות ובחר סיסמה חדשה. הקוד תקף ל-15 דקות.</p>
      <p style="margin: 0 0 12px;">אם לא ביקשת איפוס, אפשר להתעלם מההודעה.</p>
      <p style="margin: 20px 0 0; color: #555; font-size: 13px;">מילר ביטוח · miller-bitoach.com</p>
    </div>
  `;
  const text = `שלום ${(name || '').trim() || ''},\n\nקוד איפוס הסיסמה באתר מילר ביטוח: ${codeStr}\n\nהזן את הקוד באתר ובחר סיסמה חדשה. הקוד תקף ל-15 דקות.\nאם לא ביקשת איפוס, אפשר להתעלם.\n`;

  try {
    const info = await transport.sendMail({
      ...transactionalMailFields(config, recipient),
      subject,
      text,
      html,
    });
    console.log('[Email] Password reset code sent to', recipient, '| accepted:', info?.accepted, '| rejected:', info?.rejected);
    if (Array.isArray(info?.rejected) && info.rejected.length > 0) {
      console.error('[Email] Password reset rejected recipients:', info.rejected);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[Email] Send password reset code failed:', err?.message || err);
    return false;
  }
}

/**
 * מייל למנהל – לקוח ביקש להמשיך בפתיחת תיק בלי אישור תשלום מיידי.
 * Never throws – returns false on failure.
 */
export async function sendDeferredPaymentRequestToAdmin(adminEmail, { clientName, clientEmail, clientId }) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send deferred payment request.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(adminEmail || '').trim()) return false;

  const to = (adminEmail || '').trim();
  const name = (clientName || '').trim() || 'לקוח';
  const email = (clientEmail || '').trim() || '—';
  const id = (clientId || '').trim() || '—';

  const subject = 'בקשה לאישור תשלום מאוחר – פתיחת תיק (פוד סטאמפס)';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 560px;">
      <h2>בקשה לאישור מנהל</h2>
      <p>לקוח ביקש <strong>להגיש את התיק ולשלם במועד מאוחר יותר</strong> (ללא העלאת אישור תשלום מיידי).</p>
      <ul style="padding-right: 20px;">
        <li><strong>שם:</strong> ${name}</li>
        <li><strong>אימייל:</strong> ${email}</li>
        <li><strong>מזהה משתמש:</strong> ${id}</li>
      </ul>
      <p>יש לאשר בפאנל הניהול תחת <strong>מנהל ראשי (אישורים מיוחדים)</strong> אם הסכמת מראש.</p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח – הודעה אוטומטית</p>
    </div>
  `;
  const text = `בקשה לתשלום מאוחר\nשם: ${name}\nאימייל: ${email}\nמזהה: ${id}\n\nאשר בפאנל הניהול אם רלוונטי.`;

  try {
    await transport.sendMail({ from: fromAddress, to, subject, text, html });
    console.log('[Email] Deferred payment request sent to admin', to);
    return true;
  } catch (err) {
    console.error('[Email] Deferred payment request failed:', err?.message || err);
    return false;
  }
}

/**
 * מייל ללקוח – אושר תשלום מאוחר עם מועד יעד.
 */
export async function sendDeferredPaymentApprovedToClient(to, name, deadlineIso) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send deferred payment approved email.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(to || '').trim()) return false;

  const deadlineStr = deadlineIso ? String(deadlineIso) : '';
  const displayName = (name || '').trim() || 'משתמש';

  const subject = 'אושר: תשלום מאוחר לפתיחת התיק';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 520px;">
      <h2>שלום ${displayName},</h2>
      <p>המנהל אישר את <strong>מועד התשלום</strong> שבחרת.</p>
      <p>כעת תוכל/י להגיש את טופס פתיחת התיק בלי להעלות אישור תשלום מיידי, לפי ההתחייבות לתאריך שלהלן.</p>
      <p><strong>מועד יעד להשלמת התשלום לסוכן:</strong> ${deadlineStr}</p>
      <p style="color: #444;">יש להשלים את התשלום עד לתאריך זה (או לפי הסכם שעודכן עם המנהל).</p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח</p>
    </div>
  `;
  const text = `שלום ${displayName},\nאושר תשלום מאוחר. מועד יעד להשלמת התשלום: ${deadlineStr}\nהגש את הטופס באתר ללא אישור תשלום מיידי.`;

  try {
    await transport.sendMail({ from: fromAddress, to: (to || '').trim(), subject, text, html });
    return true;
  } catch (err) {
    console.error('[Email] Deferred payment approved email failed:', err?.message || err);
    return false;
  }
}

/**
 * לקוח קיבל אישור ראשון – צריך להזין תאריך יעד לתשלום (טווח התאריכים לפי החלטת המנהל בתצוגת האתר).
 */
export async function sendDeferredPaymentRequestApprovedAwaitingDate(to, name) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send awaiting-date email.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(to || '').trim()) return false;

  const displayName = (name || '').trim() || 'משתמש';

  const subject = 'אושרה בקשתך – נא להזין מועד אחרון לתשלום';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 520px;">
      <h2>שלום ${displayName},</h2>
      <p>בקשתך ל<strong>תשלום מאוחר</strong> בפתיחת התיק אושרה בשלב הראשון.</p>
      <p>היכנס/י לטופס פתיחת התיק באתר, ובחלק <strong>אישור תשלום</strong> הזינ/י את <strong>מועד היעד האחרון</strong> שאת/ה מתחייב/ת לשלם לסוכן, לפי האישור והלוח שמוצגים באתר.</p>
      <p>לאחר שתשלח/י את התאריך, המנהל הראשי יאשר אותו – ואז יוכלו להשלים את שליחת התיק בלי קובץ תשלום מיידי.</p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח</p>
    </div>
  `;
  const text = `שלום ${displayName},\nבקשת תשלום מאוחר אושרה בשלב ראשון. היכנסו לאתר לטופס פתיחת התיק והזינו מועד אחרון לתשלום.\nלאחר אישור המנהל לתאריך תוכלו להגיש את התיק.`;

  try {
    await transport.sendMail({ from: fromAddress, to: (to || '').trim(), subject, text, html });
    return true;
  } catch (err) {
    console.error('[Email] Awaiting date email failed:', err?.message || err);
    return false;
  }
}

/** המנהל דורש תאריך יעד מוקדם יותר מהתאריך שהלקוח הוציע */
export async function sendDeferredPaymentRequireEarlierDateEmail(to, name, rejectedProposedYmd) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send require-earlier-date email.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(to || '').trim()) return false;

  const displayName = (name || '').trim() || 'משתמש';
  const dateStr = (rejectedProposedYmd || '').trim() || '—';

  const subject = 'נדרש תאריך תשלום מוקדם יותר';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 520px;">
      <h2>שלום ${displayName},</h2>
      <p>המנהל בחן את מועד התשלום שהצעת (<strong>${dateStr}</strong>) ומבקש שתבחר/י <strong>תאריך מוקדם לפני</strong> מועד זה (לא כולל ${dateStr}).</p>
      <p>היכנס/י לטופס פתיחת התיק באתר, ושלח/י מחדש את תאריך היעד בעמוד אישור התשלום.</p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח</p>
    </div>
  `;
  const text = `שלום ${displayName},\nנדרש תאריך תשלום מוקדם יותר מהתאריך שהצעת (${dateStr}). היכנסו לאתר ובחרו תאריך לפני ${dateStr} (לא כולל).\n`;

  try {
    await transport.sendMail({ from: fromAddress, to: (to || '').trim(), subject, text, html });
    return true;
  } catch (err) {
    console.error('[Email] Require earlier date email failed:', err?.message || err);
    return false;
  }
}

/** לקוח שלח תאריך לתשלום – המנהל צריך לאשר */
export async function sendDeferredPaymentProposalSubmittedToAdmin(adminEmail, { clientName, clientEmail, clientId, proposedYmd }) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot notify admin of proposal.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(adminEmail || '').trim()) return false;

  const to = (adminEmail || '').trim();
  const name = (clientName || '').trim() || 'לקוח';
  const email = (clientEmail || '').trim() || '—';
  const id = (clientId || '').trim() || '—';
  const dateStr = (proposedYmd || '').trim() || '—';

  const subject = 'תאריך תשלום הוצע על ידי לקוח – לאישור מנהל ראשי';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 560px;">
      <h2>לקוח בחר מועד תשלום</h2>
      <p>יש לאשר או לדחות את התאריך ב<strong>פאנל מנהל ראשי → אישורים מיוחדים</strong>.</p>
      <ul style="padding-right: 20px;">
        <li><strong>שם:</strong> ${name}</li>
        <li><strong>אימייל:</strong> ${email}</li>
        <li><strong>מזהה:</strong> ${id}</li>
        <li><strong>תאריך שהוצע:</strong> ${dateStr}</li>
      </ul>
    </div>
  `;
  const text = `לקוח הציע תאריך תשלום: ${dateStr}\nשם: ${name}\nאימייל: ${email}\nמזהה: ${id}`;

  try {
    await transport.sendMail({ from: fromAddress, to, subject, text, html });
    return true;
  } catch (err) {
    console.error('[Email] Proposal to admin failed:', err?.message || err);
    return false;
  }
}

/**
 * תזכורת שבועית – אל תשכחו לשלם עד מועד הפירעון (תשלום מאוחר מאושר).
 */
export async function sendDeferredPaymentWeeklyReminderEmail(to, name, deadlineYmd) {
  const config = getConfig();
  if (!config.isConfigured) return false;
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(to || '').trim()) return false;

  const displayName = (name || '').trim() || 'משתמש';
  const dateStr = (deadlineYmd || '').trim() || '—';

  const subject = 'תזכורת שבועית: מועד התשלום לסוכן עדיין פתוח';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 520px;">
      <h2>שלום ${displayName},</h2>
      <p>זוהי <strong>תזכורת שבועית</strong> בנוגע להתחייבות התשלום לסוכן על פתיחת התיק.</p>
      <p><strong>מועד הפירעון שנקבע:</strong> ${dateStr}</p>
      <p>נא <strong>לא לשכוח להשלים את התשלום</strong> עד למועד זה. היעדר תשלום במועד עלול לעכב את הטיפול בתיק.</p>
      <p style="color: #555;">אם כבר שילמתם – אפשר להתעלם מהודעה זו.</p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח – הודעה אוטומטית</p>
    </div>
  `;
  const text = `שלום ${displayName},\nתזכורת שבועית: מועד התשלום לסוכן הוא ${dateStr}. נא לא לשכוח להשלים את התשלום עד למועד.\nאם כבר שילמתם – ניתן להתעלם.`;

  try {
    await transport.sendMail({
      from: fromAddress,
      to: (to || '').trim(),
      subject,
      text,
      html,
    });
    return true;
  } catch (err) {
    console.error('[Email] Weekly deferred reminder failed:', err?.message || err);
    return false;
  }
}

/**
 * יום הפירעון – אזהרה שהיום היום האחרון + השלכות אפשריות.
 */
export async function sendDeferredPaymentDueDateFinalWarningEmail(to, name, deadlineYmd) {
  const config = getConfig();
  if (!config.isConfigured) return false;
  const transport = getTransporter();
  if (!transport) return false;

  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  if (!fromAddress || !(to || '').trim()) return false;

  const displayName = (name || '').trim() || 'משתמש';
  const dateStr = (deadlineYmd || '').trim() || '—';

  const subject = 'אזהרה: היום האחרון לתשלום לסוכן לפי ההתחייבות';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 540px;">
      <h2 style="color: #b71c1c;">שלום ${displayName},</h2>
      <p><strong>היום (${dateStr}) הוא יום הפירעון האחרון</strong> שקבעתם להשלמת התשלום לסוכן על פתיחת התיק, לפי האישור במערכת.</p>
      <p>נא <strong>להשלים את התשלום היום</strong>. אי־עמידה במועד עלולה, לפי נהלי העבודה, להוביל <strong>לסגירת או עצירת תהליך התיק</strong> ול<strong>השלכות שליליות</strong> נוספות.</p>
      <p>אם נדרש סידור או הבהרה – צרו קשר מיידי עם הסוכן.</p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח – הודעה אוטומטית</p>
    </div>
  `;
  const text = `שלום ${displayName},\nהיום (${dateStr}) הוא יום הפירעון האחרון לתשלום לסוכן. נא להשלים היום.\nאי-תשלום עלול להוביל לסגירת התיק והשלכות שליליות.\nצרו קשר עם הסוכן במידת הצורך.`;

  try {
    await transport.sendMail({
      from: fromAddress,
      to: (to || '').trim(),
      subject,
      text,
      html,
    });
    return true;
  } catch (err) {
    console.error('[Email] Due-date final warning failed:', err?.message || err);
    return false;
  }
}

/**
 * שולח מייל נפרד לכל נמען (הודעה אישית) – לא בקבוצה אחת.
 */
async function sendStaffCaseStageEmail(toList, { subject, title, bodyHtml, bodyText, caseInfo, actionNote }) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send case-stage staff email.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;
  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  const recipients = [
    ...new Set(
      (toList || [])
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  if (!fromAddress || recipients.length === 0) return false;

  const clientName = (caseInfo?.clientName || '').trim() || 'לקוח';
  const clientEmail = (caseInfo?.clientEmail || '').trim() || '—';
  const clientPhone = (caseInfo?.clientPhone || '').trim() || '—';
  const caseId = (caseInfo?.caseId || '').trim() || '—';
  const benefitType = (caseInfo?.benefitType || '').trim() || '—';
  const panelUrl = `${config.APP_BASE_URL.replace(/\/+$/, '')}/admin/case-processing`;
  const note = String(actionNote || '').trim();

  const detailsHtml = `
    <ul style="padding-right: 20px;">
      <li><strong>שם לקוח:</strong> ${clientName}</li>
      <li><strong>אימייל לקוח:</strong> ${clientEmail}</li>
      <li><strong>טלפון:</strong> ${clientPhone}</li>
      <li><strong>סוג תיק:</strong> ${benefitType}</li>
      <li><strong>מזהה תיק:</strong> ${caseId}</li>
    </ul>
  `;
  const actionHtml = note
    ? `<p style="background:#e3f2fd;padding:10px 12px;border-radius:8px;"><strong>פעולה עבורך:</strong> ${note}</p>`
    : '';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 560px;">
      <h2>${title}</h2>
      ${bodyHtml}
      ${actionHtml}
      ${detailsHtml}
      <p><a href="${panelUrl}" style="display:inline-block;padding:10px 16px;background:#1e6bb8;color:#fff;text-decoration:none;border-radius:8px;font-weight:700;">לפאנל עיבוד תיקים</a></p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח – הודעה אוטומטית אישית</p>
    </div>
  `;
  const text = `${title}\n\n${bodyText}\n${note ? `\nפעולה עבורך: ${note}\n` : ''}\nשם: ${clientName}\nאימייל: ${clientEmail}\nטלפון: ${clientPhone}\nסוג: ${benefitType}\nמזהה: ${caseId}\n\n${panelUrl}`;

  let anyOk = false;
  for (const to of recipients) {
    try {
      await transport.sendMail({
        from: fromAddress,
        to,
        subject,
        text,
        html,
      });
      console.log('[Email] Case-stage staff email sent to', to);
      anyOk = true;
    } catch (err) {
      console.error('[Email] Case-stage staff email failed for', to, err?.message || err);
    }
  }
  return anyOk;
}

/**
 * שלב 1 – מחכה לראיון אישי → מייל ללפיד ויהודה.
 */
export async function sendAwaitingInterviewEmail(toList, caseInfo) {
  return sendStaffCaseStageEmail(toList, {
    subject: 'תיק ממתין לראיון אישי',
    title: 'תיק ממתין לראיון אישי',
    bodyHtml:
      '<p>התיק התקדם לשלב <strong>מחכה לראיון אישי</strong>.</p><p>נא לתאם ולבצע ראיון אישי עם הלקוח.</p>',
    bodyText: 'התיק ממתין לראיון אישי. נא לתאם ולבצע ראיון עם הלקוח.',
    actionNote: 'נא לתאם ולבצע ראיון אישי עם הלקוח.',
    caseInfo,
  });
}

/**
 * שלב 2 – נעשה ראיון, מחכה להגשת טפסים → מייל לשנאור.
 */
export async function sendAwaitingFormsEmail(toList, caseInfo) {
  return sendStaffCaseStageEmail(toList, {
    subject: 'תיק ממתין להגשת טפסים',
    title: 'נעשה ראיון – יש למלא / להגיש טפסים',
    bodyHtml:
      '<p>עודכן שבוצע <strong>ראיון אישי</strong>.</p><p>התיק ממתין כעת ל<strong>הגשת טפסים</strong> – נא להשלים את מילוי והגשת הטפסים מול הלקוח.</p>',
    bodyText: 'נעשה ראיון. התיק ממתין להגשת טפסים – נא להשלים מילוי והגשה מול הלקוח.',
    actionNote: 'נא להשלים מילוי והגשת טפסים מול הלקוח.',
    caseInfo,
  });
}

/**
 * עדכון סטטוס כללי לכל עובד (כל שלב) – מייל אישי לכל נמען.
 */
export async function sendCaseStageUpdateEmail(toList, caseInfo, { stageNum, stageLabel, actionNote }) {
  const label = String(stageLabel || '').trim() || `שלב ${stageNum}`;
  return sendStaffCaseStageEmail(toList, {
    subject: `עדכון סטטוס תיק – ${label}`,
    title: 'עדכון סטטוס תיק',
    bodyHtml: `<p>התיק עבר לשלב: <strong>${label}</strong>.</p>`,
    bodyText: `התיק עבר לשלב: ${label}.`,
    actionNote,
    caseInfo,
  });
}

/** נשלח רק ליוד אחרי שלקוח מגיש בקשת לקוחות אשראי */
export async function sendCreditClientSubmittedEmail(toList, caseInfo) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send credit-client email.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;
  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  const recipients = [
    ...new Set((toList || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)),
  ];
  if (!fromAddress || recipients.length === 0) return false;

  const clientName = (caseInfo?.clientName || '').trim() || 'לקוח';
  const clientEmail = (caseInfo?.clientEmail || '').trim() || '—';
  const clientPhone = (caseInfo?.clientPhone || '').trim() || '—';
  const caseId = (caseInfo?.caseId || '').trim() || '—';
  const panelUrl = `${config.APP_BASE_URL.replace(/\/+$/, '')}/admin/credit-clients`;
  const subject = 'בקשת לקוח אשראי חדשה';
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 560px;">
      <h2>הוגשה בקשת לקוח אשראי</h2>
      <p>לקוח הגיש בקשה ללקוחות אשראי.</p>
      <ul style="padding-right: 20px;">
        <li><strong>שם לקוח:</strong> ${clientName}</li>
        <li><strong>אימייל לקוח:</strong> ${clientEmail}</li>
        <li><strong>טלפון:</strong> ${clientPhone}</li>
        <li><strong>מזהה תיק:</strong> ${caseId}</li>
      </ul>
      <p><a href="${panelUrl}" style="display:inline-block;padding:10px 16px;background:#1e6bb8;color:#fff;text-decoration:none;border-radius:8px;font-weight:700;">ללקוחות אשראי</a></p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">סוכן ביטוח – הודעה אוטומטית אישית</p>
    </div>
  `;
  const text = `הוגשה בקשת לקוח אשראי\n\nשם: ${clientName}\nאימייל: ${clientEmail}\nטלפון: ${clientPhone}\nמזהה: ${caseId}\n\n${panelUrl}`;

  let anyOk = false;
  for (const to of recipients) {
    try {
      await transport.sendMail({ from: fromAddress, to, subject, text, html });
      console.log('[Email] Credit-client submission email sent to', to);
      anyOk = true;
    } catch (err) {
      console.error('[Email] Credit-client submission email failed for', to, err?.message || err);
    }
  }
  return anyOk;
}

const RENEWAL_BUCKET_TITLES = {
  overdue: 'עבר מועד החידוש',
  today: 'חידוש היום',
  week: 'חידוש בשבוע הקרוב',
  month: 'חידוש בחודש הקרוב',
  later: 'חידושים בהמשך',
};

function renewalDaysLabel(days) {
  if (days < 0) return `עבר לפני ${Math.abs(days)} ימים`;
  if (days === 0) return 'היום';
  if (days === 1) return 'מחר';
  return `בעוד ${days} ימים`;
}

/**
 * עדכון למנהל: כייסים שהחידוש שלהם בעוד שבוע או פחות.
 */
export async function sendRenewalDigestEmail(to, { todayIl, items }) {
  const config = getConfig();
  if (!config.isConfigured) {
    console.warn('[Email] Not configured. Cannot send renewal digest.');
    return false;
  }
  const transport = getTransporter();
  if (!transport) return false;
  const fromAddress = config.EMAIL_FROM || config.EMAIL_USER || config.SMTP_USER;
  const recipient = String(to || '').trim();
  if (!fromAddress || !recipient) return false;

  const dateLabel = (() => {
    const [y, m, d] = String(todayIl || '').split('-');
    return y && m && d ? `${d}.${m}.${y}` : todayIl || '';
  })();
  const list = Array.isArray(items) ? items : [];
  const panelUrl = `${config.APP_BASE_URL.replace(/\/+$/, '')}/admin`;
  const subject = `חידושים בשבוע הקרוב – ${dateLabel} (${list.length})`;

  const groups = ['overdue', 'today', 'week', 'month', 'later']
    .map((key) => ({ key, title: RENEWAL_BUCKET_TITLES[key], rows: list.filter((item) => item.bucket === key) }))
    .filter((group) => group.rows.length > 0);

  const groupHtml = groups.length
    ? groups
        .map((group) => {
          const rows = group.rows
            .map(
              (item) => `
        <tr>
          <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(item.ownerName)}</td>
          <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(item.renewalLabel)}</td>
          <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(renewalDaysLabel(item.days))}</td>
          <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(item.status || '—')}</td>
          <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(item.phone || '—')}</td>
        </tr>`
            )
            .join('');
          return `
      <h3 style="margin:22px 0 8px;">${escapeHtml(group.title)} (${group.rows.length})</h3>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <thead>
          <tr>
            <th style="text-align:right;padding:8px;border-bottom:2px solid #ddd;">בעל הכייס</th>
            <th style="text-align:right;padding:8px;border-bottom:2px solid #ddd;">תאריך חידוש</th>
            <th style="text-align:right;padding:8px;border-bottom:2px solid #ddd;">מתי</th>
            <th style="text-align:right;padding:8px;border-bottom:2px solid #ddd;">סטטוס</th>
            <th style="text-align:right;padding:8px;border-bottom:2px solid #ddd;">טלפון</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>`;
        })
        .join('')
    : '<p>אין כרגע חידושים בשבוע הקרוב.</p>';

  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 720px;">
      <h2>חידושים בשבוע הקרוב</h2>
      <p>תאריך העדכון: <strong>${escapeHtml(dateLabel)}</strong></p>
      <p>מופיעים רק כייסים שהחידוש שלהם בעוד שבוע או פחות.</p>
      <p>סה״כ כייסים לחידוש: <strong>${list.length}</strong></p>
      ${groupHtml}
      <p style="margin-top:24px;"><a href="${panelUrl}" style="display:inline-block;padding:10px 16px;background:#1e6bb8;color:#fff;text-decoration:none;border-radius:8px;font-weight:700;">לפאנל הניהול</a></p>
      <hr style="border: none; border-top: 1px solid #eee;" />
      <p style="color: #888; font-size: 12px;">מילר ביטוח – הודעה אוטומטית יומית</p>
    </div>
  `;

  const textLines = [
    `חידושים בשבוע הקרוב – ${dateLabel}`,
    'מופיעים רק כייסים שהחידוש שלהם בעוד שבוע או פחות.',
    `סה״כ כייסים לחידוש: ${list.length}`,
    '',
  ];
  if (!list.length) {
    textLines.push('אין כרגע חידושים בשבוע הקרוב.');
  } else {
    for (const group of groups) {
      textLines.push(`${group.title} (${group.rows.length})`);
      for (const item of group.rows) {
        textLines.push(
          `- ${item.ownerName} · ${item.renewalLabel} · ${renewalDaysLabel(item.days)} · ${item.status || '—'} · ${item.phone || '—'}`
        );
      }
      textLines.push('');
    }
  }
  textLines.push(panelUrl);

  try {
    await transport.sendMail({
      from: fromAddress,
      to: recipient,
      subject,
      text: textLines.join('\n'),
      html,
    });
    console.log('[Email] Renewal digest sent to', recipient);
    return true;
  } catch (err) {
    console.error('[Email] Renewal digest failed:', err?.message || err);
    return false;
  }
}
