/**
 * 클레오픽 CleoPIc — 숙제 제출 서버 (Google Apps Script) · v2
 *
 * 하는 일
 *  1) 학생 녹음(WAV)을 구글 드라이브 "클레오픽 제출" 폴더에 저장
 *  2) [저장] Gemini로 영어 스크립트 + 말하기 양 지표(시간·단어 수·침묵·um)를 돌려줌 — 평가는 아직 안 함
 *  3) [제출] 문항마다 예상 레벨(IM1~AL)과 발음·구성·문법 피드백 2~4개씩을 만들어 학생에게 돌려줌
 *     · 엄격 채점: 기본 IM1, 근거가 있을 때만 올림, 애매하면 낮은 쪽, 30초 미만이면 최대 IM1
 *  4) "클레오픽 제출 기록" 시트에 모두 기록
 *  5) 선생님 결과 페이지(?id=제출ID&t=선생님키): 녹음 듣기, AI 평가, 다음 레벨 목표, 코멘트·레벨 수정
 *  6) 선생님 대시보드(?view=dash&t=선생님키): 학생별 연습 날짜, 연속 연습일, 최근 레벨
 *
 * 처음 한 번
 *  - 스크립트 속성에 GEMINI_API_KEY 넣기 (TEACHER_KEY는 setup이 자동으로 만들어요)
 *  - setup 실행 → 웹 앱으로 "새 버전" 배포
 */

const MODEL_DEFAULT = 'gemini-3.5-flash-lite';   // 스크립트 속성 GEMINI_MODEL 로 바꿀 수 있음
const MAX_B64_LENGTH = 14 * 1024 * 1024;         // 녹음 1건 최대 약 10MB
const MIN_SECONDS = 30;                           // 이보다 짧으면 최대 IM1
const LEVELS = ['IM1', 'IM2', 'IM3', 'IH', 'AL'];
const TIME_BUDGET_MS = 4.5 * 60 * 1000;           // Apps Script 6분 제한 전에 끊고 나머지는 다시 요청
const HEAD = ['제출ID', '이름', '문항', '유형', '질문', '녹음길이(초)', '스크립트', '파일ID', '상태', '최종수정', 'AI평가',
  '지표', '선생님코멘트', '선생님레벨'];
const COL = {}; HEAD.forEach((h, i) => COL[h] = i);

const PROMPT =
  "This is a Korean student's spoken English answer for an OPIc speaking test. " +
  "Transcribe exactly what the student says, word for word. " +
  "Keep grammar mistakes, repetitions and filler words (um, uh) as spoken. " +
  "Write [pause] wherever the student is silent for about 3 seconds or more. " +
  "Do not correct, translate, or summarize. If a word is unclear, write [unclear]. " +
  "If there is no speech, write [no speech]. Output only the transcript.";

/* ---------- 유형별 출제의도 (채점 기준 문서와 같은 내용) ---------- */
const TYPES = {
  intro:    { ko: '자기소개',        purpose: 'Self-introduction: brief name/basic info, then expand ONE topic (job, daily life or hobby) with a reason. Penalize a memorized-sounding list of facts.' },
  describe: { ko: '묘사',            purpose: 'Description: say what/where it is, its location, at least 2-3 concrete features, what the student does there, and how they feel. Present tense, varied adjectives and location expressions.' },
  routine:  { ko: '루틴',            purpose: 'Routine/habit: what they do, why, how often, the order of steps (first, after that, usually), and how they feel. Present tense, frequency and sequence words.' },
  exp:      { ko: '경험',            purpose: 'Past experience: when/where/who, what happened, how they dealt with it, how it ended and how they felt. Past tense kept from start to end, clear story flow.' },
  compare:  { ko: '비교·변화',       purpose: 'Comparison/change: a one-line point, the past (used to, past tense), the present (these days, present tense), reasons for the change, and their own opinion. Both past and present must be covered.' },
  rp_ask:   { ko: '롤플레이 질문하기', purpose: 'Role-play asking questions (Q11): short opener explaining the situation, then 3-4 clear and DIFFERENT questions that fit the situation (price, time, place, method), correct question word order, then a natural closing.' },
  rp_solve: { ko: '롤플레이 문제해결', purpose: 'Role-play problem solving (Q12): say who they are calling, explain the problem clearly, offer 2-3 concrete alternatives with polite forms (Could you, Would it be possible), then a polite closing.' },
  rp_exp:   { ko: '관련경험',        purpose: 'Related past experience (Q13): a real experience related to the role-play problem — when/where, what went wrong, how it was solved, result and what they learned. Past tense throughout.' },
  issue:    { ko: '사회 이슈·의견',  purpose: 'Social issue/opinion (Q15): state the issue, give a clear opinion, 2 reasons, an example or personal experience, and a conclusion. Logical paragraph with some abstract vocabulary; this type decides IH and above.' }
};

