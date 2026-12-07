import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Eye,
  Loader2,
  Play,
  RefreshCw,
  Square,
  Users
} from 'lucide-react';
import {
  apiRequest,
  formatJoinCode,
  getLocalQuizBackups,
  getSessionBackupLocally,
  navigate,
  saveSessionBackupLocally,
  useSessionSocket
} from '../utils/api.js';
import { RichQuestionText } from '../components/RichQuestionText.jsx';

export function TeacherSessionHost({ code }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [session, setSession] = useState(null);
  const [joinUrl, setJoinUrl] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);

  // Student answer detail & Essay grading modal
  const detailDialogRef = useRef(null);
  const [selectedParticipantId, setSelectedParticipantId] = useState(null);
  const [gradingId, setGradingId] = useState('');

  const fetchSession = useCallback(async () => {
    try {
      const data = await apiRequest(`/api/sessions/by-code/${code}`);
      saveSessionBackupLocally(data);
      setSession((prev) => {
        if (prev && prev.status === 'active' && data.status === 'waiting') {
          return prev;
        }
        return data;
      });
      setError('');
    } catch (err) {
      const backup = getSessionBackupLocally(code);
      if (backup) {
        try {
          const quizSnapshot =
            getLocalQuizBackups().find((q) => q.id === backup.quizId) || null;
          const recovered = await apiRequest('/api/sessions/recover', {
            method: 'POST',
            body: { session: backup, quizSnapshot }
          });
          saveSessionBackupLocally(recovered);
          setSession(recovered);
          setError('');
          return;
        } catch {
          // fall through to show original error
        }
      }
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [code]);

  useEffect(() => {
    fetchSession();
    (async () => {
      try {
        const info = await apiRequest('/api/system-info');
        const base = info.recommendedJoinBase || window.location.origin;
        const fullUrl = `${base}/join?kode=${encodeURIComponent(code)}`;
        setJoinUrl(fullUrl);
        const qr = await apiRequest(`/api/qr?text=${encodeURIComponent(fullUrl)}`);
        if (qr?.dataUrl) setQrDataUrl(qr.dataUrl);
      } catch {
        setJoinUrl(`${window.location.origin}/join?kode=${encodeURIComponent(code)}`);
      }
    })();
  }, [code, fetchSession]);

  useSessionSocket(code, () => {
    fetchSession();
  });

  const handleStatusChange = async (action) => {
    setUpdatingStatus(true);
    try {
      const updated = await apiRequest(`/api/sessions/${code}/status`, {
        method: 'PATCH',
        body: { action }
      });
      saveSessionBackupLocally(updated);
      setSession(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setUpdatingStatus(false);
    }
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleAwardPoints = async (responseId, pointsAwarded) => {
    setGradingId(responseId);
    try {
      const updated = await apiRequest(`/api/responses/${responseId}/grade`, {
        method: 'POST',
        body: { pointsAwarded }
      });
      setSession(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setGradingId('');
    }
  };

  const handleDownloadCsv = async () => {
    try {
      const csvText = await apiRequest(`/api/sessions/${session.code}/export.csv`);
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `nilai-kuis-${session.code}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    }
  };

  const selectedStudent =
    session?.participants?.find((p) => p.id === selectedParticipantId) || null;

  if (loading) {
    return (
      <main className="main-area stack-md">
        <div className="skeleton-block" />
        <div className="skeleton-block" />
      </main>
    );
  }

  if (error || !session) {
    return (
      <main className="main-area stack-md">
        <div className="status-banner is-error" role="alert">
          <span>{error || 'Sesi tidak ditemukan.'}</span>
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/guru?tab=sesi')}>
            Kembali ke Daftar Sesi
          </button>
        </div>
      </main>
    );
  }

  const finishedCount = session.participants.filter((p) => p.status === 'finished').length;
  const avgPercent =
    session.participants.length > 0
      ? Math.round(
          session.participants.reduce(
            (sum, p) => sum + (p.maxScore > 0 ? (p.score / p.maxScore) * 100 : 0),
            0
          ) / session.participants.length
        )
      : 0;

  return (
    <main className="main-area stack-lg">
      <section className="row-between">
        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => navigate('/guru?tab=sesi')}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>Daftar Sesi</span>
          </button>
          <div className="stack-xs">
            <h1>{session.title}</h1>
            <div className="row-tight">
              <span className="badge">
                {session.mode === 'homework' ? 'Mode Tugas Mandiri' : 'Mode Live Kelas'}
              </span>
              {session.status === 'waiting' && (
                <span className="badge badge-warn">Menunggu Siswa di Lobby</span>
              )}
              {session.status === 'active' && (
                <span className="badge badge-success">Sesi Sedang Berlangsung</span>
              )}
              {session.status === 'ended' && <span className="badge">Sesi Ditutup</span>}
            </div>
          </div>
        </div>

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleDownloadCsv}
          >
            <Download size={16} aria-hidden="true" />
            <span>Unduh CSV Nilai</span>
          </button>

          {session.status === 'waiting' && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={updatingStatus}
              onClick={() => handleStatusChange('start')}
            >
              {updatingStatus ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <Play size={16} aria-hidden="true" />
              )}
              <span>Mulai Kuis Sekarang</span>
            </button>
          )}

          {session.status === 'active' && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={updatingStatus}
              onClick={() => handleStatusChange('end')}
            >
              <Square size={15} aria-hidden="true" />
              <span>Akhiri Sesi</span>
            </button>
          )}

          {session.status === 'ended' && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={updatingStatus}
              onClick={() => handleStatusChange('reopen')}
            >
              <RefreshCw size={15} aria-hidden="true" />
              <span>Buka Kembali Sesi</span>
            </button>
          )}
        </div>
      </section>

      {/* Big Join Code & QR Card for Classroom Projector */}
      <section className="panel row-between">
        <div className="stack-sm">
          <span className="text-sm text-muted">
            Instruksikan siswa membuka <strong>{joinUrl.replace(/\?.*$/, '')}</strong> lalu masukkan kode:
          </span>
          <div className="row-wrap">
            <span className="code-mono">{formatJoinCode(session.code)}</span>
            <button type="button" className="btn btn-secondary" onClick={handleCopyLink}>
              {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              <span>{copied ? 'Tautan Tersalin' : 'Salin Tautan Langsung'}</span>
            </button>
          </div>
          {session.status === 'waiting' && (
            <p className="text-xs text-muted">
              Siswa yang sudah masuk sedang menunggu di layar Lobby. Klik tombol Mulai Kuis Sekarang bila seluruh siswa sudah bergabung.
            </p>
          )}
        </div>

        {qrDataUrl && (
          <div className="row-tight">
            <img
              src={qrDataUrl}
              alt={`Kode QR untuk sesi ${session.code}`}
              width="124"
              height="124"
            />
          </div>
        )}
      </section>

      {/* Real-time Session Stats */}
      <section className="stat-row" aria-label="Statistik sesi langsung">
        <div className="stat-cell">
          <span className="stat-value">{session.participants.length}</span>
          <span className="stat-label">Siswa bergabung</span>
        </div>
        <div className="stat-cell">
          <span className="stat-value">
            {finishedCount} / {session.participants.length}
          </span>
          <span className="stat-label">Selesai mengumpulkan</span>
        </div>
        <div className="stat-cell">
          <span className="stat-value">{avgPercent}%</span>
          <span className="stat-label">Rata-rata nilai kelas</span>
        </div>
      </section>

      {/* Real-time Leaderboard & Student Responses */}
      <section className="stack-sm">
        <h2>Pantauan Siswa dan Papan Skor Langsung</h2>

        {session.participants.length === 0 ? (
          <div className="panel stack-xs">
            <h3>Belum ada siswa yang masuk</h3>
            <p className="text-sm text-muted">
              Daftar nama siswa akan muncul otomatis secara real-time begitu mereka memasukkan kode{' '}
              <strong className="num">{formatJoinCode(session.code)}</strong>.
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Peringkat</th>
                  <th>Nama siswa</th>
                  <th>Kelas / absen</th>
                  <th>Progres jawaban</th>
                  <th>Nilai (0-100)</th>
                  <th>Status</th>
                  <th>Detail & koreksi</th>
                </tr>
              </thead>
              <tbody>
                {session.participants.map((p, index) => {
                  const pct = p.maxScore > 0 ? Math.round((p.score / p.maxScore) * 100) : 0;
                  const hasUngradedEssay = p.responses.some((r) => r.needsManualGrade);
                  return (
                    <tr key={p.id}>
                      <td data-label="Peringkat" className="num font-bold">#{index + 1}</td>
                      <td data-label="Nama siswa" className="font-bold">{p.studentName}</td>
                      <td data-label="Kelas / absen">{p.studentClass || '-'}</td>
                      <td data-label="Progres" className="num">
                        {p.answeredCount} / {session.questions.length} soal
                      </td>
                      <td data-label="Nilai akhir" className="num">
                        <strong>{pct}</strong>{' '}
                        <span className="text-xs text-muted">
                          ({p.score}/{p.maxScore} poin)
                        </span>
                      </td>
                      <td data-label="Status">
                        <div className="row-tight">
                          {p.status === 'finished' ? (
                            <span className="badge badge-success">Selesai</span>
                          ) : p.status === 'working' ? (
                            <span className="badge badge-accent">Mengerjakan</span>
                          ) : (
                            <span className="badge badge-warn">Di Lobby</span>
                          )}
                          {hasUngradedEssay && (
                            <span className="badge badge-warn">Perlu Nilai Esai</span>
                          )}
                        </div>
                      </td>
                      <td data-label="Koreksi">
                        <button
                          type="button"
                          className="btn btn-subtle"
                          onClick={() => {
                            setSelectedParticipantId(p.id);
                            detailDialogRef.current?.showModal();
                          }}
                        >
                          <Eye size={15} aria-hidden="true" />
                          <span>Lihat Jawaban</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <dialog ref={detailDialogRef} className="modal-dialog" aria-labelledby="student-detail-title">
        {selectedStudent && (
          <div className="stack-md">
            <div className="row-between">
              <div className="stack-xs">
                <h2 id="student-detail-title">
                  Jawaban {selectedStudent.studentName}
                </h2>
                <span className="text-xs text-muted">
                  Kelas: {selectedStudent.studentClass || '-'} | Skor saat ini:{' '}
                  {selectedStudent.score} dari {selectedStudent.maxScore} poin
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => detailDialogRef.current?.close()}
              >
                Tutup
              </button>
            </div>

            <div className="hairline-stack">
              {session.questions.map((q, qIdx) => {
                const resp = selectedStudent.responses.find((r) => r.questionId === q.id);
                let formattedAnswer = 'Belum dijawab';
                if (resp?.answer) {
                  if (q.type === 'mcq') {
                    const idx = Number.parseInt(resp.answer, 10);
                    const letter = ['A', 'B', 'C', 'D', 'E'][idx] || '';
                    formattedAnswer = `${letter}. ${q.options?.[idx] || resp.answer}`;
                  } else {
                    formattedAnswer = resp.answer;
                  }
                }

                let formattedKey = String(q.correctAnswer ?? '-');
                if (q.type === 'mcq') {
                  const kIdx = Number.parseInt(q.correctAnswer, 10);
                  const letter = ['A', 'B', 'C', 'D', 'E'][kIdx] || '';
                  if (Number.isFinite(kIdx) && q.options?.[kIdx] !== undefined) {
                    formattedKey = `${letter}. ${q.options[kIdx]}`;
                  }
                } else if (q.type === 'short') {
                  formattedKey = String(q.correctAnswer || '-').split('|')[0].trim();
                }

                return (
                  <div key={q.id} className="stack-xs">
                    <div className="row-between">
                      <span className="text-sm font-bold">
                        Soal {qIdx + 1} ({q.type === 'essay' ? 'Esai' : q.type === 'short' ? 'Isian' : q.type === 'tf' ? 'Benar/Salah' : 'PG'}, maks {q.points} poin)
                      </span>
                      {resp ? (
                        resp.needsManualGrade ? (
                          <span className="badge badge-warn">Menunggu Koreksi Guru</span>
                        ) : (q.type === 'essay' || q.type === 'short') && !resp.checked && selectedStudent.status !== 'finished' ? (
                          <span className="badge badge-warn">Sedang mengetik / Draf</span>
                        ) : resp.isCorrect ? (
                          <span className="badge badge-success">
                            Benar (+{resp.pointsAwarded} poin)
                          </span>
                        ) : (
                          <span className="badge badge-error">
                            Salah ({resp.pointsAwarded} poin)
                          </span>
                        )
                      ) : (
                        <span className="badge">Kosong</span>
                      )}
                    </div>

                    <RichQuestionText text={q.stem} />

                    <div className="well stack-xs">
                      <span className="text-xs text-muted">
                        Jawaban siswa:{' '}
                        <strong>
                          <RichQuestionText text={formattedAnswer} inlineOnly />
                        </strong>
                      </span>
                      <span className="text-xs text-muted">
                        Kunci jawaban:{' '}
                        <strong>
                          <RichQuestionText text={formattedKey} inlineOnly />
                        </strong>
                      </span>
                      {q.explanation && (
                        <p className="text-xs text-muted">Pembahasan: {q.explanation}</p>
                      )}
                    </div>

                    {resp && (
                      <div className="row-wrap">
                        <span className="text-xs text-muted">Beri / ubah poin manual:</span>
                        {(q.points <= 5
                          ? Array.from({ length: q.points + 1 }, (_, n) => n)
                          : q.points === 8
                          ? [0, 2, 4, 6, 8]
                          : [0, Math.round(q.points * 0.5), Math.round(q.points * 0.75), q.points]
                        ).map((ptVal) => (
                          <button
                            key={ptVal}
                            type="button"
                            className="btn btn-subtle"
                            disabled={gradingId === resp.id}
                            onClick={() => handleAwardPoints(resp.id, ptVal)}
                          >
                            {ptVal} poin
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </dialog>
    </main>
  );
}
