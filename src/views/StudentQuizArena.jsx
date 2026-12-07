import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Clock,
  Loader2,
  Music,
  Send,
  Type,
  Volume2,
  VolumeX,
  XCircle,
  ZoomIn
} from 'lucide-react';
import {
  apiRequest,
  formatJoinCode,
  navigate,
  useSessionSocket
} from '../utils/api.js';
import { RichQuestionText } from '../components/RichQuestionText.jsx';
import { soundEngine } from '../utils/soundEngine.js';

export function StudentQuizArena({ token }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [answers, setAnswers] = useState({});
  const [feedbackMap, setFeedbackMap] = useState({});
  const [savingAnswer, setSavingAnswer] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [largeText, setLargeText] = useState(false);
  const [musicOn, setMusicOn] = useState(
    () => localStorage.getItem('bq_music_muted') !== '1'
  );
  const [musicTrack, setMusicTrack] = useState(() => {
    const saved = localStorage.getItem('bq_music_track') || 'semangat';
    soundEngine.setTrack(saved);
    return saved;
  });
  const [zoomImageUrl, setZoomImageUrl] = useState('');

  const confirmDialogRef = useRef(null);
  const zoomDialogRef = useRef(null);
  const shortDebounceRef = useRef(null);
  const dataRef = useRef(null);
  const answersRef = useRef({});

  useEffect(() => {
    dataRef.current = data;
    answersRef.current = answers;
    if (data && token) {
      try {
        localStorage.setItem(
          `bq_arena_${token}`,
          JSON.stringify({ ...data, answers })
        );
      } catch {
        // ignore quota errors
      }
    }
  }, [data, answers, token]);

  const buildFallbackPayload = useCallback(
    (overrideAnswers = null) => {
      const curData = dataRef.current;
      if (!curData) return null;
      return {
        session: curData.session,
        participant: curData.participant,
        questionOrder: (curData.questions || []).map((q) => q.id),
        answers: overrideAnswers || answersRef.current
      };
    },
    []
  );

  const extractFeedbackFromQuestions = useCallback((qs) => {
    const map = {};
    for (const q of qs || []) {
      if (q.correctAnswer !== undefined && q.result) {
        map[q.id] = {
          questionId: q.id,
          type: q.type,
          isCorrect: Boolean(q.result.isCorrect),
          pointsAwarded: q.result.pointsAwarded,
          correctAnswer: q.correctAnswer,
          explanation: q.explanation || ''
        };
      }
    }
    return map;
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const res = await apiRequest(`/api/student/session/${token}`);
      setData((prev) => {
        if (
          prev &&
          prev.session?.code === res.session?.code &&
          prev.session?.status === 'active' &&
          res.session?.status === 'waiting'
        ) {
          return prev;
        }
        return res;
      });
      setAnswers((prev) => ({ ...(res.answers || {}), ...prev }));
      const restoredFeedback = extractFeedbackFromQuestions(res.questions);
      if (Object.keys(restoredFeedback).length > 0) {
        setFeedbackMap((prev) => ({ ...restoredFeedback, ...prev }));
      }
      setError('');
    } catch (err) {
      let cachedParsed = null;
      try {
        const cached = localStorage.getItem(`bq_arena_${token}`);
        if (cached) cachedParsed = JSON.parse(cached);
      } catch {
        // ignore parse failure
      }

      if (cachedParsed) {
        try {
          const recovered = await apiRequest(`/api/student/session/${token}/recover`, {
            method: 'POST',
            body: {
              fallback: {
                session: cachedParsed.session,
                participant: cachedParsed.participant,
                questionOrder: (cachedParsed.questions || []).map((q) => q.id),
                answers: answersRef.current || cachedParsed.answers || {}
              }
            }
          });
          setData(recovered);
          setAnswers((prev) => ({ ...(recovered.answers || {}), ...prev }));
          const restoredFeedback = extractFeedbackFromQuestions(recovered.questions);
          if (Object.keys(restoredFeedback).length > 0) {
            setFeedbackMap((prev) => ({ ...restoredFeedback, ...prev }));
          }
          setError('');
          return;
        } catch {
          // fall back to cached read-only state if server unreachable temporarily
        }
        if (!dataRef.current) {
          setData(cachedParsed);
          setAnswers(cachedParsed.answers || {});
          setFeedbackMap(extractFeedbackFromQuestions(cachedParsed.questions));
          setError('');
          return;
        }
      }
      if (!dataRef.current) {
        setError(err.message);
      }
    } finally {
      setLoading(false);
    }
  }, [token, extractFeedbackFromQuestions]);

  useEffect(() => {
    loadSession();
  }, [loadSession]);

  const isActivelyPlaying =
    Boolean(data) &&
    data.session?.status === 'active' &&
    data.participant?.status !== 'finished';

  useEffect(() => {
    if (isActivelyPlaying && musicOn) {
      soundEngine.startMusic();
      const unlockOnTouch = () => {
        if (musicOn) soundEngine.startMusic();
      };
      window.addEventListener('pointerdown', unlockOnTouch, { once: true });
      return () => {
        window.removeEventListener('pointerdown', unlockOnTouch);
        soundEngine.stopMusic();
      };
    }
    soundEngine.stopMusic();
    return () => soundEngine.stopMusic();
  }, [isActivelyPlaying, musicOn]);

  const handleToggleMusic = () => {
    setMusicOn((prev) => {
      const next = !prev;
      localStorage.setItem('bq_music_muted', next ? '0' : '1');
      soundEngine.setMuted(!next);
      return next;
    });
  };

  const handleCycleMusicTrack = () => {
    const nextTrack = soundEngine.cycleTrack();
    setMusicTrack(nextTrack);
    localStorage.setItem('bq_music_track', nextTrack);
    if (!musicOn) {
      setMusicOn(true);
      localStorage.setItem('bq_music_muted', '0');
      soundEngine.setMuted(false);
    }
  };

  useSessionSocket(data?.session?.code || '', (msg) => {
    if (msg.type === 'session_status' || msg.type === 'grade_updated') {
      loadSession();
    }
  });

  const saveAnswerToServer = async (
    questionId,
    value,
    nextAnswersMap = null,
    playResultSound = false,
    checkNow = true
  ) => {
    setSavingAnswer(true);
    try {
      const res = await apiRequest(`/api/student/session/${token}/answer`, {
        method: 'POST',
        body: {
          questionId,
          answer: value,
          checkNow,
          fallback: buildFallbackPayload(nextAnswersMap)
        }
      });
      if (res?.feedback) {
        setFeedbackMap((prev) => ({ ...prev, [questionId]: res.feedback }));
        if (playResultSound) {
          if (res.feedback.isCorrect) soundEngine.playCorrectChime();
          else soundEngine.playWrongTone();
        }
      }
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingAnswer(false);
    }
  };

  const handleSelectImmediate = (questionId, val) => {
    if (feedbackMap[questionId] || savingAnswer) return;
    soundEngine.ensureContext();
    const nextMap = { ...answersRef.current, [questionId]: val };
    setAnswers(nextMap);
    saveAnswerToServer(questionId, val, nextMap, true, true);
  };

  const handleCheckTextAnswer = (questionId) => {
    if (feedbackMap[questionId] || savingAnswer) return;
    soundEngine.ensureContext();
    clearTimeout(shortDebounceRef.current);
    const val = String(answersRef.current[questionId] ?? '').trim();
    if (!val) return;
    saveAnswerToServer(questionId, val, answersRef.current, true, true);
  };

  const goToQuestionIndex = (nextIdx) => {
    clearTimeout(shortDebounceRef.current);
    const curQ = dataRef.current?.questions?.[currentIndex];
    if (curQ && (curQ.type === 'short' || curQ.type === 'essay') && !feedbackMap[curQ.id]) {
      const val = answersRef.current[curQ.id];
      if (val !== undefined && String(val).trim() !== '') {
        saveAnswerToServer(curQ.id, val, answersRef.current, false, false);
      }
    }
    soundEngine.playNavTick();
    setCurrentIndex(nextIdx);
    window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
  };

  const handleTextChange = (questionId, val) => {
    if (feedbackMap[questionId]) return;
    const nextMap = { ...answersRef.current, [questionId]: val };
    setAnswers(nextMap);
    clearTimeout(shortDebounceRef.current);
    shortDebounceRef.current = setTimeout(() => {
      saveAnswerToServer(questionId, val, nextMap, false, false);
    }, 350);
  };

  const handleSpeakQuestion = (question) => {
    if (!('speechSynthesis' in window) || !question) return;
    window.speechSynthesis.cancel();
    let spoken = question.stem || '';
    if (question.type === 'mcq' && Array.isArray(question.options)) {
      const optsText = question.options
        .map((o, i) => `Pilihan ${['A', 'B', 'C', 'D', 'E'][i]}: ${o}`)
        .join('. ');
      spoken = `${spoken}. ${optsText}`;
    }
    const utter = new SpeechSynthesisUtterance(spoken);
    utter.lang = 'id-ID';
    utter.rate = 0.96;
    utter.onstart = () => soundEngine.setDucking(true);
    utter.onend = () => soundEngine.setDucking(false);
    utter.onerror = () => soundEngine.setDucking(false);
    window.speechSynthesis.speak(utter);
  };

  const handleRequestSubmit = async () => {
    clearTimeout(shortDebounceRef.current);
    setSubmitError('');
    // Flush current question text answer if any
    const currentQ = data?.questions?.[currentIndex];
    if (currentQ && (currentQ.type === 'short' || currentQ.type === 'essay')) {
      const curVal = answersRef.current[currentQ.id];
      if (curVal !== undefined && !feedbackMap[currentQ.id]) {
        await saveAnswerToServer(
          currentQ.id,
          curVal,
          answersRef.current,
          false,
          currentQ.type !== 'essay'
        );
      }
    }
    confirmDialogRef.current?.showModal();
  };

  const handleConfirmFinish = async () => {
    setFinishing(true);
    setSubmitError('');
    try {
      const currentAnswers = answersRef.current;
      const finalData = await apiRequest(`/api/student/session/${token}/finish`, {
        method: 'POST',
        body: {
          answers: currentAnswers,
          fallback: buildFallbackPayload(currentAnswers)
        }
      });
      soundEngine.stopMusic();
      soundEngine.playFinishFanfare();
      setData(finalData);
      setAnswers(finalData.answers || currentAnswers);
      setError('');
      confirmDialogRef.current?.close();
    } catch (err) {
      setSubmitError(err.message);
    } finally {
      setFinishing(false);
    }
  };

  if (loading) {
    return (
      <main className="main-area arena-wrap stack-md">
        <div className="skeleton-block" />
        <div className="skeleton-block" />
      </main>
    );
  }

  if (error && !data) {
    return (
      <main className="main-area arena-wrap stack-md">
        <div className="status-banner is-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/join')}>
            Kembali ke Halaman Kode
          </button>
        </div>
      </main>
    );
  }

  const { participant, session, questions } = data;
  const totalQ = questions.length;
  const answeredCount = questions.filter(
    (q) => answers[q.id] !== undefined && String(answers[q.id]).trim() !== ''
  ).length;

  // 1. WAITING LOBBY STATE (Live mode before teacher clicks Start)
  if (session.status === 'waiting') {
    return (
      <main className="main-area arena-wrap stack-lg">
        <section className="panel stack-md">
          <div className="row-between">
            <span className="badge badge-warn">Menunggu aba-aba Guru</span>
            <span className="num text-sm font-bold">Kode {formatJoinCode(session.code)}</span>
          </div>

          <div className="stack-xs">
            <h1>Halo, {participant.studentName}! Kamu sudah masuk di Lobby.</h1>
            <p className="text-muted">
              Paket soal: <strong>{session.title}</strong> ({totalQ} butir soal). Layar ini akan otomatis terbuka begitu Guru menekan tombol Mulai Kuis.
            </p>
          </div>

          <div className="well row-between">
            <span className="text-sm">
              Kelas / absen terdaftar: <strong>{participant.studentClass || '-'}</strong>
            </span>
            <div className="row-wrap">
              <span className="row-tight text-xs text-muted">
                <Clock size={14} aria-hidden="true" />
                <span>Terhubung langsung ke ruang kelas</span>
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => loadSession()}
              >
                <span>Cek Status Mulai</span>
              </button>
            </div>
          </div>
        </section>
      </main>
    );
  }

  // 2. FINISHED OR SESSION ENDED SUMMARY & REVIEW STATE
  if (participant.status === 'finished' || session.status === 'ended') {
    const pct =
      participant.maxScore > 0
        ? Math.round((participant.score / participant.maxScore) * 100)
        : 0;
    const hasPendingEssay = questions.some((q) => q.result?.needsManualGrade);

    return (
      <main className="main-area arena-wrap stack-lg">
        <section className="panel stack-md">
          <div className="row-between">
            <span className="badge badge-success">Jawaban terkumpul</span>
            <span className="text-xs text-muted">{session.title}</span>
          </div>

          <h1>Terima kasih, {participant.studentName}!</h1>

          <div className="stat-row">
            <div className="stat-cell">
              <span className="stat-value">{pct}</span>
              <span className="stat-label">Nilai akhir (skala 100)</span>
            </div>
            <div className="stat-cell">
              <span className="stat-value">
                {participant.score} / {participant.maxScore}
              </span>
              <span className="stat-label">Total poin diperoleh</span>
            </div>
            <div className="stat-cell">
              <span className="stat-value">
                {participant.correctCount} / {totalQ}
              </span>
              <span className="stat-label">Jawaban benar</span>
            </div>
          </div>

          {hasPendingEssay && (
            <div className="status-banner is-info">
              <span>
                Catatan: Paket ini memiliki soal Esai yang sedang menunggu penilaian Guru. Nilai akhir Anda dapat bertambah setelah dikoreksi.
              </span>
            </div>
          )}

          <div className="row-wrap">
            <button type="button" className="btn btn-primary" onClick={() => navigate('/join')}>
              Kerjakan Kuis Lainnya
            </button>
          </div>
        </section>

        {session.showReview && (
          <section className="stack-md">
            <h2>Tinjauan Jawaban dan Pembahasan</h2>
            {questions.map((q, idx) => {
              const myAns = answers[q.id] ?? '';
              const resInfo = q.result || {};
              let displayMine = myAns || 'Tidak dijawab';
              let displayKey = q.correctAnswer || '-';

              if (q.type === 'mcq') {
                const mIdx = Number.parseInt(myAns, 10);
                if (Number.isFinite(mIdx) && q.options?.[mIdx] !== undefined) {
                  displayMine = `${['A', 'B', 'C', 'D', 'E'][mIdx]}. ${q.options[mIdx]}`;
                }
                const kIdx = Number.parseInt(q.correctAnswer, 10);
                if (Number.isFinite(kIdx) && q.options?.[kIdx] !== undefined) {
                  displayKey = `${['A', 'B', 'C', 'D', 'E'][kIdx]}. ${q.options[kIdx]}`;
                }
              }

              return (
                <article key={q.id} className="panel stack-sm">
                  <div className="row-between">
                    <span className="font-bold">Soal {idx + 1}</span>
                    {resInfo.needsManualGrade ? (
                      <span className="badge badge-warn">Menunggu Koreksi Esai</span>
                    ) : resInfo.isCorrect ? (
                      <span className="badge badge-success">
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>Benar (+{resInfo.pointsAwarded} poin)</span>
                      </span>
                    ) : (
                      <span className="badge badge-error">
                        <XCircle size={13} aria-hidden="true" />
                        <span>Belum tepat ({resInfo.pointsAwarded} poin)</span>
                      </span>
                    )}
                  </div>

                  <RichQuestionText text={q.stem} />

                  {q.imageUrl && (
                    <img
                      src={q.imageUrl}
                      alt={`Lampiran soal ${idx + 1}`}
                      className="question-media"
                    />
                  )}

                  <div className="well stack-xs">
                    <span className="text-sm">
                      Jawaban kamu:{' '}
                      <strong>
                        <RichQuestionText text={displayMine} inlineOnly />
                      </strong>
                    </span>
                    <span className="text-sm">
                      Kunci / pedoman:{' '}
                      <strong>
                        <RichQuestionText text={displayKey} inlineOnly />
                      </strong>
                    </span>
                    {q.explanation && (
                      <p className="text-xs text-muted">Pembahasan: {q.explanation}</p>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        )}
      </main>
    );
  }

  // 3. ACTIVE QUESTION PLAYER STATE
  const activeQuestion = questions[currentIndex] || questions[0];
  const currentAnswer = answers[activeQuestion.id] ?? '';
  const activeFeedback = feedbackMap[activeQuestion.id] || null;
  const isObjectiveLocked = Boolean(activeFeedback);
  const progressRatio = totalQ > 0 ? answeredCount / totalQ : 0;

  const formatCorrectAnswerDisplay = (q, fb) => {
    if (!fb || fb.correctAnswer === undefined) return '';
    if (q.type === 'mcq') {
      const kIdx = Number.parseInt(fb.correctAnswer, 10);
      const letter = ['A', 'B', 'C', 'D', 'E'][kIdx] || '';
      const optText = q.options?.[kIdx] ?? fb.correctAnswer;
      return letter ? `${letter}. ${optText}` : optText;
    }
    if (q.type === 'short') {
      return String(fb.correctAnswer).split('|')[0].trim();
    }
    return String(fb.correctAnswer);
  };

  return (
    <main
      className={`main-area arena-wrap stack-md ${
        largeText ? 'arena-large-text' : ''
      }`}
    >
      {/* Top Arena Header & Accommodations */}
      <section className="row-between">
        <div className="stack-xs">
          <span className="text-sm font-bold">{session.title}</span>
          <span className="text-xs text-muted">
            Peserta: {participant.studentName} | Terjawab {answeredCount} dari {totalQ} soal
          </span>
        </div>

        {/* Wayground-style Accessibility & Music Controls */}
        <div className="row-tight">
          <button
            type="button"
            className={`btn ${musicOn ? 'btn-secondary' : 'btn-subtle'}`}
            onClick={handleToggleMusic}
            aria-pressed={musicOn}
            title={musicOn ? 'Matikan musik latar' : 'Nyalakan musik latar'}
          >
            {musicOn ? (
              <Music size={15} aria-hidden="true" />
            ) : (
              <VolumeX size={15} aria-hidden="true" />
            )}
            <span>{musicOn ? 'Musik On' : 'Musik Off'}</span>
          </button>

          {musicOn && (
            <button
              type="button"
              className="btn btn-subtle"
              onClick={handleCycleMusicTrack}
              title="Ganti suasana musik pengerjaan soal"
            >
              <span>Nada: {soundEngine.getTrackLabel()}</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-subtle"
            onClick={() => handleSpeakQuestion(activeQuestion)}
            title="Bacakan teks soal dengan suara"
          >
            <Volume2 size={15} aria-hidden="true" />
            <span>Baca Soal</span>
          </button>

          <button
            type="button"
            className={`btn ${largeText ? 'btn-secondary' : 'btn-subtle'}`}
            onClick={() => setLargeText((v) => !v)}
            aria-pressed={largeText}
          >
            <Type size={15} aria-hidden="true" />
            <span>{largeText ? 'Normal' : 'Perbesar'}</span>
          </button>
        </div>
      </section>

      {/* Smooth transform progress bar (Gate 10a compliant) */}
      <div
        className="progress-track"
        role="progressbar"
        aria-valuenow={answeredCount}
        aria-valuemin={0}
        aria-valuemax={totalQ}
        aria-label="Progres pengerjaan kuis"
      >
        <div
          className="progress-fill"
          style={{ '--progress': progressRatio }}
        />
      </div>

      {error && (
        <div className="status-banner is-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {/* Question Navigation Strip */}
      <div className="tab-strip tab-strip--wrap" aria-label="Pilih nomor soal">
        {questions.map((q, idx) => {
          const isAnswered =
            answers[q.id] !== undefined && String(answers[q.id]).trim() !== '';
          const fb = feedbackMap[q.id];
          const isCurrent = idx === currentIndex;
          return (
            <button
              key={q.id}
              type="button"
              className={`tab-btn num ${isCurrent ? 'is-active' : ''}`}
              aria-current={isCurrent ? 'step' : undefined}
              onClick={() => goToQuestionIndex(idx)}
            >
              <span>{idx + 1}</span>
              {fb && !isCurrent && (
                fb.isCorrect ? (
                  <CheckCircle2 size={13} aria-hidden="true" />
                ) : (
                  <XCircle size={13} aria-hidden="true" />
                )
              )}
              {!fb && isAnswered && !isCurrent && (
                <CheckCircle2 size={13} aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      {/* Main Question Card */}
      <article className="panel stack-md">
        <div className="row-between">
          <span className="badge badge-accent font-bold">
            Soal {currentIndex + 1} dari {totalQ}
          </span>
          <span className="text-xs text-muted num">
            Bobot {activeQuestion.points} poin {savingAnswer ? '(menyimpan...)' : ''}
          </span>
        </div>

        <div className="question-stem">
          <RichQuestionText
            text={activeQuestion.stem || 'Perhatikan lampiran gambar soal di bawah ini.'}
          />
        </div>

        {activeQuestion.imageUrl && (
          <div className="well stack-xs">
            <img
              src={activeQuestion.imageUrl}
              alt={`Gambar soal nomor ${currentIndex + 1}`}
              className="question-media"
              onClick={() => {
                setZoomImageUrl(activeQuestion.imageUrl);
                zoomDialogRef.current?.showModal();
              }}
            />
            <div className="row-between">
              <span className="text-xs text-muted">Klik gambar untuk memperbesar tampilan.</span>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => {
                  setZoomImageUrl(activeQuestion.imageUrl);
                  zoomDialogRef.current?.showModal();
                }}
              >
                <ZoomIn size={14} aria-hidden="true" />
                <span>Perbesar Gambar</span>
              </button>
            </div>
          </div>
        )}

        {/* Answer Input by Question Type */}
        {activeQuestion.type === 'mcq' && (
          <div
            className={`options-grid ${
              (activeQuestion.options || []).length === 3
                ? 'options-grid--three'
                : (activeQuestion.options || []).length >= 5
                ? 'options-grid--five'
                : ''
            }`}
            role="radiogroup"
            aria-label="Pilihan jawaban"
          >
            {(activeQuestion.options || []).map((opt, idx) => {
              const chosen = String(currentAnswer) === String(idx);
              const letter = ['A', 'B', 'C', 'D', 'E'][idx] || String(idx + 1);
              const isKey =
                activeFeedback && String(activeFeedback.correctAnswer) === String(idx);
              const isWrongChosen = activeFeedback && chosen && !activeFeedback.isCorrect;

              let stateClass = '';
              if (activeFeedback) {
                if (isKey) stateClass = 'is-correct';
                else if (isWrongChosen) stateClass = 'is-wrong';
                else stateClass = 'is-dimmed';
              } else if (chosen) {
                stateClass = 'is-chosen';
              }

              return (
                <button
                  key={idx}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  disabled={isObjectiveLocked}
                  data-opt={idx}
                  className={`option-tile ${stateClass}`}
                  onClick={() => handleSelectImmediate(activeQuestion.id, String(idx))}
                >
                  <span className="option-letter">{letter}</span>
                  <span>
                    <RichQuestionText text={opt} inlineOnly />
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {activeQuestion.type === 'tf' && (
          <div className="options-grid" role="radiogroup" aria-label="Pilihan Benar atau Salah">
            {['Benar', 'Salah'].map((choice, idx) => {
              const chosen = currentAnswer === choice;
              const isKey = activeFeedback && activeFeedback.correctAnswer === choice;
              const isWrongChosen = activeFeedback && chosen && !activeFeedback.isCorrect;

              let stateClass = '';
              if (activeFeedback) {
                if (isKey) stateClass = 'is-correct';
                else if (isWrongChosen) stateClass = 'is-wrong';
                else stateClass = 'is-dimmed';
              } else if (chosen) {
                stateClass = 'is-chosen';
              }

              return (
                <button
                  key={choice}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  disabled={isObjectiveLocked}
                  data-opt={idx}
                  className={`option-tile ${stateClass}`}
                  onClick={() => handleSelectImmediate(activeQuestion.id, choice)}
                >
                  <span className="option-letter">{choice[0]}</span>
                  <span>{choice}</span>
                </button>
              );
            })}
          </div>
        )}

        {activeQuestion.type === 'short' && (
          <div className="stack-sm">
            <div className="field">
              <label htmlFor={`ans-short-${activeQuestion.id}`} className="field-label">
                Ketik jawaban singkat Anda
              </label>
              <div className="row-wrap">
                <input
                  id={`ans-short-${activeQuestion.id}`}
                  type="text"
                  className="input input-lg"
                  style={{ flex: '1 1 220px' }}
                  disabled={isObjectiveLocked}
                  placeholder="Tuliskan jawaban di sini"
                  value={currentAnswer}
                  onChange={(e) => handleTextChange(activeQuestion.id, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleCheckTextAnswer(activeQuestion.id);
                    }
                  }}
                />
                {!isObjectiveLocked && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-lg"
                    disabled={!String(currentAnswer).trim() || savingAnswer}
                    onClick={() => handleCheckTextAnswer(activeQuestion.id)}
                  >
                    <span>Cek Jawaban</span>
                  </button>
                )}
              </div>
              <span className="field-helper">
                {isObjectiveLocked
                  ? 'Jawaban isian ini sudah diperiksa.'
                  : 'Tekan Cek Jawaban untuk langsung melihat benar atau salahnya.'}
              </span>
            </div>
          </div>
        )}

        {activeQuestion.type === 'essay' && (
          <div className="field">
            <label htmlFor={`ans-essay-${activeQuestion.id}`} className="field-label">
              Uraikan jawaban Anda secara jelas
            </label>
            <textarea
              id={`ans-essay-${activeQuestion.id}`}
              className="textarea"
              disabled={isObjectiveLocked}
              placeholder="Tuliskan penjelasan lengkap Anda di sini..."
              value={currentAnswer}
              onChange={(e) => handleTextChange(activeQuestion.id, e.target.value)}
            />
            {!isObjectiveLocked && (
              <div className="row-wrap">
                <button
                  type="button"
                  className="btn btn-secondary btn-lg"
                  disabled={!String(currentAnswer).trim() || savingAnswer}
                  onClick={() => handleCheckTextAnswer(activeQuestion.id)}
                >
                  <span>Cek Jawaban</span>
                </button>
              </div>
            )}
            <span className="field-helper">
              {isObjectiveLocked
                ? 'Jawaban esai ini sudah dikoreksi.'
                : 'Ketik jawaban Anda lalu tekan Cek Jawaban untuk langsung dikoreksi dan melihat kunci jawaban.'}
            </span>
          </div>
        )}

        {/* Instant Correct / Wrong Feedback Panel */}
        {activeFeedback && (
          <div
            className={`feedback-card ${
              activeFeedback.isCorrect ? 'is-correct' : 'is-wrong'
            }`}
            role="status"
          >
            <div className="feedback-title">
              {activeFeedback.isCorrect ? (
                <>
                  <CheckCircle2 size={20} aria-hidden="true" />
                  <span>Benar! (+{activeFeedback.pointsAwarded} poin)</span>
                </>
              ) : activeFeedback.pointsAwarded > 0 ? (
                <>
                  <XCircle size={20} aria-hidden="true" />
                  <span>Hampir tepat (+{activeFeedback.pointsAwarded} poin)</span>
                </>
              ) : (
                <>
                  <XCircle size={20} aria-hidden="true" />
                  <span>Kurang tepat (0 poin)</span>
                </>
              )}
            </div>

            <div className="text-sm">
              <span>
                {activeQuestion.type === 'essay' ? 'Kunci / pedoman jawaban: ' : 'Kunci jawaban: '}
              </span>
              <strong>
                <RichQuestionText
                  text={formatCorrectAnswerDisplay(activeQuestion, activeFeedback)}
                  inlineOnly
                />
              </strong>
            </div>

            {activeFeedback.explanation && (
              <p className="text-sm text-muted">
                Pembahasan: {activeFeedback.explanation}
              </p>
            )}
          </div>
        )}

      </article>

      {/* Fixed Docked Bottom Prev / Next / Finish Bar (always visible side-by-side on mobile & desktop) */}
      <nav className="arena-nav-bar" aria-label="Navigasi pindah soal">
        <div className="arena-nav-inner">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={currentIndex === 0}
            onClick={() => goToQuestionIndex(Math.max(0, currentIndex - 1))}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>Sebelumnya</span>
          </button>

          {currentIndex < totalQ - 1 ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => goToQuestionIndex(Math.min(totalQ - 1, currentIndex + 1))}
            >
              <span>Selanjutnya</span>
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleRequestSubmit}
            >
              <Send size={16} aria-hidden="true" />
              <span>Kumpulkan</span>
            </button>
          )}
        </div>
      </nav>

      {currentIndex < totalQ - 1 && answeredCount === totalQ && (
        <div className="well row-between">
          <span className="text-sm">Seluruh {totalQ} butir soal sudah terisi.</span>
          <button type="button" className="btn btn-secondary" onClick={handleRequestSubmit}>
            <Send size={15} aria-hidden="true" />
            <span>Kumpulkan Sekarang</span>
          </button>
        </div>
      )}

      {/* Submit Confirmation Modal */}
      <dialog ref={confirmDialogRef} className="modal-dialog" aria-labelledby="finish-confirm-title">
        <div className="stack-md">
          <h2 id="finish-confirm-title">Kumpulkan Seluruh Jawaban?</h2>
          <p className="text-sm text-muted">
            Kamu telah menjawab <strong>{answeredCount}</strong> dari <strong>{totalQ}</strong> butir soal.
            {answeredCount < totalQ
              ? ` Masih ada ${totalQ - answeredCount} soal yang belum diisi.`
              : ' Pastikan seluruh jawaban sudah diperiksa kembali.'}
          </p>
          {submitError && (
            <div className="status-banner is-error" role="alert">
              <span>{submitError}</span>
            </div>
          )}
          <div className="row-between">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => confirmDialogRef.current?.close()}
            >
              Periksa Lagi
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={finishing}
              onClick={handleConfirmFinish}
            >
              {finishing ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <Send size={16} aria-hidden="true" />
              )}
              <span>Ya, Kumpulkan Sekarang</span>
            </button>
          </div>
        </div>
      </dialog>

      {/* Image Zoom Lightbox Modal */}
      <dialog ref={zoomDialogRef} className="modal-dialog" style={{ width: 'min(95%, 56rem)' }}>
        <div className="stack-sm">
          <div className="row-between">
            <span className="font-bold">Gambar Soal {currentIndex + 1}</span>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => zoomDialogRef.current?.close()}
            >
              Tutup
            </button>
          </div>
          {zoomImageUrl && (
            <img
              src={zoomImageUrl}
              alt={`Perbesaran gambar soal ${currentIndex + 1}`}
              style={{ width: '100%', height: 'auto', borderRadius: 'var(--radius-sm)' }}
            />
          )}
        </div>
      </dialog>
    </main>
  );
}
