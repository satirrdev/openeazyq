const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureSecureDirectory, pathExists, atomicWriteFile, readJsonFile } = require('./secure_storage');

const DAILY_QUIZ_LIMIT = 5;
const DAILY_EXPLAIN_LIMIT = 15;
const DAILY_IMAGE_LIMIT = 5;
const DAILY_FILE_LIMIT = 5;
// Premium daily caps (user decision, 2 Dec 2026): quiz and explain are
// NO longer unlimited for Premium. Unlimited quiz/explain is reserved
// for Priority accounts. Uploads stay capped for every tier.
const PREMIUM_QUIZ_LIMIT = 750;
const PREMIUM_EXPLAIN_LIMIT = 1000;
const PREMIUM_IMAGE_LIMIT = 25;
const PREMIUM_FILE_LIMIT = 20;
const MS_PER_DAY = 86400000;
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const TMP_FILE = path.join(DATA_DIR, 'users.json.tmp');

let globalLimits = {
  quiz: DAILY_QUIZ_LIMIT,
  explain: DAILY_EXPLAIN_LIMIT,
  image: DAILY_IMAGE_LIMIT,
  file: DAILY_FILE_LIMIT,
};

function loadLimitsFromConfig() {
  const configPath = path.join(DATA_DIR, 'panel_config.json');
  if (pathExists(configPath)) {
    const cfg = readJsonFile(configPath);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error('Corrupt panel_config.json; refusing to reset configuration');
    }
    if (cfg.limits !== undefined && (!cfg.limits || typeof cfg.limits !== 'object' || Array.isArray(cfg.limits))) {
      throw new Error('Corrupt panel_config.json limits; refusing to apply default quotas');
    }
    if (cfg.limits) {
      globalLimits = {
        quiz: parseStoredLimit(cfg.limits.quiz, DAILY_QUIZ_LIMIT, 'quiz'),
        explain: parseStoredLimit(cfg.limits.explain, DAILY_EXPLAIN_LIMIT, 'explain'),
        image: parseStoredLimit(cfg.limits.image, DAILY_IMAGE_LIMIT, 'image'),
        file: parseStoredLimit(cfg.limits.file, DAILY_FILE_LIMIT, 'file'),
      };
    }
  }
}

function parseLimit(val, fallback) {
  if (val === null || val === 'unlimited' || val === 'infinity' || val === Infinity || val === -1 || val === '-1') {
    return Infinity;
  }
  if (val === '' || val === undefined) {
    return fallback;
  }
  const n = Number(val);
  return !isNaN(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parseStoredLimit(val, fallback, name) {
  if (val === undefined) return fallback;
  if (
    val === null || val === Infinity || val === -1 ||
    (typeof val === 'string' && ['unlimited', 'infinity', '-1'].includes(val.trim().toLowerCase()))
  ) {
    return Infinity;
  }
  const n = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() ? Number(val) : NaN);
  if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  throw new Error(`Corrupt panel_config.json ${name} quota limit; refusing to apply defaults`);
}

loadLimitsFromConfig();

function getGlobalLimits() {
  loadLimitsFromConfig();
  return { ...globalLimits };
}

function setGlobalLimits(limits) {
  if (!limits || typeof limits !== 'object') {
    throw new Error('Limits harus berupa objek');
  }
  const configPath = path.join(DATA_DIR, 'panel_config.json');
  let cfg = {};
  if (pathExists(configPath)) {
    cfg = readJsonFile(configPath);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error('Corrupt panel_config.json; refusing to overwrite configuration');
    }
  }

  const updatedLimits = {
    quiz: limits.quiz !== undefined ? parseLimit(limits.quiz, DAILY_QUIZ_LIMIT) : globalLimits.quiz,
    explain: limits.explain !== undefined ? parseLimit(limits.explain, DAILY_EXPLAIN_LIMIT) : globalLimits.explain,
    image: limits.image !== undefined ? parseLimit(limits.image, DAILY_IMAGE_LIMIT) : globalLimits.image,
    file: limits.file !== undefined ? parseLimit(limits.file, DAILY_FILE_LIMIT) : globalLimits.file,
  };

  cfg.limits = updatedLimits;
  ensureDataDir();
  atomicWriteFile(configPath, JSON.stringify(cfg, null, 2));
  globalLimits = updatedLimits;
  return { ...globalLimits };
}