function typeKey_(label, q) {
  const s = String(label || '');
  if (/자기소개/.test(s)) return 'intro';
  if (/질문하기/.test(s)) return 'rp_ask';
  if (/문제해결|대안/.test(s)) return 'rp_solve';
  if (/관련경험/.test(s)) return 'rp_exp';
  if (/비교|변화/.test(s)) return 'compare';
  if (/이슈|의견/.test(s)) return 'issue';
  if (/루틴|습관/.test(s)) return 'routine';
  if (/경험/.test(s)) return 'exp';
  if (/묘사/.test(s)) return 'describe';
  return ({ 1: 'intro', 11: 'rp_ask', 12: 'rp_solve', 13: 'rp_exp', 14: 'compare', 15: 'issue' })[q] || 'describe';
}

function evalPrompt_(typeKey, qText, transcript, m) {
  const t = TYPES[typeKey];
  return [
    "You are Cleo, a strict and experienced OPIc speaking rater for Korean adult learners.",
    "You are given the student's recorded answer (audio) and an automatic transcript of it.",
    "Question type: " + t.ko + " — " + t.purpose,
    "Question: " + qText,
    "Transcript: " + transcript,
    "Answer length: " + m.seconds + " seconds, " + m.words + " words, " + m.pauses + " long pauses, " + m.fillers + " filler words.",
    "",
    "LEVEL — choose one of IM1, IM2, IM3, IH, AL. Be strict, never generous:",
    "- Start from IM1. Move up one step only when the answer clearly shows the next level. If unsure between two levels, choose the LOWER one.",
    "- IM1: mostly short simple sentences, repeated patterns, mostly present tense, frequent pauses.",
    "- IM2: sentences keep coming with simple connectors (and, but, so); one or two reasons or examples; frequent tense errors.",
    "- IM3: several sentences grouped like a short paragraph with reasons, examples, feelings; tense often slips in past stories; plain vocabulary.",
    "- IH: mostly paragraph-level, past/present/future mostly correct; may break down only on hard tasks.",
    "- AL: smooth paragraphs from start to end, consistent tense control, varied connectors, errors never block meaning. Only if pronunciation, structure and grammar are ALL strong.",
    "CAPS (the lowest cap that applies wins):",
    "- Does not answer the question / talks about something else → max IM1.",
    "- Mostly single simple sentences with almost no connectors → max IM2.",
    "- In a past-experience answer, past tense is wrong in half or more of the verbs → max IM2.",
    "- Only lists things, no reasons, examples or details → max IM2.",
    "- No paragraph flow (opening, development, closing) → max IM3.",
    "- 3 or more words hard to understand because of pronunciation → max IM3.",
    "- Keeps repeating the same words (very, good, so, like) → max IM3.",
    "- Any grammar error that blocks meaning → max IH.",
    "",
    "Use the audio for pronunciation. Ignore filler words when judging grammar. Never invent things the student did not say. Do not praise without evidence.",
    "",
    "Reply ONLY with JSON in exactly this shape. All explanations in Korean, one short sentence each:",
    '{"level":"IM1|IM2|IM3|IH|AL",',
    ' "summary":"출제의도 기준 한 줄 총평 (왜 이 레벨인지)",',
    ' "pron":[{"word":"학생이 실제로 말한 영어 단어나 짧은 구","tip":"어떻게 들렸고 어떻게 발음하면 되는지"}],',
    ' "structure":["출제의도 기준으로 빠진 단계나 더 말해야 할 내용"],',
    ' "grammar":[{"from":"학생이 실제로 말한 틀린 영어 문장","to":"고친 자연스러운 영어 문장","why":"왜 고쳤는지"}],',
    ' "nextGoal":"다음 레벨로 가기 위해 이 학생이 바로 바꿔야 할 한 가지 (선생님용)"}',
    "pron, structure and grammar must each have 2 to 4 items. If there are fewer than 2 real grammar mistakes, use the most unnatural sentences and make them more natural."
  ].join("\n");
}

