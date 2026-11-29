const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sourceRoot = path.resolve(__dirname, '..');
const copiedModules = ['store.js', 'panel_auth.js', 'secure_storage.js', 'single_instance_lock.js'];

function createIsolatedProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openeazyq-koder-storage-'));
  for (const name of copiedModules) {
    fs.copyFileSync(path.join(sourceRoot, name), path.join(root, name));
  }
  return {
    root,
    dataDir: path.join(root, 'data'),
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function ownerOnly(mode) {
  return mode & 0o077;
}

test('global quota defaults match the original contract and preserve unlimited values', () => {
  const project = createIsolatedProject();
  try {
    const store = require(path.join(project.root, 'store.js'));
    assert.deepEqual(store.getGlobalLimits(), { quiz: 5, explain: 15, image: 5, file: 5 });

    for (const unlimited of [null, 'unlimited', 'infinity', Infinity, -1, '-1']) {
      assert.equal(store.setGlobalLimits({ quiz: unlimited }).quiz, Infinity);
    }
    assert.deepEqual(store.getGlobalLimits(), { quiz: Infinity, explain: 15, image: 5, file: 5 });
  } finally {
    project.cleanup();
  }
});

test('changing the admin password preserves current global limits and unrelated config', () => {
  const project = createIsolatedProject();
  try {
    const auth = require(path.join(project.root, 'panel_auth.js'));
    const store = require(path.join(project.root, 'store.js'));
    store.setGlobalLimits({ quiz: 23, explain: 17, image: 9 });

    const configPath = path.join(project.dataDir, 'panel_config.json');
    const before = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    before.operatorNote = 'keep-me';
    fs.writeFileSync(configPath, JSON.stringify(before), { mode: 0o600 });
    auth.changePassword('new-test-password');

    const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(after.limits, { quiz: 23, explain: 17, image: 9, file: 5 });
    assert.equal(after.operatorNote, 'keep-me');
    assert.equal(auth.verifyPassword('new-test-password'), true);
  } finally {
    project.cleanup();
  }
});

test('image quota reservation issues one-use tokens and commits once', () => {
  const project = createIsolatedProject();
  try {
    const store = require(path.join(project.root, 'store.js'));
    const userId = 'quota-token-user';
    store.setUserLimits(userId, { image: 1 });

    const first = store.tryReserveQuota(userId, 'image');
    assert.equal(typeof first, 'string');
    assert.ok(first.length > 0);
    assert.equal(store.tryReserveQuota(userId, 'image'), null);
    assert.equal(store.commitQuotaReservation(first), true);
    assert.equal(store.commitQuotaReservation(first), false);
    assert.equal(store.getUser(userId).imageCount, 1);
    assert.equal(store.canUploadImage(userId), false);
  } finally {
    project.cleanup();
  }
});

test('releasing a reservation only cancels its own token and permits a retry', () => {
  const project = createIsolatedProject();
  try {
    const store = require(path.join(project.root, 'store.js'));
    const userId = 'quota-release-user';
    store.setUserLimits(userId, { image: 1 });

    const first = store.tryReserveQuota(userId, 'image');
    assert.equal(store.tryReserveQuota(userId, 'image'), null);
    assert.equal(store.releaseQuotaReservation(first), true);
    assert.equal(store.releaseQuotaReservation(first), false);
    const retry = store.tryReserveQuota(userId, 'image');
    assert.equal(typeof retry, 'string');
    assert.notEqual(retry, first);
    assert.equal(store.releaseQuotaReservation(first), false);
    assert.equal(store.releaseQuotaReservation(retry), true);
    assert.equal(store.getUser(userId).imageCount, 0);
  } finally {
    project.cleanup();
  }
});

test('unknown quota types cannot reserve an image slot', () => {
  const project = createIsolatedProject();
  try {
    const store = require(path.join(project.root, 'store.js'));
    const userId = 'quota-invalid-type-user';
    store.setUserLimits(userId, { image: 1 });
    assert.equal(store.tryReserveQuota(userId, 'other'), null);
    const reservation = store.tryReserveQuota(userId, 'image');
    assert.equal(typeof reservation, 'string');
    assert.equal(store.releaseQuotaReservation(reservation), true);
  } finally {
    project.cleanup();
  }
});

test('existing user and panel config files are restricted to owner access', () => {
  const project = createIsolatedProject();
  try {
    fs.mkdirSync(project.dataDir, { recursive: true, mode: 0o700 });
    const salt = 'fixture-salt';
    const hash = require('node:crypto').scryptSync('fixture-password', salt, 64).toString('hex');
    const configPath = path.join(project.dataDir, 'panel_config.json');
    fs.writeFileSync(configPath, JSON.stringify({ salt, passwordHash: hash, hash }), { mode: 0o644 });
    fs.chmodSync(configPath, 0o644);
    const usersPath = path.join(project.dataDir, 'users.json');
    fs.writeFileSync(usersPath, JSON.stringify({ '1': { quizCount: 0, lastQuizDate: '2099-01-01' } }), { mode: 0o644 });
    fs.chmodSync(usersPath, 0o644);

    require(path.join(project.root, 'panel_auth.js'));
    require(path.join(project.root, 'store.js'));
    assert.equal(ownerOnly(fs.statSync(project.dataDir).mode), 0);
    assert.equal(ownerOnly(fs.statSync(configPath).mode), 0);
    assert.equal(ownerOnly(fs.statSync(usersPath).mode), 0);
  } finally {
    project.cleanup();
  }
});

test('corrupt user or panel config state fails closed without replacing the file', () => {
  for (const [filename, moduleName] of [['users.json', 'store.js'], ['panel_config.json', 'panel_auth.js']]) {
    const project = createIsolatedProject();
    try {
      fs.mkdirSync(project.dataDir, { recursive: true, mode: 0o700 });
      const target = path.join(project.dataDir, filename);
      const invalid = '{invalid-state';
      fs.writeFileSync(target, invalid, { mode: 0o600 });
      assert.throws(() => require(path.join(project.root, moduleName)), /corrupt|invalid|parse/i);
      assert.equal(fs.readFileSync(target, 'utf8'), invalid);
    } finally {
      project.cleanup();
    }
  }
});

test('invalid stored global quota limits fail closed instead of silently using defaults', () => {
  const project = createIsolatedProject();
  try {
    fs.mkdirSync(project.dataDir, { recursive: true, mode: 0o700 });
    const configPath = path.join(project.dataDir, 'panel_config.json');
    const invalid = JSON.stringify({ limits: { quiz: 'not-a-limit' } });
    fs.writeFileSync(configPath, invalid, { mode: 0o600 });
    assert.throws(() => require(path.join(project.root, 'store.js')), /invalid|corrupt|limit/i);
    assert.equal(fs.readFileSync(configPath, 'utf8'), invalid);
  } finally {
    project.cleanup();
  }
});

test('broken state-file symlinks fail closed instead of triggering default initialization', () => {
  for (const [filename, moduleName] of [['users.json', 'store.js'], ['panel_config.json', 'panel_auth.js']]) {
    const project = createIsolatedProject();
    try {
      fs.mkdirSync(project.dataDir, { recursive: true, mode: 0o700 });
      const linkPath = path.join(project.dataDir, filename);
      fs.symlinkSync(path.join(project.dataDir, 'missing-target.json'), linkPath);
      assert.throws(() => require(path.join(project.root, moduleName)), /regular|symlink|state|ENOENT/i);
      assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    } finally {
      project.cleanup();
    }
  }
});

test('single-instance lock is owner-only, excludes a second holder, and can be released', () => {
  const project = createIsolatedProject();
  try {
    const { acquireInstanceLock } = require(path.join(project.root, 'single_instance_lock.js'));
    const release = acquireInstanceLock({ dataDir: project.dataDir });
    const lockPath = path.join(project.dataDir, '.instance.lock');
    assert.equal(ownerOnly(fs.statSync(lockPath).mode), 0);
    assert.throws(() => acquireInstanceLock({ dataDir: project.dataDir }), /already holds/i);
    assert.equal(release(), true);
    assert.equal(release(), false);
    const releaseAgain = acquireInstanceLock({ dataDir: project.dataDir });
    assert.equal(releaseAgain(), true);
  } finally {
    project.cleanup();
  }
});

test('secure storage encrypts and decrypts a versioned AES-256-GCM envelope', () => {
  const { encryptBuffer, decryptBuffer } = require(path.join(sourceRoot, 'secure_storage.js'));
  const key = Buffer.alloc(32, 9);
  const plaintext = Buffer.from('private backup fixture');
  const encrypted = encryptBuffer(plaintext, key);
  assert.equal(encrypted.subarray(0, 4).toString('ascii'), 'OEBK');
  assert.equal(encrypted[4], 1);
  assert.deepEqual(decryptBuffer(encrypted, key), plaintext);
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decryptBuffer(tampered, key), /auth|decrypt|integrity|cipher/i);
});

