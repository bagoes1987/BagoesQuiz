import React, { useEffect, useState } from 'react';
import { BookOpen, Camera, CheckCircle2, FileSpreadsheet, Loader2, LogIn } from 'lucide-react';
import { apiRequest, navigate } from '../utils/api.js';
import { soundEngine } from '../utils/soundEngine.js';

export function StudentJoin({ search }) {
  const params = new URLSearchParams(search || '');
  const presetCode = params.get('kode') || '';

  const [code, setCode] = useState(presetCode);
  const [studentName, setStudentName] = useState(
    () => localStorage.getItem('wq_student_name') || ''
  );
  const [studentClass, setStudentClass] = useState(
    () => localStorage.getItem('wq_student_class') || ''
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [recentToken, setRecentToken] = useState(
    () => localStorage.getItem('wq_last_token') || ''
  );
  const [recentTitle, setRecentTitle] = useState('');

  useEffect(() => {
    if (presetCode) setCode(presetCode);
  }, [presetCode]);

  useEffect(() => {
    if (!recentToken) return;
    apiRequest(`/api/student/session/${recentToken}`)
      .then((data) => {
        if (data?.session?.status !== 'ended' && data?.participant?.status !== 'finished') {
          setRecentTitle(`${data.session.title} (Kode ${data.session.code})`);
        } else {
          setRecentTitle('');
        }
      })
      .catch(() => {
        setRecentToken('');
        localStorage.removeItem('wq_last_token');
      });
  }, [recentToken]);

  const handleJoin = async (e) => {
    e.preventDefault();
    setError('');
    const cleanCode = code.replace(/\s+/g, '');
    if (!cleanCode) {
      setError('Masukkan kode kuis 6 digit dari Guru Anda.');
      return;
    }
    if (!studentName.trim()) {
      setError('Tuliskan nama lengkap Anda sebelum bergabung.');
      return;
    }

    // Unlock mobile Web Audio context directly inside user submit gesture
    soundEngine.ensureContext();
    setSubmitting(true);
    try {
      const savedTokenForCode = localStorage.getItem(`wq_tok_${cleanCode}`) || '';
      const payload = await apiRequest('/api/student/join', {
        method: 'POST',
        body: {
          code: cleanCode,
          studentName: studentName.trim(),
          studentClass: studentClass.trim(),
          existingToken: savedTokenForCode
        }
      });

      localStorage.setItem('wq_student_name', studentName.trim());
      localStorage.setItem('wq_student_class', studentClass.trim());
      localStorage.setItem(`wq_tok_${cleanCode}`, payload.token);
      localStorage.setItem('wq_last_token', payload.token);
      try {
        localStorage.setItem(`bq_arena_${payload.token}`, JSON.stringify(payload));
      } catch {
        // ignore storage quota
      }

      navigate(`/main/${payload.token}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      {/* Wayground-inspired Deep Plum Top Band */}
      <section className="plum-band">
        <div className="entry-grid">
          <div className="stack-md plum-copy">
            <h1>Ubah foto lembar soal menjadi kuis kelas dalam hitungan detik.</h1>
            <p className="lead">
              Guru cukup memotret kertas soal atau mengetik manual, lalu siswa langsung mengerjakan dari perangkat masing-masing menggunakan kode 6 digit.
            </p>
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-on-plum btn-lg"
                onClick={() => navigate('/guru')}
              >
                <Camera size={18} aria-hidden="true" />
                <span>Buka Ruang Guru</span>
              </button>
            </div>
          </div>

          {/* Student Join Card */}
          <form onSubmit={handleJoin} className="panel stack-md" noValidate>
            <div className="stack-xs">
              <h2>Masuk sebagai Siswa</h2>
              <p className="text-xs text-muted">
                Ketik kode kuis 6 digit yang ditampilkan oleh Guru Anda.
              </p>
            </div>

            {error && (
              <div className="status-banner is-error" role="alert">
                <span>{error}</span>
              </div>
            )}

            <div className="field">
              <label htmlFor="join-code" className="field-label">
                Kode kuis <span className="field-req">(wajib)</span>
              </label>
              <input
                id="join-code"
                name="code"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                aria-required="true"
                aria-invalid={Boolean(error && !code.trim())}
                className="input input-lg code-input"
                placeholder="749 201"
                maxLength={9}
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
              <span className="field-helper">Enam angka tanpa huruf.</span>
            </div>

            <div className="two-col-grid">
              <div className="field">
                <label htmlFor="student-name" className="field-label">
                  Nama lengkap <span className="field-req">(wajib)</span>
                </label>
                <input
                  id="student-name"
                  name="studentName"
                  type="text"
                  autoComplete="name"
                  aria-required="true"
                  className="input"
                  placeholder="Rizky Pratama"
                  value={studentName}
                  onChange={(e) => setStudentName(e.target.value)}
                />
                <span className="field-helper">Sesuai daftar absen kelas.</span>
              </div>

              <div className="field">
                <label htmlFor="student-class" className="field-label">
                  Kelas / nomor absen
                </label>
                <input
                  id="student-class"
                  name="studentClass"
                  type="text"
                  className="input"
                  placeholder="8A / 24"
                  value={studentClass}
                  onChange={(e) => setStudentClass(e.target.value)}
                />
                <span className="field-helper">Memudahkan rekap nilai Guru.</span>
              </div>
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-lg"
              disabled={submitting}
            >
              {submitting ? (
                <Loader2 size={18} className="spin" aria-hidden="true" />
              ) : (
                <LogIn size={18} aria-hidden="true" />
              )}
              <span>Gabung & Kerjakan Soal</span>
            </button>

            {recentTitle && recentToken && (
              <div className="well row-between">
                <span className="text-xs">
                  Sesi aktif belum selesai: <strong>{recentTitle}</strong>
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => navigate(`/main/${recentToken}`)}
                >
                  Lanjutkan
                </button>
              </div>
            )}
          </form>
        </div>
      </section>

      {/* Workflow Overview on Warm Cream Surface */}
      <main className="main-area stack-lg">
        <h2>Alur Kerja dari Kertas Cetak hingga Nilai Otomatis</h2>
        <div className="two-col-grid">
          <div className="panel stack-sm">
            <div className="row-tight">
              <Camera size={20} aria-hidden="true" />
              <h3>1. Foto atau Scan Lembar Soal</h3>
            </div>
            <p className="text-sm text-muted">
              Unggah foto buku paket, LKS, atau arsip soal cetak. Ekstrak teks dan kunci jawaban memakai Gemini Vision AI atau OCR lokal, lalu potong grafik dan bangun ruang langsung dengan fitur Smart Crop.
            </p>
          </div>

          <div className="panel stack-sm">
            <div className="row-tight">
              <BookOpen size={20} aria-hidden="true" />
              <h3>2. Ketik & Sunting Bebas 4 Jenis Soal</h3>
            </div>
            <p className="text-sm text-muted">
              Mendukung Pilihan Ganda, Benar / Salah, Isian Singkat otomatis, dan Esai. Seluruh teks hasil bacaan foto dapat diedit, ditambah soal manual, atau digeser urutannya kapan saja.
            </p>
          </div>

          <div className="panel stack-sm">
            <div className="row-tight">
              <CheckCircle2 size={20} aria-hidden="true" />
              <h3>3. Mode Live Kelas & Tugas Mandiri</h3>
            </div>
            <p className="text-sm text-muted">
              Jalankan kuis serentak melalui ruang tunggu Lobby lengkap dengan kode QR di proyektor kelas, atau buka sebagai ujian mandiri dengan urutan soal acak.
            </p>
          </div>

          <div className="panel stack-sm">
            <div className="row-tight">
              <FileSpreadsheet size={20} aria-hidden="true" />
              <h3>4. Penilaian Instan & Ekspor Excel</h3>
            </div>
            <p className="text-sm text-muted">
              Skor Pilihan Ganda, Benar / Salah, dan Isian Singkat dihitung seketika. Jawaban Esai dapat diberi poin langsung oleh Guru, lalu diunduh menjadi berkas CSV Excel.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
