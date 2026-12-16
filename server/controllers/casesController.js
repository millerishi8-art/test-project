import { v4 as uuidv4 } from 'uuid';
import {
  readCases,
  findCaseById,
  findCasesByUserId,
  createCase,
  updateCase,
  isStaffAgreementRecord,
} from '../models/Case.js';
import {
  CASE_STATUS,
  ERROR_MESSAGES,
  SUCCESS_MESSAGES,
  RENEWAL_MONTHS,
  FOOD_STAMPS_DECLARATIONS_HEBREW,
} from '../components/constants.js';
import { uploadToSupabase } from '../services/supabaseStorage.js';
import { connectToDatabase } from '../db/database.js';
import iso3166Alpha2Codes from '../data/countryCodes.js';
import { findUserById, updateUserById } from '../models/User.js';
import {
  sendDeferredPaymentRequestToAdmin,
  sendDeferredPaymentProposalSubmittedToAdmin,
  sendCreditClientSubmittedEmail,
} from '../services/email.js';
import { getSuperAdminEmail, getCreditDeskNotificationEmails } from '../utils/adminEmails.js';
import {
  parseYyyyMmDd,
  utcTodayYyyyMmDd,
} from '../utils/deferredPaymentDates.js';
import { signMediaIfStoragePath, withSignedCaseMediaForAdmin, withoutClientHiddenFields } from '../utils/caseMediaUrls.js';
import { caseOwnerNameError, normalizeCaseOwnerName } from '../utils/caseOwnerName.js';
import { recordAdminCaseChange } from '../services/adminChangeNotice.js';
import {
  CREDIT_AGREEMENT_TEXT,
  CREDIT_AGREEMENT_TYPE,
  CREDIT_ID_DOC_TYPES,
  getAgentSignatureDataUrl,
  normalizeSsn,
} from '../components/creditAgreement.js';

const EXTRA_CITIZENSHIP_CODES = new Set(iso3166Alpha2Codes.filter((c) => c !== 'US'));

function normalizeAdditionalCitizenshipCountry(additionalCitizenship, raw) {
  if (additionalCitizenship !== 'Yes') return '';
  const code = String(raw || '')
    .trim()
    .toUpperCase()
    .slice(0, 2);
  if (code.length !== 2 || !EXTRA_CITIZENSHIP_CODES.has(code)) return '';
  return code;
}

function isBase64DataUrl(str) {
  return typeof str === 'string' && /^data:[^;]+;base64,/i.test(str.trim());
}

function fileExtFromDataUrl(dataUrl) {
  const s = String(dataUrl || '').trim().toLowerCase();
  if (s.startsWith('data:application/pdf')) return 'pdf';
  if (s.startsWith('data:image/png')) return 'png';
  if (s.startsWith('data:image/webp')) return 'webp';
  return 'jpg';
}

async function resolveMediaField(value, folder = 'cases') {
  if (!value || typeof value !== 'string') return null;
  if (isBase64DataUrl(value)) {
    const baseName = (folder.split('/').pop() || 'file').replace(/\s+/g, '-');
    const isPdf = value.trim().toLowerCase().startsWith('data:application/pdf');
    const fileName = `${baseName}.${isPdf ? 'pdf' : 'png'}`;
    const path = await uploadToSupabase(value, fileName);
    return path || value;
  }
  return value;
}

export const uploadCaseAttachment = async (req, res) => {
  try {
    const rawData = req.body?.data;
    const rawCategory = String(req.body?.category || 'general');
    const rawFileName = String(req.body?.fileName || 'upload');
    if (!isBase64DataUrl(rawData)) {
      return res.status(400).json({ error: 'קובץ לא תקין להעלאה' });
    }

    const safeCategory = rawCategory.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'general';
    const safeFileName = rawFileName.replace(/[^a-z0-9_.-]/gi, '').slice(0, 80) || 'upload';
    const ext = fileExtFromDataUrl(rawData);
    const stampedName = `${safeCategory}-${Date.now()}-${safeFileName}.${ext}`;

    const path = await uploadToSupabase(rawData, stampedName);
    if (!path) {
      return res.status(500).json({ error: 'העלאת קובץ נכשלה' });
    }
    return res.json({ ok: true, path, category: safeCategory });
  } catch (error) {
    console.error('uploadCaseAttachment error:', error);
    return res.status(500).json({ error: 'שגיאה בהעלאת קובץ' });
  }
};

function buildRentDeclarationFields(wantsRentAssistance, monthlyRentAmount, rentDeclarationOptedOut) {
  const optedOut =
    rentDeclarationOptedOut === true ||
    rentDeclarationOptedOut === 'true' ||
    wantsRentAssistance === false ||
    wantsRentAssistance === 'false';
  if (optedOut) {
    return {
      wantsRentAssistance: false,
      monthlyRentAmount: null,
      optedOut: true,
    };
  }
  const raw = String(monthlyRentAmount ?? '').trim();
  const parsed = raw === '' ? null : Number(raw);
  const amount =
    parsed != null && !Number.isNaN(parsed) && parsed > 0 ? Math.round(parsed) : null;
  return {
    wantsRentAssistance: true,
    monthlyRentAmount: amount,
    optedOut: false,
  };
}

