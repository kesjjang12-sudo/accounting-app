// ── 장부관리 앱 Google Sheets 백업/복원 + 사업비 후보 서버 ──
// 이 파일 전체를 Google Apps Script 편집기에 붙여넣으세요.
// 배포 → 새 배포 → 웹 앱 → 액세스: 모든 사용자 → 배포

// ⚠ 아래 SECRET_KEY를 원하는 값으로 바꾸세요.
//    app.js의 ⚙ 시트설정에서 입력하는 키와 반드시 동일해야 합니다.
const SECRET_KEY = 'a4463116!';

// SMS 앱에서 보낼 secret (같게 둬도 되고, 따로 둬도 됨)
const SMS_SECRET = 'a4463116!';

// ── 서버 DB(Supabase) 직접 반영 ──
// 문자(카드승인·입금)가 오면 시트에 기록하는 동시에 서버 DB에도 넣어, 앱이 켜져 있지 않아도 모든 기기에 바로 보이게 한다.
// ⚠ [프로젝트 설정 → 스크립트 속성]에 LEDGER_PIN = 앱 비밀번호 4자리 를 넣어야 동작한다 (비밀번호를 바꾸면 여기도 바꿀 것).
const SB_URL  = 'https://lgbhyqneidldvoxwvbdh.supabase.co';
const SB_KEY  = 'sb_publishable_FNEzw7Th_V9F6fWBF1C0zQ_Tvt9JRW9';
const SB_USER = 'owner@jangbu.app';
const SB_SALT = 'jangbu-ledger-v1';

const BUSINESS_CARDS = ['롯데카드'];   // 사업용 → pending 후보 등록 (라스베가스=롯데카드 별칭)
const PERSONAL_CARDS = ['현대카드'];   // 개인용 → excluded 기록

// ── 상태 확인 + 진단용 (브라우저로 URL 접속 시) ───────────
function doGet(e) {
  const info = { success: true, message: '서버 작동중 (v3-diag)', time: new Date().toISOString() };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      info.스프레드시트연결 = '❌ 연결 안 됨 (독립형 스크립트 — 시트에 저장 불가!)';
      return respond(info);
    }
    info.스프레드시트이름 = ss.getName();
    info.시트목록 = ss.getSheets().map(function(s){ return s.getName(); });

    // sms_raw 최근 3건
    const raw = ss.getSheetByName('sms_raw');
    if (raw && raw.getLastRow() > 1) {
      const n = raw.getLastRow();
      const start = Math.max(2, n - 2);
      info.sms_raw_최근 = raw.getRange(start, 1, n - start + 1, 2).getValues();
    } else {
      info.sms_raw_최근 = '(sms_raw 비어있음 또는 없음)';
    }

    // expense_candidates 최근 3건
    const ec = ss.getSheetByName('expense_candidates');
    if (ec && ec.getLastRow() > 1) {
      const n2 = ec.getLastRow();
      const start2 = Math.max(2, n2 - 2);
      info.후보_최근 = ec.getRange(start2, 1, n2 - start2 + 1, 6).getValues();
    } else {
      info.후보_최근 = '(expense_candidates 비어있음 또는 없음)';
    }
  } catch (err) {
    info.오류 = err.message;
  }
  return respond(info);
}

