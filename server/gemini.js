import fs from 'node:fs';

const EXTRACTION_PROMPT = `Kamu adalah asisten guru ahli pembaca dokumen ujian, catatan buku tulis, LKS, buku paket, dan tulisan tangan (termasuk Arab, Latin, dan Indonesia).
Tugasmu: Baca gambar lembar soal ini dengan teliti, lalu ekstrak SELURUH butir soal yang terlihat menjadi format JSON murni sesuai skema berikut:

{
  "questions": [
    {
      "type": "mcq" | "tf" | "short" | "essay",
      "stem": "Teks lengkap pertanyaan tanpa nomor urut di depannya. Jika terdapat kalimat Arab/hadis/ayat, tuliskan lengkap dengan harakat yang jelas pada baris tersendiri.",
      "options": ["Teks pilihan A tanpa huruf A.", "Teks pilihan B", "Teks pilihan C", "Teks pilihan D"],
      "correctAnswer": "Untuk mcq: indeks angka dalam string ('0' untuk A, '1' untuk B, '2' untuk C, '3' untuk D, '4' untuk E). Untuk tf: 'Benar' atau 'Salah'. Untuk short: jawaban singkat yang tepat (pisahkan variasi dengan ' | '). Untuk essay: pedoman jawaban ideal.",
      "explanation": "Pembahasan singkat mengapa jawaban tersebut benar (1-2 kalimat).",
      "points": 10,
      "hasDiagram": true | false,
      "diagramHint": "Jika soal ini merujuk pada gambar/grafik/tabel/bangun ruang di kertas scan, jelaskan letak gambarnya secara singkat agar guru bisa memotongnya. Kosongkan string jika tidak ada gambar."
    }
  ]
}

Aturan penting:
1. Jangan menyertakan label 'A.', 'B.', 'C.', 'D.', 'E.' di dalam isi array options (cukup teks jawabannya saja).
2. Jika di gambar terdapat kunci jawaban yang ditandai/dilingkari, ikuti kunci tersebut; jika tidak ada tanda kunci jawaban, tentukan sendiri kunci jawaban yang paling akurat beserta pembahasannya.
3. Jika ada tulisan Arab, pastikan selalu diberi harakat lengkap yang benar agar mudah dibaca siswa.
4. Kembalikan HANYA objek JSON valid tanpa markdown backticks.`;