/**
 * שליחת תיק חדש
 */
function normalizePersonalDetails(body) {
  let { personalDetails, address, fullName } = body;
  if (personalDetails && typeof personalDetails === 'object' && !Array.isArray(personalDetails)) {
    return { personalDetails, address: address || personalDetails.address };
  }
  if (fullName && body.dob) {
    const {
      fullName: fn,
      dob,
      birthPlace,
      fatherName,
      motherName,
      maritalStatus,
      dependentsCount,
      additionalCitizenship,
      additionalCitizenshipCountry,
      previousCase,
      activeCase,
      caseEmail,
      casePassword,
      dec1,
      dec2,
      dec3,
      dec4,
      signatureLink,
      familyChildrenDetails,
      spouseIncluded,
      spouseHealthStatus,
      wantsRentAssistance,
      monthlyRentAmount,
      rentDeclarationOptedOut,
      adultsOnlyAddress,
      caseOwnerName,
    } = body;

    let familyChildren = [];
    if (Array.isArray(familyChildrenDetails)) {
      familyChildren = familyChildrenDetails.map((c) => ({
        id: String(c?.id || '')
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .slice(0, 80),
        age: String(c?.age ?? '').slice(0, 20),
        dob: String(c?.dob ?? '').slice(0, 32),
        schoolClass: String(c?.schoolClass ?? '').slice(0, 500),
        medicalIssues: String(c?.medicalIssues ?? '').slice(0, 2000),
      }));
    }

    return {
      address,
      personalDetails: {
        form: 'food_stamps_eligibility',
        caseOwnerName: String(caseOwnerName || '').trim().slice(0, 200),
        fullName: fn,
        adultsOnlyAddress: String(adultsOnlyAddress || '').trim().slice(0, 500),
        dob,
        birthPlace,
        fatherName,
        motherName,
        maritalStatus,
        dependentsCount,
        additionalCitizenship,
        additionalCitizenshipCountry: normalizeAdditionalCitizenshipCountry(
          additionalCitizenship,
          additionalCitizenshipCountry
        ),
        previousCase,
        activeCase,
        caseEmail: caseEmail || '',
        casePassword: casePassword || '',
        declarationsAccepted: { dec1, dec2, dec3, dec4 },
        signatureLink: typeof signatureLink === 'string' ? signatureLink.trim() : '',
        ...(familyChildren.length ? { familyChildren } : {}),
        ...(spouseIncluded
          ? {
              spouse: {
                passportAndSsnSubmitted: true,
                healthStatus: String(spouseHealthStatus ?? '').slice(0, 2000),
              },
            }
          : {}),
        rentDeclaration: buildRentDeclarationFields(
          wantsRentAssistance,
          monthlyRentAmount,
          rentDeclarationOptedOut
        ),
      },
    };
  }
  if (typeof personalDetails === 'string' && personalDetails.trim()) {
    return { personalDetails, address };
  }
  return { personalDetails: null, address };
}

