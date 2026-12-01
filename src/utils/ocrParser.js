import { createWorker } from 'tesseract.js';

export function parseRawExamText(rawText) {
  const lines = String(rawText || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const blocks = [];
  let current = null;

  const qStartRegex = /^(\d{1,3})[\.\)\-]\s+(.+)/;
  const optRegex = /^([A-Ea-e])[\.\)\-]\s+(.+)/;

  for (const line of lines) {
    const qMatch = line.match(qStartRegex);
    if (qMatch) {
      if (current) blocks.push(current);
      current = {
        stemLines: [qMatch[2].trim()],
        options: []
      };
      continue;
    }

    const optMatch = line.match(optRegex);
    if (optMatch && current) {
      current.options.push(optMatch[2].trim());
      continue;
    }

    // Inline options on one line e.g. "a. Satu   b. Dua   c. Tiga   d. Empat"
    const inlineOpts = line.split(/\s+(?=[A-Ea-e][\.\)]\s+)/);
    if (current && inlineOpts.length >= 2 && optRegex.test(inlineOpts[0])) {
      for (const part of inlineOpts) {
        const m = part.trim().match(optRegex);
        if (m) current.options.push(m[2].trim());
      }
      continue;
    }

    if (!current) {
      current = { stemLines: [line], options: [] };
    } else if (current.options.length === 0) {
      current.stemLines.push(line);
    } else {
      current.options[current.options.length - 1] += ` ${line}`;
    }
  }

  if (current) blocks.push(current);

  return blocks
    .map((b) => {
      const stem = b.stemLines.join(' ').trim();
      if (!stem) return null;
      const hasMcq = b.options.length >= 2;
      return {
        id: `q_${Math.random().toString(36).slice(2, 10)}`,
        type: hasMcq ? 'mcq' : 'short',
        stem,
        imageUrl: '',
        options: hasMcq ? b.options.slice(0, 5) : [],
        correctAnswer: hasMcq ? '0' : '',
        explanation: '',
        points: 10,
        timeLimit: 45,
        diagramHint: ''
      };
    })
    .filter(Boolean);
}

export async function runLocalOcrOnImage(imageUrl, onProgress) {
  const worker = await createWorker('ind+eng', 1, {
    logger: (m) => {
      if (m.status === 'recognizing text' && typeof m.progress === 'number') {
        onProgress?.(Math.round(m.progress * 100));
      }
    }
  });

  try {
    const { data } = await worker.recognize(imageUrl);
    const parsed = parseRawExamText(data.text || '');
    return {
      rawText: data.text || '',
      questions: parsed
    };
  } finally {
    await worker.terminate();
  }
}

export async function cropImageToBlob(imageElement, normRect) {
  const natW = imageElement.naturalWidth;
  const natH = imageElement.naturalHeight;

  const sx = Math.max(0, Math.round(normRect.x * natW));
  const sy = Math.max(0, Math.round(normRect.y * natH));
  const sw = Math.max(16, Math.min(natW - sx, Math.round(normRect.w * natW)));
  const sh = Math.max(16, Math.min(natH - sy, Math.round(normRect.h * natH)));

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(imageElement, sx, sy, sw, sh, 0, 0, sw, sh);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Gagal memotong area gambar.'));
      },
      'image/png',
      0.95
    );
  });
}

export async function rotateImageUrlToBlob(imageUrl, degrees = 90) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Gagal memuat gambar untuk diputar.'));
    img.src = imageUrl;
  });

  const rad = (degrees * Math.PI) / 180;
  const swap = Math.abs(degrees % 180) === 90;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? img.naturalHeight : img.naturalWidth;
  canvas.height = swap ? img.naturalWidth : img.naturalHeight;

  const ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(rad);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Gagal menyimpan rotasi gambar.'));
      },
      'image/jpeg',
      0.92
    );
  });
}
