import { readUsers, findUserById, findUserByEmail, updateUserById, deleteUserById } from '../models/User.js';
import { readCases, findCaseById, findCasesByUserId, updateCase, deleteCase, deleteCasesByIds, isStaffAgreementRecord } from '../models/Case.js';
import { readPayouts, createPayout } from '../models/Payout.js';
import { DEFAULT_UNKNOWN, CASE_STATUS, RENEWAL_MONTHS, isUserRoleAdmin } from '../components/constants.js';
import {
  isAnyAdminPanelEmail,
  isSuperAdminEmail,
  canEditSubmittedFormText,
  canAccessInsuranceCases,
  getSecondaryAdminEmails,
  accountHasStaffAccess,
  isRevokedStaffEmail,
  isFormerStaffEmail,
  isRevokedAdminAliasEmail,
  DEFAULT_SECONDARY_ADMIN_EMAILS,
  getStaffAccessOverrides,
} from '../utils/adminEmails.js';
import { ensureStaffAccessLoaded, saveStaffAccessOverrides } from '../utils/staffAccessStore.js';
import {
  sendDeferredPaymentApprovedToClient,
  sendDeferredPaymentRequestApprovedAwaitingDate,
  sendDeferredPaymentRequireEarlierDateEmail,
  sendCaseStageUpdateEmail,
} from '../services/email.js';
import { sendWhatsAppMessage } from '../services/whatsapp.js';
import {
  parseYyyyMmDd,
  utcTodayYyyyMmDd,
  todayIsraelYyyyMmDd,
  subtractOneDayYmd,
} from '../utils/deferredPaymentDates.js';
import { storagePathOf, withSignedCaseMediaForAdmin } from '../utils/caseMediaUrls.js';
import { deleteFromSupabase, downloadFromSupabase } from '../services/supabaseStorage.js';
import { zipStore } from '../utils/zipStore.js';
import { recordAdminCaseChange, processingChangeSteps, statusChangeSteps } from '../services/adminChangeNotice.js';
import { caseOwnerNameError, normalizeCaseOwnerName } from '../utils/caseOwnerName.js';
import {
  listUnseenAdminNotices,
  markAdminNoticeSeen,
} from '../models/AdminNotice.js';
import crypto from 'crypto';

function insuranceDeskDenied(req, res) {
  const email = String(req.user?.email || '').trim().toLowerCase();
  if (isRevokedStaffEmail(email)) {
    res.status(403).json({ error: 'אין הרשאה לתיקי לקוחות רגילים' });
    return true;
  }
  if (canAccessInsuranceCases(email) || isUserRoleAdmin(req.user?.role)) return false;
  res.status(403).json({ error: 'אין הרשאה לתיקי לקוחות רגילים' });
  return true;
}

function caseDeskDenied(req, res, caseData) {
  if (isCreditAgreementCase(caseData)) {
    res.status(404).json({ error: 'תיק לא נמצא' });
    return true;
  }
  return insuranceDeskDenied(req, res);
}

/**
 * קבלת תיק בודד לפי מזהה (מנהל בלבד) – כולל כל פרטי הטופס
 */
export const getCaseById = async (req, res) => {
  try {
    const { id } = req.params;
    const caseData = await findCaseById(id);
    if (!caseData || isStaffAgreementRecord(caseData)) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;
    const [user, caseWithUrls] = await Promise.all([
      caseData.userId ? findUserById(caseData.userId) : Promise.resolve(null),
      withSignedCaseMediaForAdmin(caseData),
    ]);
    res.json({
      ...caseWithUrls,
      userName: user?.name ?? DEFAULT_UNKNOWN,
      userEmail: user?.email ?? DEFAULT_UNKNOWN,
      userPhone: user?.phone ?? DEFAULT_UNKNOWN,
    });
  } catch (error) {
    res.status(500).json({ error: 'שגיאה בשליפת התיק' });
  }
};

function fileLabel(category, index) {
  const value = String(category || '');
  if (value.includes('passport')) return `דרכון-${index + 1}`;
  if (value.includes('ssn')) return `סושיאל-${index + 1}`;
  if (value.includes('medical')) return `מסמך-רפואי-${index + 1}`;
  if (value === 'birth') return `תעודת-לידה-${index + 1}`;
  if (value === 'payment') return `אישור-תשלום-${index + 1}`;
  if (value === 'marriage_certificate_us') return `תעודת-נישואין-${index + 1}`;
  if (value === 'id_doc') return `זיהוי-${index + 1}`;
  if (value === 'card_photo') return `צילום-כרטיס-${index + 1}`;
  return `מסמך-${index + 1}`;
}

function extensionOf(storagePath) {
  const match = String(storagePath || '').match(/\.([a-z0-9]{2,5})$/i);
  return match ? match[1].toLowerCase() : 'jpg';
}

