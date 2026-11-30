// Tests for the Learning Loop (learn.js, v1.3.2): keyword candidate
// matching (stage 1), the stage-2 evaluation block, voting rules,
// curation lifecycle, anonymity on approval, and persistence.

delete process.env.LEARN_EXAMPLES;

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const LEARN_FILE = path.join(__dirname, '..', 'data', 'learn.json');

// Snapshot any pre-existing learn.json so direct runs restore it.
const snapshot = fs.existsSync(LEARN_FILE)
  ? { existed: true, content: fs.readFileSync(LEARN_FILE, 'utf8') }
  : { existed: false, content: null };
function restore() {
  try {
    if (snapshot.existed) fs.writeFileSync(LEARN_FILE, snapshot.content, 'utf8');
    else if (fs.existsSync(LEARN_FILE)) fs.unlinkSync(LEARN_FILE);
  } catch (_) {}
}

const learn = require('../learn');
learn._resetForTests();
if (fs.existsSync(LEARN_FILE)) fs.unlinkSync(LEARN_FILE);
learn._resetForTests();

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('  ok - ' + name);
}

try {
  // --- Tokenization -------------------------------------------------------
  check('tokenize drops stopwords, short words, and duplicates', () => {
    const toks = learn._tokenize('Jelaskan apa itu Sel hewan dan sel tumbuhan ya');
    assert.deepEqual(toks, ['sel', 'hewan', 'tumbuhan']);
  });

  // --- Seeding approved examples ------------------------------------------
  const bio = learn.addAdminExample({
    question: 'Jelaskan fungsi sel hewan dan bagian-bagiannya',
    answer: 'Sel hewan adalah unit terkecil penyusun tubuh hewan. Bagian utamanya meliputi membran sel, sitoplasma, dan inti sel.',
    lang: 'id',
  });
  assert.equal(bio.ok, true);
  const chem = learn.addAdminExample({
    question: 'Apa itu sel elektrokimia dan cara kerjanya',
    answer: 'Sel elektrokimia mengubah energi kimia menjadi energi listrik melalui reaksi redoks.',
    lang: 'id',
  });
  assert.equal(chem.ok, true);
  const en = learn.addAdminExample({
    question: 'Explain how photosynthesis works in plants',
    answer: 'Photosynthesis is the process by which plants convert sunlight, water, and carbon dioxide into oxygen and glucose.',
    lang: 'en',
  });
  assert.equal(en.ok, true);

  // --- Stage 1 matching -----------------------------------------------------
  check('matching question picks the biology example, not the chemistry one', () => {
    const picked = learn.findCandidates('Jelaskan bagian sel hewan', 'id');
    assert.equal(picked.length, 1);
    assert.equal(picked[0].id, bio.record.id);
  });

  check('a single shared keyword is below the threshold (sel in chemistry)', () => {
    const picked = learn.findCandidates('Jelaskan bagian sel hewan', 'id');
    assert.ok(!picked.some((r) => r.id === chem.record.id));
  });

  check('language must match', () => {
    const picked = learn.findCandidates('Explain photosynthesis in plants please', 'id');
    assert.equal(picked.length, 0);
    const pickedEn = learn.findCandidates('Explain photosynthesis in plants please', 'en');
    assert.equal(pickedEn.length, 1);
    assert.equal(pickedEn[0].id, en.record.id);
  });

  check('unrelated question matches nothing', () => {
    assert.equal(learn.findCandidates('Cara membuat rendang daging sapi', 'id').length, 0);
  });

  // --- Stage 2 block --------------------------------------------------------
  check('candidate block carries the AI evaluation instruction and stays within cap', () => {
    const picked = learn.findCandidates('Jelaskan bagian sel hewan', 'id');
    const block = learn.buildCandidateBlock(picked, 'id');
    assert.ok(block.includes('BELUM tentu relevan'));
    assert.ok(block.includes('Nilai dulu kecocokan'));
    assert.ok(block.includes('Sel hewan adalah unit terkecil'));
    assert.ok(block.length <= learn.BLOCK_MAX_CHARS);
    assert.equal(learn.buildCandidateBlock([], 'id'), '');
  });

  // --- Voting ----------------------------------------------------------------
  const OWNER = 111;
  const OTHER = 222;
  const pendingId = learn.registerPending({
    ownerUserId: OWNER,
    lang: 'id',
    question: 'Apa perbedaan mitosis dan meiosis',
    answer: 'Mitosis menghasilkan dua sel anak yang identik, sedangkan meiosis menghasilkan empat sel anak dengan setengah jumlah kromosom.',
  });
  assert.ok(pendingId);

  check('only the explanation owner may vote', () => {
    const res = learn.vote(pendingId, OTHER, 'up');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'not_owner');
  });

  check('first upvote persists a candidate record', () => {
    const res = learn.vote(pendingId, OWNER, 'up');
    assert.equal(res.ok, true);
    assert.equal(res.record.status, 'candidate');
    assert.equal(res.record.up, 1);
    assert.equal(res.record.down, 0);
  });

  check('repeating the same vote does not double count', () => {
    const res = learn.vote(pendingId, OWNER, 'up');
    assert.equal(res.ok, true);
    assert.equal(res.changed, false);
    assert.equal(res.record.up, 1);
  });

  check('changing the vote moves the count and flags the record', () => {
    const res = learn.vote(pendingId, OWNER, 'down');
    assert.equal(res.ok, true);
    assert.equal(res.record.up, 0);
    assert.equal(res.record.down, 1);
    assert.equal(res.record.status, 'flagged');
  });

  check('flagged records are never offered as candidates', () => {
    const picked = learn.findCandidates('Apa perbedaan mitosis dan meiosis', 'id');
    assert.ok(!picked.some((r) => r.id === pendingId));
  });

  check('voting back up returns the record to candidate', () => {
    const res = learn.vote(pendingId, OWNER, 'up');
    assert.equal(res.record.status, 'candidate');
  });

  check('unknown ids are rejected', () => {
    const res = learn.vote('lx_missing', OWNER, 'up');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'not_found');
  });

  // --- Curation + anonymity ---------------------------------------------------
  check('approval anonymizes the record (voters and owner dropped)', () => {
    const res = learn.approve(pendingId);
    assert.equal(res.ok, true);
    assert.equal(res.record.status, 'approved');
    assert.equal(res.record.voterCount, 0);
    assert.equal(res.record.ownerUserId, undefined);
    const picked = learn.findCandidates('Apa perbedaan mitosis dan meiosis', 'id');
    assert.ok(picked.some((r) => r.id === pendingId));
  });

  check('reject and promote move records between states', () => {
    assert.equal(learn.reject(pendingId).record.status, 'rejected');
    assert.equal(learn.promote(pendingId).record.status, 'candidate');
    assert.equal(learn.approve(pendingId).record.status, 'approved');
  });

  check('editAnswer updates the stored explanation', () => {
    const res = learn.editAnswer(pendingId, 'Penjelasan hasil edit admin.');
    assert.equal(res.ok, true);
    assert.equal(res.record.answer, 'Penjelasan hasil edit admin.');
    assert.equal(learn.editAnswer(pendingId, '   ').ok, false);
  });

  // --- Switches -----------------------------------------------------------------
  check('panel toggle disables injection but keeps records', () => {
    learn.setInjectionEnabled(false);
    assert.equal(learn.findCandidates('Apa perbedaan mitosis dan meiosis', 'id').length, 0);
    learn.setInjectionEnabled(true);
    assert.ok(learn.findCandidates('Apa perbedaan mitosis dan meiosis', 'id').length >= 1);
  });

  check('env kill switch disables the whole loop', () => {
    process.env.LEARN_EXAMPLES = 'off';
    try {
      assert.equal(learn.isLoopEnabled(), false);
      assert.equal(learn.registerPending({ ownerUserId: 1, lang: 'id', question: 'soal uji coba', answer: 'jawaban uji coba' }), null);
      assert.equal(learn.findCandidates('Apa perbedaan mitosis dan meiosis', 'id').length, 0);
    } finally {
      delete process.env.LEARN_EXAMPLES;
    }
  });

  // --- Phase 2: downvote reasons ------------------------------------------------
  const OWNER2 = 333;
  const flaggedId = learn.registerPending({
    ownerUserId: OWNER2,
    lang: 'id',
    question: 'Jelaskan hukum Newton kedua',
    answer: 'Hukum kedua Newton berbunyi F sama dengan m dikali a.',
  });
  assert.ok(flaggedId);
  learn.vote(flaggedId, OWNER2, 'down');

  check('reason can only be set by the record owner', () => {
    const res = learn.setReason(flaggedId, 999, 'singkat');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'not_owner');
  });

  check('reason must be from the whitelist', () => {
    const res = learn.setReason(flaggedId, OWNER2, 'ngawur');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'bad_reason');
  });

  check('a valid reason is stored on the flagged record', () => {
    const res = learn.setReason(flaggedId, OWNER2, 'singkat');
    assert.equal(res.ok, true);
    assert.equal(res.record.reason, 'singkat');
    const flagged = learn.listRecords('flagged');
    assert.ok(flagged.some((r) => r.id === flaggedId && r.reason === 'singkat'));
  });

  check('owner/question lookups serve the write-yours shortcut', () => {
    assert.equal(learn.getOwnerId(flaggedId), OWNER2);
    assert.equal(learn.getQuestion(flaggedId), 'Jelaskan hukum Newton kedua');
    assert.equal(learn.getOwnerId('lx_missing'), null);
  });

  // --- Phase 2: contributions ------------------------------------------------------
  check('a contribution lands as a candidate with source contribution', () => {
    const res = learn.addContribution({
      ownerUserId: 444,
      lang: 'id',
      question: 'Apa itu fotosintesis',
      answer: 'Fotosintesis adalah cara tumbuhan memasak makanan sendiri memakai cahaya matahari, air, dan karbon dioksida, lalu menghasilkan oksigen.',
    });
    assert.equal(res.ok, true);
    assert.equal(res.record.status, 'candidate');
    assert.equal(res.record.source, 'contribution');
    // Not injected while still a candidate...
    const before = learn.findCandidates('Apa itu fotosintesis', 'id');
    assert.ok(!before.some((r) => r.id === res.record.id));
    // ...and injected after approval.
    learn.approve(res.record.id);
    const after = learn.findCandidates('Apa itu fotosintesis', 'id');
    assert.ok(after.some((r) => r.id === res.record.id));
  });

  check('empty contributions are refused', () => {
    assert.equal(learn.addContribution({ ownerUserId: 1, lang: 'id', question: '', answer: 'x' }).ok, false);
    assert.equal(learn.addContribution({ ownerUserId: 1, lang: 'id', question: 'x', answer: ' ' }).ok, false);
  });

  // --- Persistence ---------------------------------------------------------------
  check('records survive a reload from disk', () => {
    learn.flushOffered();
    learn._resetForTests();
    const all = learn.listRecords('all');
    assert.ok(all.length >= 4);
    assert.ok(all.some((r) => r.id === pendingId && r.status === 'approved'));
  });

  check('a corrupt learn.json is refused, never silently reset', () => {
    fs.writeFileSync(LEARN_FILE, '{ this is not json', 'utf8');
    learn._resetForTests();
    assert.throws(() => learn._init(), /[Cc]orrupt.*refusing to reset/);
    assert.equal(fs.readFileSync(LEARN_FILE, 'utf8'), '{ this is not json');
  });

  console.log(`\ntest_learn: ${passed} checks passed`);
} finally {
  learn._resetForTests();
  restore();
}
