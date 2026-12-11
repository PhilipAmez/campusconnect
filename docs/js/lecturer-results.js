import { supabase } from './supabaseClient.js';
import { showLecturerNotice } from './lecturer-notify.js';
import { PASS_MARK, buildBins, buildBands, summarize, buildInsights, bandFor, fmtPct, round1, exportReport } from './lecturer-reports.js';

let state = {
  profile: null,
  quizzes: [],
  selectedQuizId: 'all',
  attempts: [],
  answers: [],
  groupIdsByQuiz: {},
  memberCountByGroup: {}
};

let exporting = false;
let loadToken = 0;

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ============================================================
   Data loading
   ============================================================ */

async function loadData(profile) {
  const { data: quizzes, error: quizzesError } = await supabase
    .from('quizzes')
    .select('id, title, close_date, attempts_allowed, status')
    .eq('creator_id', profile.id)
    .eq('is_deleted', false)
    .order('created_at', { ascending: false });
  if (quizzesError) console.error('Failed to load quizzes for results:', quizzesError);

  state.quizzes = quizzes || [];
  const quizIds = state.quizzes
    .filter((q) => state.selectedQuizId === 'all' || q.id === state.selectedQuizId)
    .map((q) => q.id);

  if (!quizIds.length) {
    state.attempts = [];
    state.answers = [];
    state.groupIdsByQuiz = {};
    state.memberCountByGroup = {};
    return;
  }

  const { data: attempts, error: attemptsError } = await supabase
    .from('quiz_attempts')
    .select('id, quiz_id, student_id, group_id, attempt_number, status, score, max_score, submitted_at, full_name, index_number, level')
    .in('quiz_id', quizIds)
    .in('status', ['submitted', 'graded']);
  if (attemptsError) console.error('Failed to load attempts for results:', attemptsError);

  // Only used to spot ghost attempts (no real answers behind them)
  const rawAttempts = attempts || [];
  const attemptIds = rawAttempts.map((a) => a.id);
  let answers = [];
  if (attemptIds.length) {
    const { data } = await supabase
      .from('quiz_answers')
      .select('attempt_id')
      .in('attempt_id', attemptIds);
    answers = data || [];
  }

  // Defense in depth against a ghost attempt: quiz-session.js used to be
  // able to mark an attempt "graded"/"submitted" with a computed score even
  // when the actual quiz_answers write behind it had silently failed (fixed
  // there now), and a row like that can still exist from before the fix. A
  // "graded"/"submitted" attempt with zero real answers isn't a real
  // submission — left in, it skews every stat below (average, pass rate,
  // completion) with a score nobody actually earned. Same rule applied in
  // lecturer-submissions.js and quiz-review.html.
  const attemptIdsWithAnswers = new Set(answers.map((a) => a.attempt_id));
  state.attempts = rawAttempts.filter((a) => attemptIdsWithAnswers.has(a.id));
  state.answers = answers.filter((a) => attemptIdsWithAnswers.has(a.attempt_id));

  // Completion rate needs total assigned students across the linked groups
  const { data: links } = await supabase.from('quiz_groups').select('quiz_id, group_id').in('quiz_id', quizIds);
  const groupIdsByQuiz = {};
  (links || []).forEach((l) => {
    if (!groupIdsByQuiz[l.quiz_id]) groupIdsByQuiz[l.quiz_id] = [];
    groupIdsByQuiz[l.quiz_id].push(l.group_id);
  });
  const allGroupIds = [...new Set((links || []).map((l) => l.group_id))];
  let memberCountByGroup = {};
  if (allGroupIds.length) {
    const { data: members } = await supabase.from('group_members').select('group_id').in('group_id', allGroupIds);
    (members || []).forEach((m) => { memberCountByGroup[m.group_id] = (memberCountByGroup[m.group_id] || 0) + 1; });
  }
  state.groupIdsByQuiz = groupIdsByQuiz;
  state.memberCountByGroup = memberCountByGroup;
}

/* ============================================================
   Analytics
   ============================================================ */

const quizTitle = (id) => state.quizzes.find((q) => q.id === id)?.title || 'Untitled quiz';
const attemptPct = (a) => (Number(a.score) / Number(a.max_score)) * 100;
const isGraded = (a) => a.status === 'graded' && a.score != null && Number(a.max_score) > 0;

// One row per student per quiz: their best graded attempt.
function bestAttempts(graded) {
  const best = new Map();
  graded.forEach((a) => {
    const key = `${a.quiz_id}:${a.student_id || a.full_name || a.id}`;
    const cur = best.get(key);
    if (!cur || attemptPct(a) > attemptPct(cur)) best.set(key, a);
  });
  return [...best.values()];
}

