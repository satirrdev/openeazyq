const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const Module = require('module');
const path = require('path');
const OpenAI = require('openai');

const root = path.resolve(__dirname, '..');
const llmPath = path.join(root, 'llm.js');
const quizPath = path.join(root, 'quiz.js');
const botPath = path.join(root, 'bot.js');

function requireWithStubbedChildren(targetPath, stubs) {
  const originalLoad = Module._load;
  delete require.cache[targetPath];
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === targetPath && Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(targetPath);
  } finally {
    Module._load = originalLoad;
  }
}

function createStoreStub(overrides = {}) {
  return {
    canTakeQuiz: () => true,
    canExplain: () => true,
    canUploadImage: () => true,
    reserveQuota: () => true,
    releaseQuota: () => true,
    tryReserveQuota: () => 'image-reservation',
    commitQuotaReservation: () => true,
    releaseQuotaReservation: () => true,
    recordQuizUsage: () => true,
    recordExplainUsage: () => true,
    recordImageUsage: () => true,
    upgradeUser: () => true,
    getUserQuota: () => ({ isPremium: false, quiz: { remaining: 5 }, explain: { remaining: 15 }, image: { remaining: 5 } }),
    getAllUsers: () => [],
    getUserLanguage: () => 'id',
    setUserLanguage: () => 'id',
    DAILY_EXPLAIN_LIMIT: 15,
    DAILY_IMAGE_LIMIT: 5,
    ...overrides,
  };
}

function createBotHarness({ store = createStoreStub(), quiz = {} } = {}) {
  const handlers = {};
  const textHandlers = [];
  const sentMessages = [];
  const callbackAnswers = [];
  const editCalls = [];
  let nextMessageId = 1;
  const bot = {
    onText: (pattern, handler) => textHandlers.push({ pattern, handler }),
    on: (event, handler) => { handlers[event] = handler; },
    setMyCommands: () => Promise.resolve(true),
    sendMessage: async (chatId, text, options) => {
      const message = { message_id: nextMessageId++, chatId, text, options };
      sentMessages.push(message);
      return message;
    },
    sendChatAction: async () => true,
    answerCallbackQuery: async (id, options) => { callbackAnswers.push({ id, options }); return true; },
    editMessageReplyMarkup: async (markup, options) => { editCalls.push({ markup, options }); return true; },
    getFileLink: async (fileId) => `https://files.example.test/${fileId}`,
  };

  const fakeQuiz = {
    EXPLAIN_SYSTEM_PROMPT: 'explain',
    HINT_SYSTEM_PROMPT: 'hint',
    ERROR_MSG: 'AI unavailable',
    generateQuiz: async () => ({
      question: 'Q?', options: { A: 'a', B: 'b', C: 'c', D: 'd' },
      correct_answer: 'A', explanation: 'Because.',
    }),
    classifyComplexity: () => 'light',
    buildQuizKeyboard: () => ({ inline_keyboard: [] }),
    buildQuestionText: () => 'Question text',
    ...quiz,
  };
  const fakeI18n = {
    t: (_lang, key) => key,
    getQuizPrompt: () => 'quiz prompt',
    getExplainPrompt: () => 'explain prompt',
    getHintPrompt: () => 'hint prompt',
  };
  const fakeCache = {
    responseCache: { makeKey: () => 'key', get: () => null, set: () => true },
  };
  const fakeLlm = { ask: async () => 'ok', extractJson: JSON.parse, MODEL_DEEPSEEK: 'legacy', MODEL_MIMO: 'legacy-fallback' };
  const fakeMath = { latexToUnicode: (text) => text };
  const fakeBackup = { performBackup: async () => true };

  const app = requireWithStubbedChildren(botPath, {
    './llm': fakeLlm,
    './math': fakeMath,
    './store': store,
    './quiz': fakeQuiz,
    './i18n': fakeI18n,
    './cache': fakeCache,
    './backup': fakeBackup,
  });
  app.register(bot);
  return { app, bot, handlers, textHandlers, sentMessages, callbackAnswers, editCalls, store, quiz: fakeQuiz };
}