function buildMaterialGenerationPrompt({
  questionCount = 10,
  gradeLevel = 'SD Kelas 2',
  questionMix = 'auto_mix',
  optionCount = 3,
  extraInstruction = ''
}) {
  const count = Math.max(1, Math.min(40, Number(questionCount) || 10));
  const optCount = [3, 4, 5].includes(Number(optionCount)) ? Number(optionCount) : 3;
  const optLetters = ['A', 'B', 'C', 'D', 'E'].slice(0, optCount).join(', ');

  let mixInstruction = '';
  if (questionMix === 'mcq_only') {
    mixInstruction = `Buat SELURUH ${count} soal dalam bentuk Pilihan Ganda ("type": "mcq") dengan tepat ${optCount} pilihan jawaban (${optLetters}).`;
  } else if (questionMix === 'with_essay') {
    const mcqN = Math.max(1, Math.round(count * 0.6));
    const shortN = Math.max(0, Math.round(count * 0.2));
    const essayN = Math.max(1, count - mcqN - shortN);
    mixInstruction = `Buat komposisi soal: sekitar ${mcqN} Pilihan Ganda ("mcq" dengan ${optCount} opsi ${optLetters}), ${shortN} Isian Singkat ("short"), dan ${essayN} Esai/Uraian ("essay").`;
  } else if (questionMix === 'short_tf') {
    const tfN = Math.max(1, Math.floor(count / 2));
    const shortN = Math.max(1, count - tfN);
    mixInstruction = `Buat komposisi soal: ${tfN} Benar/Salah ("tf") dan ${shortN} Isian Singkat 1-2 kata ("short").`;
  } else {
    const mcqN = Math.max(1, Math.round(count * 0.6));
    const tfN = Math.max(0, Math.round(count * 0.2));
    const shortN = Math.max(0, count - mcqN - tfN);
    mixInstruction = `Buat komposisi otomatis ramah siswa: ${mcqN} Pilihan Ganda ("mcq" dengan ${optCount} opsi ${optLetters}), ${tfN} Benar/Salah ("tf"), dan ${shortN} Isian Singkat 1 kata ("short").`;
  }

  return `Kamu adalah guru profesional pembuat soal kurikulum Indonesia yang ahli membaca foto buku catatan tulisan tangan siswa/guru, rangkuman papan tulis, buku paket, termasuk teks berbahasa Arab (Al-Qur'an, Hadis, Bahasa Arab), Latin, dan Indonesia.

Tugasmu:
1. Baca dengan sangat teliti seluruh isi catatan/materi pelajaran pada foto-foto yang dilampirkan (abaikan coretan nilai atau paraf guru seperti angka 100, A, B+).
2. Berdasarkan isi materi catatan tersebut, BUATKAN TEPAT ${count} BUTIR SOAL berkualitas yang sesuai untuk jenjang **${gradeLevel}**.
3. ${mixInstruction}

Aturan khusus kualitas soal:
- Sesuaikan kosakata dan panjang kalimat dengan usia siswa **${gradeLevel}** (untuk SD kelas rendah gunakan kalimat pendek, sederhana, jelas, dan ramah anak).
- Jika materi mengandung teks Arab / Ayat / Hadis / Kosakata Arab:
  * WAJIB menuliskan teks Arab lengkap dengan **harakat penuh (fathah, kasrah, dhammah, sukun, tasydid)** agar terbaca jelas oleh anak-anak.
  * Letakkan kutipan kalimat Arab utama pada baris tersendiri menggunakan karakter baris baru (\\n) di dalam "stem", contoh: "Perhatikan lafadz hadis berikut:\\nأَكْرَمُ النَّاسِ أَتْقَاهُمْ\\nBunyi bacaan hadis di atas adalah..."
  * Variasikan pertanyaan mencakup: bunyi bacaan, arti kata/kalimat, lanjutan lafadz, perawi/sumber (jika tertulis di catatan), serta contoh pengamalan sehari-hari yang dekat dengan dunia siswa ${gradeLevel}.
- Untuk "mcq": sediakan tepat ${optCount} teks pilihan di dalam array "options" TANPA awalan huruf A./B./C./D., dan isi "correctAnswer" dengan indeks string ('0' untuk A, '1' untuk B, dst.). Pastikan pengecoh masuk akal dan hanya ada 1 jawaban paling tepat.
- Untuk "tf": isi "options": ["Benar", "Salah"] dan "correctAnswer": "Benar" atau "Salah".
- Untuk "short": buat soal isian singkat yang jawabannya pendek & pasti (1-2 kata), lalu isi "correctAnswer" dengan variasi ejaan yang diterima dipisahkan tanda ' | ' (contoh: "bertakwa | takwa | bertaqwa").
- Untuk "essay": isi "correctAnswer" dengan pedoman jawaban singkat untuk guru.
- Sertakan "explanation" singkat 1 kalimat ramah siswa pada setiap soal.
${extraInstruction ? `\nInstruksi tambahan dari Guru: ${extraInstruction}` : ''}

Kembalikan HANYA objek JSON murni dengan skema:
{
  "detectedTopic": "Judul singkat materi yang terbaca dari foto catatan",
  "questions": [
    {
      "type": "mcq" | "tf" | "short" | "essay",
      "stem": "...",
      "options": ["..."],
      "correctAnswer": "...",
      "explanation": "..."
    }
  ]
}`;
}

