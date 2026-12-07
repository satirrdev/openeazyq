/**
 * Automated Test Suite for GampangBot: Dynamic Routing, Question Safety, Timeout Fix, and JSON Resilience
 * Path: tests/test_routing_timeout.js
 *
 * Covers:
 * 1. classifyComplexity(text) in quiz.js:
 *    - 'light' for conceptual non-STEM questions, short definitions, edge cases
 *    - 'heavy' for math symbols, STEM keywords, code blocks, or text > 500 chars
 * 2. Question delivery safety:
 *    - buildQuestionText(quiz) NEVER leaks quiz.correct_answer or quiz.explanation
 * 3. Dynamic Model Routing in quiz.js and bot.js:
 *    - Light questions route to Mimo v2.6 as primary model
 *    - Heavy questions route to DeepSeek as primary model
 *    - bot.js handleExplain and handleHint routing & token budgets
 * 4. Fallback execution & timeout fix in llm.js:
 *    - Primary model throws error or times out -> ask() executes fallbackModel
 *    - Both fail -> clean error thrown
 *    - AbortController and timeout forwarded to OpenAI completion call
 * 5. extractJson resilience in llm.js:
 *    - Handles trailing commas, markdown fences (with/without lang tag), leading text, trailing text
 * 6. End-to-End Quiz Generation Fallback & Robustness
 * 7. Telegram Multimodal Image Handling in bot.js
 * 8. Conversation Memory, Sliding Window, Reset Triggers & Follow-up Routing
 */

// Provide an API key before requiring dependencies; test models come from an explicit registry fixture.
process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-mock-api-key';
process.env.AI_BASE_URL = process.env.AI_BASE_URL || 'https://api.test-mock.local/v1';

const assert = require('assert').strict;
const { performance } = require('perf_hooks');
const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');
const store = require('../store');

const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const TMP_FILE = path.join(DATA_DIR, 'users.json.tmp');
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const PROVIDERS_TMP = path.join(DATA_DIR, 'providers.json.tmp');

let originalUsersFileExisted = false;
let originalUsersFileContent = null;
let originalProvidersFileExisted = false;
let originalProvidersFileContent = null;

if (fs.existsSync(USERS_FILE)) {
  originalUsersFileExisted = true;
  originalUsersFileContent = fs.readFileSync(USERS_FILE, 'utf8');
}

if (fs.existsSync(PROVIDERS_FILE)) {
  originalProvidersFileExisted = true;
  originalProvidersFileContent = fs.readFileSync(PROVIDERS_FILE, 'utf8');
  try {
    fs.unlinkSync(PROVIDERS_FILE);
  } catch (_) {}
}

// Use an explicit registry fixture rather than environment-selected models.
const MODEL_DEEPSEEK = 'deepseek-v4.1-flash:free';
const MODEL_MIMO = 'mimo-v2.6-flash:free';
const TEST_PROVIDER_REGISTRY = [
  {
    id: 'test_primary',
    name: 'Test Primary',
    type: 'openai',
    baseURL: 'https://api.test-mock.local/v1',
    apiKey: 'test-mock-api-key',
    model: MODEL_DEEPSEEK,
    supportsVision: true,
    enabled: true,
    status: 'active',
    lastChecked: 0,
    lastLatencyMs: 0,
    lastError: null,
    disabledUntil: 0,
  },
  {
    id: 'test_fallback',
    name: 'Test Fallback',
    type: 'openai',
    baseURL: 'https://api.test-mock.local/v1',
    apiKey: 'test-mock-api-key',
    model: MODEL_MIMO,
    supportsVision: false,
    enabled: true,
    status: 'active',
    lastChecked: 0,
    lastLatencyMs: 0,
    lastError: null,
    disabledUntil: 0,
  },
];
const providersModule = require('../providers');
function resetTestProviderRegistry() {
  fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(TEST_PROVIDER_REGISTRY, null, 2), 'utf8');
  providersModule.reloadProviders();
}
resetTestProviderRegistry();

function restorePersistenceState() {
  try {
    if (fs.existsSync(TMP_FILE)) {
      fs.unlinkSync(TMP_FILE);
    }
    if (fs.existsSync(PROVIDERS_TMP)) {
      fs.unlinkSync(PROVIDERS_TMP);
    }
  } catch (_) {}

  try {
    if (originalUsersFileExisted && originalUsersFileContent !== null) {
      fs.writeFileSync(USERS_FILE, originalUsersFileContent, 'utf8');
    } else if (fs.existsSync(USERS_FILE)) {
      fs.writeFileSync(USERS_FILE, '{}', 'utf8');
    }
  } catch (_) {}

  try {
    if (originalProvidersFileExisted && originalProvidersFileContent !== null) {
      fs.writeFileSync(PROVIDERS_FILE, originalProvidersFileContent, 'utf8');
    }
  } catch (_) {}
}

process.on('exit', restorePersistenceState);
process.on('SIGINT', () => {
  restorePersistenceState();
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  restorePersistenceState();
  console.error('Uncaught Exception during test execution:', err);
  process.exit(1);
});

// Intercept OpenAI prototype to control completions in isolation
const clientPrototype = (new OpenAI({ apiKey: 'dummy' })).chat.completions.constructor.prototype;
const originalCreate = clientPrototype.create;

// Import application modules under test
const {
  ask,
  extractJson,
  stripFences,
  ERROR_MSG,
} = require('../llm');

const {
  classifyComplexity,
  buildQuestionText,
  generateQuiz,
  buildQuizKeyboard,
  EXPLAIN_SYSTEM_PROMPT,
  HINT_SYSTEM_PROMPT,
} = require('../quiz');

const {
  register: registerBot,
  getState,
  setState,
  appendHistory,
  clearHistory,
  cleanupIdleUsers,
  IDLE_TTL_MS,
  downloadTelegramImageAsBase64,
  sendSmart,
  splitIntoChunks,
} = require('../bot');

// Test framework state
const registeredSuites = [];
let currentSuiteObj = null;
const testResults = [];

function suite(name, fn) {
  currentSuiteObj = { name, tests: [] };
  registeredSuites.push(currentSuiteObj);
  fn();
}

function test(name, fn) {
  currentSuiteObj.tests.push({ name, fn });
}

// Mock handler to intercept OpenAI completions
let mockHandler = null;
clientPrototype.create = async function (...args) {
  if (mockHandler) {
    return mockHandler(...args);
  }
  return { choices: [{ message: { content: '{}' } }] };
};

// Helper: Setup mock Telegram bot for testing bot.js handlers
function createMockBot() {
  const handlers = {};
  const sentMessages = [];
  const answeredCallbacks = [];
  const editedMarkups = [];
  const registeredCommands = [];
  const textHandlers = [];

  const mockBot = {
    onText: (pattern, cb) => {
      handlers['onText_' + pattern] = cb;
      textHandlers.push({ pattern, cb });
    },
    on: (event, cb) => {
      handlers[event] = cb;
    },
    sendMessage: async (chatId, text, opts) => {
      const msg = { message_id: 1000 + sentMessages.length, chatId, text, opts };
      sentMessages.push(msg);
      return msg;
    },
    sendChatAction: async (chatId, action) => {},
    answerCallbackQuery: async (id, opts) => {
      answeredCallbacks.push({ id, opts });
      return true;
    },
    editMessageReplyMarkup: async (replyMarkup, opts) => {
      editedMarkups.push({ replyMarkup, opts });
      return true;
    },
    getFileLink: async (fileId) => `https://api.telegram.org/file/bot-mock/${fileId}`,
    setMyCommands: async (commands) => {
      registeredCommands.push(commands);
      return true;
    },
  };

  registerBot(mockBot);

  const dispatch = async (msg) => {
    if (msg.text) {
      for (const th of textHandlers) {
        const match = msg.text.match(th.pattern);
        if (match) {
          await th.cb(msg, match);
        }
      }
    }
    if (handlers.message) {
      await handlers.message(msg);
    }
  };

  return { mockBot, handlers, sentMessages, answeredCallbacks, editedMarkups, registeredCommands, textHandlers, dispatch };
}

// ==========================================
// TEST SUITE DEFINITIONS
// ==========================================

