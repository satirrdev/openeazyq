const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function ensureSecureDirectory(directoryPath) {
  fs.mkdirSync(directoryPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directoryPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Secure storage path is not a real directory: ${path.basename(directoryPath)}`);
  }
  fs.chmodSync(directoryPath, 0o700);
}

function pathExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function atomicWriteFile(targetPath, content, options = {}) {
  const mode = options.mode === undefined ? 0o600 : options.mode;
  const directory = path.dirname(targetPath);
  ensureSecureDirectory(directory);
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tempPath, 'wx', mode);
    fs.writeFileSync(fd, content, options.encoding || 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, targetPath);
    fs.chmodSync(targetPath, mode);
    const directoryFd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw error;
  }
}

function readJsonFile(filePath, options = {}) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Refusing to read non-regular JSON state in ${path.basename(filePath)}`);
  }
  fs.chmodSync(filePath, 0o600);
  const raw = fs.readFileSync(filePath, options.encoding || 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    const name = path.basename(filePath);
    throw new Error(`Corrupt JSON state in ${name}; refusing to reset data: ${error.message}`, { cause: error });
  }
}

const BACKUP_ENVELOPE_MAGIC = Buffer.from('OEBK', 'ascii');
const BACKUP_ENVELOPE_VERSION = 1;
const BACKUP_KEY_BYTES = 32;
const BACKUP_NONCE_BYTES = 12;
const BACKUP_TAG_BYTES = 16;
const BACKUP_HEADER_BYTES = BACKUP_ENVELOPE_MAGIC.length + 1 + BACKUP_NONCE_BYTES + BACKUP_TAG_BYTES;

function getEncryptionKeyFromEnv(name = 'BACKUP_ENCRYPTION_KEY') {
  if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new Error('Backup key environment variable name is invalid');
  }
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`Missing ${name}; set it to a 32-byte backup encryption key encoded as 64 hex digits or base64`);
  }

  const value = raw.trim();
  let key;
  if (/^[0-9a-f]{64}$/i.test(value)) {
    key = Buffer.from(value, 'hex');
  } else {
    const decoded = Buffer.from(value, 'base64');
    const unpaddedInput = value.replace(/=+$/, '');
    const canonicalInput = unpaddedInput + '='.repeat((4 - (unpaddedInput.length % 4)) % 4);
    const canonicalOutput = decoded.toString('base64').replace(/=+$/, '');
    if (value !== canonicalInput || unpaddedInput !== canonicalOutput) {
      throw new Error(`${name} must be 64 hex digits or a canonical base64-encoded 32-byte key`);
    }
    key = decoded;
  }

  if (key.length !== BACKUP_KEY_BYTES) {
    throw new Error(`${name} must decode to exactly 32 bytes`);
  }
  return key;
}

function assertBackupKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== BACKUP_KEY_BYTES) {
    throw new TypeError('AES-256-GCM key must be a 32-byte Buffer');
  }
}

function encryptBuffer(plaintext, key) {
  assertBackupKey(key);
  if (!Buffer.isBuffer(plaintext)) {
    throw new TypeError('Backup plaintext must be a Buffer');
  }
  const nonce = crypto.randomBytes(BACKUP_NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([
    BACKUP_ENVELOPE_MAGIC,
    Buffer.from([BACKUP_ENVELOPE_VERSION]),
    nonce,
    tag,
    ciphertext,
  ]);
}

function decryptBuffer(envelope, key) {
  assertBackupKey(key);
  if (!Buffer.isBuffer(envelope) || envelope.length < BACKUP_HEADER_BYTES) {
    throw new Error('Encrypted backup envelope is invalid or truncated');
  }
  if (!envelope.subarray(0, BACKUP_ENVELOPE_MAGIC.length).equals(BACKUP_ENVELOPE_MAGIC)) {
    throw new Error('Encrypted backup envelope has an unknown format');
  }
  if (envelope[BACKUP_ENVELOPE_MAGIC.length] !== BACKUP_ENVELOPE_VERSION) {
    throw new Error('Encrypted backup envelope version is not supported');
  }

  const nonceStart = BACKUP_ENVELOPE_MAGIC.length + 1;
  const tagStart = nonceStart + BACKUP_NONCE_BYTES;
  const ciphertextStart = tagStart + BACKUP_TAG_BYTES;
  const nonce = envelope.subarray(nonceStart, tagStart);
  const tag = envelope.subarray(tagStart, ciphertextStart);
  const ciphertext = envelope.subarray(ciphertextStart);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

module.exports = {
  ensureSecureDirectory,
  pathExists,
  atomicWriteFile,
  readJsonFile,
  getEncryptionKeyFromEnv,
  encryptBuffer,
  decryptBuffer,
};
