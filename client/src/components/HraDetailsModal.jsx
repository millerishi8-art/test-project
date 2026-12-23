import { useEffect, useState } from 'react';
import axios from 'axios';
import { compressImageFile, readFileAsDataUrl } from '../utils/imageCompression';
import CopySecretButton from './CopySecretButton.jsx';
import './HraDetailsModal.css';

const MAX_HRA_SLOTS = 3;

function hasHraContent(hra) {
  if (!hra || typeof hra !== 'object') return false;
  const extraLogins = Array.isArray(hra.extraLogins) ? hra.extraLogins : [];
  const extraFiles = Array.isArray(hra.extraFiles) ? hra.extraFiles : [];
  return Boolean(
    String(hra.username || '').trim() ||
      String(hra.password || '').trim() ||
      hra.imagePath ||
      hra.filePath ||
      hra.imageUrl ||
      hra.fileUrl ||
      extraLogins.some((item) => String(item?.username || '').trim() || String(item?.password || '').trim()) ||
      extraFiles.some((item) => item?.path || item?.url)
  );
}

async function uploadFile(file, category) {
  const isImage = file?.type?.startsWith('image/');
  const data = isImage ? await compressImageFile(file) : await readFileAsDataUrl(file);
  const res = await axios.post('/cases/upload-attachment', {
    data,
    category,
    fileName: file.name || 'upload',
  });
  return res.data?.path || null;
}

