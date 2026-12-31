import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import {
  findUserByEmail,
  findUserById,
  createUser,
  updateUserById,
  promoteToSuperAdminById,
  sanitizeUser,
  serializeUserForClient,
} from '../models/User.js';
import { ROLES, ERROR_MESSAGES, SUCCESS_MESSAGES, isUserRoleAdmin, normalizeUserRole } from '../components/constants.js';
import { sendVerificationCodeEmail, sendPasswordResetCodeEmail } from '../services/email.js';
import { sendVerificationSms } from '../services/sms.js';
import { connectToDatabase, dbErrorMessageForClient } from '../db/database.js';
import { isSuperAdminEmail, isSecondaryAdminEmail, isAnyAdminPanelEmail, isRevokedStaffEmail, canAccessInsuranceCases, canEditSubmittedFormText } from '../utils/adminEmails.js';
import { ensureStaffAccessLoaded } from '../utils/staffAccessStore.js';
import { secureCompare } from '../utils/auth.js';
import { recipientBounceRisk } from '../utils/emailAddress.js';
import {
  isSupabasePasswordAuthEnabled,
  registerAuthUserWithAdminApi,
  signInWithPassword,
  updateAuthUserPassword,
  deleteAuthUser,
  isSupabaseAuthUserExistsError,
  canSignInWithSupabasePassword,
  classifySupabaseAuthError,
  findAuthUserByEmail,
  setEmailVerificationInAuthMeta,
  getEmailVerificationFromAuthMeta,
  setPasswordResetInAuthMeta,
  getPasswordResetFromAuthMeta,
} from '../services/supabaseAuth.js';

const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-this';
const isDev = process.env.NODE_ENV !== 'production';

/**
 * מנהל ראשי / משנה: מסנכרן role=admin + אימייל ב-app_users לפי האימייל מהטוקן/טופס.
 */
async function ensurePrivilegedAdminRoleInDb(user, loginEmail) {
  if (!user?.id) return user;
  await ensureStaffAccessLoaded();
  const canonical = String(loginEmail || user.email || '')
    .trim()
    .toLowerCase();
  if (canonical && isRevokedStaffEmail(canonical)) {
    if (!isUserRoleAdmin(user.role)) return user;
    const demoted = await updateUserById(user.id, { role: ROLES.USER });
    return demoted || { ...user, role: ROLES.USER };
  }
  if (!canonical || (!isSuperAdminEmail(canonical) && !isSecondaryAdminEmail(canonical))) return user;

  const needRole = !isUserRoleAdmin(user.role);
  const storedEmail = String(user.email || '').trim().toLowerCase();
  const needEmailFix = storedEmail !== canonical;
  if (!needRole && !needEmailFix) return user;

  const patch = {};
  if (needRole) patch.role = ROLES.ADMIN;
  if (needEmailFix) patch.email = canonical;

  let updated = await updateUserById(user.id, patch);
  if (!updated && needRole) {
    updated = await updateUserById(user.id, { role: ROLES.ADMIN });
  }
  if (!updated && needEmailFix) {
    updated = await updateUserById(user.id, { email: canonical });
  }
  const merged = updated || user;
  if (!isUserRoleAdmin(merged.role)) {
    const forced = await promoteToSuperAdminById(user.id, canonical);
    if (forced) return forced;
  }
  return merged;
}

/** דגל מנהל ראשי בלקוח */
function computeIsPrimaryAdmin(role, canonicalEmail) {
  const e = String(canonicalEmail ?? '').trim().toLowerCase();
  return isUserRoleAdmin(role) && isSuperAdminEmail(e);
}

function computeIsSecondaryAdmin(role, canonicalEmail) {
  const e = String(canonicalEmail ?? '').trim().toLowerCase();
  return isUserRoleAdmin(role) && isSecondaryAdminEmail(e);
}

/** שדות דגלים לתשובות login /me / verifyPhone */
function applyAdminClientFlags(userOut, role, canonEmail) {
  if (!userOut) return;
  const e = String(canonEmail ?? '').trim().toLowerCase();
  const primary = computeIsPrimaryAdmin(role, e);
  const secondary = computeIsSecondaryAdmin(role, e);
  if (e && (primary || secondary)) {
    userOut.email = e;
  }
  userOut.isPrimaryAdmin = primary;
  userOut.isSecondaryAdmin = secondary;
  userOut.canDeleteCases = isUserRoleAdmin(role) && isSuperAdminEmail(e);
  userOut.canEditSubmittedText = isUserRoleAdmin(role) && canEditSubmittedFormText(e);
  userOut.canAccessClientCases = isUserRoleAdmin(role) && canAccessInsuranceCases(e);
}

/** הודעת שגיאה כמחרוזת – למניעת .includes על ערך לא-מחרוזתי */
function errorMessageString(err) {
  if (err == null) return '';
  const m = err.message;
  if (typeof m === 'string') return m;
  if (m != null) return String(m);
  try {
    return String(err);
  } catch {
    return '';
  }
}

/** שגיאת תשתית (DB / רשת) – להחזיר 503 במקום 500 כשהשירות לא זמין */
function isInfrastructureError(error) {
  const errMsg = errorMessageString(error).toLowerCase();
  const errCode = error?.code;
  const codeStr = errCode != null ? String(errCode).toLowerCase() : '';
  if (codeStr === '42p01' || codeStr === '08006' || codeStr === '08001') return true;
  if (
    errMsg.includes('[db]') ||
    errMsg.includes('supabase') ||
    errMsg.includes('pgrst') ||
    errMsg.includes('postgrest') ||
    errMsg.includes('טבלאות חסרות') ||
    errMsg.includes('[supabase]') ||
    errMsg.includes('supabase_schema.sql') ||
    errMsg.includes('relation') ||
    errMsg.includes('schema cache') ||
    errMsg.includes('does not exist') ||
    errMsg.includes('service_role') ||
    errMsg.includes('invalid api key') ||
    errMsg.includes('invalid jwt') ||
    errMsg.includes('מפתח api') ||
    errMsg.includes('חסרים משתני supabase') ||
    errMsg.includes('fetch failed') ||
    errMsg.includes('לא מחובר') ||
    errMsg.includes('e11000') ||
    errMsg.includes('duplicate key') ||
    errMsg.includes('getaddrinfo') ||
    errMsg.includes('timeout') ||
    errMsg.includes('server selection timed out') ||
    errMsg.includes('atlas') ||
    errMsg.includes('ssl') ||
    errMsg.includes('tls') ||
    errMsg.includes('ephemeral') ||
    errMsg.includes('econnreset')
  ) {
    return true;
  }
  if (errCode === 'ECONNREFUSED' || errCode === 'ETIMEDOUT' || errCode === 'ENOTFOUND') return true;
  return false;
}

