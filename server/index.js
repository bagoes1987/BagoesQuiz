import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { app, getLanUrls, setSessionNotifier } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT) || 3000;

if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const rooms = new Map();

setSessionNotifier((code, eventType, payload = {}) => {
  const cleanCode = String(code || '').trim();
  const clients = rooms.get(cleanCode);
  if (!clients || clients.size === 0) return;
  const message = JSON.stringify({ type: eventType, code: cleanCode, ...payload });
  for (const client of clients) {
    if (client.readyState === 1) {
      client.send(message);
    }
  }
});

wss.on('connection', (ws, req) => {
  const reqUrl = new URL(req.url || '/ws', 'http://localhost');
  const code = (reqUrl.searchParams.get('code') || '').trim();
  if (code) {
    if (!rooms.has(code)) rooms.set(code, new Set());
    rooms.get(code).add(ws);
  }
  ws.on('close', () => {
    if (code && rooms.has(code)) {
      rooms.get(code).delete(ws);
      if (rooms.get(code).size === 0) rooms.delete(code);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const lans = getLanUrls(PORT);
  console.log(`BagoesQuiz server aktif di http://localhost:${PORT}`);
  if (lans.length > 0) {
    console.log(`Akses Wi-Fi untuk Siswa: ${lans[0]}/join`);
  }
});
