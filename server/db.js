import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const IS_VERCEL = Boolean(process.env.VERCEL);

export const DATA_DIR = IS_VERCEL
  ? path.join(os.tmpdir(), 'bagoesquiz-data')
  : path.join(__dirname, '..', 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });

const STORE_FILE = path.join(DATA_DIR, 'bagoesquiz-store.json');

const DEFAULT_STORE = {
  settings: {
    gemini_model: 'gemini-2.5-flash',
    teacher_name: 'Guru'
  },
  quizzes: [],
  quizScans: [],
  questions: [],
  sessions: [],
  participants: [],
  responses: [],
  media: {},
  seeded: false
};

function loadStoreFromDisk() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_STORE,
        ...parsed,
        settings: { ...DEFAULT_STORE.settings, ...(parsed.settings || {}) },
        media: parsed.media || {}
      };
    }
  } catch {
    // fallback to fresh store if corrupted
  }
  return structuredClone(DEFAULT_STORE);
}

export const store = loadStoreFromDisk();

const REDIS_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REDIS_STORE_KEY = 'bagoesquiz:store:v1';

let redisHydrated = false;
let lastSyncPromise = Promise.resolve();

export async function ensureRemoteHydrated() {
  if (!REDIS_URL || !REDIS_TOKEN || redisHydrated) return;
  redisHydrated = true;
  try {
    const res = await fetch(`${REDIS_URL}/get/${encodeURIComponent(REDIS_STORE_KEY)}`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
    });
    if (!res.ok) return;
    const json = await res.json();
    if (!json?.result) return;
    const remote = JSON.parse(json.result);
    if (remote && typeof remote === 'object') {
      const builtinQuizzes = store.quizzes.filter((q) =>
        ['quiz_hadis_sd2', 'quiz_sas_hadist_sd2', 'quiz_informatika_bab2_sd2'].includes(q.id)
      );
      const builtinQuestions = store.questions.filter((q) =>
        ['quiz_hadis_sd2', 'quiz_sas_hadist_sd2', 'quiz_informatika_bab2_sd2'].includes(q.quizId)
      );

      store.settings = { ...store.settings, ...(remote.settings || {}) };
      store.quizzes = Array.isArray(remote.quizzes) ? remote.quizzes : store.quizzes;
      store.quizScans = Array.isArray(remote.quizScans) ? remote.quizScans : store.quizScans;
      store.questions = Array.isArray(remote.questions) ? remote.questions : store.questions;
      store.sessions = Array.isArray(remote.sessions) ? remote.sessions : store.sessions;
      store.participants = Array.isArray(remote.participants) ? remote.participants : store.participants;
      store.responses = Array.isArray(remote.responses) ? remote.responses : store.responses;
      store.media = remote.media || store.media;

      // Keep newly deployed built-in quizzes even if remote store was created earlier
      for (const bq of builtinQuizzes) {
        if (!store.quizzes.some((q) => q.id === bq.id)) store.quizzes.unshift(bq);
      }
      for (const bques of builtinQuestions) {
        if (!store.questions.some((q) => q.id === bques.id)) store.questions.push(bques);
      }
    }
  } catch {
    // ignore remote hydration failure and continue with local store
  }
}

export async function flushRemoteStore() {
  try {
    await lastSyncPromise;
  } catch {
    // ignore
  }
}