/* ---------- 처음 한 번 실행 ---------- */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let folderId = props.getProperty('FOLDER_ID');
  if (!folderId) {
    folderId = DriveApp.createFolder('클레오픽 제출').getId();
    props.setProperty('FOLDER_ID', folderId);
  }
  if (!props.getProperty('SHEET_ID')) {
    const ss = SpreadsheetApp.create('클레오픽 제출 기록');
    const sh = ss.getSheets()[0];
    sh.setName('제출');
    sh.appendRow(HEAD);
    sh.setFrozenRows(1);
    DriveApp.getFileById(ss.getId()).moveTo(DriveApp.getFolderById(folderId));
    props.setProperty('SHEET_ID', ss.getId());
  }
  if (!props.getProperty('GEMINI_API_KEY')) Logger.log('⚠ GEMINI_API_KEY가 없어요. 프로젝트 설정 > 스크립트 속성에 추가해 주세요.');
  if (!/^[A-Za-z0-9]{8,}$/.test(props.getProperty('TEACHER_KEY') || '')) {   // 선생님 키가 없으면 자동으로 만듦 (스크립트 속성에서 바꿀 수 있음)
    props.setProperty('TEACHER_KEY', Utilities.getUuid().replace(/-/g, '').slice(0, 16));
    Logger.log('선생님 키를 새로 만들었어요. 아래 대시보드 주소를 저장해 두세요.');
  }
  ensureHead_();
  Logger.log('준비 완료');
  Logger.log('녹음 폴더: ' + DriveApp.getFolderById(folderId).getUrl());
  Logger.log('기록 시트: ' + SpreadsheetApp.openById(props.getProperty('SHEET_ID')).getUrl());
  if (props.getProperty('TEACHER_KEY')) Logger.log('대시보드: ' + ScriptApp.getService().getUrl() + '?view=dash&t=' + props.getProperty('TEACHER_KEY'));
  UrlFetchApp.fetch('https://www.google.com', { muteHttpExceptions: true });   // UrlFetch 권한 미리 받기
}

/* ---------- 학생 앱이 보내는 요청 ---------- */
function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.action === 'answer') out = saveAnswer_(req);
    else if (req.action === 'finalize') out = finalize_(req);
    else if (req.action === 'feedback') out = feedback_(req);
    else out = { ok: false, error: '알 수 없는 요청이에요.' };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// [저장] 녹음 저장 + 스크립트 + 지표. 평가는 제출할 때.
function saveAnswer_(r) {
  checkBasic_(r);
  const q = Number(r.q);
  if (!(q >= 1 && q <= 20)) throw new Error('문항 번호가 올바르지 않아요.');
  if (typeof r.data !== 'string' || !r.data.length) throw new Error('녹음 데이터가 없어요.');
  if (r.data.length > MAX_B64_LENGTH) throw new Error('녹음이 너무 길어요.');

  const folder = studentFolder_(r.sid, r.name);
  const fileName = cleanName_(r.name) + '_Q' + q + '.wav';
  const old = folder.getFilesByName(fileName);
  while (old.hasNext()) old.next().setTrashed(true);   // 다시 녹음하면 이전 파일은 휴지통으로
  const file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(r.data), 'audio/wav', fileName));

  let transcript = '';
  let warn = '';
  try {
    transcript = transcribe_(r.data, 'audio/wav');
  } catch (err) {
    warn = '스크립트를 만들지 못했어요. 녹음은 저장됐어요. (' + err.message + ')';
  }
  const metrics = metrics_(transcript, r.seconds);
  upsertRow_(r, q, transcript, file.getId(), metrics);
  return { ok: true, transcript: transcript, metrics: metrics, warn: warn };
}

