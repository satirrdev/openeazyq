'use strict';

// learn.js - Learning loop for GampangBot (v1.3.2).
//
// The model is never trained. Instead, explanations that users rate
// helpful are collected as candidate examples, a human admin curates
// them in the panel, and approved examples are offered to the model as
// few-shot style references for similar future questions.
//
// Matching is two-stage (user decision, 1 Dec 2026):
//   Stage 1 (this module, no model cost): keyword overlap pre-filters
//     approved examples down to at most 3 candidates.
//   Stage 2 (the model itself): the candidate block inserted into the
//     system prompt explicitly tells the model the candidates are NOT
//     guaranteed relevant, to judge topic/concept fit itself, and to
//     ignore anything that does not truly match.
//
// Safety rails:
// - Nothing is injected that an admin has not approved.
// - Only the user who received an explanation may rate it, one vote
//   per user per record (a second tap changes the vote).
// - Approved records are anonymous: voter ids and the owner id are
//   discarded at approval time.
// - Kill switches: env LEARN_EXAMPLES=off disables the whole loop;
//   the panel toggle disables injection only.
// - A corrupt learn.json is never silently reset: loading throws and
//   the caller disables the feature instead (same stance as store.js).

const fs = require('fs');
const path = require('path');
const { atomicWriteFile, readJsonFile, pathExists } = require('./secure_storage');

const DATA_DIR = path.join(__dirname, 'data');
const LEARN_FILE = path.join(DATA_DIR, 'learn.json');

const MAX_RECORDS = 1000;
const MAX_APPROVED = 300;
const MAX_PENDING = 500;
const MAX_CANDIDATES = 3;
const MIN_SCORE = 2;
const BLOCK_MAX_CHARS = 1500;
const QUESTION_MAX_CHARS = 2000;
const ANSWER_MAX_CHARS = 6000;
const DAILY_VOTE_CAP = 20;

const STOPWORDS = new Set([
  // Indonesian
  'yang', 'dan', 'di', 'ke', 'dari', 'ini', 'itu', 'apa', 'bagaimana',
  'mengapa', 'jelaskan', 'jelasin', 'tolong', 'dong', 'sih', 'adalah',
  'merupakan', 'dengan', 'untuk', 'pada', 'dalam', 'tidak', 'bukan',
  'ada', 'atau', 'juga', 'akan', 'sudah', 'bisa', 'saya', 'aku', 'kamu',
  'dia', 'mereka', 'kita', 'kami', 'nya', 'oleh', 'sebagai', 'tentang',
  'antara', 'ketika', 'saat', 'agar', 'supaya', 'karena', 'jika',
  'kalau', 'maka', 'namun', 'tetapi', 'tapi', 'serta', 'yakni', 'yaitu',
  'contoh', 'soal', 'materi', 'bab', 'halaman', 'kenapa', 'gimana',
  // English
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'are', 'was',
  'were', 'what', 'how', 'why', 'explain', 'please', 'this', 'that',
  'it', 'its', 'with', 'for', 'on', 'at', 'by', 'from', 'as', 'be',
  'can', 'could', 'give', 'example', 'me', 'my', 'about',
]);

// ---------------------------------------------------------------------------
// Text handling
// ---------------------------------------------------------------------------

function tokenize(text) {
  const raw = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/);
  const seen = new Set();
  const tokens = [];
  for (const tok of raw) {
    if (tok.length < 3 || STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }
  return tokens;
}

// Score = shared unique keywords, +2 bonus when the leading topic word
// of the question matches the candidate's leading keyword.
function scoreCandidate(questionTokens, recordKeywords) {
  if (!questionTokens.length || !recordKeywords || !recordKeywords.length) return 0;
  const kw = new Set(recordKeywords);
  let score = 0;
  for (const tok of questionTokens) {
    if (kw.has(tok)) score++;
  }
  if (score > 0 && questionTokens[0] === recordKeywords[0]) score += 2;
  return score;
}

