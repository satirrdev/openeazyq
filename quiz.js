const { ask, extractJson, ERROR_MSG } = require('./llm');
const { latexToUnicode } = require('./math');
const { responseCache } = require('./cache');
const {
  getQuizPrompt,
  getExplainPrompt,
  getHintPrompt,
  QUIZ_SYSTEM_PROMPT_ID,
  EXPLAIN_SYSTEM_PROMPT_ID,
  HINT_SYSTEM_PROMPT_ID,
} = require('./i18n');

const QUIZ_SYSTEM_PROMPT = QUIZ_SYSTEM_PROMPT_ID;
const EXPLAIN_SYSTEM_PROMPT = EXPLAIN_SYSTEM_PROMPT_ID;
const HINT_SYSTEM_PROMPT = HINT_SYSTEM_PROMPT_ID;

// Truncate overly long material to stay within safe token limits
const MAX_MATERIAL_CHARS = 4000;
function truncateMaterial(text) {
  if (text.length <= MAX_MATERIAL_CHARS) return text;
  return text.slice(0, MAX_MATERIAL_CHARS) + '\n\n(...materi dipotong karena kepanjangan)';
}

function classifyComplexity(text) {
  if (!text || typeof text !== 'string') return 'light';
  const trimmed = text.trim();
  if (trimmed.length > 500) return 'heavy';

  const hasMathSymbols = /(\\[a-zA-Z]+|[∫∑∏∂√±≤≥≠≈×÷]|d\/dx|\^|_\{|\b(lim|det|matrix|sin|cos|tan)\b)/i.test(trimmed);
  if (hasMathSymbols) return 'heavy';

  const hasStemKeywords = /\b(integral|turunan|kalkulus|diferensial|matriks|vektor|trigonometri|aljabar|polinomial|eigen|termodinamika|kinematika|stokiometri|stoikiometri|algoritma|kompleksitas|pseudocode|pembuktian|olimpiade|utbk)\b/i.test(trimmed);
  if (hasStemKeywords) return 'heavy';

  const hasCode = /```|function\s+\w+|def\s+\w+|class\s+\w+/.test(trimmed);
  if (hasCode) return 'heavy';

  return 'light';
}

// TKA SMP strands (Literasi & Numerasi) with everyday-life topic seeds.
// The seeds are only starting points for the model to invent a fresh story
// each time — they are NOT a bank of canned questions.
const TKA_STRANDS = ['literasi', 'numerasi'];
const TKA_TOPIC_SEEDS = {
  literasi: [
    'pengumuman lomba di sekolah',
    'jadwal piket kelas',
    'brosur pameran sekolah',
    'cerita liburan keluarga',
    'berita gotong royong di kampung',
    'pesan di grup kelas',
    'artikel tentang menjaga kesehatan',
    'dongeng daerah',
  ],
  numerasi: [
    'belanja di warung',
    'menabung uang saku',
    'perjalanan naik bus',
    'resep masakan',
    'diskon di toko',
    'luas halaman sekolah',
    'data nilai ulangan kelas',
    'jadwal kereta api',
  ],
};

function pickTkaStrand(strand) {
  if (strand === 'literasi' || strand === 'numerasi') return strand;
  return TKA_STRANDS[Math.floor(Math.random() * TKA_STRANDS.length)];
}

function pickTkaTopicSeed(strand) {
  const seeds = TKA_TOPIC_SEEDS[strand] || TKA_TOPIC_SEEDS.numerasi;
  return seeds[Math.floor(Math.random() * seeds.length)];
}

// Detect an explicitly requested strand in the user's text, e.g.
// "/quiz bangun ruang numerasi" must produce Numerasi, never Literasi.
// The strand word mentioned last wins ("/quiz literasi numerasi" is a
// numerasi request); returns undefined when neither word appears.
function detectTkaStrandFromText(text) {
  if (!text || typeof text !== 'string') return undefined;
  const lower = text.toLowerCase();
  const lastNumerasi = lower.lastIndexOf('numerasi');
  const lastLiterasi = lower.lastIndexOf('literasi');
  if (lastNumerasi === -1 && lastLiterasi === -1) return undefined;
  return lastNumerasi > lastLiterasi ? 'numerasi' : 'literasi';
}

// Keep the explanation short enough to read at a glance right after
// answering (the user asked for a short explanation on answer).
const MAX_EXPLANATION_CHARS = 300;

function validateQuiz(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const { question, options, correct_answer: correct, explanation, stimulus, strand } = obj;
  if (typeof question !== 'string' || !question.trim()) return null;
  if (!options || !['A', 'B', 'C', 'D'].includes(correct)) return null;
  if (!['A', 'B', 'C', 'D'].every((k) => typeof options[k] === 'string' && options[k].trim())) return null;
  if (typeof explanation !== 'string' || !explanation.trim()) return null;
  if (explanation.trim().length > MAX_EXPLANATION_CHARS) return null;
  // TKA story questions always carry a short everyday-life stimulus
  // (2-4 sentences) that the question depends on.
  if (typeof stimulus !== 'string' || !stimulus.trim()) return null;
  return {
    stimulus: latexToUnicode(stimulus.trim()),
    strand: strand === 'literasi' || strand === 'numerasi' ? strand : undefined,
    question: latexToUnicode(question.trim()),
    options: {
      A: latexToUnicode(options.A.trim()),
      B: latexToUnicode(options.B.trim()),
      C: latexToUnicode(options.C.trim()),
      D: latexToUnicode(options.D.trim()),
    },
    correct_answer: correct,
    explanation: latexToUnicode(explanation.trim()),
  };
}

// Shuffle the four options (Fisher-Yates) and remap correct_answer, so the
// correct answer does not sit in a predictable position and does not stand
// out by letter alone.
function shuffleQuizOptions(quiz) {
  const letters = ['A', 'B', 'C', 'D'];
  const entries = letters.map((letter) => ({ letter, text: quiz.options[letter] }));
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
  const options = {};
  let correct = null;
  entries.forEach((entry, idx) => {
    const letter = letters[idx];
    options[letter] = entry.text;
    if (entry.letter === quiz.correct_answer) correct = letter;
  });
  return { ...quiz, options, correct_answer: correct };
}

// Generate 1 TKA SMP story question (soal cerita, Literasi or Numerasi).
// The user-provided material, when present, is only the topic anchor for
// the story; with no material the generator invents a fresh everyday-life
// story from a random topic seed, so /quiz works with no input at all.
async function generateQuiz(material, imageBase64 = null, opts = {}) {
  const lang = (opts && opts.lang) || 'id';
  const cacheKey = !imageBase64 && material ? responseCache.makeKey('quiz', lang, material) : null;
  if (cacheKey) {
    const cached = responseCache.get(cacheKey);
    if (cached) return cached;
  }

  // Explicit strand request in the user's text wins over the random pick:
  // "/quiz bangun ruang numerasi" must never come back as Literasi.
  const strand = pickTkaStrand((opts && opts.strand) || detectTkaStrandFromText(material));
  // A random everyday topic seed is only used when the user gave no anchor
  // of their own; with material or an image, the anchor IS the topic, and
  // a random seed would only pull the story off-topic.
  const hasAnchor = Boolean((material && material.trim()) || imageBase64);
  const topicSeed = hasAnchor ? null : pickTkaTopicSeed(strand);
  const complexity = classifyComplexity(material);
  const timeoutMs = imageBase64 || complexity === 'heavy' ? 45000 : 30000;
  const systemPrompt = getQuizPrompt(lang);

  const isEn = lang === 'en';
  const strandLabel = isEn
    ? (strand === 'literasi' ? 'Literasi (reading literacy)' : 'Numerasi (numeracy)')
    : (strand === 'literasi' ? 'Literasi' : 'Numerasi');
  const contextLine = isEn
    ? `TKA SMP strand: ${strandLabel}.` + (topicSeed ? `\nStory context: ${topicSeed}.` : '')
    : `Strand TKA SMP: ${strandLabel}.` + (topicSeed ? `\nKonteks cerita: ${topicSeed}.` : '');
  const topicLine = material && material.trim()
    ? (isEn ? `\nTopic from the user's material (use only as the story anchor):\n\n${truncateMaterial(material)}` : `\nTopik dari materi user (jadikan jangkar cerita saja):\n\n${truncateMaterial(material)}`)
    : '';
  const imageLine = imageBase64
    ? (isEn ? '\nAnalyze the study material in the image below and use its topic as the story anchor.' : '\nAnalisis materi pelajaran pada gambar berikut dan pakai topiknya sebagai jangkar cerita.')
    : '';
  const prompt = `${contextLine}${topicLine}${imageLine}\n\n` +
    (isEn ? 'Create 1 TKA SMP story question following the system prompt.' : 'Buat 1 soal cerita TKA SMP sesuai system prompt.');
  const retrySuffix = isEn
    ? '\n\n(CRITICAL: return ONLY valid JSON matching the schema, with no other text!)'
    : '\n\n(PENTING: kembalikan HANYA JSON valid sesuai schema, tanpa teks lain!)';
  let lastErr = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await ask(
        attempt === 0 ? prompt : prompt + retrySuffix,
        systemPrompt,
        {
          maxTokens: 800,
          timeoutMs,
          imageBase64,
          priority: Boolean(opts.priority),
          // Higher temperature than the old 0.2: every TKA question should
          // feel fresh (new story, new numbers, new answer position),
          // not a templated repeat.
          temperature: 0.7,
          stop: ['}\n\n', '}\n```'],
        }
      );
      const json = extractJson(raw);
      const quiz = validateQuiz(json);
      if (quiz) {
        const finished = shuffleQuizOptions({ ...quiz, strand });
        if (cacheKey) responseCache.set(cacheKey, finished);
        return finished;
      }
      lastErr = new Error('Quiz JSON tidak lolos validasi');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Gagal generate kuis');
}

// Dedicated TKA generator entry point: same engine as generateQuiz, with
// the strand selectable per call ('literasi' | 'numerasi', random otherwise).
async function generateTkaQuiz(material, opts = {}) {
  return generateQuiz(material, opts.imageBase64 || null, opts);
}

function buildQuizKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: 'A', callback_data: 'ANS_A' },
        { text: 'B', callback_data: 'ANS_B' },
        { text: 'C', callback_data: 'ANS_C' },
        { text: 'D', callback_data: 'ANS_D' },
      ],
    ],
  };
}

