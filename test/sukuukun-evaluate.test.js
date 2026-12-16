'use strict';

process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = require('node:crypto').randomBytes(48).toString('hex');
process.env.NODE_ENV = 'test';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { generateToken } = require('../src/middleware/auth');
const db = require('../src/database');

const app = express();
app.use(express.json());
app.use('/api/sukuukun', require('../src/routes/sukuukun'));

const localFetch = globalThis.fetch;
const transcript = '営業：本日はご参加ありがとうございます。まず配信経験や普段どんな配信をご覧になるか教えてください。応募者：配信は未経験です。';
const token = generateToken({ id: 1, login_id: 'test', name: 'テスト担当', role: 'admin' });
let server;

before(async () => {
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
});

beforeEach(() => {
  db.exec('DELETE FROM sukuukun_sources; DELETE FROM sukuukun_evaluations;');
  process.env.OPENAI_API_KEY = 'fixture-api-key';
});

function evaluate(applicant = { applicantKey: 'fixture-applicant' }) {
  return localFetch(`http://127.0.0.1:${server.address().port}/api/sukuukun/evaluate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript, ...applicant })
  });
}

function historyFor(key) {
  return localFetch(`http://127.0.0.1:${server.address().port}/api/sukuukun/by-applicant/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
}

test('既存の採点指示をGPT-6.2 Solに送り、同じ形式の結果を履歴に保存する', async (t) => {
  db.prepare('INSERT INTO sukuukun_sources (title, content, source_type) VALUES (?, ?, ?)')
    .run('評価資料', 'テスト用のスクリプト', 'text');
  const evaluation = { total_score: 72, scores: { rapport: { score: 15 } }, template_output: '【トークスクリプト】\n• 一致度：70%' };
  const json = JSON.stringify(evaluation);
  const openAI = t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed',
    output: [
      { type: 'reasoning' },
      { type: 'message', role: 'assistant', content: [
        { type: 'output_text', text: json.slice(0, 20) },
        { type: 'output_text', text: json.slice(20) }
      ] }
    ]
  }));

  const result = await evaluate();
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ...evaluation, sourceCount: 1 });
  assert.equal(openAI.mock.callCount(), 1);
  const [url, options] = openAI.mock.calls[0].arguments;
  const request = JSON.parse(options.body);
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(options.headers.Authorization, 'Bearer fixture-api-key');
  assert.equal(request.model, 'gpt-6.2-sol');
  assert.equal(request.store, false);
  assert.equal(request.input[0].role, 'developer');
  assert.match(request.input[0].content, /ラポール構築（20点）/);
  assert.match(request.input[0].content, /テスト用のスクリプト/);
  assert.ok(request.input[1].content.includes(transcript));

  const saved = db.prepare('SELECT applicant_key, total_score, result_json FROM sukuukun_evaluations').get();
  assert.equal(saved.applicant_key, 'fixture-applicant');
  assert.equal(saved.total_score, 72);
  assert.deepEqual(JSON.parse(saved.result_json), evaluation);

  const history = await historyFor('fixture-applicant');
  assert.equal(history.status, 200);
  assert.deepEqual((await history.json()).evaluations.map(row => row.total_score), [72]);
});

test('履歴の書き込みに失敗した場合は保存エラーを返し、再採点で1件保存する', async (t) => {
  db.exec(`
    CREATE TEMP TRIGGER reject_evaluation BEFORE INSERT ON sukuukun_evaluations
    BEGIN SELECT RAISE(ABORT, 'fixture blocked write'); END
  `);
  t.after(() => db.exec('DROP TRIGGER IF EXISTS reject_evaluation'));
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"total_score":60}' }] }]
  }));

  const result = await evaluate();
  assert.equal(result.status, 503);
  assert.match((await result.json()).error, /履歴に保存できませんでした/);
  const history = await historyFor('fixture-applicant');
  assert.deepEqual((await history.json()).evaluations, []);

  db.exec('DROP TRIGGER reject_evaluation');
  const retry = await evaluate();
  assert.equal(retry.status, 200);
  const updatedHistory = await historyFor('fixture-applicant');
  assert.deepEqual((await updatedHistory.json()).evaluations.map(row => row.total_score), [60]);
});

test('氏名だけで採点した場合も氏名をキーとして過去結果から取得できる', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"total_score":60}' }] }]
  }));

  const result = await evaluate({ applicantName: 'テスト応募者' });
  assert.equal(result.status, 200);
  const history = await historyFor('テスト応募者');
  assert.deepEqual((await history.json()).evaluations.map(row => row.total_score), [60]);
});

test('採点応答の形式が不正な場合は画面で判別できる応答を返す', async (t) => {
  const raw = '採点結果を返します。';
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: raw }] }]
  }));

  const result = await evaluate();
  assert.deepEqual(await result.json(), { raw, parseError: true });
  const history = await historyFor('fixture-applicant');
  assert.deepEqual((await history.json()).evaluations, []);
});

test('応募者のメールアドレスにパーセント記号や表記差があっても保存済み履歴を取得する', async () => {
  const insert = db.prepare('INSERT INTO sukuukun_evaluations (applicant_key, total_score) VALUES (?, ?)');
  insert.run(' Email%tag@Example.test ', 60);
  insert.run('email-other@example.test', 90);

  const history = await historyFor('email%tag@example.test');
  assert.equal(history.status, 200);
  assert.deepEqual((await history.json()).evaluations.map(row => row.total_score), [60]);
});

test('OpenAI APIキーが空欄ならAPIを呼ばずに設定を案内する', async (t) => {
  delete process.env.OPENAI_API_KEY;
  const openAI = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const result = await evaluate();
  assert.equal(result.status, 500);
  assert.match((await result.json()).error, /OPENAI_API_KEY/);
  assert.equal(openAI.mock.callCount(), 0);
});

test('APIエラーと未完了の応答を採点履歴に保存しない', async (t) => {
  const responses = [
    Response.json({ error: { message: 'private upstream details' } }, { status: 429 }),
    Response.json({ status: 'incomplete', output: [] })
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const expected of [/OpenAI APIエラー \(429\)/, /完了しませんでした/]) {
    const result = await evaluate();
    assert.equal(result.status, 502);
    const { error } = await result.json();
    assert.match(error, expected);
    assert.doesNotMatch(error, /private upstream details/);
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM sukuukun_evaluations').get().count, 0);
});
