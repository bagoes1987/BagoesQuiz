import crypto from 'node:crypto';
import { getSetting, setSetting } from './db.js';

const DEFAULT_USERNAME = process.env.TEACHER_USERNAME || process.env.ADMIN_USERNAME || 'bagoes';
const DEFAULT_PASSWORD = process.env.TEACHER_PASSWORD || process.env.ADMIN_PASSWORD || 'guru12345';

function getSigningSecret() {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  // Derive deterministic secret from configured credentials so warm & cold Vercel instances verify tokens consistently
  const baseUser = process.env.TEACHER_USERNAME || DEFAULT_USERNAME;
  const basePass = process.env.TEACHER_PASSWORD || DEFAULT_PASSWORD;
  return crypto
    .createHash('sha256')
    .update(`bagoesquiz-auth-v1:${baseUser}:${basePass}`)
    .digest('hex');
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPasswordHash(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, originalHash] = stored.split(':');
  const candidateHash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return crypto.timingSafeEqual(
    Buffer.from(originalHash, 'hex'),
    Buffer.from(candidateHash, 'hex')
  );
}

export function getActiveUsername() {
  return getSetting('teacher_auth_username', DEFAULT_USERNAME);
}

export function checkTeacherCredentials(username, password) {
  const inputUser = String(username || '').trim().toLowerCase();
  const inputPass = String(password || '');

  // Check custom stored password first if set in runtime store
  const customUser = getSetting('teacher_auth_username', '').trim().toLowerCase();
  const customHash = getSetting('teacher_auth_hash', '');

  if (customUser && customHash) {
    return inputUser === customUser && verifyPasswordHash(inputPass, customHash);
  }

  const expectedUser = DEFAULT_USERNAME.trim().toLowerCase();
  const expectedPass = DEFAULT_PASSWORD;

  if (inputUser !== expectedUser) return false;
  const a = Buffer.from(inputPass);
  const b = Buffer.from(expectedPass);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function updateTeacherCredentials(newUsername, newPassword) {
  const cleanUser = String(newUsername || '').trim();
  const cleanPass = String(newPassword || '');
  if (cleanUser.length < 3) {
    throw new Error('Username minimal 3 karakter.');
  }
  if (cleanPass.length < 6) {
    throw new Error('Kata sandi baru minimal 6 karakter.');
  }
  setSetting('teacher_auth_username', cleanUser);
  setSetting('teacher_auth_hash', hashPassword(cleanPass));
}

export function createTeacherToken(username) {
  const payload = {
    sub: String(username || 'bagoes'),
    role: 'teacher',
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000 // 7 days
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

export function verifyTeacherToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(body)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || payload.role !== 'teacher' || Date.now() > Number(payload.exp)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function requireTeacherAuth(req, res, next) {
  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const verified = verifyTeacherToken(bearer);
  if (!verified) {
    return res.status(401).json({
      error: 'Sesi login Guru diperlukan. Silakan masuk terlebih dahulu.',
      unauthorized: true
    });
  }
  req.teacher = verified;
  return next();
}
