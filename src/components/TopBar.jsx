import React, { useState, useEffect } from 'react';
import { BookOpen, Lock, LogOut, Menu, Play, Settings, X } from 'lucide-react';
import { clearTeacherSession, navigate, useTeacherAuth } from '../utils/api.js';

export function TopBar({ pathname }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { isAuthenticated } = useTeacherAuth();

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  const go = (e, path) => {
    e.preventDefault();
    setMenuOpen(false);
    navigate(path);
  };

  const handleLogout = () => {
    clearTeacherSession();
    setMenuOpen(false);
    navigate('/login-guru');
  };

  const isGuru = pathname.startsWith('/guru') && !pathname.startsWith('/guru/pengaturan');
  const isSettings = pathname.startsWith('/guru/pengaturan');
  const isLogin = pathname.startsWith('/login-guru');
  const isJoin = pathname === '/' || pathname.startsWith('/join') || pathname.startsWith('/main');

  return (
    <header className="top-bar">
      <div className="top-bar-inner">
        <a
          href="/"
          onClick={(e) => go(e, '/')}
          className="brand-link"
          aria-label="Beranda BagoesQuiz"
        >
          <svg
            width="24"
            height="20"
            viewBox="0 0 24 20"
            fill="none"
            aria-hidden="true"
            className="brand-bars"
          >
            <path d="M2 18L5.5 4H9.5L6 18H2Z" fill="currentColor" />
            <path d="M8.5 18L12 2H16L12.5 18H8.5Z" fill="currentColor" />
            <path d="M15 18L17.5 7H21.5L19 18H15Z" fill="currentColor" />
          </svg>
          <span>BagoesQuiz</span>
        </a>

        <button
          type="button"
          className="mobile-menu-toggle"
          aria-expanded={menuOpen}
          aria-controls="primary-navigation"
          aria-label={menuOpen ? 'Tutup menu navigasi' : 'Buka menu navigasi'}
          onClick={() => setMenuOpen((v) => !v)}
        >
          {menuOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
          <span>Menu</span>
        </button>

        <nav
          id="primary-navigation"
          className={`top-nav ${menuOpen ? 'is-open' : ''}`}
          aria-label="Navigasi utama"
        >
          <a
            href="/join"
            onClick={(e) => go(e, '/join')}
            className={`top-nav-link ${isJoin ? 'is-active' : ''}`}
            aria-current={isJoin ? 'page' : undefined}
          >
            <Play size={16} aria-hidden="true" />
            <span>Masuk Kode Siswa</span>
          </a>

          {isAuthenticated ? (
            <>
              <a
                href="/guru"
                onClick={(e) => go(e, '/guru')}
                className={`top-nav-link ${isGuru ? 'is-active' : ''}`}
                aria-current={isGuru ? 'page' : undefined}
              >
                <BookOpen size={16} aria-hidden="true" />
                <span>Dashboard Guru</span>
              </a>

              <a
                href="/guru/pengaturan"
                onClick={(e) => go(e, '/guru/pengaturan')}
                className={`top-nav-link ${isSettings ? 'is-active' : ''}`}
                aria-current={isSettings ? 'page' : undefined}
              >
                <Settings size={16} aria-hidden="true" />
                <span>Pengaturan</span>
              </a>

              <button
                type="button"
                onClick={handleLogout}
                className="top-nav-link"
              >
                <LogOut size={16} aria-hidden="true" />
                <span>Keluar</span>
              </button>
            </>
          ) : (
            <a
              href="/login-guru"
              onClick={(e) => go(e, '/login-guru')}
              className={`top-nav-link ${isLogin || isGuru || isSettings ? 'is-active' : ''}`}
              aria-current={isLogin ? 'page' : undefined}
            >
              <Lock size={16} aria-hidden="true" />
              <span>Login Guru</span>
            </a>
          )}
        </nav>
      </div>
    </header>
  );
}
