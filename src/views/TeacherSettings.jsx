import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2, KeyRound, Loader2, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { apiRequest, navigate, setLocalGeminiKey } from '../utils/api.js';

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

  useEffect(() => {
    (async () => {
      try {
        const data = await apiRequest('/api/settings');
        setTeacherName(data.teacherName || 'Guru');
        setGeminiModel(data.geminiModel || 'gemini-2.5-flash');
        setHasSavedKey(Boolean(data.hasGeminiKey));
        setMaskedKey(data.maskedGeminiKey || '');
        setPublicBaseUrl(data.publicBaseUrl || '');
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
        text: 'Pengaturan berhasil disimpan.'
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
      setStatusMsg({ type: 'info', text: 'API Key Gemini dihapus dari penyimpanan server.' });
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

  return (
    <main className="main-area stack-lg" style={{ maxWidth: '760px' }}>
      <div className="row-between">
        <div className="stack-xs">
          <h1>Pengaturan AI dan Koneksi Kelas</h1>
          <p className="text-muted">
            Hubungkan Google Gemini Vision API untuk membaca foto soal secara akurat termasuk tulisan miring atau buram.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => navigate('/guru')}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Kembali ke Dashboard</span>
        </button>
      </div>

      {loading ? (
        <div className="skeleton-block" />
      ) : (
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
              Anda dapat mengambil API Key gratis dari Google AI Studio (aistudio.google.com). Kunci disimpan di server Guru dan tidak pernah dikirim ke peramban siswa.
            </p>
          </div>

          {hasSavedKey && (
            <div className="well row-between">
              <div className="row-tight">
                <ShieldCheck size={18} aria-hidden="true" />
                <span className="text-sm">
                  API Key tersimpan saat ini: <strong className="num">{maskedKey}</strong>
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
              Biarkan kosong bila ingin tetap memakai API Key yang sudah tersimpan. Tanpa API Key, Anda tetap bisa memakai OCR Lokal dan Potong Gambar.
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
              <span className="field-helper">Disarankan memakai gemini-2.5-flash untuk ekstraksi soal harian.</span>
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
                placeholder="Ibu Sari"
                value={teacherName}
                onChange={(e) => setTeacherName(e.target.value)}
              />
              <span className="field-helper">Ditampilkan pada ruang tunggu kuis siswa.</span>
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
            <h2>2. Alamat Publik untuk Siswa Beda Jaringan (Opsional)</h2>
            <div className="field">
              <label htmlFor="public-url" className="field-label">
                URL Publik / Tunnel (opsional)
              </label>
              <input
                id="public-url"
                name="publicBaseUrl"
                type="url"
                className="input"
                placeholder="https://kelas-anda.trycloudflare.com"
                value={publicBaseUrl}
                onChange={(e) => setPublicBaseUrl(e.target.value)}
              />
              <span className="field-helper">
                Kosongkan jika siswa mengakses lewat Wi-Fi sekolah yang sama. Isi jika Anda memakai layanan tunnel atau domain internet agar kode QR mengarah ke alamat publik tersebut.
              </span>
            </div>
          </div>

          <div className="row-between hairline-top">
            <span className="text-xs text-muted">
              Perubahan langsung berlaku untuk ekstraksi soal berikutnya.
            </span>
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
      )}
    </main>
  );
}
