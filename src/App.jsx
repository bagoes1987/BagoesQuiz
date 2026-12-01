import React from 'react';
import { TopBar } from './components/TopBar.jsx';
import { StudentJoin } from './views/StudentJoin.jsx';
import { StudentQuizArena } from './views/StudentQuizArena.jsx';
import { TeacherLogin } from './views/TeacherLogin.jsx';
import { TeacherDashboard } from './views/TeacherDashboard.jsx';
import { QuizStudio } from './views/QuizStudio.jsx';
import { TeacherSessionHost } from './views/TeacherSessionHost.jsx';
import { TeacherSettings } from './views/TeacherSettings.jsx';
import { useLocationState, useTeacherAuth } from './utils/api.js';

export function App() {
  const { pathname, search } = useLocationState();
  const { isAuthenticated } = useTeacherAuth();

  let screen = null;

  if (pathname === '/' || pathname === '/join') {
    screen = <StudentJoin search={search} />;
  } else if (pathname.startsWith('/main/')) {
    const token = decodeURIComponent(pathname.slice('/main/'.length));
    screen = <StudentQuizArena token={token} />;
  } else if (pathname.startsWith('/login-guru')) {
    const params = new URLSearchParams(search || '');
    const nextUrl = params.get('next') || '/guru';
    screen = isAuthenticated ? (
      <TeacherDashboard search="" />
    ) : (
      <TeacherLogin redirectTo={nextUrl} />
    );
  } else if (pathname.startsWith('/guru')) {
    if (!isAuthenticated) {
      screen = <TeacherLogin redirectTo={`${pathname}${search || ''}`} />;
    } else if (pathname === '/guru') {
      screen = <TeacherDashboard search={search} />;
    } else if (pathname.startsWith('/guru/kuis/')) {
      const quizId = decodeURIComponent(pathname.slice('/guru/kuis/'.length));
      screen = <QuizStudio quizId={quizId} />;
    } else if (pathname.startsWith('/guru/sesi/')) {
      const code = decodeURIComponent(pathname.slice('/guru/sesi/'.length));
      screen = <TeacherSessionHost code={code} />;
    } else if (pathname.startsWith('/guru/pengaturan')) {
      screen = <TeacherSettings />;
    } else {
      screen = <TeacherDashboard search={search} />;
    }
  } else {
    screen = <StudentJoin search={search} />;
  }

  return (
    <div className="app-shell">
      <TopBar pathname={pathname} />
      {screen}
    </div>
  );
}
