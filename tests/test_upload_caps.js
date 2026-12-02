'use strict';

// Split upload quotas and premium caps:
// - Photos and document files now have SEPARATE daily quotas.
// - Free users: 5 images/day and 5 files/day (configurable in the panel).
// - Premium users: quiz capped at 700/week, explain at 1,000/week (Priority: 4,700 / 5,000 per week); uploads are capped at
//   25 images/day and 20 files/day.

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

async function runStoreTests() {
  console.log('\n-- split upload quotas & premium caps (store) --');
  const store = require('../store');

  await test('free user: 5 files per day, 6th blocked; images are a separate quota', async () => {
    const userId = 770001;
    for (let i = 0; i < 5; i++) {
      assert.strictEqual(store.canUploadFile(userId), true, `file ${i + 1} must be allowed`);
      store.recordFileUsage(userId);
    }
    assert.strictEqual(store.canUploadFile(userId), false, '6th file must be blocked');
    assert.strictEqual(store.getUser(userId).fileCount, 5);
    assert.strictEqual(store.canUploadImage(userId), true, 'image quota must be untouched by file uploads');
    assert.strictEqual(store.canTakeQuiz(userId), true, 'quiz quota must be untouched too');
  });

  await test('free user: exhausting images does not block files', async () => {
    const userId = 770002;
    for (let i = 0; i < 5; i++) store.recordImageUsage(userId);
    assert.strictEqual(store.canUploadImage(userId), false);
    assert.strictEqual(store.canUploadFile(userId), true);
  });

  await test('file quota reservations commit into fileCount, not imageCount', async () => {
    const userId = 770003;
    const token = store.tryReserveQuota(userId, 'file');
    assert.ok(token, 'reservation must be granted');
    assert.strictEqual(store.commitQuotaReservation(token), true);
    assert.strictEqual(store.getUser(userId).fileCount, 1);
    assert.strictEqual(store.getUser(userId).imageCount, 0);
  });

  await test('premium user: uploads capped at 25 images and 20 files, quiz capped at 700/week, explain at 1000/week', async () => {
    const userId = 770004;
    store.upgradeUser(userId, 30);
    const user = store.getUser(userId);

    user.imageCount = 24;
    assert.strictEqual(store.canUploadImage(userId), true, '25th image must be allowed');
    user.imageCount = 25;
    assert.strictEqual(store.canUploadImage(userId), false, '26th image must be blocked');

    user.fileCount = 19;
    assert.strictEqual(store.canUploadFile(userId), true, '20th file must be allowed');
    user.fileCount = 20;
    assert.strictEqual(store.canUploadFile(userId), false, '21st file must be blocked');

    user.quizWeekCount = 699;
    assert.strictEqual(store.canTakeQuiz(userId), true, '700th weekly premium quiz must be allowed');
    user.quizWeekCount = 700;
    assert.strictEqual(store.canTakeQuiz(userId), false, '701st weekly premium quiz must be blocked');
    user.explainWeekCount = 999;
    assert.strictEqual(store.canExplain(userId), true, '1000th weekly premium explanation must be allowed');
    user.explainWeekCount = 1000;
    assert.strictEqual(store.canExplain(userId), false, '1001st weekly premium explanation must be blocked');
  });

  await test('getUserQuota reports the split totals for free and premium users', async () => {
    const freeQuota = store.getUserQuota(770005);
    assert.strictEqual(freeQuota.image.total, 5);
    assert.strictEqual(freeQuota.file.total, 5);
    assert.strictEqual(freeQuota.file.remaining, 5);

    const premiumQuota = store.getUserQuota(770004);
    assert.strictEqual(premiumQuota.isPremium, true);
    assert.strictEqual(premiumQuota.image.total, 25);
    assert.strictEqual(premiumQuota.file.total, 20);
    assert.strictEqual(premiumQuota.image.remaining, 0);
    assert.strictEqual(premiumQuota.file.remaining, 0);
  });

  await test('daily rollover and resetUserQuota clear fileCount too', async () => {
    const userId = 770006;
    store.recordFileUsage(userId);
    assert.strictEqual(store.getUser(userId).fileCount, 1);
    store.resetUserQuota(userId, 'file');
    assert.strictEqual(store.getUser(userId).fileCount, 0);
    store.recordFileUsage(userId);
    store.resetUserQuota(userId, 'all');
    assert.strictEqual(store.getUser(userId).fileCount, 0);
  });

  await test('the free file limit is configurable through global limits', async () => {
    const before = store.getGlobalLimits();
    try {
      store.setGlobalLimits({ file: 2 });
      const userId = 770007;
      store.recordFileUsage(userId);
      store.recordFileUsage(userId);
      assert.strictEqual(store.canUploadFile(userId), false, 'global file limit of 2 must apply');
    } finally {
      store.setGlobalLimits({ file: before.file });
    }
  });
}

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
  return { mockBot, sentMessages, dispatchMessage };
}

async function runBotTests() {
  console.log('\n-- /ceklimit shows the split quotas --');
  const store = require('../store');
  const botModule = require('../bot');
  const { mockBot, sentMessages, dispatchMessage } = createMockBot();
  botModule.register(mockBot);

  await test('free /ceklimit lists image and file quotas separately', async () => {
    const userId = 771001;
    await dispatchMessage({ chat: { id: userId, type: 'private' }, from: { id: userId }, text: '/ceklimit' });
    const msg = sentMessages[sentMessages.length - 1];
    assert.ok(/Image Upload|Upload Gambar/.test(msg.text), `must show the image line: ${msg.text}`);
    assert.ok(/File Upload|Upload File/.test(msg.text), `must show the file line: ${msg.text}`);
  });

  await test('premium /ceklimit shows the 25 image and 20 file caps', async () => {
    const userId = 771002;
    store.upgradeUser(userId, 7);
    await dispatchMessage({ chat: { id: userId, type: 'private' }, from: { id: userId }, text: '/ceklimit' });
    const msg = sentMessages[sentMessages.length - 1];
    assert.ok(msg.text.includes('25'), `premium view must show the image cap: ${msg.text}`);
    assert.ok(msg.text.includes('20'), `premium view must show the file cap: ${msg.text}`);
  });
}

(async () => {
  snapshotUsers();
  try {
    await runStoreTests();
    await runBotTests();
  } finally {
    restoreUsers();
  }
  console.log(`\n=== ${passed}/${passed + failed} tests passed ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
