'use strict';

const { isConfirmedInterviewResult, reportPersonKey } = require('./reportMetrics');

const MATCH = '一致';
const MISMATCH = '不一致';
const UNKNOWN = '情報不足';
const INCOME_THRESHOLD = 200000;

function normalize(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s/g, '');
}

function parseIncomeAmount(value) {
  const amount = value.match(/^¥?(\d+(?:,\d{3})*(?:\.\d+)?)(万)?円?$/);
  if (!amount) return null;
  const yen = Number(amount[1].replace(/,/g, '')) * (amount[2] ? 10000 : 1);
  return Number.isFinite(yen) ? yen : null;
}

function incomeStatus(value) {
  const text = normalize(value).replace(/^月収:?/, '');
  const range = text.match(/^(.+?)[~〜～－–-](.+)$/);
  if (range) {
    // 「18〜22万円」のように、範囲の右側にだけ単位を書く表記も扱う。
    const lower = parseIncomeAmount(/^\d+(?:\.\d+)?$/.test(range[1]) && /万円?$/.test(range[2])
      ? `${range[1]}万`
      : range[1]);
    const upper = parseIncomeAmount(range[2]);
    if (lower === null || upper === null || lower > upper) return UNKNOWN;
    if (lower >= INCOME_THRESHOLD) return MATCH;
    return upper < INCOME_THRESHOLD ? MISMATCH : UNKNOWN;
  }

  const [, amount, limit] = text.match(/^(.*?)(以上|超|以下|未満)?$/);
  const yen = parseIncomeAmount(amount);
  if (yen === null) return UNKNOWN;
  if (limit === '以上' || limit === '超') return yen >= INCOME_THRESHOLD ? MATCH : UNKNOWN;
  if (limit === '以下') return yen < INCOME_THRESHOLD ? MISMATCH : UNKNOWN;
  if (limit === '未満') return yen <= INCOME_THRESHOLD ? MISMATCH : UNKNOWN;
  return yen >= INCOME_THRESHOLD ? MATCH : MISMATCH;
}