/** Log auth error with location, root cause, optional status, and stack in dev */
function logAuthError(location, error, opts = {}) {
  const msg = errorMessageString(error);
  const code = error?.code;
  console.error(`[Backend] ${location}:`, msg, code != null ? `(code: ${code})` : '');
  if (opts.status != null) console.error(`[Backend] ${location} HTTP status:`, opts.status);
  if (opts.payload && Object.keys(opts.payload).length) console.error(`[Backend] ${location} response payload:`, opts.payload);
  if (isDev && error?.stack) console.error(`[Backend] ${location} stack:`, error.stack);
}

/** Mask email for logs: "ab***@domain.com" */
function maskEmail(email) {
  if (!email || typeof email !== 'string') return '***';
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  if (local.length <= 2) return local[0] + '***' + domain;
  return local.slice(0, 2) + '***' + domain;
}

const signToken = (payload) =>
  jwt.sign(payload, JWT_SECRET, { expiresIn: '30d' });

function generateEmailVerificationCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function emailCodeExpiresAt() {
  const d = new Date();
  d.setMinutes(d.getMinutes() + 15);
  return d.toISOString();
}

/** יוצר קוד חדש, שומר אותו ושולח למייל. מחזיר האם השליחה הצליחה. */
async function issueAndSendVerificationCode(user, email) {
  const recipient = String(email || user?.email || '').trim().toLowerCase();
  if (!user?.id || !recipient) return false;
  const verificationCode = generateEmailVerificationCode();
  const expires = emailCodeExpiresAt();
  await updateUserById(user.id, {
    emailVerificationCode: verificationCode,
    emailVerificationCodeExpires: expires,
    emailVerified: false,
  });
  try {
    await setEmailVerificationInAuthMeta(user.id, {
      code: verificationCode,
      expires,
      verified: false,
    });
  } catch (metaErr) {
    logAuthError('issueAndSendVerificationCode meta', metaErr);
  }
  try {
    return await sendVerificationCodeEmail(recipient, user.name, verificationCode);
  } catch (emailErr) {
    logAuthError('issueAndSendVerificationCode send', emailErr);
    return false;
  }
}

function generatePhoneCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function phoneCodeExpiresAt() {
  const d = new Date();
  d.setMinutes(d.getMinutes() + 10);
  return d.toISOString();
}

async function ensureAdminEmailVerified(user, email) {
  if (!user?.id) return user;
  await ensureStaffAccessLoaded();
  const canon = String(email || user.email || '')
    .trim()
    .toLowerCase();
  if (!isAnyAdminPanelEmail(canon) || user.emailVerified !== false) return user;
  const updated = await updateUserById(user.id, { emailVerified: true });
  try {
    await setEmailVerificationInAuthMeta(user.id, { verified: true });
  } catch (_) {
    /* best-effort */
  }
  return updated || { ...user, emailVerified: true };
}

async function isAppEmailVerified(user) {
  if (!user) return false;
  if (user.emailVerified === true) return true;
  if (user.authProvider === 'supabase' || canSignInWithSupabasePassword()) {
    const meta = await getEmailVerificationFromAuthMeta(user.id);
    if (meta.appEmailVerified === true) return true;
    if (user.emailVerified === false || meta.appEmailVerified === false) return false;
  } else if (user.emailVerified === false) {
    return false;
  }
  return true;
}

async function resolveStoredEmailVerification(user) {
  const fromProfile = {
    code: (user?.emailVerificationCode || '').toString().trim(),
    expires: user?.emailVerificationCodeExpires || '',
  };
  if (fromProfile.code && fromProfile.code.length === 6) return fromProfile;
  const meta = await getEmailVerificationFromAuthMeta(user.id);
  return {
    code: meta.emailVerificationCode || '',
    expires: meta.emailVerificationCodeExpires || '',
  };
}

async function resolveStoredPasswordReset(user) {
  const fromProfile = {
    code: (user?.passwordResetCode || '').toString().trim(),
    expires: user?.passwordResetCodeExpires || '',
  };
  if (fromProfile.code && fromProfile.code.length === 6) return fromProfile;
  const meta = await getPasswordResetFromAuthMeta(user.id);
  return {
    code: meta.passwordResetCode || '',
    expires: meta.passwordResetCodeExpires || '',
  };
}

async function compareStoredPassword(user, plainPassword) {
  const storedHash = user?.password;
  const hasValidHash = storedHash && typeof storedHash === 'string' && storedHash.startsWith('$2');
  if (!hasValidHash || !plainPassword) return false;
  try {
    return await bcrypt.compare(plainPassword, storedHash);
  } catch (compareErr) {
    logAuthError('Login bcrypt.compare', compareErr, { status: 500 });
    return false;
  }
}

