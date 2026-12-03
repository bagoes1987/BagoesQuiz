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

const BUILTIN_IDS = [
  'quiz_hadis_sd2',
  'quiz_sas_hadist_sd2',
  'quiz_informatika_bab2_sd2',
  'quiz_ttq_part1_sd2',
  'quiz_ttq_part2_sd2',
  'quiz_arab_buah_sd2',
  'quiz_arab_warna_sd2',
  'quiz_biologi_sma_x'
];

let builtinQuizzesSnapshot = [];
let builtinQuestionsSnapshot = [];
let lastHydratedAt = 0;
let activeHydrationPromise = null;
let lastSyncPromise = Promise.resolve();

export async function ensureRemoteHydrated({ force = false } = {}) {
  if (!REDIS_URL || !REDIS_TOKEN) return;
  if (!force && lastHydratedAt > 0 && Date.now() - lastHydratedAt < 400) return;
  if (activeHydrationPromise) return activeHydrationPromise;

  activeHydrationPromise = (async () => {
    try {
      // Wait for any local in-flight Redis write before reading remote state
      await lastSyncPromise.catch(() => {});

      const res = await fetch(`${REDIS_URL}/get/${encodeURIComponent(REDIS_STORE_KEY)}`, {
        headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
      });
      if (!res.ok) return;
      const json = await res.json();
      if (!json?.result) return;
      const remote = JSON.parse(json.result);
      if (remote && typeof remote === 'object') {
        const builtinQuizzes =
          builtinQuizzesSnapshot.length > 0
            ? builtinQuizzesSnapshot
            : store.quizzes.filter((q) => BUILTIN_IDS.includes(q.id));
        const builtinQuestions =
          builtinQuestionsSnapshot.length > 0
            ? builtinQuestionsSnapshot
            : store.questions.filter((q) => BUILTIN_IDS.includes(q.quizId));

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
        lastHydratedAt = Date.now();
      }
    } catch {
      // ignore remote hydration failure and continue with local store
    } finally {
      activeHydrationPromise = null;
    }
  })();

  return activeHydrationPromise;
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
    lastSyncPromise = lastSyncPromise
      .catch(() => {})
      .then(() =>
        fetch(`${REDIS_URL}/set/${encodeURIComponent(REDIS_STORE_KEY)}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${REDIS_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(serialized)
        })
      )
      .then(() => {
        lastHydratedAt = Date.now();
      })
      .catch(() => {});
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

function normalizeForMatch(str) {
  return String(str ?? '')
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    .replace(/['"`’‘]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const ESSAY_STOPWORDS = new Set([
  'dan', 'atau', 'yang', 'untuk', 'adalah', 'yaitu', 'dengan', 'pada', 'dari', 'dalam',
  'karena', 'jika', 'agar', 'supaya', 'dapat', 'bisa', 'seperti', 'secara', 'contoh',
  'program', 'komputer', 'perangkat', 'tik', 'warna', 'buah', 'huruf', 'arti', 'artinya',
  'bunyinya', 'bunyi', 'menurutmu', 'hani', 'membuat', 'karya', 'sebagai', 'lain', 'dll',
  'tidak', 'lebih', 'kita', 'kamu', 'anda', 'di', 'ke', 'itu', 'ini', 'nya', 'saat',
  'ketika', 'bahasa', 'arab', 'indonesia', 'latin', 'gambar', 'pada', 'oleh', 'juga',
  'tetap', 'masih', 'akan', 'harus', 'secukupnya', 'masing'
]);

function extractEssayKeywords(text) {
  const norm = normalizeForMatch(text);
  if (!norm) return [];
  const rawTokens = norm.split(' ').filter(Boolean);
  const out = [];
  for (const tok of rawTokens) {
    if (ESSAY_STOPWORDS.has(tok)) continue;
    if (/^\d+$/.test(tok)) continue;
    // Allow single-letter Arabic characters or vocalized short tokens >= 2 chars
    if (tok.length >= 2 || /[\u0600-\u06FF]/.test(tok)) {
      if (!out.includes(tok)) out.push(tok);
    }
  }
  return out;
}

const SYNONYM_GROUPS = [
  ['sholat', 'salat', 'sembahyang'],
  ['mengaji', 'ngaji', 'baca', 'membaca', 'tadarus', 'quran'],
  ['jujur', 'kejujuran', 'amanah'],
  ['berbakti', 'bakti', 'patuh', 'hormat', 'taat'],
  ['silaturahim', 'silaturahmi', 'persaudaraan'],
  ['bertakwa', 'takwa', 'taqwa'],
  ['meminta', 'minta', 'maaf', 'maap', 'memaafkan', 'berbaikan', 'baikan', 'damai'],
  ['surga', 'syurga', 'jannah'],
  ['kakek', 'nenek', 'keluarga', 'kerabat', 'saudara', 'famili'],
  ['mengunjungi', 'kunjung', 'menjenguk', 'jenguk', 'menyambung', 'sambung'],
  ['menelpon', 'menelepon', 'telepon', 'telpon', 'telfon', 'telp'],
  ['pesan', 'chat', 'wa', 'whatsapp', 'sms', 'mengetik', 'menulis', 'tulis'],
  ['ponsel', 'hp', 'handphone', 'smartphone', 'telepon'],
  ['komputer', 'pc', 'desktop'],
  ['word', 'wordpad', 'notepad'],
  ['wordart', 'hias'],
  ['paint', 'pain', 'menggambar', 'gambar'],
  ['line', 'lurus'],
  ['curve', 'lengkung', 'lengkungan', 'kurva'],
  ['internet', 'online', 'daring', 'informasi', 'belajar', 'komunikasi', 'berkomunikasi'],
  ['nginabun', 'inabun', 'anggur'],
  ['maujun', 'mauzun', 'pisang'],
  ['tufahatun', 'tufah', 'apel'],
  ['burtukolun', 'burtuqalun', 'jeruk'],
  ['tamrun', 'kurma', 'korma'],
  ['farowilatun', 'farawilah', 'stroberi', 'strawberry'],
  ['jawafatun', 'jambu'],
  ['bittikhun', 'semangka'],
  ['ananasun', 'nanas'],
  ['afukadu', 'alpukat'],
  ['manggustin', 'manggis'],
  ['tutun', 'bluberi', 'blueberry'],
  ['laymun', 'lemon'],
  ['abyadu', 'abyad', 'putih'],
  ['aswadu', 'aswad', 'hitam'],
  ['ahmaru', 'ahmar', 'merah'],
  ['azroku', 'azraq', 'biru'],
  ['ahdoru', 'akhdar', 'hijau'],
  ['asfaru', 'asfar', 'kuning'],
  ['buniyyun', 'coklat', 'cokelat'],
  ['wardiyun', 'pink'],
  ['burtukoliyyun', 'orange', 'oranye', 'jingga'],
  ['banafsajiyyun', 'ungu', 'violet'],
  ['romadiyyun', 'abu'],
  ['fathah', 'fatha'],
  ['kasroh', 'kasrah'],
  ['dhommah', 'dammah', 'dhomah'],
  ['fathatain', 'an'],
  ['kasrohtain', 'in'],
  ['dhommatain', 'un'],
  ['fertil', 'subur'],
  ['miring', 'italic'],
  ['kapital', 'besar'],
  ['antibodi', 'kekebalan', 'imun'],
  ['sabun', 'alkohol', 'sanitizer'],
  ['lipid', 'lemak', 'amplop'],
  ['asli', 'habitat', 'alamiah'],
  ['buatan', 'penangkaran'],
  ['lisis', 'pecah', 'hancur']
];

const SYNONYM_MAP = new Map();
for (const group of SYNONYM_GROUPS) {
  for (const word of group) {
    if (!SYNONYM_MAP.has(word)) SYNONYM_MAP.set(word, new Set());
    for (const peer of group) SYNONYM_MAP.get(word).add(peer);
  }
}

function bigramSimilarity(a, b) {
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3) return 0;
  const bigramsA = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }
  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const cnt = bigramsA.get(bg) || 0;
    if (cnt > 0) {
      matches++;
      bigramsA.set(bg, cnt - 1);
    }
  }
  return (2 * matches) / (a.length + b.length - 2);
}