export const submitCase = async (req, res) => {
  try {
    await connectToDatabase();
    const {
      familyBackground,
      signature,
      signatoryName,
      signatureImage,
      idCardPhoto,
      idCardAnnex,
      attachments: attachmentsRaw,
      documentType,
    } = req.body;

    const { personalDetails: pdNorm, address: addrNorm } = normalizePersonalDetails(req.body);
    const benefitType = req.body.benefitType;
    const address = addrNorm || req.body.address;

    if (!benefitType || !address || !pdNorm) {
      return res.status(400).json({ error: ERROR_MESSAGES.CASES.REQUIRED_FIELDS });
    }

    if (
      pdNorm.form === 'food_stamps_eligibility' &&
      pdNorm.additionalCitizenship === 'Yes' &&
      !pdNorm.additionalCitizenshipCountry
    ) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.CITIZENSHIP_COUNTRY_REQUIRED,
        code: 'CITIZENSHIP_COUNTRY_REQUIRED',
      });
    }
    if (pdNorm.form === 'food_stamps_eligibility' && !String(pdNorm.caseOwnerName || '').trim()) {
      return res.status(400).json({ error: 'נא למלא שם בעל הקייס.' });
    }

    const renewalDate = new Date();
    renewalDate.setMonth(renewalDate.getMonth() + RENEWAL_MONTHS);
    const signedAt = new Date().toISOString();

    const attachmentsArray = Array.isArray(attachmentsRaw) ? attachmentsRaw : [];
    const attachmentPromises = attachmentsArray.map((item) => {
      const raw = typeof item === 'string' ? item : item?.data;
      const cat = typeof item === 'object' && item?.category ? String(item.category) : 'general';
      const safeCat = cat.replace(/[^a-z0-9_-]/gi, '') || 'general';
      return resolveMediaField(raw, `cases/attachments/${safeCat}`);
    });

    const [signatureImageUrl, idCardPhotoUrl, idCardAnnexUrl, ...attachmentUrls] = await Promise.all([
      resolveMediaField(signatureImage, 'cases/signatures'),
      resolveMediaField(idCardPhoto, 'cases/id-cards'),
      resolveMediaField(idCardAnnex, 'cases/id-annex'),
      ...attachmentPromises,
    ]);

    const metaWithPaths = attachmentsArray.map((item, i) => ({
      category: typeof item === 'object' && item?.category ? String(item.category) : 'general',
      path: attachmentUrls[i] || null,
    }));
    const hasPaymentAttachment = metaWithPaths.some((m) => m.category === 'payment' && m.path);

    const submittingUser = await findUserById(req.user.id);
    const deferredPaymentOk = submittingUser?.deferredPaymentApproved === true;
    if (!deferredPaymentOk && !hasPaymentAttachment) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.PAYMENT_PROOF_REQUIRED,
        code: 'PAYMENT_PROOF_REQUIRED',
      });
    }

    const declarationsHebrew =
      pdNorm && pdNorm.form === 'food_stamps_eligibility' ? { ...FOOD_STAMPS_DECLARATIONS_HEBREW } : null;

    const newCase = {
      id: uuidv4(),
      userId: req.user.id,
      benefitType,
      address,
      familyBackground: familyBackground || '',
      personalDetails: pdNorm,
      declarationsHebrew,
      signature: signature || false,
      signatoryName: (signatoryName || '').trim() || null,
      signatureImage: signatureImageUrl || null,
      idCardPhoto: idCardPhotoUrl || null,
      idCardAnnex: idCardAnnexUrl || null,
      attachments: attachmentUrls.filter(Boolean),
      attachmentMeta: attachmentsArray.map((item, i) => ({
        category: typeof item === 'object' && item?.category ? item.category : 'general',
        path: attachmentUrls[i] || null,
      })),
      documentType: documentType === 'license' || documentType === 'passport' ? documentType : 'id',
      signedAt: (signatoryName && (signatoryName + '').trim()) || signatureImageUrl ? signedAt : null,
      status: CASE_STATUS.SUBMITTED,
      createdAt: new Date().toISOString(),
      renewalDate: renewalDate.toISOString(),
      isRenewed: false,
    };

    await createCase(newCase);
    res.status(201).json({
      message: SUCCESS_MESSAGES.CASES.SUBMITTED,
      case: newCase,
    });
  } catch (error) {
    console.error('Case submission error:', error);
    res.status(500).json({ error: ERROR_MESSAGES.SERVER.CASE_SUBMIT });
  }
};

/**
 * הזמנת כרטיס ($150) – שאלון מותנה + מסמכי זיהוי / SSN / אישור תשלום.
 * Body: { fullName, phone?, address, cardReceivedByMail, cardActive?, cardIssue?, attachments[] }
 */