async function buildLoginSuccessResponse(user, rawEmail, token) {
  let u = await ensureAdminEmailVerified(user, rawEmail);
  u = await ensurePrivilegedAdminRoleInDb(u, rawEmail);
  const loginCanon = String(rawEmail || u.email || '')
    .trim()
    .toLowerCase();
  const userOut = serializeUserForClient(u);
  if (!userOut) {
    return { error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת בהתחברות', status: 500 };
  }
  applyAdminClientFlags(userOut, u.role, loginCanon);
  return {
    status: 200,
    body: {
      message: SUCCESS_MESSAGES?.AUTH?.LOGIN || 'ההתחברות בוצעה בהצלחה',
      token,
      user: userOut,
    },
  };
}

/** פרופיל חסר ב-app_users אחרי מעבר ל-Supabase Auth – יוצר שורה מ-metadata של GoTrue */
async function provisionAppUserFromSupabaseAuth(authUser, loginEmail) {
  const id = authUser?.id != null ? String(authUser.id) : '';
  if (!id) return null;
  const email = String(loginEmail || authUser.email || '')
    .trim()
    .toLowerCase();
  if (!email) return null;
  const meta = authUser.user_metadata && typeof authUser.user_metadata === 'object' ? authUser.user_metadata : {};
  await ensureStaffAccessLoaded();
  const isAdmin = isAnyAdminPanelEmail(email);
  const role = isAdmin ? ROLES.ADMIN : ROLES.USER;
  const emailVerified = !!authUser.email_confirmed_at || isAdmin;
  await createUser({
    id,
    name: meta.name != null ? String(meta.name) : '',
    email,
    phone: meta.phone != null ? String(meta.phone) : '',
    role,
    emailVerified,
    authProvider: 'supabase',
    createdAt: authUser.created_at || new Date().toISOString(),
  });
  return findUserById(id);
}

/**
 * הרשמה – יוצר משתמש, שולח אימייל אימות, לא מחזיר טוקן (חייבים לאמת אימייל ואז להתחבר)
 */
export const register = async (req, res) => {
  try {
    // בVercel, המשתנים לפעמים לא זמינים מיד או שהחיבור ל-DB לא הושלם. נוודא חיבור פה גם.
    await connectToDatabase();

    if (!ROLES?.USER || !ERROR_MESSAGES?.AUTH?.FIELDS_REQUIRED) {
      console.error('[Backend] Registration: ROLES or ERROR_MESSAGES missing – check server/components/constants.js');
      return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.REGISTRATION || 'שגיאת שרת בהרשמה' });
    }
    const { name, email, phone, password } = req.body;

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.FIELDS_REQUIRED });
    }

    const registerEmail = (email + '').trim().toLowerCase();
    const bounceRisk = await recipientBounceRisk(registerEmail);
    if (bounceRisk) {
      return res.status(400).json({
        error: bounceRisk.error,
        code: bounceRisk.code,
        suggestion: bounceRisk.suggestion || null,
      });
    }
    await ensureStaffAccessLoaded();
    const isPrivilegedAdminRegister = isAnyAdminPanelEmail(registerEmail);

    let existingUser = null;
    try {
      existingUser = await findUserByEmail(email);
    } catch (err) {
      logAuthError('Registration findUserByEmail', err, { status: 503 });
      return res.status(503).json({ error: dbErrorMessageForClient(err) });
    }
    if (existingUser) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.USER_EXISTS });
    }

    if (isSupabasePasswordAuthEnabled()) {
      const passwordStr0 = typeof password === 'string' ? password : String(password || '');
      let authUser;
      try {
        authUser = await registerAuthUserWithAdminApi({
          email: (email + '').trim().toLowerCase(),
          password: passwordStr0,
          name,
          phone,
        });
      } catch (authErr) {
        logAuthError('Registration Supabase admin.createUser', authErr, { status: 400 });
        if (isSupabaseAuthUserExistsError(authErr)) {
          return res.status(400).json({ error: ERROR_MESSAGES.AUTH.USER_EXISTS });
        }
        if (isInfrastructureError(authErr)) {
          return res.status(503).json({ error: dbErrorMessageForClient(authErr) });
        }
        const hint = errorMessageString(authErr);
        return res.status(400).json({
          error: hint || ERROR_MESSAGES?.SERVER?.REGISTRATION || 'שגיאת שרת בהרשמה',
        });
      }
      const verificationCode = generateEmailVerificationCode();
      const expires = emailCodeExpiresAt();
      try {
        await createUser({
          id: authUser.id,
          name,
          email: registerEmail,
          phone,
          role: isPrivilegedAdminRegister ? ROLES.ADMIN : ROLES.USER,
          emailVerified: isPrivilegedAdminRegister,
          ...(isPrivilegedAdminRegister
            ? {}
            : {
                emailVerificationCode: verificationCode,
                emailVerificationCodeExpires: expires,
              }),
          authProvider: 'supabase',
          createdAt: new Date().toISOString(),
        });
      } catch (dbErr) {
        try {
          await deleteAuthUser(authUser.id);
        } catch (_) {}
        const msg = errorMessageString(dbErr);
        const isDuplicate = msg.includes('duplicate key') || dbErr?.code === '23505';
        logAuthError('Registration createUser (Supabase)', dbErr, {
          status: isDuplicate ? 400 : 503,
        });
        if (isDuplicate) {
          return res.status(400).json({ error: ERROR_MESSAGES.AUTH.USER_EXISTS });
        }
        return res.status(503).json({ error: dbErrorMessageForClient(dbErr) });
      }
      const row = await findUserById(authUser.id);
      let userSafe = null;
      try {
        userSafe = row ? sanitizeUser(row) : null;
      } catch (sanitizeErr) {
        console.error('[Backend] Registration sanitizeUser:', sanitizeErr?.message || sanitizeErr);
        userSafe = row
          ? { id: row.id, name: row.name, email: row.email, role: row.role }
          : null;
      }

      let emailSent = false;
      if (!isPrivilegedAdminRegister) {
        try {
          await setEmailVerificationInAuthMeta(authUser.id, {
            code: verificationCode,
            expires,
            verified: false,
          });
        } catch (metaErr) {
          logAuthError('Registration setEmailVerificationInAuthMeta', metaErr);
        }
        try {
          emailSent = await sendVerificationCodeEmail(authUser.email, name, verificationCode);
        } catch (emailErr) {
          logAuthError('Registration sendVerificationCodeEmail (Supabase)', emailErr);
        }
      } else {
        try {
          await setEmailVerificationInAuthMeta(authUser.id, { verified: true });
        } catch (_) {}
      }

      const message = isPrivilegedAdminRegister
        ? 'חשבון מנהל נוצר בהצלחה. ניתן להתחבר מיד.'
        : emailSent
          ? (SUCCESS_MESSAGES?.AUTH?.REGISTRATION) || 'ההרשמה בוצעה בהצלחה. נשלח אליך אימייל לאימות.'
          : (SUCCESS_MESSAGES?.AUTH?.REGISTRATION_EMAIL_FAILED) ||
            'ההרשמה בוצעה בהצלחה, אך שליחת אימייל האימות נכשלה.';

      return res.status(201).json({
        message,
        emailSent: isPrivilegedAdminRegister ? false : emailSent,
        user: userSafe,
      });
    }

    const passwordStr = typeof password === 'string' ? password : String(password || '');
    let hashedPassword;
    try {
      hashedPassword = await bcrypt.hash(passwordStr, 10);
    } catch (hashErr) {
      logAuthError('Registration bcrypt.hash', hashErr, { status: 500 });
      return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.REGISTRATION || 'שגיאת שרת בהרשמה' });
    }
    if (!hashedPassword || typeof hashedPassword !== 'string' || !hashedPassword.startsWith('$2')) {
      console.error('[Backend] Registration: bcrypt.hash did not return a valid hash – refusing to save');
      return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.REGISTRATION || 'שגיאת שרת בהרשמה' });
    }
    const verificationCode = generateEmailVerificationCode();
    const newUser = {
      id: uuidv4(),
      name,
      email: registerEmail,
      phone,
      password: hashedPassword,
      role: isPrivilegedAdminRegister ? ROLES.ADMIN : ROLES.USER,
      emailVerified: isPrivilegedAdminRegister,
      ...(isPrivilegedAdminRegister
        ? {}
        : {
            emailVerificationCode: verificationCode,
            emailVerificationCodeExpires: emailCodeExpiresAt(),
          }),
      createdAt: new Date().toISOString(),
    };

    try {
      await createUser(newUser);
    } catch (err) {
      const msg = errorMessageString(err);
      const code = err?.code;
      const isDuplicate = msg.includes('E11000') || msg.includes('duplicate key');
      logAuthError('Registration createUser', err, { status: isDuplicate ? 400 : 503, payload: isDuplicate ? { reason: 'duplicate_key' } : {} });
      if (isDuplicate) {
        return res.status(400).json({ error: ERROR_MESSAGES.AUTH.USER_EXISTS });
      }
      return res.status(503).json({ error: dbErrorMessageForClient(err) });
    }
    console.log('[Auth] Registration: user created', newUser.id, newUser.email);

    let emailSent = false;
    if (!isPrivilegedAdminRegister) {
      try {
        emailSent = await sendVerificationCodeEmail(newUser.email, newUser.name, verificationCode);
      } catch (emailErr) {
        logAuthError('Registration sendVerificationCodeEmail', emailErr);
      }
      if (!emailSent) {
        console.warn('[Auth] Registration: verification email was NOT sent to', newUser.email, '- check EMAIL_USER/EMAIL_PASS in server/.env');
      } else {
        console.log('[Auth] Registration: verification email sent to', newUser.email);
      }
    }

    const message = isPrivilegedAdminRegister
      ? 'חשבון מנהל נוצר בהצלחה. ניתן להתחבר מיד.'
      : emailSent
        ? (SUCCESS_MESSAGES?.AUTH?.REGISTRATION) || 'ההרשמה בוצעה בהצלחה. נשלח אליך אימייל לאימות.'
        : (SUCCESS_MESSAGES?.AUTH?.REGISTRATION_EMAIL_FAILED) ||
          'ההרשמה בוצעה בהצלחה, אך שליחת אימייל האימות נכשלה.';

    let userSafe = null;
    try {
      userSafe = sanitizeUser(newUser);
    } catch (sanitizeErr) {
      console.error('[Backend] Registration sanitizeUser:', sanitizeErr?.message || sanitizeErr);
      userSafe = { id: newUser.id, name: newUser.name, email: newUser.email, role: newUser.role };
    }
    return res.status(201).json({
      message,
      emailSent,
      user: userSafe,
    });
  } catch (error) {
    const errMsg = errorMessageString(error);
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    console.error('[Backend] Registration (outer catch) – root cause of 500:', errMsg);
    if (isDev && error?.stack) console.error('[Backend] Registration stack:', error.stack);
    logAuthError('Registration (outer catch)', error, { status, payload: { reason: isDbError ? 'db_unavailable' : 'unexpected' } });
    const genericMessage = (ERROR_MESSAGES?.SERVER?.REGISTRATION) || 'שגיאת שרת בהרשמה';
    const message = isDbError ? dbErrorMessageForClient(error) : genericMessage;
    try {
      const payload = { error: message };
      if (isDev && !isDbError) payload.debug = errMsg;
      return res.status(status).json(payload);
    } catch (sendErr) {
      console.error('[Backend] Registration: failed to send error response:', sendErr?.message);
      try { res.status(status).json({ error: message }); } catch (_) {}
    }
  }
};