test('backup encryption key parser accepts only exactly 32-byte encodings', () => {
  const { getEncryptionKeyFromEnv } = require(path.join(sourceRoot, 'secure_storage.js'));
  const key = Buffer.alloc(32, 13);
  const previous = process.env.KODER_TEST_BACKUP_KEY;
  try {
    process.env.KODER_TEST_BACKUP_KEY = key.toString('hex');
    assert.deepEqual(getEncryptionKeyFromEnv('KODER_TEST_BACKUP_KEY'), key);
    process.env.KODER_TEST_BACKUP_KEY = key.toString('base64');
    assert.deepEqual(getEncryptionKeyFromEnv('KODER_TEST_BACKUP_KEY'), key);
    process.env.KODER_TEST_BACKUP_KEY = key.toString('base64') + '==';
    assert.throws(() => getEncryptionKeyFromEnv('KODER_TEST_BACKUP_KEY'), /base64|key|secret/i);
    process.env.KODER_TEST_BACKUP_KEY = 'too-short';
    assert.throws(() => getEncryptionKeyFromEnv('KODER_TEST_BACKUP_KEY'), /32|key|secret/i);
    delete process.env.KODER_TEST_BACKUP_KEY;
    assert.throws(() => getEncryptionKeyFromEnv('KODER_TEST_BACKUP_KEY'), /missing|set|key|secret/i);
  } finally {
    if (previous === undefined) delete process.env.KODER_TEST_BACKUP_KEY;
    else process.env.KODER_TEST_BACKUP_KEY = previous;
  }
});
