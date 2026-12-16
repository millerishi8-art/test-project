import './CaseOwnerName.css';

/** שם בעל הקייס, נפרד משם המשתמש שנכנס לאתר. */
export default function CaseOwnerName({ name, emptyLabel = 'לא הוגדר' }) {
  const value = String(name || '').trim();
  if (!value) return <span className="case-owner-name is-empty">{emptyLabel}</span>;
  return <span className="case-owner-name">{value}</span>;
}
