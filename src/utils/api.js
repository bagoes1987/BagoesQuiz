import { useEffect, useState, useCallback } from 'react';

export async function apiRequest(path, options = {}) {
  const isFormData = options.body instanceof FormData;
  const headers = isFormData
    ? { ...(options.headers || {}) }
    : { 'Content-Type': 'application/json', ...(options.headers || {}) };

  const res = await fetch(path, {
    ...options,
    headers,
    body:
      options.body && !isFormData && typeof options.body !== 'string'
        ? JSON.stringify(options.body)
        : options.body
  });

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
  useEffect(() => {
    const cleanCode = String(code || '').replace(/\s+/g, '');
    if (!cleanCode) return undefined;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws?code=${encodeURIComponent(cleanCode)}`;
    let ws;
    let reconnectTimer;
    let closedByUnmount = false;

    const connect = () => {
      ws = new WebSocket(wsUrl);
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          onMessage?.(data);
        } catch {
          // ignore malformed payload
        }
      };
      ws.onclose = () => {
        if (!closedByUnmount) {
          reconnectTimer = setTimeout(connect, 2500);
        }
      };
    };

    connect();

    return () => {
      closedByUnmount = true;
      clearTimeout(reconnectTimer);
      if (ws && ws.readyState <= 1) {
        ws.close();
      }
    };
  }, [code, onMessage]);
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