/**
 * התחברות – משתמשים עם אימייל מאומת (או legacy בלי השדה) יכולים להתחבר
 */
export const login = async (req, res) => {
  try {
    // בVercel, המשתנים לפעמים לא זמינים מיד או שהחיבור ל-DB לא הושלם. נוודא חיבור פה גם.
    await connectToDatabase();
    if (!ERROR_MESSAGES?.AUTH?.EMAIL_PASSWORD_REQUIRED) {
      console.error('[Backend] Login: ERROR_MESSAGES missing – check server/components/constants.js');
      return res.status(500).json({ error: 'שגיאת שרת בהתחברות' });
    }
    const rawEmail = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password;

    if (!rawEmail || !password) {
      return res.status(400).json({ error: ERROR_MESSAGES?.AUTH?.EMAIL_PASSWORD_REQUIRED || 'אימייל וסיסמה חובה' });
    }

    const plainPassword = typeof password === 'string' ? password : String(password ?? '');

    const respondUserNotFound = () =>
      res.status(404).json({
        error: 'אין חשבון עם האימייל הזה. יש להירשם מחדש, ואז להתחבר.',
        code: 'USER_NOT_FOUND',
      });

    const respondEmailNotVerified = async (account) => {
      const bounceRisk = await recipientBounceRisk(rawEmail);
      if (bounceRisk) {
        return res.status(400).json({
          error: bounceRisk.error,
          code: bounceRisk.code,
          suggestion: bounceRisk.suggestion || null,
        });
      }
      let emailSent = false;
      let codeAlreadyActive = false;
      if (account?.id) {
        try {
          const stored = await resolveStoredEmailVerification(account);
          const expiresOk = !stored.expires || stored.expires >= new Date().toISOString();
          if (stored.code && stored.code.length === 6 && expiresOk) {
            codeAlreadyActive = true;
          } else {
            emailSent = await issueAndSendVerificationCode(account, rawEmail);
          }
        } catch (sendErr) {
          logAuthError('Login auto-send verification code', sendErr);
        }
      }
      return res.status(403).json({
        error:
          ERROR_MESSAGES?.AUTH?.EMAIL_NOT_VERIFIED ||
          'נא לאמת את כתובת האימייל לפני ההתחברות.',
        code: 'EMAIL_NOT_VERIFIED',
        emailSent,
        codeAlreadyActive,
      });
    };

    const respondInvalidCredentials = (extra = {}) => {
      console.log('[Backend] Login: invalid credentials. email:', maskEmail(rawEmail));
      return res.status(401).json({
        error: ERROR_MESSAGES?.AUTH?.INVALID_CREDENTIALS || 'פרטי התחברות לא תקינים',
        ...extra,
      });
    };

    let user;
    try {
      user = await findUserByEmail(rawEmail);
    } catch (dbErr) {
      logAuthError('Login findUserByEmail', dbErr, { status: 503 });
      return res.status(503).json({ error: dbErrorMessageForClient(dbErr) });
    }
    if (process.env.NODE_ENV !== 'production') {
      console.log('[Backend] Login: user', user ? 'found' : 'NOT found', '| email:', maskEmail(rawEmail));
    }

    if (!user && canSignInWithSupabasePassword()) {
      let session;
      try {
        session = await signInWithPassword({ email: rawEmail, password: plainPassword });
      } catch (authErr) {
        const classified = classifySupabaseAuthError(authErr);
        logAuthError('Login signInWithPassword (no app_users row)', authErr, { status: 401 });
        if (classified.kind === 'email_not_confirmed') {
          return respondEmailNotVerified(null);
        }
        if (classified.kind === 'infrastructure') {
          return res.status(503).json({ error: dbErrorMessageForClient(authErr) });
        }
        const authAccount = await findAuthUserByEmail(rawEmail);
        if (!authAccount) return respondUserNotFound();
        return respondInvalidCredentials();
      }
      try {
        let u = await findUserById(session.user.id);
        if (!u) {
          console.log(
            '[Backend] Login: Supabase auth OK but app_users missing – provisioning profile. email:',
            maskEmail(rawEmail)
          );
          u = await provisionAppUserFromSupabaseAuth(session.user, rawEmail);
        }
        if (!u) {
          return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת בהתחברות' });
        }
        u = await ensureAdminEmailVerified(u, rawEmail);
        if (!(await isAppEmailVerified(u)) && !isAnyAdminPanelEmail(rawEmail)) {
          return respondEmailNotVerified(u);
        }
        const result = await buildLoginSuccessResponse(u, rawEmail, session.access_token);
        if (result.error) {
          return res.status(result.status).json({ error: result.error });
        }
        console.log('[Backend] Login success (Supabase provision) for', maskEmail(rawEmail));
        return res.json(result.body);
      } catch (provisionErr) {
        logAuthError('Login provision app_users profile', provisionErr, { status: 500 });
        if (isInfrastructureError(provisionErr)) {
          return res.status(503).json({ error: dbErrorMessageForClient(provisionErr) });
        }
        return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת בהתחברות' });
      }
    }

    if (!user) {
      console.log('[Backend] Login: user not found, returning 404. email:', maskEmail(rawEmail));
      const authAccount = canSignInWithSupabasePassword() ? await findAuthUserByEmail(rawEmail) : null;
      if (authAccount) return respondInvalidCredentials();
      return respondUserNotFound();
    }

    const usesSupabaseAuth = user.authProvider === 'supabase';

    if (usesSupabaseAuth || canSignInWithSupabasePassword()) {
      if (!canSignInWithSupabasePassword()) {
        if (usesSupabaseAuth) {
          return res.status(503).json({
            error:
              'השרת לא מוגדר להתחברות Supabase Auth. הוסף SUPABASE_ANON_KEY ל-server/.env (ו-AUTH_PROVIDER=supabase).',
          });
        }
      } else {
        try {
          const session = await signInWithPassword({ email: rawEmail, password: plainPassword });
          let u = await findUserById(session.user.id);
          if (!u) {
            u = user;
          }
          u = await ensureAdminEmailVerified(u, rawEmail);
          if (!(await isAppEmailVerified(u)) && !isAnyAdminPanelEmail(rawEmail)) {
            return respondEmailNotVerified(u);
          }
          const result = await buildLoginSuccessResponse(u, rawEmail, session.access_token);
          if (result.error) {
            return res.status(result.status).json({ error: result.error });
          }
          console.log('[Backend] Login success (Supabase) for', maskEmail(rawEmail));
          return res.json(result.body);
        } catch (authErr) {
          const classified = classifySupabaseAuthError(authErr);
          logAuthError('Login signInWithPassword', authErr, { status: 401 });

          if (classified.kind === 'email_not_confirmed') {
            return respondEmailNotVerified(user);
          }
          if (classified.kind === 'infrastructure') {
            return res.status(503).json({ error: dbErrorMessageForClient(authErr) });
          }

          const bcryptOk = await compareStoredPassword(user, plainPassword);
          if (bcryptOk) {
            user = await ensureAdminEmailVerified(user, rawEmail);
            if (!(await isAppEmailVerified(user)) && !isAnyAdminPanelEmail(rawEmail)) {
              return respondEmailNotVerified(user);
            }
            const emailForJwt =
              typeof user.email === 'string' ? user.email : String(user.email ?? '');
            const token = signToken({
              id: user.id != null ? String(user.id) : '',
              email: emailForJwt,
              role: normalizeUserRole(user.role),
            });
            const result = await buildLoginSuccessResponse(user, rawEmail, token);
            if (result.error) {
              return res.status(result.status).json({ error: result.error });
            }
            console.log('[Backend] Login success (bcrypt fallback) for', maskEmail(rawEmail));
            return res.json(result.body);
          }

          if (!usesSupabaseAuth) {
            /* נמשיך לנתיב bcrypt למטה */
          } else {
            return respondInvalidCredentials({
              hint:
                !(await isAppEmailVerified(user))
                  ? 'EMAIL_VERIFICATION_MAY_BE_REQUIRED'
                  : undefined,
            });
          }
        }
      }
    }

    const isValidPassword = await compareStoredPassword(user, plainPassword);
    if (process.env.NODE_ENV !== 'production') {
      console.log('[Backend] Login: bcrypt.compare result:', isValidPassword);
    }
    if (!isValidPassword) {
      return respondInvalidCredentials({
        hint:
          !(await isAppEmailVerified(user)) ? 'EMAIL_VERIFICATION_MAY_BE_REQUIRED' : undefined,
      });
    }

    user = await ensureAdminEmailVerified(user, rawEmail);
    if (!(await isAppEmailVerified(user)) && !isAnyAdminPanelEmail(rawEmail)) {
      return respondEmailNotVerified(user);
    }

    const emailForJwt = typeof user.email === 'string' ? user.email : String(user.email ?? '');
    const token = signToken({
      id: user.id != null ? String(user.id) : '',
      email: emailForJwt,
      role: normalizeUserRole(user.role),
    });
    const result = await buildLoginSuccessResponse(user, rawEmail, token);
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    console.log('[Backend] Login success for', maskEmail(rawEmail));
    return res.json(result.body);
  } catch (error) {
    const errMsg = errorMessageString(error);
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    console.error('[Backend] Login (outer catch) – root cause of 500:', errMsg);
    logAuthError('Login controller', error, {
      status,
      payload: { error: error?.message },
    });
    const genericMessage = (ERROR_MESSAGES?.SERVER?.LOGIN) || 'שגיאת שרת בהתחברות';
    const message = isDbError ? dbErrorMessageForClient(error) : genericMessage;
    const payload = { error: message };
    if (isDev && !isDbError) payload.debug = errMsg;
    res.status(status).json(payload);
  }
};

