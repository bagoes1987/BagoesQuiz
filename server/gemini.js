import fs from 'node:fs';

const EXTRACTION_PROMPT = `Kamu adalah asisten guru ahli pembaca dokumen ujian, catatan buku tulis, LKS, buku paket, dan tulisan tangan (termasuk Arab, Latin, dan Indonesia).
Tugasmu:
- Jika gambar berisi butir-butir soal, ekstrak SELURUH butir soal yang terlihat.
- Jika gambar berisi CATATAN MATERI / RANGKUMAN PELAJARAN (belum berbentuk soal), buatkan butir-butir soal berkualitas secara otomatis berdasarkan materi pada gambar tersebut (ikuti instruksi khusus Guru jika ada jumlah/jenjang kelas yang diminta, atau buat 10 soal jika tidak disebutkan).
Kembalikan format JSON murni sesuai skema berikut:

{
  "questions": [
    {
      "type": "mcq" | "tf" | "short" | "essay",
      "stem": "Teks lengkap pertanyaan tanpa nomor urut di depannya. Tuliskan rumus/angka/simbol dengan rapi.",
      "options": ["Teks pilihan A tanpa huruf A.", "Teks pilihan B", "Teks pilihan C", "Teks pilihan D"],
      "correctAnswer": "Untuk mcq: indeks angka dalam string ('0' untuk A, '1' untuk B, '2' untuk C, '3' untuk D, '4' untuk E). Untuk tf: 'Benar' atau 'Salah'. Untuk short: jawaban singkat yang tepat (pisahkan variasi dengan ' | '). Untuk essay: pedoman jawaban ideal.",
      "explanation": "Pembahasan singkat mengapa jawaban tersebut benar (1-2 kalimat).",
      "points": 10,
      "hasDiagram": true | false,
      "diagramHint": "Jika soal ini merujuk pada gambar/grafik/tabel/bangun ruang di kertas scan, jelaskan letak gambarnya secara singkat agar guru bisa memotongnya (misal: 'Lampirkan grafik fungsi pada soal nomor 4'). Kosongkan string jika tidak ada gambar."
    }
  ]
}

Aturan penting:
1. Jangan menyertakan label 'A.', 'B.', 'C.', 'D.', 'E.' di dalam isi array options (cukup teks jawabannya saja).
2. Jika di gambar terdapat kunci jawaban yang ditandai/dilingkari, ikuti kunci tersebut; jika tidak ada tanda kunci jawaban, hitung dan tentukan sendiri kunci jawaban yang paling akurat beserta pembahasannya.
3. Jika soal berbentuk Benar/Salah, gunakan type "tf", options ["Benar", "Salah"], dan correctAnswer "Benar" atau "Salah".
4. Jika soal isian titik-titik pendek, gunakan type "short". Jika soal uraian/jelaskan, gunakan type "essay".
5. Kembalikan HANYA objek JSON valid tanpa markdown backticks.`;

export async function extractQuestionsWithGemini({
  base64Data,
  imagePath,
  mimeType,
  apiKey,
  model = 'gemini-2.5-flash',
  extraInstruction = ''
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'API Key Gemini belum diisi. Buka menu Pengaturan AI untuk memasukkan API Key, atau gunakan tombol OCR Lokal.'
    );
  }

  const encodedImage =
    base64Data || (imagePath ? fs.readFileSync(imagePath).toString('base64') : '');
  if (!encodedImage) {
    throw new Error('Data gambar tidak ditemukan pada server.');
  }

  const resolvedMime = mimeType || 'image/jpeg';
  const targetModel = (model || 'gemini-2.5-flash').trim();

  const promptText = extraInstruction
    ? `${EXTRACTION_PROMPT}\n\nCatatan khusus dari Guru: ${extraInstruction}`
    : EXTRACTION_PROMPT;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    targetModel
  )}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: promptText },
            {
              inline_data: {
                mime_type: resolvedMime,
                data: encodedImage
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.15,
        responseMimeType: 'application/json'
      }
    })
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const errMsg =
      payload?.error?.message || `Permintaan ke Gemini gagal dengan status ${response.status}.`;
    throw new Error(`Gagal memproses gambar dengan Gemini: ${errMsg}`);
  }

  const rawText =
    payload?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!rawText.trim()) {
    throw new Error(
      'Gemini tidak mengembalikan teks hasil pembacaan. Pastikan foto soal cukup terang dan terbaca.'
    );
  }

  let parsed;
  try {
    const cleaned = rawText
      .replace(/^```json\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('Format hasil pembacaan AI tidak valid. Coba ulangi ekstraksi pada halaman ini.');
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.questions)
    ? parsed.questions
    : [];

  return list.map((item) => {
    const type = ['mcq', 'tf', 'short', 'essay'].includes(item.type) ? item.type : 'mcq';
    let options = Array.isArray(item.options)
      ? item.options
          .map((o) => String(o ?? '').replace(/^[A-Ea-e][\.\)\-]\s*/, '').trim())
          .filter(Boolean)
      : [];

    if (type === 'tf') {
      options = ['Benar', 'Salah'];
    } else if (type === 'mcq' && options.length < 2) {
      options = ['Pilihan A', 'Pilihan B', 'Pilihan C', 'Pilihan D'];
    } else if (type === 'short' || type === 'essay') {
      options = [];
    }

    let correctAnswer = String(item.correctAnswer ?? '');
    if (type === 'mcq') {
      const letterMap = { A: '0', B: '1', C: '2', D: '3', E: '4' };
      const up = correctAnswer.trim().toUpperCase();
      if (letterMap[up] !== undefined) correctAnswer = letterMap[up];
      const idx = Number.parseInt(correctAnswer, 10);
      correctAnswer =
        Number.isFinite(idx) && idx >= 0 && idx < options.length ? String(idx) : '0';
    } else if (type === 'tf') {
      correctAnswer = /salah|false/i.test(correctAnswer) ? 'Salah' : 'Benar';
    }

    return {
      type,
      stem: String(item.stem ?? '').replace(/^\d+[\.\)]\s*/, '').trim(),
      options,
      correctAnswer,
      explanation: String(item.explanation ?? '').trim(),
      points: Number(item.points) > 0 ? Number(item.points) : 10,
      timeLimit: type === 'essay' ? 90 : 45,
      diagramHint: item.hasDiagram && item.diagramHint ? String(item.diagramHint).trim() : ''
    };
  });
}

export async function testGeminiConnection(apiKey, model = 'gemini-2.5-flash') {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Masukkan API Key terlebih dahulu sebelum melakukan pengetesan.');
  }
  const targetModel = (model || 'gemini-2.5-flash').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    targetModel
  )}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: 'Balas dengan satu kata: SIAP' }] }],
      generationConfig: { maxOutputTokens: 16 }
    })
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const msg = payload?.error?.message || `HTTP ${response.status}`;
    throw new Error(`Koneksi ditolak: ${msg}`);
  }
  return { ok: true, model: targetModel };
}