// ── 진입점 ────────────────────────────────────────────────
function doPost(e) {
  try {
    const raw = (e && e.postData ? e.postData.contents : '');
    Logger.log('받은 원문(raw): ' + raw);
    const payload = parsePayload(raw);
    Logger.log('source=' + payload.source + ' / secret=' + payload.secret + ' / action=' + payload.action);

    // 1) SMS 수신 경로 (source: 'sms') — SMS_SECRET 사용
    if (payload.source === 'sms') {
      if (payload.secret !== SMS_SECRET) {
        Logger.log('→ 인증 실패: 받은 secret[' + payload.secret + '] vs 코드 SMS_SECRET[' + SMS_SECRET + ']');
        return respond({ success: false, message: '인증 실패(SMS)' });
      }
      const r = handleSms(payload);
      Logger.log('→ SMS 처리 완료');
      return r;
    }

    // 2) 그 외 — 기존 SECRET_KEY 사용
    if (payload.secretKey !== SECRET_KEY) {
      return respond({ success: false, message: '인증 실패: Secret Key가 다릅니다.' });
    }

    if (payload.action === 'ping') {
      return respond({ success: true, data: 'pong' });
    }

    if (payload.action === 'sendSalesMail') {
      if (!payload.to || !payload.subject || !payload.body) {
        return respond({ success: false, error: '수신자·제목·본문이 필요합니다.' });
      }
      GmailApp.sendEmail(String(payload.to).trim(), String(payload.subject), String(payload.body));
      return respond({ success: true, sentTo: payload.to });
    }

    if (payload.action === 'backupStorage') {
      if (!payload.data || typeof payload.data !== 'object') {
        return respond({ success: false, message: 'data 필드가 없거나 잘못된 형식입니다.' });
      }
      // 기기 간 동시 저장이 섞이지 않도록 직렬화
      var lock = LockService.getScriptLock();
      try { lock.waitLock(30000); }
      catch (lockErr) { return respond({ success: false, message: '다른 기기가 저장 중입니다. 잠시 후 자동으로 다시 시도합니다.' }); }
      try {
        var current  = loadStorage();
        var storedAt = String(current.acc_saved_at || '');
        var incoming = String(payload.data.acc_saved_at || '');
        var expect   = (payload.expectSavedAt == null) ? null : String(payload.expectSavedAt);
        // 보낸 기기가 마지막으로 본 시트 상태(expect)와 현재 시트가 다르면 → 다른 기기가 먼저 저장한 것 → 덮어쓰지 않음
        if (!payload.force && expect !== null && storedAt && storedAt !== expect && storedAt !== incoming) {
          var sm = summarizeStorage(current);
          return respond({ success: false, conflict: true, remoteSavedAt: storedAt, tx: sm.tx, last: sm.last, message: '다른 기기에서 먼저 저장했습니다.' });
        }
        var stats = storageStats(payload.data);
        if (payload.dryRun) return respond({ success: true, dryRun: true, rows: stats.rows, keys: stats.keys, chars: stats.chars });
        var mode = payload.snapshot || 'auto';   // 'auto' | 'before' | 'force' | 'none'
        if (mode === 'auto')   { try { maybeAutoSnapshot(); } catch (e1) { Logger.log('auto snapshot skipped: ' + e1); } }
        if (mode === 'before') { try { createSnapshot(); }    catch (e2) { Logger.log('before snapshot skipped: ' + e2); } }
        saveStorage(payload.data);
        if (mode === 'force')  { try { createSnapshot(); }    catch (e3) { Logger.log('force snapshot skipped: ' + e3); } }
        return respond({ success: true, count: stats.keys, rows: stats.rows, savedAt: incoming });
      } finally {
        lock.releaseLock();
      }
    }

    if (payload.action === 'restoreStorage') {
      var rdata = loadStorage();
      var rs = summarizeStorage(rdata);
      return respond({ success: true, data: rdata, savedAt: String(rdata.acc_saved_at || ''), tx: rs.tx, last: rs.last });
    }

    if (payload.action === 'getSavedAt') {
      var gdata = loadStorage();
      var gs = summarizeStorage(gdata);
      return respond({ success: true, savedAt: String(gdata.acc_saved_at || ''), updatedAt: storageUpdatedAt(), keys: Object.keys(gdata).length, tx: gs.tx, last: gs.last });
    }

    if (payload.action === 'createSnapshot') {
      return respond({ success: true, snapshot: createSnapshot() });
    }

    if (payload.action === 'listSnapshots') {
      return respond({ success: true, snapshots: listSnapshots() });
    }

    if (payload.action === 'restoreSnapshot') {
      const snapData = restoreSnapshot(payload.id);
      if (!snapData) return respond({ success: false, message: '스냅샷을 찾을 수 없습니다: ' + payload.id });
      return respond({ success: true, data: snapData });
    }

    // AI 사무실: Claude 호출 중계
    if (payload.action === 'askClaude') {
      return respond(askClaude(payload));
    }

    // 사업비 후보 API
    if (payload.action === 'getExpenseCandidates') {
      return respond({ success: true, candidates: getCandidates() });
    }
    if (payload.action === 'updateCandidateStatus') {
      return updateCandidateStatus(payload.id, payload.status);
    }

    // 입금 매칭 API
    if (payload.action === 'getDepositCandidates') {
      return respond({ success: true, deposits: getDeposits() });
    }
    if (payload.action === 'updateDepositStatus') {
      return updateDepositStatus(payload.id, payload.status);
    }

    return respond({ success: false, message: '알 수 없는 action: ' + payload.action });

  } catch (err) {
    return respond({ success: false, message: err.message });
  }
}