// ---------------------------------------------------------------------------
// Persistence (mirrors store.js: tmp+rename via atomicWriteFile, mtime
// re-sync so a standalone panel process sees the bot process's writes)
// ---------------------------------------------------------------------------

let state = null; // { settings: { injectionEnabled }, records: [] }
let lastFileMtime = 0;
let offeredDirty = false;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadFromDisk() {
  ensureDataDir();
  if (pathExists(LEARN_FILE)) {
    const data = readJsonFile(LEARN_FILE);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.records)) {
      throw new Error('Corrupt learn.json; refusing to reset learning state');
    }
    lastFileMtime = fs.statSync(LEARN_FILE).mtimeMs;
    return {
      settings: { injectionEnabled: true, ...(data.settings || {}) },
      records: data.records,
    };
  }
  return { settings: { injectionEnabled: true }, records: [] };
}

function init() {
  if (!state) state = loadFromDisk();
  return state;
}

function syncFromDisk() {
  init();
  try {
    if (pathExists(LEARN_FILE)) {
      const mtime = fs.statSync(LEARN_FILE).mtimeMs;
      if (mtime !== lastFileMtime) {
        state = loadFromDisk();
        offeredDirty = false;
      }
    }
  } catch (_) {
    /* keep in-memory state on transient stat errors */
  }
}

function save() {
  init();
  ensureDataDir();
  atomicWriteFile(LEARN_FILE, JSON.stringify(state, null, 2));
  try {
    lastFileMtime = fs.statSync(LEARN_FILE).mtimeMs;
  } catch (_) {}
  offeredDirty = false;
}

// ---------------------------------------------------------------------------
// Switches
// ---------------------------------------------------------------------------

function isLoopEnabled() {
  return process.env.LEARN_EXAMPLES !== 'off';
}

function isInjectionEnabled() {
  if (!isLoopEnabled()) return false;
  init();
  return state.settings.injectionEnabled !== false;
}

function setInjectionEnabled(enabled) {
  init();
  state.settings.injectionEnabled = Boolean(enabled);
  save();
  return state.settings.injectionEnabled;
}

// ---------------------------------------------------------------------------
// Pending explanations (in memory only; persisted on the first vote)
// ---------------------------------------------------------------------------

const pending = new Map(); // id -> { ownerUserId, lang, question, answer, keywords, createdAt }
const dailyVotes = new Map(); // `${userId}:${yyyy-mm-dd WIB}` -> count

function newId() {
  return (
    'lx_' +
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 6)
  );
}

function todayWIB() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
}

function registerPending({ ownerUserId, lang, question, answer }) {
  if (!isLoopEnabled()) return null;
  const q = String(question || '').slice(0, QUESTION_MAX_CHARS);
  const a = String(answer || '').slice(0, ANSWER_MAX_CHARS);
  if (!q.trim() || !a.trim()) return null;
  if (pending.size >= MAX_PENDING) {
    // Evict the oldest pending entry; it simply loses its buttons.
    const oldest = pending.keys().next().value;
    if (oldest) pending.delete(oldest);
  }
  const id = newId();
  pending.set(id, {
    ownerUserId,
    lang: lang || 'id',
    question: q,
    answer: a,
    keywords: tokenize(q),
    createdAt: Date.now(),
  });
  return id;
}

function discardPending(id) {
  pending.delete(id);
}

// ---------------------------------------------------------------------------
// Voting
// ---------------------------------------------------------------------------

