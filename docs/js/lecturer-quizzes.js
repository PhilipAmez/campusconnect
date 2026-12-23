import { supabase } from './supabaseClient.js';
import { notifyGroupMembers } from './student-notify.js';
import { showLecturerNotice, showLecturerConfirm } from './lecturer-notify.js';

// membership.js is imported lazily (not as a static top-level import) so
// that if it's ever missing, misnamed, or briefly unreachable on a given
// deployment, it fails closed on THIS feature instead of throwing a
// module-resolution error that would blank out the entire lecturer
// dashboard (every section is reached through one shared import graph).
// Server-side enforcement (trg_entitled_quiz_builder) is the real backstop
// regardless of whether this frontend check can run.
let _membershipModPromise = null;
function loadMembership() {
  if (!_membershipModPromise) {
    _membershipModPromise = import('./membership.js').catch((err) => {
      console.error('lecturer-quizzes.js: membership.js failed to load — gating fails closed:', err);
      return null;
    });
  }
  return _membershipModPromise;
}
async function canAccess(feature, opts) {
  const mod = await loadMembership();
  if (!mod) return false;
  return mod.canAccess(feature, opts);
}

const QUESTION_TYPE_LABELS = {
  mcq: 'Multiple Choice',
  short_answer: 'Short Answer',
  essay: 'Essay'
};

const QUIZ_TYPE_LABELS = {
  multiple_choice: 'Multiple Choice',
  short_answer: 'Short Answer',
  long_answer: 'Long Answer',
  mixed: 'Mixed Quiz'
};

let quizState = null;
let currentDraftId = null;
let currentPreviewMode = 'desktop';
let lastLoadedProfile = null;
// Status the quiz currently has in the database (null while it's brand new).
let loadedStatus = null;
// Set by Edit / Duplicate so the builder opens that quiz instead of a blank one.
let openForEdit = false;
// Last list that was fetched, so search / filters work without refetching.
let listCache = [];
const ALLOWED_VISIBILITY = ['institution', 'group', 'private', 'public'];

function resetQuizSession() {
  expandedQuestions.clear();
  quizState = null;
  currentDraftId = null;
  loadedStatus = null;
}