// ── 헬퍼: 본문 파싱 (SMS 줄바꿈으로 JSON이 깨져도 복구) ────
function parsePayload(raw) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    const obj = {};
    const s   = raw.match(/"secret"\s*:\s*"([^"]*)"/);            if (s)   obj.secret     = s[1];
    const src = raw.match(/"source"\s*:\s*"([^"]*)"/);            if (src) obj.source     = src[1];
    const act = raw.match(/"action"\s*:\s*"([^"]*)"/);            if (act) obj.action     = act[1];
    const r   = raw.match(/"receivedAt"\s*:\s*"([^"]*)"/);        if (r)   obj.receivedAt = r[1];
    const b   = raw.match(/"body"\s*:\s*"([\s\S]*?)"\s*\}\s*$/);  if (b)   obj.body       = b[1];
    return obj;
  }
}

// ── 헬퍼: JSON 응답 반환 ──────────────────────────────────
function respond(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ── 헬퍼: storage 시트 가져오기 (없으면 생성) ─────────────
function getStorageSheet() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  let   sheet = ss.getSheetByName('storage');
  if (!sheet) {
    sheet = ss.insertSheet('storage');
    sheet.getRange('A1:C1').setValues([['key', 'value', 'updatedAt']]);
    sheet.setFrozenRows(1);
    sheet.getRange('A1:C1').setFontWeight('bold');
  }
  return sheet;
}

// 구글시트 셀 1칸 최대 5만 자 → 안전하게 45,000자 단위로 청크 분할
var MAX_CELL = 45000;

// ── 저장: localStorage 데이터 → storage 시트 (큰 값 자동 청크 분할) ──
function saveStorage(data) {
  writeKvSheet(getStorageSheet(), data);
}

// ── 불러오기: storage 시트 → key/value 객체 (청크 재조립) ──
function loadStorage() {
  return readKvSheet(getStorageSheet());
}

// key/value(+청크)를 시트에 통째로 다시 기록 (전체 스냅샷이 매번 전송되므로 clear & rewrite)
function buildKvRows(data, now) {
  const rows = [];
  Object.keys(data).forEach(function (key) {
    var value = data[key];
    value = (value == null) ? '' : String(value);
    if (value.length <= MAX_CELL) {
      rows.push([key, value, now]);
    } else {
      var n = Math.ceil(value.length / MAX_CELL);
      rows.push([key, '__CHUNKED__:' + n, now]);          // 마커 행
      for (var i = 0; i < n; i++) {
        rows.push([key + '::c' + i, value.substr(i * MAX_CELL, MAX_CELL), now]);
      }
    }
  });
  return rows;
}

function storageStats(data) {
  var chars = 0;
  Object.keys(data).forEach(function (k) { chars += String(data[k] == null ? '' : data[k]).length; });
  return { keys: Object.keys(data).length, rows: buildKvRows(data, '').length, chars: chars };
}

function writeKvSheet(sheet, data) {
  const now  = new Date().toISOString();
  const rows = buildKvRows(data, now);
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, 3).clearContent();
  if (!rows.length) return;
  if (sheet.getMaxRows() < rows.length + 1) sheet.insertRowsAfter(sheet.getMaxRows(), rows.length + 1 - sheet.getMaxRows());
  // 값 칸을 '일반 텍스트'로 고정 — 시트가 날짜·숫자·수식으로 멋대로 바꿔 데이터가 깨지는 것을 방지
  sheet.getRange(2, 2, rows.length, 1).setNumberFormat('@');
  sheet.getRange(2, 1, rows.length, 3).setValues(rows);
}

function storageUpdatedAt() {
  try {
    var sheet = getStorageSheet();
    if (sheet.getLastRow() <= 1) return '';
    var v = sheet.getRange(2, 3).getValue();
    return v instanceof Date ? v.toISOString() : String(v || '');
  } catch (e) { return ''; }
}

