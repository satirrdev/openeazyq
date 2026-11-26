'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function buildTestEnvironment() {
  const env = { ...process.env, NODE_ENV: 'test' };
  for (const name of Object.keys(env)) {
    if (/(?:TOKEN|API_KEY|PASSWORD|SECRET|CREDENTIAL)/i.test(name)) delete env[name];
  }
  // A fixed test-only key lets integration tests exercise encrypted backup delivery.
  env.BACKUP_ENCRYPTION_KEY = Buffer.alloc(32, 0x42).toString('hex');
  for (const name of [
    'ADMIN_ID',
    'AI_BASE_URL',
    'AI_MODEL_NAME',
    'AI_FALLBACK_MODEL_NAME',
    'PORT',
    'PANEL_PORT',
  ]) {
    delete env[name];
  }
  return env;
}

function createTestSandbox() {
  const testSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'openeazyq-test-'));
  try {
    for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.js')) {
        fs.copyFileSync(path.join(repoRoot, entry.name), path.join(testSandbox, entry.name));
      }
    }
    fs.cpSync(path.join(repoRoot, 'tests'), path.join(testSandbox, 'tests'), { recursive: true });
    fs.symlinkSync(
      path.join(repoRoot, 'node_modules'),
      path.join(testSandbox, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    return testSandbox;
  } catch (error) {
    fs.rmSync(testSandbox, { recursive: true, force: true });
    throw error;
  }
}

function runInFreshSandbox(argsForSandbox, env) {
  const testSandbox = createTestSandbox();
  try {
    const result = spawnSync(process.execPath, argsForSandbox(testSandbox), {
      cwd: testSandbox,
      env,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.signal || result.status !== 0) return result.status ?? 1;
    return 0;
  } finally {
    fs.rmSync(testSandbox, { recursive: true, force: true });
  }
}

function main() {
  const nodeModules = path.join(repoRoot, 'node_modules');
  if (!fs.existsSync(nodeModules)) {
    throw new Error('Dependencies are missing; run `npm ci` before `npm test`.');
  }

  const env = buildTestEnvironment();
  const testDirectory = path.join(repoRoot, 'tests');
  const testFiles = fs.readdirSync(testDirectory).filter((name) => name.endsWith('.js')).sort();
  const legacyFiles = testFiles.filter((name) => /^test_.*\.js$/.test(name));
  const nodeTestFiles = testFiles.filter((name) => name.endsWith('.test.js'));
  let exitCode = 0;

  // Each legacy test gets a new project copy so data mutations cannot leak to the next script.
  for (const file of legacyFiles) {
    exitCode = runInFreshSandbox(
      (sandbox) => [path.join(sandbox, 'tests', file)],
      env,
    );
    if (exitCode !== 0) break;
  }

  // Keep the Node test group in its own sandbox, separate from every legacy script.
  if (exitCode === 0 && nodeTestFiles.length > 0) {
    exitCode = runInFreshSandbox(
      (sandbox) => [
        '--test',
        '--test-concurrency=1',
        ...nodeTestFiles.map((file) => path.join(sandbox, 'tests', file)),
      ],
      env,
    );
  }

  return exitCode;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error('❌ TEST RUNNER FAILED WITH ERROR:\n', error);
  process.exitCode = 1;
}
