import os from 'node:os';
import express from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import {
  IS_VERCEL,
  store,
  saveStore,
  ensureRemoteHydrated,
  flushRemoteStore,
  uid,
  getSetting,
  setSetting,
  saveMediaBuffer,
  getMediaById,
  generateJoinCode,
  evaluateAnswer,
  recalculateParticipantTotals
} from './db.js';
import {
  extractQuestionsWithGemini,
  generateQuestionsFromNotesWithGemini,
  testGeminiConnection
} from './gemini.js';
import {
  checkTeacherCredentials,
  createTeacherToken,
  getActiveUsername,
  requireTeacherAuth,
  updateTeacherCredentials
} from './auth.js';

export const app = express();
app.use(express.json({ limit: '10mb' }));

// --- Teacher Authentication Endpoints & Centralized Route Guard ---
app.post('/api/auth/login', async (req, res) => {
  await ensureRemoteHydrated();
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Masukkan username dan kata sandi Guru.' });
  }
  if (!checkTeacherCredentials(username, password)) {
    return res.status(401).json({ error: 'Username atau kata sandi Guru tidak sesuai.' });
  }
  const activeUser = getActiveUsername();
  const token = createTeacherToken(activeUser);
  return res.json({
    ok: true,
    token,
    username: activeUser,
    teacherName: getSetting('teacher_name', 'Guru')
  });
});

app.use('/api', async (req, res, next) => {
  if (req.path !== '/qr' && req.path !== '/system-info') {
    const forceFresh =
      req.method !== 'GET' ||
      req.path.startsWith('/sessions') ||
      req.path.startsWith('/student/');
    await ensureRemoteHydrated({ force: forceFresh });
  }
  if (
    req.path === '/auth/login' ||
    req.path === '/qr' ||
    req.path.startsWith('/media/') ||
    req.path.startsWith('/student/')
  ) {
    return next();
  }
  return requireTeacherAuth(req, res, next);
});

app.get('/api/auth/me', (req, res) => {
  res.json({
    ok: true,
    username: getActiveUsername(),
    teacherName: getSetting('teacher_name', 'Guru')
  });
});

