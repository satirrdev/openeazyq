'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

test('legacy scripts run in fresh temporary copies without shared runtime data', (t) => {
  const projectRoot = path.resolve(__dirname, '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openeazyq-runner-test-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const fixtureRoot = path.join(tempRoot, 'fixture-project');
  const fixtureTests = path.join(fixtureRoot, 'tests');
  const dataDir = path.join(fixtureRoot, 'data');
  const runDirectoryLog = path.join(tempRoot, 'legacy-run-directories.txt');
  fs.mkdirSync(fixtureTests, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, '.env'), 'FIXTURE_SECRET=must-not-be-copied\n');
  fs.writeFileSync(path.join(dataDir, 'runtime.json'), '{"shouldNotBeCopied":true}\n');
  fs.copyFileSync(path.join(__dirname, 'run.js'), path.join(fixtureTests, 'run.js'));
  fs.symlinkSync(
    path.join(projectRoot, 'node_modules'),
    path.join(fixtureRoot, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  fs.writeFileSync(path.join(fixtureTests, 'test_01_mutate.js'), `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(fs.existsSync('.env'), false, '.env must not be copied into a test sandbox');
    assert.equal(fs.existsSync('data/runtime.json'), false, 'runtime data must not be copied');
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync('data/legacy-side-effect.json', '{"from":"first test"}');
    fs.appendFileSync(process.env.RUNNER_ISOLATION_LOG, process.cwd() + '\\n');
  `);
  fs.writeFileSync(path.join(fixtureTests, 'test_02_assert_clean.js'), `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(fs.existsSync('.env'), false, '.env must not be copied into a test sandbox');
    assert.equal(fs.existsSync('data/runtime.json'), false, 'runtime data must not be copied');
    assert.equal(fs.existsSync('data/legacy-side-effect.json'), false, 'a prior legacy test must not leak data');
    fs.appendFileSync(process.env.RUNNER_ISOLATION_LOG, process.cwd() + '\\n');
  `);

  const env = { ...process.env, RUNNER_ISOLATION_LOG: runDirectoryLog };
  const result = spawnSync(process.execPath, [path.join(fixtureTests, 'run.js')], {
    cwd: fixtureRoot,
    env,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout || ''}\n${result.stderr || ''}`);

  const runDirectories = fs.readFileSync(runDirectoryLog, 'utf8').trim().split('\n');
  assert.equal(runDirectories.length, 2, 'both legacy scripts should run');
  assert.notEqual(runDirectories[0], runDirectories[1], 'each legacy script should have a unique sandbox');
});