function buildQuestionText(quiz, lang = 'id') {
  const isEn = lang === 'en';
  // TKA quizzes carry a strand; older cached quizzes do not, and they keep
  // the previous header (Suite 5 in test_i18n_cache.js relies on it).
  const strandLabel = quiz.strand === 'literasi'
    ? 'Literasi'
    : quiz.strand === 'numerasi'
      ? 'Numerasi'
      : null;
  const header = strandLabel
    ? (isEn ? `📝 *TKA Quiz — ${strandLabel}!*` : `📝 *Kuis TKA — ${strandLabel}!*`)
    : (isEn ? '📝 *Quiz!*' : '📝 *Kuis!*');
  const footer = isEn ? 'Select your answer below 👇' : 'Pilih jawaban lu di bawah 👇';
  // The stimulus (short everyday-life story, 2-4 sentences) is shown first
  // in italics, then the question that depends on it.
  const stimulusBlock = quiz.stimulus ? `_${quiz.stimulus}_\n\n` : '';
  // Each option is its own paragraph (blank line between options):
  // Telegram's rich rendering collapses a single newline into a space,
  // which used to squeeze all four options into one flowing paragraph.
  return `${header}\n\n${stimulusBlock}${quiz.question}\n\n` +
    `*A.* ${quiz.options.A}\n\n` +
    `*B.* ${quiz.options.B}\n\n` +
    `*C.* ${quiz.options.C}\n\n` +
    `*D.* ${quiz.options.D}\n\n` +
    `${footer}`;
}

module.exports = {
  generateQuiz,
  generateTkaQuiz,
  validateQuiz,
  shuffleQuizOptions,
  pickTkaStrand,
  pickTkaTopicSeed,
  detectTkaStrandFromText,
  TKA_STRANDS,
  TKA_TOPIC_SEEDS,
  MAX_EXPLANATION_CHARS,
  classifyComplexity,
  buildQuizKeyboard,
  buildQuestionText,
  QUIZ_SYSTEM_PROMPT,
  EXPLAIN_SYSTEM_PROMPT,
  HINT_SYSTEM_PROMPT,
  getQuizPrompt,
  getExplainPrompt,
  getHintPrompt,
  ERROR_MSG,
};