function toIsoOrNull(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Updates a quiz's status and PROVES it worked. A plain supabase update never
// throws on a database error, and Row Level Security can quietly update zero
// rows, so the old code showed "Quiz archived" even when nothing changed.
async function setQuizStatus(quizId, status, extra = {}) {
  const { data, error } = await supabase
    .from('quizzes')
    .update({ status, ...extra, updated_at: new Date().toISOString() })
    .eq('id', quizId)
    .select('id');
  if (error) throw error;
  if (!data || !data.length) throw new Error('The quiz could not be updated (no permission or it no longer exists).');
}

function validateQuiz(state, { publishing }) {
  const problems = [];
  if (publishing && !String(state.title || '').trim()) problems.push('Give the quiz a title.');
  if (!(Number(state.time_limit) >= 1)) problems.push('Time limit must be at least 1 minute.');
  if (!(Number(state.attempts_allowed) >= 1)) problems.push('Attempts allowed must be at least 1.');
  const open = toIsoOrNull(state.open_date);
  const close = toIsoOrNull(state.close_date);
  if (open && close && new Date(close) <= new Date(open)) problems.push('The close date must be after the open date.');
  if (publishing) {
    const questions = state.questions || [];
    if (!questions.length) problems.push('Add at least one question.');
    questions.forEach((q, i) => {
      const n = i + 1;
      if (!String(q.prompt || '').trim()) problems.push(`Question ${n} has no text.`);
      if (!(Number(q.points) >= 1)) problems.push(`Question ${n} needs at least 1 point.`);
      if (q.type === 'mcq') {
        const opts = q.options || [];
        if (opts.length < 2) problems.push(`Question ${n} needs at least 2 options.`);
        else if (opts.some((o) => !String(o.text || '').trim())) problems.push(`Question ${n} has an empty option.`);
        if (Number(q.correct_option) < 0 || Number(q.correct_option) >= opts.length) problems.push(`Pick the correct answer for question ${n}.`);
      }
    });
    if (!(state.target_groups || []).length) problems.push('Select at least one course group. Students only see quizzes that are sent to a group.');
  }
  return problems;
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createEmptyQuestion(type = 'mcq') {
  return {
    id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    type,
    prompt: '',
    points: type === 'mcq' ? 1 : 10,
    required: false,
    explanation: '',
    character_limit: defaultLimit(type === 'essay' ? 'essay' : 'short_answer'),
    options: type === 'mcq' ? [{ id: crypto.randomUUID ? crypto.randomUUID() : `opt-${Date.now()}-1`, text: '' }, { id: crypto.randomUUID ? crypto.randomUUID() : `opt-${Date.now()}-2`, text: '' }] : [],
    correct_option: 0,
    shuffle_options: false
  };
}

function createEmptyQuiz() {
  return {
    title: '',
    description: '',
    instructions: '',
    quiz_type: 'mixed',
    time_limit: 30,
    open_date: '',
    close_date: '',
    attempts_allowed: 1,
    allow_review: false,
    auto_grade_mcq: true,
    visibility: 'institution',
    status: 'draft',
    institution: '',
    target_groups: [],
    questions: [createEmptyQuestion('mcq')]
  };
}

function toInputValue(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const offset = date.getTimezoneOffset();
  const localDate = new Date(date.getTime() - offset * 60000);
  return localDate.toISOString().slice(0, 16);
}

function formatDateLabel(value) {
  if (!value) return 'Open date pending';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
}

function getStatusBadge(status) {
  const map = {
    draft: 'Draft',
    published: 'Published',
    archived: 'Archived',
    closed: 'Closed'
  };
  return map[status] || 'Draft';
}

function getQuestionTypeLabel(type) {
  return QUESTION_TYPE_LABELS[type] || 'Question';
}

function getQuizTypeLabel(type) {
  return QUIZ_TYPE_LABELS[type] || 'Mixed Quiz';
}

function ensureState(profile) {
  if (!quizState) {
    quizState = createEmptyQuiz();
  }
  if (profile && !quizState.institution) {
    quizState.institution = profile.institution || 'Your institution';
  }
  return quizState;
}

async function loadGroups(profile) {
  if (!profile?.id) return { groups: [], failed: false };
  const { data, error } = await supabase
    .from('groups')
    .select('id, name, course_code, is_public, is_frozen, member_count')
    .eq('created_by', profile.id)
    .order('name', { ascending: true });

  if (error) {
    console.error('Failed to load groups:', error);
    return { groups: [], failed: true };
  }
  return { groups: data || [], failed: false };
}

async function loadQuizzes(profile, status) {
  if (!profile?.institution) return [];
  const { data, error } = await supabase
    .from('quizzes')
    .select(`id, title, status, quiz_type, time_limit, open_date, close_date, created_at, quiz_questions(id), quiz_groups(group_id, groups(id, name, course_code))`)
    .eq('institution', profile.institution)
    .in('status', status === 'draft' ? ['draft'] : ['published', 'closed', 'archived'])
    .eq('is_deleted', false)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Failed to load quizzes:', error);
    return [];
  }

  return (data || []).map((quiz) => ({
    ...quiz,
    group_names: (quiz.quiz_groups || []).map((entry) => entry.groups?.name || 'Group').join(', ')
  }));
}

async function loadQuizDraft(quizId, profile) {
  if (!quizId) return null;
  const { data, error } = await supabase
    .from('quizzes')
    .select(`*, quiz_questions(*), quiz_groups(group_id)`)
    .eq('id', quizId)
    .maybeSingle();

  if (error || !data) return null;

  const questions = [...(data.quiz_questions || [])]
    .sort((a, b) => (a.question_order || 0) - (b.question_order || 0))
    .map((question) => ({
    id: question.id,
    type: question.question_type,
    prompt: question.prompt || '',
    // MCQ is always worth 1 point, no exceptions — even normalizing an
    // older saved question here, so loading one into the editor can't show
    // a stale value from before this rule existed.
    points: question.points || (question.question_type === 'mcq' ? 1 : 10),
    required: question.required || false,
    explanation: question.explanation || '',
    character_limit: clampLimit(question.character_limit, question.type),
    options: Array.isArray(question.options) ? question.options : [],
    correct_option: question.correct_option || 0,
    shuffle_options: question.shuffle_options || false
  }));

  const target_groups = (data.quiz_groups || []).map((entry) => entry.group_id).filter(Boolean);

  quizState = {
    ...createEmptyQuiz(),
    title: data.title || '',
    description: data.description || '',
    instructions: data.instructions || '',
    quiz_type: data.quiz_type || 'mixed',
    time_limit: data.time_limit || 30,
    open_date: data.open_date || '',
    close_date: data.close_date || '',
    attempts_allowed: data.attempts_allowed || 1,
    allow_review: data.allow_review || false,
    auto_grade_mcq: data.auto_grade_mcq !== false,
    visibility: data.visibility === 'group' ? 'group' : 'institution',
    status: data.status || 'draft',
    institution: data.institution || profile?.institution || 'Your institution',
    target_groups,
    questions: questions.length ? questions : [createEmptyQuestion('mcq')]
  };

  currentDraftId = quizId;
  loadedStatus = data.status || 'draft';
  quizState.__loadedFor = quizId;
  expandedQuestions.clear();
  return quizState;
}

async function saveQuiz(payload, profile, isPublishing = false) {
  // PeerLoom membership gate (spec item #14): covers draft save, draft
  // update, AND publish. The database enforces the same rule.
  if (!(await canAccess('lecturer_quiz_builder'))) {
    throw new Error('Your PeerLoom Lecturer Access is inactive. Reactivate it to create, edit, or publish quizzes.');
  }

  const problems = validateQuiz(payload, { publishing: isPublishing });
  if (problems.length) {
    const err = new Error(problems.join(' '));
    err.__plValidation = true;
    throw err;
  }

  const wasStatus = loadedStatus;
  // Saving edits must never silently change a quiz's status. A publish is
  // finished last, once the questions and groups are safely saved.
  let statusToSave;
  if (isPublishing) statusToSave = wasStatus || 'draft';
  else if (wasStatus === 'closed' || wasStatus === 'archived') statusToSave = wasStatus;
  else if (wasStatus === 'published' && payload.status === 'published') statusToSave = 'published';
  else statusToSave = 'draft';

  const visibility = ALLOWED_VISIBILITY.includes(payload.visibility) ? payload.visibility : 'institution';
  const quizPayload = {
    title: payload.title,
    description: payload.description,
    instructions: payload.instructions,
    quiz_type: payload.quiz_type,
    time_limit: payload.time_limit,
    open_date: toIsoOrNull(payload.open_date),
    close_date: toIsoOrNull(payload.close_date),
    attempts_allowed: payload.attempts_allowed,
    allow_review: !!payload.allow_review,
    auto_grade_mcq: payload.auto_grade_mcq !== false,
    visibility,
    creator_id: profile?.id || null,
    institution: profile?.institution || payload.institution || 'Your institution',
    status: statusToSave,
    updated_at: new Date().toISOString(),
    is_deleted: false
  };
  if (statusToSave === 'draft') {
    quizPayload.published_at = null;
    quizPayload.closed_at = null;
  }

  let quizId = currentDraftId;

  if (quizId) {
    const { data, error } = await supabase.from('quizzes').update(quizPayload).eq('id', quizId).select('id');
    if (error) throw error;
    if (!data || !data.length) throw new Error('This quiz could not be saved. It may have been deleted. Please reopen it from your list.');
  } else {
    const { data, error } = await supabase.from('quizzes').insert(quizPayload).select('id').single();
    if (error) throw error;
    quizId = data?.id;
    currentDraftId = quizId;
    loadedStatus = statusToSave;
  }
  if (quizState) quizState.__loadedFor = quizId;

  // Questions are saved in ONE atomic server-side step that keeps each
  // question's id. The old delete-everything-then-reinsert approach wiped
  // every student's saved answers (answers are tied to question ids) each
  // time a quiz that had attempts was edited or re-published.
  const questionRows = (payload.questions || []).map((question) => ({
    id: question.id,
    question_type: question.type,
    prompt: question.prompt,
    points: question.points,
    required: !!question.required,
    explanation: question.explanation,
    character_limit: question.type === 'mcq' ? null : clampLimit(question.character_limit, question.type),
    options: question.type === 'mcq' ? (question.options || []) : [],
    correct_option: question.correct_option || 0,
    shuffle_options: !!question.shuffle_options
  }));
  const { error: questionError } = await supabase.rpc('save_quiz_questions', { p_quiz_id: quizId, p_questions: questionRows });
  if (questionError) throw questionError;

  const { error: groupError } = await supabase.rpc('set_quiz_target_groups', {
    p_quiz_id: quizId,
    p_group_ids: payload.target_groups?.length ? payload.target_groups : [],
  });
  if (groupError) throw groupError;

  let finalStatus = statusToSave;
  if (isPublishing) {
    const publishPatch = { status: 'published', closed_at: null, updated_at: new Date().toISOString() };
    if (wasStatus !== 'published') publishPatch.published_at = new Date().toISOString();
    const { data, error } = await supabase.from('quizzes').update(publishPatch).eq('id', quizId).select('id');
    if (error) throw error;
    if (!data || !data.length) throw new Error('The quiz was saved but could not be published. Please try again.');
    finalStatus = 'published';
  }
  loadedStatus = finalStatus;
  if (quizState) quizState = { ...quizState, status: finalStatus, __loadedFor: quizId, __dirty: false };

  // Students are told once, the first time a quiz goes live, not on every re-save.
  if (isPublishing && wasStatus !== 'published' && payload.target_groups?.length) {
    try {
      await notifyGroupMembers(supabase, {
        groupIds: payload.target_groups,
        type: 'new_quiz',
        content: `New quiz available: "${payload.title || 'Untitled quiz'}"`,
        postId: quizId,
        origin: 'quiz',
        senderId: profile?.id
      });
    } catch (notifyError) {
      console.warn('Quiz published, but notifying students failed:', notifyError);
    }
  }

  return quizId;
}

async function deleteQuiz(quizId) {
  // Runs as a single atomic transaction on the database side (see
  // 202607210002_delete_quiz_cascade_rpc.sql) instead of a chain of
  // separate client-side deletes — one broken step (quiz_groups was
  // returning a 500) used to leave the quiz half-deleted and stuck.
  const { error } = await supabase.rpc('delete_quiz_cascade', { p_quiz_id: quizId });
  if (error) throw error;
}

// Which question cards are open in the editor (UI-only, never saved).
const expandedQuestions = new Set();
let previewDevice = 'desktop';
let dragKind = null;

function plural(n, one, many) { return `${n} ${n === 1 ? one : (many || `${one}s`)}`; }

function questionTotals(state) {
  const questions = state.questions || [];
  return { count: questions.length, points: questions.reduce((s, q) => s + (Number(q.points) || 0), 0) };
}

function isQuestionComplete(q) {
  if (!String(q.prompt || '').trim()) return false;
  if (!(Number(q.points) >= 1)) return false;
  if (q.type === 'mcq') {
    const opts = q.options || [];
    if (opts.length < 2 || opts.some((o) => !String(o.text || '').trim())) return false;
    if (Number(q.correct_option) < 0 || Number(q.correct_option) >= opts.length) return false;
  }
  return true;
}

// The checklist that tells a lecturer, live, what still stands between
// them and Publish (mirrors validateQuiz so the two never disagree).
const LIMIT_MIN = 50;
const LIMIT_MAX = 100000;
const defaultLimit = (type) => (type === 'essay' ? 10000 : 1000);
const LIMIT_PRESETS = {
  short_answer: [500, 1000, 2500, 5000],
  essay: [5000, 10000, 25000, 50000]
};
const clampLimit = (value, type) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return defaultLimit(type);
  return Math.max(LIMIT_MIN, Math.min(LIMIT_MAX, n));
};
// ~6 characters per English word including the space
const approxWords = (chars) => Math.max(1, Math.round(Number(chars) / 6 / 10) * 10 || Math.round(Number(chars) / 6));
const fmtNum = (n) => Number(n).toLocaleString('en-US');
const limitHint = (chars) => `About ${fmtNum(approxWords(chars))} words`;

function getReadiness(state) {
  const questions = state.questions || [];
  const open = toIsoOrNull(state.open_date);
  const close = toIsoOrNull(state.close_date);
  const scheduleOk = Number(state.time_limit) >= 1 && Number(state.attempts_allowed) >= 1 && !(open && close && new Date(close) <= new Date(open));
  const incomplete = questions.filter((q) => !isQuestionComplete(q)).length;
  return [
    { ok: !!String(state.title || '').trim(), label: 'Quiz has a title' },
    { ok: questions.length > 0, label: questions.length ? plural(questions.length, 'question') : 'Add at least one question' },
    { ok: questions.length > 0 && incomplete === 0, label: incomplete ? `${plural(incomplete, 'question')} to finish` : 'All questions complete' },
    { ok: (state.target_groups || []).length > 0, label: (state.target_groups || []).length ? `Sent to ${plural(state.target_groups.length, 'group')}` : 'Choose a course group' },
    { ok: scheduleOk, label: scheduleOk ? 'Schedule looks good' : 'Check time limit, attempts and dates' }
  ];
}

function renderReadiness(state) {
  const items = getReadiness(state);
  const done = items.filter((i) => i.ok).length;
  const totals = questionTotals(state);
  return `
    <div class="qs-ready">
      <div class="qs-ready-head">
        <strong>${done === items.length ? 'Ready to publish' : 'Before you publish'}</strong>
        <span>${done}/${items.length}</span>
      </div>
      <div class="qs-ready-bar"><span style="width:${Math.round((done / items.length) * 100)}%"></span></div>
      <ul class="qs-checklist">
        ${items.map((i) => `<li class="${i.ok ? 'ok' : ''}"><i class="fa-solid ${i.ok ? 'fa-circle-check' : 'fa-circle'}"></i><span>${escapeHtml(i.label)}</span></li>`).join('')}
      </ul>
      <p class="qs-totals"><b>${plural(totals.count, 'question')}</b> · <b>${plural(totals.points, 'point')}</b> · <b>${Number(state.time_limit) || 0} min</b></p>
    </div>`;
}