function getQuizLimit(userId) {
  loadLimitsFromConfig();
  const id = String(userId);
  if (userId && users[id]?.customLimits?.quiz !== undefined) {
    return parseLimit(users[id].customLimits.quiz, DAILY_QUIZ_LIMIT);
  }
  return parseLimit(globalLimits.quiz, DAILY_QUIZ_LIMIT);
}

function getExplainLimit(userId) {
  loadLimitsFromConfig();
  const id = String(userId);
  if (userId && users[id]?.customLimits?.explain !== undefined) {
    return parseLimit(users[id].customLimits.explain, DAILY_EXPLAIN_LIMIT);
  }
  return parseLimit(globalLimits.explain, DAILY_EXPLAIN_LIMIT);
}

function getImageLimit(userId) {
  loadLimitsFromConfig();
  const id = String(userId);
  if (userId && users[id]?.customLimits?.image !== undefined) {
    return parseLimit(users[id].customLimits.image, DAILY_IMAGE_LIMIT);
  }
  return parseLimit(globalLimits.image, DAILY_IMAGE_LIMIT);
}

function getFileLimit(userId) {
  loadLimitsFromConfig();
  const id = String(userId);
  if (userId && users[id]?.customLimits?.file !== undefined) {
    return parseLimit(users[id].customLimits.file, DAILY_FILE_LIMIT);
  }
  return parseLimit(globalLimits.file, DAILY_FILE_LIMIT);
}

function setUserLimits(userId, limits) {
  const user = getUser(userId);
  if (limits === null) {
    delete user.customLimits;
    saveUsers();
    return user;
  }

  if (!user.customLimits) {
    user.customLimits = {};
  }

  const applyField = (field, fallback) => {
    if (limits[field] === undefined) return;
    const v = typeof limits[field] === 'string' ? limits[field].trim().toLowerCase() : limits[field];
    if (v === '' || v === null) {
      delete user.customLimits[field];
    } else if (v === 'unlimited' || v === 'infinity' || v === Infinity || v === -1 || v === '-1') {
      user.customLimits[field] = 'unlimited';
    } else {
      const n = Number(v);
      if (!isNaN(n) && n >= 0) {
        user.customLimits[field] = Math.floor(n);
      }
    }
  };

  applyField('quiz', DAILY_QUIZ_LIMIT);
  applyField('explain', DAILY_EXPLAIN_LIMIT);
  applyField('image', DAILY_IMAGE_LIMIT);
  applyField('file', DAILY_FILE_LIMIT);

  if (Object.keys(user.customLimits).length === 0) {
    delete user.customLimits;
  }
  saveUsers();
  return user;
}

function ensureDataDir() {
  ensureSecureDirectory(DATA_DIR);
}

let lastUsersFileMtime = 0;

function syncUsersFromDisk() {
  ensureDataDir();
  if (!pathExists(USERS_FILE)) return;
  const stat = fs.statSync(USERS_FILE);
  if (stat.mtimeMs > lastUsersFileMtime) {
    const data = readJsonFile(USERS_FILE);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Corrupt users.json; refusing to reset user state');
    }
    for (const k of Object.keys(users)) {
      if (!Object.prototype.hasOwnProperty.call(data, k)) delete users[k];
    }
    for (const [k, v] of Object.entries(data)) {
      users[k] = v;
    }
    lastUsersFileMtime = stat.mtimeMs;
  }
}

function loadUsers() {
  ensureDataDir();
  if (pathExists(USERS_FILE)) {
    const data = readJsonFile(USERS_FILE);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Corrupt users.json; refusing to reset user state');
    }
    lastUsersFileMtime = fs.statSync(USERS_FILE).mtimeMs;
    return data;
  }
  return {};
}

