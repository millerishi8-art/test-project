import { useEffect, useState } from 'react';
import axios from 'axios';
import { compressImageFile, readFileAsDataUrl } from '../utils/imageCompression';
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

function loginRowsFromHra(hra) {
  const rows = [{ username: hra?.username || '', password: hra?.password || '' }];
  const extras = Array.isArray(hra?.extraLogins) ? hra.extraLogins : [];
  extras.forEach((item) => {
    if (rows.length >= MAX_HRA_SLOTS) return;
    rows.push({ username: item?.username || '', password: item?.password || '' });
  });
  return rows.map((row) => ({ id: newId(), username: row.username, password: row.password, show: false }));
}

function fileRowsFromHra(hra) {
  const rows = [{ path: hra?.filePath || null, url: hra?.fileUrl || null, name: hra?.fileName || '' }];
  const extras = Array.isArray(hra?.extraFiles) ? hra.extraFiles : [];
  extras.forEach((item) => {
    if (rows.length >= MAX_HRA_SLOTS) return;
    rows.push({ path: item?.path || null, url: item?.url || null, name: item?.name || '' });
  });
  return rows.map((row) => ({
    id: newId(),
    path: row.path,
    url: row.url,
    name: row.name,
    pending: null,
    clear: false,
  }));
}

function slotTitle(index, kind) {
  const n = index + 1;
  if (kind === 'login') return n === 1 ? 'כייס 1' : `כייס ${n}`;
  return n === 1 ? 'קובץ לכייס 1' : `קובץ לכייס ${n}`;
}

export { hasHraContent };

/**
 * מודל פרטי HRA לתיק – עד שלושה זוגות שם משתמש וסיסמה, ועד שלושה קבצים.
 */
export default function HraDetailsModal({ caseId, caseLabel, onClose, onSaved }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [logins, setLogins] = useState(() => loginRowsFromHra({}));
  const [files, setFiles] = useState(() => fileRowsFromHra({}));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError('');
      try {
        const res = await axios.get(`/admin/cases/${caseId}`);
        if (cancelled) return;
        const h = res.data?.hraDetails || {};
        setLogins(loginRowsFromHra(h));
        setFiles(fileRowsFromHra(h));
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

  const updateLogin = (id, patch) => {
    setLogins((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const addLogin = () => {
    setLogins((prev) => (prev.length >= MAX_HRA_SLOTS ? prev : [...prev, { id: newId(), username: '', password: '', show: false }]));
  };

  const removeLogin = (id) => {
    setLogins((prev) => (prev.length <= 1 ? prev : prev.filter((row) => row.id !== id)));
  };

  const updateFile = (id, patch) => {
    setFiles((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const addFile = () => {
    setFiles((prev) =>
      prev.length >= MAX_HRA_SLOTS
        ? prev
        : [...prev, { id: newId(), path: null, url: null, name: '', pending: null, clear: false }]
    );
  };

  const clearFileRow = (row) => {
    if (files.length > 1 && files[0]?.id !== row.id) {
      setFiles((prev) => prev.filter((item) => item.id !== row.id));
      return;
    }
    updateFile(row.id, { pending: null, clear: true, name: '', url: null });
  };

  const onPickFile = (id, event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError('');
    updateFile(id, { pending: file, clear: false, name: file.name || 'קובץ' });
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const storedFiles = [];
      for (const row of files) {
        if (row.clear) {
          storedFiles.push(null);
          continue;
        }
        if (row.pending) {
          const path = await uploadFile(row.pending, 'hra_file');
          if (!path) throw new Error('העלאת הקובץ נכשלה');
          storedFiles.push({ path, name: row.pending.name || row.name || 'קובץ' });
          continue;
        }
        if (row.path) storedFiles.push({ path: row.path, name: row.name || 'קובץ' });
        else storedFiles.push(null);
      }

      const keptLogins = logins
        .map((row) => ({
          username: String(row.username || '').trim(),
          password: String(row.password || ''),
        }))
        .filter((row, index) => index === 0 || row.username || row.password);
      const firstLogin = keptLogins[0] || { username: '', password: '' };
      const firstFile = storedFiles[0];
      const extraFiles = storedFiles.slice(1).filter(Boolean);

      const res = await axios.patch(`/admin/cases/${caseId}/hra`, {
        username: firstLogin.username,
        password: firstLogin.password,
        extraLogins: keptLogins.slice(1),
        filePath: firstFile?.path,
        fileName: firstFile?.name,
        clearFile: !firstFile,
        extraFiles,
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
              <h3>פרטי התחברות לבעל הכייס</h3>
              <p className="hra-hint">שם משתמש וסיסמה לאתר HRA. אפשר להוסיף גם לכייס 2 ולכייס 3.</p>
              {logins.map((row, index) => (
                <div key={row.id} className="hra-slot">
                  <div className="hra-slot-head">
                    <strong>{slotTitle(index, 'login')}</strong>
                    {index > 0 ? (
                      <button type="button" className="hra-text-btn danger" onClick={() => removeLogin(row.id)}>
                        הסר
                      </button>
                    ) : null}
                  </div>
                  <label className="hra-field">
                    <span>שם משתמש</span>
                    <input
                      type="text"
                      value={row.username}
                      onChange={(e) => updateLogin(row.id, { username: e.target.value })}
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
                        onChange={(e) => updateLogin(row.id, { password: e.target.value })}
                        autoComplete="off"
                        placeholder="סיסמה"
                      />
                      <button
                        type="button"
                        className="hra-text-btn"
                        onClick={() => updateLogin(row.id, { show: !row.show })}
                      >
                        {row.show ? 'הסתר' : 'הצג'}
                      </button>
                    </div>
                  </label>
                </div>
              ))}
              {logins.length < MAX_HRA_SLOTS ? (
                <button type="button" className="hra-add-btn" onClick={addLogin}>
                  הוסף שם משתמש וסיסמה
                </button>
              ) : null}
            </section>

            <section className="hra-section">
              <h3>קבצים מצורפים</h3>
              <p className="hra-hint">קובץ לכייס הראשון, ואפשר להוסיף קובץ לכייס 2 ולכייס 3.</p>
              {files.map((row, index) => {
                const displayName = row.pending?.name || (!row.clear ? row.name : '') || '';
                const displayUrl = !row.clear && !row.pending ? row.url : null;
                const isPdf =
                  /\.pdf$/i.test(displayName || '') || (displayUrl && /\.pdf(\?|$)/i.test(displayUrl));
                return (
                  <div key={row.id} className="hra-slot">
                    <div className="hra-slot-head">
                      <strong>{slotTitle(index, 'file')}</strong>
                    </div>
                    <div className="hra-upload-row">
                      <label className="hra-file-label">
                        בחירת קובץ
                        <input type="file" onChange={(e) => onPickFile(row.id, e)} hidden />
                      </label>
                      {displayName || displayUrl ? (
                        <button type="button" className="hra-text-btn danger" onClick={() => clearFileRow(row)}>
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
                      <p className="hra-empty">לא הועלה קובץ</p>
                    )}
                  </div>
                );
              })}
              {files.length < MAX_HRA_SLOTS ? (
                <button type="button" className="hra-add-btn" onClick={addFile}>
                  הוסף קובץ נוסף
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