async function withLlmProviders(providers, run, env = {}, safeHttp = null) {
  const envNames = ['AI_API_KEY', 'AI_BASE_URL', 'AI_MODEL_NAME', 'AI_FALLBACK_MODEL_NAME'];
  const oldEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  for (const name of envNames) delete process.env[name];
  Object.assign(process.env, env);

  const completionPrototype = (new OpenAI({ apiKey: 'test-prototype-key' })).chat.completions.constructor.prototype;
  const originalCreate = completionPrototype.create;
  const originalLoad = Module._load;
  delete require.cache[llmPath];
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === llmPath && request === './providers') return providers;
    if (parent && parent.filename === llmPath && request === './safe_http' && safeHttp) return safeHttp;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const llm = require(llmPath);
    return await run({ llm, completionPrototype });
  } finally {
    Module._load = originalLoad;
    completionPrototype.create = originalCreate;
    delete require.cache[llmPath];
    for (const name of envNames) {
      if (oldEnv[name] === undefined) delete process.env[name];
      else process.env[name] = oldEnv[name];
    }
  }
}

// NOTE: each `ask` test patches the SDK prototype in its own callback so no request can reach the network.
test('ask uses the configured provider registry and records transient fallback health', async () => {
  const attempted = [];
  const failures = [];
  const successes = [];
  const providers = {
    getActiveProviders: () => [
      { id: 'primary', name: 'Primary', type: 'openai', baseURL: 'https://primary.example.test/v1', apiKey: 'key-one', model: 'model-one' },
      { id: 'backup', name: 'Backup', type: 'openai', baseURL: 'https://backup.example.test/v1', apiKey: 'key-two', model: 'model-two' },
    ],
    recordProviderFailure: (...args) => failures.push(args),
    recordProviderSuccess: (id) => successes.push(id),
  };

  await withLlmProviders(providers, async ({ llm, completionPrototype }) => {
    const originalCreate = completionPrototype.create;
    completionPrototype.create = async function (body) {
      attempted.push(body.model);
      if (body.model === 'model-one') {
        const error = new Error('socket hang up');
        error.code = 'ECONNRESET';
        throw error;
      }
      return { choices: [{ message: { content: 'answer from configured backup' } }] };
    };
    try {
      const answer = await llm.ask('prompt', 'system', { timeoutMs: 1000 });
      assert.equal(answer, 'answer from configured backup');
    } finally {
      completionPrototype.create = originalCreate;
    }
  });

  assert.deepEqual(attempted, ['model-one', 'model-two']);
  assert.equal(failures.length, 1);
  assert.equal(failures[0][0], 'primary');
  assert.equal(successes.at(-1), 'backup');
});

test('ask marks a successful-HTTP provider error payload as transient bad response', async () => {
  const failures = [];
  const providers = {
    getActiveProviders: () => [{
      id: 'bad-payload', type: 'openai',
      baseURL: 'https://provider.example.test/v1', apiKey: 'test-key', model: 'test-model',
    }],
    recordProviderFailure: (...args) => failures.push(args),
    recordProviderSuccess: () => {},
  };

  await withLlmProviders(providers, async ({ llm, completionPrototype }) => {
    const originalCreate = completionPrototype.create;
    completionPrototype.create = async () => ({ error: { message: 'provider returned an error payload' } });
    try {
      await assert.rejects(llm.ask('prompt', 'system'));
    } finally {
      completionPrototype.create = originalCreate;
    }
  });

  assert.equal(failures.length, 1);
  assert.equal(failures[0][0], 'bad-payload');
  assert.equal(failures[0][1].code, 'ERR_PROVIDER_BAD_RESPONSE');
});