export const submitCardOrder = async (req, res) => {
  try {
    await connectToDatabase();
    const fullName = String(req.body?.fullName || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const address = String(req.body?.address || '').trim();
    const cardReceivedByMail = req.body?.cardReceivedByMail === true || req.body?.cardReceivedByMail === 'true';
    const cardReceivedExplicitNo =
      req.body?.cardReceivedByMail === false || req.body?.cardReceivedByMail === 'false';
    const cardActiveRaw = req.body?.cardActive;
    const cardIssue = String(req.body?.cardIssue || '').trim() || null;
    const attachmentsRaw = Array.isArray(req.body?.attachments) ? req.body.attachments : [];

    if (!fullName) {
      return res.status(400).json({ error: 'חסר שם מלא' });
    }
    if (!address) {
      return res.status(400).json({ error: 'חסרה כתובת מגורים' });
    }
    if (!cardReceivedByMail && !cardReceivedExplicitNo) {
      return res.status(400).json({ error: 'יש לציין האם הכרטיס הגיע ליעד' });
    }

    const allowedIssues = new Set(['none', 'stolen', 'lost', 'not_working']);
    let cardActive = null;
    let normalizedIssue = null;
    if (cardReceivedByMail) {
      if (cardActiveRaw !== true && cardActiveRaw !== false && cardActiveRaw !== 'true' && cardActiveRaw !== 'false') {
        return res.status(400).json({ error: 'יש לציין האם הכרטיס פעיל' });
      }
      cardActive = cardActiveRaw === true || cardActiveRaw === 'true';
      if (!cardIssue || !allowedIssues.has(cardIssue)) {
        return res.status(400).json({ error: 'יש לבחור את מצב הכרטיס' });
      }
      normalizedIssue = cardIssue;
    }

    const attachmentPromises = attachmentsRaw.map((item) => {
      const raw = typeof item === 'string' ? item : item?.data;
      const cat = typeof item === 'object' && item?.category ? String(item.category) : 'general';
      const safeCat = cat.replace(/[^a-z0-9_-]/gi, '') || 'general';
      return resolveMediaField(raw, `cases/attachments/${safeCat}`);
    });
    const attachmentUrls = await Promise.all(attachmentPromises);
    const metaWithPaths = attachmentsRaw.map((item, i) => ({
      category: typeof item === 'object' && item?.category ? String(item.category) : 'general',
      path: attachmentUrls[i] || null,
    }));

    const hasId = metaWithPaths.some((m) => m.category === 'id_doc' && m.path);
    const hasSsn = metaWithPaths.some((m) => m.category === 'ssn' && m.path);
    const hasPayment = metaWithPaths.some((m) => m.category === 'payment' && m.path);
    const hasCardPhoto = metaWithPaths.some((m) => m.category === 'card_photo' && m.path);

    if (!hasId) return res.status(400).json({ error: 'חסר מסמך זיהוי (דרכון / ת״ז / רישיון אמריקאי)' });
    if (!hasSsn) return res.status(400).json({ error: 'חסר צילום SSN אמריקאי' });
    if (!hasPayment) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.PAYMENT_PROOF_REQUIRED,
        code: 'PAYMENT_PROOF_REQUIRED',
      });
    }
    if (
      cardReceivedByMail &&
      (normalizedIssue === 'stolen' || normalizedIssue === 'lost' || normalizedIssue === 'not_working') &&
      !hasCardPhoto
    ) {
      return res.status(400).json({ error: 'נדרש צילום של הכרטיס עבור הסטטוס שנבחר' });
    }

    const renewalDate = new Date();
    renewalDate.setMonth(renewalDate.getMonth() + RENEWAL_MONTHS);

    const newCase = {
      id: uuidv4(),
      userId: req.user.id,
      benefitType: 'card_order',
      address,
      familyBackground: '',
      personalDetails: {
        form: 'card_order',
        fullName,
        phone: phone || null,
        address,
        cardOrder: {
          feeUsd: 150,
          cardReceivedByMail,
          cardActive,
          cardIssue: normalizedIssue,
          hasCardPhoto,
        },
      },
      declarationsHebrew: null,
      signature: false,
      signatoryName: fullName,
      signatureImage: null,
      idCardPhoto: null,
      idCardAnnex: null,
      attachments: attachmentUrls.filter(Boolean),
      attachmentMeta: metaWithPaths,
      documentType: 'id',
      signedAt: new Date().toISOString(),
      status: CASE_STATUS.SUBMITTED,
      createdAt: new Date().toISOString(),
      renewalDate: renewalDate.toISOString(),
      isRenewed: false,
    };

    await createCase(newCase);
    return res.status(201).json({
      message: 'הזמנת הכרטיס נשלחה בהצלחה',
      case: newCase,
    });
  } catch (error) {
    console.error('submitCardOrder error:', error);
    return res.status(500).json({ error: ERROR_MESSAGES.SERVER.CASE_SUBMIT });
  }
};

/**
 * הסכם מסגרת אשראי: נוסח החוזה, חתימת הלקוח, חתימת יוד, סושיאל וזיהוי.
 */
