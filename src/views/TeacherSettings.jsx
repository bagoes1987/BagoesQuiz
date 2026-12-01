import React, { useEffect, useState } from 'react';
import { ArrowLeft, KeyRound, Loader2, Lock, Save, ShieldCheck, Trash2 } from 'lucide-react';
import {
  apiRequest,
  navigate,
  setLocalGeminiKey,
  setTeacherToken
} from '../utils/api.js';

export function TeacherSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [teacherName, setTeacherName] = useState('Guru');
  const [geminiModel, setGeminiModel] = useState('gemini-2.5-flash');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [maskedKey, setMaskedKey] = useState('');
  const [publicBaseUrl, setPublicBaseUrl] = useState('');

  const [statusMsg, setStatusMsg] = useState({ type: '', text: '' });
  const [testMsg, setTestMsg] = useState({ type: '', text: '' });

  // Password change state
  const [activeUsername, setActiveUsername] = useState('bagoes');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [updatingPass, setUpdatingPass] = useState(false);
  const [passMsg, setPassMsg] = useState({ type: '', text: '' });

  useEffect(() => {
    (async () => {
      try {
        const [data, me] = await Promise.all([
          apiRequest('/api/settings'),
          apiRequest('/api/auth/me')
        ]);
        setTeacherName(data.teacherName || 'Guru');
        setGeminiModel(data.geminiModel || 'gemini-2.5-flash');
        setHasSavedKey(Boolean(data.hasGeminiKey));
        setMaskedKey(data.maskedGeminiKey || '');
        setPublicBaseUrl(data.publicBaseUrl || '');
        if (me?.username) {
          setActiveUsername(me.username);
          setNewUsername(me.username);
        }
      } catch (err) {
        setStatusMsg({ type: 'error', text: err.message });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setStatusMsg({ type: '', text: '' });
    try {
      const updated = await apiRequest('/api/settings', {
        method: 'PUT',
        body: {
          teacherName,
          geminiModel,
          geminiApiKey: apiKeyInput.trim() || undefined,
          publicBaseUrl
        }
      });
      if (apiKeyInput.trim()) {
        setLocalGeminiKey(apiKeyInput.trim());
      }
      setHasSavedKey(Boolean(updated.hasGeminiKey || apiKeyInput.trim()));
      setMaskedKey(updated.maskedGeminiKey || '');
      setApiKeyInput('');
      setStatusMsg({
        type: 'success',
        text: 'Pengaturan AI dan jaringan berhasil disimpan.'
      });
    } catch (err) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    setSaving(true);
    try {
      setLocalGeminiKey('');
      const updated = await apiRequest('/api/settings', {
        method: 'PUT',
        body: { clearKey: true }
      });
      setHasSavedKey(Boolean(updated.hasGeminiKey));
      setMaskedKey('');
      setTestMsg({ type: '', text: '' });
      setStatusMsg({ type: 'info', text: 'API Key Gemini dihapus.' });
    } catch (err) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleTestKey = async () => {
    setTesting(true);
    setTestMsg({ type: '', text: '' });
    try {
      const res = await apiRequest('/api/settings/test-gemini', {
        method: 'POST',
        body: {
          geminiApiKey: apiKeyInput.trim() || undefined,
          geminiModel
        }
      });
      setTestMsg({
        type: 'success',
        text: `Koneksi ke Google Gemini berhasil diverifikasi menggunakan model ${res.model}.`
      });
    } catch (err) {
      setTestMsg({ type: 'error', text: err.message });
    } finally {
      setTesting(false);
    }
  };

  const handleUpdatePassword = async (e) => {
    e.preventDefault();
    setPassMsg({ type: '', text: '' });
    if (!currentPassword || !newPassword) {
      setPassMsg({ type: 'error', text: 'Isi kata sandi saat ini dan kata sandi baru.' });
      return;
    }
    setUpdatingPass(true);
    try {
      const res = await apiRequest('/api/auth/password', {
        method: 'PUT',
        body: {
          currentPassword,
          newUsername: newUsername.trim() || activeUsername,
          newPassword
        }
      });
      setActiveUsername(res.username);
      setTeacherToken(res.token);
      setCurrentPassword('');
      setNewPassword('');
      setPassMsg({ type: 'success', text: 'Username dan kata sandi Guru berhasil diperbarui.' });
    } catch (err) {
      setPassMsg({ type: 'error', text: err.message });
    } finally {
      setUpdatingPass(false);
    }
  };

  return (
    <main className="main-area stack-lg" style={{ maxWidth: '760px' }}>
      <div className="row-between">
        <div className="stack-xs">
          <h1>Pengaturan Guru dan Keamanan</h1>
          <p className="text-muted">
            Kelola Google Gemini Vision API, alamat kelas, dan kata sandi akses Dashboard Guru.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => navigate('/guru')}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Dashboard</span>
        </button>
      </div>

      {loading ? (
        <div className="skeleton-block" />
      ) : (
        <div className="stack-lg">
          <form onSubmit={handleSave} className="panel stack-md">
            {statusMsg.text && (
              <div
                className={`status-banner ${
                  statusMsg.type === 'error'
                    ? 'is-error'
                    : statusMsg.type === 'success'
                    ? 'is-success'
                    : 'is-info'
                }`}
                role="status"
              >
                <span>{statusMsg.text}</span>
              </div>
            )}

            <div className="stack-xs">
              <h2>1. Mesin AI Pembaca Foto Soal (Google Gemini Vision)</h2>
              <p className="text-sm text-muted">
                Anda dapat mengambil API Key gratis dari Google AI Studio (aistudio.google.com). Kunci tidak pernah dikirim ke layar siswa.
              </p>
            </div>

            {hasSavedKey && (
              <div className="well row-between">
                <div className="row-tight">
                  <ShieldCheck size={18} aria-hidden="true" />
                  <span className="text-sm">
                    API Key aktif: <strong className="num">{maskedKey || 'Tersimpan'}</strong>
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={saving}
                  onClick={handleClearKey}
                >
                  <Trash2 size={15} aria-hidden="true" />
                  <span>Hapus Kunci</span>
                </button>
              </div>
            )}

            <div className="field">
              <label htmlFor="gemini-key" className="field-label">
                {hasSavedKey ? 'Ganti Google Gemini API Key (opsional)' : 'Google Gemini API Key'}
              </label>
              <input
                id="gemini-key"
                name="geminiApiKey"
                type="password"
                autoComplete="off"
                className="input"
                placeholder="AIzaSy..."
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
              />
              <span className="field-helper">
                Tanpa API Key, Anda tetap bisa memakai fitur OCR Lokal dan Potong Gambar.
              </span>
            </div>

            <div className="two-col-grid">
              <div className="field">
                <label htmlFor="gemini-model" className="field-label">
                  Model Gemini Vision
                </label>
                <select
                  id="gemini-model"
                  name="geminiModel"
                  className="select"
                  value={geminiModel}
                  onChange={(e) => setGeminiModel(e.target.value)}
                >
                  <option value="gemini-2.5-flash">gemini-2.5-flash (Cepat & Akurat)</option>
                  <option value="gemini-2.5-pro">gemini-2.5-pro (Penalaran Rumus Kompleks)</option>
                  <option value="gemini-2.0-flash">gemini-2.0-flash (Alternatif Ringan)</option>
                </select>
                <span className="field-helper">Disarankan memakai gemini-2.5-flash.</span>
              </div>

              <div className="field">
                <label htmlFor="teacher-name" className="field-label">
                  Nama tampilan Guru
                </label>
                <input
                  id="teacher-name"
                  name="teacherName"
                  type="text"
                  className="input"
                  placeholder="Pak Bagoes"
                  value={teacherName}
                  onChange={(e) => setTeacherName(e.target.value)}
                />
                <span className="field-helper">Ditampilkan pada informasi sesi kelas.</span>
              </div>
            </div>

            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={testing || (!apiKeyInput.trim() && !hasSavedKey)}
                onClick={handleTestKey}
              >
                {testing ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : (
                  <KeyRound size={16} aria-hidden="true" />
                )}
                <span>Tes Koneksi Gemini</span>
              </button>

              {testMsg.text && (
                <span
                  className={`field-helper ${
                    testMsg.type === 'error' ? 'is-error' : 'is-success'
                  }`}
                >
                  {testMsg.text}
                </span>
              )}
            </div>

            <div className="hairline-top stack-sm">
              <h2>2. Alamat Publik Khusus (Opsional)</h2>
              <div className="field">
                <label htmlFor="public-url" className="field-label">
                  URL Publik / Domain Kustom (opsional)
                </label>
                <input
                  id="public-url"
                  name="publicBaseUrl"
                  type="url"
                  className="input"
                  placeholder="https://bagoesquizizz.vercel.app"
                  value={publicBaseUrl}
                  onChange={(e) => setPublicBaseUrl(e.target.value)}
                />
                <span className="field-helper">
                  Kosongkan agar sistem otomatis mendeteksi domain Vercel atau IP Wi-Fi lokal.
                </span>
              </div>
            </div>

            <div className="row-between hairline-top">
              <span className="text-xs text-muted">Perubahan langsung aktif setelah disimpan.</span>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : (
                  <Save size={16} aria-hidden="true" />
                )}
                <span>Simpan Pengaturan</span>
              </button>
            </div>
          </form>

          <form onSubmit={handleUpdatePassword} className="panel stack-md">
            <div className="stack-xs">
              <div className="row-tight">
                <Lock size={18} aria-hidden="true" />
                <h2>3. Keamanan Akun Login Guru</h2>
              </div>
              <p className="text-sm text-muted">
                Ubah username atau kata sandi Guru. Untuk server Vercel permanen, Anda juga dapat mengatur variabel <strong>TEACHER_USERNAME</strong> dan <strong>TEACHER_PASSWORD</strong> di pengaturan proyek Vercel.
              </p>
            </div>

            {passMsg.text && (
              <div
                className={`status-banner ${
                  passMsg.type === 'error' ? 'is-error' : 'is-success'
                }`}
                role="status"
              >
                <span>{passMsg.text}</span>
              </div>
            )}

            <div className="two-col-grid">
              <div className="field">
                <label htmlFor="sec-username" className="field-label">
                  Username Guru baru
                </label>
                <input
                  id="sec-username"
                  type="text"
                  className="input"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                />
                <span className="field-helper">Minimal 3 karakter.</span>
              </div>

              <div className="field">
                <label htmlFor="sec-cur-pass" className="field-label">
                  Kata sandi saat ini
                </label>
                <input
                  id="sec-cur-pass"
                  type="password"
                  autoComplete="current-password"
                  className="input"
                  placeholder="Kata sandi lama"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                />
                <span className="field-helper">Wajib diisi untuk verifikasi.</span>
              </div>
            </div>

            <div className="field">
              <label htmlFor="sec-new-pass" className="field-label">
                Kata sandi baru
              </label>
              <input
                id="sec-new-pass"
                type="password"
                autoComplete="new-password"
                className="input"
                placeholder="Minimal 6 karakter"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
              <span className="field-helper">Gunakan kombinasi huruf dan angka yang mudah Anda ingat.</span>
            </div>

            <div className="row-between hairline-top">
              <span className="text-xs text-muted">
                Username aktif saat ini: <strong>{activeUsername}</strong>
              </span>
              <button type="submit" className="btn btn-secondary" disabled={updatingPass}>
                {updatingPass ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : (
                  <Lock size={16} aria-hidden="true" />
                )}
                <span>Perbarui Sandi</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
