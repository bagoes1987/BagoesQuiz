import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  Camera,
  Copy,
  Edit3,
  ExternalLink,
  FilePlus2,
  Loader2,
  Play,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  Settings,
  Trash2,
  Users
} from 'lucide-react';
import {
  apiRequest,
  formatJoinCode,
  getLocalQuizBackups,
  navigate,
  removeQuizBackupLocally,
  saveQuizBackupLocally,
  saveSessionBackupLocally,
  useUndoAction
} from '../utils/api.js';

export function TeacherDashboard({ search }) {
  const params = new URLSearchParams(search || '');
  const activeTab = params.get('tab') === 'sesi' ? 'sesi' : 'soal';
  const initialFilter = params.get('q') || '';

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [quizzes, setQuizzes] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [sysInfo, setSysInfo] = useState(null);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [filterText, setFilterText] = useState(initialFilter);
  const [creating, setCreating] = useState(false);

  // Launch session modal state
  const dialogRef = useRef(null);
  const [launchQuiz, setLaunchQuiz] = useState(null);
  const [launchMode, setLaunchMode] = useState(
    () => localStorage.getItem('bq_launch_mode') || 'live'
  );
  const [shuffleQuestions, setShuffleQuestions] = useState(false);
  const [showReview, setShowReview] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState('');

  const { undoItem, triggerUndoable, clearUndo } = useUndoAction();

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const localBackups = getLocalQuizBackups();
      if (localBackups.length > 0) {
        await apiRequest('/api/quizzes/sync', {
          method: 'POST',
          body: { quizzes: localBackups }
        }).catch(() => null);
      }

      const [qList, sList, info] = await Promise.all([
        apiRequest('/api/quizzes'),
        apiRequest('/api/sessions'),
        apiRequest('/api/system-info')
      ]);
      setQuizzes(qList);
      setSessions(sList);
      setSysInfo(info);
      if (info?.recommendedJoinBase) {
        const qr = await apiRequest(
          `/api/qr?text=${encodeURIComponent(`${info.recommendedJoinBase}/join`)}`
        ).catch(() => null);
        if (qr?.dataUrl) setQrDataUrl(qr.dataUrl);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const setTab = (tab) => {
    const next = new URLSearchParams(window.location.search);
    next.set('tab', tab);
    navigate(`/guru?${next.toString()}`, { replace: true });
  };

  const handleFilterChange = (val) => {
    setFilterText(val);
    const next = new URLSearchParams(window.location.search);
    if (val.trim()) next.set('q', val);
    else next.delete('q');
    window.history.replaceState({}, '', `/guru?${next.toString()}`);
  };

  const handleCreateQuiz = async (modeType = 'manual') => {
    setCreating(true);
    setError('');
    try {
      const defaultTitle =
        modeType === 'notes'
          ? 'Kuis dari Foto Catatan Materi'
          : modeType === 'scan'
          ? 'Soal Hasil Scan Baru'
          : 'Paket Soal Baru';
      const created = await apiRequest('/api/quizzes', {
        method: 'POST',
        body: {
          title: defaultTitle,
          subject: 'Umum',
          grade: 'SD Kelas 2'
        }
      });
      const suffix =
        modeType === 'notes'
          ? '?fokus=catatan'
          : modeType === 'scan'
          ? '?fokus=scan'
          : '';
      navigate(`/guru/kuis/${created.id}${suffix}`);
    } catch (err) {
      setError(err.message);
      setCreating(false);
    }
  };

  const handleDuplicate = async (quizId) => {
    try {
      const copy = await apiRequest(`/api/quizzes/${quizId}/duplicate`, { method: 'POST' });
      setQuizzes((prev) => [
        {
          ...copy,
          questionCount: copy.questions.length,
          scanCount: 0,
          sessionCount: 0
        },
        ...prev
      ]);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDelete = async (quiz) => {
    try {
      await apiRequest(`/api/quizzes/${quiz.id}`, { method: 'DELETE' });
      removeQuizBackupLocally(quiz.id);
      setQuizzes((prev) => prev.filter((q) => q.id !== quiz.id));
      triggerUndoable(`Paket "${quiz.title}" dihapus.`, async () => {
        const restored = await apiRequest(`/api/quizzes/${quiz.id}/restore`, { method: 'POST' });
        saveQuizBackupLocally(restored);
        await loadAll();
        clearUndo();
      });
    } catch (err) {
      setError(err.message);
    }
  };

  const openLaunchDialog = (quiz) => {
    setLaunchQuiz(quiz);
    setLaunchMode(localStorage.getItem('bq_launch_mode') || 'live');
    setShuffleQuestions(false);
    setShowReview(true);
    setLaunchError('');
    dialogRef.current?.showModal();
  };

  const handleConfirmLaunch = async (e) => {
    e.preventDefault();
    if (!launchQuiz) return;
    setLaunching(true);
    setLaunchError('');
    try {
      const snapshot = getLocalQuizBackups().find((b) => b.id === launchQuiz.id) || null;
      const created = await apiRequest('/api/sessions', {
        method: 'POST',
        body: {
          quizId: launchQuiz.id,
          quizSnapshot: snapshot,
          mode: launchMode,
          shuffleQuestions,
          showReview
        }
      });
      saveSessionBackupLocally(created);
      dialogRef.current?.close();
      navigate(`/guru/sesi/${created.code}`);
    } catch (err) {
      setLaunchError(err.message);
    } finally {
      setLaunching(false);
    }
  };

  const filteredQuizzes = quizzes.filter((q) => {
    if (!filterText.trim()) return true;
    const needle = filterText.toLowerCase();
    return (
      q.title.toLowerCase().includes(needle) ||
      q.subject.toLowerCase().includes(needle) ||
      q.grade.toLowerCase().includes(needle)
    );
  });

  const totalQuestions = quizzes.reduce((sum, q) => sum + (q.questionCount || 0), 0);

  return (
    <main className="main-area stack-lg">
      <section className="row-between">
        <div className="stack-xs">
          <h1>Dashboard Guru</h1>
          <p className="text-muted">
            Unggah foto atau scan lembar soal, sunting butir pertanyaan, dan bagikan kode kuis ke siswa.
          </p>
        </div>

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-subtle"
            disabled={creating}
            onClick={() => handleCreateQuiz('manual')}
          >
            <FilePlus2 size={16} aria-hidden="true" />
            <span>Ketik Manual</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            disabled={creating}
            onClick={() => handleCreateQuiz('scan')}
          >
            <Camera size={16} aria-hidden="true" />
            <span>Salin Lembar Soal</span>
          </button>

          <button
            type="button"
            className="btn btn-primary"
            disabled={creating}
            onClick={() => handleCreateQuiz('notes')}
          >
            {creating ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : (
              <Camera size={16} aria-hidden="true" />
            )}
            <span>Buat dari Catatan</span>
          </button>
        </div>
      </section>

      {error && (
        <div className="status-banner is-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-secondary" onClick={loadAll}>
            Muat Ulang
          </button>
        </div>
      )}

      {loading ? (
        <div className="stack-md" aria-busy="true" aria-label="Memuat data dashboard guru">
          <div className="skeleton-block" />
          <div className="skeleton-block" />
          <div className="skeleton-block" />
        </div>
      ) : (
        <>
          <section className="stat-row" aria-label="Ringkasan data ruang guru">
            <div className="stat-cell">
              <span className="stat-value">{quizzes.length}</span>
              <span className="stat-label">Paket soal tersimpan</span>
            </div>
            <div className="stat-cell">
              <span className="stat-value">{totalQuestions}</span>
              <span className="stat-label">Total butir pertanyaan</span>
            </div>
            <div className="stat-cell">
              <span className="stat-value">{sessions.length}</span>
              <span className="stat-label">Sesi kuis dibuat</span>
            </div>
          </section>

          {sysInfo && (
            <section className="panel row-between">
              <div className="stack-xs">
                <h2>Akses Perangkat Siswa dan Status AI</h2>
                <p className="text-sm text-muted">
                  Siswa pada jaringan Wi-Fi yang sama dapat membuka alamat{' '}
                  <strong className="num">{sysInfo.recommendedJoinBase}/join</strong> di ponsel atau laptop mereka.
                </p>
                <div className="row-wrap">
                  {sysInfo.hasGeminiKey ? (
                    <span className="badge badge-success">
                      Gemini AI aktif ({sysInfo.geminiModel})
                    </span>
                  ) : (
                    <span className="badge badge-warn">
                      API Key Gemini belum diisi (OCR lokal tetap aktif)
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn btn-subtle"
                    onClick={() => navigate('/guru/pengaturan')}
                  >
                    <Settings size={15} aria-hidden="true" />
                    <span>Atur API Key & Jaringan</span>
                  </button>
                </div>
              </div>

              {qrDataUrl && (
                <div className="row-tight">
                  <img
                    src={qrDataUrl}
                    alt="Kode QR halaman masuk siswa"
                    width="88"
                    height="88"
                  />
                  <div className="stack-xs">
                    <span className="text-xs font-bold">Scan halaman masuk</span>
                    <span className="text-xs text-muted">{sysInfo.recommendedJoinBase}/join</span>
                  </div>
                </div>
              )}
            </section>
          )}

          <section className="stack-md">
            <div className="row-between">
              <div className="tab-strip" role="tablist" aria-label="Pilih tampilan data">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'soal'}
                  className={`tab-btn ${activeTab === 'soal' ? 'is-active' : ''}`}
                  onClick={() => setTab('soal')}
                >
                  Paket Soal ({quizzes.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'sesi'}
                  className={`tab-btn ${activeTab === 'sesi' ? 'is-active' : ''}`}
                  onClick={() => setTab('sesi')}
                >
                  Sesi & Nilai Siswa ({sessions.length})
                </button>
              </div>

              {activeTab === 'soal' && (
                <div className="field search-field">
                  <label htmlFor="quiz-search" className="visually-hidden">
                    Cari paket soal
                  </label>
                  <input
                    id="quiz-search"
                    name="q"
                    type="search"
                    className="input"
                    placeholder="Cari judul atau mapel"
                    value={filterText}
                    onChange={(e) => handleFilterChange(e.target.value)}
                  />
                </div>
              )}
            </div>

            {activeTab === 'soal' ? (
              filteredQuizzes.length === 0 ? (
                <div className="panel stack-sm">
                  <h2>Belum ada paket soal yang cocok</h2>
                  <p className="text-sm text-muted">
                    Mulai dengan memotret lembar soal cetak atau mengetik butir pertanyaan baru.
                  </p>
                  <div className="row-wrap">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => handleCreateQuiz(true)}
                    >
                      <Plus size={16} aria-hidden="true" />
                      <span>Buat Paket Soal Pertama</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Judul paket soal</th>
                        <th>Mata pelajaran & kelas</th>
                        <th>Jumlah soal</th>
                        <th>Halaman scan</th>
                        <th>Aksi</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredQuizzes.map((quiz) => (
                        <tr key={quiz.id}>
                          <td data-label="Judul paket">
                            <div className="stack-xs">
                              <span className="font-bold">{quiz.title}</span>
                              {quiz.description && (
                                <span className="text-xs text-muted">{quiz.description}</span>
                              )}
                            </div>
                          </td>
                          <td data-label="Mapel & kelas">
                            <span className="badge">{quiz.subject}</span>{' '}
                            <span className="text-xs text-muted">{quiz.grade}</span>
                          </td>
                          <td data-label="Jumlah soal" className="num">{quiz.questionCount} soal</td>
                          <td data-label="Halaman scan" className="num">{quiz.scanCount} foto</td>
                          <td data-label="Aksi">
                            <div className="row-tight">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => openLaunchDialog(quiz)}
                              >
                                <Play size={15} aria-hidden="true" />
                                <span>Mulai Kuis</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-subtle"
                                onClick={() => navigate(`/guru/kuis/${quiz.id}`)}
                              >
                                <Edit3 size={15} aria-hidden="true" />
                                <span>Edit / Scan</span>
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                title="Duplikasi paket soal"
                                aria-label={`Duplikasi ${quiz.title}`}
                                onClick={() => handleDuplicate(quiz.id)}
                              >
                                <Copy size={15} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                title="Hapus paket soal"
                                aria-label={`Hapus ${quiz.title}`}
                                onClick={() => handleDelete(quiz)}
                              >
                                <Trash2 size={15} aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : sessions.length === 0 ? (
              <div className="panel stack-sm">
                <h2>Belum ada sesi pengerjaan siswa</h2>
                <p className="text-sm text-muted">
                  Pilih salah satu paket soal lalu tekan tombol Mulai Kuis untuk menerbitkan kode 6 digit bagi siswa.
                </p>
                <div className="row-wrap">
                  <button type="button" className="btn btn-secondary" onClick={() => setTab('soal')}>
                    Lihat Daftar Paket Soal
                  </button>
                </div>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Kode kuis</th>
                      <th>Paket soal</th>
                      <th>Mode</th>
                      <th>Status</th>
                      <th>Peserta</th>
                      <th>Aksi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((ses) => (
                      <tr key={ses.id}>
                        <td data-label="Kode kuis" className="num font-bold">{formatJoinCode(ses.code)}</td>
                        <td data-label="Paket soal">{ses.title}</td>
                        <td data-label="Mode">
                          <span className="badge">
                            {ses.mode === 'homework' ? 'Tugas Mandiri' : 'Live Kelas'}
                          </span>
                        </td>
                        <td data-label="Status">
                          {ses.status === 'active' && (
                            <span className="badge badge-success">Berlangsung</span>
                          )}
                          {ses.status === 'waiting' && (
                            <span className="badge badge-warn">Menunggu di Lobby</span>
                          )}
                          {ses.status === 'ended' && <span className="badge">Selesai</span>}
                        </td>
                        <td data-label="Peserta" className="num">
                          <span className="row-tight">
                            <Users size={14} aria-hidden="true" />
                            <span>{ses.participantCount} siswa</span>
                          </span>
                        </td>
                        <td data-label="Aksi">
                          <div className="row-tight">
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => navigate(`/guru/sesi/${ses.code}`)}
                            >
                              <ExternalLink size={15} aria-hidden="true" />
                              <span>Kontrol & Nilai</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {undoItem && (
        <div className="undo-bar" role="status">
          <span className="text-sm">{undoItem.label}</span>
          <button type="button" className="btn btn-on-plum" onClick={undoItem.onUndo}>
            <RotateCcw size={15} aria-hidden="true" />
            <span>Urungkan</span>
          </button>
        </div>
      )}

      <dialog ref={dialogRef} className="modal-dialog" aria-labelledby="launch-dialog-title">
        <form onSubmit={handleConfirmLaunch} className="stack-md">
          <div className="stack-xs">
            <h2 id="launch-dialog-title">Terbitkan Sesi Kuis untuk Siswa</h2>
            <p className="text-sm text-muted">
              Paket: <strong>{launchQuiz?.title}</strong> ({launchQuiz?.questionCount || 0} soal)
            </p>
          </div>

          {launchError && (
            <div className="status-banner is-error" role="alert">
              <span>{launchError}</span>
            </div>
          )}

          <div className="field">
            <label htmlFor="session-mode" className="field-label">
              Mode pelaksanaan
            </label>
            <select
              id="session-mode"
              name="mode"
              className="select"
              value={launchMode}
              onChange={(e) => {
                setLaunchMode(e.target.value);
                try {
                  localStorage.setItem('bq_launch_mode', e.target.value);
                } catch {
                  // ignore
                }
              }}
            >
              <option value="live">
                Mode Live Kelas (Siswa kumpul di Lobby, mulai serentak saat Guru klik Mulai)
              </option>
              <option value="homework">
                Mode Tugas / Ujian Mandiri (Siswa langsung mengerjakan begitu memasukkan kode)
              </option>
            </select>
            <span className="field-helper">
              Kedua mode menghasilkan kode 6 digit dan rekap nilai otomatis.
            </span>
          </div>

          <div className="well stack-sm">
            <label className="row-tight">
              <input
                type="checkbox"
                checked={shuffleQuestions}
                onChange={(e) => setShuffleQuestions(e.target.checked)}
              />
              <span className="text-sm">Acak urutan nomor soal untuk setiap siswa</span>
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
              onClick={() => dialogRef.current?.close()}
            >
              Batal
            </button>
            <button type="submit" className="btn btn-primary" disabled={launching}>
              {launching ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <QrCode size={16} aria-hidden="true" />
              )}
              <span>Buat Kode 6 Digit</span>
            </button>
          </div>
        </form>
      </dialog>
    </main>
  );
}