function toRow(a) {
  const quiz = state.quizzes.find((q) => q.id === a.quiz_id);
  const graded = isGraded(a);
  return {
    student: a.full_name || 'Unnamed student',
    index: a.index_number || '',
    level: a.level || '',
    quiz: quiz?.title || 'Untitled quiz',
    attempt: a.attempt_number,
    status: graded ? 'graded' : 'awaiting',
    score: graded ? Number(a.score) : null,
    max: graded ? Number(a.max_score) : null,
    pct: graded ? attemptPct(a) : null,
    submitted: a.submitted_at,
    late: !!(a.submitted_at && quiz?.close_date && new Date(a.submitted_at) > new Date(quiz.close_date))
  };
}

function computeAnalytics() {
  const graded = state.attempts.filter(isGraded);
  const percentages = graded.map(attemptPct);
  const stats = summarize(percentages);
  const bins = buildBins(percentages);
  const bands = buildBands(percentages);
  const awaiting = state.attempts.length - graded.length;

  // Completion: distinct students who submitted / students in the linked groups
  let assigned = 0;
  state.quizzes.forEach((q) => {
    if (state.selectedQuizId !== 'all' && q.id !== state.selectedQuizId) return;
    (state.groupIdsByQuiz[q.id] || []).forEach((gid) => { assigned += state.memberCountByGroup[gid] || 0; });
  });
  const submitters = new Set(state.attempts.map((a) => `${a.quiz_id}:${a.student_id || a.full_name || a.id}`));
  const completionRate = assigned ? Math.min(100, (submitters.size / assigned) * 100) : null;

  const rows = state.attempts.map(toRow).sort((x, y) => (y.pct ?? -1) - (x.pct ?? -1));
  const lateCount = rows.filter((r) => r.late).length;

  const best = bestAttempts(graded).map(toRow);
  const top = [...best].sort((x, y) => y.pct - x.pct).slice(0, 5);
  const support = best.filter((r) => r.pct < PASS_MARK).sort((x, y) => x.pct - y.pct).slice(0, 8);

  const quizSummary = state.quizzes
    .map((q) => {
      const ps = graded.filter((a) => a.quiz_id === q.id).map(attemptPct);
      const s = summarize(ps);
      return { id: q.id, title: q.title || 'Untitled quiz', count: s.count, mean: s.mean, passRate: s.passRate };
    })
    .filter((q) => q.count > 0)
    .sort((x, y) => y.mean - x.mean);

  const insights = buildInsights({ summary: stats, bins, awaiting, lateCount, completionRate, totalAssigned: assigned });
  return { stats, bins, bands, awaiting, completionRate, totalAssigned: assigned, rows, lateCount, top, support, quizSummary, insights };
}

/* ============================================================
   Rendering
   ============================================================ */

function renderHistogram(an) {
  const { bins, stats } = an;
  const max = Math.max(1, ...bins.map((b) => b.count));
  const mean = Math.max(0, Math.min(100, stats.mean));
  return `
    <div class="rs-hist" role="img" aria-label="Score distribution in ten-point ranges. Average ${fmtPct(stats.mean)}.">
      <div class="rs-hist-plot">
        <div class="rs-hist-bars">
          ${bins.map((b) => `
            <div class="rs-hist-col" tabindex="0" aria-label="${b.label} percent: ${b.count} ${b.count === 1 ? 'student' : 'students'}">
              <span class="rs-hist-count">${b.count || ''}</span>
              <span class="rs-hist-bar" style="height:${(b.count / max) * 100}%;background:${b.band.color}"></span>
              <span class="rs-hist-tip"><strong>${b.label}%</strong>${b.count} ${b.count === 1 ? 'student' : 'students'} · ${fmtPct(b.share)}</span>
            </div>`).join('')}
        </div>
        <div class="rs-hist-pass" style="left:${PASS_MARK}%"><span>Pass ${PASS_MARK}%</span></div>
        <div class="rs-hist-avg${mean > 80 ? ' flip' : ''}" style="left:${mean}%"><span>Avg ${fmtPct(stats.mean)}</span></div>
      </div>
      <div class="rs-hist-axis">${bins.map((b) => `<span>${b.label}</span>`).join('')}</div>
    </div>`;
}

function renderBandBar(an) {
  const total = an.stats.count || 1;
  return `
    <div class="rs-bandbar" role="img" aria-label="Performance bands">
      ${an.bands.filter((b) => b.count).map((b) => `<span style="width:${(b.count / total) * 100}%;background:${b.color}" title="${b.label}: ${b.count}"></span>`).join('')}
    </div>
    <div class="rs-legend">
      ${an.bands.map((b) => `<div class="rs-legend-item"><i style="background:${b.color}"></i><div><strong>${b.count}</strong> <small>${fmtPct(b.share)}</small><em>${b.label} · ${b.range}</em></div></div>`).join('')}
    </div>`;
}

