'use strict';

process.env.DB_PATH = ':memory:';

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/database');
const { refreshTargetMatches, scoreTargetMatch } = require('../src/services/targetMatch');

after(() => db.close());

const fullMatch = {
  monthly_income: '２０万円',
  cohabitants: '一人暮らし',
  birth_date: '2000-05-20',
  current_job: '会社員（正社員）',
};

test('4項目の境界値を固定配点で採点する', () => {
  const result = scoreTargetMatch(fullMatch, '2025-05-20');
  assert.equal(result.score, 100);
  assert.deepEqual(result.breakdown.map(item => item.points), [40, 10, 20, 30]);
  assert.equal(scoreTargetMatch(fullMatch, '2025-05-19').score, 80);
  assert.equal(scoreTargetMatch(fullMatch, '2028-05-19').score, 100);
  assert.equal(scoreTargetMatch(fullMatch, '2028-05-20').score, 80);
});

test('不一致と情報不足は区別して0点で保存する', () => {
  const result = scoreTargetMatch({
    monthly_income: '18万〜22万円',
    cohabitants: 'ルームシェア',
    birth_date: '2000-02-31',
    current_job: '会社員',
  }, '2025-05-20');
  assert.equal(result.score, 0);
  assert.deepEqual(result.breakdown.map(item => item.status), ['情報不足', '不一致', '情報不足', '情報不足']);
  assert.equal(scoreTargetMatch({ monthly_income: '20〜22万円', current_job: 'アルバイト（パート / フリーター）' }, '2025-05-20').score, 70);
  assert.equal(scoreTargetMatch({ monthly_income: '19万円' }, '2025-05-20').breakdown[0].status, '不一致');
});

test('Notionの同居人の選択肢を点数と実際の記載に反映する', () => {
  for (const [cohabitants, status, points] of [
    ['ご実家', '一致', 10],
    ['お一人住まい', '一致', 10],
    ['パートナーとの同居', '不一致', 0],
    ['ルームシェア', '不一致', 0],
    ['社宅・寮', '不一致', 0],
    ['その他', '不一致', 0],
    [null, '情報不足', 0],
    ['　 ', '情報不足', 0],
  ]) {
    const { breakdown } = scoreTargetMatch({ cohabitants }, '2025-05-20');
    assert.deepEqual(breakdown[1], { label: 'お住まい', points, status, evidence: cohabitants?.trim() || null });
  }
});

test('判定根拠に月収、面接日時点の年齢、雇用形態を保存する', () => {
  const result = scoreTargetMatch({
    monthly_income: '100000',
    birth_date: '1985-05-20',
    current_job: '正社員',
  }, '2025-05-20');
  assert.equal(result.score, 30);
  assert.deepEqual(result.breakdown.map(item => item.evidence), ['月収10万円', null, '40歳', '正社員']);
  assert.equal(scoreTargetMatch({ monthly_income: '18万〜22万円' }, '2025-05-20').breakdown[0].evidence, '月収18万〜22万円');
});

test('対象の営業報告だけ採点し、同じデータを再実行しても更新しない', () => {
  const userId = db.prepare('SELECT id FROM users WHERE role = ?').get('admin').id;
  const pageId = '12345678-90ab-cdef-1234-567890abcdef';
  const insertProfile = db.prepare(`
    INSERT INTO notion_profiles
      (student_number, notion_page_id, monthly_income, cohabitants, birth_date, current_job)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertProfile.run('N-101', pageId, '200000', 'ご実家', '2000-05-20', 'パート');
  insertProfile.run(null, '11111111-2222-3333-4444-555555555555', null, '社宅・寮', null, '会社員');

  const insert = db.prepare(`
    INSERT INTO sales_reports
      (interviewer_id, interviewer_name, applicant_full_name, applicant_email,
       student_number, notion_url, interview_date, result)
    VALUES (?, '担当者', 'テスト応募者', ?, ?, ?, ?, ?)
  `);
  const addReport = ({ email = 'sample@example.com', student = null, url = null, date = '2025-05-20', result = '辞退' } = {}) =>
    insert.run(userId, email, student, url, date, result).lastInsertRowid;

  const linked = addReport({ student: 'N-101', result: '契約' });
  const followUp = addReport();
  const zero = addReport({ email: 'other@example.com', url: 'https://www.notion.so/Profile-11111111222233334444555555555555?pvs=4' });
  const unlinked = addReport({ email: 'unlinked@example.com' });
  const futureDate = db.prepare("SELECT date('now', '+9 hours', '+1 day') AS date").get().date;
  const future = addReport({ student: 'N-101', date: futureDate });
  const noDate = addReport({ student: 'N-101', date: null });
  const noShows = ['', '飛び', 'リスケ', 'AIレコメン', 'クーリングオフ', 'クーリングオフ阻止']
    .map(result => addReport({ student: 'N-101', result }));

  db.prepare(`
    UPDATE sales_reports SET new_prompt_match_rate = 90, new_prompt_match_breakdown = ? WHERE id = ?
  `).run(JSON.stringify([{ label: 'お住まい', points: 0, status: '情報不足' }]), linked);
  db.prepare(`
    UPDATE sales_reports SET new_prompt_match_rate = 0, new_prompt_match_breakdown = ? WHERE id = ?
  `).run(JSON.stringify([{ label: 'お住まい', points: 0, status: '情報不足', evidence: '社宅・寮' }]), zero);
  assert.deepEqual(refreshTargetMatches(db), { scored: 3, profiles: 2, changed: 3, ratesChanged: 1 });
  const get = db.prepare('SELECT new_prompt_match_rate AS score, new_prompt_match_breakdown AS breakdown FROM sales_reports WHERE id = ?');
  assert.equal(get.get(linked).score, 100);
  assert.equal(JSON.parse(get.get(linked).breakdown)[1].evidence, 'ご実家');
  assert.equal(get.get(followUp).score, 100);
  assert.equal(get.get(zero).score, 0);
  const zeroBreakdown = JSON.parse(get.get(zero).breakdown);
  assert.equal(zeroBreakdown.length, 4);
  assert.deepEqual(zeroBreakdown[1], { label: 'お住まい', points: 0, status: '不一致', evidence: '社宅・寮' });
  for (const id of [unlinked, future, noDate, ...noShows]) assert.equal(get.get(id).score, null);
  assert.deepEqual(refreshTargetMatches(db), { scored: 3, profiles: 2, changed: 0, ratesChanged: 0 });

  db.prepare('UPDATE sales_reports SET result = ? WHERE id = ?').run('飛び', linked);
  assert.deepEqual(refreshTargetMatches(db), { scored: 2, profiles: 2, changed: 1, ratesChanged: 0 });
  assert.deepEqual(get.get(linked), { score: null, breakdown: null });
});