function vote(id, userId, kind) {
  if (!isLoopEnabled()) return { ok: false, reason: 'disabled' };
  if (kind !== 'up' && kind !== 'down') return { ok: false, reason: 'bad_kind' };
  syncFromDisk();

  let record = state.records.find((r) => r.id === id) || null;
  const pend = pending.get(id) || null;
  if (!record && !pend) return { ok: false, reason: 'not_found' };

  const owner = record ? record.ownerUserId : pend.ownerUserId;
  if (String(owner) !== String(userId)) return { ok: false, reason: 'not_owner' };

  if (!record) {
    // First vote persists the record.
    if (state.records.length >= MAX_RECORDS) return { ok: false, reason: 'full' };
    record = {
      id,
      kind: 'explain',
      lang: pend.lang,
      question: pend.question,
      answer: pend.answer,
      keywords: pend.keywords,
      source: 'rating',
      up: 0,
      down: 0,
      voters: {},
      ownerUserId: pend.ownerUserId,
      status: kind === 'up' ? 'candidate' : 'flagged',
      uses: 0,
      createdAt: pend.createdAt,
      approvedAt: null,
    };
    state.records.push(record);
    pending.delete(id);
  }

  const voterKey = String(userId);
  const previous = record.voters[voterKey] || null;
  if (previous === kind) {
    save();
    return { ok: true, record: publicRecord(record), changed: false };
  }

  // Daily cap applies to new votes and vote changes alike.
  const dayKey = `${voterKey}:${todayWIB()}`;
  const usedToday = dailyVotes.get(dayKey) || 0;
  if (usedToday >= DAILY_VOTE_CAP) return { ok: false, reason: 'cap' };
  dailyVotes.set(dayKey, usedToday + 1);

  if (previous === 'up') record.up = Math.max(0, record.up - 1);
  if (previous === 'down') record.down = Math.max(0, record.down - 1);
  if (kind === 'up') record.up++;
  else record.down++;
  record.voters[voterKey] = kind;

  // A record that nets positive after being flagged can be re-curated as
  // a candidate; a candidate that nets negative sinks back to flagged.
  if (record.status === 'candidate' && record.down > record.up) record.status = 'flagged';
  if (record.status === 'flagged' && record.up > record.down) record.status = 'candidate';

  save();
  return { ok: true, record: publicRecord(record), changed: true };
}

// ---------------------------------------------------------------------------
// Stage 1 + stage 2: candidate selection and the prompt block
// ---------------------------------------------------------------------------

function findCandidates(question, lang) {
  if (!isInjectionEnabled()) return [];
  syncFromDisk();
  const tokens = tokenize(question);
  if (!tokens.length) return [];
  const scored = [];
  for (const record of state.records) {
    if (record.status !== 'approved') continue;
    if (record.lang !== (lang || 'id')) continue;
    const score = scoreCandidate(tokens, record.keywords);
    if (score >= MIN_SCORE) scored.push({ record, score });
  }
  scored.sort((a, b) => b.score - a.score || b.record.up - a.record.up);
  const picked = scored.slice(0, MAX_CANDIDATES).map((s) => s.record);
  if (picked.length) {
    for (const record of picked) record.uses = (record.uses || 0) + 1;
    offeredDirty = true;
  }
  return picked;
}

const BLOCK_HEADER = {
  id:
    '[Contoh kandidat dari pengguna, BELUM tentu relevan]\n' +
    'Nilai dulu kecocokan tiap contoh di bawah dengan soal pengguna: topik dan konsepnya harus benar-benar sama. ' +
    'Pakai hanya contoh yang lolos sebagai teladan gaya dan kedalaman penjelasan. ' +
    'Abaikan contoh yang tidak nyambung seolah tidak pernah ada, dan jangan menyebut proses penilaian ini ke pengguna.',
  en:
    '[Candidate examples from users, NOT guaranteed relevant]\n' +
    'First judge whether each example below truly matches the user question: the topic and concept must genuinely be the same. ' +
    'Use only the examples that pass as models for explanation style and depth. ' +
    'Ignore any example that does not match as if it were not there, and do not mention this judging process to the user.',
};

function buildCandidateBlock(candidates, lang) {
  if (!candidates || !candidates.length) return '';
  const header = BLOCK_HEADER[lang] || BLOCK_HEADER.id;
  let block = header;
  candidates.forEach((record, i) => {
    const remaining = BLOCK_MAX_CHARS - block.length;
    if (remaining < 120) return;
    const q = String(record.question || '').slice(0, 300);
    const aBudget = Math.max(0, remaining - q.length - 40);
    const a = String(record.answer || '').slice(0, aBudget);
    block += `\n${i + 1}. Soal: ${q}\nPenjelasan: ${a}`;
  });
  return block.length > header.length ? block.slice(0, BLOCK_MAX_CHARS) : '';
}