// [제출] 아직 평가 안 된 문항을 평가하고 결과를 돌려줌. 시간이 모자라면 pending에 남은 문항을 알려줌 → 앱이 다시 요청.
function finalize_(r) {
  checkBasic_(r);
  const qs = (r.qs || []).map(Number).filter(n => n >= 1 && n <= 20);
  if (!qs.length) throw new Error('제출할 답변이 없어요.');
  const started = Date.now();
  const results = {};
  const pending = [];
  const failed = {};

  rowsFor_(r.sid).filter(row => qs.indexOf(row.qn) !== -1).forEach(row => {
    if (!row.evaluation && row.transcript && !/^\[no speech\]$/i.test(row.transcript)) {
      if (Date.now() - started > TIME_BUDGET_MS) { pending.push(row.qn); return; }
      try {
        const audio = Utilities.base64Encode(DriveApp.getFileById(row.fileId).getBlob().getBytes());
        row.evaluation = evaluate_(typeKey_(row.type, row.qn), row.question, row.transcript, audio, row.metrics);
        writeCells_(r.sid, row.qn, { 'AI평가': JSON.stringify(row.evaluation) });
      } catch (err) {
        failed[row.qn] = 'AI 평가를 만들지 못했어요. (' + err.message + ')';
      }
    }
    if (!row.evaluation && /^\[no speech\]$/i.test(row.transcript)) {
      row.evaluation = { level: 'IM1', summary: '말한 내용이 녹음되지 않았어요.', pron: [], structure: [], grammar: [], nextGoal: '' };
    }
    if (!row.evaluation && !row.transcript) failed[row.qn] = '스크립트가 없어서 평가하지 못했어요. 이 문항을 다시 저장해 주세요.';
    if (row.evaluation) results[row.qn] = studentView_(row.evaluation, row.metrics);
  });

  if (!pending.length) {
    withLock_(() => {
      const sh = sheet_();
      const vals = sh.getDataRange().getValues();
      for (let i = 1; i < vals.length; i++) {
        if (vals[i][COL['제출ID']] === r.sid && qs.indexOf(qNum_(vals[i][COL['문항']])) !== -1) {
          sh.getRange(i + 1, COL['상태'] + 1, 1, 2).setValues([['제출완료', new Date()]]);
        }
      }
    });
  }
  return {
    ok: true, results: results, pending: pending, failed: failed,
    link: pending.length ? '' : ScriptApp.getService().getUrl() + '?id=' + encodeURIComponent(r.sid)
  };
}

// 학생이 선생님 코멘트를 확인할 때
function feedback_(r) {
  checkBasic_(r);
  const out = {};
  rowsFor_(r.sid).forEach(row => { if (row.teacherComment) out[row.qn] = row.teacherComment; });
  return { ok: true, comments: out };
}

// 학생에게는 다음 레벨 목표(nextGoal)를 빼고 보여줌
function studentView_(e, m) {
  return { level: e.level, summary: e.summary, pron: e.pron, structure: e.structure, grammar: e.grammar, metrics: m };
}

/* ---------- 말하기 양 지표 ---------- */
function metrics_(transcript, seconds) {
  const t = String(transcript || '');
  const fillers = (t.match(/\b(um+|uh+|erm|er|hmm+|uhm)\b/gi) || []).length;
  const pauses = (t.match(/\[pause\]/gi) || []).length;
  const words = t.replace(/\[[^\]]*\]/g, ' ').replace(/\b(um+|uh+|erm|er|hmm+|uhm)\b/gi, ' ')
    .split(/\s+/).filter(w => /[A-Za-z]/.test(w)).length;
  return { seconds: Math.round(Number(seconds) || 0), words: words, pauses: pauses, fillers: fillers };
}

/* ---------- Gemini ---------- */
function transcribe_(b64, mime) {
  return gemini_([{ inline_data: { mime_type: mime, data: b64 } }, { text: PROMPT }], { temperature: 0 });
}

function gemini_(parts, config) {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY 없음');
  const model = props.getProperty('GEMINI_MODEL') || MODEL_DEFAULT;
  const res = UrlFetchApp.fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
    {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      muteHttpExceptions: true,
      payload: JSON.stringify({ contents: [{ role: 'user', parts: parts }], generationConfig: config })
    }
  );
  const json = JSON.parse(res.getContentText());
  if (res.getResponseCode() !== 200) throw new Error((json.error && json.error.message) || 'HTTP ' + res.getResponseCode());
  const out = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts) || [];
  return out.map(p => p.text || '').join('').trim();
}