export const submitCreditAgreement = async (req, res) => {
  try {
    await connectToDatabase();
    const fullName = String(req.body?.fullName || '').trim();
    const signDate = parseYyyyMmDd(req.body?.signDate);
    const signatureImage = req.body?.signatureImage;
    const ssnMode = req.body?.ssnMode === 'number' ? 'number' : 'photo';
    const idDocType = String(req.body?.idDocType || '').trim();
    const ssnImage = req.body?.ssnImage;
    const idImage = req.body?.idImage;

    if (!fullName) {
      return res.status(400).json({ error: 'חסר שם הלקוח' });
    }
    if (!signDate) {
      return res.status(400).json({ error: 'חסר תאריך חתימה' });
    }
    if (!isBase64DataUrl(signatureImage)) {
      return res.status(400).json({ error: 'נא לחתום על ההסכם' });
    }
    if (!CREDIT_ID_DOC_TYPES.has(idDocType)) {
      return res.status(400).json({ error: 'נא לבחור סוג מסמך זיהוי' });
    }

    let ssnNumber = null;
    if (ssnMode === 'number') {
      ssnNumber = normalizeSsn(req.body?.ssnNumber);
      if (!ssnNumber) {
        return res.status(400).json({ error: 'מספר הסושיאל סקיוריטי חייב להכיל 9 ספרות' });
      }
    } else if (!ssnImage || typeof ssnImage !== 'string') {
      return res.status(400).json({ error: 'חסרה תמונה של כרטיס הסושיאל סקיוריטי' });
    }
    if (!idImage || typeof idImage !== 'string') {
      return res.status(400).json({ error: 'חסר מסמך זיהוי (דרכון, רישיון אמריקאי או תעודת זהות אמריקאית)' });
    }

    const [signatureImageUrl, agentSignatureUrl, ssnPath, idPath] = await Promise.all([
      resolveMediaField(signatureImage, 'cases/signatures'),
      resolveMediaField(getAgentSignatureDataUrl(), 'cases/signatures'),
      ssnMode === 'photo' ? resolveMediaField(ssnImage, 'cases/attachments/ssn') : Promise.resolve(null),
      resolveMediaField(idImage, 'cases/attachments/id-doc'),
    ]);

    if (!signatureImageUrl || !agentSignatureUrl || !idPath || (ssnMode === 'photo' && !ssnPath)) {
      return res.status(400).json({ error: 'שמירת החתימה או המסמכים נכשלה' });
    }

    const attachmentMeta = [{ category: 'id_doc', path: idPath }];
    const attachments = [idPath];
    if (ssnPath) {
      attachmentMeta.unshift({ category: 'ssn', path: ssnPath });
      attachments.unshift(ssnPath);
    }

    const signedAt = new Date().toISOString();

    const newCase = {
      id: uuidv4(),
      userId: req.user.id,
      benefitType: CREDIT_AGREEMENT_TYPE,
      address: '',
      familyBackground: '',
      personalDetails: {
        form: 'credit_agreement',
        fullName,
        signDate,
        ssnMode,
        ssnNumber,
        idDocType,
        agreement: CREDIT_AGREEMENT_TEXT,
      },
      declarationsHebrew: null,
      signature: true,
      signatoryName: fullName,
      signatureImage: signatureImageUrl,
      agentSignatureImage: agentSignatureUrl,
      idCardPhoto: null,
      idCardAnnex: null,
      attachments,
      attachmentMeta,
      documentType: idDocType,
      signedAt,
      status: CASE_STATUS.SUBMITTED,
      createdAt: signedAt,
      renewalDate: null,
      isRenewed: false,
    };

    await createCase(newCase);
    try {
      const client = await findUserById(req.user.id);
      await sendCreditClientSubmittedEmail(getCreditDeskNotificationEmails(), {
        clientName: fullName || client?.name || '',
        clientEmail: client?.email || '',
        clientPhone: client?.phone || '',
        caseId: newCase.id,
      });
    } catch (mailErr) {
      console.error('submitCreditAgreement notify error:', mailErr?.message || mailErr);
    }
    return res.status(201).json({
      message: 'הסכם מסגרת האשראי נשמר',
      case: newCase,
    });
  } catch (error) {
    console.error('submitCreditAgreement error:', error);
    return res.status(500).json({ error: ERROR_MESSAGES.SERVER.CASE_SUBMIT });
  }
};

/**
 * לקוח מבקש אישור מנהל לפתיחת תיק בלי אישור תשלום מיידי – נשלח מייל למנהל-העל.
 */
export const requestDeferredPayment = async (req, res) => {
  try {
    await connectToDatabase();
    const user = await findUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: ERROR_MESSAGES.AUTH.USER_NOT_FOUND });
    }
    if (user.deferredPaymentApproved) {
      return res.status(400).json({ error: 'כבר קיים אישור תשלום מאוחר לחשבון זה.' });
    }
    if (user.deferredPaymentAwaitingClientDate || user.deferredPaymentProposalPending) {
      return res.status(400).json({
        error: 'כבר בתהליך תשלום מאוחר. השלימו את השלבים בטופס או המתינו לאישור.',
      });
    }
    if (user.deferredPaymentRequestPending) {
      return res.json({
        ok: true,
        pending: true,
        message: 'הבקשה כבר ממתינה לאישור המנהל.',
      });
    }

    const updated = await updateUserById(req.user.id, {
      deferredPaymentRequestPending: true,
      deferredPaymentRequestedAt: new Date().toISOString(),
    });
    if (!updated) {
      return res.status(500).json({ error: 'שגיאה בשמירת הבקשה' });
    }

    const adminTo = getSuperAdminEmail();
    const emailSent = await sendDeferredPaymentRequestToAdmin(adminTo, {
      clientName: user.name,
      clientEmail: user.email,
      clientId: user.id,
    });

    return res.json({
      ok: true,
      pending: true,
      emailSent,
      message: emailSent ? 'הבקשה נשלחה למנהל.' : 'הבקשה נרשמה; שליחת המייל נכשלה.',
    });
  } catch (error) {
    console.error('requestDeferredPayment error:', error);
    res.status(500).json({ error: 'שגיאה בשליחת הבקשה' });
  }
};

/**
 * לקוח שולח תאריך יעד לתשלום (אחרי אישור בשלב ראשון). גבול עליון לפי החלטת המנהל;
 * אם נדרש תאריך מוקדם יותר – התאריך חייב להיות לפני הפסקה שעל המנהל.
 */
