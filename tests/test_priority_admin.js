'use strict';

// Manual Priority label tests:
// - store.setPriority grants/revokes the Prioritas label for any user,
//   independent of Premium and of package-granted priorityUntil.
// - The admin-only /priority bot command toggles it (with on|off override)
//   and notifies the user when it is granted.
// - The panel shows and controls it: POST /api/users/:id/priority flips the
//   flag, GET /api/users reports isPriority/priorityManual, and every panel
//   response carries the security headers (with HSTS only over HTTPS).

process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-api-key';
process.env.AI_BASE_URL = process.env.AI_BASE_URL || 'https://api.test-mock.local/v1';
process.env.AI_MODEL_NAME = process.env.AI_MODEL_NAME || 'deepseek-v4.1-flash:free';
process.env.AI_FALLBACK_MODEL_NAME = process.env.AI_FALLBACK_MODEL_NAME || 'mimo-v2.6-flash:free';
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || '42'.repeat(32);
process.env.ADMIN_ID = '990001';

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
  console.log('\n-- store manual priority --');
  const store = require('../store');
  const FREE = 991001;
  const PACKAGED = 991002;

  await test('a free user is not priority by default', async () => {
    store.getUser(FREE);
    assert.strictEqual(store.isPriority(FREE), false);
    assert.strictEqual(store.isManualPriority(FREE), false);
    assert.strictEqual(store.getUserQuota(FREE).isPriority, false);
  });

  await test('setPriority(true) labels a free user without granting premium', async () => {
    store.setPriority(FREE, true);
    assert.strictEqual(store.isManualPriority(FREE), true);
    assert.strictEqual(store.isPriority(FREE), true);
    const quota = store.getUserQuota(FREE);
    assert.strictEqual(quota.isPriority, true);
    assert.strictEqual(quota.isPremium, false, 'manual priority must not grant premium');
  });

  await test('getAllUsers exposes isPriority and priorityManual for the panel', async () => {
    const row = store.getAllUsers().find((u) => String(u.userId) === String(FREE));
    assert.ok(row, 'user row must exist');
    assert.strictEqual(row.isPriority, true);
    assert.strictEqual(row.priorityManual, true);
  });

  await test('setPriority(false) removes the manual label again', async () => {
    store.setPriority(FREE, false);
    assert.strictEqual(store.isPriority(FREE), false);
    assert.strictEqual(store.getUserQuota(FREE).isPriority, false);
  });

  await test('manual off does not cancel package-granted priority', async () => {
    store.addPremiumDays(PACKAGED, 90);
    assert.strictEqual(store.isPriority(PACKAGED), true, '90-day grant must set priority');
    store.setPriority(PACKAGED, true);
    store.setPriority(PACKAGED, false);
    assert.strictEqual(store.isPriority(PACKAGED), true, 'package priority must survive manual off');
    store.revokePremium(PACKAGED);
    assert.strictEqual(store.isPriority(PACKAGED), false);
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
  console.log('\n-- bot /priority command --');
  const store = require('../store');
  const botModule = require('../bot');
  const { mockBot, sentMessages, dispatchMessage } = createMockBot();
  botModule.register(mockBot);

  const ADMIN = 990001;
  const TARGET = 992001;
  const STRANGER = 992002;

  await test('non-admin is refused and nothing changes', async () => {
    await dispatchMessage(privateMsg(STRANGER, `/priority ${TARGET} on`));
    assert.strictEqual(store.isManualPriority(TARGET), false);
    const reply = sentMessages[sentMessages.length - 1];
    assert.ok(/Akses ditolak/.test(reply.text), 'stranger must get the refusal');
  });

  await test('admin grants with /priority <id> on and the user is notified', async () => {
    const before = sentMessages.length;
    await dispatchMessage(privateMsg(ADMIN, `/priority ${TARGET} on`));
    assert.strictEqual(store.isManualPriority(TARGET), true);
    const fresh = sentMessages.slice(before);
    assert.ok(fresh.some((m) => String(m.chatId) === String(ADMIN) && /Prioritas/.test(m.text)), 'admin gets a confirmation');
    assert.ok(fresh.some((m) => String(m.chatId) === String(TARGET) && /Prioritas/.test(m.text)), 'target user gets a notification');
  });

  await test('/priority <id> without a mode toggles the label off', async () => {
    await dispatchMessage(privateMsg(ADMIN, `/priority ${TARGET}`));
    assert.strictEqual(store.isManualPriority(TARGET), false);
  });

  await test('a bad mode gets the usage message and changes nothing', async () => {
    const before = sentMessages.length;
    await dispatchMessage(privateMsg(ADMIN, `/priority ${TARGET} maybe`));
    assert.strictEqual(store.isManualPriority(TARGET), false);
    const fresh = sentMessages.slice(before);
    assert.ok(fresh.some((m) => /Format salah/.test(m.text)), 'admin must see the usage hint');
  });

  await test('/changelog shows user-facing updates only, with the full-changelog link', async () => {
    const before = sentMessages.length;
    await dispatchMessage(privateMsg(STRANGER, '/changelog'));
    const fresh = sentMessages.slice(before).filter((m) => String(m.chatId) === String(STRANGER));
    assert.ok(fresh.length >= 1, 'user must get a changelog reply');
    const text = fresh[fresh.length - 1].text;
    assert.ok(text.includes('v1.3.3b'), 'the latest version must be listed');
    assert.ok(!text.includes('v1.3.3a'), 'older versions must not be listed');
    assert.ok(!text.includes('v1.3.2'), 'older versions must not be listed');
    assert.ok(!text.includes('v1.3.1'), 'older versions must not be listed');
    assert.ok(!text.includes('v1.3.0'), 'older versions must not be listed');
    assert.ok(
      text.includes('github.com/satirrdev/openeazyq/blob/main/CHANGELOG.md'),
      'the reply must link to the full changelog'
    );
    assert.ok(
      !/security header|cookie|heap|adm-zip|content-security/i.test(text),
      'backend-only changes must not be shown to users'
    );
  });
}

async function runPanelTests() {
  console.log('\n-- panel priority API and security headers --');
  const store = require('../store');
  const auth = require('../panel_auth');
  const { createPanelServer } = require('../panel');
  const TARGET = 993001;
  store.getUser(TARGET);

  const token = auth.createSession();
  const server = createPanelServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  try {
    await test('login page carries the HTML security headers and no HSTS over HTTP', async () => {
      const res = await fetch(`${base}/login`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
      assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
      assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("default-src 'self'"), `unexpected CSP: ${csp}`);
      assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must block framing');
      assert.strictEqual(res.headers.get('strict-transport-security'), null, 'HSTS must not be sent over plain HTTP');
      await res.text();
    });

    await test('API responses carry the deny-all CSP', async () => {
      const res = await fetch(`${base}/api/users`, { headers });
      assert.strictEqual(res.status, 200);
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("default-src 'none'"), `unexpected API CSP: ${csp}`);
      await res.json();
    });

    await test('POST /api/users/:id/priority turns the label on and GET /api/users shows it', async () => {
      const res = await fetch(`${base}/api/users/${TARGET}/priority`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled: true }),
      });
      assert.strictEqual(res.status, 200);
      await res.json();
      assert.strictEqual(store.isManualPriority(TARGET), true);
      const listRes = await fetch(`${base}/api/users`, { headers });
      const list = await listRes.json();
      const row = list.find((u) => String(u.userId) === String(TARGET));
      assert.ok(row, 'user must be listed');
      assert.strictEqual(row.isPriority, true);
      assert.strictEqual(row.priorityManual, true);
    });

    await test('POST /api/users/:id/priority with enabled:false turns it back off', async () => {
      const res = await fetch(`${base}/api/users/${TARGET}/priority`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled: false }),
      });
      assert.strictEqual(res.status, 200);
      await res.json();
      assert.strictEqual(store.isManualPriority(TARGET), false);
    });

    await test('the priority endpoint still requires a session', async () => {
      const res = await fetch(`${base}/api/users/${TARGET}/priority`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.strictEqual(res.status, 401);
      await res.json();
      assert.strictEqual(store.isManualPriority(TARGET), false);
    });
  } finally {
    auth.deleteSession(token);
    await new Promise((resolve) => server.close(resolve));
  }
}

(async () => {
  snapshotUsers();
  try {
    await runStoreTests();
    await runBotTests();
    await runPanelTests();
  } finally {
    restoreUsers();
  }
  console.log(`\n=== ${passed}/${passed + failed} tests passed ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