/**
 * משתמש מחובר (me) – isPrimaryAdmin רק למנהל המערכת היחיד (מייל + role admin)
 */
export const getMe = async (req, res) => {
  try {
    await connectToDatabase();
    if (!req.user?.id) {
      return res.status(401).json({ error: ERROR_MESSAGES?.AUTH?.TOKEN_INVALID || 'טוקן לא תקין' });
    }
    let user = await findUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: ERROR_MESSAGES?.AUTH?.USER_NOT_FOUND || 'משתמש לא נמצא' });
    }
    const meCanon = String(req.user?.email || user.email || '')
      .trim()
      .toLowerCase();
    user = await ensurePrivilegedAdminRoleInDb(user, meCanon);
    const fresh = await findUserById(req.user.id);
    if (fresh) user = fresh;
    let out = serializeUserForClient(user);
    if (!out) {
      out = {
        id: String(user.id),
        name: String(user.name || ''),
        email: String(user.email || ''),
        role: normalizeUserRole(user.role),
      };
    }
    applyAdminClientFlags(out, user.role, meCanon);
    res.json(out);
  } catch (error) {
    const errMsg = errorMessageString(error);
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    console.error('[Backend] getMe – root cause:', errMsg);
    logAuthError('getMe', error, { status });
    const msg = isDbError
      ? dbErrorMessageForClient(error)
      : (ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת');
    res.status(status).json({ error: msg });
  }
};