app.put('/api/auth/password', async (req, res) => {
  const { currentPassword, newUsername, newPassword } = req.body || {};
  const activeUser = getActiveUsername();
  if (!checkTeacherCredentials(activeUser, currentPassword)) {
    return res.status(400).json({ error: 'Kata sandi saat ini salah.' });
  }
  try {
    updateTeacherCredentials(newUsername || activeUser, newPassword);
    await flushRemoteStore();
    const nextUser = getActiveUsername();
    const token = createTeacherToken(nextUser);
    return res.json({ ok: true, username: nextUser, token });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});

let notifier = () => {};
export function setSessionNotifier(fn) {
  notifier = fn;
}

function notifySession(code, eventType, payload = {}) {
  notifier(code, eventType, payload);
}

export function getLanUrls(port = 3000) {
  if (IS_VERCEL) return [];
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

function resolveRequestOrigin(req, fallbackPort = 3000) {
  const customPublic = getSetting('public_base_url', '');
  if (customPublic) return customPublic;

  const fwdHost = req.headers['x-forwarded-host'];
  const host = fwdHost || req.headers.host || '';
  const proto = req.headers['x-forwarded-proto'] || (IS_VERCEL ? 'https' : 'http');

  if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1')) {
    return `${proto}://${host.split(',')[0].trim()}`;
  }

  const lans = getLanUrls(fallbackPort);
  return lans[0] || `http://localhost:${fallbackPort}`;
}

function maskKey(key) {
  if (!key || key.length < 8) return '';
  return `${key.slice(0, 4)}••••••••${key.slice(-4)}`;
}

function resolveEffectiveGeminiKey(req) {
  const headerKey = String(req?.headers?.['x-gemini-key'] || '').trim();
  if (headerKey) return headerKey;
  return getSetting('gemini_api_key', process.env.GEMINI_API_KEY || '');
}

function buildQuizPayload(quiz) {
  if (!quiz) return null;
  const questions = store.questions
    .filter((q) => q.quizId === quiz.id)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((q) => ({
      id: q.id,
      type: q.type,
      stem: q.stem,
      imageUrl: q.imageUrl || '',
      options: Array.isArray(q.options) ? q.options : [],
      correctAnswer: q.correctAnswer ?? '0',
      explanation: q.explanation || '',
      points: q.points || 10,
      timeLimit: q.timeLimit || 45,
      diagramHint: q.diagramHint || ''
    }));

  const scans = store.quizScans
    .filter((s) => s.quizId === quiz.id)
    .map((s) => ({
      id: s.id,
      mediaId: s.mediaId,
      url: s.url,
      originalName: s.originalName,
      createdAt: s.createdAt
    }));

  return {
    id: quiz.id,
    title: quiz.title,
    subject: quiz.subject,
    grade: quiz.grade,
    description: quiz.description,
    createdAt: quiz.createdAt,
    updatedAt: quiz.updatedAt,
    questions,
    scans
  };
}

// --- Media Serving Endpoint (Serverless & Local Compatible) ---
app.get('/api/media/:id', (req, res) => {
  const item = getMediaById(req.params.id);
  if (!item) return res.status(404).send('Gambar tidak ditemukan');
  const buf = Buffer.from(item.base64, 'base64');
  res.setHeader('Content-Type', item.mimeType || 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.send(buf);
});

// --- System & Settings Endpoints ---
app.get('/api/system-info', (req, res) => {
  const port = Number(process.env.PORT) || 3000;
  const apiKey = resolveEffectiveGeminiKey(req);
  const lanUrls = getLanUrls(port);
  res.json({
    port,
    isVercel: IS_VERCEL,
    lanUrls,
    recommendedJoinBase: resolveRequestOrigin(req, port),
    hasGeminiKey: Boolean(apiKey && apiKey.trim()),
    maskedGeminiKey: maskKey(apiKey),
    geminiModel: getSetting('gemini_model', 'gemini-2.5-flash'),
    teacherName: getSetting('teacher_name', 'Guru')
  });
});

app.get('/api/qr', async (req, res) => {
  try {
    const text = String(req.query.text || '').trim() || `${resolveRequestOrigin(req)}/join`;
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

app.get('/api/settings', (req, res) => {
  const apiKey = resolveEffectiveGeminiKey(req);
  res.json({
    hasGeminiKey: Boolean(apiKey && apiKey.trim()),
    maskedGeminiKey: maskKey(apiKey),
    geminiModel: getSetting('gemini_model', 'gemini-2.5-flash'),
    teacherName: getSetting('teacher_name', 'Guru'),
    publicBaseUrl: getSetting('public_base_url', '')
  });
});

app.put('/api/settings', async (req, res) => {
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
  await flushRemoteStore();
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
      resolveEffectiveGeminiKey(req);
    const model = req.body?.geminiModel || getSetting('gemini_model', 'gemini-2.5-flash');
    const result = await testGeminiConnection(candidateKey, model);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Quizzes & Scan Studio Endpoints ---
app.get('/api/quizzes', (_req, res) => {
  const active = store.quizzes
    .filter((q) => !q.deletedAt)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  res.json(
    active.map((q) => ({
      id: q.id,
      title: q.title,
      subject: q.subject,
      grade: q.grade,
      description: q.description,
      questionCount: store.questions.filter((item) => item.quizId === q.id).length,
      scanCount: store.quizScans.filter((sc) => sc.quizId === q.id).length,
      sessionCount: store.sessions.filter((ses) => ses.quizId === q.id).length,
      createdAt: q.createdAt,
      updatedAt: q.updatedAt
    }))
  );
});

// Sync backup quizzes from teacher's browser if Vercel cold-started
app.post('/api/quizzes/sync', async (req, res) => {
  const backups = Array.isArray(req.body?.quizzes) ? req.body.quizzes : [];
  let restored = 0;

  for (const b of backups) {
    if (!b || !b.id) continue;
    const exists = store.quizzes.find((q) => q.id === b.id);
    if (!exists) {
      store.quizzes.push({
        id: b.id,
        title: String(b.title || 'Paket Soal'),
        subject: String(b.subject || 'Umum'),
        grade: String(b.grade || 'Semua Kelas'),
        description: String(b.description || ''),
        deletedAt: null,
        createdAt: b.createdAt || new Date().toISOString(),
        updatedAt: b.updatedAt || new Date().toISOString()
      });

      if (Array.isArray(b.questions)) {
        b.questions.forEach((q, idx) => {
          store.questions.push({
            id: q.id || uid('q'),
            quizId: b.id,
            sortOrder: idx,
            type: ['mcq', 'tf', 'short', 'essay'].includes(q.type) ? q.type : 'mcq',
            stem: String(q.stem ?? ''),
            imageUrl: String(q.imageUrl ?? ''),
            options: Array.isArray(q.options) ? q.options : [],
            correctAnswer: String(q.correctAnswer ?? '0'),
            explanation: String(q.explanation ?? ''),
            points: Number(q.points) || 10,
            timeLimit: Number(q.timeLimit) || 45,
            diagramHint: String(q.diagramHint ?? '')
          });
        });
      }
      restored++;
    }
  }

  if (restored > 0) {
    saveStore();
    await flushRemoteStore();
  }
  res.json({ ok: true, restored });
});

app.post('/api/quizzes', async (req, res) => {
  const now = new Date().toISOString();
  const quiz = {
    id: uid('quiz'),
    title: String(req.body?.title || 'Paket Soal Baru').trim() || 'Paket Soal Baru',
    subject: String(req.body?.subject || 'Umum').trim() || 'Umum',
    grade: String(req.body?.grade || 'Semua Kelas').trim() || 'Semua Kelas',
    description: String(req.body?.description || '').trim(),
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
  store.quizzes.push(quiz);
  saveStore();
  await flushRemoteStore();
  res.status(201).json(buildQuizPayload(quiz));
});

app.get('/api/quizzes/:id', (req, res) => {
  const quiz = store.quizzes.find((q) => q.id === req.params.id && !q.deletedAt);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
  res.json(buildQuizPayload(quiz));
});

app.put('/api/quizzes/:id', async (req, res) => {
  const quiz = store.quizzes.find((q) => q.id === req.params.id && !q.deletedAt);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  quiz.title = String(req.body?.title ?? quiz.title).trim() || 'Paket Soal Tanpa Judul';
  quiz.subject = String(req.body?.subject ?? quiz.subject).trim() || 'Umum';
  quiz.grade = String(req.body?.grade ?? quiz.grade).trim() || 'Semua Kelas';
  quiz.description = String(req.body?.description ?? quiz.description).trim();
  quiz.updatedAt = new Date().toISOString();

  if (Array.isArray(req.body?.questions)) {
    store.questions = store.questions.filter((q) => q.quizId !== quiz.id);
    req.body.questions.forEach((q, idx) => {
      const qId = q.id && String(q.id).startsWith('q_') ? String(q.id) : uid('q');
      const type = ['mcq', 'tf', 'short', 'essay'].includes(q.type) ? q.type : 'mcq';
      store.questions.push({
        id: qId,
        quizId: quiz.id,
        sortOrder: idx,
        type,
        stem: String(q.stem ?? ''),
        imageUrl: String(q.imageUrl ?? ''),
        options: Array.isArray(q.options) ? q.options.map((o) => String(o ?? '')) : [],
        correctAnswer: String(q.correctAnswer ?? '0'),
        explanation: String(q.explanation ?? ''),
        points: Math.max(1, Number(q.points) || 10),
        timeLimit: Math.max(5, Number(q.timeLimit) || 45),
        diagramHint: String(q.diagramHint ?? '')
      });
    });
  }

  saveStore();
  await flushRemoteStore();
  res.json(buildQuizPayload(quiz));
});

app.delete('/api/quizzes/:id', async (req, res) => {
  const quiz = store.quizzes.find((q) => q.id === req.params.id);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
  quiz.deletedAt = new Date().toISOString();
  saveStore();
  await flushRemoteStore();
  res.json({ ok: true, id: quiz.id });
});

app.post('/api/quizzes/:id/restore', async (req, res) => {
  const quiz = store.quizzes.find((q) => q.id === req.params.id);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
  quiz.deletedAt = null;
  saveStore();
  await flushRemoteStore();
  res.json(buildQuizPayload(quiz));
});

app.post('/api/quizzes/:id/duplicate', async (req, res) => {
  const orig = store.quizzes.find((q) => q.id === req.params.id && !q.deletedAt);
  if (!orig) return res.status(404).json({ error: 'Paket soal asal tidak ditemukan.' });

  const now = new Date().toISOString();
  const copy = {
    id: uid('quiz'),
    title: `${orig.title} (Salinan)`,
    subject: orig.subject,
    grade: orig.grade,
    description: orig.description,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
  store.quizzes.push(copy);

  const origQuestions = store.questions
    .filter((q) => q.quizId === orig.id)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  for (const q of origQuestions) {
    store.questions.push({
      ...structuredClone(q),
      id: uid('q'),
      quizId: copy.id
    });
  }

  saveStore();
  await flushRemoteStore();
  res.status(201).json(buildQuizPayload(copy));
});

// Upload scan pages for a quiz (stored in media store for serverless compatibility)
app.post('/api/quizzes/:id/scans', upload.array('scans', 12), async (req, res) => {
  const quiz = store.quizzes.find((q) => q.id === req.params.id && !q.deletedAt);
  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'Pilih minimal satu file gambar foto atau scan soal.' });
  }

  const now = new Date().toISOString();
  const added = files.map((file) => {
    const media = saveMediaBuffer(
      file.buffer,
      file.mimetype || 'image/jpeg',
      file.originalname || 'scan.jpg'
    );
    const scanEntry = {
      id: uid('scan'),
      quizId: quiz.id,
      mediaId: media.id,
      url: media.url,
      originalName: file.originalname || 'scan.jpg',
      createdAt: now
    };
    store.quizScans.push(scanEntry);
    return scanEntry;
  });

  quiz.updatedAt = now;
  saveStore();
  await flushRemoteStore();
  res.status(201).json({ scans: added });
});

app.delete('/api/scans/:scanId', async (req, res) => {
  const idx = store.quizScans.findIndex((s) => s.id === req.params.scanId);
  if (idx === -1) return res.status(404).json({ error: 'Halaman scan tidak ditemukan.' });
  const [removed] = store.quizScans.splice(idx, 1);
  if (removed?.mediaId && store.media[removed.mediaId]) {
    delete store.media[removed.mediaId];
  }
  saveStore();
  await flushRemoteStore();
  res.json({ ok: true });
});

// Upload standalone image or Smart Crop canvas blob (also returns inline dataUrl option or /api/media/:id)
app.post('/api/uploads/image', upload.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Tidak ada gambar yang dikirim.' });
  }
  const mime = req.file.mimetype || 'image/png';
  // If under 220 KB (typical Smart Crop diagram), return a self-contained data URL so it survives cold starts anywhere!
  if (req.file.buffer.length <= 220 * 1024) {
    const dataUrl = `data:${mime};base64,${req.file.buffer.toString('base64')}`;
    return res.status(201).json({ url: dataUrl, filename: req.file.originalname || 'crop.png' });
  }
  const saved = saveMediaBuffer(req.file.buffer, mime, req.file.originalname || 'image.png');
  await flushRemoteStore();
  res.status(201).json({ url: saved.url, filename: saved.originalName });
});

// Extract questions from a scan image via Gemini Vision AI
app.post('/api/scans/:scanId/extract-ai', async (req, res) => {
  try {
    const scan = store.quizScans.find((s) => s.id === req.params.scanId);
    if (!scan) return res.status(404).json({ error: 'File gambar scan tidak ditemukan.' });

    const media = getMediaById(scan.mediaId);
    if (!media) {
      return res
        .status(404)
        .json({ error: 'Data gambar pada server sudah kedaluwarsa. Unggah ulang foto halaman ini.' });
    }

    const apiKey = resolveEffectiveGeminiKey(req);
    const model = getSetting('gemini_model', 'gemini-2.5-flash');
    const extraInstruction = String(req.body?.extraInstruction || '').trim();

    const extracted = await extractQuestionsWithGemini({
      base64Data: media.base64,
      mimeType: media.mimeType || 'image/jpeg',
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
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.timeLimit,
      diagramHint: q.diagramHint
    }));

    res.json({ questions: formatted });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Generate brand-new quiz questions from 1 or multiple notebook/material photos
app.post('/api/quizzes/:id/generate-from-notes', async (req, res) => {
  try {
    const quiz = store.quizzes.find((q) => q.id === req.params.id && !q.deletedAt);
    if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

    const {
      scanIds,
      questionCount = 10,
      gradeLevel = 'SD Kelas 2',
      questionMix = 'auto_mix',
      optionCount = 4,
      extraInstruction = ''
    } = req.body || {};

    const quizScans = store.quizScans.filter((s) => s.quizId === quiz.id);
    const targetScans =
      Array.isArray(scanIds) && scanIds.length > 0
        ? quizScans.filter((s) => scanIds.includes(s.id))
        : quizScans;

    if (targetScans.length === 0) {
      return res.status(400).json({
        error: 'Unggah minimal satu foto buku catatan atau materi terlebih dahulu.'
      });
    }

    const images = [];
    for (const sc of targetScans) {
      const media = getMediaById(sc.mediaId);
      if (media) {
        images.push({
          base64Data: media.base64,
          mimeType: media.mimeType || 'image/jpeg'
        });
      }
    }

    if (images.length === 0) {
      return res.status(404).json({
        error: 'Data foto pada server tidak ditemukan. Silakan unggah ulang foto catatan Anda.'
      });
    }

    const apiKey = resolveEffectiveGeminiKey(req);
    const model = getSetting('gemini_model', 'gemini-2.5-flash');

    const result = await generateQuestionsFromNotesWithGemini({
      images,
      apiKey,
      model,
      questionCount,
      gradeLevel,
      questionMix,
      optionCount,
      extraInstruction
    });

    const formatted = (result.questions || []).map((q) => ({
      id: uid('q'),
      type: q.type,
      stem: q.stem,
      imageUrl: '',
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points,
      timeLimit: q.timeLimit,
      diagramHint: ''
    }));

    res.json({
      detectedTopic: result.detectedTopic || '',
      questions: formatted
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Sessions & Live Teacher Host Endpoints ---
function buildSessionHostSummary(session) {
  const quiz = store.quizzes.find((q) => q.id === session.quizId);
  const questions = store.questions
    .filter((q) => q.quizId === session.quizId)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((q) => ({
      id: q.id,
      type: q.type,
      stem: q.stem,
      imageUrl: q.imageUrl,
      options: q.options || [],
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      points: q.points
    }));

  const participants = store.participants
    .filter((p) => p.sessionId === session.id)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(a.joinedAt).localeCompare(String(b.joinedAt));
    });

  return {
    id: session.id,
    code: session.code,
    quizId: session.quizId,
    title: quiz?.title || session.titleSnapshot,
    subject: quiz?.subject || '',
    grade: quiz?.grade || '',
    mode: session.mode,
    status: session.status,
    shuffleQuestions: Boolean(session.shuffleQuestions),
    shuffleOptions: Boolean(session.shuffleOptions),
    showReview: Boolean(session.showReview),
    createdAt: session.createdAt,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    questions,
    participants: participants.map((p) => ({
      id: p.id,
      studentName: p.studentName,
      studentClass: p.studentClass,
      score: p.score,
      maxScore: p.maxScore,
      correctCount: p.correctCount,
      answeredCount: p.answeredCount,
      status: p.status,
      joinedAt: p.joinedAt,
      finishedAt: p.finishedAt,
      responses: store.responses
        .filter((r) => r.participantId === p.id)
        .map((r) => ({
          id: r.id,
          questionId: r.questionId,
          answer: r.answer,
          isCorrect: Boolean(r.isCorrect),
          pointsAwarded: r.pointsAwarded,
          needsManualGrade: Boolean(r.needsManualGrade),
          checked: Boolean(r.checked),
          answeredAt: r.answeredAt
        }))
    }))
  };
}

app.get('/api/sessions', (_req, res) => {
  const sorted = [...store.sessions]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 50);

  res.json(
    sorted.map((s) => ({
      id: s.id,
      code: s.code,
      quizId: s.quizId,
      title: s.titleSnapshot,
      mode: s.mode,
      status: s.status,
      participantCount: store.participants.filter((p) => p.sessionId === s.id).length,
      questionCount: store.questions.filter((q) => q.quizId === s.quizId).length,
      createdAt: s.createdAt,
      startedAt: s.startedAt,
      endedAt: s.endedAt
    }))
  );
});

app.post('/api/sessions', async (req, res) => {
  const {
    quizId,
    quizSnapshot,
    mode = 'live',
    shuffleQuestions = false,
    shuffleOptions = false,
    showReview = true
  } = req.body || {};

  let quiz = store.quizzes.find((q) => q.id === quizId && !q.deletedAt);

  // Self-heal if Vercel cold-started right before teacher clicked Mulai Kuis
  if (!quiz && quizSnapshot && quizSnapshot.id) {
    quiz = {
      id: quizSnapshot.id,
      title: quizSnapshot.title || 'Paket Soal',
      subject: quizSnapshot.subject || 'Umum',
      grade: quizSnapshot.grade || 'Semua Kelas',
      description: quizSnapshot.description || '',
      deletedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    store.quizzes.push(quiz);
    if (Array.isArray(quizSnapshot.questions)) {
      quizSnapshot.questions.forEach((q, idx) => {
        store.questions.push({
          id: q.id || uid('q'),
          quizId: quiz.id,
          sortOrder: idx,
          type: q.type || 'mcq',
          stem: q.stem || '',
          imageUrl: q.imageUrl || '',
          options: q.options || [],
          correctAnswer: q.correctAnswer ?? '0',
          explanation: q.explanation || '',
          points: Number(q.points) || 10,
          timeLimit: Number(q.timeLimit) || 45,
          diagramHint: ''
        });
      });
    }
  }

  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  const qCount = store.questions.filter((q) => q.quizId === quiz.id).length;
  if (qCount === 0) {
    return res.status(400).json({
      error: 'Paket soal ini masih kosong. Tambahkan minimal 1 butir soal sebelum membagikan kode ke siswa.'
    });
  }

  const now = new Date().toISOString();
  const cleanMode = mode === 'homework' ? 'homework' : 'live';
  const session = {
    id: uid('ses'),
    code: generateJoinCode(),
    quizId: quiz.id,
    titleSnapshot: quiz.title,
    mode: cleanMode,
    status: cleanMode === 'homework' ? 'active' : 'waiting',
    shuffleQuestions: Boolean(shuffleQuestions),
    shuffleOptions: Boolean(shuffleOptions),
    showReview: Boolean(showReview),
    createdAt: now,
    startedAt: cleanMode === 'homework' ? now : null,
    endedAt: null,
    statusUpdatedAt: Date.now()
  };

  store.sessions.push(session);
  saveStore();
  await flushRemoteStore();
  res.status(201).json(buildSessionHostSummary(session));
});

app.post('/api/sessions/recover', async (req, res) => {
  const { session: savedSes, quizSnapshot } = req.body || {};
  const cleanCode = String(savedSes?.code || '').replace(/\s+/g, '');
  if (!cleanCode) return res.status(400).json({ error: 'Kode sesi tidak valid.' });

  let existing = store.sessions.find((s) => s.code === cleanCode);
  if (existing) {
    return res.json(buildSessionHostSummary(existing));
  }

  let quiz = store.quizzes.find((q) => q.id === savedSes?.quizId && !q.deletedAt);
  if (!quiz && quizSnapshot && quizSnapshot.id) {
    quiz = {
      id: quizSnapshot.id,
      title: quizSnapshot.title || savedSes?.title || 'Paket Soal',
      subject: quizSnapshot.subject || 'Umum',
      grade: quizSnapshot.grade || 'Semua Kelas',
      description: quizSnapshot.description || '',
      deletedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    store.quizzes.push(quiz);
    if (Array.isArray(quizSnapshot.questions)) {
      quizSnapshot.questions.forEach((q, idx) => {
        store.questions.push({
          id: q.id || uid('q'),
          quizId: quiz.id,
          sortOrder: idx,
          type: q.type || 'mcq',
          stem: q.stem || '',
          imageUrl: q.imageUrl || '',
          options: q.options || [],
          correctAnswer: q.correctAnswer ?? '0',
          explanation: q.explanation || '',
          points: Number(q.points) || 10,
          timeLimit: Number(q.timeLimit) || 45,
          diagramHint: ''
        });
      });
    }
  }

  if (!quiz) return res.status(404).json({ error: 'Paket soal tidak ditemukan.' });

  const now = new Date().toISOString();
  const cleanMode = savedSes?.mode === 'homework' ? 'homework' : 'live';
  const session = {
    id: savedSes?.id || uid('ses'),
    code: cleanCode,
    quizId: quiz.id,
    titleSnapshot: quiz.title,
    mode: cleanMode,
    status: ['waiting', 'active', 'ended'].includes(savedSes?.status)
      ? savedSes.status
      : cleanMode === 'homework'
      ? 'active'
      : 'waiting',
    shuffleQuestions: Boolean(savedSes?.shuffleQuestions),
    shuffleOptions: Boolean(savedSes?.shuffleOptions),
    showReview: savedSes?.showReview !== false,
    createdAt: savedSes?.createdAt || now,
    startedAt: savedSes?.startedAt || (cleanMode === 'homework' ? now : null),
    endedAt: savedSes?.endedAt || null,
    statusUpdatedAt: Number(savedSes?.statusUpdatedAt) || Date.now()
  };

  store.sessions.push(session);
  saveStore();
  await flushRemoteStore();
  res.json(buildSessionHostSummary(session));
});

app.get('/api/sessions/by-code/:code', async (req, res) => {
  const cleanCode = String(req.params.code || '').replace(/\s+/g, '');
  let session = store.sessions.find((s) => s.code === cleanCode);
  if (!session) {
    await ensureRemoteHydrated({ force: true });
    session = store.sessions.find((s) => s.code === cleanCode);
  }
  if (!session) return res.status(404).json({ error: 'Sesi dengan kode tersebut tidak ditemukan.' });
  res.json(buildSessionHostSummary(session));
});

app.patch('/api/sessions/:code/status', async (req, res) => {
  const cleanCode = String(req.params.code || '').replace(/\s+/g, '');
  let session = store.sessions.find((s) => s.code === cleanCode);
  if (!session) {
    await ensureRemoteHydrated({ force: true });
    session = store.sessions.find((s) => s.code === cleanCode);
  }
  if (!session) return res.status(404).json({ error: 'Sesi tidak ditemukan.' });

  const action = req.body?.action;
  const now = new Date().toISOString();

  if (action === 'start') {
    session.status = 'active';
    session.startedAt = session.startedAt || now;
    session.endedAt = null;
    session.statusUpdatedAt = Date.now();
  } else if (action === 'end') {
    session.status = 'ended';
    session.endedAt = now;
    session.statusUpdatedAt = Date.now();
  } else if (action === 'reopen') {
    session.status = 'active';
    session.endedAt = null;
    session.statusUpdatedAt = Date.now();
  } else {
    return res.status(400).json({ error: 'Aksi perubahan status sesi tidak dikenali.' });
  }

  saveStore();
  await flushRemoteStore();
  notifySession(cleanCode, 'session_status', { status: session.status });
  res.json(buildSessionHostSummary(session));
});

app.post('/api/responses/:responseId/grade', async (req, res) => {
  const resp = store.responses.find((r) => r.id === req.params.responseId);
  if (!resp) return res.status(404).json({ error: 'Data jawaban siswa tidak ditemukan.' });

  const question = store.questions.find((q) => q.id === resp.questionId);
  const maxPts = Number(question?.points) || 10;
  const awarded = Math.max(0, Math.min(maxPts, Number(req.body?.pointsAwarded) || 0));

  resp.pointsAwarded = awarded;
  resp.isCorrect = awarded >= maxPts;
  resp.needsManualGrade = false;
  resp.checked = true;

  const participant = recalculateParticipantTotals(resp.participantId);
  await flushRemoteStore();
  const session = store.sessions.find((s) => s.id === participant.sessionId);
  notifySession(session.code, 'grade_updated', { participantId: participant.id });

  res.json(buildSessionHostSummary(session));
});

app.get('/api/sessions/:code/export.csv', (req, res) => {
  const cleanCode = String(req.params.code || '').replace(/\s+/g, '');
  const session = store.sessions.find((s) => s.code === cleanCode);
  if (!session) return res.status(404).send('Sesi tidak ditemukan');

  const summary = buildSessionHostSummary(session);
  const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;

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

function buildStudentSessionPayload(participant) {
  const session = store.sessions.find((s) => s.id === participant.sessionId);
  const quiz = store.quizzes.find((q) => q.id === session.quizId);
  const rawQuestions = store.questions
    .filter((q) => q.quizId === session.quizId)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  const qMap = new Map(rawQuestions.map((q) => [q.id, q]));
  const orderedIds = (participant.questionOrder || []).filter((id) => qMap.has(id));
  for (const q of rawQuestions) {
    if (!orderedIds.includes(q.id)) orderedIds.push(q.id);
  }

  const pResponses = store.responses.filter((r) => r.participantId === participant.id);
  const answerMap = {};
  const reviewMap = {};
  for (const r of pResponses) {
    answerMap[r.questionId] = r.answer;
    reviewMap[r.questionId] = {
      isCorrect: Boolean(r.isCorrect),
      pointsAwarded: r.pointsAwarded,
      needsManualGrade: Boolean(r.needsManualGrade),
      checked: Boolean(r.checked)
    };
  }

  const canRevealAll =
    (participant.status === 'finished' || session.status === 'ended') &&
    Boolean(session.showReview);

  const questions = orderedIds.map((id) => {
    const q = qMap.get(id);
    const hasAnswered = Boolean(answerMap[id] && String(answerMap[id]).trim() !== '');
    const revealInstantNow =
      Boolean(session.showReview) &&
      hasAnswered &&
      (q.type !== 'essay' || Boolean(reviewMap[id]?.checked));

    const base = {
      id: q.id,
      type: q.type,
      stem: q.stem,
      imageUrl: q.imageUrl,
      options: q.options || [],
      points: q.points,
      timeLimit: q.timeLimit
    };
    if (canRevealAll || revealInstantNow) {
      return {
        ...base,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation,
        result: reviewMap[q.id] || { isCorrect: false, pointsAwarded: 0, needsManualGrade: false }
      };
    }
    return base;
  });

  return {
    token: participant.token,
    participant: {
      id: participant.id,
      studentName: participant.studentName,
      studentClass: participant.studentClass,
      status: participant.status,
      score: participant.score,
      maxScore: participant.maxScore,
      correctCount: participant.correctCount,
      answeredCount: participant.answeredCount
    },
    session: {
      code: session.code,
      quizId: session.quizId,
      title: quiz?.title || session.titleSnapshot,
      subject: quiz?.subject || '',
      mode: session.mode,
      status: session.status,
      showReview: Boolean(session.showReview)
    },
    questions,
    answers: answerMap
  };
}

function recoverParticipantAndSession(token, fallback) {
  let participant = store.participants.find((p) => p.token === token);
  if (participant) return participant;
  if (!fallback || !fallback.session?.code || !fallback.participant?.studentName) {
    return null;
  }

  const fbSession = fallback.session;
  const fbParticipant = fallback.participant;
  const cleanCode = String(fbSession.code).replace(/\s+/g, '');

  // Ensure quiz questions exist on this instance if fallback carries them (e.g. custom quiz before redeploy)
  let quizId = fbSession.quizId || '';
  if (quizId && !store.quizzes.some((q) => q.id === quizId) && Array.isArray(fallback.questions)) {
    const now = new Date().toISOString();
    store.quizzes.push({
      id: quizId,
      title: fbSession.title || 'Paket Soal',
      subject: fbSession.subject || 'Umum',
      grade: 'Semua Kelas',
      description: '',
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    });
    fallback.questions.forEach((q, idx) => {
      if (!store.questions.some((ex) => ex.id === q.id && ex.quizId === quizId)) {
        store.questions.push({
          id: q.id || uid('q'),
          quizId,
          sortOrder: idx,
          type: q.type || 'mcq',
          stem: q.stem || '',
          imageUrl: q.imageUrl || '',
          options: q.options || [],
          correctAnswer: q.correctAnswer ?? '0',
          explanation: q.explanation || '',
          points: Number(q.points) || 10,
          timeLimit: Number(q.timeLimit) || 45,
          diagramHint: ''
        });
      }
    });
  }

  // Fallback match by title if quizId was absent from older client session
  if (!quizId && fbSession.title) {
    const byTitle = store.quizzes.find(
      (q) => !q.deletedAt && q.title.toLowerCase() === String(fbSession.title).toLowerCase()
    );
    if (byTitle) quizId = byTitle.id;
  }

  if (!quizId) return null;

  let session = store.sessions.find((s) => s.code === cleanCode);
  if (!session) {
    const now = new Date().toISOString();
    const restoredStatus = ['waiting', 'active', 'ended'].includes(fbSession.status)
      ? fbSession.status
      : 'active';
    session = {
      id: uid('ses'),
      code: cleanCode,
      quizId,
      titleSnapshot: fbSession.title || 'Kuis Kelas',
      mode: fbSession.mode || 'homework',
      status: restoredStatus,
      shuffleQuestions: false,
      shuffleOptions: false,
      showReview: fbSession.showReview !== false,
      createdAt: now,
      startedAt: restoredStatus === 'waiting' ? null : now,
      endedAt: restoredStatus === 'ended' ? now : null,
      statusUpdatedAt: Date.now()
    };
    store.sessions.push(session);
  }

  const quizQuestions = store.questions
    .filter((q) => q.quizId === session.quizId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const qIds = Array.isArray(fallback.questionOrder) && fallback.questionOrder.length > 0
    ? fallback.questionOrder
    : quizQuestions.map((q) => q.id);

  participant = {
    id: fbParticipant.id || uid('stu'),
    sessionId: session.id,
    token,
    studentName: fbParticipant.studentName,
    studentClass: fbParticipant.studentClass || '',
    score: 0,
    maxScore: quizQuestions.reduce((sum, q) => sum + (Number(q.points) || 10), 0),
    correctCount: 0,
    answeredCount: 0,
    status: 'working',
    questionOrder: qIds,
    joinedAt: new Date().toISOString(),
    finishedAt: null
  };
  store.participants.push(participant);

  if (fallback.answers && typeof fallback.answers === 'object') {
    const now = new Date().toISOString();
    for (const [qId, ansVal] of Object.entries(fallback.answers)) {
      const q = quizQuestions.find((item) => item.id === qId);
      if (!q) continue;
      const evalRes = evaluateAnswer(q, ansVal);
      store.responses.push({
        id: uid('ans'),
        participantId: participant.id,
        questionId: q.id,
        answer: String(ansVal ?? ''),
        isCorrect: evalRes.isCorrect,
        pointsAwarded: evalRes.pointsAwarded,
        needsManualGrade: evalRes.needsManualGrade,
        answeredAt: now
      });
    }
  }

  recalculateParticipantTotals(participant.id);
  return participant;
}

app.post('/api/student/join', async (req, res) => {
  const cleanCode = String(req.body?.code || '').replace(/\s+/g, '');
  const studentName = String(req.body?.studentName || '').trim();
  const studentClass = String(req.body?.studentClass || '').trim();
  const existingToken = String(req.body?.existingToken || '').trim();

  if (!cleanCode || cleanCode.length < 4) {
    return res.status(400).json({ error: 'Masukkan kode kuis 6 digit yang diberikan oleh Guru.' });
  }

  let session = store.sessions.find((s) => s.code === cleanCode);
  if (!session) {
    await ensureRemoteHydrated({ force: true });
    session = store.sessions.find((s) => s.code === cleanCode);
  }
  if (!session) {
    return res.status(404).json({
      error: `Kode kuis ${cleanCode} tidak ditemukan. Periksa kembali angka kode di layar Guru.`
    });
  }

  if (existingToken) {
    const resumed = store.participants.find(
      (p) => p.token === existingToken && p.sessionId === session.id
    );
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

  const sameStudent = store.participants.find(
    (p) =>
      p.sessionId === session.id &&
      p.studentName.toLowerCase() === studentName.toLowerCase() &&
      p.studentClass.toLowerCase() === studentClass.toLowerCase()
  );
  if (sameStudent) {
    return res.json(buildStudentSessionPayload(sameStudent));
  }

  const questions = store.questions
    .filter((q) => q.quizId === session.quizId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const qIds = questions.map((q) => q.id);
  const orderedIds = session.shuffleQuestions ? shuffleArray(qIds) : qIds;
  const maxScore = questions.reduce((sum, q) => sum + (Number(q.points) || 10), 0);

  const participant = {
    id: uid('stu'),
    sessionId: session.id,
    token: uid('tok'),
    studentName,
    studentClass,
    score: 0,
    maxScore,
    correctCount: 0,
    answeredCount: 0,
    status: 'joined',
    questionOrder: orderedIds,
    joinedAt: new Date().toISOString(),
    finishedAt: null
  };

  store.participants.push(participant);
  saveStore();
  await flushRemoteStore();

  notifySession(session.code, 'participant_joined', {
    participantId: participant.id,
    studentName,
    studentClass
  });

  res.status(201).json(buildStudentSessionPayload(participant));
});

app.get('/api/student/session/:token', async (req, res) => {
  let participant = store.participants.find((p) => p.token === req.params.token);
  if (!participant) {
    await ensureRemoteHydrated({ force: true });
    participant = store.participants.find((p) => p.token === req.params.token);
  }
  if (!participant) {
    return res.status(404).json({
      error: 'Sesi pengerjaan siswa tidak ditemukan. Silakan masuk ulang menggunakan kode kuis.'
    });
  }
  res.json(buildStudentSessionPayload(participant));
});

app.post('/api/student/session/:token/recover', async (req, res) => {
  const { fallback } = req.body || {};
  const participant = recoverParticipantAndSession(req.params.token, fallback);
  if (!participant) {
    return res.status(404).json({
      error: 'Sesi pengerjaan siswa tidak ditemukan. Silakan masuk ulang menggunakan kode kuis.'
    });
  }
  await flushRemoteStore();
  res.json(buildStudentSessionPayload(participant));
});

app.post('/api/student/session/:token/answer', async (req, res) => {
  const { questionId, answer, checkNow: rawCheckNow, fallback } = req.body || {};
  const participant = recoverParticipantAndSession(req.params.token, fallback);
  if (!participant) return res.status(404).json({ error: 'Sesi siswa tidak ditemukan.' });

  const session = store.sessions.find((s) => s.id === participant.sessionId);
  if (session.status !== 'active') {
    return res.status(400).json({
      error:
        session.status === 'waiting'
          ? 'Tunggu Guru memulai sesi kuis.'
          : 'Waktu pengerjaan sesi ini telah berakhir.'
    });
  }
  if (participant.status === 'finished') {
    return res.status(400).json({ error: 'Jawaban Anda sudah dikumpulkan sebelumnya.' });
  }

  const question = store.questions.find(
    (q) => q.id === questionId && q.quizId === session.quizId
  );
  if (!question) return res.status(404).json({ error: 'Butir soal tidak ditemukan.' });

  const checkNow =
    rawCheckNow !== undefined ? Boolean(rawCheckNow) : question.type !== 'essay';
  const existingResp = store.responses.find(
    (r) => r.participantId === participant.id && r.questionId === question.id
  );

  // Lock questions once checked/answered so instant feedback cannot be gamed
  if (
    existingResp &&
    (((question.type === 'mcq' || question.type === 'tf') &&
      String(existingResp.answer || '').trim() !== '') ||
      existingResp.checked === true)
  ) {
    return res.json({
      ok: true,
      answeredCount: participant.answeredCount,
      locked: true,
      feedback: session.showReview
        ? {
            questionId: question.id,
            type: question.type,
            isCorrect: Boolean(existingResp.isCorrect),
            pointsAwarded: existingResp.pointsAwarded,
            needsManualGrade: Boolean(existingResp.needsManualGrade),
            correctAnswer: question.correctAnswer,
            explanation: question.explanation
          }
        : null
    });
  }

  const evalResult = evaluateAnswer(question, answer);
  const now = new Date().toISOString();

  if (existingResp) {
    existingResp.answer = String(answer ?? '');
    existingResp.isCorrect = evalResult.isCorrect;
    existingResp.pointsAwarded = evalResult.pointsAwarded;
    existingResp.needsManualGrade = evalResult.needsManualGrade;
    existingResp.checked = checkNow;
    existingResp.answeredAt = now;
  } else {
    store.responses.push({
      id: uid('ans'),
      participantId: participant.id,
      questionId: question.id,
      answer: String(answer ?? ''),
      isCorrect: evalResult.isCorrect,
      pointsAwarded: evalResult.pointsAwarded,
      needsManualGrade: evalResult.needsManualGrade,
      checked: checkNow,
      answeredAt: now
    });
  }

  if (participant.status === 'joined') {
    participant.status = 'working';
  }

  const updated = recalculateParticipantTotals(participant.id);
  await flushRemoteStore();
  notifySession(session.code, 'answer_progress', {
    participantId: updated.id,
    answeredCount: updated.answeredCount,
    score: updated.score
  });

  const showInstant = Boolean(session.showReview) && checkNow;
  res.json({
    ok: true,
    answeredCount: updated.answeredCount,
    feedback: showInstant
      ? {
          questionId: question.id,
          type: question.type,
          isCorrect: Boolean(evalResult.isCorrect),
          pointsAwarded: evalResult.pointsAwarded,
          needsManualGrade: Boolean(evalResult.needsManualGrade),
          correctAnswer: question.correctAnswer,
          explanation: question.explanation
        }
      : null
  });
});

app.post('/api/student/session/:token/finish', async (req, res) => {
  const { answers: submittedAnswers, fallback } = req.body || {};
  const participant = recoverParticipantAndSession(req.params.token, fallback);
  if (!participant) {
    return res.status(404).json({
      error: 'Sesi pengerjaan siswa tidak ditemukan. Silakan masuk ulang menggunakan kode kuis.'
    });
  }

  const session = store.sessions.find((s) => s.id === participant.sessionId);

  // Flush any final answers sent with the finish request so zero answers are lost
  const finalAnswers =
    submittedAnswers && typeof submittedAnswers === 'object'
      ? submittedAnswers
      : fallback?.answers && typeof fallback.answers === 'object'
      ? fallback.answers
      : null;

  if (finalAnswers && participant.status !== 'finished') {
    const now = new Date().toISOString();
    const quizQuestions = store.questions.filter((q) => q.quizId === session.quizId);
    for (const [qId, ansVal] of Object.entries(finalAnswers)) {
      const q = quizQuestions.find((item) => item.id === qId);
      if (!q) continue;
      const evalRes = evaluateAnswer(q, ansVal);
      const existing = store.responses.find(
        (r) => r.participantId === participant.id && r.questionId === q.id
      );
      if (existing) {
        existing.answer = String(ansVal ?? '');
        existing.isCorrect = evalRes.isCorrect;
        existing.pointsAwarded = evalRes.pointsAwarded;
        existing.needsManualGrade = evalRes.needsManualGrade;
        existing.answeredAt = now;
      } else {
        store.responses.push({
          id: uid('ans'),
          participantId: participant.id,
          questionId: q.id,
          answer: String(ansVal ?? ''),
          isCorrect: evalRes.isCorrect,
          pointsAwarded: evalRes.pointsAwarded,
          needsManualGrade: evalRes.needsManualGrade,
          answeredAt: now
        });
      }
    }
  }

  participant.status = 'finished';
  participant.finishedAt = participant.finishedAt || new Date().toISOString();

  const updated = recalculateParticipantTotals(participant.id);
  await flushRemoteStore();

  notifySession(session.code, 'participant_finished', {
    participantId: updated.id,
    studentName: updated.studentName,
    score: updated.score
  });

  res.json(buildStudentSessionPayload(updated));
});
