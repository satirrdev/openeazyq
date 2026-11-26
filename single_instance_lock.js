const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureSecureDirectory } = require('./secure_storage');

function acquireInstanceLock(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const lockPath = options.lockPath || path.join(dataDir, '.instance.lock');
  ensureSecureDirectory(dataDir);

  const candidatePath = `${lockPath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const owner = { pid: process.pid, startedAt: new Date().toISOString() };
  let fd;
  try {
    fd = fs.openSync(candidatePath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(owner), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(candidatePath, lockPath);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(candidatePath); } catch (_) {}
    if (error.code === 'EEXIST') {
      let ownerDescription = 'unknown owner';
      try {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (current && Number.isInteger(current.pid)) ownerDescription = `PID ${current.pid}`;
      } catch (_) {}
      throw new Error(`Another bot instance already holds ${lockPath} (${ownerDescription}). Confirm the old process is stopped before removing a stale lock.`);
    }
    throw error;
  }
  try { fs.unlinkSync(candidatePath); } catch (_) {}

  const lockStat = fs.statSync(lockPath);
  let released = false;
  const release = () => {
    if (released) return false;
    released = true;
    try {
      const current = fs.statSync(lockPath);
      if (current.dev === lockStat.dev && current.ino === lockStat.ino) fs.unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return true;
  };
  process.once('exit', release);
  return () => {
    process.removeListener('exit', release);
    return release();
  };
}

module.exports = { acquireInstanceLock };