// 거래 건수 / 가장 최근 거래일 — 어느 쪽 데이터가 최신인지 사람이 판단하기 위한 요약
function summarizeStorage(data) {
  var tx = 0, last = '';
  Object.keys(data || {}).forEach(function (k) {
    if (k.indexOf('acc_transactions') !== 0) return;
    try {
      var arr = JSON.parse(data[k]) || [];
      arr.forEach(function (t) { tx++; if (t && t.date && t.date > last) last = t.date; });
    } catch (e) {}
  });
  return { tx: tx, last: last };
}

// 시트 → key/value 객체 (청크 재조립)
function readKvSheet(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return {};
  const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  const map = {};
  values.forEach(function (row) { if (row[0]) map[row[0]] = row[1]; });

  const result = {};
  Object.keys(map).forEach(function (key) {
    if (key.indexOf('::c') > -1) return;                  // 청크 조각은 출력에서 제외
    var v = map[key];
    if (typeof v === 'string' && v.indexOf('__CHUNKED__:') === 0) {
      var n = parseInt(v.split(':')[1], 10) || 0;
      var joined = '';
      for (var i = 0; i < n; i++) joined += (map[key + '::c' + i] || '');
      result[key] = joined;
    } else {
      result[key] = v;
    }
  });
  return result;
}

// ══════════════════════════════════════════════════════════
// ── 스냅샷 (롤백용) — storage 시트를 복제해 최근 10개 보관 ──
// ══════════════════════════════════════════════════════════
var SNAP_PREFIX      = 'snap_';
var SNAP_KEEP        = 10;
var SNAP_INTERVAL_MS = 10 * 60 * 1000;   // 자동 스냅샷 최소 간격 10분

function snapshotSheets() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheets().filter(function (s) {
    return s.getName().indexOf(SNAP_PREFIX) === 0;
  });
}
function snapEpoch(name) { return parseInt(name.substring(SNAP_PREFIX.length), 10) || 0; }
function snapsByNewest() {
  return snapshotSheets().sort(function (a, b) { return snapEpoch(b.getName()) - snapEpoch(a.getName()); });
}

// 현재 storage 상태를 스냅샷으로 복제 (빈 상태는 건너뜀)
function createSnapshot() {
  const ss      = SpreadsheetApp.getActiveSpreadsheet();
  const storage = getStorageSheet();
  if (storage.getLastRow() <= 1) return '';
  const name = SNAP_PREFIX + Date.now();
  storage.copyTo(ss).setName(name);
  rotateSnapshots();
  return name;
}

// 직전 스냅샷이 10분 이상 지났을 때만 생성 (초 단위 중복 방지)
function maybeAutoSnapshot() {
  const snaps  = snapsByNewest();
  const newest = snaps.length ? snapEpoch(snaps[0].getName()) : 0;
  if (Date.now() - newest >= SNAP_INTERVAL_MS) createSnapshot();
}

// 최근 SNAP_KEEP개만 남기고 오래된 스냅샷 삭제
function rotateSnapshots() {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const snaps = snapsByNewest();
  for (var i = SNAP_KEEP; i < snaps.length; i++) ss.deleteSheet(snaps[i]);
}

function listSnapshots() {
  return snapsByNewest().map(function (sheet) {
    var epoch = snapEpoch(sheet.getName());
    var txCount = 0;
    try {
      var data = readKvSheet(sheet);
      Object.keys(data).forEach(function (k) {
        if (k.indexOf('acc_transactions') === 0) {
          try { txCount += (JSON.parse(data[k]) || []).length; } catch (e) {}
        }
      });
    } catch (e) {}
    return { id: sheet.getName(), epoch: epoch, time: new Date(epoch).toISOString(), txCount: txCount };
  });
}

function restoreSnapshot(id) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(id);
  if (!sheet) return null;
  return readKvSheet(sheet);
}