function saveStateLabel(state) {
  if (!currentDraftId) return { text: 'Not saved yet', cls: 'new' };
  return state.__dirty ? { text: 'Unsaved changes', cls: 'dirty' } : { text: 'All changes saved', cls: 'saved' };
}

function renderQuestionCard(question, index) {
  const isMcq = question.type === 'mcq';
  const open = expandedQuestions.has(question.id);
  const complete = isQuestionComplete(question);
  const pts = Number(question.points) || 0;
  const switchRow = (label, action, checked, hint = '') => `
    <div class="qs-ri"><div class="qs-ri-stack"><span class="qs-ri-label">${label}</span>${hint ? `<small>${hint}</small>` : ''}</div>
      <label class="qs-switch"><input type="checkbox" ${checked ? 'checked' : ''} data-action="${action}" data-index="${index}" aria-label="${label}"><i></i></label></div>`;

  const optionsMarkup = isMcq
    ? `
      <div class="qs-options" data-question-index="${index}">
        ${question.options.map((option, optionIndex) => `
          <div class="qs-option ${Number(question.correct_option) === optionIndex ? 'correct' : ''}" data-option-index="${optionIndex}">
            <span class="option-handle qs-grip" title="Drag to reorder"><i class="fa-solid fa-grip-vertical"></i></span>
            <label class="qs-radio" title="Mark as the correct answer">
              <input type="radio" name="correct-${index}" value="${optionIndex}" data-action="correct-option" data-index="${index}" data-option-index="${optionIndex}" aria-label="Correct answer: option ${optionIndex + 1}" ${Number(question.correct_option) === optionIndex ? 'checked' : ''}>
              <span class="qs-radio-dot"><i class="fa-solid fa-check"></i></span>
            </label>
            <input type="text" value="${escapeHtml(option.text)}" data-action="option-text" data-index="${index}" data-option-index="${optionIndex}" placeholder="Option ${optionIndex + 1}" />
            <button type="button" class="qs-icon-btn" data-action="delete-option" data-index="${index}" data-option-index="${optionIndex}" aria-label="Remove option"><i class="fa-solid fa-xmark"></i></button>
          </div>
        `).join('')}
        <button type="button" class="qs-addopt" data-action="add-option" data-index="${index}"><i class="fa-solid fa-plus"></i> Add option</button>
      </div>`
    : '';

  return `
    <article class="qs-q question-card ${open ? 'open' : ''} ${complete ? '' : 'incomplete'}" data-question-index="${index}" data-qid="${escapeHtml(question.id)}">
      <header class="qs-q-head" data-action="toggle-question" data-index="${index}">
        <span class="qs-grip qs-q-grip" title="Drag to reorder"><i class="fa-solid fa-grip-vertical"></i></span>
        <span class="qs-q-num">${index + 1}</span>
        <div class="qs-q-title">
          <strong>${escapeHtml(question.prompt ? question.prompt.slice(0, 120) : 'New question')}</strong>
          <span class="qs-q-meta">${getQuestionTypeLabel(question.type)} · ${pts} ${pts === 1 ? 'point' : 'points'}${complete ? '' : '<span class="qs-q-warn">Incomplete</span>'}</span>
        </div>
        <div class="qs-q-tools">
          <button type="button" class="qs-icon-btn" data-action="move-question-up" data-index="${index}" aria-label="Move up"><i class="fa-solid fa-arrow-up"></i></button>
          <button type="button" class="qs-icon-btn" data-action="move-question-down" data-index="${index}" aria-label="Move down"><i class="fa-solid fa-arrow-down"></i></button>
          <button type="button" class="qs-icon-btn danger" data-action="delete-question" data-index="${index}" aria-label="Delete question"><i class="fa-solid fa-trash"></i></button>
        </div>
        <i class="fa-solid fa-chevron-down qs-q-chev" aria-hidden="true"></i>
      </header>
      <div class="qs-q-body"><div class="qs-q-inner"><div class="qs-q-edit">
        <textarea class="qs-q-prompt" rows="2" data-action="question-prompt" data-index="${index}" placeholder="Write your question…" aria-label="Question">${escapeHtml(question.prompt)}</textarea>
        ${optionsMarkup}
        <div class="qs-subrows">
          <div class="qs-ri"><label for="qt-${index}">Type</label>
            <select id="qt-${index}" class="qs-sel" data-action="question-type" data-index="${index}">
              <option value="mcq" ${isMcq ? 'selected' : ''}>Multiple choice</option>
              <option value="short_answer" ${question.type === 'short_answer' ? 'selected' : ''}>Short answer</option>
              <option value="essay" ${question.type === 'essay' ? 'selected' : ''}>Essay</option>
            </select></div>
          <div class="qs-ri"><label for="qp-${index}">Points</label>
            <input id="qp-${index}" class="qs-num" type="number" min="1" value="${question.points || (isMcq ? 1 : 10)}" data-action="question-points" data-index="${index}"></div>
          ${isMcq
            ? switchRow('Shuffle options', 'shuffle-options', question.shuffle_options, 'Each student sees them in a different order.')
            : `<div class="qs-ri"><div class="qs-ri-stack"><label for="qc-${index}" class="qs-ri-label">Length limit</label><small id="qw-${index}">${limitHint(clampLimit(question.character_limit, question.type))}</small></div>
                <div class="qs-ctl"><input id="qc-${index}" class="qs-num wide" type="number" min="${LIMIT_MIN}" max="${LIMIT_MAX}" step="50" value="${clampLimit(question.character_limit, question.type)}" data-action="character-limit" data-index="${index}"><span>characters</span></div></div>
              <div class="qs-ri"><span class="qs-ri-label">Presets</span>
                <div class="qs-seg small" role="group" aria-label="Length presets">${(LIMIT_PRESETS[question.type] || LIMIT_PRESETS.short_answer).map((n) => `<button type="button" class="${clampLimit(question.character_limit, question.type) === n ? 'on' : ''}" data-action="character-limit-preset" data-index="${index}" data-value="${n}">${n >= 1000 ? `${n / 1000}k` : n}</button>`).join('')}</div></div>`}
          ${switchRow('Required', 'question-required', question.required)}
        </div>
        <textarea class="qs-q-expl" rows="1" data-action="question-explanation" data-index="${index}" placeholder="Add an explanation, shown after grading (optional)" aria-label="Explanation">${escapeHtml(question.explanation)}</textarea>
      </div></div></div>
    </article>
  `;
}

function renderPreviewBody(state) {
  const groupNames = (state.groups || []).filter((g) => (state.target_groups || []).includes(g.id)).map((g) => g.name);
  return `
    <div class="qs-pv">
      <div class="qs-pv-head">
        <h3>${escapeHtml(state.title || 'Untitled quiz')}</h3>
        ${state.description ? `<p>${escapeHtml(state.description)}</p>` : ''}
        <div class="qs-pv-meta">
          <span><i class="fa-regular fa-clock"></i> ${Number(state.time_limit) || 0} min</span>
          <span><i class="fa-solid fa-rotate-right"></i> ${plural(Number(state.attempts_allowed) || 1, 'attempt')}</span>
          <span><i class="fa-solid fa-star"></i> ${questionTotals(state).points} pts</span>
          <span><i class="fa-solid fa-users"></i> ${groupNames.length ? escapeHtml(groupNames.join(', ')) : 'No groups selected yet'}</span>
        </div>
      </div>
      ${state.instructions ? `<div class="qs-pv-note"><strong>Instructions</strong><p>${escapeHtml(state.instructions)}</p></div>` : ''}
      ${(state.questions || []).map((q, i) => `
        <section class="qs-pv-q">
          <div class="qs-pv-qtop"><strong>${i + 1}. ${escapeHtml(q.prompt || 'Question text goes here')}</strong><span>${Number(q.points) || 0} pt${Number(q.points) === 1 ? '' : 's'}</span></div>
          ${q.type === 'mcq'
            ? `<div class="qs-pv-opts">${(q.options || []).map((o) => `<label><input type="radio" disabled><span>${escapeHtml(o.text || 'Option')}</span></label>`).join('')}</div>`
            : `<div class="qs-pv-text">${q.type === 'essay' ? 'Long answer' : 'Short answer'}${q.character_limit ? ` · up to ${fmtNum(q.character_limit)} characters (about ${fmtNum(approxWords(q.character_limit))} words)` : ''}</div>`}
        </section>`).join('') || '<p class="qs-hint">No questions yet.</p>'}
    </div>`;
}

function publishOverlay(text) {
  document.querySelectorAll('body > .qs-pub').forEach((n) => n.remove());
  const el = document.createElement('div');
  el.className = 'qs-pub';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.innerHTML = `<div class="qs-pub-card">
      <div class="qs-pub-mark"><span class="qs-pub-ring"></span>
        <svg viewBox="0 0 52 52" aria-hidden="true"><circle class="qs-pub-circle" cx="26" cy="26" r="23"/><path class="qs-pub-tick" d="M15 27l8 8 14-16"/></svg></div>
      <strong class="qs-pub-text"></strong>
      <span class="qs-pub-bar"><i></i></span>
    </div>`;
  el.querySelector('.qs-pub-text').textContent = text;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  const started = Date.now();
  return {
    // keep the spinner up for at least a beat so it never flashes
    async done(label) {
      const wait = Math.max(0, 700 - (Date.now() - started));
      if (wait) await new Promise((r) => setTimeout(r, wait));
      el.classList.add('ok');
      el.querySelector('.qs-pub-text').textContent = label;
      await new Promise((r) => setTimeout(r, 850));
    },
    close() {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 260);
    }
  };
}

