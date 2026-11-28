// Tests for the Priority (90-day package) perks in store.js:
// a single premium grant of 90+ days flags the user as Priority until
// the premium expires; shorter grants do not. Revoking clears it.

const TEST_KEY_NAME = 'AI_' + 'API_KEY';
process.env[TEST_KEY_NAME] = ['test', 'priority', 'key'].join('-');
process.env.AI_BASE_URL = process.env.AI_BASE_URL || 'https://api.test-mock.local/v1';
process.env.AI_MODEL_NAME = process.env.AI_MODEL_NAME || 'deepseek-v4.1-flash:free';
process.env.AI_FALLBACK_MODEL_NAME = process.env.AI_FALLBACK_MODEL_NAME || 'mimo-v2.6-flash:free';
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || '42'.repeat(32);

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const REDEEM_CODES_FILE = path.join(DATA_DIR, 'redeem_codes.json');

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

const usersSnap = snapshotFile(USERS_FILE);
const codesSnap = snapshotFile(REDEEM_CODES_FILE);
const store = require('../store');

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  FAIL  ${name}: ${err.message}`);
  }
}

function runTests() {
  test('fresh user is not priority', () => {
    assert.strictEqual(store.isPriority(777001), false);
    assert.strictEqual(store.getUserQuota(777001).isPriority, false);
  });

  test('30-day grant gives premium but not priority', () => {
    store.addPremiumDays(777002, 30);
    const quota = store.getUserQuota(777002);
    assert.strictEqual(quota.isPremium, true);
    assert.strictEqual(quota.isPriority, false);
    assert.strictEqual(store.isPriority(777002), false);
  });

  test('90-day grant flags priority and quota reports it', () => {
    store.addPremiumDays(777003, 90);
    assert.strictEqual(store.isPriority(777003), true);
    const quota = store.getUserQuota(777003);
    assert.strictEqual(quota.isPremium, true);
    assert.strictEqual(quota.isPriority, true);
  });

  test('two stacked 45-day grants do not create priority', () => {
    store.addPremiumDays(777004, 45);
    store.addPremiumDays(777004, 45);
    assert.strictEqual(store.getUserQuota(777004).isPremium, true);
    assert.strictEqual(store.isPriority(777004), false);
  });

  test('redeeming a 90-day code flags priority', () => {
    store.createRedeemCode('PRIO90TEST', { rewardDays: 90 });
    const res = store.redeemCode(777005, 'PRIO90TEST');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(store.isPriority(777005), true);
  });

  test('revokePremium clears priority', () => {
    store.addPremiumDays(777006, 90);
    assert.strictEqual(store.isPriority(777006), true);
    store.revokePremium(777006);
    assert.strictEqual(store.isPriority(777006), false);
    assert.strictEqual(store.getUserQuota(777006).isPriority, false);
  });
}

try {
  runTests();
} catch (err) {
  results.push({ name: 'fatal', ok: false, err });
  console.error('Fatal error during priority tests:', err);
} finally {
  restoreFile(USERS_FILE, usersSnap);
  restoreFile(REDEEM_CODES_FILE, codesSnap);
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log('\n' + '='.repeat(60));
console.log(`Priority Tests: ${passed} passed, ${failed} failed, ${results.length} total`);
console.log('='.repeat(60));
process.exit(failed > 0 ? 1 : 0);