// Persist accumulated "offered" counters without a dedicated timer:
// called on every save-triggering event and safe to call any time.
function flushOffered() {
  if (offeredDirty) save();
}

// ---------------------------------------------------------------------------
// Panel curation
// ---------------------------------------------------------------------------

function publicRecord(record) {
  const { voters, ownerUserId, ...rest } = record;
  return {
    ...rest,
    voterCount: voters ? Object.keys(voters).length : 0,
    hasLink: /https?:\/\//i.test(record.answer || ''),
  };
}

function listRecords(statusFilter) {
  syncFromDisk();
  flushOffered();
  const all = state.records
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(publicRecord);
  if (!statusFilter || statusFilter === 'all') return all;
  return all.filter((r) => r.status === statusFilter);
}

function stats() {
  init();
  const by = { candidate: 0, approved: 0, flagged: 0, rejected: 0 };
  let votesToday = 0;
  const today = todayWIB();
  for (const [key, count] of dailyVotes.entries()) {
    if (key.endsWith(`:${today}`)) votesToday += count;
  }
  for (const r of state.records) {
    if (by[r.status] !== undefined) by[r.status]++;
  }
  return {
    ...by,
    total: state.records.length,
    votesToday,
    injectionEnabled: isInjectionEnabled(),
    loopEnabled: isLoopEnabled(),
    maxApproved: MAX_APPROVED,
    maxRecords: MAX_RECORDS,
  };
}

function findRecord(id) {
  init();
  return state.records.find((r) => r.id === id) || null;
}

function approve(id) {
  syncFromDisk();
  const record = findRecord(id);
  if (!record) return { ok: false, reason: 'not_found' };
  if (record.status !== 'approved') {
    const approvedCount = state.records.filter((r) => r.status === 'approved').length;
    if (approvedCount >= MAX_APPROVED) return { ok: false, reason: 'approved_full' };
  }
  record.status = 'approved';
  record.approvedAt = Date.now();
  // Approved examples are anonymous: drop voter ids and the owner id.
  record.voters = {};
  delete record.ownerUserId;
  save();
  return { ok: true, record: publicRecord(record) };
}

function reject(id) {
  syncFromDisk();
  const record = findRecord(id);
  if (!record) return { ok: false, reason: 'not_found' };
  record.status = 'rejected';
  save();
  return { ok: true, record: publicRecord(record) };
}

function promote(id) {
  syncFromDisk();
  const record = findRecord(id);
  if (!record) return { ok: false, reason: 'not_found' };
  if (record.status === 'flagged' || record.status === 'rejected') {
    record.status = 'candidate';
    save();
  }
  return { ok: true, record: publicRecord(record) };
}

function editAnswer(id, newAnswer) {
  syncFromDisk();
  const record = findRecord(id);
  if (!record) return { ok: false, reason: 'not_found' };
  const text = String(newAnswer || '').trim().slice(0, ANSWER_MAX_CHARS);
  if (!text) return { ok: false, reason: 'empty' };
  record.answer = text;
  save();
  return { ok: true, record: publicRecord(record) };
}

