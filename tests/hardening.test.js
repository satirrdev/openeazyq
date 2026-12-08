const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const zlib = require('node:zlib');

process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.ALLOW_PRIVATE_AI_HOSTS = 'true';
delete process.env.AI_API_KEY;
delete process.env.OPENAI_API_KEY;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function unzipLocalEntries(buffer) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buffer.toString('utf8', nameStart, nameStart + nameLength);
    const dataStart = nameStart + nameLength + extraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, zlib.inflateRawSync(compressed).toString('utf8'));
    offset = dataStart + compressedSize;
  }
  return entries;
}

test('llm can be imported when no AI credential is configured', () => {
  const modulePath = require.resolve('../llm');
  delete require.cache[modulePath];
  assert.doesNotThrow(() => require('../llm'));
});

test('dynamic LLM route uses the configured provider model without a static-model override', async () => {
  const OpenAI = require('openai');
  const providers = require('../providers');
  const llm = require('../llm');
  const originalGetActiveProviders = providers.getActiveProviders;
  let requestModel;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requestModel = JSON.parse(body).model;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'routed' } }] }));
    });
  });
  const port = await listen(server);
  providers.getActiveProviders = () => [{
    id: 'test-custom', name: 'Configured custom model', type: 'openai',
    baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key', model: 'configured-model-v9',
    supportsVision: true,
  }];
  try {
    const response = await llm.ask('prompt', 'system');
    assert.equal(response, 'routed');
    assert.equal(requestModel, 'configured-model-v9');
  } finally {
    providers.getActiveProviders = originalGetActiveProviders;
    await close(server);
  }
  assert.ok(OpenAI, 'OpenAI dependency is available for the runtime route');
});

test('safeFetch pins the validated DNS result and rejects private DNS answers in production', async () => {
  const { safeFetch } = require('../safe_http');
  const server = http.createServer((req, res) => res.end('reached'));
  const port = await listen(server);
  const oldEnv = process.env.NODE_ENV;
  const oldBypass = process.env.ALLOW_PRIVATE_AI_HOSTS;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_PRIVATE_AI_HOSTS;
    await assert.rejects(
      safeFetch(`http://rebind-test.invalid:${port}/`, {}, {
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
      /private|SSRF/i,
    );
    assert.equal(server.listening, true);
  } finally {
    process.env.NODE_ENV = oldEnv;
    if (oldBypass === undefined) delete process.env.ALLOW_PRIVATE_AI_HOSTS;
    else process.env.ALLOW_PRIVATE_AI_HOSTS = oldBypass;
    await close(server);
  }
});

test('safeFetch refuses redirects rather than following a second, unvalidated URL', async () => {
  const { safeFetch } = require('../safe_http');
  const destination = http.createServer((req, res) => res.end('should not be reached'));
  const destinationPort = await listen(destination);
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${destinationPort}/private` });
    res.end();
  });
  const redirectPort = await listen(redirector);
  try {
    await assert.rejects(safeFetch(`http://127.0.0.1:${redirectPort}/`), /redirect/i);
  } finally {
    await close(redirector);
    await close(destination);
  }
});

test('safeFetch enforces bounded response bodies and request deadlines', async () => {
  const { safeFetch } = require('../safe_http');
  const server = http.createServer((req, res) => {
    if (req.url === '/large') return res.end('x'.repeat(4096));
    setTimeout(() => res.end('late'), 250);
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      safeFetch(`http://127.0.0.1:${port}/large`, { maxResponseBytes: 128 }),
      /response.*(large|limit)|too large/i,
    );
    await assert.rejects(
      safeFetch(`http://127.0.0.1:${port}/slow`, { timeoutMs: 30 }),
      /timed out|timeout|abort/i,
    );
  } finally {
    await close(server);
  }
});

test('provider probe treats a 2xx error payload as unhealthy and quarantines it', async () => {
  const providers = require('../providers');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'provider is not ready' } }));
  });
  const port = await listen(server);
  let provider;
  try {
    provider = providers.addProvider({
      name: 'Bad 2xx probe', type: 'openai', baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key', model: 'test-model',
    });
    const result = await providers.probeProvider(provider.id);
    assert.equal(result.success, false);
    assert.equal(providers.getProvider(provider.id).status, 'quarantined');
  } finally {
    if (provider) providers.deleteProvider(provider.id);
    await close(server);
  }
});