const users = loadUsers();

function saveUsers() {
  ensureDataDir();
  atomicWriteFile(USERS_FILE, JSON.stringify(users, null, 2));
  try {
    lastUsersFileMtime = fs.statSync(USERS_FILE).mtimeMs;
  } catch (_) {}
}

function getTodayWIB() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
}

function getUser(userId) {
  syncUsersFromDisk();
  const id = String(userId);
  const todayWIB = getTodayWIB();

  if (!users[id]) {
    users[id] = {
      quizCount: 0,
      explainCount: 0,
      imageCount: 0,
      fileCount: 0,
      lastQuizDate: todayWIB,
      premiumUntil: 0,
      priorityUntil: 0,
      priorityManual: false,
      language: 'en',
      referredBy: null,
      referralCount: 0,
    };
    saveUsers();
  } else if (users[id].lastQuizDate !== todayWIB) {
    users[id].quizCount = 0;
    users[id].explainCount = 0;
    users[id].imageCount = 0;
    users[id].fileCount = 0;
    users[id].lastQuizDate = todayWIB;
    saveUsers();
  }

  // Defensive defaults for existing user records
  if (typeof users[id].explainCount !== 'number') users[id].explainCount = 0;
  if (typeof users[id].imageCount !== 'number') users[id].imageCount = 0;
  if (typeof users[id].fileCount !== 'number') users[id].fileCount = 0;
  if (typeof users[id].priorityManual !== 'boolean') users[id].priorityManual = false;
  if (!users[id].language) users[id].language = 'en';
  if (users[id].referredBy === undefined) users[id].referredBy = null;
  if (typeof users[id].referralCount !== 'number') users[id].referralCount = 0;

  return users[id];
}

const pendingQuiz = new Map();
const pendingExplain = new Map();
const pendingImage = new Map();
const pendingFile = new Map();
const quotaReservations = new Map();

function getPendingMap(type) {
  if (type === 'quiz') return pendingQuiz;
  if (type === 'explain') return pendingExplain;
  if (type === 'image') return pendingImage;
  if (type === 'file') return pendingFile;
  throw new Error('Unknown quota type');
}

function reserveQuota(userId, type = 'quiz') {
  const map = getPendingMap(type);
  const id = String(userId);
  map.set(id, (map.get(id) || 0) + 1);
}

function releaseQuota(userId, type = 'quiz') {
  const map = getPendingMap(type);
  const id = String(userId);
  const cur = map.get(id) || 0;
  if (cur <= 1) {
    map.delete(id);
  } else {
    map.set(id, cur - 1);
  }
}

// Effective quiz/explain ceiling per tier: Priority is unlimited,
// Premium uses the premium caps, everyone else uses the configured
// (global or per-user custom) free limits.
function effectiveQuizLimit(userId, user) {
  if (isPriority(userId)) return Infinity;
  const isPremium = typeof user.premiumUntil === 'number' && user.premiumUntil > Date.now();
  if (isPremium) return PREMIUM_QUIZ_LIMIT;
  return getQuizLimit(userId);
}

function effectiveExplainLimit(userId, user) {
  if (isPriority(userId)) return Infinity;
  const isPremium = typeof user.premiumUntil === 'number' && user.premiumUntil > Date.now();
  if (isPremium) return PREMIUM_EXPLAIN_LIMIT;
  return getExplainLimit(userId);
}

function canTakeQuiz(userId) {
  const user = getUser(userId);
  const limit = effectiveQuizLimit(userId, user);
  const inFlight = pendingQuiz.get(String(userId)) || 0;
  return limit === Infinity || (user.quizCount + inFlight) < limit;
}

function canExplain(userId) {
  const user = getUser(userId);
  const limit = effectiveExplainLimit(userId, user);
  const inFlight = pendingExplain.get(String(userId)) || 0;
  return limit === Infinity || (user.explainCount + inFlight) < limit;
}