function renderBuilderView(container, profile, onSectionChange) {
  document.querySelectorAll('body > #qsPreview').forEach((n) => n.remove());
  const state = ensureState(profile);
  if (!state.__expandInit) {
    state.__expandInit = true;
    if ((state.questions || []).length <= 3) state.questions.forEach((q) => expandedQuestions.add(q.id));
  }
  const groups = quizState.groups || [];
  const filteredGroups = groups.filter((group) => {
    const visibilityMatch = !state.visibilityFilter
      || (state.visibilityFilter === 'public' && group.is_public)
      || (state.visibilityFilter === 'private' && !group.is_public);
    const searchMatch = !state.searchTerm || `${group.name} ${group.course_code}`.toLowerCase().includes(state.searchTerm.toLowerCase());
    return visibilityMatch && searchMatch;
  });
  const saveInfo = saveStateLabel(state);
  const statusKey = loadedStatus || 'draft';
  const isLive = loadedStatus === 'published';
  const seg = (action, current, options) => `<div class="qs-seg" role="radiogroup">${options.map(([value, label]) => `<button type="button" role="radio" aria-checked="${current === value}" class="${current === value ? 'on' : ''}" data-action="${action}" data-value="${value}">${label}</button>`).join('')}</div>`;
  const formats = [['mixed', 'Mixed'], ['multiple_choice', 'Multiple choice'], ['short_answer', 'Short answer'], ['long_answer', 'Long answer']];
  const totals = questionTotals(state);

  container.innerHTML = `
    <section class="qs">
      <div class="qs-bar">
        <button type="button" class="qs-back" data-action="open-drafts"><i class="fa-solid fa-chevron-left"></i> Quizzes</button>
        <div class="qs-bar-mid">
          <span class="qs-bar-title" id="qsBarTitle">${escapeHtml(state.title || 'Untitled quiz')}</span>
          <span class="qs-status ${statusKey}">${escapeHtml(getStatusBadge(statusKey))}</span>
        </div>
        <div class="qs-bar-end">
          <span class="qs-save-state ${saveInfo.cls}" id="qsSaveState"><i></i>${saveInfo.text}</span>
          <button type="button" class="qs-btn" data-action="save-draft">Save draft</button>
          <button type="button" class="qs-btn" data-action="preview-open"><i class="fa-regular fa-eye"></i> Preview</button>
          <button type="button" class="qs-btn primary" data-action="publish-quiz">${isLive ? 'Save &amp; republish' : 'Publish'}</button>
        </div>
      </div>

      <header class="qs-hero">
        <input class="qs-title" type="text" value="${escapeHtml(state.title)}" data-action="quiz-title" placeholder="Untitled quiz" maxlength="120" aria-label="Quiz title">
        <p class="qs-sub">Drafts stay private until you publish.</p>
      </header>

      <div class="qs-grid">
        <div class="qs-main">
          <h5 class="qs-cap"><span>Questions</span><em>${plural(totals.count, 'question')} · ${plural(totals.points, 'point')}</em></h5>
          <section class="qs-box quiz-section" id="qsQuestions">
            ${(state.questions || []).length
              ? `<div class="question-stack qs-qlist">${state.questions.map((question, index) => renderQuestionCard(question, index)).join('')}</div>`
              : '<div class="qs-qempty"><strong>No questions yet</strong>Add your first question below.</div>'}
            <div class="qs-add">
              <span>Add a question</span>
              <button type="button" data-action="add-question-mcq"><i class="fa-solid fa-plus"></i> Multiple choice</button>
              <button type="button" data-action="add-question-short"><i class="fa-solid fa-plus"></i> Short answer</button>
              <button type="button" data-action="add-question-essay"><i class="fa-solid fa-plus"></i> Essay</button>
            </div>
          </section>
        </div>

        <aside class="qs-side">
          <section class="quiz-side-card">
            <div class="qs-box" id="qsReadiness">${renderReadiness(state)}</div>
          </section>

          <section class="quiz-section">
            <h5 class="qs-cap"><span>Details</span></h5>
            <div class="qs-box">
              <div><span class="qs-fieldlabel">Description</span><textarea class="qs-area" rows="2" data-action="quiz-description" placeholder="What is this quiz about?">${escapeHtml(state.description)}</textarea></div>
              <div><span class="qs-fieldlabel">Instructions</span><textarea class="qs-area" rows="2" data-action="quiz-instructions" placeholder="Rules or tips for students">${escapeHtml(state.instructions)}</textarea></div>
            </div>
          </section>

          <section class="quiz-section">
            <h5 class="qs-cap"><span>Format</span></h5>
            <div class="qs-box" role="radiogroup" aria-label="Quiz format">
              ${formats.map(([value, label]) => `<button type="button" role="radio" aria-checked="${state.quiz_type === value}" class="qs-pick ${state.quiz_type === value ? 'on' : ''}" data-action="quiz-type-set" data-value="${value}">${label}<i class="fa-solid fa-check"></i></button>`).join('')}
            </div>
          </section>

          <section class="quiz-section">
            <h5 class="qs-cap"><span>Schedule</span></h5>
            <div class="qs-box">
              <div class="qs-ri"><label for="qsTime">Time limit</label><div class="qs-ctl"><input id="qsTime" class="qs-num" type="number" min="1" value="${state.time_limit || 30}" data-action="quiz-time-limit"><span>min</span></div></div>
              <div class="qs-ri"><label for="qsAtt">Attempts</label><input id="qsAtt" class="qs-num" type="number" min="1" value="${state.attempts_allowed || 1}" data-action="quiz-attempts"></div>
              <div class="qs-ri"><label for="qsOpen">Opens</label><input id="qsOpen" class="qs-dt" type="datetime-local" value="${toInputValue(state.open_date)}" data-action="quiz-open-date"></div>
              <div class="qs-ri"><label for="qsClose">Closes</label><input id="qsClose" class="qs-dt" type="datetime-local" value="${toInputValue(state.close_date)}" data-action="quiz-close-date"></div>
              <div class="qs-ri"><div class="qs-ri-stack"><span class="qs-ri-label">Review answers</span><small>After grading, read-only.</small></div>
                <label class="qs-switch"><input type="checkbox" data-action="quiz-allow-review" ${state.allow_review ? 'checked' : ''} aria-label="Let students review answers"><i></i></label></div>
              <div class="qs-ri"><div class="qs-ri-stack"><span class="qs-ri-label">Auto-grade multiple choice</span><small>Off: you mark answers yourself.</small></div>
                <label class="qs-switch"><input type="checkbox" data-action="quiz-auto-grade" ${state.auto_grade_mcq !== false ? 'checked' : ''} aria-label="Automatically grade multiple choice questions"><i></i></label></div>
            </div>
          </section>

          <section class="quiz-section">
            <h5 class="qs-cap"><span>Audience</span><em>${escapeHtml(profile?.institution || state.institution || '')}</em></h5>
            <div class="qs-box">
              <div class="qs-search"><i class="fa-solid fa-magnifying-glass"></i><input type="search" value="${escapeHtml(state.searchTerm || '')}" data-action="group-search-filter" placeholder="Search your groups" aria-label="Search groups"></div>
              <div class="qs-ri" style="min-height:48px">${seg('group-visibility-set', state.visibilityFilter || '', [['', 'All'], ['public', 'Public'], ['private', 'Private']])}</div>
              <div class="qs-groups">
                ${quizState.groupsLoadFailed
                  ? '<p class="qs-empty error">Could not load your course groups. Please refresh the page. If this keeps happening, your account may not have permission to see groups you created.</p>'
                  : filteredGroups.length ? filteredGroups.map((group) => `
                  <label class="qs-group ${state.target_groups.includes(group.id) ? 'selected' : ''} ${group.is_frozen ? 'disabled' : ''}" data-search="${escapeHtml(`${group.name} ${group.course_code || ''}`.toLowerCase())}">
                    <input type="checkbox" value="${group.id}" ${state.target_groups.includes(group.id) ? 'checked' : ''} ${group.is_frozen ? 'disabled' : ''} data-action="target-group">
                    <span class="qs-group-txt"><strong>${escapeHtml(group.name)}</strong><small>${escapeHtml(group.course_code || 'No course code')} · ${plural(group.member_count ?? 0, 'member')}${group.is_frozen ? ' · Frozen' : ''}</small></span>
                    <span class="qs-group-tick"><i class="fa-solid fa-check"></i></span>
                  </label>`).join('') : '<p class="qs-empty">You have not created any course groups yet. Create one from My Course Groups first.</p>'}
              </div>
            </div>
          </section>

          <section class="quiz-side-card">
            <h5 class="qs-cap"><span>Manage</span></h5>
            <div class="qs-box">
              ${isLive && state.auto_grade_mcq === false ? '<button type="button" class="qs-manage-row" data-action="autograde-now"><i class="fa-solid fa-wand-magic-sparkles"></i> Auto-grade submitted answers now</button>' : ''}
              ${isLive ? '<button type="button" class="qs-manage-row" data-action="unpublish-quiz"><i class="fa-solid fa-eye-slash"></i> Unpublish (back to draft)</button>' : ''}
              <button type="button" class="qs-manage-row" data-action="archive-quiz"><i class="fa-solid fa-box-archive"></i> Archive</button>
              <button type="button" class="qs-manage-row danger" data-action="delete-quiz"><i class="fa-solid fa-trash"></i> Delete quiz</button>
            </div>
          </section>
        </aside>
      </div>
    </section>

    <div class="qs-sheet" id="qsPreview" hidden>
      <div class="qs-sheet-card" role="dialog" aria-modal="true" aria-label="Quiz preview">
        <header>
          <strong>Student preview</strong>
          <div class="qs-seg small">
            <button type="button" data-action="preview-device" data-device="desktop" class="${previewDevice === 'desktop' ? 'on' : ''}" aria-label="Desktop"><i class="fa-solid fa-desktop"></i></button>
            <button type="button" data-action="preview-device" data-device="tablet" class="${previewDevice === 'tablet' ? 'on' : ''}" aria-label="Tablet"><i class="fa-solid fa-tablet-screen-button"></i></button>
            <button type="button" data-action="preview-device" data-device="mobile" class="${previewDevice === 'mobile' ? 'on' : ''}" aria-label="Phone"><i class="fa-solid fa-mobile-screen-button"></i></button>
          </div>
          <button type="button" class="qs-icon-btn" data-action="preview-close" aria-label="Close preview"><i class="fa-solid fa-xmark"></i></button>
        </header>
        <div class="qs-sheet-body"><div class="qs-device ${previewDevice}" id="qsDevice"></div></div>
      </div>
    </div>
  `;

  // The big title in the page fades into the toolbar once it scrolls out of view.
  try {
    const bar = container.querySelector('.qs-bar');
    const hero = container.querySelector('.qs-title');
    if (bar && hero && 'IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => bar.classList.toggle('scrolled', !entry.isIntersecting), { rootMargin: '-70px 0px 0px 0px' }).observe(hero);
    }
  } catch { /* purely cosmetic */ }

  bindBuilderEvents(container, profile, onSectionChange);
}