/**
 * אימות אימייל לפי קוד 6 ספרות – POST /verify-code
 */
export const verifyCode = async (req, res) => {
  try {
    await connectToDatabase();
    const email = (req.body.email || '').trim().toLowerCase();
    const code = (req.body.code || '').trim().replace(/\D/g, '').slice(0, 6);

    if (!email || !code || code.length !== 6) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.VERIFICATION_CODE_INVALID });
    }

    const user = await findUserByEmail(email);
    if (!user) {
      console.log('[Backend] Verify code: user not found, returning 400. email:', maskEmail(email));
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.VERIFICATION_CODE_INVALID });
    }

    /* כבר מאומת – מחזירים הצלחה (אידמפוטנטי) במקום שגיאה מבלבלת */
    if (await isAppEmailVerified(user)) {
      return res.json({ message: SUCCESS_MESSAGES.AUTH.EMAIL_VERIFIED });
    }

    const now = new Date().toISOString();
    const stored = await resolveStoredEmailVerification(user);
    const storedCode = stored.code;
    const expires = stored.expires;

    if (!storedCode || !secureCompare(storedCode, code)) {
      console.log('[Backend] Verify code: code mismatch, returning 400. email:', maskEmail(email), '| hasStored:', !!storedCode);
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.VERIFICATION_CODE_INVALID });
    }
    if (expires && expires < now) {
      console.log('[Backend] Verify code: code expired, returning 400. email:', maskEmail(email));
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.VERIFICATION_CODE_EXPIRED });
    }

    const updated = await updateUserById(user.id, {
      emailVerified: true,
      emailVerificationCode: null,
      emailVerificationCodeExpires: null,
    });
    try {
      await setEmailVerificationInAuthMeta(user.id, { verified: true });
    } catch (metaErr) {
      logAuthError('Verify code setEmailVerificationInAuthMeta', metaErr);
    }
    if (!updated) {
      /* גם אם עדכון app_users נכשל (סכמה שטוחה) – Auth metadata כבר מסומן; מאפשרים הצלחה */
      console.warn('[Backend] Verify code: updateUserById returned null; relying on Auth metadata. user.id:', user.id);
    }

    console.log('[Backend] Verify code success for', maskEmail(email));
    return res.json({ message: SUCCESS_MESSAGES.AUTH.EMAIL_VERIFIED });
  } catch (error) {
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    logAuthError('Verify code controller', error, { status });
    const message = isDbError ? dbErrorMessageForClient(error) : ERROR_MESSAGES.AUTH.VERIFICATION_CODE_INVALID;
    return res.status(status).json({ error: message });
  }
};