function canUploadImage(userId) {
  const user = getUser(userId);
  const isPremium = typeof user.premiumUntil === 'number' && user.premiumUntil > Date.now();
  const inFlight = pendingImage.get(String(userId)) || 0;
  if (isPremium) {
    return (user.imageCount + inFlight) < PREMIUM_IMAGE_LIMIT;
  }
  const limit = getImageLimit(userId);
  return limit === Infinity || (user.imageCount + inFlight) < limit;
}

function canUploadFile(userId) {
  const user = getUser(userId);
  const isPremium = typeof user.premiumUntil === 'number' && user.premiumUntil > Date.now();
  const inFlight = pendingFile.get(String(userId)) || 0;
  if (isPremium) {
    return (user.fileCount + inFlight) < PREMIUM_FILE_LIMIT;
  }
  const limit = getFileLimit(userId);
  return limit === Infinity || (user.fileCount + inFlight) < limit;
}

function tryReserveQuota(userId, type = 'quiz') {
  const allowed = type === 'quiz'
    ? canTakeQuiz(userId)
    : type === 'explain'
      ? canExplain(userId)
      : type === 'image'
      ? canUploadImage(userId)
      : type === 'file'
      ? canUploadFile(userId)
      : false;
  if (!allowed) return null;
  const token = crypto.randomBytes(32).toString('hex');
  reserveQuota(userId, type);
  quotaReservations.set(token, { userId: String(userId), type });
  return token;
}

function releaseQuotaReservation(token) {
  if (typeof token !== 'string') return false;
  const reservation = quotaReservations.get(token);
  if (!reservation) return false;
  quotaReservations.delete(token);
  releaseQuota(reservation.userId, reservation.type);
  return true;
}

function commitQuotaReservation(token) {
  if (typeof token !== 'string') return false;
  const reservation = quotaReservations.get(token);
  if (!reservation) return false;

  const user = getUser(reservation.userId);
  const field = reservation.type === 'quiz'
    ? 'quizCount'
    : reservation.type === 'explain'
      ? 'explainCount'
      : reservation.type === 'file'
        ? 'fileCount'
        : 'imageCount';
  const previousCount = user[field];
  user[field] = (Number.isFinite(previousCount) ? previousCount : 0) + 1;
  user.lastQuizDate = getTodayWIB();

  try {
    saveUsers();
  } catch (error) {
    user[field] = previousCount;
    throw error;
  }

  quotaReservations.delete(token);
  releaseQuota(reservation.userId, reservation.type);
  return true;
}

function getUserLanguage(userId) {
  const user = getUser(userId);
  return user.language === 'id' ? 'id' : 'en';
}

function setUserLanguage(userId, lang) {
  const cleanLang = String(lang).toLowerCase() === 'id' ? 'id' : 'en';
  const user = getUser(userId);
  user.language = cleanLang;
  saveUsers();
  return cleanLang;
}

function recordQuizUsage(userId) {
  releaseQuota(userId, 'quiz');
  const user = getUser(userId);
  user.quizCount += 1;
  user.lastQuizDate = getTodayWIB();
  saveUsers();
  return user;
}

function recordExplainUsage(userId) {
  releaseQuota(userId, 'explain');
  const user = getUser(userId);
  user.explainCount += 1;
  user.lastQuizDate = getTodayWIB();
  saveUsers();
  return user;
}

function recordImageUsage(userId) {
  releaseQuota(userId, 'image');
  const user = getUser(userId);
  user.imageCount += 1;
  user.lastQuizDate = getTodayWIB();
  saveUsers();
  return user;
}

function recordFileUsage(userId) {
  releaseQuota(userId, 'file');
  const user = getUser(userId);
  user.fileCount += 1;
  user.lastQuizDate = getTodayWIB();
  saveUsers();
  return user;
}