function renderPeople(list, empty, tone) {
  if (!list.length) return `<p class="empty-inline">${empty}</p>`;
  return `<ol class="rs-people">
    ${list.map((r, i) => `
      <li>
        <span class="rs-rank ${tone}">${i + 1}</span>
        <div class="rs-person"><strong>${escapeHtml(r.student)}</strong><small>${escapeHtml(r.quiz)}${r.index ? ' · ' + escapeHtml(r.index) : ''}</small></div>
        <span class="rs-pill" style="--c:${bandFor(r.pct).color}">${fmtPct(r.pct)}</span>
      </li>`).join('')}
  </ol>`;
}

function renderQuizCompare(an) {
  if (state.selectedQuizId !== 'all' || an.quizSummary.length < 2) return '';
  return `
    <section class="glass-card rs-card">
      <div class="rs-card-head"><h4>Quiz comparison</h4><span class="rs-muted">Average score per quiz</span></div>
      <div class="rs-compare">
        ${an.quizSummary.map((q) => `
          <div class="rs-compare-row">
            <span class="rs-compare-name" title="${escapeHtml(q.title)}">${escapeHtml(q.title)}</span>
            <div class="rs-compare-track"><span style="width:${Math.min(100, q.mean)}%;background:${bandFor(q.mean).color}"></span></div>
            <strong>${fmtPct(q.mean)}</strong>
            <small>${q.count} graded</small>
          </div>`).join('')}
      </div>
    </section>`;
}

function renderShell(an) {
  const s = an.stats;
  const has = s.count > 0;
  const kpi = (value, label, hint) => `<div class="rs-kpi"><p class="rs-kpi-value">${value}</p><p class="rs-kpi-label">${label}</p>${hint ? `<p class="rs-kpi-hint">${hint}</p>` : ''}</div>`;
  return `
    <div class="rs">
      <header class="rs-head">
        <div>
          <span class="rs-eyebrow"><i class="fa-solid fa-chart-line"></i> Results</span>
          <h3>Performance analytics</h3>
          <p>How your students are doing, and the report to prove it.</p>
        </div>
        <div class="rs-head-actions">
          <label class="rs-select">
            <span class="sr-only">Quiz</span>
            <select id="resultsQuizSelect" aria-label="Quiz">
              <option value="all" ${state.selectedQuizId === 'all' ? 'selected' : ''}>All quizzes</option>
              ${state.quizzes.map((q) => `<option value="${q.id}" ${state.selectedQuizId === q.id ? 'selected' : ''}>${escapeHtml(q.title || 'Untitled quiz')}</option>`).join('')}
            </select>
          </label>
          <button type="button" class="rs-report-btn" id="openReportBtn"><i class="fa-solid fa-file-export"></i> Generate report</button>
        </div>
      </header>

      <section class="rs-kpis">
        ${kpi(fmtPct(s.mean), 'Average score', has ? `Median ${fmtPct(s.median)}` : '')}
        ${kpi(fmtPct(s.passRate), 'Pass rate', has ? `${s.passCount} of ${s.count} at ${PASS_MARK}%+` : '')}
        ${kpi(has ? `${fmtPct(s.max)}` : '—', 'Highest', has ? `Lowest ${fmtPct(s.min)}` : '')}
        ${kpi(an.completionRate == null ? '—' : fmtPct(an.completionRate), 'Completion', an.totalAssigned ? `of ${an.totalAssigned} assigned` : 'No groups linked')}
        ${kpi(String(s.count), 'Graded attempts', an.awaiting ? `${an.awaiting} awaiting grading` : '')}
        ${kpi(String(an.lateCount), 'Late submissions', '')}
      </section>

      <section class="glass-card rs-card">
        <div class="rs-card-head">
          <h4>Score distribution</h4>
          ${has && s.stdDev != null && s.count > 1 ? `<span class="rs-chip" title="Standard deviation: how spread out the scores are">Spread ±${round1(s.stdDev)} pts</span>` : ''}
        </div>
        ${has ? `
          <p class="rs-insight">${escapeHtml(an.insights[2] || an.insights[0])}</p>
          ${renderHistogram(an)}
          <h5 class="rs-sub">Performance bands</h5>
          ${renderBandBar(an)}
        ` : '<p class="empty-inline">No graded attempts yet. Grade some submissions to see how scores are distributed.</p>'}
        ${an.awaiting ? `<p class="rs-note"><i class="fa-regular fa-clock"></i> ${an.awaiting} ${an.awaiting === 1 ? 'submission is' : 'submissions are'} awaiting grading and not counted.</p>` : ''}
      </section>

      <div class="grid-2">
        <section class="glass-card rs-card">
          <div class="rs-card-head"><h4>Top performers</h4><span class="rs-muted">Best attempt per student</span></div>
          ${renderPeople(an.top, 'No graded attempts yet.', 'good')}
        </section>
        <section class="glass-card rs-card">
          <div class="rs-card-head"><h4>Needs support</h4><span class="rs-muted">Below ${PASS_MARK}%</span></div>
          ${renderPeople(an.support, has ? 'Everyone who has been graded is at or above the pass mark.' : 'No graded attempts yet.', 'warn')}
        </section>
      </div>

      ${renderQuizCompare(an)}
    </div>

    <div class="rs-modal" id="reportModal" hidden>
      <div class="rs-modal-backdrop" data-close></div>
      <div class="rs-modal-card" role="dialog" aria-modal="true" aria-labelledby="reportTitle">
        <h4 id="reportTitle">Generate report</h4>
        <p class="rs-muted">${escapeHtml(scopeLabel())} · ${an.rows.length} ${an.rows.length === 1 ? 'record' : 'records'}</p>
        <div class="rs-formats">
          <button type="button" class="rs-format" data-format="pdf"><i class="fa-solid fa-file-pdf"></i><strong>PDF report</strong><small>Branded summary with charts, rankings and full results</small></button>
          <button type="button" class="rs-format" data-format="excel"><i class="fa-solid fa-file-excel"></i><strong>Excel workbook</strong><small>Summary, distribution, results and comparison sheets</small></button>
          <button type="button" class="rs-format" data-format="csv"><i class="fa-solid fa-file-csv"></i><strong>CSV</strong><small>Raw results for your own analysis</small></button>
        </div>
        <button type="button" class="rs-modal-cancel" data-close>Cancel</button>
      </div>
    </div>`;
}

