import { useEffect, useState, useCallback, useRef } from 'react';

const GEMINI_LOCAL_KEY = 'bq_teacher_gemini_key';
const QUIZ_BACKUP_KEY = 'bq_quizzes_backup_v1';
const TEACHER_TOKEN_KEY = 'bq_teacher_auth_token';

export function getTeacherToken() {
  try {
    return localStorage.getItem(TEACHER_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setTeacherToken(token) {
  try {
    if (!token) localStorage.removeItem(TEACHER_TOKEN_KEY);
    else localStorage.setItem(TEACHER_TOKEN_KEY, token);
    window.dispatchEvent(new Event('bq-auth-change'));
  } catch {
    // ignore
  }
}

export function clearTeacherSession() {
  setTeacherToken('');
}

export function useTeacherAuth() {
  const [token, setToken] = useState(getTeacherToken);

  useEffect(() => {
    const sync = () => setToken(getTeacherToken());
    window.addEventListener('bq-auth-change', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('bq-auth-change', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  return { isAuthenticated: Boolean(token), token };
}

export function setLocalGeminiKey(key) {
  try {
    if (!key) localStorage.removeItem(GEMINI_LOCAL_KEY);
    else localStorage.setItem(GEMINI_LOCAL_KEY, key.trim());
  } catch {
    // ignore storage errors
  }
}

export function getLocalGeminiKey() {
  try {
    return localStorage.getItem(GEMINI_LOCAL_KEY) || '';
  } catch {
    return '';
  }
}

export function getLocalQuizBackups() {
  try {
    const raw = localStorage.getItem(QUIZ_BACKUP_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveQuizBackupLocally(quiz) {
  if (!quiz || !quiz.id) return;
  try {
    const list = getLocalQuizBackups().filter((q) => q.id !== quiz.id);
    // Only keep lightweight data URLs or URLs in localStorage backup
    const compact = {
      id: quiz.id,
      title: quiz.title,
      subject: quiz.subject,
      grade: quiz.grade,
      description: quiz.description,
      createdAt: quiz.createdAt,
      updatedAt: quiz.updatedAt,
      questions: (quiz.questions || []).map((q) => ({
        id: q.id,
        type: q.type,
        stem: q.stem,
        imageUrl: q.imageUrl && q.imageUrl.length < 300000 ? q.imageUrl : '',
        options: q.options || [],
        correctAnswer: q.correctAnswer,
        explanation: q.explanation,
        points: q.points,
        timeLimit: q.timeLimit
      }))
    };
    list.unshift(compact);
    localStorage.setItem(QUIZ_BACKUP_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {
    // ignore quota errors
  }
}

export function removeQuizBackupLocally(quizId) {
  try {
    const next = getLocalQuizBackups().filter((q) => q.id !== quizId);
    localStorage.setItem(QUIZ_BACKUP_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

const SESSION_BACKUP_PREFIX = 'bq_session_backup_';

export function saveSessionBackupLocally(sessionSummary) {
  if (!sessionSummary || !sessionSummary.code) return;
  try {
    const cleanCode = String(sessionSummary.code).replace(/\s+/g, '');
    const prev = getSessionBackupLocally(cleanCode);
    let nextStatus = sessionSummary.status;
    let nextStartedAt = sessionSummary.startedAt;
    // Never let a stale 'waiting' snapshot overwrite an already started/ended local backup
    if (prev && (prev.status === 'active' || prev.status === 'ended') && nextStatus === 'waiting') {
      nextStatus = prev.status;
      nextStartedAt = prev.startedAt || nextStartedAt;
    }
    const compact = {
      id: sessionSummary.id,
      code: cleanCode,
      quizId: sessionSummary.quizId,
      title: sessionSummary.title,
      mode: sessionSummary.mode,
      status: nextStatus,
      shuffleQuestions: Boolean(sessionSummary.shuffleQuestions),
      shuffleOptions: Boolean(sessionSummary.shuffleOptions),
      showReview: sessionSummary.showReview !== false,
      createdAt: sessionSummary.createdAt,
      startedAt: nextStartedAt,
      endedAt: sessionSummary.endedAt,
      statusUpdatedAt: sessionSummary.statusUpdatedAt || prev?.statusUpdatedAt || 0
    };
    localStorage.setItem(`${SESSION_BACKUP_PREFIX}${cleanCode}`, JSON.stringify(compact));
  } catch {
    // ignore quota errors
  }
}

export function getSessionBackupLocally(code) {
  try {
    const cleanCode = String(code || '').replace(/\s+/g, '');
    if (!cleanCode) return null;
    const raw = localStorage.getItem(`${SESSION_BACKUP_PREFIX}${cleanCode}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function apiRequest(path, options = {}) {
  const isFormData = options.body instanceof FormData;
  const extraHeaders = { ...(options.headers || {}) };

  const teacherToken = getTeacherToken();
  if (teacherToken && !path.startsWith('/api/student/')) {
    extraHeaders.Authorization = `Bearer ${teacherToken}`;
  }

  // Attach teacher's local Gemini key fallback on teacher AI routes for serverless resilience
  if (
    path.startsWith('/api/scans/') ||
    path.startsWith('/api/settings') ||
    path.startsWith('/api/system-info')
  ) {
    const localKey = getLocalGeminiKey();
    if (localKey) extraHeaders['x-gemini-key'] = localKey;
  }

  const headers = isFormData
    ? extraHeaders
    : { 'Content-Type': 'application/json', ...extraHeaders };

  const res = await fetch(path, {
    ...options,
    headers,
    body:
      options.body && !isFormData && typeof options.body !== 'string'
        ? JSON.stringify(options.body)
        : options.body
  });

  if (res.status === 401 && !path.startsWith('/api/auth/login') && !path.startsWith('/api/student/')) {
    clearTeacherSession();
  }

  const contentType = res.headers.get('content-type') || '';
  const payload = contentType.includes('application/json')
    ? await res.json().catch(() => null)
    : await res.text().catch(() => '');

  if (!res.ok) {
    const msg =
      (payload && typeof payload === 'object' && payload.error) ||
      `Permintaan gagal (status ${res.status}).`;
    throw new Error(msg);
  }
  return payload;
}

export function navigate(to, { replace = false } = {}) {
  if (replace) {
    window.history.replaceState({}, '', to);
  } else {
    window.history.pushState({}, '', to);
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useLocationState() {
  const readLoc = () => ({
    pathname: window.location.pathname || '/',
    search: window.location.search || ''
  });
  const [loc, setLoc] = useState(readLoc);

  useEffect(() => {
    const onPop = () => setLoc(readLoc());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  return loc;
}

export function useSessionSocket(code, onMessage) {
  const onMessageRef = useRef(onMessage);
  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    const cleanCode = String(code || '').replace(/\s+/g, '');
    if (!cleanCode) return undefined;

    const isServerlessHost =
      window.location.hostname.endsWith('.vercel.app') ||
      window.location.protocol === 'https:';

    let ws = null;
    let pollTimer = null;
    let reconnectTimer = null;
    let closedByUnmount = false;

    const notifyPoll = () => {
      if (closedByUnmount) return;
      if (document.visibilityState === 'visible') {
        onMessageRef.current?.({ type: 'session_status', code: cleanCode });
      }
    };

    // Always keep steady polling active alongside WebSocket so half-open mobile Wi-Fi never stalls
    pollTimer = setInterval(notifyPoll, 2500);

    const onWake = () => {
      if (document.visibilityState === 'visible') {
        notifyPoll();
      }
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    window.addEventListener('online', onWake);

    const connectWs = () => {
      if (isServerlessHost || closedByUnmount) return;
      try {
        const wsUrl = `ws://${window.location.host}/ws?code=${encodeURIComponent(cleanCode)}`;
        ws = new WebSocket(wsUrl);
        ws.onmessage = (ev) => {
          try {
            const data = JSON.parse(ev.data);
            onMessageRef.current?.(data);
          } catch {
            // ignore
          }
        };
        ws.onclose = () => {
          if (!closedByUnmount) {
            reconnectTimer = setTimeout(connectWs, 3000);
          }
        };
      } catch {
        // polling already covers fallback
      }
    };

    connectWs();

    return () => {
      closedByUnmount = true;
      clearInterval(pollTimer);
      clearTimeout(reconnectTimer);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('online', onWake);
      if (ws && ws.readyState <= 1) {
        ws.close();
      }
    };
  }, [code]);
}

export function formatJoinCode(code) {
  const str = String(code || '').replace(/\s+/g, '');
  if (str.length === 6) {
    return `${str.slice(0, 3)} ${str.slice(3)}`;
  }
  return str;
}

export function useUndoAction() {
  const [undoItem, setUndoItem] = useState(null);

  useEffect(() => {
    if (!undoItem) return undefined;
    const timer = setTimeout(() => {
      setUndoItem(null);
    }, 8000);
    return () => clearTimeout(timer);
  }, [undoItem]);

  const triggerUndoable = useCallback((label, onUndo) => {
    setUndoItem({ label, onUndo, id: Date.now() });
  }, []);

  const clearUndo = useCallback(() => setUndoItem(null), []);

  return { undoItem, triggerUndoable, clearUndo };
}
