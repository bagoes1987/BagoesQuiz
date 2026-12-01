import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(__dirname, '..', 'data');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const dbPath = path.join(DATA_DIR, 'ruangkuis.sqlite');
export const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT 'Umum',
    grade TEXT NOT NULL DEFAULT 'Semua Kelas',
    description TEXT NOT NULL DEFAULT '',
    deleted_at TEXT DEFAULT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quiz_scans (
    id TEXT PRIMARY KEY,
    quiz_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    url TEXT NOT NULL,
    original_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (quiz_id) REFERENCES quizzes(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    quiz_id TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL DEFAULT 'mcq',
    stem TEXT NOT NULL DEFAULT '',
    image_url TEXT NOT NULL DEFAULT '',
    options_json TEXT NOT NULL DEFAULT '[]',
    correct_answer TEXT NOT NULL DEFAULT '0',
    explanation TEXT NOT NULL DEFAULT '',
    points INTEGER NOT NULL DEFAULT 10,
    time_limit INTEGER NOT NULL DEFAULT 45,
    diagram_hint TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (quiz_id) REFERENCES quizzes(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    quiz_id TEXT NOT NULL,
    title_snapshot TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'live',
    status TEXT NOT NULL DEFAULT 'waiting',
    shuffle_questions INTEGER NOT NULL DEFAULT 0,
    shuffle_options INTEGER NOT NULL DEFAULT 0,
    show_review INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    started_at TEXT DEFAULT NULL,
    ended_at TEXT DEFAULT NULL,
    FOREIGN KEY (quiz_id) REFERENCES quizzes(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    student_name TEXT NOT NULL,
    student_class TEXT NOT NULL DEFAULT '',
    score INTEGER NOT NULL DEFAULT 0,
    max_score INTEGER NOT NULL DEFAULT 0,
    correct_count INTEGER NOT NULL DEFAULT 0,
    answered_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'joined',
    question_order_json TEXT NOT NULL DEFAULT '[]',
    joined_at TEXT NOT NULL,
    finished_at TEXT DEFAULT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS responses (
    id TEXT PRIMARY KEY,
    participant_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    answer TEXT NOT NULL DEFAULT '',
    is_correct INTEGER NOT NULL DEFAULT 0,
    points_awarded INTEGER NOT NULL DEFAULT 0,
    needs_manual_grade INTEGER NOT NULL DEFAULT 0,
    answered_at TEXT NOT NULL,
    UNIQUE(participant_id, question_id),
    FOREIGN KEY (participant_id) REFERENCES participants(id) ON DELETE CASCADE
  );
`);

export function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value ?? ''));
}

export function generateJoinCode() {
  for (let i = 0; i < 30; i++) {
    const num = Math.floor(100000 + Math.random() * 900000);
    const code = String(num);
    const exists = db.prepare('SELECT id FROM sessions WHERE code = ?').get(code);
    if (!exists) return code;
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
    return { isCorrect: 0, pointsAwarded: 0, needsManualGrade: 0 };
  }

  if (question.type === 'mcq') {
    const isCorrect = answer === String(question.correct_answer).trim() ? 1 : 0;
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: 0 };
  }

  if (question.type === 'tf') {
    const isCorrect = normalizeText(answer) === normalizeText(question.correct_answer) ? 1 : 0;
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: 0 };
  }

  if (question.type === 'short') {
    const accepted = String(question.correct_answer ?? '')
      .split(/[|,;/]/)
      .map((s) => normalizeText(s))
      .filter(Boolean);
    const isCorrect = accepted.includes(normalizeText(answer)) ? 1 : 0;
    return { isCorrect, pointsAwarded: isCorrect ? points : 0, needsManualGrade: 0 };
  }

  if (question.type === 'essay') {
    return { isCorrect: 0, pointsAwarded: 0, needsManualGrade: 1 };
  }

  return { isCorrect: 0, pointsAwarded: 0, needsManualGrade: 0 };
}

export function recalculateParticipantTotals(participantId) {
  const participant = db.prepare('SELECT * FROM participants WHERE id = ?').get(participantId);
  if (!participant) return null;

  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(participant.session_id);
  const questions = db
    .prepare('SELECT id, points FROM questions WHERE quiz_id = ?')
    .all(session.quiz_id);

  const maxScore = questions.reduce((acc, q) => acc + (Number(q.points) || 10), 0);

  const agg = db
    .prepare(`
      SELECT
        COUNT(*) AS answered_count,
        COALESCE(SUM(is_correct), 0) AS correct_count,
        COALESCE(SUM(points_awarded), 0) AS total_points
      FROM responses
      WHERE participant_id = ? AND TRIM(answer) != ''
    `)
    .get(participantId);

  db.prepare(`
    UPDATE participants
    SET score = ?, max_score = ?, correct_count = ?, answered_count = ?
    WHERE id = ?
  `).run(
    Number(agg.total_points) || 0,
    maxScore,
    Number(agg.correct_count) || 0,
    Number(agg.answered_count) || 0,
    participantId
  );

  return db.prepare('SELECT * FROM participants WHERE id = ?').get(participantId);
}

// Seed one clearly labeled sample quiz on first boot so teacher can inspect all 4 question types right away
const seededFlag = getSetting('sample_seeded', '');
if (!seededFlag) {
  const now = new Date().toISOString();
  const quizId = uid('quiz');
  db.prepare(`
    INSERT INTO quizzes (id, title, subject, grade, description, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    quizId,
    'Latihan Dasar IPA & Matematika (Contoh)',
    'IPA & Matematika',
    'Kelas 7',
    'Paket soal contoh dengan 4 jenis pertanyaan. Anda dapat mengedit, menambah foto scan, atau menghapus paket ini.',
    now,
    now
  );

  const sampleQuestions = [
    {
      type: 'mcq',
      stem: 'Organel sel tumbuhan yang berfungsi sebagai tempat berlangsungnya proses fotosintesis adalah...',
      options: ['Mitokondria', 'Kloroplas', 'Ribosom', 'Lisosom'],
      correct_answer: '1',
      explanation: 'Kloroplas mengandung klorofil yang menangkap energi cahaya matahari untuk fotosintesis.',
      points: 25,
      time_limit: 45
    },
    {
      type: 'tf',
      stem: 'Hasil dari operasi hitung 3x + 5 = 20 memiliki nilai x = 5.',
      options: ['Benar', 'Salah'],
      correct_answer: 'Benar',
      explanation: '3(5) + 5 = 15 + 5 = 20, sehingga pernyataan tersebut benar.',
      points: 25,
      time_limit: 30
    },
    {
      type: 'short',
      stem: 'Berapakah jumlah kromosom tubuh (autosom + gonosom) pada sel manusia normal?',
      options: [],
      correct_answer: '46 | empat puluh enam',
      explanation: 'Sel tubuh manusia normal memiliki 46 kromosom (23 pasang).',
      points: 25,
      time_limit: 45
    },
    {
      type: 'essay',
      stem: 'Jelaskan secara singkat mengapa air yang dipanaskan di pegunungan tinggi mendidih pada suhu di bawah 100 derajat Celsius.',
      options: [],
      correct_answer: 'Tekanan udara di dataran tinggi lebih rendah daripada tekanan udara pada permukaan laut (1 atm), sehingga titik didih air ikut menurun.',
      explanation: 'Titik didih zat cair bergantung pada tekanan udara luar di sekitarnya.',
      points: 25,
      time_limit: 90
    }
  ];

  const insertQ = db.prepare(`
    INSERT INTO questions (id, quiz_id, sort_order, type, stem, image_url, options_json, correct_answer, explanation, points, time_limit, diagram_hint)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, '')
  `);

  sampleQuestions.forEach((q, idx) => {
    insertQ.run(
      uid('q'),
      quizId,
      idx,
      q.type,
      q.stem,
      JSON.stringify(q.options),
      q.correct_answer,
      q.explanation,
      q.points,
      q.time_limit
    );
  });

  setSetting('sample_seeded', '1');
  setSetting('gemini_model', 'gemini-2.5-flash');
}
