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
  'quiz_biologi_sma_x',
  'quiz_sosiologi_sma_x',
  'quiz_pancasila_bab1_p1_sd2',
  'quiz_pancasila_bab1_p2_sd2',
  'quiz_pancasila_bab2_p1_sd2',
  'quiz_pancasila_bab2_p2_sd2',
  'quiz_pai_bab2_sd2',
  'quiz_pai_bab5_sd2',
  'quiz_pai_bab6_sd2',
  'quiz_pjok_bab3_sd2',
  'quiz_mtk_bab1_sd2',
  'quiz_mtk_bab2_sd2',
  'quiz_mtk_bab4_5_sd2',
  'quiz_komering_sd2',
  'quiz_prakib_sd2',
  'quiz_inggris_p1_sd2',
  'quiz_inggris_p2_sd2'
];

const RETIRED_BUILTIN_IDS = ['quiz_pancasila_bab1_p3_sd2'];

function pruneRetiredBuiltins() {
  if (!RETIRED_BUILTIN_IDS.length) return;
  store.quizzes = store.quizzes.filter((q) => !RETIRED_BUILTIN_IDS.includes(q.id));
  store.questions = store.questions.filter((q) => !RETIRED_BUILTIN_IDS.includes(q.quizId));
}

pruneRetiredBuiltins();

let builtinQuizzesSnapshot = [];
let builtinQuestionsSnapshot = [];
let lastHydratedAt = 0;
let activeHydrationPromise = null;
let lastSyncPromise = Promise.resolve();

const SESSION_STATUS_RANK = { waiting: 0, active: 1, ended: 2 };

function mergeSessionRecord(localSes, remoteSes) {
  if (!localSes) return remoteSes;
  if (!remoteSes) return localSes;
  const localTs = Number(localSes.statusUpdatedAt) || 0;
  const remoteTs = Number(remoteSes.statusUpdatedAt) || 0;
  const localRank = SESSION_STATUS_RANK[localSes.status] ?? 0;
  const remoteRank = SESSION_STATUS_RANK[remoteSes.status] ?? 0;

  // Pick whichever has explicit newer statusUpdatedAt, while never letting 'waiting' regress 'active'/'ended'
  let winner = remoteSes;
  if (localRank > 0 && remoteRank === 0) {
    winner = localSes;
  } else if (remoteRank > 0 && localRank === 0) {
    winner = remoteSes;
  } else if (localTs > remoteTs) {
    winner = localSes;
  } else if (remoteTs > localTs) {
    winner = remoteSes;
  } else if (localRank > remoteRank) {
    winner = localSes;
  }

  return {
    ...remoteSes,
    ...localSes,
    status: winner.status,
    startedAt: winner.startedAt || localSes.startedAt || remoteSes.startedAt || null,
    endedAt: winner.status === 'ended' ? (winner.endedAt || localSes.endedAt || remoteSes.endedAt || null) : null,
    statusUpdatedAt: Math.max(localTs, remoteTs)
  };
}

function mergeById(localArr, remoteArr, mergeItem) {
  const map = new Map();
  for (const item of Array.isArray(remoteArr) ? remoteArr : []) {
    if (item?.id) map.set(item.id, item);
  }
  for (const item of Array.isArray(localArr) ? localArr : []) {
    if (!item?.id) continue;
    const existing = map.get(item.id);
    map.set(item.id, existing ? mergeItem(item, existing) : item);
  }
  return Array.from(map.values());
}

function mergeParticipantRecord(localP, remoteP) {
  const pRank = { joined: 0, working: 1, finished: 2 };
  const lRank = pRank[localP.status] ?? 0;
  const rRank = pRank[remoteP.status] ?? 0;
  const useLocal =
    lRank > rRank ||
    (lRank === rRank && (Number(localP.answeredCount) || 0) >= (Number(remoteP.answeredCount) || 0));
  return useLocal ? { ...remoteP, ...localP } : { ...localP, ...remoteP };
}

function mergeResponseRecord(localR, remoteR) {
  return String(localR.answeredAt || '') >= String(remoteR.answeredAt || '')
    ? { ...remoteR, ...localR }
    : { ...localR, ...remoteR };
}

