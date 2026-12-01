import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import {
  db,
  UPLOADS_DIR,
  uid,
  getSetting,
  setSetting,
  generateJoinCode,
  evaluateAnswer,
  recalculateParticipantTotals
} from './db.js';
import { extractQuestionsWithGemini, testGeminiConnection } from './gemini.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '7d' }));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.png';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? ext : '.png';
    cb(null, `${uid('img')}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }
});

function getLanUrls(port) {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

function maskKey(key) {
  if (!key || key.length < 8) return '';
  return `${key.slice(0, 4)}••••••••${key.slice(-4)}`;
}

function parseQuizWithDetails(quizRow) {
  if (!quizRow) return null;
  const questions = db
    .prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY sort_order ASC')
    .all(quizRow.id)
    .map((q) => ({
      id: q.id,
      type: q.type,
      stem: q.stem,
      imageUrl: q.image_url,
      options: JSON.parse(q.options_json || '[]'),
      correctAnswer: q.correct_answer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.time_limit,
      diagramHint: q.diagram_hint || ''
    }));

  const scans = db
    .prepare('SELECT * FROM quiz_scans WHERE quiz_id = ? ORDER BY created_at ASC')
    .all(quizRow.id)
    .map((s) => ({
      id: s.id,
      url: s.url,
      filename: s.filename,
      originalName: s.original_name,
      createdAt: s.created_at
    }));

  return {
    id: quizRow.id,
    title: quizRow.title,
    subject: quizRow.subject,
    grade: quizRow.grade,
    description: quizRow.description,
    createdAt: quizRow.created_at,
    updatedAt: quizRow.updated_at,
    questions,
    scans
  };
}

// --- WebSocket real-time rooms by session code ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const rooms = new Map(); // code -> Set<ws>

function broadcastToSession(code, eventType, payload = {}) {
  const cleanCode = String(code || '').trim();
  const clients = rooms.get(cleanCode);
  if (!clients || clients.size === 0) return;
  const message = JSON.stringify({ type: eventType, code: cleanCode, ...payload });
  for (const client of clients) {
    if (client.readyState === 1) {
      client.send(message);
    }
  }
}

wss.on('connection', (ws, req) => {
  const reqUrl = new URL(req.url || '/ws', 'http://localhost');
  const code = (reqUrl.searchParams.get('code') || '').trim();
  if (code) {
    if (!rooms.has(code)) rooms.set(code, new Set());
    rooms.get(code).add(ws);
  }
  ws.on('close', () => {
    if (code && rooms.has(code)) {
      rooms.get(code).delete(ws);
      if (rooms.get(code).size === 0) rooms.delete(code);
    }
  });
});

// --- System & Settings Endpoints ---
app.get('/api/system-info', (_req, res) => {
  const apiKey = getSetting('gemini_api_key', process.env.GEMINI_API_KEY || '');
  const publicBaseUrl = getSetting('public_base_url', '');
  const lanUrls = getLanUrls(PORT);
  res.json({
    port: PORT,
    lanUrls,
    recommendedJoinBase: publicBaseUrl || lanUrls[0] || `http://localhost:${PORT}`,
    hasGeminiKey: Boolean(apiKey && apiKey.trim()),
    maskedGeminiKey: maskKey(apiKey),
    geminiModel: getSetting('gemini_model', 'gemini-2.5-flash'),
    teacherName: getSetting('teacher_name', 'Guru')
  });
});

