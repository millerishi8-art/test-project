import { useState, useEffect, useRef, useMemo } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import axios from 'axios';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { caseFormTranslations } from '../translations/caseForm';
import { buildGoogleCalendarUrl, openGoogleCalendarInNewTab } from '../utils/googleCalendar';
import { buildCountrySelectOptions } from '../utils/countryOptions';
import {
  benefitTypeToProfileType,
  generateRandomRentAmount,
} from '../utils/rentDeclaration';
import { compressImageFile, approxDataUrlBytes } from '../utils/imageCompression';
import './CaseForm.css';

/** מגבלת גודל בטוחה לכלל גוף הבקשה (מתחת למגבלת Vercel ~4.5MB ולשרת 10MB). */
const MAX_TOTAL_UPLOAD_BYTES = 4_000_000;

const SIGNATURE_PAD_WIDTH = 400;
const SIGNATURE_PAD_HEIGHT = 160;

const UPLOAD_CATEGORY_TO_FIELD_KEY = {
  birth: 'doc_birth',
  ssn: 'doc_ssn',
  passport: 'doc_passport',
  marriage_certificate_us: 'doc_marriage',
  payment: 'doc_payment',
};

const CHILD_PATCH_TO_ERROR_KEY = {
  passportImage: 'passport',
  ssnImage: 'ssn',
  age: 'age',
  dob: 'dob',
  schoolClass: 'class',
  medicalFormsImage: 'medicalForms',
};

function newSpouseDocumentsEntry() {
  return {
    passportImage: '',
    ssnImage: '',
    healthStatus: '',
  };
}