function applyRemoteStoreMerge(remote, { preferRemoteCore = true } = {}) {
  if (!remote || typeof remote !== 'object') return;

  const builtinQuizzes =
    builtinQuizzesSnapshot.length > 0
      ? builtinQuizzesSnapshot
      : store.quizzes.filter((q) => BUILTIN_IDS.includes(q.id));
  const builtinQuestions =
    builtinQuestionsSnapshot.length > 0
      ? builtinQuestionsSnapshot
      : store.questions.filter((q) => BUILTIN_IDS.includes(q.quizId));

  store.settings = { ...store.settings, ...(remote.settings || {}) };
  if (preferRemoteCore) {
    if (Array.isArray(remote.quizzes)) store.quizzes = remote.quizzes;
    if (Array.isArray(remote.quizScans)) store.quizScans = remote.quizScans;
    if (Array.isArray(remote.questions)) store.questions = remote.questions;
    if (remote.media) store.media = remote.media;
  } else {
    store.quizzes = mergeById(store.quizzes, remote.quizzes, (l, r) =>
      String(l.updatedAt || '') >= String(r.updatedAt || '') ? l : r
    );
    store.quizScans = mergeById(store.quizScans, remote.quizScans, (l) => l);
    store.questions = mergeById(store.questions, remote.questions, (l) => l);
    store.media = { ...(remote.media || {}), ...(store.media || {}) };
  }

  store.sessions = mergeById(store.sessions, remote.sessions, mergeSessionRecord);
  store.participants = mergeById(store.participants, remote.participants, mergeParticipantRecord);
  store.responses = mergeById(store.responses, remote.responses, mergeResponseRecord);

  // Keep newly deployed built-in quizzes & remove retired ones
  pruneRetiredBuiltins();
  for (const bq of builtinQuizzes) {
    if (!store.quizzes.some((q) => q.id === bq.id)) store.quizzes.unshift(bq);
  }
  for (const bques of builtinQuestions) {
    if (!store.questions.some((q) => q.id === bques.id)) store.questions.push(bques);
  }
}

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
      applyRemoteStoreMerge(remote, { preferRemoteCore: true });
      lastHydratedAt = Date.now();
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
  const localSnapshotStr = JSON.stringify(store);
  try {
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, localSnapshotStr, 'utf8');
    fs.renameSync(tmpFile, STORE_FILE);
  } catch {
    try {
      fs.writeFileSync(STORE_FILE, localSnapshotStr, 'utf8');
    } catch {
      // ignore write errors on ephemeral edge environments
    }
  }

  if (REDIS_URL && REDIS_TOKEN) {
    lastSyncPromise = lastSyncPromise
      .catch(() => {})
      .then(async () => {
        // Merge remote concurrent writes (e.g. teacher clicking Mulai while student joins) before writing
        let payloadToSave = localSnapshotStr;
        try {
          const getRes = await fetch(`${REDIS_URL}/get/${encodeURIComponent(REDIS_STORE_KEY)}`, {
            headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
          });
          if (getRes.ok) {
            const j = await getRes.json();
            if (j?.result) {
              const remote = JSON.parse(j.result);
              applyRemoteStoreMerge(remote, { preferRemoteCore: false });
              payloadToSave = JSON.stringify(store);
            }
          }
        } catch {
          // fall back to local snapshot if GET fails
        }

        await fetch(`${REDIS_URL}/set/${encodeURIComponent(REDIS_STORE_KEY)}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${REDIS_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payloadToSave)
        });
      })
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
  ['lisis', 'pecah', 'hancur'],
  ['primer', 'agraris'],
  ['sekunder', 'industri', 'manufaktur'],
  ['tersier', 'jasa', 'perdagangan'],
  ['liberal', 'kapitalisme', 'pasar'],
  ['komando', 'terpusat', 'sosialisme'],
  ['musyawarah', 'mufakat', 'bermusyawarah', 'diskusi'],
  ['pangan', 'makanan', 'beras', 'nasi'],
  ['sandang', 'pakaian', 'baju'],
  ['siskamling', 'ronda', 'keamanan'],
  ['sukarno', 'soekarno'],
  ['tertib', 'teratur', 'rapi', 'nyaman'],
  ['sopan', 'santun']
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
      imageUrl: q.imageUrl || '',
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
      imageUrl: q.imageUrl || '',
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

const BIOLOGI_X_ID = 'quiz_biologi_sma_x';
if (!store.quizzes.some((q) => q.id === BIOLOGI_X_ID)) {
  const now = new Date(Date.now() + 6000).toISOString();
  store.quizzes.unshift({
    id: BIOLOGI_X_ID,
    title: 'latihan Biologi Kelas X',
    subject: 'Biologi',
    grade: 'Kelas X SMA',
    description:
      'Latihan Persiapan Ujian Biologi SMA Kelas X sesuai 14 Poin Kisi-Kisi (45 Pilihan Ganda A-E & 5 Esai): Keanekaragaman Hayati, Klasifikasi, Virus, dan Protokol Kesehatan.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const biologiXQuestions = [
    // --- 45 Pilihan Ganda (A-E) x 2 poin = 90 ---
    // Kisi 1: 3 Tingkat Keanekaragaman Hayati (1-4)
    {
      type: 'mcq',
      stem: 'Variasi kelapa gading, kelapa hijau, dan kelapa kopyor merupakan contoh keanekaragaman hayati tingkat...',
      options: ['Gen', 'Jenis (spesies)', 'Ekosistem', 'Populasi', 'Bioma'],
      correctAnswer: '0',
      explanation: 'Ketiga variasi kelapa tersebut berada dalam satu spesies yang sama sehingga menunjukkan keanekaragaman tingkat gen.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Mangga gadung, mangga manalagi, dan mangga harum manis memiliki perbedaan rasa, aroma, dan bentuk buah meskipun berasal dari satu spesies. Hal ini membuktikan adanya variasi...',
      options: [
        'Interaksi biotik dan abiotik',
        'Susunan gen dalam satu spesies',
        'Antarfamili tumbuhan berbiji',
        'Zona biogeografi Malesiana',
        'Komunitas klimaks daratan'
      ],
      correctAnswer: '1',
      explanation: 'Perbedaan sifat dalam satu spesies yang sama disebabkan oleh variasi susunan gen (keanekaragaman tingkat gen).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kacang tanah, kacang hijau, kacang panjang, dan kacang kedelai dikelompokkan dalam famili Fabaceae. Variasi antarspesies tersebut termasuk keanekaragaman tingkat...',
      options: ['Gen', 'Individu', 'Jenis (spesies)', 'Ekosistem', 'Takson'],
      correctAnswer: '2',
      explanation: 'Variasi antarspesies berbeda yang masih satu famili atau genus (seperti Fabaceae dan Felidae) merupakan keanekaragaman tingkat jenis.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Keanekaragaman tingkat ekosistem terbentuk akibat adanya variasi...',
      options: [
        'Warna bunga mawar merah, putih, dan kuning',
        'Susunan kromosom dalam satu individu',
        'Spesies kucing rumah dan harimau dalam satu genus',
        'Interaksi antara komunitas biotik dengan lingkungan fisiknya (abiotik)',
        'Bentuk paruh burung dalam satu populasi'
      ],
      correctAnswer: '3',
      explanation: 'Keanekaragaman tingkat ekosistem terjadi karena variasi interaksi antara komunitas makhluk hidup (biotik) dan lingkungan fisiknya (abiotik).',
      points: 2
    },

    // Kisi 2: Pengertian Spesies (5-6)
    {
      type: 'mcq',
      stem: 'Dua individu dikelompokkan dalam satu spesies yang sama apabila memiliki persamaan ciri morfologi, anatomi, fisiologi yang dekat, serta mampu kawin alami dan menghasilkan keturunan...',
      options: ['Steril', 'Hibrida mandul', 'Kloning', 'Mutasi', 'Fertil (subur)'],
      correctAnswer: '4',
      explanation: 'Satu spesies ditandai kemampuan perkawinan alami (interbreeding) yang menghasilkan keturunan fertil (mampu berkembang biak kembali).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Istilah ilmiah untuk kemampuan individu dalam satu spesies melakukan perkawinan secara alami dan menghasilkan keturunan subur disebut...',
      options: ['Interbreeding', 'Endemisme', 'Domestikasi', 'Hibridisasi steril', 'Speciation'],
      correctAnswer: '0',
      explanation: 'Perkawinan alami antarindividu sejenis yang menghasilkan keturunan fertil disebut interbreeding.',
      points: 2
    },

    // Kisi 3: Spesies Endemik di Indonesia (7-11)
    {
      type: 'mcq',
      stem: 'Organisme asli yang hanya ditemukan hidup secara alami di wilayah geografis tertentu dan tidak ditemukan di belahan dunia lain disebut spesies...',
      options: ['Kosmopolit', 'Endemik', 'Introduksi', 'Eksotik', 'Migran'],
      correctAnswer: '1',
      explanation: 'Spesies endemik hanya ditemukan hidup secara alami di daerah geografis tertentu.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pasangan hewan endemik Indonesia beserta habitat aslinya yang tepat adalah...',
      options: [
        'Komodo (Varanus komodoensis) di Kalimantan',
        'Jalak Bali (Leucopsar rothschildi) di Papua',
        'Badak bercula satu (Rhinoceros sondaicus) di Ujung Kulon, Banten',
        'Anoa (Bubalus depressicornis) di Pulau Jawa',
        'Orangutan (Pongo pygmaeus) di Flores'
      ],
      correctAnswer: '2',
      explanation: 'Badak bercula satu hidup endemik di Ujung Kulon, Banten; Komodo di Komodo/Rinca/Flores; Anoa di Sulawesi; Jalak Bali di Bali.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Anoa (Bubalus depressicornis) dan Babirusa merupakan contoh fauna endemik Indonesia yang berasal dari pulau...',
      options: ['Sumatra', 'Kalimantan', 'Jawa', 'Sulawesi', 'Papua'],
      correctAnswer: '3',
      explanation: 'Anoa dan Babirusa adalah fauna endemik khas Pulau Sulawesi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tumbuhan endemik khas Bengkulu yang terkenal sebagai padma raksasa memiliki nama ilmiah...',
      options: [
        'Amorphophallus titanum',
        'Diospyros celebica',
        'Pometia pinnata',
        'Coelogyne pandurata',
        'Rafflesia arnoldii'
      ],
      correctAnswer: '4',
      explanation: 'Padma raksasa di Bengkulu adalah Rafflesia arnoldii; Amorphophallus titanum adalah bunga bangkai raksasa Sumatra.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Nama ilmiah yang tepat untuk anggrek hitam endemik Kalimantan dan matoa endemik Papua secara berurutan adalah...',
      options: [
        'Coelogyne pandurata dan Pometia pinnata',
        'Diospyros celebica dan Rafflesia arnoldii',
        'Amorphophallus titanum dan Pometia pinnata',
        'Rafflesia arnoldii dan Coelogyne pandurata',
        'Santalum album dan Metroxylon sagu'
      ],
      correctAnswer: '0',
      explanation: 'Anggrek hitam Kalimantan adalah Coelogyne pandurata dan Matoa Papua adalah Pometia pinnata.',
      points: 2
    },

    // Kisi 4: Dampak Negatif Ekologi Kepunahan Spesies Endemik (12-14)
    {
      type: 'mcq',
      stem: 'Jika satu spesies predator endemik punah di habitat aslinya, dampak langsung terhadap rantai makanan adalah...',
      options: [
        'Jumlah produsen meningkat drastis tanpa kendali',
        'Populasi mangsanya meledak tak terkendali dan kestabilan ekosistem terganggu',
        'Predator puncak di atasnya makin berkembang biak cepat',
        'Terbentuk spesies endemik baru dalam waktu singkat',
        'Daya lenting ekosistem meningkat terhadap bencana'
      ],
      correctAnswer: '1',
      explanation: 'Hilangnya satu spesies memutus rantai makanan sehingga populasi mangsanya meledak dan predator di atasnya terancam punah.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kepunahan suatu spesies endemik mengakibatkan hilangnya informasi genetik unik secara permanen yang tidak dapat digantikan oleh spesies lain. Hal ini disebut...',
      options: [
        'Terhentinya suksesi hutan',
        'Meningkatnya daya lenting lingkungan',
        'Hilangnya plasma nutfah (sumber daya genetik)',
        'Bertambahnya variasi tingkat ekosistem',
        'Terputusnya siklus biogeokimia nitrogen'
      ],
      correctAnswer: '2',
      explanation: 'Plasma nutfah adalah sumber daya genetik unik yang hilang permanen bila spesies endemik punah.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Fungsi ekologis spesifik yang langsung terhenti apabila burung atau serangga penyerbuk endemik mengalami kepunahan adalah...',
      options: [
        'Fotosintesis alga di laut dangkal',
        'Pembentukan akar napas pada bakau',
        'Pelapukan batuan menjadi pasir pantai',
        'Penyerbukan bunga dan regenerasi tumbuhan hutan',
        'Pengendapan lumpur di muara sungai'
      ],
      correctAnswer: '3',
      explanation: 'Hilangnya penyerbuk atau pemencar biji endemik mengganggu keseimbangan ekosistem dan menurunkan regenerasi hutan.',
      points: 2
    },

    // Kisi 5: Ciri-Ciri 5 Ekosistem (15-20)
    {
      type: 'mcq',
      stem: 'Ekosistem perairan laut dangkal dan jernih bersuhu 25–30 °C dengan kadar garam stabil serta didominasi hewan karang (Cnidaria) adalah...',
      options: [
        'Ekosistem mangrove',
        'Ekosistem pantai',
        'Ekosistem estuari',
        'Ekosistem laut dalam',
        'Ekosistem terumbu karang'
      ],
      correctAnswer: '4',
      explanation: 'Ekosistem terumbu karang berada di perairan laut dangkal jernih hangat agar cahaya matahari menembus dasar.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pada ekosistem terumbu karang, hewan karang (Cnidaria) menjalin simbiosis mutualisme dengan alga mikroskopis yang disebut...',
      options: ['Zooxanthellae', 'Rhizophora', 'Avicennia', 'Dipterocarpaceae', 'Metroxylon'],
      correctAnswer: '0',
      explanation: 'Hewan karang bersimbiosis dengan alga Zooxanthellae yang membutuhkan cahaya matahari di laut dangkal jernih.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ciri adaptasi tumbuhan mangrove (Rhizophora dan Avicennia) terhadap tanah pesisir berlumpur yang miskin oksigen dan berair payau adalah memiliki...',
      options: [
        'Daun berbentuk jarum dan batang berduri',
        'Akar napas (pneumatofor) dan akar tunjang',
        'Batang merambat liana di kanopi rapat',
        'Daun tipis lebar yang cepat gugur',
        'Ujung daun berduri tanpa akar'
      ],
      correctAnswer: '1',
      explanation: 'Tanah mangrove yang miskin oksigen di zona pasang surut membuat tumbuhan beradaptasi dengan akar napas (pneumatofor) dan akar tunjang.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ekosistem daratan berupa padang rumput luas yang diselingi pepohonan atau semak jarang (seperti akasia) dengan musim kemarau panjang adalah...',
      options: ['Hutan hujan tropis', 'Taiga', 'Savana (sabana)', 'Tundra', 'Hutan mangrove'],
      correctAnswer: '2',
      explanation: 'Savana memiliki padang rumput luas dengan pohon tahan kering tumbuh jarang, curah hujan rendah-sedang, dan dihuni herbivora besar.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ciri khas ekosistem hutan hujan tropis sehingga memiliki keanekaragaman hayati tertinggi di dunia adalah...',
      options: [
        'Curah hujan < 250 mm/tahun dan tanah berpasir tandus',
        'Didominasi rumput-rumputan dan musim kemarau panjang',
        'Terletak di zona pasang surut bersalinitas payau',
        'Curah hujan > 2.000 mm/tahun, berkanopi rapat, banyak epifit dan liana',
        'Didominasi hewan karang dan ikan hias laut'
      ],
      correctAnswer: '3',
      explanation: 'Hutan hujan tropis memiliki curah hujan sangat tinggi (> 2.000 mm/tahun), sinar matahari sepanjang tahun, kanopi rapat, serta banyak epifit (anggrek) dan liana (rotan).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tumbuhan seperti pandan laut, kangkung pantai, dan pohon kelapa beradaptasi di ekosistem pantai yang berangin kencang dan berombak dengan ciri...',
      options: [
        'Akar napas pneumatofor di lumpur payau',
        'Hidup menempel sebagai epifit di pohon tinggi',
        'Batang berongga tanpa jaringan kayu',
        'Akar pendek serabut dan daun sangat tipis',
        'Daun tebal/berlilin dan akar yang panjang'
      ],
      correctAnswer: '4',
      explanation: 'Tumbuhan ekosistem pantai beradaptasi terhadap hempasan ombak, angin, dan suhu ekstrem dengan daun tebal/berlilin serta akar panjang.',
      points: 2
    },

    // Kisi 6: Biogeografi Fauna Wallace & Weber (21-24)
    {
      type: 'mcq',
      stem: 'Persebaran fauna Indonesia dibagi menjadi tiga zona utama (Asiatis, Peralihan, dan Australis) berdasarkan dua garis batas biogeografi, yaitu garis...',
      options: [
        'Wallace dan Weber',
        'Linnaeus dan Darwin',
        'Horton dan Hunt',
        'Gillin dan Weber',
        'Khatulistiwa dan Wallace'
      ],
      correctAnswer: '0',
      explanation: 'Garis Wallace dan Garis Weber membagi zona fauna Indonesia menjadi Tipe Asiatis, Tipe Peralihan (Wallacea), dan Tipe Australis.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Wilayah Sumatra, Jawa, Kalimantan, dan Bali termasuk zona fauna Tipe Asiatis (Oriental) yang dicirikan oleh keberadaan...',
      options: [
        'Mamalia berkantung seperti kanguru pohon dan walabi',
        'Mamalia berukuran besar seperti gajah, harimau, badak bercula satu, banteng, tapir',
        'Fauna endemik anoa, babirusa, maleo, dan tarsius',
        'Burung kasuari dan cenderawasih berwarna cerah',
        'Hewan monotremata bertelur'
      ],
      correctAnswer: '1',
      explanation: 'Tipe Asiatis (Oriental) di Indonesia bagian barat dihuni mamalia berukuran besar seperti gajah sumatra, harimau sumatra, badak bercula satu, orangutan, banteng, dan tapir.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kelompok fauna khas yang seluruhnya berasal dari zona Tipe Peralihan (Wallacea) adalah...',
      options: [
        'Gajah sumatra, tapir, orangutan',
        'Walabi, kanguru pohon, kasuari',
        'Anoa, babirusa, komodo, kuskus beruang, maleo, tarsius',
        'Harimau sumatra, banteng, kakatua raja',
        'Badak bercula satu, cenderawasih, orangutan'
      ],
      correctAnswer: '2',
      explanation: 'Sulawesi, Nusa Tenggara, dan Maluku bagian barat (Wallacea) dihuni anoa, babirusa, komodo, kuskus beruang, maleo, dan tarsius.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kanguru pohon, walabi, burung cenderawasih, kasuari, dan kakatua raja merupakan fauna khas Indonesia bagian timur pada zona...',
      options: [
        'Tipe Asiatis',
        'Tipe Oriental',
        'Tipe Peralihan',
        'Tipe Australis',
        'Tipe Neotropik'
      ],
      correctAnswer: '3',
      explanation: 'Papua dan Kepulauan Aru merupakan zona Tipe Australis dengan ciri mamalia berkantung dan burung berwarna cerah.',
      points: 2
    },

    // Kisi 7: Biogeografi Flora Malesiana (25-28)
    {
      type: 'mcq',
      stem: 'Secara biogeografi tumbuhan, seluruh wilayah flora Indonesia termasuk ke dalam kawasan besar yang dikenal sebagai...',
      options: ['Oriental', 'Neartik', 'Ethiopian', 'Palearktik', 'Malesiana'],
      correctAnswer: '4',
      explanation: 'Wilayah flora Indonesia termasuk dalam kawasan Malesiana yang terbagi menjadi Dataran Sunda, Daerah Peralihan, dan Dataran Sahul.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Flora Dataran Sunda (Sumatra, Jawa, Kalimantan) banyak didominasi pohon berkayu keras dari famili...',
      options: [
        'Dipterocarpaceae (meranti, keruing, kapur)',
        'Myrtaceae (kayu putih)',
        'Arecaceae (nipah dan sagu)',
        'Santalaceae (cendana)',
        'Cactaceae (kaktus gurun)'
      ],
      correctAnswer: '0',
      explanation: 'Flora Dataran Sunda (Asiatis) didominasi pohon berkayu keras famili Dipterocarpaceae seperti meranti, keruing, dan kapur.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kayu eboni (Diospyros celebica), pohon cendana (Santalum album), lontar, cengkih, dan pala adalah tumbuhan khas dari wilayah flora...',
      options: [
        'Dataran Sunda (Asiatis)',
        'Daerah Peralihan (Wallacea)',
        'Dataran Sahul (Australis)',
        'Ekosistem Terumbu Karang',
        'Savana Afrika'
      ],
      correctAnswer: '1',
      explanation: 'Daerah Peralihan (Sulawesi, Nusa Tenggara, Maluku) memiliki vegetasi sabana/hutan musim seperti kayu eboni, cendana, lontar, cengkih, dan pala.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Contoh tumbuhan khas Flora Dataran Sahul (Australis) yang meliputi Papua dan sekitarnya serta mirip flora Australia utara adalah...',
      options: [
        'Meranti, keruing, kapur, jati',
        'Cendana, lontar, cengkih, pala',
        'Sagu (Metroxylon sagu), matoa (Pometia pinnata), kayu putih (Melaleuca), dan nipah',
        'Rafflesia arnoldii dan anggrek hitam',
        'Eboni dan kaktus'
      ],
      correctAnswer: '2',
      explanation: 'Dataran Sahul memiliki kemiripan dengan flora Australia utara, antara lain pohon sagu, matoa, kayu putih, dan nipah.',
      points: 2
    },

    // Kisi 8: Jenis Konservasi In Situ & Ex Situ (29-31)
    {
      type: 'mcq',
      stem: 'Pelestarian makhluk hidup secara langsung di dalam habitat aslinya tanpa memindahkannya ke tempat lain disebut konservasi...',
      options: ['Ex situ', 'Reklamasi', 'Domestikasi', 'In situ', 'Transmigrasi'],
      correctAnswer: '3',
      explanation: 'Konservasi In Situ melestarikan makhluk hidup langsung di dalam habitat aslinya.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Berikut ini yang merupakan contoh kawasan konservasi In Situ di Indonesia adalah...',
      options: [
        'Kebun Raya Bogor dan Bank Biji',
        'Taman Safari dan Kebun Binatang',
        'Kebun Plasma Nutfah dan Herbarium',
        'Akuarium Laut dan Penangkaran Kota',
        'Taman Nasional Ujung Kulon, Cagar Alam, dan Suaka Margasatwa'
      ],
      correctAnswer: '4',
      explanation: 'Taman Nasional (TN Ujung Kulon, TN Komodo, TN Gunung Leuser), Cagar Alam, Suaka Margasatwa, dan Hutan Lindung merupakan contoh konservasi In Situ.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kebun Raya Bogor, Taman Safari, Kebun Plasma Nutfah, dan Bank Biji merupakan wujud pelestarian dengan pendekatan...',
      options: [
        'Konservasi Ex Situ',
        'Konservasi In Situ',
        'Cagar Alam',
        'Suaka Margasatwa',
        'Hutan Lindung'
      ],
      correctAnswer: '0',
      explanation: 'Kebun Raya, Kebun Binatang, Taman Safari, Kebun Plasma Nutfah, dan Bank Biji dilakukan di luar habitat asli (Ex Situ).',
      points: 2
    },

    // Kisi 9: Pengertian Klasifikasi & Taksonomi (32-33)
    {
      type: 'mcq',
      stem: 'Suatu cara pengelompokan dan pengkategorian organisme secara sistematis ke dalam tingkatan takson berdasarkan persamaan dan perbedaan ciri-cirinya disebut...',
      options: [
        'Adaptasi makhluk hidup',
        'Klasifikasi makhluk hidup',
        'Konservasi hayati',
        'Biogeografi fauna',
        'Replikasi virion'
      ],
      correctAnswer: '1',
      explanation: 'Klasifikasi makhluk hidup adalah pengelompokan organisme secara sistematis ke dalam tingkatan takson tertentu.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Ilmu yang khusus mempelajari tata cara klasifikasi makhluk hidup disebut...',
      options: ['Morfologi', 'Ekologi', 'Taksonomi', 'Virologi', 'Fisiologi'],
      correctAnswer: '2',
      explanation: 'Cabang ilmu biologi yang mempelajari klasifikasi makhluk hidup adalah Taksonomi.',
      points: 2
    },

    // Kisi 10: Binomial Nomenklatur (34-36)
    {
      type: 'mcq',
      stem: 'Sistem tata nama ganda (Binomial Nomenklatur) untuk memberikan nama ilmiah universal bagi setiap spesies diperkenalkan oleh...',
      options: [
        'Max Weber',
        'Alfred Russel Wallace',
        'Charles Darwin',
        'Carolus Linnaeus',
        'Louis Pasteur'
      ],
      correctAnswer: '3',
      explanation: 'Sistem Binomial Nomenklatur diperkenalkan oleh Carolus Linnaeus.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Penulisan nama ilmiah tumbuhan padi yang memenuhi seluruh aturan Binomial Nomenklatur saat diketik adalah...',
      options: [
        'oryza sativa',
        'Oryza Sativa',
        'ORYZA SATIVA',
        'oryza Sativa',
        'Oryza sativa (dicetak miring)'
      ],
      correctAnswer: '4',
      explanation: 'Kata pertama (Genus) diawali huruf kapital, kata kedua (penunjuk spesies) huruf kecil semua, dan dicetak miring (italic) jika diketik.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Jika nama ilmiah kembang sepatu (Hibiscus rosa-sinensis) ditulis tangan di buku catatan, aturan penulisan yang benar adalah...',
      options: [
        'Kata kedua dan ketiga dihubungkan tanda hubung/digabung serta diberi garis bawah terpisah per kata',
        'Ditulis miring tanpa garis bawah dan seluruhnya huruf kapital',
        'Digabung menjadi satu kata panjang tanpa spasi',
        'Kata pertama huruf kecil dan kata kedua huruf kapital',
        'Diberi satu garis bawah panjang menyambung tanpa spasi'
      ],
      correctAnswer: '0',
      explanation: 'Jika ditulis tangan, nama ilmiah diberi garis bawah terpisah per kata; untuk tiga kata, kata kedua dan ketiga digabung atau dihubungkan tanda hubung.',
      points: 2
    },

    // Kisi 11: Ciri-Ciri Virus (37-39)
    {
      type: 'mcq',
      stem: 'Virus berada di perbatasan antara benda mati dan makhluk hidup (metaorganisme). Ciri utama virus bersifat aseluler berarti virus...',
      options: [
        'Memiliki dinding sel dan inti sejati',
        'Tidak memiliki struktur sel (tanpa sitoplasma, membran sel, ribosom, maupun inti sel)',
        'Mampu melakukan fotosintesis sendiri di luar sel inang',
        'Memiliki DNA dan RNA sekaligus dalam satu virion',
        'Berukuran lebih besar daripada sel bakteri'
      ],
      correctAnswer: '1',
      explanation: 'Aseluler berarti virus bukan sel karena tidak memiliki sitoplasma, membran sel, ribosom, maupun inti sel.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Virus tergolong berukuran ultramikroskopis sekitar 20–300 nanometer sehingga hanya dapat diamati menggunakan...',
      options: ['Lup biasa', 'Mikroskop cahaya monokuler', 'Mikroskop elektron', 'Teleskop refraktor', 'Stetoskop'],
      correctAnswer: '2',
      explanation: 'Virus berukuran 20–300 nm hanya dapat diamati dengan perbesaran tinggi mikroskop elektron.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Di luar sel inang yang hidup, virus berada dalam bentuk kristal mati yang disebut...',
      options: ['Profage', 'Kapsomer', 'Lisozim', 'Virion', 'Plasmid'],
      correctAnswer: '3',
      explanation: 'Partikel virus lengkap di luar sel inang hidup berbentuk kristal mati yang disebut virion; materi genetiknya hanya DNA saja atau RNA saja.',
      points: 2
    },

    // Kisi 12: Reproduksi Virus (40-41)
    {
      type: 'mcq',
      stem: 'Urutan tahapan siklus litik pada reproduksi virus yang tepat adalah...',
      options: [
        'Penetrasi – Adsorpsi – Perakitan – Sintesis – Lisis',
        'Adsorpsi – Penggabungan – Pembelahan – Perakitan – Lisis',
        'Sintesis – Penetrasi – Adsorpsi – Perakitan – Lisis',
        'Adsorpsi – Penetrasi – Sintesis – Lisis – Perakitan',
        'Adsorpsi – Penetrasi – Sintesis – Perakitan – Lisis'
      ],
      correctAnswer: '4',
      explanation: 'Urutan siklus litik adalah: 1. Adsorpsi, 2. Penetrasi (injeksi), 3. Sintesis (eklifase), 4. Perakitan, 5. Lisis (pemecahan sel inang dengan lisozim).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pada siklus lisogenik, asam nukleat virus menyisip ke dalam kromosom sel inang tanpa langsung menghancurkannya sehingga membentuk...',
      options: ['Profage', 'Virion baru', 'Enzim lisozim', 'Hemaglutinin', 'Kapsid kosong'],
      correctAnswer: '0',
      explanation: 'Materi genetik virus yang bergabung ke kromosom inang pada siklus lisogenik disebut profage, yang ikut tergandakan saat sel inang membelah.',
      points: 2
    },

    // Kisi 13: Struktur Bakteriofage & Virus Influenza (42-43)
    {
      type: 'mcq',
      stem: 'Pada struktur Bakteriofage (contoh: T4 Phage), bagian ekor memiliki serabut ekor yang berfungsi untuk...',
      options: [
        'Menyimpan materi genetik DNA untai ganda',
        'Mengenali reseptor serta menempel pada dinding sel bakteri',
        'Menghubungkan kepala dan lempeng dasar',
        'Membentuk lapisan lipid dari membran sel',
        'Membawa enzim RNA polimerase bersegmen'
      ],
      correctAnswer: '1',
      explanation: 'Serabut ekor T4 Phage mengenali reseptor dan menempel pada dinding sel bakteri; DNA untai ganda tersimpan di kepala polihedral berkapsid.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pada Virus Influenza, tonjolan glikoprotein duri (spike) terdiri atas Hemaglutinin (HA) dan Neuraminidase (NA) dengan materi genetik berupa...',
      options: [
        'DNA untai ganda melingkar',
        'DNA dan RNA sekaligus',
        'RNA untai tunggal bersegmen (8 segmen) beserta enzim RNA polimerase',
        'Profage di dalam ribosom',
        'Enzim lisozim kristal'
      ],
      correctAnswer: '2',
      explanation: 'Virus Influenza memiliki amplop lipid, spike HA (menempel di saluran napas) dan NA (pelepasan virus baru), serta inti berisi RNA untai tunggal 8 segmen dan RNA polimerase.',
      points: 2
    },

    // Kisi 14: Protokol Kesehatan (44-45)
    {
      type: 'mcq',
      stem: 'Mencuci tangan memakai sabun minimal 20 detik atau hand sanitizer beralkohol minimal 60% efektif memutus penularan Virus Influenza dan SARS-CoV-2 karena...',
      options: [
        'Mengubah RNA virus menjadi DNA sel kulit',
        'Mempercepat pembelahan profage di kulit',
        'Menghasilkan antibodi secara instan di permukaan tangan',
        'Merusak lapisan lipid amplop pelindung virus sehingga virus hancur',
        'Menghancurkan dinding sel peptidoglikan virus'
      ],
      correctAnswer: '3',
      explanation: 'Sabun dan alkohol >= 60% merusak lapisan lipid amplop virus sehingga virus tidak aktif lagi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Salah satu langkah protokol kesehatan adalah mengikuti program vaksinasi, yang bertujuan utama untuk...',
      options: [
        'Mengganti masker kain saat batuk',
        'Menggantikan fungsi mencuci tangan pakai sabun',
        'Membunuh langsung seluruh droplet di udara ruangan tertutup',
        'Menurunkan suhu tubuh secara mendadak',
        'Membentuk kekebalan spesifik (antibodi) terhadap virus di dalam tubuh'
      ],
      correctAnswer: '4',
      explanation: 'Menjaga daya tahan tubuh dan vaksinasi bertujuan membentuk kekebalan spesifik (antibodi) terhadap virus.',
      points: 2
    },

    // --- 5 Soal Esai x 2 poin = 10 ---
    {
      type: 'essay',
      stem: 'Jelaskan perbedaan keanekaragaman tingkat gen, tingkat jenis (spesies), dan tingkat ekosistem, serta jelaskan pengertian spesies!',
      options: [],
      correctAnswer:
        'Tingkat gen adalah variasi susunan gen dalam satu spesies sama (contoh: kelapa gading, kelapa hijau, kelapa kopyor). Tingkat jenis adalah variasi antarspesies berbeda dalam satu famili atau genus (contoh: Felidae atau Fabaceae). Tingkat ekosistem adalah variasi interaksi komponen biotik dan abiotik (contoh: hutan hujan tropis, terumbu karang). Spesies adalah kelompok organisme mirip ciri morfologi, anatomi, fisiologi yang mampu kawin alami (interbreeding) dan menghasilkan keturunan fertil (subur).',
      explanation:
        'Tiga tingkat keanekaragaman hayati mencakup gen, jenis, dan ekosistem; spesies ditandai interbreeding yang menghasilkan keturunan fertil.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Sebutkan 2 dampak negatif ekologi jika spesies endemik punah, serta jelaskan perbedaan konservasi In Situ dan Ex Situ beserta contohnya!',
      options: [],
      correctAnswer:
        'Dampak kepunahan: terputusnya rantai dan jaring-jaring makanan, terganggunya keseimbangan ekosistem, hilangnya plasma nutfah (sumber daya genetik), dan menurunnya daya lenting lingkungan. Konservasi In Situ adalah pelestarian langsung di habitat aslinya (contoh: Taman Nasional Ujung Kulon, TN Komodo, Cagar Alam, Suaka Margasatwa). Konservasi Ex Situ adalah pelestarian di luar habitat asli dengan lingkungan buatan (contoh: Kebun Raya Bogor, Taman Safari, Bank Biji).',
      explanation:
        'Kepunahan memutus jaring makanan dan menghilangkan plasma nutfah; In Situ menjaga di habitat asli sedangkan Ex Situ di luar habitat asli.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Jelaskan pembagian 3 zona fauna Indonesia menurut Garis Wallace dan Weber (beserta contoh hewannya) dan tuliskan 4 aturan penulisan Binomial Nomenklatur Carolus Linnaeus!',
      options: [],
      correctAnswer:
        'Tiga zona fauna: Asiatis/Oriental di Indonesia barat (gajah sumatra, harimau sumatra, badak bercula satu, orangutan), Peralihan/Wallacea di tengah (anoa, babirusa, komodo, maleo, tarsius), Australis di timur (kanguru pohon, walabi, cenderawasih, kasuari). Aturan Binomial Nomenklatur: 1) Dua kata Latin/dilatinkan, 2) Kata pertama Genus diawali huruf kapital, 3) Kata kedua penunjuk spesies huruf kecil semua, 4) Dicetak miring jika diketik atau digarisbawahi terpisah per kata jika ditulis tangan.',
      explanation:
        'Fauna Indonesia terbagi menjadi Asiatis, Peralihan, dan Australis; tata nama ganda Carolus Linnaeus mengatur Genus kapital, spesies kecil, dan cetak miring/garis bawah terpisah.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Jelaskan 5 tahap Siklus Litik pada reproduksi virus, perbedaan utamanya dengan Siklus Lisogenik (profage), serta bagian penting Bakteriofage dan Virus Influenza!',
      options: [],
      correctAnswer:
        'Tahap Siklus Litik: 1. Adsorpsi, 2. Penetrasi (injeksi), 3. Sintesis (eklifase), 4. Perakitan, 5. Lisis dengan enzim lisozim yang memecah sel inang. Siklus Lisogenik tidak langsung merusak sel inang karena DNA virus menyisip ke kromosom inang membentuk profage. Bakteriofage memiliki kepala kapsid (DNA untai ganda), leher, dan ekor dengan serabut ekor. Virus Influenza memiliki amplop lipid, duri Hemaglutinin (HA) dan Neuraminidase (NA), kapsid, dan RNA untai tunggal 8 segmen.',
      explanation:
        'Litik berakhir dengan pecahnya sel inang oleh lisozim, sedangkan Lisogenik membentuk profage; T4 Phage memiliki kapsid DNA dan serabut ekor, Influenza memiliki amplop lipid dan spike HA/NA.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Jelaskan 4 langkah protokol kesehatan pencegahan virus saluran pernapasan beserta mekanisme kerjanya (sabun/alkohol 60%, masker, jarak 1–2 meter, vaksinasi)!',
      options: [],
      correctAnswer:
        '1. Memakai masker untuk menahan percikan droplet dan aerosol. 2. Mencuci tangan dengan sabun minimal 20 detik atau hand sanitizer alkohol minimal 60% untuk merusak lapisan lipid amplop virus. 3. Menjaga jarak aman 1–2 meter dan menjauhi kerumunan guna menghindari paparan droplet saat batuk/bersin/berbicara. 4. Vaksinasi dan menjaga daya tahan tubuh untuk membentuk kekebalan spesifik (antibodi) terhadap virus.',
      explanation:
        'Protokol kesehatan memutus rantai penularan dengan menahan droplet, merusak lapisan lipid amplop virus, menjaga jarak, dan membentuk antibodi lewat vaksinasi.',
      points: 2
    }
  ];

  biologiXQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_bio_x_${idx + 1}`,
      quizId: BIOLOGI_X_ID,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: q.imageUrl || '',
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

const SOSIOLOGI_X_ID = 'quiz_sosiologi_sma_x';
if (!store.quizzes.some((q) => q.id === SOSIOLOGI_X_ID)) {
  const now = new Date(Date.now() + 7000).toISOString();
  store.quizzes.unshift({
    id: SOSIOLOGI_X_ID,
    title: 'Soal Sosiologi Kelas X',
    subject: 'Sosiologi',
    grade: 'Kelas X SMA',
    description:
      'Materi Sosiologi Bab 2 Kelas X SMA (45 Pilihan Ganda A-E & 5 Esai): Lembaga Sosial, Keluarga, Pendidikan, Politik, Ekonomi, dan Agama.',
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  const sosiologiXQuestions = [
    // --- 45 Pilihan Ganda (A-E) x 2 poin = 90 ---
    // Poin 1: Proses Pertumbuhan Lembaga Sosial (1-6)
    {
      type: 'mcq',
      stem: 'Cara makan yang berbunyi di meja makan sehingga penyimpangannya hanya mendapat celaan ringan termasuk dalam tingkatan norma...',
      options: [
        'Cara (Usage)',
        'Kebiasaan (Folkways)',
        'Tata kelakuan (Mores)',
        'Adat istiadat (Custom)',
        'Hukum tertulis'
      ],
      correctAnswer: '0',
      explanation: 'Usage (cara) adalah perbuatan individual yang penyimpangannya hanya mendapat celaan ringan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Memberi salam kepada orang tua saat hendak berangkat sekolah merupakan perbuatan yang diulang-ulang dalam bentuk sama karena dianggap baik. Hal ini termasuk norma...',
      options: [
        'Cara (Usage)',
        'Kebiasaan (Folkways)',
        'Tata kelakuan (Mores)',
        'Adat istiadat (Custom)',
        'Hukum adat waris'
      ],
      correctAnswer: '1',
      explanation: 'Kebiasaan (Folkways) adalah perbuatan yang diulang-ulang dalam bentuk yang sama karena dianggap baik oleh masyarakat.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Larangan mencuri merupakan kebiasaan yang diterima sebagai norma pengatur dan pengawas sehingga pelanggarannya mendapat sanksi berat. Tingkatan norma ini disebut...',
      options: [
        'Cara (Usage)',
        'Kebiasaan (Folkways)',
        'Tata kelakuan (Mores)',
        'Internalisasi',
        'Subsidiary'
      ],
      correctAnswer: '2',
      explanation: 'Tata kelakuan (Mores) berfungsi sebagai norma pengatur dan pengawas yang pelanggarannya diberi sanksi berat.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Hukum adat pembagian warisan yang telah menyatu kuat dengan pola perilaku masyarakat dan bersanksi adat keras jika dilanggar merupakan contoh dari...',
      options: [
        'Usage',
        'Folkways',
        'Pelembagaan',
        'Adat istiadat (Custom)',
        'Subsidiary'
      ],
      correctAnswer: '3',
      explanation: 'Adat istiadat (Custom) adalah tata kelakuan yang menyatu kuat dengan pola perilaku masyarakat serta bersanksi adat yang keras.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Proses ketika norma-norma masyarakat mulai dikenal, diakui, dihargai, dan ditaati oleh masyarakat dalam kehidupan sehari-hari disebut...',
      options: [
        'Internalisasi (Internalization)',
        'Sosialisasi sekunder',
        'Akomodasi',
        'Stratifikasi',
        'Pelembagaan (Institutionalization)'
      ],
      correctAnswer: '4',
      explanation: 'Pelembagaan (Institutionalization) adalah proses ketika norma dikenal, diakui, dihargai, dan ditaati dalam kehidupan sehari-hari.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Tahap paling mendalam dalam pertumbuhan lembaga sosial ketika norma sudah mendarah daging dalam kepribadian individu sehingga dipatuhi atas kesadaran sendiri tanpa diawasi disebut...',
      options: [
        'Internalisasi (Internalization)',
        'Pelembagaan (Institutionalization)',
        'Tata kelakuan (Mores)',
        'Kebiasaan (Folkways)',
        'Legitimasi hukum'
      ],
      correctAnswer: '0',
      explanation: 'Internalisasi terjadi saat norma sudah mendarah daging dalam diri individu dan dipatuhi atas kesadaran sendiri tanpa pengawasan.',
      points: 2
    },

    // Poin 2: Jenis-Jenis Lembaga Sosial Gillin & Gillin (7-13)
    {
      type: 'mcq',
      stem: 'Menurut klasifikasi John Lewis Gillin dan John Philip Gillin, lembaga yang tumbuh tidak sengaja dari adat istiadat masyarakat (seperti hak milik, perkawinan, dan agama) disebut...',
      options: [
        'Enacted Institutions',
        'Crescive Institutions',
        'Subsidiary Institutions',
        'Operative Institutions',
        'Regulative Institutions'
      ],
      correctAnswer: '1',
      explanation: 'Crescive Institutions tumbuh tidak sengaja dari adat istiadat, sedangkan Enacted Institutions sengaja dibentuk untuk tujuan tertentu.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lembaga pendidikan dan lembaga perbankan sengaja dibentuk oleh masyarakat untuk mencapai tujuan tertentu. Menurut proses perkembangannya, kedua lembaga tersebut termasuk...',
      options: [
        'Crescive Institutions',
        'Subsidiary Institutions',
        'Enacted Institutions',
        'Restricted Institutions',
        'Unsanctioned Institutions'
      ],
      correctAnswer: '2',
      explanation: 'Enacted Institutions adalah lembaga yang sengaja dibentuk untuk mencapai tujuan tertentu, seperti pendidikan dan perbankan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lembaga keluarga, sekolah, dan negara dianggap sangat penting untuk memelihara tata tertib masyarakat sehingga diklasifikasikan sebagai...',
      options: [
        'Subsidiary Institutions',
        'Restricted Institutions',
        'Unsanctioned Institutions',
        'Basic Institutions',
        'Operative Institutions'
      ],
      correctAnswer: '3',
      explanation: 'Berdasarkan sistem nilai, Basic Institutions sangat penting untuk memelihara tata tertib masyarakat (contoh: keluarga, sekolah, negara).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Lembaga rekreasi dianggap kurang penting atau bersifat sekunder dibandingkan keluarga dan sekolah. Dalam klasifikasi sistem nilai, lembaga rekreasi termasuk...',
      options: [
        'Basic Institutions',
        'Approved Institutions',
        'General Institutions',
        'Regulative Institutions',
        'Subsidiary Institutions'
      ],
      correctAnswer: '4',
      explanation: 'Subsidiary Institutions adalah lembaga sosial yang dianggap kurang penting atau sekunder, seperti lembaga rekreasi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Sindikat kejahatan dan perjudian ilegal merupakan bentuk kelompok/lembaga yang ditolak oleh masyarakat meski terkadang tetap ada. Dalam klasifikasi penerimaan masyarakat disebut...',
      options: [
        'Unsanctioned Institutions',
        'Approved Institutions',
        'General Institutions',
        'Basic Institutions',
        'Enacted Institutions'
      ],
      correctAnswer: '0',
      explanation: 'Unsanctioned Institutions ditolak oleh masyarakat (kebalikan dari Approved Institutions yang diterima seperti sekolah dan perusahaan dagang).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Berdasarkan penyebarannya, agama secara umum dikenal dan ada di hampir seluruh dunia (General Institutions), sedangkan agama tertentu seperti Islam, Kristen, atau Hindu yang dianut kelompok masyarakat tertentu disebut...',
      options: [
        'Approved Institutions',
        'Restricted Institutions',
        'Crescive Institutions',
        'Subsidiary Institutions',
        'Regulative Institutions'
      ],
      correctAnswer: '1',
      explanation: 'Restricted Institutions hanya dikenal oleh masyarakat tertentu saja, sedangkan General Institutions dikenal hampir di seluruh dunia.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perbedaan antara Operative Institutions dan Regulative Institutions menurut fungsinya adalah...',
      options: [
        'Operative tumbuh tidak sengaja dari adat, sedangkan Regulative sengaja dibentuk pemerintah',
        'Operative ditolak oleh masyarakat, sedangkan Regulative diterima secara luas',
        'Operative menghimpun pola/tata cara untuk mencapai tujuan tertentu (seperti industri), sedangkan Regulative mengawasi adat istiadat dan tata kelakuan (seperti kejaksaan dan pengadilan)',
        'Operative bersifat sekunder, sedangkan Regulative bersifat primer dalam keluarga',
        'Operative hanya dikenal daerah tertentu, sedangkan Regulative dikenal di seluruh dunia'
      ],
      correctAnswer: '2',
      explanation: 'Operative Institutions menghimpun tata cara untuk mencapai tujuan tertentu (contoh: lembaga industri), sedangkan Regulative Institutions mengawasi tata kelakuan (contoh: kejaksaan, pengadilan).',
      points: 2
    },

    // Poin 3: Lembaga Keluarga (14-15)
    {
      type: 'mcq',
      stem: 'Unit sosial terkecil dalam masyarakat yang terbentuk melalui ikatan perkawinan sah (agama dan hukum), hubungan darah, atau adopsi adalah...',
      options: [
        'Lembaga politik',
        'Lembaga pendidikan formal',
        'Lembaga ekonomi',
        'Lembaga keluarga',
        'Lembaga regulatif'
      ],
      correctAnswer: '3',
      explanation: 'Lembaga keluarga merupakan unit sosial terkecil yang terbentuk melalui perkawinan sah, hubungan darah, atau adopsi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Dalam proses perkembangan seorang individu, lembaga keluarga berperan sangat penting karena menjadi...',
      options: [
        'Lembaga pengawas hukum tertulis tingkat negara',
        'Wadah pendidikan nonformal khusus pelatihan industri',
        'Penentu harga pasar melalui mekanisme penawaran',
        'Sumber wewenang karismatik pemimpin negara',
        'Tempat pertama kali individu mengalami proses sosialisasi nilai dan norma dasar'
      ],
      correctAnswer: '4',
      explanation: 'Keluarga merupakan agen sosialisasi pertama tempat individu belajar mengenai nilai serta norma dasar.',
      points: 2
    },

    // Poin 4: Bentuk-Bentuk Perkawinan (16-19)
    {
      type: 'mcq',
      stem: 'Bentuk perkawinan antara satu laki-laki dengan satu perempuan pada waktu yang sama disebut...',
      options: ['Monogami', 'Poligini', 'Poliandri', 'Endogami', 'Eksogami'],
      correctAnswer: '0',
      explanation: 'Monogami adalah perkawinan antara satu laki-laki dengan satu perempuan pada waktu yang sama.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perkawinan antara satu orang dengan lebih daripada satu pasangan pada waktu yang sama disebut poligami. Apabila satu laki-laki menikahi lebih dari satu perempuan disebut...',
      options: ['Poliandri', 'Poligini', 'Monogami', 'Bilokal', 'Patrilokal'],
      correctAnswer: '1',
      explanation: 'Poligini adalah satu laki-laki menikahi lebih dari satu perempuan; kebalikannya adalah poliandri.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Jika seorang perempuan menikahi lebih dari satu laki-laki pada waktu yang sama, bentuk perkawinan tersebut disebut...',
      options: ['Monogami', 'Poligini', 'Poliandri', 'Endogami', 'Eksogami'],
      correctAnswer: '2',
      explanation: 'Poliandri adalah bentuk poligami ketika satu perempuan menikahi lebih dari satu laki-laki pada waktu yang sama.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perbedaan antara aturan perkawinan Endogami dan Eksogami berdasarkan asal pasangan adalah...',
      options: [
        'Endogami menikah di luar klan sendiri, sedangkan Eksogami menikah dengan saudara sepupu',
        'Endogami menikah lebih dari satu pasangan, sedangkan Eksogami hanya satu pasangan',
        'Endogami tinggal di rumah suami, sedangkan Eksogami tinggal di rumah istri',
        'Endogami mengharuskan mencari pasangan di dalam lingkungan sosial/suku/marga sendiri, sedangkan Eksogami di luar lingkungan/marga sendiri',
        'Endogami bersifat informal, sedangkan Eksogami bersifat formal oleh negara'
      ],
      correctAnswer: '3',
      explanation: 'Endogami mencari pasangan di dalam lingkungan sosial sendiri (satu suku, kasta, atau marga), sedangkan Eksogami di luar lingkungan sosial sendiri (berbeda marga/klan).',
      points: 2
    },

    // Poin 5: Pola Menetap Sesudah Perkawinan (20-24)
    {
      type: 'mcq',
      stem: 'Setelah menikah, pasangan pengantin baru tinggal di sekitar lingkungan kerabat pihak suami. Pola menetap ini disebut...',
      options: ['Matrilokal (Uxorilokal)', 'Bilokal', 'Neolokal', 'Avunkulokal', 'Patrilokal (Virilokal)'],
      correctAnswer: '4',
      explanation: 'Patrilokal (Virilokal) adalah aturan tempat tinggal di sekitar lingkungan kerabat pihak suami.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pasangan yang setelah menikah memilih menetap di sekitar lingkungan kerabat pihak istri menganut pola...',
      options: [
        'Matrilokal (Uxorilokal)',
        'Patrilokal (Virilokal)',
        'Natolokal',
        'Neolokal',
        'Avunkulokal'
      ],
      correctAnswer: '0',
      explanation: 'Matrilokal (Uxorilokal) adalah pola menetap pasangan di sekitar lingkungan kerabat pihak istri.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pasangan yang tinggal secara bergantian antara lingkungan kerabat suami dan lingkungan kerabat istri mengikuti pola menetap...',
      options: ['Neolokal', 'Bilokal', 'Natolokal', 'Avunkulokal', 'Patrilokal'],
      correctAnswer: '1',
      explanation: 'Bilokal berarti pasangan tinggal bergantian antara lingkungan kerabat suami dan kerabat istri.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pasangan suami istri yang memilih tinggal di tempat baru yang terpisah secara mandiri (baik dari kerabat suami maupun istri) menganut pola...',
      options: ['Patrilokal', 'Matrilokal', 'Neolokal', 'Avunkulokal', 'Natolokal'],
      correctAnswer: '2',
      explanation: 'Neolokal adalah pola menetap mandiri di tempat baru yang terpisah dari kerabat kedua belah pihak.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perbedaan antara pola menetap Avunkulokal dan Natolokal adalah...',
      options: [
        'Avunkulokal tinggal di pihak istri, sedangkan Natolokal tinggal di pihak suami',
        'Avunkulokal tinggal mandiri di kota, sedangkan Natolokal tinggal bergantian tiap bulan',
        'Avunkulokal tinggal bersama kakek pihak istri, sedangkan Natolokal tinggal bersama sepupu',
        'Avunkulokal tinggal di dekat kediaman paman (saudara laki-laki ibu pihak suami), sedangkan Natolokal suami-istri tetap tinggal terpisah di rumah kerabat masing-masing',
        'Avunkulokal hanya berlaku pada poligini, sedangkan Natolokal pada poliandri'
      ],
      correctAnswer: '3',
      explanation: 'Avunkulokal tinggal dekat saudara laki-laki ibu pihak suami, sedangkan Natolokal suami dan istri tetap tinggal terpisah di rumah kerabat masing-masing.',
      points: 2
    },

    // Poin 6: Lembaga Pendidikan (25-26)
    {
      type: 'mcq',
      stem: 'Institusi sosial yang berfungsi menyelenggarakan proses belajar-mengajar secara terencana dan sistematis untuk mewariskan ilmu pengetahuan, keterampilan, dan nilai budaya disebut...',
      options: [
        'Lembaga politik',
        'Lembaga ekonomi',
        'Lembaga regulatif',
        'Lembaga agama',
        'Lembaga pendidikan'
      ],
      correctAnswer: '4',
      explanation: 'Lembaga pendidikan bertugas menyelenggarakan belajar-mengajar terencana dan sistematis guna mewariskan ilmu, keterampilan, dan budaya.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Kursus komputer dan bimbingan belajar (bimbel) merupakan contoh jalur lembaga pendidikan...',
      options: ['Nonformal', 'Formal', 'Informal', 'Tradisional', 'Komando'],
      correctAnswer: '0',
      explanation: 'Jalur pendidikan dibagi menjadi formal (sekolah/universitas), nonformal (kursus/bimbel), dan informal (pendidikan di keluarga).',
      points: 2
    },

    // Poin 7: Fungsi Lembaga Pendidikan Horton & Hunt (27-30)
    {
      type: 'mcq',
      stem: 'Menurut sosiolog Horton dan Hunt, fungsi lembaga pendidikan dibagi menjadi dua kategori utama, yaitu...',
      options: [
        'Fungsi vertikal dan horizontal',
        'Fungsi manifes dan fungsi laten',
        'Fungsi primer dan tersier',
        'Fungsi tradisional dan karismatik',
        'Fungsi crescive dan enacted'
      ],
      correctAnswer: '1',
      explanation: 'Horton dan Hunt membagi fungsi pendidikan menjadi Fungsi Manifes (nyata/disadari) dan Fungsi Laten (tersembunyi/tidak disadari).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Berikut ini yang merupakan contoh fungsi manifes (nyata/disadari) dari lembaga pendidikan menurut Horton dan Hunt adalah...',
      options: [
        'Mengurangi pengendalian orang tua terhadap aktivitas anak',
        'Memperpanjang masa remaja dengan menunda masuk ke dunia kerja',
        'Mempersiapkan anggota masyarakat untuk mencari nafkah melalui bekal keterampilan kerja',
        'Mempertahankan sistem kelas sosial melalui sekolah elit tertentu',
        'Menyediakan sarana untuk membangkang terhadap tatanan lama'
      ],
      correctAnswer: '2',
      explanation: 'Fungsi manifes pendidikan meliputi bekal mencari nafkah, mengembangkan bakat, melestarikan kebudayaan, dan partisipasi demokrasi.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Anak lebih banyak menghabiskan waktu bersama guru dan teman sebaya sehingga pengendalian langsung dari orang tua berkurang. Menurut Horton dan Hunt, hal ini termasuk...',
      options: [
        'Fungsi manifes ekonomi',
        'Fungsi pelestarian budaya',
        'Fungsi regulatif negara',
        'Fungsi laten pendidikan',
        'Fungsi partisipasi demokrasi'
      ],
      correctAnswer: '3',
      explanation: 'Mengurangi pengendalian orang tua adalah salah satu fungsi laten (tidak disadari/tersembunyi) lembaga pendidikan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Sekolah tertentu dengan biaya tinggi cenderung memperkuat status sosial kelompok kaya, serta adanya penundaan usia masuk kerja sehingga memperpanjang masa remaja. Kedua hal tersebut merupakan contoh...',
      options: [
        'Fungsi manifes pengembangan bakat pribadi',
        'Fungsi primer sektor agraris',
        'Fungsi sosialisasi dasar keluarga',
        'Fungsi wewenang legal-rasional',
        'Fungsi laten lembaga pendidikan'
      ],
      correctAnswer: '4',
      explanation: 'Mempertahankan sistem kelas sosial dan memperpanjang masa remaja merupakan bagian dari fungsi laten pendidikan menurut Horton dan Hunt.',
      points: 2
    },

    // Poin 8: Lembaga Politik Arti (31)
    {
      type: 'mcq',
      stem: 'Keseluruhan tata nilai, norma, dan institusi yang mengatur penyelenggaraan kekuasaan dan wewenang secara sah demi kepentingan umum serta ketertiban sosial adalah...',
      options: [
        'Lembaga politik',
        'Lembaga keluarga',
        'Lembaga ekonomi',
        'Lembaga agama',
        'Lembaga rekreasi'
      ],
      correctAnswer: '0',
      explanation: 'Lembaga politik mengatur penyelenggaraan kekuasaan dan wewenang agar keputusan kepentingan umum dapat dijalankan secara sah.',
      points: 2
    },

    // Poin 9: Bentuk Negara (32-33)
    {
      type: 'mcq',
      stem: 'Negara yang berdaulat penuh dengan satu pemerintahan pusat sebagai pemegang kekuasaan tertinggi, sementara pemerintah daerah hanya menjalankan wewenang limpahan dari pusat (seperti Indonesia dan Jepang), adalah bentuk negara...',
      options: [
        'Serikat (Federasi)',
        'Kesatuan (Unitarisme)',
        'Oligarki',
        'Konfederasi',
        'Komando'
      ],
      correctAnswer: '1',
      explanation: 'Negara Kesatuan (Unitarisme) hanya memiliki satu pemerintah pusat pemegang kekuasaan tertinggi, contohnya Indonesia dan Jepang.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pada Negara Serikat atau Federasi (seperti Amerika Serikat dan Malaysia), pembagian wewenang yang benar adalah...',
      options: [
        'Pemerintah pusat memegang seluruh peraturan daerah tanpa otonomi negara bagian',
        'Setiap kota bebas menentukan mata uang serta kebijakan luar negerinya masing-masing',
        'Negara bagian memiliki kedaulatan internal (undang-undang & kepala negara bagian), sedangkan urusan luar negeri, pertahanan, dan moneter dipegang pemerintah federal/pusat',
        'Kepala negara dijabat oleh raja secara turun-temurun di setiap provinsi',
        'Kekuasaan dipegang penuh oleh segelintir elit militer'
      ],
      correctAnswer: '2',
      explanation: 'Dalam Negara Serikat (Federasi), negara bagian memiliki kedaulatan internal sendiri, sedangkan urusan luar negeri, pertahanan, dan moneter dipegang pemerintah federal.',
      points: 2
    },

    // Poin 10: Bentuk Pemerintahan (34-36)
    {
      type: 'mcq',
      stem: 'Bentuk pemerintahan yang kepala negaranya adalah seorang raja, ratu, atau kaisar dengan kekuasaan turun-temurun dan menjabat seumur hidup disebut...',
      options: ['Republik', 'Demokrasi', 'Oligarki', 'Monarki (Kerajaan)', 'Federasi'],
      correctAnswer: '3',
      explanation: 'Monarki dipimpin oleh raja, ratu, atau kaisar yang memperoleh kekuasaan secara turun-temurun dan menjabat seumur hidup.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pemerintahan yang dikendalikan oleh segelintir kelompok elit berdasarkan kekayaan, keluarga, atau kekuatan militer disebut...',
      options: ['Demokrasi', 'Republik', 'Unitarisme', 'Monarki', 'Oligarki'],
      correctAnswer: '4',
      explanation: 'Oligarki adalah pemerintahan yang dikendalikan oleh segelintir kelompok elit tertentu.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Perbedaan antara Republik dan Demokrasi dalam bentuk pemerintahan adalah...',
      options: [
        'Republik merujuk pada kepala negara presiden pilihan rakyat/perwakilan dengan batas masa jabatan, sedangkan Demokrasi bermakna pemerintahan dari, oleh, dan untuk rakyat melalui pemilu',
        'Republik dipimpin oleh raja turun-temurun, sedangkan Demokrasi dipimpin oleh segelintir elit kaya',
        'Republik tidak mengenal pemilihan umum, sedangkan Demokrasi melarang adanya undang-undang',
        'Republik hanya ada di negara serikat, sedangkan Demokrasi hanya di negara kesatuan',
        'Republik melarang adanya partai politik, sedangkan Demokrasi mewajibkan satu tokoh revolusioner'
      ],
      correctAnswer: '0',
      explanation: 'Republik dikepalai seorang presiden dengan masa jabatan dibatasi undang-undang, sedangkan Demokrasi menempatkan kekuasaan tertinggi di tangan rakyat lewat pemilu.',
      points: 2
    },

    // Poin 11: Bentuk Kekuasaan Max Weber (37-39)
    {
      type: 'mcq',
      stem: 'Menurut sosiolog Max Weber, kekuasaan sah yang bersumber dari tradisi atau adat istiadat turun-temurun yang dianggap suci (contoh: raja atau kepala suku) adalah...',
      options: [
        'Wewenang Karismatik',
        'Wewenang Tradisional',
        'Wewenang Legal-Rasional',
        'Wewenang Birokratik',
        'Wewenang Konstitusional'
      ],
      correctAnswer: '1',
      explanation: 'Max Weber membagi wewenang sah menjadi Tradisional (adat turun-temurun), Karismatik (daya tarik pribadi luar biasa), dan Legal-Rasional (hukum tertulis).',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Seorang tokoh revolusioner atau pemuka agama besar dipatuhi secara sukarela oleh pengikutnya karena daya tarik pribadi dan kewibawaan luar biasa. Wewenang tersebut menurut Max Weber disebut...',
      options: [
        'Wewenang Tradisional',
        'Wewenang Legal-Rasional',
        'Wewenang Karismatik',
        'Wewenang Operatif',
        'Wewenang Monarki'
      ],
      correctAnswer: '2',
      explanation: 'Wewenang Karismatik bersumber pada daya tarik pribadi, kewibawaan luar biasa, atau kemampuan khusus pemimpin.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Pengangkatan presiden, menteri, atau hakim sesuai prosedur hukum tertulis dan konstitusi yang berlaku sah merupakan contoh...',
      options: [
        'Wewenang Tradisional',
        'Wewenang Karismatik',
        'Wewenang Feodal',
        'Wewenang Legal-Rasional',
        'Wewenang Adat'
      ],
      correctAnswer: '3',
      explanation: 'Wewenang Legal-Rasional bersumber pada aturan hukum tertulis dan konstitusi yang berlaku sah.',
      points: 2
    },

    // Poin 12: Fungsi Lembaga Politik (40)
    {
      type: 'mcq',
      stem: 'Menyelenggarakan pemilihan umum untuk pergantian kepemimpinan secara damai dan konstitusional merupakan fungsi lembaga politik dalam hal...',
      options: [
        'Menjaga keamanan dari ancaman asing',
        'Memelihara ketertiban dalam negeri lewat polisi',
        'Menyediakan fasilitas pasar bebas',
        'Mengatur hubungan vertikal dengan Tuhan',
        'Mengatur proses politik'
      ],
      correctAnswer: '4',
      explanation: 'Fungsi lembaga politik meliputi memelihara ketertiban dalam negeri, menjaga keamanan luar negeri, mengusahakan kesejahteraan umum, dan mengatur proses politik (pemilu).',
      points: 2
    },

    // Poin 13: Lembaga Ekonomi (41)
    {
      type: 'mcq',
      stem: 'Lembaga ekonomi mengatur pemenuhan kebutuhan pokok (sandang, pangan, papan) melalui tiga kegiatan utama secara berurutan, yaitu...',
      options: [
        'Produksi (menghasilkan), distribusi (menyalurkan), dan konsumsi (menggunakan)',
        'Produksi, regulasi, dan internalisasi',
        'Konsumsi, pelembagaan, dan sosialisasi',
        'Distribusi, ekologi, dan reklamasi',
        'Agraris, demokrasi, dan konsumsi'
      ],
      correctAnswer: '0',
      explanation: 'Tiga kegiatan utama lembaga ekonomi adalah produksi, distribusi, dan konsumsi barang/jasa.',
      points: 2
    },

    // Poin 14: Pola-Pola Politik Ekonomi (42-43)
    {
      type: 'mcq',
      stem: 'Sistem ekonomi yang menyerahkan seluruh sumber daya dan alat produksi kepada negara demi pemerataan, di mana pemerintah pusat menentukan jenis, jumlah, dan harga barang, disebut...',
      options: [
        'Kapitalisme (Liberal)',
        'Sosialisme (Komando/Terpusat)',
        'Ekonomi Campuran',
        'Ekonomi Pasar Bebas',
        'Ekonomi Tersier'
      ],
      correctAnswer: '1',
      explanation: 'Sosialisme (Komando/Terpusat) dikuasai penuh oleh negara untuk menentukan jenis, jumlah, dan harga produksi demi pemerataan.',
      points: 2
    },
    {
      type: 'mcq',
      stem: 'Indonesia menganut sistem Ekonomi Campuran karena...',
      options: [
        'Menyerahkan seluruh harga sepenuhnya kepada pasar tanpa campur tangan negara',
        'Melarang pihak swasta memiliki usaha atau modal pribadi sama sekali',
        'Memberi kebebasan berusaha kepada swasta sambil negara menguasai cabang produksi yang menyangkut hajat hidup orang banyak',
        'Menghapus seluruh sektor perdagangan jasa perbankan dan ritel',
        'Hanya mengandalkan ekspor bahan mentah pertanian tanpa industri'
      ],
      correctAnswer: '2',
      explanation: 'Ekonomi Campuran menggabungkan kebebasan usaha swasta dengan intervensi dan penguasaan negara pada sektor penting bagi hajat hidup orang banyak.',
      points: 2
    },

    // Poin 15: Struktur Lembaga Ekonomi (44)
    {
      type: 'mcq',
      stem: 'Dalam struktur lembaga ekonomi, kegiatan pertanian, perikanan, dan pertambangan termasuk Sektor Agraris (Primer); pabrik pengolahan bahan mentah menjadi barang jadi termasuk Sektor Industri (Sekunder); sedangkan perbankan, transportasi, dan ritel termasuk...',
      options: [
        'Sektor Agraris (Primer)',
        'Sektor Manufaktur (Sekunder)',
        'Sektor Ekstraktif',
        'Sektor Perdagangan dan Jasa (Tersier)',
        'Sektor Komando Pusat'
      ],
      correctAnswer: '3',
      explanation: 'Sektor Perdagangan dan Jasa (Tersier) menyalurkan hasil produksi serta menyediakan layanan non-barang seperti perbankan, transportasi, asuransi, dan ritel.',
      points: 2
    },

    // Poin 16: Lembaga Agama (45)
    {
      type: 'mcq',
      stem: 'Sebagai sistem keyakinan dan praktik keagamaan yang telah dibakukan, peran utama lembaga agama dalam masyarakat adalah mengatur...',
      options: [
        'Mekanisme permintaan dan penawaran harga barang di pasar',
        'Pola menetap pasangan pengantin baru sesudah menikah',
        'Pembagian kewenangan antara pemerintah pusat dan negara bagian',
        'Penyediaan bekal keterampilan kerja di industri manufaktur',
        'Hubungan vertikal manusia dengan Tuhan serta hubungan horizontal antarumat manusia melalui ajaran moral suci'
      ],
      correctAnswer: '4',
      explanation: 'Lembaga agama mengatur hubungan vertikal manusia dengan Tuhan (kekuatan adikodrati) sekaligus hubungan horizontal antarumat manusia.',
      points: 2
    },

    // --- 5 Soal Esai x 2 poin = 10 ---
    {
      type: 'essay',
      stem: 'Sebutkan dan jelaskan 4 tingkatan kekuatan mengikat norma masyarakat (Usage, Folkways, Mores, Custom) beserta contohnya masing-masing, serta bedakan Pelembagaan dengan Internalisasi!',
      options: [],
      correctAnswer:
        '1. Cara (Usage): perbuatan individual bersanksi celaan ringan (contoh: makan berbunyi). 2. Kebiasaan (Folkways): perbuatan berulang yang dianggap baik (contoh: memberi salam kepada orang tua). 3. Tata kelakuan (Mores): norma pengatur/pengawas bersanksi berat (contoh: larangan mencuri). 4. Adat istiadat (Custom): menyatu kuat dengan perilaku dan bersanksi adat keras (contoh: hukum adat pembagian warisan). Pelembagaan adalah saat norma dikenal, diakui, dan ditaati; Internalisasi adalah saat norma mendarah daging menjadi kesadaran sendiri tanpa diawasi.',
      explanation:
        'Norma tumbuh dari Usage, Folkways, Mores, hingga Custom, lalu melalui Pelembagaan dan Internalisasi.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Jelaskan klasifikasi lembaga sosial menurut Gillin dan Gillin untuk pasangan berikut: (a) Crescive vs Enacted Institutions, (b) Basic vs Subsidiary Institutions, dan (c) Operative vs Regulative Institutions!',
      options: [],
      correctAnswer:
        '(a) Crescive tumbuh tidak sengaja dari adat istiadat (perkawinan, agama), sedangkan Enacted sengaja dibentuk untuk tujuan tertentu (sekolah, perbankan). (b) Basic sangat penting memelihara tata tertib (keluarga, sekolah, negara), sedangkan Subsidiary dianggap sekunder (lembaga rekreasi). (c) Operative menghimpun tata cara untuk tujuan tertentu (industri), sedangkan Regulative mengawasi tata kelakuan/adat (kejaksaan, pengadilan).',
      explanation:
        'Gillin dan Gillin mengklasifikasikan lembaga berdasarkan pertumbuhan, sistem nilai, penerimaan, penyebaran, dan fungsinya.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Jelaskan perbedaan bentuk perkawinan Poligini, Poliandri, Endogami, dan Eksogami, serta jelaskan 3 pola menetap sesudah perkawinan (Patrilokal, Matrilokal, Neolokal)!',
      options: [],
      correctAnswer:
        'Poligini adalah satu laki-laki menikahi lebih dari satu perempuan; Poliandri adalah satu perempuan menikahi lebih dari satu laki-laki. Endogami mencari pasangan di dalam lingkungan/suku/marga sendiri, sedangkan Eksogami di luar lingkungan/marga sendiri. Patrilokal tinggal di sekitar kerabat suami, Matrilokal tinggal di sekitar kerabat istri, dan Neolokal tinggal di tempat baru secara mandiri.',
      explanation:
        'Bentuk perkawinan dibedakan berdasarkan jumlah pasangan dan asal lingkungan sosial; pola menetap mencakup Patrilokal, Matrilokal, Bilokal, Neolokal, Avunkulokal, dan Natolokal.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Jelaskan perbedaan Fungsi Manifes dan Fungsi Laten lembaga pendidikan menurut Horton dan Hunt (berikan masing-masing 2 contoh), serta sebutkan 3 bentuk wewenang menurut Max Weber!',
      options: [],
      correctAnswer:
        'Fungsi manifes adalah fungsi nyata/disadari seperti bekal mencari nafkah, mengembangkan bakat, melestarikan budaya, dan partisipasi demokrasi. Fungsi laten adalah fungsi tersembunyi/tidak disadari seperti mengurangi pengendalian orang tua, sarana berpikir kritis/membangkang, mempertahankan kelas sosial, dan memperpanjang masa remaja. Tiga wewenang Max Weber: Tradisional (adat/raja), Karismatik (wibawa pribadi tokoh), dan Legal-Rasional (hukum tertulis/konstitusi).',
      explanation:
        'Horton dan Hunt membagi fungsi nyata (manifes) dan tersembunyi (laten); Max Weber membagi wewenang Tradisional, Karismatik, dan Legal-Rasional.',
      points: 2
    },
    {
      type: 'essay',
      stem: 'Bandingkan 3 pola politik ekonomi (Kapitalisme, Sosialisme, Ekonomi Campuran) serta jelaskan 3 sektor dalam struktur lembaga ekonomi (Primer, Sekunder, Tersier)!',
      options: [],
      correctAnswer:
        'Kapitalisme (Liberal) mengutamakan kebebasan swasta dan mekanisme pasar dengan campur tangan pemerintah minimal. Sosialisme (Komando) menyerahkan seluruh alat produksi dan penentuan harga kepada negara. Ekonomi Campuran menggabungkan kebebasan swasta dengan penguasaan negara atas cabang produksi hajat hidup orang banyak. Struktur ekonomi terdiri dari Sektor Agraris/Primer (mengolah SDA langsung), Sektor Industri/Sekunder (mengolah bahan mentah menjadi barang jadi), dan Sektor Perdagangan & Jasa/Tersier (menyalurkan barang & layanan non-barang).',
      explanation:
        'Pola politik ekonomi terdiri atas Kapitalisme, Sosialisme, dan Ekonomi Campuran; struktur ekonomi meliputi Primer, Sekunder, dan Tersier.',
      points: 2
    }
  ];

  sosiologiXQuestions.forEach((q, idx) => {
    store.questions.push({
      id: `q_sos_x_${idx + 1}`,
      quizId: SOSIOLOGI_X_ID,
      sortOrder: idx,
      type: q.type,
      stem: q.stem,
      imageUrl: q.imageUrl || '',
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

function seedBuiltinQuiz({ id, offsetMs, title, subject, grade, description, idPrefix, questions }) {
  if (store.quizzes.some((q) => q.id === id)) return;
  const now = new Date(Date.now() + offsetMs).toISOString();
  store.quizzes.unshift({
    id,
    title,
    subject,
    grade,
    description,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  });

  questions.forEach((q, idx) => {
    store.questions.push({
      id: `${idPrefix}_${idx + 1}`,
      quizId: id,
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

seedBuiltinQuiz({
  id: 'quiz_pancasila_bab1_p1_sd2',
  offsetMs: 8000,
  title: 'Soal Pancasila Bab 1 Bagian 1',
  subject: 'Pendidikan Pancasila',
  grade: 'Kelas 2 SD',
  description:
    'Bab 1 Bagian 1 (20 Pilihan Ganda A-C & 5 Esai): Arti Pancasila, Bunyi Sila 1–5, Simbol pada Perisai Garuda Pancasila, dan Makna Simbol Sila-Sila Pancasila.',
  idPrefix: 'q_pnc_b1p1',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_garuda.png',
      stem: 'Perhatikan gambar di bawah ini! Lambang negara Indonesia tersebut adalah...',
      options: ['Garuda Pancasila', 'Pohon beringin', 'Bintang emas'],
      correctAnswer: '0',
      explanation: 'Garuda Pancasila merupakan lambang negara Republik Indonesia.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kata Pancasila berasal dari kata panca dan sila. Arti kata "Pancasila" adalah...',
      options: ['Lima lambang', 'Lima dasar', 'Lima aturan'],
      correctAnswer: '1',
      explanation: 'Panca artinya lima dan sila artinya dasar, jadi Pancasila artinya lima dasar.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_garuda.png',
      stem: 'Perhatikan gambar Garuda Pancasila di bawah ini! Simbol-simbol sila Pancasila terdapat pada bagian...',
      options: ['Sayap', 'Ekor', 'Perisai di dada'],
      correctAnswer: '2',
      explanation: 'Kelima simbol sila Pancasila terletak pada perisai di dada Garuda Pancasila.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sila pertama Pancasila berbunyi...',
      options: [
        'Ketuhanan Yang Maha Esa',
        'Kemanusiaan yang adil dan beradab',
        'Persatuan Indonesia'
      ],
      correctAnswer: '0',
      explanation: 'Sila pertama Pancasila berbunyi "Ketuhanan Yang Maha Esa".',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bunyi sila ketiga Pancasila adalah...',
      options: [
        'Kemanusiaan yang adil dan beradab',
        'Persatuan Indonesia',
        'Keadilan sosial bagi seluruh rakyat Indonesia'
      ],
      correctAnswer: '1',
      explanation: 'Sila ketiga Pancasila berbunyi "Persatuan Indonesia".',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila1_bintang.png',
      stem: 'Perhatikan gambar simbol bintang emas berikut! Gambar tersebut merupakan simbol Pancasila sila...',
      options: ['Kedua', 'Ketiga', 'Pertama'],
      correctAnswer: '2',
      explanation: 'Simbol sila pertama Pancasila adalah bintang emas berlatar belakang hitam.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila1_bintang.png',
      stem: 'Perhatikan gambar simbol bintang emas sila pertama berikut! Warna latar belakang pada simbol tersebut adalah...',
      options: ['Hitam', 'Merah', 'Putih'],
      correctAnswer: '0',
      explanation: 'Simbol bintang emas memiliki latar belakang berwarna hitam yang melambangkan warna alam sebagai berkah Tuhan.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila1_bintang.png',
      stem: 'Perhatikan gambar simbol sila pertama berikut! Bintang berwarna kuning keemasan melambangkan...',
      options: [
        'Sikap berani membela negara',
        'Cahaya Tuhan sebagai cahaya bagi rohani manusia',
        'Persatuan dalam keragaman budaya'
      ],
      correctAnswer: '1',
      explanation: 'Cahaya bintang dapat menerangi langit malam yang gelap, melambangkan cahaya petunjuk Tuhan bagi rohani manusia.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Perhatikan gambar simbol tali rantai di bawah ini! Gambar tersebut adalah simbol Pancasila sila...',
      options: ['Pertama', 'Ketiga', 'Kedua'],
      correctAnswer: '2',
      explanation: 'Sila kedua "Kemanusiaan yang Adil dan Beradab" dilambangkan dengan tali rantai.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Perhatikan gambar simbol sila kedua berikut! Jumlah seluruh mata rantai pada gambar tersebut ada...',
      options: ['17', '10', '12'],
      correctAnswer: '0',
      explanation: 'Total tali rantai pada sila kedua ada tujuh belas, terdiri dari 8 mata rantai kotak dan 9 mata rantai lingkaran.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Pada simbol tali rantai sila kedua, mata rantai berbentuk kotak melambangkan..., sedangkan berbentuk lingkaran melambangkan...',
      options: [
        'Perempuan dan laki-laki',
        'Laki-laki dan perempuan',
        'Sandang dan pangan'
      ],
      correctAnswer: '1',
      explanation: 'Tali rantai kotak melambangkan laki-laki dan tali rantai lingkaran melambangkan perempuan.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Simbol sila kedua memiliki latar belakang berwarna merah yang melambangkan sikap...',
      options: ['Sabar', 'Sucinya hati', 'Berani'],
      correctAnswer: '2',
      explanation: 'Latar belakang berwarna merah pada simbol rantai dan kepala banteng melambangkan sikap berani.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila3_beringin.png',
      stem: 'Perhatikan gambar simbol pohon beringin berikut! Pohon yang memiliki daun rimbun, sulur gantung, dan akar tunjang kokoh tersebut adalah simbol sila...',
      options: ['Ketiga', 'Keempat', 'Pertama'],
      correctAnswer: '0',
      explanation: 'Sila ketiga Pancasila ("Persatuan Indonesia") dilambangkan dengan pohon beringin.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila3_beringin.png',
      stem: 'Banyaknya akar dan sulur yang terhubung pada satu pohon beringin melambangkan...',
      options: [
        'Kekayaan hasil panen petani',
        'Keragaman agama, suku bangsa, dan budaya yang tetap bersatu',
        'Keberanian dalam menghadapi bahaya'
      ],
      correctAnswer: '1',
      explanation: 'Akar dan sulur pohon beringin melambangkan keragaman agama, suku bangsa, dan budaya Indonesia yang tetap bersatu.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila3_beringin.png',
      stem: 'Latar belakang berwarna putih pada simbol sila ketiga dan sila kelima melambangkan...',
      options: [
        'Kejayaan dan keagungan',
        'Sikap berani',
        'Kesucian dan kemurnian'
      ],
      correctAnswer: '2',
      explanation: 'Latar belakang putih pada simbol pohon beringin dan kapas-padi melambangkan kesucian dan kemurnian.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila4_banteng.png',
      stem: 'Perhatikan gambar simbol kepala banteng berikut! Gambar tersebut melambangkan Pancasila sila...',
      options: ['Keempat', 'Kedua', 'Ketiga'],
      correctAnswer: '0',
      explanation: 'Sila keempat "Kerakyatan yang Dipimpin oleh Hikmat Kebijaksanaan dalam Permusyawaratan/Perwakilan" dilambangkan kepala banteng.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila4_banteng.png',
      stem: 'Banteng dipilih sebagai simbol sila keempat karena banteng adalah hewan yang gemar...',
      options: [
        'Hidup menyendiri di hutan',
        'Hidup berkelompok dan berkumpul',
        'Berpindah tempat setiap malam'
      ],
      correctAnswer: '1',
      explanation: 'Banteng gemar hidup berkelompok, melambangkan bangsa Indonesia yang suka berkumpul menyelesaikan masalah bersama (musyawarah).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Keputusan bersama yang dihasilkan dari kegiatan musyawarah disebut...',
      options: ['Aturan tertulis', 'Sanksi', 'Mufakat'],
      correctAnswer: '2',
      explanation: 'Musyawarah membahas masalah bersama untuk mencapai keputusan yang disebut mufakat.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila5_padi_kapas.png',
      stem: 'Perhatikan gambar simbol kapas dan padi berikut! Gambar tersebut melambangkan Pancasila sila...',
      options: ['Kelima', 'Ketiga', 'Kedua'],
      correctAnswer: '0',
      explanation: 'Sila kelima "Keadilan Sosial bagi Seluruh Rakyat Indonesia" dilambangkan dengan kapas dan padi.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila5_padi_kapas.png',
      stem: 'Pada simbol sila kelima, kapas melambangkan kebutuhan ... dan padi melambangkan kebutuhan ...',
      options: [
        'Pangan dan sandang',
        'Sandang (pakaian) dan pangan (makanan)',
        'Rumah dan sekolah'
      ],
      correctAnswer: '1',
      explanation: 'Kapas bahan pembuat pakaian (sandang), sedangkan padi diolah menjadi beras/nasi sebagai makanan utama (pangan).',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Apa arti dari kata "Pancasila"?',
      options: [],
      correctAnswer: 'Lima dasar (panca artinya lima, sila artinya dasar).',
      explanation: 'Pancasila berasal dari kata panca (lima) dan sila (dasar).',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_garuda.png',
      stem: 'Perhatikan perisai pada gambar Garuda Pancasila di bawah ini! Tuliskan simbol sila pertama sampai sila kelima Pancasila secara berurutan!',
      options: [],
      correctAnswer:
        '1. Bintang emas, 2. Tali rantai, 3. Pohon beringin, 4. Kepala banteng, 5. Kapas dan padi.',
      explanation: 'Urutan simbol Pancasila pada perisai adalah bintang, rantai, pohon beringin, kepala banteng, serta kapas dan padi.',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Apa makna dari simbol tali rantai pada sila kedua Pancasila?',
      options: [],
      correctAnswer:
        'Bangsa Indonesia saling bantu dan tolong-menolong (hubungan timbal balik antara laki-laki dan perempuan).',
      explanation: 'Tali rantai kotak (laki-laki) dan lingkaran (perempuan) saling terhubung melambangkan sikap saling tolong-menolong.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa yang dimaksud dengan musyawarah dan apa sebutan untuk hasil keputusannya?',
      options: [],
      correctAnswer:
        'Musyawarah adalah membahas masalah untuk mencapai keputusan bersama, dan hasilnya disebut mufakat.',
      explanation: 'Sesuai makna sila keempat, musyawarah dilakukan bersama untuk mencapai mufakat.',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila5_padi_kapas.png',
      stem: 'Apa yang dilambangkan oleh kapas dan padi pada simbol sila kelima Pancasila?',
      options: [],
      correctAnswer:
        'Kapas melambangkan sandang (pakaian) dan padi melambangkan pangan (makanan pokok) agar seluruh rakyat hidup sejahtera.',
      explanation: 'Kapas melambangkan sandang dan padi melambangkan pangan.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pancasila_bab1_p2_sd2',
  offsetMs: 9000,
  title: 'Soal Pancasila Bab 1 Bagian 2',
  subject: 'Pendidikan Pancasila',
  grade: 'Kelas 2 SD',
  description:
    'Bab 1 Bagian 2 (20 Pilihan Ganda A-C & 5 Esai): Penerapan Sila-Sila Pancasila di Lingkungan Rumah dan di Lingkungan Sekolah.',
  idPrefix: 'q_pnc_b1p2',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Menerapkan Pancasila di lingkungan rumah dapat membuat seluruh anggota keluarga hidup...',
      options: ['Rukun', 'Bertengkar', 'Berebutan'],
      correctAnswer: '0',
      explanation: 'Menerapkan nilai-nilai Pancasila di rumah membuat kita dan anggota keluarga hidup rukun.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila1_bintang.png',
      stem: 'Berikut ini yang merupakan contoh penerapan sila pertama Pancasila di rumah adalah...',
      options: [
        'Menonton pertunjukan daerah',
        'Berdoa bersama sebelum makan',
        'Membantu adik mengambil mainan'
      ],
      correctAnswer: '1',
      explanation: 'Berdoa sebelum makan dan beribadah bersama keluarga adalah penerapan sila pertama di rumah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat ada anggota keluarga yang sedang beribadah di rumah, sikap kita sebaiknya...',
      options: [
        'Menyalakan musik dengan keras',
        'Mengajaknya berbicara terus-menerus',
        'Mengecilkan suara televisi'
      ],
      correctAnswer: '2',
      explanation: 'Mengecilkan suara televisi agar tidak mengganggu anggota keluarga yang beribadah sesuai dengan sila pertama.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menolong ibu membersihkan kamar yang sedang kerepotan termasuk penerapan sila ... di rumah.',
      options: ['Kedua', 'Ketiga', 'Keempat'],
      correctAnswer: '0',
      explanation: 'Saling menolong antaranggota keluarga (seperti menolong ayah/ibu atau membantu adik) sesuai sila kedua Pancasila.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sikap menyayangi semua anggota keluarga tanpa membeda-bedakan mencerminkan sila...',
      options: ['Pertama', 'Kedua', 'Keempat'],
      correctAnswer: '1',
      explanation: 'Menyayangi semua anggota keluarga tanpa membedakan merupakan penerapan sila kedua.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila3_beringin.png',
      stem: 'Jika anggota keluarga memiliki hobi yang berbeda, sikap sesuai sila ketiga di rumah adalah...',
      options: [
        'Mengejek hobi anggota keluarga lain',
        'Memaksa semua memiliki hobi yang sama',
        'Menghargai perbedaan hobi anggota keluarga'
      ],
      correctAnswer: '2',
      explanation: 'Menghargai perbedaan hobi di dalam keluarga dan menonton pertunjukan daerah bersama adalah penerapan sila ketiga di rumah.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila4_banteng.png',
      stem: 'Saat keluarga ingin memutuskan sesuatu bersama di rumah, sikap yang sesuai sila keempat Pancasila adalah...',
      options: [
        'Bermusyawarah dan mendengarkan pendapat anggota keluarga',
        'Memaksakan kehendak sendiri',
        'Marah jika pendapatnya ditolak'
      ],
      correctAnswer: '0',
      explanation: 'Bermusyawarah, menyampaikan pendapat dengan santun, dan menerima hasil keputusan bersama sesuai sila keempat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika pendapat kita belum diterima dalam musyawarah keluarga, sikap kita sebaiknya...',
      options: [
        'Membantah keputusan keluarga',
        'Menerima hasil keputusan dengan lapang dada',
        'Pergi meninggalkan diskusi'
      ],
      correctAnswer: '1',
      explanation: 'Hasil keputusan musyawarah harus kita terima dan hormati dengan lapang dada.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila5_padi_kapas.png',
      stem: 'Contoh penerapan sila kelima Pancasila di lingkungan rumah adalah...',
      options: [
        'Membuang makanan yang tidak disukai',
        'Menuntut hadiah yang mahal',
        'Mengajak anggota keluarga berhemat dan bersikap adil'
      ],
      correctAnswer: '2',
      explanation: 'Bersikap adil, berhemat, menghindari gaya hidup mewah, serta memuji karya keluarga adalah penerapan sila kelima di rumah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Belajar bersama kakak dan adik di rumah agar berprestasi di sekolah merupakan contoh penerapan sila...',
      options: ['Kelima', 'Pertama', 'Keempat'],
      correctAnswer: '0',
      explanation: 'Belajar tekun bersama kakak dan adik agar berprestasi termasuk penerapan sila kelima Pancasila di rumah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Berikut ini yang bukan termasuk warga sekolah adalah...',
      options: [
        'Guru dan petugas kebersihan',
        'Tetangga di sekitar rumah',
        'Penjaga sekolah dan penjual di kantin'
      ],
      correctAnswer: '1',
      explanation: 'Warga sekolah terdiri dari guru, siswa, penjaga sekolah, petugas kebersihan, dan penjual makanan di kantin.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila1_bintang.png',
      stem: 'Di kelas ada teman yang sedang berpuasa. Sikap sesuai sila pertama Pancasila di sekolah adalah...',
      options: [
        'Makan dan minum di depan teman tersebut',
        'Mengolok-olok teman yang berpuasa',
        'Tidak makan di depan teman yang sedang berpuasa'
      ],
      correctAnswer: '2',
      explanation: 'Tidak makan di depan teman yang berpuasa serta memberi kesempatan teman beribadah sesuai sila pertama.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Ketika ada teman yang sakit meskipun berbeda agama, sikap sesuai sila pertama Pancasila adalah...',
      options: [
        'Menjenguk dan mendoakannya',
        'Membiarkannya saja',
        'Tidak mau menyapanya'
      ],
      correctAnswer: '0',
      explanation: 'Menjenguk teman yang sakit meskipun berbeda agama adalah wujud toleransi sesuai sila pertama.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Tiba-tiba temanmu terjatuh saat pelajaran olahraga di lapangan. Sikap sesuai sila kedua adalah...',
      options: [
        'Menertawakannya bersama teman lain',
        'Segera menolong teman tersebut',
        'Berlari meninggalkannya'
      ],
      correctAnswer: '1',
      explanation: 'Menolong teman yang membutuhkan pertolongan (misalnya saat terjatuh) adalah penerapan sila kedua.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Mengantre kamar mandi sekolah dengan tertib merupakan contoh penerapan Pancasila sila...',
      options: ['Pertama', 'Ketiga', 'Kedua'],
      correctAnswer: '2',
      explanation: 'Antre kamar mandi dengan tertib dan mengumpulkan sumbangan termasuk contoh penerapan sila kedua di sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila3_beringin.png',
      stem: 'Di sekolah kita memiliki teman dari berbagai suku bangsa dan bahasa daerah. Penerapan sila ketiga adalah...',
      options: [
        'Bermain dengan semua teman tanpa membeda-bedakan suku dan budaya',
        'Hanya bermain dengan teman satu daerah saja',
        'Malu membawa makanan tradisional ke sekolah'
      ],
      correctAnswer: '0',
      explanation: 'Bermain dengan semua teman tanpa memandang perbedaan bahasa, suku bangsa, dan budaya mencerminkan sila ketiga.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selain berteman tanpa membeda-bedakan, contoh lain penerapan sila ketiga di sekolah adalah...',
      options: [
        'Berdebat keras saat diskusi kelas',
        'Belajar tari daerah dan memakai produk dalam negeri',
        'Menyisihkan uang jajan untuk ditabung'
      ],
      correctAnswer: '1',
      explanation: 'Memakai produk dalam negeri, membawa makanan tradisional, serta belajar tari/musik daerah di sekolah sesuai sila ketiga.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila4_banteng.png',
      stem: 'Saat memilih ketua kelas, kegiatan yang mencerminkan sila keempat Pancasila adalah...',
      options: [
        'Menunjuk teman paling dekat tanpa diskusi',
        'Memilih dengan cara bertengkar',
        'Memilih melalui musyawarah atau voting dan menerima hasilnya'
      ],
      correctAnswer: '2',
      explanation: 'Memilih ketua kelas dengan musyawarah atau voting serta menerima hasilnya dengan lapang dada sesuai sila keempat.',
      points: 3
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/pnc_sila5_padi_kapas.png',
      stem: 'Ketika teman menunjukkan hasil karyanya di sekolah, sikap sesuai sila kelima Pancasila adalah...',
      options: [
        'Memuji dan menghargai hasil karya teman',
        'Mengejek hasil karya teman',
        'Merasa iri dan tidak mau berteman'
      ],
      correctAnswer: '0',
      explanation: 'Menghargai dan memuji hasil karya teman merupakan penerapan sila kelima Pancasila di sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Membawa bekal dari rumah agar bisa menghemat dan menabung uang jajan termasuk penerapan sila ... di sekolah.',
      options: ['Ketiga', 'Kelima', 'Keempat'],
      correctAnswer: '1',
      explanation: 'Menyisihkan uang jajan untuk ditabung, jajan secukupnya, dan tidak bergaya mewah sesuai dengan sila kelima.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila1_bintang.png',
      stem: 'Tuliskan 2 contoh penerapan sila pertama Pancasila di rumah!',
      options: [],
      correctAnswer:
        'Beribadah bersama anggota keluarga, berdoa sebelum makan, atau mengecilkan suara televisi saat keluarga beribadah.',
      explanation: 'Beribadah bersama, berdoa sebelum makan, dan jujur kepada keluarga merupakan contoh sila pertama di rumah.',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila2_rantai.png',
      stem: 'Tuliskan 2 contoh penerapan sila kedua Pancasila di sekolah!',
      options: [],
      correctAnswer:
        'Menolong teman yang membutuhkan pertolongan, mengumpulkan sumbangan, atau antre kamar mandi dengan tertib.',
      explanation: 'Saling menolong, menyayangi teman tanpa membedakan, dan antre tertib mencerminkan sila kedua.',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila3_beringin.png',
      stem: 'Bagaimana cara menerapkan sila ketiga Pancasila terhadap teman di sekolah yang berbeda suku dan budaya?',
      options: [],
      correctAnswer:
        'Bermain dengan semua teman tanpa membedakan suku, bahasa, dan budaya, serta menghargai budaya daerah.',
      explanation: 'Perbedaan suku dan budaya adalah kekayaan bangsa yang tidak menghalangi kita berteman.',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila4_banteng.png',
      stem: 'Sebutkan 2 cara bermusyawarah yang baik sesuai sila keempat saat berdiskusi di kelas!',
      options: [],
      correctAnswer:
        'Menyampaikan pendapat dengan santun, mendengarkan pendapat teman, dan menerima hasil keputusan dengan lapang dada.',
      explanation: 'Dalam musyawarah kita harus santun berbicara, mendengarkan orang lain, dan menerima keputusan bersama.',
      points: 8
    },
    {
      type: 'essay',
      imageUrl: '/soal-img/pnc_sila5_padi_kapas.png',
      stem: 'Sebutkan 2 contoh penerapan sila kelima Pancasila di lingkungan sekolah!',
      options: [],
      correctAnswer:
        'Memuji hasil karya teman, menyisihkan uang jajan untuk ditabung, atau belajar bersama teman untuk meraih prestasi.',
      explanation: 'Menghargai karya teman, berhemat/menabung, dan tekun belajar sesuai sila kelima.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pancasila_bab2_p1_sd2',
  offsetMs: 11000,
  title: 'Soal Pancasila Bab 2 Bagian 1',
  subject: 'Pendidikan Pancasila',
  grade: 'Kelas 2 SD',
  description:
    'Bab 2 Bagian 1 (20 Pilihan Ganda A-C & 5 Esai): Makna Aturan di Rumah, Macam Aturan di Rumah (Pagi, Siang, Sore, Malam), serta Contoh Sikap Toni & Bayu.',
  idPrefix: 'q_pnc_b2p1',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Aturan di rumah dan di sekolah dibuat agar kehidupan berjalan...',
      options: ['Tertib dan teratur', 'Kacau dan ribut', 'Lambat dan sulit'],
      correctAnswer: '0',
      explanation: 'Setiap keluarga dan sekolah memiliki aturan agar kehidupan berjalan tertib dan teratur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Aturan yang ada di rumah dan di sekolah berisi...',
      options: [
        'Hadiah dan mainan saja',
        'Perintah dan larangan',
        'Cerita dan lagu'
      ],
      correctAnswer: '1',
      explanation: 'Aturan di rumah maupun di sekolah berisi perintah dan larangan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Aturan di rumah biasanya dibuat dalam bentuk aturan...',
      options: ['Tertulis di papan', 'Surat resmi kepala sekolah', 'Tidak tertulis'],
      correctAnswer: '2',
      explanation: 'Aturan di rumah dibuat untuk semua penghuni rumah dan biasanya berupa aturan tidak tertulis.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Aturan di rumah harus dipatuhi oleh...',
      options: [
        'Seluruh anggota keluarga',
        'Anak-anak saja',
        'Ayah dan ibu saja'
      ],
      correctAnswer: '0',
      explanation: 'Aturan di rumah berlaku dan harus dipatuhi oleh seluruh anggota keluarga.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apabila ada anggota keluarga yang melanggar aturan di rumah, biasanya akan diberi...',
      options: ['Pujian', 'Sanksi', 'Hadiah'],
      correctAnswer: '1',
      explanation: 'Tidak mematuhi aturan membuat rumah tidak tertib dan pelanggarnya biasanya diberi sanksi atau teguran.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menurut aturan umum yang berlaku di rumah, apabila orang tua memberikan nasihat, sikap kita sebaiknya...',
      options: [
        'Membantahnya karena merasa paling benar',
        'Mengabaikannya sambil terus bermain',
        'Mematuhi nasihat orang tua'
      ],
      correctAnswer: '2',
      explanation: 'Mematuhi nasihat orang tua merupakan salah satu aturan umum yang berlaku di lingkungan rumah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Membantu adik yang terjatuh di rumah merupakan bentuk pelaksanaan aturan berupa...',
      options: [
        'Kasih sayang kepada anggota keluarga',
        'Persaingan antar saudara',
        'Pelanggaran aturan rumah'
      ],
      correctAnswer: '0',
      explanation: 'Menyayangi anggota keluarga termasuk aturan umum di rumah, seperti membantu adik yang terjatuh.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat ingin mengambil keputusan bersama di rumah, aturan yang baik adalah...',
      options: [
        'Menangis agar dituruti',
        'Bermusyawarah dan menyampaikan pendapat dengan sopan',
        'Memutuskan sendiri diam-diam'
      ],
      correctAnswer: '1',
      explanation: 'Aturan umum di rumah mencakup bermusyawarah saat memutuskan sesuatu serta menyampaikan pendapat dengan sopan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Setelah bangun tidur di pagi hari, hal pertama yang sesuai aturan di pagi hari adalah...',
      options: [
        'Langsung bermain sepeda',
        'Tidur kembali sampai siang',
        'Merapikan tempat tidur'
      ],
      correctAnswer: '2',
      explanation: 'Aturan di pagi hari: merapikan tempat tidur, mandi pagi, makan pagi, dan pamit kepada orang tua.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sebelum berangkat ke sekolah pada pagi hari, sikap anak yang patuh aturan adalah...',
      options: [
        'Berpamitan kepada orang tua',
        'Pergi diam-diam tanpa izin',
        'Meninggalkan piring kotor di sofa'
      ],
      correctAnswer: '0',
      explanation: 'Berpamitan kepada orang tua sebelum berangkat sekolah termasuk aturan di pagi hari.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat baru tiba di rumah sepulang sekolah pada siang hari, langkah yang benar saat akan masuk rumah adalah...',
      options: [
        'Langsung melempar tas ke kasur',
        'Mengucapkan salam saat akan masuk rumah',
        'Memakai sepatu masuk ke kamar tidur'
      ],
      correctAnswer: '1',
      explanation: 'Aturan di siang hari saat pulang sekolah diawali dengan mengucapkan salam saat akan masuk rumah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sesudah masuk rumah pada siang hari, sepatu sebaiknya diletakkan di...',
      options: [
        'Atas meja makan',
        'Dalam lemari baju',
        'Rak sepatu'
      ],
      correctAnswer: '2',
      explanation: 'Meletakkan sepatu di rak sepatu menjaga rumah tetap rapi sepulang sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Setelah mengganti seragam dengan pakaian rumah dan makan siang, piring yang kotor sebaiknya...',
      options: [
        'Dicuci lalu disimpan di rak',
        'Dibiarkan menumpuk di meja',
        'Dibuang ke tempat sampah'
      ],
      correctAnswer: '0',
      explanation: 'Salah satu aturan di siang hari adalah mencuci piring kotor, lalu menyimpannya di rak serta tidur siang.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Ketika ingin bermain di luar rumah bersama teman pada sore hari, aturan yang harus dilakukan pada pintu pagar adalah...',
      options: [
        'Membiarkan pagar terbuka lebar',
        'Menutup pagar saat ingin bermain di luar rumah',
        'Mengunci teman di luar pagar'
      ],
      correctAnswer: '1',
      explanation: 'Aturan di sore hari antara lain mengerjakan tugas, membantu ibu, menutup pagar saat bermain di luar rumah, dan mandi sore.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Setelah selesai bermain di luar rumah pada sore hari, agar badan tetap bersih dan sehat kita harus...',
      options: [
        'Langsung tidur malam',
        'Makan malam dengan tangan kotor',
        'Mandi sore'
      ],
      correctAnswer: '2',
      explanation: 'Setelah bermain di sore hari, jangan lupa membersihkan diri dengan cara mandi sore.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Salah satu aturan di malam hari sebelum makan bersama keluarga adalah...',
      options: [
        'Berdoa sebelum makan bersama keluarga',
        'Menyalakan lampu kamar saat tidur',
        'Menonton televisi sampai larut malam'
      ],
      correctAnswer: '0',
      explanation: 'Pada malam hari kita berdoa sebelum makan bersama keluarga, menyiapkan buku pelajaran esok hari, menyikat gigi, lalu mematikan lampu dan berdoa sebelum tidur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Agar buku pelajaran besok tidak ada yang tertinggal saat pagi hari, sebaiknya pada malam hari kita...',
      options: [
        'Menunggu ibu menyiapkan di pagi hari',
        'Menyiapkan buku pelajaran untuk esok hari',
        'Membaca komik hingga pagi'
      ],
      correctAnswer: '1',
      explanation: 'Menyiapkan buku pelajaran untuk esok hari dan mengulang pelajaran hari ini adalah aturan baik di malam hari.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Pada malam hari sebelum tidur, aturan untuk menjaga kebersihan gigi dan menghemat listrik adalah...',
      options: [
        'Makan permen dan menyalakan lampu terang',
        'Bermain bola di kamar',
        'Menyikat gigi, mematikan lampu, dan berdoa sebelum tidur'
      ],
      correctAnswer: '2',
      explanation: 'Menyikat gigi sebelum tidur serta mematikan lampu dan berdoa sebelum tidur merupakan aturan di malam hari.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam cerita di rumah, Toni langsung bermain sepulang sekolah tanpa merapikan kamar, tidak istirahat, dan tidak izin ibu. Akibat yang dialami Toni adalah...',
      options: [
        'Toni mudah sakit, seragam kotor, dan membuat ibu sedih',
        'Kamar Toni menjadi sangat rapi',
        'Ibu semakin bangga kepada Toni'
      ],
      correctAnswer: '0',
      explanation: 'Toni tidak mematuhi aturan rumah sehingga kurang istirahat (mudah sakit), seragamnya kotor, dan ibu sedih karena tidak santun.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Berbeda dengan Toni, Bayu meletakkan pakaian kotor di tempatnya, makan dan istirahat sepulang sekolah, serta izin ibu sebelum bermain. Manfaatnya bagi Bayu adalah...',
      options: [
        'Bayu dimarahi oleh ibu',
        'Kesehatan Bayu terjaga dan ibu semakin menyayangi Bayu',
        'Suasana rumah menjadi kacau'
      ],
      correctAnswer: '1',
      explanation: 'Sikap Bayu yang patuh aturan membuat kesehatannya terjaga, ibu semakin menyayanginya, dan suasana rumah nyaman.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Apa perbedaan aturan di rumah dengan aturan di sekolah dalam hal sifat penulisannya, dan apa manfaat mematuhi aturan di rumah?',
      options: [],
      correctAnswer:
        'Aturan di rumah biasanya tidak tertulis, sedangkan aturan di sekolah ada yang tertulis dan tidak tertulis. Manfaatnya membuat suasana rumah tertib, nyaman, dan hubungan keluarga akrab.',
      explanation: 'Aturan rumah membuat suasana rumah tertib, nyaman, dan akrab.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 contoh aturan umum yang berlaku di rumah!',
      options: [],
      correctAnswer:
        'Beribadah bersama anggota keluarga, mematuhi nasihat orang tua, menyayangi anggota keluarga, berbicara santun, dan bermusyawarah.',
      explanation: 'Aturan umum di rumah meliputi beribadah bersama, patuh nasihat orang tua, menyayangi keluarga, santun berbicara, dan musyawarah.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan 3 kegiatan yang termasuk aturan di pagi hari sebelum berangkat ke sekolah!',
      options: [],
      correctAnswer:
        'Merapikan tempat tidur, mandi pagi, makan pagi (sarapan), dan pamit kepada orang tua.',
      explanation: 'Keempat aturan pagi hari membantu anak berangkat ke sekolah dengan rapi dan segar.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan 3 kegiatan aturan di siang hari sepulang sekolah!',
      options: [],
      correctAnswer:
        'Mengucapkan salam saat masuk rumah, meletakkan sepatu di rak, mengganti seragam dengan pakaian rumah, makan siang, mencuci piring kotor, dan tidur siang.',
      explanation: 'Aturan siang hari menjaga kebersihan rumah dan kesehatan tubuh setelah bersekolah.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Antara sikap Toni dan Bayu di rumah, sikap siapakah yang baik untuk kamu tiru dan mengapa?',
      options: [],
      correctAnswer:
        'Sikap Bayu karena Bayu mematuhi aturan rumah seperti menjaga kerapian kamar, beristirahat, dan meminta izin kepada ibu sebelum bermain.',
      explanation: 'Mematuhi aturan seperti Bayu menjaga kesehatan, membuat rumah nyaman, dan disayangi orang tua.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pancasila_bab2_p2_sd2',
  offsetMs: 12000,
  title: 'Soal Pancasila Bab 2 Bagian 2',
  subject: 'Pendidikan Pancasila',
  grade: 'Kelas 2 SD',
  description:
    'Bab 2 Bagian 2 (20 Pilihan Ganda A-C & 5 Esai): Tata Tertib Sekolah, Aturan Berbicara, Aturan Berpakaian, Aturan Berperilaku, dan Contoh Sikap Dimas.',
  idPrefix: 'q_pnc_b2p2',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Aturan yang berlaku di lingkungan sekolah disebut juga...',
      options: [
        'Tata tertib sekolah',
        'Jadwal bermain',
        'Aturan rumah tangga'
      ],
      correctAnswer: '0',
      explanation: 'Aturan di sekolah disebut juga tata tertib sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tata tertib sekolah biasanya dibuat oleh ... atas persetujuan warga sekolah.',
      options: ['Ketua kelas', 'Kepala sekolah', 'Penjaga kantin'],
      correctAnswer: '1',
      explanation: 'Tata tertib sekolah dibuat oleh kepala sekolah atas persetujuan warga sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tata tertib sekolah berlaku untuk...',
      options: [
        'Siswa baru saja',
        'Guru piket saja',
        'Seluruh warga sekolah'
      ],
      correctAnswer: '2',
      explanation: 'Tata tertib sekolah berlaku untuk seluruh warga sekolah agar kegiatan sekolah berjalan tertib.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Salah satu akibat jika warga sekolah melanggar tata tertib sekolah adalah...',
      options: [
        'Mengganggu warga sekolah lain dan mendapat hukuman atau sanksi',
        'Kegiatan belajar menjadi semakin tenang',
        'Mendapat nilai tertinggi di kelas'
      ],
      correctAnswer: '0',
      explanation: 'Pelanggaran tata tertib sekolah mengganggu warga sekolah lain dan pelanggarnya akan mendapat hukuman atau sanksi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Aturan sekolah mengatur siswa dalam tiga hal utama, yaitu cara...',
      options: [
        'Makan, tidur, dan bermain di rumah',
        'Berbicara, berpakaian, dan berperilaku',
        'Belanja, menonton TV, dan piknik'
      ],
      correctAnswer: '1',
      explanation: 'Aturan di sekolah mengatur cara berbicara, cara berpakaian, dan cara berperilaku siswa.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat guru sedang menjelaskan pelajaran dan kita ingin bertanya atau berpendapat, aturan berbicara yang baik adalah...',
      options: [
        'Berteriak agar cepat didengar',
        'Langsung memotong pembicaraan guru',
        'Meminta izin sebelum berbicara dengan bahasa yang santun'
      ],
      correctAnswer: '2',
      explanation: 'Aturan saat berbicara di sekolah meliputi meminta izin sebelum berbicara dan memakai bahasa yang santun.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika tidak setuju dengan pendapat teman saat berdiskusi di sekolah, kita harus menyatakannya dengan...',
      options: [
        'Santun dan menghormati pendapat yang berbeda',
        'Marah dan mengejek teman',
        'Pergi keluar kelas'
      ],
      correctAnswer: '0',
      explanation: 'Kita harus menyatakan rasa tidak setuju dengan santun serta menghormati pendapat teman yang berbeda.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Melaksanakan aturan berbicara dengan santun dan jujur di sekolah akan membuat kita dan lawan bicara merasa...',
      options: ['Kesal', 'Nyaman', 'Takut'],
      correctAnswer: '1',
      explanation: 'Mematuhi aturan saat berbicara membuat kita dan lawan bicara merasa nyaman.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Berikut ini yang termasuk kelengkapan seragam sekolah adalah...',
      options: [
        'Sepatu roda dan kacamata hitam',
        'Jaket tidur dan sandal jepit',
        'Dasi, topi, ikat pinggang, dan bet'
      ],
      correctAnswer: '2',
      explanation: 'Dasi, topi, ikat pinggang, dan bet merupakan kelengkapan seragam sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Agar terlihat rapi sesuai aturan berpakaian di sekolah, baju seragam sebaiknya...',
      options: [
        'Dimasukkan ke dalam celana atau rok dan dikancingkan dengan rapi',
        'Dikeluarkan dari celana atau rok',
        'Digulung hingga ke siku dengan kancing terbuka'
      ],
      correctAnswer: '0',
      explanation: 'Aturan berpakaian rapi meliputi memakai seragam sesuai jadwal, memasukkan baju ke celana/rok, dan mengancingkan baju dengan rapi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat berpapasan dengan guru di sekolah, perilaku yang sesuai aturan adalah...',
      options: [
        'Berlari menjauh tanpa menyapa',
        'Menghormati guru dan mengucapkan salam dengan sopan',
        'Menoleh ke arah lain'
      ],
      correctAnswer: '1',
      explanation: 'Menghormati guru (seperti menyapa "Selamat pagi. Permisi, Bu.") adalah aturan berperilaku di sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Agar ruang kelas selalu bersih dan nyaman dipakai belajar, siswa harus...',
      options: [
        'Membuang sampah di laci meja',
        'Menunggu ibu guru menyapu kelas',
        'Melaksanakan piket sesuai jadwal'
      ],
      correctAnswer: '2',
      explanation: 'Melaksanakan piket sesuai jadwal dan menjaga kebersihan sekolah merupakan salah satu tata tertib sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat sedang mengerjakan ulangan di kelas, perilaku yang wajib kita terapkan adalah...',
      options: [
        'Mengerjakan ulangan dengan jujur dan tertib',
        'Melihat jawaban teman di sebelah',
        'Mengobrol keras dengan teman'
      ],
      correctAnswer: '0',
      explanation: 'Mengerjakan ulangan dengan jujur dan tertib adalah contoh aturan berperilaku di sekolah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kapan siswa diperbolehkan jajan di kantin sekolah sesuai aturan?',
      options: [
        'Saat guru sedang mengajar di kelas',
        'Hanya pada jam istirahat',
        'Saat upacara bendera berlangsung'
      ],
      correctAnswer: '1',
      explanation: 'Aturan berperilaku di sekolah mengatur siswa untuk jajan di kantin hanya pada jam istirahat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kapan waktu terbaik tiba di sekolah agar tidak terlambat?',
      options: [
        'Setelah bel pelajaran kedua berbunyi',
        'Saat jam istirahat tiba',
        'Sebelum bel masuk berbunyi'
      ],
      correctAnswer: '2',
      explanation: 'Siswa harus tiba di sekolah sebelum bel masuk berbunyi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika kamu perlu keluar kelas saat jam pelajaran atau ingin meminjam barang milik teman, kamu wajib...',
      options: [
        'Meminta izin terlebih dahulu kepada guru atau teman',
        'Langsung keluar dan mengambil barangnya',
        'Menunggu bel pulang baru bicara'
      ],
      correctAnswer: '0',
      explanation: 'Aturan sekolah mewajibkan siswa meminta izin guru ketika keluar kelas dan meminta izin jika meminjam barang teman.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bagaimana sikap yang benar ketika mengikuti upacara bendera di sekolah?',
      options: [
        'Mengobrol dengan teman di barisan',
        'Mengikuti upacara bendera dengan tertib',
        'Duduk-duduk di kantin'
      ],
      correctAnswer: '1',
      explanation: 'Siswa harus mengikuti upacara bendera dengan tertib tanpa mengobrol.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam cerita Dimas di sekolah, Dimas sering datang terlambat dan lupa memakai dasi. Akibatnya adalah...',
      options: [
        'Dimas mendapat hadiah dari guru',
        'Kelas menjadi jauh lebih sunyi',
        'Dimas ditegur guru, kegiatan belajar siswa lain terganggu, dan Dimas tidak belajar dengan tenang'
      ],
      correctAnswer: '2',
      explanation: 'Datang terlambat dan tidak memakai seragam lengkap mengganggu kegiatan belajar siswa lain dan membuat Dimas tidak tenang belajar.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat upacara, Dimas sering mengobrol dengan temannya sehingga tidak tertib. Dampak sikap Dimas bagi teman di sebelahnya adalah...',
      options: [
        'Teman yang berdiri di sebelahnya merasa terganggu',
        'Teman di sebelahnya semakin fokus',
        'Upacara berlangsung lebih khidmat'
      ],
      correctAnswer: '0',
      explanation: 'Mengobrol saat upacara mengganggu teman lain yang berdiri di sebelah kita.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sekolah yang tertib akan menciptakan siswa-siswa yang...',
      options: [
        'Malas dan suka terlambat',
        'Cerdas dan berbudi pekerti baik',
        'Tidak saling mengenal'
      ],
      correctAnswer: '1',
      explanation: 'Sekolah yang tertib menciptakan suasana belajar nyaman serta siswa-siswa yang cerdas dan berbudi pekerti baik.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Apa manfaat mematuhi tata tertib sekolah bagi kegiatan belajar?',
      options: [],
      correctAnswer:
        'Kegiatan sekolah berjalan teratur, lancar, nyaman, hubungan antarwarga baik, dan menciptakan siswa cerdas serta berbudi pekerti baik.',
      explanation: 'Tata tertib membuat suasana sekolah teratur, lancar, dan nyaman bagi seluruh warga sekolah.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 aturan saat berbicara di sekolah!',
      options: [],
      correctAnswer:
        'Berbicara jujur, meminta izin sebelum berbicara, mendengarkan teman yang sedang berbicara, menyatakan tidak setuju dengan santun, dan menghormati pendapat teman.',
      explanation: 'Aturan berbicara menjaga kenyamanan dan rasa saling menghargai saat berdiskusi di kelas.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 cara berpakaian yang rapi sesuai aturan sekolah beserta contoh kelengkapan seragam!',
      options: [],
      correctAnswer:
        'Memakai seragam sesuai jadwal, memasukkan baju ke dalam celana atau rok dengan rapi, mengancingkan baju, dan memakai kelengkapan seperti dasi, topi, ikat pinggang, dan bet.',
      explanation: 'Berpakaian seragam lengkap dan rapi menunjukkan sikap siswa yang patuh aturan sekolah.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 contoh aturan saat berperilaku di sekolah!',
      options: [],
      correctAnswer:
        'Menghormati guru, melaksanakan piket sesuai jadwal, mengerjakan ulangan dengan jujur, jajan di kantin saat istirahat, tiba sebelum bel masuk, dan tertib mengikuti upacara.',
      explanation: 'Berperilaku tertib membuat kegiatan belajar di sekolah berjalan lancar dan nyaman.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa akibat dari sikap Dimas yang sering datang terlambat dan mengobrol saat upacara bendera di sekolah?',
      options: [],
      correctAnswer:
        'Dimas ditegur ibu guru, tidak dapat belajar dengan tenang, dan mengganggu teman atau siswa lain.',
      explanation: 'Melanggar tata tertib seperti terlambat dan mengobrol saat upacara merugikan diri sendiri dan mengganggu teman lain.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pai_bab2_sd2',
  offsetMs: 13000,
  title: 'Soal PAI Bab 2 — Asmaulhusna',
  subject: 'Pendidikan Agama Islam',
  grade: 'Kelas 2 SD',
  description:
    'Bab 2 Bagian 1 (20 Pilihan Ganda A-C & 5 Esai): Arti dan Pengamalan Asmaulhusna Al-Hafiz, Al-Waliy, Al-\'Alim, dan Al-Khabir.',
  idPrefix: 'q_pai_b2',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Pada kisah pembuka Bab 2, saat terjadi gempa bumi semua warga selamat karena Allah Swt. memiliki sifat...',
      options: ['Al-Khabir', 'Al-Waliy', 'Al-\'Alim'],
      correctAnswer: '1',
      explanation: 'Allah Swt. menyelamatkan warga dari gempa bumi karena memiliki sifat Al-Waliy yang artinya Maha Melindungi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari asmaulhusna Al-Hafiz adalah...',
      options: [
        'Maha Memelihara atau Maha Menjaga',
        'Maha Melindungi dari bahaya',
        'Maha Mengetahui segala sesuatu'
      ],
      correctAnswer: '0',
      explanation: 'Al-Hafiz artinya Maha Memelihara dan juga berarti Maha Menjaga.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Allah Swt. memelihara segala sesuatu dari kerusakan serta menjaga manusia dari bencana dan keburukan karena bersifat...',
      options: ['Al-\'Alim', 'Al-Khabir', 'Al-Hafiz'],
      correctAnswer: '2',
      explanation: 'Sifat Allah Swt. Al-Hafiz berarti memelihara semua yang ada di bumi dari kerusakan, bahaya, dan keburukan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafal Arab berikut: اَلْحَفِيْظُ . Lafal asmaulhusna tersebut dibaca...',
      options: ['Al-Hafiz', 'Al-Waliy', 'Al-Khabir'],
      correctAnswer: '0',
      explanation: 'Lafal Arab اَلْحَفِيْظُ dibaca Al-Hafiz yang artinya Maha Memelihara.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Salah satu cara meneladani sifat Al-Hafiz dengan memelihara kesehatan badan adalah...',
      options: [
        'Tidur terlalu larut malam setiap hari',
        'Rajin mandi, berolahraga, dan makan makanan bergizi',
        'Jajan sembarangan di pinggir jalan'
      ],
      correctAnswer: '1',
      explanation: 'Kita mengamalkan Al-Hafiz dengan memelihara kesehatan badan seperti rajin mandi, berolahraga, dan makan makanan bergizi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menjaga kelestarian lingkungan dan alam serta menjaga hati dari sifat iri, dengki, dan sombong mencerminkan sifat...',
      options: ['Al-Khabir', 'Al-\'Alim', 'Al-Hafiz'],
      correctAnswer: '2',
      explanation: 'Menjaga kelestarian alam dan menjaga hati dari iri, dengki, serta sombong adalah cara mengamalkan Al-Hafiz.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari asmaulhusna Al-Waliy adalah...',
      options: ['Maha Melindungi', 'Maha Mengetahui', 'Maha Teliti'],
      correctAnswer: '0',
      explanation: 'Allah Swt. memiliki sifat Al-Waliy yang artinya Maha Melindungi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selain melindungi manusia, hewan, dan tumbuhan di bumi, Allah Swt. juga melindungi ciptaan-Nya di langit seperti...',
      options: [
        'Rumah, gedung, dan jalan raya',
        'Bulan, bintang, dan planet-planet',
        'Kapal laut, kereta, dan mobil'
      ],
      correctAnswer: '1',
      explanation: 'Allah Swt. melindungi ciptaan-Nya yang ada di langit seperti bulan, bintang, dan planet-planet.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Contoh mengamalkan sifat Al-Waliy bersama teman di sekolah adalah...',
      options: [
        'Menertawakan teman yang sedang kesusahan',
        'Membiarkan teman yang berselisih paham',
        'Saling membantu, melindungi teman, dan mendamaikan yang berselisih'
      ],
      correctAnswer: '2',
      explanation: 'Mengamalkan Al-Waliy dapat dilakukan dengan saling melindungi sesama teman dan mendamaikan teman yang berselisih.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selalu mendoakan keselamatan untuk keluarga dan senantiasa berlindung kepada Allah Swt. termasuk meneladani sifat...',
      options: ['Al-Waliy', 'Al-Hafiz', 'Al-Khabir'],
      correctAnswer: '0',
      explanation: 'Mendoakan keselamatan keluarga dan selalu berlindung kepada Allah Swt. adalah contoh pengamalan Al-Waliy.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari asmaulhusna Al-\'Alim adalah...',
      options: ['Maha Memelihara', 'Maha Mengetahui', 'Maha Melindungi'],
      correctAnswer: '1',
      explanation: 'Allah Swt. memiliki sifat Al-\'Alim yang artinya Maha Mengetahui.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafal Arab berikut: اَلْعَلِيْمُ . Lafal tersebut dibaca ... dan berarti Maha Mengetahui.',
      options: ['Al-Hafiz', 'Al-Khabir', 'Al-\'Alim'],
      correctAnswer: '2',
      explanation: 'Lafal اَلْعَلِيْمُ dibaca Al-\'Alim yang artinya Maha Mengetahui.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Karena Allah Swt. bersifat Al-\'Alim yang mengetahui ucapan dan perbuatan manusia, kita harus selalu...',
      options: [
        'Rajin salat, menolong orang lain, serta berkata baik dan jujur',
        'Malas membaca buku pelajaran di rumah',
        'Merasa paling pintar dari teman sekelas'
      ],
      correctAnswer: '0',
      explanation: 'Allah mengetahui semua perbuatan kita di darat, laut, dan udara, sehingga kita harus berbuat baik seperti salat dan berkata jujur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bersungguh-sungguh dalam menuntut ilmu serta tidak malas membaca dan menulis adalah cara meneladani sifat...',
      options: ['Al-Waliy', 'Al-\'Alim', 'Al-Hafiz'],
      correctAnswer: '1',
      explanation: 'Rajin membaca buku dan bersungguh-sungguh menuntut ilmu merupakan pengamalan sifat Al-\'Alim.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selain giat belajar, contoh lain mengamalkan sifat Al-\'Alim bersama teman adalah...',
      options: [
        'Menyembunyikan ilmu agar teman tidak tahu',
        'Sombong jika mendapat nilai bagus',
        'Rendah hati, menasihati teman yang salah, dan membantu memahami pelajaran'
      ],
      correctAnswer: '2',
      explanation: 'Mengamalkan Al-\'Alim meliputi rendah hati, tidak sombong, menasihati teman yang salah, dan membantu memahami pelajaran.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari asmaulhusna Al-Khabir adalah...',
      options: [
        'Maha Teliti atau Maha Waspada',
        'Maha Melindungi dari bahaya',
        'Maha Memelihara alam semesta'
      ],
      correctAnswer: '0',
      explanation: 'Al-Khabir artinya Maha Teliti, Maha Waspada, dan juga Maha Mengetahui secara mendalam.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Allah Swt. menciptakan makhluk paling besar hingga makhluk terkecil seperti bakteri atau virus dengan rinci karena bersifat...',
      options: ['Al-Waliy', 'Al-Khabir', 'Al-Hafiz'],
      correctAnswer: '1',
      explanation: 'Penciptaan makhluk hingga yang sekecil bakteri dan virus menunjukkan Allah bersifat Al-Khabir (Maha Teliti).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan lafal Arab berikut: اَلْخَبِيْرُ . Lafal asmaulhusna tersebut dibaca...',
      options: ['Al-Hafiz', 'Al-\'Alim', 'Al-Khabir'],
      correctAnswer: '2',
      explanation: 'Lafal اَلْخَبِيْرُ dibaca Al-Khabir yang berarti Maha Teliti / Maha Mengetahui secara mendalam.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Contoh mengamalkan sifat Al-Khabir saat mengikuti ulangan atau mengerjakan tugas di sekolah adalah...',
      options: [
        'Mengerjakan tugas dengan teliti dan memeriksa jawaban sebelum dikumpulkan',
        'Tergesa-gesa mengumpulkan tanpa diperiksa kembali',
        'Melihat jawaban milik teman di sebelah'
      ],
      correctAnswer: '0',
      explanation: 'Mengamalkan sifat Al-Khabir antara lain teliti mengerjakan tugas dari guru dan memeriksa jawaban sebelum dikumpulkan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menyiapkan perlengkapan sekolah dengan teliti sebelum berangkat dan memakai uang jajan dengan cermat mencerminkan sifat...',
      options: ['Al-Waliy', 'Al-Khabir', 'Al-Hafiz'],
      correctAnswer: '1',
      explanation: 'Menyiapkan perlengkapan dengan teliti, menggunakan uang jajan dengan cermat, serta berpikir sebelum bertindak adalah pengamalan Al-Khabir.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Tuliskan arti dari keempat asmaulhusna pada Bab 2: Al-Hafiz, Al-Waliy, Al-\'Alim, dan Al-Khabir!',
      options: [],
      correctAnswer:
        'Al-Hafiz artinya Maha Memelihara, Al-Waliy artinya Maha Melindungi, Al-\'Alim artinya Maha Mengetahui, dan Al-Khabir artinya Maha Teliti.',
      explanation: 'Keempat asmaulhusna Bab 2 adalah Al-Hafiz (Maha Memelihara/Menjaga), Al-Waliy (Maha Melindungi), Al-\'Alim (Maha Mengetahui), dan Al-Khabir (Maha Teliti/Waspada).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 2 cara mengamalkan sifat Al-Hafiz dalam kehidupan sehari-hari!',
      options: [],
      correctAnswer:
        'Memelihara kesehatan badan (rajin mandi, berolahraga, makan makanan bergizi), menjaga kelestarian lingkungan, menjaga diri dari perbuatan tidak baik, serta menjaga hati dari iri, dengki, dan sombong.',
      explanation: 'Meneladani Al-Hafiz dilakukan dengan memelihara kesehatan, menjaga alam, serta menjaga perilaku dan hati.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 2 contoh meneladani sifat Al-Waliy terhadap diri sendiri, keluarga, atau teman!',
      options: [],
      correctAnswer:
        'Berusaha melindungi diri sesuai kemampuan, saling membantu dan melindungi sesama teman, mendoakan keselamatan keluarga, berlindung kepada Allah Swt., serta mendamaikan teman yang berselisih.',
      explanation: 'Sifat Al-Waliy diteladani dengan saling melindungi, mendoakan keselamatan keluarga, dan mendamaikan teman.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Bagaimana cara mengamalkan sifat Al-\'Alim dalam belajar dan berteman?',
      options: [],
      correctAnswer:
        'Bersungguh-sungguh menuntut ilmu, tidak malas membaca dan menulis, mengamalkan ilmu, rendah hati, serta membantu teman memahami pelajaran.',
      explanation: 'Pelajar Muslim mengamalkan Al-\'Alim dengan rajin membaca/menulis, berbuat baik, rendah hati, dan membantu teman.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 2 contoh perilaku mengamalkan sifat Al-Khabir!',
      options: [],
      correctAnswer:
        'Teliti mengerjakan tugas guru, memeriksa jawaban sebelum dikumpulkan, menyiapkan perlengkapan sekolah dengan teliti, menggunakan uang jajan dengan cermat, dan berpikir sebelum melakukan sesuatu.',
      explanation: 'Al-Khabir mendorong kita bersikap teliti, hati-hati, cermat, dan berpikir sebelum bertindak.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pai_bab5_sd2',
  offsetMs: 14000,
  title: 'Soal PAI Bab 5 — Kisah Nabi Idris A.S.',
  subject: 'Pendidikan Agama Islam',
  grade: 'Kelas 2 SD',
  description:
    'Bab 5 Bagian 2 (20 Pilihan Ganda A-C & 5 Esai): Kisah Keteladanan Nabi Idris A.S., Dakwah kepada Bani Qabil, dan Sikap yang Diteladani.',
  idPrefix: 'q_pai_b5',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Nabi Idris A.S. termasuk salah satu dari ... nabi yang diutus oleh Allah Swt.',
      options: ['10', '25', '40'],
      correctAnswer: '1',
      explanation: 'Nabi Idris A.S. adalah salah satu dari 25 nabi yang diutus oleh Allah Swt.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Nabi Idris A.S. merupakan nabi yang ke-... setelah Nabi Adam A.S.',
      options: ['Kedua', 'Ketiga', 'Kelima'],
      correctAnswer: '0',
      explanation: 'Nabi Idris A.S. adalah nabi kedua setelah Nabi Adam A.S.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam garis keturunan, Nabi Idris A.S. merupakan keturunan Nabi Adam A.S. yang ke-...',
      options: ['Kedua', 'Keempat', 'Keenam'],
      correctAnswer: '2',
      explanation: 'Nabi Idris A.S. adalah keturunan Nabi Adam A.S. yang keenam.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tugas utama yang diberikan Allah Swt. kepada Nabi Idris A.S. adalah...',
      options: [
        'Mengajak manusia beribadah kepada Allah Swt.',
        'Mencari harta benda sebanyak-banyaknya',
        'Pergi menjauh dari kaumnya'
      ],
      correctAnswer: '0',
      explanation: 'Nabi Idris A.S. diangkat menjadi nabi dan diberi tugas mengajak manusia beribadah kepada Allah Swt.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam kisah yang dipelajari pada Bab 5, Nabi Idris A.S. tinggal di negara...',
      options: ['Palestina', 'Mesir', 'Yaman'],
      correctAnswer: '1',
      explanation: 'Nabi Idris A.S. tinggal di Mesir dan merupakan nabi yang saleh serta tekun beribadah setiap hari.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Nama "Idris" berasal dari bahasa Arab yaitu kata darasa yang artinya...',
      options: ['Bekerja', 'Berjalan', 'Belajar'],
      correctAnswer: '2',
      explanation: 'Nama Nabi Idris A.S. berasal dari bahasa Arab "darasa" yang artinya belajar, karena beliau gemar belajar.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sejak kecil, Nabi Idris A.S. dikenal pandai membaca karena diajarkan membaca oleh...',
      options: ['Ayahnya', 'Gurunya di pasar', 'Malaikat Izrail'],
      correctAnswer: '0',
      explanation: 'Nabi Idris A.S. diajarkan membaca oleh ayahnya sejak kecil, serta pandai menulis dan ahli berbagai ilmu.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selain pandai membaca dan menulis, keahlian Nabi Idris A.S. yang saat itu hanya mampu dikuasai oleh beliau adalah...',
      options: ['Membuat perahu', 'Menjahit', 'Berdagang'],
      correctAnswer: '1',
      explanation: 'Nabi Idris A.S. sangat pandai menjahit, dan pada saat itu hanya Nabi Idris A.S. yang mampu menjahit.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Nabi Idris A.S. juga pandai ... yang pada saat itu sedikit sekali orang yang mampu melakukannya.',
      options: ['Membuat patung', 'Berlayar di laut', 'Menunggang kuda'],
      correctAnswer: '2',
      explanation: 'Selain menjahit, Nabi Idris A.S. juga pandai menunggang kuda ketika sedikit sekali orang yang bisa menunggang kuda.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Malaikat maut yang datang menyamar sebagai manusia untuk menemui Nabi Idris A.S. adalah...',
      options: ['Malaikat Izrail', 'Malaikat Jibril', 'Malaikat Mikail'],
      correctAnswer: '0',
      explanation: 'Allah Swt. mempertemukan Nabi Idris A.S. dengan malaikat maut yaitu Malaikat Izrail.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Saat Malaikat Izrail tinggal di rumah Nabi Idris A.S., hal yang membuat Nabi Idris A.S. heran adalah tamunya...',
      options: [
        'Banyak tidur sepanjang hari',
        'Menolak makan dan tidur serta terus-menerus beribadah',
        'Tidak mau berbicara sama sekali'
      ],
      correctAnswer: '1',
      explanation: 'Malaikat Izrail menolak untuk makan dan tidur serta terus-menerus beribadah hingga Nabi Idris A.S. heran kepadanya.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Ketika Nabi Idris A.S. penasaran ingin merasakan meninggal dunia, setelah Malaikat Izrail mencabut nyawanya maka Allah Swt...',
      options: [
        'Membiarkannya di alam kubur',
        'Mengutus nabi pengganti saat itu juga',
        'Menghidupkannya kembali'
      ],
      correctAnswer: '2',
      explanation: 'Malaikat Izrail mencabut nyawa Nabi Idris A.S., kemudian Allah Swt. menghidupkannya kembali.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selain ingin mengetahui rasanya meninggal dunia, permohonan Nabi Idris A.S. yang dikabulkan Allah Swt. melalui Malaikat Izrail adalah melihat...',
      options: ['Surga dan neraka', 'Dasar lautan', 'Semua bintang di langit'],
      correctAnswer: '0',
      explanation: 'Nabi Idris A.S. penasaran ingin melihat surga dan neraka, lalu Allah Swt. mengabulkannya melalui Malaikat Izrail.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Wahyu yang diterima Nabi Idris A.S. dari Allah Swt. berisi ajaran agar kaumnya...',
      options: [
        'Berperang melawan negara lain',
        'Beriman kepada Allah Swt. dan berakhlak mulia',
        'Tinggal di gurun pasir'
      ],
      correctAnswer: '1',
      explanation: 'Wahyu dari Allah Swt. berisi ajaran agar kaum Nabi Idris A.S. beriman kepada Allah Swt. dan berakhlak mulia.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Nama kaum Nabi Idris A.S. yang ingkar kepada Allah Swt. adalah...',
      options: ['Kaum Tsamud', 'Kaum Ad', 'Bani Qabil'],
      correctAnswer: '2',
      explanation: 'Kaum Nabi Idris A.S. bernama Bani Qabil yang ingkar kepada Allah Swt.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Benda yang disembah oleh kaum Bani Qabil pada masa dakwah Nabi Idris A.S. adalah...',
      options: ['Api', 'Matahari', 'Batu besar'],
      correctAnswer: '0',
      explanation: 'Kaum Bani Qabil menyembah api, dan Nabi Idris A.S. sangat gigih berdakwah kepada mereka.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Karena kegigihan dan keberanian menghadapi kaumnya yang ingkar, Nabi Idris A.S. mendapat gelar...',
      options: ['Khalilullah', 'Asadul Usud', 'Ulul Azmi'],
      correctAnswer: '1',
      explanation: 'Nabi Idris A.S. mendapat gelar Asadul Usud karena berani dan pantang menyerah berdakwah.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari gelar Asadul Usud yang diberikan kepada Nabi Idris A.S. adalah...',
      options: [
        'Bintang di waktu malam',
        'Penjahit pakaian pertama',
        'Singa dari segala singa'
      ],
      correctAnswer: '2',
      explanation: 'Gelar Asadul Usud artinya singa dari segala singa.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Berikut ini sikap yang dapat diteladani dari kisah Nabi Idris A.S. sebagai seorang pelajar adalah...',
      options: [
        'Rajin belajar agar menjadi pandai dan tekun beribadah',
        'Cepat menyerah jika tugas sekolah terasa sulit',
        'Hanya belajar kalau mau ulangan saja'
      ],
      correctAnswer: '0',
      explanation: 'Keteladanan Nabi Idris A.S. adalah rajin belajar agar menjadi pandai, tekun beribadah, dan tidak putus asa.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Meskipun diberkahi banyak kepandaian, Nabi Idris A.S. tetap mencontohkan kepada kita untuk bersikap...',
      options: [
        'Membanggakan kepandaian di depan teman',
        'Tidak sombong dan tidak berputus asa mengerjakan tugas',
        'Menjauhi teman yang belum pandai'
      ],
      correctAnswer: '1',
      explanation: 'Kita harus meneladani Nabi Idris A.S. dengan tidak sombong meski pandai dan tidak berputus asa dalam mengerjakan tugas.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Siapakah Nabi Idris A.S. dilihat dari urutan nabi, keturunan Nabi Adam A.S., dan tempat tinggalnya?',
      options: [],
      correctAnswer:
        'Nabi Idris A.S. adalah nabi kedua setelah Nabi Adam A.S., keturunan Nabi Adam A.S. yang keenam, dan tinggal di Mesir.',
      explanation: 'Nabi Idris A.S. merupakan salah satu dari 25 nabi, nabi kedua setelah Nabi Adam A.S., keturunan keenamnya, dan tinggal di Mesir.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa arti kata darasa yang menjadi asal nama Nabi Idris A.S., dan sebutkan 3 kepandaian Nabi Idris A.S.!',
      options: [],
      correctAnswer:
        'Darasa artinya belajar. Nabi Idris A.S. pandai membaca, menulis, menjahit, dan menunggang kuda.',
      explanation: 'Nama Idris berasal dari darasa (belajar), dan beliau ahli berbagai ilmu termasuk membaca, menulis, menjahit, dan menunggang kuda.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Siapakah malaikat yang datang menyamar sebagai manusia ke rumah Nabi Idris A.S., dan pengalaman apa yang dialami Nabi Idris A.S. bersamanya?',
      options: [],
      correctAnswer:
        'Malaikat Izrail (malaikat maut). Nabi Idris A.S. merasakan dicabut nyawanya lalu dihidupkan kembali oleh Allah Swt., serta melihat surga dan neraka.',
      explanation: 'Allah mempertemukan Nabi Idris A.S. dengan Malaikat Izrail sehingga beliau dapat merasakan meninggal dunia lalu dihidupkan lagi serta melihat surga dan neraka.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Siapa nama kaum Nabi Idris A.S., apa yang mereka sembah, dan apa gelar Nabi Idris A.S. beserta artinya?',
      options: [],
      correctAnswer:
        'Kaumnya adalah Bani Qabil yang menyembah api, dan gelar Nabi Idris A.S. adalah Asadul Usud yang artinya singa dari segala singa.',
      explanation: 'Nabi Idris A.S. berani berdakwah kepada kaum Bani Qabil yang menyembah api hingga mendapat gelar Asadul Usud.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 sikap dari kisah Nabi Idris A.S. yang dapat kita teladani sehari-hari!',
      options: [],
      correctAnswer:
        'Rajin belajar agar menjadi pandai, tekun beribadah kepada Allah Swt., tidak sombong meskipun pandai, dan tidak berputus asa dalam mengerjakan tugas.',
      explanation: 'Keempat sikap teladan Nabi Idris A.S. membantu anak SD rajin belajar, taat beribadah, rendah hati, dan pantang menyerah.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pai_bab6_sd2',
  offsetMs: 15000,
  title: 'Soal PAI Bab 6 — Penerapan Kebersihan',
  subject: 'Pendidikan Agama Islam',
  grade: 'Kelas 2 SD',
  description:
    'Bab 6 Bagian 3 (20 Pilihan Ganda A-C & 5 Esai): Hadis tentang Kebersihan (H.R. Muslim) serta Penerapan Kebersihan Tubuh, Pakaian, dan Lingkungan.',
  idPrefix: 'q_pai_b6',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 3 poin = 60 ---
    {
      type: 'mcq',
      stem: 'Menurut pelajaran Bab 6, arti dari kata "bersih" adalah...',
      options: ['Bebas dari kotoran', 'Memakai baju baru', 'Sudah selesai makan'],
      correctAnswer: '0',
      explanation: 'Bersih artinya bebas dari kotoran atau terbebas dari hal-hal yang kotor.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menjaga kebersihan bagi umat Islam merupakan perintah dari...',
      options: [
        'Teman sebangku saja',
        'Allah Swt. dan Nabi Muhammad Saw.',
        'Penjaga sekolah saja'
      ],
      correctAnswer: '1',
      explanation: 'Menjaga kebersihan merupakan perintah dari Allah Swt. dan juga Nabi Muhammad Saw.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sahabat yang meriwayatkan hadis tentang kebersihan pada Bab 6 (berkata: Rasulullah Saw. bersabda...) adalah...',
      options: [
        'Nabi Idris A.S.',
        'Bani Qabil',
        'Abu Malik Al Harits bin \'Ashim Al Asy\'ari R.A.'
      ],
      correctAnswer: '2',
      explanation: 'Hadis pada Bab 6 diriwayatkan dari Abu Malik Al Harits bin \'Ashim Al Asy\'ari R.A.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Hadis tentang kebersihan yang berbunyi الطُّهُوْرُ شَطْرُ الْإِيْمَانِ diriwayatkan oleh...',
      options: ['H.R. Muslim', 'H.R. Ahmad', 'H.R. Ibnu Majah'],
      correctAnswer: '0',
      explanation: 'Hadis "At-tuhuru syatrul iman" pada Bab 6 diriwayatkan oleh Imam Muslim (H.R. Muslim).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perhatikan sabda Rasulullah Saw.: الطُّهُوْرُ شَطْرُ الْإِيْمَانِ . Arti hadis tersebut adalah...',
      options: [
        'Membaca buku pangkal kepandaian',
        'Kebersihan itu separuh dari iman',
        'Menolong teman tanda persaudaraan'
      ],
      correctAnswer: '1',
      explanation: 'Arti hadis الطُّهُوْرُ شَطْرُ الْإِيْمَانِ adalah "Kebersihan itu separuh dari iman" (atau sebagian dari iman).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam rangkuman Bab 6 dijelaskan bahwa orang yang beriman selalu...',
      options: [
        'Menunda pekerjaan rumah',
        'Mengumpulkan mainan baru',
        'Menjaga kebersihan'
      ],
      correctAnswer: '2',
      explanation: 'Kebersihan merupakan sebagian dari iman, sehingga anak/orang yang beriman selalu menjaga kebersihan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tiga macam kebersihan yang harus dijaga oleh umat Islam adalah kebersihan...',
      options: [
        'Tubuh, pakaian, serta tempat tinggal dan lingkungan sekitar',
        'Buku gambar, pensil warna, dan penggaris',
        'Jalan raya, jembatan, dan gedung kantor'
      ],
      correctAnswer: '0',
      explanation: 'Umat Islam harus menjaga kebersihan tubuh, kebersihan pakaian, serta kebersihan tempat tinggal dan lingkungan sekitar.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Membersihkan tubuh dari kotoran dan kuman dapat dilakukan dengan cara...',
      options: [
        'Tidur sepanjang siang',
        'Mandi dan mencuci tangan',
        'Bermain tanah tanpa alas kaki'
      ],
      correctAnswer: '1',
      explanation: 'Menjaga kebersihan tubuh dilakukan antara lain dengan mandi serta mencuci tangan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Mandi untuk menjaga kebersihan tubuh sebaiknya dilakukan sebanyak ... dalam sehari.',
      options: ['Satu kali seminggu', 'Satu kali sehari', 'Dua kali sehari'],
      correctAnswer: '2',
      explanation: 'Pada materi Bab 6 disebutkan bahwa mandi sebaiknya dilakukan dua kali sehari.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Agar tubuh bersih dan wangi saat mandi, kita sebaiknya menggunakan...',
      options: ['Sabun', 'Air kotor', 'Handuk basah saja'],
      correctAnswer: '0',
      explanation: 'Ketika mandi sebaiknya kita menggunakan sabun agar tubuh bersih bebas dari kotoran.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Selain memakai sabun, kegiatan membersihkan mulut yang dilakukan ketika mandi adalah...',
      options: ['Minum sirup', 'Menggosok gigi', 'Mengunyah permen'],
      correctAnswer: '1',
      explanation: 'Lakukan juga gosok gigi ketika mandi agar kebersihan tubuh tetap terjaga.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menjaga kebersihan dengan mencuci tangan dan mandi memiliki manfaat untuk...',
      options: [
        'Membuat pakaian cepat sobek',
        'Membuat badan mudah lelah',
        'Mencegah atau menghindari berbagai penyakit'
      ],
      correctAnswer: '2',
      explanation: 'Mencuci tangan dan mandi dapat mencegah berbagai penyakit agar tubuh selalu sehat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Cara menjaga kebersihan pakaian setelah dipakai beraktivitas adalah dengan...',
      options: ['Mencucinya', 'Menumpuknya di kursi', 'Melipatnya saat masih kotor'],
      correctAnswer: '0',
      explanation: 'Membersihkan pakaian dilakukan dengan mencucinya secara teratur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Suci atau kebersihan pakaian sangat penting bagi umat Islam karena menjadi syarat sahnya...',
      options: ['Tidur siang', 'Salat', 'Bermain bola'],
      correctAnswer: '1',
      explanation: 'Kebersihan atau sucinya pakaian menjadi syarat sahnya salat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Tempat tinggal yang selalu dijaga kebersihannya akan membuat penghuninya...',
      options: [
        'Sering digigit nyamuk',
        'Merasa tidak nyaman di rumah',
        'Terhindar dari berbagai macam penyakit'
      ],
      correctAnswer: '2',
      explanation: 'Tempat tinggal yang bersih akan terhindar dari berbagai macam penyakit.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Salah satu cara menjaga kebersihan lingkungan sekitar seperti pada gambar di Bab 6 adalah...',
      options: [
        'Membuang sampah di tempatnya',
        'Membiarkan sampah di halaman',
        'Membuang bungkus makanan di kelas'
      ],
      correctAnswer: '0',
      explanation: 'Membuang sampah di tempatnya adalah salah satu cara mudah menjaga kebersihan lingkungan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kebersihan tempat tinggal termasuk cerminan ... seseorang.',
      options: ['Kekayaan', 'Iman', 'Ketenaran'],
      correctAnswer: '1',
      explanation: 'Kebersihan tempat tinggal termasuk cerminan iman seseorang karena kebersihan adalah sebagian dari iman.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Orang yang rajin menjaga kebersihan berarti dirinya selalu terbebas dari...',
      options: ['Kawan yang baik', 'Kesehatan tubuh', 'Hal-hal yang kotor'],
      correctAnswer: '2',
      explanation: 'Bersih artinya bebas dari kotoran, sehingga orang yang menjaga kebersihan terbebas dari hal-hal yang kotor.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika melihat sampah di halaman atau lingkungan tempat tinggal, sikap anak yang beriman adalah...',
      options: [
        'Mengambil dan membuangnya ke tempat sampah',
        'Menendangnya ke halaman tetangga',
        'Membiarkannya menumpuk'
      ],
      correctAnswer: '0',
      explanation: 'Anak yang beriman selalu menjaga kebersihan lingkungan dengan membuang sampah pada tempatnya.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Menurut rangkuman Bab 6, manfaat utama bagi orang yang rajin menjaga kebersihan adalah...',
      options: [
        'Mudah terserang kuman',
        'Terhindar dari penyakit',
        'Tidak perlu mencuci pakaian'
      ],
      correctAnswer: '1',
      explanation: 'Orang yang menjaga kebersihan tubuh, pakaian, dan lingkungan akan terhindar dari penyakit.',
      points: 3
    },

    // --- 5 Soal Esai x 8 poin = 40 ---
    {
      type: 'essay',
      stem: 'Apa arti dari kata "bersih" dalam materi Bab 6?',
      options: [],
      correctAnswer: 'Bebas dari kotoran.',
      explanation: 'Bersih artinya bebas dari kotoran atau terbebas dari hal-hal yang kotor.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan arti dari hadis tentang kebersihan yang berbunyi الطُّهُوْرُ شَطْرُ الْإِيْمَانِ (H.R. Muslim)!',
      options: [],
      correctAnswer: 'Kebersihan itu separuh dari iman (atau kebersihan sebagian dari iman).',
      explanation: 'Rasulullah Saw. bersabda dalam hadis riwayat Muslim bahwa kebersihan itu separuh dari iman.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 bagian kebersihan yang harus dijaga oleh umat Islam!',
      options: [],
      correctAnswer:
        'Kebersihan tubuh, kebersihan pakaian, serta kebersihan tempat tinggal dan lingkungan sekitar.',
      explanation: 'Ketiga kebersihan yang wajib dijaga adalah kebersihan tubuh, pakaian, dan tempat tinggal/lingkungan sekitar.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Bagaimana cara menjaga kebersihan tubuh dan pakaian sesuai pelajaran Bab 6?',
      options: [],
      correctAnswer:
        'Menjaga kebersihan tubuh dengan mandi dua kali sehari memakai sabun, menggosok gigi, dan mencuci tangan; serta menjaga kebersihan pakaian dengan mencucinya karena menjadi syarat sah salat.',
      explanation: 'Mandi dua kali sehari dengan sabun dan menggosok gigi menjaga kebersihan tubuh, sedangkan mencuci pakaian menjaga syarat sah salat.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Mengapa anak yang beriman harus menjaga kebersihan tempat tinggal dan lingkungan sekitar?',
      options: [],
      correctAnswer:
        'Karena kebersihan sebagian dari iman (cerminan iman) dan agar terhindar dari berbagai macam penyakit.',
      explanation: 'Kebersihan lingkungan mencerminkan iman seseorang dan mencegah timbulnya berbagai penyakit.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_pjok_bab3_sd2',
  offsetMs: 16000,
  title: 'Soal PJOK Bab 3 — Gerak Menggunakan Benda',
  subject: 'PJOK',
  grade: 'Kelas 2 SD',
  description:
    'Bab 3 (20 Pilihan Ganda A-C): Gerak Manipulatif serta Variasi Gerak Dasar Menangkap, Melempar, Memukul, dan Menendang.',
  idPrefix: 'q_pjok_b3',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 5 poin = 100 ---
    {
      type: 'mcq',
      stem: 'Gerak menggunakan benda dalam olahraga disebut juga dengan gerak...',
      options: ['Lokomotor', 'Manipulatif', 'Statis'],
      correctAnswer: '1',
      explanation: 'Gerak menggunakan benda atau alat dalam olahraga disebut gerak manipulatif.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Berikut ini yang merupakan alat atau benda yang digunakan dalam gerak manipulatif adalah...',
      options: [
        'Bola, raket, bet, dan tongkat pemukul',
        'Kursi, meja, dan papan tulis',
        'Sepatu roda, helm, dan jas hujan'
      ],
      correctAnswer: '0',
      explanation: 'Alat yang melibatkan gerak menggunakan benda antara lain bola, raket, bet, atau tongkat pemukul.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Di bawah ini yang merupakan empat contoh gerak dasar menggunakan benda adalah...',
      options: [
        'Tidur, duduk, berdiri, dan membungkuk',
        'Berlari, melompat, merangkak, dan berguling',
        'Menangkap, melempar, menendang, dan memukul'
      ],
      correctAnswer: '2',
      explanation: 'Contoh gerak menggunakan benda adalah menangkap, melempar, menendang, dan memukul bola.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti dari gerak dasar menangkap adalah...',
      options: [
        'Memegang sesuatu yang bergerak',
        'Melontarkan benda ke arah sasaran',
        'Mengenakan benda dengan keras menggunakan kaki'
      ],
      correctAnswer: '0',
      explanation: 'Menangkap adalah memegang sesuatu yang bergerak menggunakan satu atau dua tangan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Manfaat dari gerak dasar menangkap adalah melatih konsentrasi serta melatih koordinasi antara...',
      options: [
        'Telinga, leher, dan punggung',
        'Mata, tangan, dan kaki',
        'Bahu, lutut, dan pinggang'
      ],
      correctAnswer: '1',
      explanation: 'Gerak dasar menangkap bermanfaat melatih konsentrasi serta koordinasi antara mata, tangan, dan kaki.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti dari "koordinasi" menurut materi PJOK Bab 3 adalah...',
      options: [
        'Melompat setinggi mungkin',
        'Mengayunkan kaki ke belakang',
        'Mengatur atau menyelaraskan aktivitas'
      ],
      correctAnswer: '2',
      explanation: 'Koordinasi adalah mengatur atau menyelaraskan aktivitas.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Saat menangkap bola yang dilempar atau ditendang, posisi badan dan kedua tangan kita harus...',
      options: [
        'Menghadap ke arah pelempar atau penendang dan menjulurkan kedua tangan ke arah bola',
        'Membelakangi datangnya bola sambil menutup mata',
        'Duduk diam di pinggir lapangan'
      ],
      correctAnswer: '0',
      explanation: 'Saat menangkap bola yang dilempar atau ditendang, badan menghadap ke arah bola datang dan kedua tangan dijulurkan ke arah bola.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Ketika menirukan gerakan kiper menangkap bola di tengah gawang, posisi kedua kaki sebaiknya...',
      options: [
        'Dirapatkan erat',
        'Dibuka lebar',
        'Disilangkan ke belakang'
      ],
      correctAnswer: '1',
      explanation: 'Kiper berdiri siap di tengah gawang dengan kedua kaki dibuka lebar dan kedua tangan dibuka di depan badan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Saat menirukan gerakan pemain kasti menangkap bola, posisi kedua kaki ditekuk sedikit dan kedua tangan bersiap di...',
      options: [
        'Atas kepala',
        'Belakang punggung',
        'Depan dada'
      ],
      correctAnswer: '2',
      explanation: 'Pemain kasti berdiri menghadap pemukul dengan kedua kaki ditekuk sedikit dan kedua tangan bersiap di depan dada.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti dari gerak dasar melempar adalah...',
      options: [
        'Melontarkan benda ke arah sasaran',
        'Memegang sesuatu yang bergerak',
        'Menahan bola menggunakan telapak kaki'
      ],
      correctAnswer: '0',
      explanation: 'Melempar adalah melontarkan benda ke arah sasaran dengan satu atau dua tangan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Manfaat dari gerak dasar melempar adalah melatih konsentrasi dan...',
      options: [
        'Melemaskan otot leher',
        'Memperkuat otot tangan',
        'Menambah tinggi lompatan'
      ],
      correctAnswer: '1',
      explanation: 'Gerak dasar melempar bermanfaat memperkuat otot tangan dan melatih konsentrasi.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam latihan melempar bola berpasangan, jarak antarteman diatur sejauh...',
      options: ['1–2 meter', '10–15 meter', '3–5 meter'],
      correctAnswer: '2',
      explanation: 'Saat berlatih melempar bola berpasangan, jarak antarteman diatur sekitar 3–5 meter.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada latihan melempar bola ke keranjang, jarak keranjang sasaran diletakkan ... dari pelempar, dan saat menirukan atlet basket dilakukan awalan dengan...',
      options: [
        '3 meter dan melakukan awalan dengan meloncat',
        '8 meter dan melakukan awalan dengan duduk',
        '1 meter dan tanpa memegang bola'
      ],
      correctAnswer: '0',
      explanation: 'Keranjang diletakkan 3 meter dari pelempar, dan saat menirukan atlet bola basket dilakukan awalan dengan meloncat.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam kegiatan variasi gerak dasar memukul, contoh alat yang dapat digunakan antara lain...',
      options: [
        'Gawang, net, dan peluit',
        'Raket, bet, atau tongkat pemukul',
        'Keranjang, cone, dan matras'
      ],
      correctAnswer: '1',
      explanation: 'Alat yang dapat digunakan untuk memukul misalnya raket, bet, atau tongkat pemukul.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Saat berlatih memukul menggunakan raket, tangan kanan memegang raket sedangkan tangan kiri memegang...',
      options: [
        'Bet pingpong',
        'Tongkat pemukul',
        'Kok atau bola kecil'
      ],
      correctAnswer: '2',
      explanation: 'Pegang raket dengan tangan kanan dan pegang kok atau bola kecil dengan tangan kiri.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Saat berlatih memukul bola menggunakan bet pingpong, bola dilepaskan dari tangan kiri lalu dipukul ke arah...',
      options: [
        'Kanan, kiri, atas, dan bawah',
        'Belakang kepala saja',
        'Bawah kaki dengan tendangan'
      ],
      correctAnswer: '0',
      explanation: 'Pada latihan memukul bola pingpong, bola dipukul ke berbagai arah seperti kanan, kiri, atas, dan bawah.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Ketika menirukan gerakan atlet tenis lapangan menggunakan raket plastik, cara melakukannya adalah memegang raket dengan...',
      options: [
        'Satu tangan saja di belakang',
        'Kedua tangan dan memukul tanpa bola',
        'Kedua kaki sambil melompat'
      ],
      correctAnswer: '1',
      explanation: 'Menirukan atlet tenis lapangan dilakukan dengan memegang raket plastik memakai kedua tangan dan memukul tanpa bola ke kanan, kiri, depan, dan atas.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti dari gerak dasar menendang adalah...',
      options: [
        'Memegang bola dengan kedua tangan di depan dada',
        'Melontarkan kok ke atas kepala',
        'Mengenakan sesuatu dengan keras menggunakan kaki'
      ],
      correctAnswer: '2',
      explanation: 'Menendang adalah mengenakan sesuatu dengan keras menggunakan kaki dengan cara mengayunkannya.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada latihan menendang bola ke kanan dan kiri secara bergantian, saat menendang bola ke arah kanan maka kita menggunakan...',
      options: ['Kaki kiri', 'Kedua tangan', 'Kaki kanan terus-menerus'],
      correctAnswer: '0',
      explanation: 'Saat menendang bola ke arah kanan gunakan kaki kiri, sedangkan saat menendang ke arah kiri gunakan kaki kanan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Saat menirukan tendangan pemain bola, setelah bola diletakkan agak jauh dan mengambil jarak ancang-ancang, langkah berikutnya sebelum mengayunkan kaki adalah...',
      options: [
        'Berjalan mundur menjauhi bola',
        'Berlari kecil ke arah bola',
        'Melompat dengan kedua kaki rapat'
      ],
      correctAnswer: '1',
      explanation: 'Setelah mengambil jarak ancang-ancang, berlari kecil ke arah bola lalu ayunkan kaki mengenai bola ke arah sasaran.',
      points: 5
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_mtk_bab1_sd2',
  offsetMs: 17000,
  title: 'Soal MTK Bagian 1 — Bilangan sampai 100',
  subject: 'Matematika',
  grade: 'Kelas 2 SD',
  description:
    'Bab 1 (20 Pilihan Ganda A-C + Ilustrasi): Mengelompokkan & Membaca Bilangan, Membandingkan (> < =), Mengurutkan, Membilang Loncat, serta Genap & Ganjil.',
  idPrefix: 'q_mtk_b1',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 5 poin = 100 ---
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b1_buku.png',
      stem: 'Perhatikan pengelompokan buku pada gambar di bawah ini! Banyak seluruh buku dan cara membacanya yang benar adalah...',
      options: [
        '22, dibaca dua puluh dua',
        '12, dibaca dua belas',
        '20, dibaca dua puluh'
      ],
      correctAnswer: '0',
      explanation: 'Terdapat 2 tumpukan 10 buku dan 2 buku = 22 buku, dibaca dua puluh dua.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b1_pensil.png',
      stem: 'Perhatikan pengelompokan pensil warna di bawah ini! Banyak seluruh pensil warna dan cara membacanya adalah...',
      options: [
        '45, dibaca empat puluh lima',
        '54, dibaca lima puluh empat',
        '50, dibaca lima puluh'
      ],
      correctAnswer: '1',
      explanation: 'Ada 5 wadah berisi 10 pensil warna dan 4 pensil warna = 54 pensil warna, dibaca lima puluh empat.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Lambang bilangan dari "tiga puluh dua" dan "tujuh puluh dua" secara berurutan adalah...',
      options: ['23 dan 27', '30 dan 70', '32 dan 72'],
      correctAnswer: '2',
      explanation: 'Tiga puluh dua ditulis 32, sedangkan tujuh puluh dua ditulis 72.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Lambang bilangan 40 dibaca...',
      options: ['Empat puluh', 'Empat belas', 'Empat puluh empat'],
      correctAnswer: '0',
      explanation: 'Bilangan 40 terdiri atas 4 puluhan dan 0 satuan, dibaca empat puluh.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Banyak benda lebih dari 10 lebih mudah dihitung dengan cara...',
      options: [
        'Memisahkan satu per satu tanpa dihitung',
        'Pengelompokan (per 10 benda)',
        'Menebak tanpa menghitung'
      ],
      correctAnswer: '1',
      explanation: 'Menghitung banyak benda lebih dari 10 lebih mudah dilakukan dengan pengelompokan per 10 benda.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Untuk membandingkan dua bilangan puluhan, kita mulai membandingkan dari nilai tempat yang...',
      options: [
        'Terkecil terlebih dahulu',
        'Acak sesuai keinginan',
        'Terbesar (puluhan terlebih dahulu)'
      ],
      correctAnswer: '2',
      explanation: 'Saat membandingkan dua bilangan puluhan, bandingkan mulai dari nilai tempat terbesar yaitu puluhan lalu satuan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Antara bilangan 64 dan 68, angka puluhannya sama (6 = 6), sedangkan angka satuannya 4 < 8. Jadi pernyataan yang tepat adalah...',
      options: [
        '64 kurang dari 68 (64 < 68)',
        '64 lebih dari 68 (64 > 68)',
        '64 sama dengan 68 (64 = 68)'
      ],
      correctAnswer: '0',
      explanation: 'Karena puluhannya sama (6 = 6) dan satuannya 4 < 8, maka 64 kurang dari 68 (64 < 68).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti dari tanda perbandingan > dan < secara berturut-turut adalah...',
      options: [
        'Sama dengan dan kurang dari',
        'Lebih dari dan kurang dari',
        'Kurang dari dan lebih dari'
      ],
      correctAnswer: '1',
      explanation: 'Tanda > berarti lebih dari, tanda < berarti kurang dari, dan tanda = berarti sama dengan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Penulisan tanda perbandingan yang tepat sesuai contoh pada Bab 1 adalah...',
      options: [
        '75 > 84 dan 75 < 65',
        '75 = 84 dan 75 = 65',
        '75 < 84 dan 75 > 65'
      ],
      correctAnswer: '2',
      explanation: '75 kurang dari 84 (75 < 84), sedangkan 75 lebih dari 65 (75 > 65).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Tanda perbandingan "=" pada dua bilangan berarti...',
      options: ['Sama dengan', 'Lebih besar dari', 'Kurang dari'],
      correctAnswer: '0',
      explanation: 'Tanda = digunakan untuk menyatakan dua bilangan bernilai sama dengan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Sekelompok bilangan dapat diurutkan dari yang terbesar atau terkecil dengan cara...',
      options: [
        'Menjumlahkan semua bilangannya dulu',
        'Membandingkan setiap angka pada nilai tempat yang bersesuaian',
        'Melihat huruf depan namanya saja'
      ],
      correctAnswer: '1',
      explanation: 'Mengurutkan bilangan dilakukan dengan membandingkan setiap angka pada nilai tempat yang bersesuaian.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Urutan bilangan 75, 64, 68 dari yang terkecil hingga terbesar adalah...',
      options: ['75, 68, 64', '68, 64, 75', '64, 68, 75'],
      correctAnswer: '2',
      explanation: 'Membandingkan puluhan dan satuannya: 64 paling kecil, diikuti 68, lalu 75.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti dari "membilang loncat" menurut materi Bab 1 adalah...',
      options: [
        'Membilang urut dengan selisih sama',
        'Membilang terbalik secara acak',
        'Menghitung benda tanpa dikelompokkan'
      ],
      correctAnswer: '0',
      explanation: 'Membilang loncat artinya membilang urut dengan selisih yang sama di setiap langkah.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b1_loncat.png',
      stem: 'Perhatikan garis bilangan di bawah ini! Urutan 60, 62, 64, 66, 68, 70 merupakan contoh dari...',
      options: [
        'Membilang loncat 5',
        'Membilang loncat 2',
        'Membilang loncat 10'
      ],
      correctAnswer: '1',
      explanation: 'Setiap langkah bertambah 2 (60 + 2 = 62, 62 + 2 = 64, dst.), sehingga disebut membilang loncat 2.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada urutan bilangan 50, 55, 60, 65, 70, 75, selisih antarbilangannya adalah...',
      options: [
        'Bertambah 2 (loncat 2)',
        'Bertambah 3 (loncat 3)',
        'Bertambah 5 (loncat 5)'
      ],
      correctAnswer: '2',
      explanation: '50, 55, 60, 65, 70, 75 selalu bertambah 5 di setiap langkah, yaitu membilang loncat 5.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Bilangan genap adalah urutan bilangan hasil membilang loncat 2 mulai dari...',
      options: [
        '2 (yaitu 2, 4, 6, 8, 10, ...)',
        '1 (yaitu 1, 3, 5, 7, 9, ...)',
        '5 (yaitu 5, 10, 15, 20, ...)'
      ],
      correctAnswer: '0',
      explanation: 'Urutan bilangan genap dimulai dari 2 dengan loncat 2: 2, 4, 6, 8, 10, 12, 14, 16, dan seterusnya.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Bilangan ganjil adalah urutan bilangan hasil membilang loncat 2 mulai dari...',
      options: [
        '0 (yaitu 0, 2, 4, 6, ...)',
        '1 (yaitu 1, 3, 5, 7, 9, ...)',
        '4 (yaitu 4, 6, 8, 10, ...)'
      ],
      correctAnswer: '1',
      explanation: 'Urutan bilangan ganjil dimulai dari 1 dengan loncat 2: 1, 3, 5, 7, 9, 11, 13, 15, dan seterusnya.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Untuk menentukan bilangan besar, jika angka satuannya adalah 0, 2, 4, 6, atau 8 maka bilangan itu termasuk...',
      options: ['Bilangan ganjil', 'Bilangan campuran', 'Bilangan genap'],
      correctAnswer: '2',
      explanation: 'Bilangan dengan angka satuan 0, 2, 4, 6, atau 8 adalah bilangan genap (contoh: 40, 52, 64, 76, 98).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Kelompok bilangan di bawah ini yang semuanya termasuk bilangan ganjil (satuannya 1, 3, 5, 7, atau 9) adalah...',
      options: [
        '31, 43, 65, 87, 99',
        '40, 52, 64, 76, 98',
        '22, 32, 40, 54, 72'
      ],
      correctAnswer: '0',
      explanation: 'Bilangan 31, 43, 65, 87, 99 berakhiran angka satuan 1, 3, 5, 7, dan 9 sehingga semuanya ganjil.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b1_pasangan.png',
      stem: 'Perhatikan gambar bunga berpasangan berikut! Benda berjumlah 3 mempunyai sisa 1 jika dibuat berpasangan karena 3 adalah bilangan...',
      options: ['Genap', 'Ganjil', 'Puluhan'],
      correctAnswer: '1',
      explanation: 'Benda berjumlah ganjil (seperti 3) mempunyai sisa 1 jika dibuat berpasangan, sedangkan genap (seperti 4) habis berpasangan.',
      points: 5
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_mtk_bab2_sd2',
  offsetMs: 18000,
  title: 'Soal MTK Bagian 2 — Penjumlahan dan Pengurangan',
  subject: 'Matematika',
  grade: 'Kelas 2 SD',
  description:
    'Bab 2 (20 Pilihan Ganda A-C + Ilustrasi): Menghitung Maju/Mundur, Bersusun Panjang & Pendek, Menyimpan & Meminjam, Campuran, serta Soal Cerita.',
  idPrefix: 'q_mtk_b2',
  questions: [
    // --- 20 Pilihan Ganda (A-C) x 5 poin = 100 ---
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b2_vas.png',
      stem: 'Perhatikan gambar vas bunga di bawah ini! Ada 10 tangkai bunga di vas lalu ditambah 3 tangkai lagi, jumlah seluruhnya adalah...',
      options: ['13', '7', '15'],
      correctAnswer: '0',
      explanation: '10 tangkai bunga ditambah 3 tangkai bunga menjadi 13 tangkai (10 + 3 = 13).',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b2_loncat_maju.png',
      stem: 'Perhatikan gambar menghitung maju di bawah ini! Dari bilangan 8 melompat maju 5 langkah menunjukkan penjumlahan...',
      options: [
        '8 + 4 = 12',
        '8 + 5 = 13',
        '7 + 5 = 12'
      ],
      correctAnswer: '1',
      explanation: 'Melompat maju 5 langkah dari bilangan 8 berakhir di 13, sehingga kalimat penjumlahannya 8 + 5 = 13.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada penjumlahan cara bersusun panjang, langkah pertama yang harus dilakukan adalah...',
      options: [
        'Mengurangi angka satuannya',
        'Menghitung mundur dari belakang',
        'Menguraikan setiap bilangan sesuai nilai tempatnya'
      ],
      correctAnswer: '2',
      explanation: 'Pada cara bersusun panjang, setiap bilangan diuraikan sesuai nilai tempatnya (puluhan dan satuan).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dengan cara bersusun pendek pada penjumlahan 12 + 7 (satuan 2 + 7 = 9 dan puluhan 1 + 0 = 1), hasilnya adalah...',
      options: ['19', '17', '21'],
      correctAnswer: '0',
      explanation: 'Satuan 2 + 7 = 9 dan puluhan 1 + 0 = 1, jadi 12 + 7 = 19.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Hasil penjumlahan bersusun panjang dari 28 + 11 yaitu (20 + 8) + (10 + 1) = 30 + 9 adalah...',
      options: ['29', '39', '49'],
      correctAnswer: '1',
      explanation: '28 + 11 = (20 + 10) + (8 + 1) = 30 + 9 = 39.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada penjumlahan teknik menyimpan 16 + 5 dengan cara bersusun pendek, angka satuan 6 + 5 = 11 ditulis...',
      options: [
        '2 satuan dan menyimpan 1 puluhan',
        '11 langsung di kolom satuan',
        '1 satuan dan menyimpan 1 puluhan'
      ],
      correctAnswer: '2',
      explanation: 'Karena 6 + 5 = 11, tulis 1 pada tempat satuan dan simpan 1 puluhan untuk dijumlahkan dengan angka puluhan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Hasil akhir dari penjumlahan dengan teknik menyimpan 16 + 5 adalah...',
      options: ['21', '20', '22'],
      correctAnswer: '0',
      explanation: 'Satuan 6 + 5 = 11 (tulis 1, simpan 1), lalu puluhan 1 + 1 = 2, sehingga 16 + 5 = 21.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b2_pot_layu.png',
      stem: 'Perhatikan gambar bunga di bawah ini! Dari 12 bunga di pot mula-mula, ada 3 bunga yang layu. Banyak bunga yang masih segar adalah...',
      options: ['15', '9', '8'],
      correctAnswer: '1',
      explanation: '12 bunga dikurangi 3 bunga yang layu menyisakan 9 bunga yang tidak layu (12 - 3 = 9).',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b2_loncat_mundur.png',
      stem: 'Perhatikan gambar menghitung mundur di bawah ini! Dari bilangan 11 melompat mundur 5 langkah berakhir di tanda tanya (?) yaitu bilangan...',
      options: ['7', '5', '6'],
      correctAnswer: '2',
      explanation: 'Melompat mundur 5 langkah dari 11 (10, 9, 8, 7, 6) menghasilkan 6 (11 - 5 = 6).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Hasil pengurangan bersusun panjang tanpa meminjam dari 16 - 4 yaitu (10 + 6) - 4 adalah...',
      options: ['12', '10', '20'],
      correctAnswer: '0',
      explanation: '(10 + 6) - 4 = 10 + (6 - 4) = 10 + 2 = 12.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Hasil pengurangan bersusun tanpa meminjam dari 35 - 12 adalah...',
      options: ['25', '23', '13'],
      correctAnswer: '1',
      explanation: 'Satuan 5 - 2 = 3 dan puluhan 3 - 1 = 2, jadi 35 - 12 = 23.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada pengurangan bersusun dengan teknik meminjam 22 - 6, karena angka satuan 2 < 6 maka cara mengurangkannya adalah...',
      options: [
        'Langsung menghitung 6 - 2 = 4',
        'Menjumlahkan 2 + 6 = 8',
        'Meminjam 1 puluhan menjadi 12 - 6 = 6'
      ],
      correctAnswer: '2',
      explanation: 'Karena 2 < 6, kita meminjam 1 puluhan sehingga menjadi 12 - 6 = 6 di tempat satuan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada pengurangan 22 - 6, setelah angka puluhan 2 dipinjam 1 puluhan tinggal (2 - 1) - 0 = 1 puluhan. Jadi 22 - 6 = ...',
      options: ['16', '14', '26'],
      correctAnswer: '0',
      explanation: 'Satuannya 12 - 6 = 6 dan puluhannya sisa 1, sehingga 22 - 6 = 16.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Hubungan antara penjumlahan dan pengurangan yang benar menurut Bab 2 adalah...',
      options: [
        'Penjumlahan dan pengurangan tidak berhubungan',
        'Pengurangan merupakan kebalikan dari penjumlahan, begitupun sebaliknya',
        'Pengurangan selalu menghasilkan bilangan lebih besar'
      ],
      correctAnswer: '1',
      explanation: 'Pengurangan merupakan kebalikan dari penjumlahan, begitupun sebaliknya.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Diketahui penjumlahan 12 + 4 = 16. Dua bentuk pengurangan kebalikannya yang benar adalah...',
      options: [
        '16 - 2 = 14 dan 16 - 10 = 6',
        '12 - 4 = 8 dan 16 - 8 = 8',
        '16 - 4 = 12 dan 16 - 12 = 4'
      ],
      correctAnswer: '2',
      explanation: 'Dari 12 + 4 = 16, bentuk pengurangan kebalikannya adalah 16 - 4 = 12 dan 16 - 12 = 4.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Aturan mengerjakan operasi hitung campuran penjumlahan dan pengurangan adalah...',
      options: [
        'Dikerjakan urut dari depan',
        'Dikerjakan dari belakang dahulu',
        'Dikerjakan yang angkanya paling kecil'
      ],
      correctAnswer: '0',
      explanation: 'Operasi hitung campuran penjumlahan dan pengurangan dikerjakan urut dari depan menggunakan cara bersusun pendek.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Hasil operasi hitung campuran 15 - 2 + 6 yang dikerjakan urut dari depan adalah...',
      options: ['17', '19', '21'],
      correctAnswer: '1',
      explanation: 'Langkah 1: 15 - 2 = 13. Langkah 2: 13 + 6 = 19. Jadi 15 - 2 + 6 = 19.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Seorang pedagang memiliki persediaan 5 kilogram duku, lalu membeli lagi 14 kilogram duku. Banyak duku pedagang sekarang adalah...',
      options: ['9 kilogram', '18 kilogram', '19 kilogram'],
      correctAnswer: '2',
      explanation: '5 + 14 = 19 kilogram duku.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Adit memiliki 15 buku cerita. Sebanyak 3 buku dipinjam oleh Hendra. Sisa buku cerita Adit yang tidak dipinjam adalah...',
      options: ['12 buku', '18 buku', '10 buku'],
      correctAnswer: '0',
      explanation: '15 - 3 = 12 buku cerita.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam soal cerita, jika persediaan bertambah karena membeli lagi digunakan operasi ..., sedangkan jika mencari sisa setelah dipinjam digunakan operasi...',
      options: [
        'Pengurangan dan penjumlahan',
        'Penjumlahan dan pengurangan',
        'Membilang loncat dan perbandingan'
      ],
      correctAnswer: '1',
      explanation: 'Menambah persediaan memakai penjumlahan, sedangkan mencari sisa memakai pengurangan.',
      points: 5
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_mtk_bab4_5_sd2',
  offsetMs: 19000,
  title: 'Soal MTK Bagian 3 — Posisi, Pola, dan Pecahan',
  subject: 'Matematika',
  grade: 'Kelas 2 SD',
  description:
    'Bab 4 & Bab 5 (20 Pilihan Ganda A-C + Ilustrasi): Posisi Benda, Pola Bentuk/Warna/Gerakan/Suara, serta Pecahan 1/2 dan 1/4.',
  idPrefix: 'q_mtk_b45',
  questions: [
    // --- 10 Soal Bab 4 (Posisi Benda & Pola) x 5 poin = 50 ---
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_ruang_tamu.png',
      stem: 'Perhatikan gambar ruang berikut! Posisi vas bunga dan karpet terhadap meja secara berturut-turut adalah...',
      options: [
        'Vas bunga di atas meja dan karpet di bawah meja',
        'Vas bunga di bawah meja dan karpet di atas meja',
        'Vas bunga di belakang lemari dan karpet di atas kursi'
      ],
      correctAnswer: '0',
      explanation: 'Vas bunga terletak di atas meja, sedangkan karpet terletak di bawah meja.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_ruang_tamu.png',
      stem: 'Perhatikan kembali gambar ruang tersebut! Benda yang terletak di belakang kursi biru adalah...',
      options: ['Karpet bulat', 'Lemari kaca', 'Meja cokelat'],
      correctAnswer: '1',
      explanation: 'Lemari terletak di belakang kursi, sedangkan meja terletak di depan kursi.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_ruang_tamu.png',
      stem: 'Berdasarkan gambar ruang di bawah ini, meja cokelat terletak ... kursi biru.',
      options: ['Di atas', 'Di belakang', 'Di depan'],
      correctAnswer: '2',
      explanation: 'Dari arah gambar, meja terletak di depan kursi.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_ruang_tamu.png',
      stem: 'Posisi kanan dan kiri gambar ditentukan sesuai posisi pembaca. Dari sisi pembaca, kulkas berada di ... lemari, sedangkan akuarium berada di ... lemari.',
      options: [
        'Sebelah kiri dan sebelah kanan',
        'Sebelah kanan dan sebelah kiri',
        'Atas dan bawah'
      ],
      correctAnswer: '0',
      explanation: 'Dari sisi pembaca, kulkas terletak di sebelah kiri lemari dan akuarium terletak di sebelah kanan lemari.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Sekelompok bangun datar yang disusun secara berulang dan menarik disebut...',
      options: ['Pola suara', 'Pola bentuk', 'Pola gerakan'],
      correctAnswer: '1',
      explanation: 'Pola bentuk adalah susunan berulang sekelompok bangun datar.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_pola_bentuk1.png',
      stem: 'Perhatikan gambar pola bentuk berikut! Bangun datar yang tepat untuk mengisi tanda tanya (?) adalah...',
      options: [
        'Lingkaran',
        'Segitiga',
        'Segi empat (belah ketupat)'
      ],
      correctAnswer: '2',
      explanation: 'Polanya berulang: lingkaran - segi empat. Setelah lingkaran pada gambar adalah segi empat.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_pola_bentuk2.png',
      stem: 'Perhatikan pola bentuk segitiga – lingkaran – persegi berikut! Bangun datar selanjutnya yang mengisi tanda tanya (?) adalah...',
      options: ['Lingkaran', 'Segitiga', 'Persegi'],
      correctAnswer: '0',
      explanation: 'Polanya berulang setiap 3 bentuk: segitiga - lingkaran - persegi. Setelah segitiga berikutnya adalah lingkaran.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_pola_warna.png',
      stem: 'Perhatikan pola warna segitiga (merah – kuning – hijau) berikut! Warna yang tepat mengisi tanda tanya (?) adalah...',
      options: ['Merah', 'Hijau', 'Kuning'],
      correctAnswer: '1',
      explanation: 'Pola warnanya merah - kuning - hijau berulang, sehingga setelah kuning adalah hijau.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Gerakan yang dilakukan berulang dan teratur, seperti mengangkat kedua lengan lalu berdiri tegak, disebut...',
      options: ['Pola warna', 'Pola bentuk', 'Pola gerakan'],
      correctAnswer: '2',
      explanation: 'Pola gerakan merupakan gerakan yang dilakukan berulang dan teratur.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b4_pola_suara.png',
      stem: 'Perhatikan pola suara tepukan pada gambar di bawah ini! Bunyi tepukan berikutnya untuk mengisi kotak tanda tanya (?) adalah...',
      options: [
        'prok (tepukan satu kali)',
        'prok-prok (tepukan dua kali)',
        'prok-prok-prok (tepukan tiga kali)'
      ],
      correctAnswer: '0',
      explanation: 'Pola suaranya berulang: prok, prok-prok, prok, prok-prok, sehingga berikutnya adalah prok.',
      points: 5
    },

    // --- 10 Soal Bab 5 (Pecahan Sederhana 1/2 & 1/4) x 5 poin = 50 ---
    {
      type: 'mcq',
      stem: 'Sebatang cokelat dipotong menjadi 2 bagian sama besar. Setiap potong cokelat menyatakan pecahan...',
      options: [
        'Seperempat (1/4)',
        'Setengah (1/2)',
        'Dua perdua (2/2)'
      ],
      correctAnswer: '1',
      explanation: 'Benda yang dipotong menjadi 2 bagian sama besar menghasilkan setengah bagian (1/2) pada setiap potong.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Lambang pecahan 1/2 dapat dibaca...',
      options: [
        'Dua persatu atau dua',
        'Satu perempat atau seperempat',
        'Setengah, satu perdua, atau seperdua'
      ],
      correctAnswer: '2',
      explanation: 'Pecahan 1/2 dibaca setengah, satu perdua, atau seperdua.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada pecahan 1/2, angka 1 di atas disebut ... dan angka 2 di bawah disebut ...',
      options: [
        'Pembilang dan penyebut',
        'Penyebut dan pembilang',
        'Puluhan dan satuan'
      ],
      correctAnswer: '0',
      explanation: 'Pada suatu pecahan, angka di atas disebut pembilang dan angka di bawah disebut penyebut.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b5_setengah_bangun.png',
      stem: 'Perhatikan ketiga bangun datar di bawah ini! Masing-masing dibagi 2 bagian sama besar dan 1 bagiannya diwarnai, sehingga menyatakan pecahan...',
      options: ['1/4', '1/2', '2/4'],
      correctAnswer: '1',
      explanation: 'Satu bagian yang diwarnai dari 2 bagian sama besar menyatakan pecahan 1/2 (setengah).',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b5_kue8.png',
      stem: 'Fira memiliki 8 kue; sebanyak 1/2 bagian adalah kue cokelat (dilingkari kotak) dan sisanya stroberi. Banyak kue cokelat adalah...',
      options: ['2 kue', '6 kue', '4 kue'],
      correctAnswer: '2',
      explanation: 'Setengah (1/2) bagian dari 8 kue adalah 4 kue.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Sebuah apel dipotong menjadi 4 bagian sama besar. Setiap potong apel menyatakan pecahan...',
      options: [
        'Seperempat (1/4)',
        'Setengah (1/2)',
        'Empat bagian (4/1)'
      ],
      correctAnswer: '0',
      explanation: 'Benda dipotong menjadi 4 bagian sama besar menyatakan pecahan seperempat (1/4).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada lambang pecahan 1/4, angka yang disebut sebagai penyebut adalah angka...',
      options: ['1', '4', '5'],
      correctAnswer: '1',
      explanation: 'Pada pecahan 1/4, angka 1 adalah pembilang dan angka 4 (di bawah) adalah penyebut.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b5_seperempat_bangun.png',
      stem: 'Perhatikan ketiga bangun datar berikut yang dibagi menjadi 4 bagian sama besar! Bagian yang diwarnai pada setiap bangun menyatakan pecahan...',
      options: ['1/2', '3/4', '1/4'],
      correctAnswer: '2',
      explanation: 'Satu bagian yang diwarnai dari 4 bagian sama besar menyatakan pecahan 1/4 (seperempat).',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada pecahan 1/4, angka 1 yang terletak di bagian atas disebut...',
      options: ['Pembilang', 'Penyebut', 'Bilangan genap'],
      correctAnswer: '0',
      explanation: 'Angka 1 di bagian atas pecahan 1/4 disebut pembilang.',
      points: 5
    },
    {
      type: 'mcq',
      imageUrl: '/soal-img/mtk_b5_buku12.png',
      stem: 'Ibu guru memiliki 12 buku tulis, lalu 1/4 bagiannya (kelompok kotak biru di kiri) diberikan kepada siswa. Banyak buku yang diberikan adalah...',
      options: ['4 buku', '3 buku', '6 buku'],
      correctAnswer: '1',
      explanation: 'Seperempat (1/4) dari 12 buku tulis adalah 3 buku.',
      points: 5
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_komering_sd2',
  offsetMs: 20000,
  title: 'Soal Bahasa Komering — Ungkapan Tolong & Terima Kasih',
  subject: 'Bahasa Komering',
  grade: 'Kelas 2 SD',
  description: '20 soal Pilihan Ganda (A–C) Bahasa / Budaya Komering Kelas 2 SD tentang ungkapan permintaan tolong di keluarga & sekolah serta ungkapan terima kasih sesuai catatan materi.',
  idPrefix: 'q_komering_sd2',
  questions: [
    {
      type: 'mcq',
      stem: 'Dalam catatan Kisi-Kisi Budaya Komering, salah satu materi yang dipelajari adalah ungkapan permintaan tolong di lingkungan...',
      options: ['Keluarga', 'Stasiun kereta', 'Pasar malam'],
      correctAnswer: '0',
      explanation: 'Kisi-kisi Budaya Komering meliputi ungkapan permintaan tolong di lingkungan keluarga serta lingkungan sekitar rumah / sekolah.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kalimat bahasa Komering "Pak, dapok mak wat nyak nginjam kuncina sarobok." adalah...',
      options: [
        'Pak, tolong ambilkan tanah yang ada di meja itu.',
        'Pak, bisa tidak saya meminjam kuncinya sebentar.',
        'Pak, boleh tidak saya mau pinjam sapunya?'
      ],
      correctAnswer: '1',
      explanation: '"Pak, dapok mak wat nyak nginjam kuncina sarobok." berarti "Pak, bisa tidak saya meminjam kuncinya sebentar."',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam kalimat "Udin, dapok mak wat nyak kilu tulung sarobok.", arti kata "sarobok" adalah...',
      options: ['Besok', 'Lama sekali', 'Sebentar'],
      correctAnswer: '2',
      explanation: 'Kata "sarobok" dalam bahasa Komering berarti sebentar.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Ungkapan bahasa Komering "kilu tulung" memiliki arti...',
      options: ['Minta tolong', 'Terima kasih', 'Sudah berbagi'],
      correctAnswer: '0',
      explanation: '"Kilu tulung" dalam bahasa Komering berarti minta tolong.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kalimat "Eli, tulung akuk ko tanoh sai wat di mija sina." adalah...',
      options: [
        'Eli, tolong bawakan ember ini di kelas.',
        'Eli, tolong ambilkan tanah yang ada di meja itu.',
        'Eli, tolong ambilkan makanan yang digantung di atas.'
      ],
      correctAnswer: '1',
      explanation: '"Eli, tulung akuk ko tanoh sai wat di mija sina." berarti "Eli, tolong ambilkan tanah yang ada di meja itu."',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam bahasa Komering, kata "akuk ko" berarti...',
      options: ['Ambillah', 'Bawakan', 'Ambilkan'],
      correctAnswer: '2',
      explanation: '"Akuk ko" berarti ambilkan, sedangkan "akuk da" berarti ambillah.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada kalimat "Eli, tulung akuk ko tanoh sai wat di mija sina.", arti kata "tanoh" dan "mija" berturut-turut adalah...',
      options: ['Tanah dan meja', 'Uang dan sapu', 'Ember dan kunci'],
      correctAnswer: '0',
      explanation: 'Dalam daftar kosakata Komering, "tanoh" berarti tanah dan "mija" berarti meja.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kalimat "Bu guru, nyak ga kilu tulung, cak umak..., nyak mak kung angka duwit ga ambayar." adalah...',
      options: [
        'Bu guru, boleh tidak saya mau pinjam sapunya sebentar?',
        'Bu guru, saya mau minta tolong, kata ibu..., saya belum punya uang untuk membayar.',
        'Bu guru, tolong bantu bagaimana menyelesaikan vas bunga ini.'
      ],
      correctAnswer: '1',
      explanation: 'Kalimat tersebut artinya "Bu guru, saya mau minta tolong, kata ibu..., saya belum punya uang untuk membayar."',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam bahasa Komering, arti ungkapan "mak kung angka duwit" adalah...',
      options: ['Sudah punya makanan', 'Sedang meminjam kunci', 'Belum punya uang'],
      correctAnswer: '2',
      explanation: '"Mak kung" berarti belum, "angka" berarti punya, dan "duwit" berarti uang.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Pada ungkapan di sekolah, frasa "cak umak" memiliki arti...',
      options: ['Kata ibu', 'Terima kasih', 'Di dalam kelas'],
      correctAnswer: '0',
      explanation: 'Dalam catatan kosakata Komering, "cak umak" berarti kata ibu.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kalimat "Pak, dapok mak wat nyak ga nginjam panyapuna?" dalam bahasa Indonesia adalah...',
      options: [
        'Pak, bisa tidak saya meminjam kuncinya sebentar.',
        'Pak, boleh tidak saya mau pinjam sapunya?',
        'Pak, tolong bawakan ember ini di kelas.'
      ],
      correctAnswer: '1',
      explanation: '"Pak, dapok mak wat nyak ga nginjam panyapuna?" berarti "Pak, boleh tidak saya mau pinjam sapunya?"',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Kata "nginjam" dan "panyapuna" pada kalimat permintaan tolong kepada Pak Guru berarti...',
      options: ['Membayar dan uangnya', 'Berbagi dan makanannya', 'Pinjam / meminjam dan sapunya'],
      correctAnswer: '2',
      explanation: '"Nginjam" berarti meminjam atau pinjam, dan "panyapuna" berarti sapunya.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Kalimat bahasa Komering "Udin, tulung tunda ko imbir sa di kelas." berarti...',
      options: [
        'Udin, tolong bawakan ember ini di kelas.',
        'Udin, bisa tidak saya minta tolong sebentar.',
        'Udin, tolong ambilkan tanah yang ada di meja itu.'
      ],
      correctAnswer: '0',
      explanation: '"Udin, tulung tunda ko imbir sa di kelas." artinya "Udin, tolong bawakan ember ini di kelas."',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kata "tunda ko" dan "imbir" dalam bahasa Komering berturut-turut adalah...',
      options: ['Ambilkan dan kunci', 'Bawakan dan ember', 'Pinjamkan dan sapu'],
      correctAnswer: '1',
      explanation: '"Tunda ko" berarti bawakan dan "imbir" berarti ember.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kalimat "Bu guru, tulung pai juk si pa ngaraduko vas bunga sija." adalah...',
      options: [
        'Bu guru, tolong bantu ambilkan makanan yang digantung di atas.',
        'Bu guru, saya belum punya uang untuk membayar.',
        'Bu guru, tolong bantu bagaimana menyelesaikan vas bunga ini.'
      ],
      correctAnswer: '2',
      explanation: 'Kalimat tersebut berarti "Bu guru, tolong bantu bagaimana menyelesaikan vas bunga ini."',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam ungkapan "Bu guru, tulung pai juk si pa ngaraduko vas bunga sija.", arti kata "ngaraduko" adalah...',
      options: ['Menyelesaikan', 'Menggantung', 'Meminjam'],
      correctAnswer: '0',
      explanation: '"Ngaraduko" berarti menyelesaikan dan "juk si pa" berarti bagaimana.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Arti kalimat "Bu Atik, tulung pai akuk ko kanian sei tigantung disan." adalah...',
      options: [
        'Bu Atik, tolong bawakan ember ini di kelas.',
        'Bu Atik, tolong bantu ambilkan makanan yang digantung di atas.',
        'Bu Atik, tolong bantu bagaimana menyelesaikan vas bunga ini.'
      ],
      correctAnswer: '1',
      explanation: '"Bu Atik, tulung pai akuk ko kanian sei tigantung disan." berarti "Bu Atik, tolong bantu ambilkan makanan yang digantung di atas."',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Dalam bahasa Komering, kata "kanian" artinya...',
      options: ['Kuncinya', 'Sapunya', 'Makanan'],
      correctAnswer: '2',
      explanation: 'Dalam daftar kosakata catatan Komering, "kanian" berarti makanan.',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Saat Udin memberikan makanan kepada Iman, Udin berkata "Iman sija kanian akuk da". Arti ucapan Udin adalah...',
      options: [
        'Iman, ini makanan ambillah',
        'Iman, tolong ambilkan makanan di atas',
        'Iman, boleh tidak saya pinjam makanan'
      ],
      correctAnswer: '0',
      explanation: '"Iman sija kanian akuk da" berarti "Iman, ini makanan ambillah".',
      points: 5
    },
    {
      type: 'mcq',
      stem: 'Iman menjawab "Mokasih Din, niku kok bubagi kanian rik nyak". Arti kata "mokasih" dan "bubagi" dalam kalimat Iman adalah...',
      options: ['Minta tolong dan membayar', 'Terima kasih dan berbagi', 'Boleh tidak dan meminjam'],
      correctAnswer: '1',
      explanation: '"Mokasih" berarti terima kasih dan "bubagi" berarti berbagi ("niku kok bubagi kanian rik nyak" = kamu sudah berbagi makanan denganku).',
      points: 5
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_prakib_sd2',
  offsetMs: 21000,
  title: 'Soal PRAKIB — Niat, Rakaat, Syarat Wajib & Sah Shalat',
  subject: 'PRAKIB',
  grade: 'Kelas 2 SD',
  description: '20 soal Pilihan Ganda (A–C) dan 5 soal Esai PRAKIB (Praktik Ibadah) Kelas 2 SD tentang niat shalat wajib 5 waktu beserta artinya, jumlah rakaat, syarat wajib sholat, dan syarat sah shalat sesuai catatan.',
  idPrefix: 'q_prakib_sd2',
  questions: [
    // --- Bagian A: 20 Soal Pilihan Ganda (1-20) ---
    {
      type: 'mcq',
      stem: 'Jumlah rakaat pada sholat Shubuh adalah...',
      options: ['2 rakaat', '3 rakaat', '4 rakaat'],
      correctAnswer: '0',
      explanation: 'Sesuai catatan jumlah rakaat shalat wajib, sholat Shubuh terdiri dari 2 rakaat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jumlah rakaat pada sholat Dzuhur adalah...',
      options: ['2 rakaat', '4 rakaat', '3 rakaat'],
      correctAnswer: '1',
      explanation: 'Sholat Dzuhur berjumlah 4 rakaat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dua shalat wajib yang sama-sama berjumlah 4 rakaat selain Dzuhur adalah...',
      options: ['Shubuh dan Maghrib', 'Maghrib dan Isya', 'Ashar dan Isya'],
      correctAnswer: '2',
      explanation: 'Shalat wajib yang berjumlah 4 rakaat adalah Dzuhur (4), Ashar (4), dan Isya (4).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Satu-satunya shalat wajib yang berjumlah 3 rakaat adalah sholat...',
      options: ['Maghrib', 'Ashar', 'Shubuh'],
      correctAnswer: '0',
      explanation: 'Sholat Maghrib berjumlah 3 rakaat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika dijumlahkan, total rakaat sholat Shubuh (2), Dzuhur (4), Ashar (4), Maghrib (3), dan Isya (4) adalah...',
      options: ['15 rakaat', '17 rakaat', '20 rakaat'],
      correctAnswer: '1',
      explanation: '2 + 4 + 4 + 3 + 4 = 17 rakaat dalam sehari semalam.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lafal niat sholat Shubuh "Usholli fardhol subhi ... mustaqbilal qiblati adaa an Lillaahi Ta\'aalaa" yang tepat untuk mengisi titik-titik adalah...',
      options: ["arba'a roka'aati", "tsalasa roka'aati", "rok'ataini"],
      correctAnswer: '2',
      explanation: 'Sholat Shubuh berjumlah 2 rakaat sehingga lafal niatnya memakai "rok\'ataini".',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Pada niat shalat Shubuh, lafal "rok\'ataini" memiliki arti...',
      options: ['Dua rakaat', 'Tiga rakaat', 'Empat rakaat'],
      correctAnswer: '0',
      explanation: 'Lafal "rok\'ataini" dalam niat shalat Shubuh berarti dua rakaat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Lafal niat shalat Dzuhur diawali dengan bacaan...',
      options: [
        "Usholli fardhol subhi rok'ataini...",
        "Usholli fardhol zuhri arba'a roka'aati...",
        "Usholli fardhol ashri arba'a roka'aati..."
      ],
      correctAnswer: '1',
      explanation: 'Niat shalat Dzuhur berbunyi "Usholli fardhol zuhri arba\'a roka\'aati mustaqbilal qiblati adaa an / Ma\'muuman / imaaman Lillaahi Ta\'aalaa".',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kalimat "Usholli fardhol ashri arba\'a roka\'aati mustaqbilal qiblati adaa an Lillaahi Ta\'aalaa" adalah niat sholat...',
      options: ['Isya', 'Maghrib', 'Ashar'],
      correctAnswer: '2',
      explanation: 'Kata "ashri" menunjukkan niat untuk sholat fardu Ashar (Asar) empat rakaat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Pada bacaan niat sholat Maghrib "Usholli fardhol maghribi tsalasa roka\'aati...", kata "tsalasa roka\'aati" artinya...',
      options: ['Tiga rakaat', 'Empat rakaat', 'Dua rakaat'],
      correctAnswer: '0',
      explanation: '"Tsalasa roka\'aati" berarti tiga rakaat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bacaan niat sholat Isya yang benar adalah...',
      options: [
        "Usholli fardhol maghribi tsalasa roka'aati mustaqbilal qiblati...",
        "Usholli fardhol isya'i arba'a roka'aati mustaqbilal qiblati...",
        "Usholli fardhol zuhri arba'a roka'aati mustaqbilal qiblati..."
      ],
      correctAnswer: '1',
      explanation: 'Niat sholat Isya memakai kata "isya\'i" dan "arba\'a roka\'aati" (empat rakaat).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Apabila kita shalat berjamaah menjadi makmum, maka dalam lafal niat kita membaca...',
      options: ['Imaaman', 'Adaa an', "Ma'muuman"],
      correctAnswer: '2',
      explanation: 'Jika menjadi makmum dibaca "Ma\'muuman" (Ma\'mum karena Allah Ta\'ala).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika kita menjadi imam saat shalat berjamaah, kata yang dibaca sebelum "Lillaahi Ta\'aalaa" adalah...',
      options: ['Imaaman', "Ma'muuman", 'Mustaqbilal'],
      correctAnswer: '0',
      explanation: 'Jika menjadi imam dibaca "imaaman" (imam karena Allah Ta\'ala).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam setiap niat shalat wajib terdapat kalimat "mustaqbilal qiblati" yang artinya...',
      options: ["Karena Allah Ta'ala", 'Menghadap kiblat', 'Empat rakaat'],
      correctAnswer: '1',
      explanation: '"Mustaqbilal qiblati" artinya menghadap kiblat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Yang termasuk syarat wajib sholat berdasarkan catatan materi adalah...',
      options: [
        'Menutup aurat',
        'Sudah masuk waktu shalat',
        'Muslim, berakal, dan baligh (dewasa)'
      ],
      correctAnswer: '2',
      explanation: 'Syarat wajib sholat ada 3: (1) Muslim, (2) Berakal, dan (3) Baligh (dewasa).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Salah satu syarat wajib sholat adalah baligh, yang dalam catatan berarti...',
      options: ['Dewasa', 'Suci pakaian', 'Menghadap kiblat'],
      correctAnswer: '0',
      explanation: 'Pada catatan Syarat Wajib Sholat tertulis: "3. Baligh (dewasa)".',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Berikut ini yang bukan termasuk dalam 3 syarat wajib sholat di catatan adalah...',
      options: ['Berakal', 'Suci badan dari hadats', 'Muslim'],
      correctAnswer: '1',
      explanation: 'Suci dari hadats serta suci badan, pakaian, dan tempat termasuk syarat sah shalat, bukan syarat wajib sholat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Sebelum mulai shalat, shalat baru dianggap sah apabila...',
      options: [
        'Membelakangi kiblat',
        'Belum masuk waktu shalat',
        'Sudah masuk waktu shalat dan menghadap ke arah kiblat'
      ],
      correctAnswer: '2',
      explanation: 'Dua di antara syarat sah shalat adalah sudah masuk waktu shalat dan menghadap ke arah kiblat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Berdasarkan catatan syarat sah shalat, hal yang harus suci sebelum shalat adalah...',
      options: [
        'Suci hadats besar dan kecil serta suci badan, pakaian, dan tempat shalat',
        'Hanya mencuci muka saja tanpa membersihkan tempat shalat',
        'Hanya memakai pakaian baru saja'
      ],
      correctAnswer: '0',
      explanation: 'Syarat sah shalat mencakup suci hadats besar dan kecil serta suci badan, pakaian, dan tempat shalat.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Yang merupakan bagian dari 5 syarat sah shalat adalah...',
      options: ['Baligh (dewasa)', 'Menutup aurat', 'Berakal sehat'],
      correctAnswer: '1',
      explanation: '5 syarat sah shalat adalah: sudah masuk waktu shalat, suci hadats besar dan kecil, suci badan/pakaian/tempat shalat, menutup aurat, dan menghadap ke arah kiblat.',
      points: 3
    },

    // --- Bagian B: 5 Soal Esai (21-25) ---
    {
      type: 'essay',
      stem: 'Sebutkan jumlah rakaat dari kelima shalat wajib: Shubuh, Dzuhur, Ashar, Maghrib, dan Isya!',
      options: [],
      correctAnswer: 'Shubuh 2 rakaat, Dzuhur 4 rakaat, Ashar 4 rakaat, Maghrib 3 rakaat, dan Isya 4 rakaat.',
      explanation: 'Jumlah rakaat shalat wajib: Shubuh = 2, Dzuhur = 4, Ashar = 4, Maghrib = 3, Isya = 4 (total 17 rakaat).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bacaan latin niat sholat Shubuh beserta artinya (saat shalat sendiri / adaa an)!',
      options: [],
      correctAnswer: "Usholli fardhol subhi rok'ataini mustaqbilal qiblati adaa an Lillaahi Ta'aalaa. Artinya: Saya berniat sholat fardu subuh dua rakaat menghadap kiblat karena Allah Ta'ala.",
      explanation: 'Bacaan niat sholat Shubuh memakai "subhi" dan "rok\'ataini" (dua rakaat).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa perbedaan lafal bacaan niat shalat wajib saat menjadi makmum dan saat menjadi imam?',
      options: [],
      correctAnswer: "Saat menjadi makmum dibaca Ma'muuman (Ma'mum karena Allah Ta'ala), sedangkan saat menjadi imam dibaca imaaman (imam karena Allah Ta'ala).",
      explanation: 'Posisi shalat dalam niat: adaa an (sendiri), Ma\'muuman (makmum), dan imaaman (imam).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 3 syarat wajib sholat sesuai catatan materi!',
      options: [],
      correctAnswer: '1. Muslim, 2. Berakal, 3. Baligh (dewasa).',
      explanation: 'Tiga syarat wajib sholat yaitu Muslim, Berakal, dan Baligh (dewasa).',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Sebutkan 5 syarat sah shalat sesuai catatan materi!',
      options: [],
      correctAnswer: '1. Sudah masuk waktu shalat, 2. Suci hadats besar dan kecil, 3. Suci badan, pakaian, dan tempat shalat, 4. Menutup aurat, 5. Menghadap ke arah kiblat.',
      explanation: 'Kelima syarat sah shalat harus dipenuhi agar shalat menjadi sah.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_inggris_p1_sd2',
  offsetMs: 22000,
  title: 'Soal Bahasa Inggris Part 1 — Shapes, Colors & Classroom Objects',
  subject: 'Bahasa Inggris',
  grade: 'Kelas 2 SD',
  description: 'Part 1 (20 soal PG A–C + 5 soal Esai): Bentuk (Shapes), Warna (Colors), ungkapan dasar, dan benda di ruang kelas sesuai buku catatan Kelas 2 SD.',
  idPrefix: 'q_inggris_p1_sd2',
  questions: [
    // --- Bagian A: 20 Soal Pilihan Ganda (1-20) ---
    {
      type: 'mcq',
      stem: 'Arti dari "A green heart" adalah...',
      options: ['Sebuah hati hijau', 'Sebuah persegi coklat', 'Sebuah segitiga merah'],
      correctAnswer: '0',
      explanation: '"Green" berarti hijau dan "heart" berarti hati, jadi artinya Sebuah hati hijau.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah persegi coklat" adalah...',
      options: ['a white circle', 'a brown square', 'a yellow oval'],
      correctAnswer: '1',
      explanation: '"Brown" berarti coklat dan "square" berarti persegi.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari "a red triangle" adalah...',
      options: ['Sebuah persegi panjang biru', 'Sebuah lingkaran kuning', 'Sebuah segitiga merah'],
      correctAnswer: '2',
      explanation: '"Red" berarti merah dan "triangle" berarti segitiga.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam bahasa Inggris, "sebuah lingkaran putih" disebut...',
      options: ['a white circle', 'a green square', 'a red heart'],
      correctAnswer: '0',
      explanation: '"White" berarti putih dan "circle" berarti lingkaran.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti dari "a blue rectangle" adalah...',
      options: ['Sebuah oval kuning', 'Sebuah persegi panjang biru', 'Sebuah hati hijau'],
      correctAnswer: '1',
      explanation: '"Blue" berarti biru dan "rectangle" berarti persegi panjang.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah oval kuning" adalah...',
      options: ['a brown oval', 'a blue triangle', 'a yellow oval'],
      correctAnswer: '2',
      explanation: '"Yellow" berarti kuning dan "oval" berarti oval.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Ungkapan "make a rectangle" artinya...',
      options: ['Membuat sebuah persegi panjang', 'Senang bertemu dengan mu', 'Membaca sebuah buku'],
      correctAnswer: '0',
      explanation: 'Sesuai catatan materi, "make a rectangle" berarti Membuat sebuah persegi panjang.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti ungkapan "Nice to meet you" adalah...',
      options: ['Pergi ke sekolah', 'Senang bertemu dengan mu', 'Bangun tidur'],
      correctAnswer: '1',
      explanation: 'Sesuai catatan materi, "Nice to meet you" artinya Senang bertemu dengan mu.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah lingkaran kuning" adalah...',
      options: ['a white circle', 'a green heart', 'a yellow circle'],
      correctAnswer: '2',
      explanation: 'Kuning = yellow, lingkaran = circle -> a yellow circle.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah hati merah" adalah...',
      options: ['a red heart', 'a red triangle', 'a brown square'],
      correctAnswer: '0',
      explanation: 'Merah = red, hati = heart -> a red heart.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah persegi hijau" adalah...',
      options: ['a green heart', 'a green square', 'a blue rectangle'],
      correctAnswer: '1',
      explanation: 'Hijau = green, persegi = square -> a green square.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah segitiga biru" adalah...',
      options: ['a red triangle', 'a yellow rectangle', 'a blue triangle'],
      correctAnswer: '2',
      explanation: 'Biru = blue, segitiga = triangle -> a blue triangle.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "sebuah oval coklat" dan "sebuah persegi panjang kuning" berturut-turut adalah...',
      options: [
        'a brown oval dan a yellow rectangle',
        'a yellow oval dan a blue rectangle',
        'a brown square dan a white circle'
      ],
      correctAnswer: '0',
      explanation: 'Oval coklat = a brown oval, dan persegi panjang kuning = a yellow rectangle.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam bahasa Inggris, kata "Door" dan "Window" adalah benda di kelas yang berarti...',
      options: ['Kursi dan meja', 'Pintu dan jendela', 'Buku dan pensil'],
      correctAnswer: '1',
      explanation: 'Dalam catatan benda di ruang kelas, "Door" = pintu dan "Window" = jendela.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "kursi" dan "meja" berturut-turut adalah...',
      options: ['Bag dan Fan', 'Pen dan Pencil', 'Chair dan Table'],
      correctAnswer: '2',
      explanation: 'Kursi = Chair, dan meja = Table.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti kata "Book" dalam bahasa Indonesia adalah...',
      options: ['Buku', 'Spidol', 'Tas'],
      correctAnswer: '0',
      explanation: 'Book berarti buku.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari benda kelas "Spidol" adalah...',
      options: ['Pencil', 'Marker', 'Door'],
      correctAnswer: '1',
      explanation: 'Spidol dalam bahasa Inggris adalah Marker.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Perbedaan arti antara "Pencil" dan "Pen" adalah...',
      options: ['Pencil = meja, Pen = kursi', 'Pencil = tas, Pen = pintu', 'Pencil = pensil, Pen = pena'],
      correctAnswer: '2',
      explanation: 'Pencil berarti pensil, sedangkan Pen berarti pena.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Benda di kelas bernama "Fan" artinya...',
      options: ['Kipas angin', 'Jendela', 'Meja'],
      correctAnswer: '0',
      explanation: 'Sesuai catatan kosakata, Kipas angin = Fan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "Tas" adalah...',
      options: ['Table', 'Bag', 'Book'],
      correctAnswer: '1',
      explanation: 'Tas dalam bahasa Inggris adalah Bag.',
      points: 3
    },

    // --- Bagian B: 5 Soal Esai (21-25) ---
    {
      type: 'essay',
      stem: 'Terjemahkan ke dalam bahasa Inggris: "sebuah persegi hijau" dan "sebuah segitiga biru"!',
      options: [],
      correctAnswer: 'a green square dan a blue triangle.',
      explanation: 'Sebuah persegi hijau = a green square, sebuah segitiga biru = a blue triangle.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Apa arti ungkapan bahasa Inggris "make a rectangle" dan "Nice to meet you"?',
      options: [],
      correctAnswer: 'make a rectangle = Membuat sebuah persegi panjang; Nice to meet you = Senang bertemu dengan mu.',
      explanation: 'Kedua ungkapan tersebut ada pada catatan halaman pertama.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bahasa Inggris dari 4 bentuk berikut: hati, persegi, segitiga, dan lingkaran!',
      options: [],
      correctAnswer: 'hati = heart, persegi = square, segitiga = triangle, lingkaran = circle.',
      explanation: 'Kosakata bentuk (shapes): heart, square, triangle, circle.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bahasa Inggris dari benda di ruang kelas berikut: pintu, jendela, kursi, meja, dan buku!',
      options: [],
      correctAnswer: 'pintu = Door, jendela = Window, kursi = Chair, meja = Table, buku = Book.',
      explanation: 'Kosakata benda kelas nomor 1–5 sesuai catatan materi.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan arti bahasa Indonesia dari: Marker, Pencil, Pen, Fan, dan Bag!',
      options: [],
      correctAnswer: 'Marker = spidol, Pencil = pensil, Pen = pena, Fan = kipas angin, Bag = tas.',
      explanation: 'Kosakata benda kelas nomor 6–10 sesuai catatan materi.',
      points: 8
    }
  ]
});

seedBuiltinQuiz({
  id: 'quiz_inggris_p2_sd2',
  offsetMs: 23000,
  title: 'Soal Bahasa Inggris Part 2 — Days, Daily Activities & Months',
  subject: 'Bahasa Inggris',
  grade: 'Kelas 2 SD',
  description: 'Part 2 (20 soal PG A–C + 5 soal Esai): Nama-nama hari (Days), kegiatan sehari-hari (Daily Activities), dan nama-nama bulan (Months of the Year) sesuai catatan Kelas 2 SD.',
  idPrefix: 'q_inggris_p2_sd2',
  questions: [
    // --- Bagian A: 20 Soal Pilihan Ganda (1-20) ---
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari hari "Senin" adalah...',
      options: ['Monday', 'Tuesday', 'Sunday'],
      correctAnswer: '0',
      explanation: 'Hari Senin dalam bahasa Inggris adalah Monday.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari hari "Selasa" dan "Rabu" berturut-turut adalah...',
      options: ['Thursday dan Friday', 'Tuesday dan Wednesday', 'Saturday dan Sunday'],
      correctAnswer: '1',
      explanation: 'Selasa = Tuesday dan Rabu = Wednesday.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Hari "Kamis" dalam bahasa Inggris disebut...',
      options: ['Tuesday', 'Friday', 'Thursday'],
      correctAnswer: '2',
      explanation: 'Hari Kamis = Thursday.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Dalam bahasa Inggris, hari "Jumat" adalah...',
      options: ['Friday', 'Saturday', 'Monday'],
      correctAnswer: '0',
      explanation: 'Hari Jumat = Friday.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Pasangan nama hari "Sabtu - Minggu" dalam bahasa Inggris adalah...',
      options: ['Monday - Tuesday', 'Saturday - Sunday', 'Wednesday - Thursday'],
      correctAnswer: '1',
      explanation: 'Sabtu = Saturday dan Minggu = Sunday.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Urutan hari tepat setelah "Wednesday" adalah...',
      options: ['Tuesday', 'Saturday', 'Thursday'],
      correctAnswer: '2',
      explanation: 'Setelah Wednesday (Rabu) adalah Thursday (Kamis).',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti kegiatan sehari-hari "wake up" adalah...',
      options: ['Bangun tidur', 'Sarapan', 'Pergi tidur'],
      correctAnswer: '0',
      explanation: 'Sesuai catatan, wake up artinya Bangun tidur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kegiatan sehari-hari "Breakfast" berarti...',
      options: ['Membaca buku', 'Sarapan', 'Kerja'],
      correctAnswer: '1',
      explanation: 'Breakfast artinya Sarapan.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari "Pergi ke sekolah" adalah...',
      options: ['Go to sleep', 'Read a book', 'Go to school'],
      correctAnswer: '2',
      explanation: 'Pergi ke sekolah dalam bahasa Inggris adalah Go to school.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Arti kata "work" dalam catatan kegiatan sehari-hari adalah...',
      options: ['Kerja', 'Sarapan', 'Bangun tidur'],
      correctAnswer: '0',
      explanation: 'Dalam catatan kegiatan sehari-hari, work artinya Kerja.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Jika anak melakukan kegiatan "Read a book", artinya dia sedang...',
      options: ['Pergi tidur', 'Membaca buku', 'Pergi ke sekolah'],
      correctAnswer: '1',
      explanation: 'Read a book artinya Membaca buku.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Kegiatan pada malam hari "Go to sleep" artinya...',
      options: ['Bangun tidur', 'Kerja', 'Pergi tidur'],
      correctAnswer: '2',
      explanation: 'Go to sleep artinya Pergi tidur.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bulan pertama dan kedua ("Januari - Februari") dalam bahasa Inggris adalah...',
      options: ['January - February', 'March - April', 'June - July'],
      correctAnswer: '0',
      explanation: 'Januari = January dan Februari = February.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bahasa Inggris dari bulan "Maret" dan "Mei" berturut-turut adalah...',
      options: ['April dan June', 'March dan May', 'July dan August'],
      correctAnswer: '1',
      explanation: 'Maret = March dan Mei = May.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bulan ke-6 dan ke-7 ("Juni - Juli") dalam bahasa Inggris ditulis...',
      options: ['January - February', 'March - May', 'June - July'],
      correctAnswer: '2',
      explanation: 'Juni = June dan Juli = July.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bulan "Agustus" dalam bahasa Inggris ditulis...',
      options: ['August', 'October', 'April'],
      correctAnswer: '0',
      explanation: 'Agustus dalam bahasa Inggris adalah August.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Nama bulan tepat setelah "August" adalah...',
      options: ['October', 'September', 'July'],
      correctAnswer: '1',
      explanation: 'Setelah August (Agustus) adalah September.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bulan ke-10 ("Oktober") dalam bahasa Inggris ditulis...',
      options: ['November', 'December', 'October'],
      correctAnswer: '2',
      explanation: 'Oktober dalam bahasa Inggris ditulis dengan huruf c menjadi October.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bulan sebelum "December" adalah...',
      options: ['November', 'September', 'May'],
      correctAnswer: '0',
      explanation: 'Urutan bulan sebelum December (Desember) adalah November.',
      points: 3
    },
    {
      type: 'mcq',
      stem: 'Bulan terakhir dalam setahun ("Desember") dalam bahasa Inggris adalah...',
      options: ['October', 'December', 'November'],
      correctAnswer: '1',
      explanation: 'Desember dalam bahasa Inggris ditulis December.',
      points: 3
    },

    // --- Bagian B: 5 Soal Esai (21-25) ---
    {
      type: 'essay',
      stem: 'Tuliskan 7 nama hari dari Senin sampai Minggu dalam bahasa Inggris secara berurutan!',
      options: [],
      correctAnswer: 'Monday (Senin), Tuesday (Selasa), Wednesday (Rabu), Thursday (Kamis), Friday (Jumat), Saturday (Sabtu), Sunday (Minggu).',
      explanation: 'Urutan hari: Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan arti bahasa Indonesia dari kegiatan sehari-hari berikut: wake up, Breakfast, dan Go to school!',
      options: [],
      correctAnswer: 'wake up = Bangun tidur, Breakfast = Sarapan, Go to school = Pergi ke sekolah.',
      explanation: 'Ketiga kegiatan tersebut ada pada catatan Daily Activities nomor 1–3.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan bahasa Inggris dari kegiatan sehari-hari berikut: kerja, membaca buku, dan pergi tidur!',
      options: [],
      correctAnswer: 'kerja = work, membaca buku = Read a book, pergi tidur = Go to sleep.',
      explanation: 'Ketiga kegiatan tersebut ada pada catatan Daily Activities nomor 4–6.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan 6 bulan pertama dalam setahun (Januari sampai Juni) dalam bahasa Inggris!',
      options: [],
      correctAnswer: 'January, February, March, April, May, June.',
      explanation: 'Enam bulan pertama dalam Months of the Year: January–June.',
      points: 8
    },
    {
      type: 'essay',
      stem: 'Tuliskan 6 bulan kedua dalam setahun (Juli sampai Desember) dalam bahasa Inggris!',
      options: [],
      correctAnswer: 'July, August, September, October, November, December.',
      explanation: 'Enam bulan kedua dalam Months of the Year: July–December.',
      points: 8
    }
  ]
});

// Capture immutable snapshots of seeded built-in quizzes & questions after initial boot seeding
builtinQuizzesSnapshot = store.quizzes.filter((q) => BUILTIN_IDS.includes(q.id));
builtinQuestionsSnapshot = store.questions.filter((q) => BUILTIN_IDS.includes(q.quizId));
