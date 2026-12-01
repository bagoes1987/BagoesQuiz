import React, { useState } from 'react';
import { Eye, EyeOff, Loader2, Lock, LogIn } from 'lucide-react';
import { apiRequest, navigate, setTeacherToken } from '../utils/api.js';

export function TeacherLogin({ redirectTo = '/guru' }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (!username.trim() || !password) {
      setError('Masukkan username dan kata sandi Guru terlebih dahulu.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: {
          username: username.trim(),
          password
        }
      });
      setTeacherToken(res.token);
      navigate(redirectTo || '/guru', { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="main-area" style={{ maxWidth: '480px' }}>
      <form onSubmit={handleSubmit} className="panel stack-md" noValidate>
        <div className="stack-xs">
          <div className="row-tight">
            <Lock size={20} aria-hidden="true" />
            <h1>Login Ruang Guru</h1>
          </div>
          <p className="text-sm text-muted">
            Halaman pengelolaan soal, kunci jawaban, dan rekap nilai dilindungi khusus untuk Guru.
          </p>
        </div>

        {error && (
          <div className="status-banner is-error" role="alert">
            <span>{error}</span>
          </div>
        )}

        <div className="field">
          <label htmlFor="teacher-username" className="field-label">
            Username Guru <span className="field-req">(wajib)</span>
          </label>
          <input
            id="teacher-username"
            name="username"
            type="text"
            autoComplete="username"
            aria-required="true"
            className="input"
            placeholder="bagoes"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
          <span className="field-helper">Gunakan akun Guru yang terdaftar.</span>
        </div>

        <div className="field">
          <label htmlFor="teacher-password" className="field-label">
            Kata sandi <span className="field-req">(wajib)</span>
          </label>
          <div className="row-tight" style={{ flexWrap: 'nowrap' }}>
            <input
              id="teacher-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              aria-required="true"
              className="input"
              placeholder="Masukkan kata sandi"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={showPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}
              onClick={() => setShowPassword((v) => !v)}
            >
              {showPassword ? (
                <EyeOff size={16} aria-hidden="true" />
              ) : (
                <Eye size={16} aria-hidden="true" />
              )}
            </button>
          </div>
          <span className="field-helper">
            Kata sandi dapat diubah kapan saja di menu Pengaturan Guru.
          </span>
        </div>

        <button type="submit" className="btn btn-primary btn-lg" disabled={submitting}>
          {submitting ? (
            <Loader2 size={18} className="spin" aria-hidden="true" />
          ) : (
            <LogIn size={18} aria-hidden="true" />
          )}
          <span>Masuk Ruang Guru</span>
        </button>

        <div className="hairline-top row-between">
          <span className="text-xs text-muted">Anda seorang siswa?</span>
          <button
            type="button"
            className="btn btn-subtle"
            onClick={() => navigate('/join')}
          >
            Ke Halaman Kode Siswa
          </button>
        </div>
      </form>
    </main>
  );
}