test('ask marks invalid provider JSON as a transient bad response', async () => {
  const failures = [];
  const providers = {
    getActiveProviders: () => [{
      id: 'invalid-json', type: 'openai',
      baseURL: 'https://provider.example.test/v1', apiKey: 'test-key', model: 'test-model',
    }],
    recordProviderFailure: (...args) => failures.push(args),
    recordProviderSuccess: () => {},
  };

  await withLlmProviders(providers, async ({ llm, completionPrototype }) => {
    const originalCreate = completionPrototype.create;
    completionPrototype.create = async () => { throw new SyntaxError('invalid provider JSON'); };
    try {
      await assert.rejects(llm.ask('prompt', 'system'));
    } finally {
      completionPrototype.create = originalCreate;
    }
  });

  assert.equal(failures.length, 1);
  assert.equal(failures[0][0], 'invalid-json');
  assert.equal(failures[0][1].code, 'ERR_PROVIDER_BAD_RESPONSE');
});

test('ask does not bypass an empty or unavailable provider registry with environment fallbacks', async () => {
  let attempted = 0;
  const providers = {
    getActiveProviders: () => [],
    recordProviderFailure: () => assert.fail('no provider should be quarantined'),
    recordProviderSuccess: () => assert.fail('no provider should be marked healthy'),
  };

  await withLlmProviders(providers, async ({ llm, completionPrototype }) => {
    const originalCreate = completionPrototype.create;
    completionPrototype.create = async () => { attempted += 1; return { choices: [{ message: { content: 'unexpected' } }] }; };
    try {
      await assert.rejects(llm.ask('prompt', 'system'), new RegExp(llm.ERROR_MSG));
    } finally {
      completionPrototype.create = originalCreate;
    }
  }, { AI_API_KEY: 'legacy-env-key', AI_BASE_URL: 'https://legacy.example.test/v1' });

  assert.equal(attempted, 0);
});

test('registry entries missing a key do not inherit environment credentials', async () => {
  let failureRecorded = false;
  let attempted = 0;
  const providers = {
    getActiveProviders: () => [{ id: 'missing-key', type: 'openai', baseURL: 'https://provider.example.test/v1', apiKey: '', model: 'm' }],
    recordProviderFailure: () => { failureRecorded = true; },
    recordProviderSuccess: () => {},
  };
  await withLlmProviders(providers, async ({ llm, completionPrototype }) => {
    const originalCreate = completionPrototype.create;
    completionPrototype.create = async () => { attempted += 1; return { choices: [{ message: { content: 'unexpected' } }] }; };
    try {
      await assert.rejects(llm.ask('prompt', 'system'), new RegExp(llm.ERROR_MSG));
    } finally {
      completionPrototype.create = originalCreate;
    }
  }, { AI_API_KEY: 'legacy-env-key', AI_BASE_URL: 'https://legacy.example.test/v1' });
  assert.equal(failureRecorded, false, 'configuration errors should not quarantine the provider');
  assert.equal(attempted, 0, 'environment credentials must not fill a missing registry key');
});