function newId() {
  return `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function emptySlot() {
  return {
    id: newId(),
    username: '',
    password: '',
    show: false,
    path: null,
    url: null,
    name: '',
    pending: null,
    clear: false,
  };
}

/** שם המשתמש והקובץ נשמרים באותו כייס, לפי אותו סדר. */
function slotsFromHra(hra) {
  const logins = [{ username: hra?.username || '', password: hra?.password || '' }];
  const files = [{ path: hra?.filePath || null, url: hra?.fileUrl || null, name: hra?.fileName || '' }];
  const extraLogins = Array.isArray(hra?.extraLogins) ? hra.extraLogins : [];
  const extraFiles = Array.isArray(hra?.extraFiles) ? hra.extraFiles : [];
  const extraCount = Math.min(MAX_HRA_SLOTS - 1, Math.max(extraLogins.length, extraFiles.length));
  for (let i = 0; i < extraCount; i += 1) {
    logins.push({ username: extraLogins[i]?.username || '', password: extraLogins[i]?.password || '' });
    files.push({ path: extraFiles[i]?.path || null, url: extraFiles[i]?.url || null, name: extraFiles[i]?.name || '' });
  }
  return logins.map((login, index) => ({
    ...emptySlot(),
    username: login.username,
    password: login.password,
    path: files[index]?.path || null,
    url: files[index]?.url || null,
    name: files[index]?.name || '',
  }));
}

function slotHeading(slot, index) {
  const name = String(slot.username || '').trim();
  return name ? `כייס ${index + 1} · ${name}` : `כייס ${index + 1}`;
}

export { hasHraContent };

/**
 * מודל פרטי HRA לתיק. כל כייס מחזיק יחד שם משתמש, סיסמה והקובץ ששייך אליהם.
 */
export default function HraDetailsModal({ caseId, caseLabel, onClose, onSaved }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [slots, setSlots] = useState(() => slotsFromHra({}));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError('');
      try {
        const res = await axios.get(`/admin/cases/${caseId}`);
        if (cancelled) return;
        setSlots(slotsFromHra(res.data?.hraDetails || {}));
      } catch (err) {
        if (!cancelled) setError(err.response?.data?.error || 'שגיאה בטעינת פרטי HRA');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [caseId]);

  const updateSlot = (id, patch) => {
    setSlots((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const addSlot = () => {
    setSlots((prev) => (prev.length >= MAX_HRA_SLOTS ? prev : [...prev, emptySlot()]));
  };

  const removeSlot = (id) => {
    setSlots((prev) => (prev.length <= 1 ? prev : prev.filter((row) => row.id !== id)));
  };

  const onPickFile = (id, event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError('');
    updateSlot(id, { pending: file, clear: false, name: file.name || 'קובץ' });
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const stored = [];
      for (const row of slots) {
        let file = null;
        if (!row.clear) {
          if (row.pending) {
            const path = await uploadFile(row.pending, 'hra_file');
            if (!path) throw new Error('העלאת הקובץ נכשלה');
            file = { path, name: row.pending.name || row.name || 'קובץ' };
          } else if (row.path) {
            file = { path: row.path, name: row.name || 'קובץ' };
          }
        }
        stored.push({
          username: String(row.username || '').trim(),
          password: String(row.password || ''),
          file,
        });
      }
      const first = stored[0] || { username: '', password: '', file: null };
      const extras = stored.slice(1).filter((row) => row.username || row.password || row.file);

      const res = await axios.patch(`/admin/cases/${caseId}/hra`, {
        username: first.username,
        password: first.password,
        filePath: first.file?.path,
        fileName: first.file?.name,
        clearFile: !first.file,
        extraLogins: extras.map((row) => ({ username: row.username, password: row.password })),
        extraFiles: extras.map((row) => (row.file ? { path: row.file.path, name: row.file.name } : null)),
      });

      onSaved?.(res.data?.case);
      onClose?.();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'שגיאה בשמירה');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="hra-modal-overlay" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="hra-modal" dir="rtl" onClick={(e) => e.stopPropagation()}>
        <header className="hra-modal-header">
          <div>
            <h2>פרטים מהאתר HRA לכייס</h2>
            {caseLabel ? <p className="hra-modal-sub">{caseLabel}</p> : null}
          </div>
          <button type="button" className="hra-modal-close" onClick={onClose} aria-label="סגור">
            ×
          </button>
        </header>

        {loading ? (
          <p className="hra-modal-status">טוען...</p>
        ) : (
          <div className="hra-modal-body">
            {error ? <p className="hra-modal-error">{error}</p> : null}

            <section className="hra-section">
              <h3>פרטי התחברות והקובץ של כל כייס</h3>
              <p className="hra-hint">הקובץ נשמר יחד עם שם המשתמש והסיסמה של אותו כייס.</p>
              {slots.map((row, index) => {
                const displayName = row.pending?.name || (!row.clear ? row.name : '') || '';
                const displayUrl = !row.clear && !row.pending ? row.url : null;
                const isPdf =
                  /\.pdf$/i.test(displayName || '') || (displayUrl && /\.pdf(\?|$)/i.test(displayUrl));
                const owner = String(row.username || '').trim();
                return (
                  <div key={row.id} className="hra-slot">
                    <div className="hra-slot-head">
                      <strong>{slotHeading(row, index)}</strong>
                      {index > 0 ? (
                        <button type="button" className="hra-text-btn danger" onClick={() => removeSlot(row.id)}>
                          הסר כייס
                        </button>
                      ) : null}
                    </div>
                    <label className="hra-field">
                      <span>שם משתמש</span>
                      <input
                        type="text"
                        value={row.username}
                        onChange={(e) => updateSlot(row.id, { username: e.target.value })}
                        autoComplete="off"
                        placeholder="שם משתמש"
                      />
                    </label>
                    <label className="hra-field">
                      <span>סיסמה</span>
                      <div className="hra-password-row">
                        <input
                          type={row.show ? 'text' : 'password'}
                          value={row.password}
                          onChange={(e) => updateSlot(row.id, { password: e.target.value })}
                          onCopy={(e) => {
                            if (!row.password) return;
                            e.preventDefault();
                            e.clipboardData.setData('text/plain', row.password);
                          }}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="סיסמה"
                        />
                        <button
                          type="button"
                          className="hra-text-btn"
                          onClick={() => updateSlot(row.id, { show: !row.show })}
                        >
                          {row.show ? 'הסתר' : 'הצג'}
                        </button>
                        <CopySecretButton value={row.password} />
                      </div>
                    </label>
                    <div className="hra-slot-file">
                      <span className="hra-slot-file-label">
                        {owner ? `הקובץ של ${owner}` : 'הקובץ של שם המשתמש הזה'}
                      </span>
                      <div className="hra-upload-row">
                        <label className="hra-file-label">
                          בחירת קובץ
                          <input type="file" onChange={(e) => onPickFile(row.id, e)} hidden />
                        </label>
                        {displayName || displayUrl ? (
                          <button
                            type="button"
                            className="hra-text-btn danger"
                            onClick={() => updateSlot(row.id, { pending: null, clear: true, name: '', url: null })}
                          >
                            הסר קובץ
                          </button>
                        ) : null}
                      </div>
                      {row.pending ? (
                        <div className="hra-file-card">
                          <strong>{row.pending.name}</strong>
                          <span>מוכן להעלאה ({Math.max(1, Math.round(row.pending.size / 1024))} KB)</span>
                        </div>
                      ) : displayUrl ? (
                        <div className="hra-file-card">
                          <strong>{displayName || 'קובץ מצורף'}</strong>
                          <a href={displayUrl} target="_blank" rel="noopener noreferrer">
                            פתח / הורד
                          </a>
                          {isPdf ? <iframe title={displayName || 'HRA file'} src={displayUrl} className="hra-file-frame" /> : null}
                        </div>
                      ) : (
                        <p className="hra-empty">לא הועלה קובץ לשם המשתמש הזה</p>
                      )}
                    </div>
                  </div>
                );
              })}
              {slots.length < MAX_HRA_SLOTS ? (
                <button type="button" className="hra-add-btn" onClick={addSlot}>
                  הוסף כייס עם שם משתמש וקובץ
                </button>
              ) : null}
            </section>
          </div>
        )}

        <footer className="hra-modal-footer">
          <button type="button" className="hra-btn secondary" onClick={onClose} disabled={saving}>
            סגור
          </button>
          <button type="button" className="hra-btn primary" onClick={handleSave} disabled={loading || saving}>
            {saving ? 'שומר...' : 'שמור פרטים'}
          </button>
        </footer>
      </div>
    </div>
  );
}