// ══════════════════════════════════════════════════════════
// ── AI 사무실: Claude(Anthropic) API 호출 중계 ────────────
// ══════════════════════════════════════════════════════════
// ⚠ Apps Script [프로젝트 설정 → 스크립트 속성]에 CLAUDE_API_KEY 추가 필요
function askClaude(payload) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('CLAUDE_API_KEY');
  if (!apiKey) return { success: false, message: 'CLAUDE_API_KEY가 설정되지 않았습니다. Apps Script 스크립트 속성에 추가하세요.' };

  const model    = payload.model || 'claude-sonnet-4-6';
  const maxTok   = payload.maxTokens || 1500;
  const system   = payload.system || '';
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (!messages.length) return { success: false, message: 'messages가 비어있습니다.' };

  const body = { model: model, max_tokens: maxTok, messages: messages };
  if (system) body.system = system;

  try {
    const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
    const code = res.getResponseCode();
    const json = JSON.parse(res.getContentText());
    if (code !== 200) {
      return { success: false, message: (json.error && json.error.message) || ('HTTP ' + code) };
    }
    const text = (json.content || []).map(function (c) { return c.text || ''; }).join('\n').trim();
    logAiOffice(payload.employee || '', system, messages, text, json.usage);
    return { success: true, text: text, usage: json.usage || null };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

// AI 사무실 로그 시트에 기록 (영구 보관)
function logAiOffice(employee, system, messages, response, usage) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName('ai_office_log');
    if (!sheet) {
      sheet = ss.insertSheet('ai_office_log');
      sheet.getRange('A1:E1').setValues([['time', 'employee', 'prompt', 'response', 'tokens']]);
      sheet.setFrozenRows(1);
    }
    const lastMsg = messages.length ? messages[messages.length - 1].content : '';
    // 이미지 블록은 로그에 남기지 않는다 (base64 폐기) — 텍스트만 기록
    const msgText = Array.isArray(lastMsg)
      ? lastMsg.filter(function (c) { return c && c.type === 'text'; }).map(function (c) { return c.text; }).join('\n')
      : String(lastMsg);
    const tok = usage ? ((usage.input_tokens || 0) + (usage.output_tokens || 0)) : '';
    sheet.appendRow([new Date().toISOString(), employee, msgText.slice(0, 5000), String(response).slice(0, 5000), tok]);
  } catch (e) {}
}

// ══════════════════════════════════════════════════════════
// ── 사업비 후보 (SMS 카드 승인 문자) ──────────────────────
// ══════════════════════════════════════════════════════════

const CANDIDATE_HEADERS = ['id','date','merchant','amount','cardType','status','suggestedCategory','receivedAt','body'];
const DEPOSIT_HEADERS   = ['id','date','depositor','amount','bank','status','receivedAt','body'];
const BANK_KW = /농협|국민|KB|신한|우리|하나|기업|IBK|카카오뱅크|토스뱅크|새마을|신협|씨티|부산|대구|경남|광주|전북|제주|우체국/;

// 입금 문자 판별 — 은행명 + '입금', 출금·카드승인 문자는 제외
function isDepositSms(body) {
  if (!/입금/.test(body)) return false;
  if (/출금|결제|승인|취소|이체수수료/.test(body)) return false;
  return BANK_KW.test(body);
}

function handleDeposit(body, receivedAt) {
  const parsed = parseDepositBody(body, receivedAt);
  const id     = [parsed.date, parsed.depositor, parsed.amount].join('|');
  const sheet  = getOrCreateSheet('deposit_candidates', DEPOSIT_HEADERS);
  const rows   = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === id) return respond({ success: true, status: 'duplicate' });
  }
  sheet.appendRow([id, parsed.date, parsed.depositor, parsed.amount, parsed.bank, 'pending', receivedAt, body]);
  const r = sheet.getLastRow();
  sheet.getRange(r, 2).setNumberFormat('@').setValue(String(parsed.date));
  cloudInsertRecord('acc_deposits', { id: id, date: parsed.date, depositor: parsed.depositor, amount: parsed.amount, bank: parsed.bank, status: 'pending', receivedAt: receivedAt, body: body });
  return respond({ success: true, status: 'deposit_pending' });
}