function addPremiumDays(userId, days) {
  const user = getUser(userId);
  const now = Date.now();
  const d = Number(days);
  if (isNaN(d) || d <= 0) {
    user.premiumUntil = 0;
    saveUsers();
    return user;
  }
  const durationMs = d * MS_PER_DAY;
  if (typeof user.premiumUntil === 'number' && user.premiumUntil > now) {
    user.premiumUntil += durationMs;
  } else {
    user.premiumUntil = now + durationMs;
  }
  if (d >= 90) {
    user.priorityUntil = user.premiumUntil;
  }
  saveUsers();
  return user;
}

function revokePremium(userId) {
  const user = getUser(userId);
  user.premiumUntil = 0;
  user.priorityUntil = 0;
  saveUsers();
  return user;
}

function isPriority(userId) {
  const user = getUser(userId);
  if (user.priorityManual === true) return true;
  return typeof user.priorityUntil === 'number' && user.priorityUntil > Date.now();
}

function isManualPriority(userId) {
  const user = getUser(userId);
  return user.priorityManual === true;
}

// Manual Priority is an admin-controlled label, independent of Premium: it
// can be granted to any user from the panel or with /priority, and it drives
// the same perks as package Priority (extraction queue first, one extra AI
// retry, the label) without touching premiumUntil or priorityUntil.
function setPriority(userId, enabled) {
  const user = getUser(userId);
  user.priorityManual = enabled === true;
  saveUsers();
  return user;
}

function upgradeUser(userId, days) {
  return addPremiumDays(userId, days);
}

// ---------------- REDEEM CODES ----------------
const REDEEM_CODES_FILE = path.join(DATA_DIR, 'redeem_codes.json');
const REDEEM_CODE_PATTERN = /^[A-Z0-9_-]+$/;
const REDEEM_CODE_MAX_LENGTH = 32;

let lastRedeemCodesFileMtime = 0;

function normalizeRedeemCode(code) {
  return String(code === null || code === undefined ? '' : code).trim().toUpperCase();
}

function syncRedeemCodesFromDisk() {
  ensureDataDir();
  if (!pathExists(REDEEM_CODES_FILE)) return;
  const stat = fs.statSync(REDEEM_CODES_FILE);
  if (stat.mtimeMs > lastRedeemCodesFileMtime) {
    const data = readJsonFile(REDEEM_CODES_FILE);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Corrupt redeem_codes.json; refusing to reset redeem code state');
    }
    for (const k of Object.keys(redeemCodes)) {
      if (!Object.prototype.hasOwnProperty.call(data, k)) delete redeemCodes[k];
    }
    for (const [k, v] of Object.entries(data)) {
      redeemCodes[k] = v;
    }
    lastRedeemCodesFileMtime = stat.mtimeMs;
  }
}

function loadRedeemCodes() {
  ensureDataDir();
  if (pathExists(REDEEM_CODES_FILE)) {
    const data = readJsonFile(REDEEM_CODES_FILE);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Corrupt redeem_codes.json; refusing to reset redeem code state');
    }
    lastRedeemCodesFileMtime = fs.statSync(REDEEM_CODES_FILE).mtimeMs;
    return data;
  }
  return {};
}

const redeemCodes = loadRedeemCodes();

function saveRedeemCodes() {
  ensureDataDir();
  atomicWriteFile(REDEEM_CODES_FILE, JSON.stringify(redeemCodes, null, 2));
  try {
    lastRedeemCodesFileMtime = fs.statSync(REDEEM_CODES_FILE).mtimeMs;
  } catch (_) {}
}