test('image quota reservations are atomic against concurrent attempts', () => {
  const store = require('../store');
  const userId = `quota-race-${process.pid}`;
  store.setUserLimits(userId, { image: 1 });
  let reservation;
  try {
    reservation = store.tryReserveQuota(userId, 'image');
    const denied = store.tryReserveQuota(userId, 'image');
    assert.equal(typeof reservation, 'string');
    assert.equal(denied, null);
    assert.equal(store.releaseQuotaReservation(reservation), true);
    assert.equal(store.releaseQuotaReservation(reservation), false);
  } finally {
    if (reservation) store.releaseQuotaReservation(reservation);
    store.setUserLimits(userId, null);
  }
});

test('bot does not start quiz generation when an atomic quota reservation is denied', async () => {
  const store = require('../store');
  const quiz = require('../quiz');
  const originalCanTakeQuiz = store.canTakeQuiz;
  const originalTryReserveQuota = store.tryReserveQuota;
  const originalGenerateQuiz = quiz.generateQuiz;
  const textHandlers = [];
  let generateCalls = 0;
  store.canTakeQuiz = () => true;
  store.tryReserveQuota = () => false;
  quiz.generateQuiz = async () => {
    generateCalls += 1;
    return {
      question: 'Q?', options: { A: 'a', B: 'b', C: 'c', D: 'd' },
      correct_answer: 'A', explanation: 'Because',
    };
  };
  delete require.cache[require.resolve('../bot')];
  const botModule = require('../bot');
  const mockBot = {
    onText(regex, callback) { textHandlers.push([regex, callback]); },
    on() {},
    setMyCommands: async () => true,
    sendMessage: async () => ({ message_id: 1 }),
    sendChatAction: async () => true,
  };
  try {
    botModule.register(mockBot);
    const quizHandler = textHandlers.find(([regex]) => regex.test('/quiz'))?.[1];
    assert.equal(typeof quizHandler, 'function');
    await quizHandler({ chat: { id: 9911, type: 'private' }, from: { id: 9911 } }, ['/quiz topic', 'topic']);
    assert.equal(generateCalls, 0);
  } finally {
    store.canTakeQuiz = originalCanTakeQuiz;
    store.tryReserveQuota = originalTryReserveQuota;
    quiz.generateQuiz = originalGenerateQuiz;
    delete require.cache[require.resolve('../bot')];
  }
});

test('store data directory and JSON files are owner-only', () => {
  const store = require('../store');
  store.getUser(`permission-check-${process.pid}`);
  const dataDir = path.join(__dirname, '..', 'data');
  const usersPath = path.join(dataDir, 'users.json');
  assert.equal(fs.statSync(dataDir).mode & 0o077, 0);
  assert.equal(fs.statSync(usersPath).mode & 0o077, 0);
});

test('group material choice callbacks are restricted to the material owner', async () => {
  const llm = require('../llm');
  const quiz = require('../quiz');
  const originalAsk = llm.ask;
  const originalGenerateQuiz = quiz.generateQuiz;
  llm.ask = async () => { throw new Error('unexpected model call for non-owner'); };
  quiz.generateQuiz = async () => { throw new Error('unexpected quiz call for non-owner'); };
  delete require.cache[require.resolve('../bot')];
  const botModule = require('../bot');
  const handlers = {};
  const answered = [];
  const mockBot = {
    onText() {},
    on(event, cb) { handlers[event] = cb; },
    setMyCommands: async () => true,
    sendMessage: async () => ({ message_id: 1 }),
    answerCallbackQuery: async (id, options) => answered.push({ id, options }),
    editMessageReplyMarkup: async () => true,
    sendChatAction: async () => true,
  };
  botModule.register(mockBot);
  const chatId = -10012345;
  botModule.setState(chatId, { state: 'IDLE', material: 'owner material', materialOwnerId: 111 });
  await handlers.callback_query({
    id: 'non-owner-choice', data: 'CHOICE_EXPLAIN', from: { id: 222 },
    message: { chat: { id: chatId, type: 'supergroup' }, message_id: 1 },
  });
  assert.ok(answered.some((item) => item.id === 'non-owner-choice' && item.options?.show_alert));
  assert.equal(botModule.getState(chatId).state, 'IDLE');
  llm.ask = originalAsk;
  quiz.generateQuiz = originalGenerateQuiz;
});

