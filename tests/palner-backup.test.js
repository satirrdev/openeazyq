const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createBackupArchive, performBackup } = require('../backup');
const { decryptBuffer, getEncryptionKeyFromEnv } = require('../secure_storage');

const TEST_KEY = '9f'.repeat(32);

function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openeazyq-palner-backup-'));
  const usersPath = path.join(directory, 'users.json');
  const providersPath = path.join(directory, 'providers.json');
  const panelConfigPath = path.join(directory, 'panel_config.json');
  const learnPath = path.join(directory, 'learn.json');
  fs.writeFileSync(usersPath, JSON.stringify({ user123: { premiumUntil: 0, name: 'Test User' } }), { mode: 0o600 });
  fs.writeFileSync(providersPath, JSON.stringify([{ id: 'p1', name: 'Provider', type: 'openai', baseURL: 'https://provider.example/v1', apiKey: 'DO_NOT_BACKUP_PLAINTEXT', model: 'm1', enabled: true }]), { mode: 0o600 });
  fs.writeFileSync(panelConfigPath, JSON.stringify({ limits: { quiz: 10 }, passwordHash: 'DO_NOT_BACKUP_PLAINTEXT', salt: 'DO_NOT_BACKUP_PLAINTEXT' }), { mode: 0o600 });
  fs.writeFileSync(learnPath, JSON.stringify({ settings: { injectionEnabled: false }, records: [{ id: 'r1', status: 'approved', question: 'Apa itu fotosintesis?' }, { id: 'r2', status: 'candidate', question: 'Apa itu mitosis?' }] }), { mode: 0o600 });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, usersPath, providersPath, panelConfigPath, learnPath };
}

function extractZipEntries(buffer) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8');
    const dataStart = nameStart + nameLength + extraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? zlib.inflateRawSync(compressed) : compressed;
    entries.set(name, content.toString('utf8'));
    offset = dataStart + compressedSize;
  }
  return entries;
}

test('createBackupArchive returns authenticated encrypted bytes and hides plaintext secrets', (t) => {
  const fixture = createFixture(t);
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = TEST_KEY;
  try {
    const archive = createBackupArchive(fixture);
    assert.match(archive.filename, /\.zip\.enc$/);
    assert.equal(archive.buffer.subarray(0, 4).toString('ascii'), 'OEBK');
    assert.equal(archive.buffer.indexOf(Buffer.from('DO_NOT_BACKUP_PLAINTEXT')), -1);

    const key = getEncryptionKeyFromEnv();
    const zip = decryptBuffer(archive.buffer, key);
    assert.equal(zip.subarray(0, 4).readUInt32LE(0), 0x04034b50);
    const entries = extractZipEntries(zip);
    assert.equal(entries.has('users.json'), true);
    assert.match(entries.get('users.json'), /Test User/);
    assert.equal(entries.has('providers.json'), true);
    assert.match(entries.get('providers.json'), /DO_NOT_BACKUP_PLAINTEXT|provider\.example/);
    assert.equal(entries.has('panel_config.json'), true);
    assert.match(entries.get('panel_config.json'), /DO_NOT_BACKUP_PLAINTEXT/);
    assert.equal(entries.has('learn.json'), true);
    const learn = JSON.parse(entries.get('learn.json'));
    assert.equal(learn.records.length, 2);
    assert.equal(learn.settings.injectionEnabled, false);
    assert.equal(archive.metadata.learnRecordCount, 2);
    assert.equal(archive.metadata.learnApprovedCount, 1);
  } finally {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  }
});

test('createBackupArchive fails closed when the encryption key is missing or invalid', (t) => {
  const fixture = createFixture(t);
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  try {
    delete process.env.BACKUP_ENCRYPTION_KEY;
    assert.throws(() => createBackupArchive(fixture), /BACKUP_ENCRYPTION_KEY/);
    process.env.BACKUP_ENCRYPTION_KEY = 'short';
    assert.throws(() => createBackupArchive(fixture), /32-byte|64 hex|base64/i);
  } finally {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  }
});

test('createBackupArchive includes an empty learn store when learn.json does not exist yet', (t) => {
  const fixture = createFixture(t);
  fs.unlinkSync(fixture.learnPath);
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = TEST_KEY;
  try {
    const archive = createBackupArchive(fixture);
    const key = getEncryptionKeyFromEnv();
    const entries = extractZipEntries(decryptBuffer(archive.buffer, key));
    assert.equal(entries.has('learn.json'), true);
    const learn = JSON.parse(entries.get('learn.json'));
    assert.deepEqual(learn, { settings: { injectionEnabled: true }, records: [] });
    assert.equal(archive.metadata.learnRecordCount, 0);
    assert.equal(archive.metadata.learnApprovedCount, 0);
  } finally {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  }
});

test('createBackupArchive fails closed when learn.json exists but is invalid', (t) => {
  const fixture = createFixture(t);
  fs.writeFileSync(fixture.learnPath, JSON.stringify({ records: 'not-an-array' }));
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = TEST_KEY;
  try {
    assert.throws(() => createBackupArchive(fixture), /learn\.json/);
  } finally {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  }
});

test('encrypted backups authenticate tampering and identify as opaque application data on delivery', async (t) => {
  const fixture = createFixture(t);
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = TEST_KEY;
  const key = getEncryptionKeyFromEnv();
  let delivered;
  const bot = {
    async sendDocument(_target, bytes, captionOptions, documentOptions) {
      delivered = { bytes, captionOptions, documentOptions };
    },
  };
  try {
    const result = await performBackup(bot, 'test-admin', fixture);
    assert.equal(result.success, true);
    assert.equal(delivered.bytes.subarray(0, 4).toString('ascii'), 'OEBK');
    assert.match(delivered.documentOptions.filename, /\.zip\.enc$/);
    assert.equal(delivered.documentOptions.contentType, 'application/octet-stream');

    const tampered = Buffer.from(delivered.bytes);
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => decryptBuffer(tampered, key), /authenticate|authentic|Unsupported state|unable to authenticate/i);
  } finally {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  }
});