function parseDepositBody(body, receivedAt) {
  let date = '';
  if (isValidDate(receivedAt)) {
    date = Utilities.formatDate(new Date(receivedAt), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
  }
  // 잔액은 금액 추출에서 제외
  const cleaned  = String(body).replace(/잔액\s*[\d,]+\s*원?/g, '').replace(/누적\s*[\d,]+원/g, '');
  const amtMatch = cleaned.match(/입금\s*([\d,]+)/) || cleaned.match(/([\d,]+)\s*원/);
  const amount   = amtMatch ? parseInt(amtMatch[1].replace(/,/g, ''), 10) : 0;
  const bankMatch = String(body).match(BANK_KW);
  return {
    date: date, amount: amount,
    bank: bankMatch ? bankMatch[0] : '',
    depositor: extractDepositor(body)
  };
}

// 입금자명: "입금 500,000 홍길동" 또는 "홍길동님 입금" 형태
function extractDepositor(body) {
  const cleaned = String(body).replace(/잔액\s*[\d,]+\s*원?/g, '');
  let m = cleaned.match(/입금\s*[\d,]+\s*원?\s*([^\s\n\d]{2,20})/);
  if (m) return m[1].trim();
  m = cleaned.match(/([^\s\n\d]{2,20})\s*님?\s*입금/);
  if (m) return m[1].trim();
  return '';
}

function getDeposits() {
  const sheet = getOrCreateSheet('deposit_candidates', DEPOSIT_HEADERS);
  const rows  = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];
  const headers = rows[0];
  return rows.slice(1).map(function (r) {
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = r[i]; });
    obj.amount = Number(obj.amount) || 0;
    return obj;
  });
}

function updateDepositStatus(id, status) {
  const sheet = getOrCreateSheet('deposit_candidates', DEPOSIT_HEADERS);
  const rows  = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === id) {
      sheet.getRange(i + 1, 6).setValue(status);
      return respond({ success: true });
    }
  }
  return respond({ success: false, message: 'not found' });
}

function handleSms(payload) {
  const body       = payload.body || '';
  // receivedAt 이 유효한 날짜가 아니면(예: MacroDroid가 [time] 치환 실패) 서버 시간 사용
  const receivedAt = isValidDate(payload.receivedAt) ? payload.receivedAt : new Date().toISOString();

  Logger.log('handleSms body=' + body);

  // 원문 기록
  const raw = getOrCreateSheet('sms_raw', ['receivedAt','body']);
  raw.appendRow([receivedAt, body]);
  Logger.log('sms_raw 시트에 기록 완료 (스프레드시트: ' + SpreadsheetApp.getActiveSpreadsheet().getName() + ')');

  // 은행 입금 문자 → 미수금 매칭 후보로 분기
  if (isDepositSms(body)) {
    Logger.log('입금 문자로 판별 → deposit_candidates');
    return handleDeposit(body, receivedAt);
  }

  // 카드사 판별 (라스베가스·롯데 = 롯데카드 별칭 → 롯데카드로 정규화)
  const cardMatch = body.match(/라스베가스|롯데카드|롯데|현대카드/);
  let   cardType  = cardMatch ? cardMatch[0] : '';
  if (cardType === '라스베가스' || cardType === '롯데') cardType = '롯데카드';
  Logger.log('인식된 카드: [' + cardType + ']');

  if (PERSONAL_CARDS.indexOf(cardType) > -1) {
    appendCandidate(body, receivedAt, cardType, 'excluded');
    return respond({ success: true, status: 'excluded' });
  }
  if (BUSINESS_CARDS.indexOf(cardType) === -1) {
    return respond({ success: true, status: 'skipped' });
  }

  // 사업용 → 중복 체크 후 pending 등록
  const parsed = parseSmsBody(body, receivedAt);
  const id     = [parsed.date, parsed.merchant, parsed.amount].join('|');
  const sheet  = getOrCreateSheet('expense_candidates', CANDIDATE_HEADERS);
  const rows   = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === id) return respond({ success: true, status: 'duplicate' });
  }
  appendCandidateRow(sheet, [
    id, parsed.date, parsed.merchant, parsed.amount, cardType,
    'pending', suggestCategory(parsed.merchant), receivedAt, body
  ]);
  cloudInsertRecord('acc_expense_candidates', { id: id, date: parsed.date, merchant: parsed.merchant, amount: parsed.amount, cardType: cardType,
    status: 'pending', suggestedCategory: suggestCategory(parsed.merchant), receivedAt: receivedAt, body: body });
  return respond({ success: true, status: 'pending' });
}

