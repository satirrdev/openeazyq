'use strict';

// Rich Messages tests (v1.3.1):
// - rich.js converts legacy Telegram Markdown to Rich Markdown and back
//   without touching code spans, so the rich attempt can never corrupt
//   content and the legacy fallback stays byte-compatible.
// - trySendRich talks to the Bot API through an injectable transport,
//   latches off on 404/401 (method/token problems), and otherwise stays
//   retryable; RICH_MESSAGES=off disables it.
// - Through the real bot: an explanation goes out via sendRichMessage
//   when the transport succeeds, and falls back to the legacy send when
//   Telegram rejects the method.
// - Release checks: package version 1.3.1 and the /changelog strings
//   show v1.3.1 only.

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

const rich = require('../rich');

async function runConverterTests() {
  console.log('\n-- markdown converters --');

  await test('toRichMarkdown upgrades bold, titles, and bullets; code spans untouched', async () => {
    assert.strictEqual(rich.toRichMarkdown('*Judul Materi*'), '## Judul Materi');
    assert.strictEqual(rich.toRichMarkdown('📝 *Kuis!*'), '## 📝 Kuis!');
    assert.strictEqual(
      rich.toRichMarkdown('Isi dengan *istilah penting* di tengah kalimat.'),
      'Isi dengan **istilah penting** di tengah kalimat.'
    );
    assert.strictEqual(rich.toRichMarkdown('• satu\n• dua'), '- satu\n- dua');
    assert.strictEqual(
      rich.toRichMarkdown('Tulis `*bintang*` apa adanya, dan _miring_ tetap.'),
      'Tulis `*bintang*` apa adanya, dan _miring_ tetap.'
    );
    // A bold span mid-sentence is not a heading.
    assert.strictEqual(rich.toRichMarkdown('Pilih *jawaban* yang benar'), 'Pilih **jawaban** yang benar');
  });

  await test('toLegacyMarkdown degrades headings, bold, tables, spoilers, and details', async () => {
    assert.strictEqual(rich.toLegacyMarkdown('## Judul'), '*Judul*');
    assert.strictEqual(rich.toLegacyMarkdown('teks **tebal** biasa'), 'teks *tebal* biasa');
    assert.strictEqual(rich.toLegacyMarkdown('### v1.3.1'), '*v1.3.1*');
    const table = '| Paket | Harga |\n|:------|:------|\n| **7 Hari** | Rp10.000 |';
    const flat = rich.toLegacyMarkdown(table);
    assert.ok(!flat.includes('|'), 'flattened table must not contain pipes');
    assert.ok(flat.includes('7 Hari') && flat.includes('Rp10.000'), 'table content must survive');
    assert.strictEqual(rich.toLegacyMarkdown('jawabannya ||rahasia|| ya'), 'jawabannya rahasia ya');
    assert.strictEqual(rich.toLegacyMarkdown('> kutipan penting'), 'kutipan penting');
    const details = rich.toLegacyMarkdown('<details><summary>Ringkasan</summary>isi rahasia</details>');
    assert.ok(details.includes('*Ringkasan*') && details.includes('isi rahasia') && !details.includes('<details'));
    assert.strictEqual(rich.toLegacyMarkdown('rumus $x^2$ sederhana'), 'rumus x^2 sederhana');
  });

  await test('the real catalog template degrades to a readable legacy message', async () => {
    const { t } = require('../i18n');
    const legacy = rich.toLegacyMarkdown(t('id', 'catalog_msg'));
    assert.ok(legacy.includes('Rp59.000') && legacy.includes('@satirvx'));
    assert.ok(!legacy.includes('|') && !legacy.includes('**'), 'no rich-only syntax may leak into the fallback');
    assert.ok(rich.toLegacyMarkdown(t('en', 'catalog_msg')).includes('Rp29.000'));
  });
}