function createRedeemCode(code, options = {}) {
  syncRedeemCodesFromDisk();
  const normalized = normalizeRedeemCode(code);
  if (!normalized) {
    throw new Error('Kode redeem tidak boleh kosong');
  }
  if (normalized.length > REDEEM_CODE_MAX_LENGTH) {
    throw new Error(`Kode redeem maksimal ${REDEEM_CODE_MAX_LENGTH} karakter`);
  }
  if (!REDEEM_CODE_PATTERN.test(normalized)) {
    throw new Error('Kode redeem hanya boleh berisi huruf A-Z, angka 0-9, tanda hubung (-) dan garis bawah (_)');
  }

  const rewardDays = Number(options.rewardDays);
  if (!Number.isFinite(rewardDays) || rewardDays <= 0) {
    throw new Error('Hadiah premium (rewardDays) harus berupa angka lebih dari 0 hari');
  }

  const expiresAtRaw = options.expiresAt === undefined || options.expiresAt === null || options.expiresAt === ''
    ? 0
    : Number(options.expiresAt);
  if (!Number.isFinite(expiresAtRaw) || expiresAtRaw < 0) {
    throw new Error('Waktu kedaluwarsa kode (expiresAt) tidak valid');
  }

  const maxUsesRaw = options.maxUses === undefined || options.maxUses === null || options.maxUses === ''
    ? 0
    : Number(options.maxUses);
  if (!Number.isFinite(maxUsesRaw) || maxUsesRaw < 0) {
    throw new Error('Batas pemakaian (maxUses) tidak valid');
  }

  if (Object.prototype.hasOwnProperty.call(redeemCodes, normalized)) {
    throw new Error(`Kode redeem ${normalized} sudah ada`);
  }

  const entry = {
    rewardDays: Math.floor(rewardDays),
    expiresAt: Math.floor(expiresAtRaw),
    maxUses: Math.floor(maxUsesRaw),
    usedBy: {},
    createdAt: Date.now(),
  };
  redeemCodes[normalized] = entry;
  saveRedeemCodes();
  return { code: normalized, ...entry, usedCount: 0 };
}

function listRedeemCodes() {
  syncRedeemCodesFromDisk();
  return Object.entries(redeemCodes).map(([code, entry]) => {
    const usedBy = entry && entry.usedBy && typeof entry.usedBy === 'object' ? entry.usedBy : {};
    return {
      code,
      rewardDays: entry.rewardDays,
      expiresAt: entry.expiresAt || 0,
      maxUses: entry.maxUses || 0,
      usedBy,
      usedCount: Object.keys(usedBy).length,
      createdAt: entry.createdAt || 0,
    };
  });
}

function deleteRedeemCode(code) {
  syncRedeemCodesFromDisk();
  const normalized = normalizeRedeemCode(code);
  if (normalized && Object.prototype.hasOwnProperty.call(redeemCodes, normalized)) {
    delete redeemCodes[normalized];
    saveRedeemCodes();
    return true;
  }
  return false;
}

function redeemCode(userId, code) {
  syncRedeemCodesFromDisk();
  const normalized = normalizeRedeemCode(code);
  const entry = normalized ? redeemCodes[normalized] : undefined;
  if (!entry) {
    return { ok: false, reason: 'not_found' };
  }

  const now = Date.now();
  if (entry.expiresAt && entry.expiresAt > 0 && now >= entry.expiresAt) {
    return { ok: false, reason: 'expired' };
  }

  if (!entry.usedBy || typeof entry.usedBy !== 'object' || Array.isArray(entry.usedBy)) {
    entry.usedBy = {};
  }

  const id = String(userId);
  if (Object.prototype.hasOwnProperty.call(entry.usedBy, id)) {
    return { ok: false, reason: 'already_used' };
  }

  if (entry.maxUses && entry.maxUses > 0 && Object.keys(entry.usedBy).length >= entry.maxUses) {
    return { ok: false, reason: 'exhausted' };
  }

  const user = addPremiumDays(id, entry.rewardDays);
  entry.usedBy[id] = now;
  saveRedeemCodes();
  return { ok: true, rewardDays: entry.rewardDays, premiumUntil: user.premiumUntil };
}

// ---------------- REFERRALS ----------------
// A brand-new user who first opens the bot through someone's referral link
// (t.me/<bot>?start=ref_<userId>) earns the inviter REFERRAL_REWARD_DAYS of
// premium. One reward per invited user, no self-referrals, and the inviter
// must already have a user record.
const REFERRAL_REWARD_DAYS = 3;
const REFERRAL_MAX_INVITES = 10;