app.get('/api/qr', async (req, res) => {
  try {
    const text = String(req.query.text || '').trim() || `http://localhost:${PORT}/join`;
    const dataUrl = await QRCode.toDataURL(text, {
      margin: 1,
      width: 260,
      color: { dark: '#3b142a', light: '#fcf8d8' }
    });
    res.json({ dataUrl, text });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/settings', (_req, res) => {
  const apiKey = getSetting('gemini_api_key', process.env.GEMINI_API_KEY || '');
  res.json({
    hasGeminiKey: Boolean(apiKey && apiKey.trim()),
    maskedGeminiKey: maskKey(apiKey),
    geminiModel: getSetting('gemini_model', 'gemini-2.5-flash'),
    teacherName: getSetting('teacher_name', 'Guru'),
    publicBaseUrl: getSetting('public_base_url', '')
  });
});

app.put('/api/settings', (req, res) => {
  const { geminiApiKey, clearKey, geminiModel, teacherName, publicBaseUrl } = req.body || {};
  if (clearKey) {
    setSetting('gemini_api_key', '');
  } else if (typeof geminiApiKey === 'string' && geminiApiKey.trim()) {
    setSetting('gemini_api_key', geminiApiKey.trim());
  }
  if (typeof geminiModel === 'string' && geminiModel.trim()) {
    setSetting('gemini_model', geminiModel.trim());
  }
  if (typeof teacherName === 'string') {
    setSetting('teacher_name', teacherName.trim() || 'Guru');
  }
  if (typeof publicBaseUrl === 'string') {
    setSetting('public_base_url', publicBaseUrl.trim().replace(/\/+$/, ''));
  }
  const savedKey = getSetting('gemini_api_key', process.env.GEMINI_API_KEY || '');
  res.json({
    ok: true,
    hasGeminiKey: Boolean(savedKey && savedKey.trim()),
    maskedGeminiKey: maskKey(savedKey),
    geminiModel: getSetting('gemini_model', 'gemini-2.5-flash'),
    teacherName: getSetting('teacher_name', 'Guru'),
    publicBaseUrl: getSetting('public_base_url', '')
  });
});

app.post('/api/settings/test-gemini', async (req, res) => {
  try {
    const candidateKey =
      (req.body?.geminiApiKey && req.body.geminiApiKey.trim()) ||
      getSetting('gemini_api_key', process.env.GEMINI_API_KEY || '');
    const model = req.body?.geminiModel || getSetting('gemini_model', 'gemini-2.5-flash');
    const result = await testGeminiConnection(candidateKey, model);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Quizzes & Scan Studio Endpoints ---
app.get('/api/quizzes', (_req, res) => {
  const rows = db
    .prepare(`
      SELECT
        q.*,
        (SELECT COUNT(*) FROM questions WHERE quiz_id = q.id) AS question_count,
        (SELECT COUNT(*) FROM quiz_scans WHERE quiz_id = q.id) AS scan_count,
        (SELECT COUNT(*) FROM sessions WHERE quiz_id = q.id) AS session_count
      FROM quizzes q
      WHERE q.deleted_at IS NULL
      ORDER BY q.updated_at DESC
    `)
    .all();

  res.json(
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      subject: r.subject,
      grade: r.grade,
      description: r.description,
      questionCount: Number(r.question_count) || 0,
      scanCount: Number(r.scan_count) || 0,
      sessionCount: Number(r.session_count) || 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }))
  );
});

app.post('/api/quizzes', (req, res) => {
  const now = new Date().toISOString();
  const id = uid('quiz');
  const title = String(req.body?.title || 'Paket Soal Baru').trim() || 'Paket Soal Baru';
  const subject = String(req.body?.subject || 'Umum').trim() || 'Umum';
  const grade = String(req.body?.grade || 'Semua Kelas').trim() || 'Semua Kelas';
  const description = String(req.body?.description || '').trim();

  db.prepare(`
    INSERT INTO quizzes (id, title, subject, grade, description, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, title, subject, grade, description, now, now);

  const created = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(id);
  res.status(201).json(parseQuizWithDetails(created));
});

app.get('/api/quizzes/:id', (req, res) => {
  const row = db
    .prepare('SELECT * FROM quizzes WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
  res.json(parseQuizWithDetails(row));
});

app.put('/api/quizzes/:id', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM quizzes WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  const now = new Date().toISOString();
  const title = String(req.body?.title ?? existing.title).trim() || 'Paket Soal Tanpa Judul';
  const subject = String(req.body?.subject ?? existing.subject).trim() || 'Umum';
  const grade = String(req.body?.grade ?? existing.grade).trim() || 'Semua Kelas';
  const description = String(req.body?.description ?? existing.description).trim();
  const incomingQuestions = Array.isArray(req.body?.questions) ? req.body.questions : null;

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE quizzes
      SET title = ?, subject = ?, grade = ?, description = ?, updated_at = ?
      WHERE id = ?
    `).run(title, subject, grade, description, now, existing.id);

    if (incomingQuestions !== null) {
      db.prepare('DELETE FROM questions WHERE quiz_id = ?').run(existing.id);
      const insertQ = db.prepare(`
        INSERT INTO questions (
          id, quiz_id, sort_order, type, stem, image_url,
          options_json, correct_answer, explanation, points, time_limit, diagram_hint
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      incomingQuestions.forEach((q, idx) => {
        const qId = q.id && String(q.id).startsWith('q_') ? String(q.id) : uid('q');
        const type = ['mcq', 'tf', 'short', 'essay'].includes(q.type) ? q.type : 'mcq';
        const options = Array.isArray(q.options) ? q.options.map((o) => String(o ?? '')) : [];
        insertQ.run(
          qId,
          existing.id,
          idx,
          type,
          String(q.stem ?? ''),
          String(q.imageUrl ?? ''),
          JSON.stringify(options),
          String(q.correctAnswer ?? '0'),
          String(q.explanation ?? ''),
          Math.max(1, Number(q.points) || 10),
          Math.max(5, Number(q.timeLimit) || 45),
          String(q.diagramHint ?? '')
        );
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: `Gagal menyimpan perubahan soal: ${err.message}` });
  }

  const updated = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(existing.id);
  res.json(parseQuizWithDetails(updated));
});

app.delete('/api/quizzes/:id', (req, res) => {
  const now = new Date().toISOString();
  const info = db
    .prepare('UPDATE quizzes SET deleted_at = ? WHERE id = ?')
    .run(now, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
  res.json({ ok: true, id: req.params.id });
});

app.post('/api/quizzes/:id/restore', (req, res) => {
  db.prepare('UPDATE quizzes SET deleted_at = NULL WHERE id = ?').run(req.params.id);
  const row = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
  res.json(parseQuizWithDetails(row));
});

app.post('/api/quizzes/:id/duplicate', (req, res) => {
  const orig = db
    .prepare('SELECT * FROM quizzes WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!orig) return res.status(404).json({ error: 'Paket soal asal tidak ditemukan.' });

  const now = new Date().toISOString();
  const newQuizId = uid('quiz');
  db.prepare(`
    INSERT INTO quizzes (id, title, subject, grade, description, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    newQuizId,
    `${orig.title} (Salinan)`,
    orig.subject,
    orig.grade,
    orig.description,
    now,
    now
  );

  const origQuestions = db
    .prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY sort_order ASC')
    .all(orig.id);

  const insertQ = db.prepare(`
    INSERT INTO questions (
      id, quiz_id, sort_order, type, stem, image_url,
      options_json, correct_answer, explanation, points, time_limit, diagram_hint
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const q of origQuestions) {
    insertQ.run(
      uid('q'),
      newQuizId,
      q.sort_order,
      q.type,
      q.stem,
      q.image_url,
      q.options_json,
      q.correct_answer,
      q.explanation,
      q.points,
      q.time_limit,
      q.diagram_hint
    );
  }

  const created = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(newQuizId);
  res.status(201).json(parseQuizWithDetails(created));
});

// Upload scan pages for a quiz
app.post('/api/quizzes/:id/scans', upload.array('scans', 12), (req, res) => {
  const quiz = db
    .prepare('SELECT * FROM quizzes WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'Pilih minimal satu file gambar foto atau scan soal.' });
  }

  const now = new Date().toISOString();
  const insertScan = db.prepare(`
    INSERT INTO quiz_scans (id, quiz_id, filename, url, original_name, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const added = files.map((file) => {
    const id = uid('scan');
    const url = `/uploads/${file.filename}`;
    insertScan.run(id, quiz.id, file.filename, url, file.originalname || file.filename, now);
    return {
      id,
      url,
      filename: file.filename,
      originalName: file.originalname || file.filename,
      createdAt: now
    };
  });

  db.prepare('UPDATE quizzes SET updated_at = ? WHERE id = ?').run(now, quiz.id);
  res.status(201).json({ scans: added });
});

app.delete('/api/scans/:scanId', (req, res) => {
  const scan = db.prepare('SELECT * FROM quiz_scans WHERE id = ?').get(req.params.scanId);
  if (!scan) return res.status(404).json({ error: 'Halaman scan tidak ditemukan.' });
  db.prepare('DELETE FROM quiz_scans WHERE id = ?').run(scan.id);
  res.json({ ok: true });
});

// Upload standalone image or Smart Crop canvas blob for a question
app.post('/api/uploads/image', upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Tidak ada gambar yang dikirim.' });
  }
  res.status(201).json({
    url: `/uploads/${req.file.filename}`,
    filename: req.file.filename
  });
});

// Extract questions from a scan image via Gemini Vision AI
app.post('/api/scans/:scanId/extract-ai', async (req, res) => {
  try {
    const scan = db.prepare('SELECT * FROM quiz_scans WHERE id = ?').get(req.params.scanId);
    if (!scan) return res.status(404).json({ error: 'File gambar scan tidak ditemukan.' });

    const imagePath = path.join(UPLOADS_DIR, scan.filename);
    if (!fs.existsSync(imagePath)) {
      return res.status(404).json({ error: 'Berkas gambar pada server tidak ditemukan.' });
    }

    const ext = path.extname(scan.filename).toLowerCase();
    const mimeMap = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.gif': 'image/gif'
    };

    const apiKey = getSetting('gemini_api_key', process.env.GEMINI_API_KEY || '');
    const model = getSetting('gemini_model', 'gemini-2.5-flash');
    const extraInstruction = String(req.body?.extraInstruction || '').trim();

    const extracted = await extractQuestionsWithGemini({
      imagePath,
      mimeType: mimeMap[ext] || 'image/jpeg',
      apiKey,
      model,
      extraInstruction
    });

    const formatted = extracted.map((q) => ({
      id: uid('q'),
      type: q.type,
      stem: q.stem,
      imageUrl: '',
      options: q.options,
      correctAnswer: q.correct_answer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.time_limit,
      diagramHint: q.diagram_hint
    }));

    res.json({ questions: formatted });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Sessions & Live Teacher Host Endpoints ---
function buildSessionHostSummary(sessionRow) {
  const quiz = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(sessionRow.quiz_id);
  const questions = db
    .prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY sort_order ASC')
    .all(sessionRow.quiz_id)
    .map((q) => ({
      id: q.id,
      type: q.type,
      stem: q.stem,
      imageUrl: q.image_url,
      options: JSON.parse(q.options_json || '[]'),
      correctAnswer: q.correct_answer,
      explanation: q.explanation,
      points: q.points
    }));

  const participants = db
    .prepare(`
      SELECT * FROM participants
      WHERE session_id = ?
      ORDER BY score DESC, finished_at ASC, joined_at ASC
    `)
    .all(sessionRow.id);

  const responses = db
    .prepare(`
      SELECT r.*
      FROM responses r
      JOIN participants p ON p.id = r.participant_id
      WHERE p.session_id = ?
    `)
    .all(sessionRow.id);

  const respByParticipant = new Map();
  for (const r of responses) {
    if (!respByParticipant.has(r.participant_id)) {
      respByParticipant.set(r.participant_id, []);
    }
    respByParticipant.get(r.participant_id).push({
      id: r.id,
      questionId: r.question_id,
      answer: r.answer,
      isCorrect: Boolean(r.is_correct),
      pointsAwarded: r.points_awarded,
      needsManualGrade: Boolean(r.needs_manual_grade),
      answeredAt: r.answered_at
    });
  }

  return {
    id: sessionRow.id,
    code: sessionRow.code,
    quizId: sessionRow.quiz_id,
    title: quiz?.title || sessionRow.title_snapshot,
    subject: quiz?.subject || '',
    grade: quiz?.grade || '',
    mode: sessionRow.mode,
    status: sessionRow.status,
    shuffleQuestions: Boolean(sessionRow.shuffle_questions),
    shuffleOptions: Boolean(sessionRow.shuffle_options),
    showReview: Boolean(sessionRow.show_review),
    createdAt: sessionRow.created_at,
    startedAt: sessionRow.started_at,
    endedAt: sessionRow.ended_at,
    questions,
    participants: participants.map((p) => ({
      id: p.id,
      studentName: p.student_name,
      studentClass: p.student_class,
      score: p.score,
      maxScore: p.max_score,
      correctCount: p.correct_count,
      answeredCount: p.answered_count,
      status: p.status,
      joinedAt: p.joined_at,
      finishedAt: p.finished_at,
      responses: respByParticipant.get(p.id) || []
    }))
  };
}

app.get('/api/sessions', (_req, res) => {
  const rows = db
    .prepare(`
      SELECT
        s.*,
        (SELECT COUNT(*) FROM participants WHERE session_id = s.id) AS participant_count,
        (SELECT COUNT(*) FROM questions WHERE quiz_id = s.quiz_id) AS question_count
      FROM sessions s
      ORDER BY s.created_at DESC
      LIMIT 50
    `)
    .all();

  res.json(
    rows.map((s) => ({
      id: s.id,
      code: s.code,
      quizId: s.quiz_id,
      title: s.title_snapshot,
      mode: s.mode,
      status: s.status,
      participantCount: Number(s.participant_count) || 0,
      questionCount: Number(s.question_count) || 0,
      createdAt: s.created_at,
      startedAt: s.started_at,
      endedAt: s.ended_at
    }))
  );
});

app.post('/api/sessions', (req, res) => {
  const { quizId, mode = 'live', shuffleQuestions = false, shuffleOptions = false, showReview = true } =
    req.body || {};

  const quiz = db
    .prepare('SELECT * FROM quizzes WHERE id = ? AND deleted_at IS NULL')
    .get(quizId);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  const qCount = db
    .prepare('SELECT COUNT(*) AS cnt FROM questions WHERE quiz_id = ?')
    .get(quiz.id)?.cnt;
  if (!qCount || Number(qCount) === 0) {
    return res.status(400).json({
      error: 'Paket soal ini masih kosong. Tambahkan minimal 1 butir soal sebelum membagikan kode ke siswa.'
    });
  }

  const now = new Date().toISOString();
  const sessionId = uid('ses');
  const code = generateJoinCode();
  const cleanMode = mode === 'homework' ? 'homework' : 'live';
  const initialStatus = cleanMode === 'homework' ? 'active' : 'waiting';
  const startedAt = cleanMode === 'homework' ? now : null;

  db.prepare(`
    INSERT INTO sessions (
      id, code, quiz_id, title_snapshot, mode, status,
      shuffle_questions, shuffle_options, show_review, created_at, started_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId,
    code,
    quiz.id,
    quiz.title,
    cleanMode,
    initialStatus,
    shuffleQuestions ? 1 : 0,
    shuffleOptions ? 1 : 0,
    showReview ? 1 : 0,
    now,
    startedAt
  );

  const created = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  res.status(201).json(buildSessionHostSummary(created));
});

app.get('/api/sessions/by-code/:code', (req, res) => {
  const cleanCode = String(req.params.code || '').replace(/\s+/g, '');
  const row = db.prepare('SELECT * FROM sessions WHERE code = ?').get(cleanCode);
  if (!row) return res.status(404).json({ error: 'Sesi dengan kode tersebut tidak ditemukan.' });
  res.json(buildSessionHostSummary(row));
});

app.patch('/api/sessions/:code/status', (req, res) => {
  const cleanCode = String(req.params.code || '').replace(/\s+/g, '');
  const row = db.prepare('SELECT * FROM sessions WHERE code = ?').get(cleanCode);
  if (!row) return res.status(404).json({ error: 'Sesi tidak ditemukan.' });

  const action = req.body?.action;
  const now = new Date().toISOString();

  if (action === 'start') {
    db.prepare(`
      UPDATE sessions SET status = 'active', started_at = COALESCE(started_at, ?), ended_at = NULL WHERE id = ?
    `).run(now, row.id);
  } else if (action === 'end') {
    db.prepare(`
      UPDATE sessions SET status = 'ended', ended_at = ? WHERE id = ?
    `).run(now, row.id);
  } else if (action === 'reopen') {
    db.prepare(`
      UPDATE sessions SET status = 'active', ended_at = NULL WHERE id = ?
    `).run(row.id);
  } else {
    return res.status(400).json({ error: 'Aksi perubahan status sesi tidak dikenali.' });
  }

  const updated = db.prepare('SELECT * FROM sessions WHERE id = ?').get(row.id);
  broadcastToSession(cleanCode, 'session_status', { status: updated.status });
  res.json(buildSessionHostSummary(updated));
});

app.post('/api/responses/:responseId/grade', (req, res) => {
  const resp = db.prepare('SELECT * FROM responses WHERE id = ?').get(req.params.responseId);
  if (!resp) return res.status(404).json({ error: 'Data jawaban siswa tidak ditemukan.' });

  const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(resp.question_id);
  const maxPts = Number(question?.points) || 10;
  const awarded = Math.max(0, Math.min(maxPts, Number(req.body?.pointsAwarded) || 0));
  const isCorrect = awarded >= maxPts ? 1 : 0;

  db.prepare(`
    UPDATE responses
    SET points_awarded = ?, is_correct = ?, needs_manual_grade = 0
    WHERE id = ?
  `).run(awarded, isCorrect, resp.id);

  const participant = recalculateParticipantTotals(resp.participant_id);
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(participant.session_id);
  broadcastToSession(session.code, 'grade_updated', { participantId: participant.id });

  res.json(buildSessionHostSummary(session));
});

app.get('/api/sessions/:code/export.csv', (req, res) => {
  const cleanCode = String(req.params.code || '').replace(/\s+/g, '');
  const sessionRow = db.prepare('SELECT * FROM sessions WHERE code = ?').get(cleanCode);
  if (!sessionRow) return res.status(404).send('Sesi tidak ditemukan');

  const summary = buildSessionHostSummary(sessionRow);
  const escapeCsv = (val) => {
    const str = String(val ?? '').replace(/"/g, '""');
    return `"${str}"`;
  };

  const headers = [
    'Peringkat',
    'Nama Siswa',
    'Kelas / Absen',
    'Status',
    'Skor Perolehan',
    'Skor Maksimal',
    'Nilai Akhir (0-100)',
    'Jawaban Benar',
    'Soal Terjawab',
    ...summary.questions.map((_, i) => `Soal ${i + 1}`)
  ];

  const lines = [headers.map(escapeCsv).join(',')];

  summary.participants.forEach((p, idx) => {
    const pct = p.maxScore > 0 ? Math.round((p.score / p.maxScore) * 100) : 0;
    const respMap = new Map(p.responses.map((r) => [r.questionId, r]));
    const perQ = summary.questions.map((q) => {
      const r = respMap.get(q.id);
      if (!r || !r.answer) return '-';
      if (q.type === 'mcq') {
        const optIdx = Number.parseInt(r.answer, 10);
        const letter = ['A', 'B', 'C', 'D', 'E'][optIdx] || r.answer;
        return `${letter} (${r.pointsAwarded} poin)`;
      }
      return `${r.answer} (${r.pointsAwarded} poin)`;
    });

    lines.push(
      [
        idx + 1,
        p.studentName,
        p.studentClass || '-',
        p.status === 'finished' ? 'Selesai' : 'Mengerjakan',
        p.score,
        p.maxScore,
        pct,
        p.correctCount,
        `${p.answeredCount}/${summary.questions.length}`,
        ...perQ
      ]
        .map(escapeCsv)
        .join(',')
    );
  });

  const csvContent = '\uFEFF' + lines.join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="nilai-kuis-${cleanCode}.csv"`);
  res.send(csvContent);
});

// --- Student Join & Play Endpoints ---
function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function buildStudentSessionPayload(participantRow) {
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(participantRow.session_id);
  const quiz = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(session.quiz_id);
  const rawQuestions = db
    .prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY sort_order ASC')
    .all(session.quiz_id);

  const qMap = new Map(rawQuestions.map((q) => [q.id, q]));
  let orderedIds = [];
  try {
    orderedIds = JSON.parse(participantRow.question_order_json || '[]');
  } catch {
    orderedIds = [];
  }
  const validOrdered = orderedIds.filter((id) => qMap.has(id));
  for (const q of rawQuestions) {
    if (!validOrdered.includes(q.id)) validOrdered.push(q.id);
  }

  const responses = db
    .prepare('SELECT * FROM responses WHERE participant_id = ?')
    .all(participantRow.id);
  const answerMap = {};
  const reviewMap = {};
  for (const r of responses) {
    answerMap[r.question_id] = r.answer;
    reviewMap[r.question_id] = {
      isCorrect: Boolean(r.is_correct),
      pointsAwarded: r.points_awarded,
      needsManualGrade: Boolean(r.needs_manual_grade)
    };
  }

  const canRevealAnswers =
    (participantRow.status === 'finished' || session.status === 'ended') &&
    Boolean(session.show_review);

  const questions = validOrdered.map((id) => {
    const q = qMap.get(id);
    const base = {
      id: q.id,
      type: q.type,
      stem: q.stem,
      imageUrl: q.image_url,
      options: JSON.parse(q.options_json || '[]'),
      points: q.points,
      timeLimit: q.time_limit
    };
    if (canRevealAnswers) {
      return {
        ...base,
        correctAnswer: q.correct_answer,
        explanation: q.explanation,
        result: reviewMap[q.id] || { isCorrect: false, pointsAwarded: 0, needsManualGrade: false }
      };
    }
    return base;
  });

  return {
    token: participantRow.token,
    participant: {
      id: participantRow.id,
      studentName: participantRow.student_name,
      studentClass: participantRow.student_class,
      status: participantRow.status,
      score: participantRow.score,
      maxScore: participantRow.max_score,
      correctCount: participantRow.correct_count,
      answeredCount: participantRow.answered_count
    },
    session: {
      code: session.code,
      title: quiz?.title || session.title_snapshot,
      subject: quiz?.subject || '',
      mode: session.mode,
      status: session.status,
      showReview: Boolean(session.show_review)
    },
    questions,
    answers: answerMap
  };
}

app.post('/api/student/join', (req, res) => {
  const cleanCode = String(req.body?.code || '').replace(/\s+/g, '');
  const studentName = String(req.body?.studentName || '').trim();
  const studentClass = String(req.body?.studentClass || '').trim();
  const existingToken = String(req.body?.existingToken || '').trim();

  if (!cleanCode || cleanCode.length < 4) {
    return res.status(400).json({ error: 'Masukkan kode kuis 6 digit yang diberikan oleh Guru.' });
  }

  const session = db.prepare('SELECT * FROM sessions WHERE code = ?').get(cleanCode);
  if (!session) {
    return res.status(404).json({
      error: `Kode kuis ${cleanCode} tidak ditemukan. Periksa kembali angka kode di layar Guru.`
    });
  }

  if (existingToken) {
    const resumed = db
      .prepare('SELECT * FROM participants WHERE token = ? AND session_id = ?')
      .get(existingToken, session.id);
    if (resumed) {
      return res.json(buildStudentSessionPayload(resumed));
    }
  }

  if (session.status === 'ended') {
    return res.status(400).json({ error: 'Sesi kuis ini sudah ditutup oleh Guru.' });
  }

  if (!studentName) {
    return res.status(400).json({ error: 'Tuliskan nama lengkap Anda sebelum bergabung.' });
  }

  // Allow re-joining if exact same name + class exists in this session and had a lost tab
  const sameStudent = db
    .prepare(
      'SELECT * FROM participants WHERE session_id = ? AND LOWER(student_name) = LOWER(?) AND LOWER(student_class) = LOWER(?)'
    )
    .get(session.id, studentName, studentClass);

  if (sameStudent) {
    return res.json(buildStudentSessionPayload(sameStudent));
  }

  const questions = db
    .prepare('SELECT id, points FROM questions WHERE quiz_id = ? ORDER BY sort_order ASC')
    .all(session.quiz_id);
  const qIds = questions.map((q) => q.id);
  const orderedIds = session.shuffle_questions ? shuffleArray(qIds) : qIds;
  const maxScore = questions.reduce((sum, q) => sum + (Number(q.points) || 10), 0);

  const participantId = uid('stu');
  const token = uid('tok');
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO participants (
      id, session_id, token, student_name, student_class,
      score, max_score, correct_count, answered_count, status, question_order_json, joined_at
    ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0, 'joined', ?, ?)
  `).run(
    participantId,
    session.id,
    token,
    studentName,
    studentClass,
    maxScore,
    JSON.stringify(orderedIds),
    now
  );

  const participant = db.prepare('SELECT * FROM participants WHERE id = ?').get(participantId);
  broadcastToSession(session.code, 'participant_joined', {
    participantId,
    studentName,
    studentClass
  });

  res.status(201).json(buildStudentSessionPayload(participant));
});

app.get('/api/student/session/:token', (req, res) => {
  const participant = db
    .prepare('SELECT * FROM participants WHERE token = ?')
    .get(req.params.token);
  if (!participant) {
    return res.status(404).json({ error: 'Sesi pengerjaan siswa tidak ditemukan. Silakan masuk ulang menggunakan kode kuis.' });
  }
  res.json(buildStudentSessionPayload(participant));
});

app.post('/api/student/session/:token/answer', (req, res) => {
  const participant = db
    .prepare('SELECT * FROM participants WHERE token = ?')
    .get(req.params.token);
  if (!participant) return res.status(404).json({ error: 'Sesi siswa tidak ditemukan.' });

  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(participant.session_id);
  if (session.status !== 'active') {
    return res.status(400).json({
      error: session.status === 'waiting' ? 'Tunggu Guru memulai sesi kuis.' : 'Waktu pengerjaan sesi ini telah berakhir.'
    });
  }
  if (participant.status === 'finished') {
    return res.status(400).json({ error: 'Jawaban Anda sudah dikumpulkan sebelumnya.' });
  }

  const { questionId, answer } = req.body || {};
  const question = db
    .prepare('SELECT * FROM questions WHERE id = ? AND quiz_id = ?')
    .get(questionId, session.quiz_id);
  if (!question) return res.status(404).json({ error: 'Butir soal tidak ditemukan.' });

  const evalResult = evaluateAnswer(question, answer);
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO responses (
      id, participant_id, question_id, answer, is_correct, points_awarded, needs_manual_grade, answered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(participant_id, question_id) DO UPDATE SET
      answer = excluded.answer,
      is_correct = excluded.is_correct,
      points_awarded = excluded.points_awarded,
      needs_manual_grade = excluded.needs_manual_grade,
      answered_at = excluded.answered_at
  `).run(
    uid('ans'),
    participant.id,
    question.id,
    String(answer ?? ''),
    evalResult.isCorrect,
    evalResult.pointsAwarded,
    evalResult.needsManualGrade,
    now
  );

  if (participant.status === 'joined') {
    db.prepare("UPDATE participants SET status = 'working' WHERE id = ?").run(participant.id);
  }

  const updatedParticipant = recalculateParticipantTotals(participant.id);
  broadcastToSession(session.code, 'answer_progress', {
    participantId: updatedParticipant.id,
    answeredCount: updatedParticipant.answered_count,
    score: updatedParticipant.score
  });

  res.json({ ok: true, answeredCount: updatedParticipant.answered_count });
});

app.post('/api/student/session/:token/finish', (req, res) => {
  const participant = db
    .prepare('SELECT * FROM participants WHERE token = ?')
    .get(req.params.token);
  if (!participant) return res.status(404).json({ error: 'Sesi siswa tidak ditemukan.' });

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE participants
    SET status = 'finished', finished_at = COALESCE(finished_at, ?)
    WHERE id = ?
  `).run(now, participant.id);

  const updated = recalculateParticipantTotals(participant.id);
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(updated.session_id);

  broadcastToSession(session.code, 'participant_finished', {
    participantId: updated.id,
    studentName: updated.student_name,
    score: updated.score
  });

  res.json(buildStudentSessionPayload(updated));
});

// Serve built frontend SPA if present
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

server.listen(PORT, '0.0.0.0', () => {
  const lans = getLanUrls(PORT);
  console.log(`BagoesQuiz server aktif di http://localhost:${PORT}`);
  if (lans.length > 0) {
    console.log(`Akses Wi-Fi untuk Siswa: ${lans[0]}/join`);
  }
});