export function saveStore() {
  const serialized = JSON.stringify(store);
  try {
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, STORE_FILE);
  } catch {
    try {
      fs.writeFileSync(STORE_FILE, serialized, 'utf8');
    } catch {
      // ignore write errors on ephemeral edge environments
    }
  }

  if (REDIS_URL && REDIS_TOKEN) {
    lastSyncPromise = fetch(`${REDIS_URL}/set/${encodeURIComponent(REDIS_STORE_KEY)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(serialized)
    }).catch(() => {});
  }
}

export function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function getSetting(key, fallback = '') {
  const val = store.settings[key];
  return val !== undefined && val !== '' ? val : fallback;
}

export function setSetting(key, value) {
  store.settings[key] = String(value ?? '');
  saveStore();
}

export function saveMediaBuffer(buffer, mimeType = 'image/jpeg', originalName = 'image.jpg') {
  const id = uid('med');
  store.media[id] = {
    id,
    mimeType: mimeType || 'image/jpeg',
    base64: buffer.toString('base64'),
    originalName,
    createdAt: new Date().toISOString()
  };
  saveStore();
  return {
    id,
    url: `/api/media/${id}`,
    mimeType: mimeType || 'image/jpeg',
    originalName
  };
}

export function getMediaById(id) {
  return store.media[id] || null;
}

export function generateJoinCode() {
  for (let i = 0; i < 40; i++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!store.sessions.some((s) => s.code === code)) return code;
  }
  return String(Date.now()).slice(-6);
}

export function normalizeText(str) {
  return String(str ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function evaluateAnswer(question, rawAnswer) {
  const answer = String(rawAnswer ?? '').trim();
  const points = Number(question.points) || 10;

  if (!answer) {
    return { isCorrect: false, pointsAwarded: 0, needsManualGrade: false };
  }

  if (question.type === 'mcq') {
    const isCorrect = answer === String(question.correctAnswer).trim();
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: false };
  }

  if (question.type === 'tf') {
    const isCorrect = normalizeText(answer) === normalizeText(question.correctAnswer);
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: false };
  }

  if (question.type === 'short') {
    const accepted = String(question.correctAnswer ?? '')
      .split(/[|,;/]/)
      .map((s) => normalizeText(s))
      .filter(Boolean);
    const isCorrect = accepted.includes(normalizeText(answer));
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: false };
  }

  if (question.type === 'essay') {
    return { isCorrect: false, pointsAwarded: 0, needsManualGrade: true };
  }

  return { isCorrect: false, pointsAwarded: 0, needsManualGrade: false };
}

export function recalculateParticipantTotals(participantId) {
  const participant = store.participants.find((p) => p.id === participantId);
  if (!participant) return null;

  const session = store.sessions.find((s) => s.id === participant.sessionId);
  if (!session) return participant;

  const quizQuestions = store.questions.filter((q) => q.quizId === session.quizId);
  const maxScore = quizQuestions.reduce((acc, q) => acc + (Number(q.points) || 10), 0);

  const pResponses = store.responses.filter(
    (r) => r.participantId === participantId && String(r.answer || '').trim() !== ''
  );

  participant.answeredCount = pResponses.length;
  participant.correctCount = pResponses.filter((r) => r.isCorrect).length;
  participant.score = pResponses.reduce((sum, r) => sum + (Number(r.pointsAwarded) || 0), 0);
  participant.maxScore = maxScore;

  saveStore();
  return participant;
}

if (!store.seeded) {
  const now = new Date().toISOString();
  const quizId = uid('quiz');
  store.quizzes.push({
    id: quizId,
    title: 'Latihan Dasar IPA & Matematika (Contoh)',
    subject: 'IPA & Matematika',
    grade: 'Kelas 7',
    description:
      'Paket soal contoh dengan 4 jenis pertanyaan. Anda dapat mengedit, menambah foto scan, atau menghapus paket ini.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const sampleQuestions = [
    {
      type: 'mcq',
      stem: 'Organel sel tumbuhan yang berfungsi sebagai tempat berlangsungnya proses fotosintesis adalah...',
      options: ['Mitokondria', 'Kloroplas', 'Ribosom', 'Lisosom'],
      correctAnswer: '1',
      explanation:
        'Kloroplas mengandung klorofil yang menangkap energi cahaya matahari untuk fotosintesis.',
      points: 25,
      timeLimit: 45
    },
    {
      type: 'tf',
      stem: 'Hasil dari operasi hitung 3x + 5 = 20 memiliki nilai x = 5.',
      options: ['Benar', 'Salah'],
      correctAnswer: 'Benar',
      explanation: '3(5) + 5 = 15 + 5 = 20, sehingga pernyataan tersebut benar.',
      points: 25,
      timeLimit: 30
    },
    {
      type: 'short',
      stem: 'Berapakah jumlah kromosom tubuh (autosom + gonosom) pada sel manusia normal?',
      options: [],
      correctAnswer: '46 | empat puluh enam',
      explanation: 'Sel tubuh manusia normal memiliki 46 kromosom (23 pasang).',
      points: 25,
      timeLimit: 45
    },
    {
      type: 'essay',
      stem: 'Jelaskan secara singkat mengapa air yang dipanaskan di pegunungan tinggi mendidih pada suhu di bawah 100 derajat Celsius.',
      options: [],
      correctAnswer:
        'Tekanan udara di dataran tinggi lebih rendah daripada tekanan udara pada permukaan laut (1 atm), sehingga titik didih air ikut menurun.',
      explanation: 'Titik didih zat cair bergantung pada tekanan udara luar di sekitarnya.',
      points: 25,
      timeLimit: 90
    }
  ];

  sampleQuestions.forEach((q, idx) => {
    store.questions.push({
      id: uid('q'),
      quizId,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: '',
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.timeLimit,
      diagramHint: ''
    });
  });

  store.seeded = true;
  saveStore();
}

const HADIS_QUIZ_ID = 'quiz_hadis_sd2';
if (!store.quizzes.some((q) => q.id === HADIS_QUIZ_ID)) {
  const now = new Date().toISOString();
  store.quizzes.unshift({
    id: HADIS_QUIZ_ID,
    title: 'Latihan Hadis: Orang Paling Mulia & Silaturahim',
    subject: 'Al-Quran Hadis / PAI',
    grade: 'Kelas 2 SD',
    description:
      '20 soal latihan Hadis Orang Paling Mulia (HR. Bukhari) dan Hadis Silaturahim (HR. Ibnu Asakir) untuk siswa SD Kelas 2.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const hadisQuestions = [
    {
      type: 'mcq',
      stem: 'Arti judul hadis "Orang paling mulia" berkaitan dengan sikap kita kepada Allah, yaitu menjadi orang yang paling...',
      options: ['Kaya', 'Bertakwa', 'Kuat', 'Terkenal'],
      correctAnswer: '1',
      explanation: 'Orang yang paling mulia di sisi Allah adalah orang yang paling bertakwa.'
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz hadis berikut:\nأَكْرَمُ النَّاسِ أَتْقَاهُمْ\nBunyi bacaan hadis di atas adalah...',
      options: [
        'Akramun naasi atqahum',
        'Ittaqullaha wa shilu',
        'Alhamdulillahi rabbil alamin',
        'Subhanallahi wa bihamdihi'
      ],
      correctAnswer: '0',
      explanation: 'Lafadz أَكْرَمُ النَّاسِ أَتْقَاهُمْ dibaca Akramun naasi atqahum.'
    },
    {
      type: 'mcq',
      stem: 'Lanjutan dari bacaan hadis "Akramun naasi ..." adalah...',
      options: ['Arhaamakum', 'Atqahum', 'Ittaqullaha', 'Wa shilu'],
      correctAnswer: '1',
      explanation: 'Bunyi lengkapnya adalah Akramun naasi atqahum.'
    },
    {
      type: 'mcq',
      stem: 'Arti dari hadis "Akramun naasi atqahum" adalah: "Orang yang paling mulia adalah orang yang paling..."',
      options: ['Banyak mainannya', 'Cepat larinya', 'Bertakwa', 'Bagus sepatunya'],
      correctAnswer: '2',
      explanation: 'Atqahum artinya orang yang paling bertakwa.'
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang orang paling mulia diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Ibnu Asakir', 'HR. Muslim', 'HR. Abu Dawud'],
      correctAnswer: '0',
      explanation: 'Hadis Akramun naasi atqahum diriwayatkan oleh Imam Bukhari (HR. Bukhari).'
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan anak kelas 2 SD yang bertakwa kepada Allah adalah...',
      options: [
        'Malas berdoa sebelum belajar',
        'Rajin salat dan berkata jujur',
        'Suka mengganggu teman di kelas',
        'Membantah nasihat orang tua'
      ],
      correctAnswer: '1',
      explanation: 'Anak yang bertakwa rajin menjalankan perintah Allah seperti salat dan berkata jujur.'
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz hadis berikut:\nاِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ\nHadis di atas mengajarkan kita tentang...',
      options: ['Kebersihan kelas', 'Silaturahim', 'Adab berpakaian', 'Adab tidur'],
      correctAnswer: '1',
      explanation: 'Hadis tersebut memerintahkan kita bertakwa kepada Allah dan menyambung tali silaturahim.'
    },
    {
      type: 'mcq',
      stem: 'Bunyi bacaan dari lafadz اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ adalah...',
      options: [
        'Akramun naasi atqahum',
        'Ittaqullaha wa shilu arhaamakum',
        'Bismillahi majreha wa mursaha',
        'Rabbana zidna ilman'
      ],
      correctAnswer: '1',
      explanation: 'Lafadz اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ dibaca Ittaqullaha wa shilu arhaamakum.'
    },
    {
      type: 'mcq',
      stem: 'Arti kata "Ittaqullaha" pada awal hadis silaturahim adalah...',
      options: [
        'Bertakwalah kepada Allah',
        'Makanlah dengan tangan kanan',
        'Tidurlah tepat waktu',
        'Belajarlah dengan giat'
      ],
      correctAnswer: '0',
      explanation: 'Ittaqullaha artinya bertakwalah kepada Allah.'
    },
    {
      type: 'mcq',
      stem: 'Arti lengkap hadis "Ittaqullaha wa shilu arhaamakum" adalah...',
      options: [
        'Orang yang paling mulia adalah orang yang paling bertakwa',
        'Bertakwalah kepada Allah dan sambunglah tali silaturahmi',
        'Kebersihan itu sebagian dari iman',
        'Senyum kepada saudaramu adalah sedekah'
      ],
      correctAnswer: '1',
      explanation: 'Ittaqullaha wa shilu arhaamakum artinya Bertakwalah kepada Allah dan sambunglah tali silaturahmi.'
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang silaturahim diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Tirmidzi', 'HR. Ibnu Asakir', 'HR. Nasai'],
      correctAnswer: '2',
      explanation: 'Hadis Ittaqullaha wa shilu arhaamakum diriwayatkan oleh HR. Ibnu Asakir.'
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan menyambung tali silaturahmi yang baik adalah...',
      options: [
        'Mengunjungi kakek dan nenek dengan sopan',
        'Bermusuhan dengan teman sebangku',
        'Tidak mau menyapa saudara saat bertemu',
        'Marah kepada adik di rumah'
      ],
      correctAnswer: '0',
      explanation: 'Mengunjungi kerabat seperti kakek dan nenek dengan sopan termasuk menyambung silaturahmi.'
    },
    {
      type: 'tf',
      stem: 'Orang yang paling mulia di sisi Allah adalah orang yang paling bertakwa.',
      options: ['Benar', 'Salah'],
      correctAnswer: 'Benar',
      explanation: 'Sesuai hadis riwayat Bukhari, kemuliaan seseorang dilihat dari ketakwaannya.'
    },
    {
      type: 'tf',
      stem: 'Hadis "Akramun naasi atqahum" diriwayatkan oleh HR. Ibnu Asakir.',
      options: ['Benar', 'Salah'],
      correctAnswer: 'Salah',
      explanation: 'Pernyataan tersebut salah karena hadis Akramun naasi atqahum diriwayatkan oleh HR. Bukhari.'
    },
    {
      type: 'tf',
      stem: 'Kalimat "wa shilu arhaamakum" artinya "dan sambunglah tali silaturahmi".',
      options: ['Benar', 'Salah'],
      correctAnswer: 'Benar',
      explanation: 'Wa shilu artinya dan sambunglah, sedangkan arhaamakum artinya tali silaturahmi atau kerabatmu.'
    },
    {
      type: 'tf',
      stem: 'Hidup rukun, suka menyapa, dan saling memaafkan dengan saudara dapat menjaga tali silaturahmi.',
      options: ['Benar', 'Salah'],
      correctAnswer: 'Benar',
      explanation: 'Sikap rukun, ramah, dan pemaaf membuat hubungan persaudaraan tetap terjaga.'
    },
    {
      type: 'short',
      stem: 'Lengkapilah bunyi hadis berikut: Akramun naasi ...',
      options: [],
      correctAnswer: 'atqahum | at qahum',
      explanation: 'Bunyi lengkapnya adalah Akramun naasi atqahum.'
    },
    {
      type: 'short',
      stem: 'Lengkapilah arti hadis ini: "Orang yang paling mulia adalah orang yang paling ..."',
      options: [],
      correctAnswer: 'bertakwa | takwa | bertaqwa | taqwa',
      explanation: 'Orang yang paling mulia adalah orang yang paling bertakwa.'
    },
    {
      type: 'short',
      stem: 'Lengkapilah arti hadis ini: "Bertakwalah kepada Allah dan sambunglah tali ..."',
      options: [],
      correctAnswer: 'silaturahmi | silaturahim',
      explanation: 'Bertakwalah kepada Allah dan sambunglah tali silaturahmi.'
    },
    {
      type: 'short',
      stem: 'Hadis tentang menyambung silaturahim diriwayatkan oleh HR. Ibnu ...',
      options: [],
      correctAnswer: 'asakir | ibnu asakir',
      explanation: 'Perawi hadis silaturahim ini adalah HR. Ibnu Asakir.'
    }
  ];

  hadisQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_hadis_${idx + 1}`,
      quizId: HADIS_QUIZ_ID,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: '',
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: 5,
      timeLimit: 45,
      diagramHint: ''
    });
  });

  saveStore();
}

