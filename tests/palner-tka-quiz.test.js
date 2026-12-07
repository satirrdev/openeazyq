const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const quizPath = path.join(__dirname, '..', 'quiz.js');
const quiz = require('../quiz');
const { responseCache } = require('../cache');

// Same stubbing helper as tests/desun-runtime.test.js: load a fresh copy of
// quiz.js with './llm' replaced by a fake, so generateQuiz can be exercised
// without a real model call.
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

const TKA_JSON = JSON.stringify({
  stimulus: 'Rani menabung Rp5.000 setiap hari Senin sampai Jumat. Setelah 3 minggu, ia memakai Rp20.000 untuk membeli buku.',
  question: 'Berapa sisa tabungan Rani sekarang?',
  options: { A: 'Rp55.000', B: 'Rp50.000', C: 'Rp75.000', D: 'Rp45.000' },
  correct_answer: 'A',
  explanation: 'Rani menabung 15 hari x Rp5.000 = Rp75.000, dikurangi Rp20.000 jadi Rp55.000.',
});

function stubbedQuiz(captured) {
  const fakeLlm = {
    ask: async (prompt, _systemPrompt, _options) => {
      captured.prompt = prompt;
      return TKA_JSON;
    },
    extractJson: JSON.parse,
    ERROR_MSG: 'AI unavailable',
  };
  return requireWithStubbedChildren(quizPath, { './llm': fakeLlm });
}

test('validateQuiz requires a stimulus and a short explanation', () => {
  const base = {
    stimulus: 'Dina membeli 2 kg jeruk seharga Rp12.000 per kg di pasar.',
    question: 'Berapa yang harus Dina bayar?',
    options: { A: 'Rp24.000', B: 'Rp12.000', C: 'Rp20.000', D: 'Rp14.000' },
    correct_answer: 'A',
    explanation: '2 x Rp12.000 = Rp24.000.',
  };
  const ok = quiz.validateQuiz(base);
  assert.equal(ok.stimulus, base.stimulus);
  assert.equal(ok.correct_answer, 'A');

  assert.equal(quiz.validateQuiz({ ...base, stimulus: '' }), null, 'empty stimulus must be rejected');
  assert.equal(quiz.validateQuiz({ ...base, stimulus: undefined }), null, 'missing stimulus must be rejected');
  assert.equal(
    quiz.validateQuiz({ ...base, explanation: 'x'.repeat(301) }),
    null,
    'explanation over 300 chars must be rejected'
  );
  assert.equal(
    quiz.validateQuiz({ ...base, options: { A: 'a', B: 'b', C: 'c' } }),
    null,
    'incomplete options must be rejected'
  );
});

test('shuffleQuizOptions keeps every option and remaps the correct one', () => {
  const q = {
    stimulus: 's',
    question: 'q?',
    options: { A: 'satu', B: 'dua', C: 'tiga', D: 'empat' },
    correct_answer: 'C',
    explanation: 'e',
  };
  const letters = new Set();
  for (let i = 0; i < 30; i++) {
    const shuffled = quiz.shuffleQuizOptions(q);
    assert.deepEqual(
      Object.values(shuffled.options).sort(),
      ['satu', 'dua', 'tiga', 'empat'].sort(),
      'all four option texts must survive the shuffle'
    );
    assert.equal(shuffled.options[shuffled.correct_answer], 'tiga', 'correct letter must point at the correct text');
    letters.add(shuffled.correct_answer);
  }
  assert.ok(letters.size > 1, `correct letter must vary across shuffles, got only ${[...letters]}`);
});

test('buildQuestionText shows the stimulus before the question and the TKA strand', () => {
  const q = {
    stimulus: 'Budi naik bus pukul 07.00 dan tiba pukul 08.30.',
    strand: 'numerasi',
    question: 'Berapa lama perjalanan Budi?',
    options: { A: '1 jam', B: '1,5 jam', C: '2 jam', D: '30 menit' },
    correct_answer: 'B',
    explanation: '08.30 - 07.00 = 1,5 jam.',
  };
  const renderedId = quiz.buildQuestionText(q, 'id');
  assert.ok(renderedId.startsWith('📝 *Kuis TKA — Numerasi!*'), 'TKA header must name the strand');
  assert.ok(
    renderedId.indexOf(q.stimulus) < renderedId.indexOf(q.question),
    'stimulus must come before the question'
  );
  const renderedEn = quiz.buildQuestionText(q, 'en');
  assert.ok(renderedEn.startsWith('📝 *TKA Quiz — Numerasi!*'));

  // Older cached quizzes without stimulus/strand keep the previous header.
  const legacy = { question: 'Q?', options: { A: 'a', B: 'b', C: 'c', D: 'd' }, correct_answer: 'A', explanation: 'e' };
  assert.ok(quiz.buildQuestionText(legacy, 'id').startsWith('📝 *Kuis!*'));
  assert.ok(quiz.buildQuestionText(legacy, 'en').startsWith('📝 *Quiz!*'));
});