function registerAllSuites() {

  // ----------------------------------------------------
  // SUITE 1: Question Complexity Classification
  // ----------------------------------------------------
  suite('1. Question Complexity Classification (classifyComplexity)', () => {
    test('1.1 Simple conceptual non-STEM topics classified as "light"', () => {
      const lightSamples = [
        'Ibukota Indonesia adalah Jakarta.',
        'Jelaskan pengertian fotosintesis pada daun secara umum.',
        'Siapakah bapak proklamator kemerdekaan Republik Indonesia?',
        'Siklus air hujan dan proses evaporasi air laut di atmosfer bumi.',
        'Pengertian respirasi aerob dan anaerob pada makhluk hidup.',
        'Ciri-ciri kingdom animalia dan plantae dalam biologi dasar.',
        'Perbedaan candi Hindu dan candi Buddha di Jawa Tengah.',
      ];

      for (const sample of lightSamples) {
        assert.strictEqual(
          classifyComplexity(sample),
          'light',
          `Expected "${sample}" to be classified as light`
        );
      }
    });

    test('1.2 Math symbols & LaTeX expressions trigger "heavy"', () => {
      const mathSamples = [
        'Hitunglah \\frac{3}{4} + \\sqrt{16}',
        'Rumus integral ∫ f(x) dx dari 0 sampai 1',
        'Penjumlahan deret ∑ i^2 untuk i=1..n',
        'Turunan parsial ∂z/∂x pada bidang multivariat',
        'Berapa nilai x jika x^2 + 2x - 3 = 0?',
        'Simbol ketidaksamaan: a ≤ b dan x ≥ y',
        'Operasi matriks dan determinan det(A)',
        'Limit fungsi lim x->0 (sin(x)/x)',
        'Nilai dari cos(π/2) dan tan(0)',
        'Perkalian silang vektor A × B',
        'Nilai turunan d/dx (x^3 + 2x)',
        'Notasi superskrip x^2 dan subskrip a_{i}',
        'Toleransi error ± 0.05 dan ketidaksamaan x ≠ 0',
      ];

      for (const sample of mathSamples) {
        assert.strictEqual(
          classifyComplexity(sample),
          'heavy',
          `Expected math expression "${sample}" to trigger heavy`
        );
      }
    });

    test('1.3 STEM keywords trigger "heavy" regardless of casing', () => {
      const stemKeywords = [
        'integral', 'turunan', 'kalkulus', 'diferensial', 'matriks',
        'vektor', 'trigonometri', 'aljabar', 'polinomial', 'eigen',
        'termodinamika', 'kinematika', 'stokiometri', 'stoikiometri',
        'algoritma', 'kompleksitas', 'pseudocode', 'pembuktian',
        'olimpiade', 'utbk',
      ];

      for (const kw of stemKeywords) {
        const textLower = `Berikut materi tentang ${kw} dasar untuk SMA.`;
        assert.strictEqual(
          classifyComplexity(textLower),
          'heavy',
          `Expected STEM keyword "${kw}" in lowercase to trigger heavy`
        );

        const textUpper = `SOAL LATIHAN ${kw.toUpperCase()} TINGKAT LANJUT`;
        assert.strictEqual(
          classifyComplexity(textUpper),
          'heavy',
          `Expected STEM keyword "${kw}" in uppercase to trigger heavy`
        );
      }
    });

    test('1.4 Code blocks and programming keywords trigger "heavy"', () => {
      const codeSamples = [
        '```python\nprint("Hello World")\n```',
        '```javascript\nconst a = 10;\n```',
        '```\nSELECT * FROM users;\n```',
        'function hitungGaji(jam, tarif) { return jam * tarif; }',
        'def solve(arr):\n    return sorted(arr)',
        'class BinaryTreeNode {\n    constructor(val) {}\n}',
      ];

      for (const sample of codeSamples) {
        assert.strictEqual(
          classifyComplexity(sample),
          'heavy',
          `Expected code sample to trigger heavy: ${sample.slice(0, 30)}`
        );
      }
    });

    test('1.5 Character length threshold: exactly 500 chars is light, 501 chars is heavy', () => {
      const text500 = 'A'.repeat(500);
      assert.strictEqual(text500.length, 500);
      assert.strictEqual(classifyComplexity(text500), 'light');

      const text501 = 'A'.repeat(501);
      assert.strictEqual(text501.length, 501);
      assert.strictEqual(classifyComplexity(text501), 'heavy');

      // Whitespace padding should be trimmed before length check
      const textPadded = '  ' + 'B'.repeat(500) + '  ';
      assert.strictEqual(classifyComplexity(textPadded), 'light', 'Trimmed 500 chars must remain light');
    });

    test('1.6 Falsy, non-string, and empty inputs safely return "light"', () => {
      assert.strictEqual(classifyComplexity(''), 'light');
      assert.strictEqual(classifyComplexity('   '), 'light');
      assert.strictEqual(classifyComplexity(null), 'light');
      assert.strictEqual(classifyComplexity(undefined), 'light');
      assert.strictEqual(classifyComplexity(12345), 'light');
      assert.strictEqual(classifyComplexity({ text: 'obj' }), 'light');
      assert.strictEqual(classifyComplexity(['kalkulus']), 'light');
    });
  });

  // ----------------------------------------------------
  // SUITE 2: Question Delivery Safety (buildQuestionText)
  // ----------------------------------------------------
  suite('2. Question Delivery Safety (buildQuestionText)', () => {
    const mockQuiz = {
      question: 'Berapakah hasil dari 2 + 2 × 2?',
      options: {
        A: '4',
        B: '6',
        C: '8',
        D: '10',
      },
      correct_answer: 'B',
      explanation: 'Sesuai aturan kabataku (urutan operasi), perkalian dihitung terlebih dahulu: 2 + 4 = 6.',
    };

    test('2.1 buildQuestionText NEVER contains or leaks quiz.explanation', () => {
      const rendered = buildQuestionText(mockQuiz);

      // Must not contain full explanation
      assert.strictEqual(
        rendered.includes(mockQuiz.explanation),
        false,
        'buildQuestionText must never contain quiz.explanation'
      );

      // Must not contain distinctive tokens from explanation
      assert.strictEqual(rendered.toLowerCase().includes('kabataku'), false);
      assert.strictEqual(rendered.toLowerCase().includes('urutan operasi'), false);
      assert.strictEqual(rendered.toLowerCase().includes('terlebih dahulu'), false);
    });

    test('2.2 buildQuestionText NEVER leaks quiz.correct_answer or answer indicator', () => {
      const rendered = buildQuestionText(mockQuiz);

      // Must not state the answer explicitly
      assert.strictEqual(/jawaban\s*(benar|nya|:)/i.test(rendered), false);
      assert.strictEqual(/kunci\s*(jawaban)?/i.test(rendered), false);
      assert.strictEqual(/correct/i.test(rendered), false);

      // Must not include selection indicator or checkmark
      assert.strictEqual(rendered.includes('✅'), false, 'Question must not contain checkmark ✅');
      assert.strictEqual(rendered.includes('✔'), false);
      assert.strictEqual(rendered.includes('B (jawaban)'), false);
      assert.strictEqual(rendered.includes('(B)'), false);
    });

    test('2.3 buildQuestionText contains only prompt, options A-D, and selection instructions', () => {
      const rendered = buildQuestionText(mockQuiz);

      assert.ok(rendered.startsWith('📝 *Kuis!*'));
      assert.ok(rendered.includes(mockQuiz.question));
      assert.ok(rendered.includes('*A.* 4'));
      assert.ok(rendered.includes('*B.* 6'));
      assert.ok(rendered.includes('*C.* 8'));
      assert.ok(rendered.includes('*D.* 10'));
      assert.ok(rendered.includes('Pilih jawaban lu di bawah 👇'));
    });

    test('2.4 Privacy verified with secret canary token in explanation', () => {
      const canarySecret = 'SECRET_CANARY_TOKEN_XYZ_98765_DO_NOT_LEAK';
      const secretQuiz = {
        question: 'Dimana letak Candi Borobudur?',
        options: {
          A: 'Magelang',
          B: 'Sleman',
          C: 'Bantul',
          D: 'Klaten',
        },
        correct_answer: 'A',
        explanation: `Terletak di Magelang, Jawa Tengah. ${canarySecret}`,
      };

      const rendered = buildQuestionText(secretQuiz);
      assert.strictEqual(
        rendered.includes(canarySecret),
        false,
        'Canary token from explanation must never leak into rendered question'
      );
    });

    test('2.5 All answer positions (A, B, C, D) render uniformly with zero bias', () => {
      for (const targetAnswer of ['A', 'B', 'C', 'D']) {
        const quizObj = {
          question: `Sample question targeting answer ${targetAnswer}`,
          options: { A: 'Alpha', B: 'Beta', C: 'Gamma', D: 'Delta' },
          correct_answer: targetAnswer,
          explanation: `Confidential reasoning for ${targetAnswer} being right.`,
        };
        const rendered = buildQuestionText(quizObj);

        // Ensure explanation never appears
        assert.strictEqual(rendered.includes(`Confidential reasoning for ${targetAnswer}`), false);

        // Ensure the correct answer letter is NOT highlighted or decorated differently
        assert.ok(rendered.includes('*A.* Alpha'));
        assert.ok(rendered.includes('*B.* Beta'));
        assert.ok(rendered.includes('*C.* Gamma'));
        assert.ok(rendered.includes('*D.* Delta'));
      }
    });
  });

  // ----------------------------------------------------
  // SUITE 3: Dynamic Model Routing in quiz.js and bot.js
  // ----------------------------------------------------
  suite('3. Dynamic Model Routing in quiz.js and bot.js', () => {
    // 3.1 Light material in quiz.js routes to DeepSeek
    test('3.1 quiz.js: Light material routes to DeepSeek (primary) with 30s timeout & 800 tokens', async () => {
      let capturedBody = null;
      let capturedOpts = null;

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Indonesia adalah negara kepulauan dengan ibu kota yang menjadi pusat pemerintahan. Kota ini terletak di Pulau Jawa dan menjadi pusat ekonomi negara.',
                  question: 'Apa ibukota Indonesia?',
                  options: { A: 'Jakarta', B: 'Bandung', C: 'Surabaya', D: 'Medan' },
                  correct_answer: 'A',
                  explanation: 'Jakarta adalah ibukota negara Indonesia.',
                }),
              },
            },
          ],
        };
      };

      const lightMaterial = 'Ibukota negara Indonesia adalah Jakarta.';
      const quiz = await generateQuiz(lightMaterial);

      assert.ok(quiz);
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, `Primary model for light question must be DeepSeek (${MODEL_DEEPSEEK})`);
      assert.strictEqual(capturedOpts.timeout, 30000, 'Light question timeout must be 30,000ms');
      assert.strictEqual(capturedBody.max_tokens, 800, 'Max tokens must be 800 for quiz generation');
    });

    // 3.2 Heavy material in quiz.js routes to DeepSeek
    test('3.2 quiz.js: Heavy material (math / STEM) routes to DeepSeek (primary) with 45s timeout & 800 tokens', async () => {
      let capturedBody = null;
      let capturedOpts = null;

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Di kelas matematika, Pak Budi menulis soal integral di papan tulis. Ia meminta siswa menghitung luas di bawah kurva dengan rumus integral tak tentu.',
                  question: 'Berapakah integral dari 2x dx?',
                  options: { A: 'x^2 + C', B: '2x^2 + C', C: 'x + C', D: '2 + C' },
                  correct_answer: 'A',
                  explanation: 'Hasil integral dari 2x dx adalah x^2 + C.',
                }),
              },
            },
          ],
        };
      };

      const heavyStemMaterial = 'Pelajari rumus integral kalkulus tak tentu: ∫ 2x dx = x² + C.';
      const quiz = await generateQuiz(heavyStemMaterial);

      assert.ok(quiz);
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, `Primary model for heavy question must be DeepSeek (${MODEL_DEEPSEEK})`);
      assert.strictEqual(capturedOpts.timeout, 45000, 'Heavy question timeout must be 45,000ms');
      assert.strictEqual(capturedBody.max_tokens, 800, 'Max tokens must be 800 for quiz generation');
    });

    // 3.3 Heavy material by length in quiz.js
    test('3.3 quiz.js: Heavy material by length (>500 chars) routes to DeepSeek as primary', async () => {
      let capturedModel = null;
      mockHandler = async (body) => {
        capturedModel = body.model;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Revolusi industri mengubah cara manusia bekerja dan hidup di kota-kota besar. Banyak pabrik berdiri dan pekerjaan baru bermunculan di mana-mana.',
                  question: 'Apa simpulan teks panjang?',
                  options: { A: 'Opsi A', B: 'Opsi B', C: 'Opsi C', D: 'Opsi D' },
                  correct_answer: 'A',
                  explanation: 'Penjelasan umum.',
                }),
              },
            },
          ],
        };
      };

      const longProse = 'Revolusi industri mengubah tatanan sosial dunia secara bertahap. '.repeat(15);
      assert.ok(longProse.length > 500);

      await generateQuiz(longProse);
      assert.strictEqual(capturedModel, MODEL_DEEPSEEK, 'Material > 500 characters must route to DeepSeek as primary');
    });

    // 3.4 bot.js: handleExplain with light material routes to DeepSeek, 2500 tokens, 75s timeout
    test('3.4 bot.js: handleExplain with light material routes to DeepSeek (primary) with 3000 tokens & 75s timeout', async () => {
      const { handlers } = createMockBot();
      const chatId = 2001;

      let capturedBody = null;
      let capturedOpts = null;
      let resolveCall;
      const callPromise = new Promise((resolve) => { resolveCall = resolve; });

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        resolveCall();
        return {
          choices: [{ message: { content: 'Ini penjelasan fotosintesis yang gampang dipahami.' } }],
        };
      };

      // User sends light material
      handlers.message({
        chat: { id: chatId },
        text: 'Fotosintesis adalah proses pembentukan makanan pada tumbuhan hijau.',
      });

      // User clicks 'CHOICE_EXPLAIN'
      await handlers.callback_query({
        id: 'cb_explain_light',
        message: { chat: { id: chatId }, message_id: 50 },
        data: 'CHOICE_EXPLAIN',
      });

      await callPromise;
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(capturedBody, 'LLM call should have been triggered');
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, 'Light explanation must use DeepSeek as primary');
      assert.strictEqual(capturedBody.max_tokens, 3000, 'Light explanation max_tokens must be 3000');
      assert.strictEqual(capturedOpts.timeout, 75000, 'Light explanation timeout must be 75,000ms');
    });

    // 3.5 bot.js: handleExplain with heavy material routes to DeepSeek, 3200 tokens, 90s timeout
    test('3.5 bot.js: handleExplain with heavy material routes to DeepSeek (primary) with 3200 tokens & 90s timeout', async () => {
      const { handlers } = createMockBot();
      const chatId = 2002;

      let capturedBody = null;
      let capturedOpts = null;
      let resolveCall;
      const callPromise = new Promise((resolve) => { resolveCall = resolve; });

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        resolveCall();
        return {
          choices: [{ message: { content: 'Penjelasan kalkulus integral dan diferensial.' } }],
        };
      };

      // User sends heavy STEM material
      handlers.message({
        chat: { id: chatId },
        text: 'Rumus turunan diferensial kalkulus: d/dx (x^n) = n*x^(n-1). Tentukan integral \\int x dx.',
      });

      // User clicks 'CHOICE_EXPLAIN'
      await handlers.callback_query({
        id: 'cb_explain_heavy',
        message: { chat: { id: chatId }, message_id: 51 },
        data: 'CHOICE_EXPLAIN',
      });

      await callPromise;
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(capturedBody, 'LLM call should have been triggered');
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, 'Heavy explanation must use DeepSeek as primary');
      assert.strictEqual(capturedBody.max_tokens, 3200, 'Heavy explanation max_tokens must be 3200');
      assert.strictEqual(capturedOpts.timeout, 90000, 'Heavy explanation timeout must be 90,000ms');
    });

    // 3.6 bot.js: handleHint routes to DeepSeek, 400 tokens, 30s timeout
    test('3.6 bot.js: handleHint routes to DeepSeek (primary) with 400 tokens & 30s timeout', async () => {
      const { handlers } = createMockBot();
      const chatId = 2003;

      let capturedBody = null;
      let capturedOpts = null;
      let resolveCall;
      const callPromise = new Promise((resolve) => { resolveCall = resolve; });

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        resolveCall();
        return {
          choices: [{ message: { content: 'Nope, soalnya udah dikunci 🔒 Coba inget lagi rumus dasarnya!' } }],
        };
      };

      // Set chat state to locked quiz awaiting answer
      setState(chatId, {
        state: 'AWAITING_ANSWER',
        material: 'Materi aljabar dasar',
        quiz: {
          question: 'Berapakah 2x + 3 = 7?',
          options: { A: '1', B: '2', C: '3', D: '4' },
          correct_answer: 'B',
          explanation: '2x = 4 maka x = 2.',
        },
      });

      // User sends a hint or question change message
      handlers.message({
        chat: { id: chatId },
        text: 'Bisa tolong ganti pertanyaannya ga min?',
      });

      await callPromise;
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(capturedBody, 'Hint LLM call should have been triggered');
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, 'Hint must use DeepSeek as primary');
      assert.strictEqual(capturedBody.max_tokens, 400, 'Hint max_tokens must be 400');
      assert.strictEqual(capturedOpts.timeout, 30000, 'Hint timeout must be 30,000ms');
    });

    // 3.7 quiz.js: Multimodal quiz with imageBase64 routes to DeepSeek with vision payload
    test('3.7 quiz.js: Multimodal quiz with imageBase64 routes to DeepSeek (primary) with vision payload & 45s timeout', async () => {
      let capturedBody = null;
      let capturedOpts = null;

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Di buku gambar, ada segitiga dengan alas dan tinggi yang sudah ditandai. Sinta ingin menghitung luasnya untuk tugas matematika.',
                  question: 'Berapa luas segitiga pada gambar?',
                  options: { A: '10 cm²', B: '20 cm²', C: '30 cm²', D: '40 cm²' },
                  correct_answer: 'A',
                  explanation: 'Luas segitiga adalah 1/2 kali alas kali tinggi.',
                }),
              },
            },
          ],
        };
      };

      const fakeImageBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const quiz = await generateQuiz('Soal geometri segitiga', fakeImageBase64);

      assert.ok(quiz);
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, 'Multimodal quiz must use DeepSeek as primary');
      assert.strictEqual(capturedOpts.timeout, 45000, 'Multimodal quiz timeout must be 45,000ms');
      assert.strictEqual(capturedBody.max_tokens, 800, 'Max tokens must be 800');

      const userMsg = capturedBody.messages.find((m) => m.role === 'user');
      assert.ok(Array.isArray(userMsg.content), 'User message content must be an array for multimodal input');
      assert.strictEqual(userMsg.content.length, 2);
      assert.strictEqual(userMsg.content[0].type, 'text');
      assert.strictEqual(userMsg.content[1].type, 'image_url');
      assert.strictEqual(userMsg.content[1].image_url.url, fakeImageBase64);
    });

    // 3.8 bot.js: Multimodal handleExplain with imageBase64 routes to DeepSeek with vision payload
    test('3.8 bot.js: Multimodal handleExplain with imageBase64 routes to DeepSeek with vision payload & 90s timeout', async () => {
      const { handlers } = createMockBot();
      const chatId = 2004;

      let capturedBody = null;
      let capturedOpts = null;
      let resolveCall;
      const callPromise = new Promise((resolve) => { resolveCall = resolve; });

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        resolveCall();
        return {
          choices: [{ message: { content: 'Penjelasan diagram siklus krebs pada gambar.' } }],
        };
      };

      const fakeImageBase64 = 'data:image/jpeg;base64,1234567890';
      setState(chatId, {
        state: 'IDLE',
        material: 'Diagram respirasi sel',
        imageBase64: fakeImageBase64,
      });

      await handlers.callback_query({
        id: 'cb_explain_image',
        message: { chat: { id: chatId }, message_id: 52 },
        data: 'CHOICE_EXPLAIN',
      });

      await callPromise;
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(capturedBody, 'LLM call should have been triggered');
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, 'Multimodal explanation must use DeepSeek as primary');
      assert.strictEqual(capturedBody.max_tokens, 3200, 'Multimodal explanation max_tokens must be 3200');
      assert.strictEqual(capturedOpts.timeout, 90000, 'Multimodal explanation timeout must be 90,000ms');

      const userMsg = capturedBody.messages.find((m) => m.role === 'user');
      assert.ok(Array.isArray(userMsg.content), 'User message content must be an array');
      assert.strictEqual(userMsg.content[1].type, 'image_url');
      assert.strictEqual(userMsg.content[1].image_url.url, fakeImageBase64);
    });
  });

  // ----------------------------------------------------
  // SUITE 4: Fallback Execution & Timeout Fix in llm.js
  // ----------------------------------------------------
  suite('4. Fallback Execution & Timeout Fix in llm.js', () => {
    test('4.1 Happy path: Primary model succeeds -> fallback model is NEVER called', async () => {
      const calls = [];

      mockHandler = async (body) => {
        calls.push(body.model);
        return {
          choices: [{ message: { content: `Response from ${body.model}` } }],
        };
      };

      const result = await ask('Halo', 'System prompt', {
        primaryModel: 'custom-primary',
        fallbackModel: 'custom-fallback',
      });

      assert.strictEqual(result, 'Response from custom-primary');
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0], 'custom-primary');
    });

    test('4.2 Error failover: Primary model throws error -> automatically executes fallbackModel', async () => {
      const calls = [];
      const warnLogs = [];
      const originalWarn = console.warn;
      console.warn = (...args) => warnLogs.push(args.join(' '));

      try {
        mockHandler = async (body) => {
          calls.push(body.model);
          if (body.model === 'primary-model-fail') {
            throw new Error('503 Service Unavailable on primary model');
          }
          return {
            choices: [{ message: { content: `Fallback response from ${body.model}` } }],
          };
        };

        const result = await ask('Tes failover', 'System prompt', {
          primaryModel: 'primary-model-fail',
          fallbackModel: 'fallback-model-success',
          timeoutMs: 15000,
        });

        assert.strictEqual(result, 'Fallback response from fallback-model-success');
        assert.strictEqual(calls.length, 2, 'Must have attempted primary first, then fallback');
        assert.strictEqual(calls[0], 'primary-model-fail');
        assert.strictEqual(calls[1], 'fallback-model-success');

        assert.ok(
          warnLogs.some((log) => log.includes('[LLM Fallback]') && log.includes('primary-model-fail')),
          'Should log fallback transition message'
        );
      } finally {
        console.warn = originalWarn;
      }
    });

    test('4.3 Timeout failover: Primary model times out (AbortError) -> executes fallbackModel', async () => {
      const calls = [];
      const warnLogs = [];
      const originalWarn = console.warn;
      console.warn = (...args) => warnLogs.push(args.join(' '));

      try {
        mockHandler = async (body, opts) => {
          calls.push(body.model);
          if (body.model === 'primary-timeout') {
            const timeoutErr = new Error('The operation was aborted due to timeout');
            timeoutErr.name = 'AbortError';
            throw timeoutErr;
          }
          return {
            choices: [{ message: { content: `Recovered by ${body.model}` } }],
          };
        };

        const result = await ask('Materi panjang', 'System prompt', {
          primaryModel: 'primary-timeout',
          fallbackModel: 'fallback-quick',
          timeoutMs: 5000,
        });

        assert.strictEqual(result, 'Recovered by fallback-quick');
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0], 'primary-timeout');
        assert.strictEqual(calls[1], 'fallback-quick');

        assert.ok(
          warnLogs.some((log) => log.includes('[LLM Fallback]') && log.includes('primary-timeout')),
          'Should log fallback warning on timeout'
        );
      } finally {
        console.warn = originalWarn;
      }
    });

    test('4.4 Outage: Primary AND fallback both fail -> throws fallback error', async () => {
      const calls = [];
      const originalWarn = console.warn;
      const originalError = console.error;
      console.warn = () => {};
      console.error = () => {};

      try {
        mockHandler = async (body) => {
          calls.push(body.model);
          if (body.model === 'primary-down') {
            throw new Error('Primary connection refused');
          }
          if (body.model === 'fallback-down') {
            throw new Error('Fallback rate limit exceeded (429)');
          }
          return { choices: [{ message: { content: 'unexpected' } }] };
        };

        await assert.rejects(
          async () => {
            await ask('Tes all fail', 'Sys', {
              primaryModel: 'primary-down',
              fallbackModel: 'fallback-down',
            });
          },
          /Fallback rate limit exceeded \(429\)/,
          'Must re-throw error from fallback model if both fail'
        );

        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0], 'primary-down');
        assert.strictEqual(calls[1], 'fallback-down');
      } finally {
        console.warn = originalWarn;
        console.error = originalError;
      }
    });

    test('4.5 Redundant fallback avoided if fallbackModel equals primaryModel or is falsy', async () => {
      const calls = [];
      mockHandler = async (body) => {
        calls.push(body.model);
        throw new Error('Immediate single failure');
      };

      await assert.rejects(
        async () => {
          await ask('Single model test', 'Sys', {
            primaryModel: 'identical-model',
            fallbackModel: 'identical-model',
          });
        },
        /Immediate single failure/
      );

      assert.strictEqual(calls.length, 1, 'Should not re-attempt if fallback is identical to primary');
    });

    test('4.6 Default models used when primaryModel and fallbackModel are omitted in ask()', async () => {
      const calls = [];
      mockHandler = async (body) => {
        calls.push(body.model);
        if (body.model === MODEL_DEEPSEEK) {
          throw new Error('DeepSeek timeout');
        }
        return { choices: [{ message: { content: 'Mimo response' } }] };
      };

      const originalWarn = console.warn;
      console.warn = () => {};

      try {
        const result = await ask('Default model check', 'System prompt');
        assert.strictEqual(result, 'Mimo response');
        assert.strictEqual(calls[0], MODEL_DEEPSEEK, 'Default primary model must be DeepSeek');
        assert.strictEqual(calls[1], MODEL_MIMO, 'Default fallback model must be Mimo');
      } finally {
        console.warn = originalWarn;
      }
    });

    test('4.7 Timeout fix: AbortSignal and timeout forwarded to client completions call', async () => {
      let passedOpts = null;
      mockHandler = async (body, opts) => {
        passedOpts = opts;
        return { choices: [{ message: { content: 'ok' } }] };
      };

      await ask('Ping test', 'Sys prompt', { timeoutMs: 12345 });
      assert.ok(passedOpts, 'Client options must be passed');
      assert.strictEqual(passedOpts.timeout, 12345, 'Custom timeoutMs must be forwarded to client options');
      assert.ok(passedOpts.signal instanceof AbortSignal, 'AbortSignal from AbortController must be passed');
    });

    test('4.8 Multimodal failover prevention: ask() with opts.imageBase64 skips text fallback on error', async () => {
      const calls = [];
      mockHandler = async (body) => {
        calls.push(body.model);
        throw new Error('Vision processing failed on primary model');
      };

      await assert.rejects(
        async () => {
          await ask('Prompt gambar', 'Sys', {
            primaryModel: MODEL_DEEPSEEK,
            fallbackModel: MODEL_MIMO,
            imageBase64: 'data:image/png;base64,abc123',
          });
        },
        /Vision processing failed on primary model/
      );

      assert.strictEqual(calls.length, 1, 'Should not call text-only fallback when imageBase64 is provided');
      assert.strictEqual(calls[0], MODEL_DEEPSEEK);
    });

    test('4.9 Empty response handling: model returning empty content or whitespace triggers failover or throws', async () => {
      const calls = [];
      const originalWarn = console.warn;
      console.warn = () => {};

      try {
        mockHandler = async (body) => {
          calls.push(body.model);
          if (body.model === MODEL_DEEPSEEK) {
            return { choices: [{ message: { content: '   ' } }] };
          }
          return { choices: [{ message: { content: 'Recovered from empty primary' } }] };
        };

        const result = await ask('Tes empty output', 'Sys');
        assert.strictEqual(result, 'Recovered from empty primary');
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0], MODEL_DEEPSEEK);
        assert.strictEqual(calls[1], MODEL_MIMO);
      } finally {
        console.warn = originalWarn;
      }
    });

    test('4.10 Default temperature is 0.2 and respects custom temperature if passed', async () => {
      let capturedTemp = null;
      mockHandler = async (body) => {
        capturedTemp = body.temperature;
        return { choices: [{ message: { content: 'Hasil tes temperature' } }] };
      };

      await ask('Cek default temp', 'Sys');
      assert.strictEqual(capturedTemp, 0.2, 'Default temperature must be 0.2');

      await ask('Cek custom temp', 'Sys', { temperature: 0.3 });
      assert.strictEqual(capturedTemp, 0.3, 'Custom temperature 0.3 must be respected');
    });

    test('4.11 body.stop receives stop tokens and retries safely if provider rejects stop parameter', async () => {
      let firstCallStop = null;
      let secondCallStop = null;
      let callCount = 0;

      mockHandler = async (body) => {
        callCount++;
        if (callCount === 1) {
          firstCallStop = body.stop;
          throw new Error('400 Bad Request: stop parameter is not supported by model');
        }
        secondCallStop = body.stop;
        return { choices: [{ message: { content: 'Fallback without stop success' } }] };
      };

      const result = await ask('Tes stop fallback', 'Sys', { stop: ['}\n\n', '}\n```'] });
      assert.strictEqual(result, 'Fallback without stop success');
      assert.strictEqual(callCount, 2);
      assert.deepStrictEqual(firstCallStop, ['}\n\n', '}\n```']);
      assert.strictEqual(secondCallStop, undefined, 'Second call must omit stop parameter');
    });
  });

  // ----------------------------------------------------
  // SUITE 5: extractJson Resilience
  // ----------------------------------------------------
  suite('5. extractJson Resilience (commas, fences, leading & trailing text)', () => {
    test('5.1 Parses standard valid JSON cleanly', () => {
      const input = '{"question": "Apa itu fotosintesis?", "answer": "A"}';
      const parsed = extractJson(input);
      assert.deepStrictEqual(parsed, { question: 'Apa itu fotosintesis?', answer: 'A' });
    });

    test('5.2 Handles trailing commas in JSON objects', () => {
      const input = '{"question": "Berapakah 1+1?", "options": {"A": "2", "B": "3",}, "correct_answer": "A",}';
      const parsed = extractJson(input);
      assert.strictEqual(parsed.question, 'Berapakah 1+1?');
      assert.strictEqual(parsed.options.A, '2');
      assert.strictEqual(parsed.options.B, '3');
      assert.strictEqual(parsed.correct_answer, 'A');
    });

    test('5.3 Handles trailing commas in JSON arrays and nested structures', () => {
      const input = '{\n  "items": [\n    "satu",\n    "dua",\n    "tiga",\n  ],\n  "nested": {\n    "val": 42,\n  },\n}';
      const parsed = extractJson(input);
      assert.deepStrictEqual(parsed.items, ['satu', 'dua', 'tiga']);
      assert.strictEqual(parsed.nested.val, 42);
    });

    test('5.4 Handles markdown code fences with language identifier (```json ... ```)', () => {
      const input = '```json\n{\n  "question": "Soal dalam fence json",\n  "options": { "A": "1", "B": "2", "C": "3", "D": "4" },\n  "correct_answer": "B",\n  "explanation": "Penjelasan"\n}\n```';
      const parsed = extractJson(input);
      assert.strictEqual(parsed.question, 'Soal dalam fence json');
      assert.strictEqual(parsed.correct_answer, 'B');
    });

    test('5.5 Handles markdown code fences without language identifier (``` ... ```)', () => {
      const input = '```\n{\n  "question": "Soal dalam fence polos",\n  "options": { "A": "X", "B": "Y", "C": "Z", "D": "W" },\n  "correct_answer": "C",\n  "explanation": "Penjelasan"\n}\n```';
      const parsed = extractJson(input);
      assert.strictEqual(parsed.question, 'Soal dalam fence polos');
      assert.strictEqual(parsed.correct_answer, 'C');
    });

    test('5.6 Handles leading commentary text before JSON', () => {
      const input = 'Tentu! Berikut adalah kuis pilihan ganda yang lu minta:\n\n{\n  "question": "Ibukota Perancis?",\n  "options": { "A": "Paris", "B": "Lyon", "C": "Nice", "D": "Marseille" },\n  "correct_answer": "A",\n  "explanation": "Paris adalah ibukota Perancis."\n}';
      const parsed = extractJson(input);
      assert.strictEqual(parsed.question, 'Ibukota Perancis?');
      assert.strictEqual(parsed.correct_answer, 'A');
    });

    test('5.7 Handles trailing commentary text after JSON', () => {
      const input = '{\n  "question": "Rumus gravitasi?",\n  "options": { "A": "F=GmM/r^2", "B": "F=ma", "C": "E=mc^2", "D": "p=mv" },\n  "correct_answer": "A",\n  "explanation": "Hukum gravitasi Newton."\n}\n\nSemoga membantu proses belajar lu ya!';
      const parsed = extractJson(input);
      assert.strictEqual(parsed.question, 'Rumus gravitasi?');
      assert.strictEqual(parsed.correct_answer, 'A');
    });

    test('5.8 Handles complex combined LLM output: leading commentary + markdown code fence + trailing commas + trailing commentary', () => {
      const input =
        'Halo! Ini soal kuis berdasarkan materi lu:\n\n' +
        '```json\n' +
        '{\n' +
        '  "question": "Manakah planet terbesar di tata surya?",\n' +
        '  "options": {\n' +
        '    "A": "Bumi",\n' +
        '    "B": "Mars",\n' +
        '    "C": "Jupiter",\n' +
        '    "D": "Saturnus",\n' +
        '  },\n' +
        '  "correct_answer": "C",\n' +
        '  "explanation": "Jupiter memiliki massa terbesar.",\n' +
        '}\n' +
        '```\n\n' +
        'Gimana? Mau lanjut kuis materi lain?';

      const parsed = extractJson(input);
      assert.ok(parsed);
      assert.strictEqual(parsed.question, 'Manakah planet terbesar di tata surya?');
      assert.strictEqual(parsed.correct_answer, 'C');
      assert.strictEqual(parsed.options.C, 'Jupiter');
      assert.strictEqual(parsed.explanation, 'Jupiter memiliki massa terbesar.');
    });

    test('5.9 Throws clean error when output contains no valid JSON object', () => {
      const invalidInputs = [
        'Maaf, saya tidak bisa membuat kuis untuk materi ini.',
        'Here is your answer: none.',
        '',
        '{ not valid json at all }',
      ];

      for (const badInput of invalidInputs) {
        assert.throws(
          () => extractJson(badInput),
          'Expected extractJson to throw on non-JSON input'
        );
      }
    });

    test('5.10 Auto-repairs truncated JSON cut off mid-string before closing parenthesis', () => {
      const truncated =
        '{\n' +
        '  "question": "Apa itu gravitasi?",\n' +
        '  "options": { "A": "Gaya tarik", "B": "Gaya tolak", "C": "Gaya gesek", "D": "Gaya magnet" },\n' +
        '  "correct_answer": "A",\n' +
        '  "explanation": "Gaya tarik menarik antar massa (contohnya apel jatuh';

      const parsed = extractJson(truncated);
      assert.ok(parsed);
      assert.strictEqual(parsed.question, 'Apa itu gravitasi?');
      assert.strictEqual(parsed.correct_answer, 'A');
      assert.ok(parsed.explanation.includes('apel jatuh)'));
    });

    test('5.11 Auto-repairs truncated JSON cut off without closing braces', () => {
      const truncated =
        '{\n' +
        '  "question": "Hukum I Newton?",\n' +
        '  "options": { "A": "Inersia", "B": "Aksi Reaksi", "C": "F=ma", "D": "Gravitasi" },\n' +
        '  "correct_answer": "A",\n' +
        '  "explanation": "Benda mempertahankan keadaan diam atau bergerak lurus beraturan.';

      const parsed = extractJson(truncated);
      assert.ok(parsed);
      assert.strictEqual(parsed.question, 'Hukum I Newton?');
      assert.strictEqual(parsed.correct_answer, 'A');
      assert.ok(parsed.explanation.includes('keadaan diam'));
    });
  });

  // ----------------------------------------------------
  // SUITE 6: End-to-End Fallback in Quiz Generation
  // ----------------------------------------------------
  suite('6. End-to-End Fallback in Quiz Generation (generateQuiz)', () => {
    test('6.1 Text quiz failover: DeepSeek fails -> Mimo recovers and produces valid quiz', async () => {
      const calls = [];
      const originalWarn = console.warn;
      console.warn = () => {};

      try {
        mockHandler = async (body) => {
          calls.push(body.model);
          if (body.model === MODEL_DEEPSEEK) {
            throw new Error('500 Internal Server Error on DeepSeek');
          }
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    stimulus: 'Pagi ini Dina melihat embun di daun menghilang saat matahari terbit. Guru IPA menjelaskan bahwa air berubah menjadi uap dan naik ke udara.',
                    question: 'Siklus air dimulai dari proses penguapan yang disebut?',
                    options: {
                      A: 'Evaporasi',
                      B: 'Kondensasi',
                      C: 'Presipitasi',
                      D: 'Infiltrasi',
                    },
                    correct_answer: 'A',
                    explanation: 'Evaporasi adalah proses perubahan air menjadi uap air.',
                  }),
                },
              },
            ],
          };
        };

        const quiz = await generateQuiz('Siklus hidrologi air di bumi');
        assert.ok(quiz);
        // Options are shuffled after generation, so assert by text, not letter.
        assert.strictEqual(quiz.options[quiz.correct_answer], 'Evaporasi');
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0], MODEL_DEEPSEEK, 'First attempt must call DeepSeek (universal primary)');
        assert.strictEqual(calls[1], MODEL_MIMO, 'Fallback must call Mimo');
      } finally {
        console.warn = originalWarn;
      }
    });

    test('6.2 Heavy quiz: DeepSeek fails -> Mimo recovers and produces valid quiz with JSON auto-repair', async () => {
      const calls = [];
      const originalWarn = console.warn;
      console.warn = () => {};

      try {
        mockHandler = async (body) => {
          calls.push(body.model);
          if (body.model === MODEL_DEEPSEEK) {
            throw new Error('DeepSeek service unavailable');
          }
          // Return raw JSON with trailing comma to verify auto-repair in fallback path
          return {
            choices: [
              {
                message: {
                  content: '```json\n{\n  "stimulus": "Di kelas kalkulus, Bu Rina menulis fungsi f(x) = x³ di papan tulis. Ia meminta siswa mencari laju perubahannya di setiap titik.",\n  "question": "Berapakah turunan pertama dari f(x) = x³?",\n  "options": {\n    "A": "3x²",\n    "B": "x²",\n    "C": "3x",\n    "D": "x³",\n  },\n  "correct_answer": "A",\n  "explanation": "Turunan dari x^n adalah n*x^(n-1).",\n}\n```',
                },
              },
            ],
          };
        };

        const heavyMaterial = 'Turunan fungsi aljabar kalkulus f(x) = x^n adalah f\'(x) = n*x^(n-1).';
        const quiz = await generateQuiz(heavyMaterial);

        assert.ok(quiz);
        // Options are shuffled after generation, so assert by text, not letter.
        assert.strictEqual(quiz.options[quiz.correct_answer], '3x²');
        assert.strictEqual(calls[0], MODEL_DEEPSEEK, 'Heavy material must try DeepSeek first');
        assert.strictEqual(calls[1], MODEL_MIMO, 'Fallback must try Mimo second');
      } finally {
        console.warn = originalWarn;
      }
    });

    test('6.3 Bad JSON on attempt 1 triggers attempt 2 with emphatic schema prompt', async () => {
      let attemptCount = 0;
      const promptsReceived = [];

      mockHandler = async (body) => {
        attemptCount++;
        const userMsg = body.messages.find((m) => m.role === 'user').content;
        promptsReceived.push(userMsg);

        if (attemptCount === 1) {
          // Model returns non-JSON commentary on first attempt
          return { choices: [{ message: { content: 'Tentu, ini kuisnya: Pertanyaan 1...' } }] };
        }
        // Valid JSON on second attempt
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Kemarin sore, Andi mencoba soal latihan di buku paketnya. Ia sempat bingung, lalu mencoba lagi dengan tenang sampai paham.',
                  question: 'Soal setelah retry',
                  options: { A: 'A', B: 'B', C: 'C', D: 'D' },
                  correct_answer: 'C',
                  explanation: 'Penjelasan benar C',
                }),
              },
            },
          ],
        };
      };

      const quiz = await generateQuiz('Materi singkat untuk retry');
      assert.strictEqual(attemptCount, 2);
      assert.ok(quiz);
      // Options are shuffled after generation, so assert by text, not letter.
      assert.strictEqual(quiz.options[quiz.correct_answer], 'C');
      assert.ok(
        promptsReceived[1].includes('(PENTING: kembalikan HANYA JSON valid sesuai schema, tanpa teks lain!)'),
        'Second attempt must include strict schema reminder'
      );
    });

    test('6.4 Overly long material (>4000 chars) is truncated before sending to model', async () => {
      let capturedPrompt = null;
      mockHandler = async (body) => {
        capturedPrompt = body.messages.find((m) => m.role === 'user').content;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Peradaban kuno meninggalkan banyak peninggalan yang masih bisa kita lihat hari ini. Para sejarawan mempelajarinya untuk memahami kehidupan masa lalu.',
                  question: 'Pertanyaan ringkasan materi panjang',
                  options: { A: 'A', B: 'B', C: 'C', D: 'D' },
                  correct_answer: 'A',
                  explanation: 'Penjelasan ringkas',
                }),
              },
            },
          ],
        };
      };

      const massiveMaterial = 'Data historis penting peradaban kuno: '.repeat(120); // ~4560 chars
      assert.ok(massiveMaterial.length > 4000);

      await generateQuiz(massiveMaterial);
      assert.ok(capturedPrompt.includes('(...materi dipotong karena kepanjangan)'));
    });

    test('6.5 Keyboard builder returns exactly 4 buttons (A, B, C, D) in 1 row', () => {
      const kb = buildQuizKeyboard();
      assert.ok(kb && kb.inline_keyboard);
      assert.strictEqual(kb.inline_keyboard.length, 1);
      assert.strictEqual(kb.inline_keyboard[0].length, 4);
      assert.deepStrictEqual(
        kb.inline_keyboard[0].map((b) => b.callback_data),
        ['ANS_A', 'ANS_B', 'ANS_C', 'ANS_D']
      );
    });

    test('6.6 Multimodal quiz generation creates valid quiz directly from image with empty caption', async () => {
      let capturedUserContent = null;
      mockHandler = async (body) => {
        capturedUserContent = body.messages.find((m) => m.role === 'user').content;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  stimulus: 'Di praktikum fisika, Rudi merangkai baterai, kabel, dan lampu di atas meja. Ia mengukur arus yang mengalir dan mencatat hasilnya di buku.',
                  question: 'Berapakah nilai tegangan V pada rangkaian?',
                  options: { A: '12V', B: '24V', C: '6V', D: '3V' },
                  correct_answer: 'A',
                  explanation: 'Hukum Ohm menyatakan V = I * R.',
                }),
              },
            },
          ],
        };
      };

      const fakeImage = 'data:image/png;base64,circuit_diagram_data';
      const quiz = await generateQuiz('', fakeImage);

      assert.ok(quiz);
      // Options are shuffled after generation, so assert by text, not letter.
      assert.strictEqual(quiz.options[quiz.correct_answer], '12V');
      assert.ok(Array.isArray(capturedUserContent));
      assert.strictEqual(capturedUserContent[0].type, 'text');
      // TKA story prompt: strand + topic seed + image-topic instruction.
      assert.ok(
        capturedUserContent[0].text.includes('Strand TKA SMP:'),
        'image quiz prompt must name the TKA strand'
      );
      assert.ok(
        capturedUserContent[0].text.includes('Analisis materi pelajaran pada gambar berikut'),
        'image quiz prompt must ask to analyze the image'
      );
      assert.ok(
        capturedUserContent[0].text.includes('Buat 1 soal cerita TKA SMP'),
        'image quiz prompt must request a TKA story question'
      );
      assert.strictEqual(capturedUserContent[1].image_url.url, fakeImage);
    });
  });

  // ----------------------------------------------------
  // SUITE 7: Telegram Multimodal Image Handling in bot.js
  // ----------------------------------------------------
  suite('7. Telegram Multimodal Image Handling in bot.js', () => {
    test('7.1 downloadTelegramImageAsBase64 downloads image and returns data URL', async () => {
      const originalFetch = global.fetch;
      try {
        const mockBuffer = Buffer.from('fake-binary-image-data');
        global.fetch = async (url, opts) => {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'image/png' },
            arrayBuffer: async () =>
              mockBuffer.buffer.slice(mockBuffer.byteOffset, mockBuffer.byteOffset + mockBuffer.byteLength),
          };
        };

        const mockBotInstance = {
          getFileLink: async (fileId) => `https://api.telegram.org/file/bot/${fileId}.png`,
        };

        const dataUrl = await downloadTelegramImageAsBase64(mockBotInstance, 'test_file_id_123', 'image/png');
        assert.ok(dataUrl.startsWith('data:image/png;base64,'));
        const decoded = Buffer.from(dataUrl.replace('data:image/png;base64,', ''), 'base64').toString();
        assert.strictEqual(decoded, 'fake-binary-image-data');
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('7.1b downloadTelegramImageAsBase64 rejects oversized images (>5MB)', async () => {
      const originalFetch = global.fetch;
      try {
        global.fetch = async () => ({
          ok: true,
          status: 200,
          headers: { get: (name) => name === 'content-length' ? '10485760' : 'image/png' },
          arrayBuffer: async () => Buffer.alloc(10),
        });
        const mockBotInstance = {
          getFileLink: async (fileId) => `https://api.telegram.org/file/bot/${fileId}.png`,
        };
        await assert.rejects(
          () => downloadTelegramImageAsBase64(mockBotInstance, 'huge_file', 'image/png'),
          /Image file is too large/
        );
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('7.2 bot.on message with photo saves imageBase64 & caption and shows CHOICE_KEYBOARD', async () => {
      const originalFetch = global.fetch;
      try {
        global.fetch = async () => ({
          ok: true,
          status: 200,
          headers: { get: () => 'image/jpeg' },
          arrayBuffer: async () => Buffer.from('sample-photo').buffer,
        });

        const { mockBot, handlers, sentMessages } = createMockBot();
        mockBot.getFileLink = async (fileId) => `https://api.telegram.org/file/bot/${fileId}`;

        const chatId = 3001;
        await handlers.message({
          chat: { id: chatId },
          photo: [
            { file_id: 'thumb_id', width: 100, height: 100 },
            { file_id: 'highres_id', width: 800, height: 800 },
          ],
          caption: 'Tolong jelaskan rumus di papan tulis ini',
        });

        const s = getState(chatId);
        assert.strictEqual(s.state, 'IDLE');
        assert.strictEqual(s.material, 'Tolong jelaskan rumus di papan tulis ini');
        assert.ok(s.imageBase64 && s.imageBase64.startsWith('data:image/jpeg;base64,'));

        const lastMsg = sentMessages[sentMessages.length - 1];
        assert.ok(lastMsg.text.includes('dapet gambarnya! 📸') || lastMsg.text.includes('Got your image! 📸'));
        assert.ok(lastMsg.opts && lastMsg.opts.reply_markup);
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('7.3 bot.on message with image document saves imageBase64 and shows CHOICE_KEYBOARD', async () => {
      const originalFetch = global.fetch;
      try {
        global.fetch = async () => ({
          ok: true,
          status: 200,
          headers: { get: () => 'image/png' },
          arrayBuffer: async () => Buffer.from('document-photo').buffer,
        });

        const { mockBot, handlers, sentMessages } = createMockBot();
        mockBot.getFileLink = async (fileId) => `https://api.telegram.org/file/bot/${fileId}`;

        const chatId = 3002;
        await handlers.message({
          chat: { id: chatId },
          document: {
            file_id: 'doc_image_id',
            mime_type: 'image/png',
          },
          caption: '',
        });

        const s = getState(chatId);
        assert.strictEqual(s.state, 'IDLE');
        assert.strictEqual(s.material, '');
        assert.ok(s.imageBase64 && s.imageBase64.startsWith('data:image/png;base64,'));

        const lastMsg = sentMessages[sentMessages.length - 1];
        assert.ok(lastMsg.text.includes('dapet gambarnya! 📸') || lastMsg.text.includes('Got your image! 📸'));
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('7.4 Image received during locked quiz refuses change and prompts to finish quiz', async () => {
      const { handlers, sentMessages } = createMockBot();
      const chatId = 3003;

      setState(chatId, {
        state: 'AWAITING_ANSWER',
        material: 'Materi lama',
        quiz: {
          question: 'Soal aktif?',
          options: { A: '1', B: '2', C: '3', D: '4' },
          correct_answer: 'A',
          explanation: 'Penjelasan',
        },
      });

      await handlers.message({
        chat: { id: chatId },
        photo: [{ file_id: 'another_pic' }],
      });

      const s = getState(chatId);
      assert.strictEqual(s.state, 'AWAITING_ANSWER');
      assert.ok(s.quiz);
      const lastMsg = sentMessages[sentMessages.length - 1];
      assert.ok(lastMsg.text.includes('soalnya udah dikunci 🔒') || lastMsg.text.includes('locked 🔒'));
    });

    test('7.5 In-memory imageBase64 is cleared after handleQuiz completes', async () => {
      const { handlers } = createMockBot();
      const chatId = 390001;

      mockHandler = async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                stimulus: 'Sinta memotret halaman buku pelajarannya yang berisi sebuah gambar soal. Ia mengirim foto itu ke bot untuk dibuatkan kuis.',
                question: 'Soal dari gambar',
                options: { A: 'A', B: 'B', C: 'C', D: 'D' },
                correct_answer: 'B',
                explanation: 'Penjelasan kuis gambar',
              }),
            },
          },
        ],
      });

      setState(chatId, {
        state: 'IDLE',
        material: '',
        imageBase64: 'data:image/png;base64,dummy_bytes',
      });

      await handlers.callback_query({
        id: 'cb_quiz_image_cleanup',
        message: { chat: { id: chatId }, message_id: 100 },
        data: 'CHOICE_QUIZ',
      });

      await new Promise((r) => setTimeout(r, 30));

      const s = getState(chatId);
      assert.strictEqual(s.state, 'AWAITING_ANSWER');
      assert.strictEqual(s.imageBase64, null, 'imageBase64 must be nullified to prevent memory leaks');
      assert.strictEqual(store.getUser(chatId).quizCount, 1, 'Successful quiz must commit its reservation exactly once');
    });

    test('7.6 In-memory imageBase64 is cleared after handleExplain completes', async () => {
      const { handlers } = createMockBot();
      const chatId = 3005;

      mockHandler = async () => ({
        choices: [{ message: { content: 'Penjelasan gambar selesai.' } }],
      });

      setState(chatId, {
        state: 'IDLE',
        material: 'Materi gambar',
        imageBase64: 'data:image/jpeg;base64,dummy_bytes_explain',
      });

      await handlers.callback_query({
        id: 'cb_explain_image_cleanup',
        message: { chat: { id: chatId }, message_id: 101 },
        data: 'CHOICE_EXPLAIN',
      });

      await new Promise((r) => setTimeout(r, 30));

      const s = getState(chatId);
      assert.strictEqual(s.state, 'IDLE');
      assert.strictEqual(s.imageBase64, null, 'imageBase64 must be nullified to prevent memory leaks');
    });

    test('7.7 sendSmart replaces empty or whitespace text with ERROR_MSG to prevent Telegram 400 Bad Request', async () => {
      const { mockBot, sentMessages } = createMockBot();
      const chatId = 3006;

      await sendSmart(mockBot, chatId, '');
      assert.strictEqual(sentMessages.length, 1);
      assert.strictEqual(sentMessages[0].text, ERROR_MSG);

      await sendSmart(mockBot, chatId, '   \n  ');
      assert.strictEqual(sentMessages.length, 2);
      assert.strictEqual(sentMessages[1].text, ERROR_MSG);
    });

    test('7.8 splitIntoChunks breaks text > 4000 chars into smaller chunks at paragraph or newline boundaries', () => {
      const p1 = 'Bagian awal paragraf pertama: ' + 'A'.repeat(2500);
      const p2 = 'Bagian paragraf kedua: ' + 'B'.repeat(2500);
      const longText = p1 + '\n\n' + p2;
      assert.ok(longText.length > 4000);

      const chunks = splitIntoChunks(longText, 4000);
      assert.strictEqual(chunks.length, 2);
      for (const chunk of chunks) {
        assert.ok(chunk.length <= 4000, `Chunk length ${chunk.length} should be <= 4000`);
      }
      assert.ok(chunks[0].includes('Bagian awal paragraf pertama:'));
      assert.ok(chunks[1].includes('Bagian paragraf kedua:'));
    });

    test('7.9 sendSmart sends multiple sequential messages when text exceeds 4000 chars and attaches markup to last chunk only', async () => {
      const { mockBot, sentMessages } = createMockBot();
      const chatId = 3007;

      const longExplanation = 'Paragraf 1: ' + 'X'.repeat(3500) + '\n\nParagraf 2: ' + 'Y'.repeat(2500);
      assert.ok(longExplanation.length > 4000);

      const fakeMarkup = { inline_keyboard: [[{ text: 'Tombol', callback_data: 'TEST' }]] };
      await sendSmart(mockBot, chatId, longExplanation, { reply_markup: fakeMarkup });

      assert.strictEqual(sentMessages.length, 2, 'Must deliver 2 messages sequentially');
      assert.strictEqual(sentMessages[0].opts.reply_markup, undefined, 'First chunk should not have reply_markup');
      assert.deepStrictEqual(sentMessages[1].opts.reply_markup, fakeMarkup, 'Final chunk must have reply_markup');
      assert.ok(sentMessages[0].text.length <= 4000);
      assert.ok(sentMessages[1].text.length <= 4000);
    });
  });

  // ----------------------------------------------------
  // SUITE 8: Conversation Memory, Sliding Window, Reset Triggers & Follow-up Routing
  // ----------------------------------------------------
  suite('8. Conversation Memory, Sliding Window, Reset Triggers & Follow-up Routing', () => {
    // 8.1 ask() with opts.history injects turns between system prompt and user prompt
    test('8.1 ask() with opts.history injects turns between system prompt and user prompt in exact OpenAI payload', async () => {
      let capturedBody = null;
      mockHandler = async (body) => {
        capturedBody = body;
        return {
          choices: [{ message: { content: 'Jawaban lanjutan dengan konteks riwayat.' } }],
        };
      };

      const history = [
        { role: 'user', content: 'Jelaskan apa itu hukum gravitasi Newton.' },
        { role: 'assistant', content: 'Hukum gravitasi menyatakan bahwa setiap massa menarik massa lainnya.' },
      ];

      const result = await ask('Bagaimana rumusnya?', 'System prompt pendidik', {
        history,
        primaryModel: MODEL_DEEPSEEK,
      });

      assert.strictEqual(result, 'Jawaban lanjutan dengan konteks riwayat.');
      assert.ok(capturedBody, 'LLM call must be captured');
      assert.strictEqual(capturedBody.messages.length, 4, 'Payload must have exactly 4 messages (sys + 2 history + user)');
      assert.deepStrictEqual(capturedBody.messages[0], { role: 'system', content: 'System prompt pendidik' });
      assert.deepStrictEqual(capturedBody.messages[1], history[0]);
      assert.deepStrictEqual(capturedBody.messages[2], history[1]);
      assert.deepStrictEqual(capturedBody.messages[3], { role: 'user', content: 'Bagaimana rumusnya?' });
    });

    // 8.2 appendHistory() prunes to the last 8 messages (FIFO sliding window)
    test('8.2 appendHistory() prunes to the last 8 messages when 10 messages are appended (FIFO sliding window)', () => {
      const chatId = 8002;
      setState(chatId, { history: [] });

      for (let i = 1; i <= 10; i++) {
        const role = i % 2 === 1 ? 'user' : 'assistant';
        appendHistory(chatId, role, `Pesan dialog ke-${i}`);
      }

      const s = getState(chatId);
      assert.strictEqual(s.history.length, 8, 'History must be capped at 8 messages');
      assert.strictEqual(s.history[0].content, 'Pesan dialog ke-3', 'First message after pruning must be index 3 (FIFO)');
      assert.strictEqual(s.history[7].content, 'Pesan dialog ke-10', 'Last message must be index 10');
      assert.strictEqual(s.history[0].role, 'user');
      assert.strictEqual(s.history[1].role, 'assistant');
    });

    // 8.3 Multimodal safety: appendHistory rejects or sanitizes strings containing data:image/ or raw base64 data
    test('8.3 Multimodal safety: appendHistory rejects or sanitizes strings containing data:image/ or raw base64 data', () => {
      const chatId = 8003;
      setState(chatId, { history: [] });

      // Sanitization: string with data:image/ data URI
      const imageUri = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD...';
      appendHistory(chatId, 'user', imageUri);

      // Sanitization: raw base64 data or payload > 5000 characters
      const massiveData = 'ABCDEF1234567890'.repeat(350); // > 5000 chars
      assert.ok(massiveData.length > 5000);
      appendHistory(chatId, 'assistant', massiveData);

      // Rejection: invalid roles (e.g. 'system')
      appendHistory(chatId, 'system', 'Injeksi prompt sistem ilegal');

      // Rejection: non-string and empty/whitespace inputs
      appendHistory(chatId, 'user', '   ');
      appendHistory(chatId, 'user', null);
      appendHistory(chatId, 'user', undefined);
      appendHistory(chatId, 'user', 12345);

      const s = getState(chatId);
      assert.strictEqual(s.history.length, 2, 'Only the 2 sanitized valid messages must be retained');
      assert.strictEqual(s.history[0].role, 'user');
      assert.strictEqual(s.history[0].content, '[Materi visual/gambar terlampir]');
      assert.strictEqual(s.history[1].role, 'assistant');
      assert.strictEqual(s.history[1].content, '[Materi visual/gambar terlampir]');
    });

    // 8.4 /reset command clears history and resets state to 'IDLE'
    test('8.4 /reset command clears history and resets state to "IDLE"', async () => {
      const { sentMessages, dispatch } = createMockBot();
      const chatId = 8004;

      setState(chatId, {
        state: 'QUIZ_DONE',
        material: 'Materi aljabar linear sebelumnya',
        quiz: { question: 'Pertanyaan lama' },
        imageBase64: 'data:image/png;base64,lama',
        history: [
          { role: 'user', content: 'Tanya rumus' },
          { role: 'assistant', content: 'Jawab rumus' },
        ],
      });

      assert.strictEqual(getState(chatId).history.length, 2);

      await dispatch({
        chat: { id: chatId },
        text: '/reset',
      });

      const s = getState(chatId);
      assert.strictEqual(s.state, 'IDLE', 'State must be reset to IDLE');
      assert.deepStrictEqual(s.history, [], 'History must be an empty array');
      assert.strictEqual(s.material, '', 'Material must be cleared');
      assert.strictEqual(s.quiz, null, 'Quiz must be null');
      assert.strictEqual(s.imageBase64, null, 'ImageBase64 must be null');

      const resetConfirmation = sentMessages.find(
        (m) => m.chatId === chatId && (m.text.includes('berhasil di-reset!') || m.text.includes('Memory cleared!') || m.text.includes('reset!'))
      );
      assert.ok(resetConfirmation, 'Must send reset confirmation message to user');
    });

    // 8.5 Uploading image or material > 400 chars clears conversation history
    test('8.5 Uploading image or material > 400 chars clears conversation history', async () => {
      const originalFetch = global.fetch;
      try {
        global.fetch = async () => ({
          ok: true,
          status: 200,
          headers: { get: () => 'image/png' },
          arrayBuffer: async () => Buffer.from('fresh-diagram-data').buffer,
        });

        const { handlers, sentMessages } = createMockBot();

        // Case A: Fresh material > 400 characters clears history
        const chatIdText = 80051;
        setState(chatIdText, {
          state: 'IDLE',
          history: [
            { role: 'user', content: 'Tanya sebelum materi baru' },
            { role: 'assistant', content: 'Jawab sebelum materi baru' },
          ],
        });
        assert.strictEqual(getState(chatIdText).history.length, 2);

        const longText = 'Materi Bab 5 Termodinamika: ' + 'Hukum 1 dan 2 termodinamika menjelaskan perpindahan kalor. '.repeat(10);
        assert.ok(longText.length > 400);

        await handlers.message({
          chat: { id: chatIdText },
          text: longText,
        });

        assert.strictEqual(
          getState(chatIdText).history.length,
          0,
          'History must be cleared when text > 400 chars is uploaded'
        );
        const lastTextMsg = sentMessages[sentMessages.length - 1];
        assert.ok(lastTextMsg.text.includes('Mau gw apain nih?') || lastTextMsg.text.includes('What would you like me to do?'));

        // Case B: Fresh image upload clears history
        const chatIdImage = 80052;
        setState(chatIdImage, {
          state: 'IDLE',
          history: [
            { role: 'user', content: 'Pertanyaan riwayat lama' },
            { role: 'assistant', content: 'Penjelasan riwayat lama' },
          ],
        });
        assert.strictEqual(getState(chatIdImage).history.length, 2);

        await handlers.message({
          chat: { id: chatIdImage },
          photo: [{ file_id: 'new_diagram_photo_id' }],
          caption: 'Ini bagan baru',
        });

        assert.strictEqual(
          getState(chatIdImage).history.length,
          0,
          'History must be cleared when fresh photo is uploaded'
        );
        const lastImageMsg = sentMessages[sentMessages.length - 1];
        assert.ok(lastImageMsg.text.includes('dapet gambarnya! 📸') || lastImageMsg.text.includes('Got your image! 📸'));
      } finally {
        global.fetch = originalFetch;
      }
    });

    // 8.6 Follow-up routing: text <= 400 chars with existing history calls handleFollowUp
    test('8.6 Follow-up routing: text <= 400 chars with existing history calls handleFollowUp with historical context, bypassing CHOICE_KEYBOARD', async () => {
      const { handlers, sentMessages } = createMockBot();
      const chatId = 8006;

      setState(chatId, {
        state: 'IDLE',
        history: [
          { role: 'user', content: 'Apa fungsi ribosom pada sel?' },
          { role: 'assistant', content: 'Ribosom berfungsi sebagai tempat sintesis protein dalam sel.' },
        ],
      });

      let capturedBody = null;
      let capturedOpts = null;
      let resolveCall;
      const callPromise = new Promise((resolve) => { resolveCall = resolve; });

      mockHandler = async (body, opts) => {
        capturedBody = body;
        capturedOpts = opts;
        resolveCall();
        return {
          choices: [{ message: { content: 'Ribosom menempel di retikulum endoplasma kasar atau melayang bebas di sitoplasma.' } }],
        };
      };

      await handlers.message({
        chat: { id: chatId },
        text: 'Dimana letak ribosom biasanya ditemukan?',
      });

      await callPromise;
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(capturedBody, 'LLM call must be triggered for follow-up');
      assert.strictEqual(capturedBody.model, MODEL_DEEPSEEK, 'Follow-up must route to DeepSeek (primary)');
      assert.strictEqual(capturedBody.max_tokens, 3000, 'Follow-up max_tokens must be 3000');
      assert.strictEqual(capturedOpts.timeout, 75000, 'Follow-up timeout must be 75,000ms');

      // Verify payload contains previous history plus current question
      assert.strictEqual(capturedBody.messages.length, 4);
      assert.strictEqual(capturedBody.messages[0].role, 'system');
      assert.strictEqual(capturedBody.messages[1].role, 'user');
      assert.strictEqual(capturedBody.messages[1].content, 'Apa fungsi ribosom pada sel?');
      assert.strictEqual(capturedBody.messages[2].role, 'assistant');
      assert.strictEqual(capturedBody.messages[2].content, 'Ribosom berfungsi sebagai tempat sintesis protein dalam sel.');
      assert.strictEqual(capturedBody.messages[3].role, 'user');
      assert.strictEqual(capturedBody.messages[3].content, 'Dimana letak ribosom biasanya ditemukan?');

      // Verify CHOICE_KEYBOARD was bypassed
      assert.strictEqual(
        sentMessages.some((m) => m.chatId === chatId && m.text && m.text.includes('Mau gw apain nih?')),
        false,
        'CHOICE_KEYBOARD prompt must be bypassed for follow-up questions'
      );
      // v1.3.2: the follow-up answer legitimately carries the learning
      // loop feedback keyboard (FB_UP:/FB_DN:); what must stay bypassed
      // is the CHOICE_KEYBOARD.
      const markups = sentMessages
        .filter((m) => m.chatId === chatId && m.opts && m.opts.reply_markup)
        .map((m) => JSON.stringify(m.opts.reply_markup));
      assert.ok(
        markups.every((mk) => !mk.includes('CHOICE_')),
        'CHOICE_KEYBOARD markup must not be sent during follow-up'
      );
      assert.ok(
        markups.some((mk) => mk.includes('FB_UP:') && mk.includes('FB_DN:')),
        'Feedback keyboard should be attached to the follow-up answer'
      );

      // Verify answer delivered and history updated
      const answerMsg = sentMessages.find(
        (m) => m.chatId === chatId && m.text && m.text.includes('sitoplasma')
      );
      assert.ok(answerMsg, 'Follow-up answer message must be delivered');

      const s = getState(chatId);
      assert.strictEqual(s.state, 'IDLE');
      assert.strictEqual(s.history.length, 4, 'History must contain original turns plus new Q&A pair');
      assert.strictEqual(s.history[2].role, 'user');
      assert.strictEqual(s.history[2].content, 'Dimana letak ribosom biasanya ditemukan?');
      assert.strictEqual(s.history[3].role, 'assistant');
      assert.ok(s.history[3].content.includes('sitoplasma'));
    });

    // 8.7 Short text without history presents CHOICE_KEYBOARD
    test('8.7 Short text without history presents CHOICE_KEYBOARD', async () => {
      const { handlers, sentMessages } = createMockBot();
      const chatId = 8007;

      setState(chatId, {
        state: 'IDLE',
        history: [],
        material: '',
      });

      let llmCalled = false;
      mockHandler = async () => {
        llmCalled = true;
        return { choices: [{ message: { content: 'unexpected' } }] };
      };

      await handlers.message({
        chat: { id: chatId },
        text: 'Materi singkat seputar rantai makanan.',
      });

      assert.strictEqual(llmCalled, false, 'LLM must not be called immediately when initial material is sent');
      const s = getState(chatId);
      assert.strictEqual(s.material, 'Materi singkat seputar rantai makanan.');
      assert.strictEqual(s.state, 'IDLE');

      const lastMsg = sentMessages[sentMessages.length - 1];
      assert.ok(lastMsg.text.includes('Mau gw apain nih?') || lastMsg.text.includes('What would you like me to do?'));
      assert.ok(lastMsg.opts && lastMsg.opts.reply_markup);
      assert.deepStrictEqual(
        lastMsg.opts.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
        ['CHOICE_QUIZ', 'CHOICE_EXPLAIN']
      );
    });

    // 8.8 BOT_COMMANDS registered with setMyCommands includes /reset with description
    test('8.8 BOT_COMMANDS registered with setMyCommands includes /reset with description', () => {
      const { registeredCommands } = createMockBot();

      assert.ok(registeredCommands.length > 0, 'setMyCommands must be called on registration');
      const commands = registeredCommands[0];
      assert.ok(Array.isArray(commands), 'Commands must be an array');

      const resetCmd = commands.find((c) => c.command === 'reset');
      assert.ok(resetCmd, 'BOT_COMMANDS must include reset command');
      assert.strictEqual(typeof resetCmd.description, 'string');
      assert.ok(resetCmd.description.length > 0, 'Reset command must have a description');
      assert.ok(
        resetCmd.description.toLowerCase().includes('reset'),
        'Reset command description should explain its purpose'
      );
    });

    // 8.9 User text > 1500 chars is sliced to exactly 1500 chars (cleanMaterial)
    test('8.9 User text > 1500 chars is sliced to exactly 1500 chars', async () => {
      const { handlers, sentMessages } = createMockBot();
      const chatId = 8009;

      setState(chatId, { state: 'IDLE', history: [] });

      const massiveText = 'Materi biologi tentang pembelahan sel mitosis dan meiosis. '.repeat(40); // > 2300 chars
      assert.ok(massiveText.length > 1500);

      await handlers.message({
        chat: { id: chatId },
        text: massiveText,
      });

      const s = getState(chatId);
      assert.strictEqual(s.material.length, 1500, 'Material must be capped to 1500 characters');
      assert.strictEqual(s.material, massiveText.slice(0, 1500));
    });

    // 8.10 Inactive user data is purged after 30 minutes of idle time
    test('8.10 Inactive user data is purged after 30 minutes of idle time', () => {
      const activeChatId = 8010;
      const idleChatId = 8011;

      setState(activeChatId, {
        state: 'QUIZ_DONE',
        history: [{ role: 'user', content: 'Aktif baru saja' }],
      });

      setState(idleChatId, {
        state: 'QUIZ_DONE',
        history: [{ role: 'user', content: 'Sudah tidak aktif' }],
        material: 'Materi lama',
      });

      // Simulate 35 minutes passing for the idle chat
      const idleSession = getState(idleChatId);
      idleSession.lastActivity = Date.now() - (35 * 60 * 1000);

      // Verify cleanupIdleUsers purges the idle user
      const purgedCount = cleanupIdleUsers();
      assert.ok(purgedCount >= 1, 'cleanupIdleUsers must purge at least 1 idle user');

      // Next interaction for idle user resets state to fresh IDLE with empty history
      const freshSession = getState(idleChatId);
      assert.strictEqual(freshSession.state, 'IDLE');
      assert.strictEqual(freshSession.history.length, 0);

      // Active user remains intact
      const activeSession = getState(activeChatId);
      assert.strictEqual(activeSession.history.length, 1);
    });
  });
}

async function runAllTests() {
  const testChatIds = [
    2001, 2002, 2003, 2004, 3001, 3002, 3003, 3005, 3006, 3007,
    8002, 8003, 8004, 80051, 80052, 8006, 8007, 8009, 8010, 8011, 390001
  ];
  for (const id of testChatIds) {
    const u = store.getUser(id);
    u.quizCount = 0;
    u.explainCount = 0;
    u.imageCount = 0;
  }

  registerAllSuites();

  for (const s of registeredSuites) {
    for (const t of s.tests) {
      resetTestProviderRegistry();
      const start = performance.now();
      const testRecord = { suite: s.name, name: t.name, status: 'PENDING', durationMs: 0, error: null };
      try {
        await t.fn();
        testRecord.status = 'PASS';
      } catch (err) {
        testRecord.status = 'FAIL';
        testRecord.error = err;
      } finally {
        testRecord.durationMs = Number((performance.now() - start).toFixed(2));
        testResults.push(testRecord);
      }
    }
  }
}

// Execute and format report
(async () => {
  const overallStart = performance.now();
  await runAllTests();
  const overallDuration = (performance.now() - overallStart).toFixed(2);

  // Restore prototype
  clientPrototype.create = originalCreate;

  // Print formatted results
  const suites = [...new Set(testResults.map((r) => r.suite))];
  const passed = testResults.filter((r) => r.status === 'PASS').length;
  const failed = testResults.filter((r) => r.status === 'FAIL').length;
  const total = testResults.length;

  console.log('='.repeat(80));
  console.log(' GAMPANGBOT AUTOMATED TEST SUITE: ROUTING, PRIVACY, TIMEOUT & RESILIENCE');
  console.log('='.repeat(80));
  console.log(`Executed: ${new Date().toISOString()}`);
  console.log(`Node.js:  ${process.version}`);
  console.log(`Platform: ${process.platform}`);
  console.log('-'.repeat(80));

  for (const sName of suites) {
    console.log(`\n📁 SUITE: ${sName}`);
    const suiteTests = testResults.filter((r) => r.suite === sName);
    for (const t of suiteTests) {
      const badge = t.status === 'PASS' ? '✅ PASS' : '❌ FAIL';
      console.log(`   ${badge} [${t.durationMs}ms] ${t.name}`);
      if (t.error) {
        console.error(`          Error: ${t.error.message}`);
        if (t.error.stack) {
          const stackLine = t.error.stack.split('\n')[1] || '';
          console.error(`          ${stackLine.trim()}`);
        }
      }
    }
  }

  console.log('\n' + '='.repeat(80));
  console.log(' EXECUTION SUMMARY & METRICS');
  console.log('='.repeat(80));
  console.log(` Total Tests:    ${total}`);
  console.log(` Passed:         ${passed} (100% target: ${passed === total ? 'MET' : 'UNMET'})`);
  console.log(` Failed:         ${failed}`);
  console.log(` Success Rate:   ${((passed / total) * 100).toFixed(1)}%`);
  console.log(` Total Duration: ${overallDuration}ms`);
  console.log('='.repeat(80));

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
})();
