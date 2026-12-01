import { createWorker } from 'tesseract.js';

export async function compressImageFile(file, maxDimension = 1750, quality = 0.85) {
  if (!file || !file.type?.startsWith('image/')) return file;
  // Small images under 650 KB don't need re-encoding
  if (file.size <= 650 * 1024) return file;

  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Gagal membaca file gambar.'));
      img.src = bitmapUrl;
    });

    let targetW = img.naturalWidth;
    let targetH = img.naturalHeight;
    if (targetW > maxDimension || targetH > maxDimension) {
      const ratio = Math.min(maxDimension / targetW, maxDimension / targetH);
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const blob = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', quality)
    );
    if (!blob) return file;
    const baseName = (file.name || 'scan').replace(/\.[^.]+$/, '');
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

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

  const maxCropW = 1100;
  const scale = sw > maxCropW ? maxCropW / sw : 1;

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(imageElement, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Gagal memotong area gambar.'));
      },
      'image/jpeg',
      0.88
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
      0.88
    );
  });
}