function evaluate_(typeKey, qText, transcript, b64, m) {
  const parts = [];
  if (b64) parts.push({ inline_data: { mime_type: 'audio/wav', data: b64 } });
  parts.push({ text: evalPrompt_(typeKey, qText, transcript, m) });
  const raw = gemini_(parts, { temperature: 0.2, responseMimeType: 'application/json' });
  const mm = raw.match(/\{[\s\S]*\}/);
  const o = JSON.parse(mm ? mm[0] : raw);
  const list = (a, n) => (Array.isArray(a) ? a : []).map(String).filter(Boolean).slice(0, n);
  const objs = (a, n) => (Array.isArray(a) ? a : []).filter(x => x && typeof x === 'object').slice(0, n);

  let level = String(o.level || '').toUpperCase().replace(/\s/g, '');
  if (LEVELS.indexOf(level) === -1) level = 'IM1';
  let summary = String(o.summary || '').slice(0, 300);
  if (m.seconds > 0 && m.seconds < MIN_SECONDS && level !== 'IM1') {   // 30초 상한은 서버에서 한 번 더 확실히
    level = 'IM1';
    summary = '답변이 ' + MIN_SECONDS + '초보다 짧아서 IM1까지만 줄 수 있어요. ' + summary;
  }
  return {
    level: level,
    summary: summary,
    pron: objs(o.pron, 4).map(p => ({ word: String(p.word || ''), tip: String(p.tip || '') })).filter(p => p.word || p.tip),
    structure: list(o.structure, 4),
    grammar: objs(o.grammar, 4).map(c => ({ from: String(c.from || ''), to: String(c.to || ''), why: String(c.why || '') })).filter(c => c.to),
    nextGoal: String(o.nextGoal || '').slice(0, 200)
  };
}

/* ---------- 선생님 페이지 ---------- */
function doGet(e) {
  const p = (e && e.parameter) || {};
  const teacher = isTeacher_(p.t);
  if (p.view === 'dash') {
    if (!teacher) return page_('클레오픽', '<p class="muted">선생님 링크로 열어주세요.</p>');
    return dashboard_(p.t);
  }
  const sid = p.id;
  if (!sid || !/^[A-Za-z0-9]{8,40}$/.test(sid)) return page_('클레오픽', '<p class="muted">제출 링크로 열어주세요.</p>');
  const rows = rowsFor_(sid).filter(r => r.status === '제출완료');
  if (!rows.length) return page_('클레오픽', '<p class="muted">제출된 답변을 찾을 수 없어요.</p>');

  const when = Utilities.formatDate(rows[0].updated, 'Asia/Seoul', 'yyyy.MM.dd HH:mm');
  let body = '<header><h1>클레오픽 <small>CleoPIc</small></h1><p class="who">' + esc_(rows[0].name) +
    ' · ' + rows.length + '문항 · ' + when + (teacher ? ' · <a target="_top" href="' + esc_(ScriptApp.getService().getUrl() + '?view=dash&t=' + p.t) + '">대시보드</a>' : '') + '</p></header>';
  rows.forEach(r => {
    const m = r.metrics || metrics_(r.transcript, r.seconds);
    body +=
      '<section class="q">' +
      '<div class="qh"><b>' + esc_(r.q) + '</b><span class="chip">' + esc_(r.type) + '</span><span class="muted">' + fmt_(m.seconds) +
      ' · ' + m.words + '단어 · 침묵 ' + m.pauses + ' · um ' + m.fillers + '</span></div>' +
      '<p class="question" lang="en">' + esc_(r.question) + '</p>' +
      '<button class="play" data-file="' + esc_(r.fileId) + '">▶ 녹음 불러오기</button>' +
      '<div class="audio"></div>' +
      '<div class="label">답변 스크립트</div>' +
      '<p class="script" lang="en">' + (esc_(r.transcript) || '<span class="muted">(스크립트 없음)</span>') + '</p>' +
      evalHtml_(r.evaluation, r.teacherLevel, teacher) +
      (teacher ? teacherForm_(r) : (r.teacherComment ? '<div class="label">선생님 코멘트</div><p>' + esc_(r.teacherComment) + '</p>' : '')) +
      '</section>';
  });
  body +=
    '<script>' +
    'var SID=' + JSON.stringify(sid) + ',T=' + JSON.stringify(teacher ? p.t : '') + ';' +
    'document.querySelectorAll(".play").forEach(function(b){b.onclick=function(){' +
    'b.disabled=true;b.textContent="불러오는 중…";' +
    'google.script.run.withSuccessHandler(function(d){var a=document.createElement("audio");a.controls=true;a.src="data:audio/wav;base64,"+d;b.nextElementSibling.appendChild(a);b.remove();a.play();})' +
    '.withFailureHandler(function(){b.disabled=false;b.textContent="다시 시도";})' +
    '.getAudio(SID,b.dataset.file);};});' +
    'document.querySelectorAll(".tsave").forEach(function(b){b.onclick=function(){' +
    'var f=b.parentNode,c=f.querySelector("textarea").value,l=f.querySelector("select").value;b.disabled=true;b.textContent="저장 중…";' +
    'google.script.run.withSuccessHandler(function(){b.disabled=false;b.textContent="저장됨 ✓";})' +
    '.withFailureHandler(function(err){b.disabled=false;b.textContent="다시 저장";alert(err.message);})' +
    '.saveTeacher(T,SID,Number(b.dataset.q),c,l);};});' +
    '</script>';
  return page_('클레오픽 · ' + rows[0].name, body);
}

