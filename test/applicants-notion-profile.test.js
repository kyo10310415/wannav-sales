'use strict';

const { beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const applicantsSource = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'pages', 'applicants.js'),
  'utf8'
);
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(
  `${applicantsSource}\n;globalThis.__ApplicantsPage = ApplicantsPage;`,
  sandbox
);
const ApplicantsPage = sandbox.__ApplicantsPage;

beforeEach(() => {
  ApplicantsPage.notionProfileMap = {};
  ApplicantsPage.notionProfileByPageId = {};
});

test('学籍番号がない報告は保存済みNotion URLのページIDでプロファイルを取得する', () => {
  const profile = {
    student_number: 'N-001',
    notion_page_id: '12345678-90ab-cdef-1234-567890abcdef',
    monthly_income: '30万円',
  };
  ApplicantsPage.notionProfileByPageId[
    ApplicantsPage._normalizeNotionPageId(profile.notion_page_id)
  ] = profile;

  const reports = [{
    student_number: '',
    notion_url: 'https://www.notion.so/workspace/Applicant-1234567890abcdef1234567890abcdef?pvs=4',
  }];

  assert.equal(ApplicantsPage._notionProfileForReports(reports), profile);
});

test('ハイフン付きページIDを含むNotion URLでも照合できる', () => {
  const profile = {
    student_number: 'N-002',
    notion_page_id: 'abcdefab-cdef-abcd-efab-cdefabcdefab',
  };
  ApplicantsPage.notionProfileByPageId[
    ApplicantsPage._normalizeNotionPageId(profile.notion_page_id)
  ] = profile;

  const reports = [{
    notion_url: 'https://www.notion.so/abcdefab-cdef-abcd-efab-cdefabcdefab',
  }];

  assert.equal(ApplicantsPage._notionProfileForReports(reports), profile);
});

test('学籍番号とNotion URLが両方一致する場合は学籍番号を優先する', () => {
  const studentProfile = { student_number: 'N-003', status: '学籍番号一致' };
  const urlProfile = { student_number: 'N-999', status: 'URL一致' };
  ApplicantsPage.notionProfileMap['N-003'] = studentProfile;
  ApplicantsPage.notionProfileByPageId['11111111111111111111111111111111'] = urlProfile;

  const reports = [{
    student_number: 'N-003',
    notion_url: 'https://www.notion.so/11111111111111111111111111111111',
  }];

  assert.equal(ApplicantsPage._notionProfileForReports(reports), studentProfile);
});

test('最新報告が空でも過去報告の学籍番号を利用する', () => {
  const profile = { student_number: 'N-004' };
  ApplicantsPage.notionProfileMap['N-004'] = profile;

  const reports = [
    { id: 2, student_number: '', notion_url: '' },
    { id: 1, student_number: ' N-004 ', notion_url: '' },
  ];

  assert.equal(ApplicantsPage._firstStudentNumber(reports), 'N-004');
  assert.equal(ApplicantsPage._notionProfileForReports(reports), profile);
});

test('照合できる学籍番号もNotion URLもない場合はnullを返す', () => {
  assert.equal(
    ApplicantsPage._notionProfileForReports([{ student_number: '', notion_url: 'https://example.com/notion' }]),
    null
  );
});

test('過去結果へ最新の対象面接の一致率を渡し、0%も表示対象にする', async () => {
  const applicant = { full_name: '対象応募者', email: 'match@example.com' };
  const breakdown = [
    { label: '月収', points: 0, status: '不一致', evidence: '月収10万円' },
    { label: 'お住まい', points: 0, status: '情報不足', evidence: null },
    { label: 'ご年齢', points: 0, status: '不一致', evidence: '40歳' },
    { label: '職業', points: 0, status: '情報不足', evidence: '<確認中>' },
  ];
  ApplicantsPage._cache = { target: applicant, missing: { full_name: '対象外', email: 'missing@example.com' } };
  ApplicantsPage.reports = [
    { id: 3, applicant_email: applicant.email, interview_date: '2025-01-01', new_prompt_match_rate: 60 },
    { id: 2, applicant_email: applicant.email, interview_date: '2025-03-01', new_prompt_match_rate: 0, new_prompt_match_breakdown: JSON.stringify(breakdown) },
    { id: 1, applicant_email: applicant.email, interview_date: '2025-03-15', new_prompt_match_rate: null },
  ];
  sandbox.API = { sukuukun: { byApplicant: async () => ({ evaluations: [], speeches: [] }) } };
  let html;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'utils.js'), 'utf8'), sandbox);
  sandbox.document = {
    createElement: () => ({ style: {}, addEventListener() {} }),
    body: { appendChild: overlay => { html = overlay.innerHTML; } },
    getElementById: id => id === 'skh-close' ? { addEventListener() {} } : null,
  };
  const modalSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pages', 'sukuukun-history-modal.js'), 'utf8');
  vm.runInContext(modalSource, sandbox);

  await ApplicantsPage.viewSukuukunHistory('target');
  assert.match(html, /新プロンプト一致率\s*<strong>0%/);
  assert.match(html, /月収0点（不一致）：月収10万円/);
  assert.match(html, /お住まい0点（情報不足）：データ取得できず/);
  assert.match(html, /ご年齢0点（不一致）：40歳/);
  assert.match(html, /職業0点（情報不足）：&lt;確認中&gt;/);
  assert.doesNotMatch(html, /まだ記録がありません/);
  await ApplicantsPage.viewSukuukunHistory('missing');
  assert.doesNotMatch(html, /新プロンプト一致率/);
  assert.match(html, /まだ記録がありません/);
});