export const submitDeferredPaymentProposedDeadline = async (req, res) => {
  try {
    await connectToDatabase();
    const raw = req.body?.deadline ?? req.body?.proposedDeadline;
    const user = await findUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: ERROR_MESSAGES.AUTH.USER_NOT_FOUND });
    }
    if (user.deferredPaymentApproved) {
      return res.status(400).json({ error: 'כבר קיים אישור סופי' });
    }
    if (!user.deferredPaymentAwaitingClientDate) {
      return res.status(400).json({ error: 'אין שלב פתוח להזנת תאריך' });
    }
    if (user.deferredPaymentProposalPending) {
      return res.status(400).json({ error: 'כבר נשלח תאריך; ממתינים לאישור המנהל' });
    }
    const anchor = user.deferredPaymentRequestApprovedAt;
    if (!anchor) {
      return res.status(400).json({ error: 'חסר מועד אישור ראשון' });
    }

    const chosen = parseYyyyMmDd(raw);
    if (!chosen) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.DEFERRED_DEADLINE_INVALID,
        code: 'DEFERRED_DEADLINE_INVALID',
      });
    }
    const minY = utcTodayYyyyMmDd();
    if (chosen < minY) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.DEFERRED_DEADLINE_INVALID,
        code: 'DEFERRED_DEADLINE_INVALID',
      });
    }
    const exclusiveUpper = user.deferredPaymentDeadlineMustBeBeforeYmd
      ? parseYyyyMmDd(user.deferredPaymentDeadlineMustBeBeforeYmd)
      : null;
    if (exclusiveUpper && !(chosen < exclusiveUpper)) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.DEFERRED_DEADLINE_INVALID,
        code: 'DEFERRED_DEADLINE_INVALID',
      });
    }

    const updated = await updateUserById(req.user.id, {
      deferredPaymentProposedDeadline: chosen,
      deferredPaymentProposalPending: true,
      deferredPaymentProposalSubmittedAt: new Date().toISOString(),
      deferredPaymentAwaitingClientDate: false,
      deferredPaymentDeadlineMustBeBeforeYmd: null,
    });
    if (!updated) {
      return res.status(500).json({ error: 'שגיאה בשמירת התאריך' });
    }

    const adminTo = getSuperAdminEmail();
    const emailSent = await sendDeferredPaymentProposalSubmittedToAdmin(adminTo, {
      clientName: user.name,
      clientEmail: user.email,
      clientId: user.id,
      proposedYmd: chosen,
    });

    return res.json({
      ok: true,
      proposedDeadline: chosen,
      emailSent,
      message: emailSent ? 'התאריך נשלח לאישור המנהל.' : 'התאריך נשלח; מייל למנהל נכשל.',
    });
  } catch (error) {
    console.error('submitDeferredPaymentProposedDeadline error:', error);
    res.status(500).json({ error: 'שגיאה בשמירת התאריך' });
  }
};

const LEGACY_STAGE_LABELS = {
  'הוגשו טפסים': 2,
  'נפתחה הבקשה באתר מחכה לראיון אישי': 1,
  'נפתח הבקשה באתר מחכה לראיון אישי': 1,
  'נעשה ראיון מחכה להגשת טפסים': 3,
  'הוגשו טפסים מחכה לאישור הממשלה': 2,
  'הממשלה סגרה את הכייס': 4,
  'אושר על ידי הממשלה': 5,
  'נפתחה בקשה': 1,
  'הגשת טפסים': 2,
  'נעשה ראיון': 3,
  'אימות מסמכים': 6,
  'הכייס סגור': 4,
  'הכייס אושר': 5,
};

function clientCanEditSubmittedCase(caseData) {
  if (!caseData) return false;
  if (caseData.adminConfirmedCompleted) return false;
  const type = String(caseData.benefitType || '').toLowerCase();
  if (type === 'card_order' || type === 'credit_agreement') return false;
  const status = String(caseData.status || '').toLowerCase();
  if (status === 'closed' || status === 'rejected' || status === 'approved') return false;
  const d = String(caseData.detailedAdminStatus || '').trim();
  const marked = LEGACY_STAGE_LABELS[d] || 0;
  if (marked === 4 || marked === 5) return false;
  return true;
}

/**
 * קבלת תיקים של המשתמש המחובר
 */
export const getMyCases = async (req, res) => {
  try {
    await connectToDatabase();
    const userCases = await findCasesByUserId(req.user.id);
    const withApprovalImage = await Promise.all(
      userCases.map(async (c) => {
        const visible = withoutClientHiddenFields(c);
        const path = visible?.approvedBenefits?.amountImagePath;
        if (!path) return visible;
        const amountImageUrl = await signMediaIfStoragePath(path);
        return {
          ...visible,
          approvedBenefits: { ...visible.approvedBenefits, amountImageUrl: amountImageUrl || null },
        };
      })
    );
    res.json(withApprovalImage);
  } catch (error) {
    console.error('Error fetching user cases:', error);
    res.status(500).json({ error: 'שגיאה בשליפת התיקים' });
  }
};