/**
 * שליחה חוזרת של אימייל אימות (למשתמש שעדיין לא אימת)
 */
export const resendVerificationEmail = async (req, res) => {
  try {
    await connectToDatabase();
    const email = (req.body.email || '').trim();
    if (!email) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.EMAIL_PASSWORD_REQUIRED });
    }
    const bounceRisk = await recipientBounceRisk(email);
    if (bounceRisk) {
      return res.status(400).json({
        error: bounceRisk.error,
        code: bounceRisk.code,
        suggestion: bounceRisk.suggestion || null,
      });
    }
    const user = await findUserByEmail(email);
    if (!user) {
      return res.status(404).json({
        error: 'אין חשבון עם האימייל הזה. יש להירשם מחדש, ואז להתחבר.',
        code: 'USER_NOT_FOUND',
      });
    }
    if (user.emailVerified) {
      return res.status(400).json({ error: 'האימייל כבר אומת. ניתן להתחבר.' });
    }
    if (await isAppEmailVerified(user)) {
      return res.status(400).json({ error: 'האימייל כבר אומת. ניתן להתחבר.' });
    }
    const verificationCode = generateEmailVerificationCode();
    const expires = emailCodeExpiresAt();
    await updateUserById(user.id, {
      emailVerificationCode: verificationCode,
      emailVerificationCodeExpires: expires,
      emailVerified: false,
    });
    try {
      await setEmailVerificationInAuthMeta(user.id, {
        code: verificationCode,
        expires,
        verified: false,
      });
    } catch (metaErr) {
      logAuthError('Resend setEmailVerificationInAuthMeta', metaErr);
    }
    let sent = false;
    try {
      /* שולחים לכתובת מהבקשה (מנורמלת), לא ל-user.email שעלול להיות ישן */
      const recipientEmail = email.trim().toLowerCase();
      sent = await sendVerificationCodeEmail(recipientEmail, user.name, verificationCode);
    } catch (emailErr) {
      logAuthError('Resend verification sendVerificationCodeEmail', emailErr);
    }
    const resendFailMessage = 'שליחת האימייל נכשלה (בדוק לוגים בשרת). השתמש באימות דרך הטלפון למטה, או וודא ש-SMTP מוגדר ב-server/.env (ל-Gmail: סיסמאת אפליקציה). בכל מקרה – בדוק דואר זבל (Spam) וכל התיקיות.';
    res.json({
      message: sent ? SUCCESS_MESSAGES.AUTH.VERIFICATION_EMAIL_SENT : resendFailMessage,
    });
  } catch (error) {
    logAuthError('Resend verification controller', error, {
      status: isInfrastructureError(error) ? 503 : 500,
    });
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    const message = isDbError ? dbErrorMessageForClient(error) : ERROR_MESSAGES.SERVER.REGISTRATION;
    res.status(status).json({ error: message });
  }
};

/**
 * בקשת קוד אימות לטלפון – שולח SMS למספר שנרשם אצל המשתמש
 */
export const requestPhoneVerification = async (req, res) => {
  try {
    await connectToDatabase();
    const email = (req.body.email || '').trim();
    if (!email) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.EMAIL_PASSWORD_REQUIRED });
    }
    const user = await findUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: ERROR_MESSAGES.AUTH.INVALID_CREDENTIALS });
    }
    if (user.emailVerified) {
      return res.status(400).json({ error: 'האימייל כבר אומת. ניתן להתחבר.' });
    }
    const phone = (user.phone || '').trim();
    if (!phone) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.PHONE_REQUIRED });
    }
    const code = generatePhoneCode();
    const expires = phoneCodeExpiresAt();
    await updateUserById(user.id, {
      phoneVerificationCode: code,
      phoneVerificationCodeExpires: expires,
    });
    const sent = await sendVerificationSms(phone, code);
    res.json({
      message: sent ? SUCCESS_MESSAGES.AUTH.PHONE_CODE_SENT : 'קוד האימות: ' + code + ' (SMS לא מוגדר – ראה לוג בשרת).',
    });
  } catch (error) {
    logAuthError('Request phone verification controller', error, {
      status: isInfrastructureError(error) ? 503 : 500,
    });
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    const message = isDbError ? dbErrorMessageForClient(error) : ERROR_MESSAGES.SERVER.REGISTRATION;
    res.status(status).json({ error: message });
  }
};

/**
 * אימות קוד SMS – מסמן את המשתמש כמאומת ומחזיר טוקן (התחברות אוטומטית)
 */