function tokenMatchesAnswer(ansNorm, ansTokens, kw) {
  const candidates = SYNONYM_MAP.has(kw) ? Array.from(SYNONYM_MAP.get(kw)) : [kw];
  for (const cand of candidates) {
    if (ansTokens.includes(cand)) return true;
    if (cand.length >= 4 && ansNorm.includes(cand)) return true;
    if (cand.length >= 4) {
      if (
        ansTokens.some(
          (t) =>
            (Math.abs(t.length - cand.length) <= 2 && t.startsWith(cand.slice(0, cand.length - 1))) ||
            bigramSimilarity(t, cand) >= 0.72
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function evaluateEssayAnswer(question, answer) {
  const points = Number(question.points) || 10;
  const normAns = normalizeForMatch(answer);
  const normKey = normalizeForMatch(question.correctAnswer);

  if (!normAns || normAns.length < 2) {
    return { isCorrect: false, pointsAwarded: 0, needsManualGrade: false };
  }
  if (!normKey) {
    return { isCorrect: true, pointsAwarded: points, needsManualGrade: false };
  }

  if (
    normAns === normKey ||
    (normKey.length >= 4 && normAns.includes(normKey)) ||
    (normAns.length >= 4 && normKey.includes(normAns)) ||
    bigramSimilarity(normAns, normKey) >= 0.58
  ) {
    return { isCorrect: true, pointsAwarded: points, needsManualGrade: false };
  }

  // Handle "A atau B" or comma-separated options (any valid matching option counts as Benar)
  if (normKey.includes(' atau ') || normKey.includes('contoh')) {
    const parts = String(question.correctAnswer)
      .split(/\batau\b|[,/()]/i)
      .map((p) => extractEssayKeywords(p))
      .filter((kws) => kws.length > 0);
    const ansTokens = normAns.split(' ').filter(Boolean);
    for (const partKws of parts) {
      if (partKws.some((kw) => tokenMatchesAnswer(normAns, ansTokens, kw))) {
        return { isCorrect: true, pointsAwarded: points, needsManualGrade: false };
      }
    }
  }

  const keywords = extractEssayKeywords(question.correctAnswer);
  if (keywords.length === 0) {
    const ok = normAns.includes(normKey) || bigramSimilarity(normAns, normKey) >= 0.5;
    return { isCorrect: ok, pointsAwarded: ok ? points : 0, needsManualGrade: false };
  }

  const ansTokens = normAns.split(' ').filter(Boolean);
  const hits = keywords.filter((kw) => tokenMatchesAnswer(normAns, ansTokens, kw)).length;
  const ratio = hits / keywords.length;

  // Numbered multi-part prompt (e.g. "1. A, 2. B, 3. C") expects at least 2 matching items or >= 30%
  const isNumberedList = /\b1\b/.test(normKey) && /\b2\b/.test(normKey);
  const isPass = isNumberedList
    ? hits >= 2 || ratio >= 0.34
    : hits >= 1 && (keywords.length <= 4 || ratio >= 0.25 || hits >= 2);

  if (isPass) {
    return { isCorrect: true, pointsAwarded: points, needsManualGrade: false };
  }

  return { isCorrect: false, pointsAwarded: 0, needsManualGrade: false };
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
    const normAns = normalizeForMatch(answer);
    const ansTokens = normAns.split(' ').filter(Boolean);
    const accepted = String(question.correctAnswer ?? '')
      .split(/[|,;/]/)
      .map((s) => normalizeForMatch(s))
      .filter(Boolean);
    const isCorrect =
      accepted.includes(normAns) ||
      accepted.some(
        (acc) =>
          (acc.length >= 4 && (normAns.includes(acc) || bigramSimilarity(normAns, acc) >= 0.72)) ||
          ansTokens.some((t) => bigramSimilarity(t, acc) >= 0.75)
      );
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: false };
  }

  if (question.type === 'essay') {
    return evaluateEssayAnswer(question, answer);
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
      options: ['Mitokondria', 'Kloroplas', 'Ribosom'],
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
      options: ['Kaya', 'Bertakwa', 'Kuat'],
      correctAnswer: '1',
      explanation: 'Orang yang paling mulia di sisi Allah adalah orang yang paling bertakwa.'
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz hadis berikut:\nأَكْرَمُ النَّاسِ أَتْقَاهُمْ\nBunyi bacaan hadis di atas adalah...',
      options: [
        'Akramun naasi atqahum',
        'Ittaqullaha wa shilu',
        'Alhamdulillahi rabbil alamin'
      ],
      correctAnswer: '0',
      explanation: 'Lafadz أَكْرَمُ النَّاسِ أَتْقَاهُمْ dibaca Akramun naasi atqahum.'
    },
    {
      type: 'mcq',
      stem: 'Lanjutan dari bacaan hadis "Akramun naasi ..." adalah...',
      options: ['Arhaamakum', 'Atqahum', 'Ittaqullaha'],
      correctAnswer: '1',
      explanation: 'Bunyi lengkapnya adalah Akramun naasi atqahum.'
    },
    {
      type: 'mcq',
      stem: 'Arti dari hadis "Akramun naasi atqahum" adalah: "Orang yang paling mulia adalah orang yang paling..."',
      options: ['Banyak mainannya', 'Cepat larinya', 'Bertakwa'],
      correctAnswer: '2',
      explanation: 'Atqahum artinya orang yang paling bertakwa.'
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang orang paling mulia diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Ibnu Asakir', 'HR. Muslim'],
      correctAnswer: '0',
      explanation: 'Hadis Akramun naasi atqahum diriwayatkan oleh Imam Bukhari (HR. Bukhari).'
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan anak kelas 2 SD yang bertakwa kepada Allah adalah...',
      options: [
        'Malas berdoa sebelum belajar',
        'Rajin salat dan berkata jujur',
        'Suka mengganggu teman di kelas'
      ],
      correctAnswer: '1',
      explanation: 'Anak yang bertakwa rajin menjalankan perintah Allah seperti salat dan berkata jujur.'
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz hadis berikut:\nاِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ\nHadis di atas mengajarkan kita tentang...',
      options: ['Kebersihan kelas', 'Silaturahim', 'Adab berpakaian'],
      correctAnswer: '1',
      explanation: 'Hadis tersebut memerintahkan kita bertakwa kepada Allah dan menyambung tali silaturahim.'
    },
    {
      type: 'mcq',
      stem: 'Bunyi bacaan dari lafadz اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ adalah...',
      options: [
        'Akramun naasi atqahum',
        'Ittaqullaha wa shilu arhaamakum',
        'Bismillahi majreha wa mursaha'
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
        'Tidurlah tepat waktu'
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
        'Kebersihan itu sebagian dari iman'
      ],
      correctAnswer: '1',
      explanation: 'Ittaqullaha wa shilu arhaamakum artinya Bertakwalah kepada Allah dan sambunglah tali silaturahmi.'
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang silaturahim diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Tirmidzi', 'HR. Ibnu Asakir'],
      correctAnswer: '2',
      explanation: 'Hadis Ittaqullaha wa shilu arhaamakum diriwayatkan oleh HR. Ibnu Asakir.'
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan menyambung tali silaturahmi yang baik adalah...',
      options: [
        'Mengunjungi kakek dan nenek dengan sopan',
        'Bermusuhan dengan teman sebangku',
        'Tidak mau menyapa saudara saat bertemu'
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
      options: ['Orang paling mulia', 'Memutus silaturahim', 'Adab makan'],
      correctAnswer: '0',
      explanation: 'Hadis Akramun naasi atqahum menjelaskan tentang orang yang paling mulia di sisi Allah.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz berikut:\nأَكْرَمُ النَّاسِ أَتْقَاهُمْ\nBacaan lafadz di atas adalah...',
      options: [
        'Ittaqullaha wa shilu arhaamakum',
        'Laa yadkhulul jannata qaati\'u rahim',
        'Akramun naasi atqahum'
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
        'اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ'
      ],
      correctAnswer: '1',
      explanation: 'Tulisan Arab Akramun naasi atqahum adalah أَكْرَمُ النَّاسِ أَتْقَاهُمْ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lanjutan hadis "Akramun naasi ..." adalah...',
      options: ['arhaamakum', 'qaati\'u rahim', 'atqahum'],
      correctAnswer: '2',
      explanation: 'Bunyi lengkapnya adalah Akramun naasi atqahum.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "akramun" adalah...',
      options: ['Paling mulia', 'Paling kuat', 'Paling pintar'],
      correctAnswer: '0',
      explanation: 'Kata akramun artinya paling mulia.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "an-naas" adalah...',
      options: ['Surga', 'Manusia', 'Saudara'],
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
        'Orang yang paling mulia adalah orang yang paling bertakwa'
      ],
      correctAnswer: '2',
      explanation: 'Akramun naasi atqahum artinya Orang yang paling mulia adalah orang yang paling bertakwa.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang orang paling mulia diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Ibnu Asakir', 'HR. Tirmidzi'],
      correctAnswer: '0',
      explanation: 'Hadis tentang orang paling mulia diriwayatkan oleh HR. Bukhari.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Menurut hadis, seseorang menjadi mulia di sisi Allah karena...',
      options: ['Hartanya banyak', 'Wajahnya cantik atau tampan', 'Takwanya'],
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
        'Rajin salat dan berbakti kepada orang tua'
      ],
      correctAnswer: '2',
      explanation: 'Rajin salat dan berbakti kepada orang tua adalah ciri anak yang bertakwa.',
      points: 2
    },

    // --- Hadis 2: Silaturahim (11-20) ---
    {
      type: 'mcq',
      stem: 'Hadis "Ittaqullaha wa shilu arhaamakum" menjelaskan tentang...',
      options: ['Orang paling mulia', 'Silaturahim', 'Memutus silaturahim'],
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
        'Laa yadkhulul jannata qaati\'u rahim'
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
        'اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ',
        'اَلْحَمْدُ لِلّٰهِ رَبِّ الْعٰلَمِيْنَ'
      ],
      correctAnswer: '1',
      explanation: 'Tulisan Arab Ittaqullaha wa shilu arhaamakum adalah اِتَّقُوا اللّٰهَ وَصِلُوْا أَرْحَامَكُمْ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lanjutan hadis "Ittaqullaha wa shilu ..." adalah...',
      options: ['atqahum', 'al-jannata', 'arhaamakum'],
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
        'Masuklah ke surga'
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
        'Dan sambunglah tali silaturahim'
      ],
      correctAnswer: '2',
      explanation: 'Wa shilu arhaamakum artinya dan sambunglah tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti hadis "Ittaqullaha wa shilu arhaamakum" adalah...',
      options: [
        'Bertakwalah kepada Allah dan sambunglah tali silaturahim',
        'Orang yang paling mulia adalah orang yang paling bertakwa',
        'Tidak akan masuk surga orang yang memutus tali silaturahim'
      ],
      correctAnswer: '0',
      explanation: 'Arti lengkapnya adalah Bertakwalah kepada Allah dan sambunglah tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang silaturahim diriwayatkan oleh...',
      options: ['HR. Bukhari', 'HR. Muslim', 'HR. Ibnu Asakir'],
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
        'Bermain bersama'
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
        'Bermusuhan'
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
        'Memutus silaturahim',
        'Menyambung silaturahim'
      ],
      correctAnswer: '1',
      explanation: 'Hadis ini menjelaskan larangan dan bahaya memutus tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafadz berikut:\nلَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ\nBacaan lafadz di atas adalah...',
      options: [
        'Akramun naasi atqahum',
        'Laa yadkhulul jannata qaati\'u rahim',
        'Ittaqullaha wa shilu arhaamakum'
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
        'لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ'
      ],
      correctAnswer: '2',
      explanation: 'Tulisan Arabnya adalah لَا يَدْخُلُ الْجَنَّةَ قَاطِعُ رَحِمٍ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lanjutan hadis "Laa yadkhulul jannata ..." adalah...',
      options: ['qaati\'u rahim', 'atqahum', 'arhaamakum'],
      correctAnswer: '0',
      explanation: "Bunyi lengkapnya adalah Laa yadkhulul jannata qaati'u rahim.",
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti kata "al-jannata" adalah...',
      options: ['Neraka', 'Surga', 'Rumah'],
      correctAnswer: '1',
      explanation: 'Al-jannata artinya surga.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Arti "qaati\'u rahim" adalah...',
      options: [
        'Orang yang paling bertakwa',
        'Orang yang memutus tali silaturahim',
        'Orang yang menyambung silaturahim'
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
        'Tidak akan masuk surga orang yang memutus tali silaturahim'
      ],
      correctAnswer: '2',
      explanation: 'Artinya Tidak akan masuk surga orang yang memutus tali silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang memutus tali silaturahim diriwayatkan oleh...',
      options: ['HR. Bukhari dan Muslim', 'HR. Ibnu Asakir', 'HR. Abu Dawud'],
      correctAnswer: '0',
      explanation: 'Hadis memutus tali silaturahim diriwayatkan oleh HR. Bukhari dan Muslim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Contoh perbuatan memutus tali silaturahim adalah...',
      options: [
        'Menjenguk saudara yang sakit',
        'Tidak mau menyapa saudara karena marah',
        'Saling memaafkan'
      ],
      correctAnswer: '1',
      explanation: 'Mendiamkan dan tidak mau menyapa saudara karena marah dapat memutus silaturahim.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Doni bertengkar dengan sepupunya. Agar tidak memutus silaturahim, sebaiknya Doni...',
      options: [
        'Diam dan tidak mau bertemu lagi',
        'Segera meminta maaf dan berbaikan',
        'Membalas dengan marah'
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
      'Latihan Ulangan Bab 2 Informatika (Persis Buku): Bagian A (1–10), Bagian B (1–5), Bagian C (1–5), dan Soal HOTS Hujan di Laut (1–6).',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const informatikaQuestions = [
    // --- A. Pilihlah jawaban yang tepat (1-10) ---
    {
      type: 'mcq',
      stem: 'A. Pilihlah jawaban yang tepat.\n1. Perhatikan gambar di samping.\nPerangkat TIK tersebut berguna untuk . . . .',
      imageUrl: '/soal-img/inf_a1_tv.jpg',
      options: ['mendapatkan informasi', 'mengetik pesan', 'menggambar'],
      correctAnswer: '0',
      explanation: 'Televisi adalah perangkat TIK yang berguna untuk mendapatkan informasi.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '2. Perhatikan gambar berikut.\nAyah berbelanja online menggunakan . . . .',
      imageUrl: '/soal-img/inf_a2_komputer.jpg',
      options: ['komputer meja', 'ponsel pintar', 'laptop'],
      correctAnswer: '0',
      explanation: 'Pada gambar terlihat Ayah menggunakan komputer meja.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '3. Perangkat TIK yang dapat terhubung dengan internet adalah . . . .',
      imageUrl: '/soal-img/inf_a3_opsi.jpg',
      options: ['Gambar a', 'Gambar b', 'Gambar c'],
      correctAnswer: '1',
      explanation: 'Ponsel pintar (Gambar b) adalah perangkat TIK yang dapat terhubung dengan internet.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '4. Contoh program pengolah gambar adalah . . . .',
      imageUrl: '',
      options: ['Paint', 'WordArt', 'Microsoft Word'],
      correctAnswer: '0',
      explanation: 'Paint adalah contoh program pengolah gambar.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '5. Perhatikan tulisan berikut.\nTeks tersebut dibuat menggunakan . . . .',
      imageUrl: '/soal-img/inf_a5_wordart.jpg',
      options: ['Paint', 'WordArt', 'WordPad'],
      correctAnswer: '1',
      explanation: 'Tulisan hias "Informatika" tersebut dibuat menggunakan WordArt.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '6. Perhatikan gambar berikut.\nGambar tersebut menunjukkan tampilan depan program . . . .',
      imageUrl: '/soal-img/inf_a6_paint.jpg',
      options: ['Microsoft Word', 'WordArt', 'Paint'],
      correctAnswer: '2',
      explanation: 'Gambar tersebut menunjukkan tampilan depan program Paint.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '7. Untuk menyimpan gambar, kita dapat menggunakan perintah . . . .',
      imageUrl: '',
      options: ['Save', 'Open', 'Insert'],
      correctAnswer: '0',
      explanation: 'Untuk menyimpan gambar, kita menggunakan perintah Save.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '8. Perhatikan gambar berikut.\nUntuk membuat lengkungan seperti yang ditunjukkan anak panah, kita dapat menggunakan . . . .',
      imageUrl: '/soal-img/inf_a8_perahu.jpg',
      options: ['Line', 'Oval', 'Curve'],
      correctAnswer: '2',
      explanation: 'Untuk membuat lengkungan pada Paint, kita menggunakan ikon Curve.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '9. Cara menggunakan perangkat TIK dengan baik, yaitu . . . .',
      imageUrl: '',
      options: [
        'bermain game sepanjang hari',
        'tidak menggunakan perangkat TIK sama sekali',
        'menggunakan internet dengan bimbingan orang tua'
      ],
      correctAnswer: '2',
      explanation: 'Cara menggunakan perangkat TIK dengan baik yaitu menggunakan internet dengan bimbingan orang tua.',
      points: 4
    },
    {
      type: 'mcq',
      stem: '10. Cara merawat perangkat TIK yang benar, yaitu . . . .',
      imageUrl: '',
      options: [
        'membersihkan keyboard',
        'menyalakan komputer terus-menerus',
        'membiarkan laptop terkena makanan dan minuman'
      ],
      correctAnswer: '0',
      explanation: 'Cara merawat perangkat TIK yang benar yaitu membersihkan keyboard.',
      points: 4
    },

    // --- B. Isilah dengan jawaban yang tepat (1-5) ---
    {
      type: 'short',
      stem: 'B. Isilah dengan jawaban yang tepat.\n1. Perangkat TIK seperti pada gambar di samping disebut . . . .',
      imageUrl: '/soal-img/inf_b1_laptop.jpg',
      options: [],
      correctAnswer: 'laptop | notebook',
      explanation: 'Perangkat TIK seperti pada gambar disebut laptop.',
      points: 4
    },
    {
      type: 'short',
      stem: '2. Internet dapat digunakan untuk . . . .',
      imageUrl: '',
      options: [],
      correctAnswer: 'berkomunikasi | mencari informasi | belajar | bertukar pesan | komunikasi | mencari data',
      explanation: 'Internet dapat digunakan untuk berkomunikasi, mencari informasi, dan belajar.',
      points: 4
    },
    {
      type: 'short',
      stem: '3. Perhatikan gambar berikut.\nGambar tersebut menunjukkan menu . . . .',
      imageUrl: '/soal-img/inf_b3_menu_wordart.jpg',
      options: [],
      correctAnswer: 'wordart | word art',
      explanation: 'Gambar tersebut menunjukkan menu WordArt.',
      points: 4
    },
    {
      type: 'short',
      stem: '4. Contoh program untuk menulis adalah . . . .',
      imageUrl: '',
      options: [],
      correctAnswer: 'microsoft word | word | wordpad | notepad | ms word',
      explanation: 'Contoh program untuk menulis adalah Microsoft Word (atau WordPad).',
      points: 4
    },
    {
      type: 'short',
      stem: '5. Contoh program untuk menggambar adalah . . . .',
      imageUrl: '',
      options: [],
      correctAnswer: 'paint | ms paint | tux paint',
      explanation: 'Contoh program untuk menggambar adalah Paint.',
      points: 4
    },

    // --- C. Kerjakan soal-soal berikut (1-5) ---
    {
      type: 'essay',
      stem: 'C. Kerjakan soal-soal berikut.\n1. Perhatikan gambar berikut.\nApa saja kegiatan yang dapat dilakukan dengan perangkat TIK tersebut?',
      imageUrl: '/soal-img/inf_c1_hp.jpg',
      options: [],
      correctAnswer:
        'Menelpon, mengirim pesan, mencari informasi di internet, belajar online, mendengarkan musik, dan mengambil foto.',
      explanation: 'Ponsel pintar dapat digunakan untuk berkomunikasi, mencari informasi, dan belajar.',
      points: 4
    },
    {
      type: 'essay',
      stem: '2. Apa yang dimaksud dengan komputer?',
      imageUrl: '',
      options: [],
      correctAnswer:
        'Komputer adalah perangkat elektronik (perangkat TIK) yang dapat digunakan untuk mengolah data, mengetik, menggambar, dan mencari informasi.',
      explanation: 'Komputer adalah alat elektronik untuk mengolah data dan membantu pekerjaan.',
      points: 4
    },
    {
      type: 'essay',
      stem: '3. Tulislah tiga kegunaan komputer.',
      imageUrl: '',
      options: [],
      correctAnswer:
        '1. Untuk menulis/mengetik teks, 2. Untuk menggambar dan mewarnai, 3. Untuk mencari informasi dan belajar.',
      explanation: 'Komputer berguna untuk menulis, menggambar, berhitung, berkomunikasi, dan belajar.',
      points: 4
    },
    {
      type: 'essay',
      stem: '4. Apa saja program komputer yang kamu ketahui? Tulislah nama dan kegunaan program komputer tersebut.',
      imageUrl: '',
      options: [],
      correctAnswer:
        'Microsoft Word untuk menulis/mengetik teks, Paint untuk menggambar, dan WordArt untuk membuat tulisan hias.',
      explanation: 'Setiap program komputer memiliki kegunaan masing-masing, seperti Microsoft Word untuk menulis dan Paint untuk menggambar.',
      points: 4
    },
    {
      type: 'essay',
      stem: '5. Bagaimana cara menggunakan perangkat TIK dengan baik?',
      imageUrl: '',
      options: [],
      correctAnswer:
        'Menggunakan perangkat TIK seperlunya (tidak berlebihan), duduk tegak dengan jarak mata aman, dan menggunakan internet dengan bimbingan orang tua.',
      explanation: 'Gunakan perangkat TIK secukupnya dan gunakan internet dengan bimbingan orang tua.',
      points: 4
    },

    // --- Soal HOTS (Higher Order Thinking Skills) (1-6) ---
    {
      type: 'essay',
      stem: 'Soal HOTS (Higher Order Thinking Skills)\nHani membuat karya berikut menggunakan komputer.\n1. Menurutmu, apa program yang digunakan Hani untuk mengetik?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Microsoft Word (atau WordPad)',
      explanation: 'Teks cerita "Awan tampak kelabu..." diketik menggunakan Microsoft Word.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Soal HOTS — Hani membuat karya berikut menggunakan komputer.\n2. Menurutmu, apa yang digunakan Hani untuk menulis judul?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'WordArt',
      explanation: 'Judul "Hujan di Laut" dibuat menggunakan WordArt.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Soal HOTS — Hani membuat karya berikut menggunakan komputer.\n3. Menurutmu, apa program yang digunakan Hani untuk menggambar?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Paint',
      explanation: 'Gambar perahu di laut dan awan hujan dibuat menggunakan program Paint.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Soal HOTS — Hani membuat karya berikut menggunakan komputer.\n4. Menurutmu, apa yang digunakan Hani untuk membuat garis-garis hujan?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Ikon Line (garis lurus) pada program Paint',
      explanation: 'Garis-garis hujan dibuat menggunakan ikon Line.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Soal HOTS — Hani membuat karya berikut menggunakan komputer.\n5. Menurutmu, apa yang digunakan Hani untuk membuat lengkungan ombak?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer: 'Ikon Curve (garis lengkung) pada program Paint',
      explanation: 'Lengkungan ombak dibuat menggunakan ikon Curve.',
      points: 3
    },
    {
      type: 'essay',
      stem: 'Soal HOTS — Hani membuat karya berikut menggunakan komputer.\n6. Jika kamu ingin membuat karya seperti Hani, apa saja program yang akan kamu gunakan?',
      imageUrl: '/soal-img/inf_hots_karya.jpg',
      options: [],
      correctAnswer:
        'Paint untuk menggambar pemandangan, Microsoft Word untuk mengetik teks/puisi, dan WordArt untuk menghias judul.',
      explanation: 'Program yang digunakan adalah Paint, Microsoft Word, dan WordArt.',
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

const TTQ_PART1_ID = 'quiz_ttq_part1_sd2';
if (!store.quizzes.some((q) => q.id === TTQ_PART1_ID)) {
  const now = new Date(Date.now() + 3000).toISOString();
  store.quizzes.unshift({
    id: TTQ_PART1_ID,
    title: 'Soal TTQ Part 1',
    subject: 'TTQ (Tahsin & Tahfidz Al-Quran)',
    grade: 'Kelas 2 SD',
    description:
      'SAS Ganjil TTQ Part 1 (20 Pilihan Ganda & 5 Esai): Makhorijul Huruf, Harokat Tunggal, Menyambung Huruf Hijaiyah, dan Surat An-Naas.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const ttqPart1Questions = [
    // --- Kisi 1: Huruf Hijaiyah, Makhorijul Huruf & Harokat (1-12) ---
    {
      type: 'mcq',
      stem: 'Apa arti dari makhorijul huruf?',
      options: [
        'Tempat-tempat keluarnya huruf hijaiyah saat diucapkan',
        'Tanda baca panjang dan pendek dalam Al-Quran',
        'Jumlah seluruh ayat dalam surat pendek'
      ],
      correctAnswer: '0',
      explanation: 'Sesuai catatan, makhorijul huruf adalah tempat-tempat keluarnya huruf hijaiyah saat diucapkan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf hijaiyah yang keluar dari rongga mulut dan rongga tenggorokan adalah...',
      options: ['ب ، م ، و ، ف', 'اَ ، يِ ، وُ', 'ق ، ك'],
      correctAnswer: '1',
      explanation: 'Huruf mad (اَ ، يِ ، وُ) keluar dari rongga mulut dan rongga tenggorokan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Empat huruf hijaiyah yang tempat keluarnya di bibir adalah...',
      options: ['ب ، م ، و ، ف', 'ت ، ث ، ج ، ح', 'ق ، ك ، ل ، ن'],
      correctAnswer: '0',
      explanation: 'Huruf yang keluar dari bibir adalah Ba (ب), Mim (م), Wawu (و), dan Fa (ف).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf hijaiyah yang keluar dari pangkal tenggorokan adalah...',
      options: ['ح dan ع', 'خ dan غ', 'هـ dan ء'],
      correctAnswer: '2',
      explanation: 'Dari pangkal tenggorokan keluar huruf Ha (هـ) dan Hamzah (ء).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf ح (ha) dan ع (ain) tempat keluarnya berada di...',
      options: ['Bibir', 'Pangkal lidah', 'Tengah tenggorokan'],
      correctAnswer: '2',
      explanation: 'Huruf ح dan ع keluar dari tengah tenggorokan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf hijaiyah yang keluar dari ujung tenggorokan adalah...',
      options: ['هـ dan ء', 'ح dan ع', 'خ dan غ'],
      correctAnswer: '2',
      explanation: 'Huruf Kha (خ) dan Ghain (غ) keluar dari ujung tenggorokan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bunyi dengung (اَلْغُنَّةُ / ghunnah) tempat keluarnya berasal dari...',
      options: ['Rongga hidung', 'Tengah lidah', 'Sisi lidah'],
      correctAnswer: '0',
      explanation: 'Al-ghunnah atau bunyi dengung keluar dari rongga hidung.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tanda harokat fathah ( ـَ ) menghasilkan bunyi vokal...',
      options: ['i', 'u', 'a'],
      correctAnswer: '2',
      explanation: 'Harokat fathah (garis miring di atas huruf) berbunyi a.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Harokat yang berbunyi "i" dan diletakkan di bawah huruf disebut...',
      options: ['Fathah', 'Kasroh', 'Dhommah'],
      correctAnswer: '1',
      explanation: 'Kasroh ( ـِ ) berbunyi i, sedangkan dhommah ( ـُ ) berbunyi u.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Harokat dhommah ( ـُ ) berbunyi "u". Jika ditulis berharokat dhommatain ( ـٌ ), maka bunyinya menjadi...',
      options: ['an', 'in', 'un'],
      correctAnswer: '2',
      explanation: 'Fathatain berbunyi an, kasrohtain berbunyi in, dan dhommatain berbunyi un.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan huruf terpisah berikut:\nرَ - فَ - عَ\nJika disambung, penulisan yang benar adalah...',
      options: ['رَفَعَ', 'رَفَغَ', 'زَفَعَ'],
      correctAnswer: '0',
      explanation: 'Huruf Ra tidak bisa menyambung ke kiri, sedangkan Fa dan Ain bersambung menjadi رَفَعَ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan huruf terpisah berikut:\nخَ - لَ - قَ\nJika disambung, kata tersebut dibaca...',
      options: ['Rafa a', 'Khalaqa', 'Alafa'],
      correctAnswer: '1',
      explanation: 'خَ - لَ - قَ disambung menjadi خَلَقَ dan dibaca Khalaqa.',
      points: 3
    },

    // --- Kisi 2: Surat-surat Pendek (Surat An-Naas & Pengantar Al-'Adiyat) (13-20) ---
    {
      type: 'mcq',
      stem: 'Perhatikan ayat ke-1 Surat An-Naas berikut:\nقُلْ أَعُوذُ بِرَبِّ النَّاسِ\nBacaan ayat di atas adalah...',
      options: [
        'Malikin naas',
        'Ilaahin naas',
        'Qul a uudzu birabbin naas'
      ],
      correctAnswer: '2',
      explanation: 'Ayat pertama Surat An-Naas berbunyi Qul a uudzu birabbin naas.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lanjutan ayat setelah "قُلْ أَعُوذُ بِرَبِّ النَّاسِ" dalam Surat An-Naas adalah...',
      options: [
        'مَلِكِ النَّاسِ',
        'إِلٰهِ النَّاسِ',
        'مِنَ الْجِنَّةِ وَالنَّاسِ'
      ],
      correctAnswer: '0',
      explanation: 'Ayat ke-2 Surat An-Naas adalah مَلِكِ النَّاسِ (Malikin naas).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bunyi ayat ke-3 Surat An-Naas:\nإِلٰهِ النَّاسِ\nAyat tersebut dibaca...',
      options: ['Malikin naas', 'Ilaahin naas', 'Birabbin naas'],
      correctAnswer: '1',
      explanation: 'إِلٰهِ النَّاسِ dibaca Ilaahin naas.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lanjutan potongan ayat Surat An-Naas berikut:\nمِنْ شَرِّ الْوَسْوَاسِ ...',
      options: ['النَّاسِ', 'صُدُورِ النَّاسِ', 'الْخَنَّاسِ'],
      correctAnswer: '2',
      explanation: 'Ayat ke-4 Surat An-Naas berbunyi مِنْ شَرِّ الْوَسْوَاسِ الْخَنَّاسِ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Surat An-Naas terdiri atas berapa ayat?',
      options: ['4 ayat', '5 ayat', '6 ayat'],
      correctAnswer: '2',
      explanation: 'Surat An-Naas terdiri atas 6 ayat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kata "النَّاسِ" (An-Naas) artinya...',
      options: ['Malaikat', 'Manusia', 'Langit'],
      correctAnswer: '1',
      explanation: 'An-Naas artinya manusia.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan ayat ke-1 Surat Al-Adiyat berikut:\nوَالْعَادِيَاتِ ضَبْحًا\nBacaan ayat di atas adalah...',
      options: [
        'Fal muuriyaati qadhan',
        'Fal mughiiraati shubhan',
        'Wal aadiyaati dhabhan'
      ],
      correctAnswer: '2',
      explanation: 'Ayat pertama Surat Al-Adiyat berbunyi Wal aadiyaati dhabhan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lanjutan ayat Surat Al-Adiyat setelah "وَالْعَادِيَاتِ ضَبْحًا" adalah...',
      options: [
        'فَالْمُورِيَاتِ قَدْحًا',
        'فَالْمُغِيرَاتِ صُبْحًا',
        'فَأَثَرْنَ بِهِ نَقْعًا'
      ],
      correctAnswer: '0',
      explanation: 'Ayat ke-2 Surat Al-Adiyat berbunyi فَالْمُورِيَاتِ قَدْحًا (Fal muuriyaati qadhan).',
      points: 3
    },

    // --- 5 Soal Esai Part 1 (21-25) ---
    {
      type: 'essay',
      stem: 'Apa yang dimaksud dengan makhorijul huruf?',
      options: [],
      correctAnswer: 'Tempat-tempat keluarnya huruf hijaiyah saat diucapkan.',
      explanation: 'Makhorijul huruf adalah tempat keluarnya bunyi huruf hijaiyah ketika dilafalkan.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 4 huruf hijaiyah yang tempat keluarnya di bibir!',
      options: [],
      correctAnswer: 'ب (Ba), م (Mim), و (Wawu), dan ف (Fa).',
      explanation: 'Keempat huruf bibir tersebut adalah Ba, Mim, Wawu, dan Fa.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan nama 3 harokat tunggal beserta bunyi vokalnya masing-masing!',
      options: [],
      correctAnswer: '1. Fathah bunyinya a, 2. Kasroh bunyinya i, 3. Dhommah bunyinya u.',
      explanation: 'Tiga harokat tunggal yaitu fathah (a), kasroh (i), dan dhommah (u).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sambungkan huruf-huruf berikut menjadi kata bersambung atau tuliskan cara bacanya:\n1. رَ - فَ - عَ\n2. خَ - لَ - قَ',
      options: [],
      correctAnswer: '1. رَفَعَ (Rafa a), 2. خَلَقَ (Khalaqa).',
      explanation: 'Huruf terpisah tersebut disambung menjadi رَفَعَ dan خَلَقَ.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bunyi bacaan latin ayat ke-1 sampai ayat ke-3 Surat An-Naas!',
      options: [],
      correctAnswer: '1. Qul a uudzu birabbin naas, 2. Malikin naas, 3. Ilaahin naas.',
      explanation: 'Tiga ayat pertama Surat An-Naas adalah Qul a uudzu birabbin naas, Malikin naas, dan Ilaahin naas.',
      points: 8
    }
  ];

  ttqPart1Questions.forEach((q, idx) => {
    store.questions.push({
      id: `q_ttq1_${idx + 1}`,
      quizId: TTQ_PART1_ID,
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

const TTQ_PART2_ID = 'quiz_ttq_part2_sd2';
if (!store.quizzes.some((q) => q.id === TTQ_PART2_ID)) {
  const now = new Date(Date.now() + 4000).toISOString();
  store.quizzes.unshift({
    id: TTQ_PART2_ID,
    title: 'Soal TTQ Part 2',
    subject: 'TTQ (Tahsin & Tahfidz Al-Quran)',
    grade: 'Kelas 2 SD',
    description:
      'SAS Ganjil TTQ Part 2 (20 Pilihan Ganda & 5 Esai): Makhorijul Huruf Lidah, Harokat Tanwin/Sukun/Mad, serta Surat Al-Adiyat & An-Naas.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const ttqPart2Questions = [
    // --- Kisi 1: Makhorijul Huruf Lidah, Tanwin, Sukun & Bacaan (1-12) ---
    {
      type: 'mcq',
      stem: 'Huruf hijaiyah yang keluar dari pangkal lidah adalah...',
      options: ['ق dan ك', 'ج dan ش', 'ض dan ل'],
      correctAnswer: '0',
      explanation: 'Dari pangkal lidah keluar huruf Qaf (ق) dan Kaf (ك).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tiga huruf hijaiyah yang keluar dari tengah lidah adalah...',
      options: ['ق ، ك ، ل', 'ج ، ش ، ي', 'ب ، م ، ف'],
      correctAnswer: '1',
      explanation: 'Huruf yang keluar dari tengah lidah adalah Jim (ج), Syin (ش), dan Ya (ي).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf ض (Dhad) keluar dari bagian lidah mana?',
      options: ['Pangkal lidah', 'Tengah lidah', 'Sisi lidah'],
      correctAnswer: '2',
      explanation: 'Sesuai catatan makhorijul huruf, huruf ض keluar dari sisi lidah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf hijaiyah yang keluar dari ujung sisi lidah adalah...',
      options: ['ل (Lam)', 'ض (Dhad)', 'ق (Qaf)'],
      correctAnswer: '0',
      explanation: 'Huruf Lam (ل) keluar dari ujung sisi lidah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Huruf ن (Nun) pada catatan makhorijul huruf keluar dari...',
      options: ['Pangkal lidah', 'Ujung lidah', 'Bibir'],
      correctAnswer: '1',
      explanation: 'Huruf Nun (ن) keluar dari ujung lidah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata dari catatan berikut:\nعَمَلًا\nKata berharokat fathatain tersebut dibaca...',
      options: ['Amalun', 'Amalin', 'Amalan'],
      correctAnswer: '2',
      explanation: 'Akhiran ـًا adalah fathatain yang berbunyi an, sehingga dibaca Amalan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata dari catatan berikut:\nلَهَبٍ\nKata berharokat kasrohtain tersebut dibaca...',
      options: ['Lahaban', 'Lahabin', 'Lahabi'],
      correctAnswer: '1',
      explanation: 'Akhiran ـٍ adalah kasrohtain yang berbunyi in, sehingga dibaca Lahabin.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata dari catatan berikut:\nرُسُلٌ\nKata berharokat dhommatain tersebut dibaca...',
      options: ['Rusulun', 'Rusulan', 'Rusulin'],
      correctAnswer: '0',
      explanation: 'رُسُلٌ berharokat dhommah, dhommah, dhommatain sehingga dibaca Rusulun.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Manakah kata di bawah ini yang menggunakan harokat fathatain (bunyi "an")?',
      options: ['نَفَرٌ', 'عَلَقٍ', 'حَسَنًا'],
      correctAnswer: '2',
      explanation: 'Kata حَسَنًا (Hasanan) diakhiri harokat fathatain yang berbunyi an.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata berharokat sukun dari catatan berikut:\nسَوْفَ - كَيْدَ\nKedua kata tersebut dibaca...',
      options: [
        'Saufa - Kaida',
        'Saufun - Kaidin',
        'Sifa - Kuda'
      ],
      correctAnswer: '0',
      explanation: 'Wawu sukun pada سَوْفَ dibaca saufa, dan ya sukun pada كَيْدَ dibaca kaida.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan bacaan berikut:\nقَالَ نَعَمْ\nBacaan dua kata di atas adalah...',
      options: ['Qaala na am', 'Qaluu na am', 'Qaala minhum'],
      correctAnswer: '0',
      explanation: 'قَالَ نَعَمْ dibaca Qaala na am (dengan huruf mim sukun di akhir).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata berharokat panjang berikut:\nعَالِمُونَ\nBacaan kata di atas adalah...',
      options: ['Alimun', 'Aalimuuna', 'Saalimuuna'],
      correctAnswer: '1',
      explanation: 'عَالِمُونَ memiliki mad alif dan wawu sukun sehingga dibaca Aalimuuna.',
      points: 3
    },

    // --- Kisi 2: Surat-surat Pendek (Surat Al-Adiyat & An-Naas) (13-20) ---
    {
      type: 'mcq',
      stem: 'Perhatikan ayat ke-3 Surat Al-Adiyat berikut:\nفَالْمُغِيرَاتِ صُبْحًا\nBacaan ayat di atas adalah...',
      options: [
        'Fal muuriyaati qadhan',
        'Fal mughiiraati shubhan',
        'Fa atsarna bihi naq an'
      ],
      correctAnswer: '1',
      explanation: 'Ayat ke-3 Surat Al-Adiyat berbunyi Fal mughiiraati shubhan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lanjutan ayat ke-4 Surat Al-Adiyat berikut adalah:\nفَأَثَرْنَ بِهِ ...',
      options: ['ضَبْحًا', 'قَدْحًا', 'نَقْعًا'],
      correctAnswer: '2',
      explanation: 'Ayat ke-4 Surat Al-Adiyat berbunyi فَأَثَرْنَ بِهِ نَقْعًا (Fa atsarna bihi naq an).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bunyi bacaan ayat ke-5 Surat Al-Adiyat:\nفَوَسَطْنَ بِهِ جَمْعًا\nAyat tersebut dibaca...',
      options: [
        'Fa wasathna bihi jam an',
        'Fa atsarna bihi naq an',
        'Wal aadiyaati dhabhan'
      ],
      correctAnswer: '0',
      explanation: 'فَوَسَطْنَ بِهِ جَمْعًا dibaca Fa wasathna bihi jam an.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lanjutan ayat ke-6 Surat Al-Adiyat berikut adalah:\nإِنَّ الْإِنْسَانَ لِرَبِّهِ ...',
      options: ['لَكَنُودٌ', 'لَشَهِيدٌ', 'لَشَدِيدٌ'],
      correctAnswer: '0',
      explanation: 'Ayat ke-6 Surat Al-Adiyat berbunyi إِنَّ الْإِنْسَانَ لِرَبِّهِ لَكَنُودٌ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan bacaan berikut:\nبِسْمِ اللّٰهِ الرَّحْمٰنِ الرَّحِيْمِ\nKalimat mulia di atas disebut bacaan...',
      options: ['Hamdalah', 'Basmalah', 'Takbir'],
      correctAnswer: '1',
      explanation: 'Bismillaahirrahmaanirrahiim adalah bacaan Basmalah yang dibaca sebelum memulai surat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Ayat ke-5 Surat An-Naas berbunyi:\nالَّذِي يُوَسْوِسُ فِي صُدُورِ ...',
      options: ['الْخَنَّاسِ', 'النَّاسِ', 'الْجِنَّةِ'],
      correctAnswer: '1',
      explanation: 'Ayat ke-5 Surat An-Naas berbunyi الَّذِي يُوَسْوِسُ فِي صُدُورِ النَّاسِ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Ayat ke-6 (ayat terakhir) dari Surat An-Naas adalah...',
      options: [
        'مَلِكِ النَّاسِ',
        'إِلٰهِ النَّاسِ',
        'مِنَ الْجِنَّةِ وَالنَّاسِ'
      ],
      correctAnswer: '2',
      explanation: 'Surat An-Naas ditutup dengan ayat ke-6: مِنَ الْجِنَّةِ وَالنَّاسِ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bunyi bacaan latin dari ayat "مِنَ الْجِنَّةِ وَالنَّاسِ" adalah...',
      options: [
        'Minal jinnati wan naas',
        'Min syarril waswaasil khannaas',
        'Alladzii yuwaswisu fii shuduurin naas'
      ],
      correctAnswer: '0',
      explanation: 'مِنَ الْجِنَّةِ وَالنَّاسِ dibaca Minal jinnati wan naas.',
      points: 3
    },

    // --- 5 Soal Esai Part 2 (21-25) ---
    {
      type: 'essay',
      stem: 'Sebutkan huruf hijaiyah yang keluar dari:\n1. Pangkal lidah\n2. Tengah lidah',
      options: [],
      correctAnswer: '1. Pangkal lidah: ق dan ك. 2. Tengah lidah: ج ، ش ، ي.',
      explanation: 'Pangkal lidah menghasilkan huruf Qaf dan Kaf; tengah lidah menghasilkan Jim, Syin, dan Ya.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 macam harokat tanwin beserta bunyinya masing-masing!',
      options: [],
      correctAnswer: '1. Fathatain bunyinya an, 2. Kasrohtain bunyinya in, 3. Dhommatain bunyinya un.',
      explanation: 'Tiga harokat tanwin adalah fathatain (an), kasrohtain (in), dan dhommatain (un).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan cara membaca kata-kata bertanwin berikut dengan huruf Latin:\n1. رُسُلٌ\n2. حَسَنًا\n3. لَهَبٍ',
      options: [],
      correctAnswer: '1. Rusulun, 2. Hasanan, 3. Lahabin.',
      explanation: 'Dhommatain dibaca un, fathatain dibaca an, dan kasrohtain dibaca in.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bunyi bacaan latin ayat ke-1 sampai ayat ke-3 Surat Al-Adiyat!',
      options: [],
      correctAnswer: '1. Wal aadiyaati dhabhan, 2. Fal muuriyaati qadhan, 3. Fal mughiiraati shubhan.',
      explanation: 'Tiga ayat pertama Surat Al-Adiyat: Wal aadiyaati dhabhan, Fal muuriyaati qadhan, Fal mughiiraati shubhan.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Lengkapilah bunyi bacaan ayat Surat An-Naas berikut dengan huruf Latin:\n1. Min syarril waswaasil ...\n2. Minal jinnati ...',
      options: [],
      correctAnswer: '1. Khannaas (Min syarril waswaasil khannaas), 2. Wan naas (Minal jinnati wan naas).',
      explanation: 'Lanjutan ayat ke-4 adalah khannaas dan lanjutan ayat ke-6 adalah wan naas.',
      points: 8
    }
  ];

  ttqPart2Questions.forEach((q, idx) => {
    store.questions.push({
      id: `q_ttq2_${idx + 1}`,
      quizId: TTQ_PART2_ID,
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

const ARAB_BUAH_ID = 'quiz_arab_buah_sd2';
if (!store.quizzes.some((q) => q.id === ARAB_BUAH_ID)) {
  const now = new Date(Date.now() + 5000).toISOString();
  store.quizzes.unshift({
    id: ARAB_BUAH_ID,
    title: 'Soal Bahasa Arab Nama Buah',
    subject: 'Bahasa Arab',
    grade: 'Kelas 2 SD',
    description:
      'SAS Ganjil Bahasa Arab Bab 1 (20 Pilihan Ganda & 5 Esai): 15 Kosakata Nama-nama Buah dalam Bahasa Arab.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const arabBuahQuestions = [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari buah "Pisang"?',
      options: ['Maujun (مَوْزٌ)', 'Tufahatun (تُفَّاحَةٌ)', 'Burtukolun (بُرْتُقَالٌ)'],
      correctAnswer: '0',
      explanation: 'Pisang dalam bahasa Arab adalah Maujun (مَوْزٌ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari buah "Apel"?',
      options: ['Bittikhun (بِطِّيخٌ)', 'Tufahatun (تُفَّاحَةٌ)', 'Jawafatun (جَوَّافَةٌ)'],
      correctAnswer: '1',
      explanation: 'Apel dalam bahasa Arab adalah Tufahatun (تُفَّاحَةٌ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari buah "Jeruk"?',
      options: ['Laymun (لَيْمُونٌ)', 'Ananasun (أَنَانَاسٌ)', 'Burtukolun (بُرْتُقَالٌ)'],
      correctAnswer: '2',
      explanation: 'Jeruk dalam bahasa Arab adalah Burtukolun (بُرْتُقَالٌ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari buah "Semangka"?',
      options: ['Bittikhun (بِطِّيخٌ)', 'Tutun (تُوتٌ)', 'Afukadu (أَفُوكَادُو)'],
      correctAnswer: '0',
      explanation: 'Semangka dalam bahasa Arab adalah Bittikhun (بِطِّيخٌ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari buah "Mangga"?',
      options: ['Manggustin (مَانْغُوسْتِين)', 'Manja (مَنْجَا)', 'Maujun (مَوْزٌ)'],
      correctAnswer: '1',
      explanation: 'Mangga dalam bahasa Arab adalah Manja (مَنْجَا).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari buah "Jambu Biji"?',
      options: ['Farowilatun (فَرَاوِلَةٌ)', 'Tufahatun (تُفَّاحَةٌ)', 'Jawafatun (جَوَّافَةٌ)'],
      correctAnswer: '2',
      explanation: 'Jambu Biji dalam bahasa Arab adalah Jawafatun (جَوَّافَةٌ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nتَمْرٌ\nKata "Tamrun" artinya buah...',
      options: ['Pepaya', 'Apel', 'Kurma'],
      correctAnswer: '2',
      explanation: 'Tamrun (تَمْرٌ) artinya Kurma.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nفَرَاوِلَةٌ\nKata "Farowilatun" artinya buah...',
      options: ['Stroberi', 'Bluberi', 'Lemon'],
      correctAnswer: '0',
      explanation: 'Farowilatun (فَرَاوِلَةٌ) artinya Stroberi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nأَنَانَاسٌ\nKata "Ananasun" artinya buah...',
      options: ['Alpukat', 'Nanas', 'Manggis'],
      correctAnswer: '1',
      explanation: 'Ananasun (أَنَانَاسٌ) artinya Nanas.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nعِنَبٌ\nKata "Nginabun" (عِنَبٌ) artinya buah...',
      options: ['Semangka', 'Mangga', 'Anggur'],
      correctAnswer: '2',
      explanation: 'عِنَبٌ (Nginabun / Inabun) artinya Anggur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nأَفُوكَادُو\nKata "Afukadu" artinya buah...',
      options: ['Alpukat', 'Pepaya', 'Kurma'],
      correctAnswer: '0',
      explanation: 'Afukadu (أَفُوكَادُو) artinya Alpukat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nمَانْغُوسْتِين\nKata "Manggustin" artinya buah...',
      options: ['Mangga', 'Manggis', 'Jambu Biji'],
      correctAnswer: '1',
      explanation: 'Manggustin (مَانْغُوسْتِين) artinya Manggis.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nتُوتٌ\nKata "Tutun" artinya buah...',
      options: ['Stroberi', 'Bluberi', 'Jeruk'],
      correctAnswer: '1',
      explanation: 'Tutun (تُوتٌ) artinya Bluberi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nلَيْمُونٌ\nKata "Laymun" artinya buah...',
      options: ['Apel', 'Lemon', 'Pisang'],
      correctAnswer: '1',
      explanation: 'Laymun (لَيْمُونٌ) artinya Lemon.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kosakata berikut:\nبَابَايَا\nKata "Papaya" artinya buah...',
      options: ['Pepaya', 'Nanas', 'Alpukat'],
      correctAnswer: '0',
      explanation: 'Papaya (بَابَايَا) artinya Pepaya.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Manakah tulisan Arab yang benar untuk buah "Apel" (Tufahatun)?',
      options: ['تُفَّاحَةٌ', 'مَوْزٌ', 'تَمْرٌ'],
      correctAnswer: '0',
      explanation: 'Apel (Tufahatun) ditulis تُفَّاحَةٌ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Manakah tulisan Arab yang benar untuk buah "Pisang" (Maujun)?',
      options: ['بُرْتُقَالٌ', 'مَوْزٌ', 'مَنْجَا'],
      correctAnswer: '1',
      explanation: 'Pisang (Maujun) ditulis مَوْزٌ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Manakah tulisan Arab yang benar untuk buah "Semangka" (Bittikhun)?',
      options: ['جَوَّافَةٌ', 'فَرَاوِلَةٌ', 'بِطِّيخٌ'],
      correctAnswer: '2',
      explanation: 'Semangka (Bittikhun) ditulis بِطِّيخٌ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Manakah tulisan Arab yang benar untuk buah "Kurma" (Tamrun)?',
      options: ['أَنَانَاسٌ', 'تَمْرٌ', 'مَوْزٌ'],
      correctAnswer: '1',
      explanation: 'Kurma (Tamrun) ditulis تَمْرٌ.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Buah kecil berwarna ungu gelap atau merah, kulitnya manis asam, dan bahasa Arabnya "Nginabun" (عِنَبٌ) adalah...',
      options: ['Anggur', 'Stroberi', 'Jeruk'],
      correctAnswer: '0',
      explanation: 'Nginabun (عِنَبٌ) adalah buah Anggur.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Tuliskan arti dari nama-nama buah berikut:\n1. Maujun (مَوْزٌ)\n2. Tufahatun (تُفَّاحَةٌ)\n3. Bittikhun (بِطِّيخٌ)',
      options: [],
      correctAnswer: '1. Maujun = Pisang, 2. Tufahatun = Apel, 3. Bittikhun = Semangka.',
      explanation: 'Maujun berarti pisang, Tufahatun berarti apel, dan Bittikhun berarti semangka.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bahasa Arab (huruf Latin) dari buah-buah berikut:\n1. Jeruk\n2. Kurma\n3. Stroberi',
      options: [],
      correctAnswer: '1. Jeruk = Burtukolun, 2. Kurma = Tamrun, 3. Stroberi = Farowilatun.',
      explanation: 'Jeruk = Burtukolun, Kurma = Tamrun, dan Stroberi = Farowilatun.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa arti dari kosakata berikut?\n1. Jawafatun (جَوَّافَةٌ)\n2. Nginabun (عِنَبٌ)',
      options: [],
      correctAnswer: '1. Jawafatun = Jambu Biji, 2. Nginabun = Anggur.',
      explanation: 'Jawafatun adalah Jambu Biji dan Nginabun (عِنَبٌ) adalah Anggur.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 nama buah lain dalam bahasa Arab (huruf Latin) beserta artinya sesuai catatanmu!',
      options: [],
      correctAnswer: 'Contoh: Papaya = Pepaya, Manja = Mangga, Ananasun = Nanas, Tutun = Bluberi, Laymun = Lemon.',
      explanation: 'Semua kosakata buah dari 15 daftar di catatan benar.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Buah apakah dalam bahasa Indonesia yang bahasa Arabnya:\n1. Afukadu\n2. Manggustin\n3. Laymun',
      options: [],
      correctAnswer: '1. Afukadu = Alpukat, 2. Manggustin = Manggis, 3. Laymun = Lemon.',
      explanation: 'Afukadu berarti alpukat, Manggustin berarti manggis, dan Laymun berarti lemon.',
      points: 8
    }
  ];

  arabBuahQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_arab_buah_${idx + 1}`,
      quizId: ARAB_BUAH_ID,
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

const ARAB_WARNA_ID = 'quiz_arab_warna_sd2';
if (!store.quizzes.some((q) => q.id === ARAB_WARNA_ID)) {
  const now = new Date(Date.now() + 6000).toISOString();
  store.quizzes.unshift({
    id: ARAB_WARNA_ID,
    title: 'Soal Bahasa Arab Jenis Warna',
    subject: 'Bahasa Arab',
    grade: 'Kelas 2 SD',
    description:
      'SAS Ganjil Bahasa Arab Bab 2 (20 Pilihan Ganda & 5 Esai): 11 Jenis-jenis Warna dalam Bahasa Arab (Alwaanun).',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const arabWarnaQuestions = [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Perhatikan judul materi berikut:\nأَلْوَانٌ\nKata "Alwaanun" artinya...',
      options: ['Macam-macam warna', 'Nama-nama buah', 'Nama-nama hari'],
      correctAnswer: '0',
      explanation: 'Alwaanun (أَلْوَانٌ) artinya macam-macam warna.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Putih"?',
      options: ['Aswadu (أَسْوَدُ)', 'Abyadu (أَبْيَضُ)', 'Ahmaru (أَحْمَرُ)'],
      correctAnswer: '1',
      explanation: 'Putih dalam bahasa Arab adalah Abyadu (أَبْيَضُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Hitam"?',
      options: ['Aswadu (أَسْوَدُ)', 'Azroku (أَزْرَقُ)', 'Ahdoru (أَخْضَرُ)'],
      correctAnswer: '0',
      explanation: 'Hitam dalam bahasa Arab adalah Aswadu (أَسْوَدُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Merah"?',
      options: ['Asfaru (أَصْفَرُ)', 'Wardiyun (وَرْدِيٌّ)', 'Ahmaru (أَحْمَرُ)'],
      correctAnswer: '2',
      explanation: 'Merah dalam bahasa Arab adalah Ahmaru (أَحْمَرُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Biru"?',
      options: ['Ahdoru (أَخْضَرُ)', 'Azroku (أَزْرَقُ)', 'Abyadu (أَبْيَضُ)'],
      correctAnswer: '1',
      explanation: 'Biru dalam bahasa Arab adalah Azroku (أَزْرَقُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Hijau"?',
      options: ['Ahdoru (أَخْضَرُ)', 'Ahmaru (أَحْمَرُ)', 'Burtukoliyyun (بُرْتُقَالِيٌّ)'],
      correctAnswer: '0',
      explanation: 'Hijau dalam bahasa Arab adalah Ahdoru (أَخْضَرُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Kuning"?',
      options: ['Azroku (أَزْرَقُ)', 'Asfaru (أَصْفَرُ)', 'Abyadu (أَبْيَضُ)'],
      correctAnswer: '1',
      explanation: 'Kuning dalam bahasa Arab adalah Asfaru (أَصْفَرُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Coklat"?',
      options: ['Wardiyun (وَرْدِيٌّ)', 'Banafsajiyyun (بَنَفْسَجِيٌّ)', 'Buniyyun (بُنِّيٌّ)'],
      correctAnswer: '2',
      explanation: 'Coklat dalam bahasa Arab adalah Buniyyun (بُنِّيٌّ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Pink" (Merah Muda)?',
      options: ['Wardiyun (وَرْدِيٌّ)', 'Ahmaru (أَحْمَرُ)', 'Burtukoliyyun (بُرْتُقَالِيٌّ)'],
      correctAnswer: '0',
      explanation: 'Pink dalam bahasa Arab adalah Wardiyun (وَرْدِيٌّ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Orange" (Oranye / Jingga)?',
      options: ['Buniyyun (بُنِّيٌّ)', 'Burtukoliyyun (بُرْتُقَالِيٌّ)', 'Asfaru (أَصْفَرُ)'],
      correctAnswer: '1',
      explanation: 'Orange dalam bahasa Arab adalah Burtukoliyyun (بُرْتُقَالِيٌّ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Ungu"?',
      options: ['Romadiyyun (رَمَادِيٌّ)', 'Wardiyun (وَرْدِيٌّ)', 'Banafsajiyyun (بَنَفْسَجِيٌّ)'],
      correctAnswer: '2',
      explanation: 'Ungu dalam bahasa Arab adalah Banafsajiyyun (بَنَفْسَجِيٌّ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apa bahasa Arab dari warna "Abu-abu"?',
      options: ['Abyadu (أَبْيَضُ)', 'Aswadu (أَسْوَدُ)', 'Romadiyyun (رَمَادِيٌّ)'],
      correctAnswer: '2',
      explanation: 'Abu-abu dalam bahasa Arab adalah Romadiyyun (رَمَادِيٌّ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata berikut:\nأَحْمَرُ\nKata "Ahmaru" berarti warna...',
      options: ['Merah', 'Putih', 'Kuning'],
      correctAnswer: '0',
      explanation: 'Ahmaru (أَحْمَرُ) artinya Merah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata berikut:\nأَزْرَقُ\nKata "Azroku" berarti warna...',
      options: ['Hitam', 'Biru', 'Coklat'],
      correctAnswer: '1',
      explanation: 'Azroku (أَزْرَقُ) artinya Biru.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata berikut:\nأَخْضَرُ\nKata "Ahdoru" berarti warna...',
      options: ['Orange', 'Pink', 'Hijau'],
      correctAnswer: '2',
      explanation: 'Ahdoru (أَخْضَرُ) artinya Hijau.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan kata berikut:\nأَصْفَرُ\nKata "Asfaru" berarti warna...',
      options: ['Merah', 'Biru', 'Kuning'],
      correctAnswer: '2',
      explanation: 'Asfaru (أَصْفَرُ) artinya Kuning.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Warna bendera Indonesia adalah Merah dan Putih. Dalam bahasa Arab, Merah dan Putih adalah...',
      options: [
        'Ahmaru dan Abyadu',
        'Aswadu dan Azroku',
        'Ahdoru dan Asfaru'
      ],
      correctAnswer: '0',
      explanation: 'Merah adalah Ahmaru (أَحْمَرُ) dan Putih adalah Abyadu (أَبْيَضُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Daun di pohon biasanya berwarna hijau. Bahasa Arab warna hijau adalah...',
      options: ['Asfaru', 'Ahdoru', 'Azroku'],
      correctAnswer: '1',
      explanation: 'Hijau bahasa Arabnya adalah Ahdoru (أَخْضَرُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Langit yang cerah pada siang hari berwarna biru. Bahasa Arab warna biru adalah...',
      options: ['Abyadu', 'Aswadu', 'Azroku'],
      correctAnswer: '2',
      explanation: 'Biru bahasa Arabnya adalah Azroku (أَزْرَقُ).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Buah pisang yang sudah matang biasanya berwarna kuning. Bahasa Arab warna kuning adalah...',
      options: ['Asfaru', 'Burtukoliyyun', 'Buniyyun'],
      correctAnswer: '0',
      explanation: 'Kuning bahasa Arabnya adalah Asfaru (أَصْفَرُ).',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Tuliskan arti dari warna-warna berikut dalam bahasa Indonesia:\n1. Abyadu\n2. Aswadu\n3. Ahmaru',
      options: [],
      correctAnswer: '1. Abyadu = Putih, 2. Aswadu = Hitam, 3. Ahmaru = Merah.',
      explanation: 'Abyadu artinya putih, Aswadu artinya hitam, dan Ahmaru artinya merah.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bahasa Arab (huruf Latin) dari warna-warna berikut:\n1. Biru\n2. Hijau\n3. Kuning',
      options: [],
      correctAnswer: '1. Biru = Azroku, 2. Hijau = Ahdoru, 3. Kuning = Asfaru.',
      explanation: 'Biru = Azroku, Hijau = Ahdoru, dan Kuning = Asfaru.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa arti dari warna-warna berikut?\n1. Buniyyun\n2. Wardiyun\n3. Romadiyyun',
      options: [],
      correctAnswer: '1. Buniyyun = Coklat, 2. Wardiyun = Pink, 3. Romadiyyun = Abu-abu.',
      explanation: 'Buniyyun berarti coklat, Wardiyun berarti pink, dan Romadiyyun berarti abu-abu.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bahasa Arab (huruf Latin) dari warna:\n1. Orange\n2. Ungu',
      options: [],
      correctAnswer: '1. Orange = Burtukoliyyun, 2. Ungu = Banafsajiyyun.',
      explanation: 'Orange = Burtukoliyyun dan Ungu = Banafsajiyyun.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan warna bendera Indonesia (Merah dan Putih) dalam bahasa Arab (huruf Latin)!',
      options: [],
      correctAnswer: 'Ahmaru (Merah) dan Abyadu (Putih).',
      explanation: 'Merah dalam bahasa Arab adalah Ahmaru dan Putih adalah Abyadu.',
      points: 8
    }
  ];

  arabWarnaQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_arab_warna_${idx + 1}`,
      quizId: ARAB_WARNA_ID,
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

const BIOLOGI_X_ID = 'quiz_biologi_sma_x';
if (!store.quizzes.some((q) => q.id === BIOLOGI_X_ID)) {
  const now = new Date(Date.now() + 6000).toISOString();
  store.quizzes.unshift({
    id: BIOLOGI_X_ID,
    title: 'latihan Biologi Kelas X',
    subject: 'Biologi',
    grade: 'Kelas X SMA',
    description:
      'Latihan Persiapan Ujian Biologi SMA Kelas X sesuai 14 Poin Kisi-Kisi (25 Pilihan Ganda A-C & 5 Esai): Keanekaragaman Hayati, Klasifikasi, Virus, dan Protokol Kesehatan.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const biologiXQuestions = [
    // --- 25 Pilihan Ganda (A-C) x 2 poin = 50 ---
    {
      type: 'mcq',
      stem: 'Variasi kelapa gading, kelapa hijau, dan kelapa kopyor merupakan contoh keanekaragaman hayati tingkat...',
      options: ['Gen', 'Jenis (spesies)', 'Ekosistem'],
      correctAnswer: '0',
      explanation: 'Ketiga variasi kelapa tersebut masih berada dalam satu spesies yang sama sehingga menunjukkan keanekaragaman tingkat gen.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Harimau, singa, macan tutul, dan kucing rumah berada dalam satu famili Felidae. Variasi antarhewan tersebut termasuk keanekaragaman tingkat...',
      options: ['Gen', 'Jenis (spesies)', 'Ekosistem'],
      correctAnswer: '1',
      explanation: 'Variasi antarspesies berbeda dalam satu famili atau genus yang sama (seperti Felidae atau Fabaceae) merupakan keanekaragaman tingkat jenis.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Dua individu dikelompokkan dalam satu spesies yang sama apabila mampu melakukan perkawinan secara alami (interbreeding) dan menghasilkan keturunan yang...',
      options: ['Steril (mandul)', 'Fertil (subur)', 'Hibrida'],
      correctAnswer: '1',
      explanation: 'Syarat utama satu spesies adalah kemiripan ciri morfologi, anatomi, fisiologi, serta mampu kawin alami dan menghasilkan keturunan fertil (mampu berkembang biak kembali).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pasangan hewan endemik Indonesia beserta daerah asalnya yang tepat adalah...',
      options: [
        'Badak bercula satu (Rhinoceros sondaicus) di Ujung Kulon, Banten',
        'Anoa (Bubalus depressicornis) di Kalimantan',
        'Jalak Bali (Leucopsar rothschildi) di Papua'
      ],
      correctAnswer: '0',
      explanation: 'Badak bercula satu adalah fauna endemik Ujung Kulon, Banten; Anoa berasal dari Sulawesi; dan Jalak Bali berasal dari Bali.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tumbuhan endemik khas Bengkulu yang terkenal sebagai bunga padma raksasa memiliki nama ilmiah...',
      options: [
        'Amorphophallus titanum',
        'Rafflesia arnoldii',
        'Coelogyne pandurata'
      ],
      correctAnswer: '1',
      explanation: 'Padma raksasa di Bengkulu adalah Rafflesia arnoldii, sedangkan Amorphophallus titanum adalah bunga bangkai raksasa di Sumatra dan Coelogyne pandurata adalah anggrek hitam Kalimantan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Apabila satu spesies predator puncak endemik mengalami kepunahan di habitat aslinya, dampak langsung terhadap rantai makanan adalah...',
      options: [
        'Populasi mangsanya meningkat tak terkendali dan keseimbangan ekosistem terganggu',
        'Keanekaragaman plasma nutfah bertambah pesat',
        'Daya lenting lingkungan menjadi lebih kuat terhadap perubahan iklim'
      ],
      correctAnswer: '0',
      explanation: 'Kepunahan spesies memutus jaring-jaring makanan: populasi mangsa meledak dan keseimbangan serta daya lenting lingkungan menurun.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kepunahan spesies endemik mengakibatkan hilangnya informasi genetik unik yang tidak dapat digantikan oleh spesies lain. Dampak tersebut dikenal sebagai...',
      options: [
        'Hilangnya plasma nutfah (sumber daya genetik)',
        'Meningkatnya penyerbukan alami',
        'Terjadinya suksesi primer'
      ],
      correctAnswer: '0',
      explanation: 'Hilangnya spesies endemik berarti hilangnya plasma nutfah atau sumber daya genetik unik secara permanen.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ekosistem perairan dangkal dan jernih dengan suhu 25–30 °C yang didominasi hewan karang (Cnidaria) bersimbiosis dengan alga Zooxanthellae adalah...',
      options: ['Ekosistem mangrove', 'Ekosistem pantai', 'Ekosistem terumbu karang'],
      correctAnswer: '2',
      explanation: 'Terumbu karang berada di laut dangkal jernih hangat agar cahaya matahari menembus dasar bagi simbiosis karang dan alga Zooxanthellae.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tumbuhan pada ekosistem mangrove (seperti Rhizophora dan Avicennia) beradaptasi pada tanah berlumpur miskin oksigen dengan memiliki...',
      options: [
        'Daun berduri untuk mengurangi penguapan',
        'Akar napas (pneumatofor) dan akar tunjang',
        'Tumbuhan epifit dan kanopi sangat rapat'
      ],
      correctAnswer: '1',
      explanation: 'Tumbuhan mangrove hidup di air payau dengan tanah miskin oksigen sehingga memiliki akar napas (pneumatofor) dan akar tunjang.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ekosistem yang ditandai curah hujan sangat tinggi (> 2.000 mm/tahun), berkanopi rapat, dasar hutan lembap, serta banyak tumbuhan epifit (anggrek) dan liana (rotan) adalah...',
      options: ['Hutan hujan tropis', 'Savana (sabana)', 'Ekosistem pantai'],
      correctAnswer: '0',
      explanation: 'Hutan hujan tropis memiliki keanekaragaman hayati tertinggi dengan curah hujan > 2.000 mm/tahun, kanopi rapat, epifit, dan liana.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Berdasarkan Garis Wallace dan Weber, fauna Indonesia Tipe Peralihan (Wallacea) mencakup wilayah Sulawesi, Nusa Tenggara, dan Maluku bagian barat. Contoh hewannya adalah...',
      options: [
        'Gajah sumatra, harimau sumatra, orangutan',
        'Anoa, babirusa, komodo, maleo, tarsius',
        'Kanguru pohon, kasuari, burung cenderawasih'
      ],
      correctAnswer: '1',
      explanation: 'Anoa, babirusa, komodo, maleo, dan tarsius adalah fauna endemik khas zona Peralihan (Wallacea).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hewan berkantung seperti kanguru pohon dan walabi serta burung berwarna cerah seperti cenderawasih dan kasuari merupakan ciri khas zona biogeografi...',
      options: [
        'Tipe Asiatis (Oriental)',
        'Tipe Peralihan (Wallacea)',
        'Tipe Australis'
      ],
      correctAnswer: '2',
      explanation: 'Zona Australis meliputi Papua dan Kepulauan Aru dengan ciri mamalia berkantung serta burung berwarna cerah seperti cenderawasih dan kasuari.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Flora Indonesia Dataran Sunda (Sumatra, Jawa, Kalimantan) didominasi oleh pohon berkayu keras dari famili...',
      options: ['Dipterocarpaceae (meranti, keruing, kapur)', 'Eucalyptus dan sagu', 'Sabana cendana dan lontar'],
      correctAnswer: '0',
      explanation: 'Flora Dataran Sunda (Asiatis) didominasi famili Dipterocarpaceae seperti meranti, keruing, dan kapur.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kayu eboni (Diospyros celebica) dan pohon cendana (Santalum album) merupakan contoh flora khas dari zona...',
      options: [
        'Dataran Sunda (Asiatis)',
        'Daerah Peralihan (Wallacea)',
        'Dataran Sahul (Australis)'
      ],
      correctAnswer: '1',
      explanation: 'Kayu eboni, cendana, lontar, cengkih, dan pala adalah flora khas Daerah Peralihan (Wallacea), sedangkan sagu dan matoa khas Dataran Sahul.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pelestarian makhluk hidup di luar habitat aslinya melalui Kebun Raya Bogor, Taman Safari, atau Bank Biji disebut konservasi...',
      options: ['In situ', 'Ex situ', 'Reboisasi'],
      correctAnswer: '1',
      explanation: 'Konservasi Ex Situ dilakukan di luar habitat asli (seperti Kebun Raya dan Bank Biji), sedangkan In Situ langsung di habitat aslinya (seperti Taman Nasional).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Cabang ilmu biologi yang mempelajari pengelompokan dan pengkategorian makhluk hidup secara sistematis ke dalam tingkatan takson disebut...',
      options: ['Ekologi', 'Taksonomi', 'Virologi'],
      correctAnswer: '1',
      explanation: 'Ilmu yang mempelajari klasifikasi makhluk hidup ke dalam tingkatan takson disebut Taksonomi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Menurut aturan Binomial Nomenklatur yang diperkenalkan oleh Carolus Linnaeus, penulisan nama ilmiah padi yang benar saat diketik adalah...',
      options: ['oryza Sativa', 'Oryza sativa (dicetak miring)', 'ORYZA SATIVA'],
      correctAnswer: '1',
      explanation: 'Kata pertama (Genus) diawali huruf kapital, kata kedua (penunjuk spesies) huruf kecil semua, dan dicetak miring (italic) jika diketik.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Jika penunjuk spesies terdiri atas tiga kata seperti pada bunga kembang sepatu (varietas/subspesies) saat ditulis tangan, aturan yang benar adalah...',
      options: [
        'Kata kedua dan ketiga digabung atau diberi tanda hubung, serta digarisbawahi terpisah per kata',
        'Semua kata ditulis dengan huruf kapital dan tanpa garis bawah',
        'Kata pertama dan kedua digabung tanpa spasi'
      ],
      correctAnswer: '0',
      explanation: 'Pada Hibiscus rosa-sinensis, kata kedua dan ketiga dihubungkan dengan tanda hubung (atau digabung) dan digarisbawahi terpisah per kata bila ditulis tangan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Virus disebut bersifat aseluler dan merupakan parasit obligat intraseluler karena...',
      options: [
        'Memiliki dinding sel peptidoglikan dan hidup bebas di air',
        'Tidak memiliki struktur sel dan hanya dapat memperbanyak diri di dalam sel inang hidup',
        'Memiliki DNA dan RNA sekaligus di dalam inti sel sejati'
      ],
      correctAnswer: '1',
      explanation: 'Virus tidak memiliki organel sel (aseluler), hanya punya DNA saja atau RNA saja, dan di luar sel inang berbentuk kristal mati (virion).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ukuran virus sangat kecil (ultramikroskopis) sekitar 20–300 nanometer sehingga hanya dapat diamati menggunakan...',
      options: ['Lup (kaca pembesar)', 'Mikroskop cahaya biasa', 'Mikroskop elektron'],
      correctAnswer: '2',
      explanation: 'Karena berukuran 20–300 nm, struktur virus hanya dapat dilihat menggunakan mikroskop elektron.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Urutan tahapan siklus litik pada reproduksi virus yang benar adalah...',
      options: [
        'Adsorpsi – Penetrasi – Sintesis – Perakitan – Lisis',
        'Penetrasi – Adsorpsi – Pembelahan – Perakitan – Lisis',
        'Adsorpsi – Penggabungan – Pembelahan – Sintesis – Lisis'
      ],
      correctAnswer: '0',
      explanation: 'Tahapan siklus litik secara berurutan: Adsorpsi (menempel), Penetrasi (injeksi genetik), Sintesis (eklifase), Perakitan, dan Lisis (pecahnya sel inang oleh enzim lisozim).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perbedaan utama siklus lisogenik dibanding siklus litik adalah pada siklus lisogenik terjadi fase penggabungan yang membentuk...',
      options: ['Virion bebas', 'Profage (asam nukleat virus menyisip ke kromosom inang)', 'Enzim lisozim'],
      correctAnswer: '1',
      explanation: 'Pada siklus lisogenik, materi genetik virus menyisip ke kromosom sel inang membentuk profage dan ikut mengganda saat sel inang membelah tanpa langsung merusak sel.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pada struktur Bakteriofage (T4 Phage), bagian yang berfungsi mengenali reseptor serta menempel pada dinding sel bakteri adalah...',
      options: ['Kapsid kepala', 'Serabut ekor', 'Leher'],
      correctAnswer: '1',
      explanation: 'Serabut ekor bakteriofage berperan mengenali reseptor spesifik dan menempel pada dinding sel bakteri saat tahap adsorpsi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pada permukaan amplop Virus Influenza terdapat duri glikoprotein Hemaglutinin (HA) dan Neuraminidase (NA). Fungsi Hemaglutinin (HA) adalah...',
      options: [
        'Menempel pada sel saluran pernapasan inang',
        'Melindungi materi genetik DNA untai ganda',
        'Memecah dinding sel bakteri dengan lisozim'
      ],
      correctAnswer: '0',
      explanation: 'Hemaglutinin (HA) berfungsi menempel pada sel saluran pernapasan, sedangkan Neuraminidase (NA) membantu pelepasan virus baru dari sel inang.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Mencuci tangan memakai sabun minimal 20 detik atau menggunakan hand sanitizer beralkohol minimal 60% efektif mencegah penularan Virus Influenza dan SARS-CoV-2 karena...',
      options: [
        'Memperbanyak jumlah sel darah merah di kulit',
        'Merusak lapisan lipid amplop (selubung) virus sehingga virus menjadi tidak aktif',
        'Mengubah RNA virus menjadi DNA inang'
      ],
      correctAnswer: '1',
      explanation: 'Sabun dan alkohol minimal 60% bekerja melarutkan dan merusak lapisan lipid amplop pelindung luar virus.',
      points: 2
    },

    // --- 5 Soal Esai x 10 poin = 50 ---
    {
      type: 'essay',
      stem: 'Jelaskan perbedaan antara keanekaragaman tingkat gen, tingkat jenis (spesies), dan tingkat ekosistem, serta tuliskan masing-masing 1 contohnya!',
      options: [],
      correctAnswer:
        'Tingkat gen adalah variasi gen dalam satu spesies sama (contoh: kelapa gading, kelapa hijau, kelapa kopyor). Tingkat jenis adalah variasi antarspesies berbeda dalam satu famili/genus (contoh: harimau, singa, kucing dalam Felidae atau kacang tanah dan kedelai). Tingkat ekosistem adalah variasi interaksi komponen biotik dan abiotik (contoh: hutan hujan tropis, terumbu karang, savana).',
      explanation:
        'Keanekaragaman terbagi menjadi tingkat gen (dalam 1 spesies), jenis (antarspesies satu famili/genus), dan ekosistem (interaksi biotik-abiotik).',
      points: 10
    },
    {
      type: 'essay',
      stem: 'Jelaskan perbedaan konservasi In Situ dan Ex Situ beserta masing-masing 2 contohnya di Indonesia!',
      options: [],
      correctAnswer:
        'Konservasi In Situ adalah pelestarian langsung di dalam habitat aslinya tanpa memindahkannya (contoh: Taman Nasional Ujung Kulon, Taman Nasional Komodo, Cagar Alam, Suaka Margasatwa). Konservasi Ex Situ adalah pelestarian di luar habitat aslinya dengan lingkungan buatan (contoh: Kebun Raya Bogor, Taman Safari, Kebun Binatang, Bank Biji).',
      explanation:
        'In Situ menjaga organisme tetap di habitat alamiahnya, sedangkan Ex Situ memeliharanya di luar habitat asli untuk penangkaran dan edukasi.',
      points: 10
    },
    {
      type: 'essay',
      stem: 'Tuliskan 4 aturan penulisan nama ilmiah menurut sistem Binomial Nomenklatur (Carolus Linnaeus) dan perbaiki penulisan nama ilmiah harimau berikut: "panthera Tigris"!',
      options: [],
      correctAnswer:
        'Aturan Binomial Nomenklatur: 1) Terdiri atas dua kata Latin/dilatinkan, 2) Kata pertama adalah Genus diawali huruf kapital, 3) Kata kedua adalah penunjuk spesies ditulis huruf kecil semua, 4) Dicetak miring jika diketik atau digarisbawahi terpisah per kata jika ditulis tangan. Perbaikan yang benar: Panthera tigris (cetak miring atau digarisbawahi terpisah).',
      explanation:
        'Penulisan benar adalah Panthera tigris (P kapital, t kecil, cetak miring/garis bawah terpisah).',
      points: 10
    },
    {
      type: 'essay',
      stem: 'Jelaskan perbedaan utama antara Siklus Litik dan Siklus Lisogenik pada reproduksi virus, serta jelaskan peran enzim lisozim dan profage!',
      options: [],
      correctAnswer:
        'Siklus Litik berlangsung cepat dan menghancurkan (memecah/lisis) sel inang melalui tahap adsorpsi, penetrasi, sintesis, perakitan, dan lisis menggunakan enzim lisozim untuk merusak dinding sel inang. Siklus Lisogenik tidak langsung menghancurkan sel inang karena asam nukleat virus menyisip ke kromosom inang membentuk profage dan ikut tergandakan saat sel inang membelah.',
      explanation:
        'Litik memecah sel inang dengan lisozim di akhir siklus, sedangkan Lisogenik menyisipkan DNA virus menjadi profage di kromosom inang.',
      points: 10
    },
    {
      type: 'essay',
      stem: 'Sebutkan 4 langkah protokol kesehatan untuk mencegah penularan virus saluran pernapasan (seperti Influenza dan SARS-CoV-2) beserta alasan ilmiah masing-masing!',
      options: [],
      correctAnswer:
        '1. Memakai masker untuk menahan percikan droplet dan aerosol. 2. Mencuci tangan dengan sabun minimal 20 detik atau hand sanitizer alkohol minimal 60% untuk merusak lapisan lipid amplop virus. 3. Menjaga jarak aman 1–2 meter dan menghindari kerumunan guna mencegah paparan droplet saat batuk/bersin/berbicara. 4. Vaksinasi dan menjaga daya tahan tubuh untuk membentuk kekebalan spesifik (antibodi) terhadap virus.',
      explanation:
        'Protokol kesehatan memutus penularan lewat penghalang droplet (masker, jarak), perusakan amplop lipid virus (sabun/alkohol), serta pembentukan antibodi (vaksinasi).',
      points: 10
    }
  ];

  biologiXQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_bio_x_${idx + 1}`,
      quizId: BIOLOGI_X_ID,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: '',
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.type === 'essay' ? 120 : 60,
      diagramHint: ''
    });
  });

  saveStore();
}

// Capture immutable snapshots of seeded built-in quizzes & questions after initial boot seeding
builtinQuizzesSnapshot = store.quizzes.filter((q) => BUILTIN_IDS.includes(q.id));
builtinQuestionsSnapshot = store.questions.filter((q) => BUILTIN_IDS.includes(q.quizId));