/** תיק בודד של הלקוח – לטעינת טופס עריכה אחרי שליחה */
export const getMyCaseById = async (req, res) => {
  try {
    await connectToDatabase();
    const caseData = await findCaseById(req.params.caseId);
    if (!caseData || String(caseData.userId) !== String(req.user.id)) {
      return res.status(404).json({ error: ERROR_MESSAGES.CASES.CASE_NOT_FOUND });
    }
    const signed = await withSignedCaseMediaForAdmin(withoutClientHiddenFields(caseData));
    return res.json({
      case: signed,
      canEdit: clientCanEditSubmittedCase(caseData),
    });
  } catch (error) {
    console.error('getMyCaseById error:', error);
    return res.status(500).json({ error: 'שגיאה בטעינת התיק' });
  }
};

/**
 * עדכון תיק שכבר נשלח – רק הבעלים, ורק לפני סגירה/אישור ממשלה.
 * מסמכים קיימים נשמרים; קבצים חדשים מתווספים.
 */
export const updateMyCase = async (req, res) => {
  try {
    await connectToDatabase();
    const caseData = await findCaseById(req.params.caseId);
    if (!caseData || String(caseData.userId) !== String(req.user.id)) {
      return res.status(404).json({ error: ERROR_MESSAGES.CASES.CASE_NOT_FOUND });
    }
    if (!clientCanEditSubmittedCase(caseData)) {
      return res.status(403).json({
        error: 'לא ניתן לערוך את התיק בשלב זה. פנה למנהל אם צריך תיקון.',
        code: 'CASE_EDIT_LOCKED',
      });
    }

    const {
      familyBackground,
      signature,
      signatoryName,
      signatureImage,
      idCardPhoto,
      idCardAnnex,
      attachments: attachmentsRaw,
      documentType,
    } = req.body;

    const { personalDetails: pdNorm, address: addrNorm } = normalizePersonalDetails(req.body);
    const address = addrNorm || req.body.address;
    if (!address || !pdNorm) {
      return res.status(400).json({ error: ERROR_MESSAGES.CASES.REQUIRED_FIELDS });
    }
    if (
      pdNorm.form === 'food_stamps_eligibility' &&
      pdNorm.additionalCitizenship === 'Yes' &&
      !pdNorm.additionalCitizenshipCountry
    ) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.CITIZENSHIP_COUNTRY_REQUIRED,
        code: 'CITIZENSHIP_COUNTRY_REQUIRED',
      });
    }
    if (pdNorm.form === 'food_stamps_eligibility' && !String(pdNorm.caseOwnerName || '').trim()) {
      return res.status(400).json({ error: 'נא למלא שם בעל הקייס.' });
    }

    const attachmentsArray = Array.isArray(attachmentsRaw) ? attachmentsRaw : [];
    const attachmentPromises = attachmentsArray.map((item) => {
      const raw = typeof item === 'string' ? item : item?.data;
      const cat = typeof item === 'object' && item?.category ? String(item.category) : 'general';
      const safeCat = cat.replace(/[^a-z0-9_-]/gi, '') || 'general';
      return resolveMediaField(raw, `cases/attachments/${safeCat}`);
    });

    const [signatureImageUrl, idCardPhotoUrl, idCardAnnexUrl, ...attachmentUrls] = await Promise.all([
      resolveMediaField(signatureImage, 'cases/signatures'),
      resolveMediaField(idCardPhoto, 'cases/id-cards'),
      resolveMediaField(idCardAnnex, 'cases/id-annex'),
      ...attachmentPromises,
    ]);

    const newMeta = attachmentsArray
      .map((item, i) => ({
        category: typeof item === 'object' && item?.category ? String(item.category) : 'general',
        path: attachmentUrls[i] || null,
      }))
      .filter((m) => m.path);

    const prevMeta = Array.isArray(caseData.attachmentMeta) ? caseData.attachmentMeta : [];
    const replacedCategories = new Set(newMeta.map((m) => m.category));
    const keptMeta = prevMeta.filter((m) => m?.path && !replacedCategories.has(m.category));
    const mergedMeta = [...keptMeta, ...newMeta];
    const mergedAttachments = mergedMeta.map((m) => m.path).filter(Boolean);

    const hasPaymentAttachment = mergedMeta.some((m) => m.category === 'payment' && m.path);
    const submittingUser = await findUserById(req.user.id);
    const deferredPaymentOk = submittingUser?.deferredPaymentApproved === true;
    if (!deferredPaymentOk && !hasPaymentAttachment) {
      return res.status(400).json({
        error: ERROR_MESSAGES.CASES.PAYMENT_PROOF_REQUIRED,
        code: 'PAYMENT_PROOF_REQUIRED',
      });
    }

    const declarationsHebrew =
      pdNorm && pdNorm.form === 'food_stamps_eligibility' ? { ...FOOD_STAMPS_DECLARATIONS_HEBREW } : null;
    const signedAt = new Date().toISOString();
    const nextSignatureImage = signatureImageUrl || caseData.signatureImage || null;

    const updates = {
      address,
      familyBackground: familyBackground != null ? String(familyBackground) : caseData.familyBackground || '',
      personalDetails: pdNorm,
      declarationsHebrew,
      signature: signature != null ? Boolean(signature) : caseData.signature,
      signatoryName:
        signatoryName != null
          ? String(signatoryName || '').trim() || null
          : caseData.signatoryName || null,
      signatureImage: nextSignatureImage,
      idCardPhoto: idCardPhotoUrl || caseData.idCardPhoto || null,
      idCardAnnex: idCardAnnexUrl || caseData.idCardAnnex || null,
      attachments: mergedAttachments,
      attachmentMeta: mergedMeta,
      documentType:
        documentType === 'license' || documentType === 'passport' || documentType === 'id'
          ? documentType
          : caseData.documentType || 'id',
      signedAt:
        (signatoryName && String(signatoryName).trim()) || nextSignatureImage
          ? signedAt
          : caseData.signedAt || null,
      lastClientEditedAt: signedAt,
    };

    const updated = await updateCase(caseData.id, updates);
    return res.json({
      message: 'התיק עודכן בהצלחה',
      case: withoutClientHiddenFields(updated),
    });
  } catch (error) {
    console.error('updateMyCase error:', error);
    return res.status(500).json({ error: 'שגיאה בעדכון התיק' });
  }
};