export const verifyPhone = async (req, res) => {
  try {
    await connectToDatabase();
    const email = (req.body.email || '').trim().toLowerCase();
    const code = (req.body.code || '').trim();
    if (!email || !code) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.PHONE_CODE_INVALID });
    }
    const user = await findUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: ERROR_MESSAGES.AUTH.INVALID_CREDENTIALS });
    }
    const now = new Date().toISOString();
    const storedPhoneCode = (user.phoneVerificationCode || '').toString().trim();
    const providedPhoneCode = (code || '').toString().trim();
    const phoneCodeOk = secureCompare(storedPhoneCode, providedPhoneCode);
    const phoneTimeOk =
      user.phoneVerificationCodeExpires && user.phoneVerificationCodeExpires >= now;
    if (!phoneCodeOk || !phoneTimeOk) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.PHONE_CODE_INVALID });
    }
    await updateUserById(user.id, {
      emailVerified: true,
      phoneVerificationCode: null,
      phoneVerificationCodeExpires: null,
    });
    try {
      await setEmailVerificationInAuthMeta(user.id, { verified: true });
    } catch (_) {}
    let refreshed = await findUserById(user.id);
    if (!refreshed) {
      return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת בהתחברות' });
    }
    refreshed = await ensurePrivilegedAdminRoleInDb(refreshed, email);
    const token = signToken({
      id: refreshed.id,
      email: refreshed.email,
      role: normalizeUserRole(refreshed.role),
    });
    const userOut = serializeUserForClient({ ...refreshed, emailVerified: true });
    if (!userOut) {
      return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת בהתחברות' });
    }
    applyAdminClientFlags(userOut, refreshed.role, email);
    res.json({
      message: SUCCESS_MESSAGES.AUTH.PHONE_VERIFIED,
      token,
      user: userOut,
    });
  } catch (error) {
    logAuthError('Verify phone controller', error, {
      status: isInfrastructureError(error) ? 503 : 500,
    });
    const isDbError = isInfrastructureError(error);
    const status = isDbError ? 503 : 500;
    const message = isDbError ? dbErrorMessageForClient(error) : ERROR_MESSAGES.AUTH.PHONE_CODE_INVALID;
    res.status(status).json({ error: message });
  }
};

/**
 * בקשת קוד איפוס סיסמה – שולח קוד 6 ספרות למייל (תוקף 15 דקות)
 * מחזיר תמיד הודעה זהה (מטעמי אבטחה) גם אם האימייל לא קיים.
 */
export const requestPasswordReset = async (req, res) => {
  try {
    await connectToDatabase();
    const email = (req.body.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.EMAIL_PASSWORD_REQUIRED });
    }
    const bounceRisk = await recipientBounceRisk(email);
    if (bounceRisk) {
      return res.status(400).json({
        error: bounceRisk.error,
        code: bounceRisk.code,
        suggestion: bounceRisk.suggestion || null,
      });
    }
    const user = await findUserByEmail(email);
    if (user) {
      const code = generateEmailVerificationCode();
      const expires = emailCodeExpiresAt();
      /* תמיד שולחים לכתובת שהלקוח הזין בבקשה – לא ל-user.email ישן/שגוי מהמסד */
      const recipientEmail = email;
      await updateUserById(user.id, {
        passwordResetCode: code,
        passwordResetCodeExpires: expires,
        /* מסנכרנים אימייל אם העמודה/JSON היו לא עקביים */
        email: recipientEmail,
      });
      try {
        await setPasswordResetInAuthMeta(user.id, { code, expires });
      } catch (metaErr) {
        logAuthError('Password reset setPasswordResetInAuthMeta', metaErr);
      }
      const sent = await sendPasswordResetCodeEmail(recipientEmail, user.name, code);
      console.log(
        '[Auth] Password reset requested for',
        maskEmail(recipientEmail),
        '| userId:',
        user.id,
        '| emailSent:',
        sent
      );
      if (process.env.NODE_ENV !== 'production' && !sent) {
        console.log('[Backend] Password reset code (email not sent):', code);
      }
    }
    const message = SUCCESS_MESSAGES.AUTH.PASSWORD_RESET_SENT || 'אם הכתובת קיימת במערכת, נשלח אליך קוד איפוס סיסמה. בדוק דואר זבל.';
    return res.json({ message });
  } catch (error) {
    logAuthError('Request password reset', error, { status: 500 });
    return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת' });
  }
};

/**
 * איפוס סיסמה – אימות קוד והגדרת סיסמה חדשה
 */
export const resetPassword = async (req, res) => {
  try {
    await connectToDatabase();
    const email = (req.body.email || '').trim().toLowerCase();
    const code = (req.body.code || '').trim().replace(/\D/g, '').slice(0, 6);
    const newPassword = req.body.newPassword;

    if (!email || !code || code.length !== 6) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.PASSWORD_RESET_CODE_INVALID });
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.PASSWORD_REQUIRED });
    }

    const user = await findUserByEmail(email);
    if (!user) {
      return res.status(400).json({ error: ERROR_MESSAGES.AUTH.PASSWORD_RESET_CODE_INVALID });
    }

    const now = new Date().toISOString();
    const stored = await resolveStoredPasswordReset(user);
    const storedCode = stored.code;
    const expires = stored.expires;

    if (!storedCode || !secureCompare(storedCode, code)) {
      return res.status(400).json({
        error: ERROR_MESSAGES.AUTH.PASSWORD_RESET_CODE_INVALID,
        code: 'CODE_MISMATCH',
      });
    }
    if (expires && expires < now) {
      return res.status(400).json({
        error: ERROR_MESSAGES.AUTH.PASSWORD_RESET_CODE_EXPIRED,
        code: 'CODE_EXPIRED',
      });
    }

    if (user.authProvider === 'supabase') {
      if (!canSignInWithSupabasePassword()) {
        return res.status(503).json({
          error:
            'השרת לא מוגדר לעדכון סיסמת Supabase. וודא SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY ו-SUPABASE_ANON_KEY.',
        });
      }
      try {
        await updateAuthUserPassword(user.id, String(newPassword));
      } catch (e) {
        logAuthError('Reset password Supabase updateUserById', e, { status: 500 });
        return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת' });
      }
      await updateUserById(user.id, {
        passwordResetCode: null,
        passwordResetCodeExpires: null,
      });
    } else {
      const hashedPassword = await bcrypt.hash(String(newPassword), 10);
      await updateUserById(user.id, {
        password: hashedPassword,
        passwordResetCode: null,
        passwordResetCodeExpires: null,
      });
    }
    try {
      await setPasswordResetInAuthMeta(user.id, { code: null, expires: null });
    } catch (_) {}

    const message = SUCCESS_MESSAGES.AUTH.PASSWORD_RESET_SUCCESS || 'הסיסמה עודכנה בהצלחה. התחבר עם הסיסמה החדשה.';
    return res.json({ message });
  } catch (error) {
    logAuthError('Reset password', error, { status: 500 });
    return res.status(500).json({ error: ERROR_MESSAGES?.SERVER?.LOGIN || 'שגיאת שרת' });
  }
};