test('pickTkaStrand and pickTkaTopicSeed stay inside the TKA strands', () => {
  assert.equal(quiz.pickTkaStrand('literasi'), 'literasi');
  assert.equal(quiz.pickTkaStrand('numerasi'), 'numerasi');
  assert.ok(['literasi', 'numerasi'].includes(quiz.pickTkaStrand('bogus')));
  assert.ok(['literasi', 'numerasi'].includes(quiz.pickTkaStrand()));
  for (const strand of ['literasi', 'numerasi']) {
    const seed = quiz.pickTkaTopicSeed(strand);
    assert.ok(quiz.TKA_TOPIC_SEEDS[strand].includes(seed), 'seed must come from its strand list');
  }
});

test('generateTkaQuiz builds a story question for the requested strand', async () => {
  responseCache.clear();
  const captured = {};
  const stubbed = stubbedQuiz(captured);
  const result = await stubbed.generateTkaQuiz('pecahan dan diskon', { lang: 'id', strand: 'numerasi' });

  assert.equal(result.strand, 'numerasi');
  assert.equal(result.stimulus, JSON.parse(TKA_JSON).stimulus);
  assert.equal(result.options[result.correct_answer], 'Rp55.000', 'shuffled correct letter must keep the correct text');
  assert.ok(result.explanation.length <= quiz.MAX_EXPLANATION_CHARS, 'explanation must stay short');
  assert.ok(captured.prompt.includes('Numerasi'), 'generation prompt must name the strand');
  assert.ok(captured.prompt.includes('pecahan dan diskon'), 'user material must anchor the story topic');
});

test('generateQuiz without material invents a fresh TKA question', async () => {
  responseCache.clear();
  const captured = {};
  const stubbed = stubbedQuiz(captured);
  const result = await stubbed.generateQuiz('', null, { lang: 'id' });

  assert.ok(['literasi', 'numerasi'].includes(result.strand), 'strand must be picked when none is given');
  assert.ok(result.stimulus.length > 0, 'a stimulus must be generated');
  assert.ok(captured.prompt.includes('Konteks cerita'), 'generation prompt must carry a topic seed');
});

test('detectTkaStrandFromText reads the strand the user asked for', () => {
  // The reported bug (8 Dec 2026): "/quiz bangun ruang numerasi" came
  // back labelled Literasi. The word in the request must win.
  assert.equal(quiz.detectTkaStrandFromText('bangun ruang numerasi'), 'numerasi');
  assert.equal(quiz.detectTkaStrandFromText('latihan literasi teks'), 'literasi');
  assert.equal(quiz.detectTkaStrandFromText('SOAL NUMERASI'), 'numerasi');
  assert.equal(quiz.detectTkaStrandFromText('pecahan dan diskon'), undefined);
  assert.equal(quiz.detectTkaStrandFromText(''), undefined);
  assert.equal(quiz.detectTkaStrandFromText(null), undefined);
  // Last mention wins when both words appear.
  assert.equal(quiz.detectTkaStrandFromText('literasi dan numerasi'), 'numerasi');
  assert.equal(quiz.detectTkaStrandFromText('numerasi dan literasi'), 'literasi');
});

test('generateTkaQuiz honours "numerasi" in the material (regression)', async () => {
  responseCache.clear();
  const captured = {};
  const stubbed = stubbedQuiz(captured);
  const result = await stubbed.generateTkaQuiz('bangun ruang numerasi', { lang: 'id' });

  assert.equal(result.strand, 'numerasi', 'a numerasi request must never come back as Literasi');
  assert.ok(captured.prompt.includes('Numerasi'), 'generation prompt must name the Numerasi strand');
  assert.ok(!captured.prompt.includes('Literasi'), 'generation prompt must not name the Literasi strand');
  // With user material as the anchor, no random topic seed may compete.
  assert.ok(!captured.prompt.includes('Konteks cerita'), 'material-anchored prompt must not carry a random seed');
});

test('generateTkaQuiz honours "literasi" in the material', async () => {
  responseCache.clear();
  const captured = {};
  const stubbed = stubbedQuiz(captured);
  const result = await stubbed.generateTkaQuiz('teks pengumuman literasi', { lang: 'id' });

  assert.equal(result.strand, 'literasi');
  assert.ok(captured.prompt.includes('Literasi'));
});