function teacherForm_(r) {
  const opts = ['<option value="">AI 레벨 그대로</option>'].concat(LEVELS.map(l =>
    '<option' + (r.teacherLevel === l ? ' selected' : '') + '>' + l + '</option>')).join('');
  return '<div class="tform"><div class="label">선생님 코멘트 · 레벨 수정</div>' +
    '<textarea rows="2" placeholder="학생에게 보일 한 줄 코멘트">' + esc_(r.teacherComment) + '</textarea>' +
    '<select>' + opts + '</select> <button class="tsave" data-q="' + r.qn + '">저장</button></div>';
}

// 결과 페이지에서 "녹음 불러오기"를 누를 때
function getAudio(sid, fileId) {
  const ok = rowsFor_(sid).some(r => r.fileId === fileId && r.status === '제출완료');
  if (!ok) throw new Error('not found');
  return Utilities.base64Encode(DriveApp.getFileById(fileId).getBlob().getBytes());
}

// 결과 페이지에서 선생님이 코멘트·레벨을 저장할 때
function saveTeacher(key, sid, q, comment, level) {
  if (!isTeacher_(key)) throw new Error('선생님 링크로 열어주세요.');
  if (!/^[A-Za-z0-9]{8,40}$/.test(String(sid))) throw new Error('제출 ID가 올바르지 않아요.');
  if (level && LEVELS.indexOf(level) === -1) throw new Error('레벨이 올바르지 않아요.');
  writeCells_(sid, Number(q), { '선생님코멘트': safe_(String(comment || '').slice(0, 500)), '선생님레벨': level || '' });
  return true;
}