async function runTransportTests() {
  console.log('\n-- rich transport --');
  const fakeBot = { token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' };

  await test('trySendRich posts sendRichMessage payload and returns the message', async () => {
    rich._resetRichSupport();
    let seen = null;
    rich._setTransport(async (token, payload) => {
      seen = { token, payload };
      return { status: 200, body: { ok: true, result: { message_id: 777, chat: { id: 42 } } } };
    });
    const sent = await rich.trySendRich(fakeBot, 42, '## Halo', { reply_markup: { inline_keyboard: [] } });
    assert.ok(sent && sent.message_id === 777);
    assert.strictEqual(seen.payload.chat_id, 42);
    assert.strictEqual(seen.payload.rich_message.markdown, '## Halo');
    assert.ok(seen.payload.reply_markup, 'reply_markup must pass through');
    rich._setTransport(null);
  });

  await test('a 404 latches rich off; a 500 does not', async () => {
    rich._resetRichSupport();
    let calls = 0;
    rich._setTransport(async () => {
      calls++;
      return { status: 404, body: { ok: false, description: 'Not Found' } };
    });
    assert.strictEqual(await rich.trySendRich(fakeBot, 42, '## Halo'), null);
    assert.strictEqual(await rich.trySendRich(fakeBot, 42, '## Halo'), null);
    assert.strictEqual(calls, 1, 'after latching, the transport must not be called again');

    rich._resetRichSupport();
    calls = 0;
    rich._setTransport(async () => {
      calls++;
      return { status: 500, body: { ok: false, description: 'Internal error' } };
    });
    assert.strictEqual(await rich.trySendRich(fakeBot, 42, '## Halo'), null);
    assert.strictEqual(await rich.trySendRich(fakeBot, 42, '## Halo'), null);
    assert.strictEqual(calls, 2, 'transient errors must stay retryable');
    rich._setTransport(null);
    rich._resetRichSupport();
  });

  await test('RICH_MESSAGES=off disables the rich path without any transport call', async () => {
    rich._resetRichSupport();
    let calls = 0;
    rich._setTransport(async () => {
      calls++;
      return { status: 200, body: { ok: true, result: { message_id: 1 } } };
    });
    const previous = process.env.RICH_MESSAGES;
    process.env.RICH_MESSAGES = 'off';
    try {
      assert.strictEqual(rich.isRichEnabled(), false);
      assert.strictEqual(await rich.trySendRich(fakeBot, 42, '## Halo'), null);
      assert.strictEqual(calls, 0);
    } finally {
      if (previous === undefined) delete process.env.RICH_MESSAGES;
      else process.env.RICH_MESSAGES = previous;
      rich._setTransport(null);
    }
  });
}

// Intercept the OpenAI client the same way test_quota_limits.js does.
const OpenAI = require('openai');
const clientPrototype = new OpenAI({ apiKey: 'dummy' }).chat.completions.constructor.prototype;
const EXPLAIN_REPLY = '*Judul Materi*\n\nIsi penjelasan dengan *istilah penting* di dalamnya.';
const LATEX_REPLY = '*Rumus Kuadrat*\n\nPakai $$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$ untuk mencari akar dari $x^2$ ya.';
clientPrototype.create = async function (params) {
  const serialized = JSON.stringify((params && params.messages) || '');
  const content = serialized.includes('fungsi kuadrat') ? LATEX_REPLY : EXPLAIN_REPLY;
  return { choices: [{ message: { content } }] };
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
  return { mockBot, sentMessages, dispatchMessage };
}

function privateMsg(userId, text) {
  return { chat: { id: userId, type: 'private' }, from: { id: userId }, text };
}

async function runBotIntegrationTests() {
  console.log('\n-- bot rich integration --');
  const botModule = require('../bot');
  const { mockBot, sentMessages, dispatchMessage } = createMockBot();
  botModule.register(mockBot);

  await test('an explanation is delivered via sendRichMessage with upgraded markdown', async () => {
    rich._resetRichSupport();
    const payloads = [];
    rich._setTransport(async (token, payload) => {
      payloads.push(payload);
      return { status: 200, body: { ok: true, result: { message_id: 900 + payloads.length, chat: { id: payload.chat_id } } } };
    });
    const U = 992001;
    const before = sentMessages.length;
    await dispatchMessage(privateMsg(U, '/explain Materi pertama tentang sel dan organelnya.'));
    assert.strictEqual(payloads.length, 1, 'exactly one rich send must happen');
    const md = payloads[0].rich_message.markdown;
    assert.ok(md.includes('## Judul Materi'), 'the standalone bold title must become a heading');
    assert.ok(md.includes('**istilah penting**'), 'inline bold must be upgraded');
    assert.ok(
      !sentMessages.slice(before).some((m) => String(m.text).includes('istilah penting')),
      'the explanation must not also be sent through the legacy path'
    );
    rich._setTransport(null);
  });

  await test('when Telegram rejects the method, the explanation falls back to legacy Markdown', async () => {
    rich._resetRichSupport();
    rich._setTransport(async () => ({ status: 404, body: { ok: false, description: 'Not Found' } }));
    const U = 992002;
    const before = sentMessages.length;
    await dispatchMessage(privateMsg(U, '/explain Materi kedua tentang gaya dan gerak benda.'));
    const fresh = sentMessages.slice(before);
    assert.ok(
      fresh.some((m) => String(m.text).includes('*istilah penting*')),
      'the legacy fallback must deliver the original single-asterisk text'
    );
    rich._setTransport(null);
    rich._resetRichSupport();
  });

  await test('the rich path preserves LaTeX formulas verbatim', async () => {
    rich._resetRichSupport();
    const payloads = [];
    rich._setTransport(async (token, payload) => {
      payloads.push(payload);
      return { status: 200, body: { ok: true, result: { message_id: 950, chat: { id: payload.chat_id } } } };
    });
    const U = 992003;
    await dispatchMessage(privateMsg(U, '/explain Materi fungsi kuadrat dan cara mencari akarnya.'));
    assert.strictEqual(payloads.length, 1, 'exactly one rich send must happen');
    const md = payloads[0].rich_message.markdown;
    assert.ok(md.includes('$$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$'), 'the display formula must survive untouched');
    assert.ok(md.includes('$x^2$'), 'the inline formula must survive untouched');
    assert.ok(!md.includes('√'), 'the rich path must not Unicode-convert formulas');
    rich._setTransport(null);
  });

  await test('the legacy fallback converts LaTeX formulas to Unicode', async () => {
    rich._resetRichSupport();
    rich._setTransport(async () => ({ status: 404, body: { ok: false, description: 'Not Found' } }));
    const U = 992004;
    const before = sentMessages.length;
    await dispatchMessage(privateMsg(U, '/explain Materi fungsi kuadrat lanjutan tentang diskriminan.'));
    const fresh = sentMessages.slice(before);
    const delivered = fresh.map((m) => String(m.text)).join('\n');
    assert.ok(delivered.includes('√'), 'the fallback must show the Unicode-converted formula');
    assert.ok(!delivered.includes('\\frac'), 'no raw LaTeX may leak into the legacy message');
    rich._setTransport(null);
    rich._resetRichSupport();
  });
}

async function runReleaseTests() {
  console.log('\n-- release 1.3.3b --');

  await test('package version is 1.3.3b and /changelog shows v1.3.3b only', async () => {
    // tests/run.js copies only *.js files into its sandbox, so
    // package.json exists on standalone runs but not inside the suite;
    // assert it whenever it is reachable.
    const pkgPath = path.join(__dirname, '..', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      assert.strictEqual(pkg.version, '1.3.3b');
    }
    const { t } = require('../i18n');
    for (const lang of ['id', 'en']) {
      const msg = t(lang, 'changelog_msg');
      assert.ok(msg.includes('v1.3.3b'), `${lang} changelog must list v1.3.3b`);
      assert.ok(!msg.includes('v1.3.3a'), `${lang} changelog must not list older versions`);
      assert.ok(!msg.includes('v1.3.2'), `${lang} changelog must not list older versions`);
      assert.ok(!msg.includes('v1.3.1'), `${lang} changelog must not list older versions`);
      assert.ok(!msg.includes('v1.3.0'), `${lang} changelog must not list older versions`);
      assert.ok(msg.includes('CHANGELOG.md'), `${lang} changelog must link the full changelog`);
    }
    const { getExplainPrompt, getQuizPrompt } = require('../i18n');
    for (const lang of ['en', 'id']) {
      assert.ok(getExplainPrompt(lang).includes('$$'), `${lang} explain prompt must use LaTeX display math`);
      assert.ok(getExplainPrompt(lang).includes('\\frac'), `${lang} explain prompt must show LaTeX commands`);
      assert.ok(!getExplainPrompt(lang).includes('Do NOT use LaTeX'), `${lang} explain prompt must not ban LaTeX`);
      assert.ok(getQuizPrompt(lang).includes('$$'), `${lang} quiz prompt must use LaTeX display math`);
    }
    const catalog = t('id', 'catalog_msg');
    assert.ok(catalog.includes('| Paket | Harga |'), 'the catalog must be a rich table');
    assert.ok(catalog.includes('Rp10.000') && catalog.includes('Rp29.000') && catalog.includes('Rp59.000'));
    const referral = t('id', 'referral_msg', {
      link: 'https://t.me/gampanginbot?start=ref_123',
      count: 2,
      days: 3,
      max: 10,
    });
    assert.ok(referral.includes('`https://t.me/gampanginbot?start=ref_123`'), 'the invite link stays in a code span');
  });
}

(async () => {
  snapshotUsers();
  try {
    await runConverterTests();
    await runTransportTests();
    await runBotIntegrationTests();
    await runReleaseTests();
  } finally {
    restoreUsers();
    rich._setTransport(null);
    rich._resetRichSupport();
  }
  console.log(`\n=== ${passed}/${passed + failed} tests passed ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
