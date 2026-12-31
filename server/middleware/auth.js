import jwt from 'jsonwebtoken';
import { findUserById, updateUserById } from '../models/User.js';
import { ERROR_MESSAGES, ROLES, isUserRoleAdmin } from '../components/constants.js';
import { connectToDatabase } from '../db/database.js';
import { isAnyAdminPanelEmail, isRevokedStaffEmail, accountHasStaffAccess } from '../utils/adminEmails.js';
import { ensureStaffAccessLoaded } from '../utils/staffAccessStore.js';
import { getSupabaseAdmin } from '../db/supabaseClient.js';

const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-this';

async function demoteRevokedStaffIfNeeded(user, email) {
  if (!user?.id || !isRevokedStaffEmail(email)) return user;
  if (!isUserRoleAdmin(user.role)) return user;
  const updated = await updateUserById(user.id, { role: ROLES.USER });
  return updated || { ...user, role: ROLES.USER };
}

/**
 * Middleware - אימות טוקן JWT + וידוא שהאימייל מאומת (האתר מחכה לאימות)
 */
export const authenticateToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: ERROR_MESSAGES?.AUTH?.TOKEN_REQUIRED || 'נדרש טוקן גישה' });
  }

  try {
    await connectToDatabase();
    await ensureStaffAccessLoaded();
    const sb = getSupabaseAdmin();
    const { data: got, error: authErr } = await sb.auth.getUser(token);
    if (!authErr && got?.user) {
      const authUser = got.user;
      let user = await findUserById(authUser.id);
      if (!user) {
        return res.status(403).json({ error: ERROR_MESSAGES?.AUTH?.TOKEN_INVALID || 'טוקן לא תקין או שפג תוקפו' });
      }
      const profileEmail = String(user.email || '').trim().toLowerCase();
      const authEmail = String(authUser.email || '').trim().toLowerCase();
      const panelEmail = authEmail || profileEmail;
      user = await demoteRevokedStaffIfNeeded(user, panelEmail);
      const confirmed = !!authUser.email_confirmed_at;
      if (!confirmed && user.emailVerified === false && !isAnyAdminPanelEmail(panelEmail)) {
        return res.status(403).json({
          error: ERROR_MESSAGES?.AUTH?.EMAIL_NOT_VERIFIED || 'נא לאמת את כתובת האימייל',
          code: 'EMAIL_NOT_VERIFIED',
        });
      }
      req.user = {
        id: user.id,
        email: panelEmail,
        role: user.role,
      };
      return next();
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    let user = await findUserById(decoded.id);
    if (!user) {
      return res.status(403).json({ error: ERROR_MESSAGES?.AUTH?.TOKEN_INVALID || 'טוקן לא תקין או שפג תוקפו' });
    }
    const jwtEmail = String(decoded.email || '').trim().toLowerCase();
    const profileEmail = String(user.email || '').trim().toLowerCase();
    const panelEmail = jwtEmail || profileEmail;
    user = await demoteRevokedStaffIfNeeded(user, panelEmail);
    if (user.emailVerified === false && !isAnyAdminPanelEmail(panelEmail)) {
      return res.status(403).json({
        error: ERROR_MESSAGES?.AUTH?.EMAIL_NOT_VERIFIED || 'נא לאמת את כתובת האימייל',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
    req.user = { id: user.id, email: panelEmail, role: user.role };
    next();
  } catch (err) {
    return res.status(403).json({ error: ERROR_MESSAGES?.AUTH?.TOKEN_INVALID || 'טוקן לא תקין או שפג תוקפו' });
  }
};

/**
 * Middleware — גישה ל־/admin למנהל ראשי או משנה.
 * מייל שהוסר מהצוות נחסם גם אם role במסד עדיין admin.
 */
export const isAdmin = async (req, res, next) => {
  try {
    await ensureStaffAccessLoaded();
    const userEmail = (req.user?.email || '').trim().toLowerCase();
    if (accountHasStaffAccess(userEmail, req.user?.role)) {
      return next();
    }
    return res.status(403).json({ error: ERROR_MESSAGES?.AUTH?.ADMIN_REQUIRED || 'נדרשת הרשאת מנהל מערכת' });
  } catch (err) {
    return res.status(403).json({ error: ERROR_MESSAGES?.AUTH?.ADMIN_REQUIRED || 'נדרשת הרשאת מנהל מערכת' });
  }
};
