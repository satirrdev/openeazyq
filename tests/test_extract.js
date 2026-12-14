// Tests for the document upload feature: extract.js format detection and
// text extraction for every supported file type (fixtures in
// tests/fixtures, generated from one kisi-kisi source document), plus the
// bot.js document message flow with a mock bot and a local file server.

process.env.AI_API_KEY = process.env.AI_API_KEY || 'test-api-key';
process.env.AI_BASE_URL = process.env.AI_BASE_URL || 'https://api.test-mock.local/v1';
process.env.AI_MODEL_NAME = process.env.AI_MODEL_NAME || 'deepseek-v4.1-flash:free';
process.env.AI_FALLBACK_MODEL_NAME = process.env.AI_FALLBACK_MODEL_NAME || 'mimo-v2.6-flash:free';
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || '42'.repeat(32);

const assert = require('assert').strict;
const fs = require('fs');
const http = require('http');
const path = require('path');

const {
  detectFormat,
  sniffFormat,
  normalizeText,
  stripRtf,
  extractText,
  MAX_TEXT_CHARS,
  MAX_ZIP_ENTRY_BYTES,
  MAX_CONCURRENT_EXTRACTS,
  MAX_QUEUE_WAITERS,
  getExtractStats,
} = require('../extract');

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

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
process.on('exit', () => restoreFile(USERS_FILE, usersSnapshot));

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

