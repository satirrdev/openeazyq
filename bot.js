const { ask } = require('./llm');
const { latexToUnicode } = require('./math');
const rich = require('./rich');
// Learning loop (v1.3.2): user-rated explanations become admin-curated
// few-shot examples. A corrupt learn.json disables the loop instead of
// taking the bot down.
let learn = null;
try {
  learn = require('./learn');
  learn.init();
} catch (e) {
  console.error('Learning loop disabled:', e.message);
  learn = null;
}
const store = require('./store');
const {
  canTakeQuiz,
  canExplain,
  tryReserveQuota,
  commitQuotaReservation,
  releaseQuotaReservation,
  upgradeUser,
  redeemCode,
  createRedeemCode,
  listRedeemCodes,
  deleteRedeemCode,
  REFERRAL_REWARD_DAYS,
  REFERRAL_MAX_INVITES,
  hasUser,
  applyReferral,
  getReferralStats,
  getUserQuota,
  isPriority,
  isManualPriority,
  setPriority,
  getAllUsers,
  getUserLanguage,
  setUserLanguage,
} = store;
const {
  EXPLAIN_SYSTEM_PROMPT,
  HINT_SYSTEM_PROMPT,
  ERROR_MSG,
  generateQuiz,
  classifyComplexity,
  buildQuizKeyboard,
  buildQuestionText,
} = require('./quiz');
const {
  t,
  getQuizPrompt,
  getExplainPrompt,
  getHintPrompt,
} = require('./i18n');
const { responseCache } = require('./cache');
const { performBackup } = require('./backup');
const { detectFormat, sniffFormat, extractText } = require('./extract');

const AI_BUSY_MSG = ERROR_MSG;