function hasUser(userId) {
  syncUsersFromDisk();
  if (userId === null || userId === undefined || String(userId) === '') return false;
  return Object.prototype.hasOwnProperty.call(users, String(userId));
}

function applyReferral(newUserId, referrerId) {
  const newId = String(newUserId);
  const refId = String(referrerId);

  if (!newId || !refId || newId === refId) {
    return { ok: false, reason: 'self' };
  }
  if (!hasUser(refId)) {
    return { ok: false, reason: 'referrer_not_found' };
  }

  const newUser = getUser(newId);
  if (newUser.referredBy) {
    return { ok: false, reason: 'already_referred' };
  }

  const referrerRecord = getUser(refId);
  const currentCount =
    typeof referrerRecord.referralCount === 'number' ? referrerRecord.referralCount : 0;
  if (currentCount >= REFERRAL_MAX_INVITES) {
    return { ok: false, reason: 'cap_reached' };
  }

  newUser.referredBy = refId;
  newUser.referredAt = Date.now();
  referrerRecord.referralCount = currentCount + 1;

  // addPremiumDays saves the whole users map, persisting the fields above.
  const updated = addPremiumDays(refId, REFERRAL_REWARD_DAYS);
  return {
    ok: true,
    rewardDays: REFERRAL_REWARD_DAYS,
    premiumUntil: updated.premiumUntil,
    referralCount: referrerRecord.referralCount,
  };
}

function getReferralStats(userId) {
  const user = getUser(userId);
  return {
    referralCount: typeof user.referralCount === 'number' ? user.referralCount : 0,
    referredBy: user.referredBy || null,
  };
}

function resetUserQuota(userId, type = 'all') {
  const user = getUser(userId);
  const targetType = String(type || 'all').toLowerCase();

  if (targetType === 'quiz') {
    user.quizCount = 0;
  } else if (targetType === 'explain') {
    user.explainCount = 0;
  } else if (targetType === 'image') {
    user.imageCount = 0;
  } else if (targetType === 'file') {
    user.fileCount = 0;
  } else {
    user.quizCount = 0;
    user.explainCount = 0;
    user.imageCount = 0;
    user.fileCount = 0;
  }

  user.lastQuizDate = getTodayWIB();
  saveUsers();
  return user;
}

function deleteUser(userId) {
  const id = String(userId);
  if (Object.prototype.hasOwnProperty.call(users, id)) {
    delete users[id];
    saveUsers();
    return true;
  }
  return false;
}

function getAllUsers() {
  syncUsersFromDisk();
  const userIds = Object.keys(users);
  return userIds.map((id) => {
    const user = getUser(id);
    const isPremium = typeof user.premiumUntil === 'number' && user.premiumUntil > Date.now();
    const d = new Date(user.premiumUntil);
    const isValidDate = !isNaN(d.getTime());
    const formattedJakartaExpiry = typeof user.premiumUntil === 'number' && user.premiumUntil > 0 && isValidDate
      ? d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
      : null;

    const quizLimit = effectiveQuizLimit(id, user);
    const explainLimit = effectiveExplainLimit(id, user);
    const imageLimit = isPremium ? PREMIUM_IMAGE_LIMIT : getImageLimit(id);
    const fileLimit = isPremium ? PREMIUM_FILE_LIMIT : getFileLimit(id);

    return {
      userId: id,
      quizCount: user.quizCount,
      explainCount: user.explainCount,
      imageCount: user.imageCount,
      fileCount: typeof user.fileCount === 'number' ? user.fileCount : 0,
      lastQuizDate: user.lastQuizDate,
      premiumUntil: user.premiumUntil,
      isPremium,
      isPriority: user.priorityManual === true || (typeof user.priorityUntil === 'number' && user.priorityUntil > Date.now()),
      priorityManual: user.priorityManual === true,
      priorityUntil: user.priorityUntil,
      formattedJakartaExpiry,
      customLimits: user.customLimits || null,
      quizLimit: quizLimit === Infinity ? 'unlimited' : quizLimit,
      explainLimit: explainLimit === Infinity ? 'unlimited' : explainLimit,
      imageLimit: imageLimit === Infinity ? 'unlimited' : imageLimit,
      fileLimit: fileLimit === Infinity ? 'unlimited' : fileLimit,
    };
  });
}

