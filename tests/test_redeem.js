// Tests for the Redeem Code feature: store.js code management + redemption,
// and the bot.js /redeem command handler.

process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-mock-api-key';
process.env.AI_BASE_URL = process.env.AI_BASE_URL || 'https://api.test-mock.local/v1';
process.env.AI_MODEL_NAME = process.env.AI_MODEL_NAME || 'deepseek-v4.1-flash:free';
process.env.AI_FALLBACK_MODEL_NAME = process.env.AI_FALLBACK_MODEL_NAME || 'mimo-v2.6-flash:free';
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || '42'.repeat(32);

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const REDEEM_CODES_FILE = path.join(DATA_DIR, 'redeem_codes.json');
const MS_PER_DAY = 86400000;

// Snapshot existing data files so direct (non-sandbox) runs restore them afterwards.
function snapshotFile(file) {
  return fs.existsSync(file)
    ? { existed: true, content: fs.readFileSync(file, 'utf8') }
    : { existed: false, content: null };
}

function restoreFile(file, snap) {
  try {
    if (snap.existed) {
      fs.writeFileSync(file, snap.content, 'utf8');
    } else if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch (_) {}
}

const usersSnapshot = snapshotFile(USERS_FILE);
const redeemSnapshot = snapshotFile(REDEEM_CODES_FILE);

function restorePersistenceState() {
  restoreFile(USERS_FILE, usersSnapshot);
  restoreFile(REDEEM_CODES_FILE, redeemSnapshot);
}

process.on('exit', restorePersistenceState);

let store = require('../store');
let botModule = require('../bot');

function reloadModules() {
  delete require.cache[require.resolve('../store')];
  delete require.cache[require.resolve('../bot')];
  store = require('../store');
  botModule = require('../bot');
}

function createMockBot() {
  const textHandlers = [];
  const eventHandlers = {};
  const sentMessages = [];
  const commandsCalls = [];

  const mockBot = {
    onText: (regex, cb) => {
      textHandlers.push({ regex, cb });
    },
    on: (event, cb) => {
      eventHandlers[event] = cb;
    },
    setMyCommands: async (commands) => {
      commandsCalls.push(commands);
      return true;
    },
    sendMessage: async (chatId, text, opts = {}) => {
      const msg = { message_id: 1000 + sentMessages.length, chatId, text, opts };
      sentMessages.push(msg);
      return msg;
    },
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    editMessageReplyMarkup: async () => true,
  };

  botModule.register(mockBot);

  async function dispatchMessage(msg) {
    for (const item of textHandlers) {
      const match = msg.text ? msg.text.match(item.regex) : null;
      if (match) {
        await item.cb(msg, match);
      }
    }
    if (eventHandlers['message']) {
      await eventHandlers['message'](msg);
    }
  }

  return { mockBot, commandsCalls, dispatchMessage, sentMessages };
}

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✅ PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  ❌ FAIL ${name}\n     ${err.message}`);
  }
}

async function runTests() {
  console.log('=== Running Redeem Code Tests ===\n');

  console.log('store.js: createRedeemCode & validation');
  await test('createRedeemCode normalizes code to uppercase and stores all fields', () => {
    const created = store.createRedeemCode('promo7', { rewardDays: 7 });
    assert.strictEqual(created.code, 'PROMO7');
    assert.strictEqual(created.rewardDays, 7);
    assert.strictEqual(created.expiresAt, 0);
    assert.strictEqual(created.maxUses, 0);
    assert.deepStrictEqual(created.usedBy, {});
    assert.ok(created.createdAt > 0);

    const listed = store.listRedeemCodes();
    const found = listed.find((c) => c.code === 'PROMO7');
    assert.ok(found, 'PROMO7 must appear in listRedeemCodes');
    assert.strictEqual(found.usedCount, 0);
  });

  await test('createRedeemCode rejects empty, invalid-char, overlong codes and non-positive rewardDays', () => {
    assert.throws(() => store.createRedeemCode('', { rewardDays: 7 }));
    assert.throws(() => store.createRedeemCode('   ', { rewardDays: 7 }));
    assert.throws(() => store.createRedeemCode('KODE PROMO', { rewardDays: 7 }));
    assert.throws(() => store.createRedeemCode('KODE!', { rewardDays: 7 }));
    assert.throws(() => store.createRedeemCode('A'.repeat(33), { rewardDays: 7 }));
    assert.throws(() => store.createRedeemCode('VALID1', { rewardDays: 0 }));
    assert.throws(() => store.createRedeemCode('VALID1', { rewardDays: -3 }));
    assert.throws(() => store.createRedeemCode('VALID1', {}));
  });

  await test('createRedeemCode rejects duplicate codes (case-insensitive)', () => {
    assert.throws(() => store.createRedeemCode('PROMO7', { rewardDays: 3 }));
    assert.throws(() => store.createRedeemCode('promo7', { rewardDays: 3 }));
  });

  console.log('\nstore.js: redeemCode flow');
  await test('redeem succeeds: premium granted for rewardDays and usage recorded on disk', () => {
    const userId = 'redeem_user_1';
    const before = Date.now();
    const res = store.redeemCode(userId, 'PROMO7');
    const after = Date.now();

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.rewardDays, 7);
    assert.ok(res.premiumUntil >= before + 7 * MS_PER_DAY, 'premiumUntil must be at least now + 7 days');
    assert.ok(res.premiumUntil <= after + 7 * MS_PER_DAY, 'premiumUntil must be at most now + 7 days');
    assert.strictEqual(store.getUser(userId).premiumUntil, res.premiumUntil);

    const listed = store.listRedeemCodes().find((c) => c.code === 'PROMO7');
    assert.strictEqual(listed.usedCount, 1);
    assert.ok(listed.usedBy[userId] > 0, 'usedBy must record the redemption timestamp');

    const onDisk = JSON.parse(fs.readFileSync(REDEEM_CODES_FILE, 'utf8'));
    assert.ok(onDisk.PROMO7, 'redeem_codes.json must contain PROMO7');
    assert.ok(onDisk.PROMO7.usedBy[userId] > 0, 'redeem_codes.json must persist usedBy');
  });

  await test('redeem is case-insensitive and trims whitespace', () => {
    store.createRedeemCode('HEMAT10', { rewardDays: 10 });
    const res = store.redeemCode('redeem_user_case', '  hemat10  ');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.rewardDays, 10);
  });

  await test('second redeem by the same user is rejected with already_used and premium is unchanged', () => {
    const userId = 'redeem_user_1';
    const premiumBefore = store.getUser(userId).premiumUntil;
    const res = store.redeemCode(userId, 'PROMO7');
    assert.deepStrictEqual(res, { ok: false, reason: 'already_used' });
    assert.strictEqual(store.getUser(userId).premiumUntil, premiumBefore);
  });

  await test('unknown code is rejected with not_found', () => {
    const res = store.redeemCode('redeem_user_1', 'KODE-NGGA-ADA');
    assert.deepStrictEqual(res, { ok: false, reason: 'not_found' });
    assert.deepStrictEqual(store.redeemCode('redeem_user_1', ''), { ok: false, reason: 'not_found' });
  });

  await test('expired code is rejected with expired', () => {
    store.createRedeemCode('BASIKEMARIN', { rewardDays: 3, expiresAt: Date.now() - 1000 });
    const res = store.redeemCode('redeem_user_2', 'BASIKEMARIN');
    assert.deepStrictEqual(res, { ok: false, reason: 'expired' });
    assert.strictEqual(store.getUser('redeem_user_2').premiumUntil, 0);
  });

  await test('code with a future expiry can still be redeemed', () => {
    store.createRedeemCode('MASIHBERLAKU', { rewardDays: 2, expiresAt: Date.now() + 60 * 60 * 1000 });
    const res = store.redeemCode('redeem_user_2', 'MASIHBERLAKU');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.rewardDays, 2);
  });

  await test('maxUses reached: next user is rejected with exhausted', () => {
    store.createRedeemCode('SATUKURSI', { rewardDays: 5, maxUses: 1 });
    const first = store.redeemCode('redeem_user_3', 'SATUKURSI');
    assert.strictEqual(first.ok, true);

    const second = store.redeemCode('redeem_user_4', 'SATUKURSI');
    assert.deepStrictEqual(second, { ok: false, reason: 'exhausted' });
    assert.strictEqual(store.getUser('redeem_user_4').premiumUntil, 0);

    // The user who claimed the single slot still gets already_used on retry.
    const retry = store.redeemCode('redeem_user_3', 'SATUKURSI');
    assert.deepStrictEqual(retry, { ok: false, reason: 'already_used' });
  });

  await test('redeem stacks on top of an active premium subscription', () => {
    const userId = 'redeem_user_stack';
    store.createRedeemCode('TAMBAH7', { rewardDays: 7 });
    store.addPremiumDays(userId, 5);
    const premiumBefore = store.getUser(userId).premiumUntil;
    assert.ok(premiumBefore > Date.now());

    const res = store.redeemCode(userId, 'TAMBAH7');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.premiumUntil, premiumBefore + 7 * MS_PER_DAY);
  });

  await test('deleteRedeemCode removes the code; redeeming afterwards returns not_found', () => {
    store.createRedeemCode('HAPUSAKU', { rewardDays: 1 });
    assert.strictEqual(store.deleteRedeemCode('hapusaku'), true);
    assert.strictEqual(store.deleteRedeemCode('HAPUSAKU'), false);
    const res = store.redeemCode('redeem_user_5', 'HAPUSAKU');
    assert.deepStrictEqual(res, { ok: false, reason: 'not_found' });
    assert.ok(!store.listRedeemCodes().some((c) => c.code === 'HAPUSAKU'));
  });

  await test('codes and redemptions survive a store module reload', () => {
    reloadModules();
    const listed = store.listRedeemCodes().find((c) => c.code === 'PROMO7');
    assert.ok(listed, 'PROMO7 must survive reload');
    assert.strictEqual(listed.usedCount, 1);
    const res = store.redeemCode('redeem_user_1', 'PROMO7');
    assert.deepStrictEqual(res, { ok: false, reason: 'already_used' });
  });

  console.log('\nbot.js: /redeem command');
  await test('setMyCommands registers the redeem command', () => {
    const { commandsCalls } = createMockBot();
    assert.strictEqual(commandsCalls.length, 1);
    const entry = commandsCalls[0].find((c) => c.command === 'redeem');
    assert.ok(entry, 'Commands list must include redeem');
  });

  await test('/redeem without a code replies with usage instructions', async () => {
    const { dispatchMessage, sentMessages } = createMockBot();
    await dispatchMessage({
      chat: { id: 555001 },
      from: { id: 555001 },
      text: '/redeem',
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('/redeem'), `Expected usage message, got: "${sentMessages[0].text}"`);
    assert.strictEqual(store.getUser(555001).premiumUntil, 0);
  });

  await test('/redeem <code> grants premium and replies with days and expiry', async () => {
    store.createRedeemCode('BOTCODE30', { rewardDays: 30 });
    const { dispatchMessage, sentMessages } = createMockBot();
    await dispatchMessage({
      chat: { id: 555002 },
      from: { id: 555002 },
      text: '/redeem botcode30',
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('Redeem successful'), `Expected success message, got: "${sentMessages[0].text}"`);
    assert.ok(sentMessages[0].text.includes('30'), 'Success message must mention the reward days');
    assert.ok(sentMessages[0].text.includes('WIB'), 'Success message must include the WIB expiry');
    assert.ok(store.getUser(555002).premiumUntil > Date.now());
  });

  await test('/redeem with an unknown code replies not found and grants nothing', async () => {
    const { dispatchMessage, sentMessages } = createMockBot();
    await dispatchMessage({
      chat: { id: 555003 },
      from: { id: 555003 },
      text: '/redeem NGACO123',
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('not found'), `Expected not-found message, got: "${sentMessages[0].text}"`);
    assert.strictEqual(store.getUser(555003).premiumUntil, 0);
  });

  await test('/redeem is available to non-admin users', async () => {
    const originalAdmin = process.env.ADMIN_ID;
    process.env.ADMIN_ID = '99999999';
    try {
      store.createRedeemCode('BUKANADMIN', { rewardDays: 3 });
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage({
        chat: { id: 555004 },
        from: { id: 555004 },
        text: '/redeem BUKANADMIN',
      });
      assert.strictEqual(sentMessages.length, 1);
      assert.ok(!sentMessages[0].text.includes('Akses ditolak'), 'Redeem must not be admin-only');
      assert.ok(store.getUser(555004).premiumUntil > Date.now());
    } finally {
      process.env.ADMIN_ID = originalAdmin;
    }
  });

  // Admin redeem-code management from Telegram (/buatkode, /listkode,
  // /hapuskode), previously panel-only (daily-audit proposal, Dec 2026).
  console.log('\nbot.js: admin redeem code commands');
  const ADMIN = 99999999;
  const STRANGER = 555010;

  async function withAdmin(fn) {
    const originalAdmin = process.env.ADMIN_ID;
    process.env.ADMIN_ID = String(ADMIN);
    try {
      await fn();
    } finally {
      process.env.ADMIN_ID = originalAdmin;
    }
  }

  await test('non-admin is refused by /buatkode, /listkode, and /hapuskode', async () => {
    await withAdmin(async () => {
      const { dispatchMessage, sentMessages } = createMockBot();
      for (const text of ['/buatkode NYELINAP 7', '/listkode', '/hapuskode PROMO7']) {
        await dispatchMessage({ chat: { id: STRANGER }, from: { id: STRANGER }, text });
      }
      assert.strictEqual(sentMessages.length, 3);
      assert.ok(sentMessages.every((m) => m.text.includes('Akses ditolak')), 'every admin command must refuse strangers');
      assert.ok(!store.listRedeemCodes().some((c) => c.code === 'NYELINAP'), 'stranger must not create codes');
      assert.ok(store.listRedeemCodes().some((c) => c.code === 'PROMO7'), 'stranger must not delete codes');
    });
  });

  await test('admin creates a code with /buatkode and a user can redeem it', async () => {
    await withAdmin(async () => {
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/buatkode KODEADMIN 7 20' });
      assert.strictEqual(sentMessages.length, 1);
      assert.ok(sentMessages[0].text.includes('KODEADMIN'), 'confirmation must name the code');
      assert.ok(sentMessages[0].text.includes('7 hari'), 'confirmation must name the reward');
      assert.ok(sentMessages[0].text.includes('maks 20'), 'confirmation must name the cap');
      const listed = store.listRedeemCodes().find((c) => c.code === 'KODEADMIN');
      assert.ok(listed, 'created code must be stored');
      assert.strictEqual(listed.rewardDays, 7);
      assert.strictEqual(listed.maxUses, 20);

      const userBot = createMockBot();
      await userBot.dispatchMessage({ chat: { id: 555011 }, from: { id: 555011 }, text: '/redeem KODEADMIN' });
      assert.ok(store.getUser(555011).premiumUntil > Date.now(), 'user must get premium from the admin-made code');
    });
  });

  await test('/buatkode without a cap means unlimited, duplicates are refused', async () => {
    await withAdmin(async () => {
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/buatkode BEBAS7 7' });
      assert.ok(sentMessages[0].text.includes('tanpa batas'), 'unlimited code must say so');
      assert.strictEqual(store.listRedeemCodes().find((c) => c.code === 'BEBAS7').maxUses, 0);

      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/buatkode BEBAS7 7' });
      assert.ok(sentMessages[1].text.includes('sudah ada'), 'duplicate code must be refused with the store error');
    });
  });

  await test('/buatkode with a bad format gets the usage message', async () => {
    await withAdmin(async () => {
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/buatkode CUMAKODE' });
      assert.ok(sentMessages[0].text.includes('Format salah'), 'admin must see the usage hint');
      assert.ok(!store.listRedeemCodes().some((c) => c.code === 'CUMAKODE'), 'nothing must be created');
    });
  });

  await test('/listkode shows codes with usage, /hapuskode deletes', async () => {
    await withAdmin(async () => {
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/listkode' });
      assert.ok(sentMessages[0].text.includes('KODEADMIN'), 'list must include created codes');
      assert.ok(sentMessages[0].text.includes('1/20'), 'list must show used/max');

      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/hapuskode KODEADMIN' });
      assert.ok(sentMessages[1].text.includes('dihapus'), 'delete must confirm');
      assert.ok(!store.listRedeemCodes().some((c) => c.code === 'KODEADMIN'), 'deleted code must be gone');

      await dispatchMessage({ chat: { id: ADMIN }, from: { id: ADMIN }, text: '/hapuskode KODEADMIN' });
      assert.ok(sentMessages[2].text.includes('tidak ditemukan'), 'deleting twice must report not found');
    });
  });
}

(async () => {
  try {
    await runTests();
  } catch (err) {
    results.push({ name: 'fatal', ok: false, err });
    console.error('Fatal error during redeem tests:', err);
  } finally {
    restorePersistenceState();
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log('\n' + '='.repeat(60));
  console.log(`Redeem Code Tests: ${passed} passed, ${failed} failed, ${results.length} total`);
  console.log('='.repeat(60));
  process.exit(failed > 0 ? 1 : 0);
})();
