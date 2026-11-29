'use strict';

// Referral program tests:
// - store.applyReferral credits the inviter +3 days of premium, once per
//   invited user, with self-referral and unknown-inviter guards.
// - The bot credits referrals only when a brand-new user opens the bot in a
//   private chat through a t.me/gampanginbot?start=ref_<userId> deep link,
//   and /referral shows the personal link plus the invited count.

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

const DAY_MS = 86400000;

async function runStoreTests() {
  console.log('\n-- store referral logic --');
  const store = require('../store');
  const REF = 880001;
  const NEW1 = 880002;
  const NEW2 = 880003;

  await test('hasUser is false for unknown ids and true after first contact', async () => {
    assert.strictEqual(store.hasUser(REF), false);
    store.getUser(REF);
    assert.strictEqual(store.hasUser(REF), true);
    assert.strictEqual(store.hasUser(''), false);
    assert.strictEqual(store.hasUser(null), false);
  });

  await test('applyReferral rejects self-referrals and unknown inviters', async () => {
    assert.deepStrictEqual(store.applyReferral(NEW1, NEW1), { ok: false, reason: 'self' });
    assert.deepStrictEqual(store.applyReferral(NEW1, 889999), { ok: false, reason: 'referrer_not_found' });
  });

  await test('applyReferral credits the inviter with 3 days and records the link', async () => {
    const before = Date.now();
    const result = store.applyReferral(NEW1, REF);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.rewardDays, 3);
    assert.strictEqual(result.referralCount, 1);
    assert.ok(result.premiumUntil >= before + 3 * DAY_MS - 5000, 'premium must cover 3 days');
    assert.ok(result.premiumUntil <= Date.now() + 3 * DAY_MS + 5000);
    assert.strictEqual(store.getUser(NEW1).referredBy, String(REF));
    assert.strictEqual(store.getReferralStats(REF).referralCount, 1);
    // A 3-day referral grant must never grant Priority (needs a 90+ day grant).
    assert.strictEqual(store.isPriority(REF), false);
  });

  await test('a second invited friend stacks another 3 days', async () => {
    const first = store.getUser(REF).premiumUntil;
    const result = store.applyReferral(NEW2, REF);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.referralCount, 2);
    assert.ok(
      Math.abs(result.premiumUntil - (first + 3 * DAY_MS)) < 5000,
      'premium must stack to about 6 days total'
    );
  });

  await test('the same new user can never generate a second reward', async () => {
    store.getUser(880010); // a different, existing potential inviter
    assert.deepStrictEqual(store.applyReferral(NEW1, 880010), { ok: false, reason: 'already_referred' });
    assert.strictEqual(store.getReferralStats(880010).referralCount, 0);
  });

  await test('referral rewards stop at the 10-invite cap', async () => {
    const CAPPER = 880020;
    store.getUser(CAPPER);
    for (let i = 0; i < 10; i++) {
      const friend = 880100 + i;
      const result = store.applyReferral(friend, CAPPER);
      assert.strictEqual(result.ok, true, `invite ${i + 1} must succeed`);
      assert.strictEqual(result.referralCount, i + 1);
    }
    const premiumBefore = store.getUser(CAPPER).premiumUntil;
    const eleventh = store.applyReferral(880200, CAPPER);
    assert.deepStrictEqual(eleventh, { ok: false, reason: 'cap_reached' });
    assert.strictEqual(store.getReferralStats(CAPPER).referralCount, 10, 'count must stay at the cap');
    assert.strictEqual(store.getUser(CAPPER).premiumUntil, premiumBefore, 'no extra premium past the cap');
    const days = (premiumBefore - Date.now()) / DAY_MS;
    assert.ok(days > 29 && days <= 30.01, `10 invites must total about 30 premium days, got ${days}`);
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

function privateMsg(userId, text) {
  return { chat: { id: userId, type: 'private' }, from: { id: userId }, text };
}

async function runBotTests() {
  console.log('\n-- bot referral flow --');
  const store = require('../store');
  const botModule = require('../bot');
  const { mockBot, sentMessages, dispatchMessage } = createMockBot();
  botModule.register(mockBot);

  const INVITER = 881001;
  const FRIEND1 = 881002;
  const FRIEND2 = 881003;
  const OLDUSER = 881004;

  await test('inviter exists first; a plain /start earns nothing', async () => {
    await dispatchMessage(privateMsg(INVITER, '/start'));
    assert.strictEqual(store.getUser(INVITER).premiumUntil, 0);
    assert.strictEqual(store.getReferralStats(INVITER).referralCount, 0);
  });

  await test('brand-new friend via deep link credits the inviter and notifies both sides', async () => {
    const startCount = sentMessages.length;
    await dispatchMessage(privateMsg(FRIEND1, `/start ref_${INVITER}`));
    const quota = store.getUserQuota(INVITER);
    assert.strictEqual(quota.isPremium, true, 'inviter must be premium after the referral');
    assert.strictEqual(store.getReferralStats(INVITER).referralCount, 1);
    assert.strictEqual(store.getUser(FRIEND1).referredBy, String(INVITER));
    const newMsgs = sentMessages.slice(startCount);
    assert.ok(
      newMsgs.some((m) => m.chatId === FRIEND1 && m.text.includes('invite link')),
      'the friend must get the joined-via-invite note'
    );
    assert.ok(
      newMsgs.some((m) => String(m.chatId) === String(INVITER) && m.text.includes('+3')),
      'the inviter must get the +3 days reward notification'
    );
  });

  await test('a second friend stacks the reward to two invites', async () => {
    const before = store.getUser(INVITER).premiumUntil;
    await dispatchMessage(privateMsg(FRIEND2, `/start ref_${INVITER}`));
    const after = store.getUser(INVITER).premiumUntil;
    assert.ok(Math.abs(after - (before + 3 * DAY_MS)) < 5000);
    assert.strictEqual(store.getReferralStats(INVITER).referralCount, 2);
  });

  await test('an existing user clicking a referral link earns the inviter nothing', async () => {
    await dispatchMessage(privateMsg(OLDUSER, '/start')); // OLDUSER now exists
    const before = store.getUser(INVITER).premiumUntil;
    await dispatchMessage(privateMsg(OLDUSER, `/start ref_${INVITER}`));
    assert.strictEqual(store.getUser(INVITER).premiumUntil, before);
    assert.strictEqual(store.getReferralStats(INVITER).referralCount, 2);
    assert.strictEqual(store.getUser(OLDUSER).referredBy, null);
  });

  await test('self-referral and unknown-inviter links are ignored but /start still works', async () => {
    const SELFIE = 881005;
    const startCount = sentMessages.length;
    await dispatchMessage(privateMsg(SELFIE, `/start ref_${SELFIE}`));
    assert.strictEqual(store.getUser(SELFIE).premiumUntil, 0);
    assert.ok(
      sentMessages.slice(startCount).some((m) => m.chatId === SELFIE),
      'the start message must still be sent'
    );

    const LOST = 881006;
    await dispatchMessage(privateMsg(LOST, '/start ref_889999999'));
    assert.strictEqual(store.hasUser(889999999), false, 'no record may be created for the unknown inviter');
    assert.strictEqual(store.getUser(LOST).referredBy, null);
  });

  await test('referral links do not credit from group chats', async () => {
    const GROUPFRIEND = 881007;
    const before = store.getUser(INVITER).premiumUntil;
    await dispatchMessage({
      chat: { id: -100123, type: 'group' },
      from: { id: GROUPFRIEND },
      text: `/start ref_${INVITER}`,
    });
    assert.strictEqual(store.getUser(INVITER).premiumUntil, before);
    assert.strictEqual(store.getReferralStats(INVITER).referralCount, 2);
  });

  await test('/referral shows the personal link and the invited count', async () => {
    const startCount = sentMessages.length;
    await dispatchMessage(privateMsg(INVITER, '/referral'));
    const msg = sentMessages.slice(startCount).find((m) => m.chatId === INVITER);
    assert.ok(msg, 'a referral message must be sent');
    assert.ok(msg.text.includes(`https://t.me/gampanginbot?start=ref_${INVITER}`), 'must contain the personal deep link');
    assert.ok(msg.text.includes('2'), 'must show the invited count');
    // Regression: the deep link contains an underscore (ref_<id>), which in
    // Telegram legacy Markdown opens an italic entity that never closes.
    // Telegram rejected the whole message with a 400 and the unhandled
    // rejection shut the bot down (2026-11-29 deploy). The link must stay
    // wrapped in a code span so it renders literally (and tap-to-copy).
    assert.ok(
      msg.text.includes('`https://t.me/gampanginbot?start=ref_' + INVITER + '`'),
      'the deep link must be wrapped in backticks so Telegram accepts the message'
    );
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