function renderQuizzesList(container, section, profile, onSectionChange) {
  const isDraft = section === 'draft-quizzes';
  container.innerHTML = `
    <section class="qs qs-list">
      <div class="qs-list-head">
        <div>
          <h2 class="qs-h1">${isDraft ? 'Drafts' : 'Published'}</h2>
          <p class="qs-sub">${isDraft ? 'Work in progress. Only you can see these.' : 'Live, closed and archived quizzes.'}</p>
        </div>
        <button type="button" class="qs-btn primary" data-action="open-builder"><i class="fa-solid fa-plus"></i> New quiz</button>
      </div>
      <div class="qs-toolbar">
        <div class="qs-seg">
          <button type="button" class="${isDraft ? 'on' : ''}" data-action="open-drafts">Drafts</button>
          <button type="button" class="${isDraft ? '' : 'on'}" data-action="open-published">Published</button>
        </div>
        <label class="qs-fld grow"><i class="fa-solid fa-magnifying-glass"></i><input type="search" data-action="quiz-search" placeholder="Search" aria-label="Search quizzes"></label>
        <label class="qs-fld"><select data-action="quiz-status-filter" aria-label="Filter by status">
          <option value="">All statuses</option>
          <option value="draft">Draft</option>
          <option value="published">Published</option>
          <option value="closed">Closed</option>
          <option value="archived">Archived</option>
        </select></label>
        <label class="qs-fld"><i class="fa-solid fa-users"></i><input type="text" data-action="quiz-group-filter" placeholder="Group" aria-label="Filter by group" size="10"></label>
      </div>
      <div class="qs-cards quiz-list-grid" data-quiz-list><div class="qs-skel"></div><div class="qs-skel"></div><div class="qs-skel"></div></div>
    </section>
  `;

  bindListEvents(container, section, profile, onSectionChange);
}

async function populateList(container, section, profile, onSectionChange) {
  listCache = await loadQuizzes(profile, section === 'draft-quizzes' ? 'draft' : 'published');
  renderListItems(container, section, profile, onSectionChange);
}

function renderListItems(container, section, profile, onSectionChange) {
  const list = container.querySelector('[data-quiz-list]');
  if (!list) return;
  const term = (container.querySelector('[data-action="quiz-search"]')?.value || '').trim().toLowerCase();
  const statusFilter = container.querySelector('[data-action="quiz-status-filter"]')?.value || '';
  const groupFilter = (container.querySelector('[data-action="quiz-group-filter"]')?.value || '').trim().toLowerCase();
  const quizzes = listCache.filter((quiz) => {
    if (statusFilter && quiz.status !== statusFilter) return false;
    if (term && !`${quiz.title || ''} ${quiz.description || ''}`.toLowerCase().includes(term)) return false;
    if (groupFilter && !(quiz.group_names || '').toLowerCase().includes(groupFilter)) return false;
    return true;
  });

  list.innerHTML = quizzes.length ? quizzes.map((quiz) => `
    <article class="qs-qcard">
      <div class="qs-qcard-main">
        <h4>${escapeHtml(quiz.title || 'Untitled quiz')}</h4>
        <p>${escapeHtml(quiz.description || 'No description yet.')}</p>
        <div class="qs-qcard-meta">
          <span class="qs-status ${escapeHtml(quiz.status || 'draft')}">${escapeHtml(getStatusBadge(quiz.status))}</span>
          <span><i class="fa-regular fa-circle-question"></i> ${plural(quiz.quiz_questions?.length || 0, 'question')}</span>
          <span><i class="fa-regular fa-clock"></i> ${quiz.time_limit || 30} min</span>
          <span><i class="fa-solid fa-users"></i> ${escapeHtml(quiz.group_names || 'No groups')}</span>
        </div>
      </div>
      <div class="qs-qcard-side">
        <span class="qs-qcard-date">${quiz.close_date ? `Closes ${escapeHtml(formatDateLabel(quiz.close_date))}` : (quiz.open_date ? `Opens ${escapeHtml(formatDateLabel(quiz.open_date))}` : 'No dates set')}</span>
        <div class="qs-qcard-actions">
          <button type="button" class="qs-icon-btn" data-action="duplicate-quiz" data-id="${quiz.id}" aria-label="Duplicate" title="Duplicate"><i class="fa-regular fa-copy"></i></button>
          ${quiz.status === 'archived' ? '' : `<button type="button" class="qs-icon-btn" data-action="archive-quiz" data-id="${quiz.id}" aria-label="Archive" title="Archive"><i class="fa-solid fa-box-archive"></i></button>`}
          <button type="button" class="qs-icon-btn danger" data-action="delete-quiz" data-id="${quiz.id}" aria-label="Delete" title="Delete"><i class="fa-solid fa-trash"></i></button>
        </div>
        <button type="button" class="qs-link" data-action="edit-quiz" data-id="${quiz.id}">Edit</button>
      </div>
    </article>
  `).join('') : `<div class="qs-empty-card"><i class="fa-regular fa-folder-open"></i><strong>No quizzes here yet</strong><span>${listCache.length ? 'Nothing matches your filters.' : 'Create one and it will show up here.'}</span></div>`;

  bindQuizCardEvents(container, section, profile, onSectionChange);
}