function remove(id) {
  syncFromDisk();
  const idx = state.records.findIndex((r) => r.id === id);
  if (idx === -1) return { ok: false, reason: 'not_found' };
  state.records.splice(idx, 1);
  save();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Phase 2: downvote reasons and user contributions
// ---------------------------------------------------------------------------

const REASONS = new Set(['singkat', 'sulit', 'salah', 'lain']);

// Attach a one-tap reason to a flagged record. Only the record owner
// (the user who received and downvoted the explanation) may set it.
function setReason(id, userId, reason) {
  if (!isLoopEnabled()) return { ok: false, reason: 'disabled' };
  if (!REASONS.has(reason)) return { ok: false, reason: 'bad_reason' };
  syncFromDisk();
  const record = findRecord(id);
  if (!record) return { ok: false, reason: 'not_found' };
  if (String(record.ownerUserId) !== String(userId)) return { ok: false, reason: 'not_owner' };
  record.reason = reason;
  save();
  return { ok: true, record: publicRecord(record) };
}

// A user-written explanation, submitted via /kontribusi or the
// "write your version" shortcut after a downvote. Lands as a candidate
// with source 'contribution'; admin curation still decides its fate.
function addContribution({ ownerUserId, lang, question, answer }) {
  if (!isLoopEnabled()) return { ok: false, reason: 'disabled' };
  init();
  const q = String(question || '').trim().slice(0, QUESTION_MAX_CHARS);
  const a = String(answer || '').trim().slice(0, ANSWER_MAX_CHARS);
  if (!q || !a) return { ok: false, reason: 'empty' };
  if (state.records.length >= MAX_RECORDS) return { ok: false, reason: 'full' };
  const record = {
    id: newId(),
    kind: 'explain',
    lang: lang || 'id',
    question: q,
    answer: a,
    keywords: tokenize(q),
    source: 'contribution',
    up: 0,
    down: 0,
    voters: {},
    ownerUserId,
    status: 'candidate',
    uses: 0,
    createdAt: Date.now(),
    approvedAt: null,
  };
  state.records.push(record);
  save();
  return { ok: true, record: publicRecord(record) };
}

// Owner/question lookups across the pending map and persisted records,
// used by the "write your version" callback shortcut.
function getOwnerId(id) {
  const pend = pending.get(id);
  if (pend) return pend.ownerUserId;
  syncFromDisk();
  const record = findRecord(id);
  if (!record) return null;
  return record.ownerUserId !== undefined ? record.ownerUserId : null;
}

function getQuestion(id) {
  const pend = pending.get(id);
  if (pend) return pend.question;
  syncFromDisk();
  const record = findRecord(id);
  return record ? record.question : null;
}

// Admin-authored example (source 'admin'), created already approved so a
// hand-picked model answer can seed the bank before any votes exist.
function addAdminExample({ question, answer, lang }) {
  init();
  const q = String(question || '').trim().slice(0, QUESTION_MAX_CHARS);
  const a = String(answer || '').trim().slice(0, ANSWER_MAX_CHARS);
  if (!q || !a) return { ok: false, reason: 'empty' };
  if (state.records.length >= MAX_RECORDS) return { ok: false, reason: 'full' };
  const approvedCount = state.records.filter((r) => r.status === 'approved').length;
  if (approvedCount >= MAX_APPROVED) return { ok: false, reason: 'approved_full' };
  const record = {
    id: newId(),
    kind: 'explain',
    lang: lang || 'id',
    question: q,
    answer: a,
    keywords: tokenize(q),
    source: 'admin',
    up: 0,
    down: 0,
    voters: {},
    status: 'approved',
    uses: 0,
    createdAt: Date.now(),
    approvedAt: Date.now(),
  };
  state.records.push(record);
  save();
  return { ok: true, record: publicRecord(record) };
}

module.exports = {
  init,
  // switches
  isLoopEnabled,
  isInjectionEnabled,
  setInjectionEnabled,
  // bot flow
  registerPending,
  discardPending,
  vote,
  findCandidates,
  buildCandidateBlock,
  flushOffered,
  // phase 2
  setReason,
  addContribution,
  getOwnerId,
  getQuestion,
  REASONS,
  // panel curation
  listRecords,
  stats,
  approve,
  reject,
  promote,
  editAnswer,
  remove,
  addAdminExample,
  // internals for tests
  _tokenize: tokenize,
  _scoreCandidate: scoreCandidate,
  _init: init,
  _resetForTests() {
    state = null;
    pending.clear();
    dailyVotes.clear();
    offeredDirty = false;
    lastFileMtime = 0;
  },
  _file: LEARN_FILE,
  MAX_CANDIDATES,
  BLOCK_MAX_CHARS,
};