function housingStatus(value) {
  const text = normalize(value);
  if (/^ご?実家(暮らし|住まい|住み)?$|^お?[一1]人(暮らし|住まい)$/.test(text)) return MATCH;
  if (/^(独り暮らし|独居|単身(生活)?|同居人なし|なし|いない|自分のみ)$/.test(text)) return MATCH;
  if (/^(シェアハウス|ルームシェア|同棲|配偶者(と同居)?|夫婦二人暮らし|パートナーとの?同居)$/.test(text)) return MISMATCH;
  return UNKNOWN;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

function interviewAge(birthDate, interviewDate) {
  const birthday = String(birthDate ?? '').split('T', 1)[0];
  if (!validDate(birthday) || !validDate(interviewDate) || birthday > interviewDate) return null;
  const years = Number(interviewDate.slice(0, 4)) - Number(birthday.slice(0, 4));
  return years - Number(interviewDate.slice(5) < birthday.slice(5));
}

function employmentStatus(currentJob, jobType) {
  const values = [currentJob, jobType].map(value => normalize(value).replace(/^会社員\((.+)\)$/, '$1'));
  const matched = values.some(value => /^(正社員|アルバイト(\(パート\/フリーター\))?|パート(タイム)?|フリーター|バイト)(勤務)?$/.test(value));
  const other = values.some(value => /^(契約社員|派遣社員|嘱託社員|公務員|業務委託|自営業|個人事業主|フリーランス|学生|大学生|高校生|無職)$/.test(value));
  if (matched && other) return UNKNOWN;
  if (matched) return MATCH;
  if (other) return MISMATCH;
  return UNKNOWN;
}

function incomeEvidence(value) {
  const text = String(value ?? '').trim().replace(/^月収[:：]?\s*/, '');
  if (!text) return null;
  const yen = parseIncomeAmount(normalize(text));
  if (yen === null) return `月収${text}`;
  return yen > 0 && yen % 10000 === 0
    ? `月収${yen / 10000}万円`
    : `月収${yen.toLocaleString('ja-JP')}円`;
}

function scoreTargetMatch(profile, interviewDate) {
  const age = interviewAge(profile.birth_date, interviewDate);
  const ageStatus = age === null ? UNKNOWN : age >= 25 && age <= 27 ? MATCH : MISMATCH;
  const jobs = [profile.current_job, profile.job_type].map(value => value?.trim()).filter(Boolean);
  const breakdown = [
    { label: '月収', max: 40, status: incomeStatus(profile.monthly_income), evidence: incomeEvidence(profile.monthly_income) },
    { label: 'お住まい', max: 10, status: housingStatus(profile.cohabitants), evidence: profile.cohabitants?.trim() || null },
    { label: 'ご年齢', max: 20, status: ageStatus, evidence: age === null ? null : `${age}歳` },
    { label: '職業', max: 30, status: employmentStatus(profile.current_job, profile.job_type), evidence: [...new Set(jobs)].join('／') || null },
  ].map(({ label, max, status, evidence }) => ({ label, points: status === MATCH ? max : 0, status, evidence }));
  return { score: breakdown.reduce((sum, item) => sum + item.points, 0), breakdown };
}

function notionPageKey(value) {
  return (String(value ?? '').trim().split(/[?#]/, 1)[0].replace(/\/+$/, '')
    .match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$|[0-9a-f]{32}$/i)?.[0] ?? '')
    .replace(/-/g, '').toLowerCase();
}

function refreshTargetMatches(db) {
  return db.transaction(() => {
    const { today } = db.prepare("SELECT date('now', '+9 hours') AS today").get();
    const profiles = db.prepare(`
      SELECT id, student_number, notion_page_id, monthly_income, cohabitants,
             birth_date, current_job, job_type
      FROM notion_profiles
    `).all();
    const byStudent = new Map(profiles.filter(row => row.student_number).map(row => [row.student_number.trim(), row]));
    const byPage = new Map(profiles.map(row => [notionPageKey(row.notion_page_id), row]).filter(([key]) => key));
    const reports = db.prepare(`
      SELECT id, applicant_full_name, applicant_email, student_number, notion_url,
             interview_date, result, new_prompt_match_rate, new_prompt_match_breakdown
      FROM sales_reports
    `).all();

    // 報告に学籍番号が保存されていれば優先し、見つからない場合はNotion URLを使う。
    const linkedProfiles = new Map();
    const directProfiles = new Map();
    for (const report of reports) {
      const profile = byStudent.get(report.student_number?.trim()) ?? byPage.get(notionPageKey(report.notion_url));
      if (!profile) continue;
      directProfiles.set(report.id, profile);
      const person = reportPersonKey(report);
      if (!linkedProfiles.has(person)) linkedProfiles.set(person, new Set());
      linkedProfiles.get(person).add(profile);
    }

    const save = db.prepare(`
      UPDATE sales_reports SET new_prompt_match_rate = ?, new_prompt_match_breakdown = ? WHERE id = ?
    `);
    const profileIds = new Set();
    let scored = 0;
    let changed = 0;
    let ratesChanged = 0;
    for (const report of reports) {
      const date = report.interview_date?.trim() ?? '';
      const linked = linkedProfiles.get(reportPersonKey(report));
      // 紐づけ情報が空の追記は、同じ応募者に確定したプロファイルを引き継ぐ。
      const canInherit = !report.student_number?.trim() && !report.notion_url?.trim() && linked?.size === 1;
      const profile = directProfiles.get(report.id) ?? (canInherit ? linked.values().next().value : null);
      let score = null;
      let breakdown = null;
      if (profile && validDate(date) && date <= today && isConfirmedInterviewResult(report.result)) {
        const match = scoreTargetMatch(profile, date);
        score = match.score;
        breakdown = JSON.stringify(match.breakdown);
        profileIds.add(profile.id);
        scored++;
        if (report.new_prompt_match_rate !== null && score !== report.new_prompt_match_rate) ratesChanged++;
      }
      if (score !== report.new_prompt_match_rate || breakdown !== report.new_prompt_match_breakdown) {
        save.run(score, breakdown, report.id);
        changed++;
      }
    }
    return { scored, profiles: profileIds.size, changed, ratesChanged };
  }).immediate();
}

module.exports = { refreshTargetMatches, scoreTargetMatch };