function bindQuizCardEvents(container, section, profile, onSectionChange) {
  container.querySelectorAll('[data-quiz-list] [data-action]').forEach((element) => {
    const action = element.getAttribute('data-action');
    if (action === 'view-quiz' || action === 'edit-quiz') {
      element.addEventListener('click', () => {
        currentDraftId = element.dataset.id;
        openForEdit = true;
        onSectionChange('quiz-builder');
      });
    }
    if (action === 'duplicate-quiz') {
      element.addEventListener('click', async () => {
        if (element.disabled) return;
        element.disabled = true;
        try {
          if (!(await canAccess('lecturer_quiz_builder'))) {
            throw new Error('Your PeerLoom Lecturer Access is inactive. Reactivate it to create or edit quizzes.');
          }
          const quizId = element.dataset.id;
          const { data, error } = await supabase.from('quizzes').select('*, quiz_questions(*)').eq('id', quizId).single();
          if (error) throw error;
          const { data: insertedData, error: insertError } = await supabase.from('quizzes').insert({
            title: `${data.title || 'Untitled quiz'} copy`,
            description: data.description,
            instructions: data.instructions,
            quiz_type: data.quiz_type,
            time_limit: data.time_limit,
            open_date: data.open_date,
            close_date: data.close_date,
            attempts_allowed: data.attempts_allowed,
            allow_review: data.allow_review,
            auto_grade_mcq: data.auto_grade_mcq !== false,
            visibility: data.visibility,
            institution: data.institution,
            creator_id: profile.id,
            status: 'draft',
            is_deleted: false
          }).select('id').single();
          if (insertError) throw insertError;
          // The copy needs its own questions too, otherwise it opens empty.
          const rows = [...(data.quiz_questions || [])]
            .sort((x, y) => (x.question_order || 0) - (y.question_order || 0))
            .map((q) => ({
              question_type: q.question_type, prompt: q.prompt, points: q.points, required: q.required,
              explanation: q.explanation, character_limit: q.character_limit, options: q.options,
              correct_option: q.correct_option, shuffle_options: q.shuffle_options
            }));
          if (rows.length) {
            const { error: copyError } = await supabase.rpc('save_quiz_questions', { p_quiz_id: insertedData.id, p_questions: rows });
            if (copyError) {
              // Don't leave an empty half-copy behind.
              await supabase.rpc('delete_quiz_cascade', { p_quiz_id: insertedData.id }).catch(() => {});
              throw copyError;
            }
          }
          currentDraftId = insertedData.id;
          openForEdit = true;
          onSectionChange('quiz-builder');
        } catch (error) {
          console.error(error);
          element.disabled = false;
          showLecturerNotice('Could not duplicate', error?.message || 'Something went wrong duplicating this quiz. Please try again.', 'error');
        }
      });
    }
    if (action === 'archive-quiz') {
      element.addEventListener('click', async () => {
        const confirmed = await showLecturerConfirm(
          'Archive this quiz?',
          'Students will no longer see it. It stays in your Published list with an Archived label.',
          { confirmText: 'Archive', danger: true }
        );
        if (!confirmed) return;
        try {
          await setQuizStatus(element.dataset.id, 'archived');
          populateList(container, section, profile, onSectionChange);
        } catch (error) {
          console.error(error);
          showLecturerNotice('Could not archive', error?.message || 'Something went wrong archiving this quiz. Please try again.', 'error');
        }
      });
    }
    if (action === 'delete-quiz') {
      element.addEventListener('click', async () => {
        const confirmed = await showLecturerConfirm(
          'Delete this quiz?',
          'This removes it permanently, including its questions and any student attempts and scores. This cannot be undone.',
          { confirmText: 'Delete', danger: true }
        );
        if (!confirmed) return;
        try {
          await deleteQuiz(element.dataset.id);
          if (String(currentDraftId) === String(element.dataset.id)) resetQuizSession();
          populateList(container, section, profile, onSectionChange);
        } catch (error) {
          console.error(error);
          showLecturerNotice('Could not delete', 'Something went wrong deleting this quiz. Please try again.', 'error');
        }
      });
    }
  });
}

// Scrolls straight to the question a lecturer just added and puts the
// cursor in its prompt field, so adding another question never means
// scrolling down through the whole stack to find the new (empty) card.
function focusNewestQuestion(container, index) {
  requestAnimationFrame(() => {
    const card = container.querySelector(`.question-card[data-question-index="${index}"]`);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prompt = card.querySelector('[data-action="question-prompt"]');
    if (prompt) prompt.focus({ preventScroll: true });
  });
}

// Keeps the checklist and the save indicator live while typing, without
// re-rendering the form (which would steal focus mid-word).
function refreshAside(container) {
  if (!quizState) return;
  const ready = container.querySelector('#qsReadiness');
  if (ready) ready.innerHTML = renderReadiness(quizState);
  const barTitle = container.querySelector('#qsBarTitle');
  if (barTitle) barTitle.textContent = String(quizState.title || '').trim() || 'Untitled quiz';
  const info = saveStateLabel(quizState);
  const chip = container.querySelector('#qsSaveState');
  if (chip) { chip.className = `qs-save-state ${info.cls}`; chip.innerHTML = `<i></i>${info.text}`; }
}

