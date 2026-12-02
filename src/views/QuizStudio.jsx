import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  Check,
  Copy,
  Crop,
  FileText,
  ImagePlus,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import {
  apiRequest,
  navigate,
  saveQuizBackupLocally,
  saveSessionBackupLocally,
  useUndoAction
} from '../utils/api.js';
import {
  compressImageFile,
  cropImageToBlob,
  rotateImageUrlToBlob,
  runLocalOcrOnImage
} from '../utils/ocrParser.js';
import { containsArabic, RichQuestionText } from '../components/RichQuestionText.jsx';

function createBlankQuestion(type = 'mcq') {
  const id = `q_${Math.random().toString(36).slice(2, 10)}`;
  if (type === 'tf') {
    return {
      id,
      type: 'tf',
      stem: '',
      imageUrl: '',
      options: ['Benar', 'Salah'],
      correctAnswer: 'Benar',
      explanation: '',
      points: 10,
      timeLimit: 30,
      diagramHint: ''
    };
  }
  if (type === 'short') {
    return {
      id,
      type: 'short',
      stem: '',
      imageUrl: '',
      options: [],
      correctAnswer: '',
      explanation: '',
      points: 10,
      timeLimit: 45,
      diagramHint: ''
    };
  }
  if (type === 'essay') {
    return {
      id,
      type: 'essay',
      stem: '',
      imageUrl: '',
      options: [],
      correctAnswer: '',
      explanation: '',
      points: 20,
      timeLimit: 120,
      diagramHint: ''
    };
  }
  return {
    id,
    type: 'mcq',
    stem: '',
    imageUrl: '',
    options: ['', '', '', ''],
    correctAnswer: '0',
    explanation: '',
    points: 10,
    timeLimit: 45,
    diagramHint: ''
  };
}