function dashboard_(key) {
  const vals = sheet_().getDataRange().getValues().slice(1).filter(v => v[COL['상태']] === '제출완료');
  const byName = {};
  vals.forEach(v => {
    const name = String(v[COL['이름']]);
    const d = v[COL['최종수정']] instanceof Date ? v[COL['최종수정']] : new Date(v[COL['최종수정']]);
    const ev = parseJson_(v[COL['AI평가']]);
    const lv = v[COL['선생님레벨']] || (ev && ev.level) || '';
    (byName[name] = byName[name] || []).push({ day: Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd'), time: d.getTime(), sid: v[COL['제출ID']], lv: lv });
  });
  const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  const base = ScriptApp.getService().getUrl();
  const rows = Object.keys(byName).map(name => {
    const list = byName[name].sort((a, b) => b.time - a.time);
    const days = Array.from(new Set(list.map(x => x.day)));
    return { name: name, last: list[0], days: days, streak: streak_(days, today), count: list.length,
      levels: list.slice(0, 6).map(x => x.lv).filter(Boolean) };
  }).sort((a, b) => b.last.time - a.last.time);

  let body = '<header><h1>클레오픽 <small>대시보드</small></h1><p class="who">학생 ' + rows.length + '명 · ' + today + ' 기준</p></header>' +
    '<section class="q"><table><thead><tr><th>이름</th><th>최근 제출</th><th>연속 연습</th><th>연습한 날</th><th>제출 문항</th><th>최근 레벨 (최신 →)</th></tr></thead><tbody>';
  rows.forEach(r => {
    body += '<tr><td><a target="_top" href="' + esc_(base + '?id=' + encodeURIComponent(r.last.sid) + '&t=' + key) + '">' + esc_(r.name) + '</a></td>' +
      '<td>' + r.last.day + '</td><td>' + r.streak + '일</td><td>' + r.days.length + '일</td><td>' + r.count + '</td>' +
      '<td>' + r.levels.map(l => '<span class="lv">' + esc_(l) + '</span>').join(' ') + '</td></tr>';
  });
  body += '</tbody></table></section>';
  return page_('클레오픽 대시보드', body);
}

// 평일 기준 연속 연습일 (주말은 건너뜀). 오늘 또는 직전 평일까지 이어져 있어야 셈.
function streak_(days, today) {
  const set = {}; days.forEach(d => set[d] = true);
  const d = new Date(today + 'T12:00:00+09:00');
  const step = () => { do { d.setDate(d.getDate() - 1); } while (d.getDay() === 0 || d.getDay() === 6); };
  const key = () => Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd');
  if (!set[key()]) { step(); if (!set[key()]) return 0; }
  let n = 0;
  while (set[key()]) { n++; step(); }
  return n;
}

function evalHtml_(e, teacherLevel, teacher) {
  if (!e) return '';
  const li = a => (a || []).map(x => '<li>' + esc_(x) + '</li>').join('');
  const lv = teacherLevel
    ? '<span class="lv">' + esc_(teacherLevel) + '</span><span class="muted">(AI ' + esc_(e.level) + ' → 선생님 수정)</span> '
    : (e.level ? '<span class="lv">' + esc_(e.level) + '</span>' : '');
  let h = '<div class="label">Cleo\'s Feedback <span class="muted">(AI 평가 · 참고용)</span></div><div class="eval">';
  h += '<p class="evtop">' + lv + esc_(e.summary) + '</p>';
  if (e.pron && e.pron.length) h += '<p class="evh">① 발음</p><ul>' + e.pron.map(p => '<li><b lang="en">' + esc_(p.word) + '</b> ' + esc_(p.tip) + '</li>').join('') + '</ul>';
  const st = e.structure || e.fix || [];
  if (st.length) h += '<p class="evh">② 구성</p><ul>' + li(st) + '</ul>';
  const gr = e.grammar || e.corrections || [];
  if (gr.length) h += '<p class="evh">③ 문법</p>' + gr.map(b =>
    '<p class="bt">' + (b.from ? '<s lang="en">' + esc_(b.from) + '</s><br>' : '') + '<span lang="en">→ ' + esc_(b.to) + '</span>' +
    (b.why ? '<br><small>' + esc_(b.why) + '</small>' : '') + '</p>').join('');
  if (teacher && e.nextGoal) h += '<p class="evh">다음 레벨 목표 (선생님만 보임)</p><p>' + esc_(e.nextGoal) + '</p>';
  return h + '</div>';
}

/* ---------- 도우미 ---------- */
function isTeacher_(t) {
  const key = PropertiesService.getScriptProperties().getProperty('TEACHER_KEY') || '';
  return key.length >= 8 && String(t || '') === key;
}

function ensureHead_() {
  const sh = sheet_();
  if (sh.getRange(1, HEAD.length).getValue() !== HEAD[HEAD.length - 1]) sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]);
}

function checkBasic_(r) {
  if (!r.sid || !/^[A-Za-z0-9]{8,40}$/.test(r.sid)) throw new Error('제출 ID가 올바르지 않아요.');
  if (!r.name || !String(r.name).trim()) throw new Error('이름이 없어요.');
  r.name = String(r.name).trim().slice(0, 30);
}