function bindBuilderEvents(container, profile, onSectionChange) {
  const isEdit = (patch) => Object.keys(patch).some((k) => k !== 'visibilityFilter' && k !== 'searchTerm');
  const setState = (patch) => {
    quizState = { ...quizState, ...patch, ...(isEdit(patch) ? { __dirty: true } : {}) };
    renderBuilderView(container, profile, onSectionChange);
  };

  // For plain text/number inputs: the field already shows what the user
  // typed, so re-rendering the whole builder on every keystroke only
  // destroys focus mid-word (which read as "the page refreshing").
  // This just keeps quizState in sync without touching the DOM.
  const mutateState = (patch) => {
    quizState = { ...quizState, ...patch, ...(isEdit(patch) ? { __dirty: true } : {}) };
    refreshAside(container);
  };

  container.querySelectorAll('[data-action]').forEach((element) => {
    const action = element.getAttribute('data-action');
    if (action === 'save-draft') {
      element.addEventListener('click', async () => {
        if (element.disabled) return;
        element.disabled = true;
        try {
          await saveQuiz(quizState, profile, false);
          refreshAside(container);
          element.innerHTML = '<i class="fa-solid fa-check"></i> Saved';
          setTimeout(() => {
            if (element) element.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save draft';
          }, 1200);
        } catch (error) {
          console.error('Draft save failed:', error);
          const detail = error?.message ? ` (${error.message})` : '';
          showLecturerNotice('Draft not saved', error?.__plValidation ? error.message : `Could not save your quiz draft right now${detail}. Please try again.`, 'error');
        } finally {
          element.disabled = false;
        }
      });
    }

    if (action === 'update-draft') {
      element.addEventListener('click', async () => {
        if (element.disabled) return;
        element.disabled = true;
        try {
          await saveQuiz(quizState, profile, false);
          showLecturerNotice('Draft updated', 'Your changes have been saved.', 'success');
          renderBuilderView(container, profile, onSectionChange);
        } catch (error) {
          console.error(error);
          showLecturerNotice('Update failed', error?.message || 'Could not update the draft. Please try again.', 'error');
        } finally {
          element.disabled = false;
        }
      });
    }

    if (action === 'publish-quiz') {
      element.addEventListener('click', async () => {
        if (element.disabled) return;
        element.disabled = true;
        const ov = publishOverlay(loadedStatus === 'published' ? 'Saving and republishing…' : 'Publishing your quiz…');
        try {
          await saveQuiz({ ...quizState, status: 'published' }, profile, true);
          await ov.done('Published');
          ov.close();
          showLecturerNotice('Quiz published', 'Students in the target groups can now see this quiz.', 'success');
          renderBuilderView(container, profile, onSectionChange);
        } catch (error) {
          ov.close();
          console.error(error);
          const isPermissionError = error?.message?.toLowerCase().includes('row-level security');
          showLecturerNotice(
            'Could not publish',
            isPermissionError
              ? "Your account isn't recognized as a lecturer by the database yet, so it blocked the write. Try logging out and back in — if that doesn't fix it, your profile may need its lecturer flag set manually."
              : (error?.message || 'Something went wrong publishing this quiz. Please try again.'),
            'error'
          );
        } finally {
          element.disabled = false;
        }
      });
    }

    if (action === 'archive-quiz') {
      element.addEventListener('click', async () => {
        if (!currentDraftId) {
          showLecturerNotice('Save the quiz first', 'This quiz has not been saved yet, so there is nothing to archive.', 'info');
          return;
        }
        const confirmed = await showLecturerConfirm(
          'Archive this quiz?',
          'Students will no longer see it. It stays in your Published list with an Archived label.',
          { confirmText: 'Archive', danger: true }
        );
        if (!confirmed) return;
        try {
          await setQuizStatus(currentDraftId, 'archived');
          showLecturerNotice('Quiz archived', 'It has been moved out of your active quizzes.', 'success');
          resetQuizSession();
          onSectionChange('published-quizzes');
        } catch (error) {
          console.error(error);
          showLecturerNotice('Could not archive', error?.message || 'Something went wrong archiving this quiz. Please try again.', 'error');
        }
      });
    }

    if (action === 'delete-quiz') {
      element.addEventListener('click', async () => {
        if (!currentDraftId) {
          showLecturerNotice('Nothing to delete', 'This quiz has not been saved yet. Open another section to discard it.', 'info');
          return;
        }
        const confirmed = await showLecturerConfirm(
          'Delete this quiz?',
          'This removes it permanently, including its questions and any student attempts and scores. This cannot be undone.',
          { confirmText: 'Delete', danger: true }
        );
        if (!confirmed) return;
        try {
          const wasPublished = loadedStatus === 'published';
          await deleteQuiz(currentDraftId);
          showLecturerNotice('Quiz deleted', 'It has been permanently removed.', 'success');
          resetQuizSession();
          onSectionChange(wasPublished ? 'published-quizzes' : 'draft-quizzes');
        } catch (error) {
          console.error(error);
          showLecturerNotice('Could not delete', 'Something went wrong deleting this quiz. Please try again.', 'error');
        }
      });
    }

    if (action === 'open-drafts') {
      element.addEventListener('click', () => onSectionChange('draft-quizzes'));
    }

    if (action === 'preview-open') {
      element.addEventListener('click', () => {
        const sheet = document.getElementById('qsPreview');
        const device = document.getElementById('qsDevice');
        if (!sheet || !device) return;
        device.innerHTML = renderPreviewBody(quizState);
        // Fixed overlays must live on <body>: the dashboard wraps the page in an
        // animated container, which would otherwise anchor them far below the fold.
        document.querySelectorAll('body > #qsPreview').forEach((old) => { if (old !== sheet) old.remove(); });
        if (sheet.parentElement !== document.body) document.body.appendChild(sheet);
        sheet.hidden = false;
        sheet.querySelector('[data-action="preview-close"]')?.focus();
      });
    }
    if (action === 'preview-close') {
      element.addEventListener('click', () => {
        const sheet = element.closest('#qsPreview') || document.getElementById('qsPreview');
        if (sheet) sheet.hidden = true;
      });
    }
    if (action === 'preview-device') {
      element.addEventListener('click', () => {
        previewDevice = element.dataset.device;
        const device = document.getElementById('qsDevice');
        if (device) device.className = `qs-device ${previewDevice}`;
        document.querySelectorAll('#qsPreview [data-action="preview-device"]').forEach((b) => b.classList.toggle('on', b === element));
      });
    }
    if (action === 'unpublish-quiz') {
      element.addEventListener('click', async () => {
        if (!currentDraftId) return;
        const confirmed = await showLecturerConfirm(
          'Unpublish this quiz?',
          'It goes back to your drafts and students can no longer open it. Their earlier attempts are kept.',
          { confirmText: 'Unpublish', danger: true }
        );
        if (!confirmed) return;
        try {
          await setQuizStatus(currentDraftId, 'draft', { published_at: null, closed_at: null });
          loadedStatus = 'draft';
          quizState = { ...quizState, status: 'draft' };
          showLecturerNotice('Quiz unpublished', 'It is a draft again.', 'success');
          renderBuilderView(container, profile, onSectionChange);
        } catch (error) {
          console.error(error);
          showLecturerNotice('Could not unpublish', error?.message || 'Something went wrong. Please try again.', 'error');
        }
      });
    }
    if (action === 'toggle-question') {
      element.addEventListener('click', (event) => {
        if (event.target.closest('.qs-icon-btn')) return;
        const card = element.closest('.qs-q');
        if (!card) return;
        const open = card.classList.toggle('open');
        if (open) expandedQuestions.add(card.dataset.qid); else expandedQuestions.delete(card.dataset.qid);
      });
    }
    if (action === 'quiz-type-set') {
      element.addEventListener('click', () => setState({ quiz_type: element.dataset.value }));
    }
    if (action === 'group-visibility-set') {
      element.addEventListener('click', () => setState({ visibilityFilter: element.dataset.value }));
    }

    if (action === 'quiz-title') {
      element.addEventListener('input', (event) => mutateState({ title: event.target.value }));
    }
    if (action === 'quiz-description') {
      element.addEventListener('input', (event) => mutateState({ description: event.target.value }));
    }
    if (action === 'quiz-instructions') {
      element.addEventListener('input', (event) => mutateState({ instructions: event.target.value }));
    }
    if (action === 'quiz-time-limit') {
      element.addEventListener('input', (event) => mutateState({ time_limit: Number(event.target.value || 0) }));
    }
    if (action === 'quiz-open-date') {
      element.addEventListener('change', (event) => setState({ open_date: event.target.value }));
    }
    if (action === 'quiz-close-date') {
      element.addEventListener('change', (event) => setState({ close_date: event.target.value }));
    }
    if (action === 'quiz-attempts') {
      element.addEventListener('input', (event) => mutateState({ attempts_allowed: Number(event.target.value || 1) }));
    }
    if (action === 'quiz-allow-review') {
      element.addEventListener('change', (event) => setState({ allow_review: event.target.checked }));
    }
    if (action === 'quiz-auto-grade') {
      element.addEventListener('change', (event) => setState({ auto_grade_mcq: event.target.checked }));
    }
    if (action === 'autograde-now') {
      element.addEventListener('click', async () => {
        if (element.disabled || !currentDraftId) return;
        element.disabled = true;
        const ov = publishOverlay('Grading submitted answers…');
        try {
          const { data, error } = await supabase.rpc('quiz_autograde_now', { p_quiz_id: currentDraftId });
          if (error) throw error;
          await ov.done('Graded');
          ov.close();
          showLecturerNotice('Answers graded', `${data || 0} submitted attempt${data === 1 ? '' : 's'} checked. Open Submissions to review.`, 'success');
        } catch (error) {
          ov.close();
          console.error(error);
          showLecturerNotice('Could not grade', error?.message || 'Something went wrong. Please try again.', 'error');
        } finally {
          element.disabled = false;
        }
      });
    }
    if (action === 'quiz-visibility') {
      element.addEventListener('change', (event) => setState({ visibility: event.target.value }));
    }
    if (action === 'quiz-status') {
      element.addEventListener('change', (event) => setState({ status: event.target.value }));
    }
    if (action === 'group-search-filter') {
      element.addEventListener('input', (event) => {
        mutateState({ searchTerm: event.target.value });
        const term = event.target.value.trim().toLowerCase();
        container.querySelectorAll('.qs-group[data-search]').forEach((row) => { row.hidden = !!term && !row.dataset.search.includes(term); });
      });
    }
    if (action === 'target-group') {
      element.addEventListener('change', (event) => {
        const groupId = event.target.value;
        const selected = quizState.target_groups || [];
        const next = event.target.checked ? [...selected, groupId] : selected.filter((id) => id !== groupId);
        setState({ target_groups: next });
      });
    }

    if (action === 'add-question-mcq' || action === 'add-question-short' || action === 'add-question-essay') {
      element.addEventListener('click', () => {
        const type = action === 'add-question-mcq' ? 'mcq' : action === 'add-question-short' ? 'short_answer' : 'essay';
        const fresh = createEmptyQuestion(type);
        const questions = [...(quizState.questions || []), fresh];
        expandedQuestions.add(fresh.id);
        setState({ questions });
        focusNewestQuestion(container, questions.length - 1);
      });
    }

    if (action === 'question-prompt') {
      element.addEventListener('input', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], prompt: event.target.value };
        mutateState({ questions });
        // keep the collapsed summary line and the warning in step with what is typed
        const card = event.target.closest('.qs-q');
        const headline = card?.querySelector('.qs-q-title strong');
        if (headline) headline.textContent = event.target.value.trim().slice(0, 120) || 'New question';
        card?.querySelector('.qs-q-warn')?.toggleAttribute('hidden', isQuestionComplete(questions[index]));
      });
    }
    if (action === 'question-type') {
      element.addEventListener('change', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        const nextType = event.target.value;
        const keptOptions = questions[index].options || [];
        const nextOptions = nextType !== 'mcq' ? [] : (keptOptions.length >= 2 ? keptOptions : createEmptyQuestion('mcq').options);
        questions[index] = { ...questions[index], type: nextType, points: nextType === 'mcq' ? 1 : (questions[index].points === 1 ? 10 : questions[index].points), options: nextOptions, correct_option: nextType === 'mcq' ? Math.min(Number(questions[index].correct_option) || 0, nextOptions.length - 1) : 0, character_limit: nextType === 'mcq' ? questions[index].character_limit : clampLimit(questions[index].character_limit && questions[index].type !== 'mcq' ? questions[index].character_limit : 0, nextType) };
        setState({ questions });
      });
    }
    // This radio had no data-action at all, so selecting a different
    // "correct" option only moved the native radio dot (the browser
    // handles mutual exclusivity for same-name radios on its own) without
    // ever updating quizState.questions[index].correct_option. The UI
    // looked changed; the saved quiz, and the grading that reads from it,
    // silently kept the old answer key. This is the actual fix.
    if (action === 'correct-option') {
      element.addEventListener('change', (event) => {
        const index = Number(event.target.dataset.index);
        const optionIndex = Number(event.target.dataset.optionIndex);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], correct_option: optionIndex };
        mutateState({ questions });
      });
    }
    if (action === 'question-points') {
      element.addEventListener('input', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], points: Number(event.target.value) > 0 ? Number(event.target.value) : 1 };
        mutateState({ questions });
      });
    }
    if (action === 'question-required') {
      element.addEventListener('change', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], required: event.target.checked };
        setState({ questions });
      });
    }
    if (action === 'question-explanation') {
      element.addEventListener('input', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], explanation: event.target.value };
        mutateState({ questions });
      });
    }
    if (action === 'character-limit') {
      element.addEventListener('input', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        const raw = Number(event.target.value);
        questions[index] = { ...questions[index], character_limit: Number.isFinite(raw) && raw > 0 ? raw : defaultLimit(questions[index].type) };
        mutateState({ questions });
        const hint = container.querySelector(`#qw-${index}`);
        if (hint) hint.textContent = limitHint(clampLimit(raw, questions[index].type));
      });
      element.addEventListener('change', (event) => {
        // snap to the allowed range once typing is finished
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        const value = clampLimit(event.target.value, questions[index].type);
        event.target.value = value;
        questions[index] = { ...questions[index], character_limit: value };
        setState({ questions });
      });
    }
    if (action === 'character-limit-preset') {
      element.addEventListener('click', (event) => {
        const index = Number(element.dataset.index);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], character_limit: Number(element.dataset.value) };
        setState({ questions });
      });
    }
    if (action === 'delete-question') {
      element.addEventListener('click', () => {
        const index = Number(element.dataset.index);
        const questions = [...quizState.questions];
        questions.splice(index, 1);
        setState({ questions });
      });
    }
    if (action === 'move-question-up') {
      element.addEventListener('click', () => {
        const index = Number(element.dataset.index);
        if (index <= 0) return;
        const questions = [...quizState.questions];
        [questions[index - 1], questions[index]] = [questions[index], questions[index - 1]];
        setState({ questions });
      });
    }
    if (action === 'move-question-down') {
      element.addEventListener('click', () => {
        const index = Number(element.dataset.index);
        if (index >= quizState.questions.length - 1) return;
        const questions = [...quizState.questions];
        [questions[index], questions[index + 1]] = [questions[index + 1], questions[index]];
        setState({ questions });
      });
    }
    if (action === 'add-option') {
      element.addEventListener('click', () => {
        const index = Number(element.dataset.index);
        const questions = [...quizState.questions];
        const current = questions[index];
        current.options = [...(current.options || []), { id: crypto.randomUUID ? crypto.randomUUID() : `opt-${Date.now()}-${current.options.length + 1}`, text: '' }];
        questions[index] = current;
        setState({ questions });
      });
    }
    if (action === 'delete-option') {
      element.addEventListener('click', () => {
        const index = Number(element.dataset.index);
        const optionIndex = Number(element.dataset.optionIndex);
        const questions = [...quizState.questions];
        const current = questions[index];
        // Keep the answer key pointing at the same option after one is removed.
        const oldCorrect = Number(current.correct_option) || 0;
        current.options = (current.options || []).filter((_, itemIndex) => itemIndex !== optionIndex);
        if (optionIndex < oldCorrect) current.correct_option = oldCorrect - 1;
        else if (optionIndex === oldCorrect) current.correct_option = 0;
        questions[index] = current;
        setState({ questions });
      });
    }
    if (action === 'option-text') {
      element.addEventListener('input', (event) => {
        const index = Number(event.target.dataset.index);
        const optionIndex = Number(event.target.dataset.optionIndex);
        const questions = [...quizState.questions];
        const current = questions[index];
        current.options = (current.options || []).map((option, itemIndex) => itemIndex === optionIndex ? { ...option, text: event.target.value } : option);
        questions[index] = current;
        mutateState({ questions });
      });
    }
    if (action === 'shuffle-options') {
      element.addEventListener('change', (event) => {
        const index = Number(event.target.dataset.index);
        const questions = [...quizState.questions];
        questions[index] = { ...questions[index], shuffle_options: event.target.checked };
        setState({ questions });
      });
    }
  });

  // Drag and drop. Cards and options each use their own drag "kind" so that
  // dropping an option can never be mistaken for reordering a question (the
  // events bubble), and a card is only draggable while its grip is held, so
  // selecting text inside a field still works.
  container.querySelectorAll('.qs-q').forEach((card) => {
    const grip = card.querySelector('.qs-q-grip');
    if (grip) grip.addEventListener('mousedown', () => { card.draggable = true; });
    card.addEventListener('dragstart', (event) => {
      if (event.target !== card) return;
      dragKind = 'question';
      event.dataTransfer.setData('text/plain', card.dataset.questionIndex);
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', (event) => {
      if (event.target !== card) return;
      card.draggable = false;
      card.classList.remove('dragging');
      dragKind = null;
    });
    card.addEventListener('dragover', (event) => { if (dragKind === 'question') event.preventDefault(); });
    card.addEventListener('drop', (event) => {
      if (dragKind !== 'question') return;
      event.preventDefault();
      const fromIndex = Number(event.dataTransfer.getData('text/plain'));
      const toIndex = Number(card.dataset.questionIndex);
      dragKind = null;
      if (Number.isNaN(fromIndex) || Number.isNaN(toIndex) || fromIndex === toIndex) return;
      const questions = [...quizState.questions];
      const [moved] = questions.splice(fromIndex, 1);
      questions.splice(toIndex, 0, moved);
      setState({ questions });
    });
  });

  container.querySelectorAll('.qs-option').forEach((row) => {
    const grip = row.querySelector('.qs-grip');
    if (grip) grip.addEventListener('mousedown', () => { row.draggable = true; });
    row.addEventListener('dragstart', (event) => {
      event.stopPropagation();
      dragKind = 'option';
      event.dataTransfer.setData('text/plain', `${row.dataset.optionIndex}`);
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', (event) => {
      event.stopPropagation();
      row.draggable = false;
      row.classList.remove('dragging');
      dragKind = null;
    });
    row.addEventListener('dragover', (event) => { if (dragKind === 'option') { event.preventDefault(); event.stopPropagation(); } });
    row.addEventListener('drop', (event) => {
      if (dragKind !== 'option') return;
      event.preventDefault();
      event.stopPropagation();
      dragKind = null;
      const index = Number(row.closest('[data-question-index]').dataset.questionIndex);
      const fromOptionIndex = Number(event.dataTransfer.getData('text/plain'));
      const toOptionIndex = Number(row.dataset.optionIndex);
      if (Number.isNaN(fromOptionIndex) || Number.isNaN(toOptionIndex) || fromOptionIndex === toOptionIndex) return;
      const questions = [...quizState.questions];
      const current = questions[index];
      const reordered = [...(current.options || [])];
      const order = reordered.map((_, i) => i);
      const [moved] = reordered.splice(fromOptionIndex, 1);
      reordered.splice(toOptionIndex, 0, moved);
      // Dragging options must carry the answer key with them.
      const [movedIdx] = order.splice(fromOptionIndex, 1);
      order.splice(toOptionIndex, 0, movedIdx);
      current.correct_option = Math.max(0, order.indexOf(Number(current.correct_option) || 0));
      current.options = reordered;
      questions[index] = current;
      setState({ questions });
    });
  });
}