function appendCandidate(body, receivedAt, cardType, status) {
  const parsed = parseSmsBody(body, receivedAt);
  const id     = [parsed.date, parsed.merchant, parsed.amount].join('|');
  const sheet  = getOrCreateSheet('expense_candidates', CANDIDATE_HEADERS);
  appendCandidateRow(sheet, [
    id, parsed.date, parsed.merchant, parsed.amount, cardType,
    status, suggestCategory(parsed.merchant), receivedAt, body
  ]);
  cloudInsertRecord('acc_expense_candidates', { id: id, date: parsed.date, merchant: parsed.merchant, amount: parsed.amount, cardType: cardType,
    status: status, suggestedCategory: suggestCategory(parsed.merchant), receivedAt: receivedAt, body: body });
}

// ══════════════════════════════════════════════════════════
// ── 서버 DB 반영 (Supabase REST) ──────────────────────────
// ══════════════════════════════════════════════════════════
function cloudDerivedPassword() {
  const pin = PropertiesService.getScriptProperties().getProperty('LEDGER_PIN');
  if (!pin) return '';
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, SB_SALT + ':' + String(pin).trim(), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}

// 앱 비밀번호로 공용 계정에 로그인해 토큰을 얻는다 (50분 캐시)
function cloudToken() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('sb_token');
  if (hit) return JSON.parse(hit);
  const pw = cloudDerivedPassword();
  if (!pw) { Logger.log('LEDGER_PIN 스크립트 속성이 없어 서버 DB 반영을 건너뜀'); return null; }
  const res = UrlFetchApp.fetch(SB_URL + '/auth/v1/token?grant_type=password', {
    method: 'post', contentType: 'application/json',
    headers: { apikey: SB_KEY },
    payload: JSON.stringify({ email: SB_USER, password: pw }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) { Logger.log('서버 로그인 실패: ' + res.getContentText().slice(0, 200)); return null; }
  const j = JSON.parse(res.getContentText());
  const tok = { access_token: j.access_token, user_id: j.user && j.user.id };
  cache.put('sb_token', JSON.stringify(tok), 3000);
  return tok;
}

// 레코드 1건 삽입. 이미 있으면(앱에서 처리·삭제한 것 포함) 건드리지 않는다.
function cloudInsertRecord(collection, data) {
  try {
    const tok = cloudToken();
    if (!tok) return false;
    const row = { user_id: tok.user_id, collection: collection, biz_id: '', id: String(data.id), data: data,
                  seq: Math.floor(Date.now() / 1000), deleted: false, device_id: 'gas' };
    const res = UrlFetchApp.fetch(SB_URL + '/rest/v1/records?on_conflict=user_id,collection,biz_id,id', {
      method: 'post', contentType: 'application/json',
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + tok.access_token, Prefer: 'resolution=ignore-duplicates,return=minimal' },
      payload: JSON.stringify([row]),
      muteHttpExceptions: true
    });
    const code = res.getResponseCode();
    if (code === 401) { CacheService.getScriptCache().remove('sb_token'); }
    if (code < 200 || code >= 300) { Logger.log('서버 DB 반영 실패 ' + code + ': ' + res.getContentText().slice(0, 200)); return false; }
    return true;
  } catch (e) {
    Logger.log('서버 DB 반영 오류: ' + e);
    return false;
  }
}

// 수동 점검용: Apps Script 편집기에서 이 함수를 실행하면 로그에 결과가 찍힌다
function testCloudConnection() {
  const tok = cloudToken();
  Logger.log(tok ? '서버 로그인 성공 (user ' + tok.user_id + ')' : '서버 로그인 실패 — LEDGER_PIN 스크립트 속성 확인');
}

// 후보 행 추가 — 날짜 칸(2열)을 텍스트로 고정해 시트의 자동 날짜변환(시각 손실) 방지
function appendCandidateRow(sheet, row) {
  sheet.appendRow(row);
  const r = sheet.getLastRow();
  sheet.getRange(r, 2).setNumberFormat('@').setValue(String(row[1]));
}