test('ask sends Anthropic requests through the configured provider endpoint and key', async () => {
  let request;
  const providers = {
    getActiveProviders: () => [{
      id: 'anthropic', name: 'Claude', type: 'anthropic',
      baseURL: 'https://anthropic.example.test/v1', apiKey: 'anthropic-test-key', model: 'claude-test',
    }],
    recordProviderFailure: () => assert.fail('successful Anthropic request must not record a failure'),
    recordProviderSuccess: () => true,
  };
  const safeHttp = {
    safeFetch: async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'anthropic answer' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  await withLlmProviders(providers, async ({ llm }) => {
    assert.equal(await llm.ask('prompt', 'system'), 'anthropic answer');
  }, {}, safeHttp);
  assert.equal(request.url, 'https://anthropic.example.test/v1/messages');
  assert.equal(request.init.headers['x-api-key'], 'anthropic-test-key');
  assert.equal(JSON.parse(request.init.body).model, 'claude-test');
});

test('quiz generation leaves provider choice to the dynamic registry', async () => {
  let capturedOptions;
  const fakeLlm = {
    ask: async (_prompt, _systemPrompt, options) => {
      capturedOptions = options;
      return JSON.stringify({ stimulus: 'Sore ini, Dina membaca buku cerita di teras rumah. Ia menemukan sebuah teka-teki menarik di halaman terakhir.', question: 'Q?', options: { A: 'a', B: 'b', C: 'c', D: 'd' }, correct_answer: 'A', explanation: 'why' });
    },
    extractJson: JSON.parse,
    ERROR_MSG: 'AI unavailable',
    MODEL_DEEPSEEK: 'legacy',
    MODEL_MIMO: 'legacy-fallback',
  };
  const quiz = requireWithStubbedChildren(quizPath, { './llm': fakeLlm });
  await quiz.generateQuiz('study text');
  assert.equal(Object.hasOwn(capturedOptions, 'primaryModel'), false);
  assert.equal(Object.hasOwn(capturedOptions, 'fallbackModel'), false);
});

test('group quiz choice callback is rejected when clicked by a different user', async () => {
  let quizCalls = 0;
  const harness = createBotHarness({ quiz: { generateQuiz: async () => { quizCalls += 1; return { question: 'Q?', options: { A: 'a', B: 'b', C: 'c', D: 'd' }, correct_answer: 'A', explanation: 'why' }; } } });
  const group = { id: -10001, type: 'supergroup' };
  await harness.handlers.message({
    chat: group,
    from: { id: 101 },
    text: 'A'.repeat(450),
    reply_to_message: { from: { is_bot: true } },
  });

  await harness.handlers.callback_query({
    id: 'other-user-choice',
    from: { id: 202 },
    message: { chat: group, message_id: 3 },
    data: 'CHOICE_QUIZ',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quizCalls, 0);
  assert.ok(harness.callbackAnswers.some(({ options }) => /user lain|another user/i.test(options?.text || '')));
});

test('quiz generation is skipped when atomic quota reservation is denied', async () => {
  let quizCalls = 0;
  const store = createStoreStub({ tryReserveQuota: () => null });
  const harness = createBotHarness({
    store,
    quiz: { generateQuiz: async () => { quizCalls += 1; throw new Error('must not be called'); } },
  });
  const command = harness.textHandlers.find(({ pattern }) => pattern.test('/quiz'));
  assert.ok(command, 'quiz command handler should be registered');
  await command.handler(
    { chat: { id: 401, type: 'private' }, from: { id: 401 } },
    ['/quiz study topic', 'study topic'],
  );
  assert.equal(quizCalls, 0);
  assert.ok(harness.sentMessages.some(({ text }) => text === 'quota_quiz_exhausted'));
});

test('authenticated dashboard broadcast reaches the bot broadcast export', async () => {
  const harness = createBotHarness();
  const originalGetAllUsers = harness.store.getAllUsers;
  const originalBotInstance = harness.app.getBotInstance();
  const sendCalls = [];
  const broadcastBot = {
    sendMessage: async (chatId, text) => {
      sendCalls.push({ chatId, text });
      return { message_id: sendCalls.length };
    },
  };
  harness.store.getAllUsers = () => [{ userId: '501' }];
  harness.app.setBotInstance(broadcastBot);

  const auth = require(path.join(root, 'panel_auth.js'));
  const { createPanelServer } = require(path.join(root, 'panel.js'));
  const token = auth.createSession();
  const server = createPanelServer();
  try {
    assert.equal(typeof harness.app.broadcastMessage, 'function');
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/messages/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: 'Audit clone broadcast test' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      total: 1, sent: 1, failed: 0, failures: [],
    });
    assert.deepEqual(sendCalls, [{ chatId: '501', text: 'Audit clone broadcast test' }]);

    const originalBroadcast = harness.app.broadcastMessage;
    harness.app.broadcastMessage = undefined;
    try {
      const missingExportResponse = await fetch(`http://127.0.0.1:${port}/api/messages/broadcast`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: 'Audit clone broadcast test' }),
      });
      assert.equal(missingExportResponse.status, 503);
      assert.match((await missingExportResponse.json()).error, /broadcast.*unavailable/i);
    } finally {
      harness.app.broadcastMessage = originalBroadcast;
    }
  } finally {
    auth.deleteSession(token);
    await new Promise((resolve) => server.close(resolve));
    harness.store.getAllUsers = originalGetAllUsers;
    harness.app.setBotInstance(originalBotInstance);
  }
});