const SAS_HADIST_ID = 'quiz_sas_hadist_sd2';
if (!store.quizzes.some((q) => q.id === SAS_HADIST_ID)) {
  const now = new Date(Date.now() + 1000).toISOString();
  store.quizzes.unshift({
    id: SAS_HADIST_ID,
    title: 'Soal Hadist',
    subject: 'Hadist',
    grade: 'Kelas 2 SD',
    description:
      'Sumatif Akhir Semester (SAS) Ganjil Kelas 2 SD: 30 Pilihan Ganda & 10 Esai (Hadits Orang Paling Mulia, Silaturahim, dan Memutus Tali Silaturahim).',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const sasQuestions = [
    // --- Hadis 1: Orang Paling Mulia (1-10) ---
    {
      type: 'mcq',
      stem: 'Hadis "Akramun naasi atqahum" menjelaskan tentang...',
      options: ['Orang paling mulia', 'Memutus silaturahim', 'Adab makan', 'Menjaga kebersihan'],
      correctAnswer: '0',
      explanation: 'Hadis Akramun naasi atqahum menjelaskan tentang orang yang paling mulia di sisi Allah.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz berikut:\nأَكْرَمُ النَّاسِ أَتْقَاهُمْ\nBacaan lafadz di atas adalah...',
      options: [
        'Ittaqullaha wa shilu arhaamakum',
        "Laa yadkhulul jannata qaati'u rahim",
        'Akramun naasi atqahum',
        'Bismillahirrahmanirrahim'
      ],
      correctAnswer: '2',
      explanation: 'Lafadz أَكْرَمُ النَّاسِ أَتْقَاهُمْ dibaca Akramun naasi atqahum.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tulisan Arab dari "Akramun naasi atqahum" adalah...',
      options: [
        'لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ',
        'أَكْرَمُ النَّاسِ أَتْقَاهُمْ',
        'اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ',
        'بِسْمِ اللّٰهِ الرَّحْمٰنِ الرَّحِيْمِ'
      ],
      correctAnswer: '1',
      explanation: 'Tulisan Arab Akramun naasi atqahum adalah أَكْرَمُ النَّاسِ أَتْقَاهُمْ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lanjutan hadis "Akramun naasi ..." adalah...',
      options: ['arhaamakum', "qaati'u rahim", 'ittaqullaha', 'atqahum'],
      correctAnswer: '3',
      explanation: 'Bunyi lengkapnya adalah Akramun naasi atqahum.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "akramun" adalah...',
      options: ['Paling mulia', 'Paling kuat', 'Paling pintar', 'Paling kaya'],
      correctAnswer: '0',
      explanation: 'Kata akramun artinya paling mulia.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "an-naas" adalah...',
      options: ['Surga', 'Manusia', 'Saudara', 'Pohon'],
      correctAnswer: '1',
      explanation: 'Kata an-naas artinya manusia atau orang-orang.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti hadis "Akramun naasi atqahum" adalah...',
      options: [
        'Bertakwalah kepada Allah dan sambunglah tali silaturahim',
        'Tidak akan masuk surga orang yang memutus tali silaturahim',
        'Orang yang paling mulia adalah orang yang paling bertakwa',
        'Kebersihan sebagian dari iman'
      ],
      correctAnswer: '2',
      explanation: 'Akramun naasi atqahum artinya Orang yang paling mulia adalah orang yang paling bertakwa.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang orang paling mulia diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Ibnu Asakir', 'HR. Tirmidzi', 'HR. Abu Dawud'],
      correctAnswer: '0',
      explanation: 'Hadis tentang orang paling mulia diriwayatkan oleh HR. Bukhari.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Menurut hadis, seseorang menjadi mulia di sisi Allah karena...',
      options: ['Hartanya banyak', 'Wajahnya cantik atau tampan', 'Takwanya', 'Rumahnya besar'],
      correctAnswer: '2',
      explanation: 'Allah menilai kemuliaan manusia dari ketakwaannya.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan orang yang bertakwa adalah...',
      options: [
        'Malas salat',
        'Suka berbohong',
        'Membantah orang tua',
        'Rajin salat dan berbakti kepada orang tua'
      ],
      correctAnswer: '3',
      explanation: 'Rajin salat dan berbakti kepada orang tua adalah ciri anak yang bertakwa.',
      points: 2
    },

    // --- Hadis 2: Silaturahim (11-20) ---
    {
      type: 'mcq',
      stem: 'Hadis "Ittaqullaha wa shilu arhaamakum" menjelaskan tentang...',
      options: ['Orang paling mulia', 'Silaturahim', 'Memutus silaturahim', 'Adab tidur'],
      correctAnswer: '1',
      explanation: 'Hadis tersebut memerintahkan kita untuk bertakwa dan menyambung silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz berikut:\nاِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ\nBacaan lafadz di atas adalah...',
      options: [
        'Ittaqullaha wa shilu arhaamakum',
        'Akramun naasi atqahum',
        "Laa yadkhulul jannata qaati'u rahim",
        'Alhamdulillahi rabbil alamin'
      ],
      correctAnswer: '0',
      explanation: 'Lafadz اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ dibaca Ittaqullaha wa shilu arhaamakum.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tulisan Arab dari "Ittaqullaha wa shilu arhaamakum" adalah...',
      options: [
        'أَكْرَمُ النَّاسِ أَتْقَاهُمْ',
        'لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ',
        'اَلْحَمْدُ لِلّٰهِ رَبِّ الْعٰلَمِيْنَ',
        'اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ'
      ],
      correctAnswer: '3',
      explanation: 'Tulisan Arab Ittaqullaha wa shilu arhaamakum adalah اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lanjutan hadis "Ittaqullaha wa shilu ..." adalah...',
      options: ['atqahum', 'al-jannata', 'arhaamakum', "qaati'u"],
      correctAnswer: '2',
      explanation: 'Bunyi lengkapnya adalah Ittaqullaha wa shilu arhaamakum.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "Ittaqullaha" adalah...',
      options: [
        'Sambunglah silaturahim',
        'Bertakwalah kepada Allah',
        'Masuklah ke surga',
        'Makanlah dengan tangan kanan'
      ],
      correctAnswer: '1',
      explanation: 'Ittaqullaha artinya Bertakwalah kepada Allah.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti "wa shilu arhaamakum" adalah...',
      options: [
        'Dan orang yang paling bertakwa',
        'Tidak akan masuk surga',
        'Dan belajarlah dengan rajin',
        'Dan sambunglah tali silaturahim'
      ],
      correctAnswer: '3',
      explanation: 'Wa shilu arhaamakum artinya dan sambunglah tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti hadis "Ittaqullaha wa shilu arhaamakum" adalah...',
      options: [
        'Bertakwalah kepada Allah dan sambunglah tali silaturahim',
        'Orang yang paling mulia adalah orang yang paling bertakwa',
        'Tidak akan masuk surga orang yang memutus tali silaturahim',
        'Senyum kepada saudaramu adalah sedekah'
      ],
      correctAnswer: '0',
      explanation: 'Arti lengkapnya adalah Bertakwalah kepada Allah dan sambunglah tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang silaturahim diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Muslim', 'HR. Ibnu Asakir', 'HR. Tirmidzi'],
      correctAnswer: '2',
      explanation: 'Hadis Ittaqullaha wa shilu arhaamakum diriwayatkan oleh HR. Ibnu Asakir.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Silaturahim artinya...',
      options: [
        'Memutus persaudaraan',
        'Menyambung tali persaudaraan',
        'Bermain bersama',
        'Belajar bersama'
      ],
      correctAnswer: '1',
      explanation: 'Silaturahim berarti menyambung tali kasih sayang dan persaudaraan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Saat Hari Raya, Ani berkunjung ke rumah kakek dan nenek. Perbuatan Ani termasuk...',
      options: [
        'Menyambung silaturahim',
        'Memutus silaturahim',
        'Bermusuhan',
        'Menyombongkan diri'
      ],
      correctAnswer: '0',
      explanation: 'Mengunjungi kakek dan nenek termasuk perbuatan menyambung silaturahim.',
      points: 2
    },

    // --- Hadis 3: Memutus Tali Silaturahim (21-30) ---
    {
      type: 'mcq',
      stem: 'Hadis "Laa yadkhulul jannata qaati\'u rahim" menjelaskan tentang...',
      options: [
        'Orang paling mulia',
        'Adab belajar',
        'Menyambung silaturahim',
        'Memutus silaturahim'
      ],
      correctAnswer: '3',
      explanation: 'Hadis ini menjelaskan larangan dan bahaya memutus tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz berikut:\nلَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ\nBacaan lafadz di atas adalah...',
      options: [
        'Akramun naasi atqahum',
        "Laa yadkhulul jannata qaati'u rahim",
        'Ittaqullaha wa shilu arhaamakum',
        'Subhanallahi wa bihamdihi'
      ],
      correctAnswer: '1',
      explanation: "Lafadz لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ dibaca Laa yadkhulul jannata qaati'u rahim.",
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tulisan Arab dari "Laa yadkhulul jannata qaati\'u rahim" adalah...',
      options: [
        'اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ',
        'أَكْرَمُ النَّاسِ أَتْقَاهُمْ',
        'لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ',
        'بِسْمِ اللّٰهِ الرَّحْمٰنِ الرَّحِيْمِ'
      ],
      correctAnswer: '2',
      explanation: 'Tulisan Arabnya adalah لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lanjutan hadis "Laa yadkhulul jannata ..." adalah...',
      options: ["qaati'u rahim", 'atqahum', 'arhaamakum', 'ittaqullaha'],
      correctAnswer: '0',
      explanation: "Bunyi lengkapnya adalah Laa yadkhulul jannata qaati'u rahim.",
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "al-jannata" adalah...',
      options: ['Neraka', 'Masjid', 'Rumah', 'Surga'],
      correctAnswer: '3',
      explanation: 'Al-jannata artinya surga.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti "qaati\'u rahim" adalah...',
      options: [
        'Orang yang paling bertakwa',
        'Orang yang memutus tali silaturahim',
        'Orang yang menyambung silaturahim',
        'Orang yang rajin salat'
      ],
      correctAnswer: '1',
      explanation: "Qaati'u rahim artinya orang yang memutus tali silaturahim.",
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti hadis "Laa yadkhulul jannata qaati\'u rahim" adalah...',
      options: [
        'Orang yang paling mulia adalah orang yang paling bertakwa',
        'Bertakwalah kepada Allah dan sambunglah tali silaturahim',
        'Tidak akan masuk surga orang yang memutus tali silaturahim',
        'Surga di bawah telapak kaki ibu'
      ],
      correctAnswer: '2',
      explanation: 'Artinya Tidak akan masuk surga orang yang memutus tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang memutus tali silaturahim diriwayatkan oleh...',
      options: ['HR. Bukhari dan Muslim', 'HR. Ibnu Asakir', 'HR. Abu Dawud', 'HR. Tirmidzi'],
      correctAnswer: '0',
      explanation: 'Hadis memutus tali silaturahim diriwayatkan oleh HR. Bukhari dan Muslim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan memutus tali silaturahim adalah...',
      options: [
        'Menjenguk saudara yang sakit',
        'Mengucapkan salam saat bertemu',
        'Saling memaafkan',
        'Tidak mau menyapa saudara karena marah'
      ],
      correctAnswer: '3',
      explanation: 'Mendiamkan dan tidak mau menyapa saudara karena marah dapat memutus silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Doni bertengkar dengan sepupunya. Agar tidak memutus silaturahim, sebaiknya Doni...',
      options: [
        'Diam dan tidak mau bertemu lagi',
        'Segera meminta maaf dan berbaikan',
        'Membalas dengan marah',
        'Menceritakan keburukan sepupunya'
      ],
      correctAnswer: '1',
      explanation: 'Meminta maaf dan segera berbaikan menjaga tali silaturahim tetap utuh.',
      points: 2
    },

    // --- Bagian B: 10 Soal Esai (31-40) ---
    {
      type: 'essay',
      stem: 'Tuliskan bacaan latin hadis tentang orang paling mulia!',
      options: [],
      correctAnswer: 'Akramun naasi atqahum',
      explanation: 'Bacaan latinnya: Akramun naasi atqahum.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Apa arti hadis "Akramun naasi atqahum"?',
      options: [],
      correctAnswer: 'Orang yang paling mulia adalah orang yang paling bertakwa.',
      explanation: 'Artinya: Orang yang paling mulia adalah orang yang paling bertakwa.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Sebutkan 2 contoh perbuatan orang yang bertakwa!',
      options: [],
      correctAnswer: 'Rajin salat, mengaji, berkata jujur, atau berbakti kepada orang tua.',
      explanation: 'Contohnya rajin salat, berdoa, jujur, dan patuh kepada orang tua.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Tuliskan bacaan latin hadis tentang silaturahim!',
      options: [],
      correctAnswer: 'Ittaqullaha wa shilu arhaamakum',
      explanation: 'Bacaan latinnya: Ittaqullaha wa shilu arhaamakum.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Apa arti hadis "Ittaqullaha wa shilu arhaamakum"?',
      options: [],
      correctAnswer: 'Bertakwalah kepada Allah dan sambunglah tali silaturahim.',
      explanation: 'Artinya: Bertakwalah kepada Allah dan sambunglah tali silaturahim.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Sebutkan 2 cara menyambung tali silaturahim!',
      options: [],
      correctAnswer: 'Mengunjungi kakek dan nenek, mengucapkan salam, menjenguk kerabat, atau saling memaafkan.',
      explanation: 'Bisa dengan berkunjung ke rumah saudara, menyapa ramah, dan saling memaafkan.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Tuliskan bacaan latin hadis tentang memutus tali silaturahim!',
      options: [],
      correctAnswer: "Laa yadkhulul jannata qaati'u rahim",
      explanation: "Bacaan latinnya: Laa yadkhulul jannata qaati'u rahim.",
      points: 4
    },
    {
      type: 'essay',
      stem: 'Apa arti hadis "Laa yadkhulul jannata qaati\'u rahim"?',
      options: [],
      correctAnswer: 'Tidak akan masuk surga orang yang memutus tali silaturahim.',
      explanation: 'Artinya: Tidak akan masuk surga orang yang memutus tali silaturahim.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Mengapa kita tidak boleh memutus tali silaturahim?',
      options: [],
      correctAnswer: 'Karena orang yang memutus tali silaturahim tidak akan masuk surga dan dibenci Allah.',
      explanation: 'Sesuai hadis Nabi, orang yang memutus tali silaturahim tidak akan masuk surga.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Apa yang sebaiknya kamu lakukan jika bertengkar dengan teman atau saudara?',
      options: [],
      correctAnswer: 'Segera meminta maaf, saling memaafkan, dan berbaikan kembali.',
      explanation: 'Segera meminta maaf dan berbaikan agar silaturahim tetap terjaga.',
      points: 4
    }
  ];

  sasQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_sas_hadist_${idx + 1}`,
      quizId: SAS_HADIST_ID,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: '',
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.type === 'essay' ? 90 : 45,
      diagramHint: ''
    });
  });

  saveStore();
}

const INFORMATIKA_BAB2_ID = 'quiz_informatika_bab2_sd2';
if (!store.quizzes.some((q) => q.id === INFORMATIKA_BAB2_ID)) {
  const now = new Date(Date.now() + 2000).toISOString();
  store.quizzes.unshift({
    id: INFORMATIKA_BAB2_ID,
    title: 'Soal Informatika Bab 2',
    subject: 'Informatika',
    grade: 'Kelas 2 SD',
    description:
      'Latihan Ulangan Bab 2 Informatika Kelas 2 SD (Kurikulum Merdeka): 10 Pilihan Ganda, 5 Isian Singkat, 5 Uraian, dan 6 Soal HOTS lengkap dengan gambar buku.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const informatikaQuestions = [
    // --- A. Pilihlah jawaban yang tepat (1-10) ---
    {
      type: 'mcq',
      stem: 'Perhatikan gambar berikut.\nPerangkat TIK tersebut berguna untuk . . . .',
      imageUrl: '/soal-img/inf_a1_tv.jpg',
      options: ['mendapatkan informasi', 'mengetik pesan', 'menggambar'],
      correctAnswer: '0',
      explanation: 'Televisi adalah perangkat TIK yang digunakan untuk mendapatkan informasi dan hiburan.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Perhatikan gambar berikut.\nAyah berbelanja online menggunakan . . . .',
      imageUrl: '/soal-img/inf_a2_komputer.jpg',
      options: ['komputer meja', 'ponsel pintar', 'laptop'],
      correctAnswer: '0',
      explanation: 'Pada gambar terlihat layar monitor, keyboard, dan meja komputer (komputer meja / desktop).',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Perhatikan gambar pilihan (a, b, c) berikut.\nPerangkat TIK yang dapat terhubung dengan internet adalah . . . .',
      imageUrl: '/soal-img/inf_a3_opsi.jpg',
      options: ['a (koran)', 'b (ponsel pintar)', 'c (buku)'],
      correctAnswer: '1',
      explanation: 'Ponsel pintar (gambar b) merupakan perangkat TIK elektronik yang dapat terhubung ke internet.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Contoh program pengolah gambar adalah . . . .',
      imageUrl: '',
      options: ['Paint', 'WordArt', 'Microsoft Word'],
      correctAnswer: '0',
      explanation: 'Paint adalah program komputer untuk menggambar dan mewarnai.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Perhatikan tulisan berikut.\nTeks tersebut dibuat menggunakan . . . .',
      imageUrl: '/soal-img/inf_a5_wordart.jpg',
      options: ['Paint', 'WordArt', 'WordPad'],
      correctAnswer: '1',
      explanation: 'Tulisan hias berwarna biru berbayang tersebut dibuat menggunakan fitur WordArt.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Perhatikan gambar berikut.\nGambar tersebut menunjukkan tampilan depan program . . . .',
      imageUrl: '/soal-img/inf_a6_paint.jpg',
      options: ['Microsoft Word', 'WordArt', 'Paint'],
      correctAnswer: '2',
      explanation: 'Tampilan tersebut memiliki palet warna dan ikon kuas/bentuk yang merupakan program Paint.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Untuk menyimpan gambar, kita dapat menggunakan perintah . . . .',
      imageUrl: '',
      options: ['Save', 'Open', 'Insert'],
      correctAnswer: '0',
      explanation: 'Perintah Save berfungsi untuk menyimpan gambar atau dokumen hasil kerja kita.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Perhatikan gambar berikut.\nUntuk membuat lengkungan seperti yang ditunjukkan anak panah, kita dapat menggunakan . . . .',
      imageUrl: '/soal-img/inf_a8_perahu.jpg',
      options: ['Line', 'Oval', 'Curve'],
      correctAnswer: '2',
      explanation: 'Ikon Curve digunakan untuk menggambar garis lengkung atau ombak pada program Paint.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Cara menggunakan perangkat TIK dengan baik, yaitu . . . .',
      imageUrl: '',
      options: [
        'bermain game sepanjang hari',
        'tidak menggunakan perangkat TIK sama sekali',
        'menggunakan internet dengan bimbingan orang tua'
      ],
      correctAnswer: '2',
      explanation: 'Anak-anak sebaiknya menggunakan internet dengan pendampingan dan bimbingan orang tua.',
      points: 4
    },
    {
      type: 'mcq',
      stem: 'Cara merawat perangkat TIK yang benar, yaitu . . . .',
      imageUrl: '',
      options: [
        'membersihkan keyboard',
        'menyalakan komputer terus-menerus',
        'membiarkan laptop terkena makanan dan minuman'
      ],
      correctAnswer: '0',
      explanation: 'Membersihkan keyboard dari debu adalah cara merawat perangkat komputer yang benar.',
      points: 4
    },

    // --- B. Isilah dengan jawaban yang tepat (11-15) ---
    {
      type: 'short',
      stem: 'Perhatikan gambar berikut.\nPerangkat TIK seperti pada gambar disebut . . . .',
      imageUrl: '/soal-img/inf_b1_laptop.jpg',
      options: [],
      correctAnswer: 'laptop | notebook',
      explanation: 'Komputer jinjing yang dapat dilipat seperti pada gambar disebut laptop.',
      points: 4
    },
    {
      type: 'short',
      stem: 'Internet dapat digunakan untuk . . . .',
      imageUrl: '',
      options: [],
      correctAnswer: 'berkomunikasi | mencari informasi | belajar | bertukar pesan | komunikasi | mencari data',
      explanation: 'Internet bermanfaat untuk berkomunikasi, mencari informasi, dan belajar.',
      points: 4
    },
    {
      type: 'short',
      stem: 'Perhatikan gambar berikut.\nGambar tersebut menunjukkan menu . . . .',
      imageUrl: '/soal-img/inf_b3_menu_wordart.jpg',
      options: [],
      correctAnswer: 'wordart | word art',
      explanation: 'Pilihan huruf hias bergaya A A A A tersebut adalah menu WordArt.',
      points: 4
    },
    {
      type: 'short',
      stem: 'Contoh program untuk menulis adalah . . . .',
      imageUrl: '',
      options: [],
      correctAnswer: 'microsoft word | word | wordpad | notepad | ms word',
      explanation: 'Program pengolah kata untuk menulis contohnya Microsoft Word atau WordPad.',
      points: 4
    },
    {
      type: 'short',
      stem: 'Contoh program untuk menggambar adalah . . . .',
      imageUrl: '',
      options: [],
      correctAnswer: 'paint | ms paint | tux paint',
      explanation: 'Program sederhana untuk menggambar di komputer contohnya Paint.',
      points: 4
    },

    // --- C. Kerjakan soal-soal berikut (16-20) ---
    {
      type: 'essay',
      stem: 'Perhatikan gambar berikut.\nApa saja kegiatan yang dapat dilakukan dengan perangkat TIK tersebut?',
      imageUrl: '/soal-img/inf_c1_hp.jpg',
      options: [],
      correctAnswer:
        'Menelpon, mengirim pesan, mencari informasi di internet, belajar online, mendengarkan musik, dan mengambil foto.',
      explanation: 'Ponsel pintar bisa digunakan untuk berkomunikasi, mencari informasi, dan belajar.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Apa yang dimaksud dengan komputer?',
      imageUrl: '',
      options: [],
      correctAnswer:
        'Komputer adalah perangkat elektronik (perangkat TIK) yang dapat digunakan untuk mengolah data, mengetik, menggambar, dan mencari informasi.',
      explanation: 'Komputer membantu manusia menyelesaikan berbagai pekerjaan dengan cepat.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Tulislah tiga kegunaan komputer.',
      imageUrl: '',
      options: [],
      correctAnswer:
        '1. Untuk menulis/mengetik teks, 2. Untuk menggambar dan mewarnai, 3. Untuk mencari informasi dan belajar.',
      explanation: 'Komputer berguna untuk menulis, menggambar, berhitung, berkomunikasi, dan belajar.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Apa saja program komputer yang kamu ketahui? Tulislah nama dan kegunaan program komputer tersebut.',
      imageUrl: '',
      options: [],
      correctAnswer:
        'Microsoft Word untuk menulis/mengetik teks, Paint untuk menggambar, dan WordArt untuk membuat tulisan hias.',
      explanation: 'Setiap program komputer memiliki kegunaan khusus sesuai kebutuhan.',
      points: 4
    },
    {
      type: 'essay',
      stem: 'Bagaimana cara menggunakan perangkat TIK dengan baik?',
      imageUrl: '',
      options: [],
      correctAnswer:
        'Menggunakan perangkat TIK seperlunya (tidak berlebihan), duduk tegak dengan jarak mata aman, dan menggunakan internet dengan bimbingan orang tua.',
      explanation: 'Menggunakan perangkat TIK secara bijak menjaga kesehatan mata dan tubuh.',
      points: 4
    },

    // --- Soal HOTS (Higher Order Thinking Skills) (21-26) ---
    {
      type: 'essay',
      stem: 'Hani membuat karya berikut ("Hujan di Laut") menggunakan komputer.\nMenurutmu, apa program yang digunakan Hani untuk mengetik?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Microsoft Word (atau WordPad)',
      explanation: 'Teks cerita "Awan tampak kelabu..." diketik menggunakan program pengolah kata Microsoft Word.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Perhatikan karya Hani ("Hujan di Laut").\nMenurutmu, apa yang digunakan Hani untuk menulis judul?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'WordArt',
      explanation: 'Judul "Hujan di Laut" berwarna biru dengan efek bayangan dibuat menggunakan WordArt.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Perhatikan karya Hani ("Hujan di Laut").\nMenurutmu, apa program yang digunakan Hani untuk menggambar?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Paint',
      explanation: 'Gambar perahu layar, awan, hujan, dan laut dibuat dengan program Paint.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Perhatikan karya Hani ("Hujan di Laut").\nMenurutmu, apa yang digunakan Hani untuk membuat garis-garis hujan?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Ikon Line (garis lurus) pada program Paint',
      explanation: 'Ikon Line digunakan untuk menggambar garis-garis lurus seperti rintik hujan.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Perhatikan karya Hani ("Hujan di Laut").\nMenurutmu, apa yang digunakan Hani untuk membuat lengkungan ombak?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Ikon Curve (garis lengkung) pada program Paint',
      explanation: 'Ikon Curve digunakan untuk membuat bentuk garis melengkung seperti ombak.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Perhatikan karya Hani ("Hujan di Laut").\nJika kamu ingin membuat karya seperti Hani, apa saja program yang akan kamu gunakan?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer:
        'Paint untuk menggambar pemandangan, Microsoft Word untuk mengetik teks/puisi, dan WordArt untuk menghias judul.',
      explanation: 'Karya tersebut memadukan gambar dari Paint serta teks dan WordArt dari Microsoft Word.',
      points: 5
    }
  ];

  informatikaQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_inf_b2_${idx + 1}`,
      quizId: INFORMATIKA_BAB2_ID,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: q.imageUrl || '',
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.type === 'essay' ? 90 : 45,
      diagramHint: ''
    });
  });

  saveStore();
}