function getUserQuota(userId) {
  const user = getUser(userId);
  const isPremium = typeof user.premiumUntil === 'number' && user.premiumUntil > Date.now();
  const quizLimit = effectiveQuizLimit(userId, user);
  const explainLimit = effectiveExplainLimit(userId, user);
  // Uploads stay capped for everyone: free users use the configured limits,
  // premium users get the higher premium caps instead of unlimited uploads.
  const imageLimit = isPremium ? PREMIUM_IMAGE_LIMIT : getImageLimit(userId);
  const fileLimit = isPremium ? PREMIUM_FILE_LIMIT : getFileLimit(userId);
  const fileCount = typeof user.fileCount === 'number' ? user.fileCount : 0;

  const remainingQuiz = quizLimit === Infinity ? Infinity : Math.max(0, quizLimit - user.quizCount);
  const remainingExplain = explainLimit === Infinity ? Infinity : Math.max(0, explainLimit - user.explainCount);
  const remainingImage = imageLimit === Infinity ? Infinity : Math.max(0, imageLimit - user.imageCount);
  const remainingFile = fileLimit === Infinity ? Infinity : Math.max(0, fileLimit - fileCount);
  return {
    isPremium,
    isPriority: user.priorityManual === true || (typeof user.priorityUntil === 'number' && user.priorityUntil > Date.now()),
    premiumUntil: user.premiumUntil,
    used: user.quizCount,
    total: quizLimit === Infinity ? Infinity : quizLimit,
    remaining: remainingQuiz,
    quiz: {
      used: user.quizCount,
      total: quizLimit === Infinity ? Infinity : quizLimit,
      remaining: remainingQuiz,
    },
    explain: {
      used: user.explainCount,
      total: explainLimit === Infinity ? Infinity : explainLimit,
      remaining: remainingExplain,
    },
    image: {
      used: user.imageCount,
      total: imageLimit === Infinity ? Infinity : imageLimit,
      remaining: remainingImage,
    },
    file: {
      used: fileCount,
      total: fileLimit === Infinity ? Infinity : fileLimit,
      remaining: remainingFile,
    },
  };
}

module.exports = {
  DAILY_QUIZ_LIMIT,
  DAILY_EXPLAIN_LIMIT,
  DAILY_IMAGE_LIMIT,
  DAILY_FILE_LIMIT,
  PREMIUM_IMAGE_LIMIT,
  PREMIUM_FILE_LIMIT,
  PREMIUM_QUIZ_LIMIT,
  PREMIUM_EXPLAIN_LIMIT,
  getGlobalLimits,
  setGlobalLimits,
  setUserLimits,
  getQuizLimit,
  getExplainLimit,
  getImageLimit,
  getFileLimit,
  getTodayWIB,
  getUser,
  canTakeQuiz,
  canExplain,
  canUploadImage,
  canUploadFile,
  tryReserveQuota,
  commitQuotaReservation,
  releaseQuotaReservation,
  reserveQuota,
  releaseQuota,
  recordQuizUsage,
  recordExplainUsage,
  recordImageUsage,
  recordFileUsage,
  upgradeUser,
  addPremiumDays,
  revokePremium,
  createRedeemCode,
  listRedeemCodes,
  deleteRedeemCode,
  redeemCode,
  REFERRAL_REWARD_DAYS,
  REFERRAL_MAX_INVITES,
  hasUser,
  isManualPriority,
  setPriority,
  applyReferral,
  getReferralStats,
  resetUserQuota,
  deleteUser,
  getAllUsers,
  getUserQuota,
  isPriority,
  getUserLanguage,
  setUserLanguage,
};