function sheet_() {
  return SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID')).getSheetByName('제출');
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// 저장: 다시 녹음하면 평가·선생님 기록을 비우고 '작성중'으로
function upsertRow_(r, q, transcript, fileId, metrics) {
  withLock_(() => {
    ensureHead_();
    const sh = sheet_();
    const row = [r.sid, safe_(r.name), 'Q' + q, safe_(r.qType || ''), safe_(r.qText || ''),
      Number(r.seconds) || 0, safe_(transcript), fileId, '작성중', new Date(), '', JSON.stringify(metrics), '', ''];
    const vals = sh.getDataRange().getValues();
    for (let i = 1; i < vals.length; i++) {
      if (vals[i][COL['제출ID']] === r.sid && vals[i][COL['문항']] === 'Q' + q) {
        sh.getRange(i + 1, 1, 1, row.length).setValues([row]);
        return;
      }
    }
    sh.appendRow(row);
  });
}

function writeCells_(sid, q, cells) {
  withLock_(() => {
    const sh = sheet_();
    const vals = sh.getDataRange().getValues();
    for (let i = 1; i < vals.length; i++) {
      if (vals[i][COL['제출ID']] === sid && qNum_(vals[i][COL['문항']]) === q) {
        Object.keys(cells).forEach(h => sh.getRange(i + 1, COL[h] + 1).setValue(cells[h]));
        return;
      }
    }
    throw new Error('답변을 찾을 수 없어요.');
  });
}

function rowsFor_(sid) {
  const vals = sheet_().getDataRange().getValues();
  return vals.slice(1).filter(v => v[COL['제출ID']] === sid).map(v => ({
    name: String(v[COL['이름']]), q: v[COL['문항']], qn: qNum_(v[COL['문항']]), type: String(v[COL['유형']]),
    question: String(v[COL['질문']]), seconds: v[COL['녹음길이(초)']], transcript: String(v[COL['스크립트']]),
    fileId: v[COL['파일ID']], status: v[COL['상태']], updated: v[COL['최종수정']],
    evaluation: parseJson_(v[COL['AI평가']]), metrics: parseJson_(v[COL['지표']]),
    teacherComment: String(v[COL['선생님코멘트']] || ''), teacherLevel: String(v[COL['선생님레벨']] || '')
  })).sort((a, b) => a.qn - b.qn);
}

function studentFolder_(sid, name) {
  const root = DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty('FOLDER_ID'));
  const folderName = cleanName_(name) + '_' + sid;
  const it = root.getFoldersByName(folderName);
  return it.hasNext() ? it.next() : root.createFolder(folderName);
}

function qNum_(v) { return Number(String(v).replace(/^Q/, '')); }
function parseJson_(v) { try { return v ? JSON.parse(String(v)) : null; } catch (_) { return null; } }
function cleanName_(s) { return String(s).replace(/[\\/:*?"<>|#%]/g, '').trim() || '학생'; }
function safe_(s) { s = String(s); return /^[=+\-@]/.test(s) ? "'" + s : s; }   // 시트 수식으로 읽히지 않게
function fmt_(sec) { sec = Math.round(Number(sec) || 0); return Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2); }
function esc_(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function page_(title, body) {
  const css =
    '<style>' +
    ':root{--bg:#eef1f0;--surface:#fff;--ink:#18242a;--muted:#5b6a6f;--line:#d3dbda;--accent:#1f5f6b;--soft:#e1ebe9}' +
    '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;line-height:1.6;padding:24px 16px}' +
    'main{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:14px}a{color:var(--accent)}' +
    'h1{margin:0;font-size:2rem}h1 small{font-size:.8rem;color:var(--accent);letter-spacing:.12em;margin-left:6px}' +
    '.who{margin:4px 0 0;color:var(--muted)}' +
    '.q{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:10px;overflow-x:auto}' +
    '.qh{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.chip{font-size:.75rem;font-weight:700;padding:2px 10px;border-radius:999px;background:var(--soft);color:var(--accent)}' +
    '.question{margin:0;color:var(--muted)}.label{font-size:.78rem;font-weight:700;letter-spacing:.08em;color:var(--muted)}' +
    '.script{margin:0;border-left:3px solid var(--accent);background:var(--soft);padding:10px 14px;border-radius:0 10px 10px 0;white-space:pre-wrap}' +
    '.play,.tsave{align-self:flex-start;font:inherit;font-weight:700;padding:9px 14px;border-radius:10px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}' +
    'audio{width:100%}.muted{color:var(--muted)}' +
    '.eval{background:var(--soft);border-radius:10px;padding:12px 14px}.eval p{margin:0}.eval ul{margin:4px 0 8px;padding-left:20px}' +
    '.evtop{font-weight:700;margin-bottom:6px!important}.lv{display:inline-block;background:var(--accent);color:#fff;border-radius:6px;padding:0 8px;margin-right:8px;font-size:.85rem}' +
    '.evh{font-size:.8rem;font-weight:700;color:var(--accent);margin-top:6px!important}.bt{margin:4px 0 8px!important}.bt s{color:var(--muted)}' +
    '.tform{display:flex;flex-direction:column;gap:6px}.tform textarea,.tform select{font:inherit;padding:8px;border:1px solid var(--line);border-radius:8px}' +
    'table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);white-space:nowrap}th{font-size:.8rem;color:var(--muted)}' +
    '</style>';
  return HtmlService.createHtmlOutput(css + '<main>' + body + '</main>')
    .setTitle(title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