test('concurrent image uploads reserve one quota token before downloading', async () => {
  let reservationCalls = 0;
  let downloadCalls = 0;
  const commits = [];
  const releases = [];
  const store = createStoreStub({
    tryReserveQuota: () => (++reservationCalls === 1 ? 'image-token-1' : null),
    commitQuotaReservation: (token) => { commits.push(token); return true; },
    releaseQuotaReservation: (token) => { releases.push(token); return true; },
  });
  const harness = createBotHarness({ store });
  const originalFetch = global.fetch;
  const pendingDownloads = [];
  global.fetch = async () => {
    downloadCalls += 1;
    await new Promise((resolve) => pendingDownloads.push(resolve));
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => name === 'content-type' ? 'image/jpeg' : null },
      arrayBuffer: async () => Buffer.from('tiny image').buffer,
    };
  };

  try {
    const imageMessage = (id) => ({
      chat: { id: 301, type: 'private' },
      from: { id: 301 },
      photo: [{ file_id: id }],
    });
    const first = harness.handlers.message(imageMessage('image-1'));
    await new Promise((resolve) => setImmediate(resolve));
    const second = harness.handlers.message(imageMessage('image-2'));
    await new Promise((resolve) => setImmediate(resolve));
    for (const release of pendingDownloads) release();
    assert.equal(downloadCalls, 1, 'the rejected upload must not start a download');
    await Promise.all([first, second]);
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(commits, ['image-token-1']);
  assert.deepEqual(releases, []);
});

test('image download failure releases only its reservation token', async () => {
  const releases = [];
  const store = createStoreStub({
    tryReserveQuota: () => 'image-token-failure',
    commitQuotaReservation: () => assert.fail('failed download must not commit'),
    releaseQuotaReservation: (token) => { releases.push(token); return true; },
  });
  const harness = createBotHarness({ store });
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('network failed'); };
  try {
    await harness.handlers.message({
      chat: { id: 302, type: 'private' },
      from: { id: 302 },
      photo: [{ file_id: 'bad-image' }],
    });
  } finally {
    global.fetch = originalFetch;
  }
  assert.deepEqual(releases, ['image-token-failure']);
});

test('port 3000 liveness handler stays healthy independently of bot and provider readiness', async () => {
  const { livenessHandler } = require(path.join(root, 'health.js'));
  assert.equal(typeof livenessHandler, 'function', 'health.js should expose the port-3000 liveness handler');
  const server = http.createServer(livenessHandler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'ok');
    // The payload names the app version so the live bundle is
    // verifiable from outside (daily-audit follow-up, Dec 2026).
    assert.equal(typeof body.version, 'string');
    assert.ok(body.version.length > 0);

    // Unknown paths are a real 404, not a masked 200: probes for data
    // files must not look like a healthy route.
    for (const probePath of ['/data/users.json', '/.env', '/backups']) {
      const probe = await fetch(`http://127.0.0.1:${server.address().port}${probePath}`);
      assert.equal(probe.status, 404, `${probePath} must 404, not mask as healthy`);
      assert.equal((await probe.json()).status, 'not_found');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('health readiness excludes unconfigured providers and requires bot plus a configured provider', () => {
  const { healthStatus, countConfiguredProviders } = require(path.join(root, 'health.js'));
  const activeProviders = [
    { id: 'empty', type: 'openai', apiKey: '' },
    { id: 'configured', type: 'anthropic', apiKey: 'configured-key' },
  ];
  assert.equal(countConfiguredProviders(activeProviders), 1);
  assert.equal(healthStatus({ botReady: false, activeProviderCount: 1 }).httpStatus, 503);
  assert.equal(healthStatus({ botReady: true, activeProviderCount: 0 }).httpStatus, 503);
  assert.deepEqual(healthStatus({ botReady: true, activeProviderCount: 2 }), {
    httpStatus: 200, status: 'ok', botReady: true, activeProviderCount: 2,
  });
});
