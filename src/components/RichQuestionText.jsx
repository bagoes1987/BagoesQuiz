import React from 'react';

const ARABIC_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_RUN_SPLIT = /([\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?:\s+[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF0-9\u0660-\u0669﴿﴾«»\(\)]+)*)/g;

export function containsArabic(text) {
  return ARABIC_CHAR_REGEX.test(String(text || ''));
}

function isPredominantlyArabicLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !ARABIC_CHAR_REGEX.test(trimmed)) return false;
  const latinChars = (trimmed.match(/[A-Za-z]/g) || []).length;
  return latinChars === 0;
}

function renderInlineWithArabic(line, keyPrefix) {
  if (!ARABIC_CHAR_REGEX.test(line)) return line;
  const parts = line.split(ARABIC_RUN_SPLIT);
  return parts.map((part, idx) => {
    if (ARABIC_CHAR_REGEX.test(part)) {
      return (
        <span key={`${keyPrefix}-${idx}`} className="arabic-inline" dir="rtl" lang="ar">
          {part}
        </span>
      );
    }
    return <React.Fragment key={`${keyPrefix}-${idx}`}>{part}</React.Fragment>;
  });
}

export function RichQuestionText({ text, inlineOnly = false }) {
  const str = String(text || '');
  if (!str) return null;

  if (inlineOnly) {
    return <span className="rich-inline">{renderInlineWithArabic(str, 'in')}</span>;
  }

  const lines = str.split('\n');
  return (
    <div className="rich-text-block">
      {lines.map((line, i) => {
        if (!line.trim()) return null;
        if (isPredominantlyArabicLine(line)) {
          return (
            <div key={i} className="arabic-callout" dir="rtl" lang="ar">
              {line.trim()}
            </div>
          );
        }
        return (
          <p key={i} className="rich-line">
            {renderInlineWithArabic(line, `ln-${i}`)}
          </p>
        );
      })}
    </div>
  );
}