async function runExtractionTests() {
  console.log('extract.js: format detection');
  await test('detectFormat resolves by extension (case-insensitive)', () => {
    assert.strictEqual(detectFormat('Kisi-Kisi.PDF', null), 'pdf');
    assert.strictEqual(detectFormat('materi.docx', null), 'docx');
    assert.strictEqual(detectFormat('materi.doc', null), 'doc');
    assert.strictEqual(detectFormat('nilai.xlsx', null), 'xlsx');
    assert.strictEqual(detectFormat('nilai.xls', null), 'xls');
    assert.strictEqual(detectFormat('nilai.ods', null), 'ods');
    assert.strictEqual(detectFormat('data.csv', null), 'csv');
    assert.strictEqual(detectFormat('slide.ppt', null), 'ppt');
    assert.strictEqual(detectFormat('slide.pptx', null), 'pptx');
    assert.strictEqual(detectFormat('catatan.odt', null), 'odt');
    assert.strictEqual(detectFormat('catatan.odp', null), 'odp');
    assert.strictEqual(detectFormat('catatan.rtf', null), 'rtf');
    assert.strictEqual(detectFormat('catatan.txt', null), 'txt');
    assert.strictEqual(detectFormat('catatan.md', null), 'md');
  });

  await test('detectFormat falls back to mime type and rejects unknown files', () => {
    assert.strictEqual(detectFormat('file', 'application/pdf'), 'pdf');
    assert.strictEqual(
      detectFormat('file', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      'docx'
    );
    assert.strictEqual(detectFormat('arsip.zip', 'application/zip'), null);
    assert.strictEqual(detectFormat('tanpa-ekstensi', 'application/octet-stream'), null);
    assert.strictEqual(detectFormat(null, null), null);
  });

  await test('sniffFormat recognizes PDF magic bytes only', () => {
    assert.strictEqual(sniffFormat(Buffer.from('%PDF-1.7\nrest')), 'pdf');
    assert.strictEqual(sniffFormat(Buffer.from('just some text')), null);
    assert.strictEqual(sniffFormat(Buffer.alloc(0)), null);
  });

  await test('normalizeText collapses whitespace and caps length', () => {
    assert.strictEqual(normalizeText('a\r\n\r\n\r\nb   c'), 'a\n\nb c');
    const capped = normalizeText('x'.repeat(MAX_TEXT_CHARS + 500));
    assert.strictEqual(capped.length, MAX_TEXT_CHARS);
    assert.strictEqual(normalizeText(''), '');
    assert.strictEqual(normalizeText(null), '');
  });

  await test('stripRtf decodes escapes and drops the font table', () => {
    const rtf = "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}} Isi \\'e9 \\u8212\\'97 materi\\par Baris kedua}";
    const text = stripRtf(rtf);
    assert.ok(text.includes('Isi é — materi'), `decoded text missing: ${text}`);
    assert.ok(text.includes('Baris kedua'));
    assert.ok(!text.includes('Arial'), 'font table content must be skipped');
  });

  console.log('\nextract.js: extraction per format (fixtures)');
  const expectations = [
    ['kisi.pdf', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.doc', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.docx', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.odt', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.rtf', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.txt', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.md', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.xls', ['Fotosintesis', 'Hukum Newton', 'Peredaran Darah']],
    ['kisi.xlsx', ['Fotosintesis', 'Hukum Newton', 'Peredaran Darah']],
    ['kisi.ods', ['Fotosintesis', 'Hukum Newton', 'Peredaran Darah']],
    ['kisi.csv', ['Fotosintesis', 'Hukum Newton', 'Peredaran Darah']],
    ['kisi.tsv', ['Fotosintesis', 'Hukum Newton']],
    ['kisi.ppt', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.pptx', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
    ['kisi.odp', ['KISI-KISI', 'Fotosintesis', 'Hukum Newton']],
  ];
  for (const [file, markers] of expectations) {
    await test(`extracts readable text from ${file}`, async () => {
      const buffer = fs.readFileSync(path.join(FIXTURES_DIR, file));
      const format = detectFormat(file, null);
      assert.ok(format, `format must be detected for ${file}`);
      const text = await extractText(buffer, format);
      assert.ok(text.length >= 80, `${file}: extracted text too short (${text.length})`);
      for (const marker of markers) {
        assert.ok(text.includes(marker), `${file}: missing marker "${marker}" in: ${text.slice(0, 120)}`);
      }
    });
  }

  await test('extractText rejects unsupported formats and empty buffers', async () => {
    await assert.rejects(() => extractText(Buffer.from('hello'), 'zip'));
    await assert.rejects(() => extractText(Buffer.alloc(0), 'txt'));
  });

  await test('extractText refuses zip-bomb PPTX/ODF entries before decompressing', async () => {
    const AdmZip = require('adm-zip');
    // One slide whose XML declares more than the per-entry cap but
    // compresses to almost nothing: the classic zip-bomb shape.
    const bombXml =
      '<p:sld><a:p><a:t>' + 'a'.repeat(MAX_ZIP_ENTRY_BYTES + 1024) + '</a:t></a:p></p:sld>';
    const pptx = new AdmZip();
    pptx.addFile('ppt/slides/slide1.xml', Buffer.from(bombXml, 'utf8'));
    const pptxBuffer = pptx.toBuffer();
    assert.ok(pptxBuffer.length < 1024 * 1024, 'bomb fixture must stay small on the wire');
    await assert.rejects(
      () => extractText(pptxBuffer, 'pptx'),
      (err) => err && err.code === 'EXTRACT_ENTRY_TOO_LARGE'
    );

    const odf = new AdmZip();
    odf.addFile('content.xml', Buffer.from(bombXml, 'utf8'));
    await assert.rejects(
      () => extractText(odf.toBuffer(), 'odt'),
      (err) => err && err.code === 'EXTRACT_ENTRY_TOO_LARGE'
    );
  });

  await test('extractText never parses more than 3 files at once and queues the rest', async () => {
    const buffer = fs.readFileSync(path.join(FIXTURES_DIR, 'kisi.pdf'));
    const total = 12;
    // Launching is synchronous up to the first await inside extractText, so
    // right after this loop the semaphore state is fully deterministic.
    const jobs = [];
    for (let i = 0; i < total; i++) {
      jobs.push(extractText(buffer, 'pdf'));
    }
    const during = getExtractStats();
    assert.strictEqual(during.active, MAX_CONCURRENT_EXTRACTS, 'active parses must be capped');
    assert.strictEqual(
      during.waiting,
      total - MAX_CONCURRENT_EXTRACTS,
      'the remaining parses must wait in the queue'
    );
    const texts = await Promise.all(jobs);
    for (const text of texts) {
      assert.ok(text.includes('Fotosintesis'), 'every queued parse must still succeed');
    }
    const after = getExtractStats();
    assert.deepStrictEqual(after, { active: 0, waiting: 0, waitingPriority: 0 }, 'queue must drain completely');
  });

  await test('extractText refuses new work once the queue is full', async () => {
    const pdfBuffer = fs.readFileSync(path.join(FIXTURES_DIR, 'kisi.pdf'));
    const txtBuffer = Buffer.from('Antrian penuh uji materi fotosintesis untuk antrean ekstrak.');
    const jobs = [];
    for (let i = 0; i < MAX_CONCURRENT_EXTRACTS; i++) {
      jobs.push(extractText(pdfBuffer, 'pdf'));
    }
    for (let i = 0; i < MAX_QUEUE_WAITERS; i++) {
      jobs.push(extractText(txtBuffer, 'txt'));
    }
    const during = getExtractStats();
    assert.strictEqual(during.waiting, MAX_QUEUE_WAITERS, 'queue must be exactly full');
    await assert.rejects(
      () => extractText(txtBuffer, 'txt'),
      (err) => err && err.code === 'EXTRACT_QUEUE_FULL',
      'an upload past the queue cap must be refused with EXTRACT_QUEUE_FULL'
    );
    const texts = await Promise.all(jobs);
    assert.strictEqual(texts.length, MAX_CONCURRENT_EXTRACTS + MAX_QUEUE_WAITERS);
    const after = getExtractStats();
    assert.deepStrictEqual(after, { active: 0, waiting: 0, waitingPriority: 0 }, 'queue must drain completely');
  });

  await test('priority uploads are extracted before regular waiters', async () => {
    const pdfBuffer = fs.readFileSync(path.join(FIXTURES_DIR, 'kisi.pdf'));
    const txtBuffer = Buffer.from('Materi uji urutan prioritas antrean ekstrak file kisi-kisi.');
    const holders = [];
    for (let i = 0; i < MAX_CONCURRENT_EXTRACTS; i++) {
      holders.push(extractText(pdfBuffer, 'pdf'));
    }
    const finishOrder = [];
    const regular1 = extractText(txtBuffer, 'txt').then(() => finishOrder.push('regular1'));
    const priorityJob = extractText(txtBuffer, 'txt', { priority: true }).then(() => finishOrder.push('priority'));
    const regular2 = extractText(txtBuffer, 'txt').then(() => finishOrder.push('regular2'));
    const during = getExtractStats();
    assert.strictEqual(during.waiting, 3, 'all three uploads must be waiting');
    assert.strictEqual(during.waitingPriority, 1, 'exactly one waiter is priority');
    await Promise.all([...holders, regular1, priorityJob, regular2]);
    assert.strictEqual(finishOrder[0], 'priority', 'the priority upload must be served first');
    assert.deepStrictEqual(finishOrder.slice(1).sort(), ['regular1', 'regular2']);
  });
}

async function runBotFlowTests() {
  console.log('\nbot.js: document message flow');
  const store = require('../store');
  const botModule = require('../bot');

  // Local stand-in for the Telegram file CDN.
  const servedFiles = new Map();
  const server = http.createServer((req, res) => {
    const key = decodeURIComponent(req.url.slice(1));
    const data = servedFiles.get(key);
    if (!data) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', data.length);
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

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
        const msg = { message_id: 2000 + sentMessages.length, chatId, text, opts };
        sentMessages.push(msg);
        return msg;
      },
      sendChatAction: async () => true,
      answerCallbackQuery: async () => true,
      editMessageReplyMarkup: async () => true,
      getFileLink: async (fileId) => `http://127.0.0.1:${port}/${fileId}`,
    };
    botModule.register(mockBot);

    async function dispatchMessage(msg) {
      for (const item of textHandlers) {
        const match = msg.text ? msg.text.match(item.regex) : null;
        if (match) await item.cb(msg, match);
      }
      if (eventHandlers['message']) await eventHandlers['message'](msg);
    }

    async function dispatchCallback(query) {
      if (eventHandlers['callback_query']) await eventHandlers['callback_query'](query);
    }

    return { dispatchMessage, dispatchCallback, sentMessages };
  }

  const kisiTxt = fs.readFileSync(path.join(FIXTURES_DIR, 'kisi.txt'));
  const kisiPdf = fs.readFileSync(path.join(FIXTURES_DIR, 'kisi.pdf'));

  function docMsg(userId, chatId, fileId, fileName, mimeType, content) {
    servedFiles.set(fileId, content);
    return {
      chat: { id: chatId, type: 'private' },
      from: { id: userId },
      document: {
        file_id: fileId,
        file_name: fileName,
        mime_type: mimeType,
        file_size: content.length,
      },
    };
  }

  try {
    await test('TXT upload: text extracted, material stored, upload quota used, choice keyboard offered', async () => {
      const userId = 910001;
      const chatId = 920001;
      store.setUserLanguage(userId, 'id');
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage(docMsg(userId, chatId, 'f_txt', 'kisi.txt', 'text/plain', kisiTxt));

      const confirm = sentMessages.find((m) => m.text.includes('berhasil gw baca'));
      assert.ok(confirm, `expected received_file message, got: ${JSON.stringify(sentMessages.map((m) => m.text))}`);
      assert.ok(confirm.text.includes('kisi.txt'));
      assert.ok(confirm.opts.reply_markup, 'choice keyboard must be attached');

      const s = botModule.getState(chatId);
      assert.ok(s.material.includes('Fotosintesis'), 'session material must hold the extracted text');
      assert.ok(s.fileText.includes('Hukum Newton'), 'raw file text must be kept in session');
      assert.strictEqual(store.getUserQuota(userId).file.used, 1, 'upload quota must be charged once');
    });

    await test('PDF upload: works end to end through the same flow', async () => {
      const userId = 910002;
      const chatId = 920002;
      store.setUserLanguage(userId, 'id');
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage(docMsg(userId, chatId, 'f_pdf', 'kisi-kisi.pdf', 'application/pdf', kisiPdf));

      const confirm = sentMessages.find((m) => m.text.includes('berhasil gw baca'));
      assert.ok(confirm, `expected received_file message, got: ${JSON.stringify(sentMessages.map((m) => m.text))}`);
      const s = botModule.getState(chatId);
      assert.ok(s.material.includes('Fotosintesis'));
      assert.strictEqual(store.getUserQuota(userId).file.used, 1);
    });

    await test('Unsupported file: polite refusal and no quota charged', async () => {
      const userId = 910003;
      const chatId = 920003;
      store.setUserLanguage(userId, 'id');
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage(
        docMsg(userId, chatId, 'f_zip', 'arsip.zip', 'application/zip', Buffer.from('PK\x03\x04 random zip bytes'))
      );
      const refusal = sentMessages.find((m) => m.text.includes('belum bisa gw baca'));
      assert.ok(refusal, `expected file_unsupported message, got: ${JSON.stringify(sentMessages.map((m) => m.text))}`);
      assert.strictEqual(store.getUserQuota(userId).file.used, 0);
    });

    await test('File without readable text: scanned-file guidance and quota released', async () => {
      const userId = 910004;
      const chatId = 920004;
      store.setUserLanguage(userId, 'id');
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage(docMsg(userId, chatId, 'f_tiny', 'catatan.txt', 'text/plain', Buffer.from('halo')));
      const guidance = sentMessages.find((m) => m.text.includes('nggak ada teks'));
      assert.ok(guidance, `expected file_no_text message, got: ${JSON.stringify(sentMessages.map((m) => m.text))}`);
      assert.strictEqual(store.getUserQuota(userId).file.used, 0, 'quota must be released when no text is found');
    });

    await test('Long file: distillation falls back to a 1500-char material when AI is unavailable', async () => {
      const userId = 910005;
      const chatId = 920005;
      store.setUserLanguage(userId, 'id');
      const longText = Buffer.from((kisiTxt.toString('utf8') + '\n').repeat(12));
      const { dispatchMessage, sentMessages } = createMockBot();
      await dispatchMessage(docMsg(userId, chatId, 'f_long', 'kisi-panjang.txt', 'text/plain', longText));
      const confirm = sentMessages.find((m) => m.text.includes('berhasil gw baca'));
      assert.ok(confirm, `expected received_file message, got: ${JSON.stringify(sentMessages.map((m) => m.text))}`);
      const s = botModule.getState(chatId);
      assert.strictEqual(s.material.length, 1500, 'material must be capped at 1500 chars');
      assert.ok(s.material.startsWith('KISI-KISI'));
      assert.ok(s.fileText.length > 3000, 'full extracted text must be kept in session');
    });

    await test('After upload, CHOICE_QUIZ uses the file material (quiz generation starts)', async () => {
      const userId = 910006;
      const chatId = 920006;
      store.setUserLanguage(userId, 'id');
      const { dispatchMessage, dispatchCallback, sentMessages } = createMockBot();
      await dispatchMessage(docMsg(userId, chatId, 'f_quiz', 'kisi.txt', 'text/plain', kisiTxt));
      await dispatchCallback({
        id: 'q1',
        from: { id: userId },
        data: 'CHOICE_QUIZ',
        message: { chat: { id: chatId, type: 'private' }, message_id: 42 },
      });
      // Let the (failing, offline) quiz generation settle.
      await new Promise((r) => setTimeout(r, 500));
      const generating = sentMessages.find((m) => m.text.includes('lagi gw bikinin soal'));
      assert.ok(generating, `expected generating_quiz message, got: ${JSON.stringify(sentMessages.map((m) => m.text))}`);
      const missing = sentMessages.find((m) => m.text.includes('belum ada'));
      assert.ok(!missing, 'material_missing must not appear when a file was uploaded');
    });
  } finally {
    server.close();
  }
}

(async () => {
  console.log('=== Running Document Upload / Extraction Tests ===\n');
  await runExtractionTests();
  await runBotFlowTests();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} tests passed ===`);
  // Give pending async bot work a moment to settle before exiting.
  setTimeout(() => process.exit(failed.length > 0 ? 1 : 0), 300);
})();
