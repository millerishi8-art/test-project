import { getSignedUrl } from '../services/supabaseStorage.js';

/**
 * פרטי ACCESS HRA (שם משתמש, סיסמה, צילום מסך וקובץ) נשארים אצל הצוות.
 * התשובה ללקוח היא עותק בלי השדה, בלי לשנות את התיק השמור.
 */
export function withoutClientHiddenFields(caseData) {
  if (!caseData || typeof caseData !== 'object') return caseData;
  if (!Object.prototype.hasOwnProperty.call(caseData, 'hraDetails')) return caseData;
  const copy = { ...caseData };
  delete copy.hraDetails;
  return copy;
}

/** TTL לצפייה במסמכים בממשק המנהל (רענון הדף מפיק קישורים חדשים) */
const ADMIN_MEDIA_SIGNED_TTL_SEC = 60 * 60 * 8; // 8 שעות

function alreadyPublicOrInline(val) {
  if (!val || typeof val !== 'string') return true;
  const t = val.trim();
  if (!t) return true;
  if (/^https?:\/\//i.test(t)) return true;
  if (/^data:/i.test(t)) return true;
  return false;
}

export function storagePathOf(val) {
  if (typeof val !== 'string') return '';
  const path = val.trim();
  if (!path || path.includes('..') || alreadyPublicOrInline(path)) return '';
  if (!/^uploads\/[A-Za-z0-9._/-]{1,400}$/.test(path)) return '';
  return path;
}

export async function signMediaIfStoragePath(val, expiresSec = ADMIN_MEDIA_SIGNED_TTL_SEC) {
  if (alreadyPublicOrInline(val)) return val;
  const signed = await getSignedUrl(String(val).trim(), expiresSec);
  return signed || val;
}

/**
 * ממיר נתיבי Supabase Storage (bucket פרטי) ל-signed URLs עבור תצוגת מנהל.
 * לא משנה מסמכים שכבר data:/http(s):.
 */
export async function withSignedCaseMediaForAdmin(caseData, expiresSec = ADMIN_MEDIA_SIGNED_TTL_SEC) {
  if (!caseData || typeof caseData !== 'object') return caseData;

  const out = { ...caseData };

  const [signatureImage, agentSignatureImage, idCardPhoto, idCardAnnex] = await Promise.all([
    signMediaIfStoragePath(caseData.signatureImage, expiresSec),
    signMediaIfStoragePath(caseData.agentSignatureImage, expiresSec),
    signMediaIfStoragePath(caseData.idCardPhoto, expiresSec),
    signMediaIfStoragePath(caseData.idCardAnnex, expiresSec),
  ]);
  out.signatureImage = signatureImage;
  out.agentSignatureImage = agentSignatureImage;
  out.idCardPhoto = idCardPhoto;
  out.idCardAnnex = idCardAnnex;
  out.signatureImageStoragePath = storagePathOf(caseData.signatureImage);
  out.agentSignatureImageStoragePath = storagePathOf(caseData.agentSignatureImage);
  out.idCardPhotoStoragePath = storagePathOf(caseData.idCardPhoto);
  out.idCardAnnexStoragePath = storagePathOf(caseData.idCardAnnex);

  if (Array.isArray(caseData.attachments)) {
    out.attachmentStoragePaths = caseData.attachments.map((item) =>
      storagePathOf(typeof item === 'string' ? item : item?.path || item?.url)
    );
    out.attachments = await Promise.all(
      caseData.attachments.map(async (item) => {
        if (typeof item === 'string') return signMediaIfStoragePath(item, expiresSec);
        if (item && typeof item === 'object') {
          const p = item.path || item.url;
          if (typeof p === 'string') {
            const signed = await signMediaIfStoragePath(p, expiresSec);
            return signed;
          }
        }
        return item;
      })
    );
  }

  if (Array.isArray(caseData.attachmentMeta)) {
    out.attachmentMeta = await Promise.all(
      caseData.attachmentMeta.map(async (m) => {
        if (!m || typeof m !== 'object') return m;
        const p = m.path;
        if (typeof p !== 'string') return m;
        const signed = await signMediaIfStoragePath(p, expiresSec);
        return { ...m, path: signed, storagePath: storagePathOf(p) };
      })
    );
  }

  if (
    caseData.personalDetails &&
    typeof caseData.personalDetails === 'object' &&
    !Array.isArray(caseData.personalDetails) &&
    Array.isArray(caseData.personalDetails.addedMembers)
  ) {
    out.personalDetails = {
      ...caseData.personalDetails,
      addedMembers: await Promise.all(
        caseData.personalDetails.addedMembers.map(async (member) => {
          if (!member || typeof member !== 'object' || !Array.isArray(member.images)) return member;
          const imageUrls = await Promise.all(
            member.images.map((item) =>
              signMediaIfStoragePath(typeof item === 'string' ? item : item?.path, expiresSec)
            )
          );
          return { ...member, imageUrls };
        })
      ),
    };
  }

  if (caseData.approvedBenefits && typeof caseData.approvedBenefits === 'object') {
    const benefits = caseData.approvedBenefits;
    const amountImageUrl = benefits.amountImagePath
      ? await signMediaIfStoragePath(benefits.amountImagePath, expiresSec)
      : null;
    out.approvedBenefits = {
      ...benefits,
      amountImageUrl: amountImageUrl || null,
    };
  }

  /* פרטי HRA – נתיבי storage נשארים; imageUrl/fileUrl לחתימה זמנית לתצוגה */
  if (caseData.hraDetails && typeof caseData.hraDetails === 'object') {
    const h = caseData.hraDetails;
    const extraFiles = Array.isArray(h.extraFiles) ? h.extraFiles : [];
    const [imageUrl, fileUrl, ...extraUrls] = await Promise.all([
      h.imagePath ? signMediaIfStoragePath(h.imagePath, expiresSec) : Promise.resolve(null),
      h.filePath ? signMediaIfStoragePath(h.filePath, expiresSec) : Promise.resolve(null),
      ...extraFiles.map((file) => (file?.path ? signMediaIfStoragePath(file.path, expiresSec) : Promise.resolve(null))),
    ]);
    out.hraDetails = {
      ...h,
      imageUrl: imageUrl || null,
      fileUrl: fileUrl || null,
      extraFiles: extraFiles.map((file, index) => ({
        ...file,
        url: extraUrls[index] || null,
      })),
    };
  }

  return out;
}
