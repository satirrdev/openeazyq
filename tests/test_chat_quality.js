'use strict';

// Chat quality regression tests for the 2026-11-29 user reports:
// 1. "AI gabisa baca chat sebelumnya" — explanations ignored the
//    conversation history entirely, and quiz Q&A was never recorded, so
//    follow-ups about a quiz reached the AI with no context.
// 2. "Quiz tidak nyambung sama materi" — quizzes for uploaded files were
//    generated from the short distilled outline instead of the file's
//    full extracted text.
// (The third report, answers being too rigid/short, is covered by the
// prompt contract assertions in test_i18n_cache.js.)

process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-api-key';
process.env.AI_BASE_URL = process.env.AI_BASE_URL || 'https://api.test-mock.local/v1';
process.env.AI_MODEL_NAME = process.env.AI_MODEL_NAME || 'deepseek-v4.1-flash:free';
process.env.AI_FALLBACK_MODEL_NAME = process.env.AI_FALLBACK_MODEL_NAME || 'mimo-v2.6-flash:free';
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || '42'.repeat(32);

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

let snapshot = null;
function snapshotUsers() {
  snapshot = fs.existsSync(USERS_FILE) ? fs.readFileSync(USERS_FILE, 'utf8') : null;
}
function restoreUsers() {
  if (snapshot === null) {
    if (fs.existsSync(USERS_FILE)) fs.unlinkSync(USERS_FILE);
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USERS_FILE, snapshot);
  }
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}`);
    console.error(`       ${err && err.message ? err.message : err}`);
  }
}

// Intercept the OpenAI client the same way test_quota_limits.js does, and
// record every completion request so tests can inspect the exact messages
// (system + history + user) that would have been sent to the AI.
const OpenAI = require('openai');
const clientPrototype = new OpenAI({ apiKey: 'dummy' }).chat.completions.constructor.prototype;
const aiCalls = [];
const EXPLAIN_REPLY = 'Ini penjelasan lengkap dan mendalam tentang topiknya, dengan contoh nyata.';
const QUIZ_JSON = JSON.stringify({
  stimulus: 'Di dalam sel tubuh manusia ada bagian kecil bernama mitokondria. Bagian ini bekerja terus-menerus, siang dan malam, supaya sel punya tenaga untuk beraktivitas.',
  question: 'Apa fungsi utama mitokondria?',
  options: {
    A: 'Menghasilkan energi (ATP)',
    B: 'Menyusun protein',
    C: 'Menyimpan DNA',
    D: 'Mengatur pembelahan sel',
  },
  correct_answer: 'A',
  explanation: 'Mitokondria menghasilkan ATP sebagai sumber energi sel.',
});
clientPrototype.create = async function (...args) {
  const params = args[0] || {};
  aiCalls.push(params);
  const system = params.messages && params.messages[0] ? params.messages[0].content : '';
  const isQuiz = String(system).includes('quiz generator');
  return { choices: [{ message: { content: isQuiz ? QUIZ_JSON : EXPLAIN_REPLY } }] };
};

function createMockBot() {
  const textHandlers = [];
  const eventHandlers = {};
  const sentMessages = [];
  const mockBot = {
    onText: (regex, cb) => textHandlers.push({ regex, cb }),
    on: (event, cb) => {
      eventHandlers[event] = cb;
    },
    setMyCommands: async () => true,
    sendMessage: async (chatId, text, opts = {}) => {
      const msg = { message_id: sentMessages.length + 1, chatId, text, opts };
      sentMessages.push(msg);
      return msg;
    },
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    editMessageReplyMarkup: async () => true,
  };
  async function dispatchMessage(msg) {
    for (const item of textHandlers) {
      const match = msg.text ? msg.text.match(item.regex) : null;
      if (match) await item.cb(msg, match);
    }
    if (eventHandlers['message']) await eventHandlers['message'](msg);
  }
  let cbqSeq = 0;
  async function dispatchCallback(userId, data) {
    cbqSeq += 1;
    await eventHandlers['callback_query']({
      id: `cbq-${cbqSeq}`,
      from: { id: userId },
      data,
      message: { chat: { id: userId, type: 'private' }, message_id: 42 },
    });
  }
  return { mockBot, sentMessages, dispatchMessage, dispatchCallback };
}

function privateMsg(userId, text) {
  return { chat: { id: userId, type: 'private' }, from: { id: userId }, text };
}

function lastAiCall() {
  return aiCalls[aiCalls.length - 1];
}

// The CHOICE_QUIZ callback starts handleQuiz without the test being able
// to await its full async chain, so poll until the quiz is ready.
async function waitForState(botModule, chatId, wanted, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (botModule.getState(chatId).state === wanted) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`state never became ${wanted} (stuck at ${botModule.getState(chatId).state})`);
}

async function runBotTests() {
  console.log('\n-- chat context & quiz grounding --');
  const botModule = require('../bot');
  const { mockBot, sentMessages, dispatchMessage, dispatchCallback } = createMockBot();
  botModule.register(mockBot);

  await test('a second /explain receives the first turn as conversation history', async () => {
    const U = 991001;
    await dispatchMessage(privateMsg(U, '/explain Fotosintesis adalah proses tumbuhan membuat makanan dengan bantuan cahaya matahari.'));
    const callsAfterFirst = aiCalls.length;
    assert.ok(callsAfterFirst >= 1, 'the first explain must call the AI');

    await dispatchMessage(privateMsg(U, '/explain Ulangi yang tadi tapi lebih panjang dan lebih detail ya'));
    assert.ok(aiCalls.length > callsAfterFirst, 'the second explain must call the AI again');
    const messages = lastAiCall().messages || [];
    assert.ok(
      messages.some((m) => m.role === 'user' && String(m.content).includes('Fotosintesis')),
      'the second explain must include the first material in its history'
    );
    assert.ok(
      messages.some((m) => m.role === 'assistant' && String(m.content).includes('penjelasan lengkap')),
      'the second explain must include the first AI answer in its history'
    );
  });

  await test('a follow-up after answering a quiz knows the question and the correct answer', async () => {
    const U = 991002;
    botModule.setState(U, {
      state: 'IDLE',
      material: 'Mitokondria adalah organel sel yang menghasilkan energi dalam bentuk ATP.',
      imageBase64: null,
      fileText: null,
    });
    await dispatchCallback(U, 'CHOICE_QUIZ');
    await waitForState(botModule, U, 'AWAITING_ANSWER');

    await dispatchCallback(U, 'ANS_B'); // wrong on purpose; correct is A
    assert.strictEqual(botModule.getState(U).state, 'QUIZ_DONE');

    const callsBefore = aiCalls.length;
    await dispatchMessage(privateMsg(U, 'kenapa jawabannya bukan B?'));
    // The message handler starts handleFollowUp without awaiting it, so
    // poll until the AI has been called and the reply delivered.
    const deadline = Date.now() + 8000;
    let delivered = false;
    while (Date.now() < deadline) {
      delivered = sentMessages.some((m) => m.chatId === U && String(m.text).includes('penjelasan lengkap'));
      if (delivered && aiCalls.length > callsBefore) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(aiCalls.length > callsBefore, 'the follow-up must call the AI');
    const messages = lastAiCall().messages || [];
    const historyText = messages.map((m) => String(m.content)).join('\n');
    assert.ok(historyText.includes('fungsi utama mitokondria'), 'follow-up context must contain the quiz question');
    assert.ok(historyText.includes('Menghasilkan energi (ATP)'), 'follow-up context must contain the correct answer');
    assert.ok(delivered, 'the follow-up answer must be delivered to the user');
  });

  await test('a quiz for an uploaded file is generated from the full file text, not the outline', async () => {
    const U = 991003;
    botModule.setState(U, {
      state: 'IDLE',
      material: 'OUTLINE_SINGKAT: garis besar bab sel',
      fileText: 'TEKS_FILE_LENGKAP: Mitokondria menghasilkan ATP. Ribosom menyusun protein. Nukleus menyimpan DNA.',
      imageBase64: null,
    });
    const callsBefore = aiCalls.length;
    await dispatchCallback(U, 'CHOICE_QUIZ');
    await waitForState(botModule, U, 'AWAITING_ANSWER');
    const quizCall = aiCalls.slice(callsBefore).find((c) =>
      String(c.messages && c.messages[0] && c.messages[0].content).includes('quiz generator')
    );
    assert.ok(quizCall, 'a quiz generation call must happen');
    const userContent = String(quizCall.messages[quizCall.messages.length - 1].content);
    assert.ok(userContent.includes('TEKS_FILE_LENGKAP'), 'quiz material must be the full file text');
    assert.ok(userContent.includes('Ribosom menyusun protein'), 'quiz material must include content that only exists in the full text');
    assert.strictEqual(botModule.getState(U).state, 'AWAITING_ANSWER');
  });
}

(async () => {
  snapshotUsers();
  try {
    await runBotTests();
  } finally {
    restoreUsers();
  }
  console.log(`\n=== ${passed}/${passed + failed} tests passed ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