function normalizeGeminiQuestions(list, defaultOptCount = 4) {
  const total = list.length || 1;
  const basePts = Math.max(1, Math.floor(100 / total));
  let remainder = Math.max(0, 100 - basePts * total);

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
      options = ['Pilihan A', 'Pilihan B', 'Pilihan C', 'Pilihan D'].slice(0, defaultOptCount);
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

    const allocatedPts = remainder > 0 ? basePts + 1 : basePts;
    if (remainder > 0) remainder -= 1;

    return {
      type,
      stem: String(item.stem ?? '').replace(/^\d+[\.\)]\s*/, '').trim(),
      options,
      correctAnswer,
      explanation: String(item.explanation ?? '').trim(),
      points: Number(item.points) > 0 ? Number(item.points) : allocatedPts,
      timeLimit: type === 'essay' ? 90 : 45,
      diagramHint: item.hasDiagram && item.diagramHint ? String(item.diagramHint).trim() : ''
    };
  });
}

async function callGeminiVision({ parts, apiKey, model = 'gemini-2.5-flash', temperature = 0.2 }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'API Key Gemini belum diisi. Buka menu Pengaturan untuk memasukkan API Key Google Gemini gratis.'
    );
  }

  const targetModel = (model || 'gemini-2.5-flash').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    targetModel
  )}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        temperature,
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
      'Gemini tidak mengembalikan hasil pembacaan. Pastikan foto catatan cukup terang dan jelas.'
    );
  }

  try {
    const cleaned = rawText
      .replace(/^```json\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    return JSON.parse(cleaned);
  } catch {
    throw new Error('Format respons AI tidak valid. Silakan klik tombol sekali lagi.');
  }
}

export async function extractQuestionsWithGemini({
  base64Data,
  imagePath,
  mimeType,
  apiKey,
  model = 'gemini-2.5-flash',
  extraInstruction = ''
}) {
  const encodedImage =
    base64Data || (imagePath ? fs.readFileSync(imagePath).toString('base64') : '');
  if (!encodedImage) {
    throw new Error('Data gambar tidak ditemukan pada server.');
  }

  const promptText = extraInstruction
    ? `${EXTRACTION_PROMPT}\n\nCatatan khusus dari Guru: ${extraInstruction}`
    : EXTRACTION_PROMPT;

  const parsed = await callGeminiVision({
    apiKey,
    model,
    temperature: 0.15,
    parts: [
      { text: promptText },
      {
        inline_data: {
          mime_type: mimeType || 'image/jpeg',
          data: encodedImage
        }
      }
    ]
  });

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.questions)
    ? parsed.questions
    : [];

  return normalizeGeminiQuestions(list, 4);
}

export async function generateQuestionsFromNotesWithGemini({
  images,
  apiKey,
  model = 'gemini-2.5-flash',
  questionCount = 10,
  gradeLevel = 'SD Kelas 2',
  questionMix = 'auto_mix',
  optionCount = 4,
  extraInstruction = ''
}) {
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error('Unggah minimal satu foto catatan materi terlebih dahulu.');
  }

  const promptText = buildMaterialGenerationPrompt({
    questionCount,
    gradeLevel,
    questionMix,
    optionCount,
    extraInstruction
  });

  const imageParts = images.map((img) => ({
    inline_data: {
      mime_type: img.mimeType || 'image/jpeg',
      data: img.base64Data
    }
  }));

  const parsed = await callGeminiVision({
    apiKey,
    model,
    temperature: 0.3,
    parts: [{ text: promptText }, ...imageParts]
  });

  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.questions)
    ? parsed.questions
    : [];

  // Recompute clean proportional points totaling 100 across generated items
  const cleanedWithoutManualPoints = rawList.map((q) => ({ ...q, points: 0 }));
  const questions = normalizeGeminiQuestions(cleanedWithoutManualPoints, Number(optionCount) || 4);

  return {
    detectedTopic: String(parsed?.detectedTopic || '').trim(),
    questions
  };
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
