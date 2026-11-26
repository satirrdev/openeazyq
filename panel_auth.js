const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const { ensureSecureDirectory, pathExists, atomicWriteFile, readJsonFile } = require('./secure_storage');

const scryptAsync = util.promisify(crypto.scrypt);

const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'panel_config.json');
const SESSION_TTL_MS = 86400000; // 24 hours
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

const sessions = new Map();
const loginFailures = new Map();
let cachedConfig = null;

function ensureDataDir() {
  ensureSecureDirectory(DATA_DIR);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

async function hashPasswordAsync(password, salt) {
  const buf = await scryptAsync(password, salt, 64);
  return buf.toString('hex');
}

function savePanelConfig(cfg) {
  ensureDataDir();
  atomicWriteFile(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  cachedConfig = cfg;
}

function loadPanelConfig() {
  ensureDataDir();
  if (pathExists(CONFIG_FILE)) {
    const parsed = readJsonFile(CONFIG_FILE);
    if (
      !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      typeof parsed.salt !== 'string' ||
      !(typeof parsed.passwordHash === 'string' || typeof parsed.hash === 'string')
    ) {
      throw new Error('Corrupt panel_config.json; refusing to restore bootstrap credentials');
    }
    fs.chmodSync(CONFIG_FILE, 0o600);
    cachedConfig = parsed;
    return cachedConfig;
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword('123456', salt);
  const defaultConfig = {
    salt,
    passwordHash: hash,
    hash,
    updatedAt: Date.now(),
  };
  savePanelConfig(defaultConfig);
  return defaultConfig;
}

function getConfig() {
  if (!cachedConfig || !pathExists(CONFIG_FILE)) {
    cachedConfig = loadPanelConfig();
  }
  return cachedConfig;
}

function verifyPassword(inputPassword) {
  if (typeof inputPassword !== 'string' || inputPassword.length === 0) {
    return false;
  }

  const cfg = getConfig();
  const salt = cfg?.salt;
  const storedHash = cfg?.passwordHash || cfg?.hash;

  if (!salt || !storedHash) {
    return false;
  }

  try {
    const computedHash = hashPassword(inputPassword, salt);
    const computedBuf = Buffer.from(computedHash, 'hex');
    const storedBuf = Buffer.from(storedHash, 'hex');

    if (computedBuf.length !== storedBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(computedBuf, storedBuf);
  } catch (_) {
    return false;
  }
}

async function verifyPasswordAsync(inputPassword) {
  if (typeof inputPassword !== 'string' || inputPassword.length === 0) {
    return false;
  }

  const cfg = getConfig();
  const salt = cfg?.salt;
  const storedHash = cfg?.passwordHash || cfg?.hash;

  if (!salt || !storedHash) {
    return false;
  }

  try {
    const computedHash = await hashPasswordAsync(inputPassword, salt);
    const computedBuf = Buffer.from(computedHash, 'hex');
    const storedBuf = Buffer.from(storedHash, 'hex');

    if (computedBuf.length !== storedBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(computedBuf, storedBuf);
  } catch (_) {
    return false;
  }
}

function changePassword(newPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < 4) {
    throw new Error('New password must be a string with at least 4 characters');
  }

  const currentConfig = pathExists(CONFIG_FILE) ? loadPanelConfig() : getConfig();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(newPassword, salt);
  const newConfig = {
    ...currentConfig,
    salt,
    passwordHash: hash,
    hash,
    updatedAt: Date.now(),
  };

  savePanelConfig(newConfig);
  sessions.clear();

  return { success: true };
}

function createSession() {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions.set(token, {
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  });
  return token;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') {
    return false;
  }

  const session = sessions.get(token);
  if (!session) {
    return false;
  }

  if (Date.now() >= session.expiresAt) {
    sessions.delete(token);
    return false;
  }

  return true;
}

function deleteSession(token) {
  if (!token || typeof token !== 'string') {
    return false;
  }
  return sessions.delete(token);
}

function extractSessionToken(req) {
  if (!req || typeof req !== 'object' || !req.headers) {
    return null;
  }

  // 1. Look for cookie admin_session=<token> in req.headers.cookie
  if (typeof req.headers.cookie === 'string') {
    const cookieMatch = req.headers.cookie.match(/(?:^|;\s*)admin_session=([^;]+)/);
    if (cookieMatch && cookieMatch[1]) {
      let token = cookieMatch[1].trim().replace(/^"|"$/g, '');
      try {
        token = decodeURIComponent(token);
      } catch (_) {}
      if (token) {
        return token;
      }
    }
  }

  // 2. Look for Authorization: Bearer <token> in req.headers.authorization
  if (typeof req.headers.authorization === 'string') {
    const authHeader = req.headers.authorization.trim();
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (bearerMatch && bearerMatch[1]) {
      const token = bearerMatch[1].trim();
      if (token) {
        return token;
      }
    }
  }

  return null;
}

// ponytail: in-memory Map clears on restart; add Redis backing if multi-instance
function checkRateLimit(ip) {
  if (!ip) {
    return { allowed: true, remainingAttempts: MAX_LOGIN_ATTEMPTS, retryAfterSec: 0 };
  }
  const record = loginFailures.get(ip);
  if (!record) {
    return { allowed: true, remainingAttempts: MAX_LOGIN_ATTEMPTS, retryAfterSec: 0 };
  }
  const now = Date.now();
  const elapsed = now - record.timestamp;
  if (elapsed >= LOCKOUT_MS) {
    loginFailures.delete(ip);
    return { allowed: true, remainingAttempts: MAX_LOGIN_ATTEMPTS, retryAfterSec: 0 };
  }
  if (record.count >= MAX_LOGIN_ATTEMPTS) {
    const retryAfterSec = Math.max(1, Math.ceil((LOCKOUT_MS - elapsed) / 1000));
    return { allowed: false, remainingAttempts: 0, retryAfterSec };
  }
  return {
    allowed: true,
    remainingAttempts: MAX_LOGIN_ATTEMPTS - record.count,
    retryAfterSec: 0,
  };
}

function recordLoginFailure(ip) {
  if (!ip) return;
  const now = Date.now();
  const record = loginFailures.get(ip);
  if (!record || (now - record.timestamp >= LOCKOUT_MS)) {
    loginFailures.set(ip, { count: 1, timestamp: now });
  } else {
    record.count += 1;
    record.timestamp = now;
  }
}

function resetRateLimit(ip) {
  if (!ip) return;
  loginFailures.delete(ip);
}

// Initial configuration load upon module initialization
cachedConfig = loadPanelConfig();

module.exports = {
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  checkRateLimit,
  recordLoginFailure,
  resetRateLimit,
  changePassword,
  createSession,
  verifySession,
  deleteSession,
  extractSessionToken,
  loadPanelConfig,
  getConfig,
  sessions,
  loginFailures,
  MAX_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  SESSION_TTL_MS,
  CONFIG_FILE,
};