function bindListEvents(container, section, profile, onSectionChange) {
  container.querySelectorAll('[data-action]').forEach((element) => {
    const action = element.getAttribute('data-action');
    if (action === 'open-builder') {
      element.addEventListener('click', () => {
        // "Create quiz" always starts blank; it used to reopen the last quiz.
        resetQuizSession();
        onSectionChange('quiz-builder');
      });
    }
    if (action === 'quiz-search' || action === 'quiz-group-filter') {
      element.addEventListener('input', () => renderListItems(container, section, profile, onSectionChange));
    }
    if (action === 'quiz-status-filter') {
      element.addEventListener('change', () => renderListItems(container, section, profile, onSectionChange));
    }
    if (action === 'open-drafts') {
      element.addEventListener('click', () => onSectionChange('draft-quizzes'));
    }
    if (action === 'open-published') {
      element.addEventListener('click', () => onSectionChange('published-quizzes'));
    }
  });
}

function renderEmptyState(container) {
  container.innerHTML = `
    <section class="quiz-shell">
      <div class="glass-card quiz-section empty-state-card">
        <h3>Quiz management is ready</h3>
        <p>Your lecturer workspace can now create and publish assessments with a calm, guided experience.</p>
      </div>
    </section>
  `;
}

async function renderQuizExperience(container, section, profile, onSectionChange) {
  if (!container) return;
  if (!profile) {
    renderEmptyState(container);
    return;
  }
  // Coming from another dashboard section (or the quiz lists) opens a fresh
  // quiz unless Edit/Duplicate asked for a specific one. A re-render while the
  // builder is already on screen (e.g. a language change) keeps unsaved work.
  const builderAlreadyShown = !!container.querySelector('.quiz-floating-actions');
  if (section === 'quiz-builder' && !builderAlreadyShown && !openForEdit) resetQuizSession();
  const keepUnsaved = builderAlreadyShown && quizState && quizState.__loadedFor === currentDraftId && !!currentDraftId;
  openForEdit = false;

  lastLoadedProfile = profile;
  const state = ensureState(profile);
  const groupsResult = await loadGroups(profile);
  state.groups = groupsResult.groups;
  state.groupsLoadFailed = groupsResult.failed;
  quizState = { ...state, groups: state.groups, groupsLoadFailed: state.groupsLoadFailed };

  if (section === 'quiz-builder') {
    if (currentDraftId && !keepUnsaved) {
      const groups = state.groups;
      const failed = state.groupsLoadFailed;
      const loaded = await loadQuizDraft(currentDraftId, profile);
      if (!loaded) {
        // The quiz was deleted or can't be read: start blank rather than
        // leaving the builder pointed at something that no longer exists.
        resetQuizSession();
        quizState = { ...ensureState(profile) };
        showLecturerNotice('Quiz not found', 'That quiz could not be opened. It may have been deleted. Starting a new one.', 'info');
      }
      quizState = { ...quizState, groups, groupsLoadFailed: failed };
    }
    renderBuilderView(container, profile, onSectionChange);
    return;
  }

  if (section === 'draft-quizzes' || section === 'published-quizzes') {
    renderQuizzesList(container, section, profile, onSectionChange);
    populateList(container, section, profile, onSectionChange);
    return;
  }

  renderEmptyState(container);
}

export { renderQuizExperience };