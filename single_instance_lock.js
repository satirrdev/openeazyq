const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureSecureDirectory } = require('./secure_storage');

// Lock paths this process currently holds. A second acquire for the same
// path in this process fails fast, while a lock file naming our PID that
// we do not hold can only be a leftover from a dead previous process
// whose PID the OS reused for us (common in containers, where PIDs are
// small and restart from low numbers).
const heldLockPaths = new Set();

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return error.code === 'EPERM';
  }
}

// On Linux, check whether a live PID is actually this bot (node running
// index.js). Returns true/false when /proc answers, null when it cannot
// (no /proc, unreadable) so the caller stays conservative.
function processLooksLikeBot(pid) {
  let cmdline;
  try {
    cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch (_) {
    return null;
  }
  return cmdline.includes('index.js');
}

// Judge an existing lock file. It is stale when its owner is gone: the
// file vanished, its contents are corrupt, it names our own PID that we
// do not hold (PID reuse), its PID is dead, or its PID is alive but is
// clearly not this bot (PID reuse by an unrelated process). A lock left
// by a hard kill (SIGKILL, container stop, crash) therefore heals
// itself on the next start instead of blocking every restart.
function judgeExistingLock(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (_) {
    return { stale: true, stat: null, pid: null };
  }
  let owner = null;
  try {
    owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (_) {}
  if (!owner || !Number.isInteger(owner.pid)) return { stale: true, stat, pid: null };
  if (owner.pid === process.pid) return { stale: true, stat, pid: owner.pid };
  if (!isProcessAlive(owner.pid)) return { stale: true, stat, pid: owner.pid };
  if (processLooksLikeBot(owner.pid) === false) return { stale: true, stat, pid: owner.pid };
  return { stale: false, stat, pid: owner.pid };
}

// Remove a stale lock only if it is still the exact file that was
// judged stale, so a racing starter's fresh lock is never deleted.
function removeStaleLock(lockPath, judgedStat) {
  if (!judgedStat) return;
  try {
    const current = fs.statSync(lockPath);
    if (current.dev === judgedStat.dev && current.ino === judgedStat.ino) {
      fs.unlinkSync(lockPath);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function acquireInstanceLock(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, 'data');
  const lockPath = options.lockPath || path.join(dataDir, '.instance.lock');
  ensureSecureDirectory(dataDir);

  if (heldLockPaths.has(lockPath)) {
    throw new Error(`Another bot instance already holds ${lockPath} (PID ${process.pid}). Confirm the old process is stopped before removing a stale lock.`);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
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
      if (error.code !== 'EEXIST') throw error;
      const verdict = judgeExistingLock(lockPath);
      if (!verdict.stale) {
        throw new Error(`Another bot instance already holds ${lockPath} (PID ${verdict.pid}). Confirm the old process is stopped before removing a stale lock.`);
      }
      console.warn(`[instance-lock] Removing stale lock ${lockPath} (previous owner ${verdict.pid ? `PID ${verdict.pid}` : 'unknown'} is gone); starting normally.`);
      removeStaleLock(lockPath, verdict.stat);
      continue;
    }
    try { fs.unlinkSync(candidatePath); } catch (_) {}

    const lockStat = fs.statSync(lockPath);
    heldLockPaths.add(lockPath);
    let released = false;
    const release = () => {
      if (released) return false;
      released = true;
      heldLockPaths.delete(lockPath);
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
  throw new Error(`Could not acquire instance lock ${lockPath}; another instance may be starting at the same time.`);
}

module.exports = { acquireInstanceLock };