export function QuizStudio({ quizId }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saveBanner, setSaveBanner] = useState({ type: '', text: '' });

  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('Umum');
  const [grade, setGrade] = useState('Semua Kelas');
  const [description, setDescription] = useState('');
  const [questions, setQuestions] = useState([]);
  const [scans, setScans] = useState([]);
  const [selectedScanId, setSelectedScanId] = useState('');
  const [hasGeminiKey, setHasGeminiKey] = useState(false);

  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploadingScan, setUploadingScan] = useState(false);
  const [extractingAi, setExtractingAi] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(null);
  const [aiNote, setAiNote] = useState('');
  const [scanMsg, setScanMsg] = useState({ type: '', text: '' });

  const initialFocus = new URLSearchParams(window.location.search).get('fokus');
  const [scanTab, setScanTab] = useState(
    initialFocus === 'scan' ? 'extract' : 'notes'
  );

  // Mode: Buat Soal dari Foto Catatan Materi
  const [notesScope, setNotesScope] = useState('all');
  const [genCount, setGenCount] = useState(10);
  const [genGrade, setGenGrade] = useState('SD Kelas 2');
  const [genMix, setGenMix] = useState('auto_mix');
  const [genOptCount, setGenOptCount] = useState(4);
  const [genNote, setGenNote] = useState('');
  const [generatingNotes, setGeneratingNotes] = useState(false);

  // Smart Crop state
  const cropMode = scanTab === 'crop';
  const setCropMode = (val) => setScanTab(val ? 'crop' : 'notes');
  const [cropTargetId, setCropTargetId] = useState('new');
  const [dragStart, setDragStart] = useState(null);
  const [cropRect, setCropRect] = useState(null);
  const [applyingCrop, setApplyingCrop] = useState(false);
  const [rotating, setRotating] = useState(false);
  const scanImgRef = useRef(null);
  const cropWrapRef = useRef(null);

  // Launch modal
  const launchDialogRef = useRef(null);
  const [launchMode, setLaunchMode] = useState('live');
  const [shuffleQuestions, setShuffleQuestions] = useState(false);
  const [showReview, setShowReview] = useState(true);
  const [launching, setLaunching] = useState(false);

  const { undoItem, triggerUndoable, clearUndo } = useUndoAction();

  const loadQuiz = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [data, info] = await Promise.all([
        apiRequest(`/api/quizzes/${quizId}`),
        apiRequest('/api/system-info')
      ]);
      setTitle(data.title);
      setSubject(data.subject);
      setGrade(data.grade);
      setDescription(data.description);
      setQuestions(data.questions || []);
      setScans(data.scans || []);
      if (data.scans?.length > 0) {
        setSelectedScanId(data.scans[0].id);
      }
      setHasGeminiKey(Boolean(info?.hasGeminiKey));
      setDirty(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [quizId]);

  useEffect(() => {
    loadQuiz();
  }, [loadQuiz]);

  const activeScan = scans.find((s) => s.id === selectedScanId) || scans[0] || null;

  const persistQuiz = async (overrideQuestions = null, silent = false) => {
    setSaving(true);
    if (!silent) setSaveBanner({ type: '', text: '' });
    try {
      const qPayload = overrideQuestions ?? questions;
      const saved = await apiRequest(`/api/quizzes/${quizId}`, {
        method: 'PUT',
        body: {
          title,
          subject,
          grade,
          description,
          questions: qPayload
        }
      });
      setQuestions(saved.questions || []);
      saveQuizBackupLocally(saved);
      setDirty(false);
      if (!silent) {
        setSaveBanner({
          type: 'success',
          text: `Tersimpan (${saved.questions.length} butir soal).`
        });
      }
      return saved;
    } catch (err) {
      setSaveBanner({ type: 'error', text: err.message });
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const handleScanFilesSelected = async (e) => {
    const fileList = Array.from(e.target.files || []);
    e.target.value = '';
    if (fileList.length === 0) return;

    setUploadingScan(true);
    setScanMsg({ type: '', text: '' });
    try {
      const compressed = await Promise.all(fileList.map((f) => compressImageFile(f)));
      const fd = new FormData();
      compressed.forEach((f) => fd.append('scans', f));
      const res = await apiRequest(`/api/quizzes/${quizId}/scans`, {
        method: 'POST',
        body: fd
      });
      const newScans = res.scans || [];
      setScans((prev) => [...prev, ...newScans]);
      if (newScans[0]) {
        setSelectedScanId(newScans[0].id);
      }
      setCropRect(null);
      setScanMsg({
        type: 'success',
        text: `${newScans.length} foto soal berhasil diunggah. Pilih Ekstrak AI, OCR Lokal, atau Potong Gambar.`
      });
    } catch (err) {
      setScanMsg({ type: 'error', text: err.message });
    } finally {
      setUploadingScan(false);
    }
  };

  const handleDeleteScan = async (scanId) => {
    try {
      await apiRequest(`/api/scans/${scanId}`, { method: 'DELETE' });
      const remaining = scans.filter((s) => s.id !== scanId);
      setScans(remaining);
      if (selectedScanId === scanId) {
        setSelectedScanId(remaining[0]?.id || '');
      }
      setCropRect(null);
    } catch (err) {
      setScanMsg({ type: 'error', text: err.message });
    }
  };

  const handleRotateActiveScan = async () => {
    if (!activeScan) return;
    setRotating(true);
    setScanMsg({ type: '', text: '' });
    try {
      const rotatedBlob = await rotateImageUrlToBlob(activeScan.url, 90);
      const fd = new FormData();
      fd.append('scans', rotatedBlob, `rotasi-${activeScan.originalName || 'scan.jpg'}`);
      const res = await apiRequest(`/api/quizzes/${quizId}/scans`, {
        method: 'POST',
        body: fd
      });
      const added = res.scans?.[0];
      if (added) {
        await apiRequest(`/api/scans/${activeScan.id}`, { method: 'DELETE' });
        setScans((prev) => prev.map((s) => (s.id === activeScan.id ? added : s)));
        setSelectedScanId(added.id);
        setCropRect(null);
      }
    } catch (err) {
      setScanMsg({ type: 'error', text: err.message });
    } finally {
      setRotating(false);
    }
  };

  const handleExtractGemini = async () => {
    if (!activeScan) return;
    setExtractingAi(true);
    setScanMsg({ type: '', text: '' });
    try {
      const res = await apiRequest(`/api/scans/${activeScan.id}/extract-ai`, {
        method: 'POST',
        body: { extraInstruction: aiNote }
      });
      const incoming = res.questions || [];
      if (incoming.length === 0) {
        setScanMsg({
          type: 'error',
          text: 'Tidak ditemukan butir soal pada gambar tersebut. Coba perjelas foto atau gunakan Potong Gambar.'
        });
        return;
      }
      const merged = [...questions, ...incoming];
      setQuestions(merged);
      await persistQuiz(merged, true);
      setScanMsg({
        type: 'success',
        text: `${incoming.length} butir soal berhasil diekstrak oleh Gemini AI dan masuk ke editor kanan.`
      });
    } catch (err) {
      setScanMsg({ type: 'error', text: err.message });
    } finally {
      setExtractingAi(false);
    }
  };

  const handleGenerateFromNotes = async () => {
    if (scans.length === 0) return;
    setGeneratingNotes(true);
    setScanMsg({ type: '', text: '' });
    try {
      const targetIds =
        notesScope === 'active' && activeScan
          ? [activeScan.id]
          : scans.map((s) => s.id);

      const res = await apiRequest(`/api/quizzes/${quizId}/generate-from-notes`, {
        method: 'POST',
        body: {
          scanIds: targetIds,
          questionCount: genCount,
          gradeLevel: genGrade,
          questionMix: genMix,
          optionCount: genOptCount,
          extraInstruction: genNote
        }
      });

      const incoming = res.questions || [];
      if (incoming.length === 0) {
        setScanMsg({
          type: 'error',
          text: 'AI belum berhasil menyusun soal dari foto ini. Pastikan tulisan pada catatan terbaca jelas.'
        });
        return;
      }

      const nextTitle =
        res.detectedTopic &&
        (title === 'Kuis dari Foto Catatan Materi' || title === 'Paket Soal Baru')
          ? `Latihan: ${res.detectedTopic}`
          : title;

      setTitle(nextTitle);
      setGrade(genGrade);

      const merged = [...questions, ...incoming];
      setQuestions(merged);

      const saved = await apiRequest(`/api/quizzes/${quizId}`, {
        method: 'PUT',
        body: {
          title: nextTitle,
          subject,
          grade: genGrade,
          description,
          questions: merged
        }
      });
      setQuestions(saved.questions || []);
      saveQuizBackupLocally(saved);
      setDirty(false);

      setScanMsg({
        type: 'success',
        text: `${incoming.length} butir soal otomatis berhasil dibuat dari foto catatan materi!`
      });
    } catch (err) {
      setScanMsg({ type: 'error', text: err.message });
    } finally {
      setGeneratingNotes(false);
    }
  };

  const handleExtractLocalOcr = async () => {
    if (!activeScan) return;
    setOcrProgress(1);
    setScanMsg({ type: '', text: '' });
    try {
      const { questions: parsed, rawText } = await runLocalOcrOnImage(
        activeScan.url,
        (pct) => setOcrProgress(Math.max(5, pct))
      );
      if (parsed.length === 0) {
        if (rawText.trim()) {
          const single = createBlankQuestion('mcq');
          single.stem = rawText.trim();
          const merged = [...questions, single];
          setQuestions(merged);
          setDirty(true);
          setScanMsg({
            type: 'info',
            text: 'Teks berhasil dibaca dan dimasukkan sebagai 1 draf soal untuk Anda rapikan.'
          });
        } else {
          setScanMsg({
            type: 'error',
            text: 'Teks tidak terbaca oleh OCR lokal. Gunakan Gemini AI atau foto ulang dengan cahaya cukup.'
          });
        }
        return;
      }
      const merged = [...questions, ...parsed];
      setQuestions(merged);
      await persistQuiz(merged, true);
      setScanMsg({
        type: 'success',
        text: `${parsed.length} soal dibaca melalui OCR lokal. Periksa kembali teks & kunci jawabannya di sebelah kanan.`
      });
    } catch (err) {
      setScanMsg({ type: 'error', text: `OCR lokal gagal: ${err.message}` });
    } finally {
      setOcrProgress(null);
    }
  };

  // Pointer handlers for Smart Crop
  const getNormalizedPoint = (e) => {
    const wrap = cropWrapRef.current;
    if (!wrap) return { x: 0, y: 0 };
    const rect = wrap.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const onPointerDownCrop = (e) => {
    if (!cropMode) return;
    e.preventDefault();
    cropWrapRef.current?.setPointerCapture?.(e.pointerId);
    const pt = getNormalizedPoint(e);
    setDragStart(pt);
    setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  const onPointerMoveCrop = (e) => {
    if (!cropMode || !dragStart) return;
    const pt = getNormalizedPoint(e);
    const x = Math.min(dragStart.x, pt.x);
    const y = Math.min(dragStart.y, pt.y);
    const w = Math.abs(pt.x - dragStart.x);
    const h = Math.abs(pt.y - dragStart.y);
    setCropRect({ x, y, w, h });
  };

  const onPointerUpCrop = () => {
    if (!cropMode) return;
    setDragStart(null);
  };

  const handleApplySmartCrop = async () => {
    if (!cropRect || cropRect.w < 0.02 || cropRect.h < 0.02 || !scanImgRef.current) {
      setScanMsg({
        type: 'error',
        text: 'Tarik kotak terlebih dahulu di atas gambar atau rumus soal yang ingin dipotong.'
      });
      return;
    }

    setApplyingCrop(true);
    setScanMsg({ type: '', text: '' });
    try {
      const blob = await cropImageToBlob(scanImgRef.current, cropRect);
      const fd = new FormData();
      fd.append('image', blob, 'potongan-soal.png');
      const uploaded = await apiRequest('/api/uploads/image', {
        method: 'POST',
        body: fd
      });

      let updatedList;
      if (cropTargetId === 'new' || !questions.some((q) => q.id === cropTargetId)) {
        const fresh = createBlankQuestion('mcq');
        fresh.imageUrl = uploaded.url;
        fresh.stem = 'Perhatikan gambar berikut dan pilih jawaban yang tepat.';
        updatedList = [...questions, fresh];
      } else {
        updatedList = questions.map((q) =>
          q.id === cropTargetId ? { ...q, imageUrl: uploaded.url, diagramHint: '' } : q
        );
      }

      setQuestions(updatedList);
      await persistQuiz(updatedList, true);
      setCropRect(null);
      setScanMsg({
        type: 'success',
        text: 'Potongan gambar berhasil ditempelkan ke butir soal.'
      });
    } catch (err) {
      setScanMsg({ type: 'error', text: err.message });
    } finally {
      setApplyingCrop(false);
    }
  };

  // Manual Question Editor operations
  const addQuestion = (type) => {
    const fresh = createBlankQuestion(type);
    setQuestions((prev) => [...prev, fresh]);
    setDirty(true);
  };

  const updateQuestion = (id, patch) => {
    setQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== id) return q;
        const next = { ...q, ...patch };
        if (patch.type && patch.type !== q.type) {
          if (patch.type === 'tf') {
            next.options = ['Benar', 'Salah'];
            next.correctAnswer = 'Benar';
          } else if (patch.type === 'mcq') {
            next.options = q.options?.length >= 2 ? q.options : ['', '', '', ''];
            next.correctAnswer = '0';
          } else {
            next.options = [];
            next.correctAnswer = '';
          }
        }
        return next;
      })
    );
    setDirty(true);
  };

  const updateOptionText = (qId, optIdx, text) => {
    setQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== qId) return q;
        const opts = [...(q.options || [])];
        opts[optIdx] = text;
        return { ...q, options: opts };
      })
    );
    setDirty(true);
  };

  const addOptionSlot = (qId) => {
    setQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== qId || (q.options || []).length >= 5) return q;
        return { ...q, options: [...q.options, ''] };
      })
    );
    setDirty(true);
  };

  const removeOptionSlot = (qId, optIdx) => {
    setQuestions((prev) =>
      prev.map((q) => {
        if (q.id !== qId || (q.options || []).length <= 2) return q;
        const opts = q.options.filter((_, i) => i !== optIdx);
        let keyIdx = Number.parseInt(q.correctAnswer, 10) || 0;
        if (keyIdx >= opts.length) keyIdx = 0;
        return { ...q, options: opts, correctAnswer: String(keyIdx) };
      })
    );
    setDirty(true);
  };

  const moveQuestion = (index, dir) => {
    const target = index + dir;
    if (target < 0 || target >= questions.length) return;
    const next = [...questions];
    [next[index], next[target]] = [next[target], next[index]];
    setQuestions(next);
    setDirty(true);
  };

  const duplicateQuestion = (index) => {
    const src = questions[index];
    const clone = {
      ...src,
      id: `q_${Math.random().toString(36).slice(2, 10)}`,
      options: [...(src.options || [])]
    };
    const next = [...questions];
    next.splice(index + 1, 0, clone);
    setQuestions(next);
    setDirty(true);
  };

  const deleteQuestion = (index) => {
    const removed = questions[index];
    const snapshot = [...questions];
    const next = questions.filter((_, i) => i !== index);
    setQuestions(next);
    setDirty(true);
    triggerUndoable(`Soal nomor ${index + 1} dihapus.`, () => {
      setQuestions(snapshot);
      setDirty(true);
      clearUndo();
    });
  };

  const handleUploadQuestionImage = async (qId, e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 1300, 0.85);
      const fd = new FormData();
      fd.append('image', compressed);
      const res = await apiRequest('/api/uploads/image', {
        method: 'POST',
        body: fd
      });
      updateQuestion(qId, { imageUrl: res.url, diagramHint: '' });
    } catch (err) {
      setSaveBanner({ type: 'error', text: err.message });
    }
  };

  const handleOpenLaunch = async () => {
    try {
      if (dirty) {
        await persistQuiz(null, true);
      }
      launchDialogRef.current?.showModal();
    } catch {
      // error already shown in saveBanner
    }
  };

  const handleLaunchSubmit = async (e) => {
    e.preventDefault();
    setLaunching(true);
    try {
      const ses = await apiRequest('/api/sessions', {
        method: 'POST',
        body: {
          quizId,
          quizSnapshot: {
            id: quizId,
            title,
            subject,
            grade,
            description,
            questions
          },
          mode: launchMode,
          shuffleQuestions,
          showReview
        }
      });
      saveSessionBackupLocally(ses);
      launchDialogRef.current?.close();
      navigate(`/guru/sesi/${ses.code}`);
    } catch (err) {
      setSaveBanner({ type: 'error', text: err.message });
    } finally {
      setLaunching(false);
    }
  };

  if (loading) {
    return (
      <main className="main-area stack-md">
        <div className="skeleton-block" />
        <div className="skeleton-block" />
      </main>
    );
  }

  if (error) {
    return (
      <main className="main-area stack-md">
        <div className="status-banner is-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/guru')}>
            Kembali ke Dashboard
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="main-area stack-lg">
      {/* Top Studio Header */}
      <section className="row-between">
        <div className="row-wrap">
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/guru')}>
            <ArrowLeft size={16} aria-hidden="true" />
            <span>Dashboard</span>
          </button>
          <div className="stack-xs">
            <h1>Studio Scan dan Editor Soal</h1>
            <span className="text-xs text-muted">
              {questions.length} butir soal dalam paket ini {dirty ? '(ada perubahan belum disimpan)' : '(tersimpan)'}
            </span>
          </div>
        </div>

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={saving}
            onClick={() => persistQuiz()}
          >
            {saving ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : (
              <Save size={16} aria-hidden="true" />
            )}
            <span>Simpan Perubahan</span>
          </button>

          <button
            type="button"
            className="btn btn-primary"
            disabled={questions.length === 0 || saving}
            onClick={handleOpenLaunch}
          >
            <Play size={16} aria-hidden="true" />
            <span>Bagikan Kode ke Siswa</span>
          </button>
        </div>
      </section>

      {saveBanner.text && (
        <div
          className={`status-banner ${
            saveBanner.type === 'error' ? 'is-error' : 'is-success'
          }`}
          role="status"
        >
          <span>{saveBanner.text}</span>
          <button
            type="button"
            className="icon-btn"
            aria-label="Tutup pesan"
            onClick={() => setSaveBanner({ type: '', text: '' })}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Quiz Metadata Bar */}
      <section className="panel stack-sm">
        <div className="two-col-grid">
          <div className="field">
            <label htmlFor="quiz-title" className="field-label">
              Judul paket soal
            </label>
            <input
              id="quiz-title"
              type="text"
              className="input"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setDirty(true);
              }}
              placeholder="Contoh: Ulangan Harian Bab 3 Ekosistem"
            />
          </div>

          <div className="two-col-grid">
            <div className="field">
              <label htmlFor="quiz-subject" className="field-label">
                Mata pelajaran
              </label>
              <input
                id="quiz-subject"
                type="text"
                className="input"
                value={subject}
                onChange={(e) => {
                  setSubject(e.target.value);
                  setDirty(true);
                }}
                placeholder="Matematika / IPA / Bahasa"
              />
            </div>

            <div className="field">
              <label htmlFor="quiz-grade" className="field-label">
                Kelas / tingkat
              </label>
              <input
                id="quiz-grade"
                type="text"
                className="input"
                value={grade}
                onChange={(e) => {
                  setGrade(e.target.value);
                  setDirty(true);
                }}
                placeholder="Kelas 8"
              />
            </div>
          </div>
        </div>
      </section>

      {/* Dual-Pane Studio: Left = Scan/Photo Source, Right = Manual & Extracted Question Editor */}
      <div className="studio-grid">
        {/* LEFT PANE: Scan & Photo Extractor + Smart Crop */}
        <aside className="panel studio-sticky stack-md" aria-label="Panel foto dan scan soal">
          <div className="row-between">
            <div className="stack-xs">
              <h2>1. Foto atau Scan Lembar Soal</h2>
              <p className="text-xs text-muted">
                Unggah foto kertas ujian, LKS, atau buku paket untuk diekstrak otomatis atau dipotong gambarnya.
              </p>
            </div>

            <div className="row-tight">
              <label className="btn btn-subtle" style={{ cursor: 'pointer' }}>
                <Camera size={15} aria-hidden="true" />
                <span>Kamera</span>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="visually-hidden"
                  disabled={uploadingScan}
                  onChange={handleScanFilesSelected}
                />
              </label>

              <label className="btn btn-secondary" style={{ cursor: 'pointer' }}>
                {uploadingScan ? (
                  <Loader2 size={15} className="spin" aria-hidden="true" />
                ) : (
                  <Upload size={15} aria-hidden="true" />
                )}
                <span>Pilih Foto</span>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  className="visually-hidden"
                  disabled={uploadingScan}
                  onChange={handleScanFilesSelected}
                />
              </label>
            </div>
          </div>

          {scanMsg.text && (
            <div
              className={`status-banner ${
                scanMsg.type === 'error'
                  ? 'is-error'
                  : scanMsg.type === 'success'
                  ? 'is-success'
                  : 'is-info'
              }`}
              role="status"
            >
              <span>{scanMsg.text}</span>
            </div>
          )}

          {scans.length === 0 ? (
            <label className="drop-zone">
              <Camera size={28} aria-hidden="true" />
              <span className="font-bold">Klik untuk pilih foto / hasil scan soal</span>
              <span className="text-xs text-muted">
                Mendukung JPG, PNG, WEBP (bisa pilih beberapa halaman sekaligus). Anda juga bisa langsung mengetik soal di panel kanan tanpa foto.
              </span>
              <input
                type="file"
                accept="image/*"
                multiple
                className="visually-hidden"
                disabled={uploadingScan}
                onChange={handleScanFilesSelected}
              />
            </label>
          ) : (
            <div className="stack-sm">
              {/* Thumbnail selector strip */}
              <div className="row-between">
                <div className="thumb-strip" role="list" aria-label="Daftar halaman scan">
                  {scans.map((sc, idx) => (
                    <button
                      key={sc.id}
                      type="button"
                      className={`thumb-btn ${activeScan?.id === sc.id ? 'is-selected' : ''}`}
                      onClick={() => {
                        setSelectedScanId(sc.id);
                        setCropRect(null);
                      }}
                      title={`Halaman ${idx + 1}: ${sc.originalName}`}
                      aria-label={`Pilih halaman scan ${idx + 1}`}
                    >
                      <img src={sc.url} alt="" width="60" height="60" />
                    </button>
                  ))}
                </div>

                {activeScan && (
                  <div className="row-tight">
                    <button
                      type="button"
                      className="btn btn-subtle"
                      disabled={rotating}
                      onClick={handleRotateActiveScan}
                      title="Putar foto 90 derajat jika miring"
                    >
                      {rotating ? (
                        <Loader2 size={14} className="spin" aria-hidden="true" />
                      ) : (
                        <RotateCw size={14} aria-hidden="true" />
                      )}
                      <span>Putar 90°</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Hapus halaman foto ini"
                      onClick={() => handleDeleteScan(activeScan.id)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              {/* Scan preview & Smart Crop stage */}
              {activeScan && (
                <div className="scan-stage">
                  <div
                    ref={cropWrapRef}
                    className={`crop-wrapper ${cropMode ? 'is-cropping' : ''}`}
                    style={{ cursor: cropMode ? 'crosshair' : 'default' }}
                    onPointerDown={onPointerDownCrop}
                    onPointerMove={onPointerMoveCrop}
                    onPointerUp={onPointerUpCrop}
                  >
                    <img
                      ref={scanImgRef}
                      src={activeScan.url}
                      alt={activeScan.originalName}
                      crossOrigin="anonymous"
                    />
                    {cropMode && cropRect && cropRect.w > 0.005 && (
                      <div
                        className="crop-rect"
                        style={{
                          left: `${cropRect.x * 100}%`,
                          top: `${cropRect.y * 100}%`,
                          width: `${cropRect.w * 100}%`,
                          height: `${cropRect.h * 100}%`
                        }}
                      />
                    )}
                  </div>
                </div>
              )}

              {/* 3-Mode Switch: Buat Soal dari Catatan | Salin Lembar Soal | Potong Gambar */}
              <div className="well stack-sm">
                <div className="tab-strip" role="tablist" aria-label="Mode pengolahan foto">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scanTab === 'notes'}
                    className={`tab-btn ${scanTab === 'notes' ? 'is-active' : ''}`}
                    onClick={() => {
                      setScanTab('notes');
                      setCropRect(null);
                    }}
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    <span>Buat dari Catatan</span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={scanTab === 'extract'}
                    className={`tab-btn ${scanTab === 'extract' ? 'is-active' : ''}`}
                    onClick={() => {
                      setScanTab('extract');
                      setCropRect(null);
                    }}
                  >
                    <FileText size={14} aria-hidden="true" />
                    <span>Salin Soal</span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={scanTab === 'crop'}
                    className={`tab-btn ${scanTab === 'crop' ? 'is-active' : ''}`}
                    onClick={() => {
                      setScanTab('crop');
                      setCropRect(null);
                    }}
                  >
                    <Crop size={14} aria-hidden="true" />
                    <span>Potong Gambar</span>
                  </button>
                </div>

                {scanTab === 'notes' && (
                  <div className="stack-sm hairline-top">
                    <p className="text-xs text-muted">
                      AI membaca foto buku catatan tulisan tangan atau rangkuman materi (termasuk teks Arab berharakat), lalu membuatkan soal baru secara otomatis.
                    </p>

                    <div className="two-col-grid">
                      <div className="field">
                        <label htmlFor="gen-count" className="field-label">
                          Jumlah soal dibuat
                        </label>
                        <select
                          id="gen-count"
                          className="select"
                          value={genCount}
                          onChange={(e) => setGenCount(Number(e.target.value))}
                        >
                          <option value={5}>5 soal</option>
                          <option value={10}>10 soal</option>
                          <option value={15}>15 soal</option>
                          <option value={20}>20 soal</option>
                          <option value={25}>25 soal</option>
                        </select>
                      </div>

                      <div className="field">
                        <label htmlFor="gen-grade" className="field-label">
                          Jenjang siswa
                        </label>
                        <select
                          id="gen-grade"
                          className="select"
                          value={genGrade}
                          onChange={(e) => setGenGrade(e.target.value)}
                        >
                          <option value="SD Kelas 1">SD Kelas 1</option>
                          <option value="SD Kelas 2">SD Kelas 2</option>
                          <option value="SD Kelas 3-4">SD Kelas 3-4</option>
                          <option value="SD Kelas 5-6">SD Kelas 5-6</option>
                          <option value="SMP">SMP / MTs</option>
                          <option value="SMA">SMA / MA / SMK</option>
                        </select>
                      </div>
                    </div>

                    <div className="two-col-grid">
                      <div className="field">
                        <label htmlFor="gen-mix" className="field-label">
                          Komposisi jenis soal
                        </label>
                        <select
                          id="gen-mix"
                          className="select"
                          value={genMix}
                          onChange={(e) => setGenMix(e.target.value)}
                        >
                          <option value="auto_mix">PG + Benar/Salah + Isian</option>
                          <option value="mcq_only">Pilihan Ganda Semua</option>
                          <option value="with_essay">PG + Isian + Esai</option>
                          <option value="short_tf">Benar/Salah + Isian</option>
                        </select>
                      </div>

                      <div className="field">
                        <label htmlFor="gen-opts" className="field-label">
                          Opsi Pilihan Ganda
                        </label>
                        <select
                          id="gen-opts"
                          className="select"
                          value={genOptCount}
                          onChange={(e) => setGenOptCount(Number(e.target.value))}
                        >
                          <option value={4}>Sampai D (A, B, C, D)</option>
                          <option value={3}>Sampai C (A, B, C)</option>
                          <option value={5}>Sampai E (A, B, C, D, E)</option>
                        </select>
                      </div>
                    </div>

                    {scans.length > 1 && (
                      <div className="field">
                        <label htmlFor="gen-scope" className="field-label">
                          Halaman catatan yang dibaca
                        </label>
                        <select
                          id="gen-scope"
                          className="select"
                          value={notesScope}
                          onChange={(e) => setNotesScope(e.target.value)}
                        >
                          <option value="all">
                            Gabungkan semua foto catatan ({scans.length} foto)
                          </option>
                          <option value="active">Hanya foto halaman yang sedang tampil</option>
                        </select>
                      </div>
                    )}

                    <div className="field">
                      <label htmlFor="gen-note" className="field-label">
                        Catatan khusus Guru (opsional)
                      </label>
                      <input
                        id="gen-note"
                        type="text"
                        className="input"
                        placeholder="Contoh: Fokus pada arti hadis dan nama perawi"
                        value={genNote}
                        onChange={(e) => setGenNote(e.target.value)}
                      />
                    </div>

                    <div className="row-wrap">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={generatingNotes}
                        onClick={handleGenerateFromNotes}
                      >
                        {generatingNotes ? (
                          <Loader2 size={15} className="spin" aria-hidden="true" />
                        ) : (
                          <Sparkles size={15} aria-hidden="true" />
                        )}
                        <span>
                          {generatingNotes ? 'Menyusun Soal AI...' : 'Buat Soal AI'}
                        </span>
                      </button>
                    </div>

                    {!hasGeminiKey && (
                      <p className="text-xs text-muted">
                        Fitur pembuat soal otomatis dari foto catatan memerlukan{' '}
                        <a
                          href="/guru/pengaturan"
                          onClick={(e) => {
                            e.preventDefault();
                            navigate('/guru/pengaturan');
                          }}
                        >
                          API Key Gemini gratis di menu Pengaturan
                        </a>
                        .
                      </p>
                    )}
                  </div>
                )}

                {scanTab === 'crop' && (
                  <div className="stack-sm hairline-top">
                    <p className="text-xs text-muted">
                      Tarik kotak langsung pada gambar/grafik/rumus di atas, pilih soal tujuan, lalu klik Tempel Potongan.
                    </p>
                    <div className="two-col-grid">
                      <select
                        className="select"
                        aria-label="Pilih soal tujuan potongan gambar"
                        value={cropTargetId}
                        onChange={(e) => setCropTargetId(e.target.value)}
                      >
                        <option value="new">+ Buat butir soal baru dengan gambar ini</option>
                        {questions.map((q, i) => (
                          <option key={q.id} value={q.id}>
                            Tempel ke Soal {i + 1}: {(q.stem || 'Tanpa teks').slice(0, 32)}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={applyingCrop || !cropRect || cropRect.w < 0.02}
                        onClick={handleApplySmartCrop}
                      >
                        {applyingCrop ? (
                          <Loader2 size={15} className="spin" aria-hidden="true" />
                        ) : (
                          <Check size={15} aria-hidden="true" />
                        )}
                        <span>Tempel Potongan</span>
                      </button>
                    </div>
                  </div>
                )}

                {scanTab === 'extract' && (
                  <div className="stack-sm hairline-top">
                    <p className="text-xs text-muted">
                      Gunakan mode ini jika foto yang diunggah sudah berbentuk daftar soal ujian atau LKS.
                    </p>
                    <div className="field">
                      <label htmlFor="ai-extra-note" className="field-label">
                        Instruksi khusus untuk AI (opsional)
                      </label>
                      <input
                        id="ai-extra-note"
                        type="text"
                        className="input"
                        placeholder="Contoh: Ambil soal nomor 1 sampai 5 saja"
                        value={aiNote}
                        onChange={(e) => setAiNote(e.target.value)}
                      />
                    </div>

                    <div className="row-wrap">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={extractingAi || ocrProgress !== null}
                        onClick={handleExtractGemini}
                      >
                        {extractingAi ? (
                          <Loader2 size={15} className="spin" aria-hidden="true" />
                        ) : (
                          <Sparkles size={15} aria-hidden="true" />
                        )}
                        <span>
                          {extractingAi ? 'Membaca foto...' : 'Ekstrak Gemini AI'}
                        </span>
                      </button>

                      <button
                        type="button"
                        className="btn btn-subtle"
                        disabled={extractingAi || ocrProgress !== null}
                        onClick={handleExtractLocalOcr}
                      >
                        {ocrProgress !== null ? (
                          <Loader2 size={15} className="spin" aria-hidden="true" />
                        ) : (
                          <FileText size={15} aria-hidden="true" />
                        )}
                        <span>
                          {ocrProgress !== null ? `OCR (${ocrProgress}%)` : 'OCR Lokal'}
                        </span>
                      </button>
                    </div>

                    {!hasGeminiKey && (
                      <p className="text-xs text-muted">
                        Ingin akurasi pembacaan tulisan tangan & kunci jawaban otomatis?{' '}
                        <a
                          href="/guru/pengaturan"
                          onClick={(e) => {
                            e.preventDefault();
                            navigate('/guru/pengaturan');
                          }}
                        >
                          Isi API Key Gemini gratis di Pengaturan
                        </a>
                        .
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </aside>

        {/* RIGHT PANE: Full Manual & Extracted Question Editor */}
        <section className="stack-md" aria-label="Daftar dan editor butir soal">
          <div className="panel stack-sm">
            <div className="row-between">
              <h2>2. Daftar Soal (Ketik & Edit Bebas)</h2>
              <span className="badge badge-accent">{questions.length} butir soal</span>
            </div>
            <p className="text-xs text-muted">
              Tambah soal ketikan sendiri atau edit hasil ekstraksi foto di bawah ini.
            </p>
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => addQuestion('mcq')}
              >
                <Plus size={15} aria-hidden="true" />
                <span>Pilihan Ganda</span>
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => addQuestion('tf')}
              >
                <Plus size={15} aria-hidden="true" />
                <span>Benar / Salah</span>
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => addQuestion('short')}
              >
                <Plus size={15} aria-hidden="true" />
                <span>Isian Singkat</span>
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => addQuestion('essay')}
              >
                <Plus size={15} aria-hidden="true" />
                <span>Esai / Uraian</span>
              </button>
            </div>
          </div>

          {questions.length === 0 ? (
            <div className="panel stack-sm">
              <h3>Belum ada butir soal</h3>
              <p className="text-sm text-muted">
                Unggah foto lembar soal di panel kiri untuk diekstrak otomatis, atau klik salah satu tombol jenis soal di atas untuk mulai mengetik manual.
              </p>
            </div>
          ) : (
            questions.map((q, idx) => (
              <article key={q.id} className="panel stack-md">
                {/* Question Header Controls */}
                <div className="row-between">
                  <div className="row-wrap">
                    <span className="badge badge-accent font-bold">Soal {idx + 1}</span>
                    <select
                      aria-label={`Jenis soal nomor ${idx + 1}`}
                      className="select"
                      style={{ width: 'auto', minHeight: '36px' }}
                      value={q.type}
                      onChange={(e) => updateQuestion(q.id, { type: e.target.value })}
                    >
                      <option value="mcq">Pilihan Ganda</option>
                      <option value="tf">Benar / Salah</option>
                      <option value="short">Isian Singkat</option>
                      <option value="essay">Esai / Uraian</option>
                    </select>

                    <label className="row-tight text-xs text-muted">
                      <span>Bobot poin:</span>
                      <input
                        type="number"
                        min="1"
                        max="100"
                        className="input num"
                        style={{ width: '74px', minHeight: '36px' }}
                        value={q.points}
                        onChange={(e) =>
                          updateQuestion(q.id, { points: Number(e.target.value) || 10 })
                        }
                      />
                    </label>
                  </div>

                  <div className="row-tight">
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={idx === 0}
                      aria-label={`Geser soal ${idx + 1} ke atas`}
                      onClick={() => moveQuestion(idx, -1)}
                    >
                      <ArrowUp size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={idx === questions.length - 1}
                      aria-label={`Geser soal ${idx + 1} ke bawah`}
                      onClick={() => moveQuestion(idx, 1)}
                    >
                      <ArrowDown size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Duplikasi soal ini"
                      aria-label={`Duplikasi soal ${idx + 1}`}
                      onClick={() => duplicateQuestion(idx)}
                    >
                      <Copy size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Hapus soal ini"
                      aria-label={`Hapus soal ${idx + 1}`}
                      onClick={() => deleteQuestion(idx)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {q.diagramHint && (
                  <div className="status-banner is-info">
                    <span>
                      <strong>Petunjuk gambar dari AI:</strong> {q.diagramHint}
                    </span>
                    {scans.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          setCropMode(true);
                          setCropTargetId(q.id);
                        }}
                      >
                        <Crop size={14} aria-hidden="true" />
                        <span>Potong untuk Soal {idx + 1}</span>
                      </button>
                    )}
                  </div>
                )}

                {/* Question Stem Textarea */}
                <div className="field">
                  <label htmlFor={`stem-${q.id}`} className="field-label">
                    Teks pertanyaan
                  </label>
                  <textarea
                    id={`stem-${q.id}`}
                    className="textarea"
                    placeholder="Ketik atau sunting kalimat soal di sini..."
                    value={q.stem}
                    onChange={(e) => updateQuestion(q.id, { stem: e.target.value })}
                  />
                </div>

                {containsArabic(q.stem) && (
                  <div className="stack-xs">
                    <span className="text-xs text-muted">
                      Pratinjau tampilan huruf Arab besar di layar siswa:
                    </span>
                    <RichQuestionText text={q.stem} />
                  </div>
                )}

                {/* Attached Question Image (from Smart Crop or direct upload) */}
                {q.imageUrl ? (
                  <div className="well stack-xs">
                    <div className="row-between">
                      <span className="text-xs font-bold">Gambar lampiran soal:</span>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => updateQuestion(q.id, { imageUrl: '' })}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        <span>Lepas Gambar</span>
                      </button>
                    </div>
                    <img
                      src={q.imageUrl}
                      alt={`Gambar soal nomor ${idx + 1}`}
                      className="question-media"
                    />
                  </div>
                ) : (
                  <div className="row-wrap">
                    <label className="btn btn-subtle" style={{ cursor: 'pointer' }}>
                      <ImagePlus size={15} aria-hidden="true" />
                      <span>Sisipkan Gambar</span>
                      <input
                        type="file"
                        accept="image/*"
                        className="visually-hidden"
                        onChange={(e) => handleUploadQuestionImage(q.id, e)}
                      />
                    </label>
                    {scans.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-subtle"
                        onClick={() => {
                          setCropMode(true);
                          setCropTargetId(q.id);
                        }}
                      >
                        <Crop size={15} aria-hidden="true" />
                        <span>Potong dari Scan</span>
                      </button>
                    )}
                  </div>
                )}

                {/* Answer Key Editor by Question Type */}
                {q.type === 'mcq' && (
                  <div className="well stack-sm">
                    <span className="text-sm font-bold">
                      Pilihan jawaban (klik lingkaran di kiri untuk memilih kunci jawaban benar):
                    </span>
                    {(q.options || []).map((opt, optIdx) => {
                      const letter = ['A', 'B', 'C', 'D', 'E'][optIdx] || String(optIdx + 1);
                      const isKey = String(q.correctAnswer) === String(optIdx);
                      return (
                        <div key={optIdx} className="row-tight" style={{ flexWrap: 'nowrap' }}>
                          <input
                            type="radio"
                            name={`key-${q.id}`}
                            checked={isKey}
                            onChange={() =>
                              updateQuestion(q.id, { correctAnswer: String(optIdx) })
                            }
                            aria-label={`Jadikan opsi ${letter} sebagai kunci jawaban`}
                          />
                          <span className="option-letter">{letter}</span>
                          <input
                            type="text"
                            className="input"
                            placeholder={`Teks pilihan ${letter}`}
                            aria-label={`Teks pilihan ${letter} untuk soal ${idx + 1}`}
                            value={opt}
                            onChange={(e) => updateOptionText(q.id, optIdx, e.target.value)}
                          />
                          {(q.options || []).length > 2 && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Hapus opsi ${letter}`}
                              onClick={() => removeOptionSlot(q.id, optIdx)}
                            >
                              <X size={14} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {(q.options || []).length < 5 && (
                      <div>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => addOptionSlot(q.id)}
                        >
                          <Plus size={14} aria-hidden="true" />
                          <span>Tambah Opsi ({['A', 'B', 'C', 'D', 'E'][q.options.length]})</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {q.type === 'tf' && (
                  <div className="well stack-xs">
                    <span className="text-sm font-bold">Pilih kunci jawaban pernyataan ini:</span>
                    <div className="row-wrap">
                      {['Benar', 'Salah'].map((choice) => (
                        <label key={choice} className="btn btn-secondary" style={{ cursor: 'pointer' }}>
                          <input
                            type="radio"
                            name={`tf-${q.id}`}
                            checked={q.correctAnswer === choice}
                            onChange={() => updateQuestion(q.id, { correctAnswer: choice })}
                          />
                          <span>{choice}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {q.type === 'short' && (
                  <div className="well field">
                    <label htmlFor={`short-key-${q.id}`} className="field-label">
                      Kunci jawaban isian singkat (dinilai otomatis tanpa membedakan huruf besar/kecil)
                    </label>
                    <input
                      id={`short-key-${q.id}`}
                      type="text"
                      className="input"
                      placeholder="Contoh: 46 | empat puluh enam"
                      value={q.correctAnswer}
                      onChange={(e) => updateQuestion(q.id, { correctAnswer: e.target.value })}
                    />
                    <span className="field-helper">
                      Pisahkan beberapa variasi jawaban benar dengan tanda garis tegak ( | ).
                    </span>
                  </div>
                )}

                {q.type === 'essay' && (
                  <div className="well field">
                    <label htmlFor={`essay-key-${q.id}`} className="field-label">
                      Pedoman jawaban / rubrik esai (untuk acuan koreksi Guru)
                    </label>
                    <textarea
                      id={`essay-key-${q.id}`}
                      className="textarea"
                      placeholder="Tuliskan poin jawaban ideal yang diharapkan dari siswa..."
                      value={q.correctAnswer}
                      onChange={(e) => updateQuestion(q.id, { correctAnswer: e.target.value })}
                    />
                  </div>
                )}

                {/* Explanation */}
                <div className="field">
                  <label htmlFor={`exp-${q.id}`} className="field-label">
                    Pembahasan jawaban (opsional, tampil setelah siswa selesai)
                  </label>
                  <input
                    id={`exp-${q.id}`}
                    type="text"
                    className="input"
                    placeholder="Tambahkan penjelasan singkat cara penyelesaian soal..."
                    value={q.explanation}
                    onChange={(e) => updateQuestion(q.id, { explanation: e.target.value })}
                  />
                </div>
              </article>
            ))
          )}

          {questions.length > 0 && (
            <div className="panel row-between">
              <div className="row-wrap">
                <button
                  type="button"
                  className="btn btn-subtle"
                  onClick={() => addQuestion('mcq')}
                >
                  <Plus size={15} aria-hidden="true" />
                  <span>Pilihan Ganda Baru</span>
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  onClick={() => addQuestion('essay')}
                >
                  <Plus size={15} aria-hidden="true" />
                  <span>Tambah Soal Esai</span>
                </button>
              </div>

              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving}
                onClick={() => persistQuiz()}
              >
                <Save size={16} aria-hidden="true" />
                <span>Simpan Semua Soal ({questions.length})</span>
              </button>
            </div>
          )}
        </section>
      </div>

      {undoItem && (
        <div className="undo-bar" role="status">
          <span className="text-sm">{undoItem.label}</span>
          <button type="button" className="btn btn-on-plum" onClick={undoItem.onUndo}>
            <RotateCcw size={15} aria-hidden="true" />
            <span>Urungkan</span>
          </button>
        </div>
      )}

      <dialog ref={launchDialogRef} className="modal-dialog" aria-labelledby="studio-launch-title">
        <form onSubmit={handleLaunchSubmit} className="stack-md">
          <div className="stack-xs">
            <h2 id="studio-launch-title">Bagikan Kode Kuis ke Siswa</h2>
            <p className="text-sm text-muted">
              Paket: <strong>{title}</strong> ({questions.length} butir soal telah disimpan)
            </p>
          </div>

          <div className="field">
            <label htmlFor="studio-mode" className="field-label">
              Pilih mode pengerjaan
            </label>
            <select
              id="studio-mode"
              className="select"
              value={launchMode}
              onChange={(e) => setLaunchMode(e.target.value)}
            >
              <option value="live">
                Mode Live Kelas (Tunggu siswa di Lobby, mulai serentak)
              </option>
              <option value="homework">
                Mode Tugas / Ujian Mandiri (Siswa langsung mulai saat masuk kode)
              </option>
            </select>
          </div>

          <div className="well stack-sm">
            <label className="row-tight">
              <input
                type="checkbox"
                checked={shuffleQuestions}
                onChange={(e) => setShuffleQuestions(e.target.checked)}
              />
              <span className="text-sm">Acak urutan soal pada layar tiap siswa</span>
            </label>

            <label className="row-tight">
              <input
                type="checkbox"
                checked={showReview}
                onChange={(e) => setShowReview(e.target.checked)}
              />
              <span className="text-sm">
                Koreksi langsung benar/salah saat siswa menjawab &amp; tampilkan kunci pembahasan
              </span>
            </label>
          </div>

          <div className="row-between">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => launchDialogRef.current?.close()}
            >
              Batal
            </button>
            <button type="submit" className="btn btn-primary" disabled={launching}>
              {launching ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <Play size={16} aria-hidden="true" />
              )}
              <span>Terbitkan Kode 6 Digit</span>
            </button>
          </div>
        </form>
      </dialog>
    </main>
  );
}
