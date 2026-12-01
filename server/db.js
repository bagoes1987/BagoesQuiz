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

export function saveStore() {
  try {
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store), 'utf8');
    fs.renameSync(tmpFile, STORE_FILE);
  } catch {
    try {
      fs.writeFileSync(STORE_FILE, JSON.stringify(store), 'utf8');
    } catch {
      // ignore write errors on ephemeral edge environments
    }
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