function collectCaseFiles(caseData) {
  const files = [];
  const add = (storagePath, label) => {
    const path = storagePathOf(storagePath);
    if (!path || files.some((file) => file.path === path)) return;
    const base = String(label || 'קובץ').replace(/[\\/:*?"<>|]/g, '').trim() || 'קובץ';
    files.push({ path, name: `${String(files.length + 1).padStart(2, '0')}-${base}.${extensionOf(path)}` });
  };
  add(caseData?.idCardPhoto, 'תעודת-זהות');
  add(caseData?.idCardAnnex, 'נספח');
  add(caseData?.signatureImage, 'חתימה');
  add(caseData?.agentSignatureImage, 'חתימת-סוכן');
  add(caseData?.hraDetails?.imagePath, 'תמונת-HRA');
  add(caseData?.hraDetails?.filePath, 'קובץ-HRA');
  const extraHraFiles = Array.isArray(caseData?.hraDetails?.extraFiles) ? caseData.hraDetails.extraFiles : [];
  extraHraFiles.forEach((file, index) => add(file?.path, `קובץ-HRA-${index + 2}`));
  const meta = Array.isArray(caseData?.attachmentMeta) ? caseData.attachmentMeta : [];
  if (meta.length > 0) {
    meta.forEach((item, index) => add(item?.path, fileLabel(item?.category, index)));
  } else if (Array.isArray(caseData?.attachments)) {
    caseData.attachments.forEach((item, index) => add(typeof item === 'string' ? item : item?.path, `מסמך-${index + 1}`));
  }
  const members = Array.isArray(caseData?.personalDetails?.addedMembers) ? caseData.personalDetails.addedMembers : [];
  members.forEach((member, memberIndex) => {
    const images = Array.isArray(member?.images) ? member.images : [];
    const who = String(member?.fullName || `אדם-${memberIndex + 1}`).replace(/[\\/:*?"<>|]/g, '').trim();
    images.forEach((image, imageIndex) => add(typeof image === 'string' ? image : image?.path, `${who}-${imageIndex + 1}`));
  });
  return files;
}

async function caseFileForRequest(req, res, storagePath) {
  const requested = storagePathOf(storagePath);
  if (!requested) {
    res.status(400).json({ error: 'קובץ לא תקין' });
    return null;
  }
  const caseData = await findCaseById(req.params.id);
  if (!caseData) {
    res.status(404).json({ error: 'תיק לא נמצא' });
    return null;
  }
  if (caseDeskDenied(req, res, caseData)) return null;
  const match = collectCaseFiles(caseData).find((file) => file.path === requested);
  if (!match) {
    res.status(404).json({ error: 'הקובץ לא שייך לתיק' });
    return null;
  }
  const downloaded = await downloadFromSupabase(requested);
  if (!downloaded) {
    res.status(404).json({ error: 'הקובץ לא נמצא' });
    return null;
  }
  return { ...match, ...downloaded };
}

function sendAttachment(res, buffer, contentType, filename) {
  const asciiName = String(filename || 'file').replace(/[^\x20-\x7E]/g, '_') || 'file';
  res.setHeader('Content-Type', contentType || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename || 'file')}`
  );
  res.send(buffer);
}

export const downloadCaseFile = async (req, res) => {
  try {
    const file = await caseFileForRequest(req, res, req.query.path);
    if (!file) return;
    return sendAttachment(res, file.buffer, file.contentType, file.name);
  } catch (error) {
    console.error('downloadCaseFile error:', error);
    return res.status(500).json({ error: 'שגיאה בהורדת הקובץ' });
  }
};

export const downloadCaseImagesZip = async (req, res) => {
  try {
    const caseData = await findCaseById(req.params.id);
    if (!caseData) return res.status(404).json({ error: 'תיק לא נמצא' });
    if (caseDeskDenied(req, res, caseData)) return;
    const listed = collectCaseFiles(caseData);
    if (!listed.length) return res.status(404).json({ error: 'אין תמונות להורדה' });
    const packed = [];
    for (const file of listed) {
      const downloaded = await downloadFromSupabase(file.path);
      if (!downloaded?.buffer?.length) continue;
      packed.push({ name: file.name, buffer: downloaded.buffer });
    }
    if (!packed.length) return res.status(404).json({ error: 'התמונות לא נמצאו' });
    return sendAttachment(res, zipStore(packed), 'application/zip', 'תמונות-התיק.zip');
  } catch (error) {
    console.error('downloadCaseImagesZip error:', error);
    return res.status(500).json({ error: 'שגיאה בהורדת התמונות' });
  }
};

function canonicalUploadPath(value) {
  if (value && typeof value === 'object') {
    return canonicalUploadPath(value.storagePath || value.path || value.url || '');
  }
  let raw = String(value || '').trim().split('?')[0].split('#')[0];
  if (!raw) return '';
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* השאר את המחרוזת כמו שהיא */
  }
  const at = raw.lastIndexOf('uploads/');
  if (at === -1) return '';
  const sliced = raw.slice(at);
  if (sliced.includes('..') || sliced.includes('\\') || sliced.includes('\0') || sliced.length > 500) return '';
  if (!/^uploads\/[^/]+$/.test(sliced)) return '';
  return sliced;
}

function protectedCasePaths(caseData) {
  return new Set(
    [
      caseData?.signatureImage,
      caseData?.agentSignatureImage,
      caseData?.hraDetails?.imagePath,
      caseData?.hraDetails?.filePath,
      ...(Array.isArray(caseData?.hraDetails?.extraFiles) ? caseData.hraDetails.extraFiles.map((file) => file?.path) : []),
    ]
      .map((item) => canonicalUploadPath(item))
      .filter(Boolean)
  );
}

function caseStillUsesPath(caseData, requested) {
  if (!requested || !caseData) return false;
  const slots = [
    caseData.idCardPhoto,
    caseData.idCardAnnex,
    caseData.signatureImage,
    caseData.agentSignatureImage,
    caseData.hraDetails?.imagePath,
    caseData.hraDetails?.filePath,
    ...(Array.isArray(caseData.hraDetails?.extraFiles) ? caseData.hraDetails.extraFiles.map((file) => file?.path) : []),
    caseData.approvedBenefits?.amountImagePath,
  ];
  if (slots.some((item) => canonicalUploadPath(item) === requested)) return true;
  const meta = Array.isArray(caseData.attachmentMeta) ? caseData.attachmentMeta : [];
  if (meta.some((item) => canonicalUploadPath(item?.path) === requested)) return true;
  const attachments = Array.isArray(caseData.attachments) ? caseData.attachments : [];
  if (attachments.some((item) => canonicalUploadPath(item) === requested)) return true;
  const members = Array.isArray(caseData.personalDetails?.addedMembers) ? caseData.personalDetails.addedMembers : [];
  return members.some(
    (member) => Array.isArray(member?.images) && member.images.some((image) => canonicalUploadPath(image) === requested)
  );
}

/**
 * המנהל הראשי מסיר תמונה או מסמך שהלקוח העלה.
 * חתימה וקבצי HRA נשארים.
 */
export const removeCaseClientImage = async (req, res) => {
  try {
    if (!canEditSubmittedFormText(req.user?.email)) {
      return res.status(403).json({ error: 'רק המנהל הראשי יכול להסיר תמונה מתיק שנשלח.' });
    }
    const caseData = await findCaseById(req.params.id);
    if (!caseData) return res.status(404).json({ error: 'תיק לא נמצא' });
    if (caseDeskDenied(req, res, caseData)) return;

    const field = req.body?.field === 'idCardPhoto' || req.body?.field === 'idCardAnnex' ? req.body.field : '';
    const requested = canonicalUploadPath(req.body?.path);
    if (!requested && !field) return res.status(400).json({ error: 'קובץ לא תקין' });
    if (requested && protectedCasePaths(caseData).has(requested)) {
      return res.status(400).json({ error: 'אפשר להסיר רק תמונות ומסמכים שהלקוח העלה.' });
    }

    const updates = {};
    let removedCount = 0;
    const clearSlot = (name) => {
      if (!caseData[name]) return;
      const currentPath = canonicalUploadPath(caseData[name]);
      const named = field === name && (!requested || !currentPath || currentPath === requested);
      const matched = Boolean(requested) && currentPath === requested;
      if (!named && !matched) return;
      updates[name] = null;
      removedCount += 1;
    };
    clearSlot('idCardPhoto');
    clearSlot('idCardAnnex');

    if (requested && Array.isArray(caseData.attachmentMeta) && caseData.attachmentMeta.length) {
      const nextMeta = caseData.attachmentMeta.filter((item) => canonicalUploadPath(item?.path) !== requested);
      if (nextMeta.length !== caseData.attachmentMeta.length) {
        updates.attachmentMeta = nextMeta;
        updates.attachments = Array.isArray(caseData.attachments)
          ? caseData.attachments.filter((item) => canonicalUploadPath(item) !== requested)
          : nextMeta.map((item) => item?.path).filter(Boolean);
        removedCount += caseData.attachmentMeta.length - nextMeta.length;
      }
    } else if (requested && Array.isArray(caseData.attachments)) {
      const nextAttachments = caseData.attachments.filter((item) => canonicalUploadPath(item) !== requested);
      if (nextAttachments.length !== caseData.attachments.length) {
        updates.attachments = nextAttachments;
        removedCount += caseData.attachments.length - nextAttachments.length;
      }
    }

    const personalDetails =
      caseData.personalDetails && typeof caseData.personalDetails === 'object' && !Array.isArray(caseData.personalDetails)
        ? caseData.personalDetails
        : null;
    if (requested && personalDetails && Array.isArray(personalDetails.addedMembers)) {
      let changed = false;
      const addedMembers = personalDetails.addedMembers.map((member) => {
        if (!member || !Array.isArray(member.images)) return member;
        const images = member.images.filter((image) => canonicalUploadPath(image) !== requested);
        if (images.length === member.images.length) return member;
        changed = true;
        removedCount += member.images.length - images.length;
        return { ...member, images };
      });
      if (changed) updates.personalDetails = { ...personalDetails, addedMembers };
    }

    if (!removedCount) return res.status(404).json({ error: 'התמונה לא נמצאה בתיק' });

    const updated = await updateCase(req.params.id, updates);
    if (requested && !caseStillUsesPath(updated, requested)) {
      await deleteFromSupabase(requested);
    }
    const signed = await withSignedCaseMediaForAdmin(updated);
    const { authorName } = await resolveActorName(req);
    const fileName = requested ? requested.split('/').pop() : field === 'idCardAnnex' ? 'נספח' : 'תעודת זהות';
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'הוסרה תמונה שהלקוח שלח',
      steps: [`מי הסיר: ${authorName}`, `קובץ: ${fileName}`],
    });
    return res.json({ message: 'התמונה הוסרה מהתיק', case: signed });
  } catch (error) {
    console.error('removeCaseClientImage error:', error);
    return res.status(500).json({ error: 'שגיאה בהסרת התמונה' });
  }
};

/**
 * קבלת כל התיקים (עם פרטי משתמש) – נתונים מעושרים מ-models + components
 */
export const getAllCases = async (req, res) => {
  try {
    if (insuranceDeskDenied(req, res)) return;
    let cases = await readCases();
    const users = await readUsers();
    const userIdSet = new Set(users.map((u) => u.id));
    const orphanCaseIds = cases.filter((c) => c.userId && !userIdSet.has(c.userId)).map((c) => c.id);
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    if (orphanCaseIds.length > 0 && isSuperAdminEmail(actorEmail)) {
      await deleteCasesByIds(orphanCaseIds);
      cases = await readCases();
    }

    const usersById = new Map(users.map((user) => [user.id, user]));
    const visibleCases = cases.filter((c) => !isCreditAgreementCase(c));
    const enrichedCases = visibleCases.map((c) => {
      const user = usersById.get(c.userId);
      return {
        ...toCaseListItem(c),
        userName: user?.name ?? DEFAULT_UNKNOWN,
        userEmail: user?.email ?? DEFAULT_UNKNOWN,
        userPhone: user?.phone ?? DEFAULT_UNKNOWN,
      };
    });

    res.json(enrichedCases);
  } catch (error) {
    res.status(500).json({ error: 'שגיאה בשליפת התיקים' });
  }
};

function isCreditAgreementCase(caseData) {
  return (
    String(caseData?.benefitType || '').toLowerCase() === 'credit_agreement' ||
    caseData?.personalDetails?.form === 'credit_agreement'
  );
}

const CASE_LIST_HEAVY_KEYS = [
  'signatureImage',
  'idCardPhoto',
  'idCardAnnex',
  'agentSignatureImage',
  'attachments',
  'attachmentMeta',
  'declarationsHebrew',
];

/** עותק לרשימות הניהול: בלי תמונות ומסמכים. כרטיס התיק נטען בנפרד כשפותחים אותו. */
function toCaseListItem(caseRecord) {
  if (!caseRecord || typeof caseRecord !== 'object') return caseRecord;
  const item = { ...caseRecord };
  for (const key of CASE_LIST_HEAVY_KEYS) delete item[key];
  const pd = item.personalDetails;
  if (pd && typeof pd === 'object' && !Array.isArray(pd)) {
    const nextPd = { ...pd };
    if (Array.isArray(nextPd.addedMembers)) {
      nextPd.addedMembers = nextPd.addedMembers.map((member) => {
        if (!member || typeof member !== 'object') return member;
        if (!Array.isArray(member.images) && !Array.isArray(member.imageUrls)) return member;
        const nextMember = { ...member };
        delete nextMember.images;
        delete nextMember.imageUrls;
        return nextMember;
      });
    }
    item.personalDetails = nextPd;
  }
  return item;
}

function casesGroupedByUserId(cases) {
  const grouped = new Map();
  for (const caseRecord of cases) {
    const userId = String(caseRecord?.userId || '');
    if (!userId) continue;
    const list = grouped.get(userId);
    if (list) list.push(caseRecord);
    else grouped.set(userId, [caseRecord]);
  }
  return grouped;
}

/**
 * קבלת כל המשתמשים (עם מספר תיקים ותיקיהם) – נתונים מ-models
 */
export const getAllUsers = async (req, res) => {
  try {
    await ensureStaffAccessLoaded();
    if (insuranceDeskDenied(req, res)) return;
    const [users, cases] = await Promise.all([readUsers(), readCases()]);
    const casesByUser = casesGroupedByUserId(
      cases.filter((c) => !isCreditAgreementCase(c)).map(toCaseListItem)
    );
    const enrichedUsers = users.map((user) => {
      const userCases = casesByUser.get(String(user.id)) || [];
      const email = String(user.email || '').trim().toLowerCase();
      const isPrimary = isSuperAdminEmail(email);
      const isStaff = !isPrimary && accountHasStaffAccess(email, user.role);
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: isRevokedStaffEmail(email) ? 'user' : user.role,
        isPrimaryAdmin: isPrimary,
        isStaff,
        createdAt: user.createdAt,
        casesCount: userCases.length,
        cases: userCases,
        deferredPaymentRequestPending: !!user.deferredPaymentRequestPending,
        deferredPaymentApproved: !!user.deferredPaymentApproved,
        deferredPaymentDeadline: user.deferredPaymentDeadline || null,
        deferredPaymentRequestedAt: user.deferredPaymentRequestedAt || null,
        deferredPaymentAwaitingClientDate: !!user.deferredPaymentAwaitingClientDate,
        deferredPaymentRequestApprovedAt: user.deferredPaymentRequestApprovedAt || null,
        deferredPaymentProposedDeadline: user.deferredPaymentProposedDeadline || null,
        deferredPaymentProposalPending: !!user.deferredPaymentProposalPending,
        deferredPaymentProposalSubmittedAt: user.deferredPaymentProposalSubmittedAt || null,
        deferredPaymentDeadlineMustBeBeforeYmd: user.deferredPaymentDeadlineMustBeBeforeYmd || null,
      };
    });

    res.json(enrichedUsers);
  } catch (error) {
    res.status(500).json({ error: 'שגיאה בשליפת המשתמשים' });
  }
};

function uniqueEmailList(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((email) => String(email || '').trim().toLowerCase()).filter(Boolean))];
}

/**
 * מנהל ראשי משנה תפקיד: עובד / משתמש רגיל, או מסיר מהצוות.
 * PATCH /admin/users/:id/staff-role  Body: { staff: true|false }
 * לא מוחק את החשבון ולא מוחק תיקים.
 */
export const patchUserStaffRole = async (req, res) => {
  try {
    const loaded = await ensureStaffAccessLoaded(true);
    if (!loaded?.ok) {
      return res.status(503).json({ error: 'לא ניתן לטעון את רשימת הצוות כרגע. נסה שוב.' });
    }
    const actorEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!isSuperAdminEmail(actorEmail)) {
      return res.status(403).json({ error: 'רק המנהל הראשי יכול לשנות הרשאות צוות' });
    }
    const { id } = req.params;
    const makeStaff = req.body?.staff === true;
    const user = await findUserById(id);
    if (!user) {
      return res.status(404).json({ error: 'משתמש לא נמצא' });
    }
    const email = String(user.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'למשתמש אין אימייל' });
    }
    if (isSuperAdminEmail(email)) {
      return res.status(400).json({ error: 'אי אפשר לשנות את הרשאות המנהל הראשי' });
    }
    if (makeStaff && isRevokedAdminAliasEmail(email)) {
      return res.status(400).json({ error: 'אי אפשר להחזיר את המייל הזה לצוות' });
    }

    const overrides = getStaffAccessOverrides();
    let extraEmails = uniqueEmailList(overrides.extraEmails);
    let revokedEmails = uniqueEmailList(overrides.revokedEmails);
    let restoredEmails = uniqueEmailList(overrides.restoredEmails);
    const defaults = DEFAULT_SECONDARY_ADMIN_EMAILS.map((item) => String(item).trim().toLowerCase());

    if (makeStaff) {
      revokedEmails = revokedEmails.filter((item) => item !== email);
      if (isFormerStaffEmail(email) && !restoredEmails.includes(email)) restoredEmails.push(email);
      if (!defaults.includes(email) && !extraEmails.includes(email)) extraEmails.push(email);
      await saveStaffAccessOverrides({ extraEmails, revokedEmails, restoredEmails });
      const updated = await updateUserById(id, { role: 'admin' });
      if (!updated) return res.status(500).json({ error: 'עדכון ההרשאה נכשל' });
      return res.json({
        ok: true,
        user: { id, email, role: 'admin', isStaff: true, isPrimaryAdmin: false },
      });
    }

    extraEmails = extraEmails.filter((item) => item !== email);
    restoredEmails = restoredEmails.filter((item) => item !== email);
    if (!revokedEmails.includes(email)) revokedEmails.push(email);
    await saveStaffAccessOverrides({ extraEmails, revokedEmails, restoredEmails });
    const updated = await updateUserById(id, { role: 'user' });
    if (!updated) return res.status(500).json({ error: 'עדכון ההרשאה נכשל' });
    return res.json({
      ok: true,
      user: { id, email, role: 'user', isStaff: false, isPrimaryAdmin: false },
    });
  } catch (error) {
    console.error('patchUserStaffRole error:', error);
    if (error?.code === 'NO_PRIMARY') {
      return res.status(503).json({ error: 'לא נמצא חשבון המנהל הראשי לשמירת ההרשאות' });
    }
    return res.status(500).json({ error: 'שגיאה בעדכון הרשאות הצוות' });
  }
};

/**
 * מנהל-על – זרימת תשלום מאוחר דו-שלבית.
 * Body: { approveRequest: true } | { approveDeadline: true } | { reject: true } | { rejectProposal: true } | { requireEarlierDate: true }
 */
export const patchUserDeferredPayment = async (req, res) => {
  try {
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    if (!isAnyAdminPanelEmail(actorEmail)) {
      return res.status(403).json({ error: 'נדרשת הרשאת מנהל' });
    }
    if (insuranceDeskDenied(req, res)) return;
    const { id } = req.params;
    const body = req.body || {};
    const user = await findUserById(id);
    if (!user) {
      return res.status(404).json({ error: 'משתמש לא נמצא' });
    }

    const now = new Date().toISOString();

    if (body.reject === true) {
      if (user.deferredPaymentApproved) {
        return res.status(400).json({ error: 'כבר קיים אישור סופי; לא ניתן לבטל מכאן' });
      }
      const updated = await updateUserById(id, {
        deferredPaymentRequestPending: false,
        deferredPaymentAwaitingClientDate: false,
        deferredPaymentRequestApprovedAt: null,
        deferredPaymentProposedDeadline: null,
        deferredPaymentProposalPending: false,
        deferredPaymentProposalSubmittedAt: null,
        deferredPaymentWeeklyReminderLastAt: null,
        deferredPaymentDueDateWarningSentAt: null,
        deferredPaymentDeadlineMustBeBeforeYmd: null,
      });
      return res.json({
        ok: true,
        user: { id: updated?.id || id, cleared: true },
      });
    }

    if (body.rejectProposal === true) {
      if (!user.deferredPaymentProposalPending) {
        return res.status(400).json({ error: 'אין בקשה ממתינה לאישור תאריך' });
      }
      const updated = await updateUserById(id, {
        deferredPaymentProposalPending: false,
        deferredPaymentProposedDeadline: null,
        deferredPaymentProposalSubmittedAt: null,
        deferredPaymentAwaitingClientDate: true,
        deferredPaymentDeadlineMustBeBeforeYmd: null,
      });
      return res.json({ ok: true, user: { id: updated?.id || id } });
    }

    if (body.requireEarlierDate === true) {
      if (!user.deferredPaymentProposalPending || !user.deferredPaymentProposedDeadline) {
        return res.status(400).json({ error: 'אין תאריך ממתין לאישור מהלקוח' });
      }
      const rejected = parseYyyyMmDd(user.deferredPaymentProposedDeadline);
      if (!rejected) {
        return res.status(400).json({ error: 'תאריך לא תקין' });
      }
      const minY = utcTodayYyyyMmDd();
      const lastSelectable = subtractOneDayYmd(rejected);
      if (!lastSelectable || lastSelectable < minY) {
        return res.status(400).json({
          error:
            'לא ניתן לדרוש תאריך מוקדם יותר – אין תאריך חוקי לפני התאריך שהלקוח בחר (מול היום).',
        });
      }
      const updated = await updateUserById(id, {
        deferredPaymentProposalPending: false,
        deferredPaymentProposedDeadline: null,
        deferredPaymentProposalSubmittedAt: null,
        deferredPaymentAwaitingClientDate: true,
        deferredPaymentDeadlineMustBeBeforeYmd: rejected,
      });
      if (!updated) {
        return res.status(500).json({ error: 'שגיאה בעדכון המשתמש' });
      }
      await sendDeferredPaymentRequireEarlierDateEmail(user.email, user.name, rejected);
      return res.json({ ok: true, user: { id: updated.id, deferredPaymentAwaitingClientDate: true } });
    }

    if (body.approveRequest === true) {
      if (!user.deferredPaymentRequestPending) {
        return res.status(400).json({ error: 'אין בקשה חדשה ממתינה לאישור' });
      }
      const updated = await updateUserById(id, {
        deferredPaymentRequestPending: false,
        deferredPaymentAwaitingClientDate: true,
        deferredPaymentRequestApprovedAt: now,
        deferredPaymentProposedDeadline: null,
        deferredPaymentProposalPending: false,
        deferredPaymentProposalSubmittedAt: null,
        deferredPaymentDeadlineMustBeBeforeYmd: null,
      });
      if (!updated) {
        return res.status(500).json({ error: 'שגיאה בעדכון המשתמש' });
      }
      await sendDeferredPaymentRequestApprovedAwaitingDate(user.email, user.name);
      return res.json({
        ok: true,
        user: {
          id: updated.id,
          deferredPaymentAwaitingClientDate: true,
          deferredPaymentRequestApprovedAt: now,
        },
      });
    }

    if (body.approveDeadline === true) {
      if (!user.deferredPaymentProposalPending || !user.deferredPaymentProposedDeadline) {
        return res.status(400).json({ error: 'אין תאריך ממתין לאישור מהלקוח' });
      }
      const chosen = parseYyyyMmDd(user.deferredPaymentProposedDeadline);
      if (!chosen) {
        return res.status(400).json({ error: 'תאריך לא תקין' });
      }
      const anchor = user.deferredPaymentRequestApprovedAt;
      if (!anchor) {
        return res.status(400).json({ error: 'חסר מועד אישור ראשון' });
      }
      const minY = utcTodayYyyyMmDd();
      if (chosen < minY) {
        return res.status(400).json({ error: 'התאריך מחוץ לטווח המותר' });
      }
      const updated = await updateUserById(id, {
        deferredPaymentApproved: true,
        deferredPaymentApprovedAt: now,
        deferredPaymentDeadline: chosen,
        deferredPaymentProposalPending: false,
        deferredPaymentAwaitingClientDate: false,
        deferredPaymentProposedDeadline: null,
        deferredPaymentProposalSubmittedAt: null,
        deferredPaymentWeeklyReminderLastAt: null,
        deferredPaymentDueDateWarningSentAt: null,
        deferredPaymentDeadlineMustBeBeforeYmd: null,
      });
      if (!updated) {
        return res.status(500).json({ error: 'שגיאה בעדכון המשתמש' });
      }
      await sendDeferredPaymentApprovedToClient(user.email, user.name, chosen);
      return res.json({
        ok: true,
        user: {
          id: updated.id,
          deferredPaymentApproved: true,
          deferredPaymentDeadline: chosen,
        },
      });
    }

    return res.status(400).json({
      error:
        'נא לשלוח approveRequest, approveDeadline, reject, rejectProposal או requireEarlierDate',
    });
  } catch (error) {
    console.error('patchUserDeferredPayment error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון בקשת התשלום' });
  }
};

const ALLOWED_STATUSES = [CASE_STATUS.SUBMITTED, CASE_STATUS.PENDING, CASE_STATUS.APPROVED, CASE_STATUS.REJECTED, 'closed'];

function isStoragePath(val) {
  const s = String(val || '').trim();
  if (!s) return false;
  if (/^https?:\/\//i.test(s) || /^data:/i.test(s)) return false;
  return true;
}

function sanitizeExtraLogins(raw) {
  if (!Array.isArray(raw)) return [];
  const logins = [];
  for (const item of raw.slice(0, 2)) {
    if (!item || typeof item !== 'object') {
      logins.push({ username: '', password: '' });
      continue;
    }
    logins.push({
      username: String(item.username || '').trim().slice(0, 200),
      password: String(item.password || '').slice(0, 200),
    });
  }
  return logins;
}

function sanitizeExtraFiles(raw) {
  if (!Array.isArray(raw)) return [];
  const files = [];
  for (const item of raw.slice(0, 2)) {
    if (!item || typeof item !== 'object') {
      files.push({ path: null, name: null });
      continue;
    }
    const path = String(item.path || '').trim();
    if (!isStoragePath(path)) {
      files.push({ path: null, name: null });
      continue;
    }
    files.push({ path, name: String(item.name || '').trim().slice(0, 180) || null });
  }
  return files;
}

/**
 * מנהל שומר פרטי HRA לתיק: עד שלושה שמות משתמש וסיסמאות, ועד שלושה קבצים.
 * Body: { username?, password?, extraLogins?, filePath?, fileName?, clearFile?, extraFiles? }
 */
export const updateCaseHraDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;

    const prev =
      caseData.hraDetails && typeof caseData.hraDetails === 'object' ? caseData.hraDetails : {};
    const {
      username,
      password,
      extraLogins,
      filePath,
      fileName,
      clearFile,
      extraFiles,
    } = req.body || {};

    const next = {
      username: username != null ? String(username).trim().slice(0, 200) : String(prev.username || ''),
      password: password != null ? String(password).slice(0, 200) : String(prev.password || ''),
      extraLogins: Array.isArray(extraLogins) ? sanitizeExtraLogins(extraLogins) : sanitizeExtraLogins(prev.extraLogins),
      imagePath: prev.imagePath || null,
      filePath: prev.filePath || null,
      fileName: prev.fileName || null,
      extraFiles: Array.isArray(extraFiles) ? sanitizeExtraFiles(extraFiles) : sanitizeExtraFiles(prev.extraFiles),
      updatedAt: new Date().toISOString(),
      updatedBy: (req.user?.email || '').trim().toLowerCase(),
    };

    if (clearFile === true) {
      next.filePath = null;
      next.fileName = null;
    } else if (isStoragePath(filePath)) {
      next.filePath = String(filePath).trim();
      if (fileName != null) next.fileName = String(fileName).trim().slice(0, 180) || null;
    } else if (fileName != null && next.filePath) {
      next.fileName = String(fileName).trim().slice(0, 180) || next.fileName;
    }

    const updated = await updateCase(id, { hraDetails: next });
    const { authorName } = await resolveActorName(req);
    const clientName = caseData.personalDetails?.fullName || '';
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'עודכנו פרטי HRA בכייס',
      steps: [
        `מי עדכן: ${authorName}`,
        `כייס של: ${clientName || 'לקוח'}`,
        'מה השתנה: נשמרו פרטי התחברות / קבצים של HRA.',
        'מה לעשות: אם אתם מטפלים בכייס הזה, בדקו את פרטי HRA בכרטיס התיק.',
      ],
    });
    const withUrls = await withSignedCaseMediaForAdmin(updated);
    return res.json({ message: 'פרטי HRA נשמרו', case: withUrls });
  } catch (error) {
    console.error('updateCaseHraDetails error:', error);
    return res.status(500).json({ error: 'שגיאה בשמירת פרטי HRA' });
  }
};

function normalizeInterimNotes(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n) => n && typeof n === 'object' && String(n.text || '').trim())
    .map((n) => ({
      id: String(n.id || crypto.randomUUID()),
      text: String(n.text || '').trim(),
      createdAt: n.createdAt || null,
      updatedAt: n.updatedAt || null,
      editedByName: String(n.editedByName || '').trim(),
      editedByEmail: String(n.editedByEmail || '').trim().toLowerCase(),
      authorName: String(n.authorName || '').trim(),
      authorEmail: String(n.authorEmail || '').trim().toLowerCase(),
    }));
}

async function resolveActorName(req) {
  const authorEmail = (req.user?.email || '').trim().toLowerCase();
  let authorName = String(req.user?.name || '').trim();
  if (!authorName && req.user?.id) {
    try {
      const actor = await findUserById(req.user.id);
      authorName = String(actor?.name || '').trim();
    } catch {
      /* ignore */
    }
  }
  if (!authorName) authorName = authorEmail || 'מנהל';
  return { authorEmail, authorName };
}

/**
 * הוספת הערת ביניים לתיק (צוות בלבד).
 * POST /admin/cases/:id/notes  Body: { text: string }
 */
export const addCaseInterimNote = async (req, res) => {
  try {
    const { id } = req.params;
    const text = String(req.body?.text || '').trim();
    if (!text) {
      return res.status(400).json({ error: 'נא להזין טקסט להערה' });
    }
    if (text.length > 4000) {
      return res.status(400).json({ error: 'ההערה ארוכה מדי (מקסימום 4000 תווים)' });
    }

    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;

    const { authorEmail, authorName } = await resolveActorName(req);

    const note = {
      id: crypto.randomUUID(),
      text,
      createdAt: new Date().toISOString(),
      updatedAt: null,
      authorName,
      authorEmail,
    };

    const prev = normalizeInterimNotes(caseData.interimNotes);
    /* הערה חדשה בראש הרשימה (האחרונה קודם) */
    const interimNotes = [note, ...prev];
    const updated = await updateCase(id, { interimNotes });

    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'נוספה הערת ביניים לכייס',
      steps: [
        `מי עדכן: ${authorName}`,
        `כייס של: ${caseData.personalDetails?.fullName || 'לקוח'}`,
        `ההערה: ${text.length > 180 ? `${text.slice(0, 180)}…` : text}`,
        'מה לעשות: קראו את ההערה בכרטיס הכייס לפני שאתם ממשיכים בטיפול.',
      ],
    });

    return res.status(201).json({
      message: 'ההערה נוספה',
      note,
      interimNotes: normalizeInterimNotes(updated?.interimNotes),
      case: updated,
    });
  } catch (error) {
    console.error('addCaseInterimNote error:', error);
    return res.status(500).json({ error: 'שגיאה בהוספת הערה' });
  }
};

/**
 * עריכת הערת ביניים – רק מחבר ההערה יכול לערוך את הודעתו.
 * PATCH /admin/cases/:id/notes/:noteId  Body: { text: string }
 */
export const updateCaseInterimNote = async (req, res) => {
  try {
    const { id, noteId } = req.params;
    const text = String(req.body?.text || '').trim();
    if (!text) {
      return res.status(400).json({ error: 'נא להזין טקסט להערה' });
    }
    if (text.length > 4000) {
      return res.status(400).json({ error: 'ההערה ארוכה מדי (מקסימום 4000 תווים)' });
    }
    if (!noteId) {
      return res.status(400).json({ error: 'חסר מזהה הערה' });
    }

    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;

    const prev = normalizeInterimNotes(caseData.interimNotes);
    const idx = prev.findIndex((n) => String(n.id) === String(noteId));
    if (idx < 0) {
      return res.status(404).json({ error: 'הערה לא נמצאה' });
    }

    const { authorEmail, authorName } = await resolveActorName(req);
    const existing = prev[idx];
    const noteAuthor = String(existing.authorEmail || '').trim().toLowerCase();
    if (!noteAuthor || noteAuthor !== authorEmail) {
      return res.status(403).json({ error: 'ניתן לערוך רק הערות שכתבתם בעצמכם' });
    }

    const updatedNote = {
      ...existing,
      text,
      updatedAt: new Date().toISOString(),
      editedByName: authorName,
      editedByEmail: authorEmail,
    };
    const interimNotes = prev.map((n, i) => (i === idx ? updatedNote : n));
    const updated = await updateCase(id, { interimNotes });

    return res.json({
      message: 'ההערה עודכנה',
      note: updatedNote,
      interimNotes: normalizeInterimNotes(updated?.interimNotes),
      case: updated,
    });
  } catch (error) {
    console.error('updateCaseInterimNote error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון ההערה' });
  }
};

/**
 * מחיקת הערת ביניים.
 * מחבר ההערה יכול למחוק את שלו; מחיקת הערות של אחרים – מנהל ראשי בלבד.
 * DELETE /admin/cases/:id/notes/:noteId
 */
export const deleteCaseInterimNote = async (req, res) => {
  try {
    const { id, noteId } = req.params;
    if (!noteId) {
      return res.status(400).json({ error: 'חסר מזהה הערה' });
    }

    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;

    const prev = normalizeInterimNotes(caseData.interimNotes);
    const idx = prev.findIndex((n) => String(n.id) === String(noteId));
    if (idx < 0) {
      return res.status(404).json({ error: 'הערה לא נמצאה' });
    }

    const { authorEmail, authorName } = await resolveActorName(req);
    const existing = prev[idx];
    const noteAuthor = String(existing.authorEmail || '').trim().toLowerCase();
    const isOwn = noteAuthor && noteAuthor === authorEmail;
    const isPrimary = isSuperAdminEmail(authorEmail);

    if (!isOwn && !isPrimary) {
      return res.status(403).json({
        error: 'אין הרשאה למחוק הערות של מנהלים אחרים – רק המנהל הראשי',
      });
    }

    const interimNotes = prev.filter((_, i) => i !== idx);
    const updated = await updateCase(id, { interimNotes });

    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'נמחקה הערת ביניים מהכייס',
      steps: [
        `מי מחק: ${authorName}`,
        `כייס של: ${caseData.personalDetails?.fullName || 'לקוח'}`,
        `מחבר ההערה: ${existing.authorName || existing.authorEmail || 'צוות'}`,
        `ההערה שנמחקה: ${String(existing.text || '').length > 180 ? `${String(existing.text).slice(0, 180)}…` : existing.text || '–'}`,
      ],
    });

    return res.json({
      message: 'ההערה נמחקה',
      interimNotes: normalizeInterimNotes(updated?.interimNotes),
      case: updated,
    });
  } catch (error) {
    console.error('deleteCaseInterimNote error:', error);
    return res.status(500).json({ error: 'שגיאה במחיקת ההערה' });
  }
};

/**
 * מנהל מעדכן סטטוס תיק (נשלח / בתהליך / אושר מחכים לממשלה)
 */
export const updateCaseStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'סטטוס לא תקין. אפשרויות: submitted, pending, approved, rejected, closed' });
    }
    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    const payload = { status };
    const creditCase = isCreditAgreementCase(caseData);
    if (!creditCase && (status === CASE_STATUS.APPROVED || status === 'closed' || status === CASE_STATUS.REJECTED)) {
      Object.assign(payload, sixMonthRenewalFields(caseData, actorEmail));
    }
    const updated = await updateCase(id, payload);
    const { authorName } = await resolveActorName(req);
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'עודכן סטטוס הכייס',
      steps: statusChangeSteps({
        actorName: authorName,
        clientName: caseData.personalDetails?.fullName || '',
        benefitType: caseData.benefitType,
        prevStatus: caseData.status,
        nextStatus: status,
      }),
    });
    return res.json({ message: 'סטטוס התיק עודכן', case: updated });
  } catch (error) {
    console.error('updateCaseStatus error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון הסטטוס' });
  }
};

/**
 * כל מנהל עם גישה לתיק יכול לעדכן את שם בעל הקייס, בלי לפתוח את עריכת המלל המלאה.
 * PATCH /admin/cases/:id/owner-name  Body: { caseOwnerName: string }
 */
export const updateCaseOwnerName = async (req, res) => {
  try {
    const { id } = req.params;
    const caseData = await findCaseById(id);
    if (!caseData || isStaffAgreementRecord(caseData)) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;
    const error = caseOwnerNameError(req.body?.caseOwnerName);
    if (error) return res.status(400).json({ error });
    const caseOwnerName = normalizeCaseOwnerName(req.body?.caseOwnerName);
    const currentPd =
      caseData.personalDetails && typeof caseData.personalDetails === 'object' && !Array.isArray(caseData.personalDetails)
        ? { ...caseData.personalDetails }
        : {};
    const previousName = normalizeCaseOwnerName(currentPd.caseOwnerName);
    currentPd.caseOwnerName = caseOwnerName;
    const updated = await updateCase(id, { personalDetails: currentPd });
    const signed = await withSignedCaseMediaForAdmin(updated);
    const { authorName } = await resolveActorName(req);
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'עודכן שם בעל הקייס',
      steps: [
        `מי עדכן: ${authorName}`,
        `שם קודם: ${previousName || 'לא הוגדר'}`,
        `שם חדש: ${caseOwnerName}`,
      ],
    });
    return res.json({ message: 'שם בעל הקייס עודכן', case: signed, caseOwnerName });
  } catch (error) {
    console.error('updateCaseOwnerName error:', error);
    return res.status(500).json({ error: 'שגיאה בשמירת שם בעל הקייס' });
  }
};

const EDITABLE_FORM_TEXT_KEYS = [
  'caseOwnerName',
  'fullName',
  'dob',
  'birthPlace',
  'fatherName',
  'motherName',
  'maritalStatus',
  'dependentsCount',
  'additionalCitizenshipCountry',
  'adultsOnlyAddress',
];

const ADDED_MEMBER_ROLES = new Set(['child', 'man', 'guardian', 'spouse', 'woman']);
const ADDED_MEMBER_TEXT_KEYS = [
  'dob',
  'birthPlace',
  'fatherName',
  'motherName',
  'maritalStatus',
  'additionalCitizenshipCountry',
  'notes',
];

function sanitizeAddedMembers(raw) {
  if (!Array.isArray(raw)) return [];
  const members = [];
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const role = String(item.role || '').trim();
    if (!ADDED_MEMBER_ROLES.has(role)) continue;
    const fullName = String(item.fullName || '').trim().slice(0, 200);
    if (!fullName) continue;
    const id =
      String(item.id || '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 80) || `m_${members.length + 1}`;
    const member = { id, role, fullName };
    for (const key of ADDED_MEMBER_TEXT_KEYS) {
      const max = key === 'notes' ? 2000 : 200;
      member[key] = String(item[key] ?? '').trim().slice(0, max);
    }
    member.images = sanitizeMemberImages(item.images);
    members.push(member);
  }
  return members;
}

function normalizeStoredUploadPath(value) {
  let path = String(value || '').trim().split('?')[0].split('#')[0];
  if (!path) return '';
  try {
    path = decodeURIComponent(path);
  } catch {
    /* השאר את המחרוזת כמו שהיא */
  }
  const at = path.lastIndexOf('uploads/');
  if (at === -1) return '';
  const sliced = path.slice(at);
  if (sliced.includes('..') || sliced.length > 500) return '';
  if (!/^uploads\/[A-Za-z0-9._~()!'%-]+$/.test(sliced)) return '';
  return sliced;
}

function sanitizeMemberImages(raw) {
  if (!Array.isArray(raw)) return [];
  const images = [];
  for (const item of raw.slice(0, 12)) {
    const path = normalizeStoredUploadPath(typeof item === 'string' ? item : item?.path);
    if (!path || images.includes(path)) continue;
    images.push(path);
  }
  return images;
}

function syncMemberImagesOntoCase(caseData, members) {
  const meta = Array.isArray(caseData?.attachmentMeta) ? caseData.attachmentMeta.map((item) => ({ ...item })) : [];
  const attachments = Array.isArray(caseData?.attachments) ? [...caseData.attachments] : [];
  const wanted = new Set();
  for (const member of members) {
    const category = `added_${member.id}`;
    for (const imagePath of member.images || []) {
      wanted.add(`${category}|${imagePath}`);
      const already = meta.some((item) => item?.category === category && normalizeStoredUploadPath(item.path) === imagePath);
      if (!already) {
        meta.push({ category, path: imagePath });
        const attached = attachments.some((item) => normalizeStoredUploadPath(typeof item === 'string' ? item : item?.path) === imagePath);
        if (!attached) attachments.push(imagePath);
      }
    }
  }
  const nextMeta = meta.filter((item) => {
    const category = String(item?.category || '');
    if (!category.startsWith('added_')) return true;
    return wanted.has(`${category}|${normalizeStoredUploadPath(item.path)}`);
  });
  const removed = new Set(
    meta
      .filter((item) => String(item?.category || '').startsWith('added_'))
      .map((item) => normalizeStoredUploadPath(item.path))
      .filter((path) => path && !nextMeta.some((item) => normalizeStoredUploadPath(item.path) === path))
  );
  const nextAttachments = attachments.filter(
    (item) => !removed.has(normalizeStoredUploadPath(typeof item === 'string' ? item : item?.path))
  );
  return { attachmentMeta: nextMeta, attachments: nextAttachments };
}

/**
 * רק המנהל הראשי מתקן מלל או מוסיף אדם בטופס שכבר נשלח.
 */
export const updateCaseFormText = async (req, res) => {
  try {
    if (!canEditSubmittedFormText(req.user?.email)) {
      return res.status(403).json({ error: 'רק המנהל הראשי יכול לערוך מלל בטופס שנשלח.' });
    }
    const { id } = req.params;
    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;
    const body = req.body || {};
    const address = typeof body.address === 'string' ? body.address.trim() : '';
    if (!address) {
      return res.status(400).json({ error: 'כתובת למשלוח הכרטיס לא יכולה להיות ריקה.' });
    }
    const currentPd =
      caseData.personalDetails && typeof caseData.personalDetails === 'object' && !Array.isArray(caseData.personalDetails)
        ? { ...caseData.personalDetails }
        : {};
    const incomingPd = body.personalDetails && typeof body.personalDetails === 'object' ? body.personalDetails : {};
    for (const key of EDITABLE_FORM_TEXT_KEYS) {
      if (typeof incomingPd[key] === 'string') currentPd[key] = incomingPd[key].trim();
    }
    if (typeof currentPd.adultsOnlyAddress === 'string') {
      currentPd.adultsOnlyAddress = currentPd.adultsOnlyAddress.slice(0, 500);
    }
    if (typeof currentPd.caseOwnerName === 'string') {
      currentPd.caseOwnerName = currentPd.caseOwnerName.slice(0, 200);
    }
    if (currentPd.form === 'food_stamps_eligibility' && !String(currentPd.caseOwnerName || '').trim()) {
      return res.status(400).json({ error: 'נא למלא שם בעל הקייס.' });
    }
    const membersWereSent = Object.prototype.hasOwnProperty.call(incomingPd, 'addedMembers');
    if (membersWereSent) {
      currentPd.addedMembers = sanitizeAddedMembers(incomingPd.addedMembers);
    }
    currentPd.address = address;
    const updates = { address, personalDetails: currentPd };
    if (membersWereSent) {
      const synced = syncMemberImagesOntoCase(caseData, currentPd.addedMembers || []);
      updates.attachmentMeta = synced.attachmentMeta;
      updates.attachments = synced.attachments;
    }
    if (typeof body.familyBackground === 'string') {
      updates.familyBackground = body.familyBackground.trim();
    }
    const updated = await updateCase(id, updates);
    const signed = await withSignedCaseMediaForAdmin(updated);
    const { authorName } = await resolveActorName(req);
    const addedNames = Array.isArray(currentPd.addedMembers)
      ? currentPd.addedMembers.map((member) => member.fullName).filter(Boolean)
      : [];
    const addedImageCount = Array.isArray(currentPd.addedMembers)
      ? currentPd.addedMembers.reduce(
          (count, member) => count + (Array.isArray(member.images) ? member.images.length : 0),
          0
        )
      : 0;
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'עודכן מלל בטופס שנשלח',
      steps: [
        `מי ערך: ${authorName}`,
        `כייס של: ${currentPd.fullName || caseData.personalDetails?.fullName || 'לקוח'}`,
        `כתובת קודמת: ${caseData.address || '–'}`,
        `כתובת חדשה: ${address}`,
        ...(membersWereSent
          ? [
              `אנשים נוספים בתיק: ${addedNames.length ? addedNames.join(', ') : 'אין'}`,
              `תמונות שצורפו לאנשים נוספים: ${addedImageCount}`,
            ]
          : []),
      ],
    });
    return res.json({ message: 'המלל בטופס עודכן', case: signed });
  } catch (error) {
    console.error('updateCaseFormText error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון המלל בטופס' });
  }
};

/**
 * מסלול חידוש אוטומטי לחצי שנה אחרי החלטת ממשלה (אישור או סגירה).
 * מתבטל רק במחיקת התיק – לא בביטול שלב עיבוד.
 */
function sixMonthRenewalFields(existing, actorEmail) {
  const now = new Date();
  const renewalDate = new Date(now);
  renewalDate.setMonth(renewalDate.getMonth() + RENEWAL_MONTHS);
  const fields = {
    renewalDate: renewalDate.toISOString(),
    isRenewed: false,
    adminConfirmedCompleted: true,
  };
  if (existing?.adminConfirmedCompleted === true) {
    return fields;
  }
  const nowIso = now.toISOString();
  fields.adminConfirmedAt = nowIso;
  fields.completedBy = actorEmail || existing?.completedBy || null;
  fields.completedAt = nowIso;
  if (existing?.employeePaid !== true) {
    fields.employeePaid = false;
  }
  return fields;
}

export const confirmCaseCompleted = async (req, res) => {
  try {
    const { id } = req.params;
    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;
    /* אידמפוטנטי: אישור חוזר לא דורס את שיוך העובד ולא מאפס תשלום ששולם */
    if (caseData.adminConfirmedCompleted === true) {
      return res.json({ message: 'הקייס כבר אושר כהושלם', case: caseData });
    }
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    const now = new Date().toISOString();
    const updated = await updateCase(id, {
      adminConfirmedCompleted: true,
      adminConfirmedAt: now,
      completedBy: actorEmail || null,
      completedAt: now,
      employeePaid: false,
    });
    const { authorName } = await resolveActorName(req);
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'הכייס אושר כהושלם',
      steps: [
        `מי עדכן: ${authorName}`,
        `כייס של: ${caseData.personalDetails?.fullName || 'לקוח'}`,
        'מה השתנה: המנהל אישר שהכייס הושלם בהצלחה.',
        'מה לעשות: הכייס נספר לתשלום עובדים. אין צורך להמשיך שלבי עיבוד עליו.',
      ],
    });
    return res.json({ message: 'הקייס אושר כהושלם בהצלחה', case: updated });
  } catch (error) {
    console.error('confirmCaseCompleted error:', error);
    return res.status(500).json({ error: 'שגיאה באישור הקייס' });
  }
};

/**
 * קביעת חידוש עתידי לתאריך שהמנהל בחר.
 * התיק נכנס מיד למקטע «חידוש עתידי». שבוע לפני התאריך נפתחת התראה אצל הצוות.
 */
export const scheduleFutureRenewal = async (req, res) => {
  try {
    const { id } = req.params;
    const caseData = await findCaseById(id);
    if (!caseData) return res.status(404).json({ error: 'תיק לא נמצא' });
    if (caseDeskDenied(req, res, caseData)) return;
    if (isCreditAgreementCase(caseData)) {
      return res.status(400).json({ error: 'לתיק אשראי אין מסלול חידוש עתידי.' });
    }
    const renewOn = parseYyyyMmDd(req.body?.renewOn);
    if (!renewOn) return res.status(400).json({ error: 'נא לבחור תאריך חידוש.' });
    const today = todayIsraelYyyyMmDd();
    if (renewOn <= today) return res.status(400).json({ error: 'תאריך החידוש צריך להיות בעתיד.' });
    const max = new Date();
    max.setUTCFullYear(max.getUTCFullYear() + 10);
    if (renewOn > max.toISOString().slice(0, 10)) {
      return res.status(400).json({ error: 'אפשר לקבוע חידוש עד עשר שנים קדימה.' });
    }
    const renewalDate = new Date(`${renewOn}T12:00:00.000Z`).toISOString();
    const actorEmail = String(req.user?.email || '').trim().toLowerCase();
    const updated = await updateCase(id, {
      renewalDate,
      futureRenewalScheduled: true,
      futureRenewalSetAt: new Date().toISOString(),
      futureRenewalSetBy: actorEmail || null,
      isRenewed: false,
    });
    return res.json({ message: 'הכייס נקבע לחידוש עתידי', case: updated });
  } catch (error) {
    console.error('scheduleFutureRenewal error:', error);
    return res.status(500).json({ error: 'שגיאה בקביעת החידוש' });
  }
};

/** שלבי עיבוד תיק – טקסט ל־detailedAdminStatus */
const PROCESSING_STAGES = {
  1: 'נפתחה בקשה',
  2: 'הגשת טפסים',
  3: 'נעשה ראיון',
  4: 'הכייס סגור',
  5: 'הכייס אושר',
  6: 'אימות מסמכים',
};

const LEGACY_STAGE_LABELS = {
  'הוגשו טפסים': 2,
  'נפתחה הבקשה באתר מחכה לראיון אישי': 1,
  'נפתח הבקשה באתר מחכה לראיון אישי': 1,
  'נעשה ראיון מחכה להגשת טפסים': 3,
  'הוגשו טפסים מחכה לאישור הממשלה': 2,
  'הממשלה סגרה את הכייס': 4,
  'אושר על ידי הממשלה': 5,
};

/** ליאור הלוי – הגשת טפסים ואימות מסמכים. מקבלת מייל בלחיצה על «נפתחה בקשה». */
const FORMS_OWNER_EMAIL = 'lioranwork770@gmail.com';
/** דבורה – החייגנית. מקבלת מייל בלחיצה על «הגשת טפסים». */
const DIALER_EMAIL = 'devora5785@gmail.com';
/** יהודה אברגל – מקבל מייל בלחיצה על «נעשה ראיון». */
const INTERVIEW_OWNER_EMAILS = ['abergelyuda7@gmail.com'];

/** טלפונים ישראליים של העובדים להתראות SMS (ניתן לדרוס ב-STAFF_PHONE_OVERRIDES) */
const DEFAULT_STAFF_PHONES = {
  'abergelyuda7@gmail.com': '0515770516', // יהודה אברגל
};

/**
 * הטיימר של העובדים מתחיל רק בלחיצה על «נפתחה בקשה».
 * נעצר ב«הגשת טפסים» ובכל שלב שאחריו. ביטול השלב מוחק את השעון.
 */
const TIMER_STOP_STAGES = new Set([2, 3, 4, 5, 6]);

function processingTimerFields(caseData, stageNum) {
  const now = new Date().toISOString();
  if (stageNum === 1) {
    return {
      processingTimerStartedAt: now,
      processingTimerStoppedAt: null,
    };
  }
  if (!TIMER_STOP_STAGES.has(stageNum)) return {};
  if (!caseData?.processingTimerStartedAt) return {};
  if (caseData?.processingTimerStoppedAt) return {};
  if (TIMER_STOP_STAGES.has(previousProcessingStageNumber(caseData))) return {};
  return { processingTimerStoppedAt: now };
}

/**
 * מחזיר את מספר שלב העיבוד הנוכחי (1–5) או 0 אם אין שלב.
 * מזהה גם את הנוסח הקצר וגם את הנוסח הארוך הישן.
 */
function previousProcessingStageNumber(caseData) {
  const d = String(caseData?.detailedAdminStatus || '').trim();
  if (!d) return 0;
  for (const [num, label] of Object.entries(PROCESSING_STAGES)) {
    if (d === label) return Number(num);
  }
  return LEGACY_STAGE_LABELS[d] || 0;
}

function benefitTypeLabelHe(type) {
  const map = {
    family: 'משפחה',
    individual: 'בגיר מעל 21',
    minor: 'צעיר',
    card_order: 'הזמנת כרטיס',
    credit_agreement: 'הטבה לשימוש מסגרת האשראי',
  };
  return map[type] || type || '—';
}

/**
 * טלפון לעובד: STAFF_PHONE_OVERRIDES → ברירת מחדל בקוד → פרופיל משתמש.
 * STAFF_PHONE_OVERRIDES=email:+9725...,email2:05...
 */
function getStaffPhoneOverrides() {
  const map = new Map(Object.entries(DEFAULT_STAFF_PHONES));
  const raw = process.env.STAFF_PHONE_OVERRIDES || '';
  for (const part of String(raw).split(',')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const email = part.slice(0, idx).trim().toLowerCase();
    const phone = part.slice(idx + 1).trim();
    if (email && phone) map.set(email, phone);
  }
  return map;
}

function staffRecipientsForStage(stageNum) {
  if (stageNum === 1) return [FORMS_OWNER_EMAIL];
  if (stageNum === 3) return INTERVIEW_OWNER_EMAILS;
  return getSecondaryAdminEmails();
}

function staffActionNoteFor(stageNum, email) {
  const e = String(email || '').trim().toLowerCase();
  if (stageNum === 1 && e === FORMS_OWNER_EMAIL) {
    return 'נפתחה בקשה. נא להגיש את הטפסים.';
  }
  if (stageNum === 2 && e === DIALER_EMAIL) {
    return 'נכנס כייס חדש לאתר. יש לעבוד עליו.';
  }
  if (stageNum === 3 && INTERVIEW_OWNER_EMAILS.includes(e)) {
    return 'נא לבצע ראיון עם הלקוח.';
  }
  return '';
}

/**
 * מייל + WhatsApp אישי. «נפתחה בקשה» נשלח לליאור, «הגשת טפסים» לדבורה, «נעשה ראיון» ליהודה אברגל.
 */
async function notifyStaffOnCaseStageChange({ stageNum, stageLabel, caseInfo }) {
  const staffEmails = staffRecipientsForStage(stageNum);
  if (staffEmails.length === 0) return;

  const phoneOverrides = getStaffPhoneOverrides();
  const clientName = (caseInfo.clientName || '').trim() || 'לקוח';
  const waBase = `סוכן ביטוח: תיק של ${clientName} עבר לשלב "${stageLabel}".`;

  for (const email of staffEmails) {
    const actionNote = staffActionNoteFor(stageNum, email);
    try {
      await sendCaseStageUpdateEmail([email], caseInfo, {
        stageNum,
        stageLabel,
        actionNote,
      });
    } catch (err) {
      console.error('notifyStaff email error for', email, err?.message || err);
    }

    try {
      let phone = phoneOverrides.get(email) || '';
      if (!phone) {
        const staffUser = await findUserByEmail(email);
        phone = (staffUser?.phone || '').trim();
      }
      if (phone) {
        const waBody = actionNote ? `${waBase} ${actionNote}` : waBase;
        await sendWhatsAppMessage(phone, waBody, {
          clientName,
          stageLabel,
          actionNote,
        });
      } else {
        console.warn('[WhatsApp] No phone for staff', email, '– skipped');
      }
    } catch (err) {
      console.error('notifyStaff WhatsApp error for', email, err?.message || err);
    }
  }
}

/**
 * מנהל מעדכן שלב עיבוד תיק (עמוד "עובדים לך על הכייס")
 * Body: { stage: 1|2|3|4|5 | null, clearStage?: boolean, rejectionReason?, approvedBenefits? }
 * לחיצה שנייה על אותו שלב / clearStage:true – מבטל את השלב לגמרי (בלי מייל).
 * בכל מעבר לשלב חדש נשלחים מייל ו-WhatsApp לעובדים.
 */
export const updateCaseProcessing = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      stage,
      clearStage,
      rejectionReason,
      approvedBenefits: approvedBenefitsRaw,
    } = req.body || {};
    const caseData = await findCaseById(id);
    if (!caseData) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    if (caseDeskDenied(req, res, caseData)) return;

    const prevStage = previousProcessingStageNumber(caseData);
    const wantsClear =
      clearStage === true ||
      stage === null ||
      stage === '' ||
      stage === 0 ||
      stage === '0' ||
      String(stage || '').toLowerCase() === 'clear';

    /* ביטול שלב פעיל – ללא שליחת מייל/התראה.
     * מסלול חידוש חצי-שנה אחרי החלטת ממשלה לא מבוטל כאן – רק במחיקת התיק. */
    if (wantsClear) {
      const updated = await updateCase(id, {
        detailedAdminStatus: null,
        rejectionReason: null,
        approvedBenefits: null,
        status: CASE_STATUS.PENDING,
        processingTimerStartedAt: null,
        processingTimerStoppedAt: null,
      });
      const { authorName } = await resolveActorName(req);
      await recordAdminCaseChange({
        req,
        caseData,
        actorName: authorName,
        title: 'שלב העיבוד בכייס בוטל',
        steps: processingChangeSteps({
          actorName: authorName,
          clientName: caseData.personalDetails?.fullName || '',
          benefitType: caseData.benefitType,
          prevLabel: PROCESSING_STAGES[prevStage] || caseData.detailedAdminStatus,
          cleared: true,
        }),
      });
      return res.json({ message: 'שלב העיבוד בוטל', case: updated, cleared: true });
    }

    const stageNum = typeof stage === 'string' ? parseInt(stage, 10) : stage;
    if (!Number.isInteger(stageNum) || !PROCESSING_STAGES[stageNum]) {
      return res.status(400).json({ error: 'סטטוס לא תקין.' });
    }

    /* לחיצה שנייה על אותו שלב פעיל – ביטול מלא בלי מייל */
    if (stageNum === prevStage) {
      const updated = await updateCase(id, {
        detailedAdminStatus: null,
        rejectionReason: null,
        approvedBenefits: null,
        status: CASE_STATUS.PENDING,
        processingTimerStartedAt: null,
        processingTimerStoppedAt: null,
      });
      const { authorName } = await resolveActorName(req);
      await recordAdminCaseChange({
        req,
        caseData,
        actorName: authorName,
        title: 'שלב העיבוד בכייס בוטל',
        steps: processingChangeSteps({
          actorName: authorName,
          clientName: caseData.personalDetails?.fullName || '',
          benefitType: caseData.benefitType,
          prevLabel: PROCESSING_STAGES[prevStage] || caseData.detailedAdminStatus,
          cleared: true,
        }),
      });
      return res.json({ message: 'שלב העיבוד בוטל', case: updated, cleared: true });
    }

    const detailedAdminStatus = PROCESSING_STAGES[stageNum];
    const updates = { detailedAdminStatus, ...processingTimerFields(caseData, stageNum) };
    if (stageNum === 1) {
      const now = new Date().toISOString();
      const started = caseData.processStartedAt || caseData.processingTimerStartedAt || now;
      updates.processStartedAt = started;
      const approvedRenewal = String(caseData?.approvedBenefits?.renewalDate || '').trim();
      const explicitRenewal = (caseData?.futureRenewalScheduled === true && caseData?.renewalDate)
        || /^\d{4}-\d{2}-\d{2}/.test(approvedRenewal);
      if (!explicitRenewal) {
        const renewalOn = new Date(started);
        renewalOn.setMonth(renewalOn.getMonth() + RENEWAL_MONTHS);
        updates.renewalDate = renewalOn.toISOString();
      }
    }
    if (stageNum === 4) {
      const reason = (rejectionReason || '').trim();
      if (!reason) {
        return res.status(400).json({ error: 'בשלב "הכייס סגור" חובה להזין סיבת סגירה.' });
      }
      updates.rejectionReason = reason;
      updates.status = 'closed';
      updates.approvedBenefits = null;
      if (!isCreditAgreementCase(caseData)) {
        Object.assign(updates, sixMonthRenewalFields(caseData, (req.user?.email || '').trim().toLowerCase()));
      }
    } else if (stageNum === 5) {
      const renewalYmd = parseYyyyMmDd(approvedBenefitsRaw?.renewalDate);
      const amountImagePath = String(approvedBenefitsRaw?.amountImagePath || '').trim();
      if (amountImagePath && !isStoragePath(amountImagePath)) {
        return res.status(400).json({ error: 'נא להעלות תמונה של הסכום שאושר לכייס.' });
      }
      updates.status = CASE_STATUS.APPROVED;
      updates.rejectionReason = null;
      const benefits = {};
      if (renewalYmd) benefits.renewalDate = renewalYmd;
      if (isStoragePath(amountImagePath)) benefits.amountImagePath = amountImagePath;
      updates.approvedBenefits = Object.keys(benefits).length ? benefits : null;
      const exactRenewalIso = renewalYmd
        ? new Date(`${renewalYmd}T12:00:00.000Z`).toISOString()
        : '';
      if (exactRenewalIso) updates.renewalDate = exactRenewalIso;
      if (!isCreditAgreementCase(caseData)) {
        Object.assign(updates, sixMonthRenewalFields(caseData, (req.user?.email || '').trim().toLowerCase()));
        if (exactRenewalIso) updates.renewalDate = exactRenewalIso;
      }
    } else {
      updates.status = CASE_STATUS.PENDING;
      updates.rejectionReason = null;
      updates.approvedBenefits = null;
    }
    const updated = await updateCase(id, updates);

    const { authorName } = await resolveActorName(req);
    const noticeSteps = processingChangeSteps({
      actorName: authorName,
      clientName: caseData.personalDetails?.fullName || '',
      benefitType: caseData.benefitType,
      prevLabel: PROCESSING_STAGES[prevStage] || null,
      nextLabel: detailedAdminStatus,
      stageNum,
      rejectionReason: updates.rejectionReason,
      approvedBenefits: updates.approvedBenefits,
    });
    if (stageNum === 4) {
      noticeSteps.push('מה לעשות: הכייס הועבר אוטומטית לחידוש בעוד חצי שנה. ביטול המסלול רק במחיקת התיק.');
    }
    if (stageNum === 5 && updates.approvedBenefits?.renewalDate) {
      const [y, m, d] = String(updates.approvedBenefits.renewalDate).split('-');
      noticeSteps.push(`מה לעשות: מועד החידוש נקבע ל־${d}.${m}.${y}. ביטול המסלול רק במחיקת התיק.`);
    }
    await recordAdminCaseChange({
      req,
      caseData,
      actorName: authorName,
      title: 'עודכן שלב עיבוד בכייס',
      steps: noticeSteps,
    });

    /* התראות רק במעבר לשלב חדש (לא בביטול) */
    try {
      const user = caseData.userId ? await findUserById(caseData.userId) : null;
      const caseInfo = {
        caseId: id,
        clientName: user?.name || caseData.personalDetails?.fullName || '',
        clientEmail: user?.email || '',
        clientPhone: user?.phone || caseData.personalDetails?.phone || '',
        benefitType: benefitTypeLabelHe(caseData.benefitType),
      };
      await notifyStaffOnCaseStageChange({
        stageNum,
        stageLabel: detailedAdminStatus,
        caseInfo,
      });
    } catch (notifyErr) {
      console.error('updateCaseProcessing staff notify error:', notifyErr?.message || notifyErr);
    }

    return res.json({ message: 'סטטוס העיבוד עודכן', case: updated });
  } catch (error) {
    console.error('updateCaseProcessing error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון סטטוס העיבוד' });
  }
};

/** תעריף לעובד עבור כל כייס שהושלם (בדולרים) */
const EMPLOYEE_RATE_PER_CASE_USD = 15;

/** כייס שנספר לתשלום עובד: הושלם, משויך לעובד, וטרם שולם עליו */
function isUnpaidCompletedCase(c) {
  return c.adminConfirmedCompleted === true && !!c.completedBy && c.employeePaid !== true;
}

/**
 * מעקב תשלומי עובדים – סיכום כייסים שהושלמו וטרם שולמו, מקובץ לפי עובד,
 * כולל היסטוריית תשלומים. נגיש לכל מנהלי הפאנל (ראשי + משנה).
 */
export const getEmployeePayouts = async (req, res) => {
  try {
    const [cases, users, history] = await Promise.all([readCases(), readUsers(), readPayouts()]);

    const nameByEmail = new Map();
    for (const u of users) {
      const e = String(u.email || '').trim().toLowerCase();
      if (e && u.name) nameByEmail.set(e, u.name);
    }

    const byEmployee = new Map();
    for (const c of cases) {
      if (!isUnpaidCompletedCase(c)) continue;
      const email = String(c.completedBy).trim().toLowerCase();
      if (!byEmployee.has(email)) {
        byEmployee.set(email, {
          email,
          name: nameByEmail.get(email) || '',
          cases: [],
        });
      }
      byEmployee.get(email).cases.push({
        id: c.id,
        completedAt: c.completedAt || c.adminConfirmedAt || null,
        benefitType: c.benefitType || null,
      });
    }

    const actorEmail = String(req.user?.email || '').trim().toLowerCase();
    const isPrimary = isSuperAdminEmail(actorEmail);
    const employees = [...byEmployee.values()]
      .map((emp) => ({
        ...emp,
        cases: emp.cases.sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0)),
        casesCount: emp.cases.length,
        totalDue: emp.cases.length * EMPLOYEE_RATE_PER_CASE_USD,
      }))
      .filter((emp) => isPrimary || emp.email === actorEmail)
      .sort((a, b) => b.casesCount - a.casesCount);
    const visibleHistory = isPrimary
      ? history
      : (history || []).filter(
          (row) => String(row?.employeeEmail || '').trim().toLowerCase() === actorEmail
        );

    return res.json({
      ratePerCase: EMPLOYEE_RATE_PER_CASE_USD,
      employees,
      totals: {
        casesCount: employees.reduce((sum, e) => sum + e.casesCount, 0),
        amountDue: employees.reduce((sum, e) => sum + e.totalDue, 0),
      },
      history: visibleHistory,
    });
  } catch (error) {
    console.error('getEmployeePayouts error:', error);
    return res.status(500).json({ error: 'שגיאה בשליפת תשלומי העובדים' });
  }
};

/**
 * מנהל-על מאשר ששילם לעובד – מסמן את כל הכייסים הפתוחים של העובד כשולמו
 * (זה האיפוס החודשי) ושומר רשומה בהיסטוריית התשלומים.
 */
export const settleEmployeePayout = async (req, res) => {
  try {
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    if (!isSuperAdminEmail(actorEmail)) {
      return res.status(403).json({ error: 'רק מנהל המערכת הראשי יכול לאשר תשלום לעובד' });
    }

    const employeeEmail = String(req.body?.employeeEmail || '').trim().toLowerCase();
    if (!employeeEmail) {
      return res.status(400).json({ error: 'חסר אימייל של העובד' });
    }

    const cases = await readCases();
    const toSettle = cases.filter(
      (c) => isUnpaidCompletedCase(c) && String(c.completedBy).trim().toLowerCase() === employeeEmail
    );
    if (toSettle.length === 0) {
      return res.status(400).json({ error: 'אין כייסים שממתינים לתשלום עבור עובד זה' });
    }

    const now = new Date().toISOString();
    for (const c of toSettle) {
      await updateCase(c.id, {
        employeePaid: true,
        employeePaidAt: now,
        employeePaidBy: actorEmail,
      });
    }

    const casesCount = toSettle.length;
    const amount = casesCount * EMPLOYEE_RATE_PER_CASE_USD;

    /* ההיסטוריה משנית – אם הכתיבה אליה נכשלת (למשל טבלה חסרה) התשלום עצמו כבר נרשם על הכייסים */
    let historySaved = true;
    try {
      const users = await readUsers();
      const employeeUser = users.find(
        (u) => String(u.email || '').trim().toLowerCase() === employeeEmail
      );
      await createPayout({
        employeeEmail,
        employeeName: employeeUser?.name || '',
        casesCount,
        amount,
        caseIds: toSettle.map((c) => c.id),
        paidBy: actorEmail,
      });
    } catch (historyError) {
      historySaved = false;
      console.error('settleEmployeePayout history error:', historyError);
    }

    return res.json({
      message: `התשלום אושר – ${casesCount} כייסים בסך $${amount} סומנו כשולמו`,
      employeeEmail,
      casesCount,
      amount,
      historySaved,
    });
  } catch (error) {
    console.error('settleEmployeePayout error:', error);
    return res.status(500).json({ error: 'שגיאה באישור התשלום לעובד' });
  }
};

/**
 * מחיקת תיק. רק המנהל הראשי.
 */
export const deleteCasePermanent = async (req, res) => {
  try {
    const actorEmail = (req.user?.email || '').trim().toLowerCase();
    const { id } = req.params;
    const existing = await findCaseById(id);
    if (isCreditAgreementCase(existing)) {
      return res.status(404).json({ error: 'תיק לא נמצא' });
    }
    const allowed = isSuperAdminEmail(actorEmail);
    if (!allowed) {
      return res.status(403).json({
        error: 'רק מנהל המערכת הראשי יכול להסיר תיקים',
      });
    }
    /** מחיקה אידמפוטנטית – אם התיק כבר לא קיים, עדיין 200 כדי שלא ייתקעו הלקוח / לחיצה כפולה */
    const removed = await deleteCase(id);
    if (!removed) {
      return res.json({
        message: 'התיק כבר לא היה במערכת',
        id,
        alreadyRemoved: true,
      });
    }

    const { authorName } = await resolveActorName(req);
    await recordAdminCaseChange({
      req,
      caseData: removed,
      actorName: authorName,
      title: 'כייס הוסר מהמערכת',
      steps: [
        `מי עדכן: ${authorName}`,
        `כייס של: ${removed.personalDetails?.fullName || 'לקוח'}`,
        'מה השתנה: הכייס נמחק לצמיתות על ידי מנהל המערכת.',
        'מה לעשות: אין צורך להמשיך טיפול בכייס הזה.',
      ],
    });

    const userId = removed.userId;
    let userDeleted = false;
    if (userId) {
      const user = await findUserById(userId);
      const isAdmin = user && String(user.role || '').toLowerCase() === 'admin';
      /** לא מוחקים מנהלים; אם נשארו תיקים לאותו משתמש – לא מוחקים את המשתמש */
      if (user && !isAdmin) {
        const remainingCases = await findCasesByUserId(userId);
        if (remainingCases.length === 0) {
          userDeleted = await deleteUserById(userId);
        }
      }
    }

    return res.json({
      message: userDeleted ? 'התיק והמשתמש הוסרו מהמערכת' : 'התיק הוסר לצמיתות',
      id,
      userDeleted,
    });
  } catch (error) {
    console.error('deleteCasePermanent error:', error);
    return res.status(500).json({ error: 'שגיאה במחיקת התיק' });
  }
};

/**
 * עדכוני כייס שמנהלים אחרים עדיין לא ראו – חלון חד-פעמי.
 */
export const getUnseenAdminNotices = async (req, res) => {
  try {
    const email = (req.user?.email || '').trim().toLowerCase();
    if (!canAccessInsuranceCases(email)) return res.json({ notices: [] });
    const notices = await listUnseenAdminNotices(email);
    return res.json({ notices });
  } catch (error) {
    console.error('getUnseenAdminNotices error:', error);
    return res.json({ notices: [] });
  }
};

/**
 * סימון עדכון כנצפה – לא יוצג שוב לאותו מנהל.
 */
export const ackAdminNotice = async (req, res) => {
  try {
    const email = (req.user?.email || '').trim().toLowerCase();
    const { id } = req.params;
    const notice = await markAdminNoticeSeen(id, email);
    if (!notice) {
      return res.status(404).json({ error: 'העדכון לא נמצא' });
    }
    return res.json({ ok: true, notice });
  } catch (error) {
    console.error('ackAdminNotice error:', error);
    return res.status(500).json({ error: 'שגיאה בסימון העדכון' });
  }
};