function scopeLabel() {
  if (state.selectedQuizId === 'all') return `All quizzes (${state.quizzes.length})`;
  return quizTitle(state.selectedQuizId);
}

/* ============================================================
   Wiring
   ============================================================ */

function wireShell(container, an) {
  container.querySelector('#resultsQuizSelect')?.addEventListener('change', async (e) => {
    state.selectedQuizId = e.target.value;
    await refresh(container);
  });

  const modal = container.querySelector('#reportModal');
  const close = () => { if (modal) modal.hidden = true; };
  container.querySelector('#openReportBtn')?.addEventListener('click', () => {
    if (!an.rows.length) {
      showLecturerNotice('Nothing to export', 'There are no submissions for this selection yet.', 'info');
      return;
    }
    modal.hidden = false;
    modal.querySelector('[data-format="pdf"]')?.focus();
  });
  modal?.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', close));
  modal?.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  modal?.querySelectorAll('[data-format]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (exporting) return;
      exporting = true;
      const original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i><strong>Preparing…</strong>';
      try {
        await exportReport(btn.dataset.format, {
          ...an,
          scopeLabel: scopeLabel(),
          institution: state.profile?.institution || state.profile?.campus || state.profile?.custom_campus || 'Peerloom',
          lecturerName: state.profile?.full_name || 'Lecturer'
        });
        close();
      } catch (err) {
        console.error('Report export failed:', err);
        showLecturerNotice('Export failed', err?.message || 'Could not generate the report. Please try again.', 'error');
      } finally {
        exporting = false;
        btn.disabled = false;
        btn.innerHTML = original;
      }
    });
  });
}

/* ============================================================
   Entry point
   ============================================================ */

async function refresh(container) {
  const token = ++loadToken;
  await loadData(state.profile);
  if (token !== loadToken || !container.isConnected) return; // a newer selection won
  const an = computeAnalytics();
  container.innerHTML = renderShell(an);
  wireShell(container, an);
}

async function renderResultsSection(container, profile) {
  if (!container) return;
  state.profile = profile;

  container.innerHTML = `
    <section class="hero-card">
      <div>
        <div class="hero-badge"><i class="fa-solid fa-chart-line"></i> Results</div>
        <h3>Loading analytics&hellip;</h3>
      </div>
    </section>
  `;

  try {
    await refresh(container);
  } catch (err) {
    console.error('Failed to load results:', err);
    container.innerHTML = `<section class="hero-card"><div><div class="hero-badge"><i class="fa-solid fa-chart-line"></i> Results</div><h3>Could not load results</h3><p>Please check your connection and reopen this page.</p></div></section>`;
  }
}

export { renderResultsSection };