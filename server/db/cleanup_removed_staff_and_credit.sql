-- ניקוי חד־פעמי ב-Supabase SQL Editor.
-- עדיף להריץ קודם את התצוגה:
--   cd server && node cleanup-removed-staff-and-credit.js
-- הסקריפט ב-Node גם מוחק קבצים ב-Storage. הקובץ הזה מנקה רק שורות במסד.
--
-- לא מוחק חשבונות משתמש.
-- לא מוחק תיקי ביטוח.

-- 1) הורדת הרשאת מנהל משלושת העובדים לשעבר ומהכתיב השגוי של מייל המנהל
UPDATE public.app_users
SET
  role = 'user',
  data = CASE
    WHEN data IS NULL THEN data
    ELSE (data - 'staffAgreement') || jsonb_build_object('role', 'user')
  END
WHERE lower(trim(COALESCE(NULLIF(email, ''), data ->> 'email', ''))) IN (
  'yudigruenberg@gmail.com',
  'lapidwoldenberg@gmail.com',
  'chanakapwork@gmail.com',
  'millerbituach@gmail.com'
)
AND lower(trim(COALESCE(email, data ->> 'email', ''))) <> 'millerbitoach@gmail.com';

-- 2) מחיקת הסכמי העבודה שלהם בלבד (הסכמים של עובדים שנשארו לא נוגעים)
DELETE FROM public.app_staff_agreements
WHERE lower(trim(employee_email)) IN (
  'yudigruenberg@gmail.com',
  'lapidwoldenberg@gmail.com',
  'chanakapwork@gmail.com'
);

DELETE FROM public.app_cases
WHERE id IN (
  'staff-agreement-yudigruenberg@gmail.com',
  'staff-agreement-lapidwoldenberg@gmail.com',
  'staff-agreement-chanakapwork@gmail.com'
);

-- 3) מחיקת תיקי לקוחות אשראי בלבד (לא תיקי ביטוח)
DELETE FROM public.app_cases
WHERE COALESCE(data ->> 'benefitType', '') = 'credit_agreement'
   OR COALESCE(data -> 'personalDetails' ->> 'form', '') = 'credit_agreement';

-- 4) כייסי מעקב ותשלומים של העובדים לשעבר, אם יש
DELETE FROM public.employee_cases
WHERE user_id::text IN (
  SELECT id
  FROM public.app_users
  WHERE lower(trim(COALESCE(email, data ->> 'email', ''))) IN (
    'yudigruenberg@gmail.com',
    'lapidwoldenberg@gmail.com',
    'chanakapwork@gmail.com'
  )
);

DELETE FROM public.app_payouts
WHERE lower(trim(employee_email)) IN (
  'yudigruenberg@gmail.com',
  'lapidwoldenberg@gmail.com',
  'chanakapwork@gmail.com'
);