function newFamilyChildEntry() {
  return {
    id: `ch_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    age: '',
    dob: '',
    schoolClass: '',
    medicalIssues: '',
    passportImage: '',
    ssnImage: '',
    medicalFormsImage: '',
  };
}

function getFormDataForBenefitType() {
  return {
    address: '',
    adultsOnlyAddress: '',
    familyBackground: '',
    personalDetails: '',
    signature: false,
    signatoryName: '',
    signatureImage: '',
    caseOwnerName: '',
    fullName: '',
    dob: '',
    birthPlace: 'Israel',
    fatherName: '',
    motherName: '',
    maritalStatus: 'Single',
    dependentsCount: 0,
    additionalCitizenship: 'No',
    additionalCitizenshipCountry: '',
    previousCase: false,
    activeCase: false,
    caseEmail: '',
    casePassword: '',
    dec1: false,
    dec2: false,
    dec3: false,
    dec4: false,
  };
}

/** טופס מורחב (זכאות פוד סטאמפס) לכל סוגי ההטבות: משפחה, בגיר, צעיר */
const EXPANDED_CASE_FORM_TYPES = ['family', 'individual', 'minor'];

/** Minimum opening fee in USD (shown with live ILS equivalent). */
const MIN_CASE_OPENING_USD = 60;
const FRANKFURTER_USD_ILS =
  'https://api.frankfurter.app/latest?from=USD&to=ILS';
const XE_CONVERTER_60_USD =
  'https://www.xe.com/currencyconverter/convert/?Amount=60&From=USD&To=ILS';
const PAYMENT_APPS_PHONE_E164 = '+972586770670';
const CASE_FORM_DRAFT_VERSION = 1;

function buildDraftStorageKey(caseType, userId) {
  const safeType = String(caseType || 'unknown').trim().toLowerCase();
  const safeUser = String(userId || 'guest').trim().toLowerCase();
  return `case-form-draft:v${CASE_FORM_DRAFT_VERSION}:${safeUser}:${safeType}`;
}

function safeReadDraft(key) {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function safeWriteDraft(key, value) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // נפילה שקטה (למשל quota ב-Safari private mode)
  }
}

function safeRemoveDraft(key) {
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {}
}

const CaseForm = () => {
  const { type } = useParams();
  const [searchParams] = useSearchParams();
  const editCaseId = String(searchParams.get('edit') || '').trim();
  const isEditingCase = Boolean(editCaseId);
  const useExpandedFoodStampsForm = EXPANDED_CASE_FORM_TYPES.includes(type);
  const isFamilyCase = type === 'family';
  const navigate = useNavigate();
  const { token, user, refreshUser } = useAuth();
  const { language, toggleLanguage } = useLanguage();
  const t = caseFormTranslations[language];
  const deferredPaymentOk = !!user?.deferredPaymentApproved;
  const deferredPaymentPending =
    !!user?.deferredPaymentRequestPending && !deferredPaymentOk;
  const deferredAwaitingClientDate =
    !!user?.deferredPaymentAwaitingClientDate && !deferredPaymentOk;
  const deferredProposalPending =
    !!user?.deferredPaymentProposalPending && !deferredPaymentOk;

  const deferClientMinYmd = useMemo(() => {
    const t = new Date();
    const y = t.getFullYear();
    const m = String(t.getMonth() + 1).padStart(2, '0');
    const da = String(t.getDate()).padStart(2, '0');
    return `${y}-${m}-${da}`;
  }, []);

  /** מקסימום ל-date picker: יום לפני הפסקה הבלעדית, או ללא מקסימום */
  const deferClientMaxYmd = useMemo(() => {
    const exclusive = user?.deferredPaymentDeadlineMustBeBeforeYmd;
    if (!exclusive || typeof exclusive !== 'string') return '';
    const d = new Date(`${exclusive.trim()}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return '';
    d.setUTCDate(d.getUTCDate() - 1);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }, [user?.deferredPaymentDeadlineMustBeBeforeYmd]);

  const deferExclusiveBeforeFormatted = useMemo(() => {
    const iso = user?.deferredPaymentDeadlineMustBeBeforeYmd;
    if (!iso || typeof iso !== 'string') return '';
    const str = iso.trim();
    const d = /^\d{4}-\d{2}-\d{2}$/.test(str) ? new Date(`${str}T12:00:00`) : new Date(str);
    if (Number.isNaN(d.getTime())) return str;
    return d.toLocaleDateString(language === 'he' ? 'he-IL' : 'en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }, [user?.deferredPaymentDeadlineMustBeBeforeYmd, language]);

  const deferredDeadlineFormatted = useMemo(() => {
    const iso = user?.deferredPaymentDeadline;
    if (!iso || !user?.deferredPaymentApproved) return '';
    const str = String(iso);
    const d = /^\d{4}-\d{2}-\d{2}$/.test(str) ? new Date(`${str}T12:00:00`) : new Date(iso);
    if (Number.isNaN(d.getTime())) return str;
    return d.toLocaleDateString(language === 'he' ? 'he-IL' : 'en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }, [user?.deferredPaymentDeadline, user?.deferredPaymentApproved, language]);
  const canvasRef = useRef(null);
  const countryOptions = useMemo(() => buildCountrySelectOptions(language), [language]);

  const [formData, setFormData] = useState(() => getFormDataForBenefitType());
  /** @type {{ id: string, data: string, category?: string, path?: string, uploading?: boolean, error?: string }[]} */
  const [attachments, setAttachments] = useState([]);
  const [isDrawing, setIsDrawing] = useState(false);
  const [error, setError] = useState('');
  /** @type {Record<string, string>} */
  const [fieldErrors, setFieldErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [loadingBenefit, setLoadingBenefit] = useState(true);
  const [benefit, setBenefit] = useState(null);
  const [renewalAddedToCalendar, setRenewalAddedToCalendar] = useState(false);
  const [familyChildren, setFamilyChildren] = useState([]);
  /** @type {{ passportImage: string, ssnImage: string, healthStatus: string } | null} */
  const [spouseBlock, setSpouseBlock] = useState(null);
  const [deferPaymentNotice, setDeferPaymentNotice] = useState('');
  const [deferProposedYmd, setDeferProposedYmd] = useState('');
  const [deferDeadlineSubmitting, setDeferDeadlineSubmitting] = useState(false);
  const [usdIlsRate, setUsdIlsRate] = useState(null);
  const [usdIlsRateLoading, setUsdIlsRateLoading] = useState(true);
  const [usdIlsRateFailed, setUsdIlsRateFailed] = useState(false);
  const [wantsRentAssistance, setWantsRentAssistance] = useState(true);
  const [monthlyRentAmount, setMonthlyRentAmount] = useState('');
  const [existingDocCategories, setExistingDocCategories] = useState(() => new Set());
  const [keepExistingSignature, setKeepExistingSignature] = useState(false);
  const [keepSpouseDocs, setKeepSpouseDocs] = useState(false);
  const [keepChildDocIds, setKeepChildDocIds] = useState(() => new Set());
  const [editCaseLoading, setEditCaseLoading] = useState(isEditingCase);
  const [pendingUploads, setPendingUploads] = useState(0);
  const [draftNotice, setDraftNotice] = useState('');
  const [adultsAddressOpen, setAdultsAddressOpen] = useState(false);
  const hydratedDraftKeyRef = useRef('');
  const draftSaveReadyRef = useRef(false);
  const draftStorageKey = useMemo(() => buildDraftStorageKey(type, user?.id), [type, user?.id]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') refreshUser?.();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [refreshUser]);

  useEffect(() => {
    setFormData(getFormDataForBenefitType());
    setAttachments([]);
    setFamilyChildren([]);
    setSpouseBlock(null);
    setRenewalAddedToCalendar(false);
    setError('');
    setFieldErrors({});
    setDeferPaymentNotice('');
    setDeferProposedYmd('');
    setWantsRentAssistance(true);
    const profileType = benefitTypeToProfileType(type);
    setMonthlyRentAmount(String(generateRandomRentAmount(profileType)));
    setDraftNotice('');
    setAdultsAddressOpen(false);
    draftSaveReadyRef.current = false;
  }, [type]);

  useEffect(() => {
    if (isEditingCase) return;
    if (!useExpandedFoodStampsForm) return;
    if (!draftStorageKey) return;
    if (hydratedDraftKeyRef.current === draftStorageKey) return;
    hydratedDraftKeyRef.current = draftStorageKey;

    const draft = safeReadDraft(draftStorageKey);
    if (!draft || typeof draft !== 'object') {
      draftSaveReadyRef.current = true;
      return;
    }

    const shouldRestore = window.confirm(t.draftRestorePrompt);
    if (!shouldRestore) {
      safeRemoveDraft(draftStorageKey);
      setDraftNotice(t.draftDiscardedNotice);
      draftSaveReadyRef.current = true;
      return;
    }

    if (draft.formData && typeof draft.formData === 'object') {
      setFormData((prev) => ({
        ...prev,
        ...draft.formData,
        // קבצי חתימה לא נשמרים בטיוטה כדי לא לנפח זיכרון.
        signatureImage: '',
      }));
      if (String(draft.formData.adultsOnlyAddress || '').trim()) setAdultsAddressOpen(true);
    }
    if (Array.isArray(draft.familyChildren)) {
      setFamilyChildren(
        draft.familyChildren.map((c) => ({
          ...newFamilyChildEntry(),
          ...c,
          id: c?.id || `ch_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
          passportImage: '',
          ssnImage: '',
          medicalFormsImage: '',
        }))
      );
    }
    if (draft.spouseBlock && typeof draft.spouseBlock === 'object') {
      setSpouseBlock({
        ...newSpouseDocumentsEntry(),
        ...draft.spouseBlock,
        passportImage: '',
        ssnImage: '',
      });
    }
    if (typeof draft.renewalAddedToCalendar === 'boolean') {
      setRenewalAddedToCalendar(draft.renewalAddedToCalendar);
    }
    if (typeof draft.wantsRentAssistance === 'boolean') {
      setWantsRentAssistance(draft.wantsRentAssistance);
    }
    if (draft.monthlyRentAmount != null) {
      setMonthlyRentAmount(String(draft.monthlyRentAmount));
    }
    setDraftNotice(t.draftRestoredNotice);
    draftSaveReadyRef.current = true;
  }, [draftStorageKey, t, useExpandedFoodStampsForm]);

  useEffect(() => {
    if (!isEditingCase || !editCaseId || !token) {
      setEditCaseLoading(false);
      return;
    }
    let cancelled = false;
    const loadCaseForEdit = async () => {
      setEditCaseLoading(true);
      setError('');
      try {
        const res = await axios.get(`/cases/${editCaseId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (cancelled) return;
        const caseData = res.data?.case;
        if (!caseData) {
          setError(t.editLoadError);
          return;
        }
        if (!res.data?.canEdit) {
          setError(t.editLocked);
          return;
        }
        if (String(caseData.benefitType || '').toLowerCase() !== String(type || '').toLowerCase()) {
          setError(t.editLoadError);
          return;
        }
        const pd =
          caseData.personalDetails && typeof caseData.personalDetails === 'object'
            ? caseData.personalDetails
            : {};
        const dec = pd.declarationsAccepted && typeof pd.declarationsAccepted === 'object'
          ? pd.declarationsAccepted
          : {};
        const rent = pd.rentDeclaration && typeof pd.rentDeclaration === 'object' ? pd.rentDeclaration : {};
        setFormData((prev) => ({
          ...prev,
          address: caseData.address || pd.address || '',
          adultsOnlyAddress: pd.adultsOnlyAddress || '',
          familyBackground: caseData.familyBackground || '',
          caseOwnerName: pd.caseOwnerName || '',
          fullName: pd.fullName || '',
          dob: pd.dob || '',
          birthPlace: pd.birthPlace || 'Israel',
          fatherName: pd.fatherName || '',
          motherName: pd.motherName || '',
          maritalStatus: pd.maritalStatus || 'Single',
          dependentsCount: pd.dependentsCount != null ? pd.dependentsCount : 0,
          additionalCitizenship: pd.additionalCitizenship || 'No',
          additionalCitizenshipCountry: pd.additionalCitizenshipCountry || '',
          previousCase: Boolean(pd.previousCase),
          activeCase: Boolean(pd.activeCase),
          caseEmail: pd.caseEmail || '',
          casePassword: pd.casePassword || '',
          dec1: Boolean(dec.dec1),
          dec2: Boolean(dec.dec2),
          dec3: Boolean(dec.dec3),
          dec4: Boolean(dec.dec4),
          signature: Boolean(caseData.signature),
          signatoryName: caseData.signatoryName || '',
          signatureImage: '',
        }));
        setAdultsAddressOpen(Boolean(String(pd.adultsOnlyAddress || '').trim()));
        if (rent.optedOut === true || rent.wantsRentAssistance === false) {
          setWantsRentAssistance(false);
          setMonthlyRentAmount('');
        } else {
          setWantsRentAssistance(true);
          setMonthlyRentAmount(
            rent.monthlyRentAmount != null ? String(rent.monthlyRentAmount) : ''
          );
        }
        const meta = Array.isArray(caseData.attachmentMeta) ? caseData.attachmentMeta : [];
        const cats = new Set(meta.filter((m) => m?.path).map((m) => String(m.category || 'general')));
        setExistingDocCategories(cats);
        setKeepExistingSignature(Boolean(caseData.signatureImage || caseData.signatoryName));
        setRenewalAddedToCalendar(true);
        if (pd.spouse) {
          setSpouseBlock({
            ...newSpouseDocumentsEntry(),
            healthStatus: pd.spouse.healthStatus || '',
          });
          setKeepSpouseDocs(true);
        }
        if (Array.isArray(pd.familyChildren) && pd.familyChildren.length) {
          const childIds = new Set();
          setFamilyChildren(
            pd.familyChildren.map((c) => {
              const id = c?.id || `ch_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
              childIds.add(String(id));
              return {
                ...newFamilyChildEntry(),
                id,
                age: c?.age != null ? String(c.age) : '',
                dob: c?.dob || '',
                schoolClass: c?.schoolClass || '',
                medicalIssues: c?.medicalIssues || '',
              };
            })
          );
          setKeepChildDocIds(childIds);
        }
        setDraftNotice(t.keepExistingDocsHint);
        draftSaveReadyRef.current = false;
      } catch (err) {
        if (!cancelled) {
          setError(err.response?.data?.error || t.editLoadError);
        }
      } finally {
        if (!cancelled) setEditCaseLoading(false);
      }
    };
    loadCaseForEdit();
    return () => {
      cancelled = true;
    };
  }, [isEditingCase, editCaseId, token, type, t]);

  useEffect(() => {
    if (isEditingCase) return;
    if (!useExpandedFoodStampsForm) return;
    if (!draftStorageKey) return;
    if (!draftSaveReadyRef.current) return;

    const payload = {
      v: CASE_FORM_DRAFT_VERSION,
      savedAt: new Date().toISOString(),
      formData: {
        ...formData,
        signatureImage: '',
      },
      familyChildren: familyChildren.map(({ id, age, dob, schoolClass, medicalIssues }) => ({
        id,
        age,
        dob,
        schoolClass,
        medicalIssues,
      })),
      spouseBlock: spouseBlock
        ? {
            healthStatus: spouseBlock.healthStatus || '',
          }
        : null,
      wantsRentAssistance,
      monthlyRentAmount,
      renewalAddedToCalendar,
    };

    const tm = window.setTimeout(() => {
      safeWriteDraft(draftStorageKey, payload);
    }, 300);
    return () => window.clearTimeout(tm);
  }, [
    draftStorageKey,
    formData,
    familyChildren,
    spouseBlock,
    wantsRentAssistance,
    monthlyRentAmount,
    renewalAddedToCalendar,
    useExpandedFoodStampsForm,
  ]);

  const hasDraftableProgress = useMemo(() => {
    const baseTextProgress = [
      formData.caseOwnerName,
      formData.fullName,
      formData.dob,
      formData.address,
      formData.adultsOnlyAddress,
      formData.fatherName,
      formData.motherName,
      formData.additionalCitizenshipCountry,
      formData.caseEmail,
      formData.casePassword,
      formData.signatoryName,
      monthlyRentAmount,
    ].some((v) => String(v || '').trim() !== '');
    return (
      baseTextProgress ||
      formData.signature ||
      formData.dec1 ||
      formData.dec2 ||
      formData.dec3 ||
      formData.dec4 ||
      attachments.length > 0 ||
      familyChildren.length > 0 ||
      !!spouseBlock ||
      renewalAddedToCalendar
    );
  }, [attachments.length, familyChildren.length, formData, monthlyRentAmount, renewalAddedToCalendar, spouseBlock]);

  useEffect(() => {
    if (!hasDraftableProgress) return undefined;
    const handler = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasDraftableProgress]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setUsdIlsRateLoading(true);
      setUsdIlsRateFailed(false);
      try {
        const res = await fetch(FRANKFURTER_USD_ILS);
        if (!res.ok) throw new Error('bad status');
        const data = await res.json();
        const r = data?.rates?.ILS;
        if (typeof r !== 'number' || Number.isNaN(r)) throw new Error('bad rate');
        if (!cancelled) {
          setUsdIlsRate(r);
          setUsdIlsRateFailed(false);
        }
      } catch {
        if (!cancelled) {
          setUsdIlsRate(null);
          setUsdIlsRateFailed(true);
        }
      } finally {
        if (!cancelled) setUsdIlsRateLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const clearFieldErrorKey = (key) => {
    if (!key) return;
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };
  const attachmentReady = (a) =>
    !!a && !a.uploading && !a.error && typeof a.category === 'string' && !!(a.path || a.data);

  const minOpeningFeeNis =
    usdIlsRate != null ? Math.round(MIN_CASE_OPENING_USD * usdIlsRate * 100) / 100 : null;

  const formatIls = (amount) =>
    new Intl.NumberFormat(language === 'he' ? 'he-IL' : 'en-US', {
      style: 'currency',
      currency: 'ILS',
      maximumFractionDigits: 2,
    }).format(amount);

  const submitDeferredProposedDeadline = async () => {
    if (!token) {
      setError(t.errorLoginRequired);
      return;
    }
    if (!deferProposedYmd?.trim()) {
      setDeferPaymentNotice(t.deferClientDeadlineRequired);
      return;
    }
    setDeferDeadlineSubmitting(true);
    setDeferPaymentNotice('');
    setError('');
    try {
      await axios.post(
        '/cases/defer-payment-proposed-deadline',
        { deadline: deferProposedYmd.trim() },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      await refreshUser?.();
      setDeferPaymentNotice('');
    } catch (err) {
      const msg = err.response?.data?.error;
      const code = err.response?.data?.code;
      if (code === 'DEFERRED_DEADLINE_INVALID') {
        setDeferPaymentNotice(t.errorDeferredDeadlineInvalid);
      } else {
        setDeferPaymentNotice(typeof msg === 'string' ? msg : t.deferPaymentRequestError);
      }
    } finally {
      setDeferDeadlineSubmitting(false);
    }
  };

  useEffect(() => {
    fetchBenefit();
  }, [type]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    canvas.width = SIGNATURE_PAD_WIDTH * dpr;
    canvas.height = SIGNATURE_PAD_HEIGHT * dpr;
    canvas.style.width = `${SIGNATURE_PAD_WIDTH}px`;
    canvas.style.height = `${SIGNATURE_PAD_HEIGHT}px`;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, SIGNATURE_PAD_WIDTH, SIGNATURE_PAD_HEIGHT);
    ctx.strokeStyle = '#1a1a1a';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
  }, [type, useExpandedFoodStampsForm]);

  const getPoint = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: ((clientX - rect.left) / rect.width) * SIGNATURE_PAD_WIDTH,
      y: ((clientY - rect.top) / rect.height) * SIGNATURE_PAD_HEIGHT,
    };
  };

  const startDrawing = (e) => {
    e.preventDefault();
    const p = getPoint(e);
    if (!p) return;
    const ctx = canvasRef.current.getContext('2d');
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    setIsDrawing(true);
  };

  const draw = (e) => {
    e.preventDefault();
    if (!isDrawing) return;
    const p = getPoint(e);
    if (!p) return;
    const ctx = canvasRef.current.getContext('2d');
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  };

  const stopDrawing = (e) => {
    e.preventDefault();
    if (isDrawing) {
      setIsDrawing(false);
      const canvas = canvasRef.current;
      if (canvas) {
        try {
          const dataUrl = canvas.toDataURL('image/png', 0.85);
          setFormData((prev) => ({ ...prev, signatureImage: dataUrl }));
          clearFieldErrorKey('signaturePad');
        } catch (_) {}
      }
    }
  };

  const clearSignature = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, SIGNATURE_PAD_WIDTH, SIGNATURE_PAD_HEIGHT);
    setFormData((prev) => ({ ...prev, signatureImage: '' }));
    clearFieldErrorKey('signaturePad');
    setError('');
  };

  const fetchBenefit = async () => {
    try {
      const response = await axios.get('/benefits');
      setBenefit(response.data[type]);
    } catch (err) {
      console.error('Failed to fetch benefit:', err);
    } finally {
      setLoadingBenefit(false);
    }
  };

  const handleRentOptOut = () => {
    setWantsRentAssistance(false);
    setMonthlyRentAmount('');
    clearFieldErrorKey('monthlyRent');
    setError('');
  };

  const handleRentOptIn = () => {
    const profileType = benefitTypeToProfileType(type);
    setWantsRentAssistance(true);
    setMonthlyRentAmount(String(generateRandomRentAmount(profileType)));
    clearFieldErrorKey('monthlyRent');
    setError('');
  };

  const handleMonthlyRentChange = (e) => {
    setMonthlyRentAmount(e.target.value);
    clearFieldErrorKey('monthlyRent');
    setError('');
  };

  const handleChange = (e) => {
    const { name, value, type: inputType, checked } = e.target;
    setFormData((prev) => {
      const next = { ...prev, [name]: inputType === 'checkbox' ? checked : value };
      if (name === 'additionalCitizenship' && value === 'No') {
        next.additionalCitizenshipCountry = '';
      }
      return next;
    });
    if (name) clearFieldErrorKey(name);
    setError('');
  };

  // דוחס תמונות (כולל HEIC מאייפון) ל-JPEG מוקטן לפני העלאה; PDF נשלח כמו שהוא.
  const readFileAsDataUrl = (file) => compressImageFile(file);

  const uploadSingleFileToServer = async (file, category) => {
    if (!token) throw new Error(t.errorLoginRequired);
    const data = await readFileAsDataUrl(file);
    const response = await axios.post(
      '/cases/upload-attachment',
      {
        data,
        category,
        fileName: file?.name || 'file',
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );
    return {
      data,
      path: response?.data?.path || '',
    };
  };

  const updateFamilyChild = (childId, patch) => {
    setFamilyChildren((prev) => prev.map((c) => (c.id === childId ? { ...c, ...patch } : c)));
    setError('');
    Object.keys(patch).forEach((k) => {
      const suf = CHILD_PATCH_TO_ERROR_KEY[k];
      if (suf) clearFieldErrorKey(`child_${childId}_${suf}`);
    });
  };

  const handleChildFile = (childId, field) => async (e) => {
    const file = (e.target.files || [])[0];
    if (!file) return;
    if (!file.type.startsWith('image/') && file.type !== 'application/pdf') {
      e.target.value = '';
      return;
    }
    setPendingUploads((n) => n + 1);
    try {
      const category = `child_${childId}_${field}`;
      const { path } = await uploadSingleFileToServer(file, category);
      updateFamilyChild(childId, { [field]: path });
      clearFieldErrorKey(`child_${childId}_${CHILD_PATCH_TO_ERROR_KEY[field] || ''}`);
    } catch {
      setError(t.errorFileUploadFailed);
    } finally {
      setPendingUploads((n) => Math.max(0, n - 1));
    }
    e.target.value = '';
  };

  const addFamilyChild = () => {
    setFamilyChildren((prev) => [...prev, newFamilyChildEntry()]);
    setError('');
  };

  const removeFamilyChild = (childId) => {
    setFamilyChildren((prev) => prev.filter((c) => c.id !== childId));
    setError('');
  };

  const addSpouseDocuments = () => {
    setSpouseBlock(newSpouseDocumentsEntry());
    setError('');
  };

  const removeSpouseDocuments = () => {
    setSpouseBlock(null);
    setError('');
  };

  const handleSpouseFile = (field) => async (e) => {
    const file = (e.target.files || [])[0];
    if (!file) return;
    if (!file.type.startsWith('image/') && file.type !== 'application/pdf') {
      e.target.value = '';
      return;
    }
    setPendingUploads((n) => n + 1);
    try {
      const category = `spouse_${field}`;
      const { path } = await uploadSingleFileToServer(file, category);
      setSpouseBlock((prev) => (prev ? { ...prev, [field]: path } : prev));
      clearFieldErrorKey(field === 'passportImage' ? 'spouse_passport' : 'spouse_ssn');
    } catch {
      setError(t.errorFileUploadFailed);
    } finally {
      setPendingUploads((n) => Math.max(0, n - 1));
    }
    e.target.value = '';
    setError('');
  };

  const updateSpouseBlock = (patch) => {
    setSpouseBlock((prev) => (prev ? { ...prev, ...patch } : prev));
    if (Object.prototype.hasOwnProperty.call(patch, 'healthStatus')) clearFieldErrorKey('spouse_health');
    setError('');
  };

  const handleCategoryFiles = (category) => async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const okFiles = files.filter((f) => f.type.startsWith('image/') || f.type === 'application/pdf');
    const tempItems = okFiles.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      data: '',
      category,
      path: '',
      uploading: true,
      error: '',
      fileName: file.name,
    }));
    setAttachments((prev) => [...prev, ...tempItems]);
    setPendingUploads((n) => n + tempItems.length);
    await Promise.all(
      tempItems.map(async (item, idx) => {
        const file = okFiles[idx];
        try {
          const { data, path } = await uploadSingleFileToServer(file, category);
          setAttachments((prev) =>
            prev.map((a) =>
              a.id === item.id ? { ...a, data, path, uploading: false, error: '' } : a
            )
          );
        } catch {
          setAttachments((prev) =>
            prev.map((a) =>
              a.id === item.id ? { ...a, uploading: false, error: t.errorFileUploadFailed } : a
            )
          );
          setError(t.errorFileUploadFailed);
        } finally {
          setPendingUploads((n) => Math.max(0, n - 1));
        }
      })
    );
    const fk = UPLOAD_CATEGORY_TO_FIELD_KEY[category];
    if (fk) clearFieldErrorKey(fk);
    e.target.value = '';
  };

  const removeAttachment = (id) => {
    setAttachments((prev) => {
      const next = prev.filter((a) => a.id !== id);
      setTimeout(() => {
        setFieldErrors((fe) => {
          const n = { ...fe };
          if (!next.some((a) => a.category === 'birth')) delete n.doc_birth;
          if (!next.some((a) => a.category === 'ssn')) delete n.doc_ssn;
          if (!next.some((a) => a.category === 'passport')) delete n.doc_passport;
          if (!next.some((a) => a.category === 'marriage_certificate_us')) delete n.doc_marriage;
          if (!next.some((a) => a.category === 'payment')) delete n.doc_payment;
          return n;
        });
      }, 0);
      return next;
    });
  };

  const getRenewalDate = () => {
    const d = new Date();
    d.setMonth(d.getMonth() + 6);
    return d;
  };

  const getCalendarUrl = () => {
    const renewalDate = getRenewalDate();
    const endDate = new Date(renewalDate.getTime() + 60 * 60 * 1000);
    const title = language === 'he' ? 'חידוש קייס - תזכורת' : 'Case renewal - reminder';
    return buildGoogleCalendarUrl({
      title,
      startDate: renewalDate,
      endDate,
      details: t.renewalAlertBody || '',
      location: language === 'he' ? 'מערכת סוכן ביטוח' : 'Insurance Agent System',
    });
  };

  const handleAddToCalendar = () => {
    openGoogleCalendarInNewTab(getCalendarUrl());
    setRenewalAddedToCalendar(true);
    clearFieldErrorKey('renewalCalendar');
  };

  const doActualSubmit = async () => {
    setError('');
    setFieldErrors({});
    setLoading(true);
    try {
      const childAttachments =
        isFamilyCase && familyChildren.length
          ? familyChildren.flatMap((c) => {
              const rows = [];
              if (c.passportImage) rows.push({ data: c.passportImage, category: `child_${c.id}_passport` });
              if (c.ssnImage) rows.push({ data: c.ssnImage, category: `child_${c.id}_ssn` });
              if ((c.medicalIssues || '').trim() && c.medicalFormsImage) {
                rows.push({ data: c.medicalFormsImage, category: `child_${c.id}_medical` });
              }
              return rows;
            })
          : [];

      const familyChildrenDetails =
        isFamilyCase && familyChildren.length
          ? familyChildren.map(({ id, age, dob, schoolClass, medicalIssues }) => ({
              id,
              age,
              dob,
              schoolClass,
              medicalIssues,
            }))
          : undefined;

      const spouseAttachments =
        isFamilyCase && spouseBlock
          ? [
              ...(spouseBlock.passportImage
                ? [{ data: spouseBlock.passportImage, category: 'spouse_passport' }]
                : []),
              ...(spouseBlock.ssnImage ? [{ data: spouseBlock.ssnImage, category: 'spouse_ssn' }] : []),
            ]
          : [];

      const allAttachments = [
        ...attachments
          .filter((a) => !a.error && (a.path || a.data))
          .map((a) => ({ data: a.path || a.data, category: a.category })),
        ...spouseAttachments,
        ...childAttachments,
      ];

      // מונע שליחת גוף בקשה גדול מדי שהפלטפורמה (Vercel) דוחה לפני שהקייס נשמר.
      const totalBytes =
        allAttachments.reduce(
          (sum, a) =>
            sum +
            (typeof a.data === 'string' && a.data.startsWith('data:')
              ? approxDataUrlBytes(a.data)
              : 0),
          0
        ) + approxDataUrlBytes(formData.signatureImage || '');
      if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
        setError(t.errorImagesTooLarge);
        setLoading(false);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }

      const payload = {
        benefitType: type,
        ...formData,
        signatoryName: (formData.signatoryName || '').trim() || undefined,
        signatureImage: formData.signatureImage || undefined,
        familyChildrenDetails,
        spouseIncluded: Boolean(isFamilyCase && spouseBlock),
        spouseHealthStatus:
          isFamilyCase && spouseBlock ? (spouseBlock.healthStatus || '').trim() : undefined,
        wantsRentAssistance,
        monthlyRentAmount: wantsRentAssistance
          ? String(monthlyRentAmount).trim()
          : '',
        rentDeclarationOptedOut: !wantsRentAssistance,
        attachments: allAttachments,
        documentType: 'passport',
      };
      if (isEditingCase) {
        await axios.put(`/cases/${editCaseId}`, payload, {
          headers: { Authorization: `Bearer ${token}` },
        });
        navigate('/case-status', { state: { editedCase: true } });
      } else {
        await axios.post('/cases', payload, {
          headers: { Authorization: `Bearer ${token}` },
        });
        safeRemoveDraft(draftStorageKey);
        navigate('/confirmation', { state: { benefitType: type } });
      }
    } catch (err) {
      const status = err.response?.status;
      const data = err.response?.data;
      const msg = data?.error;
      const errCode = data?.code;
      if (status === 401) {
        setError(t.errorSessionExpired);
      } else if (status === 403) {
        setError(msg || t.errorNoPermission);
      } else if (status === 413) {
        setError(t.errorImagesTooLarge);
      } else if (!err.response) {
        setError(t.errorServerDown);
      } else if (errCode === 'CITIZENSHIP_COUNTRY_REQUIRED') {
        setError(t.errorCitizenshipCountryRequired);
      } else if (errCode === 'PAYMENT_PROOF_REQUIRED') {
        setError(typeof msg === 'string' ? msg : t.errorPaymentProofRequired);
      } else if (status >= 500 || msg) {
        setError(msg || t.errorServerError);
      } else {
        setError(msg || t.errorSubmit);
      }
    } finally {
      setLoading(false);
    }
  };

  const buildFieldScrollOrder = () => {
    const childOrder = familyChildren.flatMap((c) => [
      `child_${c.id}_passport`,
      `child_${c.id}_ssn`,
      `child_${c.id}_age`,
      `child_${c.id}_dob`,
      `child_${c.id}_class`,
      `child_${c.id}_medicalForms`,
    ]);
    return [
      'caseOwnerName',
      'fullName',
      'dob',
      'birthPlace',
      'address',
      'adultsOnlyAddress',
      'fatherName',
      'motherName',
      'maritalStatus',
      'dependentsCount',
      'additionalCitizenship',
      'additionalCitizenshipCountry',
      'monthlyRent',
      'caseEmail',
      'casePassword',
      'doc_birth',
      'doc_ssn',
      'doc_passport',
      ...(isFamilyCase ? ['doc_marriage'] : []),
      ...(deferredPaymentOk ? [] : ['doc_payment']),
      ...(isFamilyCase && spouseBlock ? ['spouse_passport', 'spouse_ssn', 'spouse_health'] : []),
      ...childOrder,
      'signaturePad',
      'dec1',
      'dec2',
      'dec3',
      'dec4',
      'finalSignature',
      'renewalCalendar',
    ];
  };

  const collectCaseFormFieldErrors = () => {
    const errs = {};
    const englishOnlyRegex = /^[A-Za-z0-9\s.,#'/-]+$/;

    if (!formData.caseOwnerName?.trim()) errs.caseOwnerName = t.errorFieldRequired;
    if (!formData.fullName?.trim()) errs.fullName = t.errorFieldRequired;
    else if (!englishOnlyRegex.test(formData.fullName)) errs.fullName = t.errorEnglishOnly;

    if (!formData.dob) errs.dob = t.errorFieldRequired;
    if (!formData.birthPlace) errs.birthPlace = t.errorFieldRequired;

    if (!formData.address?.trim()) errs.address = t.errorFieldRequired;
    else if (!englishOnlyRegex.test(formData.address)) errs.address = t.errorEnglishOnly;

    const adultsAddress = String(formData.adultsOnlyAddress || '').trim();
    if (adultsAddress && !englishOnlyRegex.test(adultsAddress)) {
      errs.adultsOnlyAddress = t.errorEnglishOnly;
    }

    if (!formData.fatherName?.trim()) errs.fatherName = t.errorFieldRequired;
    else if (!englishOnlyRegex.test(formData.fatherName)) errs.fatherName = t.errorEnglishOnly;

    if (!formData.motherName?.trim()) errs.motherName = t.errorFieldRequired;
    else if (!englishOnlyRegex.test(formData.motherName)) errs.motherName = t.errorEnglishOnly;

    if (!formData.maritalStatus) errs.maritalStatus = t.errorFieldRequired;
    if (formData.dependentsCount === '' || Number(formData.dependentsCount) < 0) {
      errs.dependentsCount = t.errorFieldRequired;
    }
    if (!formData.additionalCitizenship) errs.additionalCitizenship = t.errorFieldRequired;
    if (formData.additionalCitizenship === 'Yes' && !(formData.additionalCitizenshipCountry || '').trim()) {
      errs.additionalCitizenshipCountry = t.errorCitizenshipCountryRequired;
    }

    if (wantsRentAssistance) {
      const rentRaw = String(monthlyRentAmount ?? '').trim();
      const rentNum = Number(rentRaw);
      if (!rentRaw || Number.isNaN(rentNum) || rentNum <= 0) {
        errs.monthlyRent = t.errorRentRequired;
      }
    }

    if (formData.previousCase || formData.activeCase) {
      const em = (formData.caseEmail || '').trim();
      const pw = (formData.casePassword || '').trim();
      if (!em) errs.caseEmail = t.errorFieldRequired;
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) errs.caseEmail = t.errorCaseEmailInvalid;
      if (!pw) errs.casePassword = t.errorCasePasswordRequired;
    }

    const hasDoc = (category) =>
      attachments.some((a) => attachmentReady(a) && a.category === category) ||
      (isEditingCase && existingDocCategories.has(category));

    if (!hasDoc('ssn')) errs.doc_ssn = t.errorMissingSSN;
    if (!hasDoc('passport')) errs.doc_passport = t.errorMissingPassport;
    if (isFamilyCase && !hasDoc('marriage_certificate_us')) {
      errs.doc_marriage = t.errorMissingAmericanMarriageCertificate;
    }
    if (!deferredPaymentOk && !hasDoc('payment')) {
      errs.doc_payment = t.errorMissingPayment;
    }

    if (isFamilyCase && spouseBlock) {
      if (!spouseBlock.passportImage?.trim() && !(isEditingCase && keepSpouseDocs)) {
        errs.spouse_passport = t.errorUploadRequired;
      }
      if (!spouseBlock.ssnImage?.trim() && !(isEditingCase && keepSpouseDocs)) {
        errs.spouse_ssn = t.errorUploadRequired;
      }
      if (!(spouseBlock.healthStatus || '').trim()) errs.spouse_health = t.errorSpouseHealthRequired;
    }

    if (isFamilyCase && familyChildren.length > 0) {
      for (const c of familyChildren) {
        const ageOk = c.age !== '' && c.age != null && String(c.age).trim() !== '';
        const classOk = (c.schoolClass || '').trim().length > 0;
        const keepChild = isEditingCase && keepChildDocIds.has(String(c.id));
        if (!c.passportImage?.trim() && !keepChild) errs[`child_${c.id}_passport`] = t.errorUploadRequired;
        if (!c.ssnImage?.trim() && !keepChild) errs[`child_${c.id}_ssn`] = t.errorUploadRequired;
        if (!ageOk) errs[`child_${c.id}_age`] = t.errorFieldRequired;
        if (!c.dob) errs[`child_${c.id}_dob`] = t.errorFieldRequired;
        if (!classOk) errs[`child_${c.id}_class`] = t.errorFieldRequired;
        if ((c.medicalIssues || '').trim() && !c.medicalFormsImage?.trim() && !keepChild) {
          errs[`child_${c.id}_medicalForms`] = t.errorChildMedicalDocs;
        }
      }
    }

    if (!(formData.signatureImage || '').trim() && !(isEditingCase && keepExistingSignature)) {
      errs.signaturePad = t.errorDrawSignature;
    }

    if (!formData.dec1) errs.dec1 = t.errorConfirmSignature;
    if (!formData.dec2) errs.dec2 = t.errorConfirmSignature;
    if (!formData.dec3) errs.dec3 = t.errorConfirmSignature;
    if (!formData.dec4) errs.dec4 = t.errorConfirmSignature;
    if (!formData.signature) errs.finalSignature = t.errorConfirmSignature;

    if (!renewalAddedToCalendar) errs.renewalCalendar = t.renewalRequiredFirst;

    return errs;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!useExpandedFoodStampsForm) {
      setFieldErrors({});
      setError(t.errorFillRequired);
      return;
    }

    const errs = collectCaseFormFieldErrors();
    const errKeys = Object.keys(errs);

    if (errKeys.length > 0) {
      setFieldErrors(errs);
      setError(t.errorFormHasFieldErrors);
      const order = buildFieldScrollOrder();
      setTimeout(() => {
        for (const k of order) {
          if (errs[k]) {
            document.getElementById(`case-field-${k}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            break;
          }
        }
      }, 100);
      return;
    }

    setFieldErrors({});

    if (pendingUploads > 0 || attachments.some((a) => a.uploading)) {
      setError(t.errorWaitForUploads);
      return;
    }

    if (attachments.some((a) => a.error)) {
      setError(t.errorFileUploadFailed);
      return;
    }

    if (!token) {
      setError(t.errorLoginRequired);
      return;
    }

    const hasBirthCertUpload = attachments.some((a) => attachmentReady(a) && a.category === 'birth');
    if (!hasBirthCertUpload && !window.confirm(t.birthCertSubmitRecommendation)) {
      return;
    }

    await doActualSubmit();
  };

  const benefitTitle =
    type && t.benefitTitles?.[type] ? t.benefitTitles[type] : benefit?.title;

  const inlineFieldError = (key) =>
    fieldErrors[key] ? (
      <p className="case-form-inline-error" role="alert">
        {fieldErrors[key]}
      </p>
    ) : null;
  const fgClass = (key) => (fieldErrors[key] ? 'form-group field-has-error' : 'form-group');

  if (loadingBenefit || editCaseLoading) {
    return (
      <div className="loading-container">
        <div className="loading-spinner">{t.loading}</div>
      </div>
    );
  }

  return (
    <div className="case-form-container" dir={language === 'he' ? 'rtl' : 'ltr'}>
      <button
        type="button"
        className="case-form-translate-btn"
        onClick={toggleLanguage}
        title={language === 'he' ? 'Translate to English' : 'תרגם לעברית'}
        aria-label={language === 'he' ? 'Translate to English' : 'תרגם לעברית'}
      >
        {t.translateButton}
      </button>

      <div className="case-form-card">
        <h1>
          {isEditingCase ? t.editPageTitle : t.pageTitle} – {benefitTitle}
        </h1>
        <p className="form-subtitle">
          {isEditingCase
            ? t.editPageSubtitle
            : useExpandedFoodStampsForm
              ? t.formSubtitleFoodStamps
              : t.simpleFormSubtitle}
        </p>
        {draftNotice ? (
          <p className="form-subtitle" style={{ marginTop: '-4px', color: '#1b5e20', fontWeight: 600 }}>
            {draftNotice}
          </p>
        ) : null}

        <form onSubmit={handleSubmit}>
          {useExpandedFoodStampsForm ? (
            <>
              <div className="form-section">
                <h2>{t.sectionPersonal}</h2>
                <div className={fgClass('caseOwnerName')} id="case-field-caseOwnerName">
                  <label htmlFor="case-input-caseOwnerName">{t.labelCaseOwnerName}</label>
                  <p className="form-subtitle" style={{ marginTop: 0 }}>{t.hintCaseOwnerName}</p>
                  <input
                    id="case-input-caseOwnerName"
                    type="text"
                    name="caseOwnerName"
                    value={formData.caseOwnerName}
                    onChange={handleChange}
                    required
                    placeholder={t.placeholderCaseOwnerName}
                    autoComplete="name"
                    aria-invalid={Boolean(fieldErrors.caseOwnerName)}
                  />
                  {inlineFieldError('caseOwnerName')}
                </div>
                <div className={fgClass('fullName')} id="case-field-fullName">
                  <label htmlFor="case-input-fullName">{t.labelFullName}</label>
                  <input
                    id="case-input-fullName"
                    type="text"
                    name="fullName"
                    value={formData.fullName}
                    onChange={handleChange}
                    required
                    placeholder={t.placeholderFullName}
                    dir="ltr"
                    autoComplete="name"
                    aria-invalid={Boolean(fieldErrors.fullName)}
                  />
                  {inlineFieldError('fullName')}
                </div>
                <div className={fgClass('dob')} id="case-field-dob">
                  <label htmlFor="case-input-dob">{t.labelDob}</label>
                  <input
                    id="case-input-dob"
                    type="date"
                    name="dob"
                    value={formData.dob}
                    onChange={handleChange}
                    required
                    aria-invalid={Boolean(fieldErrors.dob)}
                  />
                  {inlineFieldError('dob')}
                </div>
                <div className={fgClass('birthPlace')} id="case-field-birthPlace">
                  <label htmlFor="case-input-birthPlace">{t.labelBirthPlace}</label>
                  <select
                    id="case-input-birthPlace"
                    name="birthPlace"
                    value={formData.birthPlace}
                    onChange={handleChange}
                    required
                    aria-invalid={Boolean(fieldErrors.birthPlace)}
                  >
                    <option value="Israel">{t.birthPlaceIsrael}</option>
                    <option value="New York">{t.birthPlaceNY}</option>
                    <option value="Other">{t.birthPlaceOther}</option>
                  </select>
                  {inlineFieldError('birthPlace')}
                </div>
                <div className={fgClass('address')} id="case-field-address">
                  <label htmlFor="case-input-address">{t.labelAddress}</label>
                  <textarea
                    id="case-input-address"
                    name="address"
                    value={formData.address}
                    onChange={handleChange}
                    rows="3"
                    required
                    placeholder={t.placeholderAddress}
                    dir="ltr"
                    aria-invalid={Boolean(fieldErrors.address)}
                  />
                  {inlineFieldError('address')}
                  {!adultsAddressOpen ? (
                    <button
                      type="button"
                      className="add-family-child-btn case-adults-address-btn"
                      onClick={() => setAdultsAddressOpen(true)}
                    >
                      {t.addAdultsOnlyAddress}
                    </button>
                  ) : (
                    <div className={fgClass('adultsOnlyAddress')} id="case-field-adultsOnlyAddress">
                      <label htmlFor="case-input-adultsOnlyAddress">{t.labelAdultsOnlyAddress}</label>
                      <textarea
                        id="case-input-adultsOnlyAddress"
                        name="adultsOnlyAddress"
                        value={formData.adultsOnlyAddress}
                        onChange={handleChange}
                        rows="3"
                        placeholder={t.placeholderAdultsOnlyAddress}
                        dir="ltr"
                        aria-invalid={Boolean(fieldErrors.adultsOnlyAddress)}
                      />
                      {inlineFieldError('adultsOnlyAddress')}
                      <button
                        type="button"
                        className="case-adults-address-remove"
                        onClick={() => {
                          setFormData((prev) => ({ ...prev, adultsOnlyAddress: '' }));
                          setAdultsAddressOpen(false);
                          clearFieldErrorKey('adultsOnlyAddress');
                        }}
                      >
                        {t.removeAdultsOnlyAddress}
                      </button>
                    </div>
                  )}
                </div>
                <div className="form-group">
                  <label>{t.labelParentalDetails}</label>
                  <div className={`nested-group ${fieldErrors.fatherName || fieldErrors.motherName ? 'nested-has-error' : ''}`}>
                    <div className={fgClass('fatherName')} id="case-field-fatherName">
                      <label htmlFor="case-input-fatherName">{t.labelFatherName}</label>
                      <input
                        id="case-input-fatherName"
                        type="text"
                        name="fatherName"
                        value={formData.fatherName}
                        onChange={handleChange}
                        required
                        placeholder={t.placeholderFatherName}
                        dir="ltr"
                        aria-invalid={Boolean(fieldErrors.fatherName)}
                      />
                      {inlineFieldError('fatherName')}
                    </div>
                    <div className={fgClass('motherName')} id="case-field-motherName" style={{ marginTop: '15px' }}>
                      <label htmlFor="case-input-motherName">{t.labelMotherName}</label>
                      <input
                        id="case-input-motherName"
                        type="text"
                        name="motherName"
                        value={formData.motherName}
                        onChange={handleChange}
                        required
                        placeholder={t.placeholderMotherName}
                        dir="ltr"
                        aria-invalid={Boolean(fieldErrors.motherName)}
                      />
                      {inlineFieldError('motherName')}
                    </div>
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h2>{t.sectionFamily}</h2>
                <div className={fgClass('maritalStatus')} id="case-field-maritalStatus">
                  <label htmlFor="case-input-maritalStatus">{t.labelMaritalStatus}</label>
                  <select
                    id="case-input-maritalStatus"
                    name="maritalStatus"
                    value={formData.maritalStatus}
                    onChange={handleChange}
                    required
                    aria-invalid={Boolean(fieldErrors.maritalStatus)}
                  >
                    <option value="Single">{t.maritalSingle}</option>
                    <option value="Married living with spouse">{t.maritalMarriedSpouse}</option>
                    <option value="Married living with spouse & children">{t.maritalMarriedChildren}</option>
                  </select>
                  {inlineFieldError('maritalStatus')}
                </div>
                <div className={fgClass('dependentsCount')} id="case-field-dependentsCount">
                  <label htmlFor="case-input-dependentsCount">{t.labelDependents}</label>
                  <input
                    id="case-input-dependentsCount"
                    type="number"
                    name="dependentsCount"
                    value={formData.dependentsCount}
                    onChange={handleChange}
                    min="0"
                    required
                    placeholder={t.placeholderDependents}
                    aria-invalid={Boolean(fieldErrors.dependentsCount)}
                  />
                  {inlineFieldError('dependentsCount')}
                </div>
                <div className={fgClass('additionalCitizenship')} id="case-field-additionalCitizenship">
                  <label>{t.citizenshipQuestion}</label>
                  <div className="radio-group">
                    <label>
                      <input
                        type="radio"
                        name="additionalCitizenship"
                        value="Yes"
                        checked={formData.additionalCitizenship === 'Yes'}
                        onChange={handleChange}
                      />
                      {t.citizenshipYes}
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="additionalCitizenship"
                        value="No"
                        checked={formData.additionalCitizenship === 'No'}
                        onChange={handleChange}
                      />
                      {t.citizenshipNo}
                    </label>
                  </div>
                  {inlineFieldError('additionalCitizenship')}
                  {formData.additionalCitizenship === 'Yes' && (
                    <div
                      className={fgClass('additionalCitizenshipCountry')}
                      id="case-field-additionalCitizenshipCountry"
                      style={{ marginTop: '15px' }}
                    >
                      <label htmlFor="case-select-additionalCitizenshipCountry">
                        {t.labelCitizenshipCountrySelect}
                      </label>
                      <select
                        id="case-select-additionalCitizenshipCountry"
                        name="additionalCitizenshipCountry"
                        value={formData.additionalCitizenshipCountry}
                        onChange={handleChange}
                        required={formData.additionalCitizenship === 'Yes'}
                        aria-invalid={Boolean(fieldErrors.additionalCitizenshipCountry)}
                      >
                        <option value="">{t.placeholderCitizenshipCountrySelect}</option>
                        {countryOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      {inlineFieldError('additionalCitizenshipCountry')}
                    </div>
                  )}
                </div>
              </div>

              <div className="form-section rent-declaration-section">
                <h2>{t.sectionRentDeclaration}</h2>
                {wantsRentAssistance ? (
                  <div
                    className={`rent-declaration-layout${fieldErrors.monthlyRent ? ' rent-declaration-has-error' : ''}`}
                    id="case-field-monthlyRent"
                  >
                    <p className="rent-declaration-explanation">{t.rentExplanation}</p>
                    <div className={`form-group rent-declaration-input-wrap${fieldErrors.monthlyRent ? ' field-has-error' : ''}`}>
                      <label htmlFor="case-input-monthlyRent">{t.rentLabel}</label>
                      <input
                        id="case-input-monthlyRent"
                        type="number"
                        min="1"
                        step="1"
                        value={monthlyRentAmount}
                        onChange={handleMonthlyRentChange}
                        dir="ltr"
                        inputMode="numeric"
                        aria-invalid={Boolean(fieldErrors.monthlyRent)}
                      />
                      {inlineFieldError('monthlyRent')}
                      <button
                        type="button"
                        className="rent-toggle-btn"
                        onClick={handleRentOptOut}
                      >
                        {t.rentOptOut}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="rent-opted-out-wrap" role="status">
                    <p className="rent-opted-out-note">{t.rentOptedOutNote}</p>
                    <button
                      type="button"
                      className="rent-toggle-btn"
                      onClick={handleRentOptIn}
                    >
                      {t.rentOptIn}
                    </button>
                  </div>
                )}
              </div>

              <div className="form-section">
                <h2>{t.sectionHistory}</h2>
                <div className="checkbox-group">
                  <input
                    type="checkbox"
                    id="previousCase"
                    name="previousCase"
                    checked={formData.previousCase}
                    onChange={handleChange}
                  />
                  <label htmlFor="previousCase">{t.labelPreviousCase}</label>
                </div>
                <div className="checkbox-group">
                  <input
                    type="checkbox"
                    id="activeCase"
                    name="activeCase"
                    checked={formData.activeCase}
                    onChange={handleChange}
                  />
                  <label htmlFor="activeCase">{t.labelActiveCase}</label>
                </div>
                {(formData.previousCase || formData.activeCase) && (
                  <div className="form-group nested-group" style={{ marginTop: '15px' }}>
                    <label>{t.labelAccessCredentials}</label>
                    <div className={fgClass('caseEmail')} id="case-field-caseEmail" style={{ marginTop: '10px' }}>
                      <label htmlFor="case-input-caseEmail">{t.labelCaseEmail}</label>
                      <input
                        id="case-input-caseEmail"
                        type="email"
                        name="caseEmail"
                        value={formData.caseEmail}
                        onChange={handleChange}
                        placeholder={t.placeholderCaseEmail}
                        dir="ltr"
                        aria-invalid={Boolean(fieldErrors.caseEmail)}
                      />
                      {inlineFieldError('caseEmail')}
                    </div>
                    <div className={fgClass('casePassword')} id="case-field-casePassword" style={{ marginTop: '10px' }}>
                      <label htmlFor="case-input-casePassword">{t.labelCasePassword}</label>
                      <input
                        id="case-input-casePassword"
                        type="password"
                        name="casePassword"
                        value={formData.casePassword}
                        onChange={handleChange}
                        placeholder={t.placeholderCasePassword}
                        dir="ltr"
                        aria-invalid={Boolean(fieldErrors.casePassword)}
                      />
                      {inlineFieldError('casePassword')}
                    </div>
                  </div>
                )}
              </div>

              <div className="form-section images-section">
                <div className="images-section-card">
                  <h2 className="images-section-title">{t.sectionImages}</h2>
                  <p className="images-section-hint">{t.sectionImagesHint}</p>
                  <div
                    className="document-type-row"
                    style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '15px' }}
                  >
                    <div
                      id="case-field-doc_birth"
                      className={`case-form-doc-block ${fieldErrors.doc_birth ? 'field-has-error' : ''}`}
                      style={{ width: '100%' }}
                    >
                      <label className="document-type-label" style={{ display: 'block', marginBottom: '5px' }}>
                        {t.labelBirthCertificates}
                      </label>
                      <p className="upload-field-hint">{t.hintBirthCertificates}</p>
                      <div className="upload-buttons-row">
                        <input
                          type="file"
                          accept="image/*,.pdf"
                          multiple
                          className="hidden-file-input"
                          onChange={handleCategoryFiles('birth')}
                          id="upload-birth"
                        />
                        <button
                          type="button"
                          className="upload-source-btn device-btn"
                          onClick={() => document.getElementById('upload-birth').click()}
                        >
                          <span className="upload-btn-icon">📁</span>
                          {t.uploadFromDevice}
                        </button>
                      </div>
                      {inlineFieldError('doc_birth')}
                    </div>

                    <div
                      id="case-field-doc_ssn"
                      className={`case-form-doc-block ${fieldErrors.doc_ssn ? 'field-has-error' : ''}`}
                      style={{ width: '100%' }}
                    >
                      <label className="document-type-label" style={{ display: 'block', marginBottom: '5px' }}>
                        {t.labelSSN}
                      </label>
                      <p className="upload-field-hint">{t.hintSSN}</p>
                      <div className="upload-buttons-row">
                        <input
                          type="file"
                          accept="image/*,.pdf"
                          multiple
                          className="hidden-file-input"
                          onChange={handleCategoryFiles('ssn')}
                          id="upload-ssn"
                        />
                        <button
                          type="button"
                          className="upload-source-btn device-btn"
                          onClick={() => document.getElementById('upload-ssn').click()}
                        >
                          <span className="upload-btn-icon">📁</span>
                          {t.uploadFromDevice}
                        </button>
                      </div>
                      {inlineFieldError('doc_ssn')}
                    </div>

                    <div
                      id="case-field-doc_passport"
                      className={`case-form-doc-block ${fieldErrors.doc_passport ? 'field-has-error' : ''}`}
                      style={{ width: '100%' }}
                    >
                      <label className="document-type-label" style={{ display: 'block', marginBottom: '5px' }}>
                        {t.labelPassport}
                      </label>
                      <p className="upload-field-hint">{t.hintPassport}</p>
                      <div className="upload-buttons-row">
                        <input
                          type="file"
                          accept="image/*,.pdf"
                          multiple
                          className="hidden-file-input"
                          onChange={handleCategoryFiles('passport')}
                          id="upload-passport"
                        />
                        <button
                          type="button"
                          className="upload-source-btn device-btn"
                          onClick={() => document.getElementById('upload-passport').click()}
                        >
                          <span className="upload-btn-icon">📁</span>
                          {t.uploadFromDevice}
                        </button>
                      </div>
                      {inlineFieldError('doc_passport')}
                    </div>

                    {isFamilyCase && (
                      <div
                        id="case-field-doc_marriage"
                        className={`case-form-doc-block ${fieldErrors.doc_marriage ? 'field-has-error' : ''}`}
                        style={{ width: '100%' }}
                      >
                        <label className="document-type-label" style={{ display: 'block', marginBottom: '5px' }}>
                          {t.labelAmericanMarriageCertificate}
                        </label>
                        <p className="upload-field-hint">{t.hintAmericanMarriageCertificate}</p>
                        <div className="upload-buttons-row">
                          <input
                            type="file"
                            accept="image/*,.pdf"
                            multiple
                            className="hidden-file-input"
                            onChange={handleCategoryFiles('marriage_certificate_us')}
                            id="upload-marriage-certificate-us"
                          />
                          <button
                            type="button"
                            className="upload-source-btn device-btn"
                            onClick={() => document.getElementById('upload-marriage-certificate-us').click()}
                          >
                            <span className="upload-btn-icon">📁</span>
                            {t.uploadFromDevice}
                          </button>
                        </div>
                        {inlineFieldError('doc_marriage')}
                      </div>
                    )}

                    <div
                      id="case-field-doc_payment"
                      className={`case-form-doc-block ${fieldErrors.doc_payment ? 'field-has-error' : ''}`}
                      style={{ width: '100%' }}
                    >
                      <div className="case-form-payment-panel" aria-labelledby="case-payment-panel-title">
                        <div className="case-form-payment-minimum">
                          <h3 id="case-payment-panel-title" className="case-form-payment-panel-title">
                            {t.paymentOpeningFeeTitle}
                          </h3>
                          <p className="case-form-payment-minimum-lead">{t.paymentOpeningFeeIntro}</p>
                          <div className="case-form-payment-amount-row" dir="ltr">
                            <span className="case-form-payment-usd">
                              {MIN_CASE_OPENING_USD} USD
                            </span>
                            <span className="case-form-payment-arrow" aria-hidden="true">
                              →
                            </span>
                            <span className="case-form-payment-nis">
                              {usdIlsRateLoading ? (
                                <span className="case-form-payment-nis-loading">{t.paymentRateLoading}</span>
                              ) : minOpeningFeeNis != null ? (
                                <>
                                  <span className="case-form-payment-nis-label">{t.paymentApproxNis}: </span>
                                  <strong>{formatIls(minOpeningFeeNis)}</strong>
                                </>
                              ) : (
                                <span className="case-form-payment-nis-fallback">
                                  {usdIlsRateFailed ? t.paymentRateUnavailable : '—'}
                                </span>
                              )}
                            </span>
                          </div>
                          <p className="case-form-payment-rate-note">{t.paymentRateNote}</p>
                          <a
                            className="case-form-payment-xe-link"
                            href={XE_CONVERTER_60_USD}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t.paymentXeVerifyLink}
                          </a>
                        </div>

                        <div className="case-form-payment-methods">
                          <h4 className="case-form-payment-methods-heading">{t.paymentMethodsHeading}</h4>
                          <ul className="case-form-payment-method-list">
                            <li className="case-form-payment-method-card">
                              <span className="case-form-payment-method-title">{t.paymentBankIsraelTitle}</span>
                              <p className="case-form-payment-bank-intro">{t.paymentBankIsraelIntro}</p>
                              <dl className="case-form-payment-bank-details" dir="ltr">
                                <div className="case-form-payment-bank-row">
                                  <dt>{t.paymentBankNameLabel}</dt>
                                  <dd>{t.paymentBankNameValue}</dd>
                                </div>
                                <div className="case-form-payment-bank-row">
                                  <dt>{t.paymentBranchLabel}</dt>
                                  <dd>{t.paymentBranchValue}</dd>
                                </div>
                                <div className="case-form-payment-bank-row">
                                  <dt>{t.paymentAccountLabel}</dt>
                                  <dd>{t.paymentAccountValue}</dd>
                                </div>
                                <div className="case-form-payment-bank-row">
                                  <dt>{t.paymentHolderLabel}</dt>
                                  <dd>{t.paymentHolderValue}</dd>
                                </div>
                              </dl>
                            </li>
                            <li className="case-form-payment-method-card case-form-payment-method-card--us">
                              <span className="case-form-payment-method-title">{t.paymentBankUsTitle}</span>
                              <p className="case-form-payment-bank-intro">{t.paymentBankUsIntro}</p>
                              <div className="case-form-payment-us-verify" role="note">
                                <strong className="case-form-payment-us-verify-title">
                                  {t.paymentBankUsVerifyTitle}
                                </strong>
                                <p className="case-form-payment-us-verify-body">{t.paymentBankUsVerifyBody}</p>
                              </div>
                              <dl className="case-form-payment-bank-details case-form-payment-bank-details--email" dir="ltr">
                                <div className="case-form-payment-bank-row">
                                  <dt>{t.paymentBankUsEmailLabel}</dt>
                                  <dd>
                                    <a
                                      className="case-form-payment-email-link"
                                      href={`mailto:${t.paymentBankUsEmail}`}
                                    >
                                      {t.paymentBankUsEmail}
                                    </a>
                                  </dd>
                                </div>
                              </dl>
                            </li>
                            <li className="case-form-payment-method-card case-form-payment-method-card--apps">
                              <span className="case-form-payment-method-title">{t.paymentAppsTitle}</span>
                              <p className="case-form-payment-apps-intro">{t.paymentAppsBody}</p>
                              <a
                                className="case-form-payment-phone-link"
                                href={`tel:${PAYMENT_APPS_PHONE_E164}`}
                              >
                                {t.paymentAppsPhoneDisplay}
                              </a>
                            </li>
                          </ul>
                        </div>
                      </div>

                      {deferredPaymentOk && (
                        <div className="case-form-defer-commitment-banner" role="status">
                          <p className="case-form-defer-commitment-title">{t.deferPaymentCommitmentTitle}</p>
                          <p className="case-form-defer-commitment-text">
                            {deferredDeadlineFormatted
                              ? t.deferPaymentCommitment.replace('{{date}}', deferredDeadlineFormatted)
                              : t.deferPaymentCommitmentFallback}
                          </p>
                        </div>
                      )}
                      {deferredPaymentPending && (
                        <p className="case-form-defer-pending-note">{t.deferPaymentPendingNote}</p>
                      )}
                      {deferredAwaitingClientDate && (
                        <div className="case-form-defer-stage1-banner" role="status">
                          <p className="case-form-defer-commitment-title">{t.deferPaymentStage1Title}</p>
                          <p className="case-form-defer-commitment-text">{t.deferPaymentStage1Body}</p>
                          {user?.deferredPaymentDeadlineMustBeBeforeYmd ? (
                            <p className="case-form-defer-earlier-note" role="alert">
                              {t.deferPaymentManagerRequiresEarlier.replace(/\{\{date\}\}/g, deferExclusiveBeforeFormatted)}
                            </p>
                          ) : null}
                          {deferClientMaxYmd ? (
                            <p className="case-form-defer-max-ymd">
                              {t.deferClientMaxLabel}: <strong>{deferClientMaxYmd}</strong>
                            </p>
                          ) : null}
                          <div className="case-form-defer-deadline-row">
                            <label className="case-form-defer-deadline-label" htmlFor="defer-payment-deadline">
                              {t.deferClientDeadlineLabel}
                            </label>
                            <input
                              id="defer-payment-deadline"
                              type="date"
                              className="case-form-defer-date-input"
                              min={deferClientMinYmd}
                              max={deferClientMaxYmd || undefined}
                              value={deferProposedYmd}
                              onChange={(e) => setDeferProposedYmd(e.target.value)}
                            />
                            <button
                              type="button"
                              className="case-form-defer-submit-deadline-btn"
                              onClick={submitDeferredProposedDeadline}
                              disabled={deferDeadlineSubmitting}
                            >
                              {deferDeadlineSubmitting
                                ? t.deferClientDeadlineSending
                                : t.deferClientDeadlineSubmit}
                            </button>
                          </div>
                          <p className="upload-field-hint">
                            {user?.deferredPaymentDeadlineMustBeBeforeYmd
                              ? t.deferClientDeadlineHintEarlier
                              : t.deferClientDeadlineHint}
                          </p>
                        </div>
                      )}
                      {deferredProposalPending && (
                        <p className="case-form-defer-pending-note">{t.deferPaymentProposalPendingNote}</p>
                      )}
                      <label className="document-type-label" style={{ display: 'block', marginBottom: '5px' }}>
                        {deferredPaymentOk ? t.labelProofOfPaymentOptional : t.labelProofOfPayment}
                      </label>
                      <p className="upload-field-hint">
                        {deferredPaymentOk ? t.hintProofOfPaymentDeferred : t.hintProofOfPayment}
                      </p>
                      <div className="upload-buttons-row">
                        <input
                          type="file"
                          accept="image/*,.pdf"
                          multiple
                          className="hidden-file-input"
                          onChange={handleCategoryFiles('payment')}
                          id="upload-payment"
                        />
                        <button
                          type="button"
                          className="upload-source-btn device-btn"
                          onClick={() => document.getElementById('upload-payment').click()}
                        >
                          <span className="upload-btn-icon">📁</span>
                          {t.uploadFromDevice}
                        </button>
                      </div>
                      {inlineFieldError('doc_payment')}
                      {deferPaymentNotice ? (
                        <p className="case-form-defer-notice">{deferPaymentNotice}</p>
                      ) : null}
                    </div>
                  </div>

                  {attachments.length > 0 && (
                    <div className="attachments-preview">
                      {attachments.map((att) => (
                        <div key={att.id} className="attachment-thumb-wrap">
                          {att.uploading ? (
                            <div className="attachment-thumb pdf-thumb">{t.uploadingLabel}</div>
                          ) : att.error ? (
                            <div className="attachment-thumb pdf-thumb">{t.uploadFailedLabel}</div>
                          ) : att.data && att.data.startsWith('data:application/pdf') ? (
                            <div className="attachment-thumb pdf-thumb">PDF</div>
                          ) : (
                            <img src={att.data || ''} alt="" className="attachment-thumb" />
                          )}
                          <button
                            type="button"
                            className="attachment-remove"
                            onClick={() => removeAttachment(att.id)}
                            aria-label={t.removeImage}
                            title={t.removeImage}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {isFamilyCase && (
                <div className="form-section spouse-documents-section">
                  <h2>{t.sectionSpouseDocuments}</h2>
                  <p className="family-children-intro">{t.spouseDocumentsIntro}</p>
                  {!spouseBlock ? (
                    <button type="button" className="add-family-child-btn" onClick={addSpouseDocuments}>
                      {t.addSpouseDocumentsBtn}
                    </button>
                  ) : (
                    <div className="family-child-card">
                      <div className="family-child-card-header">
                        <h3 className="family-child-card-title">{t.spouseCardTitle}</h3>
                        <button type="button" className="remove-family-child-btn" onClick={removeSpouseDocuments}>
                          {t.removeSpouseSection}
                        </button>
                      </div>
                      <div className={fgClass('spouse_passport')} id="case-field-spouse_passport">
                        <label>{t.labelSpousePassport}</label>
                        <p className="upload-field-hint">{t.hintSpousePassport}</p>
                        <div className="upload-buttons-row">
                          <input
                            type="file"
                            accept="image/*,.pdf"
                            className="hidden-file-input"
                            id="spouse-passport-upload"
                            onChange={handleSpouseFile('passportImage')}
                          />
                          <button
                            type="button"
                            className="upload-source-btn device-btn"
                            onClick={() => document.getElementById('spouse-passport-upload').click()}
                          >
                            <span className="upload-btn-icon">📁</span>
                            {t.uploadFromDevice}
                          </button>
                        </div>
                        {spouseBlock.passportImage ? (
                          <p className="child-file-attached">✓ {t.childFileUploaded}</p>
                        ) : null}
                        {inlineFieldError('spouse_passport')}
                      </div>
                      <div className={fgClass('spouse_ssn')} id="case-field-spouse_ssn">
                        <label>{t.labelSpouseSSN}</label>
                        <p className="upload-field-hint">{t.hintSpouseSSN}</p>
                        <div className="upload-buttons-row">
                          <input
                            type="file"
                            accept="image/*,.pdf"
                            className="hidden-file-input"
                            id="spouse-ssn-upload"
                            onChange={handleSpouseFile('ssnImage')}
                          />
                          <button
                            type="button"
                            className="upload-source-btn device-btn"
                            onClick={() => document.getElementById('spouse-ssn-upload').click()}
                          >
                            <span className="upload-btn-icon">📁</span>
                            {t.uploadFromDevice}
                          </button>
                        </div>
                        {spouseBlock.ssnImage ? (
                          <p className="child-file-attached">✓ {t.childFileUploaded}</p>
                        ) : null}
                        {inlineFieldError('spouse_ssn')}
                      </div>
                      <div className={fgClass('spouse_health')} id="case-field-spouse_health">
                        <label htmlFor="spouse-health-status">{t.labelSpouseHealth}</label>
                        <p className="upload-field-hint">{t.hintSpouseHealth}</p>
                        <textarea
                          id="spouse-health-status"
                          rows={4}
                          value={spouseBlock.healthStatus}
                          onChange={(e) => updateSpouseBlock({ healthStatus: e.target.value })}
                          placeholder={t.placeholderSpouseHealth}
                          aria-invalid={Boolean(fieldErrors.spouse_health)}
                        />
                        {inlineFieldError('spouse_health')}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {isFamilyCase && (
                <div className="form-section family-children-section">
                  <h2>{t.sectionFamilyChildren}</h2>
                  <p className="family-children-intro">{t.familyChildrenIntro}</p>
                  <button type="button" className="add-family-child-btn" onClick={addFamilyChild}>
                    {t.addAnotherChild}
                  </button>
                  {familyChildren.map((child, index) => (
                    <div key={child.id} className="family-child-card">
                      <div className="family-child-card-header">
                        <h3 className="family-child-card-title">
                          {t.childNumberLabel} {index + 1}
                        </h3>
                        <button
                          type="button"
                          className="remove-family-child-btn"
                          onClick={() => removeFamilyChild(child.id)}
                        >
                          {t.removeChild}
                        </button>
                      </div>
                      <div
                        className={fgClass(`child_${child.id}_passport`)}
                        id={`case-field-child_${child.id}_passport`}
                      >
                        <label>{t.labelChildPassport}</label>
                        <p className="upload-field-hint">{t.hintChildPassport}</p>
                        <div className="upload-buttons-row">
                          <input
                            type="file"
                            accept="image/*,.pdf"
                            className="hidden-file-input"
                            id={`child-pass-${child.id}`}
                            onChange={handleChildFile(child.id, 'passportImage')}
                          />
                          <button
                            type="button"
                            className="upload-source-btn device-btn"
                            onClick={() => document.getElementById(`child-pass-${child.id}`).click()}
                          >
                            <span className="upload-btn-icon">📁</span>
                            {t.uploadFromDevice}
                          </button>
                        </div>
                        {child.passportImage ? <p className="child-file-attached">✓ {t.childFileUploaded}</p> : null}
                        {inlineFieldError(`child_${child.id}_passport`)}
                      </div>
                      <div
                        className={fgClass(`child_${child.id}_ssn`)}
                        id={`case-field-child_${child.id}_ssn`}
                      >
                        <label>{t.labelChildSSN}</label>
                        <p className="upload-field-hint">{t.hintChildSSN}</p>
                        <div className="upload-buttons-row">
                          <input
                            type="file"
                            accept="image/*,.pdf"
                            className="hidden-file-input"
                            id={`child-ssn-${child.id}`}
                            onChange={handleChildFile(child.id, 'ssnImage')}
                          />
                          <button
                            type="button"
                            className="upload-source-btn device-btn"
                            onClick={() => document.getElementById(`child-ssn-${child.id}`).click()}
                          >
                            <span className="upload-btn-icon">📁</span>
                            {t.uploadFromDevice}
                          </button>
                        </div>
                        {child.ssnImage ? <p className="child-file-attached">✓ {t.childFileUploaded}</p> : null}
                        {inlineFieldError(`child_${child.id}_ssn`)}
                      </div>
                      <div
                        className={fgClass(`child_${child.id}_age`)}
                        id={`case-field-child_${child.id}_age`}
                      >
                        <label htmlFor={`child-age-${child.id}`}>{t.labelChildAge}</label>
                        <input
                          id={`child-age-${child.id}`}
                          type="number"
                          min="0"
                          max="25"
                          value={child.age}
                          onChange={(e) => updateFamilyChild(child.id, { age: e.target.value })}
                          placeholder={t.placeholderChildAge}
                          aria-invalid={Boolean(fieldErrors[`child_${child.id}_age`])}
                        />
                        {inlineFieldError(`child_${child.id}_age`)}
                      </div>
                      <div
                        className={fgClass(`child_${child.id}_dob`)}
                        id={`case-field-child_${child.id}_dob`}
                      >
                        <label htmlFor={`child-dob-${child.id}`}>{t.labelChildDob}</label>
                        <input
                          id={`child-dob-${child.id}`}
                          type="date"
                          value={child.dob}
                          onChange={(e) => updateFamilyChild(child.id, { dob: e.target.value })}
                          aria-invalid={Boolean(fieldErrors[`child_${child.id}_dob`])}
                        />
                        {inlineFieldError(`child_${child.id}_dob`)}
                      </div>
                      <div
                        className={fgClass(`child_${child.id}_class`)}
                        id={`case-field-child_${child.id}_class`}
                      >
                        <label htmlFor={`child-class-${child.id}`}>{t.labelChildSchoolClass}</label>
                        <input
                          id={`child-class-${child.id}`}
                          type="text"
                          value={child.schoolClass}
                          onChange={(e) => updateFamilyChild(child.id, { schoolClass: e.target.value })}
                          placeholder={t.placeholderChildSchoolClass}
                          aria-invalid={Boolean(fieldErrors[`child_${child.id}_class`])}
                        />
                        {inlineFieldError(`child_${child.id}_class`)}
                      </div>
                      <div className="form-group">
                        <label htmlFor={`child-med-${child.id}`}>{t.labelChildMedicalIssues}</label>
                        <textarea
                          id={`child-med-${child.id}`}
                          rows={3}
                          value={child.medicalIssues}
                          onChange={(e) => updateFamilyChild(child.id, { medicalIssues: e.target.value })}
                          placeholder={t.placeholderChildMedicalIssues}
                        />
                      </div>
                      <div
                        className={fgClass(`child_${child.id}_medicalForms`)}
                        id={`case-field-child_${child.id}_medicalForms`}
                      >
                        <label>{t.labelChildMedicalForms}</label>
                        <p className="upload-field-hint">{t.hintChildMedicalForms}</p>
                        <div className="upload-buttons-row">
                          <input
                            type="file"
                            accept="image/*,.pdf"
                            className="hidden-file-input"
                            id={`child-medical-${child.id}`}
                            onChange={handleChildFile(child.id, 'medicalFormsImage')}
                          />
                          <button
                            type="button"
                            className="upload-source-btn device-btn"
                            onClick={() => document.getElementById(`child-medical-${child.id}`).click()}
                          >
                            <span className="upload-btn-icon">📁</span>
                            {t.uploadFromDevice}
                          </button>
                        </div>
                        {child.medicalFormsImage ? (
                          <p className="child-file-attached">✓ {t.childFileUploaded}</p>
                        ) : null}
                        {inlineFieldError(`child_${child.id}_medicalForms`)}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="form-section declarations-section">
                <h2>{t.sectionDeclarations}</h2>
                <div
                  id="case-field-dec1"
                  className={`checkbox-group${fieldErrors.dec1 ? ' field-has-error' : ''}`}
                >
                  <input type="checkbox" id="dec1" name="dec1" checked={formData.dec1} onChange={handleChange} required />
                  <label htmlFor="dec1">{t.dec1}</label>
                  {inlineFieldError('dec1')}
                </div>
                <div
                  id="case-field-dec2"
                  className={`checkbox-group${fieldErrors.dec2 ? ' field-has-error' : ''}`}
                >
                  <input type="checkbox" id="dec2" name="dec2" checked={formData.dec2} onChange={handleChange} required />
                  <label htmlFor="dec2">{t.dec2}</label>
                  {inlineFieldError('dec2')}
                </div>
                <div
                  id="case-field-dec3"
                  className={`checkbox-group${fieldErrors.dec3 ? ' field-has-error' : ''}`}
                >
                  <input type="checkbox" id="dec3" name="dec3" checked={formData.dec3} onChange={handleChange} required />
                  <label htmlFor="dec3">{t.dec3}</label>
                  {inlineFieldError('dec3')}
                </div>
                <div
                  id="case-field-dec4"
                  className={`checkbox-group${fieldErrors.dec4 ? ' field-has-error' : ''}`}
                >
                  <input type="checkbox" id="dec4" name="dec4" checked={formData.dec4} onChange={handleChange} required />
                  <label htmlFor="dec4">{t.dec4}</label>
                  {inlineFieldError('dec4')}
                </div>
              </div>
            </>
          ) : (
            <p className="form-subtitle" style={{ textAlign: 'center', color: '#b71c1c' }}>
              {language === 'he' ? 'סוג הטבה לא נתמך בכתובת זו.' : 'Unsupported benefit type for this form.'}
            </p>
          )}

          <div
            id="case-field-renewalCalendar"
            className={`form-section renewal-section renewal-section-unified${fieldErrors.renewalCalendar ? ' renewal-section-has-error' : ''}`}
          >
            <h2>{t.sectionRenewal}</h2>
            <p className="renewal-hint">{t.reminderBannerText}</p>
            {renewalAddedToCalendar ? (
              <p className="renewal-added-msg">{t.renewalAddedLabel}</p>
            ) : (
              <>
                <p className="renewal-required-notice">{t.renewalRequiredFirst}</p>
                <button type="button" className="add-to-calendar-btn" onClick={handleAddToCalendar}>
                  {t.reminderBannerButton}
                </button>
              </>
            )}
            {inlineFieldError('renewalCalendar')}
          </div>

          {useExpandedFoodStampsForm && (
            <div className="form-section signature-section digital-signature-at-end">
              <h2>{t.labelDigitalSignatureBlock}</h2>
              <p className="signature-section-intro">{t.hintDigitalSignature}</p>
              <div className="signature-block">
                <p className="signature-pad-hint">{t.signaturePadHint}</p>
                <div
                  id="case-field-signaturePad"
                  className={`signature-pad-wrap${fieldErrors.signaturePad ? ' field-has-error' : ''}`}
                  onMouseDown={startDrawing}
                  onMouseMove={draw}
                  onMouseUp={stopDrawing}
                  onMouseLeave={stopDrawing}
                  onTouchStart={startDrawing}
                  onTouchMove={draw}
                  onTouchEnd={stopDrawing}
                  onTouchCancel={stopDrawing}
                >
                  <canvas
                    ref={canvasRef}
                    className="signature-pad-canvas"
                    width={SIGNATURE_PAD_WIDTH}
                    height={SIGNATURE_PAD_HEIGHT}
                  />
                </div>
                <button type="button" className="clear-signature-btn" onClick={clearSignature}>
                  {t.clearSignature}
                </button>
                {inlineFieldError('signaturePad')}
                <div className="form-group signatory-name-optional" style={{ marginTop: '1rem' }}>
                  <label htmlFor="signatoryName">{t.labelSignatoryName.replace(' *', '')}</label>
                  <input
                    type="text"
                    id="signatoryName"
                    name="signatoryName"
                    value={formData.signatoryName}
                    onChange={handleChange}
                    placeholder={t.placeholderSignatoryName}
                    className="signatory-input"
                  />
                </div>
                <div className="signatory-date-row">
                  <span className="signatory-date-label">{t.labelSignatoryDate}</span>
                  <span className="signatory-date-value">
                    {new Date().toLocaleDateString(language === 'he' ? 'he-IL' : 'en-US', {
                      day: '2-digit',
                      month: '2-digit',
                      year: 'numeric',
                    })}
                  </span>
                </div>
              </div>
            </div>
          )}

          <div className="form-section signature-section">
            <h2>{t.sectionSignature}</h2>
            <p className="signature-section-intro">{t.sectionSignatureIntro}</p>
            <div
              id="case-field-finalSignature"
              className={`checkbox-group${fieldErrors.finalSignature ? ' field-has-error' : ''}`}
            >
              <input
                type="checkbox"
                id="signature"
                name="signature"
                checked={formData.signature}
                onChange={handleChange}
                required
              />
              <label htmlFor="signature">{t.checkboxLabel}</label>
              {inlineFieldError('finalSignature')}
            </div>
          </div>

          {error && <div className="error-message">{error}</div>}
          {pendingUploads > 0 ? (
            <div className="error-message" style={{ background: '#fff8e1', color: '#8a6d1d', borderColor: '#ffe58f' }}>
              {t.uploadInProgressNotice.replace('{{count}}', String(pendingUploads))}
            </div>
          ) : null}

          <div className="form-actions">
            <button type="button" onClick={() => navigate(-1)} className="cancel-button">
              {t.cancel}
            </button>
            <button
              type="submit"
              className="submit-button"
              disabled={loading || pendingUploads > 0 || !renewalAddedToCalendar || !useExpandedFoodStampsForm}
            >
              {loading
                ? isEditingCase
                  ? t.editSubmitLoading
                  : t.submitLoading
                : isEditingCase
                  ? t.editSubmit
                  : t.submit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default CaseForm;