/**
 * בעל החשבון מעדכן את שם בעל הקייס בלי לפתוח מחדש את כל הטופס.
 * לכל קייס שם משלו, גם כשאותו משתמש פתח כמה קייסים.
 * PATCH /cases/:caseId/owner-name  Body: { caseOwnerName: string }
 */
export const updateMyCaseOwnerName = async (req, res) => {
  try {
    await connectToDatabase();
    const caseData = await findCaseById(req.params.caseId);
    if (!caseData || isStaffAgreementRecord(caseData) || String(caseData.userId) !== String(req.user.id)) {
      return res.status(404).json({ error: ERROR_MESSAGES.CASES.CASE_NOT_FOUND });
    }
    const error = caseOwnerNameError(req.body?.caseOwnerName);
    if (error) return res.status(400).json({ error });
    const caseOwnerName = normalizeCaseOwnerName(req.body?.caseOwnerName);
    const currentPd =
      caseData.personalDetails && typeof caseData.personalDetails === 'object' && !Array.isArray(caseData.personalDetails)
        ? { ...caseData.personalDetails }
        : {};
    const previousName = normalizeCaseOwnerName(currentPd.caseOwnerName);
    currentPd.caseOwnerName = caseOwnerName;
    const updated = await updateCase(caseData.id, { personalDetails: currentPd });
    const actor = await findUserById(req.user.id);
    const actorName = String(actor?.name || req.user?.email || 'לקוח').trim();
    await recordAdminCaseChange({
      req,
      caseData,
      actorName,
      title: 'הלקוח עדכן שם בעל הקייס',
      steps: [
        `מי עדכן: ${actorName}`,
        `שם קודם: ${previousName || 'לא הוגדר'}`,
        `שם חדש: ${caseOwnerName}`,
      ],
    });
    return res.json({
      message: 'שם בעל הקייס עודכן',
      caseOwnerName,
      case: withoutClientHiddenFields(updated),
    });
  } catch (error) {
    console.error('updateMyCaseOwnerName error:', error);
    return res.status(500).json({ error: 'שגיאה בשמירת שם בעל הקייס' });
  }
};

/**
 * חידוש תיק
 */
export const renewCase = async (req, res) => {
  try {
    await connectToDatabase();
    const { caseId } = req.params;
    const cases = await readCases();
    const caseIndex = cases.findIndex((c) => c.id === caseId && c.userId === req.user.id);

    if (caseIndex === -1) {
      return res.status(404).json({ error: ERROR_MESSAGES.CASES.CASE_NOT_FOUND });
    }

    const renewalDate = new Date();
    renewalDate.setMonth(renewalDate.getMonth() + RENEWAL_MONTHS);

    const updated = await updateCase(caseId, {
      renewalDate: renewalDate.toISOString(),
      isRenewed: true,
      lastRenewedAt: new Date().toISOString(),
    });

    res.json({
      message: SUCCESS_MESSAGES.CASES.RENEWED,
      case: withoutClientHiddenFields(updated),
    });
  } catch (error) {
    console.error('Case renewal error:', error);
    res.status(500).json({ error: ERROR_MESSAGES.SERVER.CASE_RENEW });
  }
};