function getCandidates() {
  const sheet = getOrCreateSheet('expense_candidates', CANDIDATE_HEADERS);
  const rows  = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];
  const headers = rows[0];
  return rows.slice(1).map(r => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = r[i]; });
    obj.amount = Number(obj.amount) || 0;
    return obj;
  });
}

function updateCandidateStatus(id, status) {
  const sheet = getOrCreateSheet('expense_candidates', CANDIDATE_HEADERS);
  const rows  = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === id) {
      sheet.getRange(i + 1, 6).setValue(status); // status = 6번째 열
      return respond({ success: true });
    }
  }
  return respond({ success: false, message: 'not found' });
}

// ── SMS 파싱 ─────────────────────────────────────────────
function parseSmsBody(body, receivedAt) {
  // 날짜·시각: 문자 수신 시각(receivedAt) 기준 한국시간(KST)으로 기록
  let date = '';
  if (isValidDate(receivedAt)) {
    date = Utilities.formatDate(new Date(receivedAt), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
  } else {
    // receivedAt이 없을 때만 본문에서 날짜/시각 추출
    const d1 = body.match(/(\d{4})-(\d{2})-(\d{2})/);
    const d2 = body.match(/(\d{1,2})[\/월](\d{1,2})/);
    if (d1) {
      date = d1[0];
    } else if (d2) {
      const ref = new Date();
      date = ref.getFullYear() + '-' + ('0' + d2[1]).slice(-2) + '-' + ('0' + d2[2]).slice(-2);
    }
    const tMatch = body.match(/(\d{1,2}):(\d{2})/);
    if (date && tMatch) {
      date = date + ' ' + ('0' + tMatch[1]).slice(-2) + ':' + tMatch[2];
    }
  }

  const amtMatch = body.replace(/누적\s*[\d,]+원/g, '').match(/([\d,]+)원/);
  const amount   = amtMatch ? parseInt(amtMatch[1].replace(/,/g, ''), 10) : 0;

  const merchant = extractMerchant(body);

  return { date: date, amount: amount, merchant: merchant };
}

// 가맹점명: 카드 승인 문자의 첫 줄이 가맹점 (예: 네이버파이낸셜)
function extractMerchant(body) {
  const lines = String(body).split(/\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  const NOISE = /[\d,]+원|라스베가스|롯데카드|현대카드|승인|취소/;
  if (lines.length > 1 && lines[0] && lines[0].indexOf('[') === -1 && !NOISE.test(lines[0])) {
    return lines[0];
  }
  return body
    .replace(/\[.*?\]/g, '')
    .replace(/라스베가스|롯데카드|현대카드/g, '')
    .replace(/누적\s*[\d,]+원/g, '')
    .replace(/\d{1,4}[\/\-월]\d{1,2}[일]?(\s*\d{1,2}:\d{2})?/g, '')
    .replace(/[\d,]+원/g, '')
    .replace(/승인|취소|일시불|할부|포인트|캐시백/g, '')
    .replace(/[가-힣]\*[가-힣]/g, '')
    .replace(/[\d*]{3,}/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .split(/\s/)[0] || '(가맹점 미확인)';
}

function suggestCategory(merchant) {
  const m = merchant || '';
  if (/주유|GS칼텍스|SK에너지|현대오일|오일뱅크|S-OIL|세차/i.test(m))    return '차량유지비';
  if (/KT|SKT|LGU|통신|휴대폰|알뜰폰|인터넷/i.test(m))                    return '통신비';
  if (/마트|이마트|홈플러스|코스트코|다이소|오피스|문구/i.test(m))          return '비품구입';
  if (/식당|고기|해장|치킨|피자|카페|커피|베이커리|파리바게|스타벅/i.test(m)) return '접대비';
  if (/AWS|Google|클라우드|호스팅|도메인|GPT|구독|소프트웨어/i.test(m))     return '통신비';
  if (/병원|약국|건강/i.test(m))                                            return '복리후생비';
  return '기타경비';
}

// ── 공용 유틸 ─────────────────────────────────────────────
function isValidDate(v) {
  if (!v) return false;
  const t = new Date(v).getTime();
  return !isNaN(t);
}

function getOrCreateSheet(name, headers) {
  const ss  = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return sheet;
}
