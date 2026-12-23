import { useState } from 'react';
import { copyText } from '../utils/copyText';

export default function CopySecretButton({ value, className = 'hra-text-btn' }) {
  const [copied, setCopied] = useState(false);
  const text = String(value || '');

  const handleCopy = async () => {
    if (!text) return;
    try {
      await copyText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button type="button" className={className} onClick={handleCopy} disabled={!text}>
      {copied ? 'הועתק' : 'העתק'}
    </button>
  );
}