test('backup encrypts provider API keys and panel authentication material at rest', () => {
  const { createBackupArchive } = require('../backup');
  const { decryptBuffer, getEncryptionKeyFromEnv } = require('../secure_storage');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gampangbot-backup-test-'));
  const usersPath = path.join(dir, 'users.json');
  const providersPath = path.join(dir, 'providers.json');
  const panelConfigPath = path.join(dir, 'panel_config.json');
  fs.writeFileSync(usersPath, JSON.stringify({ 'user-1': { quizCount: 1 } }));
  fs.writeFileSync(providersPath, JSON.stringify([{ id: 'p1', apiKey: 'CANARY_PROVIDER_SECRET', model: 'm' }]));
  fs.writeFileSync(panelConfigPath, JSON.stringify({ passwordHash: 'CANARY_PASSWORD_HASH', salt: 'CANARY_PASSWORD_SALT' }));
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = '42'.repeat(32);
  try {
    const archive = createBackupArchive({ dataDir: dir, usersPath, providersPath, panelConfigPath });
    assert.match(archive.filename, /\.zip\.enc$/);
    assert.equal(archive.buffer.subarray(0, 4).toString('ascii'), 'OEBK');
    assert.equal(archive.buffer.includes(Buffer.from('CANARY_PROVIDER_SECRET')), false);
    assert.equal(archive.buffer.includes(Buffer.from('CANARY_PASSWORD_HASH')), false);
    assert.equal(archive.buffer.includes(Buffer.from('CANARY_PASSWORD_SALT')), false);
    const zip = decryptBuffer(archive.buffer, getEncryptionKeyFromEnv());
    const entries = unzipLocalEntries(zip);
    const contents = [...entries.values()].join('\n');
    assert.equal(contents.includes('CANARY_PROVIDER_SECRET'), true);
    assert.equal(contents.includes('CANARY_PASSWORD_HASH'), true);
    assert.equal(contents.includes('CANARY_PASSWORD_SALT'), true);
    assert.ok(entries.has('providers.json'));
  } finally {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt users state fails closed instead of silently resetting to an empty store', () => {
  const dataDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const usersPath = path.join(dataDir, 'users.json');
  const existed = fs.existsSync(usersPath);
  const previous = existed ? fs.readFileSync(usersPath, 'utf8') : null;
  fs.writeFileSync(usersPath, '{invalid-json', { mode: 0o600 });
  const modulePath = require.resolve('../store');
  delete require.cache[modulePath];
  try {
    assert.throws(() => require('../store'), /corrupt|invalid|parse/i);
  } finally {
    delete require.cache[modulePath];
    if (existed) fs.writeFileSync(usersPath, previous, { mode: 0o600 });
    else fs.rmSync(usersPath, { force: true });
  }
});

test('panel auth preserves existing password material and writes it owner-only', () => {
  const dataDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(dataDir, 'panel_config.json');
  const existed = fs.existsSync(configPath);
  const previous = existed ? fs.readFileSync(configPath, 'utf8') : null;
  const salt = 'fixed-test-salt';
  const hash = crypto.scryptSync('preserved-password', salt, 64).toString('hex');
  const config = { salt, passwordHash: hash, hash, limits: { quiz: 7 } };
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  fs.chmodSync(configPath, 0o644);
  const modulePath = require.resolve('../panel_auth');
  delete require.cache[modulePath];
  try {
    const auth = require('../panel_auth');
    assert.equal(auth.verifyPassword('preserved-password'), true);
    assert.equal(auth.verifyPassword('123456'), false);
    assert.deepEqual(auth.getConfig(), config);
    assert.equal(fs.statSync(configPath).mode & 0o077, 0);
  } finally {
    delete require.cache[modulePath];
    if (existed) fs.writeFileSync(configPath, previous, { mode: 0o600 });
    else fs.rmSync(configPath, { force: true });
  }
});

test('corrupt panel auth state fails closed instead of restoring the bootstrap password', () => {
  const dataDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(dataDir, 'panel_config.json');
  const existed = fs.existsSync(configPath);
  const previous = existed ? fs.readFileSync(configPath, 'utf8') : null;
  fs.writeFileSync(configPath, '{invalid-json', { mode: 0o600 });
  const modulePath = require.resolve('../panel_auth');
  delete require.cache[modulePath];
  try {
    assert.throws(() => require('../panel_auth'), /corrupt|invalid|parse/i);
  } finally {
    delete require.cache[modulePath];
    if (existed) fs.writeFileSync(configPath, previous, { mode: 0o600 });
    else fs.rmSync(configPath, { force: true });
  }
});

test('health status is unavailable until the bot and an AI provider are ready', () => {
  const { healthStatus } = require('../health');
  assert.equal(healthStatus({ botReady: false, activeProviderCount: 1 }).httpStatus, 503);
  assert.equal(healthStatus({ botReady: true, activeProviderCount: 0 }).httpStatus, 503);
  assert.equal(healthStatus({ botReady: true, activeProviderCount: 1 }).httpStatus, 200);
});

test('single-instance lock rejects a second live owner and releases for a later process', () => {
  const { acquireInstanceLock } = require('../single_instance_lock');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gampangbot-lock-test-'));
  try {
    const release = acquireInstanceLock({ dataDir });
    assert.throws(() => acquireInstanceLock({ dataDir }), /already running|lock/i);
    release();
    const releaseAgain = acquireInstanceLock({ dataDir });
    releaseAgain();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Regression (9 Dec 2026): a hard kill left data/.instance.lock behind
// and every restart crashed with "Another bot instance already holds
// ... (PID 28)", taking the bot down until the file was deleted by
// hand. A lock whose owner is gone must heal itself on the next start.
test('single-instance lock recovers from a stale lock left by a dead process', () => {
  const { acquireInstanceLock } = require('../single_instance_lock');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gampangbot-lock-test-'));
  const lockPath = path.join(dataDir, '.instance.lock');
  try {
    // Dead PID: a child that has already exited.
    const dead = spawnSync(process.execPath, ['-e', '']);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }));
    const releaseDead = acquireInstanceLock({ dataDir });
    releaseDead();

    // PID reuse by us: the lock names our PID but we do not hold it.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const releaseReused = acquireInstanceLock({ dataDir });
    releaseReused();

    // Corrupt lock contents.
    fs.writeFileSync(lockPath, 'not json');
    const releaseCorrupt = acquireInstanceLock({ dataDir });
    releaseCorrupt();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('single-instance lock still refuses a live bot owner in another process', async () => {
  const { acquireInstanceLock } = require('../single_instance_lock');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gampangbot-lock-test-'));
  const lockPath = path.join(dataDir, '.instance.lock');
  // A live node process whose cmdline names index.js, like the real bot.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'index.js'], { stdio: 'ignore' });
  try {
    // Wait until the child has exec'd so /proc/<pid>/cmdline is its own.
    if (fs.existsSync('/proc/self/cmdline')) {
      for (let i = 0; i < 100; i++) {
        try {
          if (fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').includes('index.js')) break;
        } catch (_) {}
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    fs.writeFileSync(lockPath, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));
    assert.throws(() => acquireInstanceLock({ dataDir }), /already holds/i);
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


let quotaDeliveryTestSequence = 0;

async function runQuotaDeliveryScenario({ kind, cached = false, commitFails = false, sendFails = false }) {
  const store = require('../store');
  const llm = require('../llm');
  const quiz = require('../quiz');
  const { responseCache } = require('../cache');
  const originals = {
    canTakeQuiz: store.canTakeQuiz,
    canExplain: store.canExplain,
    tryReserveQuota: store.tryReserveQuota,
    commitQuotaReservation: store.commitQuotaReservation,
    releaseQuotaReservation: store.releaseQuotaReservation,
    getUserLanguage: store.getUserLanguage,
    ask: llm.ask,
    generateQuiz: quiz.generateQuiz,
  };
  const events = [];
  const sequence = ++quotaDeliveryTestSequence;
  const chatId = 77000 + sequence;
  const userId = chatId;
  const material = `quota-delivery-material-${sequence}`;
  const answer = kind === 'quiz'
    ? `QUOTA_DELIVERY_QUIZ_ANSWER_${sequence}`
    : `QUOTA_DELIVERY_EXPLAIN_ANSWER_${sequence}`;
  const cacheKey = responseCache.makeKey('explain', 'en', material);
  const originalConsoleError = console.error;

  store.canTakeQuiz = () => true;
  store.canExplain = () => true;
  store.tryReserveQuota = (_userId, quotaType) => {
    events.push(`reserve:${quotaType}`);
    return `quota-reservation-${sequence}`;
  };
  store.commitQuotaReservation = () => {
    events.push('commit-attempt');
    if (commitFails) throw new Error('quota persistence failed');
    events.push('commit-success');
    return true;
  };
  store.releaseQuotaReservation = () => {
    events.push('release');
    return true;
  };
  store.getUserLanguage = () => 'en';
  llm.ask = async () => answer;
  quiz.generateQuiz = async () => ({
    question: answer,
    options: { A: 'Option A', B: 'Option B', C: 'Option C', D: 'Option D' },
    correct_answer: 'A',
    explanation: 'Test explanation',
  });
  responseCache.del(cacheKey);
  if (cached) responseCache.set(cacheKey, answer);
  console.error = () => {};

  const botPath = require.resolve('../bot');
  delete require.cache[botPath];
  try {
    const botModule = require('../bot');
    const textHandlers = [];
    const eventHandlers = {};
    const mockBot = {
      onText(regex, callback) { textHandlers.push([regex, callback]); },
      on(event, callback) { eventHandlers[event] = callback; },
      setMyCommands: async () => true,
      sendMessage: async (_targetChatId, text) => {
        const isAnswer = typeof text === 'string' && text.includes(answer);
        if (isAnswer) {
          events.push('answer-attempt');
          if (sendFails) throw new Error('Telegram send failed after quota commit');
          events.push('answer-delivered');
        } else if (events.includes('commit-attempt')) {
          events.push('fallback');
        }
        return { message_id: events.length + 1 };
      },
      sendChatAction: async () => true,
      editMessageReplyMarkup: async () => true,
    };
    botModule.register(mockBot);

    const message = {
      chat: { id: chatId, type: 'private' },
      from: { id: userId },
      text: kind === 'follow-up' ? material : `/${kind === 'quiz' ? 'quiz' : 'explain'} ${material}`,
    };
    if (kind === 'follow-up') {
      botModule.setState(chatId, {
        state: 'IDLE',
        history: [{ role: 'user', content: 'Earlier question' }],
      });
      await eventHandlers.message(message);
      const deadline = Date.now() + 1000;
      while (!events.includes('answer-attempt') && !events.includes('fallback') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      const [regex, handler] = textHandlers.find(([candidate]) => candidate.test(message.text)) || [];
      assert.equal(typeof handler, 'function', `Expected registered ${kind} command handler`);
      await handler(message, message.text.match(regex));
    }
    return events;
  } finally {
    store.canTakeQuiz = originals.canTakeQuiz;
    store.canExplain = originals.canExplain;
    store.tryReserveQuota = originals.tryReserveQuota;
    store.commitQuotaReservation = originals.commitQuotaReservation;
    store.releaseQuotaReservation = originals.releaseQuotaReservation;
    store.getUserLanguage = originals.getUserLanguage;
    llm.ask = originals.ask;
    quiz.generateQuiz = originals.generateQuiz;
    responseCache.del(cacheKey);
    console.error = originalConsoleError;
    delete require.cache[botPath];
  }
}

const quotaDeliveryPaths = [
  { kind: 'quiz', cached: false, label: 'quiz' },
  { kind: 'explain', cached: true, label: 'cached explain' },
  { kind: 'explain', cached: false, label: 'uncached explain' },
  { kind: 'follow-up', cached: false, label: 'follow-up' },
];

for (const scenario of quotaDeliveryPaths) {
  test(`quota regression: failed commit prevents answer delivery and releases ${scenario.label} reservation`, async () => {
    const events = await runQuotaDeliveryScenario({ ...scenario, commitFails: true });
    assert.equal(events.includes('answer-attempt'), false, 'An answer must not be sent before quota persistence succeeds');
    assert.equal(events.filter((event) => event === 'commit-attempt').length, 1);
    assert.equal(events.filter((event) => event === 'release').length, 1, 'Failed persistence must release the reservation');
  });
}

for (const scenario of quotaDeliveryPaths) {
  test(`quota regression: ${scenario.label} send failure does not release committed reservation`, async () => {
    const events = await runQuotaDeliveryScenario({ ...scenario, sendFails: true });
    const commitIndex = events.indexOf('commit-success');
    const answerIndex = events.indexOf('answer-attempt');
    assert.ok(commitIndex >= 0, 'Quota must be committed before attempting to send the answer');
    assert.ok(answerIndex > commitIndex, 'Answer delivery must follow a successful commit');
    assert.equal(events.includes('answer-delivered'), false, 'The test simulates a failed Telegram send');
    assert.equal(events.includes('release'), false, 'A committed quota reservation must never be released');
  });
}