// Make LLM output Telegram-friendly: strip # headings, ---- rules, stray fences
function cleanMarkdown(text) {
  return (text || '')
    .replace(/```[a-zA-Z]*\n?/g, '')
    .split('\n')
    .filter((line) => !/^\s*-{3,}\s*$/.test(line))
    .map((line) => {
      const m = line.match(/^\s*#{1,6}\s+(.*)$/);
      return m ? `**${m[1].replace(/\s*#+\s*$/, '')}**` : line;
    })
    .join('\n')
    .trim();
}

// Per-chat quiz state: IDLE | QUIZ_ACTIVE | AWAITING_ANSWER
// Group sessions are bound to the user who supplied their material.
// Registry shape: { state, quiz, messageId, history, ownerUserId, lastActivity }
const state = new Map();
const IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes
let botInstance = null;
let isBroadcastingActive = false;
const pendingGroupMaterialOwners = new Map();

function getState(chatId) {
  const now = Date.now();
  if (state.has(chatId)) {
    const existing = state.get(chatId);
    if (existing && existing.lastActivity && now - existing.lastActivity > IDLE_TTL_MS) {
      // User idle for > 30 minutes: purge session data
      state.delete(chatId);
    }
  }
  if (!state.has(chatId)) {
    state.set(chatId, {
      state: 'IDLE',
      quiz: null,
      messageId: null,
      history: [],
      ownerUserId: null,
      lastActivity: now,
    });
  }
  const s = state.get(chatId);
  if (!Array.isArray(s.history)) {
    s.history = [];
  }
  s.lastActivity = now;
  return s;
}

function setState(chatId, patch) {
  const s = getState(chatId);
  Object.assign(s, patch, { lastActivity: Date.now() });
  return s;
}

function isGroupChat(chat) {
  return Boolean(chat && (chat.type === 'group' || chat.type === 'supergroup'));
}

function hasGroupSessionData(s) {
  return Boolean(s && (s.material || s.imageBase64 || s.quiz || (Array.isArray(s.history) && s.history.length)));
}

function canAccessGroupSession(chat, s, userId) {
  if (!isGroupChat(chat)) return true;
  const pendingOwner = pendingGroupMaterialOwners.get(chat.id);
  if (pendingOwner && String(pendingOwner.userId) !== String(userId)) return false;
  if (!hasGroupSessionData(s)) return true;
  const ownerUserId = s.ownerUserId ?? s.materialOwnerId;
  return ownerUserId !== null && ownerUserId !== undefined && String(ownerUserId) === String(userId);
}

function denyGroupSessionAccess(bot, chatId, lang, callbackQueryId) {
  const text = lang === 'id' ? 'Materi ini sedang dipakai user lain.' : 'This material belongs to another user.';
  if (callbackQueryId && typeof bot.answerCallbackQuery === 'function') {
    bot.answerCallbackQuery(callbackQueryId, { text, show_alert: true }).catch(() => {});
  } else {
    bot.sendMessage(chatId, text);
  }
}

function cleanupIdleUsers(ttlMs = IDLE_TTL_MS) {
  const now = Date.now();
  let purged = 0;
  for (const [chatId, s] of state.entries()) {
    if (s && s.lastActivity && now - s.lastActivity > ttlMs) {
      state.delete(chatId);
      purged++;
    }
  }
  return purged;
}

const idleSweepInterval = setInterval(() => cleanupIdleUsers(), 5 * 60 * 1000);
if (typeof idleSweepInterval.unref === 'function') {
  idleSweepInterval.unref();
}

function appendHistory(chatId, role, content) {
  if (role !== 'user' && role !== 'assistant') return;
  if (typeof content !== 'string' || !content.trim()) return;
  let cleanContent = content.trim();
  if (cleanContent.includes('data:image/') || cleanContent.length > 5000) {
    cleanContent = '[Materi visual/gambar terlampir]';
  }
  const s = getState(chatId);
  s.history.push({ role, content: cleanContent });
  if (s.history.length > 8) {
    s.history = s.history.slice(-8);
  }
}

function clearHistory(chatId) {
  const s = getState(chatId);
  s.history = [];
}

function getChoiceKeyboard(lang = 'en') {
  return {
    inline_keyboard: [
      [
        { text: t(lang, 'btn_quiz'), callback_data: 'CHOICE_QUIZ' },
        { text: t(lang, 'btn_explain'), callback_data: 'CHOICE_EXPLAIN' },
      ],
    ],
  };
}

const CHOICE_KEYBOARD = {
  inline_keyboard: [
    [
      { text: '📚 Quiz TKA', callback_data: 'CHOICE_QUIZ' },
      { text: '🧠 Jelasin Materi', callback_data: 'CHOICE_EXPLAIN' },
    ],
  ],
};

const LANGUAGE_KEYBOARD = {
  inline_keyboard: [
    [
      { text: '🇬🇧 English', callback_data: 'LANG_en' },
      { text: '🇮🇩 Bahasa Indonesia', callback_data: 'LANG_id' },
    ],
  ],
};

function splitIntoChunks(text, maxLen = 4000) {
  if (!text || text.length <= maxLen) return [text || ''];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n\n', maxLen);
    if (splitIdx === -1 || splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf('\n', maxLen);
    }
    if (splitIdx === -1 || splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf('. ', maxLen);
      if (splitIdx !== -1) splitIdx += 1;
    }
    if (splitIdx === -1 || splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf(' ', maxLen);
    }
    if (splitIdx === -1 || splitIdx < 1) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

// Quota-exhausted message picker: paid tiers have weekly quiz/explain
// caps, so Premium and Priority users get tier-specific wording (weekly
// reset time, and for Premium the Priority upsell) instead of the free
// daily upsell.
function exhaustedText(lang, kind, userId) {
  try {
    const q = getUserQuota(userId);
    if (q && q.isPriority) {
      return t(lang, `quota_${kind}_exhausted_priority`);
    }
    if (q && q.isPremium) {
      return t(lang, `quota_${kind}_exhausted_premium`);
    }
  } catch (_) {}
  return t(lang, `quota_${kind}_exhausted`);
}

async function sendChunk(bot, chatId, text, opts = {}) {
  try {
    return await bot.sendMessage(chatId, text, { ...opts, parse_mode: 'Markdown' });
  } catch (e) {
    if (e.response && e.response.body && e.response.body.description &&
        /parse/i.test(e.response.body.description)) {
      return await bot.sendMessage(chatId, text.replace(/[*_`]/g, ''), opts);
    }
    throw e;
  }
}

// Send message; split chunks <= 4000 chars; try Markdown, else plain text.
// With opts.rich, a Telegram Rich Message (Bot API 10.1+) is attempted
// first as a single message (up to 32768 chars, headings/tables/quotes,
// native LaTeX formulas), using the source text untouched so $...$ and
// $$...$$ survive. Any failure falls through to the legacy chunked
// behaviour, which converts LaTeX to Unicode first so formulas stay
// readable in classic messages too.
async function sendSmart(bot, chatId, text, opts = {}) {
  const raw = typeof text === 'string' ? text : String(text || '');
  const clean = raw.trim();
  const source = clean || ERROR_MSG;
  const { rich: wantRich, ...legacyOpts } = opts;

  if (wantRich) {
    const sent = await rich.trySendRich(bot, chatId, rich.toRichMarkdown(source), legacyOpts);
    if (sent) return sent;
  }

  const safe = latexToUnicode(source);
  const chunks = splitIntoChunks(safe, 4000);

  let lastSent = null;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const chunkOpts = isLast ? legacyOpts : { ...legacyOpts, reply_markup: undefined };
    lastSent = await sendChunk(bot, chatId, chunks[i], chunkOpts);
  }
  return lastSent;
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB cap

// Download Telegram photo or document file and convert to Base64 data URL
async function downloadTelegramImageAsBase64(bot, fileId, defaultMime = 'image/jpeg') {
  const fileLink = await bot.getFileLink(fileId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(fileLink, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Failed to download Telegram file (${res.status})`);
    }
    const rawLen = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
    const contentLength = rawLen ? parseInt(rawLen, 10) : NaN;
    if (!isNaN(contentLength) && contentLength > MAX_IMAGE_BYTES) {
      controller.abort();
      throw new Error('Image file is too large (maximum 5MB)');
    }
    const contentType = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || defaultMime;
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer && arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
      throw new Error('Image file is too large (maximum 5MB)');
    }
    const base64Data = Buffer.from(arrayBuffer).toString('base64');
    return `data:${contentType};base64,${base64Data}`;
  } finally {
    clearTimeout(timer);
  }
}

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB cap for document uploads

// Download a Telegram document file as a raw Buffer (for text extraction)
async function downloadTelegramFileBuffer(bot, fileId, maxBytes = MAX_FILE_BYTES) {
  const fileLink = await bot.getFileLink(fileId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(fileLink, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Failed to download Telegram file (${res.status})`);
    }
    const rawLen = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
    const contentLength = rawLen ? parseInt(rawLen, 10) : NaN;
    if (!isNaN(contentLength) && contentLength > maxBytes) {
      controller.abort();
      throw new Error('File is too large (maximum 10MB)');
    }
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer && arrayBuffer.byteLength > maxBytes) {
      throw new Error('File is too large (maximum 10MB)');
    }
    return Buffer.from(arrayBuffer);
  } finally {
    clearTimeout(timer);
  }
}

const FILE_OUTLINE_SYSTEM_PROMPT_ID =
  'Kamu adalah asisten belajar GampangBot. Tugasmu mengubah teks dari file materi atau kisi-kisi yang dikirim user menjadi OUTLINE MATERI yang ringkas dan terstruktur.\n' +
  'Aturan:\n' +
  '1. Maksimal 1400 karakter.\n' +
  '2. Tulis daftar topik dan subtopik, satu per baris diawali "- ".\n' +
  '3. Di bawah tiap topik, tambahkan poin kunci, definisi, atau rumus penting yang memang ADA di teks. Jangan mengarang materi baru.\n' +
  '4. Pertahankan istilah dan angka persis seperti di teks sumber.\n' +
  '5. Tanpa kalimat pembuka atau penutup, langsung outline-nya saja.\n' +
  '6. Bahasa Indonesia santai dan jelas, format teks biasa.';

const FILE_OUTLINE_SYSTEM_PROMPT_EN =
  'You are GampangBot, a study assistant. Your task is to turn the text of a study material or exam blueprint file sent by the user into a compact, structured MATERIAL OUTLINE.\n' +
  'Rules:\n' +
  '1. Maximum 1400 characters.\n' +
  '2. List topics and subtopics, one per line, prefixed with "- ".\n' +
  '3. Under each topic, add key points, definitions, or important formulas that actually appear in the text. Do not invent new material.\n' +
  '4. Keep terms and numbers exactly as in the source text.\n' +
  '5. No opening or closing sentences, output the outline only.\n' +
  '6. Clear, friendly English, plain text format.';

function buildFileOutlineUserPrompt(rawText, caption, fileName, lang) {
  const isEn = lang === 'en';
  let prompt = isEn
    ? `File name: ${fileName || 'document'}\n\nFile contents:\n${rawText.slice(0, 12000)}`
    : `Nama file: ${fileName || 'dokumen'}\n\nIsi file:\n${rawText.slice(0, 12000)}`;
  if (caption) {
    prompt += isEn ? `\n\nNote from the user: ${caption}` : `\n\nCatatan dari user: ${caption}`;
  }
  return prompt;
}

function register(bot) {
  botInstance = bot;
  if (!bot) return;

  const BOT_COMMANDS = [
    { command: 'start', description: 'Mulai bot & panduan belajar' },
    { command: 'quiz', description: 'Quiz TKA SMP: soal cerita Literasi & Numerasi' },
    { command: 'reset', description: 'Reset ingatan percakapan & materi' },
    { command: 'language', description: 'Change bot language / Ubah bahasa bot' },
    { command: 'ceklimit', description: 'Cek sisa limit kuis harian' },
    { command: 'iduser', description: 'Lihat ID Telegram untuk upgrade' },
    { command: 'redeem', description: 'Redeem a code for Premium / Tukar kode redeem jadi Premium' },
    { command: 'catalog', description: 'Lihat katalog harga Premium' },
    { command: 'referral', description: 'Undang teman & dapat Premium gratis 3 hari' },
    { command: 'kontribusi', description: 'Kirim penjelasan versi kamu untuk membantu user lain' },
    { command: 'changelog', description: 'Lihat update terbaru GampangBot' },
  ];
  if (typeof bot.setMyCommands === 'function') {
    bot.setMyCommands(BOT_COMMANDS).catch((err) => {
      console.error('Failed to set Telegram commands menu:', err.message);
    });
  }

  bot.onText(/^\/language(?:@\w+)?$/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);
    bot.sendMessage(chatId, t(lang, 'language_select'), {
      reply_markup: LANGUAGE_KEYBOARD,
    });
  });

  bot.onText(/^\/quiz(?:@\w+)?(?:\s+([\s\S]*))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);
    const s = getState(chatId);

    if (!canAccessGroupSession(msg.chat, s, userId)) {
      denyGroupSessionAccess(bot, chatId, lang);
      return;
    }

    // Concurrency check
    if (s.state === 'QUIZ_ACTIVE' || s.state === 'EXPLAIN_ACTIVE') {
      bot.sendMessage(chatId, t(lang, 'processing'));
      return;
    }

    // Locked quiz in progress check
    if (s.state === 'AWAITING_ANSWER' && s.quiz) {
      bot.sendMessage(chatId, t(lang, 'quiz_locked'));
      return;
    }

    // Quota check
    if (!canTakeQuiz(userId)) {
      bot.sendMessage(
        chatId,
        exhaustedText(lang, 'quiz', userId)
      );
      return;
    }

    const rawArgs = match && match[1] ? match[1].trim() : '';
    const userText = rawArgs;
    const cleanMaterial = userText.slice(0, 1500); // Cap input at 1500 characters

    // Direct material provided in command argument
    if (cleanMaterial) {
      if (cleanMaterial.length > 400) {
        clearHistory(chatId);
      }
      setState(chatId, {
        material: cleanMaterial,
        imageBase64: null,
        ownerUserId: isGroupChat(msg.chat) ? userId : null,
      });
      await handleQuiz(chatId, userId);
      return;
    }

    // Use pre-existing material or image
    if (s.material || s.imageBase64) {
      await handleQuiz(chatId, userId);
      return;
    }

    // Fallback to conversation history if available
    if (s.history && s.history.length > 0) {
      const historyMaterial = s.history
        .map((h) => `${h.role === 'user' ? 'Topik' : 'Penjelasan'}: ${h.content}`)
        .join('\n\n');
      setState(chatId, {
        material: historyMaterial,
        imageBase64: null,
        ownerUserId: isGroupChat(msg.chat) ? userId : null,
      });
      await handleQuiz(chatId, userId);
      return;
    }

    // No material available: a TKA story question needs none — generate a
    // fresh one on a random everyday topic and strand.
    await handleQuiz(chatId, userId);
  });

  bot.onText(/^\/(?:explain|jelasin|jelaskan)(?:@\w+)?(?:\s+([\s\S]*))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);
    const s = getState(chatId);

    if (!canAccessGroupSession(msg.chat, s, userId)) {
      denyGroupSessionAccess(bot, chatId, lang);
      return;
    }

    if (s.state === 'QUIZ_ACTIVE' || s.state === 'EXPLAIN_ACTIVE') {
      bot.sendMessage(chatId, t(lang, 'processing'));
      return;
    }

    if (s.state === 'AWAITING_ANSWER' && s.quiz) {
      bot.sendMessage(chatId, t(lang, 'quiz_locked'));
      return;
    }

    if (!canExplain(userId)) {
      bot.sendMessage(
        chatId,
        exhaustedText(lang, 'explain', userId)
      );
      return;
    }

    const rawArgs = match && match[1] ? match[1].trim() : '';
    const cleanMaterial = rawArgs.slice(0, 1500);

    if (cleanMaterial) {
      if (cleanMaterial.length > 400) {
        clearHistory(chatId);
      }
      setState(chatId, {
        material: cleanMaterial,
        imageBase64: null,
        ownerUserId: isGroupChat(msg.chat) ? userId : null,
      });
      await handleExplain(chatId, cleanMaterial, null, userId);
      return;
    }

    if (s.material || s.imageBase64) {
      await handleExplain(chatId, s.material, s.imageBase64, userId);
      return;
    }

    if (s.history && s.history.length > 0) {
      const historyMaterial = s.history
        .map((h) => `${h.role === 'user' ? 'Topik' : 'Penjelasan'}: ${h.content}`)
        .join('\n\n');
      await handleExplain(chatId, historyMaterial, null, userId);
      return;
    }

    await sendSmart(
      bot,
      chatId,
      t(lang, 'empty_quiz_prompt')
    );
  });

  bot.onText(/\/reset/, (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);
    const s = getState(chatId);
    if (!canAccessGroupSession(msg.chat, s, userId)) {
      denyGroupSessionAccess(bot, chatId, lang);
      return;
    }
    clearHistory(chatId);
    setState(chatId, {
      state: 'IDLE',
      quiz: null,
      messageId: null,
      material: '',
      imageBase64: null,
      fileText: null,
      fileName: null,
      ownerUserId: null,
    });
    bot.sendMessage(
      chatId,
      t(lang, 'reset_done')
    );
  });

  bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    // Referral deep links (t.me/gampanginbot?start=ref_<userId>) only count
    // for brand-new users, so this check must run before anything below
    // creates the user's record.
    const isBrandNewUser = !hasUser(userId);
    const lang = getUserLanguage(userId);
    const s = getState(chatId);
    if (!canAccessGroupSession(msg.chat, s, userId)) {
      denyGroupSessionAccess(bot, chatId, lang);
      return;
    }
    clearHistory(chatId);
    setState(chatId, { state: 'IDLE', quiz: null, messageId: null, imageBase64: null, material: '', fileText: null, fileName: null, ownerUserId: null });
    const startText = t(lang, 'start');
    rich.sendRichOrLegacy(bot, chatId, rich.toRichMarkdown(startText), { legacyText: startText }).catch(() => {});

    if (isBrandNewUser && msg.chat && msg.chat.type === 'private') {
      const refMatch = /^\/start(?:@\w+)?\s+ref_(\d+)\s*$/.exec(msg.text || '');
      if (refMatch) {
        try {
          const result = applyReferral(userId, refMatch[1]);
          if (result.ok) {
            await bot.sendMessage(chatId, t(lang, 'referral_welcome', { days: result.rewardDays }));
            const referrerLang = getUserLanguage(refMatch[1]);
            const expiryDate = new Date(result.premiumUntil).toLocaleString(
              referrerLang === 'id' ? 'id-ID' : 'en-US',
              { timeZone: 'Asia/Jakarta' }
            );
            await bot.sendMessage(
              refMatch[1],
              t(referrerLang, 'referral_reward', {
                days: result.rewardDays,
                count: result.referralCount,
                date: expiryDate,
              }),
              { parse_mode: 'Markdown' }
            );
          }
        } catch (err) {
          // A failed referral notification must never break /start.
          console.error('Referral processing failed:', err.message);
        }
      }
    }
  });

  bot.onText(/\/ceklimit/, async (msg) => {
    const userId = msg.from ? msg.from.id : msg.chat.id;
    const lang = getUserLanguage(userId);
    const quota = getUserQuota(userId);

    if (quota.isPremium) {
      // Paid tiers: quiz & explain are capped per WEEK (Premium 700 /
      // 1,000, Priority 4,700 / 5,000); uploads stay capped per day.
      const expiryDate = new Date(quota.premiumUntil).toLocaleString(lang === 'id' ? 'id-ID' : 'en-US', {
        timeZone: 'Asia/Jakarta',
      });
      const premiumImageDisplay = quota.image ? `${quota.image.remaining}/${quota.image.total}` : '25/25';
      const premiumFileDisplay = quota.file ? `${quota.file.remaining}/${quota.file.total}` : '20/20';
      const premiumQuizDisplay = quota.quiz ? `${quota.quiz.remaining}/${quota.quiz.total}` : '700/700';
      const premiumExplainDisplay = quota.explain ? `${quota.explain.remaining}/${quota.explain.total}` : '1000/1000';
      await sendSmart(
        bot,
        msg.chat.id,
        `${t(lang, 'ceklimit_title')}\n\n` +
        `${t(lang, quota.isPriority ? 'ceklimit_status_priority' : 'ceklimit_status_premium')}\n\n` +
        `${t(lang, 'ceklimit_expires', { date: expiryDate })} WIB\n\n` +
        `${t(lang, 'ceklimit_quiz', { used: premiumQuizDisplay })}\n\n` +
        `${t(lang, 'ceklimit_explain', { used: premiumExplainDisplay })}\n\n` +
        `${t(lang, 'ceklimit_image', { used: premiumImageDisplay })}\n\n` +
        `${t(lang, 'ceklimit_file', { used: premiumFileDisplay })}\n\n` +
        `${t(lang, 'ceklimit_reset_weekly')}`,
        { rich: true }
      );
      return;
    }

    const quizRemaining = quota.quiz ? quota.quiz.remaining : quota.remaining;
    const quizTotal = quota.quiz ? quota.quiz.total : quota.total;
    const explainRemaining = quota.explain ? quota.explain.remaining : 15;
    const explainTotal = quota.explain ? quota.explain.total : 15;
    const imageRemaining = quota.image ? quota.image.remaining : 5;
    const imageTotal = quota.image ? quota.image.total : 5;
    const fileRemaining = quota.file ? quota.file.remaining : 5;
    const fileTotal = quota.file ? quota.file.total : 5;

    const exhaustedSuffix = t(lang, 'ceklimit_exhausted_suffix');
    const quizDisplay = quizRemaining === 0 ? `0/${quizTotal}${exhaustedSuffix}` : `${quizRemaining}/${quizTotal}`;
    const explainDisplay = explainRemaining === 0 ? `0/${explainTotal}${exhaustedSuffix}` : `${explainRemaining}/${explainTotal}`;
    const imageDisplay = imageRemaining === 0 ? `0/${imageTotal}${exhaustedSuffix}` : `${imageRemaining}/${imageTotal}`;
    const fileDisplay = fileRemaining === 0 ? `0/${fileTotal}${exhaustedSuffix}` : `${fileRemaining}/${fileTotal}`;

    let text = `${t(lang, 'ceklimit_title')}\n\n` +
      `${t(lang, 'ceklimit_status_free')}\n\n` +
      `${t(lang, 'ceklimit_quiz', { used: quizDisplay, limit: quizTotal })}\n\n` +
      `${t(lang, 'ceklimit_explain', { used: explainDisplay, limit: explainTotal })}\n\n` +
      `${t(lang, 'ceklimit_image', { used: imageDisplay, limit: imageTotal })}\n\n` +
      `${t(lang, 'ceklimit_file', { used: fileDisplay, limit: fileTotal })}\n\n` +
      `${t(lang, 'ceklimit_reset')}\n\n`;

    if (quizRemaining === 0) {
      text += exhaustedText(lang, 'quiz', userId);
    } else {
      text += lang === 'id' ? 'Kirim catatan atau materi kamu ke sini buat mulai kuis! 🚀' : 'Send your notes or study material here to start a quiz! 🚀';
    }

    await sendSmart(bot, msg.chat.id, text, { rich: true });
  });

  bot.onText(/\/iduser/, (msg) => {
    const userId = msg.from ? msg.from.id : msg.chat.id;
    const lang = getUserLanguage(userId);
    bot.sendMessage(
      msg.chat.id,
      t(lang, 'iduser_msg', { userId: msg.from.id }),
      { parse_mode: 'Markdown' }
    );
  });

  bot.onText(/\/redeem(?:\s+(.+))?/, (msg, match) => {
    const userId = msg.from ? msg.from.id : msg.chat.id;
    const lang = getUserLanguage(userId);
    const code = match && match[1] ? match[1].trim() : '';

    if (!code) {
      bot.sendMessage(msg.chat.id, t(lang, 'redeem_usage'), { parse_mode: 'Markdown' });
      return;
    }

    const result = redeemCode(userId, code);
    if (!result.ok) {
      const keyByReason = {
        not_found: 'redeem_not_found',
        expired: 'redeem_expired',
        already_used: 'redeem_already_used',
        exhausted: 'redeem_exhausted',
      };
      bot.sendMessage(msg.chat.id, t(lang, keyByReason[result.reason] || 'redeem_not_found'));
      return;
    }

    const expiryDate = new Date(result.premiumUntil).toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
    });
    bot.sendMessage(
      msg.chat.id,
      t(lang, 'redeem_success', { days: result.rewardDays, date: expiryDate }),
      { parse_mode: 'Markdown' }
    );
  });

  bot.onText(/\/catalog/, (msg) => {
    const userId = msg.from ? msg.from.id : msg.chat.id;
    const lang = getUserLanguage(userId);
    rich.sendRichOrLegacy(bot, msg.chat.id, t(lang, 'catalog_msg')).catch(() => {});
  });

  bot.onText(/^\/changelog(?:@\w+)?$/, (msg) => {
    const userId = msg.from ? msg.from.id : msg.chat.id;
    const lang = getUserLanguage(userId);
    rich.sendRichOrLegacy(bot, msg.chat.id, t(lang, 'changelog_msg')).catch(() => {});
  });

  bot.onText(/^\/kontribusi(?:@\w+)?$/, (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);
    if (!learn || !learn.isLoopEnabled()) {
      bot.sendMessage(chatId, t(lang, 'contrib_failed'));
      return;
    }
    if (msg.chat.type !== 'private') {
      bot.sendMessage(chatId, t(lang, 'contrib_private_only'));
      return;
    }
    const s = getState(chatId);
    if (s.state === 'QUIZ_ACTIVE' || s.state === 'EXPLAIN_ACTIVE' || s.state === 'AWAITING_ANSWER') {
      bot.sendMessage(chatId, t(lang, 'processing'));
      return;
    }
    setState(chatId, {
      state: 'CONTRIB_QUESTION',
      contribQuestion: null,
      contribOwnerId: userId,
    });
    bot.sendMessage(chatId, t(lang, 'contrib_ask_question'));
  });

  bot.onText(/^\/referral(?:@\w+)?$/, (msg) => {
    const userId = msg.from ? msg.from.id : msg.chat.id;
    const lang = getUserLanguage(userId);
    const stats = getReferralStats(userId);
    const link = `https://t.me/gampanginbot?start=ref_${userId}`;
    rich.sendRichOrLegacy(
      bot,
      msg.chat.id,
      t(lang, 'referral_msg', { link, count: stats.referralCount, days: REFERRAL_REWARD_DAYS, max: REFERRAL_MAX_INVITES })
    ).catch(() => {});
  });

  bot.onText(/\/upgrade(?:\s+(.+))?/, async (msg, match) => {
    const adminId = process.env.ADMIN_ID;
    if (!adminId || String(msg.from.id) !== String(adminId)) {
      bot.sendMessage(msg.chat.id, 'Akses ditolak. Perintah ini cuma buat admin.');
      return;
    }

    const rawArgs = (match && match[1] ? match[1].trim() : '').split(/\s+/);
    const targetUserId = rawArgs[0];
    const days = parseInt(rawArgs[1], 10);

    if (!targetUserId || isNaN(days) || days <= 0) {
      bot.sendMessage(
        msg.chat.id,
        'Format salah! Gunakan: `/upgrade <userId> <days>`\nContoh: `/upgrade 123456789 7`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const user = upgradeUser(targetUserId, days);
    const expiryDate = new Date(user.premiumUntil).toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
    });

    await bot.sendMessage(
      msg.chat.id,
      `✅ Berhasil upgrade user \`${targetUserId}\` selama ${days} hari.\nKadaluarsa: ${expiryDate} WIB`,
      { parse_mode: 'Markdown' }
    );

    try {
      await bot.sendMessage(
        targetUserId,
        `🎉 Akun kamu sudah di-upgrade ke Premium selama ${days} hari! Sekarang kamu bisa bikin kuis tanpa batas harian. Makasih udah support @satirvx! 🚀`
      );
    } catch (err) {
      bot.sendMessage(msg.chat.id, `⚠️ Gagal kirim notifikasi ke user: ${err.message}`);
    }
  });

  bot.onText(/\/priority(?:\s+(.+))?/, async (msg, match) => {
    const adminId = process.env.ADMIN_ID;
    if (!adminId || String(msg.from.id) !== String(adminId)) {
      bot.sendMessage(msg.chat.id, 'Akses ditolak. Perintah ini cuma buat admin.');
      return;
    }

    const rawArgs = (match && match[1] ? match[1].trim() : '').split(/\s+/).filter(Boolean);
    const targetUserId = rawArgs[0];
    const mode = (rawArgs[1] || '').toLowerCase();

    if (!targetUserId || (mode && mode !== 'on' && mode !== 'off')) {
      bot.sendMessage(
        msg.chat.id,
        'Format salah! Gunakan: `/priority <userId>` untuk ganti status, atau `/priority <userId> on|off`\nContoh: `/priority 123456789 on`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const enabled = mode ? mode === 'on' : !isManualPriority(targetUserId);
    setPriority(targetUserId, enabled);
    const stillPriority = isPriority(targetUserId);

    await bot.sendMessage(
      msg.chat.id,
      enabled
        ? `✅ User \`${targetUserId}\` sekarang berlabel *Prioritas* (manual).`
        : stillPriority
          ? `✅ Label Prioritas manual user \`${targetUserId}\` dicabut. User ini masih Prioritas dari paketnya.`
          : `✅ Label Prioritas user \`${targetUserId}\` dicabut sepenuhnya.`,
      { parse_mode: 'Markdown' }
    );

    if (enabled) {
      try {
        await bot.sendMessage(
          targetUserId,
          '⭐ Akun kamu sekarang berlabel Prioritas! Upload file kamu didahulukan dan jawaban AI diprioritaskan. Makasih udah support @satirvx! 🚀'
        );
      } catch (err) {
        bot.sendMessage(msg.chat.id, `⚠️ Gagal kirim notifikasi ke user: ${err.message}`);
      }
    }
  });

  bot.onText(/^\/backup(?:@\w+)?(?:\s.*)?$/, async (msg) => {
    const adminId = process.env.ADMIN_ID;
    if (!adminId || !msg.from || String(msg.from.id) !== String(adminId)) {
      bot.sendMessage(msg.chat.id, 'Akses ditolak. Perintah ini cuma buat admin.');
      return;
    }

    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, 'Siap, lagi nyiapin file backup data... ⏳');

    try {
      await performBackup(bot, chatId);
    } catch (err) {
      console.error('[Backup] Manual backup failed:', err.message);
      bot.sendMessage(chatId, `⚠️ Gagal bikin backup: ${err.message}`);
    }
  });

  // Redeem code administration from Telegram (previously panel-only, so
  // promo codes needed a trip to the web panel): /buatkode creates,
  // /listkode lists, /hapuskode deletes. Admin-only and deliberately
  // absent from the public command menu, like /upgrade and /backup.
  // Expiry dates stay a panel-only option.
  const isAdminMessage = (msg) => {
    const adminId = process.env.ADMIN_ID;
    return Boolean(adminId && msg.from && String(msg.from.id) === String(adminId));
  };

  bot.onText(/\/buatkode(?:\s+(.+))?/, async (msg, match) => {
    if (!isAdminMessage(msg)) {
      bot.sendMessage(msg.chat.id, 'Akses ditolak. Perintah ini cuma buat admin.');
      return;
    }

    const args = (match && match[1] ? match[1].trim() : '').split(/\s+/).filter(Boolean);
    const [code, daysRaw, maxRaw] = args;
    const rewardDays = parseInt(daysRaw, 10);
    const maxUses = maxRaw === undefined ? 0 : parseInt(maxRaw, 10);

    if (!code || isNaN(rewardDays) || rewardDays <= 0 || isNaN(maxUses) || maxUses < 0) {
      bot.sendMessage(
        msg.chat.id,
        'Format salah! Gunakan: `/buatkode <KODE> <hari> [maks]`\nContoh: `/buatkode SIAPUAS 7` (tanpa batas) atau `/buatkode AKTIF30 30 20` (maks 20 user)',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    try {
      const created = createRedeemCode(code, { rewardDays, maxUses });
      await bot.sendMessage(
        msg.chat.id,
        `✅ Kode redeem \`${created.code}\` dibuat: Premium ${created.rewardDays} hari, ${created.maxUses > 0 ? `maks ${created.maxUses} user` : 'tanpa batas pemakaian'}.\nUser menukarnya dengan: \`/redeem ${created.code}\``,
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      bot.sendMessage(msg.chat.id, `⚠️ Gagal buat kode: ${err.message}`);
    }
  });

  bot.onText(/^\/listkode(?:@\w+)?(?:\s.*)?$/, async (msg) => {
    if (!isAdminMessage(msg)) {
      bot.sendMessage(msg.chat.id, 'Akses ditolak. Perintah ini cuma buat admin.');
      return;
    }

    const codes = listRedeemCodes();
    if (codes.length === 0) {
      bot.sendMessage(
        msg.chat.id,
        'Belum ada kode redeem. Buat dengan `/buatkode <KODE> <hari> [maks]`.',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const lines = codes.map((c) => {
      const usage = c.maxUses > 0 ? `${c.usedCount}/${c.maxUses}` : `${c.usedCount}x (tanpa batas)`;
      const expiry = c.expiresAt > 0
        ? `, kedaluwarsa ${new Date(c.expiresAt).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })}`
        : '';
      return `• \`${c.code}\` — ${c.rewardDays} hari, dipakai ${usage}${expiry}`;
    });
    await bot.sendMessage(
      msg.chat.id,
      `🎟️ Kode redeem (${codes.length}):\n${lines.join('\n')}`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.onText(/\/hapuskode(?:\s+(.+))?/, async (msg, match) => {
    if (!isAdminMessage(msg)) {
      bot.sendMessage(msg.chat.id, 'Akses ditolak. Perintah ini cuma buat admin.');
      return;
    }

    const code = match && match[1] ? match[1].trim().split(/\s+/)[0] : '';
    if (!code) {
      bot.sendMessage(
        msg.chat.id,
        'Format salah! Gunakan: `/hapuskode <KODE>`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const deleted = deleteRedeemCode(code);
    await bot.sendMessage(
      msg.chat.id,
      deleted
        ? `🗑️ Kode redeem \`${code.toUpperCase()}\` dihapus.`
        : `⚠️ Kode redeem \`${code.toUpperCase()}\` tidak ditemukan.`,
      { parse_mode: 'Markdown' }
    );
  });

  bot.on('message', async (msg) => {
    if (msg.text && msg.text.startsWith('/')) {
      // Any command cancels an in-progress contribution draft; the
      // command itself is handled by its onText handler.
      const s0 = getState(msg.chat.id);
      if (s0.state === 'CONTRIB_QUESTION' || s0.state === 'CONTRIB_ANSWER') {
        setState(msg.chat.id, { state: 'IDLE', contribQuestion: null, contribOwnerId: null });
      }
      return;
    }

    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);
    const s = getState(chatId);

    if (!canAccessGroupSession(msg.chat, s, userId)) {
      denyGroupSessionAccess(bot, chatId, lang);
      return;
    }

    const isPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
    const isImageDoc =
      msg.document &&
      typeof msg.document.mime_type === 'string' &&
      msg.document.mime_type.startsWith('image/');
    const isImage = isPhoto || isImageDoc;
    const docFile = !isImage && msg.document ? msg.document : null;

    if (!msg.text && !isImage && !docFile) return;

    // Learning loop contribution draft (Phase 2): while drafting, plain
    // text belongs to the draft and never reaches material routing.
    if (s.state === 'CONTRIB_QUESTION' || s.state === 'CONTRIB_ANSWER') {
      if (String(s.contribOwnerId) !== String(userId)) return;
      if (!msg.text) {
        bot.sendMessage(chatId, t(lang, 'contrib_text_only'));
        return;
      }
      const draftText = msg.text.trim();
      if (s.state === 'CONTRIB_QUESTION') {
        if (!draftText) {
          bot.sendMessage(chatId, t(lang, 'contrib_ask_question'));
          return;
        }
        setState(chatId, {
          state: 'CONTRIB_ANSWER',
          contribQuestion: draftText.slice(0, 2000),
        });
        bot.sendMessage(chatId, t(lang, 'contrib_ask_answer'));
        return;
      }
      const contribQuestion = s.contribQuestion;
      setState(chatId, { state: 'IDLE', contribQuestion: null, contribOwnerId: null });
      let saved = false;
      if (learn && draftText) {
        try {
          saved = learn.addContribution({
            ownerUserId: userId,
            lang,
            question: contribQuestion,
            answer: draftText,
          }).ok;
        } catch (e) {
          console.error('Learn contribution failed:', e.message);
        }
      }
      bot.sendMessage(chatId, t(lang, saved ? 'contrib_thanks' : 'contrib_failed'));
      return;
    }

    // Check if an AI action is already actively computing for this user
    if (s.state === 'QUIZ_ACTIVE' || s.state === 'EXPLAIN_ACTIVE') {
      bot.sendMessage(chatId, t(lang, 'processing'));
      return;
    }

    // Quiz is locked while waiting for an answer: never change the question
    if (s.state === 'AWAITING_ANSWER' && s.quiz) {
      const isGroup = msg.chat && (msg.chat.type === 'group' || msg.chat.type === 'supergroup');
      if (isGroup) {
        const isOwner = !s.quizUserId || String(userId) === String(s.quizUserId);
        const isReplyToBot = msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.is_bot;
        if (!isOwner || !isReplyToBot) {
          return;
        }
      }
      if (isImage || docFile) {
        bot.sendMessage(chatId, t(lang, 'quiz_locked'));
        return;
      }
      handleHint(chatId, msg.text, userId);
      return;
    }

    const isGroup = msg.chat && (msg.chat.type === 'group' || msg.chat.type === 'supergroup');
    if (isGroup) {
      const isReplyToBot = msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.is_bot;
      if (!isReplyToBot) {
        return;
      }
    }

    if (isImage) {
      const imageReservation = tryReserveQuota(userId, 'image');
      if (!imageReservation) {
        bot.sendMessage(
          chatId,
          t(lang, getUserQuota(userId).isPremium ? 'quota_image_exhausted_premium' : 'quota_image_exhausted')
        );
        return;
      }

      let pendingGroupOwnerId = null;
      if (isGroupChat(msg.chat)) {
        const pending = pendingGroupMaterialOwners.get(chatId);
        pendingGroupOwnerId = userId;
        if (pending) {
          pending.count += 1;
        } else {
          pendingGroupMaterialOwners.set(chatId, { userId, count: 1 });
        }
      }

      try {
        const fileId = isPhoto ? msg.photo[msg.photo.length - 1].file_id : msg.document.file_id;
        const mimeType = isImageDoc ? msg.document.mime_type : 'image/jpeg';
        const imageBase64 = await downloadTelegramImageAsBase64(bot, fileId, mimeType);
        const userText = typeof msg.caption === 'string' ? msg.caption.trim() : '';
        const cleanMaterial = userText.slice(0, 1500); // Cap input at 1500 characters
        if (!commitQuotaReservation(imageReservation)) {
          throw new Error('Image quota reservation expired before processing completed');
        }

        clearHistory(chatId);
        setState(chatId, {
          state: 'IDLE',
          quiz: null,
          messageId: null,
          material: cleanMaterial,
          imageBase64,
          fileText: null,
          fileName: null,
          ownerUserId: isGroupChat(msg.chat) ? userId : null,
        });

        bot.sendMessage(
          chatId,
          t(lang, 'received_image'),
          { reply_markup: getChoiceKeyboard(lang) }
        );
      } catch (err) {
        releaseQuotaReservation(imageReservation);
        console.error('Failed to process incoming image:', err.message);
        bot.sendMessage(chatId, t(lang, 'image_download_failed'));
      } finally {
        if (pendingGroupOwnerId !== null) {
          const pending = pendingGroupMaterialOwners.get(chatId);
          if (pending && String(pending.userId) === String(pendingGroupOwnerId)) {
            pending.count -= 1;
            if (pending.count <= 0) pendingGroupMaterialOwners.delete(chatId);
          }
        }
      }
      return;
    }

    if (docFile) {
      await handleDocumentMessage(msg, docFile);
      return;
    }

    // Text material routing: check if fresh material or contextual follow-up question
    const userText = (msg.text || '').trim();
    const cleanMaterial = userText.slice(0, 1500); // Cap input at 1500 characters

    const isExplicitExplain = /^(?:jelasin|jelaskan|terangkan|apa itu|tolong jelasin|tolong jelaskan|explain|what is|please explain)\b/i.test(cleanMaterial);
    if (isExplicitExplain) {
      if (!canExplain(userId)) {
        bot.sendMessage(
          chatId,
          exhaustedText(lang, 'explain', userId)
        );
        return;
      }
      clearHistory(chatId);
      setState(chatId, {
        material: cleanMaterial,
        imageBase64: null,
        ownerUserId: isGroupChat(msg.chat) ? userId : null,
      });
      await handleExplain(chatId, cleanMaterial, null, userId);
      return;
    }

    if (cleanMaterial.length > 400) {
      clearHistory(chatId);
      setState(chatId, {
        state: 'IDLE',
        quiz: null,
        messageId: null,
        material: cleanMaterial,
        imageBase64: null,
        ownerUserId: isGroupChat(msg.chat) ? userId : null,
      });

      bot.sendMessage(
        chatId,
        t(lang, 'received_material'),
        { reply_markup: getChoiceKeyboard(lang) }
      );
      return;
    }

    if ((s.state === 'IDLE' || s.state === 'QUIZ_DONE') && s.history && s.history.length > 0) {
      handleFollowUp(chatId, cleanMaterial, userId);
      return;
    }

    setState(chatId, {
      state: 'IDLE',
      quiz: null,
      messageId: null,
      material: cleanMaterial,
      imageBase64: null,
      ownerUserId: isGroupChat(msg.chat) ? userId : null,
    });

    bot.sendMessage(
      chatId,
      t(lang, 'received_material'),
      { reply_markup: getChoiceKeyboard(lang) }
    );
  });

  bot.on('callback_query', async (query) => {
    const chatId = query.message.chat.id;
    const userId = query.from ? query.from.id : chatId;
    const lang = getUserLanguage(userId);
    const data = query.data;
    const s = getState(chatId);

    try {
      // Language selection
      if (data.startsWith('LANG_')) {
        const targetLang = data.slice(5);
        setUserLanguage(userId, targetLang);
        await bot.answerCallbackQuery(query.id, {
          text: targetLang === 'en' ? 'Language set to English!' : 'Bahasa diatur ke Bahasa Indonesia!',
        }).catch(() => {});
        await bot.editMessageReplyMarkup(undefined, {
          chat_id: chatId,
          message_id: query.message.message_id,
        }).catch(() => {});
        bot.sendMessage(chatId, t(targetLang, 'language_set'));
        return;
      }

      // Learning loop feedback (👍 / 👎 under explanations)
      if (data.startsWith('FB_UP:') || data.startsWith('FB_DN:')) {
        const kind = data.startsWith('FB_UP:') ? 'up' : 'down';
        const recordId = data.slice(6);
        let result = { ok: false, reason: 'disabled' };
        if (learn) {
          try {
            result = learn.vote(recordId, userId, kind);
          } catch (e) {
            console.error('Learn vote failed:', e.message);
          }
        }
        if (!result.ok) {
          const key = result.reason === 'not_owner' ? 'fb_not_yours' : 'fb_expired';
          await bot.answerCallbackQuery(query.id, { text: t(lang, key) }).catch(() => {});
          return;
        }
        await bot.answerCallbackQuery(query.id, { text: t(lang, 'fb_thanks') }).catch(() => {});
        if (kind === 'down') {
          // Phase 2: swap in the one-tap reason chips (+ write-yours).
          await bot.editMessageReplyMarkup(reasonKeyboard(recordId, lang), {
            chat_id: chatId,
            message_id: query.message.message_id,
          }).catch(() => {});
        } else {
          await bot.editMessageReplyMarkup(undefined, {
            chat_id: chatId,
            message_id: query.message.message_id,
          }).catch(() => {});
        }
        return;
      }

      // Learning loop: one-tap downvote reason (Phase 2)
      if (data.startsWith('FB_R:')) {
        const rest = data.slice(5);
        const sep = rest.indexOf(':');
        const reason = sep === -1 ? '' : rest.slice(0, sep);
        const recordId = sep === -1 ? '' : rest.slice(sep + 1);
        let result = { ok: false, reason: 'disabled' };
        if (learn) {
          try {
            result = learn.setReason(recordId, userId, reason);
          } catch (e) {
            console.error('Learn setReason failed:', e.message);
          }
        }
        if (!result.ok) {
          const key = result.reason === 'not_owner' ? 'fb_not_yours' : 'fb_expired';
          await bot.answerCallbackQuery(query.id, { text: t(lang, key) }).catch(() => {});
          return;
        }
        await bot.answerCallbackQuery(query.id, { text: t(lang, 'fb_reason_thanks') }).catch(() => {});
        await bot.editMessageReplyMarkup(writeYoursKeyboard(recordId, lang), {
          chat_id: chatId,
          message_id: query.message.message_id,
        }).catch(() => {});
        return;
      }

      // Learning loop: "write your version" shortcut (Phase 2). Starts
      // the contribution draft with the question prefilled.
      if (data.startsWith('FB_W:')) {
        const recordId = data.slice(5);
        if (!query.message.chat || query.message.chat.type !== 'private') {
          await bot.answerCallbackQuery(query.id, { text: t(lang, 'contrib_private_only') }).catch(() => {});
          return;
        }
        let owner = null;
        let question = null;
        if (learn) {
          try {
            owner = learn.getOwnerId(recordId);
            question = learn.getQuestion(recordId);
          } catch (e) {
            console.error('Learn shortcut lookup failed:', e.message);
          }
        }
        if (owner === null || owner === undefined || String(owner) !== String(userId) || !question) {
          await bot.answerCallbackQuery(query.id, { text: t(lang, 'fb_not_yours') }).catch(() => {});
          return;
        }
        setState(chatId, {
          state: 'CONTRIB_ANSWER',
          contribQuestion: question,
          contribOwnerId: userId,
        });
        await bot.answerCallbackQuery(query.id).catch(() => {});
        await bot.editMessageReplyMarkup(undefined, {
          chat_id: chatId,
          message_id: query.message.message_id,
        }).catch(() => {});
        bot.sendMessage(chatId, t(lang, 'contrib_ask_answer'));
        return;
      }

      // Choice: quiz vs explain
      if (data === 'CHOICE_QUIZ' || data === 'CHOICE_EXPLAIN') {
        if (!canAccessGroupSession(query.message.chat, s, userId)) {
          denyGroupSessionAccess(bot, chatId, lang, query.id);
          return;
        }

        if (s.state === 'QUIZ_ACTIVE' || s.state === 'EXPLAIN_ACTIVE') {
          await bot.answerCallbackQuery(query.id, { text: t(lang, 'processing') });
          return;
        }

        if (data === 'CHOICE_QUIZ' && !canTakeQuiz(userId)) {
          await bot.answerCallbackQuery(query.id);
          await bot.editMessageReplyMarkup(undefined, {
            chat_id: chatId,
            message_id: query.message.message_id,
          }).catch(() => {});
          bot.sendMessage(
            chatId,
            exhaustedText(lang, 'quiz', userId)
          );
          return;
        }

        if (data === 'CHOICE_EXPLAIN' && !canExplain(userId)) {
          await bot.answerCallbackQuery(query.id);
          await bot.editMessageReplyMarkup(undefined, {
            chat_id: chatId,
            message_id: query.message.message_id,
          }).catch(() => {});
          bot.sendMessage(
            chatId,
            exhaustedText(lang, 'explain', userId)
          );
          return;
        }

        await bot.answerCallbackQuery(query.id);
        const material = s.material;
        const imageBase64 = s.imageBase64;
        if (!material && !imageBase64) {
          bot.sendMessage(chatId, t(lang, 'material_missing'));
          return;
        }
        // Acknowledge & clear old keyboard
        await bot.editMessageReplyMarkup(undefined, {
          chat_id: chatId,
          message_id: query.message.message_id,
        }).catch(() => {});

        setState(chatId, { choice: data });

        if (data === 'CHOICE_QUIZ') {
          handleQuiz(chatId, userId);
        } else {
          handleExplain(chatId, material, imageBase64, userId);
        }
        return;
      }

      // Answer click: A/B/C/D
      if (data.startsWith('ANS_')) {
        const answer = data.slice(4); // 'A'..'D'

        // Check if group quiz belongs to another user
        if (!canAccessGroupSession(query.message.chat, s, userId) ||
            (s.quizUserId && String(userId) !== String(s.quizUserId))) {
          denyGroupSessionAccess(bot, chatId, lang, query.id);
          return;
        }

        await bot.answerCallbackQuery(query.id);

        if (s.state !== 'AWAITING_ANSWER' || !s.quiz) {
          // Late or duplicate click: quiz already answered
          bot.sendMessage(chatId, t(lang, 'quiz_done_late'));
          return;
        }

        const quiz = s.quiz;
        const isCorrect = answer === quiz.correct_answer;

        // Mark quiz as answered (block double clicks)
        setState(chatId, { state: 'QUIZ_DONE', quizUserId: null, hintCount: 0 });

        // Record the Q&A so follow-up questions ("why is the answer C?")
        // reach the AI with this quiz in its conversation history,
        // including the stimulus the question depended on.
        const quizContext = quiz.stimulus
          ? `[Quiz TKA${quiz.strand ? ` - ${quiz.strand}` : ''}] Stimulus: ${quiz.stimulus} Question: ${quiz.question}`
          : `[Quiz] ${quiz.question}`;
        appendHistory(chatId, 'user', `${quizContext} My answer: ${answer}. ${quiz.options[answer] || ''}`);
        appendHistory(chatId, 'assistant', `Correct answer: ${quiz.correct_answer}. ${quiz.options[quiz.correct_answer] || ''}. ${quiz.explanation || ''}`);

        const emoji = isCorrect ? '✅' : '❌';
        const verdict = isCorrect ? t(lang, 'quiz_correct') : t(lang, 'quiz_incorrect');
        const header = `${emoji} *${verdict}*`;
        const correctNote = isCorrect
          ? ''
          : t(lang, 'quiz_correct_answer', { letter: quiz.correct_answer, text: quiz.options[quiz.correct_answer] });
        const yourAnswer = t(lang, 'quiz_your_answer', { letter: answer, text: quiz.options[answer] });
        const nextPrompt = t(lang, 'quiz_next_prompt');

        try {
          await bot.editMessageReplyMarkup(undefined, {
            chat_id: chatId,
            message_id: query.message.message_id,
          });
        } catch (e) { /* best effort */ }

        await sendSmart(
          bot,
          chatId,
          `${header}\n${yourAnswer}${correctNote}\n\n` +
            `💡 _${quiz.explanation}_\n\n` +
            `${nextPrompt}`,
          { rich: true }
        );
        return;
      }
    } catch (e) {
      console.error('callback_query handler error:', e);
      try { await bot.answerCallbackQuery(query.id, { text: 'Waduh, error. Coba lagi ya 😅' }); } catch (_) {}
      bot.sendMessage(chatId, t(lang, 'ai_busy')).catch(() => {});
    }
  });

  // Document upload: extract the file's text on our side, then treat that
  // text as study material. The AI models never see the raw file, so no
  // multimodal file support is needed. Long files are distilled once into a
  // compact topic outline (<=1500 chars) that the existing quiz and explain
  // flows already know how to consume.
  async function handleDocumentMessage(msg, doc) {
    const chatId = msg.chat.id;
    const userId = msg.from ? msg.from.id : chatId;
    const lang = getUserLanguage(userId);

    if (doc.file_size && doc.file_size > MAX_FILE_BYTES) {
      bot.sendMessage(chatId, t(lang, 'file_too_large'));
      return;
    }

    let format = detectFormat(doc.file_name, doc.mime_type);
    let buffer = null;

    // Last chance for files Telegram labels generically: download first and
    // sniff the magic bytes before giving up on the format.
    if (!format) {
      try {
        buffer = await downloadTelegramFileBuffer(bot, doc.file_id, MAX_FILE_BYTES);
      } catch (err) {
        console.error('Failed to download incoming document:', err.message);
        bot.sendMessage(chatId, /too large/i.test(err.message) ? t(lang, 'file_too_large') : t(lang, 'file_failed'));
        return;
      }
      format = sniffFormat(buffer);
      if (!format) {
        bot.sendMessage(chatId, t(lang, 'file_unsupported'));
        return;
      }
    }

    const reservation = tryReserveQuota(userId, 'file');
    if (!reservation) {
      bot.sendMessage(
        chatId,
        t(lang, getUserQuota(userId).isPremium ? 'quota_file_exhausted_premium' : 'quota_file_exhausted')
      );
      return;
    }
    let reservationCommitted = false;

    let pendingGroupOwnerId = null;
    if (isGroupChat(msg.chat)) {
      const pending = pendingGroupMaterialOwners.get(chatId);
      pendingGroupOwnerId = userId;
      if (pending) {
        pending.count += 1;
      } else {
        pendingGroupMaterialOwners.set(chatId, { userId, count: 1 });
      }
    }

    try {
      bot.sendMessage(chatId, t(lang, 'file_processing')).catch(() => {});
      if (!buffer) {
        buffer = await downloadTelegramFileBuffer(bot, doc.file_id, MAX_FILE_BYTES);
      }
      const rawText = await extractText(buffer, format, { priority: isPriority(userId) });

      if (!rawText || rawText.replace(/\s/g, '').length < 20) {
        releaseQuotaReservation(reservation);
        bot.sendMessage(chatId, t(lang, 'file_no_text'));
        return;
      }

      if (!commitQuotaReservation(reservation)) {
        throw new Error('File quota reservation expired before processing completed');
      }
      reservationCommitted = true;

      // Distill long files into a topic outline once, at upload time, so
      // every later quiz/explain on this material stays fast and focused.
      let material = rawText;
      let outlined = false;
      const caption = typeof msg.caption === 'string' ? msg.caption.trim().slice(0, 500) : '';
      if (rawText.length > 1500) {
        try {
          const outline = await ask(
            buildFileOutlineUserPrompt(rawText, caption, doc.file_name || '', lang),
            lang === 'id' ? FILE_OUTLINE_SYSTEM_PROMPT_ID : FILE_OUTLINE_SYSTEM_PROMPT_EN,
            { maxTokens: 800, timeoutMs: 60000, priority: isPriority(userId), temperature: 0.2 }
          );
          const cleanOutline = (outline || '').trim();
          if (cleanOutline.length >= 40) {
            material = cleanOutline.slice(0, 1500);
            outlined = true;
          } else {
            material = rawText.slice(0, 1500);
          }
        } catch (outlineErr) {
          console.warn('File outline distillation failed, falling back to raw text:', outlineErr.message);
          material = rawText.slice(0, 1500);
        }
      } else if (caption) {
        material = `${rawText}\n\n${lang === 'id' ? 'Catatan' : 'Note'}: ${caption}`.slice(0, 1500);
      }

      clearHistory(chatId);
      setState(chatId, {
        state: 'IDLE',
        quiz: null,
        messageId: null,
        material,
        imageBase64: null,
        fileText: rawText,
        fileName: doc.file_name || '',
        ownerUserId: isGroupChat(msg.chat) ? userId : null,
      });

      let confirmText = t(lang, 'received_file', {
        name: doc.file_name || 'file',
        chars: rawText.length,
      });
      if (outlined) {
        confirmText += `\n${t(lang, 'file_outline_note')}`;
      }
      bot.sendMessage(chatId, confirmText, { reply_markup: getChoiceKeyboard(lang) });
    } catch (err) {
      if (!reservationCommitted) {
        releaseQuotaReservation(reservation);
      }
      console.error('Failed to process incoming document:', err.message);
      const failureKey =
        err && err.code === 'EXTRACT_QUEUE_FULL'
          ? 'file_queue_full'
          : /too large/i.test((err && err.message) || '')
            ? 'file_too_large'
            : 'file_failed';
      bot.sendMessage(chatId, t(lang, failureKey));
    } finally {
      if (pendingGroupOwnerId !== null) {
        const pending = pendingGroupMaterialOwners.get(chatId);
        if (pending && String(pending.userId) === String(pendingGroupOwnerId)) {
          pending.count -= 1;
          if (pending.count <= 0) pendingGroupMaterialOwners.delete(chatId);
        }
      }
    }
  }

  // Refuse quiz changes and provide a clue without leaking the answer
  const MAX_HINTS_PER_QUIZ = 2;

  async function handleHint(chatId, userMessage, userId = null) {
    const s = getState(chatId);
    const quiz = s.quiz;
    const uid = userId || chatId;
    const lang = getUserLanguage(uid);
    const isEn = lang === 'en';

    if (s.hintActive) {
      bot.sendMessage(chatId, t(lang, 'processing'));
      return;
    }

    const currentHints = s.hintCount || 0;
    if (currentHints >= MAX_HINTS_PER_QUIZ) {
      await sendSmart(bot, chatId, t(lang, 'hint_limit_reached'));
      return;
    }

    s.hintActive = true;
    s.hintCount = currentHints + 1;
    const typing = setInterval(() => bot.sendChatAction(chatId, 'typing').catch(() => {}), 4000);

    try {
      const optionsText = Object.entries(quiz.options)
        .map(([k, v]) => `${k}. ${v}`)
        .join('\n');
      const MAX_CHARS = 1500;
      const material = (s.material || '').slice(0, MAX_CHARS);
      const cleanMsg = (userMessage || '').trim().slice(0, 500);
      const prompt = isEn
        ? `Material:\n${material}\n\n` +
          `LOCKED quiz question (DO NOT change):\n${quiz.question}\n\nOptions:\n${optionsText}\n\n` +
          `User message: "${cleanMsg}"`
        : `Materi:\n${material}\n\n` +
          `Pertanyaan kuis yang DIKUNCI (JANGAN diubah):\n${quiz.question}\n\nPilihan:\n${optionsText}\n\n` +
          `Pesan user: "${cleanMsg}"`;
      const reply = await ask(prompt, getHintPrompt(lang), {
        maxTokens: 400,
        timeoutMs: 30000,
        priority: isPriority(uid),
        temperature: 0.2,
      });
      await sendSmart(bot, chatId, cleanMarkdown(reply));
    } catch (e) {
      console.error('Hint error:', e);
      await sendSmart(bot, chatId, t(lang, 'hint_refusal'));
    } finally {
      s.hintActive = false;
      clearInterval(typing);
    }
  }

  // --- Learning loop helpers (v1.3.2) -------------------------------------
  function feedbackKeyboard(id, lang) {
    return {
      inline_keyboard: [
        [
          { text: t(lang, 'fb_helpful'), callback_data: `FB_UP:${id}` },
          { text: t(lang, 'fb_not_helpful'), callback_data: `FB_DN:${id}` },
        ],
      ],
    };
  }

  // After a downvote: one-tap reasons plus the "write your version"
  // shortcut into the contribution flow (Phase 2).
  function reasonKeyboard(id, lang) {
    return {
      inline_keyboard: [
        [
          { text: t(lang, 'fb_r_singkat'), callback_data: `FB_R:singkat:${id}` },
          { text: t(lang, 'fb_r_sulit'), callback_data: `FB_R:sulit:${id}` },
        ],
        [
          { text: t(lang, 'fb_r_salah'), callback_data: `FB_R:salah:${id}` },
          { text: t(lang, 'fb_r_lain'), callback_data: `FB_R:lain:${id}` },
        ],
        [{ text: t(lang, 'fb_write_yours'), callback_data: `FB_W:${id}` }],
      ],
    };
  }

  function writeYoursKeyboard(id, lang) {
    return {
      inline_keyboard: [
        [{ text: t(lang, 'fb_write_yours'), callback_data: `FB_W:${id}` }],
      ],
    };
  }

  // Explain system prompt plus, when available, the stage-1 keyword
  // candidates. The block itself instructs the model to judge relevance
  // (stage 2) before using any candidate.
  function explainSystemPrompt(lang, questionText) {
    let prompt = getExplainPrompt(lang);
    if (learn && questionText) {
      try {
        const block = learn.buildCandidateBlock(
          learn.findCandidates(questionText, lang),
          lang
        );
        if (block) prompt += '\n\n' + block;
      } catch (e) {
        console.error('Learn injection failed:', e.message);
      }
    }
    return prompt;
  }

  // Send an explanation with 👍 👎 feedback buttons attached. The Q&A
  // pair is held as a pending record and only persisted if the user
  // actually votes (see learn.vote).
  async function sendExplainWithFeedback(chatId, uid, lang, question, answer) {
    let pendingId = null;
    if (learn) {
      try {
        pendingId = learn.registerPending({ ownerUserId: uid, lang, question, answer });
      } catch (_) {
        pendingId = null;
      }
    }
    try {
      return await sendSmart(bot, chatId, cleanMarkdown(answer), {
        rich: true,
        reply_markup: pendingId ? feedbackKeyboard(pendingId, lang) : undefined,
      });
    } catch (e) {
      if (pendingId && learn) learn.discardPending(pendingId);
      throw e;
    }
  }

  async function handleFollowUp(chatId, question, userId = null) {
    const uid = userId || chatId;
    const lang = getUserLanguage(uid);
    if (!canExplain(uid)) {
      bot.sendMessage(
        chatId,
        exhaustedText(lang, 'explain', uid)
      );
      return;
    }

    const s = getState(chatId);
    const reservation = tryReserveQuota(uid, 'explain');
    if (!reservation) {
      bot.sendMessage(chatId, exhaustedText(lang, 'explain', uid));
      return;
    }
    let reservationCommitted = false;
    setState(chatId, { state: 'EXPLAIN_ACTIVE' });
    const typing = setInterval(() => bot.sendChatAction(chatId, 'typing').catch(() => {}), 4000);

    try {
      const cleanQuestion = (question || '').slice(0, 1500);
    const reply = await ask(cleanQuestion, explainSystemPrompt(lang, cleanQuestion), {
      maxTokens: 3000,
      timeoutMs: 75000,
      history: s.history,
      priority: isPriority(uid),
        temperature: 0.2,
      });

      appendHistory(chatId, 'user', cleanQuestion);
      appendHistory(chatId, 'assistant', reply);
      if (!commitQuotaReservation(reservation)) {
        throw new Error('Explain quota reservation could not be committed');
      }
      reservationCommitted = true;
      setState(chatId, { state: 'IDLE' });
      await sendExplainWithFeedback(chatId, uid, lang, cleanQuestion, reply);
    } catch (e) {
      if (!reservationCommitted) releaseQuotaReservation(reservation);
      console.error('Follow-up error:', e);
      setState(chatId, { state: 'IDLE' });
      bot.sendMessage(chatId, t(lang, 'ai_busy')).catch(() => {});
    } finally {
      clearInterval(typing);
    }
  }

  async function handleQuiz(chatId, userId = null) {
    const uid = userId || chatId;
    const lang = getUserLanguage(uid);
    const s = getState(chatId);
    const reservation = tryReserveQuota(uid, 'quiz');
    if (!reservation) {
      bot.sendMessage(chatId, exhaustedText(lang, 'quiz', uid));
      return;
    }
    let reservationCommitted = false;
    setState(chatId, { state: 'QUIZ_ACTIVE' });
    bot.sendMessage(chatId, t(lang, 'generating_quiz'));
    const typing = setInterval(() => bot.sendChatAction(chatId, 'typing').catch(() => {}), 4000);

    try {
      // For uploaded files, s.material holds only the distilled outline;
      // the full extracted text in s.fileText grounds the quiz in what the
      // document actually says instead of a lossy summary.
      const quizMaterial = s.fileText && s.fileText.trim() ? s.fileText : s.material;
      const quiz = await generateQuiz(quizMaterial, s.imageBase64, { lang, priority: isPriority(uid) });
      if (!commitQuotaReservation(reservation)) {
        throw new Error('Quiz quota reservation could not be committed');
      }
      reservationCommitted = true;
      const sent = await sendSmart(bot, chatId, buildQuestionText(quiz, lang), {
        reply_markup: buildQuizKeyboard(),
        rich: true,
      });
      setState(chatId, {
        state: 'AWAITING_ANSWER',
        quiz,
        messageId: sent.message_id,
        imageBase64: null,
        quizUserId: uid,
        hintCount: 0,
      });
    } catch (e) {
      if (!reservationCommitted) releaseQuotaReservation(reservation);
      console.error('Quiz generation error:', e);
      setState(chatId, { state: 'IDLE', quiz: null, imageBase64: null });
      bot.sendMessage(chatId, t(lang, 'ai_busy')).catch(() => {});
    } finally {
      clearInterval(typing);
    }
  }

  async function handleExplain(chatId, material, imageBase64 = null, userId = null) {
    const uid = userId || chatId;
    const lang = getUserLanguage(uid);
    const reservation = tryReserveQuota(uid, 'explain');
    if (!reservation) {
      bot.sendMessage(chatId, exhaustedText(lang, 'explain', uid));
      return;
    }
    let reservationCommitted = false;
    setState(chatId, { state: 'EXPLAIN_ACTIVE' });
    bot.sendMessage(chatId, t(lang, 'explaining'));
    const typing = setInterval(() => bot.sendChatAction(chatId, 'typing').catch(() => {}), 4000);

    try {
      const MAX_CHARS = 1500;
      const trimmed = (material || '').slice(0, MAX_CHARS);

      // Check token/response cache
      const cacheKey = !imageBase64 && trimmed ? responseCache.makeKey('explain', lang, trimmed) : null;
      if (cacheKey) {
        const cached = responseCache.get(cacheKey);
        if (cached) {
          const userDescriptor = trimmed || '';
          if (userDescriptor) {
            appendHistory(chatId, 'user', userDescriptor);
          }
          appendHistory(chatId, 'assistant', cached);
          if (!commitQuotaReservation(reservation)) {
            throw new Error('Explain quota reservation could not be committed');
          }
          reservationCommitted = true;
          await sendExplainWithFeedback(chatId, uid, lang, trimmed, cached);
          setState(chatId, { state: 'IDLE', imageBase64: null });
          return;
        }
      }

      const complexity = classifyComplexity(trimmed);
      const isHeavy = Boolean(imageBase64) || complexity === 'heavy';
      const maxTokens = isHeavy ? 3200 : 3000;
      const timeoutMs = isHeavy ? 90000 : 75000;
      const isEn = lang === 'en';

      const prompt = imageBase64 && (!trimmed || !trimmed.trim())
        ? (isEn ? 'Explain the material in the following image in detail, step by step, so it is easy to understand.' : 'Jelaskan materi yang ada pada gambar berikut secara bertahap dan mudah dipahami.')
        : (isEn ? `Study material from user:\n\n${trimmed}` : `Materi dari user:\n\n${trimmed}`);

      const explanation = await ask(
        prompt,
        explainSystemPrompt(lang, trimmed),
        { maxTokens, timeoutMs, imageBase64, temperature: 0.2, priority: isPriority(uid), history: getState(chatId).history }
      );

      if (cacheKey) {
        responseCache.set(cacheKey, explanation);
      }

      const userDescriptor = trimmed || (imageBase64 ? (isEn ? '[Visual/image material attached]' : '[Materi visual/gambar terlampir]') : '');
      if (userDescriptor) {
        appendHistory(chatId, 'user', userDescriptor);
      }
      appendHistory(chatId, 'assistant', explanation);

      if (!commitQuotaReservation(reservation)) {
        throw new Error('Explain quota reservation could not be committed');
      }
      reservationCommitted = true;
      await sendExplainWithFeedback(chatId, uid, lang, trimmed || userDescriptor, explanation);
      setState(chatId, { state: 'IDLE', imageBase64: null });
    } catch (e) {
      if (!reservationCommitted) releaseQuotaReservation(reservation);
      console.error('Explain error:', e);
      setState(chatId, { state: 'IDLE', imageBase64: null });
      bot.sendMessage(chatId, t(lang, 'ai_busy')).catch(() => {});
    } finally {
      clearInterval(typing);
    }
  }
}

function isBroadcasting() {
  return isBroadcastingActive;
}

function setBotInstance(bot) {
  botInstance = bot;
}

function getBotInstance() {
  return botInstance;
}

async function sendDirectMessage(userId, text, opts = {}) {
  if (!botInstance) {
    throw new Error('Bot instance belum diinisialisasi');
  }
  if (!userId) {
    throw new Error('User ID tidak boleh kosong');
  }
  try {
    const result = await sendSmart(botInstance, userId, text, opts);
    return {
      success: true,
      messageId: result?.message_id,
    };
  } catch (err) {
    throw new Error(`Gagal mengirim pesan ke ${userId}: ${err.message || String(err)}`);
  }
}

async function broadcastMessage(text, options = {}) {
  if (isBroadcastingActive) {
    throw new Error('Broadcast sedang berjalan');
  }
  if (!botInstance) {
    throw new Error('Bot instance belum diinisialisasi');
  }
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new Error('Pesan broadcast tidak boleh kosong');
  }

  isBroadcastingActive = true;
  try {
    const allUsers = typeof store.getAllUsers === 'function'
      ? store.getAllUsers()
      : (typeof getAllUsers === 'function' ? getAllUsers() : []);
    const validUsers = allUsers.filter((u) => {
      if (!u || u.userId === undefined || u.userId === null) return false;
      const strId = String(u.userId).trim();
      return /^-?\d+$/.test(strId);
    });

    const delayMs = typeof options.delayMs === 'number'
      ? options.delayMs
      : (typeof options.delay === 'number' ? options.delay : 60);

    let sent = 0;
    const failures = [];

    for (let i = 0; i < validUsers.length; i++) {
      const user = validUsers[i];
      try {
        await sendSmart(botInstance, user.userId, text);
        sent++;
      } catch (err) {
        failures.push({
          userId: user.userId,
          error: err.message || String(err),
        });
      }

      if (i < validUsers.length - 1 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    return {
      total: validUsers.length,
      sent,
      failed: failures.length,
      failures,
    };
  } finally {
    isBroadcastingActive = false;
  }
}

module.exports = {
  register,
  getState,
  setState,
  appendHistory,
  clearHistory,
  cleanupIdleUsers,
  IDLE_TTL_MS,
  downloadTelegramImageAsBase64,
  downloadTelegramFileBuffer,
  sendSmart,
  splitIntoChunks,
  sendDirectMessage,
  broadcastMessage,
  isBroadcasting,
  setBotInstance,
  getBotInstance,
};
