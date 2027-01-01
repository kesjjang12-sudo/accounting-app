// ── 사업체 관리 ───────────────────────────────────────────
// 기존 데이터(prefix 없는 키) → default 사업체로 자동 마이그레이션
// 거래처/품목은 공유 키 그대로 유지, 거래내역/회사정보/견적만 사업체별 분리
(function migrateOldData() {
  if (localStorage.getItem('_biz_migrated')) return;
  ['acc_transactions','acc_company','acc_quotes'].forEach(k => {
    const old = localStorage.getItem(k);
    if (old && !localStorage.getItem(k + '__default')) {
      localStorage.setItem(k + '__default', old);
    }
  });
  localStorage.setItem('_biz_migrated', '1');
})();

let businesses   = JSON.parse(localStorage.getItem('acc_businesses') || '[{"id":"default","name":"기본 사업체"}]');
let currentBizId = localStorage.getItem('acc_current_biz') || 'default';

function saveBusinesses() { localStorage.setItem('acc_businesses', JSON.stringify(businesses)); cloudQueue('acc_businesses'); }
function saveCurrentBiz() { localStorage.setItem('acc_current_biz', currentBizId); }
function bizKey(key)      { return key + '__' + currentBizId; }

// ── Storage ──────────────────────────────────────────────
const DB = {
  load(key, fallback = '[]') {
    try { return JSON.parse(localStorage.getItem(bizKey(key)) || fallback); } catch { return JSON.parse(fallback); }
  },
  save(key, data) { localStorage.setItem(bizKey(key), JSON.stringify(data)); cloudQueue(bizKey(key)); }
};

// 거래처·품목은 사업체 공통 (prefix 없음), 나머지는 사업체별
const DBshared = {
  load(key, fallback = '[]') {
    try { return JSON.parse(localStorage.getItem(key) || fallback); } catch { return JSON.parse(fallback); }
  },
  save(key, data) { localStorage.setItem(key, JSON.stringify(data)); cloudQueue(key); }
};

// ── 클라우드 동기화 (Supabase) — 모든 기기가 같은 서버 데이터를 읽고 쓴다 ──────
// 저장은 레코드(거래 1건) 단위로 서버에 반영되고, 다른 기기의 변경은 실시간/주기 확인으로 받아온다.
// localStorage는 화면용 캐시일 뿐이며 로그인 상태에서는 서버가 항상 기준이다.
const SB_URL = 'https://lgbhyqneidldvoxwvbdh.supabase.co';
const SB_KEY = 'sb_publishable_FNEzw7Th_V9F6fWBF1C0zQ_Tvt9JRW9';
const CLOUD_LOCAL_ONLY = new Set(['acc_current_biz', 'acc_sheets_url', 'acc_sheets_key', 'acc_last_backup_at', 'acc_last_backup_ok', 'acc_saved_at']);
const CLOUD_RECORD_COLLECTIONS = ['acc_transactions', 'acc_vendors', 'acc_items', 'acc_quotes', 'acc_recurring', 'acc_expense_candidates', 'acc_deposits'];
const CLOUD_DEVICE_ID = (() => { let d = localStorage.getItem('ledger_device_id'); if (!d) { d = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem('ledger_device_id', d); } return d; })();

let sb = null, cloudUser = null, cloudReady = false, cloudBusy = false, cloudErr = '';
let _cloudShadow = {}, _cloudDirty = new Set(), _cloudFlushTimer = null, _cloudPullTimer = null, _cloudPollTimer = null, _cloudRenderPending = false, _cloudChannel = null, _cloudLastSeen = '';

function cloudKeyInfo(fullKey) {
  const m = fullKey.match(/^(.*?)(?:__(.+))?$/);
  const base = m[1], biz = m[2] || '';
  if (CLOUD_RECORD_COLLECTIONS.includes(base)) return { kind: 'records', collection: base, biz };
  return { kind: 'kv', key: fullKey };
}
function cloudFullKey(collection, biz) { return biz ? collection + '__' + biz : collection; }
function cloudSyncableKeys() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('acc_') && !CLOUD_LOCAL_ONLY.has(k)) out.push(k); }
  return out;
}
function cloudParse(str) { try { return JSON.parse(str); } catch { return str; } }
function cloudSaveDirtyList() { try { localStorage.setItem('ledger_cloud_dirty', JSON.stringify([..._cloudDirty])); } catch {} }

// DB.save/DBshared.save에서 호출 — 바뀐 키를 모아 잠시 후 서버로 보낸다
function cloudQueue(fullKey) {
  if (!cloudUser || CLOUD_LOCAL_ONLY.has(fullKey) || !fullKey.startsWith('acc_')) return;
  _cloudDirty.add(fullKey);
  cloudSaveDirtyList();
  clearTimeout(_cloudFlushTimer);
  _cloudFlushTimer = setTimeout(cloudFlush, 700);
}
function cloudMarkAllDirty() {
  if (!cloudUser) return;
  try { localStorage.setItem('ledger_cloud_dirty', JSON.stringify(['*'])); } catch {}
}

async function cloudFlush() {
  if (!cloudUser || !cloudReady || cloudBusy || !_cloudDirty.size) return;
  cloudBusy = true;
  const keys = [..._cloudDirty];
  try {
    for (const k of keys) { await cloudPushKey(k); _cloudDirty.delete(k); }
    cloudSaveDirtyList();
    cloudErr = '';
    localStorage.setItem('ledger_cloud_last', new Date().toISOString());
  } catch (e) {
    cloudErr = e.message || String(e);
    setTimeout(cloudFlush, 8000);
  } finally {
    cloudBusy = false;
    renderCloudStatus();
    if (_cloudDirty.size && !cloudErr) { clearTimeout(_cloudFlushTimer); _cloudFlushTimer = setTimeout(cloudFlush, 300); }
  }
}

async function cloudPushKey(fullKey, opts = {}) {
  const info = cloudKeyInfo(fullKey);
  const raw = localStorage.getItem(fullKey);
  if (info.kind === 'kv') {
    const { error } = await sb.from('kv').upsert({ user_id: cloudUser.id, key: fullKey, value: raw == null ? null : cloudParse(raw), device_id: CLOUD_DEVICE_ID }, { onConflict: 'user_id,key' });
    if (error) throw new Error('kv ' + fullKey + ': ' + error.message);
    _cloudShadow[fullKey] = raw;
    return;
  }
  let arr = cloudParse(raw || '[]');
  if (!Array.isArray(arr)) arr = [];
  let changedLocal = false;
  arr.forEach(r => { if (r && typeof r === 'object' && !r.id) { r.id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); changedLocal = true; } });
  if (changedLocal) localStorage.setItem(fullKey, JSON.stringify(arr));
  const prev = _cloudShadow[fullKey] instanceof Map ? _cloudShadow[fullKey] : new Map();
  const next = new Map();
  const ups = [];
  arr.forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    const j = JSON.stringify(r);
    next.set(String(r.id), j);
    if (opts.full || prev.get(String(r.id)) !== j) ups.push({ user_id: cloudUser.id, collection: info.collection, biz_id: info.biz, id: String(r.id), data: r, seq: i, deleted: false, device_id: CLOUD_DEVICE_ID });
  });
  let gone = [...prev.keys()].filter(id => !next.has(id));
  if (opts.reconcileIds) gone = gone.concat(opts.reconcileIds.filter(id => !next.has(id) && !gone.includes(id)));
  for (let i = 0; i < ups.length; i += 200) {
    const { error } = await sb.from('records').upsert(ups.slice(i, i + 200), { onConflict: 'user_id,collection,biz_id,id' });
    if (error) throw new Error(info.collection + ': ' + error.message);
  }
  for (let i = 0; i < gone.length; i += 200) {
    const { error } = await sb.from('records').update({ deleted: true, device_id: CLOUD_DEVICE_ID }).eq('user_id', cloudUser.id).eq('collection', info.collection).eq('biz_id', info.biz).in('id', gone.slice(i, i + 200));
    if (error) throw new Error(info.collection + ' 삭제: ' + error.message);
  }
  _cloudShadow[fullKey] = next;
}

// 서버의 전체 데이터를 받아 이 기기 캐시를 교체
async function cloudPull(opts = {}) {
  if (!cloudUser) return false;
  const [recs, kvs] = await Promise.all([
    sb.from('records').select('collection,biz_id,id,data,seq,updated_at').eq('user_id', cloudUser.id).eq('deleted', false).order('seq').limit(20000),
    sb.from('kv').select('key,value,updated_at').eq('user_id', cloudUser.id)
  ]);
  if (recs.error) throw new Error(recs.error.message);
  if (kvs.error) throw new Error(kvs.error.message);
  const byKey = {};
  recs.data.forEach(r => { const k = cloudFullKey(r.collection, r.biz_id); (byKey[k] = byKey[k] || []).push(r); });
  const serverKeys = new Set([...Object.keys(byKey), ...kvs.data.map(k => k.key)]);
  const serverEmpty = !recs.data.length;
  if (opts.probe) return { serverEmpty, records: recs.data.length, kv: kvs.data.length };

  if (!opts.keepLocal) {
    const cur = _collectAccStorage();
    try { localStorage.setItem('ledger_prev_local', JSON.stringify({ at: new Date().toISOString(), storage: cur })); } catch {}
    Object.keys(cur).forEach(k => { if (!CLOUD_LOCAL_ONLY.has(k) && !serverKeys.has(k)) localStorage.removeItem(k); });
  }
  const shadow = {};
  Object.entries(byKey).forEach(([k, rows]) => {
    rows.sort((a, b) => (a.seq - b.seq) || a.updated_at.localeCompare(b.updated_at));
    const arr = rows.map(r => r.data);
    localStorage.setItem(k, JSON.stringify(arr));
    shadow[k] = new Map(arr.map(r => [String(r.id), JSON.stringify(r)]));
  });
  kvs.data.forEach(r => { const v = (r.value != null && typeof r.value === 'object') ? JSON.stringify(r.value) : (r.value == null ? '' : String(r.value)); localStorage.setItem(r.key, v); shadow[r.key] = v; });
  _cloudShadow = shadow;
  let seen = '';
  recs.data.concat(kvs.data).forEach(r => { if (r.updated_at > seen) seen = r.updated_at; });
  _cloudLastSeen = seen;
  localStorage.setItem('ledger_cloud_last', new Date().toISOString());
  if (!businesses.length || !businesses.find(b => b.id === currentBizId)) { currentBizId = 'default'; saveCurrentBiz(); }
  reloadGlobalsFromLocal();
  cloudApplyRender();
  return { serverEmpty };
}

function cloudApplyRender() {
  const modalOpen = !document.getElementById('modal-overlay').classList.contains('hidden');
  if (modalOpen || currentPage === 'docs') { _cloudRenderPending = true; if (currentPage === 'docs' && !modalOpen) showSheetsBackupStatus('☁ 새 데이터 수신 — 다른 화면으로 이동하면 반영됩니다', 'success'); return; }
  renderSidebarBiz();
  if (currentPage === 'tax') {
    const vals = {};
    document.querySelectorAll('#page-tax input, #page-tax select').forEach(el => { if (el.id) vals[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
    render('tax');
    Object.entries(vals).forEach(([id, v]) => { const el = document.getElementById(id); if (!el) return; if (el.type === 'checkbox') el.checked = v; else el.value = v; });
    try { recalcTax(); } catch {}
    return;
  }
  render(currentPage);
}

function reloadGlobalsFromLocal() {
  businesses   = JSON.parse(localStorage.getItem('acc_businesses') || '[{"id":"default","name":"기본 사업체"}]');
  if (!businesses.find(b => b.id === currentBizId)) { currentBizId = businesses[0] ? businesses[0].id : 'default'; saveCurrentBiz(); }
  vendors      = DBshared.load('acc_vendors');
  items        = DBshared.load('acc_items');
  transactions = DB.load('acc_transactions');
  companyInfo  = DB.load('acc_company', '{}');
  quotes       = DB.load('acc_quotes');
  _candidatesCache = null; _depositsCache = null; if (currentPage !== 'docs') docStates = {};
}

// 이 기기의 모든 데이터를 서버에 올림 (첫 로그인 이전 / 복원 후 전체 반영)
async function cloudPushAll(reconcile) {
  const keys = cloudSyncableKeys();
  let ids = {};
  if (reconcile) {
    const { data, error } = await sb.from('records').select('collection,biz_id,id').eq('user_id', cloudUser.id).eq('deleted', false).limit(20000);
    if (error) throw new Error(error.message);
    data.forEach(r => { const k = cloudFullKey(r.collection, r.biz_id); (ids[k] = ids[k] || []).push(r.id); });
  }
  for (const k of keys) await cloudPushKey(k, { full: true, reconcileIds: ids[k] || [] });
  if (reconcile) {
    for (const k of Object.keys(ids)) if (!keys.includes(k)) {
      const info = cloudKeyInfo(k);
      await sb.from('records').update({ deleted: true, device_id: CLOUD_DEVICE_ID }).eq('user_id', cloudUser.id).eq('collection', info.collection).eq('biz_id', info.biz);
    }
  }
  _cloudDirty.clear(); cloudSaveDirtyList();
  localStorage.setItem('ledger_cloud_last', new Date().toISOString());
}

async function cloudDeleteBiz(bizId) {
  if (!cloudUser) return;
  try {
    await sb.from('records').update({ deleted: true, device_id: CLOUD_DEVICE_ID }).eq('user_id', cloudUser.id).eq('biz_id', bizId);
    const { data } = await sb.from('kv').select('key').eq('user_id', cloudUser.id).like('key', '%\\_\\_' + bizId);
    if (data && data.length) await sb.from('kv').delete().eq('user_id', cloudUser.id).in('key', data.map(r => r.key));
  } catch (e) { cloudErr = e.message; renderCloudStatus(); }
}

function cloudSchedulePull(delay = 1200) { clearTimeout(_cloudPullTimer); _cloudPullTimer = setTimeout(() => cloudPull().catch(e => { cloudErr = e.message; renderCloudStatus(); }), delay); }

async function cloudCheckRemote() {
  if (!cloudUser || !cloudReady || document.visibilityState === 'hidden') return;
  try {
    const [a, b] = await Promise.all([
      sb.from('records').select('updated_at').eq('user_id', cloudUser.id).order('updated_at', { ascending: false }).limit(1),
      sb.from('kv').select('updated_at').eq('user_id', cloudUser.id).order('updated_at', { ascending: false }).limit(1)
    ]);
    const latest = [(a.data && a.data[0] && a.data[0].updated_at) || '', (b.data && b.data[0] && b.data[0].updated_at) || ''].sort().pop();
    if (latest && latest > _cloudLastSeen && !_cloudDirty.size && !cloudBusy) cloudSchedulePull(0);
  } catch {}
}

function cloudSubscribe() {
  if (_cloudChannel || !sb || !cloudUser) return;
  try {
    _cloudChannel = sb.channel('ledger-' + cloudUser.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'records', filter: 'user_id=eq.' + cloudUser.id }, p => { if (!p.new || p.new.device_id !== CLOUD_DEVICE_ID) cloudSchedulePull(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kv',      filter: 'user_id=eq.' + cloudUser.id }, p => { if (!p.new || p.new.device_id !== CLOUD_DEVICE_ID) cloudSchedulePull(); })
      .subscribe();
  } catch {}
  clearInterval(_cloudPollTimer);
  _cloudPollTimer = setInterval(cloudCheckRemote, 45000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') cloudCheckRemote();
    else if (_cloudDirty.size) { clearTimeout(_cloudFlushTimer); cloudFlush(); }
  });
}

async function cloudInit() {
  if (!window.supabase || !SB_URL) return false;
  sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  sb.auth.onAuthStateChange(async (event) => {
    if (event === 'PASSWORD_RECOVERY') {
      const pw = prompt('새 비밀번호를 입력하세요 (6자 이상)');
      if (pw && pw.length >= 6) { const { error } = await sb.auth.updateUser({ password: pw }); alert(error ? '변경 실패: ' + error.message : '비밀번호가 변경됐습니다.'); }
    }
  });
  const { data } = await sb.auth.getSession();
  cloudUser = data && data.session ? data.session.user : null;
  renderCloudStatus();
  return !!cloudUser;
}

// 로그인 직후/시작 시: 미전송분 먼저 올리고 서버 데이터로 맞춘다
async function cloudStart() {
  if (!cloudUser) return;
  cloudBusy = true; renderCloudStatus();
  try {
    const dirty = cloudParse(localStorage.getItem('ledger_cloud_dirty') || '[]');
    const probe = await cloudPull({ probe: true });
    const localHas = cloudSyncableKeys().some(k => { const v = localStorage.getItem(k); return v && v !== '[]' && v !== '{}'; });
    if (probe.serverEmpty && localHas) {
      const sm = summarizeStorage(_collectAccStorage());
      if (!confirm(`서버가 비어 있어 이 기기의 데이터를 서버의 최초 데이터로 올립니다.\n\n이 기기: 거래 ${sm.tx}건 · 최근 거래일 ${sm.last || '-'}\n\n⚠ 가장 최신 데이터가 있는 기기에서 먼저 로그인해야 합니다. 이 기기가 맞으면 확인을 누르세요.`)) {
        await sb.auth.signOut(); cloudUser = null; cloudBusy = false; renderCloudStatus();
        alert('로그아웃했습니다. 최신 데이터가 있는 기기에서 먼저 로그인한 뒤, 이 기기에서 다시 로그인하세요.');
        return;
      }
      cloudBusy = false;
      await cloudPushAll(false);
      cloudBusy = true;
      showSheetsBackupStatus('☁ 이 기기의 데이터를 서버에 올렸습니다', 'success');
    } else if (Array.isArray(dirty) && dirty.includes('*')) {
      cloudBusy = false; await cloudPushAll(true); cloudBusy = true;
    } else if (Array.isArray(dirty) && dirty.length) {
      cloudBusy = false;
      for (const k of dirty) { try { await cloudPushKey(k, { full: true }); } catch (e) { cloudErr = e.message; } }
      _cloudDirty.clear(); cloudSaveDirtyList();
      cloudBusy = true;
    }
    cloudBusy = false;
    const hadLocal = localHas && !probe.serverEmpty;
    await cloudPull();
    if (hadLocal) showSheetsBackupStatus('☁ 서버 데이터로 맞췄습니다 (이 기기의 이전 상태는 보관됨)', 'success');
    cloudReady = true;
    cloudErr = '';
    cloudSubscribe();
    if (_cloudDirty.size) cloudFlush();
  } catch (e) {
    cloudErr = e.message || String(e);
  } finally {
    cloudBusy = false;
    renderCloudStatus();
  }
}

function renderCloudStatus() {
  const el = document.getElementById('cloud-status');
  if (!el) return;
  if (!sb) { el.innerHTML = '<span style="color:#94a3b8">☁ 서버 연결 모듈 로딩 실패 — 새로고침</span>'; return; }
  if (!cloudUser) {
    el.innerHTML = `<span style="color:#f87171;font-weight:600;cursor:pointer" onclick="cloudRetry()">⚠ 서버 미연결 — 클릭해서 재시도</span>`;
    return;
  }
  const last = localStorage.getItem('ledger_cloud_last');
  const d = last ? new Date(last) : null;
  const hm = d ? pad2(d.getHours()) + ':' + pad2(d.getMinutes()) : '-';
  const state = cloudErr
    ? `<span style="color:#f87171;font-weight:600;cursor:pointer" onclick="cloudRetry()" title="${docEsc(cloudErr)}">⚠ 동기화 오류 — 클릭해서 재시도<br><span style="font-weight:400;color:#fca5a5">${docEsc(cloudErr.slice(0, 48))}</span></span>`
    : cloudBusy || _cloudDirty.size ? '<span style="color:#fbbf24">● 서버와 동기화 중…</span>'
    : `<span style="color:#4ade80">● 서버 동기화 켜짐 · ${hm}</span>`;
  el.innerHTML = `${state}<div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px;color:#94a3b8"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px">공용 계정 · 모든 기기 공유</span><button class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:10px;color:#94a3b8" onclick="openCloudAccount()">설정</button></div>`;
}

async function cloudRetry() { cloudErr = ''; renderCloudStatus(); if (!cloudUser && !(await cloudReconnect())) { cloudErr = '서버에 연결할 수 없습니다'; renderCloudStatus(); return; } if (!cloudReady) await cloudStart(); else cloudFlush(); }

// ── 앱 잠금 (공용 비밀번호 4자리) ─────────────────────────
// 비밀번호에서 파생한 키로 공용 서버 계정에 로그인한다. 비밀번호 자체는 어디에도 저장하지 않는다.
const LOCK_EMAIL = 'owner@jangbu.app';
const LOCK_SALT  = 'jangbu-ledger-v1';
const LOCK_WAITS = [1, 5, 15, 60];
const LOCK_RELOCK_MS = 15 * 60 * 1000;
let _lockPin = '', _lockDerived = '', _lockTimer = null, _lockBusy = false, _lockHiddenAt = 0;

function _sha256Sync(str) {
  const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const b = new TextEncoder().encode(str);
  const l = b.length, bitLen = l * 8, n = (((l + 9) + 63) >> 6) << 6;
  const m = new Uint8Array(n); m.set(b); m[l] = 0x80;
  const dv = new DataView(m.buffer); dv.setUint32(n - 4, bitLen >>> 0); dv.setUint32(n - 8, Math.floor(bitLen / 0x100000000));
  let H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const w = new Uint32Array(64), rotr = (x, k) => (x >>> k) | (x << (32 - k));
  for (let i = 0; i < n; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4);
    for (let t = 16; t < 64; t++) { const s0 = rotr(w[t-15],7) ^ rotr(w[t-15],18) ^ (w[t-15] >>> 3), s1 = rotr(w[t-2],17) ^ rotr(w[t-2],19) ^ (w[t-2] >>> 10); w[t] = (w[t-16] + s0 + w[t-7] + s1) >>> 0; }
    let [a,b2,c,d,e,f,g,h] = H;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25), ch = (e & f) ^ (~e & g), t1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22), mj = (a & b2) ^ (a & c) ^ (b2 & c), t2 = (S0 + mj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b2; b2 = a; a = (t1 + t2) >>> 0;
    }
    H = H.map((v, i2) => (v + [a,b2,c,d,e,f,g,h][i2]) >>> 0);
  }
  return H.map(v => v.toString(16).padStart(8, '0')).join('');
}
async function sha256Hex(str) {
  try {
    if (crypto && crypto.subtle) { const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)); return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join(''); }
  } catch {}
  return _sha256Sync(str);
}

function lockState() { try { return JSON.parse(localStorage.getItem('ledger_lock') || '{}'); } catch { return {}; } }
function lockSave(s) { localStorage.setItem('ledger_lock', JSON.stringify(s)); }
function lockShow() { document.body.classList.add('locked'); const el = document.getElementById('lock-screen'); if (el) el.style.display = 'flex'; _lockPin = ''; lockRender(); }
function lockHide() { document.body.classList.remove('locked'); const el = document.getElementById('lock-screen'); if (el) el.style.display = 'none'; }
function lockIsOn() { return document.body.classList.contains('locked'); }

function lockRender(msg, bad) {
  const el = document.getElementById('lock-screen');
  if (!el) return;
  const st = lockState(), now = Date.now();
  const until = st.until && st.until > now ? st.until : 0;
  const dots = [0, 1, 2, 3].map(i => `<span class="lock-dot ${i < _lockPin.length ? 'on' : ''}"></span>`).join('');
  const keys = ['1','2','3','4','5','6','7','8','9','','0','⌫'].map(k => k === '' ? '<span></span>'
    : `<button type="button" class="lock-key" onclick="lockPress('${k === '⌫' ? 'back' : k}')" ${until || _lockBusy ? 'disabled' : ''}>${k}</button>`).join('');
  const remain = until ? Math.ceil((until - now) / 1000) : 0;
  const remainTxt = remain >= 60 ? `${Math.ceil(remain / 60)}분` : `${remain}초`;
  el.innerHTML = `<div class="lock-card">
    <div style="font-size:36px">📒</div>
    <div style="font-size:18px;font-weight:700;margin:4px 0 16px">장부관리</div>
    <div style="font-size:13px;color:#94a3b8;margin-bottom:10px">비밀번호 4자리</div>
    <div class="lock-dots">${dots}</div>
    <div class="lock-msg ${bad || until ? 'bad' : ''}">${until ? `${st.count}회 틀려 잠겼습니다 · ${remainTxt} 후 다시 시도` : (msg || (_lockBusy ? '확인 중…' : ''))}</div>
    <div class="lock-pad">${keys}</div>
  </div>`;
  clearTimeout(_lockTimer);
  if (until) _lockTimer = setTimeout(() => lockRender(), 1000);
}

function lockPress(k) {
  if (_lockBusy) return;
  const st = lockState(), now = Date.now();
  if (st.until && st.until > now) return;
  if (st.until && st.until <= now) { st.until = 0; st.count = 0; lockSave(st); }
  if (k === 'back') _lockPin = _lockPin.slice(0, -1);
  else if (_lockPin.length < 4 && /^[0-9]$/.test(k)) _lockPin += k;
  lockRender();
  if (_lockPin.length === 4) lockSubmit();
}
document.addEventListener('keydown', e => {
  if (!lockIsOn()) return;
  if (/^[0-9]$/.test(e.key)) lockPress(e.key);
  else if (e.key === 'Backspace') lockPress('back');
});

// 비밀번호 검증: 서버 로그인 시도 → 통신 불가 시 이 기기에 남은 해시로 확인(오프라인)
async function lockVerify(pin) {
  const derived = await sha256Hex(LOCK_SALT + ':' + pin);
  const localHash = await sha256Hex('local:' + derived);
  if (sb) {
    const { data, error } = await sb.auth.signInWithPassword({ email: LOCK_EMAIL, password: derived });
    if (!error && data && data.user) {
      localStorage.setItem('ledger_lock_hash', localHash);
      _lockDerived = derived;
      cloudUser = data.user;
      return 'ok';
    }
    const offline = !navigator.onLine || (error && (error.name === 'AuthRetryableFetchError' || /fetch|network|failed/i.test(error.message || '')));
    if (!offline) return 'wrong';
  }
  if (localStorage.getItem('ledger_lock_hash') && localStorage.getItem('ledger_lock_hash') === localHash) { _lockDerived = derived; return 'offline'; }
  return localStorage.getItem('ledger_lock_hash') ? 'wrong' : 'noserver';
}

async function lockSubmit() {
  const pin = _lockPin;
  _lockBusy = true; lockRender();
  let r;
  try { r = await lockVerify(pin); } catch { r = 'noserver'; }
  _lockBusy = false; _lockPin = '';
  if (r === 'ok' || r === 'offline') {
    lockSave({ count: 0, until: 0, level: 0 });
    lockHide();
    cloudAfterUnlock(r === 'offline');
    return;
  }
  if (r === 'noserver') { lockRender('서버에 연결할 수 없습니다. 인터넷 연결을 확인한 뒤 다시 시도하세요.', true); return; }
  const st = lockState();
  st.count = (st.count || 0) + 1;
  if (st.count >= 5) {
    const lv = Math.min(st.level || 0, LOCK_WAITS.length - 1);
    st.until = Date.now() + LOCK_WAITS[lv] * 60000;
    st.level = (st.level || 0) + 1;
    lockSave(st); lockRender();
    return;
  }
  lockSave(st);
  lockRender(`비밀번호가 틀립니다 (${st.count}/5)`, true);
}

function lockInit() {
  lockShow();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') _lockHiddenAt = Date.now();
    else if (_lockHiddenAt && Date.now() - _lockHiddenAt > LOCK_RELOCK_MS && !lockIsOn()) lockShow();
  });
}

async function cloudAfterUnlock(offline) {
  if (!cloudUser && sb) { try { const { data } = await sb.auth.getSession(); cloudUser = data && data.session ? data.session.user : null; } catch {} }
  renderCloudStatus();
  if (cloudUser && !offline) { await cloudStart(); }
  else if (cloudUser && offline) { cloudErr = '오프라인 — 연결되면 자동으로 다시 동기화합니다'; renderCloudStatus(); window.addEventListener('online', () => cloudRetry(), { once: true }); }
  ensureDefaultStamp();
  if (cloudUser && APPS_SCRIPT_URL && SHEETS_SECRET) {
    if (/알 수 없는 action/.test(localStorage.getItem('ledger_last_backup_err') || '')) { localStorage.removeItem('ledger_last_backup_err'); localStorage.setItem('acc_last_backup_ok', '1'); renderBackupStatus(); }
    setTimeout(() => runAutoSheetsBackup({ silent: true }), 4000);
  } else if (localStorage.getItem('ledger_backup_pending')) runAutoSheetsBackup({ silent: true });
}

async function cloudReconnect() {
  if (!sb || !_lockDerived) return false;
  const { data, error } = await sb.auth.signInWithPassword({ email: LOCK_EMAIL, password: _lockDerived });
  if (error || !data || !data.user) return false;
  cloudUser = data.user;
  return true;
}

function openCloudAccount() {
  const dirty = _cloudDirty.size;
  openModal('☁ 서버 동기화 · 잠금', `
    <div style="font-size:13px;line-height:1.9">
      <div>상태: ${!cloudUser ? '<span style="color:var(--danger)">서버 미연결</span>' : cloudErr ? '<span style="color:var(--danger)">오류 — ' + docEsc(cloudErr) + '</span>' : dirty ? '전송 대기 ' + dirty + '건' : '<span style="color:var(--success)">정상 — 모든 기기가 같은 데이터를 봅니다</span>'}</div>
      <div>마지막 동기화: ${fmtSyncAt(localStorage.getItem('ledger_cloud_last'))}</div>
      <div style="color:var(--gray-500);font-size:12px">기기 ID ${CLOUD_DEVICE_ID}</div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:14px 0">
      <button class="btn btn-ghost btn-sm" onclick="cloudForcePull()">⬇ 서버 데이터 다시 받기</button>
      <button class="btn btn-ghost btn-sm" onclick="cloudForcePush()">⬆ 이 기기 데이터로 서버 맞추기</button>
      <button class="btn btn-ghost btn-sm" onclick="lockChangePin()">🔑 비밀번호 변경</button>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost btn-sm" onclick="closeModal();lockShow()" style="margin-right:auto">🔒 지금 잠그기</button>
      <button class="btn btn-ghost" onclick="closeModal()">닫기</button>
    </div>`);
}
async function cloudForcePull() { if (!cloudUser) { alert('서버에 연결되어 있지 않습니다.'); return; } if (!confirm('서버 데이터로 이 기기를 다시 맞춥니다. (현재 상태는 "복원 직전 상태"로 보관)')) return; closeModal(); try { await cloudPull(); showSheetsBackupStatus('⬇ 서버 데이터로 맞췄습니다', 'success'); } catch (e) { alert('실패: ' + e.message); } }
async function cloudForcePush() { if (!cloudUser) { alert('서버에 연결되어 있지 않습니다.'); return; } if (!confirm('이 기기의 데이터로 서버를 덮어씁니다. 다른 기기는 다음에 열 때 이 데이터를 받습니다. 계속할까요?')) return; closeModal(); cloudBusy = true; renderCloudStatus(); try { await cloudPushAll(true); await cloudPull(); showSheetsBackupStatus('⬆ 서버를 이 기기 데이터로 맞췄습니다', 'success'); } catch (e) { alert('실패: ' + e.message); } finally { cloudBusy = false; renderCloudStatus(); } }

async function lockChangePin() {
  if (!sb || !cloudUser) { alert('서버에 연결된 상태에서만 바꿀 수 있습니다.'); return; }
  const cur = prompt('현재 비밀번호 4자리');
  if (cur == null) return;
  const curDerived = await sha256Hex(LOCK_SALT + ':' + cur);
  const chk = await sb.auth.signInWithPassword({ email: LOCK_EMAIL, password: curDerived });
  if (chk.error) { alert('현재 비밀번호가 틀립니다.'); return; }
  const a = prompt('새 비밀번호 4자리 (숫자)');
  if (a == null) return;
  if (!/^[0-9]{4}$/.test(a)) { alert('숫자 4자리여야 합니다.'); return; }
  const b = prompt('새 비밀번호 한 번 더');
  if (a !== b) { alert('두 번 입력이 다릅니다.'); return; }
  const derived = await sha256Hex(LOCK_SALT + ':' + a);
  const { error } = await sb.auth.updateUser({ password: derived });
  if (error) { alert('변경 실패: ' + error.message); return; }
  _lockDerived = derived;
  localStorage.setItem('ledger_lock_hash', await sha256Hex('local:' + derived));
  alert('비밀번호가 변경됐습니다. 다른 기기에서도 새 비밀번호로 들어가면 됩니다.');
}

let vendors      = DBshared.load('acc_vendors');
let items        = DBshared.load('acc_items');
let transactions = DB.load('acc_transactions');
let companyInfo  = DB.load('acc_company', '{}');

function saveVendors()      { DBshared.save('acc_vendors', vendors);     scheduleSheetsBackup(); }
function saveItems()        { DBshared.save('acc_items', items);          scheduleSheetsBackup(); }
function saveTransactions() { DB.save('acc_transactions', transactions);  scheduleSheetsBackup(); }
function saveCompanyInfo()  { DB.save('acc_company', companyInfo);        scheduleSheetsBackup(); }
function saveQuotes()       { DB.save('acc_quotes', quotes);              scheduleSheetsBackup(); }

// ── 자동 구글시트 백업 / 기기 간 동기화 ────────────────────
// 기준점(ledger_sync_base) = 이 기기가 마지막으로 시트와 일치했던 acc_saved_at.
//   로컬 acc_saved_at ≠ 기준점 → 이 기기에 아직 안 올린 변경이 있음
//   시트 savedAt   ≠ 기준점 → 다른 기기가 그 사이 저장함
// 양쪽 다 바뀌었으면 자동으로 덮어쓰지 않고 사용자에게 묻는다.
let _autoBackupTimer = null;
let _backupDirty     = false;
let _backupInFlight  = false;
const SYNC_SKIP_KEYS = new Set(['acc_sheets_url', 'acc_sheets_key', 'acc_last_backup_at', 'acc_last_backup_ok']);

function syncBase()         { return localStorage.getItem('ledger_sync_base') || ''; }
function setSyncBase(v)     { localStorage.setItem('ledger_sync_base', v || ''); }
function localSavedAt()     { return localStorage.getItem('acc_saved_at') || ''; }
function hasUnsyncedLocal() { return localSavedAt() !== syncBase(); }

function scheduleSheetsBackup() {
  if (!APPS_SCRIPT_URL || !SHEETS_SECRET) return;
  localStorage.setItem('acc_saved_at', new Date().toISOString());
  localStorage.setItem('ledger_backup_pending', '1');
  _backupDirty = true;
  clearTimeout(_autoBackupTimer);
  _autoBackupTimer = setTimeout(() => runAutoSheetsBackup(), 3000);
}

function _collectAccStorage() {
  const storage = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key.startsWith('acc_') || key === '_biz_migrated') storage[key] = localStorage.getItem(key);
  }
  return storage;
}

async function gasPost(payload) {
  const res  = await fetch(APPS_SCRIPT_URL, { method: 'POST', body: JSON.stringify({ secretKey: SHEETS_SECRET, ...payload }) });
  const text = await res.text();
  try { return JSON.parse(text); }
  catch {
    throw new Error('서버 응답이 JSON이 아닙니다 — GAS 배포의 "액세스: 모든 사용자" 설정과 URL을 확인하세요. 응답: ' + text.replace(/\s+/g, ' ').slice(0, 90));
  }
}

function fmtSyncAt(iso) {
  if (!iso) return '기록 없음';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 어느 쪽이 최신인지 사람이 판단할 수 있게 거래 건수 / 가장 최근 거래일 요약
function summarizeStorage(storage) {
  let tx = 0, last = '';
  Object.keys(storage || {}).forEach(k => {
    if (!k.startsWith('acc_transactions')) return;
    try { (JSON.parse(storage[k]) || []).forEach(t => { tx++; if (t && t.date > last) last = t.date; }); } catch {}
  });
  return { tx, last };
}

// 화면을 벗어날 때 대기 중인 백업 즉시 전송. 완료를 확인할 수 없으면 pending 플래그가 남아 다음 시작 때 재전송된다.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && _backupDirty && APPS_SCRIPT_URL) {
    clearTimeout(_autoBackupTimer);
    runAutoSheetsBackup({ silent: true });
  }
});
window.addEventListener('pagehide', () => {
  if (!_backupDirty || !APPS_SCRIPT_URL) return;
  clearTimeout(_autoBackupTimer);
  const body = JSON.stringify({ secretKey: SHEETS_SECRET, action: 'backupStorage', data: _collectAccStorage(), expectSavedAt: syncBase(), snapshot: 'none' });
  let sent = false;
  if (navigator.sendBeacon && body.length < 60000) {
    try { sent = navigator.sendBeacon(APPS_SCRIPT_URL, new Blob([body], { type: 'text/plain' })); } catch {}
  }
  if (!sent) { try { fetch(APPS_SCRIPT_URL, { method: 'POST', body, keepalive: true }).catch(() => {}); } catch {} }
});

// 시트 데이터를 이 기기에 적용. 직전 상태는 ledger_prev_local 에 보관해 되돌릴 수 있게 한다.
function applyRemoteData(data, mode) {
  const cur = _collectAccStorage();
  try { localStorage.setItem('ledger_prev_local', JSON.stringify({ at: new Date().toISOString(), storage: cur })); } catch {}
  Object.keys(cur).forEach(k => { if (!SYNC_SKIP_KEYS.has(k) && !(k in data)) localStorage.removeItem(k); });
  Object.entries(data).forEach(([k, v]) => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.setItem(k, v == null ? '' : String(v)); });
  setSyncBase(data.acc_saved_at || '');
  localStorage.removeItem('ledger_backup_pending');
  sessionStorage.setItem('acc_auto_synced', mode || 'auto');
  cloudMarkAllDirty();
  location.reload();
}

// 시작 시 동기화 — 기준점과 비교해 안전한 방향으로만 자동 처리
async function autoSyncFromSheets() {
  if (cloudUser) { ensureDefaultStamp(); return; }
  if (!APPS_SCRIPT_URL || !SHEETS_SECRET) { ensureDefaultStamp(); return; }
  try {
    const info = await gasPost({ action: 'getSavedAt' });
    if (!info.success) { setBackupStatus(false, info.message || '시트 상태 확인 실패'); return; }
    const remoteAt = info.savedAt || '';
    const localAt  = localSavedAt();
    const base     = syncBase();
    const remoteChanged = remoteAt !== base;
    const localChanged  = localAt  !== base;

    if (!remoteChanged) {
      if (!localAt && !transactions.length && info.keys > 0) {
        const json = await gasPost({ action: 'restoreStorage' });
        if (json.success && json.data && Object.keys(json.data).length) { applyRemoteData(json.data, 'auto'); return; }
      } else if (localChanged || localStorage.getItem('ledger_backup_pending')) {
        await runAutoSheetsBackup({ silent: true });
      }
      return;
    }
    if (!remoteAt && !(info.keys > 0)) {
      if (localChanged) await runAutoSheetsBackup({ silent: true });
      return;
    }
    if (!localChanged) {
      const json = await gasPost({ action: 'restoreStorage' });
      if (json.success && json.data && Object.keys(json.data).length) { applyRemoteData(json.data, 'auto'); return; }
      return;
    }
    openSyncConflictModal(remoteAt, info);
  } catch (e) {
    setBackupStatus(false, e.message);
  } finally {
    ensureDefaultStamp();
  }
}

async function runAutoSheetsBackup(opts = {}) {
  if (!APPS_SCRIPT_URL || !SHEETS_SECRET) return false;
  if (_backupInFlight) { _backupDirty = true; return false; }
  _backupInFlight = true;
  _backupDirty = false;
  const storage = _collectAccStorage();
  const sentAt  = storage.acc_saved_at || '';
  let ok = false;
  try {
    const json = await gasPost({ action: 'backupStorage', data: storage, expectSavedAt: syncBase(), force: !!opts.force || !!cloudUser, snapshot: opts.snapshot || 'auto' });
    if (json.success) {
      setSyncBase(sentAt);
      localStorage.removeItem('ledger_backup_pending');
      setBackupStatus(true);
      if (!opts.silent) showSheetsBackupStatus(opts.doneMsg || '☁ 자동 백업 완료', 'success');
      ok = true;
    } else if (json.conflict) {
      localStorage.setItem('ledger_backup_pending', '1');
      setBackupStatus(false, '다른 기기에서 먼저 저장함 — 어느 쪽을 남길지 선택 필요');
      openSyncConflictModal(json.remoteSavedAt || '', json);
    } else {
      setBackupStatus(false, json.message || '알 수 없는 오류');
      showSheetsBackupStatus('☁ 백업 실패: ' + (json.message || '알 수 없는 오류'), 'error');
    }
  } catch (e) {
    setBackupStatus(false, e.message);
    showSheetsBackupStatus('☁ 백업 실패: ' + e.message, 'error');
  } finally {
    _backupInFlight = false;
    if (_backupDirty) { clearTimeout(_autoBackupTimer); _autoBackupTimer = setTimeout(() => runAutoSheetsBackup(), 1500); }
  }
  return ok;
}

let _conflictOpenFor = null;
function openSyncConflictModal(remoteAt, info) {
  const key = remoteAt + '|' + localSavedAt();
  if (_conflictOpenFor === key && document.getElementById('sync-conflict')) return;
  _conflictOpenFor = key;
  const loc = summarizeStorage(_collectAccStorage());
  const rem = info && info.tx != null ? info : null;
  const row = (l, a, b) => `<tr><td style="color:var(--gray-500)">${l}</td><td>${a}</td><td>${b}</td></tr>`;
  openModal('⚠ 어느 쪽 데이터를 남길까요?', `<div id="sync-conflict">
    <p style="font-size:13px;line-height:1.7;margin-bottom:10px">이 기기와 구글시트(다른 기기) <b>양쪽에 서로 다른 변경</b>이 있어 자동으로 덮어쓰지 않았습니다. 거래 건수와 최근 거래일을 보고 최신 쪽을 고르세요.</p>
    <div class="table-wrapper"><table><thead><tr><th></th><th>💻 이 기기</th><th>☁ 구글시트</th></tr></thead><tbody>
      ${row('마지막 저장', fmtSyncAt(localSavedAt()), fmtSyncAt(remoteAt))}
      ${row('거래 건수', `<b>${loc.tx}건</b>`, rem ? `<b>${rem.tx}건</b>` : '-')}
      ${row('가장 최근 거래일', loc.last || '-', rem ? (rem.last || '-') : '-')}
    </tbody></table></div>
    <div style="font-size:12px;color:var(--gray-500);margin:8px 0 14px">마지막으로 양쪽이 일치했던 시점: ${fmtSyncAt(syncBase())}</div>
    <div style="display:flex;flex-direction:column;gap:8px">
      <button class="btn btn-primary" onclick="syncPullNow()">☁ 구글시트 데이터로 맞추기<div style="font-size:11px;font-weight:400;opacity:.85">이 기기의 현재 상태는 '복원 직전 상태'로 보관됩니다 (⚙ 시트설정에서 되돌리기)</div></button>
      <button class="btn btn-ghost" onclick="syncPushForce()">💻 이 기기 데이터로 시트 덮어쓰기<div style="font-size:11px;font-weight:400;opacity:.85">시트의 현재 상태는 스냅샷으로 보관됩니다 (↩ 되돌리기)</div></button>
      <button class="btn btn-ghost btn-sm" onclick="openLatestFinder()">🔎 어느 쪽이 최신인지 모르겠어요 — 전체 비교해서 찾기</button>
      <button class="btn btn-ghost btn-sm" onclick="closeModal()">나중에 결정 (결정 전까지 이 기기는 백업되지 않습니다)</button>
    </div></div>`);
}

async function syncPullNow() {
  try {
    const json = await gasPost({ action: 'restoreStorage' });
    if (!json.success || !json.data || !Object.keys(json.data).length) { alert('시트에 데이터가 없습니다.'); return; }
    applyRemoteData(json.data, 'pull');
  } catch (e) { alert('연결 오류: ' + e.message); }
}

async function syncPushForce() {
  if (!confirm('시트(다른 기기)의 데이터를 이 기기 데이터로 덮어씁니다.\n시트의 직전 상태는 스냅샷으로 남습니다. 계속할까요?')) return;
  closeModal();
  _conflictOpenFor = null;
  const ok = await runAutoSheetsBackup({ force: true, snapshot: 'before', doneMsg: '☁ 이 기기 데이터로 시트를 덮어썼습니다' });
  if (ok) alert('완료. 다른 기기는 다음에 열 때 이 데이터를 자동으로 받습니다.');
}

function undoLastPull() {
  const raw = localStorage.getItem('ledger_prev_local');
  if (!raw) { alert('보관된 "복원 직전 상태"가 없습니다.'); return; }
  let saved;
  try { saved = JSON.parse(raw); } catch { alert('보관 데이터를 읽을 수 없습니다.'); return; }
  const s = summarizeStorage(saved.storage);
  if (!confirm(`복원 직전 상태(${fmtSyncAt(saved.at)} · 거래 ${s.tx}건 · 최근 거래일 ${s.last || '-'})로 이 기기를 되돌립니다.\n현재 상태는 다시 "복원 직전 상태"로 보관됩니다. 계속할까요?`)) return;
  const cur = _collectAccStorage();
  Object.keys(cur).forEach(k => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.removeItem(k); });
  Object.entries(saved.storage || {}).forEach(([k, v]) => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.setItem(k, v == null ? '' : String(v)); });
  try { localStorage.setItem('ledger_prev_local', JSON.stringify({ at: new Date().toISOString(), storage: cur })); } catch {}
  localStorage.setItem('acc_saved_at', new Date().toISOString());
  localStorage.setItem('ledger_backup_pending', '1');
  sessionStorage.setItem('acc_auto_synced', 'undo');
  cloudMarkAllDirty();
  location.reload();
}


// ── 최신 데이터 찾기 — 시트·스냅샷·이 기기·복원직전 상태를 모두 비교해 가장 최근 것을 고른다 ──
// 결제완료는 거래 건수/날짜를 바꾸지 않으므로 paidAt·결제건수까지 '최근 활동' 지표에 포함한다.
let _latestCands = [];

function _dataMetrics(storage) {
  let tx = 0, last = '', paid = 0, lastPaid = '', amount = 0;
  Object.keys(storage || {}).forEach(k => {
    if (!k.startsWith('acc_transactions')) return;
    try {
      (JSON.parse(storage[k]) || []).forEach(t => {
        if (!t) return;
        tx++;
        if ((t.date || '') > last) last = t.date;
        amount += (t.items || []).reduce((s, i) => s + (i.amount || 0) + (i.tax || 0), 0);
        if (t.isPaid) { paid++; if ((t.paidAt || '') > lastPaid) lastPaid = t.paidAt || ''; }
      });
    } catch {}
  });
  const lastAny = last > lastPaid ? last : lastPaid;
  return { tx, last, paid, lastPaid, lastAny, amount, savedAt: storage.acc_saved_at || '' };
}

function _vendorProbe(storage, q) {
  const qn = String(q || '').replace(/\s/g, '').toLowerCase();
  if (!qn) return null;
  let vs = [];
  try { vs = JSON.parse(storage.acc_vendors || '[]') || []; } catch {}
  const vids = new Set(vs.filter(v => (v.companyName || '').replace(/\s/g, '').toLowerCase().includes(qn)).map(v => v.id));
  let n = 0, paid = 0, lastPaid = '', unpaid = 0, lastDate = '';
  Object.keys(storage || {}).forEach(k => {
    if (!k.startsWith('acc_transactions')) return;
    try {
      (JSON.parse(storage[k]) || []).forEach(t => {
        if (!t) return;
        const hit = vids.has(t.vendorId) || (t.payeeName || '').replace(/\s/g, '').toLowerCase().includes(qn);
        if (!hit) return;
        n++;
        if ((t.date || '') > lastDate) lastDate = t.date;
        const amt = (t.items || []).reduce((s, i) => s + (i.amount || 0) + (i.tax || 0), 0);
        if (t.isPaid) { paid++; if ((t.paidAt || '') > lastPaid) lastPaid = t.paidAt || ''; } else unpaid += amt;
      });
    } catch {}
  });
  return { n, paid, lastPaid, unpaid, lastDate };
}

function _rankCands(cands) {
  return cands.slice().sort((a, b) =>
    (b.m.lastAny || '').localeCompare(a.m.lastAny || '') ||
    (b.m.paid - a.m.paid) || (b.m.tx - a.m.tx) ||
    (b.m.savedAt || '').localeCompare(a.m.savedAt || ''));
}

async function openLatestFinder() {
  if (!APPS_SCRIPT_URL || !SHEETS_SECRET) { openSheetsConfig(); return; }
  openModal('🔎 최신 데이터 찾기', `<div id="lf-body" style="padding:16px;text-align:center;color:var(--gray-500)">데이터를 모으는 중… <span id="lf-prog"></span></div>`, true);
  const prog = t => { const e = document.getElementById('lf-prog'); if (e) e.textContent = t; };
  const cands = [];
  const add = (label, kind, data, id) => { if (data && Object.keys(data).length) cands.push({ label, kind, data, id, m: _dataMetrics(data) }); };
  add('💻 이 기기 (지금 상태)', 'local', _collectAccStorage());
  try { const p = JSON.parse(localStorage.getItem('ledger_prev_local') || 'null'); if (p && p.storage) add(`↩ 복원 직전 상태 (${fmtSyncAt(p.at)})`, 'prev', p.storage); } catch {}
  try {
    prog('(시트)');
    const cur = await gasPost({ action: 'restoreStorage' });
    if (cur.success) add('☁ 구글시트 (현재)', 'sheet', cur.data);
    const ls = await gasPost({ action: 'listSnapshots' });
    const snaps = (ls.success && ls.snapshots) || [];
    for (let i = 0; i < snaps.length; i++) {
      prog(`(스냅샷 ${i + 1}/${snaps.length})`);
      try { const r = await gasPost({ action: 'restoreSnapshot', id: snaps[i].id }); if (r.success) add(`📸 스냅샷 ${fmtSyncAt(snaps[i].time)}`, 'snap', r.data, snaps[i].id); } catch {}
    }
  } catch (e) {
    const b = document.getElementById('lf-body');
    if (b) b.innerHTML = `<div style="color:var(--danger)">서버 연결 오류: ${docEsc(e.message)}</div><div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`;
    return;
  }
  _latestCands = _rankCands(cands);
  renderLatestFinder();
}

function renderLatestFinder() {
  const body = document.getElementById('lf-body');
  if (!body) return;
  const q = document.getElementById('lf-q')?.value || window._lfQ || '';
  window._lfQ = q;
  const best = _latestCands[0];
  const cards = _latestCands.map((c, i) => {
    const m = c.m, pr = _vendorProbe(c.data, q);
    const same = best && i > 0 && m.lastAny === best.m.lastAny && m.paid === best.m.paid && m.tx === best.m.tx && m.amount === best.m.amount;
    return `<div class="card" style="margin-bottom:8px;${i === 0 ? 'border:2px solid var(--primary)' : ''}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div style="font-weight:700">${c.label} ${i === 0 ? '<span class="badge" style="background:#dbeafe;color:#1d4ed8">가장 최근 (추천)</span>' : same ? '<span class="badge" style="background:#f3f4f6;color:#6b7280">추천과 동일 내용</span>' : ''}</div>
        <button class="btn ${i === 0 ? 'btn-primary' : 'btn-ghost'} btn-sm" onclick="restoreCandidate(${i})">이 데이터로 복원</button>
      </div>
      <div style="font-size:12.5px;color:var(--gray-600);margin-top:6px;line-height:1.7">
        거래 <b>${m.tx}</b>건 · 최근 거래일 <b>${m.last || '-'}</b> · 결제완료 <b>${m.paid}</b>건 (최근 결제일 ${m.lastPaid || '-'}) · 합계 ${fmt(m.amount)}원<br>
        <span style="color:var(--gray-400)">저장 시각 ${fmtSyncAt(m.savedAt)}</span>
        ${pr ? `<div style="margin-top:4px;padding:6px 8px;background:#fffbeb;border-radius:6px">"${docEsc(q)}" 거래 ${pr.n}건 · 결제완료 ${pr.paid}건${pr.lastPaid ? ` (최근 결제 ${pr.lastPaid})` : ''} · 미수 ${fmt(pr.unpaid)}원${pr.lastDate ? ` · 최근 거래 ${pr.lastDate}` : ''}</div>` : ''}
      </div>
    </div>`;
  }).join('');
  body.style.cssText = '';
  body.innerHTML = `
    <p style="font-size:12.5px;color:var(--gray-500);line-height:1.7;margin-bottom:10px">시트·스냅샷·이 기기 데이터를 모두 비교했습니다. <b>최근 거래일과 최근 결제일 중 늦은 쪽</b>, 결제완료 건수, 거래 건수 순으로 최신을 판단합니다. 특정 거래처의 입금이 반영된 버전을 찾으려면 아래에 거래처명을 입력하세요.</p>
    <div class="filter-bar" style="margin-bottom:10px"><input id="lf-q" class="form-control search-input" placeholder="거래처명으로 확인 (예: 에이타워)" value="${docEsc(q)}" oninput="renderLatestFinder()"></div>
    ${best ? `<button class="btn btn-primary" style="width:100%;margin-bottom:12px" onclick="restoreCandidate(0)">✅ 가장 최근 데이터로 복원 — ${best.label}</button>` : ''}
    ${cards || '<div class="empty-state"><p>비교할 데이터가 없습니다</p></div>'}
    <div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`;
  const inp = document.getElementById('lf-q');
  if (inp && q) { inp.focus(); inp.setSelectionRange(q.length, q.length); }
}

async function restoreCandidate(i) {
  const c = _latestCands[i];
  if (!c) return;
  const m = c.m;
  if (!confirm(`"${c.label}" 데이터로 이 기기와 구글시트를 모두 맞춥니다.\n\n거래 ${m.tx}건 · 최근 거래일 ${m.last || '-'} · 결제완료 ${m.paid}건 (최근 결제일 ${m.lastPaid || '-'})\n\n지금 이 기기 상태는 "복원 직전 상태"로, 지금 시트 상태는 스냅샷으로 보관됩니다. 계속할까요?`)) return;
  const cur = _collectAccStorage();
  try { localStorage.setItem('ledger_prev_local', JSON.stringify({ at: new Date().toISOString(), storage: cur })); } catch {}
  Object.keys(cur).forEach(k => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.removeItem(k); });
  Object.entries(c.data).forEach(([k, v]) => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.setItem(k, v == null ? '' : String(v)); });
  localStorage.setItem('acc_saved_at', new Date().toISOString());
  const ok = await runAutoSheetsBackup({ force: true, snapshot: 'before', silent: true });
  if (!ok) localStorage.setItem('ledger_backup_pending', '1');
  sessionStorage.setItem('acc_auto_synced', 'latest');
  cloudMarkAllDirty();
  location.reload();
}

async function openBackupDiagnostics() {
  const storage = _collectAccStorage();
  const body = JSON.stringify(storage);
  const loc = summarizeStorage(storage);
  let biggest = '', bsz = 0;
  Object.entries(storage).forEach(([k, v]) => { const n = (v || '').length; if (n > bsz) { bsz = n; biggest = k; } });
  const url = APPS_SCRIPT_URL || '';
  const m = url.match(/\/s\/([^/]+)\//);
  const lines = [
    `GAS URL: ${url ? url.slice(0, 38) + '…' + url.slice(-10) : '(미설정)'}  · 배포ID 끝: ${m ? m[1].slice(-8) : '-'}  · Secret: ${SHEETS_SECRET ? '있음' : '없음'}`,
    `이 기기 마지막 저장: ${fmtSyncAt(localSavedAt())}  · 동기화 기준점: ${fmtSyncAt(syncBase())}  · 미전송 변경: ${hasUnsyncedLocal() ? '있음' : '없음'}`,
    `이 기기 데이터: 거래 ${loc.tx}건 · 최근 거래일 ${loc.last || '-'} · 항목 ${Object.keys(storage).length}개 · 전송 크기 ${(body.length / 1024).toFixed(0)}KB (최대 항목 ${biggest} ${(bsz / 1024).toFixed(0)}KB)`,
    `마지막 백업 시도: ${fmtSyncAt(localStorage.getItem('acc_last_backup_at'))} · 결과: ${localStorage.getItem('acc_last_backup_ok') === '0' ? '실패' : '성공'}`,
  ];
  const err = localStorage.getItem('ledger_last_backup_err');
  if (err) lines.push(`마지막 오류: ${err}`);
  const prev = localStorage.getItem('ledger_prev_local');
  if (prev) { try { const p = JSON.parse(prev), ps = summarizeStorage(p.storage); lines.push(`복원 직전 상태 보관: ${fmtSyncAt(p.at)} · 거래 ${ps.tx}건 · 최근 ${ps.last || '-'}`); } catch {} }
  lines.push(`브라우저: ${navigator.userAgent.slice(0, 90)}`);
  openModal('🩺 백업 진단', `
    <pre id="diag-out" style="white-space:pre-wrap;word-break:break-all;font-size:12px;line-height:1.6;background:var(--gray-50);padding:12px;border-radius:8px;margin:0 0 12px">${docEsc(lines.join('\n'))}\n\n서버 확인 중…</pre>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">닫기</button>
      <button class="btn btn-primary" onclick="htCopy(document.getElementById('diag-out').textContent)">📋 결과 복사</button>
    </div>`);
  const out = () => document.getElementById('diag-out');
  if (!url) { if (out()) out().textContent = lines.join('\n') + '\n\n시트 URL이 설정되지 않았습니다.'; return; }
  const t0 = Date.now();
  try {
    const p = await gasPost({ action: 'ping' });
    lines.push('', `서버 ping: ${p.success ? '정상' : '실패 ' + (p.message || '')} (${Date.now() - t0}ms)`);
    const info = await gasPost({ action: 'getSavedAt' });
    if (info.success) lines.push(`시트 데이터: 거래 ${info.tx}건 · 최근 거래일 ${info.last || '-'} · 마지막 저장 ${fmtSyncAt(info.savedAt)} · 시트 갱신 ${fmtSyncAt(info.updatedAt)} · 항목 ${info.keys}개`);
    else lines.push(`시트 상태 확인 실패: ${info.message || ''}`);
    const snaps = await gasPost({ action: 'listSnapshots' });
    if (snaps.success) lines.push(`스냅샷 ${(snaps.snapshots || []).length}개` + (snaps.snapshots || []).slice(0, 5).map(s => `\n  · ${fmtSyncAt(s.time)} 거래 ${s.txCount}건`).join(''));
    const t1 = Date.now();
    const dry = await gasPost({ action: 'backupStorage', data: storage, expectSavedAt: syncBase(), dryRun: true });
    lines.push(`쓰기 테스트(실제 저장 안 함): ${dry.success ? `정상 — ${dry.rows}행 (${Date.now() - t1}ms)` : dry.conflict ? '충돌 — 시트에 다른 기기의 더 최신 저장이 있음' : '실패: ' + (dry.message || '')}`);
  } catch (e) { lines.push('', `서버 오류: ${e.message}`); }
  if (out()) out().textContent = lines.join('\n');
}

function pad2(n) { return String(n).padStart(2, '0'); }

// 마지막 백업 시각/성공여부 기록 + 사이드바 상시 표시 갱신
function setBackupStatus(ok, err) {
  localStorage.setItem('acc_last_backup_at', new Date().toISOString());
  localStorage.setItem('acc_last_backup_ok', ok ? '1' : '0');
  if (ok) localStorage.removeItem('ledger_last_backup_err');
  else    localStorage.setItem('ledger_last_backup_err', String(err || '').slice(0, 300));
  renderBackupStatus();
}

function renderBackupStatus() {
  const el = document.getElementById('backup-status');
  if (!el) return;
  if (!APPS_SCRIPT_URL || !SHEETS_SECRET) {
    el.innerHTML = '<span style="color:#94a3b8">☁ 백업 미설정 (⚙ 시트설정)</span>';
    return;
  }
  const at  = localStorage.getItem('acc_last_backup_at');
  const ok  = localStorage.getItem('acc_last_backup_ok') !== '0';
  const err = localStorage.getItem('ledger_last_backup_err') || '';
  if (!ok) {
    const hint = /알 수 없는 action/.test(err) ? 'GAS 코드가 옛 버전입니다 — Code.gs를 다시 붙여넣고 재배포' : err.slice(0, 40) + (err.length > 40 ? '…' : '');
    el.innerHTML = `<span style="color:#f87171;font-weight:600;cursor:pointer" onclick="openBackupDiagnostics()" title="${docEsc(err)}">⚠ 시트 사본 백업 실패 — ${docEsc(hint)}<br><span style="font-weight:400;color:#fca5a5">클릭하면 진단</span></span>`;
    return;
  }
  if (!at) { el.innerHTML = '<span style="color:#94a3b8">☁ 백업 대기중…</span>'; return; }
  const d  = new Date(at);
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  const stale = (Date.now() - d.getTime()) > 24 * 60 * 60 * 1000;
  const pend  = hasUnsyncedLocal() ? ' <span style="color:#fbbf24">· 전송 대기</span>' : '';
  if (stale) {
    const md = pad2(d.getMonth() + 1) + '/' + pad2(d.getDate());
    el.innerHTML = '<span style="color:#fbbf24">📄 시트 사본 ' + md + ' ' + hm + ' (오래됨)</span>' + pend;
  } else {
    el.innerHTML = '<span style="color:#4ade80">📄 시트 사본 ' + hm + ' ✓</span>' + pend;
  }
}

function showSheetsBackupStatus(message, type) {
  let el = document.getElementById('sheets-auto-status');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sheets-auto-status';
    el.style.cssText = 'position:fixed;top:12px;right:16px;z-index:9999;font-size:12px;padding:5px 12px;border-radius:20px;opacity:0;transition:opacity 0.3s;pointer-events:none;font-family:inherit';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.style.background = type === 'success' ? '#f0fdf4' : '#fef2f2';
  el.style.color       = type === 'success' ? '#16a34a' : '#dc2626';
  el.style.border      = type === 'success' ? '1px solid #bbf7d0' : '1px solid #fecaca';
  el.style.opacity     = '1';
  clearTimeout(el._hideTimer);
  el._hideTimer = setTimeout(() => { el.style.opacity = '0'; }, 3000);
}

// ── Google Sheets 연동 설정 ──────────────────────────────
// UI에서 ⚙ 시트설정 버튼으로 변경 가능 (localStorage에 저장됨)
let APPS_SCRIPT_URL = localStorage.getItem('acc_sheets_url') || '';
let SHEETS_SECRET   = localStorage.getItem('acc_sheets_key') || '';

async function backupToSheets() {
  if (!APPS_SCRIPT_URL) { openSheetsConfig(); return; }
  if (!hasUnsyncedLocal()) {
    if (!confirm('이 기기의 데이터는 이미 시트와 같습니다. 그래도 다시 올릴까요?')) return;
    localStorage.setItem('acc_saved_at', new Date().toISOString());
  }
  const btn = document.getElementById('sheets-backup-btn');
  if (btn) { btn.disabled = true; btn.textContent = '백업 중...'; }
  try {
    const ok = await runAutoSheetsBackup({ doneMsg: '☁ 구글시트 백업 완료' });
    if (ok) alert('☁ 구글시트 백업 완료!');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '☁ 시트백업'; }
  }
}

// ── 안전저장(수동 스냅샷) / 되돌리기(스냅샷 복원) ─────────
async function snapshotNow() {
  if (!APPS_SCRIPT_URL) { openSheetsConfig(); return; }
  const btn = document.getElementById('snapshot-btn');
  if (btn) { btn.disabled = true; btn.textContent = '저장 중...'; }
  try {
    const ok = await runAutoSheetsBackup({ snapshot: 'force', doneMsg: '🛟 안전저장 완료' });
    if (ok) alert('🛟 안전저장 완료!\n현재 상태가 스냅샷으로 보관됐어요.\n(나중에 ↩ 되돌리기에서 이 시점으로 복원 가능)');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🛟 안전저장'; }
  }
}

async function openSnapshotsModal() {
  if (!APPS_SCRIPT_URL) { openSheetsConfig(); return; }
  openModal('↩ 되돌리기 (스냅샷 복원)', '<div style="padding:20px;text-align:center;color:var(--gray-500)">스냅샷 목록 불러오는 중…</div>');
  try {
    const res  = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      body: JSON.stringify({ secretKey: SHEETS_SECRET, action: 'listSnapshots' })
    });
    const json = await res.json();
    const body = document.getElementById('modal-body');
    if (!body) return;
    if (!json.success) { body.innerHTML = '<div style="padding:20px;color:var(--danger)">목록 불러오기 실패: ' + (json.message || '오류') + '</div>'; return; }
    const snaps = json.snapshots || [];
    if (!snaps.length) { body.innerHTML = '<div style="padding:20px;color:var(--gray-500)">아직 보관된 스냅샷이 없어요. 데이터를 저장하면 자동으로 쌓이고, 🛟 안전저장으로 직접 만들 수도 있어요.</div>'; return; }
    const rows = snaps.map(s => {
      const d  = new Date(s.epoch);
      const ts = `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 4px;border-bottom:1px solid var(--gray-100)">
        <div><div style="font-weight:600">${ts}</div><div style="font-size:12px;color:var(--gray-500)">거래 ${s.txCount}건</div></div>
        <button class="btn btn-primary btn-sm" onclick="restoreSnapshotById('${s.id}')">이 시점으로 복원</button>
      </div>`;
    }).join('');
    body.innerHTML = `<div style="font-size:12px;color:var(--gray-500);margin-bottom:10px;line-height:1.6">복원할 시점을 고르세요. ⚠ 현재 데이터는 덮어쓰기 됩니다.<br>걱정되면 복원 전에 <b>🛟 안전저장</b>으로 현재 상태부터 찍어두세요.</div>${rows}`;
  } catch (err) {
    const body = document.getElementById('modal-body');
    if (body) body.innerHTML = '<div style="padding:20px;color:var(--danger)">연결 오류: ' + err.message + '</div>';
  }
}

async function restoreSnapshotById(id) {
  if (!confirm('이 시점으로 되돌립니다.\n⚠ 이 기기와 구글시트 모두 이 시점 데이터로 바뀝니다.\n(시트의 현재 상태는 스냅샷으로, 이 기기의 현재 상태는 "복원 직전 상태"로 보관)\n계속할까요?')) return;
  try {
    const json = await gasPost({ action: 'restoreSnapshot', id });
    if (!(json.success && json.data && Object.keys(json.data).length)) { alert('복원 실패: ' + (json.message || '스냅샷이 비어있습니다')); return; }
    const cur = _collectAccStorage();
    try { localStorage.setItem('ledger_prev_local', JSON.stringify({ at: new Date().toISOString(), storage: cur })); } catch {}
    Object.keys(cur).forEach(k => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.removeItem(k); });
    Object.entries(json.data).forEach(([k, v]) => { if (!SYNC_SKIP_KEYS.has(k)) localStorage.setItem(k, v == null ? '' : String(v)); });
    localStorage.setItem('acc_saved_at', new Date().toISOString());
    const ok = await runAutoSheetsBackup({ force: true, snapshot: 'before', silent: true });
    if (!ok) localStorage.setItem('ledger_backup_pending', '1');
    sessionStorage.setItem('acc_auto_synced', 'snapshot');
    cloudMarkAllDirty();
    location.reload();
  } catch (err) {
    alert('연결 오류: ' + err.message);
  }
}

async function restoreFromSheets() {
  if (!APPS_SCRIPT_URL) { openSheetsConfig(); return; }
  const btn = document.getElementById('sheets-restore-btn');
  if (btn) { btn.disabled = true; btn.textContent = '확인 중...'; }
  try {
    const json = await gasPost({ action: 'restoreStorage' });
    if (!json.success || !json.data || !Object.keys(json.data).length) { alert('구글시트에 저장된 데이터가 없습니다.'); return; }
    const rem = summarizeStorage(json.data), loc = summarizeStorage(_collectAccStorage());
    const remoteAt = json.data.acc_saved_at || '';
    const older = remoteAt && localSavedAt() && remoteAt < localSavedAt();
    let msg = '구글시트 데이터로 이 기기를 덮어씁니다.\n\n'
      + `☁ 시트:    거래 ${rem.tx}건 · 최근 거래일 ${rem.last || '-'} · 저장 ${fmtSyncAt(remoteAt)}\n`
      + `💻 이 기기: 거래 ${loc.tx}건 · 최근 거래일 ${loc.last || '-'} · 저장 ${fmtSyncAt(localSavedAt())}\n`;
    if (older)          msg += '\n⚠ 시트 데이터가 이 기기보다 오래됐습니다! 불러오면 이 기기의 최신 내용이 사라집니다.\n';
    if (rem.tx < loc.tx) msg += `\n⚠ 시트의 거래 건수(${rem.tx})가 이 기기(${loc.tx})보다 적습니다.\n`;
    msg += '\n이 기기의 현재 상태는 "복원 직전 상태"로 보관되어 ⚙ 시트설정에서 되돌릴 수 있습니다.\n\n계속할까요?';
    if (!confirm(msg)) return;
    applyRemoteData(json.data, 'pull');
  } catch (err) {
    alert('연결 오류: ' + err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '☁ 시트복원'; }
  }
}

function _prevLocalBtn() {
  const raw = localStorage.getItem('ledger_prev_local');
  if (!raw) return '';
  try { const p = JSON.parse(raw), ps = summarizeStorage(p.storage);
    return `<button class="btn btn-ghost btn-sm" onclick="undoLastPull()" title="복원·동기화로 덮어쓰기 전의 이 기기 데이터">↩ 복원 직전 상태로 되돌리기 (${fmtSyncAt(p.at)} · 거래 ${ps.tx}건)</button>`; } catch { return ''; }
}

function openSheetsConfig() {
  const html = `
    <p style="font-size:13px;color:var(--gray-500);margin-bottom:16px">
      Google Apps Script 배포 URL과 인증 키를 입력하세요.<br>
      설정 방법은 <strong>GOOGLE_SHEETS_SETUP.md</strong> 파일을 참고하세요.
    </p>
    <div class="form-group" style="margin-bottom:14px">
      <label>Apps Script 배포 URL (/exec)</label>
      <input id="cfg-url" class="form-control" placeholder="https://script.google.com/macros/s/.../exec" value="${APPS_SCRIPT_URL}">
    </div>
    <div class="form-group" style="margin-bottom:14px">
      <label>Secret Key (Code.gs의 SECRET_KEY와 동일)</label>
      <input id="cfg-key" class="form-control" placeholder="my-secret-key-1234" value="${SHEETS_SECRET}">
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
      <button class="btn btn-ghost btn-sm" onclick="openBackupDiagnostics()">🩺 백업 진단</button>
      ${_prevLocalBtn()}
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-ghost btn-sm" onclick="testSheetsConnection()">연결 테스트</button>
      <button class="btn btn-primary" onclick="saveSheetsConfig()">저장</button>
    </div>`;
  openModal('☁ 구글시트 연동 설정', html);
}

function saveSheetsConfig() {
  APPS_SCRIPT_URL = document.getElementById('cfg-url').value.trim();
  SHEETS_SECRET   = document.getElementById('cfg-key').value.trim();
  localStorage.setItem('acc_sheets_url', APPS_SCRIPT_URL);
  localStorage.setItem('acc_sheets_key', SHEETS_SECRET);
  closeModal();
  renderBackupStatus();
  alert('설정이 저장됐습니다.');
}

async function testSheetsConnection() {
  const url = document.getElementById('cfg-url').value.trim();
  const key = document.getElementById('cfg-key').value.trim();
  if (!url) { alert('URL을 입력하세요.'); return; }
  try {
    const res  = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ secretKey: key, action: 'ping' })
    });
    const json = await res.json();
    if (json.success) alert('✅ 연결 성공! 구글시트와 정상적으로 통신됩니다.');
    else              alert('❌ 연결 실패: ' + (json.message || '응답 오류'));
  } catch (err) {
    alert('❌ 연결 오류: ' + err.message);
  }
}

// ── 전체 JSON 백업 / 복원 ─────────────────────────────────
function backupAll() {
  const storage = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key.startsWith('acc_') || key === '_biz_migrated') {
      storage[key] = localStorage.getItem(key);
    }
  }
  const data = { version: 1, createdAt: new Date().toISOString(), app: 'accounting', storage };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  const now  = new Date();
  const pad  = n => String(n).padStart(2, '0');
  a.href     = url;
  a.download = `accounting-full-backup-${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function restoreAll(input) {
  const file = input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const data = JSON.parse(e.target.result);
      if (data.app !== 'accounting' || !data.storage || typeof data.storage !== 'object') {
        alert('올바른 백업 파일이 아닙니다.\n(app: accounting, storage 필드가 필요합니다)');
        input.value = ''; return;
      }
      const backupDate = data.createdAt ? new Date(data.createdAt).toLocaleString('ko-KR') : '날짜 없음';
      const keyCount   = Object.keys(data.storage).length;
      if (!confirm(`백업 날짜: ${backupDate}\n복원 항목: ${keyCount}개\n\n⚠ 기존 데이터가 모두 덮어쓰기 됩니다.\n계속할까요?`)) {
        input.value = ''; return;
      }
      Object.entries(data.storage).forEach(([key, val]) => localStorage.setItem(key, val));
      alert('복원이 완료됐습니다. 앱을 새로고침합니다.');
      location.reload();
    } catch (err) {
      alert('파일 읽기 오류: ' + err.message);
      input.value = '';
    }
  };
  reader.readAsText(file);
}

function switchBusiness(id) {
  if (id === currentBizId) return;
  if (currentPage === 'docs' && document.getElementById('doc-form')) { try { DB.save('acc_doc_draft_' + docTpl, docCollect()); } catch {} }
  docStates = {};
  currentBizId = id;
  saveCurrentBiz();
  // 거래처·품목은 공유이므로 재로드 불필요
  transactions = DB.load('acc_transactions');
  companyInfo  = DB.load('acc_company', '{}');
  quotes       = DB.load('acc_quotes');
  _candidatesCache = null;
  renderSidebarBiz();
  render(currentPage);
  ensureDefaultStamp();
  const mc = document.querySelector('.main-content');
  if (mc) mc.scrollTop = 0;
  window.scrollTo(0, 0);
}

function renderSidebarBiz() {
  const el = document.getElementById('biz-switcher');
  if (!el) return;
  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:5px">
      <span style="font-size:11px;color:#64748b;font-weight:600;letter-spacing:.5px">사업체</span>
      <button onclick="openBizManager()" style="background:none;border:none;color:#64748b;cursor:pointer;font-size:11px;padding:2px 6px;border-radius:4px" onmouseover="this.style.background='#334155'" onmouseout="this.style.background='none'">+ 관리</button>
    </div>
    <select onchange="switchBusiness(this.value)" style="width:100%;padding:6px 8px;background:#0f172a;color:#f1f5f9;border:1px solid #334155;border-radius:6px;font-size:13px;font-family:inherit;cursor:pointer">
      ${businesses.map(b => `<option value="${b.id}" ${b.id === currentBizId ? 'selected' : ''}>${b.name}</option>`).join('')}
    </select>`;
}

function openBizManager() {
  const rows = businesses.map(b => `
    <div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--gray-100)">
      <input class="form-control" style="flex:1" value="${b.name}" id="biz-name-${b.id}" onkeydown="if(event.key==='Enter')renameBiz('${b.id}')">
      <button class="btn btn-ghost btn-sm" onclick="renameBiz('${b.id}')">저장</button>
      ${b.id === 'default' ? '' : `<button class="btn btn-danger btn-sm" onclick="deleteBiz('${b.id}')">삭제</button>`}
      ${b.id !== currentBizId ? `<button class="btn btn-primary btn-sm" onclick="switchBusiness('${b.id}');closeModal()">전환</button>` : `<span class="badge" style="background:var(--primary-light);color:var(--primary)">현재</span>`}
    </div>`).join('');

  const html = `
    <div style="margin-bottom:16px">
      ${rows}
    </div>
    <div style="display:flex;gap:8px;align-items:center">
      <input class="form-control" id="new-biz-name" placeholder="새 사업체명" style="flex:1">
      <button class="btn btn-primary" onclick="addBiz()">+ 추가</button>
    </div>
    <div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`;
  openModal('사업체 관리', html);
}

function addBiz() {
  const name = document.getElementById('new-biz-name').value.trim();
  if (!name) { alert('사업체명을 입력하세요.'); return; }
  businesses.push({ id: uid(), name });
  saveBusinesses();
  openBizManager();
  renderSidebarBiz();
}

function renameBiz(id) {
  const name = document.getElementById('biz-name-' + id)?.value.trim();
  if (!name) return;
  const b = businesses.find(b => b.id === id);
  if (b) { b.name = name; saveBusinesses(); renderSidebarBiz(); openBizManager(); }
}

function deleteBiz(id) {
  const b = businesses.find(b => b.id === id);
  if (!b || id === 'default') return;
  if (!confirm(`"${b.name}" 사업체를 삭제하시겠습니까?\n※ 해당 사업체의 모든 데이터도 함께 삭제됩니다.`)) return;
  ['acc_transactions','acc_company','acc_quotes','acc_recurring'].forEach(k =>
    localStorage.removeItem(k + '__' + id)
  );
  cloudDeleteBiz(id);
  businesses = businesses.filter(b => b.id !== id);
  saveBusinesses();
  if (currentBizId === id) switchBusiness('default');
  else { renderSidebarBiz(); openBizManager(); }
}

function uid()  { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function debounce(fn, ms) { let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); }; }
// 검색 재렌더 후 입력창 포커스·커서 위치 복원 (한글 입력 끊김 방지)
function refocusSearch(el, sel, pos) {
  const input = el.querySelector(sel);
  if (!input) return;
  input.focus();
  try { input.setSelectionRange(pos, pos); } catch (_) {}
}
function fmt(n) { return Number(n || 0).toLocaleString('ko-KR'); }
function localDateStr(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function today(){ return localDateStr(new Date()); }

// ── Period ────────────────────────────────────────────────
let currentPeriod    = 'month';
let customDateFrom   = '';
let customDateTo     = '';

let summaryTab        = '거래처별';
let summaryAllBiz     = false;
let summaryPeriod     = 'month';
let summaryCustomFrom = '';
let summaryCustomTo   = '';
let summaryVendorSort      = 'total_desc';
let summaryVendorFilter    = '';
let summaryUnpaidOnly      = false;
let summarySalesSort    = 'date_desc';
let summarySalesType    = '';
let summarySalesVendorId = '';
let itemMatchWindow     = 14;
let summaryAccountSort  = 'amt_desc';
let currentReportYear = new Date().getFullYear();

function getPeriodRange(period) {
  const now = new Date();
  const str = localDateStr;
  switch (period) {
    case 'today':     { const d = str(now); return { start: d, end: d }; }
    case 'yesterday': { const y = new Date(now); y.setDate(y.getDate()-1); const d = str(y); return { start: d, end: d }; }
    case 'month':     return { start: str(new Date(now.getFullYear(), now.getMonth(), 1)), end: str(new Date(now.getFullYear(), now.getMonth()+1, 0)) };
    case 'lastmonth': return { start: str(new Date(now.getFullYear(), now.getMonth()-1, 1)), end: str(new Date(now.getFullYear(), now.getMonth(), 0)) };
    case 'custom':    return { start: customDateFrom || '0000-01-01', end: customDateTo || '9999-12-31' };
    default:          return { start: '0000-01-01', end: '9999-12-31' };
  }
}

function periodLabel(p) {
  return { today:'오늘', yesterday:'전일', month:'이달', lastmonth:'전달', all:'전체', custom:'직접입력' }[p] || '';
}

// ── Bulk Selection ────────────────────────────────────────
const _sel = { vendors: new Set(), items: new Set(), txRows: new Set(), quotes: new Set() };
const _lastSelIdx = {};

function toggleSel(page, id) {
  _sel[page].has(id) ? _sel[page].delete(id) : _sel[page].add(id);
  _updateSelUI(page);
}
function selCbClick(e, page, id) {
  const allCbs = [...document.querySelectorAll(`.sel-cb[data-page="${page}"]`)];
  const cur = e.currentTarget;
  const curIdx = allCbs.indexOf(cur);
  if (e.shiftKey && _lastSelIdx[page] != null) {
    const a = Math.min(_lastSelIdx[page], curIdx);
    const b = Math.max(_lastSelIdx[page], curIdx);
    const target = cur.checked;
    allCbs.slice(a, b + 1).forEach(cb => {
      cb.checked = target;
      target ? _sel[page].add(cb.value) : _sel[page].delete(cb.value);
    });
  } else {
    cur.checked ? _sel[page].add(id) : _sel[page].delete(id);
  }
  _lastSelIdx[page] = curIdx;
  _updateSelUI(page);
}
function selAll(page, chk) {
  document.querySelectorAll(`.sel-cb[data-page="${page}"]`).forEach(cb => {
    cb.checked = chk.checked;
    chk.checked ? _sel[page].add(cb.value) : _sel[page].delete(cb.value);
  });
  _lastSelIdx[page] = null;
  _updateSelUI(page);
}
function _updateSelUI(page) {
  const s   = _sel[page];
  const btn = document.getElementById(`sel-del-${page}`);
  if (btn) { btn.textContent = `선택 삭제 (${s.size}건)`; btn.style.display = s.size ? '' : 'none'; }
  const bulkBtn = document.getElementById(`sel-bulk-${page}`);
  if (bulkBtn) { bulkBtn.textContent = `✏ 일괄 변경 (${s.size}건)`; bulkBtn.style.display = s.size ? '' : 'none'; }
  const moveBtn = document.getElementById(`sel-move-${page}`);
  if (moveBtn) { moveBtn.textContent = `🔁 사업체 이동 (${s.size}건)`; moveBtn.style.display = s.size ? '' : 'none'; }
  const copyBtn = document.getElementById(`sel-copy-${page}`);
  if (copyBtn) { copyBtn.textContent = `📋 복사 (${s.size}건)`; copyBtn.style.display = s.size ? '' : 'none'; }
  const all = document.querySelectorAll(`.sel-cb[data-page="${page}"]`);
  const hdr = document.getElementById(`sel-all-${page}`);
  if (hdr && all.length) hdr.checked = s.size === all.length;
}
function deleteSelected(page) {
  const s = _sel[page];
  if (!s.size) return;
  const noun = {vendors:'거래처', items:'품목', txRows:'거래', quotes:'견적/발주'}[page];
  if (!confirm(`선택한 ${s.size}개 ${noun}를 삭제하시겠습니까?`)) return;
  if (page==='vendors')  { vendors      = vendors.filter(v=>!s.has(v.id));      saveVendors(); }
  if (page==='items')    { items        = items.filter(i=>!s.has(i.id));         saveItems(); }
  if (page==='txRows')   { transactions = transactions.filter(t=>!s.has(t.id)); saveTransactions(); }
  if (page==='quotes')   { quotes       = quotes.filter(q=>!s.has(q.id));        saveQuotes(); }
  s.clear();
  render(currentPage);
}

// 거래처 상세에서 날짜/품목 클릭 → 거래내역 페이지에서 그 날짜 거래 표시
function _payeeKeyAttr(key) { return encodeURIComponent(String(key || '')).replace(/'/g, '%27'); }

function goToTxFromDetail(date, vendorId) {
  closeModal();
  const isPayee = String(vendorId || '').startsWith('payee:');
  const payee   = isPayee ? String(vendorId).slice(6) : '';
  txSearch = isPayee && payee !== '(기타)' ? payee : '';
  txFilter = { type: '', vendorId: isPayee ? '' : (vendorId || ''), dateFrom: date, dateTo: date, paid: '' };
  navigate('transactions');
}

// 거래처 구분(매출/매입)에 따라 필터링된 옵션 빌드
function _buildVendorOpts(type, selectedId) {
  return vendors
    .filter(v => !type || v.accountType === type || v.accountType === '매출+매입')
    .map(v => `<option value="${v.id}" ${v.id === selectedId ? 'selected' : ''}>${v.companyName}</option>`)
    .join('');
}

// 거래 복사 (행 단위)
function copyTransaction(id) {
  const t = transactions.find(t => t.id === id);
  if (!t) return;
  const copy = { ...t, id: uid(), date: today(), isPaid: false, paidAt: '', paidMethod: '' };
  copy.items = t.items.map(i => ({ ...i, _id: uid() }));
  openTransactionModal(copy);
}

// 세금납부 빠른 입력 (매입/세금납부 기본값으로 폼 오픈)
function openTaxPaymentModal() {
  openModal('세금납부 입력', `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="form-group"><label>날짜 *</label><input id="tp-date" class="form-control" type="date" value="${today()}"></div>
      <div class="form-group"><label>세금 종류 *</label>
        <select id="tp-cat" class="form-control">
          <option value="세금납부(부가세)">부가세</option>
          <option value="세금납부(소득세)">소득세 / 종합소득세</option>
          <option value="세금납부(기타)">기타 세금</option>
        </select>
      </div>
      <div class="form-group"><label>금액 (원) *</label>
        <input id="tp-amount" class="form-control" type="text" inputmode="numeric" placeholder="0" oninput="onNumInput(this)">
      </div>
      <div class="form-group"><label>메모</label>
        <input id="tp-memo" class="form-control" placeholder="예: 1기 확정 부가세, 2025년 종소세 등">
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button class="btn btn-ghost" onclick="closeModal()">취소</button>
        <button class="btn btn-primary" onclick="saveTaxPayment()">저장</button>
      </div>
    </div>
  `);
}
function saveTaxPayment() {
  const date   = document.getElementById('tp-date').value;
  const cat    = document.getElementById('tp-cat').value;
  const amount = parseNum('tp-amount');
  const memo   = document.getElementById('tp-memo').value.trim();
  if (!date) { alert('날짜를 입력하세요.'); return; }
  if (!amount) { alert('금액을 입력하세요.'); return; }
  transactions.push({
    id: uid(), date, type: '매입', accountCategory: cat, bizCategory: '기타',
    vendorId: '', payeeName: memo || cat.replace('세금납부(','').replace(')','') + ' 납부',
    paymentMethod: '계좌이체', isPaid: true, paidAt: date, paidMethod: '계좌이체',
    items: [{ _id: uid(), itemName: memo || cat, unit: '건', quantity: 1, unitPrice: amount, amount, tax: 0, taxExempt: true, notes: '' }]
  });
  saveTransactions();
  closeModal();
  render(currentPage);
}

// 선택 거래 일괄 복사 (오늘 날짜, 미결제로)
function copySelectedTx() {
  const ids = [..._sel.txRows];
  if (!ids.length) return;
  ids.forEach(id => {
    const t = transactions.find(t => t.id === id);
    if (!t) return;
    const copy = { ...t, id: uid(), date: today(), isPaid: false, paidAt: '', paidMethod: '' };
    copy.items = t.items.map(i => ({ ...i, _id: uid() }));
    transactions.push(copy);
  });
  saveTransactions();
  _sel.txRows.clear();
  render(currentPage);
}

// 선택한 거래를 다른 사업체로 이동
function moveTxBizModal() {
  const count = _sel.txRows.size;
  if (!count) return;
  const others = businesses.filter(b => b.id !== currentBizId);
  if (!others.length) { alert('이동할 다른 사업체가 없습니다.'); return; }
  openModal(`선택 ${count}건 사업체 이동`, `
    <div style="display:flex;flex-direction:column;gap:16px">
      <div class="form-group">
        <label>이동할 사업체</label>
        <select id="move-biz-target" class="form-control">
          ${others.map(b => `<option value="${b.id}">${b.name}</option>`).join('')}
        </select>
      </div>
      <p style="font-size:12px;color:var(--gray-500)">선택한 ${count}건을 현재 사업체에서 빼서 위 사업체로 옮깁니다.</p>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button class="btn btn-ghost" onclick="closeModal()">취소</button>
        <button class="btn btn-primary" onclick="doMoveTxBiz()">이동</button>
      </div>
    </div>
  `);
}

function doMoveTxBiz() {
  const targetId = document.getElementById('move-biz-target').value;
  if (!targetId) return;
  const ids = _sel.txRows;
  const moving = transactions.filter(t => ids.has(t.id));
  if (!moving.length) { closeModal(); return; }
  const targetKey = 'acc_transactions__' + targetId;
  let targetTxs = [];
  try { targetTxs = JSON.parse(localStorage.getItem(targetKey) || '[]'); } catch (e) {}
  localStorage.setItem(targetKey, JSON.stringify(targetTxs.concat(moving)));
  transactions = transactions.filter(t => !ids.has(t.id));
  saveTransactions();
  _sel.txRows.clear();
  closeModal();
  const tname = businesses.find(b => b.id === targetId)?.name || '';
  render(currentPage);
  alert(`${moving.length}건을 "${tname}"(으)로 이동했습니다.`);
}

function bulkEditTxModal() {
  const count = _sel.txRows.size;
  if (!count) return;
  openModal(`선택 ${count}건 일괄 변경`, `
    <div style="display:flex;flex-direction:column;gap:16px">
      <div class="form-group">
        <label>사업 구분 변경 <span style="font-size:11px;color:var(--gray-400)">(비워두면 변경 안 함)</span></label>
        <select id="bulk-biz-cat" class="form-control">
          <option value="">-- 변경 안 함 --</option>
          ${['제조업','유통업','기타'].map(o=>`<option value="${o}">${o}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label>계정 구분 변경 <span style="font-size:11px;color:var(--gray-400)">(비워두면 변경 안 함)</span></label>
        <select id="bulk-ac-cat" class="form-control">
          <option value="">-- 변경 안 함 --</option>
          ${['매출','매입(상품)','매입(경비)','매입(원재료)','매입(기타)'].map(o=>`<option value="${o}">${o}</option>`).join('')}
        </select>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button class="btn btn-ghost" onclick="closeModal()">취소</button>
        <button class="btn btn-primary" onclick="doBulkEditTx()">적용</button>
      </div>
    </div>
  `);
}

function doBulkEditTx() {
  const bizCat = document.getElementById('bulk-biz-cat').value;
  const acCat  = document.getElementById('bulk-ac-cat').value;
  if (!bizCat && !acCat) { closeModal(); return; }
  const ids = _sel.txRows;
  transactions.forEach(t => {
    if (!ids.has(t.id)) return;
    if (bizCat) t.bizCategory = bizCat;
    if (acCat)  t.accountCategory = acCat;
  });
  saveTransactions();
  _sel.txRows.clear();
  closeModal();
  render(currentPage);
}

// ── Router ────────────────────────────────────────────────
let currentPage = 'home';

function navigate(page) {
  currentPage = page;
  _cloudRenderPending = false;
  document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.page === page));
  document.querySelectorAll('.page').forEach(el => el.classList.toggle('hidden', el.id !== 'page-' + page));
  render(page);
  if (page === 'candidates') startCandidatesAutoSync();
  else stopCandidatesAutoSync();
}

// ── 반복 거래 (매월 자동 등록) ────────────────────────────
function loadRecurring()     { return DB.load('acc_recurring', '[]'); }
function saveRecurring(list) { DB.save('acc_recurring', list); }

function runRecurringTransactions() {
  const list = loadRecurring();
  if (!list.length) return;
  const now = today();
  const ym  = now.slice(0, 7);
  const todayDay = Number(now.slice(8, 10));
  let changed = false;
  list.forEach(r => {
    if (r.enabled === false || r.lastRun === ym) return;
    const lastDay = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
    const day = Math.min(r.day, lastDay);
    if (todayDay < day) return;
    const date = ym + '-' + String(day).padStart(2, '0');
    transactions.push({ id: uid(), date, type: r.type, accountCategory: r.accountCategory, bizCategory: r.bizCategory || '기타',
      vendorId: r.vendorId || '', payeeName: r.payeeName || '', paymentMethod: r.paymentMethod || '계좌이체',
      isPaid: !!r.isPaid, paidAt: r.isPaid ? date : '', paidMethod: r.isPaid ? (r.paymentMethod || '계좌이체') : '',
      items: r.items.map(i => ({ ...i, _id: uid() })) });
    r.lastRun = ym;
    changed = true;
  });
  if (changed) { saveTransactions(); saveRecurring(list); }
}

function addRecurringFromTx(id) {
  const t = transactions.find(t => t.id === id);
  if (!t) return;
  const d = prompt('매월 며칠에 자동 등록할까요? (1~31)', String(Number(t.date.slice(8, 10))));
  if (d == null) return;
  const day = parseInt(d, 10);
  if (!(day >= 1 && day <= 31)) { alert('1~31 사이 숫자를 입력하세요.'); return; }
  const list = loadRecurring();
  list.push({ id: uid(), day, enabled: true, lastRun: today().slice(0, 7),
    type: t.type, accountCategory: t.accountCategory, bizCategory: t.bizCategory,
    vendorId: t.vendorId || '', payeeName: t.payeeName || '', paymentMethod: t.paymentMethod || '',
    isPaid: !!t.isPaid, items: t.items.map(i => ({ ...i })) });
  saveRecurring(list);
  alert(`🔁 등록됐습니다. 다음 달부터 매월 ${day}일에 자동 입력됩니다.\n(거래내역 → 🔁 반복 거래에서 관리)`);
}

function openRecurringModal() {
  const list = loadRecurring();
  const rows = list.map((r, i) => {
    const v = vendors.find(v => v.id === r.vendorId);
    const amt = r.items.reduce((s, x) => s + (x.amount || 0) + (x.tax || 0), 0);
    return `<tr style="${r.enabled === false ? 'opacity:0.5' : ''}">
      <td style="text-align:center;white-space:nowrap">매월 ${r.day}일</td>
      <td>${r.type === '매출' ? '<span class="badge badge-sales">매출</span>' : '<span class="badge badge-purchase">매입</span>'}</td>
      <td>${v ? v.companyName : (r.payeeName || '-')}</td>
      <td>${r.items[0]?.itemName || '-'}${r.items.length > 1 ? ` 외 ${r.items.length - 1}건` : ''}</td>
      <td style="text-align:right">${fmt(amt)}원</td>
      <td><div class="td-actions">
        ${r.enabled === false
          ? `<button class="btn btn-success btn-sm" onclick="toggleRecurring(${i})">▶ 재개</button>`
          : `<button class="btn btn-ghost btn-sm" onclick="toggleRecurring(${i})">⏸ 중지</button>`}
        <button class="btn btn-danger btn-sm" onclick="deleteRecurring(${i})">🗑</button>
      </div></td>
    </tr>`;
  }).join('') || `<tr><td colspan="6"><div class="empty-state" style="padding:20px"><div class="empty-icon">🔁</div><p>등록된 반복 거래가 없습니다.<br>거래내역 행의 🔁 버튼으로 등록하세요.</p></div></td></tr>`;
  openModal('반복 거래 관리', `
    <p style="font-size:12px;color:var(--gray-500);margin-bottom:10px">임대료·통신비처럼 매달 같은 거래를 자동 입력합니다. 등록일이 지나서 앱을 열어도 그 달 치는 입력됩니다.</p>
    <div class="table-wrapper"><table>
      <thead><tr><th>주기</th><th>구분</th><th>거래처</th><th>품목</th><th style="text-align:right">금액</th><th>관리</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`, true);
}
function toggleRecurring(i) { const l = loadRecurring(); if (!l[i]) return; l[i].enabled = l[i].enabled === false; saveRecurring(l); openRecurringModal(); }
function deleteRecurring(i) { const l = loadRecurring(); if (!l[i]) return; if (!confirm('이 반복 거래를 삭제할까요?')) return; l.splice(i, 1); saveRecurring(l); openRecurringModal(); }

function render(page) {
  runRecurringTransactions();
  const el = document.getElementById('page-' + page);
  if (!el) return;
  if (page === 'home')         renderHome(el);
  if (page === 'summary')      renderSummary(el);
  if (page === 'vendors')      renderVendors(el);
  if (page === 'items')        renderItems(el);
  if (page === 'transactions') renderTransactions(el);
  if (page === 'journal')      renderJournal(el);
  if (page === 'quotes')       renderQuotes(el);
  if (page === 'tax')          renderTaxPage(el);
  if (page === 'candidates')   renderCandidatesPage(el);
  if (page === 'hometax')      renderHometax(el);
  if (page === 'docs')         renderDocs(el);
  if (page === 'sales' && typeof renderSalesNavi === 'function') renderSalesNavi(el);
}

// ── 도장 (이미지 생성·업로드, 문서 서명란에 자동 날인) ─────
const STAMP_FONT = "'궁서','Gungsuh','HYGungSo-Bold','Noto Serif CJK KR','Batang','바탕',serif";
const STAMP_CSS  = '.stm{position:relative;display:inline-block}.stm img{position:absolute;left:50%;top:50%;width:56px;height:56px;transform:translate(-50%,-48%);mix-blend-mode:multiply;opacity:.93;pointer-events:none}';

function stampUrl() { return (companyInfo && companyInfo.stamp && companyInfo.stamp.dataUrl) || ''; }
function stampMark(on, label) {
  const u = stampUrl();
  return `<span class="stm">${label || '(인)'}${on !== false && u ? `<img src="${u}" alt="">` : ''}</span>`;
}

// 전통 도장 배열: 오른쪽 열 위→아래, 그다음 왼쪽 열
function stampCols(text) {
  const ch = [...String(text || '').replace(/\s/g, '')];
  const right = Math.ceil(ch.length / 2);
  return [ch.slice(0, right), ch.slice(right)];
}

function stampSvg(style, t1, t2) {
  const R = '#d6232a';
  const cols = (cx, cy, boxH, maxFs) => {
    const [rt, lt] = stampCols(t2);
    const rows = Math.max(rt.length, lt.length, 1);
    const fs = Math.min(maxFs, Math.floor(boxH / rows) - 2);
    const lh = fs * 1.04, top = cy - (rows * lh) / 2;
    const dx = lt.length ? fs * 0.56 : 0;
    const put = (arr, x) => arr.map((c, i) => `<text x="${x}" y="${(top + (i + 0.84) * lh).toFixed(1)}" font-size="${fs}" text-anchor="middle" font-family="${STAMP_FONT}" font-weight="900" fill="${R}">${docEsc(c)}</text>`).join('');
    return put(rt, cx + dx) + put(lt, cx - dx);
  };
  let inner;
  if (style === 'round') {
    const n = [...(t1 || '')].length;
    const ring = n ? `<defs><path id="rp" d="M100,171 A71,71 0 1 1 100,29 A71,71 0 1 1 100,171"/></defs>
      <text font-size="21" font-family="${STAMP_FONT}" font-weight="900" fill="${R}" text-anchor="middle"><textPath href="#rp" startOffset="50%" textLength="${Math.min(380, n * 34)}" lengthAdjust="spacing">${docEsc(t1)}</textPath></text>` : '';
    inner = `<circle cx="100" cy="100" r="94" fill="none" stroke="${R}" stroke-width="6"/>
      <circle cx="100" cy="100" r="62" fill="none" stroke="${R}" stroke-width="2"/>${ring}${cols(100, 100, 84, 34)}`;
  } else {
    inner = `<rect x="12" y="12" width="176" height="176" rx="6" fill="none" stroke="${R}" stroke-width="8"/>${cols(100, 100, 156, 76)}`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200">${inner}</svg>`;
}

function stampSvgToPng(svg) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 240;
      c.getContext("2d").drawImage(img, 0, 0, 240, 240);
      res(c.toDataURL('image/png'));
    };
    img.onerror = () => rej(new Error('도장 이미지를 만들지 못했습니다'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}

// 사진으로 찍은 도장: 크기 축소 + 흰 배경 투명 처리
function stampFromFile(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const sc = Math.min(1, 300 / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * sc)), h = Math.max(1, Math.round(img.height * sc));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      const px = ctx.getImageData(0, 0, w, h), d = px.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = (d[i] + d[i + 1] + d[i + 2]) / 3;
        d[i + 3] = lum >= 235 ? 0 : lum <= 170 ? 255 : Math.round((235 - lum) / 65 * 255);
      }
      ctx.putImageData(px, 0, 0);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/png'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('이미지를 읽을 수 없습니다')); };
    img.src = url;
  });
}

let _stampDraft = null;

function openStampModal() {
  const ci = companyInfo, s = ci.stamp || {};
  const style = s.style || (ci.representative ? 'square' : 'round');
  _stampDraft = { style, t1: s.t1 != null ? s.t1 : (ci.name || ''),
    t2: s.t2 != null ? s.t2 : (style === 'round' ? '대표이사인' : (ci.representative || '') + '인'),
    dataUrl: s.dataUrl || '', uploaded: !!s.uploaded };
  const D = _stampDraft;
  openModal('🔴 도장 설정', `
    <p style="font-size:12px;color:var(--gray-500);margin-bottom:12px">견적서·거래명세서·계약서·검수보고서의 (인) 자리에 자동으로 찍힙니다. 글자를 바꾸거나 내 도장 사진을 올릴 수 있습니다.</p>
    <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px;font-size:13px">
      <label style="cursor:pointer"><input type="radio" name="stp-style" value="square" ${D.style === 'square' ? 'checked' : ''} onchange="stampStyleChange(this.value)"> 사각 (개인 이름 도장)</label>
      <label style="cursor:pointer"><input type="radio" name="stp-style" value="round" ${D.style === 'round' ? 'checked' : ''} onchange="stampStyleChange(this.value)"> 원형 (상호 + 대표이사인)</label>
      <label style="cursor:pointer"><input type="radio" name="stp-style" value="image" ${D.style === 'image' ? 'checked' : ''} onchange="stampStyleChange(this.value)"> 내 도장 사진</label>
    </div>
    <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start">
      <div style="flex:1;min-width:240px">
        <div class="form-group" id="stp-g1"><label>바깥 글자 (원형: 상호)</label><input id="stp-t1" class="form-control" value="${docEsc(D.t1)}" oninput="stampRefresh()"></div>
        <div class="form-group" id="stp-g2"><label>안쪽 글자 (예: 홍길동인 / 대표이사인)</label><input id="stp-t2" class="form-control" value="${docEsc(D.t2)}" oninput="stampRefresh()"></div>
        <div class="form-group" id="stp-g3"><label>도장 사진 올리기 <span style="font-size:11px;color:var(--gray-400)">(흰 종이에 찍은 도장 — 배경은 자동으로 투명 처리)</span></label>
          <input type="file" accept="image/*" class="form-control" onchange="stampUpload(this)"></div>
      </div>
      <div style="width:170px;text-align:center">
        <div style="width:160px;height:160px;border:1px dashed var(--gray-300);border-radius:8px;display:flex;align-items:center;justify-content:center;background:#fff">
          <img id="stp-prev" alt="" style="max-width:150px;max-height:150px;mix-blend-mode:multiply"></div>
        <div style="font-size:11px;color:var(--gray-400);margin-top:4px">미리보기</div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-danger" onclick="stampRemove()" style="margin-right:auto">도장 삭제</button>
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-primary" onclick="stampSave()">저장</button>
    </div>`);
  stampLayout();
  stampRefresh();
}

function stampLayout() {
  const img = _stampDraft.style === 'image';
  ['stp-g1', 'stp-g2'].forEach(id => { const e = document.getElementById(id); if (e) e.style.display = img ? 'none' : ''; });
  const g3 = document.getElementById('stp-g3'); if (g3) g3.style.display = img ? '' : 'none';
  const g1 = document.getElementById('stp-g1'); if (g1) g1.style.display = (!img && _stampDraft.style === 'round') ? '' : 'none';
}

function stampStyleChange(v) {
  const D = _stampDraft, rep = companyInfo.representative || '';
  D.style = v;
  const t2 = document.getElementById('stp-t2');
  if (t2) {
    if (v === 'round' && (t2.value === rep + '인' || !t2.value)) t2.value = '대표이사인';
    if (v === 'square' && (t2.value === '대표이사인' || !t2.value)) t2.value = rep + '인';
  }
  stampLayout();
  stampRefresh();
}

async function stampRefresh() {
  const D = _stampDraft, prev = document.getElementById('stp-prev');
  if (!D || !prev) return;
  if (D.style === 'image') { prev.src = D.uploaded ? D.dataUrl : ''; return; }
  D.t1 = document.getElementById('stp-t1')?.value.trim() || '';
  D.t2 = document.getElementById('stp-t2')?.value.trim() || '';
  try { D.dataUrl = await stampSvgToPng(stampSvg(D.style, D.t1, D.t2)); D.uploaded = false; prev.src = D.dataUrl; }
  catch (e) { prev.removeAttribute('src'); }
}

async function stampUpload(input) {
  const f = input.files[0];
  input.value = '';
  if (!f) return;
  try {
    _stampDraft.dataUrl = await stampFromFile(f);
    _stampDraft.uploaded = true;
    _stampDraft.style = 'image';
    document.querySelector('input[name="stp-style"][value="image"]').checked = true;
    stampLayout();
    document.getElementById('stp-prev').src = _stampDraft.dataUrl;
  } catch (e) { alert(e.message); }
}

function stampSave() {
  const D = _stampDraft;
  if (!D.dataUrl) { alert('도장 이미지가 없습니다. 글자를 입력하거나 사진을 올려주세요.'); return; }
  companyInfo = { ...companyInfo, stampOff: false, stamp: { style: D.style, t1: D.t1, t2: D.t2, dataUrl: D.dataUrl, uploaded: D.uploaded, manual: true } };
  saveCompanyInfo();
  closeModal();
  if (currentPage === 'docs') renderDocs(document.getElementById('page-docs'));
}

function stampRemove() {
  if (!confirm('저장된 도장을 삭제할까요? 문서에는 (인)만 표시됩니다.')) return;
  companyInfo = { ...companyInfo, stamp: null, stampOff: true };
  saveCompanyInfo();
  closeModal();
  if (currentPage === 'docs') renderDocs(document.getElementById('page-docs'));
}

// 처음 사용 시 대표자명(없으면 상호)으로 기본 도장 자동 생성
async function ensureDefaultStamp() {
  const ci = companyInfo;
  if (!ci || ci.stampOff || (ci.stamp && ci.stamp.dataUrl)) return;
  const rep = (ci.representative || '').trim(), name = (ci.name || '').trim();
  if (!rep && !name) return;
  const style = rep ? 'square' : 'round';
  const t1 = name, t2 = style === 'round' ? '대표이사인' : rep + '인';
  try {
    const dataUrl = await stampSvgToPng(stampSvg(style, t1, t2));
    companyInfo = { ...companyInfo, stamp: { style, t1, t2, dataUrl, uploaded: false, manual: false } };
    saveCompanyInfo();
  } catch (e) {}
}

// ── 서류 작성 (물품공급계약서 · 검수보고서) ────────────────
let docTpl    = 'contract';
let docRows   = [];
let docStates = {};

const DOC_TPLS = {
  contract:   { label: '📝 물품공급계약서' },
  inspection: { label: '✅ 검수보고서' },
  explain:    { label: '📮 소명서' }
};
const DOC_FIELDS = {
  contract:   ['title','date','delivDate','delivPlace','freight','vatMode','payMethod','payTerm','account','inspDays','warrantyMonths','lateRate','period','court','special'],
  inspection: ['no','poNo','title','date','delivDate','place','inspector','inspectorRank','witness','witnessRank','judge','opinion','action'],
  explain:    ['to','title','date','intro','conclusion','prevName','prevBno','prevRep','changeDate','changeNote','basis','extra','future','attach','closing']
};
const DOC_PLACEHOLDER_RE = /\[[^\]\n]*(입력|기재)[^\]\n]*\]/;
const DOC_CHECK_ITEMS = ['수량 확인', '규격·사양 일치', '외관 상태', '포장 상태', '성능·작동 상태'];
const PARTY_KEYS = [['name','상호'],['rep','대표자'],['bno','사업자번호'],['addr','주소'],['tel','연락처']];

function docEsc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function docNl(s)  { return docEsc(s).replace(/\n/g, '<br>'); }
function docNum(s) { return Number(String(s || '').replace(/[^0-9]/g, '')) || 0; }
function docFmtN(n) { return n ? Number(n).toLocaleString('ko-KR') : ''; }
function docBlank(s, w = 8) { return s ? `<b>${docEsc(s)}</b>` : `<span class="blank">${'&nbsp;'.repeat(w * 2)}</span>`; }

function numToKorean(n) {
  n = Math.round(Math.abs(Number(n) || 0));
  if (!n) return '영';
  const dg = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
  const sm = ['', '십', '백', '천'];
  const bg = ['', '만', '억', '조'];
  const parts = [];
  let u = 0;
  while (n > 0) {
    let g = n % 10000, s = '';
    for (let i = 3; i >= 0; i--) {
      const d = Math.floor(g / Math.pow(10, i)) % 10;
      if (d) s += dg[d] + sm[i];
    }
    if (s) parts.unshift(s + bg[u]);
    n = Math.floor(n / 10000);
    u++;
  }
  return parts.join('');
}

function josaRo(word) {
  const c = String(word || '').trim().slice(-1).charCodeAt(0);
  if (!(c >= 0xAC00 && c <= 0xD7A3)) return '(으)로';
  const jong = (c - 0xAC00) % 28;
  return jong === 0 || jong === 8 ? '로' : '으로';
}

function bizCompany(id) {
  try { return JSON.parse(localStorage.getItem('acc_company__' + id) || '{}') || {}; } catch { return {}; }
}

function docDefaults(tpl) {
  const ci = companyInfo || {};
  const me = { name: ci.name || '', rep: ci.representative || '', bno: ci.businessNumber || '', addr: ci.address || '', tel: ci.tel || '' };
  const ot = { name: '', rep: '', bno: '', addr: '', tel: '' };
  if (tpl === 'contract') return {
    role: 'supplier', vendorId: '', stamp: true, me, ot, rows: [{ name: '', spec: '', unit: '', qty: '', price: '' }],
    f: { title: '', date: today(), delivDate: '', delivPlace: '', freight: '공급자', vatMode: '별도', payMethod: '계좌이체',
         payTerm: '검수 합격 후 30일 이내', account: '', inspDays: '7', warrantyMonths: '12', lateRate: '0.1', period: '', court: '', special: '' }
  };
  const prevBiz = businesses.find(b => b.id !== currentBizId);
  const pc = prevBiz ? bizCompany(prevBiz.id) : {};
  const prevName = pc.name || (prevBiz ? prevBiz.name : '');
  const sameRep = prevName && pc.representative && pc.representative === me.rep;
  if (tpl === 'explain') return {
    role: 'supplier', vendorId: '', stamp: true, me, ot,
    rows: (() => {
      const invDoc = `전자세금계산서(수정분) · 거래명세서${prevName ? ` (${prevName} 명의 발행)` : ''}`;
      const R = [
        [invDoc, '프레시아', '대금 청구 및 정산을 위한 최종 발주처(고객사) 기준 명칭'],
        ['디자인 시안(인쇄사양서)', '유러피안', '실제 박스 겉면에 인쇄된 브랜드 명칭'],
        ['검수보고서(1차 제출분)', '와이팜', '공장 생산 및 검수 파트에서 구분하는 내부 프로젝트 명칭']
      ];
      return R.flatMap(([doc, brand, reason]) => ['800G', '600G'].map(spec => ({ doc, spec, name: `${brand} ${brand === '유러피안' ? spec.toLowerCase() : spec}`, reason })));
    })(),
    f: {
      to: '', title: '4월분 납품 관련 서류상 품목명 표기 상이에 대한 소명', date: today(),
      intro: '안녕하십니까.\n4월분 거래 증빙 자료 중 동일한 박스 제작 건에 대해 서류별 품목명이 다르게 기재된 사유를 아래와 같이 설명드립니다.',
      conclusion: '해당 건은 800G와 600G 두 가지 품목입니다.\n전자세금계산서, 인쇄사양서, 검수보고서에 기재된 품목은 규격별로 각각 박스 사이즈와 규격이 일치하는 동일 품목입니다(800G는 800G끼리, 600G는 600G끼리 동일).\n두 품목 모두 동일한 박스 규격에 인쇄 내용만 다르게 들어가는 작업이었으며, 업무 진행 단계와 담당 파트에 따라 부르는 명칭이 달라 서류상 표기에 차이가 생겼습니다.',
      prevName, prevBno: pc.businessNumber || '', prevRep: pc.representative || '', changeDate: '',
      changeNote: prevName ? `4월분 납품 및 세금계산서 발행은 이전 사업자인 ${prevName}${pc.businessNumber ? `(사업자등록번호 ${pc.businessNumber})` : ''} 명의로 진행되었으며, 이후 사업자 변경에 따라 ${me.name || '현 사업자'}${me.bno ? `(사업자등록번호 ${me.bno})` : ''} 명의로 거래를 이어가고 있습니다.${sameRep ? `\n두 사업자의 대표자는 ${me.rep}${josaRo(me.rep)} 동일합니다.` : ''}\n[사업자 변경 사유를 입력하세요]` : '',
      basis: '이미 제출한 인쇄사양서의 800G·600G 박스 사이즈 및 규격을 확인하시면, 청구된 거래명세서상의 800G·600G 품목과 각각 동일한 제품임을 확인하실 수 있습니다.\n즉, 물리적으로 같은 박스에 대해 영업·디자인·생산 파트별로 명칭만 다르게 기재된 표기상의 차이입니다.',
      extra: '[검수보고서에 함께 기재된 500G의 사유를 입력하세요]',
      future: '향후 제출하는 모든 서류의 품목명을 발주처 기준으로 일원화하여 업무에 혼선이 없도록 관리하겠습니다.',
      attach: '인쇄사양서(디자인 시안) 사본 1부\n전자세금계산서(수정분) 사본 1부\n거래명세서 사본 1부\n검수보고서(1차 제출분) 사본 1부' + (prevName ? `\n사업자등록증 사본(${prevName}, ${me.name || '현 사업자'}) 각 1부` : ''),
      closing: '이 점 너른 양해 부탁드립니다.\n감사합니다.'
    }
  };
  return {
    role: 'buyer', vendorId: '', stamp: true, me, ot, rows: [{ name: '', spec: '', unit: '', ord: '', del: '', pass: '', rej: '', note: '' }],
    checks: DOC_CHECK_ITEMS.map(i => ({ item: i, res: '적합', note: '' })),
    f: { no: '', poNo: '', title: '', date: today(), delivDate: '', place: '', inspector: '', inspectorRank: '', witness: '', witnessRank: '', judge: '합격', opinion: '', action: '' }
  };
}

function docLoadState(tpl) {
  if (docStates[tpl]) return docStates[tpl];
  const base = docDefaults(tpl);
  const saved = DB.load('acc_doc_draft_' + tpl, '{}');
  if (saved && saved.f) {
    base.role = saved.role || base.role;
    base.vendorId = saved.vendorId || '';
    base.stamp = saved.stamp !== false;
    base.ot = { ...base.ot, ...(saved.ot || {}) };
    base.me = { ...base.me, ...Object.fromEntries(Object.entries(saved.me || {}).filter(([, v]) => v)) };
    base.f = { ...base.f, ...saved.f, date: today() };
    if (saved.rows && saved.rows.length) base.rows = saved.rows;
    if (saved.checks && saved.checks.length) base.checks = saved.checks;
  }
  docStates[tpl] = base;
  return base;
}

function docCollect() {
  const st = docLoadState(docTpl);
  const g = id => document.getElementById(id)?.value ?? '';
  const stampBox = document.getElementById('doc-stamp');
  const d = { role: document.querySelector('input[name="doc-role"]:checked')?.value || st.role, vendorId: g('doc-vendor'),
              stamp: stampBox ? stampBox.checked : st.stamp !== false,
              me: {}, ot: {}, f: {}, rows: docRows.map(r => ({ ...r })) };
  PARTY_KEYS.forEach(([k]) => { d.me[k] = g('doc-me-' + k).trim(); d.ot[k] = g('doc-ot-' + k).trim(); });
  DOC_FIELDS[docTpl].forEach(k => { d.f[k] = g('doc-f-' + k).trim(); });
  if (docTpl === 'inspection') d.checks = DOC_CHECK_ITEMS.map((item, i) => ({ item, res: g('doc-chk-res-' + i), note: g('doc-chk-note-' + i).trim() }));
  return d;
}

function docSwitchTpl(tpl) {
  if (document.getElementById('doc-form')) docStates[docTpl] = docCollect();
  docTpl = tpl;
  renderDocs(document.getElementById('page-docs'));
}

function renderDocs(el) {
  const st = docLoadState(docTpl);
  docRows = st.rows.map(r => ({ ...r }));
  const f = st.f;
  const inp  = (id, label, val, ph, cls) => `<div class="form-group ${cls || ''}"><label>${label}</label><input id="${id}" class="form-control" value="${docEsc(val)}" placeholder="${docEsc(ph || '')}"></div>`;
  const sel  = (id, label, val, opts) => `<div class="form-group"><label>${label}</label><select id="${id}" class="form-control">${opts.map(o => `<option ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select></div>`;
  const area = (id, label, val, ph) => `<div class="form-group full"><label>${label}</label><textarea id="${id}" class="form-control" rows="3" placeholder="${docEsc(ph || '')}">${docEsc(val)}</textarea></div>`;
  const party = (pfx, title, p) => `<div class="card" style="margin-bottom:12px"><div class="card-title" style="margin-bottom:8px">${title}</div>
    <div class="form-grid">${PARTY_KEYS.map(([k, l]) => inp(`doc-${pfx}-${k}`, l, p[k], '', k === 'addr' ? 'full' : '')).join('')}</div></div>`;

  const tabs = Object.entries(DOC_TPLS).map(([k, v]) => `<button class="period-btn ${docTpl === k ? 'active' : ''}" onclick="docSwitchTpl('${k}')">${v.label}</button>`).join('');
  const vOpts = vendors.map(v => `<option value="${v.id}" ${st.vendorId === v.id ? 'selected' : ''}>${docEsc(v.companyName)}</option>`).join('');

  const roleLabels = docTpl === 'contract'
    ? [['supplier', '내가 공급자 (을)'], ['buyer', '내가 공급받는자 (갑)']]
    : [['buyer', '내가 발주처 (검수하는 쪽)'], ['supplier', '내가 납품업체']];
  const bizSel = businesses.length > 1 ? `<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;font-size:13px"><b>내 사업체</b>
    <select class="form-control" style="width:auto;min-width:180px" onchange="switchBusiness(this.value)">${businesses.map(b => `<option value="${b.id}" ${b.id === currentBizId ? 'selected' : ''}>${docEsc(b.name)}</option>`).join('')}</select>
    <span style="font-size:11px;color:var(--gray-400)">바꾸면 내 회사 정보·도장·거래내역이 그 사업체 것으로 바뀝니다</span></div>` : '';
  const roleHtml = bizSel + `<div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px;font-size:13px"><b>내 입장</b>
    ${roleLabels.map(([v, l]) => `<label style="cursor:pointer"><input type="radio" name="doc-role" value="${v}" ${st.role === v ? 'checked' : ''}> ${l}</label>`).join('')}</div>`;

  let fields = '', fieldsAfter = '';
  const isExplain = docTpl === 'explain';
  if (docTpl === 'contract') {
    fields = `<div class="form-grid">
      ${inp('doc-f-title', '계약명', f.title, '예: ○○ 자재 공급 계약', 'full')}
      ${inp('doc-f-date', '계약일', f.date)}
      ${inp('doc-f-period', '계약기간 (선택)', f.period, '예: 2026-10-15 ~ 2027-10-14')}
      ${inp('doc-f-delivDate', '납품기한', f.delivDate, '예: 2026년 11월 15일 / 계약일로부터 14일 이내')}
      ${inp('doc-f-delivPlace', '납품장소', f.delivPlace, '예: 갑의 ○○공장')}
      ${sel('doc-f-freight', '운송비·하역비 부담', f.freight, ['공급자', '공급받는자'])}
      ${sel('doc-f-vatMode', '부가가치세', f.vatMode, ['별도', '포함'])}
      ${sel('doc-f-payMethod', '대금 지급방법', f.payMethod, ['계좌이체', '현금', '어음', '기타'])}
      ${inp('doc-f-payTerm', '대금 지급시기', f.payTerm, '예: 검수 합격 후 30일 이내')}
      ${inp('doc-f-account', '입금계좌 (을)', f.account, '예: ○○은행 000-0000-0000 (예금주)', 'full')}
      ${inp('doc-f-inspDays', '검수기간 (일)', f.inspDays)}
      ${inp('doc-f-warrantyMonths', '품질보증기간 (개월)', f.warrantyMonths)}
      ${inp('doc-f-lateRate', '지체상금률 (1일당 %)', f.lateRate)}
      ${inp('doc-f-court', '관할법원', f.court, '예: 서울중앙지방법원')}
      ${area('doc-f-special', '특약사항', f.special, '추가로 합의한 내용을 줄바꿈으로 입력 (없으면 비워두세요)')}
    </div>`;
  } else if (docTpl === 'explain') {
    const big = (id, label, val, ph, rows) => `<div class="form-group full"><label>${label}</label><textarea id="${id}" class="form-control" rows="${rows || 3}" placeholder="${docEsc(ph || '')}">${docEsc(val)}</textarea></div>`;
    fields = `<div class="form-grid">
      ${inp('doc-f-to', '수신', f.to, '예: ○○○○진흥원 사업담당자 귀하', 'full')}
      ${inp('doc-f-title', '제목', f.title, '', 'full')}
      ${inp('doc-f-date', '작성일', f.date)}
      ${big('doc-f-intro', '서두 (인사)', f.intro, '', 3)}
      ${big('doc-f-conclusion', '1. 결론', f.conclusion, '한 문장으로 먼저 결론을 적으세요', 4)}
    </div>
    <div class="card" style="margin:12px 0"><div class="card-title" style="margin-bottom:8px">사업자 변경 <span style="font-size:11px;font-weight:400;color:var(--gray-400)">(이전 사업자 명의 거래가 있을 때 — 상호를 비우면 문서에서 빠짐)</span></div>
      ${businesses.length > 1 ? `<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;font-size:13px">이전 사업자 불러오기
        <select class="form-control" style="width:auto;min-width:160px" onchange="docPickPrevBiz(this.value)"><option value="">선택</option>${businesses.filter(b => b.id !== currentBizId).map(b => `<option value="${b.id}">${docEsc(b.name)}</option>`).join('')}</select></div>` : ''}
      <div class="form-grid">
        ${inp('doc-f-prevName', '이전 상호', f.prevName, '예: 실버캐슬')}
        ${inp('doc-f-prevBno', '이전 사업자번호', f.prevBno)}
        ${inp('doc-f-prevRep', '이전 대표자', f.prevRep)}
        ${inp('doc-f-changeDate', '사업자 변경 시점', f.changeDate, '예: 2026년 5월 / 2026-05-01')}
        ${big('doc-f-changeNote', '사업자 변경 경위 (문서 2항)', f.changeNote, '', 4)}
      </div>
    </div>`;
    fieldsAfter = `<div class="form-grid">
      ${big('doc-f-basis', '3. 동일 품목 확인 근거', f.basis, '어떤 증빙에서 확인할 수 있는지', 4)}
      ${big('doc-f-extra', '4. 추가 설명 (비우면 문서에서 빠짐)', f.extra, '예: 서류 간 규격·수량이 다른 부분의 사유', 3)}
      ${big('doc-f-future', '5. 향후 조치', f.future, '', 2)}
      ${big('doc-f-attach', '첨부 증빙 (한 줄에 하나씩 — 문서에 번호가 붙습니다)', f.attach, '', 4)}
      ${big('doc-f-closing', '맺음말', f.closing, '', 2)}
    </div>`;
  } else {
    fields = `<div class="form-grid">
      ${inp('doc-f-title', '건명 (계약명·품명)', f.title, '예: ○○ 자재 납품', 'full')}
      ${inp('doc-f-no', '검수보고서 번호', f.no, '예: INS-2026-001')}
      ${inp('doc-f-poNo', '발주·계약번호', f.poNo)}
      ${inp('doc-f-date', '검수일자', f.date)}
      ${inp('doc-f-delivDate', '납품일자', f.delivDate)}
      ${inp('doc-f-place', '검수장소', f.place)}
      ${inp('doc-f-inspector', '검수자 성명', f.inspector)}
      ${inp('doc-f-inspectorRank', '검수자 직책', f.inspectorRank)}
      ${inp('doc-f-witness', '입회자 성명', f.witness)}
      ${inp('doc-f-witnessRank', '입회자 직책', f.witnessRank)}
    </div>
    <div class="card" style="margin:12px 0"><div class="card-title" style="margin-bottom:8px">검사 항목</div>
      <div class="table-wrapper"><table><thead><tr><th>항목</th><th style="width:120px">결과</th><th>비고</th></tr></thead><tbody>
      ${st.checks.map((c, i) => `<tr><td>${c.item}</td>
        <td><select id="doc-chk-res-${i}" class="form-control">${['적합', '부적합', '해당없음'].map(o => `<option ${o === c.res ? 'selected' : ''}>${o}</option>`).join('')}</select></td>
        <td><input id="doc-chk-note-${i}" class="form-control" value="${docEsc(c.note)}"></td></tr>`).join('')}
      </tbody></table></div></div>
    <div class="form-grid">
      ${sel('doc-f-judge', '종합 판정', f.judge, ['합격', '조건부 합격', '불합격'])}
      ${area('doc-f-opinion', '검수 의견', f.opinion, '불량·부족 내용, 특이사항 등')}
      ${area('doc-f-action', '후속 조치', f.action, '예: 불량품 3개 교환 요청, 부족분 10월 20일까지 추가 납품')}
    </div>`;
  }

  el.innerHTML = `
    <div class="page-header"><div>
      <div class="page-title">📄 서류 작성</div>
      <div class="page-subtitle">양식을 고르고 빈칸을 채운 뒤 <b>생성하기</b>를 누르면 인쇄·PDF·Word용 문서가 만들어집니다</div>
    </div>
    <button class="btn btn-ghost btn-sm" onclick="openStampModal()">🔴 도장 설정</button></div>
    <div style="display:flex;gap:4px;margin-bottom:16px;flex-wrap:wrap">${tabs}</div>
    <div id="doc-form">
      ${isExplain ? bizSel : roleHtml}
      <div class="card" style="margin-bottom:12px;${isExplain ? 'display:none' : ''}">
        <div class="card-title" style="margin-bottom:8px">상대방 거래처 · 거래 불러오기 <span style="font-size:11px;font-weight:400;color:var(--gray-400)">(선택 — 안 쓰고 직접 입력해도 됩니다)</span></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <select id="doc-vendor" class="form-control" style="flex:1;min-width:200px" onchange="docPickVendor()"><option value="">거래처 선택 (또는 아래 직접 입력)</option>${vOpts}</select>
          <select id="doc-tx" class="form-control" style="flex:1;min-width:240px" onchange="docPickTx()"></select>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:12px">
        ${party('me', isExplain ? '발신 (내 회사)' : '내 회사', st.me)}
        ${isExplain ? '' : party('ot', '상대방', st.ot)}
      </div>
      ${fields}
      <div class="card" style="margin:12px 0"><div class="card-title" style="margin-bottom:8px">${docTpl === 'contract' ? '공급물품 내역' : isExplain ? '2. 서류별 품목명 표기 대조' : '검수 품목'}</div>
        <div id="doc-rows"></div>
        <button class="btn btn-ghost btn-sm" style="margin-top:8px" onclick="docAddRow()">+ ${isExplain ? '서류 추가' : '품목 추가'}</button>
      </div>
      ${fieldsAfter}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary" onclick="docGenerate()">📄 생성하기</button>
        <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;margin:0 6px" title="${stampUrl() ? '' : '도장이 아직 없습니다. 도장 설정에서 만들어주세요'}">
          <input type="checkbox" id="doc-stamp" ${st.stamp !== false && stampUrl() ? 'checked' : ''} ${stampUrl() ? '' : 'disabled'}> 🔴 도장 찍기${stampUrl() ? '' : ' (도장 없음)'}</label>
        <button class="btn btn-ghost" onclick="docReset()">↺ 초기화</button>
      </div>
      <div style="font-size:11px;color:var(--gray-400);margin-top:10px">${docTpl === 'contract' ? '※ 일반적인 물품공급계약 양식입니다. 금액이 크거나 특수한 계약은 서명 전에 전문가(법무사·변호사) 검토를 받으세요.' : isExplain ? '※ [ ] 안의 안내 문구가 남아 있으면 생성할 때 알려드립니다. 소명 내용은 제출 증빙과 사실이 일치해야 합니다.' : '※ 수량 불일치 품목은 문서에 자동으로 표시됩니다.'}</div>
    </div>`;
  docRenderTxOptions();
  docRenderRows();
}

function docRenderTxOptions() {
  const sel = document.getElementById('doc-tx');
  if (!sel) return;
  const vid = document.getElementById('doc-vendor')?.value || '';
  const list = transactions.filter(t => !vid || t.vendorId === vid).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40);
  sel.innerHTML = `<option value="">거래내역에서 품목 불러오기</option>` + list.map(t => {
    const v = vendors.find(v => v.id === t.vendorId);
    const total = t.items.reduce((s, i) => s + (i.amount || 0) + (i.tax || 0), 0);
    return `<option value="${t.id}">${t.date} · ${docEsc(v ? v.companyName : (t.payeeName || '-'))} · ${t.type} · ${fmt(total)}원</option>`;
  }).join('');
}

function docPickVendor() {
  const v = vendors.find(v => v.id === document.getElementById('doc-vendor').value);
  if (v) {
    const set = (k, val) => { const el = document.getElementById('doc-ot-' + k); if (el) el.value = val || ''; };
    set('name', v.companyName); set('rep', v.representative); set('bno', v.businessNumber); set('addr', v.address); set('tel', v.tel || v.phone || '');
  }
  docRenderTxOptions();
}

function docPickPrevBiz(id) {
  if (!id) return;
  const c = bizCompany(id), b = businesses.find(x => x.id === id) || {};
  const set = (k, v) => { const el = document.getElementById('doc-f-' + k); if (el) el.value = v || ''; };
  set('prevName', c.name || b.name); set('prevBno', c.businessNumber); set('prevRep', c.representative);
}

function docPickTx() {
  const t = transactions.find(t => t.id === document.getElementById('doc-tx').value);
  if (!t) return;
  const vs = document.getElementById('doc-vendor');
  if (t.vendorId && !vs.value) { vs.value = t.vendorId; docPickVendor(); document.getElementById('doc-tx').value = t.id; }
  docRows = t.items.map(i => {
    const m = items.find(x => x.id === i.itemId) || {};
    const q = docFmtN(i.quantity);
    return docTpl === 'contract'
      ? { name: i.itemName || '', spec: i.spec || m.spec || '', unit: i.unit || '', qty: q, price: docFmtN(i.unitPrice) }
      : { name: i.itemName || '', spec: i.spec || m.spec || '', unit: i.unit || '', ord: q, del: q, pass: q, rej: '', note: '' };
  });
  docRenderRows();
}

function docAddRow() {
  docRows.push(docTpl === 'contract' ? { name: '', spec: '', unit: '', qty: '', price: '' } : docTpl === 'explain' ? { doc: '', spec: '', name: '', reason: '' } : { name: '', spec: '', unit: '', ord: '', del: '', pass: '', rej: '', note: '' });
  docRenderRows();
}
function docDelRow(i) {
  docRows.splice(i, 1);
  if (!docRows.length) docAddRow(); else docRenderRows();
}

function docRowEdit(i, k, el) {
  if (['qty', 'price', 'ord', 'del', 'pass'].includes(k)) fmtField(el);
  docRows[i][k] = el.value;
  const tr = el.closest('tr');
  if (docTpl === 'contract') {
    const c = tr.querySelector('.doc-amt');
    if (c) c.textContent = docFmtN(docNum(docRows[i].qty) * docNum(docRows[i].price));
  } else if (k === 'del' || k === 'pass') {
    const r = docRows[i];
    const rej = Math.max(0, docNum(r.del) - docNum(r.pass));
    r.rej = rej ? String(rej) : '';
    const c = tr.querySelector('.doc-rej');
    if (c) c.textContent = r.rej || '0';
  }
}

function docRenderRows() {
  const box = document.getElementById('doc-rows');
  if (!box) return;
  const ti = (i, k, ph, w) => `<input class="form-control" style="min-width:${w}px" placeholder="${ph}" value="${docEsc(docRows[i][k])}" oninput="docRowEdit(${i},'${k}',this)">`;
  const ni = (i, k, w) => `<input class="form-control" type="text" inputmode="numeric" style="min-width:${w}px;text-align:right" value="${docEsc(docRows[i][k])}" oninput="docRowEdit(${i},'${k}',this)">`;
  const del = i => `<td style="text-align:center"><button class="btn btn-danger btn-sm" onclick="docDelRow(${i})">✕</button></td>`;
  let head, body;
  if (docTpl === 'explain') {
    const ta = (i, k, ph, w) => `<textarea class="form-control" rows="2" style="min-width:${w}px" placeholder="${ph}" oninput="docRowEdit(${i},'${k}',this)">${docEsc(docRows[i][k])}</textarea>`;
    head = '<th style="width:28%">서류</th><th style="width:90px">품목(규격)</th><th style="width:22%">기재된 품목명</th><th>명칭 기준 · 사유</th><th style="width:40px"></th>';
    body = docRows.map((r, i) => `<tr><td>${ta(i, 'doc', '예: 거래명세서', 140)}</td><td>${ti(i, 'spec', '800G', 70)}</td><td>${ta(i, 'name', '예: 프레시아 800G', 110)}</td><td>${ta(i, 'reason', '왜 이 이름으로 적혔는지 (같은 서류면 같은 내용)', 170)}</td>${del(i)}</tr>`).join('');
  } else if (docTpl === 'contract') {
    head = '<th>품명</th><th>규격</th><th style="width:70px">단위</th><th style="width:90px">수량</th><th style="width:110px">단가</th><th style="width:110px;text-align:right">금액</th><th style="width:40px"></th>';
    body = docRows.map((r, i) => `<tr><td>${ti(i, 'name', '품명', 140)}</td><td>${ti(i, 'spec', '규격', 100)}</td><td>${ti(i, 'unit', 'EA', 50)}</td>
      <td>${ni(i, 'qty', 70)}</td><td>${ni(i, 'price', 90)}</td><td class="doc-amt" style="text-align:right">${docFmtN(docNum(r.qty) * docNum(r.price))}</td>${del(i)}</tr>`).join('');
  } else {
    head = '<th>품명</th><th>규격</th><th style="width:70px">단위</th><th style="width:90px">발주수량</th><th style="width:90px">납품수량</th><th style="width:90px">합격수량</th><th style="width:80px;text-align:right">불합격</th><th>비고</th><th style="width:40px"></th>';
    body = docRows.map((r, i) => `<tr><td>${ti(i, 'name', '품명', 130)}</td><td>${ti(i, 'spec', '규격', 90)}</td><td>${ti(i, 'unit', 'EA', 50)}</td>
      <td>${ni(i, 'ord', 70)}</td><td>${ni(i, 'del', 70)}</td><td>${ni(i, 'pass', 70)}</td><td class="doc-rej" style="text-align:right">${r.rej || '0'}</td>
      <td>${ti(i, 'note', '비고', 100)}</td>${del(i)}</tr>`).join('');
  }
  box.innerHTML = `<div class="table-wrapper" style="overflow-x:auto"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function docReset() {
  if (!confirm('입력한 내용을 모두 지우고 처음 상태로 되돌릴까요?')) return;
  delete docStates[docTpl];
  DB.save('acc_doc_draft_' + docTpl, {});
  renderDocs(document.getElementById('page-docs'));
}

function docGenerate() {
  const d = docCollect();
  docStates[docTpl] = d;
  DB.save('acc_doc_draft_' + docTpl, d);
  const other = d.ot.name || '상대방';
  if (docTpl === 'explain') {
    const left = [...Object.values(d.f), ...d.rows.flatMap(r => Object.values(r))].filter(v => DOC_PLACEHOLDER_RE.test(String(v || ''))).map(v => String(v).match(DOC_PLACEHOLDER_RE)[0]);
    if (d.f.prevName && !d.f.changeDate) left.push('[사업자 변경 시점 — 비어 있음]');
    if (left.length && !confirm(`아직 채우지 않은 안내 문구가 있습니다:\n\n${left.map(v => '• ' + v).join('\n')}\n\n그대로 생성할까요? (문서에 그 문구가 그대로 찍힙니다)`)) return;
    openDocWindow(`소명서_${(d.f.title || '').slice(0, 20)}_${d.f.date}`, docExplainHtml(d));
    return;
  }
  if (docTpl === 'contract') {
    openDocWindow(`물품공급계약서_${other}_${d.f.date}`, docContractHtml(d));
  } else {
    openDocWindow(`검수보고서_${other}_${d.f.date}`, docInspectionHtml(d));
  }
}

function docDateKo(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : docBlank('', 4);
}

function docContractHtml(d) {
  const f = d.f;
  const gap  = d.role === 'supplier' ? d.ot : d.me;
  const eul  = d.role === 'supplier' ? d.me : d.ot;
  const rows = d.rows.filter(r => r.name || docNum(r.price));
  const supply = rows.reduce((s, r) => s + docNum(r.qty) * docNum(r.price), 0);
  const vat    = f.vatMode === '별도' ? Math.round(supply * 0.1) : 0;
  const total  = supply + vat;

  const itemRows = rows.map((r, i) => `<tr><td>${i + 1}</td><td class="l">${docEsc(r.name)}</td><td>${docEsc(r.spec)}</td><td>${docEsc(r.unit)}</td>
    <td class="r">${docEsc(r.qty)}</td><td class="r">${docEsc(r.price)}</td><td class="r">${fmt(docNum(r.qty) * docNum(r.price))}</td></tr>`).join('')
    || `<tr><td>1</td><td class="l">&nbsp;</td><td></td><td></td><td></td><td></td><td></td></tr>`;
  const sumRows = f.vatMode === '별도'
    ? `<tr class="sum"><td colspan="6">공급가액 합계</td><td class="r">${supply ? fmt(supply) : ''}</td></tr>
       <tr class="sum"><td colspan="6">부가가치세 (10%)</td><td class="r">${supply ? fmt(vat) : ''}</td></tr>
       <tr class="sum"><td colspan="6">합 계</td><td class="r">${supply ? fmt(total) : ''}</td></tr>`
    : `<tr class="sum"><td colspan="6">합계 (부가가치세 포함)</td><td class="r">${supply ? fmt(supply) : ''}</td></tr>`;
  const itemTable = `<table class="grid"><thead><tr><th style="width:30px">No</th><th>품명</th><th>규격</th><th style="width:44px">단위</th><th style="width:60px">수량</th><th style="width:84px">단가</th><th style="width:96px">금액</th></tr></thead><tbody>${itemRows}${sumRows}</tbody></table>`;

  const amountText = supply
    ? `금 <b>${numToKorean(supply)}원정(₩${fmt(supply)})</b> (부가가치세 ${f.vatMode})`
    : `금 ${docBlank('', 6)}원정(₩${docBlank('', 5)}) (부가가치세 ${f.vatMode})`;
  const freightTxt = f.freight === '공급받는자' ? '갑' : '을';

  const A = [];
  A.push(['목적', ['본 계약은 갑이 을로부터 물품을 공급받음에 있어 필요한 제반 사항을 정함을 목적으로 한다.']]);
  A.push(['공급물품', ['을이 갑에게 공급할 물품의 품명, 규격, 수량 및 단가는 아래와 같다.', itemTable]]);
  A.push(['계약금액', [`계약금액은 ${amountText}으로 한다.`]]);
  if (f.period) A.push(['계약기간', [`계약기간은 <b>${docEsc(f.period)}</b>으로 한다.`]]);
  A.push(['납품', [
    `① 을은 ${docBlank(f.delivDate, 7)}까지 ${docBlank(f.delivPlace, 7)}에 물품을 납품하여야 한다.`,
    `② 물품의 운송비 및 하역비는 ${freightTxt}이 부담한다.`,
    '③ 을은 납품 시 거래명세서를 함께 교부하여야 한다.']]);
  A.push(['검수', [
    `① 갑은 물품을 인수한 날부터 ${docBlank(f.inspDays, 2)}일 이내에 수량, 규격 및 품질을 검수하고 그 결과를 을에게 통지하여야 한다.`,
    '② 갑이 전항의 기간 내에 이의를 제기하지 아니한 때에는 검수에 합격한 것으로 본다.',
    '③ 검수 결과 불합격된 물품은 을이 지체 없이 자신의 비용으로 교환 또는 재납품하여야 한다.']]);
  A.push(['대금지급', [
    `① 갑은 ${docBlank(f.payTerm, 10)}에 ${docBlank(f.payMethod, 3)} 방식으로 대금을 지급한다.`,
    `② 입금계좌: ${docBlank(f.account, 14)}`,
    '③ 을은 대금 청구 시 관련 법령에 따른 세금계산서를 발행하여 갑에게 교부한다.']]);
  A.push(['소유권 및 위험부담', ['물품의 소유권 및 멸실·훼손에 대한 위험은 갑이 물품을 인수한 때 갑에게 이전한다. 다만, 인수 전 발생한 위험은 을이 부담한다.']]);
  A.push(['품질보증', [`을은 물품 인도일로부터 ${docBlank(f.warrantyMonths, 2)}개월 이내에 을의 책임 있는 사유로 하자가 발생한 경우 무상으로 교환 또는 수리하여야 한다.`]]);
  A.push(['지체상금', [`을이 정당한 사유 없이 납품기한을 지키지 못한 경우 지체일수 1일당 계약금액의 ${docBlank(f.lateRate, 2)}%에 해당하는 지체상금을 갑에게 지급하여야 한다. 다만, 천재지변 등 불가항력 또는 갑의 귀책사유로 인한 지체는 제외한다.`]]);
  A.push(['계약의 해제·해지', [
    '① 일방 당사자가 본 계약을 위반하고 상대방이 상당한 기간(7일 이상)을 정하여 시정을 최고하였음에도 이를 시정하지 아니한 때에는 상대방은 계약을 해제 또는 해지할 수 있다.',
    '② 전항의 해제·해지는 손해배상의 청구에 영향을 미치지 아니한다.']]);
  A.push(['비밀유지', ['양 당사자는 본 계약의 체결 및 이행 과정에서 알게 된 상대방의 영업상·기술상 비밀을 제3자에게 누설하거나 본 계약 이외의 목적으로 사용하여서는 아니 된다.']]);
  A.push(['권리·의무의 양도금지', ['양 당사자는 상대방의 사전 서면 동의 없이 본 계약상의 지위 또는 권리·의무를 제3자에게 양도하거나 담보로 제공할 수 없다.']]);
  A.push(['분쟁해결', [`본 계약과 관련하여 분쟁이 발생한 경우 양 당사자는 우선 협의하여 해결하되, 협의가 이루어지지 아니할 때에는 ${docBlank(f.court, 7)}을 제1심 관할법원으로 한다.`]]);
  if (f.special) A.push(['특약사항', [docNl(f.special)]]);
  A.push(['기타', ['본 계약에 정하지 아니한 사항은 관계 법령 및 상관례에 따른다.']]);

  const articles = A.map(([t, ps], i) => `<div class="art"><div class="at">제${i + 1}조 (${t})</div>${ps.map(p => p.startsWith('<table') ? p : `<p>${p}</p>`).join('')}</div>`).join('');
  const party = (p, label, isMe) => `<td class="sg"><div class="sgt">${label}</div>
    <div>상 호 : ${docBlank(p.name, 7)}</div><div>사업자번호 : ${docBlank(p.bno, 6)}</div><div>주 소 : ${docBlank(p.addr, 8)}</div>
    <div class="sgs">대 표 자 : ${docBlank(p.rep, 4)} &nbsp;&nbsp;${isMe ? stampMark(d.stamp) : '(인)'}</div></td>`;

  return `<div class="title">물 품 공 급 계 약 서</div>
    ${f.title ? `<div class="sub">${docEsc(f.title)}</div>` : ''}
    <p class="pre">${docBlank(gap.name, 6)}(이하 “갑”이라 한다)과(와) ${docBlank(eul.name, 6)}(이하 “을”이라 한다)은(는) 다음과 같이 물품공급계약을 체결한다.</p>
    ${articles}
    <p class="pre" style="margin-top:14px">본 계약의 성립을 증명하기 위하여 계약서 2통을 작성하고, 갑과 을이 각각 서명(날인)한 후 각 1통씩 보관한다.</p>
    <div class="dt">${docDateKo(f.date)}</div>
    <table class="sign"><tr>${party(gap, '갑 (공급받는자)', d.role === 'buyer')}${party(eul, '을 (공급자)', d.role === 'supplier')}</tr></table>`;
}

function docInspectionHtml(d) {
  const f = d.f;
  const buyer    = d.role === 'buyer' ? d.me : d.ot;
  const supplier = d.role === 'buyer' ? d.ot : d.me;
  const rows = d.rows.filter(r => r.name || r.ord || r.del);
  let tOrd = 0, tDel = 0, tPass = 0, tRej = 0, mism = 0;
  const itemRows = rows.map((r, i) => {
    const o = docNum(r.ord), dl = docNum(r.del), p = docNum(r.pass), rj = Math.max(0, dl - p);
    tOrd += o; tDel += dl; tPass += p; tRej += rj;
    const diff = o && dl && o !== dl;
    if (diff) mism++;
    const note = [diff ? `<span class="red">수량 불일치 (발주 ${fmt(o)} / 납품 ${fmt(dl)})</span>` : '', docEsc(r.note)].filter(Boolean).join('<br>');
    return `<tr><td>${i + 1}</td><td class="l">${docEsc(r.name)}</td><td>${docEsc(r.spec)}</td><td>${docEsc(r.unit)}</td>
      <td class="r">${r.ord ? fmt(o) : ''}</td><td class="r${diff ? ' red' : ''}">${r.del ? fmt(dl) : ''}</td><td class="r">${r.pass ? fmt(p) : ''}</td><td class="r${rj ? ' red' : ''}">${(r.del || r.pass) ? fmt(rj) : ''}</td><td class="l">${note}</td></tr>`;
  }).join('') || `<tr><td>1</td><td class="l">&nbsp;</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>`;

  const chkRows = d.checks.map(c => `<tr><td class="l">${c.item}</td><td class="${c.res === '부적합' ? 'red' : ''}">${c.res === '적합' ? '☑ 적합 ☐ 부적합' : c.res === '부적합' ? '☐ 적합 ☑ 부적합' : '해당없음'}</td><td class="l">${docEsc(c.note)}</td></tr>`).join('');
  const judgeBox = ['합격', '조건부 합격', '불합격'].map(j => `${f.judge === j ? '☑' : '☐'} ${j}`).join(' &nbsp;&nbsp; ');

  return `<div class="title">검 수 보 고 서</div>
    <table class="grid info">
      <tr><th>보고서 번호</th><td>${docEsc(f.no)}</td><th>검수일자</th><td>${docDateKo(f.date)}</td></tr>
      <tr><th>건 명</th><td>${docEsc(f.title)}</td><th>발주·계약번호</th><td>${docEsc(f.poNo)}</td></tr>
      <tr><th>납품업체 (공급자)</th><td>${docEsc(supplier.name)}</td><th>납품일자</th><td>${f.delivDate ? docEsc(f.delivDate) : ''}</td></tr>
      <tr><th>발주처</th><td>${docEsc(buyer.name)}</td><th>검수장소</th><td>${docEsc(f.place)}</td></tr>
    </table>
    <div class="sec">1. 검수 품목</div>
    <table class="grid"><thead><tr><th style="width:28px">No</th><th>품명</th><th>규격</th><th style="width:40px">단위</th><th style="width:64px">발주수량</th><th style="width:64px">납품수량</th><th style="width:64px">합격수량</th><th style="width:56px">불합격</th><th>비고</th></tr></thead>
      <tbody>${itemRows}<tr class="sum"><td colspan="4">합 계</td><td class="r">${tOrd ? fmt(tOrd) : ''}</td><td class="r">${tDel ? fmt(tDel) : ''}</td><td class="r">${tPass ? fmt(tPass) : ''}</td><td class="r">${tRej ? fmt(tRej) : ''}</td><td></td></tr></tbody></table>
    ${mism ? `<div class="red" style="font-size:11px;margin:4px 0">※ 발주수량과 납품수량이 일치하지 않는 품목이 ${mism}건 있습니다.</div>` : ''}
    <div class="sec">2. 검사 항목</div>
    <table class="grid"><thead><tr><th style="width:150px">검사 항목</th><th style="width:170px">결과</th><th>비고</th></tr></thead><tbody>${chkRows}</tbody></table>
    <div class="sec">3. 종합 판정</div>
    <table class="grid info"><tr><td style="font-size:13px;padding:8px">${judgeBox}</td></tr></table>
    <div class="sec">4. 검수 의견 및 후속 조치</div>
    <table class="grid info"><tr><th style="width:90px">검수 의견</th><td class="l" style="height:60px">${docNl(f.opinion)}</td></tr>
      <tr><th>후속 조치</th><td class="l" style="height:60px">${docNl(f.action)}</td></tr></table>
    <p class="pre" style="margin-top:12px;text-align:center">위와 같이 검수하였음을 확인합니다.</p>
    <div class="dt">${docDateKo(f.date)}</div>
    <table class="sign"><tr>
      <td class="sg"><div class="sgt">검수자</div><div>${f.inspectorRank ? docEsc(f.inspectorRank) + ' ' : ''}${docBlank(f.inspector, 4)} &nbsp;${stampMark(d.stamp)}</div></td>
      <td class="sg"><div class="sgt">입회자</div><div>${f.witnessRank ? docEsc(f.witnessRank) + ' ' : ''}${docBlank(f.witness, 4)} &nbsp;(인)</div></td>
      <td class="sg"><div class="sgt">납품업체 확인</div><div>${docBlank(supplier.name, 5)} &nbsp;${stampMark(d.stamp)}</div></td>
    </tr></table>`;
}

function docExplainHtml(d) {
  const f = d.f, me = d.me;
  const para = t => docNl(t).split('<br>').map(l => l.trim() ? `<p>${l}</p>` : '').join('');
  const rows = d.rows.filter(r => r.doc || r.name || r.reason);
  const groups = [];
  rows.forEach(r => { const g = groups[groups.length - 1]; if (g && (g.doc || '').trim() === (r.doc || '').trim()) g.items.push(r); else groups.push({ doc: r.doc, items: [r] }); });
  const hasSpec = rows.some(r => r.spec);
  const table = rows.length ? `<table class="grid"><thead><tr><th style="width:30px">No</th><th style="width:28%">서류</th>${hasSpec ? '<th style="width:70px">품목</th>' : ''}<th style="width:22%">기재된 품목명</th><th>명칭 기준 · 사유</th></tr></thead><tbody>
    ${groups.map((g, gi) => {
      const n = g.items.length, sameReason = g.items.every(x => (x.reason || '') === (g.items[0].reason || ''));
      return g.items.map((r, k) => `<tr>${k === 0 ? `<td rowspan="${n}">${gi + 1}</td><td class="l" rowspan="${n}">${docNl(g.doc)}</td>` : ''}${hasSpec ? `<td>${docEsc(r.spec)}</td>` : ''}<td class="l"><b>${docNl(r.name)}</b></td>${sameReason ? (k === 0 ? `<td class="l" rowspan="${n}">${docNl(r.reason)}</td>` : '') : `<td class="l">${docNl(r.reason)}</td>`}</tr>`).join('');
    }).join('')}</tbody></table>` : '';
  const secs = [
    ['결론', f.conclusion ? para(f.conclusion) : ''],
    ['사업자 변경 경위', f.changeNote ? para(f.changeNote) : ''],
    ['서류별 품목명 표기 대조', table],
    ['동일 품목 확인 근거', f.basis ? para(f.basis) : ''],
    ['추가 설명', f.extra ? para(f.extra) : ''],
    ['향후 조치', f.future ? para(f.future) : '']
  ].filter(([, body]) => body);
  const attach = String(f.attach || '').split('\n').map(l => l.trim()).filter(Boolean);
  const hl = t => t.replace(/(\[[^\]<]*(입력|기재)[^\]<]*\])/g, '<span class="red">$1</span>');
  return hl(`<div class="title">소 명 서</div>
    <table class="grid info">
      <tr><th>수 신</th><td>${docEsc(f.to) || docBlank('', 12)}</td></tr>
      <tr><th>제 목</th><td><b>${docEsc(f.title)}</b></td></tr>
      <tr><th>발 신</th><td>${docEsc(me.name)}${f.prevName ? ` (구 ${docEsc(f.prevName)})` : ''}${me.rep ? ` · 대표 ${docEsc(me.rep)}` : ''}</td></tr>
      ${f.prevName ? `<tr><th>사업자 변경</th><td>${docEsc(f.prevName)}${f.prevBno ? ` (${docEsc(f.prevBno)})` : ''} → ${docEsc(me.name)}${me.bno ? ` (${docEsc(me.bno)})` : ''}${f.changeDate ? ` · ${docEsc(f.changeDate)} 변경` : ''}</td></tr>` : ''}
      <tr><th>작성일</th><td>${docDateKo(f.date)}</td></tr>
    </table>
    <div style="margin:14px 0 6px">${para(f.intro)}</div>
    ${secs.map(([t, body], i) => `<div class="art"><div class="sec">${i + 1}. ${t}</div><div style="margin-left:8px">${body}</div></div>`).join('')}
    ${attach.length ? `<div class="art"><div class="sec">붙임</div><div style="margin-left:8px">${attach.map((a, i) => `<p>${i + 1}. ${docEsc(a)}</p>`).join('')}</div></div>` : ''}
    <div style="margin:14px 0">${para(f.closing)}</div>
    <div class="dt">${docDateKo(f.date)}</div>
    <table class="sign" style="width:60%;margin-left:auto"><tr><td class="sg"><div class="sgt">발 신</div>
      <div>상 호 : ${docBlank(me.name, 7)}${f.prevName ? ` <span style="font-size:11px;color:#555">(구 ${docEsc(f.prevName)})</span>` : ''}</div><div>사업자번호 : ${docBlank(me.bno, 6)}</div><div>주 소 : ${docBlank(me.addr, 8)}</div>${me.tel ? `<div>연락처 : ${docEsc(me.tel)}</div>` : ''}
      <div class="sgs">대 표 자 : ${docBlank(me.rep, 4)} &nbsp;&nbsp;${stampMark(d.stamp)}</div></td></tr></table>`);
}

function openDocWindow(title, bodyHtml) {
  const win = window.open('', '_blank', 'width=900,height=900');
  if (!win) { alert('팝업이 차단되었습니다. 팝업을 허용한 뒤 다시 눌러주세요.'); return; }
  const fname = JSON.stringify(title.replace(/[\\/:*?"<>|]/g, '')).replace(/</g, '\\u003c');
  win.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>${docEsc(title)}</title>
<style>
*{box-sizing:border-box}
body{font-family:'맑은 고딕','Malgun Gothic',sans-serif;font-size:12.5px;color:#111;line-height:1.7;padding:24px;max-width:800px;margin:0 auto}
@media print{@page{size:A4;margin:15mm}.no-print{display:none!important}body{padding:0;max-width:none}}
.no-print{text-align:center;margin-bottom:16px}
.no-print button{padding:8px 22px;margin:0 4px;border:none;border-radius:6px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer;font-family:inherit}
.no-print button.g{background:#16a34a}
.title{text-align:center;font-size:24px;font-weight:700;letter-spacing:8px;margin:6px 0 14px}
.sub{text-align:center;font-size:14px;margin-bottom:12px;color:#444}
.pre{margin:6px 0;text-align:justify}
.art{margin:10px 0;page-break-inside:avoid}
.at{font-weight:700;margin-bottom:2px}
.art p{margin:2px 0 2px 8px;text-align:justify}
.blank{display:inline-block;border-bottom:1px solid #111;min-width:40px;height:1em;vertical-align:baseline}
table.grid{width:100%;border-collapse:collapse;margin:6px 0;font-size:11.5px}
table.grid th,table.grid td{border:1px solid #666;padding:4px 6px;text-align:center}
table.grid th{background:#f0f0f0;font-weight:600;white-space:nowrap}
table.grid td.l{text-align:left}table.grid td.r{text-align:right}
table.grid tr.sum td{background:#f7f7f7;font-weight:700}
table.info th{width:120px}table.info td{text-align:left}
.sec{font-weight:700;margin:14px 0 2px;font-size:13px}
.red{color:#dc2626;font-weight:600}
.dt{text-align:center;margin:18px 0;font-size:14px}
table.sign{width:100%;border-collapse:separate;border-spacing:10px 0;page-break-inside:avoid}
td.sg{border:1px solid #666;padding:10px 12px 22px;vertical-align:top;line-height:2}
.sgt{font-weight:700;border-bottom:1px solid #999;margin-bottom:4px}
.sgs{margin-top:16px}
${STAMP_CSS}
</style></head><body>
<div class="no-print"><button onclick="window.print()">🖨️ 인쇄 / PDF 저장</button><button class="g" onclick="saveWord()">📄 Word(.doc) 저장</button></div>
<div id="doc">${bodyHtml}</div>
<script>
function saveWord(){
  var css=document.querySelector('style').innerHTML+'.stm img{position:static!important;transform:none!important;width:46px!important;height:46px!important;vertical-align:middle}';
  var body=document.getElementById('doc').innerHTML;
  var imgs=[];
  body=body.replace(new RegExp('src="(data:image/png;base64,[^"]+)"','g'),function(m,u){imgs.push(u.split(',')[1]);return 'src="file:///C:/doc_img'+(imgs.length-1)+'.png"';});
  var html='<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="UTF-8"><style>'+css+'</style></head><body>'+body+'</body></html>';
  var blob;
  if(!imgs.length){
    blob=new Blob(['\\ufeff'+html],{type:'application/msword'});
  }else{
    var NL=String.fromCharCode(13,10),B='----=_NextPart_docimg';
    var wrap=function(t){var o='';for(var i=0;i<t.length;i+=76)o+=t.substr(i,76)+NL;return o;};
    var m='MIME-Version: 1.0'+NL+'Content-Type: multipart/related; boundary="'+B+'"; type="text/html"'+NL+NL;
    m+='--'+B+NL+'Content-Type: text/html; charset="utf-8"'+NL+'Content-Transfer-Encoding: base64'+NL+'Content-Location: file:///C:/doc.htm'+NL+NL+wrap(btoa(unescape(encodeURIComponent(html))))+NL;
    imgs.forEach(function(b,i){m+='--'+B+NL+'Content-Type: image/png'+NL+'Content-Transfer-Encoding: base64'+NL+'Content-Location: file:///C:/doc_img'+i+'.png'+NL+NL+wrap(b)+NL;});
    m+='--'+B+'--';
    blob=new Blob([m],{type:'application/msword'});
  }
  var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=${fname}+'.doc';document.body.appendChild(a);a.click();document.body.removeChild(a);
}
<\/script></body></html>`);
  win.document.close();
}

// ── Modal ─────────────────────────────────────────────────
function openModal(title, bodyHtml, large = false) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  document.getElementById('modal-box').className = 'modal-box' + (large ? ' modal-lg' : '');
  document.getElementById('modal-overlay').classList.remove('hidden');
}
function closeModal() {
  document.getElementById('modal-overlay').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
  if (_cloudRenderPending) { _cloudRenderPending = false; renderSidebarBiz(); render(currentPage); }
}

// ── HOME PAGE ─────────────────────────────────────────────
function renderHome(el) {
  // 전체 기간 기준 카드 표시
  const allTx = transactions;
  let totalSales = 0, totalPurchase = 0, unpaidSales = 0, unpaidPurchase = 0;
  allTx.forEach(t => {
    const total = t.items.reduce((s, i) => s + i.amount + i.tax, 0);
    if (t.type === '매출') { totalSales += total; if (!t.isPaid) unpaidSales += total; }
    else                   { totalPurchase += total; if (!t.isPaid) unpaidPurchase += total; }
  });
  const profit = totalSales - totalPurchase;

  const curBizName = businesses.find(b => b.id === currentBizId)?.name || '';
  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">홈 <span style="font-size:14px;font-weight:400;color:var(--gray-500);margin-left:6px">${curBizName}</span></div>
        <div class="page-subtitle">전체 누적 현황 · 월별 손익 보고서</div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <a class="btn btn-ghost btn-sm" href="office.html" style="text-decoration:none">🏢 AI 사무실</a>
        <button id="snapshot-btn" class="btn btn-ghost btn-sm" onclick="snapshotNow()">🛟 안전저장</button>
        <button class="btn btn-ghost btn-sm" onclick="openSnapshotsModal()">↩ 되돌리기</button>
        <button id="sheets-restore-btn" class="btn btn-ghost btn-sm" onclick="restoreFromSheets()">☁ 시트복원</button>
        <button class="btn btn-primary btn-sm" onclick="openLatestFinder()" title="시트·스냅샷·이 기기 데이터를 모두 비교해 가장 최근 것을 찾아 복원">🔎 최신 데이터 찾기</button>
        <button id="sheets-backup-btn"  class="btn btn-ghost btn-sm" onclick="backupToSheets()">☁ 시트백업</button>
        <button class="btn btn-ghost btn-sm" onclick="openSheetsConfig()">⚙ 시트설정</button>
        <span style="color:var(--gray-300);padding:0 2px">|</span>
        <label class="btn btn-ghost btn-sm" style="cursor:pointer">
          📂 전체 복원
          <input type="file" accept=".json" style="display:none" onchange="restoreAll(this)">
        </label>
        <button class="btn btn-ghost btn-sm" onclick="backupAll()">💾 전체 백업</button>
        <button class="btn btn-ghost btn-sm" onclick="openCompanySettings()">⚙ 내 회사 정보</button>
      </div>
    </div>

    <div class="stats-grid" style="margin-bottom:12px">
      <div class="card">
        <div class="card-title">총 매출 (전체)</div>
        <div class="card-value positive">${fmt(totalSales)}원</div>
      </div>
      <div class="card">
        <div class="card-title">총 매입 (전체)</div>
        <div class="card-value success">${fmt(totalPurchase)}원</div>
      </div>
      <div class="card">
        <div class="card-title">순이익 (전체)</div>
        <div class="card-value ${profit >= 0 ? 'positive' : 'negative'}">${fmt(profit)}원</div>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:28px">
      <div class="card" style="border-left:4px solid var(--warning)">
        <div class="card-title" style="display:flex;align-items:center;gap:6px">
          <span style="color:var(--warning)">●</span> 미수금 (미결제 매출)
        </div>
        <div class="card-value" style="color:var(--warning)">${fmt(unpaidSales)}원</div>
        ${unpaidSales > 0 ? `<div style="font-size:12px;color:var(--gray-500);margin-top:4px">아직 받지 못한 금액</div>` : `<div style="font-size:12px;color:var(--success);margin-top:4px">✓ 미수금 없음</div>`}
      </div>
      <div class="card" style="border-left:4px solid var(--danger)">
        <div class="card-title" style="display:flex;align-items:center;gap:6px">
          <span style="color:var(--danger)">●</span> 미지급금 (미결제 매입)
        </div>
        <div class="card-value negative">${fmt(unpaidPurchase)}원</div>
        ${unpaidPurchase > 0 ? `<div style="font-size:12px;color:var(--gray-500);margin-top:4px">아직 지급하지 못한 금액</div>` : `<div style="font-size:12px;color:var(--success);margin-top:4px">✓ 미지급금 없음</div>`}
      </div>
    </div>

    ${agedReceivablesHtml()}

    ${buildMonthlyReport()}`;
}

// 미수금 리마인더 — 거래처별 미수 합계 + 가장 오래된 건 기준 경과일
function agedReceivablesHtml() {
  const byKey = {};
  transactions.forEach(t => {
    if (t.type !== '매출' || t.isPaid) return;
    const key = t.vendorId || 'payee:' + (t.payeeName || '(기타)');
    const v   = vendors.find(v => v.id === t.vendorId);
    if (!byKey[key]) byKey[key] = { key, name: v ? v.companyName : (t.payeeName || '(기타)'), amount: 0, count: 0, oldest: t.date };
    byKey[key].amount += t.items.reduce((s, i) => s + i.amount + i.tax, 0);
    byKey[key].count++;
    if (t.date < byKey[key].oldest) byKey[key].oldest = t.date;
  });
  const list = Object.values(byKey);
  if (!list.length) return '';
  const now = new Date(today());
  list.forEach(r => { r.days = Math.max(0, Math.floor((now - new Date(r.oldest)) / 86400000)); });
  list.sort((a, b) => b.days - a.days);
  const over30 = list.filter(r => r.days >= 30).length;

  const rows = list.slice(0, 8).map(r => {
    const c = r.days >= 30 ? '#dc2626' : r.days >= 15 ? '#d97706' : 'var(--gray-500)';
    return `<tr>
      <td><a class="vendor-link" onclick="openVendorDetail(decodeURIComponent('${_payeeKeyAttr(r.key)}'),'2000-01-01','${today()}')">${r.name}</a></td>
      <td style="text-align:right;font-weight:600;color:var(--warning)">${fmt(r.amount)}원</td>
      <td style="text-align:center;color:var(--gray-500)">${r.count}건</td>
      <td style="text-align:center;color:${c};font-weight:${r.days >= 15 ? 700 : 400}">${r.days}일${r.days >= 30 ? ' ⚠️' : ''}</td>
    </tr>`;
  }).join('');
  const more = list.length > 8 ? `<div style="font-size:11px;color:var(--gray-400);margin-top:6px">외 ${list.length - 8}곳 — 집계 페이지에서 전체 확인</div>` : '';

  return `
    <div class="card" style="margin-bottom:28px;border-left:4px solid ${over30 ? '#dc2626' : 'var(--warning)'}">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px">
        <span>⏰ 미수금 리마인더 <span style="font-size:11px;color:var(--gray-400);font-weight:400">가장 오래된 미수 기준 · 이름 클릭 → 상세</span></span>
        ${over30 ? `<span class="badge" style="background:#fef2f2;color:#dc2626">⚠️ 30일 초과 ${over30}곳</span>` : ''}
      </div>
      <div class="table-wrapper" style="margin-top:8px"><table>
        <thead><tr><th>거래처</th><th style="text-align:right">미수금</th><th style="text-align:center">건수</th><th style="text-align:center">경과</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      ${more}
    </div>`;
}

// ── SUMMARY PAGE ──────────────────────────────────────────
function getAllBizTransactions(start, end) {
  const all = [];
  const savedBizId = currentBizId;
  businesses.forEach(b => {
    const key = 'acc_transactions__' + b.id;
    try {
      const txs = JSON.parse(localStorage.getItem(key) || '[]');
      txs.filter(t => t.date >= start && t.date <= end)
         .forEach(t => all.push({ ...t, _bizName: b.name }));
    } catch {}
  });
  return all;
}

function renderSummary(el) {
  const { start, end } = getSummaryRange();
  const srcTx = summaryAllBiz ? getAllBizTransactions(start, end) : transactions.filter(t => t.date >= start && t.date <= end);

  const periodFilterHTML = buildSummaryPeriodFilter();
  const bizName = businesses.find(b => b.id === currentBizId)?.name || '';

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">집계</div>
        <div class="page-subtitle">${summaryAllBiz ? '전체 사업체 합산' : bizName}</div>
      </div>
      ${businesses.length > 1 ? `
      <div style="display:flex;gap:6px;align-items:center">
        <button class="btn btn-sm ${!summaryAllBiz?'btn-primary':'btn-ghost'}" onclick="summaryAllBiz=false;render('summary')">${bizName}</button>
        <button class="btn btn-sm ${summaryAllBiz?'btn-primary':'btn-ghost'}" onclick="summaryAllBiz=true;render('summary')">전체 합산</button>
      </div>` : ''}
    </div>

    ${periodFilterHTML}

    <div style="display:flex;gap:4px;margin-bottom:20px;flex-wrap:wrap">
      <button class="period-btn ${summaryTab==='거래처별'?'active':''}" onclick="switchSummaryTab('거래처별')">🏢 거래처별 집계</button>
      <button class="period-btn ${summaryTab==='계정별'?'active':''}" onclick="switchSummaryTab('계정별')">📋 계정별 집계</button>
      <button class="period-btn ${summaryTab==='판매현황'?'active':''}" onclick="switchSummaryTab('판매현황')">📦 판매현황</button>
      <button class="period-btn ${summaryTab==='품목수익'?'active':''}" onclick="switchSummaryTab('품목수익')">📊 품목별 수익분석</button>
    </div>

    <div id="summary-content"></div>`;

  el.querySelectorAll('.sum-period-btn').forEach(btn => {
    btn.addEventListener('click', () => { summaryPeriod = btn.dataset.period; render('summary'); });
  });
  el.querySelector('#sum-apply')?.addEventListener('click', () => {
    summaryCustomFrom = el.querySelector('#sum-from').value;
    summaryCustomTo   = el.querySelector('#sum-to').value;
    if (summaryCustomFrom || summaryCustomTo) summaryPeriod = 'custom';
    render('summary');
  });

  const content = document.getElementById('summary-content');
  if (summaryTab === '거래처별')  renderVendorSummaryTab(content, srcTx);
  else if (summaryTab === '계정별') renderAccountSummaryTab(content, srcTx);
  else if (summaryTab === '품목수익') renderItemProfitTab(content, srcTx);
  else renderSalesStatusTab(content, srcTx);
}

function getSummaryRange() {
  const now = new Date();
  const str = localDateStr;
  switch (summaryPeriod) {
    case 'today':     { const d = str(now); return { start: d, end: d }; }
    case 'yesterday': { const y = new Date(now); y.setDate(y.getDate()-1); const d = str(y); return { start: d, end: d }; }
    case 'month':     return { start: str(new Date(now.getFullYear(), now.getMonth(), 1)), end: str(new Date(now.getFullYear(), now.getMonth()+1, 0)) };
    case 'lastmonth': return { start: str(new Date(now.getFullYear(), now.getMonth()-1, 1)), end: str(new Date(now.getFullYear(), now.getMonth(), 0)) };
    case 'custom':    return { start: summaryCustomFrom || '0000-01-01', end: summaryCustomTo || '9999-12-31' };
    default:          return { start: '0000-01-01', end: '9999-12-31' };
  }
}

function buildSummaryPeriodFilter() {
  const PERIODS = [
    {key:'today',label:'오늘'},{key:'yesterday',label:'전일'},
    {key:'month',label:'이달'},{key:'lastmonth',label:'전달'},{key:'all',label:'전체'}
  ];
  return `<div class="period-filter-bar">
    ${PERIODS.map(p => `<button class="sum-period-btn period-btn ${summaryPeriod===p.key?'active':''}" data-period="${p.key}">${p.label}</button>`).join('')}
    <span class="period-divider">|</span>
    <input type="date" class="form-control" id="sum-from" value="${summaryCustomFrom}" style="width:140px">
    <span style="color:var(--gray-500)">~</span>
    <input type="date" class="form-control" id="sum-to" value="${summaryCustomTo}" style="width:140px">
    <button class="btn btn-ghost btn-sm" id="sum-apply">적용</button>
  </div>`;
}

function switchSummaryTab(tab) { summaryTab = tab; render('summary'); }

function renderVendorSummaryTab(el, filtered) {
  const { start, end } = getSummaryRange();
  const src = summaryVendorFilter ? filtered.filter(t => t.type === summaryVendorFilter) : filtered;
  const byVendor = {};
  src.forEach(t => {
    const key = t.vendorId || 'payee:' + (t.payeeName || '(기타)');
    const v   = vendors.find(v => v.id === t.vendorId);
    if (!byVendor[key]) byVendor[key] = {
      name: v ? v.companyName : (t.payeeName || '(기타)'), key,
      sales: 0, salesUnpaid: 0, purchase: 0, purchaseUnpaid: 0
    };
    const total = t.items.reduce((s, i) => s + i.amount + i.tax, 0);
    if (t.type === '매출') {
      byVendor[key].sales += total;
      if (!t.isPaid) byVendor[key].salesUnpaid += total;
    } else {
      byVendor[key].purchase += total;
      if (!t.isPaid) byVendor[key].purchaseUnpaid += total;
    }
  });

  let list = Object.values(byVendor);
  if (summaryUnpaidOnly) list = list.filter(v => v.purchaseUnpaid > 0);

  const sortFns = {
    'total_desc':   (a,b) => (b.sales+b.purchase)-(a.sales+a.purchase),
    'total_asc':    (a,b) => (a.sales+a.purchase)-(b.sales+b.purchase),
    'sales_desc':   (a,b) => b.sales-a.sales,
    'sales_asc':    (a,b) => a.sales-b.sales,
    'purch_desc':   (a,b) => b.purchase-a.purchase,
    'purch_asc':    (a,b) => a.purchase-b.purchase,
    'unpaid_desc':  (a,b) => b.purchaseUnpaid-a.purchaseUnpaid,
    'name_asc':     (a,b) => a.name.localeCompare(b.name, 'ko'),
    'name_desc':    (a,b) => b.name.localeCompare(a.name, 'ko'),
  };
  list.sort(sortFns[summaryVendorSort] || sortFns['total_desc']);

  let totPurch=0, totUnpaid=0, totSales=0, totSalesUnpaid=0;
  list.forEach(v=>{ totPurch+=v.purchase; totUnpaid+=v.purchaseUnpaid; totSales+=v.sales; totSalesUnpaid+=v.salesUnpaid; });

  const rows = list.map(v => {
    const nameCell = `<a class="vendor-link" onclick="openVendorDetail(decodeURIComponent('${_payeeKeyAttr(v.key)}'),'${start}','${end}')">${v.name}</a>`;
    return `<tr>
      <td style="text-align:right;color:var(--success)">${v.purchase ? fmt(v.purchase)+'원' : ''}</td>
      <td style="text-align:right;color:var(--danger);font-weight:${v.purchaseUnpaid?'600':'400'}">${v.purchaseUnpaid ? fmt(v.purchaseUnpaid)+'원' : ''}</td>
      <td style="text-align:center">${nameCell}</td>
      <td style="text-align:right;color:var(--primary)">${v.sales ? fmt(v.sales)+'원' : ''}</td>
      <td style="text-align:right;color:var(--warning)">${v.salesUnpaid ? fmt(v.salesUnpaid)+'원' : ''}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="5"><div class="empty-state"><div class="empty-icon">📭</div><p>해당 기간 거래 없음</p></div></td></tr>`;

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex-wrap:wrap;gap:8px">
      <div class="summary-section-title" style="margin:0">
        거래처별 집계
        <span style="font-size:12px;font-weight:400;color:var(--gray-500);margin-left:8px">거래처명 클릭 → 상세보기</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn btn-sm ${summaryUnpaidOnly?'btn-danger':'btn-ghost'}" onclick="summaryUnpaidOnly=!summaryUnpaidOnly;render('summary')">💸 줄돈 있는 업체만</button>
        <select class="form-control" style="width:100px;padding:5px 8px;font-size:12.5px" onchange="summaryVendorFilter=this.value;render('summary')">
          <option value="" ${summaryVendorFilter===''?'selected':''}>전체</option>
          <option value="매출" ${summaryVendorFilter==='매출'?'selected':''}>매출만</option>
          <option value="매입" ${summaryVendorFilter==='매입'?'selected':''}>매입만</option>
        </select>
        <select class="form-control" style="width:150px;padding:5px 8px;font-size:12.5px" onchange="summaryVendorSort=this.value;render('summary')">
          <option value="total_desc"  ${summaryVendorSort==='total_desc'?'selected':''}>합계 높은순</option>
          <option value="total_asc"   ${summaryVendorSort==='total_asc'?'selected':''}>합계 낮은순</option>
          <option value="unpaid_desc" ${summaryVendorSort==='unpaid_desc'?'selected':''}>줄돈 높은순</option>
          <option value="sales_desc"  ${summaryVendorSort==='sales_desc'?'selected':''}>매출 높은순</option>
          <option value="sales_asc"   ${summaryVendorSort==='sales_asc'?'selected':''}>매출 낮은순</option>
          <option value="purch_desc"  ${summaryVendorSort==='purch_desc'?'selected':''}>매입 높은순</option>
          <option value="purch_asc"   ${summaryVendorSort==='purch_asc'?'selected':''}>매입 낮은순</option>
          <option value="name_asc"    ${summaryVendorSort==='name_asc'?'selected':''}>거래처명 가나다순</option>
          <option value="name_desc"   ${summaryVendorSort==='name_desc'?'selected':''}>거래처명 역순</option>
        </select>
        <button class="btn btn-ghost btn-sm" onclick="exportVendorSummaryXlsx()">⬇ 엑셀</button>
      </div>
    </div>
    <div class="table-wrapper">
      <table>
        <thead><tr>
          <th style="text-align:right;width:140px;color:var(--success)">매입 합계</th>
          <th style="text-align:right;width:130px;color:var(--danger)">줄돈 (미지급)</th>
          <th style="text-align:center">거래처</th>
          <th style="text-align:right;width:140px;color:var(--primary)">매출 합계</th>
          <th style="text-align:right;width:130px;color:var(--warning)">받을돈 (미수)</th>
        </tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr style="background:var(--gray-50);font-weight:700;border-top:2px solid var(--gray-200)">
          <td style="text-align:right;color:var(--success)">${fmt(totPurch)}원</td>
          <td style="text-align:right;color:var(--danger)">${fmt(totUnpaid)}원</td>
          <td style="text-align:center">합 계</td>
          <td style="text-align:right;color:var(--primary)">${fmt(totSales)}원</td>
          <td style="text-align:right;color:var(--warning)">${fmt(totSalesUnpaid)}원</td>
        </tr></tfoot>
      </table>
    </div>`;
}

function exportVendorSummaryXlsx() {
  if (typeof XLSX === 'undefined') { alert('잠시 후 다시 시도해주세요 (라이브러리 로딩 중)'); return; }
  const { start, end } = getSummaryRange();
  const base = summaryAllBiz ? getAllBizTransactions(start, end) : transactions.filter(t => t.date >= start && t.date <= end);
  const src  = summaryVendorFilter ? base.filter(t => t.type === summaryVendorFilter) : base;
  const byVendor = {};
  src.forEach(t => {
    const key = t.vendorId || 'payee:' + (t.payeeName || '(기타)');
    const v = vendors.find(v => v.id === t.vendorId);
    if (!byVendor[key]) byVendor[key] = { name: v?v.companyName:(t.payeeName||'(기타)'), sales:0, salesUnpaid:0, purchase:0, purchaseUnpaid:0 };
    const total = t.items.reduce((s,i)=>s+i.amount+i.tax,0);
    if (t.type==='매출') { byVendor[key].sales+=total; if(!t.isPaid) byVendor[key].salesUnpaid+=total; }
    else { byVendor[key].purchase+=total; if(!t.isPaid) byVendor[key].purchaseUnpaid+=total; }
  });
  const rows = [['거래처','매입합계','줄돈(미지급)','매출합계','받을돈(미수)']];
  Object.values(byVendor).forEach(v => rows.push([v.name, v.purchase, v.purchaseUnpaid, v.sales, v.salesUnpaid]));
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '거래처별집계');
  XLSX.writeFile(wb, `거래처별집계_${start}_${end}.xlsx`);
}

function renderItemProfitTab(el, filtered) {
  const SHIPPING_KW = ['운임', '배송', '택배', '화물', '퀵'];

  const purchases = [];
  const sales     = [];
  const shippingByDate = {};

  filtered.forEach(t => {
    const vendorName = vendors.find(v => v.id === t.vendorId)?.companyName || t.payeeName || '-';
    t.items.forEach(i => {
      const total = (i.amount || 0) + (i.tax || 0);
      if (SHIPPING_KW.some(k => (i.itemName || '').includes(k))) {
        shippingByDate[t.date] = (shippingByDate[t.date] || 0) + total;
        return;
      }
      const row = { txId: t.id, date: t.date, vendor: vendorName,
                    itemName: i.itemName || '(품목명 없음)',
                    qty: i.quantity || 0, unitPrice: i.unitPrice || 0, total };
      if (t.type === '매입') purchases.push(row);
      else sales.push(row);
    });
  });

  // 매출 기준 날짜 순 정렬 후 greedy 매칭
  sales.sort((a, b) => a.date.localeCompare(b.date));
  const usedPurchases = new Set();
  const pairs = [];

  // 날짜별 매출 총수량 (운임 비례 배분용)
  const saleTotalQtyByDate = {};
  sales.forEach(s => { saleTotalQtyByDate[s.date] = (saleTotalQtyByDate[s.date] || 0) + s.qty; });

  sales.forEach(sale => {
    let bestIdx = -1, bestDiff = Infinity;
    purchases.forEach((p, idx) => {
      if (usedPurchases.has(idx)) return;
      if (!sameItemName(p.itemName, sale.itemName)) return;
      const diff = Math.abs((new Date(sale.date) - new Date(p.date)) / 86400000);
      if (diff <= itemMatchWindow && diff < bestDiff) { bestDiff = diff; bestIdx = idx; }
    });

    const dayShip  = shippingByDate[sale.date] || 0;
    const dayQty   = saleTotalQtyByDate[sale.date] || 1;
    const shipShare = sale.qty && dayQty ? Math.round(dayShip * sale.qty / dayQty) : 0;

    if (bestIdx !== -1) {
      usedPurchases.add(bestIdx);
      const purchase = purchases[bestIdx];
      const qtyMatch = purchase.qty === sale.qty;
      pairs.push({ sale, purchase, shipShare, qtyMatch,
                   margin: sale.total - purchase.total - shipShare,
                   status: qtyMatch ? 'ok' : 'qty_mismatch' });
    } else {
      pairs.push({ sale, purchase: null, shipShare, qtyMatch: false, margin: null, status: 'unmatched_sale' });
    }
  });

  purchases.forEach((p, idx) => {
    if (!usedPurchases.has(idx))
      pairs.push({ sale: null, purchase: p, shipShare: 0, qtyMatch: false, margin: null, status: 'unmatched_purchase' });
  });

  let totalBuy = 0, totalSell = 0, totalShip = 0, totalMargin = 0;
  pairs.forEach(p => {
    if (p.purchase) totalBuy  += p.purchase.total;
    if (p.sale)     totalSell += p.sale.total;
    totalShip   += p.shipShare;
    if (p.margin !== null) totalMargin += p.margin;
  });

  const rows = pairs.map(({ sale, purchase, shipShare, qtyMatch, margin, status }) => {
    const itemName = (purchase || sale).itemName;
    let statusBadge = '', rowBg = '';
    if (status === 'ok')               { statusBadge = '<span style="color:#16a34a">✅ 매칭</span>'; }
    else if (status === 'qty_mismatch'){ statusBadge = '<span style="color:#d97706">⚠️ 수량 불일치</span>'; rowBg = 'background:rgba(251,191,36,0.06)'; }
    else if (status === 'unmatched_sale')    { statusBadge = '<span style="color:#dc2626">❌ 매입 없음</span>'; rowBg = 'background:rgba(220,38,38,0.04)'; }
    else if (status === 'unmatched_purchase'){ statusBadge = '<span style="color:#6b7280">📦 미판매</span>';  rowBg = 'background:rgba(107,114,128,0.04)'; }

    const editBtnBuy  = purchase ? `<button class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" onclick="openTransactionModal(transactions.find(t=>t.id==='${purchase.txId}'))">수정</button>` : '';
    const editBtnSell = sale     ? `<button class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" onclick="openTransactionModal(transactions.find(t=>t.id==='${sale.txId}'))">수정</button>` : '';

    const buyQtyStyle = !qtyMatch && purchase && sale ? 'color:#d97706;font-weight:700' : '';
    const selQtyStyle = !qtyMatch && purchase && sale ? 'color:#d97706;font-weight:700' : '';

    const buyCol = purchase
      ? `<td style="font-size:11px;color:var(--gray-500)">${purchase.date}<br><span style="color:var(--gray-700)">${purchase.vendor}</span></td>
         <td style="text-align:right;${buyQtyStyle}">${fmt(purchase.qty)}</td>
         <td style="text-align:right">${fmt(purchase.unitPrice)}원</td>
         <td style="text-align:right;color:#3b82f6">${fmt(purchase.total)}원 ${editBtnBuy}</td>`
      : `<td colspan="4" style="text-align:center;color:var(--gray-300)">—</td>`;

    const selCol = sale
      ? `<td style="font-size:11px;color:var(--gray-500)">${sale.date}<br><span style="color:var(--gray-700)">${sale.vendor}</span></td>
         <td style="text-align:right;${selQtyStyle}">${fmt(sale.qty)}</td>
         <td style="text-align:right">${fmt(sale.unitPrice)}원</td>
         <td style="text-align:right;color:#16a34a">${fmt(sale.total)}원 ${editBtnSell}</td>`
      : `<td colspan="4" style="text-align:center;color:var(--gray-300)">—</td>`;

    const marginCell = margin !== null
      ? `<td style="text-align:right;font-weight:700;color:${margin >= 0 ? '#16a34a' : '#dc2626'}">${fmt(margin)}원</td>`
      : `<td style="text-align:center;color:var(--gray-300)">—</td>`;

    return `<tr style="${rowBg}">
      <td><strong>${itemName}</strong></td>
      ${buyCol}
      ${selCol}
      <td style="text-align:right;color:var(--gray-500)">${shipShare ? fmt(shipShare) + '원' : '-'}</td>
      ${marginCell}
      <td style="text-align:center;font-size:12px;white-space:nowrap">${statusBadge}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="13"><div class="empty-state"><div class="empty-icon">📊</div><p>해당 기간 거래 없음</p></div></td></tr>`;

  const mc = totalMargin >= 0 ? '#16a34a' : '#dc2626';
  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex-wrap:wrap;gap:8px">
      <div class="summary-section-title" style="margin:0">품목별 매칭 수익분석</div>
      <div style="display:flex;gap:8px;align-items:center">
        <label style="font-size:12px;color:var(--gray-500)">매칭 허용:</label>
        <select class="form-control" style="width:90px;padding:4px 8px;font-size:12px" onchange="itemMatchWindow=Number(this.value);render('summary')">
          <option value="3"  ${itemMatchWindow===3?'selected':''}>±3일</option>
          <option value="7"  ${itemMatchWindow===7?'selected':''}>±7일</option>
          <option value="14" ${itemMatchWindow===14?'selected':''}>±14일</option>
          <option value="30" ${itemMatchWindow===30?'selected':''}>±30일</option>
        </select>
      </div>
    </div>
    <div style="display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap">
      <div class="card" style="flex:1;min-width:110px;padding:12px 16px">
        <div class="card-title">총 매입원가</div><div style="font-size:16px;font-weight:700;color:#3b82f6">${fmt(totalBuy)}원</div>
      </div>
      <div class="card" style="flex:1;min-width:110px;padding:12px 16px">
        <div class="card-title">운임비 합계</div><div style="font-size:16px;font-weight:700;color:#f59e0b">${fmt(totalShip)}원</div>
      </div>
      <div class="card" style="flex:1;min-width:110px;padding:12px 16px">
        <div class="card-title">총 매출액</div><div style="font-size:16px;font-weight:700;color:#16a34a">${fmt(totalSell)}원</div>
      </div>
      <div class="card" style="flex:1;min-width:110px;padding:12px 16px">
        <div class="card-title">순 마진</div><div style="font-size:16px;font-weight:700;color:${mc}">${fmt(Math.abs(totalMargin))}원${totalMargin<0?' (손실)':''}</div>
      </div>
      <div class="card" style="flex:1;min-width:110px;padding:12px 16px">
        <div class="card-title">원가율</div><div style="font-size:16px;font-weight:700">${totalSell ? Math.round(totalBuy/totalSell*100)+'%' : '-'}</div>
      </div>
    </div>
    <div class="table-wrapper" style="overflow-x:auto">
      <table style="min-width:920px">
        <thead>
          <tr>
            <th rowspan="2" style="min-width:100px">품목</th>
            <th colspan="4" style="text-align:center;background:#eff6ff;color:#3b82f6">📥 매입</th>
            <th colspan="4" style="text-align:center;background:#f0fdf4;color:#16a34a">📤 매출</th>
            <th rowspan="2" style="text-align:right;white-space:nowrap">운임배분</th>
            <th rowspan="2" style="text-align:right">마진</th>
            <th rowspan="2" style="text-align:center">상태</th>
          </tr>
          <tr>
            <th style="background:#eff6ff;font-weight:400;font-size:11px">날짜 / 거래처</th>
            <th style="background:#eff6ff;font-weight:400;font-size:11px;text-align:right">수량</th>
            <th style="background:#eff6ff;font-weight:400;font-size:11px;text-align:right">단가</th>
            <th style="background:#eff6ff;font-weight:400;font-size:11px;text-align:right">합계</th>
            <th style="background:#f0fdf4;font-weight:400;font-size:11px">날짜 / 거래처</th>
            <th style="background:#f0fdf4;font-weight:400;font-size:11px;text-align:right">수량</th>
            <th style="background:#f0fdf4;font-weight:400;font-size:11px;text-align:right">단가</th>
            <th style="background:#f0fdf4;font-weight:400;font-size:11px;text-align:right">합계</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div style="margin-top:10px;font-size:11px;color:var(--gray-400)">
      💡 운임·배송·택배·화물·퀵 포함 품목명은 자동 운임비 처리 → 같은 날 매출에 수량 비례 배분됩니다.<br>
      ⚠️ 수량 불일치 / ❌ 매입 없음 행은 [수정] 버튼으로 거래를 바로 수정할 수 있습니다.
    </div>`;
}

function renderSalesStatusTab(el, filtered) {
  let src = filtered;
  if (summarySalesType) src = src.filter(t => t.type === summarySalesType);
  if (summarySalesVendorId) src = src.filter(t => t.vendorId === summarySalesVendorId);

  const lineRows = [];
  src.forEach(t => {
    const v = vendors.find(v => v.id === t.vendorId);
    t.items.forEach(i => {
      lineRows.push({ date: t.date, type: t.type, vendor: v?v.companyName:'-',
        accountCategory: t.accountCategory||t.type, isPaid: t.isPaid,
        itemName: i.itemName, unit: i.unit||'', quantity: i.quantity,
        unitPrice: i.unitPrice, amount: i.amount, tax: i.tax });
    });
  });

  const sortFns = {
    'date_desc':  (a,b) => b.date.localeCompare(a.date),
    'date_asc':   (a,b) => a.date.localeCompare(b.date),
    'amt_desc':   (a,b) => (b.amount+b.tax)-(a.amount+a.tax),
    'amt_asc':    (a,b) => (a.amount+a.tax)-(b.amount+b.tax),
    'item_asc':   (a,b) => a.itemName.localeCompare(b.itemName, 'ko'),
    'item_desc':  (a,b) => b.itemName.localeCompare(a.itemName, 'ko'),
    'vendor_asc': (a,b) => a.vendor.localeCompare(b.vendor, 'ko'),
  };
  lineRows.sort(sortFns[summarySalesSort] || sortFns['date_desc']);

  let grandAmt=0, grandTax=0;
  lineRows.forEach(r=>{ grandAmt+=r.amount; grandTax+=r.tax; });

  const vendorOpts = vendors.map(v =>
    `<option value="${v.id}" ${summarySalesVendorId===v.id?'selected':''}>${v.companyName}</option>`
  ).join('');

  const rows = lineRows.map(r => {
    const typeBadge = r.type==='매출'
      ? '<span class="badge badge-sales">매출</span>'
      : '<span class="badge badge-purchase">매입</span>';
    const paidBadge = r.isPaid
      ? '<span class="badge" style="background:#f0fdf4;color:#16a34a">완료</span>'
      : (r.type==='매출'
        ? '<span class="badge" style="background:#fffbeb;color:#d97706">미수</span>'
        : '<span class="badge" style="background:#fef2f2;color:#dc2626">미지급</span>');
    return `<tr>
      <td>${r.date}</td>
      <td>${typeBadge}</td>
      <td style="font-size:11px;color:var(--gray-500)">${r.accountCategory}</td>
      <td>${r.vendor}</td>
      <td><strong>${r.itemName}</strong></td>
      <td style="text-align:center">${r.unit}</td>
      <td style="text-align:right">${fmt(r.quantity)}</td>
      <td style="text-align:right">${fmt(r.unitPrice)}원</td>
      <td style="text-align:right">${fmt(r.amount)}원</td>
      <td style="text-align:right;color:var(--gray-500)">${fmt(r.tax)}원</td>
      <td style="text-align:right"><strong>${fmt(r.amount+r.tax)}원</strong></td>
      <td>${paidBadge}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="12"><div class="empty-state"><div class="empty-icon">📦</div><p>해당 기간 거래 없음</p></div></td></tr>`;

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex-wrap:wrap;gap:8px">
      <div class="summary-section-title" style="margin:0">판매현황 (품목별)</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <select class="form-control" style="width:100px;padding:5px 8px;font-size:12.5px" onchange="summarySalesType=this.value;render('summary')">
          <option value="" ${summarySalesType===''?'selected':''}>전체</option>
          <option value="매출" ${summarySalesType==='매출'?'selected':''}>매출만</option>
          <option value="매입" ${summarySalesType==='매입'?'selected':''}>매입만</option>
        </select>
        <select class="form-control" style="width:130px;padding:5px 8px;font-size:12.5px" onchange="summarySalesVendorId=this.value;render('summary')">
          <option value="">거래처 전체</option>
          ${vendorOpts}
        </select>
        <select class="form-control" style="width:140px;padding:5px 8px;font-size:12.5px" onchange="summarySalesSort=this.value;render('summary')">
          <option value="date_desc"  ${summarySalesSort==='date_desc'?'selected':''}>날짜 최신순</option>
          <option value="date_asc"   ${summarySalesSort==='date_asc'?'selected':''}>날짜 오래된순</option>
          <option value="amt_desc"   ${summarySalesSort==='amt_desc'?'selected':''}>금액 높은순</option>
          <option value="amt_asc"    ${summarySalesSort==='amt_asc'?'selected':''}>금액 낮은순</option>
          <option value="item_asc"   ${summarySalesSort==='item_asc'?'selected':''}>품목명 가나다순</option>
          <option value="vendor_asc" ${summarySalesSort==='vendor_asc'?'selected':''}>거래처 가나다순</option>
        </select>
        <button class="btn btn-ghost btn-sm" onclick="exportSalesStatusXlsx()">⬇ 엑셀</button>
      </div>
    </div>
    <div style="font-size:12px;color:var(--gray-500);margin-bottom:10px">
      총 ${lineRows.length}건 · 공급가액 ${fmt(grandAmt)}원 · 세액 ${fmt(grandTax)}원 · 합계 <strong>${fmt(grandAmt+grandTax)}원</strong>
    </div>
    <div class="table-wrapper">
      <table>
        <thead><tr>
          <th>날짜</th><th>구분</th><th>계정과목</th><th>거래처</th>
          <th>품목명</th><th style="text-align:center">단위</th>
          <th style="text-align:right">수량</th><th style="text-align:right">단가</th>
          <th style="text-align:right">공급가액</th><th style="text-align:right">세액</th>
          <th style="text-align:right">합계</th><th>결제</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function exportSalesStatusXlsx() {
  if (typeof XLSX === 'undefined') { alert('잠시 후 다시 시도해주세요 (라이브러리 로딩 중)'); return; }
  const { start, end } = getSummaryRange();
  let src = transactions.filter(t => t.date >= start && t.date <= end);
  if (summarySalesType) src = src.filter(t => t.type === summarySalesType);
  if (summarySalesVendorId) src = src.filter(t => t.vendorId === summarySalesVendorId);
  const rows = [['날짜','구분','계정과목','거래처','품목명','단위','수량','단가','공급가액','세액','합계','결제']];
  src.forEach(t => {
    const v = vendors.find(v=>v.id===t.vendorId);
    t.items.forEach(i => rows.push([
      t.date, t.type, t.accountCategory||t.type, v?v.companyName:'-',
      i.itemName, i.unit||'', i.quantity, i.unitPrice, i.amount, i.tax, i.amount+i.tax,
      t.isPaid?'완료':(t.type==='매출'?'미수':'미지급')
    ]));
  });
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '판매현황');
  XLSX.writeFile(wb, `판매현황_${start}_${end}.xlsx`);
}

function renderAccountSummaryTab(el, filtered) {
  const acMap = {};
  let totalSalesTax = 0, totalPurchTax = 0;
  let totalSalesAmt = 0, totalPurchAmt = 0;
  let unpaidSales = 0, unpaidPurch = 0;

  filtered.forEach(t => {
    const cat = t.accountCategory || t.type;
    if (!acMap[cat]) acMap[cat] = { type: t.type, count: 0, amt: 0, tax: 0, unpaid: 0 };
    const amt = t.items.reduce((s,i) => s+i.amount, 0);
    const tax = t.items.reduce((s,i) => s+i.tax, 0);
    acMap[cat].count++;
    acMap[cat].amt  += amt;
    acMap[cat].tax  += tax;
    if (!t.isPaid) acMap[cat].unpaid += amt + tax;

    if (t.type === '매출') { totalSalesTax += tax; totalSalesAmt += amt; if (!t.isPaid) unpaidSales += amt + tax; }
    else                   { totalPurchTax += tax; totalPurchAmt += amt; if (!t.isPaid) unpaidPurch  += amt + tax; }
  });

  const vatBalance = totalSalesTax - totalPurchTax;

  const acSortFn = {
    'amt_desc':   ([,a],[,b]) => (b.amt+b.tax)-(a.amt+a.tax),
    'amt_asc':    ([,a],[,b]) => (a.amt+a.tax)-(b.amt+b.tax),
    'count_desc': ([,a],[,b]) => b.count-a.count,
    'count_asc':  ([,a],[,b]) => a.count-b.count,
    'name_asc':   ([a],[b])   => a.localeCompare(b,'ko'),
  };
  const sfn = acSortFn[summaryAccountSort] || acSortFn['amt_desc'];

  const salesCats = Object.entries(acMap).filter(([,v]) => v.type==='매출').sort(sfn);
  const purchCats = Object.entries(acMap).filter(([,v]) => v.type==='매입').sort(sfn);

  const makeRows = (cats, colorClass) => cats.map(([cat, d]) => `<tr>
    <td><strong>${cat}</strong></td>
    <td style="text-align:center">${d.count}건</td>
    <td style="text-align:right">${fmt(d.amt)}원</td>
    <td style="text-align:right;color:var(--gray-500)">${fmt(d.tax)}원</td>
    <td style="text-align:right" class="${colorClass}">${fmt(d.amt+d.tax)}원</td>
    <td style="text-align:right;color:var(--danger)">${d.unpaid ? fmt(d.unpaid)+'원' : '-'}</td>
  </tr>`).join('');

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:flex-end;margin-bottom:12px;gap:8px">
      <select class="form-control" style="width:150px;padding:5px 8px;font-size:12.5px" onchange="summaryAccountSort=this.value;render('summary')">
        <option value="amt_desc"   ${summaryAccountSort==='amt_desc'?'selected':''}>금액 높은순</option>
        <option value="amt_asc"    ${summaryAccountSort==='amt_asc'?'selected':''}>금액 낮은순</option>
        <option value="count_desc" ${summaryAccountSort==='count_desc'?'selected':''}>건수 많은순</option>
        <option value="count_asc"  ${summaryAccountSort==='count_asc'?'selected':''}>건수 적은순</option>
        <option value="name_asc"   ${summaryAccountSort==='name_asc'?'selected':''}>계정명 가나다순</option>
      </select>
      <button class="btn btn-ghost btn-sm" onclick="exportAccountSummaryXlsx()">⬇ 엑셀</button>
    </div>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-bottom:20px">
      <div class="card">
        <div class="card-title">매출 공급가액</div>
        <div class="card-value positive">${fmt(totalSalesAmt)}원</div>
      </div>
      <div class="card">
        <div class="card-title">매입 공급가액</div>
        <div class="card-value success">${fmt(totalPurchAmt)}원</div>
      </div>
      <div class="card">
        <div class="card-title">순이익</div>
        <div class="card-value ${totalSalesAmt-totalPurchAmt>=0?'positive':'negative'}">${fmt(totalSalesAmt-totalPurchAmt)}원</div>
      </div>
      <div class="card" style="border-left:3px solid var(--primary)">
        <div class="card-title">부가세 예수금 (매출세액)</div>
        <div class="card-value" style="color:var(--primary)">${fmt(totalSalesTax)}원</div>
      </div>
      <div class="card" style="border-left:3px solid var(--success)">
        <div class="card-title">부가세 대급금 (매입세액)</div>
        <div class="card-value" style="color:var(--success)">${fmt(totalPurchTax)}원</div>
      </div>
      <div class="card" style="border-left:3px solid ${vatBalance>=0?'var(--warning)':'var(--success)'}">
        <div class="card-title">납부할 부가세 (예수금 − 대급금)</div>
        <div class="card-value" style="color:${vatBalance>=0?'var(--warning)':'var(--success)'}">${vatBalance>=0?'':'환급 '}${fmt(Math.abs(vatBalance))}원</div>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:18px">
      <div>
        <div class="summary-section-title">매출 계정</div>
        <div class="table-wrapper">
          <table>
            <thead><tr><th>계정과목</th><th style="text-align:center">건수</th><th style="text-align:right">공급가액</th><th style="text-align:right">세액</th><th style="text-align:right">합계</th><th style="text-align:right">미수금</th></tr></thead>
            <tbody>
              ${makeRows(salesCats, 'amount-sales')}
              ${salesCats.length===0 ? `<tr><td colspan="6" style="text-align:center;padding:20px;color:var(--gray-500)">거래 없음</td></tr>` : ''}
              ${salesCats.length > 0 ? `<tr style="background:var(--gray-50);font-weight:700;border-top:2px solid var(--gray-200)">
                <td>합계</td><td></td>
                <td style="text-align:right;color:var(--primary)">${fmt(totalSalesAmt)}원</td>
                <td style="text-align:right;color:var(--gray-500)">${fmt(totalSalesTax)}원</td>
                <td style="text-align:right;color:var(--primary)">${fmt(totalSalesAmt+totalSalesTax)}원</td>
                <td style="text-align:right;color:var(--danger)">${unpaidSales?fmt(unpaidSales)+'원':'-'}</td>
              </tr>` : ''}
            </tbody>
          </table>
        </div>
      </div>
      <div>
        <div class="summary-section-title">매입 계정</div>
        <div class="table-wrapper">
          <table>
            <thead><tr><th>계정과목</th><th style="text-align:center">건수</th><th style="text-align:right">공급가액</th><th style="text-align:right">세액</th><th style="text-align:right">합계</th><th style="text-align:right">미지급</th></tr></thead>
            <tbody>
              ${makeRows(purchCats, 'amount-purchase')}
              ${purchCats.length===0 ? `<tr><td colspan="6" style="text-align:center;padding:20px;color:var(--gray-500)">거래 없음</td></tr>` : ''}
              ${purchCats.length > 0 ? `<tr style="background:var(--gray-50);font-weight:700;border-top:2px solid var(--gray-200)">
                <td>합계</td><td></td>
                <td style="text-align:right;color:var(--success)">${fmt(totalPurchAmt)}원</td>
                <td style="text-align:right;color:var(--gray-500)">${fmt(totalPurchTax)}원</td>
                <td style="text-align:right;color:var(--success)">${fmt(totalPurchAmt+totalPurchTax)}원</td>
                <td style="text-align:right;color:var(--danger)">${unpaidPurch?fmt(unpaidPurch)+'원':'-'}</td>
              </tr>` : ''}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;
}

function exportAccountSummaryXlsx() {
  if (typeof XLSX === 'undefined') { alert('잠시 후 다시 시도해주세요 (라이브러리 로딩 중)'); return; }
  const { start, end } = getSummaryRange();
  const filtered = transactions.filter(t => t.date >= start && t.date <= end);
  const acMap = {};
  filtered.forEach(t => {
    const cat = t.accountCategory || t.type;
    if (!acMap[cat]) acMap[cat] = { type: t.type, count: 0, amt: 0, tax: 0, unpaid: 0 };
    const amt = t.items.reduce((s,i)=>s+i.amount,0);
    const tax = t.items.reduce((s,i)=>s+i.tax,0);
    acMap[cat].count++; acMap[cat].amt+=amt; acMap[cat].tax+=tax;
    if (!t.isPaid) acMap[cat].unpaid+=amt+tax;
  });
  const rows = [['구분','계정과목','건수','공급가액','세액','합계','미수/미지급']];
  Object.entries(acMap).forEach(([cat,d]) =>
    rows.push([d.type, cat, d.count, d.amt, d.tax, d.amt+d.tax, d.unpaid||0])
  );
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '계정별집계');
  XLSX.writeFile(wb, `계정별집계_${start}_${end}.xlsx`);
}

function buildMonthlyReport() {
  const now    = new Date();
  const curM   = now.getMonth() + 1;
  const curY   = now.getFullYear();

  // 보유 연도 목록 (데이터가 있는 연도 + 현재 연도)
  const years = [...new Set([curY, ...transactions.map(t => Number(t.date.slice(0,4)))])].sort((a,b) => b-a);

  const monthlyData = Array.from({length: 12}, (_, m) => {
    const prefix   = `${currentReportYear}-${String(m+1).padStart(2,'0')}`;
    const monthTxs = transactions.filter(t => t.date.startsWith(prefix));
    const salesTxs = monthTxs.filter(t => t.type === '매출');
    const purchTxs = monthTxs.filter(t => t.type === '매입');
    const salesAmt = salesTxs.reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax, 0), 0);
    const purchAmt = purchTxs.reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax, 0), 0);
    const unpaidS  = salesTxs.filter(t => !t.isPaid).reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax, 0), 0);
    const unpaidP  = purchTxs.filter(t => !t.isPaid).reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax, 0), 0);
    return { month: m+1, salesCount: salesTxs.length, salesAmt, purchCount: purchTxs.length, purchAmt, unpaidS, unpaidP };
  });

  const grandSales  = monthlyData.reduce((s,d) => s+d.salesAmt, 0);
  const grandPurch  = monthlyData.reduce((s,d) => s+d.purchAmt, 0);
  const grandProfit = grandSales - grandPurch;
  const grandUS     = monthlyData.reduce((s,d) => s+d.unpaidS, 0);
  const grandUP     = monthlyData.reduce((s,d) => s+d.unpaidP, 0);

  const monthRows = monthlyData.map(d => {
    const profit    = d.salesAmt - d.purchAmt;
    const isCurrent = d.month === curM && currentReportYear === curY;
    const hasData   = d.salesAmt > 0 || d.purchAmt > 0;
    const dimStyle  = hasData ? '' : 'color:var(--gray-300)';
    const rowBg     = isCurrent ? 'background:var(--primary-light);' : '';
    return `<tr style="${rowBg}${dimStyle}">
      <td style="text-align:center;font-weight:${isCurrent?700:400}">${d.month}월${isCurrent ? ' <span style="color:var(--primary);font-size:10px">●</span>' : ''}</td>
      <td style="text-align:center">${d.salesCount || '-'}</td>
      <td style="text-align:right;color:${d.salesAmt?'var(--primary)':'inherit'}">${d.salesAmt ? fmt(d.salesAmt)+'원' : '-'}</td>
      <td style="text-align:center">${d.purchCount || '-'}</td>
      <td style="text-align:right;color:${d.purchAmt?'var(--success)':'inherit'}">${d.purchAmt ? fmt(d.purchAmt)+'원' : '-'}</td>
      <td style="text-align:right;font-weight:${hasData?600:400};color:${hasData?(profit>=0?'var(--primary)':'var(--danger)'):'inherit'}">${hasData ? fmt(Math.abs(profit))+(profit<0?'<span style="font-size:10px"> 적자</span>':'') + '원' : '-'}</td>
      <td style="text-align:right;color:${d.unpaidS?'var(--warning)':'inherit'}">${d.unpaidS ? fmt(d.unpaidS)+'원' : '-'}</td>
      <td style="text-align:right;color:${d.unpaidP?'var(--danger)':'inherit'}">${d.unpaidP ? fmt(d.unpaidP)+'원' : '-'}</td>
    </tr>`;
  }).join('');

  const yearBtns = years.map(y =>
    `<button class="period-btn ${currentReportYear===y?'active':''}" onclick="changeReportYear(${y})">${y}년</button>`
  ).join('');

  return `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
      <div class="summary-section-title" style="margin:0">월별 손익 보고서</div>
      <div style="display:flex;align-items:center;gap:6px">
        ${yearBtns}
      </div>
    </div>
    <div class="table-wrapper">
      <table>
        <thead>
          <tr>
            <th style="text-align:center;width:60px">월</th>
            <th style="text-align:center">매출건수</th>
            <th style="text-align:right">매출합계</th>
            <th style="text-align:center">매입건수</th>
            <th style="text-align:right">매입합계</th>
            <th style="text-align:right">순이익</th>
            <th style="text-align:right">미수금</th>
            <th style="text-align:right">미지급금</th>
          </tr>
        </thead>
        <tbody>
          ${monthRows}
          <tr style="background:var(--gray-50);font-weight:700;border-top:2px solid var(--gray-200)">
            <td style="text-align:center">합계</td>
            <td></td>
            <td style="text-align:right;color:var(--primary)">${fmt(grandSales)}원</td>
            <td></td>
            <td style="text-align:right;color:var(--success)">${fmt(grandPurch)}원</td>
            <td style="text-align:right;color:${grandProfit>=0?'var(--primary)':'var(--danger)'}">${fmt(Math.abs(grandProfit))}원${grandProfit<0?' <span style="font-size:10px">적자</span>':''}</td>
            <td style="text-align:right;color:var(--warning)">${grandUS ? fmt(grandUS)+'원' : '-'}</td>
            <td style="text-align:right;color:var(--danger)">${grandUP ? fmt(grandUP)+'원' : '-'}</td>
          </tr>
        </tbody>
      </table>
    </div>`;
}

function changeReportYear(year) {
  currentReportYear = year;
  render('home');
}

// ── VENDOR DETAIL MODAL ───────────────────────────────────
let currentDetailVendorId = null;
let currentDetailRange    = { start: null, end: null };

function reopenVendorDetail() {
  openVendorDetail(currentDetailVendorId, currentDetailRange.start, currentDetailRange.end);
}

function openVendorDetail(vendorId, rangeStart, rangeEnd) {
  currentDetailVendorId = vendorId;
  const isPayee = String(vendorId || '').startsWith('payee:');
  const payee   = isPayee ? String(vendorId).slice(6) : '';
  const vendor  = isPayee ? null : vendors.find(v => v.id === vendorId);
  const { start, end } = (rangeStart && rangeEnd) ? { start: rangeStart, end: rangeEnd } : getPeriodRange(currentPeriod);
  currentDetailRange = { start, end };

  const vendorTxs = transactions
    .filter(t => (isPayee ? !t.vendorId && (t.payeeName || '(기타)') === payee : t.vendorId === vendorId)
                 && t.date >= start && t.date <= end)
    .sort((a, b) => b.date.localeCompare(a.date));

  const totalSales    = vendorTxs.filter(t => t.type === '매출').reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax, 0), 0);
  const totalPurchase = vendorTxs.filter(t => t.type === '매입').reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax, 0), 0);
  const unpaidS = vendorTxs.filter(t => t.type === '매출' && !t.isPaid).reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax,0), 0);
  const unpaidP = vendorTxs.filter(t => t.type === '매입' && !t.isPaid).reduce((s,t) => s + t.items.reduce((a,i) => a+i.amount+i.tax,0), 0);
  const diff = totalSales - totalPurchase;

  const rows = vendorTxs.map(t => {
    const amt = t.items.reduce((s,i) => s+i.amount, 0);
    const tax = t.items.reduce((s,i) => s+i.tax, 0);
    const summary = t.items.length > 1 ? `${t.items[0].itemName} 외 ${t.items.length-1}건` : (t.items[0]?.itemName || '-');
    const paidBadge = t.isPaid
      ? `<span class="badge" style="background:#f0fdf4;color:#16a34a">결제완료</span>${t.paidAt ? `<br><span style="font-size:11px;color:var(--gray-500)">${t.paidAt}</span>` : ''}`
      : (t.type === '매출'
          ? `<span class="badge" style="background:#fffbeb;color:#d97706">미수금</span>`
          : `<span class="badge" style="background:#fef2f2;color:#dc2626">미지급</span>`);
    const markBtn = !t.isPaid
      ? `<button class="btn btn-ghost btn-sm" style="margin-top:4px;padding:2px 8px" onclick="openMarkPaidModal('${t.id}')">결제처리</button>`
      : `<button class="btn btn-ghost btn-sm" style="margin-top:4px;padding:2px 8px;color:var(--gray-400)" onclick="unmarkPaid('${t.id}')">↩ 취소</button>`;
    return `<tr>
      <td style="text-align:center"><input type="checkbox" class="tx-checkbox" value="${t.id}" checked></td>
      <td><a class="vendor-link" onclick="goToTxFromDetail('${t.date}',decodeURIComponent('${_payeeKeyAttr(vendorId)}'))" title="거래내역에서 이 날짜 보기">${t.date}</a></td>
      <td>${t.type === '매출' ? '<span class="badge badge-sales">매출</span>' : '<span class="badge badge-purchase">매입</span>'}</td>
      <td><a class="vendor-link" onclick="goToTxFromDetail('${t.date}',decodeURIComponent('${_payeeKeyAttr(vendorId)}'))" title="거래내역에서 이 날짜 보기">${summary}</a></td>
      <td style="text-align:right">${fmt(amt)}원</td>
      <td style="text-align:right">${fmt(tax)}원</td>
      <td style="text-align:right"><strong>${fmt(amt+tax)}원</strong></td>
      <td style="text-align:center">${paidBadge}${markBtn}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="8"><div class="empty-state" style="padding:24px"><div class="empty-icon">📭</div><p>해당 기간 거래 없음</p></div></td></tr>`;

  const periodStr = `${start} ~ ${end}`;

  const html = `
    <input type="hidden" id="detail-vendor-id" value="${_payeeKeyAttr(vendorId)}">
    <p style="font-size:12px;color:var(--gray-500);margin-bottom:14px">기간: ${periodStr}</p>

    <div class="detail-stats">
      <div class="detail-stat-card"><div class="card-title">매출합계</div><div class="card-value positive">${fmt(totalSales)}원</div></div>
      <div class="detail-stat-card"><div class="card-title">매입합계</div><div class="card-value success">${fmt(totalPurchase)}원</div></div>
      <div class="detail-stat-card"><div class="card-title">손익</div><div class="card-value ${diff>=0?'positive':'negative'}">${fmt(diff)}원</div></div>
      ${unpaidS > 0 ? `<div class="detail-stat-card" style="border-left:3px solid var(--warning)"><div class="card-title">미수금</div><div class="card-value" style="color:var(--warning)">${fmt(unpaidS)}원</div></div>` : ''}
      ${unpaidP > 0 ? `<div class="detail-stat-card" style="border-left:3px solid var(--danger)"><div class="card-title">미지급금</div><div class="card-value negative">${fmt(unpaidP)}원</div></div>` : ''}
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
      <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px">
        <input type="checkbox" id="select-all-tx" checked onchange="toggleAllTx(this)">
        전체 선택 (<span id="checked-count">${vendorTxs.length}</span>건 선택됨)
      </label>
      <div style="display:flex;gap:8px">
        <button class="btn btn-ghost btn-sm" onclick="downloadStatementFromModal()">🖨 거래명세서 (PDF)</button>
        <button class="btn btn-success btn-sm" onclick="downloadExcelFromModal()">📊 엑셀 다운로드</button>
      </div>
    </div>

    <div class="items-table-wrap" style="max-height:320px;overflow-y:auto">
      <table>
        <thead>
          <tr>
            <th style="width:36px">선택</th>
            <th>날짜</th><th>구분</th><th>품목</th>
            <th style="text-align:right">공급가액</th>
            <th style="text-align:right">세액</th>
            <th style="text-align:right">합계</th>
            <th style="width:110px">결제 상태</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>

    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">닫기</button>
      <button class="btn btn-primary btn-sm" onclick="bulkMarkPaid()">선택 결제완료</button>
    </div>`;

  openModal(`${vendor ? vendor.companyName : (payee || '')} — 거래 상세`, html, true);

  setTimeout(() => {
    document.querySelectorAll('#modal-body .tx-checkbox').forEach(cb => {
      cb.addEventListener('change', updateCheckedCount);
    });
  }, 0);
}

// 거래 상세 모달 안의 체크만 — 숨겨진 거래내역 페이지의 선택 체크박스가 섞여 같은 거래가 두 번 들어가던 문제 방지
function modalCheckedTxIds() {
  return [...new Set([...document.querySelectorAll('#modal-body .tx-checkbox:checked')].map(cb => cb.value))];
}

function toggleAllTx(masterCb) {
  document.querySelectorAll('#modal-body .tx-checkbox').forEach(cb => cb.checked = masterCb.checked);
  updateCheckedCount();
}
function updateCheckedCount() {
  const cnt = modalCheckedTxIds().length;
  const el  = document.getElementById('checked-count');
  if (el) el.textContent = cnt;
}

// ── MARK PAID ─────────────────────────────────────────────
function openMarkPaidModal(txId) {
  const tx = transactions.find(t => t.id === txId);
  if (!tx) return;
  const v = vendors.find(v => v.id === tx.vendorId);
  const amt = tx.items.reduce((s,i) => s+i.amount+i.tax, 0);

  const html = `
    <div style="background:var(--gray-50);border-radius:var(--radius);padding:12px 16px;margin-bottom:18px;font-size:13px">
      <div><strong>${tx.date}</strong> · ${tx.type} · ${v ? v.companyName : '-'}</div>
      <div style="font-size:15px;font-weight:700;margin-top:4px;color:var(--primary)">${fmt(amt)}원</div>
    </div>
    <div class="form-grid">
      <div class="form-group">
        <label>결제일 *</label>
        <input id="paid-date" class="form-control" type="date" value="${today()}">
      </div>
      <div class="form-group">
        <label>결제방법</label>
        <select id="paid-method" class="form-control">
          <option value="현금">현금</option>
          <option value="계좌이체">계좌이체</option>
          <option value="카드">카드</option>
          <option value="어음">어음</option>
          <option value="기타">기타</option>
        </select>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="reopenVendorDetail()">취소</button>
      <button class="btn btn-primary" onclick="confirmPaid('${txId}')">결제 처리 완료</button>
    </div>`;

  openModal('결제 처리', html);
}

function confirmPaid(txId) {
  const paidAt     = document.getElementById('paid-date').value;
  const paidMethod = document.getElementById('paid-method').value;
  if (!paidAt) { alert('결제일을 입력하세요.'); return; }
  const idx = transactions.findIndex(t => t.id === txId);
  if (idx !== -1) {
    transactions[idx].isPaid      = true;
    transactions[idx].paidAt      = paidAt;
    transactions[idx].paidMethod  = paidMethod;
    saveTransactions();
  }
  if (currentDetailVendorId) {
    reopenVendorDetail();
  } else {
    closeModal();
    render(currentPage);
  }
}

function unmarkPaid(txId) {
  const idx = transactions.findIndex(t => t.id === txId);
  if (idx === -1) return;
  if (!confirm('결제완료를 취소하시겠습니까?')) return;
  transactions[idx].isPaid     = false;
  transactions[idx].paidAt     = '';
  transactions[idx].paidMethod = '';
  saveTransactions();
  reopenVendorDetail();
}

function bulkMarkPaid() {
  const checked = modalCheckedTxIds();
  const unpaid  = checked.filter(id => { const t = transactions.find(t => t.id === id); return t && !t.isPaid; });
  if (!unpaid.length) { alert('선택된 미결제 거래가 없습니다.'); return; }
  if (!confirm(`${unpaid.length}건을 오늘(${today()}) 결제완료 처리하시겠습니까?`)) return;
  unpaid.forEach(id => {
    const idx = transactions.findIndex(t => t.id === id);
    if (idx === -1) return;
    transactions[idx].isPaid     = true;
    transactions[idx].paidAt     = today();
    transactions[idx].paidMethod = transactions[idx].paymentMethod || '현금';
  });
  saveTransactions();
  reopenVendorDetail();
}

// 한 번에 결제완료 (오늘 날짜, 기존 결제방법)
function quickPaid(txId) {
  const idx = transactions.findIndex(t => t.id === txId);
  if (idx === -1) return;
  const t = transactions[idx];
  if (!confirm(`${t.date} · ${t.type} 거래를 오늘(${today()}) 결제완료 처리하시겠습니까?`)) return;
  transactions[idx].isPaid     = true;
  transactions[idx].paidAt     = today();
  transactions[idx].paidMethod = t.paymentMethod || '현금';
  saveTransactions();
  render(currentPage);
}

// 단일 거래 명세서 PDF
function printTxStatement(txId) {
  const t = transactions.find(t => t.id === txId);
  if (!t) return;
  const vendor = vendors.find(v => v.id === t.vendorId);
  const win = window.open('', '_blank', 'width=900,height=750');
  win.document.write(generateStatementHTML([t], vendor));
  win.document.close();
}

// 거래 내역 페이지에서 직접 결제처리
function markPaidFromList(txId) {
  currentDetailVendorId = null;
  const tx = transactions.find(t => t.id === txId);
  if (!tx) return;
  const v   = vendors.find(v => v.id === tx.vendorId);
  const amt = tx.items.reduce((s,i) => s+i.amount+i.tax, 0);

  const html = `
    <div style="background:var(--gray-50);border-radius:var(--radius);padding:12px 16px;margin-bottom:18px;font-size:13px">
      <div><strong>${tx.date}</strong> · ${tx.type} · ${v ? v.companyName : '-'}</div>
      <div style="font-size:15px;font-weight:700;margin-top:4px;color:var(--primary)">${fmt(amt)}원</div>
    </div>
    <div class="form-grid">
      <div class="form-group">
        <label>결제일 *</label>
        <input id="paid-date" class="form-control" type="date" value="${today()}">
      </div>
      <div class="form-group">
        <label>결제방법</label>
        <select id="paid-method" class="form-control">
          <option value="현금">현금</option>
          <option value="계좌이체">계좌이체</option>
          <option value="카드">카드</option>
          <option value="어음">어음</option>
          <option value="기타">기타</option>
        </select>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-primary" onclick="confirmPaid('${txId}')">결제 처리 완료</button>
    </div>`;

  openModal('결제 처리', html);
}

// ── STATEMENT / EXCEL ─────────────────────────────────────
function downloadStatementFromModal() {
  const vendorId = decodeURIComponent(document.getElementById('detail-vendor-id').value);
  const checked  = modalCheckedTxIds();
  if (!checked.length) { alert('거래를 선택하세요.'); return; }
  downloadStatement(checked, vendorId);
}

function downloadExcelFromModal() {
  const vendorId = decodeURIComponent(document.getElementById('detail-vendor-id').value);
  const checked  = modalCheckedTxIds();
  if (!checked.length) { alert('거래를 선택하세요.'); return; }
  downloadExcel(checked, vendorId);
}

function downloadStatement(txIds, vendorId) {
  const isPayee     = String(vendorId || '').startsWith('payee:');
  const vendor      = isPayee ? { companyName: String(vendorId).slice(6) } : vendors.find(v => v.id === vendorId);
  const selectedTxs = txIds.map(id => transactions.find(t => t.id === id)).filter(Boolean).sort((a,b) => a.date.localeCompare(b.date));
  const win = window.open('', '_blank', 'width=900,height=750');
  win.document.write(generateStatementHTML(selectedTxs, vendor));
  win.document.close();
}

function generateStatementHTML(txs, vendor) {
  let rows = '', grandAmt = 0, grandTax = 0;
  txs.forEach(t => {
    t.items.forEach(i => {
      grandAmt += i.amount; grandTax += i.tax;
      rows += `<tr>
        <td>${t.date}</td>
        <td style="text-align:left;padding-left:8px">${i.itemName}</td>
        <td>${docEsc(lineSpec(i))}</td>
        <td>${i.unit||''}</td>
        <td style="text-align:right">${fmt(i.quantity)}</td>
        <td style="text-align:right">${fmt(i.unitPrice)}</td>
        <td style="text-align:right">${fmt(i.amount)}</td>
        <td style="text-align:right">${fmt(i.tax)}</td>
        <td style="text-align:right">${fmt(i.amount+i.tax)}</td>
        <td>${i.notes||''}</td>
      </tr>`;
    });
  });
  const ci = companyInfo;
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>거래명세서</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'맑은 고딕','맑은고딕',sans-serif;font-size:12px;padding:20px;color:#111}
@media print{@page{size:A4;margin:12mm}.no-print{display:none!important}body{padding:0}}
.no-print{text-align:center;margin-bottom:16px}
.print-btn{padding:8px 28px;background:#2563eb;color:#fff;border:none;border-radius:6px;font-size:13px;cursor:pointer}
.doc-title{text-align:center;font-size:22px;font-weight:700;letter-spacing:10px;margin-bottom:16px;padding-bottom:10px;border-bottom:3px double #333}
.meta{display:flex;justify-content:flex-end;gap:20px;font-size:11px;margin-bottom:12px;color:#555}
.header-wrap{display:flex;gap:8px;margin-bottom:14px}
.header-box{flex:1;border:1px solid #555;padding:10px 12px}
.hbox-title{font-weight:700;border-bottom:1px solid #888;padding-bottom:5px;margin-bottom:7px}
.hrow{display:flex;margin-bottom:3px;font-size:11px}
.hlabel{font-weight:600;width:76px;flex-shrink:0;color:#444}
table{width:100%;border-collapse:collapse;margin-bottom:10px;font-size:11px}
th{background:#f0f0f0;border:1px solid #666;padding:5px 4px;text-align:center;font-weight:600}
td{border:1px solid #aaa;padding:4px;text-align:center}
.total-row td{background:#f5f5f5;font-weight:700;border-color:#666}
.summary{border:1px solid #555;padding:10px 16px;margin-top:10px}
.srow{display:flex;justify-content:space-between;margin-bottom:3px;font-size:12px}
.srow.grand{font-size:14px;font-weight:700;border-top:1px solid #555;padding-top:6px;margin-top:6px}
.stamp{text-align:right;margin-top:18px}
.stamp-box{display:inline-block;border:1px solid #888;padding:8px 24px;text-align:center;line-height:1.6;font-size:11px}
${STAMP_CSS}
</style></head><body>
<div class="no-print"><button class="print-btn" onclick="window.print()">🖨️ 인쇄 / PDF 저장</button></div>
<div class="doc-title">거 래 명 세 서</div>
<div class="meta"><span>발행일: ${today()}</span></div>
<div class="header-wrap">
  <div class="header-box">
    <div class="hbox-title">◼ 공급받는 자 (거래처)</div>
    <div class="hrow"><span class="hlabel">상호</span><span>${vendor?vendor.companyName:''}</span></div>
    <div class="hrow"><span class="hlabel">대표자</span><span>${vendor?(vendor.representative||''):''}</span></div>
    <div class="hrow"><span class="hlabel">사업자번호</span><span>${vendor?(vendor.businessNumber||''):''}</span></div>
    <div class="hrow"><span class="hlabel">주소</span><span>${vendor?(vendor.address||''):''}</span></div>
  </div>
  <div class="header-box">
    <div class="hbox-title">◼ 공급자 (발행)</div>
    <div class="hrow"><span class="hlabel">상호</span><span>${ci.name||''}</span></div>
    <div class="hrow"><span class="hlabel">대표자</span><span>${ci.representative||''}</span></div>
    <div class="hrow"><span class="hlabel">사업자번호</span><span>${ci.businessNumber||''}</span></div>
    <div class="hrow"><span class="hlabel">주소</span><span>${ci.address||''}</span></div>
    <div class="hrow"><span class="hlabel">연락처</span><span>${ci.tel||''}</span></div>
  </div>
</div>
<table>
  <thead><tr><th style="width:72px">날짜</th><th>품목명</th><th style="width:70px">규격</th><th style="width:44px">단위</th><th style="width:44px">수량</th><th style="width:70px">단가</th><th style="width:80px">공급가액</th><th style="width:70px">세액</th><th style="width:84px">합계금액</th><th style="width:70px">비고</th></tr></thead>
  <tbody>${rows}
  <tr class="total-row"><td colspan="6" style="text-align:right">합 계</td><td style="text-align:right">${fmt(grandAmt)}</td><td style="text-align:right">${fmt(grandTax)}</td><td style="text-align:right">${fmt(grandAmt+grandTax)}</td><td></td></tr>
  </tbody>
</table>
<div class="summary">
  <div class="srow"><span>공급가액 합계</span><span>${fmt(grandAmt)}원</span></div>
  <div class="srow"><span>세액 합계 (VAT 10%)</span><span>${fmt(grandTax)}원</span></div>
  <div class="srow grand"><span>합 계 금 액</span><span>${fmt(grandAmt+grandTax)}원</span></div>
</div>
<div class="stamp"><div class="stamp-box"><div>${ci.name||'(공급자)'}</div><div>대표자: ${ci.representative||''} ${stampMark(true)}</div></div></div>
</body></html>`;
}

function downloadExcel(txIds, vendorId) {
  if (typeof XLSX === 'undefined') { alert('엑셀 라이브러리 로딩 중입니다. 잠시 후 다시 시도해주세요.'); return; }
  const isPayee     = String(vendorId || '').startsWith('payee:');
  const vendor      = isPayee ? { companyName: String(vendorId).slice(6) } : vendors.find(v => v.id === vendorId);
  const vendorName  = vendor ? vendor.companyName : '거래처';
  const selectedTxs = txIds.map(id => transactions.find(t => t.id === id)).filter(Boolean).sort((a,b) => a.date.localeCompare(b.date));

  const wb   = XLSX.utils.book_new();
  const rows = [['거래명세서'], [`거래처: ${vendorName}`, '', '', '', '', `발행일: ${today()}`], [],
    ['날짜','구분','품목명','규격','단위','수량','단가','공급가액','세액(10%)','합계금액','결제방법','결제상태','결제일','비고']];
  let gAmt = 0, gTax = 0;
  selectedTxs.forEach(t => {
    t.items.forEach(i => {
      rows.push([t.date, t.type, i.itemName, lineSpec(i), i.unit||'', i.quantity, i.unitPrice, i.amount, i.tax, i.amount+i.tax,
        t.paymentMethod||'', t.isPaid ? '결제완료' : (t.type==='매출'?'미수금':'미지급'), t.paidAt||'', i.notes||'']);
      gAmt += i.amount; gTax += i.tax;
    });
  });
  rows.push([], ['','','','','','','합 계', gAmt, gTax, gAmt+gTax, '', '', '', '']);

  const ws1 = XLSX.utils.aoa_to_sheet(rows);
  ws1['!cols'] = [{wch:12},{wch:6},{wch:20},{wch:12},{wch:6},{wch:6},{wch:10},{wch:12},{wch:12},{wch:12},{wch:10},{wch:10},{wch:12},{wch:16}];
  XLSX.utils.book_append_sheet(wb, ws1, '거래명세서');

  XLSX.writeFile(wb, `거래명세서_${vendorName}_${today().replace(/-/g,'')}.xlsx`);
}

// ── COMPANY SETTINGS ──────────────────────────────────────
function openCompanySettings() {
  const ci = companyInfo;
  const html = `
    <div class="form-grid">
      <div class="form-group"><label>회사명 (상호)</label><input id="cs-name" class="form-control" value="${ci.name||''}" placeholder="(주)나의회사"></div>
      <div class="form-group"><label>대표자</label><input id="cs-rep" class="form-control" value="${ci.representative||''}"></div>
      <div class="form-group"><label>사업자번호</label><input id="cs-biz" class="form-control" value="${ci.businessNumber||''}" placeholder="000-00-00000"></div>
      <div class="form-group"><label>연락처</label><input id="cs-tel" class="form-control" value="${ci.tel||''}" placeholder="02-0000-0000"></div>
      <div class="form-group full"><label>주소</label><input id="cs-addr" class="form-control" value="${ci.address||''}"></div>
      <div class="form-group"><label>업태 <span style="font-size:11px;color:var(--gray-400)">(세금계산서용)</span></label><input id="cs-btype" class="form-control" value="${ci.bizType||''}" placeholder="도소매"></div>
      <div class="form-group"><label>종목 <span style="font-size:11px;color:var(--gray-400)">(세금계산서용)</span></label><input id="cs-bitem" class="form-control" value="${ci.bizItem||''}"></div>
      <div class="form-group full"><label>이메일 <span style="font-size:11px;color:var(--gray-400)">(세금계산서용)</span></label><input id="cs-email" class="form-control" value="${ci.email||''}"></div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="openStampModal()" style="margin-right:auto">🔴 도장 설정</button>
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-primary" onclick="saveCompanyInfoFromModal()">저장</button>
    </div>`;
  openModal('내 회사 정보 설정', html);
}
function saveCompanyInfoFromModal() {
  companyInfo = {
    ...companyInfo,
    name:           document.getElementById('cs-name').value.trim(),
    representative: document.getElementById('cs-rep').value.trim(),
    businessNumber: document.getElementById('cs-biz').value.trim(),
    tel:            document.getElementById('cs-tel').value.trim(),
    address:        document.getElementById('cs-addr').value.trim(),
    bizType:        document.getElementById('cs-btype').value.trim(),
    bizItem:        document.getElementById('cs-bitem').value.trim(),
    email:          document.getElementById('cs-email').value.trim()
  };
  if (companyInfo.stamp && !companyInfo.stamp.manual) companyInfo.stamp = null;
  saveCompanyInfo();
  ensureDefaultStamp();
  closeModal();
}

// ── VENDORS PAGE ──────────────────────────────────────────
let vendorSearch = '';

function vendorRowsHtml() {
  const filtered = vendors.filter(v =>
    v.companyName.includes(vendorSearch) || (v.businessNumber||'').includes(vendorSearch) || (v.representative||'').includes(vendorSearch)
  );
  return filtered.map(v => `<tr>
    <td style="text-align:center;width:36px"><input type="checkbox" class="sel-cb tx-checkbox" data-page="vendors" value="${v.id}" ${_sel.vendors.has(v.id)?'checked':''} onchange="toggleSel('vendors','${v.id}')"></td>
    <td>${v.companyName}</td><td>${v.representative||'-'}</td><td>${v.businessNumber||'-'}</td>
    <td style="font-size:12px;max-width:200px;white-space:normal">${v.address||'-'}</td>
    <td>${v.bizCategory||'-'}</td>
    <td>${v.email||'-'}</td>
    <td>${v.accountType==='매출'?'<span class="badge badge-sales">매출</span>':v.accountType==='매입'?'<span class="badge badge-purchase">매입</span>':'<span class="badge badge-both">매출+매입</span>'}</td>
    <td><div class="td-actions">
      <button class="btn btn-ghost btn-sm" onclick="editVendor('${v.id}')">수정</button>
      <button class="btn btn-danger btn-sm" onclick="deleteVendor('${v.id}')">삭제</button>
    </div></td>
  </tr>`).join('') || `<tr><td colspan="9"><div class="empty-state"><div class="empty-icon">🏢</div><p>등록된 거래처가 없습니다</p></div></td></tr>`;
}

function renderVendors(el) {
  const rows = vendorRowsHtml();

  el.innerHTML = `
    <div class="page-header">
      <div><div class="page-title">거래처 관리</div><div class="page-subtitle">거래처 목록 (${vendors.length}개)</div></div>
      <div style="display:flex;gap:8px">
        <button id="sel-del-vendors" class="btn btn-danger btn-sm" style="display:none" onclick="deleteSelected('vendors')">선택 삭제</button>
        <label class="btn btn-ghost" style="cursor:pointer">
          📂 엑셀 업로드
          <input type="file" accept=".xlsx,.xls" style="display:none" onchange="uploadVendorsExcel(this)">
        </label>
        <button class="btn btn-ghost" onclick="downloadVendorListExcel()">📊 엑셀 다운로드</button>
        <button class="btn btn-primary" onclick="openVendorModal()">+ 거래처 등록</button>
      </div>
    </div>
    <div class="filter-bar"><input class="search-input form-control" id="vendor-search" placeholder="상호명 / 사업자번호 검색" value="${vendorSearch}"></div>
    <div class="table-wrapper"><table data-sort-id="vendors">
      <thead><tr>
        <th class="no-sort" style="width:36px;text-align:center"><input type="checkbox" id="sel-all-vendors" class="tx-checkbox" onchange="selAll('vendors',this)"></th>
        <th>상호명</th><th>대표자</th><th>사업자번호</th><th>주소</th><th>업태</th><th>이메일</th><th>구분</th><th class="no-sort">관리</th>
      </tr></thead>
      <tbody id="vendors-tbody">${rows}</tbody>
    </table></div>`;

  el.querySelector('#vendor-search').addEventListener('input', debounce(e => {
    vendorSearch = e.target.value;
    const tb = el.querySelector('#vendors-tbody');
    if (tb) tb.innerHTML = vendorRowsHtml();
    _updateSelUI('vendors');
  }, 250));
  _updateSelUI('vendors');
}

function openVendorModal(id = null) {
  const v = id ? vendors.find(v => v.id === id) : null;
  const html = `
    <div class="form-grid">
      <div class="form-group"><label>상호명 *</label><input id="v-company" class="form-control" value="${v?v.companyName:''}"></div>
      <div class="form-group"><label>대표자</label><input id="v-rep" class="form-control" value="${v?v.representative||'':''}"></div>
      <div class="form-group"><label>사업자번호</label><input id="v-biz" class="form-control" placeholder="000-00-00000" value="${v?v.businessNumber||'':''}"></div>
      <div class="form-group"><label>업태</label><input id="v-bizcat" class="form-control" placeholder="제조업, 도매업 등" value="${v?v.bizCategory||'':''}"></div>
      <div class="form-group"><label>이메일</label><input id="v-email" class="form-control" value="${v?v.email||'':''}"></div>
      <div class="form-group full"><label>주소</label><input id="v-addr" class="form-control" value="${v?v.address||'':''}"></div>
      <div class="form-group full"><label>거래 구분 *</label>
        <div class="radio-group">
          <label class="radio-label"><input type="radio" name="v-type" value="매출" ${!v||v.accountType==='매출'?'checked':''}> 매출거래처</label>
          <label class="radio-label"><input type="radio" name="v-type" value="매입" ${v&&v.accountType==='매입'?'checked':''}> 매입거래처</label>
          <label class="radio-label"><input type="radio" name="v-type" value="매출+매입" ${v&&v.accountType==='매출+매입'?'checked':''}> 매출+매입</label>
        </div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-primary" onclick="saveVendor('${id||''}')">저장</button>
    </div>`;
  openModal(id ? '거래처 수정' : '거래처 등록', html);
}

function saveVendor(id) {
  const companyName = document.getElementById('v-company').value.trim();
  if (!companyName) { alert('상호명을 입력하세요.'); return; }
  const data = {
    companyName, representative: document.getElementById('v-rep').value.trim(),
    businessNumber: document.getElementById('v-biz').value.trim(),
    bizCategory: document.getElementById('v-bizcat').value.trim(),
    email: document.getElementById('v-email').value.trim(),
    address: document.getElementById('v-addr').value.trim(),
    accountType: document.querySelector('input[name="v-type"]:checked')?.value || '매출'
  };
  if (id) { const idx = vendors.findIndex(v => v.id === id); vendors[idx] = {...vendors[idx], ...data}; }
  else vendors.push({ id: uid(), ...data });
  saveVendors(); closeModal(); render(currentPage);
}
function editVendor(id)   { openVendorModal(id); }
function deleteVendor(id) {
  if (!confirm(`"${vendors.find(v=>v.id===id)?.companyName}" 거래처를 삭제하시겠습니까?`)) return;
  vendors = vendors.filter(v => v.id !== id); saveVendors(); render(currentPage);
}

// ── ITEMS PAGE ────────────────────────────────────────────
let itemSearch = '';

function itemRowsHtml() {
  const q2 = itemSearch.toLowerCase();
  const filtered = items.filter(i => i.name.toLowerCase().includes(q2) || (i.code||'').toLowerCase().includes(q2) || (i.spec||'').toLowerCase().includes(q2));
  return filtered.map(i => {
    const pv = vendors.find(v => v.id === i.purchaseVendorId);
    const sv = vendors.find(v => v.id === i.salesVendorId);
    return `<tr>
      <td style="text-align:center;width:36px"><input type="checkbox" class="sel-cb tx-checkbox" data-page="items" value="${i.id}" ${_sel.items.has(i.id)?'checked':''} onchange="toggleSel('items','${i.id}')"></td>
      <td>${i.code||'-'}</td>
      <td><strong>${i.name}</strong>${i.spec?`<br><span style="color:var(--gray-500);font-size:12px">${i.spec}</span>`:''}</td>
      <td>${i.unit||'-'}</td>
      <td style="text-align:right">${fmt(i.purchasePrice)}원</td>
      <td style="color:var(--gray-500);font-size:12px">${pv?pv.companyName:'-'}</td>
      <td style="text-align:right">${fmt(i.salesPrice)}원</td>
      <td style="color:var(--gray-500);font-size:12px">${sv?sv.companyName:'-'}</td>
      <td>${i.taxExempt?'<span class="badge" style="background:#f3f4f6;color:#6b7280">비과세</span>':'<span class="badge" style="background:#eff6ff;color:#2563eb">과세</span>'}</td>
      <td><div class="td-actions">
        <button class="btn btn-ghost btn-sm" onclick="editItem('${i.id}')">수정</button>
        <button class="btn btn-danger btn-sm" onclick="deleteItem('${i.id}')">삭제</button>
      </div></td>
    </tr>`;
  }).join('') || `<tr><td colspan="10"><div class="empty-state"><div class="empty-icon">📦</div><p>등록된 품목이 없습니다</p></div></td></tr>`;
}

function renderItems(el) {
  const rows = itemRowsHtml();

  el.innerHTML = `
    <div class="page-header">
      <div><div class="page-title">품목 관리</div><div class="page-subtitle">품목 목록 (${items.length}개)</div></div>
      <div style="display:flex;gap:8px">
        <button id="sel-del-items" class="btn btn-danger btn-sm" style="display:none" onclick="deleteSelected('items')">선택 삭제</button>
        <label class="btn btn-ghost" style="cursor:pointer">
          📂 엑셀 업로드
          <input type="file" accept=".xlsx,.xls" style="display:none" onchange="uploadItemsExcel(this)">
        </label>
        <button class="btn btn-ghost" onclick="downloadItemListExcel()">📊 엑셀 다운로드</button>
        <button class="btn btn-ghost" onclick="openItemNameMergeModal()">🔤 품목명 통일</button>
        <button class="btn btn-primary" onclick="openItemModal()">+ 품목 등록</button>
      </div>
    </div>
    <div class="filter-bar"><input class="search-input form-control" id="item-search" placeholder="품목명 / 코드 검색" value="${itemSearch}"></div>
    <div class="table-wrapper"><table data-sort-id="items">
      <thead><tr>
        <th class="no-sort" style="width:36px;text-align:center"><input type="checkbox" id="sel-all-items" class="tx-checkbox" onchange="selAll('items',this)"></th>
        <th>코드</th><th>품목명/규격</th><th>단위</th><th style="text-align:right">매입단가</th><th>매입거래처</th><th style="text-align:right">매출단가</th><th>매출거래처</th><th>세금</th><th class="no-sort">관리</th>
      </tr></thead>
      <tbody id="items-tbody">${rows}</tbody>
    </table></div>`;

  el.querySelector('#item-search').addEventListener('input', debounce(e => {
    itemSearch = e.target.value;
    const tb = el.querySelector('#items-tbody');
    if (tb) tb.innerHTML = itemRowsHtml();
    _updateSelUI('items');
  }, 250));
  _updateSelUI('items');
}

function openItemModal(id = null) {
  const it = id ? items.find(i => i.id === id) : null;
  const vOpts = sel => vendors.map(v => `<option value="${v.id}" ${it&&it[sel]===v.id?'selected':''}>${v.companyName}</option>`).join('');
  const html = `
    <div class="form-grid">
      <div class="form-group"><label>품목명 *</label><input id="i-name" class="form-control" value="${it?it.name:''}"></div>
      <div class="form-group"><label>규격 / 별칭</label><input id="i-spec" class="form-control" value="${it?it.spec||'':''}"></div>
      <div class="form-group"><label>품목코드</label><input id="i-code" class="form-control" placeholder="A001" value="${it?it.code||'':''}"></div>
      <div class="form-group"><label>단위</label><input id="i-unit" class="form-control" placeholder="EA, BOX, KG..." value="${it?it.unit||'':''}"></div>
      <div class="form-section-title full" style="margin-top:4px">매입 정보</div>
      <div class="form-group"><label>매입단가</label><input id="i-purchase-price" class="form-control" type="text" inputmode="numeric" value="${it&&it.purchasePrice ? Number(it.purchasePrice).toLocaleString('ko-KR') : ''}" oninput="fmtField(this)"></div>
      <div class="form-group"><label>매입거래처</label><select id="i-purchase-vendor" class="form-control"><option value="">선택 안 함</option>${vOpts('purchaseVendorId')}</select></div>
      <div class="form-section-title full" style="margin-top:4px">매출 정보</div>
      <div class="form-group"><label>매출단가</label><input id="i-sales-price" class="form-control" type="text" inputmode="numeric" value="${it&&it.salesPrice ? Number(it.salesPrice).toLocaleString('ko-KR') : ''}" oninput="fmtField(this)"></div>
      <div class="form-group"><label>매출거래처</label><select id="i-sales-vendor" class="form-control"><option value="">선택 안 함</option>${vOpts('salesVendorId')}</select></div>
      <div class="form-group full"><label class="checkbox-label"><input type="checkbox" id="i-tax-exempt" ${it&&it.taxExempt?'checked':''}> 비과세 품목 (부가세 미적용)</label></div>
      <div class="form-group full"><label>비고</label><input id="i-notes" class="form-control" value="${it?it.notes||'':''}"></div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-primary" onclick="saveItem('${id||''}')">저장</button>
    </div>`;
  openModal(id ? '품목 수정' : '품목 등록', html);
}

function saveItem(id) {
  const name = document.getElementById('i-name').value.trim();
  if (!name) { alert('품목명을 입력하세요.'); return; }
  const data = {
    name, spec: document.getElementById('i-spec').value.trim(), code: document.getElementById('i-code').value.trim(),
    unit: document.getElementById('i-unit').value.trim(),
    purchasePrice: Number(document.getElementById('i-purchase-price').value.replace(/[^0-9]/g,''))||0,
    purchaseVendorId: document.getElementById('i-purchase-vendor').value,
    salesPrice: Number(document.getElementById('i-sales-price').value.replace(/[^0-9]/g,''))||0,
    salesVendorId: document.getElementById('i-sales-vendor').value,
    taxExempt: document.getElementById('i-tax-exempt').checked,
    notes: document.getElementById('i-notes').value.trim()
  };
  if (id) { const idx = items.findIndex(i => i.id === id); items[idx] = {...items[idx], ...data}; }
  else items.push({ id: uid(), ...data });
  saveItems(); closeModal(); render(currentPage);
}
function editItem(id)   { openItemModal(id); }
function deleteItem(id) {
  if (!confirm(`"${items.find(i=>i.id===id)?.name}" 품목을 삭제하시겠습니까?`)) return;
  items = items.filter(i => i.id !== id); saveItems(); render(currentPage);
}

// ── TRANSACTIONS PAGE ─────────────────────────────────────
let txFilter = { type: '', vendorId: '', dateFrom: '', dateTo: '', paid: '' };
let txSearch  = '';

function txFilteredList() {
  let filtered = [...transactions].sort((a,b) => b.date.localeCompare(a.date));
  if (txFilter.type)     filtered = filtered.filter(t => t.type === txFilter.type);
  if (txFilter.vendorId) filtered = filtered.filter(t => t.vendorId === txFilter.vendorId);
  if (txFilter.dateFrom) filtered = filtered.filter(t => t.date >= txFilter.dateFrom);
  if (txFilter.dateTo)   filtered = filtered.filter(t => t.date <= txFilter.dateTo);
  if (txFilter.paid === 'unpaid') filtered = filtered.filter(t => !t.isPaid);
  if (txFilter.paid === 'paid')   filtered = filtered.filter(t =>  t.isPaid);
  if (txSearch) filtered = filtered.filter(t => {
    const v = vendors.find(v => v.id === t.vendorId);
    return (v?v.companyName:'').includes(txSearch) || (t.payeeName||'').includes(txSearch) || t.items.some(i => i.itemName.includes(txSearch));
  });
  return filtered;
}

function txRowsHtml(filtered) {
  const todayMs = new Date().setHours(0,0,0,0);
  return filtered.map(t => {
    const v   = vendors.find(v => v.id === t.vendorId);
    const amt = t.items.reduce((s,i) => s+i.amount, 0);
    const tax = t.items.reduce((s,i) => s+i.tax, 0);

    let paidBadge;
    if (t.isPaid) {
      paidBadge = `<span class="badge" style="background:#f0fdf4;color:#16a34a">완료</span>`;
    } else {
      const daysDiff = Math.floor((todayMs - new Date(t.date).setHours(0,0,0,0)) / 86400000);
      const daysBadge = daysDiff > 0 ? `<span style="font-size:10px;color:var(--gray-500);margin-left:4px">${daysDiff}일 경과</span>` : '';
      if (t.type==='매출') {
        paidBadge = `<span class="badge" style="background:#fffbeb;color:#d97706">미수금</span>${daysBadge}`;
      } else {
        paidBadge = `<span class="badge" style="background:#fef2f2;color:#dc2626">미지급</span>${daysBadge}`;
      }
    }

    const bizCatColor = t.bizCategory === '유통업' ? '#7c3aed' : t.bizCategory === '기타' ? '#6b7280' : '#0369a1';
    const bizCatBadge = t.bizCategory
      ? `<span style="font-size:10px;background:${bizCatColor}20;color:${bizCatColor};border:1px solid ${bizCatColor}40;border-radius:4px;padding:1px 5px;margin-left:4px">${t.bizCategory}</span>` : '';
    const acCatBadge = t.accountCategory
      ? `<br><span style="font-size:11px;color:var(--gray-500)">${t.accountCategory}</span>` : '';
    const validItems = t.items.filter(i => i.itemName);
    const jeokyo = validItems.length === 0 ? '-'
      : validItems.length === 1 ? validItems[0].itemName
      : `${validItems[0].itemName} 외 ${validItems.length-1}건`;
    return `<tr>
      <td style="text-align:center;width:36px"><input type="checkbox" class="sel-cb tx-checkbox" data-page="txRows" value="${t.id}" ${_sel.txRows.has(t.id)?'checked':''} onclick="selCbClick(event,'txRows','${t.id}')"></td>
      <td>${t.date}</td>
      <td>${t.type==='매출'?'<span class="badge badge-sales">매출</span>':'<span class="badge badge-purchase">매입</span>'}${bizCatBadge}${acCatBadge}</td>
      <td>${v ? v.companyName : (t.payeeName ? `<span style="color:var(--gray-600)">${t.payeeName}</span>` : '-')}</td>
      <td style="color:var(--gray-700);max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${jeokyo}</td>
      <td>${t.paymentMethod||'-'}</td>
      <td style="text-align:right">${fmt(amt)}원</td>
      <td style="text-align:right">${fmt(tax)}원</td>
      <td style="text-align:right"><strong>${fmt(amt+tax)}원</strong></td>
      <td>${paidBadge}</td>
      <td><div class="td-actions">
        ${!t.isPaid ? `<button class="btn btn-ghost btn-sm" onclick="quickPaid('${t.id}')">✓ 완료</button>` : ''}
        <button class="btn btn-ghost btn-sm" onclick="printTxStatement('${t.id}')">🖨</button>
        <button class="btn btn-ghost btn-sm" onclick="viewTransaction('${t.id}')">상세</button>
        <button class="btn btn-ghost btn-sm" onclick="copyTransaction('${t.id}')">복사</button>
        <button class="btn btn-ghost btn-sm" title="매월 자동 등록" onclick="addRecurringFromTx('${t.id}')">🔁</button>
        <button class="btn btn-ghost btn-sm" onclick="editTransaction('${t.id}')">수정</button>
        <button class="btn btn-danger btn-sm" onclick="deleteTransaction('${t.id}')">삭제</button>
      </div></td>
    </tr>`;
  }).join('') || `<tr><td colspan="11"><div class="empty-state"><div class="empty-icon">📝</div><p>거래 내역이 없습니다</p></div></td></tr>`;
}

function renderTransactions(el) {
  const filtered = txFilteredList();
  const rows = txRowsHtml(filtered);
  const vOpts = vendors.map(v => `<option value="${v.id}" ${txFilter.vendorId===v.id?'selected':''}>${v.companyName}</option>`).join('');

  el.innerHTML = `
    <div class="page-header">
      <div><div class="page-title">거래 내역</div><div class="page-subtitle">전체 ${transactions.length}건 (표시 <span id="tx-count">${filtered.length}</span>건)</div></div>
      <div style="display:flex;gap:8px">
        <label class="btn btn-ghost" style="cursor:pointer">
          📂 엑셀 업로드
          <input type="file" accept=".xlsx,.xls" style="display:none" onchange="uploadTransactionsExcel(this)">
        </label>
        <button class="btn btn-ghost" onclick="downloadTransactionsExcel()">📊 엑셀 다운로드</button>
        <button class="btn btn-ghost" onclick="downloadStatementFormExcel()" title="체크박스로 거래 선택 시 그 내용이 채워지고, 선택 없으면 빈 양식">📄 명세서 양식</button>
        <label class="btn btn-ghost" style="cursor:pointer">
          📷 사진 입력
          <input type="file" accept="image/*" style="display:none" onchange="handlePhotoTx(this)">
        </label>
        <button class="btn btn-ghost" onclick="openRecurringModal()">🔁 반복 거래</button>
        <button class="btn btn-ghost" onclick="openTaxPaymentModal()">💸 세금납부</button>
        <button class="btn btn-primary" onclick="openTransactionModal()">+ 거래 입력</button>
      </div>
    </div>
    <div class="filter-bar">
      <button id="sel-del-txRows" class="btn btn-danger btn-sm" style="display:none" onclick="deleteSelected('txRows')">선택 삭제</button>
      <button id="sel-bulk-txRows" class="btn btn-primary btn-sm" style="display:none" onclick="bulkEditTxModal()">✏ 일괄 변경</button>
      <button id="sel-copy-txRows" class="btn btn-ghost btn-sm" style="display:none" onclick="copySelectedTx()">📋 복사</button>
      <button id="sel-move-txRows" class="btn btn-ghost btn-sm" style="display:none" onclick="moveTxBizModal()">🔁 사업체 이동</button>
      <input class="form-control search-input" id="tx-search" placeholder="거래처명 / 품목명 검색" value="${txSearch}">
      <select class="form-control" id="tx-type"><option value="">전체 구분</option><option value="매출" ${txFilter.type==='매출'?'selected':''}>매출</option><option value="매입" ${txFilter.type==='매입'?'selected':''}>매입</option></select>
      <select class="form-control" id="tx-vendor"><option value="">전체 거래처</option>${vOpts}</select>
      <select class="form-control" id="tx-paid">
        <option value="">전체 결제상태</option>
        <option value="unpaid" ${txFilter.paid==='unpaid'?'selected':''}>미결제만</option>
        <option value="paid"   ${txFilter.paid==='paid'  ?'selected':''}>결제완료만</option>
      </select>
      <input class="form-control" id="tx-from" type="date" value="${txFilter.dateFrom}">
      <input class="form-control" id="tx-to"   type="date" value="${txFilter.dateTo}">
    </div>
    <div class="table-wrapper"><table data-sort-id="txRows">
      <thead><tr>
        <th class="no-sort" style="width:36px;text-align:center"><input type="checkbox" id="sel-all-txRows" class="tx-checkbox" onchange="selAll('txRows',this)"></th>
        <th>날짜</th><th>구분</th><th>거래처</th><th>적요</th><th>결제방법</th><th style="text-align:right">공급가액</th><th style="text-align:right">세액</th><th style="text-align:right">합계</th><th>결제상태</th><th class="no-sort">관리</th>
      </tr></thead>
      <tbody id="tx-tbody">${rows}</tbody>
    </table></div>`;

  el.querySelector('#tx-search').addEventListener('input', debounce(e => {
    txSearch = e.target.value;
    const list = txFilteredList();
    const tb = el.querySelector('#tx-tbody');
    if (tb) tb.innerHTML = txRowsHtml(list);
    const cnt = el.querySelector('#tx-count');
    if (cnt) cnt.textContent = list.length;
    _updateSelUI('txRows');
  }, 250));
  el.querySelector('#tx-type').addEventListener('change',   e => { txFilter.type = e.target.value;        renderTransactions(el); });
  el.querySelector('#tx-vendor').addEventListener('change', e => { txFilter.vendorId = e.target.value;    renderTransactions(el); });
  el.querySelector('#tx-paid').addEventListener('change',   e => { txFilter.paid = e.target.value;        renderTransactions(el); });
  el.querySelector('#tx-from').addEventListener('change',   e => { txFilter.dateFrom = e.target.value;    renderTransactions(el); });
  el.querySelector('#tx-to').addEventListener('change',     e => { txFilter.dateTo = e.target.value;      renderTransactions(el); });
  _updateSelUI('txRows');
}

function viewTransaction(id) {
  const t = transactions.find(t => t.id === id);
  const v = vendors.find(v => v.id === t.vendorId);
  const amt = t.items.reduce((s,i) => s+i.amount, 0);
  const tax = t.items.reduce((s,i) => s+i.tax, 0);
  const tRows = t.items.map(i => `<tr>
    <td>${i.itemName}</td><td>${i.unit||'-'}</td>
    <td style="text-align:right">${fmt(i.quantity)}</td>
    <td style="text-align:right">${fmt(i.unitPrice)}원</td>
    <td style="text-align:right">${fmt(i.amount)}원</td>
    <td style="text-align:right">${fmt(i.tax)}원</td>
    <td style="text-align:right"><strong>${fmt(i.amount+i.tax)}원</strong></td>
    <td>${i.notes||'-'}</td>
  </tr>`).join('');

  const paidStatus = t.isPaid
    ? `<span class="badge" style="background:#f0fdf4;color:#16a34a;font-size:13px;padding:4px 12px">결제완료 ${t.paidAt ? '('+t.paidAt+')' : ''} ${t.paidMethod ? '· '+t.paidMethod : ''}</span>`
    : `<span class="badge" style="${t.type==='매출'?'background:#fffbeb;color:#d97706':'background:#fef2f2;color:#dc2626'};font-size:13px;padding:4px 12px">${t.type==='매출'?'미수금 (미결제)':'미지급금 (미결제)'}</span>`;

  const html = `
    <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:16px">
      <div class="card" style="padding:14px"><div class="card-title">날짜</div><div style="font-weight:600">${t.date}</div></div>
      <div class="card" style="padding:14px"><div class="card-title">구분 / 거래처</div><div style="font-weight:600">${t.type} · ${v?v.companyName:'-'}</div></div>
      <div class="card" style="padding:14px"><div class="card-title">결제방법</div><div style="font-weight:600">${t.paymentMethod||'-'}</div></div>
    </div>
    <div style="margin-bottom:16px;display:flex;align-items:center;gap:10px">
      ${paidStatus}
      ${!t.isPaid ? `<button class="btn btn-primary btn-sm" onclick="closeModal();markPaidFromList('${t.id}')">결제 처리</button>` : ''}
    </div>
    <div class="items-table-wrap">
      <table>
        <thead><tr><th>품목명</th><th>단위</th><th>수량</th><th>단가</th><th>공급가액</th><th>세액</th><th>합계</th><th>비고</th></tr></thead>
        <tbody>${tRows}</tbody>
        <tfoot><tr style="background:var(--gray-50);font-weight:700">
          <td colspan="4" style="text-align:right">합계</td>
          <td style="text-align:right">${fmt(amt)}원</td>
          <td style="text-align:right">${fmt(tax)}원</td>
          <td style="text-align:right">${fmt(amt+tax)}원</td>
          <td></td>
        </tr></tfoot>
      </table>
    </div>
    <div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`;
  openModal(`거래 상세 — ${t.type} (${t.date})`, html, true);
}

function deleteTransaction(id) {
  const t = transactions.find(t => t.id === id);
  const v = vendors.find(v => v.id === t.vendorId);
  if (!confirm(`${t.date} ${t.type} (${v?v.companyName:''}) 거래를 삭제하시겠습니까?`)) return;
  transactions = transactions.filter(t => t.id !== id);
  saveTransactions(); render(currentPage);
}

// ── 사진으로 거래 입력 (Claude Vision, 이미지는 미보관) ────
function _photoToB64(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve(cv.toDataURL('image/jpeg', quality).split(',')[1]);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('이미지를 읽을 수 없습니다')); };
    img.src = url;
  });
}

async function handlePhotoTx(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  if (!APPS_SCRIPT_URL || !SHEETS_SECRET) { alert('⚙ 구글 시트 연동(GAS)이 설정돼야 사용할 수 있습니다.'); return; }

  openModal('📷 사진 분석 중', `<div class="empty-state" style="padding:30px"><div class="empty-icon">🔍</div><p>명세서를 읽는 중입니다... 몇 초 걸립니다</p></div>`);

  let b64;
  try { b64 = await _photoToB64(file, 1568, 0.85); }
  catch (e) { closeModal(); alert(e.message); return; }

  const myName = (companyInfo.name || '').trim();
  const ask = `이 사진(거래명세서/영수증/계산서)에서 거래 정보를 추출해 아래 JSON 형식으로만 답해라. 설명·마크다운 금지.
{"date":"YYYY-MM-DD","type":"매출|매입","vendorName":"상대 거래처명","items":[{"itemName":"","spec":"","unit":"","quantity":0,"unitPrice":0,"tax":null}],"memo":""}
- 내 회사는 "${myName || '(미설정)'}"다. 내 회사가 공급자면 "매출", 공급받는자면 "매입". 판단 어려우면 "매입".
- vendorName은 내 회사가 아닌 상대방 상호.
- 수량·단가 구분이 없으면 quantity 1, unitPrice에 금액.
- 세액이 표기돼 있으면 tax에 숫자, 없으면 null.
- 날짜를 못 읽으면 date는 "".`;

  let json;
  try {
    const res = await fetch(APPS_SCRIPT_URL, { method: 'POST', body: JSON.stringify({
      secretKey: SHEETS_SECRET, action: 'askClaude', employee: '사진입력', maxTokens: 2000,
      system: '너는 장부 앱의 문서 인식 도우미다. 반드시 유효한 JSON만 출력한다.',
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
        { type: 'text', text: ask }
      ]}]
    })});
    json = await res.json();
  } catch (e) { closeModal(); alert('GAS 연결 오류: ' + e.message); return; }
  b64 = null;   // 이미지는 여기서 폐기 — 어디에도 저장되지 않음

  if (!json || !json.success) { closeModal(); alert('분석 실패: ' + (json?.message || '응답 없음')); return; }

  let parsed;
  try { parsed = JSON.parse(String(json.text).replace(/```json|```/g, '').trim()); }
  catch { closeModal(); alert('사진에서 거래 정보를 읽지 못했습니다. 더 선명하게 다시 찍어보세요.'); return; }

  const date     = /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : today();
  const type     = parsed.type === '매출' ? '매출' : '매입';
  const rawItems = (parsed.items || []).filter(i => i && (i.itemName || i.unitPrice));
  if (!rawItems.length) { closeModal(); alert('품목을 읽지 못했습니다. 더 선명하게 다시 찍어보세요.'); return; }

  // 품목명 → 기존 이름과 유사하면 그 이름으로 통일 (오타·표기 차이 흡수)
  const known = [...items.map(i => i.name), ...pastItemNames().map(p => p.name)];
  const lineItems = rawItems.map(ri => {
    const best   = known.map(n => ({ n, s: simRatio(ri.itemName, n) })).sort((a, b) => b.s - a.s)[0];
    const name   = best && best.s >= 0.85 ? best.n : (ri.itemName || '').trim();
    const master = items.find(i => normItem(i.name) === normItem(name));
    const qty    = Number(ri.quantity) || 1;
    const price  = Number(ri.unitPrice) || 0;
    const taxExempt = master ? !!master.taxExempt : false;
    const amount = qty * price;
    const tax    = (ri.tax != null && ri.tax !== '') ? (Number(ri.tax) || 0) : (taxExempt ? 0 : Math.round(amount * 0.1));
    return { _id: uid(), itemId: master ? master.id : '', itemName: name,
      spec: (ri.spec || '').trim() || (master && master.spec) || '', unit: ri.unit || (master && master.unit) || '', quantity: qty, unitPrice: price,
      amount, tax, taxExempt, notes: '' };
  });

  // 거래처 유사도 매칭
  const vBest = vendors.map(v => ({ v, s: simRatio(parsed.vendorName, v.companyName) })).sort((a, b) => b.s - a.s)[0];
  const vendorId  = vBest && vBest.s >= 0.6 ? vBest.v.id : '';
  const payeeName = vendorId ? '' : (parsed.vendorName || '').trim();

  // 중복이면 등록하지 않음 — 같은 날짜·구분·합계·상대
  const total = lineItems.reduce((s, i) => s + i.amount + i.tax, 0);
  const dup = transactions.find(t => t.date === date && t.type === type &&
    t.items.reduce((s, i) => s + i.amount + i.tax, 0) === total &&
    (vendorId ? t.vendorId === vendorId : (!payeeName || simRatio(t.payeeName || '', payeeName) >= 0.6)));
  if (dup) {
    closeModal();
    alert(`⛔ 이미 같은 거래가 있습니다.\n${date} · ${fmt(total)}원 — 등록하지 않았습니다.`);
    return;
  }

  closeModal();
  openTransactionModal({ date, type, accountCategory: type === '매입' ? '매입(상품)' : '매출',
    vendorId, payeeName, paymentMethod: '계좌이체', isPaid: false, items: lineItems });
}

// ── TRANSACTION INPUT MODAL ───────────────────────────────
let txLineItems = [];

function editTransaction(id) {
  const t = transactions.find(t => t.id === id);
  if (!t) return;
  openTransactionModal(t, id);
}

function openTransactionModal(prefill = null, editId = null) {
  txLineItems = prefill ? prefill.items.map(i => ({...i})) : [newLineItem()];

  const initType   = prefill?.type || '매출';
  const initAcCat  = prefill?.accountCategory || (initType==='매입' ? '매입(상품)' : '매출');
  const salesOpts  = `<option value="매출" ${initAcCat==='매출'?'selected':''}>매출</option>`;
  const purchOpts  = ['매입(상품)','매입(경비)','매입(원재료)','매입(기타)','세금납부(부가세)','세금납부(소득세)','세금납부(기타)']
    .map(o=>`<option value="${o}" ${initAcCat===o?'selected':''}>${o}</option>`).join('');
  const acOpts     = initType==='매출' ? salesOpts : purchOpts;
  const initVendor = prefill?.vendorId || '';
  const vOpts      = _buildVendorOpts(initType, initVendor);
  const payeeShow  = !initVendor ? '' : 'none';

  const html = `
    <div class="form-grid">
      <div class="form-group"><label>날짜 *</label><input id="tx-date" class="form-control" type="date" value="${prefill?prefill.date:today()}"></div>
      <div class="form-group"><label>구분 *</label>
        <div class="radio-group" id="tx-type-group">
          <label class="radio-label"><input type="radio" name="tx-type" value="매출" ${initType==='매출'?'checked':''} onchange="onTxTypeChange('매출')"> 매출</label>
          <label class="radio-label"><input type="radio" name="tx-type" value="매입" ${initType==='매입'?'checked':''} onchange="onTxTypeChange('매입')"> 매입</label>
        </div>
      </div>
      <div class="form-group"><label>계정과목</label>
        <select id="tx-account-cat" class="form-control">${acOpts}</select>
      </div>
      <div class="form-group"><label>거래처</label>
        <select id="tx-vendor-sel" class="form-control" onchange="onTxVendorChange(this)">
          <option value="">거래처 선택 (없으면 아래 직접입력)</option>${vOpts}
        </select>
      </div>
      <div class="form-group" id="tx-payee-group" style="display:${payeeShow}"><label>거래처명 직접입력 <span style="font-size:11px;color:var(--gray-400)">(거래처 미등록 시)</span></label>
        <input id="tx-payee-name" class="form-control" placeholder="예: 홍길동, 국세청, ○○마트 등" value="${prefill?.payeeName||''}">
      </div>
      <div class="form-group"><label>결제방법</label>
        <select id="tx-payment" class="form-control">
          ${['현금','계좌이체','카드','어음','기타'].map(m=>`<option value="${m}" ${prefill?.paymentMethod===m?'selected':''}>${m}</option>`).join('')}
        </select>
      </div>
      <div class="form-group"><label>사업 구분 <span style="font-size:11px;color:var(--gray-400)">(기장용)</span></label>
        <select id="tx-biz-category" class="form-control">
          ${['제조업','유통업','기타'].map(o=>`<option value="${o}" ${(prefill?.bizCategory||'제조업')===o?'selected':''}>${o}</option>`).join('')}
        </select>
      </div>
      <div class="form-group full">
        <label class="checkbox-label">
          <input type="checkbox" id="tx-is-paid" ${prefill ? (prefill.isPaid?'checked':'') : ''} onchange="togglePaidSection(this)">
          결제 완료 (체크 해제 시 미수금 / 미지급금으로 등록)
        </label>
      </div>
    </div>
    <input type="hidden" id="tx-edit-id" value="${editId||''}">

    <div class="form-section-title">품목 내역</div>
    <div class="items-table-wrap" id="tx-items-table">
      <table>
        <thead><tr>
          <th style="width:210px">품목명</th><th style="width:110px">규격</th><th style="width:55px">단위</th>
          <th style="width:90px">수량</th><th style="width:110px">단가</th>
          <th style="width:110px">공급가액</th><th style="width:90px">세액(10%)</th>
          <th style="width:100px">비고</th><th style="width:36px"></th>
        </tr></thead>
        <tbody id="tx-items-body"></tbody>
        <tfoot id="tx-items-foot"></tfoot>
      </table>
    </div>
    <button class="btn btn-ghost btn-sm" style="margin-bottom:16px" onclick="addLineItem()">+ 품목 추가</button>

    ${!editId ? `<label class="checkbox-label" style="margin-bottom:8px">
      <input type="checkbox" id="tx-auto-purchase">
      자동 매입 등록 (매출 저장 시 해당 품목 매입거래 자동 생성)
    </label>` : ''}

    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">닫기</button>
      ${!editId ? `<button class="btn btn-ghost" onclick="saveTx(true)">계속 입력</button>` : ''}
      <button class="btn btn-primary" onclick="saveTx(false)">저장</button>
    </div>`;

  openModal(editId ? '거래 수정' : '거래 입력', html, true);
  renderLineItems();
}

function togglePaidSection(cb) {
  // 현재는 체크박스만으로 충분 (isPaid 저장에 반영됨)
}

// ── 품목명 통일 도구 ──────────────────────────────────────
// 거래내역에 쓰인 이름들을 유사도로 묶어, 오타로 갈라진 그룹을 찾는다
function findItemNameClusters(threshold = 0.6) {
  const stat = {};
  transactions.forEach(t => t.items.forEach(i => {
    const n = (i.itemName || '').trim();
    if (!n) return;
    const k = normItem(n);
    if (!stat[k]) stat[k] = { name: n, count: 0, last: '' };
    stat[k].count++;
    if (t.date > stat[k].last) { stat[k].last = t.date; stat[k].name = n; }
  }));
  const names = Object.values(stat).sort((a, b) => b.count - a.count);

  const used = new Set(), clusters = [];
  names.forEach(a => {
    if (used.has(normItem(a.name))) return;
    const group = [a];
    used.add(normItem(a.name));
    names.forEach(b => {
      if (used.has(normItem(b.name))) return;
      const s = simRatio(a.name, b.name);
      if (s >= threshold && s < 1) { group.push(b); used.add(normItem(b.name)); }
    });
    if (group.length > 1) clusters.push(group);
  });
  return clusters;
}

function openItemNameMergeModal() {
  const clusters = findItemNameClusters();
  if (!clusters.length) {
    openModal('품목명 통일', `<div class="empty-state" style="padding:30px">
      <div class="empty-icon">✅</div><p>비슷한 이름으로 갈라진 품목이 없습니다</p></div>
      <div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`);
    return;
  }
  const body = clusters.map((g, gi) => {
    const opts = g.map((m, mi) =>
      `<label style="display:flex;align-items:center;gap:8px;padding:5px 0;cursor:pointer">
        <input type="radio" name="mg-${gi}" value="${m.name.replace(/"/g,'&quot;')}" ${mi===0?'checked':''}>
        <span><strong>${m.name}</strong>
          <span style="font-size:11px;color:var(--gray-500)">— ${m.count}건 · 최근 ${m.last}</span></span>
      </label>`).join('');
    return `<div class="card" style="margin-bottom:10px">
      <div class="card-title" style="margin:0 0 6px">그룹 ${gi+1} — 어느 이름으로 통일할까요?</div>
      ${opts}
      <button class="btn btn-primary btn-sm" style="margin-top:8px" onclick="applyItemNameMerge(${gi})">이 이름으로 통일</button>
    </div>`;
  }).join('');

  openModal('품목명 통일', `
    <p style="font-size:12px;color:var(--gray-500);margin-bottom:12px">
      오타나 띄어쓰기 차이로 갈라진 품목명입니다. 하나로 합치면 집계·수익분석이 정확해집니다.
    </p>
    ${body}
    <div class="modal-footer"><button class="btn btn-ghost" onclick="closeModal()">닫기</button></div>`, true);
  window._nameClusters = clusters;
}

function applyItemNameMerge(gi) {
  const group  = (window._nameClusters || [])[gi];
  const picked = document.querySelector(`input[name="mg-${gi}"]:checked`)?.value;
  if (!group || !picked) return;
  const targets = group.map(m => normItem(m.name)).filter(n => n !== normItem(picked));
  let changed = 0;
  transactions.forEach(t => t.items.forEach(i => {
    if (targets.includes(normItem(i.itemName))) { i.itemName = picked; changed++; }
  }));
  if (!changed) { alert('변경할 항목이 없습니다.'); return; }
  saveTransactions();
  alert(`${changed}건의 품목명을 "${picked}"(으)로 통일했습니다.`);
  openItemNameMergeModal();
}

// ── 품목명 유사도 매칭 ────────────────────────────────────
function normItem(s) {
  return String(s || '').replace(/\s+/g, '').replace(/[()\[\]{}·・.,\-_/\\'"]/g, '').toLowerCase();
}

function _bigrams(s) {
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

// Dice 계수 (0~1) — "동광산업" vs "동광 산업" = 1.0, "동광산업" vs "동광상사" ≈ 0.5
function simRatio(a, b) {
  const x = normItem(a), y = normItem(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const A = _bigrams(x), pool = _bigrams(y);
  let hit = 0;
  A.forEach(g => { const k = pool.indexOf(g); if (k > -1) { hit++; pool.splice(k, 1); } });
  return (2 * hit) / (A.length + _bigrams(y).length);
}

// 같은 품목으로 볼 것인가 — 정규화 일치 또는 유사도 0.85 이상
function sameItemName(a, b) {
  return normItem(a) === normItem(b) || simRatio(a, b) >= 0.85;
}

// 거래내역에 실제로 쓰인 품목명 목록 (정규화 기준 중복 제거, 최신 것 유지)
function pastItemNames() {
  const map = {};
  transactions.forEach(t => t.items.forEach(i => {
    const n = (i.itemName || '').trim();
    if (!n) return;
    const k = normItem(n);
    if (!map[k] || t.date > map[k].date)
      map[k] = { name: n, date: t.date, unit: i.unit || '', price: i.unitPrice || 0, type: t.type };
  }));
  return Object.values(map);
}

// 최근 실거래 단가 — 같은 거래처 우선, 없으면 가장 최근 건
function recentUnitPrice(itemName, type, vendorId) {
  if (!normItem(itemName)) return null;
  const hits = [];
  transactions.forEach(t => {
    if (t.type !== type) return;
    t.items.forEach(i => {
      if (sameItemName(i.itemName, itemName) && i.unitPrice > 0)
        hits.push({ date: t.date, price: i.unitPrice, vendorId: t.vendorId || '', unit: i.unit || '' });
    });
  });
  if (!hits.length) return null;
  hits.sort((a, b) => b.date.localeCompare(a.date));
  return (vendorId && hits.find(h => h.vendorId === vendorId)) || hits[0];
}

function lineSpec(i) { return (i && i.spec) || ((items.find(m => m.id === (i && i.itemId)) || {}).spec) || ''; }

function newLineItem() {
  return { _id: uid(), itemId: '', itemName: '', spec: '', unit: '', quantity: 1, unitPrice: 0, amount: 0, tax: 0, taxExempt: false, notes: '' };
}
function addLineItem()     { txLineItems.push(newLineItem()); renderLineItems(); }
function removeLineItem(i) { txLineItems.splice(i,1); if(!txLineItems.length) txLineItems.push(newLineItem()); renderLineItems(); }

function renderLineItems() {
  const tbody = document.getElementById('tx-items-body');
  if (!tbody) return;
  tbody.innerHTML = txLineItems.map((line, idx) => `
    <tr data-idx="${idx}">
      <td><div class="search-dropdown-wrap">
        <input class="item-name-input" data-idx="${idx}" placeholder="품목 검색..." value="${line.itemName}"
          oninput="onItemSearch(this,${idx})" autocomplete="off">
        <div class="search-dropdown hidden" id="item-dd-${idx}"></div>
      </div></td>
      <td><input data-idx="${idx}" data-field="spec"      class="line-field" value="${docEsc(line.spec || '')}" placeholder="규격" style="min-width:90px" oninput="onLineChange(this)"></td>
      <td><input data-idx="${idx}" data-field="unit"      class="line-field" value="${line.unit}"      oninput="onLineChange(this)"></td>
      <td><div style="display:flex;gap:2px;align-items:center"><input data-idx="${idx}" data-field="quantity"  class="line-field" type="text" inputmode="numeric" value="${line.quantity ? Number(line.quantity).toLocaleString('ko-KR') : ''}"  style="min-width:70px;${line.quantity < 0 ? 'color:#dc2626' : ''}" oninput="onLineNumChange(this)"><button type="button" class="btn btn-ghost btn-sm" style="padding:2px 6px" title="+/- 전환 (반품·차감)" onclick="toggleLineSign(${idx},'quantity')">±</button></div></td>
      <td><div style="display:flex;gap:2px;align-items:center"><input data-idx="${idx}" data-field="unitPrice" class="line-field" type="text" inputmode="numeric" value="${line.unitPrice ? Number(line.unitPrice).toLocaleString('ko-KR') : ''}" style="min-width:90px;${line.unitPrice < 0 ? 'color:#dc2626' : ''}" oninput="onLineNumChange(this)"><button type="button" class="btn btn-ghost btn-sm" style="padding:2px 6px" title="+/- 전환 (할인·차감)" onclick="toggleLineSign(${idx},'unitPrice')">±</button></div></td>
      <td class="readonly-cell">${fmt(line.amount)}</td>
      <td class="readonly-cell">${fmt(line.tax)}</td>
      <td><input data-idx="${idx}" data-field="notes" class="line-field" value="${line.notes}" oninput="onLineChange(this)"></td>
      <td style="text-align:center"><button onclick="removeLineItem(${idx})" style="background:none;border:none;cursor:pointer;font-size:16px;color:var(--danger)">✕</button></td>
    </tr>`).join('');
  updateLineItemTotals();
}

function updateLineItemTotals() {
  const tfoot = document.getElementById('tx-items-foot');
  if (!tfoot) return;
  const totalAmt = txLineItems.reduce((s, l) => s + (l.amount||0), 0);
  const totalTax = txLineItems.reduce((s, l) => s + (l.tax||0), 0);
  tfoot.innerHTML = `<tr style="background:var(--gray-50);font-weight:700;border-top:2px solid var(--gray-200)">
    <td colspan="5" style="text-align:right;padding:8px 12px;font-size:13px;color:var(--gray-500)">합 계</td>
    <td class="readonly-cell" id="total-amt-cell">${fmt(totalAmt)}</td>
    <td class="readonly-cell" id="total-tax-cell">${fmt(totalTax)}</td>
    <td class="readonly-cell" colspan="2" style="color:var(--primary)">${fmt(totalAmt + totalTax)}원</td>
  </tr>`;
}

function onItemSearch(input, idx) {
  const q  = input.value.toLowerCase();
  txLineItems[idx].itemName = input.value;
  const dd = document.getElementById(`item-dd-${idx}`);
  if (!q) { dd.classList.add('hidden'); return; }
  const txType = document.querySelector('input[name="tx-type"]:checked')?.value || '매출';
  const vId    = document.getElementById('tx-vendor-sel')?.value || '';
  const raw    = input.value;

  // 1) 품목 마스터 — 부분일치 + 유사도
  const matched = items
    .map(i => ({ i, s: Math.max(
      (i.name.toLowerCase().includes(q) || (i.code||'').toLowerCase().includes(q) || (i.spec||'').toLowerCase().includes(q)) ? 1 : 0,
      simRatio(raw, i.name)) }))
    .filter(x => x.s >= 0.45).sort((a, b) => b.s - a.s).slice(0, 8).map(x => x.i);

  // 2) 마스터에 없지만 과거 거래에서 쓴 이름 (오타 통일 유도)
  const inMaster = new Set(items.map(i => normItem(i.name)));
  const past = pastItemNames()
    .filter(p => !inMaster.has(normItem(p.name)))
    .map(p => ({ p, s: Math.max(p.name.toLowerCase().includes(q) ? 1 : 0, simRatio(raw, p.name)) }))
    .filter(x => x.s >= 0.45).sort((a, b) => b.s - a.s).slice(0, 5).map(x => x.p);

  // 3) 오타 경고 — 입력값과 비슷하지만 완전히 같지는 않은 기존 이름
  const exact = [...items.map(i => i.name), ...pastItemNames().map(p => p.name)]
    .some(n => normItem(n) === normItem(raw));
  const near = !exact ? [...items.map(i => i.name), ...pastItemNames().map(p => p.name)]
    .map(n => ({ n, s: simRatio(raw, n) })).filter(x => x.s >= 0.6).sort((a,b) => b.s - a.s)[0] : null;

  if (!matched.length && !past.length && !near) { dd.classList.add('hidden'); return; }

  const priceTag = name => {
    const r = recentUnitPrice(name, txType, vId);
    return r ? `<small style="color:var(--primary)">최근 ${fmt(r.price)}원</small>` : '';
  };

  dd.innerHTML =
    (near ? `<div class="dropdown-item" style="background:#fffbeb" onmousedown="applyItemNameFix(${idx},decodeURIComponent('${_payeeKeyAttr(near.n)}'))">
        <span>⚠️ 혹시 <strong>${near.n}</strong>?</span><span class="item-code">클릭해서 통일</span>
      </div>` : '') +
    matched.map(i => `<div class="dropdown-item" onmousedown="selectItem(${idx},'${i.id}')">
      <span>${i.name}${i.spec?` <small style="color:var(--gray-500)">(${i.spec})</small>`:''} ${priceTag(i.name)}</span>
      <span class="item-code">${i.code||''} · ${i.unit||''}</span>
    </div>`).join('') +
    past.map(p => `<div class="dropdown-item" onmousedown="applyItemNameFix(${idx},decodeURIComponent('${_payeeKeyAttr(p.name)}'))">
      <span>${p.name} ${priceTag(p.name)}</span>
      <span class="item-code">과거 거래 · ${p.unit||''}</span>
    </div>`).join('');
  // modal-body 의 overflow:auto 를 피하기 위해 fixed 좌표로 배치
  const rect = input.getBoundingClientRect();
  dd.style.position  = 'fixed';
  dd.style.top       = (rect.bottom + 2) + 'px';
  dd.style.left      = rect.left + 'px';
  dd.style.width     = Math.max(rect.width, 280) + 'px';
  dd.style.zIndex    = '9999';
  dd.classList.remove('hidden');
}

function selectItem(idx, itemId) {
  const item = items.find(i => i.id === itemId);
  if (!item) return;
  const txType   = document.querySelector('input[name="tx-type"]:checked')?.value || '매출';
  const vendorId = document.getElementById('tx-vendor-sel')?.value || '';
  // 마스터 고정단가보다 실제 최근 거래단가를 우선 (단가가 계속 바뀌는 품목 대응)
  const recent    = recentUnitPrice(item.name, txType, vendorId);
  const unitPrice = recent ? recent.price : (txType === '매출' ? item.salesPrice : item.purchasePrice);
  const qty       = txLineItems[idx].quantity || 1;
  txLineItems[idx] = { ...txLineItems[idx], itemId: item.id, itemName: item.name, spec: txLineItems[idx].spec || item.spec || '', unit: item.unit||'',
    unitPrice: unitPrice||0, taxExempt: item.taxExempt,
    amount: qty*(unitPrice||0), tax: item.taxExempt ? 0 : Math.round(qty*(unitPrice||0)*0.1) };
  renderLineItems();
  document.getElementById(`item-dd-${idx}`)?.classList.add('hidden');
}

// 과거에 쓴 이름 그대로 채택 (오타 통일) + 최근 단가 반영
function applyItemNameFix(idx, name) {
  const txType   = document.querySelector('input[name="tx-type"]:checked')?.value || '매출';
  const vendorId = document.getElementById('tx-vendor-sel')?.value || '';
  const master   = items.find(i => normItem(i.name) === normItem(name));
  const recent   = recentUnitPrice(name, txType, vendorId);
  const line     = txLineItems[idx];
  const qty      = line.quantity || 1;
  const unitPrice = recent ? recent.price
                  : master ? (txType === '매출' ? master.salesPrice : master.purchasePrice) || 0
                  : line.unitPrice || 0;
  const taxExempt = master ? master.taxExempt : line.taxExempt;
  txLineItems[idx] = { ...line, itemId: master ? master.id : '', itemName: name, spec: line.spec || (master && master.spec) || '',
    unit: (recent && recent.unit) || (master && master.unit) || line.unit || '',
    unitPrice, taxExempt,
    amount: qty * unitPrice, tax: taxExempt ? 0 : Math.round(qty * unitPrice * 0.1) };
  renderLineItems();
  document.getElementById(`item-dd-${idx}`)?.classList.add('hidden');
}

function onLineNumChange(input) {
  fmtSignedField(input);
  onLineChange(input);
}

function onLineChange(input) {
  const idx   = Number(input.dataset.idx);
  const field = input.dataset.field;
  txLineItems[idx][field] = (field==='unit'||field==='notes'||field==='spec') ? input.value : parseSignedNum(input.value);
  const line  = txLineItems[idx];
  line.amount = line.quantity * line.unitPrice;
  line.tax    = line.taxExempt ? 0 : Math.round(line.amount * 0.1);
  const cells = input.closest('tr').querySelectorAll('.readonly-cell');
  cells[0].textContent = fmt(line.amount);
  cells[1].textContent = fmt(line.tax);
  updateLineItemTotals();
}

function onTxVendorChange(sel) {
  const grp = document.getElementById('tx-payee-group');
  if (grp) grp.style.display = sel.value ? 'none' : '';
  const v  = vendors.find(v => v.id === sel.value);
  const tg = document.getElementById('tx-type-group');
  if (!v || !tg) return;
  if (v.accountType==='매출') { tg.querySelector('input[value="매출"]').checked = true; onTxTypeChange('매출'); }
  else if (v.accountType==='매입') { tg.querySelector('input[value="매입"]').checked = true; onTxTypeChange('매입'); }
}

function onTxTypeChange(type) {
  const sel = document.getElementById('tx-account-cat');
  if (!sel) return;
  const cur = sel.value;
  if (type === '매출') {
    sel.innerHTML = `<option value="매출">매출</option>`;
  } else {
    const opts = ['매입(상품)','매입(경비)','매입(원재료)','매입(기타)','세금납부(부가세)','세금납부(소득세)','세금납부(기타)'];
    sel.innerHTML = opts.map(o => `<option value="${o}" ${cur===o?'selected':''}>${o}</option>`).join('');
  }
  // 거래처 드롭다운을 구분(매출/매입)에 맞게 다시 필터링
  const vSel = document.getElementById('tx-vendor-sel');
  if (vSel) {
    const curV = vSel.value;
    vSel.innerHTML = `<option value="">거래처 선택 (없으면 아래 직접입력)</option>` + _buildVendorOpts(type, curV);
  }
  // 이미 선택된 품목들의 단가를 구분에 맞게 갱신
  let changed = false;
  txLineItems.forEach(line => {
    if (!line.itemId) return;
    const item = items.find(i => i.id === line.itemId);
    if (!item) return;
    const newPrice = type === '매출' ? (item.salesPrice||0) : (item.purchasePrice||0);
    if (line.unitPrice !== newPrice) {
      line.unitPrice = newPrice;
      line.amount    = line.quantity * newPrice;
      line.tax       = line.taxExempt ? 0 : Math.round(line.amount * 0.1);
      changed = true;
    }
  });
  if (changed) renderLineItems();
}

// 저장 전 실수 검증 — 중복거래 / 단가 이상치 / 빈값 / 미래날짜
function validateTx(date, type, vendorId, payeeName, validItems, editId) {
  const warns = [];
  const total = validItems.reduce((s, i) => s + i.amount + i.tax, 0);

  if (date > today()) warns.push(`날짜가 미래입니다 (${date}). 오타가 아닌지 확인하세요.`);

  const dup = transactions.find(t =>
    t.id !== editId && t.date === date && t.type === type &&
    (t.vendorId || '') === (vendorId || '') && (t.payeeName || '') === (payeeName || '') &&
    t.items.reduce((s, i) => s + i.amount + i.tax, 0) === total
  );
  if (dup) {
    const vn = vendors.find(v => v.id === vendorId)?.companyName || payeeName || '거래처 없음';
    warns.push(`똑같은 거래가 이미 있습니다 — ${date} · ${vn} · ${fmt(total)}원 (중복 입력?)`);
  }

  validItems.forEach(line => {
    if (!line.itemName) { warns.push('품목명이 비어 있는 줄이 있습니다.'); return; }
    if (!line.quantity)  warns.push(`"${line.itemName}" 수량이 0입니다.`);
    if (!line.unitPrice) warns.push(`"${line.itemName}" 단가가 0입니다.`);

    const hist = [];
    transactions.forEach(t => {
      if (t.id === editId || t.type !== type) return;
      t.items.forEach(i => { if (sameItemName(i.itemName, line.itemName) && i.unitPrice > 0) hist.push(i.unitPrice); });
    });
    if (hist.length >= 2 && line.unitPrice > 0) {
      const avg  = hist.reduce((s, p) => s + p, 0) / hist.length;
      const diff = Math.round((line.unitPrice - avg) / avg * 100);
      if (Math.abs(diff) >= 30)
        warns.push(`"${line.itemName}" 단가 ${fmt(line.unitPrice)}원 — 평소 평균 ${fmt(Math.round(avg))}원 대비 ${diff > 0 ? '+' : ''}${diff}%`);
    }
  });

  // 품목명 오타 의심 — 기존 이름과 비슷하지만 정확히 같지 않음
  const known = [...items.map(i => i.name), ...pastItemNames().map(p => p.name)];
  validItems.forEach(line => {
    if (!line.itemName) return;
    if (known.some(n => normItem(n) === normItem(line.itemName))) return;
    const near = known.map(n => ({ n, s: simRatio(line.itemName, n) }))
                      .filter(x => x.s >= 0.6).sort((a, b) => b.s - a.s)[0];
    if (near) warns.push(`"${line.itemName}" — 기존 "${near.n}"와 비슷합니다. 오타면 이름을 통일하세요 (집계가 따로 잡힙니다).`);
  });

  return warns;
}

function saveTx(cont) {
  const date    = document.getElementById('tx-date').value;
  if (!date) { alert('날짜를 입력하세요.'); return; }
  const type    = document.querySelector('input[name="tx-type"]:checked')?.value;
  if (!type) { alert('구분을 선택하세요.'); return; }
  const vendorId       = document.getElementById('tx-vendor-sel').value;
  const payeeName      = vendorId ? '' : (document.getElementById('tx-payee-name')?.value.trim() || '');
  const paymentMethod  = document.getElementById('tx-payment').value;
  const isPaid         = document.getElementById('tx-is-paid').checked;
  const autoPurchase   = document.getElementById('tx-auto-purchase')?.checked;
  const accountCategory = document.getElementById('tx-account-cat')?.value || type;
  const bizCategory     = document.getElementById('tx-biz-category')?.value || '제조업';
  const editId          = document.getElementById('tx-edit-id')?.value || '';

  txLineItems.forEach(line => {
    line.amount = line.quantity * line.unitPrice;
    line.tax    = line.taxExempt ? 0 : Math.round(line.amount * 0.1);
  });
  const validItems = txLineItems.filter(l => l.itemName || l.amount !== 0);
  if (!validItems.length) { alert('품목을 하나 이상 입력하세요.'); return; }

  const warns = validateTx(date, type, vendorId, payeeName, validItems, editId);
  if (warns.length && !confirm('⚠️ 확인이 필요합니다\n\n' + warns.map(w => '• ' + w).join('\n') + '\n\n그래도 저장할까요?')) return;

  if (editId) {
    const idx = transactions.findIndex(t => t.id === editId);
    if (idx > -1) {
      const orig = transactions[idx];
      transactions[idx] = { ...orig, date, type, accountCategory, bizCategory, vendorId, payeeName, paymentMethod,
        isPaid, paidAt: isPaid ? (orig.paidAt || date) : '', paidMethod: isPaid ? (orig.paidMethod || paymentMethod) : '',
        items: validItems };
    }
    saveTransactions(); closeModal(); render(currentPage); return;
  }

  transactions.push({ id: uid(), date, type, accountCategory, bizCategory, vendorId, payeeName, paymentMethod, isPaid, paidAt: isPaid ? date : '', paidMethod: isPaid ? paymentMethod : '', items: validItems });

  if (autoPurchase && type === '매출') {
    const pItems = validItems.map(line => {
      const item          = items.find(i => i.id === line.itemId);
      const purchasePrice = item ? item.purchasePrice : line.unitPrice;
      const amount        = line.quantity * purchasePrice;
      return { ...line, unitPrice: purchasePrice, amount, tax: line.taxExempt ? 0 : Math.round(amount * 0.1) };
    });
    const firstItem        = items.find(i => i.id === validItems[0]?.itemId);
    const purchaseVendorId = firstItem ? firstItem.purchaseVendorId : '';
    transactions.push({ id: uid(), date, type: '매입', accountCategory: '매입(상품)', vendorId: purchaseVendorId, paymentMethod, isPaid, paidAt: isPaid ? date : '', paidMethod: isPaid ? paymentMethod : '', items: pItems });
  }

  saveTransactions();
  closeModal();
  if (cont) openTransactionModal();
  else render(currentPage);
}

// ── EXCEL DOWNLOAD / UPLOAD ──────────────────────────────
function xlsxCheck() {
  if (typeof XLSX === 'undefined') { alert('엑셀 라이브러리 로딩 중입니다. 잠시 후 다시 시도해주세요.'); return false; }
  return true;
}

function xlsxSave(wb, name) {
  XLSX.writeFile(wb, name + '_' + today().replace(/-/g,'') + '.xlsx');
}

// ── 거래명세서 양식 (공급자/공급받는자 + 서명칸) ──────────
// 체크박스로 거래 선택 시 그 내용으로 채워지고, 선택 없으면 빈 양식
function downloadStatementFormExcel() {
  if (!xlsxCheck()) return;
  const ci  = companyInfo;
  const ids = [..._sel.txRows];
  const sel = ids.map(id => transactions.find(t => t.id === id)).filter(Boolean)
                 .sort((a, b) => a.date.localeCompare(b.date));

  // 상대별 그룹 (선택 없으면 빈 양식 1장)
  const groups = {};
  if (sel.length) {
    sel.forEach(t => {
      const key = t.vendorId || t.payeeName || '_blank';
      (groups[key] = groups[key] || []).push(t);
    });
  } else {
    groups['_blank'] = [];
  }

  const wb   = XLSX.utils.book_new();
  const used = new Set();

  Object.entries(groups).forEach(([key, txs]) => {
    const v = vendors.find(v => v.id === key);
    const partner = v
      ? { name: v.companyName, businessNumber: v.businessNumber || '', representative: v.representative || '', address: v.address || '', tel: v.email || '' }
      : { name: key === '_blank' ? '' : key, businessNumber: '', representative: '', address: '', tel: '' };

    // 매입 거래만 모였으면 상대가 공급자, 아니면 내가 공급자
    const isPurchase = txs.length > 0 && txs.every(t => t.type === '매입');
    const me  = { name: ci.name || '', businessNumber: ci.businessNumber || '', representative: ci.representative || '', address: ci.address || '', tel: ci.tel || '' };
    const sup = isPurchase ? partner : me;
    const rcv = isPurchase ? me : partner;

    // 품목 줄 데이터 (년/월/일 분리)
    const lineRows = [];
    let gAmt = 0, gTax = 0;
    txs.forEach(t => {
      t.items.forEach(i => {
        gAmt += i.amount; gTax += i.tax;
        const master = items.find(m => m.id === i.itemId);
        lineRows.push([t.date.slice(0,4), t.date.slice(5,7), t.date.slice(8,10),
          i.itemName, lineSpec(i), i.quantity, i.unitPrice, i.amount, i.tax]);
      });
    });
    const targetRows = Math.max(lineRows.length + 3, 15);
    while (lineRows.length < targetRows) lineRows.push(['','','','','','','','','']);
    const total = gAmt + gTax;

    // 표준 양식 1부 (공급받는자 보관용 / 공급자 보관용)
    const rows   = [];
    const merges = [];
    const pushCopy = keeper => {
      const r0 = rows.length;
      rows.push([`거  래  명  세  서  (${keeper} 보관용)`]);
      merges.push({ s: { r: r0, c: 0 }, e: { r: r0, c: 8 } });
      rows.push(['공급받는자', '상호(법인명)',      rcv.name,           '', '공급자', '등록번호',     sup.businessNumber, '', '']);
      rows.push(['',           '사업장주소',        rcv.address,        '', '',       '상호(법인명)', sup.name,           '성명', (sup.representative || '') + '  (인)']);
      rows.push(['',           '전화번호',          rcv.tel,            '', '',       '사업장주소',   sup.address,        '', '']);
      rows.push(['',           '합계금액(VAT포함)', total || '',        '', '',       '전화',         sup.tel,            '팩스', '']);
      rows.push(['년', '월', '일', '품          목', '규 격', '수량', '단가', '공급가액', '세액']);
      lineRows.forEach(lr => rows.push([...lr]));
      rows.push(['합  계', '', '', '', '', '', '', gAmt || '', gTax || '']);
      rows.push(['인수자', '', '(인)', '납품자', '', '(인)', '미수금', '', '']);
    };

    pushCopy('공급받는자');
    rows.push([]);
    rows.push([]);
    pushCopy('공급자');

    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{wch:6},{wch:12},{wch:16},{wch:12},{wch:8},{wch:12},{wch:11},{wch:12},{wch:11}];
    ws['!merges'] = merges;

    let sheetName = (partner.name || '양식').replace(/[\\\/\?\*\[\]:]/g, '').slice(0, 25) || '양식';
    let base = sheetName, i2 = 2;
    while (used.has(sheetName)) sheetName = base + '_' + (i2++);
    used.add(sheetName);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
  });

  xlsxSave(wb, '거래명세서');
}

// ── 거래내역 다운로드 ─────────────────────────────────────
function getFilteredTransactions() {
  let list = [...transactions].sort((a,b) => b.date.localeCompare(a.date));
  if (txFilter.type)     list = list.filter(t => t.type === txFilter.type);
  if (txFilter.vendorId) list = list.filter(t => t.vendorId === txFilter.vendorId);
  if (txFilter.dateFrom) list = list.filter(t => t.date >= txFilter.dateFrom);
  if (txFilter.dateTo)   list = list.filter(t => t.date <= txFilter.dateTo);
  if (txFilter.paid === 'unpaid') list = list.filter(t => !t.isPaid);
  if (txFilter.paid === 'paid')   list = list.filter(t =>  t.isPaid);
  if (txSearch) list = list.filter(t => {
    const v = vendors.find(v => v.id === t.vendorId);
    return (v?v.companyName:'').includes(txSearch) || (t.payeeName||'').includes(txSearch) || t.items.some(i => i.itemName.includes(txSearch));
  });
  return list;
}

function downloadTransactionsExcel() {
  if (!xlsxCheck()) return;
  const list = getFilteredTransactions();
  if (!list.length) { alert('다운로드할 거래가 없습니다.'); return; }

  const header = ['날짜','구분','사업구분','계정과목','거래처','결제방법','공급가액','세액','합계금액','결제상태','결제일','결제방법(결제)','품목내역'];
  const rows = list.map(t => {
    const v   = vendors.find(v => v.id === t.vendorId);
    const amt = t.items.reduce((s,i) => s+i.amount, 0);
    const tax = t.items.reduce((s,i) => s+i.tax, 0);
    const memo = t.items.length > 1
      ? t.items[0].itemName + ' 외 ' + (t.items.length-1) + '건'
      : (t.items[0]?.itemName || '');
    return [
      t.date, t.type, t.bizCategory||'제조업', t.accountCategory||t.type, v?v.companyName:'',
      t.paymentMethod||'', amt, tax, amt+tax,
      t.isPaid?'결제완료':'미결제', t.paidAt||'', t.paidMethod||'', memo
    ];
  });

  const ws = XLSX.utils.aoa_to_sheet([
    [`■ 기간별 거래내역 (${today()} 다운로드)`],
    [],
    header,
    ...rows
  ]);
  ws['!cols'] = [10,8,12,20,8,12,10,12,8,10,10,30].map(w=>({wch:w}));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '거래내역');
  xlsxSave(wb, '거래내역');
}

// ── 거래내역 업로드 ───────────────────────────────────────
function uploadTransactionsExcel(input) {
  const file = input.files[0];
  if (!file) return;
  if (!xlsxCheck()) return;
  const reader = new FileReader();
  reader.onload = e => {
    const wb   = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

    // 헤더 행 찾기: '날짜' 또는 '일자' 셀이 있는 행
    let headerRowIdx = -1;
    let col = { date:0, type:1, cat:2, vendor:3, payment:4, amt:5, tax:6, total:7, paid:8, paidAt:9, paidMethod:10, memo:11 };

    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const dateIdx = rows[i].findIndex(c => ['날짜','일자','Date'].includes(String(c||'').trim()));
      if (dateIdx > -1) {
        headerRowIdx = i;
        rows[i].forEach((c, idx) => {
          const h = String(c||'').trim();
          if (['날짜','일자'].includes(h))               col.date      = idx;
          if (h === '구분')                               col.type      = idx;
          if (['계정과목','계정'].includes(h))            col.cat       = idx;
          if (['거래처','거래처명'].includes(h))          col.vendor    = idx;
          if (['결제방법'].includes(h) && idx < 6)       col.payment   = idx;
          if (['공급가액','공급금액'].includes(h))        col.amt       = idx;
          if (['세액','부가세'].includes(h))              col.tax       = idx;
          if (['합계금액','합계','금액'].includes(h))     col.total     = idx;
          if (['결제상태','결제여부'].includes(h))        col.paid      = idx;
          if (['결제일'].includes(h))                     col.paidAt    = idx;
          if (['결제방법(결제)'].includes(h))             col.paidMethod= idx;
          if (['품목내역','적요','메모'].includes(h))     col.memo      = idx;
        });
        break;
      }
    }

    const dataStart = headerRowIdx > -1 ? headerRowIdx + 1 : 3;
    const newTxs = [];

    for (let i = dataStart; i < rows.length; i++) {
      const row  = rows[i];
      const date = String(row[col.date]||'').trim().replace(/\./g,'-');
      if (!date || !/\d{4}-\d{2}-\d{2}/.test(date)) continue;
      const type = String(row[col.type]||'').trim();
      if (!['매출','매입'].includes(type)) continue;

      const vendorName = String(row[col.vendor]||'').trim();
      const vendor = vendors.find(v => v.companyName === vendorName);

      // 금액 파싱 (숫자로 변환, 쉼표 제거)
      const parseNum = v => Number(String(v||'0').replace(/[^0-9.-]/g,'')) || 0;
      let amt = parseNum(row[col.amt]);
      let tax = parseNum(row[col.tax]);
      const total = parseNum(row[col.total]);

      // 합계만 있고 공급가액/세액이 없는 경우 (알찬웹장부 형식)
      if (!amt && total) {
        amt = Math.round(total / 1.1);
        tax = total - amt;
      }

      const memo    = String(row[col.memo]||'').trim() || vendorName || type;
      const isPaid  = String(row[col.paid]||'').includes('완료');
      const paidAt  = String(row[col.paidAt]||'').trim().replace(/\./g,'-');
      const paidMethod = String(row[col.paidMethod]||'').trim();
      const accountCategory = String(row[col.cat]||'').trim() || type;
      const paymentMethod   = String(row[col.payment]||'').trim() || '현금';

      newTxs.push({
        id: uid(), date, type, accountCategory,
        vendorId: vendor ? vendor.id : '',
        paymentMethod, isPaid, paidAt: isPaid ? (paidAt||date) : '', paidMethod,
        items: [{ _id: uid(), itemId:'', itemName: memo, unit:'', quantity:1,
          unitPrice: amt, amount: amt, tax, taxExempt: tax===0, notes:'' }]
      });
    }

    if (!newTxs.length) {
      alert(`가져올 거래 데이터가 없습니다.\n(헤더 행: ${headerRowIdx+1}행, 데이터 시작: ${dataStart+1}행)`);
      input.value = ''; return;
    }

    if (!confirm(`총 ${newTxs.length}건 거래를 가져옵니다.\n기존 거래는 유지되고 새로 추가됩니다.\n\n※ 거래처명이 등록된 거래처와 일치해야 연결됩니다.\n\n계속하시겠습니까?`)) { input.value=''; return; }

    transactions.push(...newTxs);
    saveTransactions();
    input.value = '';
    render(currentPage);
    alert(`${newTxs.length}건 거래를 추가했습니다.`);
  };
  reader.readAsArrayBuffer(file);
}

// ── 거래처 목록 다운로드 ──────────────────────────────────
function downloadVendorListExcel() {
  if (!xlsxCheck()) return;
  if (!vendors.length) { alert('다운로드할 거래처가 없습니다.'); return; }
  const header = ['번호','구분','거래처','거래계정','사업자번호','대표자','연락처','이메일','주소'];
  const rows = vendors.map((v, i) => [
    i+1, v.accountType, v.companyName, v.accountType,
    v.businessNumber||'', v.representative||'', v.tel||'', v.email||'', v.address||''
  ]);
  const ws = XLSX.utils.aoa_to_sheet([['■ 거래처 관리'],[],header,...rows]);
  ws['!cols'] = [5,6,22,10,14,8,14,24,20].map(w=>({wch:w}));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '거래처');
  xlsxSave(wb, '거래처');
}

// ── 품목 목록 다운로드 ────────────────────────────────────
function downloadItemListExcel() {
  if (!xlsxCheck()) return;
  if (!items.length) { alert('다운로드할 품목이 없습니다.'); return; }
  const header = ['번호','코드','품목명/규격','단위','매입단가','매출단가','비과세','비고'];
  const rows = items.map((it, i) => {
    const fullName = it.spec ? it.name + ' / ' + it.spec : it.name;
    return [i+1, it.code||'', fullName, it.unit||'', it.purchasePrice||0, it.salesPrice||0, it.taxExempt?1:0, it.notes||''];
  });
  const ws = XLSX.utils.aoa_to_sheet([['■ 품목 관리'],[],header,...rows]);
  ws['!cols'] = [5,8,36,6,10,10,6,16].map(w=>({wch:w}));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '품목');
  xlsxSave(wb, '품목');
}

// ── 견적/발주 목록 다운로드 ───────────────────────────────
function downloadQuoteListExcel() {
  if (!xlsxCheck()) return;
  if (!quotes.length) { alert('다운로드할 견적/발주가 없습니다.'); return; }
  const header = ['번호','종류','작성일','유효기간','거래처','상태','공급가액','세액','합계금액','메모'];
  const rows = quotes.map(q => {
    const v   = vendors.find(v => v.id === q.vendorId);
    const amt = q.items.reduce((s,i) => s+i.amount, 0);
    const tax = q.items.reduce((s,i) => s+i.tax, 0);
    return [q.quoteNo, q.type, q.date, q.validUntil||'', v?v.companyName:(q.vendorName||''), q.status, amt, tax, amt+tax, q.memo||''];
  });
  const ws = XLSX.utils.aoa_to_sheet([['■ 견적/발주 목록'],[],header,...rows]);
  ws['!cols'] = [14,6,10,10,20,6,12,10,12,20].map(w=>({wch:w}));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '견적발주');
  xlsxSave(wb, '견적발주');
}

// ── EXCEL UPLOAD ─────────────────────────────────────────
function uploadVendorsExcel(input) {
  const file = input.files[0];
  if (!file) return;
  if (typeof XLSX === 'undefined') { alert('엑셀 라이브러리 로딩 중입니다. 잠시 후 다시 시도해주세요.'); return; }
  const reader = new FileReader();
  reader.onload = e => {
    const wb   = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

    // 헤더 행 찾기: 행에서 '거래처' 셀 위치를 직접 탐색
    let headerRowIdx = -1;
    let colName = 2, colType = 1, colBiz = 4, colRep = 5, colTel = 6, colEmail = 7;

    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const row = rows[i];
      const nameIdx = row.findIndex(c => ['거래처','거래처명','상호','상호명'].includes(String(c||'').trim()));
      if (nameIdx > -1) {
        headerRowIdx = i;
        colName = nameIdx;
        row.forEach((c, idx) => {
          const h = String(c||'').trim();
          if (['구분','유형'].includes(h))              colType  = idx;
          if (['사업자번호','사업자등록번호'].includes(h))  colBiz   = idx;
          if (['대표자','대표','담당자'].includes(h))       colRep   = idx;
          if (['연락처','전화','전화번호','Tel'].includes(h)) colTel   = idx;
          if (['이메일','Email','e-mail'].includes(h))    colEmail = idx;
        });
        break;
      }
    }

    const dataStart = headerRowIdx > -1 ? headerRowIdx + 1 : 3;
    const newVendors = [];

    for (let i = dataStart; i < rows.length; i++) {
      const row  = rows[i];
      const name = String(row[colName]||'').trim();
      if (!name || name === '거래처') continue;
      const 구분val   = String(row[colType]||'').trim();
      const accountType = 구분val === '매출' ? '매출' : 구분val === '매입' ? '매입' : '매출';
      newVendors.push({
        id:             uid(),
        companyName:    name,
        accountType,
        businessNumber: String(row[colBiz]  || '').trim(),
        representative: String(row[colRep]  || '').trim(),
        tel:            String(row[colTel]  || '').trim(),
        email:          String(row[colEmail]|| '').trim(),
        address:        ''
      });
    }

    if (!newVendors.length) {
      alert(`가져올 거래처 데이터가 없습니다.\n(감지된 헤더: ${headerRowIdx+1}행, 데이터 시작: ${dataStart+1}행, 전체 행 수: ${rows.length}행)`);
      input.value = ''; return;
    }

    const dupCount = newVendors.filter(n => vendors.some(v => v.companyName === n.companyName)).length;
    const msg = `총 ${newVendors.length}개 거래처를 가져옵니다.\n` +
      (dupCount ? `※ 이름이 같은 거래처 ${dupCount}개는 중복 추가됩니다.\n` : '') +
      `\n기존 거래처는 유지되고 새로 추가됩니다. 계속하시겠습니까?`;
    if (!confirm(msg)) { input.value = ''; return; }

    vendors.push(...newVendors);
    saveVendors();
    input.value = '';
    render(currentPage);
    alert(`${newVendors.length}개 거래처를 추가했습니다.`);
  };
  reader.readAsArrayBuffer(file);
}

function uploadItemsExcel(input) {
  const file = input.files[0];
  if (!file) return;
  if (typeof XLSX === 'undefined') { alert('엑셀 라이브러리 로딩 중입니다. 잠시 후 다시 시도해주세요.'); return; }
  const reader = new FileReader();
  reader.onload = e => {
    const wb   = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

    // 헤더 행 찾기: "품목명" 텍스트가 있는 행
    let dataStart = 3;
    for (let i = 0; i < Math.min(rows.length, 6); i++) {
      if (String(rows[i][2]||'').includes('품목명')) { dataStart = i + 1; break; }
    }

    const newItems = [];
    for (let i = dataStart; i < rows.length; i++) {
      const row      = rows[i];
      const fullName = String(row[2]||'').trim();
      if (!fullName) continue;

      // "품목명 / 규격" 형식으로 분리
      const slashIdx = fullName.indexOf(' / ');
      const itemName = slashIdx > -1 ? fullName.slice(0, slashIdx).trim() : fullName;
      const spec     = slashIdx > -1 ? fullName.slice(slashIdx + 3).trim() : '';

      const taxExemptVal = row[5];
      const taxExempt    = taxExemptVal !== '' && taxExemptVal !== 0 && taxExemptVal !== '0';

      newItems.push({
        id:            uid(),
        code:          String(row[1]||'').trim(),
        name:          itemName,
        spec,
        unit:          '',
        purchasePrice: Number(row[3]) || 0,
        salesPrice:    Number(row[4]) || 0,
        taxExempt,
        purchaseVendorId: '',
        salesVendorId:    '',
        notes:         String(row[6]||'').trim()
      });
    }

    if (!newItems.length) { alert('가져올 품목 데이터가 없습니다.'); input.value=''; return; }

    const msg = `총 ${newItems.length}개 품목을 가져옵니다.\n` +
      `매입처/매출처는 비어 있으며, 수정 버튼으로 직접 지정해주세요.\n\n계속하시겠습니까?`;
    if (!confirm(msg)) { input.value=''; return; }

    items.push(...newItems);
    saveItems();
    input.value = '';
    render(currentPage);
    alert(`${newItems.length}개 품목을 추가했습니다.`);
  };
  reader.readAsArrayBuffer(file);
}

// ── QUOTES & PURCHASE ORDERS ─────────────────────────────
let quotes    = DB.load('acc_quotes');
let quotesTab = '견적서';
let lastSavedQuoteId = null;

function genQuoteNo(type) {
  const d   = new Date();
  const pfx = type === '견적서' ? 'Q' : 'PO';
  const ym  = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}`;
  const cnt = quotes.filter(q => q.type === type && (q.quoteNo||'').includes(ym)).length;
  return `${pfx}-${ym}-${String(cnt+1).padStart(3,'0')}`;
}

function renderQuotes(el) {
  const list = quotes.filter(q => q.type === quotesTab).sort((a,b) => b.date.localeCompare(a.date));

  const rows = list.map(q => {
    const v     = vendors.find(v => v.id === q.vendorId);
    const total = q.items.reduce((s,i) => s + i.amount + i.tax, 0);
    const statusBadge = q.status === '확정'
      ? `<span class="badge" style="background:#f0fdf4;color:#16a34a">확정</span>`
      : q.status === '취소'
      ? `<span class="badge" style="background:#fef2f2;color:#dc2626">취소</span>`
      : `<span class="badge" style="background:#eff6ff;color:#2563eb">대기</span>`;
    const txBadge = q.convertedTxId
      ? `<span class="badge" style="background:#f0fdf4;color:#16a34a;margin-left:4px">거래전환됨</span>` : '';
    const convertBtn = !q.convertedTxId && q.status !== '취소'
      ? `<button class="btn btn-primary btn-sm" onclick="convertQuoteToTx('${q.id}')">→ 거래 전환</button>` : '';
    return `<tr>
      <td style="text-align:center;width:36px"><input type="checkbox" class="sel-cb tx-checkbox" data-page="quotes" value="${q.id}" ${_sel.quotes.has(q.id)?'checked':''} onchange="toggleSel('quotes','${q.id}')"></td>
      <td><strong>${q.quoteNo}</strong></td>
      <td>${q.date}</td>
      <td>${q.validUntil || '-'}</td>
      <td>${v ? v.companyName : (q.vendorName ? `<span style="color:var(--gray-600)">${q.vendorName}</span>` : '-')}</td>
      <td style="text-align:right"><strong>${fmt(total)}원</strong></td>
      <td>${statusBadge}${txBadge}</td>
      <td><div class="td-actions">
        <button class="btn btn-ghost btn-sm" onclick="downloadQuotePDF('${q.id}')">🖨 PDF</button>
        ${convertBtn}
        <button class="btn btn-ghost btn-sm" onclick="editQuote('${q.id}')">수정</button>
        <button class="btn btn-danger btn-sm" onclick="deleteQuote('${q.id}')">삭제</button>
      </div></td>
    </tr>`;
  }).join('') || `<tr><td colspan="8"><div class="empty-state">
    <div class="empty-icon">${quotesTab === '견적서' ? '📋' : '📦'}</div>
    <p>작성된 ${quotesTab}이 없습니다</p>
  </div></td></tr>`;

  const qCnt  = quotes.filter(q => q.type==='견적서').length;
  const poCnt = quotes.filter(q => q.type==='발주서').length;

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">견적 / 발주</div>
        <div class="page-subtitle">견적서 · 발주서 작성 및 거래 전환</div>
      </div>
      <div style="display:flex;gap:8px">
        <button id="sel-del-quotes" class="btn btn-danger btn-sm" style="display:none" onclick="deleteSelected('quotes')">선택 삭제</button>
        <button class="btn btn-ghost" onclick="downloadQuoteListExcel()">📊 엑셀 다운로드</button>
        <button class="btn btn-primary" onclick="openQuoteModal(null, quotesTab)">+ ${quotesTab} 작성</button>
      </div>
    </div>

    <div style="display:flex;gap:4px;margin-bottom:18px">
      <button class="period-btn ${quotesTab==='견적서'?'active':''}" onclick="switchQuotesTab('견적서')">📋 견적서 (${qCnt})</button>
      <button class="period-btn ${quotesTab==='발주서'?'active':''}" onclick="switchQuotesTab('발주서')">📦 발주서 (${poCnt})</button>
    </div>

    <div class="table-wrapper">
      <table data-sort-id="quotes">
        <thead><tr>
          <th class="no-sort" style="width:36px;text-align:center"><input type="checkbox" id="sel-all-quotes" class="tx-checkbox" onchange="selAll('quotes',this)"></th>
          <th>번호</th><th>작성일</th><th>유효기간</th><th>거래처</th>
          <th style="text-align:right">금액(세포함)</th><th>상태</th><th class="no-sort">관리</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  _updateSelUI('quotes');
}

function switchQuotesTab(tab) {
  quotesTab = tab;
  render('quotes');
}

function onQVendorChange(sel) {
  const grp = document.getElementById('q-payee-group');
  if (grp) grp.style.display = sel.value ? 'none' : '';
}

function toggleQIssuer(chk) {
  const fields = document.getElementById('q-issuer-fields');
  if (fields) fields.style.display = chk.checked ? '' : 'none';
}

function openQuoteModal(id = null, type = '견적서') {
  const q = id ? quotes.find(q => q.id === id) : null;
  txLineItems = q ? q.items.map(i => ({...i})) : [newLineItem()];

  const vOpts = vendors.map(v =>
    `<option value="${v.id}" ${q && q.vendorId===v.id ? 'selected' : ''}>${v.companyName}</option>`
  ).join('');

  const d30 = new Date(); d30.setDate(d30.getDate()+30);
  const defaultValid = localDateStr(d30);

  const html = `
    <div class="form-grid">
      <div class="form-group">
        <label>${type} 번호</label>
        <input id="q-no" class="form-control readonly" value="${q ? q.quoteNo : genQuoteNo(type)}" readonly>
      </div>
      <div class="form-group">
        <label>작성일 *</label>
        <input id="q-date" class="form-control" type="date" value="${q ? q.date : today()}">
      </div>
      <div class="form-group">
        <label>유효기간</label>
        <input id="q-valid" class="form-control" type="date" value="${q ? q.validUntil||'' : defaultValid}">
      </div>
      <div class="form-group">
        <label>거래처</label>
        <select id="q-vendor" class="form-control" onchange="onQVendorChange(this)">
          <option value="">거래처 선택 (없으면 아래 직접입력)</option>${vOpts}
        </select>
      </div>
      <div class="form-group" id="q-payee-group" style="display:${q&&q.vendorId?'none':''}">
        <label>거래처명 직접입력 <span style="font-size:11px;color:var(--gray-400)">(미등록 시)</span></label>
        <input id="q-payee-name" class="form-control" placeholder="예: ○○회사, 홍길동 등" value="${q&&!q.vendorId ? q.vendorName||'' : ''}">
      </div>
      <div class="form-group full">
        <label>메모 (특기사항, 납기일 등)</label>
        <input id="q-memo" class="form-control" placeholder="예: 납기 2주, 운임 별도 등" value="${q ? q.memo||'' : ''}">
      </div>
    </div>

    <div style="margin-bottom:10px">
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;font-weight:600;color:var(--gray-600)">
        <input type="checkbox" id="q-custom-issuer-chk" ${q&&q.issuer?'checked':''} onchange="toggleQIssuer(this)">
        발행처 직접입력 (내 사업자 대신 다른 사업자로 발행)
      </label>
      <div id="q-issuer-fields" style="display:${q&&q.issuer?'':'none'};margin-top:10px">
        <div class="form-grid">
          <div class="form-group"><label>상호</label><input id="q-i-name" class="form-control" placeholder="○○주식회사" value="${q&&q.issuer?q.issuer.name||'':''}"></div>
          <div class="form-group"><label>대표자</label><input id="q-i-rep" class="form-control" placeholder="홍길동" value="${q&&q.issuer?q.issuer.representative||'':''}"></div>
          <div class="form-group"><label>사업자번호</label><input id="q-i-biz" class="form-control" placeholder="000-00-00000" value="${q&&q.issuer?q.issuer.businessNumber||'':''}"></div>
          <div class="form-group"><label>연락처</label><input id="q-i-tel" class="form-control" placeholder="02-0000-0000" value="${q&&q.issuer?q.issuer.tel||'':''}"></div>
          <div class="form-group full"><label>주소</label><input id="q-i-addr" class="form-control" value="${q&&q.issuer?q.issuer.address||'':''}"></div>
        </div>
      </div>
    </div>

    <div class="form-section-title">품목 내역</div>
    <div class="items-table-wrap">
      <table>
        <thead><tr>
          <th style="width:210px">품목명</th><th style="width:110px">규격</th><th style="width:55px">단위</th>
          <th style="width:90px">수량</th><th style="width:110px">단가</th>
          <th style="width:110px">공급가액</th><th style="width:90px">세액(10%)</th>
          <th style="width:100px">비고</th><th style="width:36px"></th>
        </tr></thead>
        <tbody id="tx-items-body"></tbody>
        <tfoot id="tx-items-foot"></tfoot>
      </table>
    </div>
    <button class="btn btn-ghost btn-sm" style="margin-bottom:16px" onclick="addLineItem()">+ 품목 추가</button>

    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">취소</button>
      <button class="btn btn-ghost" onclick="saveQuoteThen('${id||''}','${type}',true)">저장 후 PDF</button>
      <button class="btn btn-primary" onclick="saveQuoteThen('${id||''}','${type}',false)">저장</button>
    </div>`;

  openModal((id ? type+' 수정' : type+' 작성'), html, true);
  renderLineItems();
}

function saveQuoteThen(id, type, openPDF) {
  const date       = document.getElementById('q-date').value;
  const quoteNo    = document.getElementById('q-no').value;
  const validUntil = document.getElementById('q-valid').value;
  const vendorId   = document.getElementById('q-vendor').value;
  const vendorName = vendorId ? '' : (document.getElementById('q-payee-name')?.value.trim() || '');
  const memo       = document.getElementById('q-memo').value.trim();
  const useIssuer  = document.getElementById('q-custom-issuer-chk')?.checked;
  const issuer     = useIssuer ? {
    name:           document.getElementById('q-i-name')?.value.trim() || '',
    representative: document.getElementById('q-i-rep')?.value.trim()  || '',
    businessNumber: document.getElementById('q-i-biz')?.value.trim()  || '',
    tel:            document.getElementById('q-i-tel')?.value.trim()   || '',
    address:        document.getElementById('q-i-addr')?.value.trim()  || '',
  } : null;
  if (!date) { alert('작성일을 입력하세요.'); return; }

  txLineItems.forEach(line => {
    line.amount = line.quantity * line.unitPrice;
    line.tax    = line.taxExempt ? 0 : Math.round(line.amount * 0.1);
  });
  const validItems = txLineItems.filter(l => l.itemName || l.amount !== 0);
  if (!validItems.length) { alert('품목을 하나 이상 입력하세요.'); return; }

  const data = { quoteNo, date, validUntil, vendorId, vendorName, issuer, memo, type, items: validItems };

  if (id) {
    const idx = quotes.findIndex(q => q.id === id);
    quotes[idx] = { ...quotes[idx], ...data };
    lastSavedQuoteId = id;
  } else {
    lastSavedQuoteId = uid();
    quotes.push({ id: lastSavedQuoteId, status: '대기', convertedTxId: null, ...data });
  }
  saveQuotes();
  closeModal();
  if (openPDF) downloadQuotePDF(lastSavedQuoteId);
  render(currentPage);
}

function editQuote(id) {
  const q = quotes.find(q => q.id === id);
  if (q) openQuoteModal(id, q.type);
}

function deleteQuote(id) {
  const q = quotes.find(q => q.id === id);
  if (!confirm(`"${q.quoteNo}" ${q.type}를 삭제하시겠습니까?`)) return;
  quotes = quotes.filter(q => q.id !== id);
  saveQuotes();
  render(currentPage);
}

function convertQuoteToTx(id) {
  const q      = quotes.find(q => q.id === id);
  const txType = q.type === '견적서' ? '매출' : '매입';
  const v      = vendors.find(v => v.id === q.vendorId);
  if (!confirm(`"${q.quoteNo}"을 ${txType} 거래로 전환하시겠습니까?\n거래처: ${v ? v.companyName : '없음'}`)) return;

  const txId = uid();
  transactions.push({
    id: txId, date: today(), type: txType,
    vendorId: q.vendorId, paymentMethod: '현금',
    isPaid: false, paidAt: '', paidMethod: '',
    items: q.items.map(i => ({...i}))
  });
  const idx = quotes.findIndex(q => q.id === id);
  quotes[idx].status        = '확정';
  quotes[idx].convertedTxId = txId;

  saveQuotes(); saveTransactions();
  alert(`${txType} 거래로 전환됐습니다. 거래 내역에서 결제 처리해주세요.`);
  render(currentPage);
}

function downloadQuotePDF(id) {
  const q      = quotes.find(q => q.id === id);
  if (!q) return;
  const vendor = vendors.find(v => v.id === q.vendorId);
  const win    = window.open('', '_blank', 'width=900,height=750');
  win.document.write(generateQuoteHTML(q, vendor));
  win.document.close();
}

function generateQuoteHTML(q, vendor) {
  let rows = '', grandAmt = 0, grandTax = 0;
  q.items.forEach((i, n) => {
    grandAmt += i.amount; grandTax += i.tax;
    rows += `<tr>
      <td style="text-align:center">${n+1}</td>
      <td style="text-align:left;padding-left:8px">${i.itemName}</td>
      <td>${docEsc(lineSpec(i))}</td>
      <td>${i.unit||''}</td>
      <td style="text-align:right">${fmt(i.quantity)}</td>
      <td style="text-align:right">${fmt(i.unitPrice)}</td>
      <td style="text-align:right">${fmt(i.amount)}</td>
      <td style="text-align:right">${fmt(i.tax)}</td>
      <td style="text-align:right">${fmt(i.amount+i.tax)}</td>
      <td>${i.notes||''}</td>
    </tr>`;
  });

  const isQuote  = q.type === '견적서';
  const accent   = isQuote ? '#2563eb' : '#16a34a';
  const ci       = companyInfo;
  const docTitle = isQuote ? '견 적 서' : '발 주 서';

  return `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>${q.quoteNo}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'맑은 고딕','맑은고딕',sans-serif;font-size:12px;padding:20px;color:#111}
@media print{@page{size:A4;margin:12mm}.no-print{display:none!important}body{padding:0}}
.no-print{text-align:center;margin-bottom:16px}
.print-btn{padding:8px 28px;background:${accent};color:#fff;border:none;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit}
.doc-title{text-align:center;font-size:24px;font-weight:700;letter-spacing:10px;padding-bottom:10px;border-bottom:3px double ${accent};color:${accent};margin-bottom:6px}
.doc-no{text-align:center;font-size:11px;color:#666;margin-bottom:12px}
.meta{display:flex;justify-content:space-between;font-size:11px;color:#555;margin-bottom:12px}
.header-wrap{display:flex;gap:8px;margin-bottom:14px}
.header-box{flex:1;border:1px solid #555;padding:10px 12px}
.hbox-title{font-weight:700;border-bottom:1px solid #888;padding-bottom:5px;margin-bottom:7px}
.hrow{display:flex;margin-bottom:3px;font-size:11px}
.hlabel{font-weight:600;width:76px;flex-shrink:0;color:#444}
table{width:100%;border-collapse:collapse;margin-bottom:10px;font-size:11px}
th{background:#f0f0f0;border:1px solid #666;padding:5px 4px;text-align:center;font-weight:600}
td{border:1px solid #aaa;padding:4px;text-align:center}
.total-row td{background:#f5f5f5;font-weight:700;border-color:#666}
.summary{border:1px solid #555;padding:10px 16px;margin-top:10px}
.srow{display:flex;justify-content:space-between;margin-bottom:3px;font-size:12px}
.srow.grand{font-size:15px;font-weight:700;border-top:2px solid ${accent};padding-top:7px;margin-top:7px;color:${accent}}
.memo-box{margin-top:10px;border:1px dashed #aaa;padding:8px 12px;font-size:11px;color:#555;border-radius:4px}
.stamp{text-align:right;margin-top:18px}
.stamp-box{display:inline-block;border:1px solid #888;padding:8px 24px;text-align:center;line-height:1.6;font-size:11px}
${STAMP_CSS}
</style></head><body>
<div class="no-print"><button class="print-btn" onclick="window.print()">🖨️ 인쇄 / PDF 저장</button></div>
<div class="doc-title">${docTitle}</div>
<div class="doc-no">${q.quoteNo}</div>
<div class="meta">
  <span>작성일: ${q.date}</span>
  ${q.validUntil ? `<span>유효기간: ~${q.validUntil}</span>` : ''}
</div>
<div class="header-wrap">
  <div class="header-box">
    <div class="hbox-title">◼ ${isQuote ? '수신 (공급받는 자)' : '공급사 (매입처)'}</div>
    <div class="hrow"><span class="hlabel">상호</span><span>${vendor ? vendor.companyName : (q.vendorName||'')}</span></div>
    <div class="hrow"><span class="hlabel">대표자</span><span>${vendor ? vendor.representative||'' : ''}</span></div>
    <div class="hrow"><span class="hlabel">사업자번호</span><span>${vendor ? vendor.businessNumber||'' : ''}</span></div>
    <div class="hrow"><span class="hlabel">주소</span><span>${vendor ? vendor.address||'' : ''}</span></div>
  </div>
  <div class="header-box">
    <div class="hbox-title">◼ ${isQuote ? '공급자 (발행)' : '발주자'}</div>
    <div class="hrow"><span class="hlabel">상호</span><span>${(q.issuer&&q.issuer.name)||ci.name||''}</span></div>
    <div class="hrow"><span class="hlabel">대표자</span><span>${(q.issuer&&q.issuer.representative)||ci.representative||''}</span></div>
    <div class="hrow"><span class="hlabel">사업자번호</span><span>${(q.issuer&&q.issuer.businessNumber)||ci.businessNumber||''}</span></div>
    <div class="hrow"><span class="hlabel">주소</span><span>${(q.issuer&&q.issuer.address)||ci.address||''}</span></div>
    <div class="hrow"><span class="hlabel">연락처</span><span>${(q.issuer&&q.issuer.tel)||ci.tel||''}</span></div>
  </div>
</div>
<table>
  <thead><tr>
    <th style="width:28px">No</th><th>품목명</th><th style="width:70px">규격</th><th style="width:44px">단위</th>
    <th style="width:44px">수량</th><th style="width:70px">단가</th>
    <th style="width:80px">공급가액</th><th style="width:70px">세액</th>
    <th style="width:84px">합계금액</th><th style="width:70px">비고</th>
  </tr></thead>
  <tbody>
    ${rows}
    <tr class="total-row">
      <td colspan="6" style="text-align:right">합 계</td>
      <td style="text-align:right">${fmt(grandAmt)}</td>
      <td style="text-align:right">${fmt(grandTax)}</td>
      <td style="text-align:right">${fmt(grandAmt+grandTax)}</td>
      <td></td>
    </tr>
  </tbody>
</table>
<div class="summary">
  <div class="srow"><span>공급가액 합계</span><span>${fmt(grandAmt)}원</span></div>
  <div class="srow"><span>세액 합계 (VAT 10%)</span><span>${fmt(grandTax)}원</span></div>
  <div class="srow grand"><span>${isQuote ? '견 적 금 액' : '발 주 금 액'}</span><span>${fmt(grandAmt+grandTax)}원</span></div>
</div>
${q.memo ? `<div class="memo-box">📝 메모: ${q.memo}</div>` : ''}
<div class="stamp">
  <div class="stamp-box">
    <div>${(q.issuer&&q.issuer.name)||ci.name||'(발행자)'}</div>
    <div>대표자: ${(q.issuer&&q.issuer.representative)||ci.representative||''} ${q.issuer ? '(인)' : stampMark(true)}</div>
  </div>
</div>
</body></html>`;
}

// ── 세금 분석 페이지 ──────────────────────────────────────

function calcIncomeTax(income) {
  if (income <= 0) return 0;
  const brackets = [
    [14000000,   0.06,        0],
    [50000000,   0.15,  1260000],
    [88000000,   0.24,  5760000],
    [150000000,  0.35, 15440000],
    [300000000,  0.38, 19940000],
    [500000000,  0.40, 25940000],
    [1000000000, 0.42, 35940000],
    [Infinity,   0.45, 65940000],
  ];
  for (const [limit, rate, deduction] of brackets) {
    if (income <= limit) return Math.round(income * rate - deduction);
  }
}

function calcEarnedIncomeDeduction(salary) {
  let d = 0;
  if (salary <= 5000000)        d = salary * 0.7;
  else if (salary <= 15000000)  d = 3500000  + (salary - 5000000)  * 0.4;
  else if (salary <= 45000000)  d = 7500000  + (salary - 15000000) * 0.15;
  else if (salary <= 100000000) d = 12000000 + (salary - 45000000) * 0.05;
  else                          d = 14750000 + (salary - 100000000)* 0.02;
  return Math.min(Math.round(d), 20000000);
}

function calcInsuranceEstimate(salary) {
  const m = salary / 12;
  return {
    pension:    Math.round(Math.min(m, 6170000) * 0.045 * 12),
    health:     Math.round(m * 0.03545 * 12),
    ltc:        Math.round(m * 0.03545 * 12 * 0.1295),
    employment: Math.round(m * 0.009 * 12),
  };
}
function calcInsurance(salary) {
  const e = calcInsuranceEstimate(salary);
  return e.pension + e.health + e.ltc + e.employment;
}

// 월급 명세 추산 (지급/공제/실수령). 4대보험·소득세는 연간 override 있으면 우선 적용.
function calcMonthlyPayslip(annualSalary, ov) {
  ov = ov || {};
  const gross = Math.round(annualSalary / 12);
  const est   = calcInsuranceEstimate(annualSalary);
  const pension    = ov.pension    ?? est.pension;
  const health     = ov.health     ?? est.health;
  const ltc        = ov.ltc        ?? est.ltc;
  const employment = ov.employment ?? est.employment;

  let incomeTaxAnnual;
  if (ov.withheld) {
    incomeTaxAnnual = ov.withheld;
  } else {
    const earnedDed    = calcEarnedIncomeDeduction(annualSalary);
    const earnedIncome = annualSalary - earnedDed;
    const personalDed  = (1 + (ov.dependents || 0)) * 1500000;
    const taxable      = Math.max(0, earnedIncome - personalDed - pension);
    const gross2       = calcIncomeTax(taxable);
    const credit       = calcEarnedIncomeCredit(annualSalary, gross2);
    incomeTaxAnnual    = Math.max(0, gross2 - credit);
  }

  const incomeTaxM  = Math.round(incomeTaxAnnual / 12);
  const localTaxM   = Math.round(incomeTaxM * 0.1);
  const pensionM    = Math.round(pension / 12);
  const healthM     = Math.round(health / 12);
  const ltcM        = Math.round(ltc / 12);
  const employmentM = Math.round(employment / 12);
  const deductM     = incomeTaxM + localTaxM + pensionM + healthM + ltcM + employmentM;
  return { gross, incomeTaxM, localTaxM, pensionM, healthM, ltcM, employmentM, deductM, net: gross - deductM };
}

function calcCardDeduction(salary, creditCard, debitCash) {
  const threshold = Math.round(salary * 0.25);
  if (creditCard + debitCash <= threshold) return 0;
  let deduction = 0;
  if (creditCard >= threshold) {
    deduction = (creditCard - threshold) * 0.15 + debitCash * 0.30;
  } else {
    deduction = Math.max(0, debitCash - (threshold - creditCard)) * 0.30;
  }
  const limit = salary <= 70000000 ? 3000000 : salary <= 120000000 ? 2500000 : 2000000;
  return Math.min(Math.round(deduction), limit);
}

function calcPensionSavingsCredit(salary, pensionSavings, irp) {
  if (!pensionSavings && !irp) return 0;
  const ps    = Math.min(pensionSavings || 0, 4000000);
  const total = Math.min(ps + (irp || 0), 7000000);
  const rate  = salary <= 55000000 ? 0.165 : 0.132;
  return Math.round(total * rate);
}

function calcEarnedIncomeCredit(salary, taxAmount) {
  let limit;
  if (salary <= 33000000)      limit = 740000;
  else if (salary <= 70000000) limit = Math.max(740000 - (salary - 33000000) * 8 / 1000, 660000);
  else                         limit = Math.max(660000 - (salary - 70000000) * 0.5, 500000);
  const credit = taxAmount <= 1300000 ? taxAmount * 0.55 : 715000 + (taxAmount - 1300000) * 0.3;
  return Math.min(Math.round(credit), Math.round(limit));
}

function loadTaxSettings() {
  return DBshared.load('acc_tax_settings', JSON.stringify({
    salary: 52000000, startupReduction: true, dependents: 0,
    pension: null, health: null, ltc: null, employment: null,
    withheld: 0, creditCard: 0, debitCash: 0, pensionSavings: 0, irp: 0,
    misc: {}
  }));
}
function saveTaxSettings(s) { DBshared.save('acc_tax_settings', s); }

function getAllBizVat() {
  const year = new Date().getFullYear();
  return businesses.map(b => {
    let h1s = 0, h1p = 0, h2s = 0, h2p = 0;
    try {
      const txs = JSON.parse(localStorage.getItem('acc_transactions__' + b.id) || '[]');
      txs.forEach(t => {
        if (!t.date) return;
        const tax = t.items.reduce((s, i) => s + (i.tax || 0), 0);
        const half = t.date >= `${year}-07-01` ? 'h2' : (t.date >= `${year}-01-01` ? 'h1' : null);
        if (!half) return;
        if (t.type === '매출') { if (half==='h1') h1s+=tax; else h2s+=tax; }
        else                   { if (half==='h1') h1p+=tax; else h2p+=tax; }
      });
    } catch {}
    return { name: b.name, h1: { sales: h1s, purchase: h1p, due: h1s-h1p }, h2: { sales: h2s, purchase: h2p, due: h2s-h2p } };
  });
}

function getAllBizIncome() {
  const year = new Date().getFullYear();
  const start = `${year}-01-01`, end = `${year}-12-31`;
  const bizSummary = businesses.map(b => {
    let sales = 0, purchase = 0;
    try {
      const txs = JSON.parse(localStorage.getItem('acc_transactions__' + b.id) || '[]');
      txs.filter(t => t.date >= start && t.date <= end).forEach(t => {
        const amt = t.items.reduce((s, i) => s + (i.amount||0) + (i.tax||0), 0);
        if (t.type === '매출') sales += amt; else purchase += amt;
      });
    } catch {}
    return { name: b.name, sales, purchase };
  });
  const totalSales    = bizSummary.reduce((s, b) => s + b.sales, 0);
  const totalPurchase = bizSummary.reduce((s, b) => s + b.purchase, 0);
  return { bizSummary, totalSales, totalPurchase };
}

// 숫자 입력 쉼표 포맷
function fmtField(el) {
  const pos    = el.selectionStart;
  const oldLen = el.value.length;
  const digits  = el.value.replace(/[^0-9]/g, '');
  const formatted = digits ? Number(digits).toLocaleString('ko-KR') : '';
  el.value = formatted;
  el.selectionStart = el.selectionEnd = Math.max(0, pos + (formatted.length - oldLen));
}
// 부호(-) 허용 쉼표 포맷 — 반품·할인·차감 입력용. '-'만 입력된 중간 상태는 유지
function fmtSignedField(el) {
  const pos    = el.selectionStart;
  const oldLen = el.value.length;
  const neg    = el.value.trim().startsWith('-') || el.value.trim().startsWith('−');
  const digits = el.value.replace(/[^0-9]/g, '');
  const formatted = digits ? (neg ? '-' : '') + Number(digits).toLocaleString('ko-KR') : (neg ? '-' : '');
  el.value = formatted;
  el.selectionStart = el.selectionEnd = Math.max(0, pos + (formatted.length - oldLen));
}
function parseSignedNum(str) {
  const s = String(str || '').trim();
  const n = Number(s.replace(/[^0-9]/g, '')) || 0;
  return ((s.startsWith('-') || s.startsWith('−')) ? -n : n) || 0;
}
function toggleLineSign(idx, field) {
  txLineItems[idx][field] = -(txLineItems[idx][field] || 0);
  const line = txLineItems[idx];
  line.amount = line.quantity * line.unitPrice;
  line.tax    = line.taxExempt ? 0 : Math.round(line.amount * 0.1);
  renderLineItems();
}
function onNumInput(el) {
  fmtField(el);
  recalcTax();
}
// 세전 연봉 입력 → 세전 월급 동기화
function onSalaryInput(el) {
  fmtField(el);
  const annual = parseNum('ti-salary');
  const m = document.getElementById('ti-msalary');
  if (m) m.value = annual ? Math.round(annual / 12).toLocaleString('ko-KR') : '';
  recalcTax();
}
// 세전 월급 입력 → 세전 연봉 동기화
function onMonthlyInput(el) {
  fmtField(el);
  const monthly = parseNum('ti-msalary');
  const s = document.getElementById('ti-salary');
  if (s) s.value = monthly ? Math.round(monthly * 12).toLocaleString('ko-KR') : '';
  recalcTax();
}
function parseNum(id) {
  const v = document.getElementById(id)?.value || '';
  return parseInt(v.replace(/[^0-9]/g, '')) || 0;
}
function parseNumNull(id) {
  const v = (document.getElementById(id)?.value || '').replace(/[^0-9]/g, '');
  return v ? parseInt(v) : null;
}
function numFmt(n) { return n ? Math.round(n).toLocaleString('ko-KR') : ''; }

// ── 분개장 (복식부기 자동분개) ──────────────────────────────
let journalFilter = { from: '', to: '', type: 'all' };
let _htFilter     = { from: '', to: '', q: '', showAll: false };

function _settleAccount(method, type) {
  switch (method) {
    case '계좌이체': return '보통예금';
    case '카드':     return type === '매출' ? '외상매출금' : '미지급금';
    case '어음':     return type === '매출' ? '받을어음' : '지급어음';
    case '현금':     return '현금';
    default:         return '현금';
  }
}
function _purchaseAccount(cat) {
  switch (cat) {
    case '매입(상품)':   return '상품';
    case '매입(원재료)': return '원재료';
    case '매입(경비)':   return '소모품비';
    case '매입(기타)':   return '기타자산';
    default:             return '매입';
  }
}
// 거래내역 1건 → 차변/대변 복식부기 분개
function txToJournal(t) {
  const amount = t.items.reduce((s, i) => s + (i.amount || 0), 0);
  const tax    = t.items.reduce((s, i) => s + (i.tax || 0), 0);
  const total  = amount + tax;
  const method = t.isPaid ? (t.paidMethod || t.paymentMethod || '현금') : t.paymentMethod;
  const debit = [], credit = [];
  if (t.type === '매출') {
    debit.push({ account: t.isPaid ? _settleAccount(method, '매출') : '외상매출금', amount: total });
    credit.push({ account: '매출', amount });
    if (tax > 0) credit.push({ account: '부가세예수금', amount: tax });
  } else {
    debit.push({ account: _purchaseAccount(t.accountCategory), amount });
    if (tax > 0) debit.push({ account: '부가세대급금', amount: tax });
    credit.push({ account: t.isPaid ? _settleAccount(method, '매입') : '외상매입금', amount: total });
  }
  return { debit, credit, amount, tax, total };
}

function setJournalFilter(key, val) { journalFilter[key] = val; render('journal'); }

function getJournalTxs() {
  let txs = transactions.filter(t => t.date && t.items && t.items.length);
  if (journalFilter.type !== 'all') txs = txs.filter(t => t.type === journalFilter.type);
  if (journalFilter.from) txs = txs.filter(t => t.date >= journalFilter.from);
  if (journalFilter.to)   txs = txs.filter(t => t.date <= journalFilter.to);
  return [...txs].sort((a, b) => a.date.localeCompare(b.date));
}

function renderJournal(el) {
  const txs = getJournalTxs();

  let totalDebit = 0, totalCredit = 0;
  const acct = {};
  const addAcct = (name, side, v) => { (acct[name] = acct[name] || { d: 0, c: 0 })[side] += v; };

  const bodyRows = txs.map(t => {
    const v = vendors.find(x => x.id === t.vendorId);
    const vname = v ? v.companyName : '-';
    const j = txToJournal(t);
    j.debit.forEach(d => { totalDebit += d.amount; addAcct(d.account, 'd', d.amount); });
    j.credit.forEach(c => { totalCredit += c.amount; addAcct(c.account, 'c', c.amount); });
    const n = Math.max(j.debit.length, j.credit.length);
    let rows = '';
    for (let i = 0; i < n; i++) {
      const d = j.debit[i], c = j.credit[i];
      rows += `<tr style="${i === 0 ? 'border-top:1px solid var(--gray-200)' : ''}">
        <td style="white-space:nowrap;color:var(--gray-500)">${i === 0 ? t.date : ''}</td>
        <td>${i === 0 ? `<span class="badge badge-${t.type === '매출' ? 'sales' : 'purchase'}">${t.type}</span> ${vname}` : ''}</td>
        <td>${d ? d.account : ''}</td>
        <td style="text-align:right">${d ? fmt(d.amount) : ''}</td>
        <td>${c ? c.account : ''}</td>
        <td style="text-align:right">${c ? fmt(c.amount) : ''}</td>
      </tr>`;
    }
    return rows;
  }).join('');

  const balanced = totalDebit === totalCredit;
  const acctRows = Object.keys(acct).sort().map(name => `<tr>
    <td>${name}</td>
    <td style="text-align:right">${acct[name].d ? fmt(acct[name].d) : '-'}</td>
    <td style="text-align:right">${acct[name].c ? fmt(acct[name].c) : '-'}</td>
  </tr>`).join('');

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">⚖️ 분개장 (복식부기)</div>
        <div class="page-subtitle">거래 내역을 차변/대변 복식부기 분개로 자동 변환합니다</div>
      </div>
      <button class="btn btn-primary btn-sm" onclick="downloadJournalExcel()">⬇ 엑셀 다운로드</button>
    </div>

    <div class="filter-bar">
      <select class="form-control" style="max-width:140px" onchange="setJournalFilter('type', this.value)">
        <option value="all" ${journalFilter.type==='all'?'selected':''}>전체</option>
        <option value="매출" ${journalFilter.type==='매출'?'selected':''}>매출만</option>
        <option value="매입" ${journalFilter.type==='매입'?'selected':''}>매입만</option>
      </select>
      <input type="date" class="form-control" style="max-width:160px" value="${journalFilter.from}" onchange="setJournalFilter('from', this.value)">
      <span style="color:var(--gray-400)">~</span>
      <input type="date" class="form-control" style="max-width:160px" value="${journalFilter.to}" onchange="setJournalFilter('to', this.value)">
      ${(journalFilter.from||journalFilter.to||journalFilter.type!=='all') ? `<button class="btn btn-ghost btn-sm" onclick="journalFilter={from:'',to:'',type:'all'};render('journal')">초기화</button>` : ''}
    </div>

    ${txs.length === 0 ? `<div class="empty-state"><div class="empty-icon">⚖️</div><div>표시할 거래가 없습니다. 거래 내역을 먼저 등록해주세요.</div></div>` : `
    <div class="table-wrapper" style="margin-bottom:16px">
      <table data-sort-id="journal">
        <thead><tr>
          <th>날짜</th><th>적요</th>
          <th>차변 계정</th><th style="text-align:right">차변 금액</th>
          <th>대변 계정</th><th style="text-align:right">대변 금액</th>
        </tr></thead>
        <tbody>${bodyRows}</tbody>
        <tfoot>
          <tr style="background:var(--gray-50);border-top:2px solid var(--gray-300);font-weight:700">
            <td colspan="2">합계</td>
            <td></td><td style="text-align:right">${fmt(totalDebit)}</td>
            <td></td><td style="text-align:right">${fmt(totalCredit)}</td>
          </tr>
        </tfoot>
      </table>
    </div>

    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:${balanced?'var(--success-light)':'var(--danger-light)'};border-radius:var(--radius);padding:12px 16px;margin-bottom:16px;font-weight:600;color:${balanced?'var(--success)':'var(--danger)'}">
      ${balanced ? '✓ 차변 합계 = 대변 합계 (대차평형 일치)' : '⚠ 차변/대변 불일치 — 데이터를 확인하세요'} · 차변 ${fmt(totalDebit)}원 / 대변 ${fmt(totalCredit)}원
    </div>

    <div class="card">
      <div class="card-title" style="margin-bottom:10px">계정과목별 합계 (합계시산표)</div>
      <div class="table-wrapper">
        <table>
          <thead><tr><th>계정과목</th><th style="text-align:right">차변 합계</th><th style="text-align:right">대변 합계</th></tr></thead>
          <tbody>${acctRows}</tbody>
          <tfoot><tr style="background:var(--gray-50);font-weight:700">
            <td>합계</td><td style="text-align:right">${fmt(totalDebit)}</td><td style="text-align:right">${fmt(totalCredit)}</td>
          </tr></tfoot>
        </table>
      </div>
    </div>`}

    <div style="font-size:12px;color:var(--gray-500);background:var(--gray-50);border-radius:var(--radius);padding:12px 16px;margin-top:16px;line-height:1.7">
      💡 자동분개 기준 — 매출: (결제완료) 결제수단별 자산계정 / (미결제) 외상매출금 ÷ 대변 매출·부가세예수금. 매입: 차변 계정과목·부가세대급금 ÷ (결제완료) 결제수단별 / (미결제) 외상매입금. 실제 신고 시에는 세무사 검토가 필요합니다.
    </div>`;
}

function downloadJournalExcel() {
  if (!xlsxCheck()) return;
  const txs = getJournalTxs();
  if (!txs.length) { alert('다운로드할 거래가 없습니다.'); return; }

  const header = ['날짜','적요','차변 계정','차변 금액','대변 계정','대변 금액'];
  const rows = [];
  let td = 0, tc = 0;
  txs.forEach(t => {
    const v = vendors.find(x => x.id === t.vendorId);
    const vname = v ? v.companyName : '';
    const j = txToJournal(t);
    const n = Math.max(j.debit.length, j.credit.length);
    for (let i = 0; i < n; i++) {
      const d = j.debit[i], c = j.credit[i];
      rows.push([
        i === 0 ? t.date : '', i === 0 ? `${t.type} ${vname}` : '',
        d ? d.account : '', d ? d.amount : '',
        c ? c.account : '', c ? c.amount : '',
      ]);
      if (d) td += d.amount;
      if (c) tc += c.amount;
    }
  });
  rows.push(['합계', '', '', td, '', tc]);

  const ws = XLSX.utils.aoa_to_sheet([[`■ 분개장 (${today()} 다운로드)`], [], header, ...rows]);
  ws['!cols'] = [12, 24, 14, 14, 14, 14].map(w => ({ wch: w }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '분개장');
  xlsxSave(wb, '분개장');
}

let _taxAIText = '';

// 부가세 예상 (일반과세자 반기 신고 기준) — 매출세액 − 매입세액
function vatEstimateHtml() {
  const year = new Date().getFullYear();
  const halves = [
    { label: `1기 (1~6월)`,  start: `${year}-01-01`, end: `${year}-06-30`, due: `${year}-07-25 신고·납부` },
    { label: `2기 (7~12월)`, start: `${year}-07-01`, end: `${year}-12-31`, due: `${year + 1}-01-25 신고·납부` },
  ];
  const cells = halves.map(h => {
    let salesVat = 0, purchVat = 0;
    transactions.forEach(t => {
      if (t.date < h.start || t.date > h.end) return;
      if ((t.accountCategory || '').startsWith('세금납부')) return;
      const vat = t.items.reduce((s, i) => s + (i.tax || 0), 0);
      if (t.type === '매출') salesVat += vat; else purchVat += vat;
    });
    const pay = salesVat - purchVat;
    return `<div style="flex:1;min-width:220px;border:1px solid var(--gray-200);border-radius:8px;padding:12px 14px">
      <div style="font-size:13px;font-weight:700;margin-bottom:8px">${h.label} <span style="font-size:11px;font-weight:400;color:var(--gray-400)">${h.due}</span></div>
      <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:3px"><span style="color:var(--gray-500)">매출세액</span><span>${fmt(salesVat)}원</span></div>
      <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:6px"><span style="color:var(--gray-500)">매입세액 (공제)</span><span>− ${fmt(purchVat)}원</span></div>
      <div style="display:flex;justify-content:space-between;font-weight:700;border-top:1px solid var(--gray-200);padding-top:6px">
        <span>${pay >= 0 ? '예상 납부액' : '예상 환급액'}</span>
        <span style="color:${pay >= 0 ? '#dc2626' : '#16a34a'}">${fmt(Math.abs(pay))}원</span>
      </div>
    </div>`;
  }).join('');
  return `
    <div class="card" style="margin-bottom:16px">
      <div style="font-size:13px;font-weight:700;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">🧾 부가세 예상 (${year}년 · 일반과세자 기준)</div>
      <div style="display:flex;gap:12px;flex-wrap:wrap">${cells}</div>
      <div style="font-size:11px;color:var(--gray-400);margin-top:8px">장부에 입력된 세액 기준 추정치입니다. 신용카드 매출 세액공제 등은 미반영이니 실제 신고액과 다를 수 있습니다.</div>
    </div>`;
}

function renderTaxPage(el) {
  const settings = loadTaxSettings();
  const salary0 = settings.salary || 52000000;
  const est0 = calcInsuranceEstimate(salary0);
  const fmtN = n => Math.abs(Math.round(n)).toLocaleString('ko-KR');

  const misc = settings.misc || {};
  const autoExp = getConfirmedExpenseByCategory();   // 사업비 후보에서 반영된 카드경비 (계정별 합계)
  const ni = (id, val, ph) => `<input type="text" inputmode="numeric" id="${id}" class="form-control" value="${numFmt(val)}" placeholder="${ph||'0'}" oninput="onNumInput(this)" style="text-align:right">`;
  const autoHint = k => autoExp[k] > 0 ? `<span style="font-size:11px;font-weight:600;color:var(--primary)"> · 카드 ${autoExp[k].toLocaleString('ko-KR')}원 자동</span>` : '';

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">💰 세금 분석</div>
        <div class="page-subtitle">${new Date().getFullYear()}년 예상 세금 · 입력값 기준 실시간 추산</div>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-ghost btn-sm" onclick="exportTaxToAI()">🤖 AI 분석 요청</button>
        <button class="btn btn-primary btn-sm" onclick="saveTaxInputs()">💾 설정 저장</button>
      </div>
    </div>

    ${vatEstimateHtml()}

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">
      <!-- 근로소득 -->
      <div class="card">
        <div style="font-size:13px;font-weight:700;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">👔 근로소득</div>
        <div style="display:flex;flex-direction:column;gap:10px">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <div class="form-group">
              <label>세전 연봉</label>
              <input type="text" inputmode="numeric" id="ti-salary" class="form-control" value="${numFmt(salary0)}" placeholder="0" oninput="onSalaryInput(this)" style="text-align:right">
            </div>
            <div class="form-group">
              <label>세전 월급 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">(연봉÷12)</span></label>
              <input type="text" inputmode="numeric" id="ti-msalary" class="form-control" value="${numFmt(Math.round(salary0/12))}" placeholder="0" oninput="onMonthlyInput(this)" style="text-align:right">
            </div>
          </div>
          <div class="form-group">
            <label>원천징수 소득세 (연간) <span style="font-size:11px;font-weight:400;color:var(--gray-500)">급여명세서 소득세 합산</span></label>
            ${ni('ti-withheld', settings.withheld, '0 (모르면 자동추산)')}
          </div>
          <div style="font-size:12px;font-weight:600;color:var(--gray-500)">4대보험 연간 납부액 (빈칸 = 자동추산)</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <div class="form-group"><label>국민연금</label>${ni('ti-pension', settings.pension, fmtN(est0.pension)+' 추산')}</div>
            <div class="form-group"><label>건강보험</label>${ni('ti-health', settings.health, fmtN(est0.health)+' 추산')}</div>
            <div class="form-group"><label>장기요양</label>${ni('ti-ltc', settings.ltc, fmtN(est0.ltc)+' 추산')}</div>
            <div class="form-group"><label>고용보험</label>${ni('ti-employment', settings.employment, fmtN(est0.employment)+' 추산')}</div>
          </div>
        </div>
      </div>

      <!-- 소득공제 -->
      <div class="card">
        <div style="font-size:13px;font-weight:700;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">🧾 공제 항목</div>
        <div style="display:flex;flex-direction:column;gap:10px">
          <div class="form-group">
            <label>부양가족 수 (본인 제외)</label>
            <input type="number" id="ti-dependents" class="form-control" value="${settings.dependents||0}" min="0" oninput="recalcTax()">
          </div>
          <div style="font-size:12px;font-weight:600;color:var(--gray-500)">신용카드 소득공제 — 순수 개인소비만 (사업 매입 제외)</div>
          <div class="form-group">
            <label>신용카드 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">(15%)</span></label>
            ${ni('ti-creditcard', settings.creditCard)}
          </div>
          <div class="form-group">
            <label>체크카드 + 현금영수증 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">(30%)</span></label>
            ${ni('ti-debitcash', settings.debitCash)}
          </div>
          <div style="font-size:12px;font-weight:600;color:var(--gray-500)">연금 세액공제</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <div class="form-group"><label>연금저축 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">(한도 400만)</span></label>${ni('ti-pensionsavings', settings.pensionSavings)}</div>
            <div class="form-group"><label>IRP <span style="font-size:11px;font-weight:400;color:var(--gray-500)">(합산 700만)</span></label>${ni('ti-irp', settings.irp)}</div>
          </div>
          <div class="form-group">
            <label>창업중소기업 세액감면</label>
            <select id="ti-startup" class="form-control" onchange="recalcTax()">
              <option value="true"  ${settings.startupReduction !== false ? 'selected':''}>적용 (50% 감면)</option>
              <option value="false" ${settings.startupReduction === false  ? 'selected':''}>미적용</option>
            </select>
          </div>
        </div>
      </div>
    </div>

    <!-- 월급 명세 (추산) -->
    <div class="card" style="margin-bottom:16px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">
        <div style="font-size:13px;font-weight:700">📄 월급 명세 (추산) <span style="font-size:11px;font-weight:400;color:var(--gray-500)">— 세전 연봉·월급 입력 시 4대보험·세후 월급 자동 계산</span></div>
        <button class="btn btn-ghost btn-sm" onclick="showPayslipMethod()">계산방법보기</button>
      </div>
      <div id="payslip-box"></div>
    </div>

    <!-- 기타 사업경비 -->
    <div class="card" style="margin-bottom:16px">
      <div style="font-size:13px;font-weight:700;margin-bottom:4px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">
        🧾 기타 사업경비 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">— 카드 자동합계(파란색) + 수동 추가입력. 둘을 합쳐 사업소득에서 차감</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:12px">
        <div class="form-group">
          <label>접대비 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">거래처 식대·선물</span>${autoHint('접대비')}</label>
          ${ni('ti-misc-접대비', misc['접대비'])}
        </div>
        <div class="form-group">
          <label>차량유지비 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">유류·수리·보험</span>${autoHint('차량유지비')}</label>
          ${ni('ti-misc-차량유지비', misc['차량유지비'])}
        </div>
        <div class="form-group">
          <label>통신비 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">GPT·인터넷·통신</span>${autoHint('통신비')}</label>
          ${ni('ti-misc-통신비', misc['통신비'])}
        </div>
        <div class="form-group">
          <label>비품구입 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">컴퓨터·사무용품</span>${autoHint('비품구입')}</label>
          ${ni('ti-misc-비품구입', misc['비품구입'])}
        </div>
        <div class="form-group">
          <label>복리후생비 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">축의금·경조사</span>${autoHint('복리후생비')}</label>
          ${ni('ti-misc-복리후생비', misc['복리후생비'])}
        </div>
        <div class="form-group">
          <label>기타경비 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">그 외 잡비</span>${autoHint('기타경비')}</label>
          ${ni('ti-misc-기타경비', misc['기타경비'])}
        </div>
      </div>
      <div id="misc-total" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--gray-200);font-size:13px;text-align:right;color:var(--gray-500)">소계: <strong style="color:var(--gray-900)">₩0</strong></div>
    </div>

    <div id="tax-results"></div>`;

  recalcTax();
}

function recalcTax() {
  const el = document.getElementById('tax-results');
  if (!el) return;

  const salary     = parseNum('ti-salary') || 52000000;
  const withheld   = parseNum('ti-withheld');
  const dependents = parseInt(document.getElementById('ti-dependents')?.value) || 0;
  const creditCard = parseNum('ti-creditcard');
  const debitCash  = parseNum('ti-debitcash');
  const pensionSavings = parseNum('ti-pensionsavings');
  const irp        = parseNum('ti-irp');
  const startupReduction = document.getElementById('ti-startup')?.value !== 'false';

  const MISC_KEYS = ['접대비','차량유지비','통신비','비품구입','복리후생비','기타경비'];
  const autoExpense = getConfirmedExpenseByCategory();          // 사업비 후보 반영분
  const autoTotal   = MISC_KEYS.reduce((s, k) => s + (autoExpense[k] || 0), 0);
  const manualTotal = MISC_KEYS.reduce((s, k) => s + parseNum('ti-misc-' + k), 0);
  const miscTotal   = autoTotal + manualTotal;                  // 자동 + 수동
  const miscEl = document.getElementById('misc-total');
  if (miscEl) {
    const autoLine = autoTotal > 0 ? `<span style="color:var(--gray-500)">카드자동 ₩${autoTotal.toLocaleString('ko-KR')} + 수동 ₩${manualTotal.toLocaleString('ko-KR')} = </span>` : '';
    miscEl.innerHTML = `소계: ${autoLine}<strong style="color:${miscTotal>0?'var(--danger)':'var(--gray-900)'}">${miscTotal>0?'-':''} ₩${miscTotal.toLocaleString('ko-KR')}</strong>`;
  }

  const est  = calcInsuranceEstimate(salary);
  const pension    = parseNumNull('ti-pension')    ?? est.pension;
  const health     = parseNumNull('ti-health')     ?? est.health;
  const ltc        = parseNumNull('ti-ltc')        ?? est.ltc;
  const employment = parseNumNull('ti-employment') ?? est.employment;
  const totalIns   = pension + health + ltc + employment;

  const year = new Date().getFullYear();
  const fmtW = n => (n < 0 ? '-' : '') + '₩' + Math.abs(Math.round(n)).toLocaleString('ko-KR');
  const dueBg  = n => n >= 0 ? 'color:var(--danger)' : 'color:var(--success)';
  const dueStr = n => n >= 0 ? fmtW(n) : '환급 ' + fmtW(Math.abs(n));

  // 4대보험 자동추산 placeholder 실시간 갱신
  const phN = n => Math.round(n).toLocaleString('ko-KR') + ' 추산';
  const setPh = (id, v) => { const e = document.getElementById(id); if (e) e.placeholder = phN(v); };
  setPh('ti-pension', est.pension); setPh('ti-health', est.health);
  setPh('ti-ltc', est.ltc);         setPh('ti-employment', est.employment);

  // 월급 명세 (지급/공제/실수령) 추산
  const pbox = document.getElementById('payslip-box');
  if (pbox) {
    const ps = calcMonthlyPayslip(salary, {
      pension: parseNumNull('ti-pension'), health: parseNumNull('ti-health'),
      ltc: parseNumNull('ti-ltc'), employment: parseNumNull('ti-employment'),
      dependents,
    });
    const row = (label, val, color) => `<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--gray-100)"><span style="color:var(--gray-500)">${label}</span><span style="${color||''}">${fmtW(val)}</span></div>`;
    const deductRate = ps.gross > 0 ? (ps.deductM / ps.gross * 100).toFixed(1) : '0.0';
    const taxHint = '자동추산 · 누진세율';
    pbox.innerHTML = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:12px">
        <div>
          <div style="font-size:12px;font-weight:700;color:var(--gray-500);margin-bottom:4px">지급</div>
          ${row('세전 월급 (지급총액)', ps.gross)}
          <div style="display:flex;justify-content:space-between;padding:8px 0;font-weight:700"><span>지급총액</span><span>${fmtW(ps.gross)}</span></div>
        </div>
        <div>
          <div style="font-size:12px;font-weight:700;color:var(--gray-500);margin-bottom:4px">공제</div>
          <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--gray-100)"><span style="color:var(--gray-500)">소득세 <span style="font-size:10px;color:var(--gray-400)">(${taxHint})</span></span><span style="color:var(--danger)">${fmtW(ps.incomeTaxM)}</span></div>
          ${row('주민세 (지방소득세)', ps.localTaxM, 'color:var(--danger)')}
          ${row('국민연금', ps.pensionM, 'color:var(--danger)')}
          ${row('건강보험', ps.healthM, 'color:var(--danger)')}
          ${row('장기요양보험', ps.ltcM, 'color:var(--danger)')}
          ${row('고용보험', ps.employmentM, 'color:var(--danger)')}
          <div style="display:flex;justify-content:space-between;padding:8px 0;font-weight:700"><span>공제총액 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">(공제율 ${deductRate}%)</span></span><span style="color:var(--danger)">${fmtW(ps.deductM)}</span></div>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;background:var(--primary-light);border-radius:var(--radius);padding:12px 16px;margin-top:12px">
        <span style="font-weight:700;color:var(--primary)">세후 월급 (실수령액)</span>
        <span style="font-weight:700;font-size:18px;color:var(--primary)">${fmtW(ps.net)}</span>
      </div>
      <div style="font-size:11px;color:var(--gray-500);margin-top:8px">소득세는 입력한 연봉 기준으로 근로소득공제·인적공제·국민연금공제를 반영한 누진세율(6~45%)로 자동 추산하며, 연봉을 바꾸면 함께 변합니다. 4대보험은 위 칸에 직접 입력하면 그 값이 우선 적용됩니다. (위 '원천징수 소득세(연간)' 칸은 연말정산 기납부세액용으로, 월급 명세에는 영향을 주지 않습니다.)</div>`;
  }

  const earnedDed    = calcEarnedIncomeDeduction(salary);
  const earnedIncome = salary - earnedDed;
  const dependentsDed = (1 + dependents) * 1500000;
  const cardDed = calcCardDeduction(salary, creditCard, debitCash);
  const totalDed = dependentsDed + totalIns + cardDed;

  const { bizSummary, totalSales, totalPurchase } = getAllBizIncome();
  const bizIncome = Math.max(0, totalSales - totalPurchase - miscTotal);

  const totalIncome   = earnedIncome + bizIncome;
  const taxableIncome = Math.max(0, totalIncome - totalDed);
  const grossTax      = calcIncomeTax(taxableIncome);

  const pensionCredit = calcPensionSavingsCredit(salary, pensionSavings, irp);
  const earnedRatio   = totalIncome > 0 ? earnedIncome / totalIncome : 1;
  const earnedTaxPart = Math.round(grossTax * earnedRatio);
  const bizTaxPart    = grossTax - earnedTaxPart;
  const earnedCredit  = calcEarnedIncomeCredit(salary, earnedTaxPart);
  const startupCredit = startupReduction ? Math.round(bizTaxPart * 0.5) : 0;
  const finalTax      = Math.max(0, grossTax - earnedCredit - startupCredit - pensionCredit);
  const localTax      = Math.round(finalTax * 0.1);
  const totalTaxDue   = finalTax + localTax;
  const netDue        = totalTaxDue - withheld;

  // (3) 예상 절세액: 기타 사업경비가 없을 때 대비 줄어든 세금
  const bizIncomeNoMisc   = Math.max(0, totalSales - totalPurchase);
  const totalIncomeNoMisc = earnedIncome + bizIncomeNoMisc;
  const taxableNoMisc     = Math.max(0, totalIncomeNoMisc - totalDed);
  const grossTaxNoMisc    = calcIncomeTax(taxableNoMisc);
  const earnedRatioNo     = totalIncomeNoMisc > 0 ? earnedIncome / totalIncomeNoMisc : 1;
  const earnedTaxPartNo   = Math.round(grossTaxNoMisc * earnedRatioNo);
  const bizTaxPartNo      = grossTaxNoMisc - earnedTaxPartNo;
  const earnedCreditNo    = calcEarnedIncomeCredit(salary, earnedTaxPartNo);
  const startupCreditNo   = startupReduction ? Math.round(bizTaxPartNo * 0.5) : 0;
  const finalTaxNo        = Math.max(0, grossTaxNoMisc - earnedCreditNo - startupCreditNo - pensionCredit);
  const totalTaxDueNo     = finalTaxNo + Math.round(finalTaxNo * 0.1);
  const taxSaving         = Math.max(0, totalTaxDueNo - totalTaxDue);

  const vatData = getAllBizVat();
  const h1Total = vatData.reduce((s, b) => s + b.h1.due, 0);
  const h2Total = vatData.reduce((s, b) => s + b.h2.due, 0);

  const TAX_BRACKETS = [
    { range: '1,400만원 이하',    rate: '6%',  ded: '-',        limit: 14000000   },
    { range: '1,400~5,000만원',   rate: '15%', ded: '126만원',  limit: 50000000   },
    { range: '5,000~8,800만원',   rate: '24%', ded: '576만원',  limit: 88000000   },
    { range: '8,800만~1.5억원',   rate: '35%', ded: '1,544만원',limit: 150000000  },
    { range: '1.5억~3억원',       rate: '38%', ded: '1,994만원',limit: 300000000  },
    { range: '3억~5억원',         rate: '40%', ded: '2,594만원',limit: 500000000  },
    { range: '5억~10억원',        rate: '42%', ded: '3,594만원',limit: 1000000000 },
    { range: '10억원 초과',       rate: '45%', ded: '6,594만원',limit: Infinity   },
  ];
  const curIdx = TAX_BRACKETS.findIndex(b => taxableIncome <= b.limit);

  el.innerHTML = `
    <div style="font-size:15px;font-weight:700;margin-bottom:12px">📋 부가세 (VAT)</div>
    <div class="table-wrapper" style="margin-bottom:24px">
      <table>
        <thead><tr>
          <th>사업체</th>
          <th style="text-align:right">상반기 (1~6월)</th>
          <th style="text-align:right">하반기 (7~12월)</th>
          <th style="text-align:right">연간 합계</th>
        </tr></thead>
        <tbody>
          ${vatData.map(b => `<tr>
            <td style="font-weight:600">${b.name}</td>
            <td style="text-align:right">
              <div style="font-weight:600;${dueBg(b.h1.due)}">${dueStr(b.h1.due)}</div>
              <div style="font-size:11px;color:var(--gray-500)">매출세 ${b.h1.sales.toLocaleString()} / 매입세 ${b.h1.purchase.toLocaleString()}</div>
            </td>
            <td style="text-align:right">
              <div style="font-weight:600;${dueBg(b.h2.due)}">${dueStr(b.h2.due)}</div>
              <div style="font-size:11px;color:var(--gray-500)">매출세 ${b.h2.sales.toLocaleString()} / 매입세 ${b.h2.purchase.toLocaleString()}</div>
            </td>
            <td style="text-align:right;font-weight:700;font-size:15px;${dueBg(b.h1.due+b.h2.due)}">${dueStr(b.h1.due+b.h2.due)}</td>
          </tr>`).join('')}
          ${vatData.length > 1 ? `<tr style="background:var(--gray-50);border-top:2px solid var(--gray-200)">
            <td style="font-weight:700">합계</td>
            <td style="text-align:right;font-weight:700;${dueBg(h1Total)}">${dueStr(h1Total)}</td>
            <td style="text-align:right;font-weight:700;${dueBg(h2Total)}">${dueStr(h2Total)}</td>
            <td style="text-align:right;font-weight:700;font-size:15px;${dueBg(h1Total+h2Total)}">${dueStr(h1Total+h2Total)}</td>
          </tr>` : ''}
        </tbody>
      </table>
    </div>

    <div style="font-size:15px;font-weight:700;margin-bottom:12px">📊 종합소득세</div>
    ${miscTotal > 0 ? (taxSaving > 0 ? `<div style="display:flex;align-items:center;justify-content:space-between;background:var(--success-light);border:1px solid #bbf7d0;border-radius:var(--radius);padding:12px 16px;margin-bottom:16px">
      <div>
        <div style="font-weight:700;color:var(--success)">💰 기타 사업경비로 줄어든 세금 (추정)</div>
        <div style="font-size:11.5px;color:var(--gray-500);margin-top:2px">경비 ${fmtW(miscTotal)} 반영 시 · 소득세+지방세 기준${startupReduction?' · 창업감면 반영':''}</div>
      </div>
      <div style="font-size:20px;font-weight:700;color:var(--success)">-${fmtW(taxSaving)}</div>
    </div>` : `<div style="background:var(--gray-50);border-radius:var(--radius);padding:12px 16px;margin-bottom:16px;font-size:12px;color:var(--gray-500)">
      💡 경비 ${fmtW(miscTotal)}를 반영했지만 <b>사업소득금액이 이미 0원</b>이라 추가 절세 효과가 없습니다. (사업 매출이 경비보다 커야 절세로 이어집니다)
    </div>`) : ''}
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">
      <div class="card">
        <div style="font-size:13px;font-weight:700;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">👔 근로소득</div>
        <div style="font-size:13px;display:flex;flex-direction:column;gap:6px">
          <div style="display:flex;justify-content:space-between"><span style="color:var(--gray-500)">세전 연봉</span><span>${fmtW(salary)}</span></div>
          <div style="display:flex;justify-content:space-between"><span style="color:var(--gray-500)">근로소득공제</span><span style="color:var(--success)">-${fmtW(earnedDed)}</span></div>
          <div style="display:flex;justify-content:space-between;border-top:1px solid var(--gray-200);padding-top:6px;font-weight:600"><span>근로소득금액</span><span>${fmtW(earnedIncome)}</span></div>
        </div>
      </div>
      <div class="card">
        <div style="font-size:13px;font-weight:700;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">🏢 사업소득 (${year}년 누계)</div>
        <div style="font-size:13px;display:flex;flex-direction:column;gap:6px">
          ${bizSummary.map(b => `<div style="font-size:11.5px;color:var(--gray-500)">${b.name}: 매출 ${fmtW(b.sales)} / 매입 ${fmtW(b.purchase)}</div>`).join('')}
          ${miscTotal > 0 ? `<div style="font-size:11.5px;color:var(--gray-500)">기타 사업경비: -${fmtW(miscTotal)}</div>` : ''}
          <div style="display:flex;justify-content:space-between;border-top:1px solid var(--gray-200);padding-top:6px;font-weight:600"><span>사업소득금액</span><span>${fmtW(bizIncome)}</span></div>
        </div>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:3fr 2fr;gap:16px;margin-bottom:20px">
      <div class="card">
        <div style="font-size:13px;font-weight:700;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--gray-200)">세액 계산 상세</div>
        <div style="font-size:13px;display:flex;flex-direction:column;gap:7px">
          <div style="display:flex;justify-content:space-between"><span style="color:var(--gray-500)">종합소득금액 (근로+사업)</span><span style="font-weight:600">${fmtW(totalIncome)}</span></div>
          <div style="font-size:12px;font-weight:600;color:var(--gray-500);margin-top:2px">소득공제</div>
          <div style="display:flex;justify-content:space-between;padding-left:10px"><span style="color:var(--gray-500)">인적공제 (본인${dependents?'+부양가족'+dependents+'명':''})</span><span style="color:var(--success)">-${fmtW(dependentsDed)}</span></div>
          <div style="display:flex;justify-content:space-between;padding-left:10px">
            <span style="color:var(--gray-500)">4대보험 <span style="font-size:11px">(국민연금 ${fmtW(pension)} + 건강 ${fmtW(health)} + 장기 ${fmtW(ltc)} + 고용 ${fmtW(employment)})</span></span>
            <span style="color:var(--success)">-${fmtW(totalIns)}</span>
          </div>
          ${cardDed > 0 ? `<div style="display:flex;justify-content:space-between;padding-left:10px"><span style="color:var(--gray-500)">신용카드 소득공제</span><span style="color:var(--success)">-${fmtW(cardDed)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;border-top:1px solid var(--gray-200);padding-top:7px;font-weight:700"><span>과세표준</span><span style="font-size:14px">${fmtW(taxableIncome)}</span></div>
          <div style="display:flex;justify-content:space-between;background:var(--primary-light);padding:6px 10px;border-radius:4px">
            <span style="color:var(--primary);font-size:12px">적용 세율 구간</span>
            <span style="color:var(--primary);font-weight:700">${TAX_BRACKETS[curIdx]?.range} · ${TAX_BRACKETS[curIdx]?.rate}</span>
          </div>
          <div style="display:flex;justify-content:space-between"><span style="color:var(--gray-500)">산출세액</span><span style="font-weight:600">${fmtW(grossTax)}</span></div>
          <div style="font-size:12px;font-weight:600;color:var(--gray-500);margin-top:2px">세액공제</div>
          <div style="display:flex;justify-content:space-between;padding-left:10px"><span style="color:var(--gray-500)">근로소득세액공제</span><span style="color:var(--success)">-${fmtW(earnedCredit)}</span></div>
          ${startupReduction ? `<div style="display:flex;justify-content:space-between;padding-left:10px"><span style="color:var(--gray-500)">창업중소기업 감면 (50%)</span><span style="color:var(--success)">-${fmtW(startupCredit)}</span></div>` : ''}
          ${pensionCredit > 0 ? `<div style="display:flex;justify-content:space-between;padding-left:10px"><span style="color:var(--gray-500)">연금 세액공제</span><span style="color:var(--success)">-${fmtW(pensionCredit)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;border-top:2px solid var(--gray-300);padding-top:7px;font-weight:700"><span>결정세액 (소득세)</span><span style="color:var(--danger)">${fmtW(finalTax)}</span></div>
          <div style="display:flex;justify-content:space-between"><span style="color:var(--gray-500)">지방소득세 (10%)</span><span style="color:var(--danger)">${fmtW(localTax)}</span></div>
          <div style="display:flex;justify-content:space-between;border-top:1px solid var(--gray-200);padding-top:7px;font-weight:700"><span>소득세 + 지방세 합계</span><span style="font-size:15px;color:var(--danger)">${fmtW(totalTaxDue)}</span></div>
          ${withheld > 0 ? `
          <div style="display:flex;justify-content:space-between"><span style="color:var(--gray-500)">기납부세액 (원천징수)</span><span style="color:var(--success)">-${fmtW(withheld)}</span></div>
          <div style="display:flex;justify-content:space-between;background:${netDue>=0?'var(--danger-light)':'var(--success-light)'};padding:10px 12px;border-radius:var(--radius);margin-top:4px">
            <span style="font-weight:700;color:${netDue>=0?'var(--danger)':'var(--success)'}">${netDue>=0?'추가 납부 예상':'환급 예상'}</span>
            <span style="font-weight:700;font-size:16px;color:${netDue>=0?'var(--danger)':'var(--success)'}">${fmtW(Math.abs(netDue))}</span>
          </div>` : `
          <div style="display:flex;justify-content:space-between;background:var(--danger-light);padding:10px 12px;border-radius:var(--radius);margin-top:4px">
            <span style="font-weight:700;color:var(--danger)">최종 납부 예상</span>
            <span style="font-weight:700;font-size:16px;color:var(--danger)">${fmtW(totalTaxDue)}</span>
          </div>`}
        </div>
      </div>

      <div class="card" style="padding:0;overflow:hidden">
        <div style="font-size:13px;font-weight:700;padding:14px 16px 10px;border-bottom:1px solid var(--gray-200)">종합소득세 세율 구간</div>
        <table style="width:100%;font-size:12px;border-collapse:collapse">
          <thead><tr style="background:var(--gray-50)">
            <th style="padding:7px 10px;text-align:left;color:var(--gray-500);font-size:11px">과세표준</th>
            <th style="padding:7px 8px;text-align:center;color:var(--gray-500);font-size:11px">세율</th>
            <th style="padding:7px 10px;text-align:right;color:var(--gray-500);font-size:11px">누진공제</th>
          </tr></thead>
          <tbody>
            ${TAX_BRACKETS.map((b, i) => `
            <tr style="border-bottom:1px solid var(--gray-100);${i===curIdx?'background:#eff6ff;':''}">
              <td style="padding:7px 10px;${i===curIdx?'font-weight:700;color:var(--primary)':''}">${b.range}${i===curIdx?' ◀':''}</td>
              <td style="padding:7px 8px;text-align:center;font-weight:600;${i===curIdx?'color:var(--primary)':''}">${b.rate}</td>
              <td style="padding:7px 10px;text-align:right;color:var(--gray-500)">${b.ded}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div style="font-size:12px;color:var(--gray-500);background:var(--gray-50);border-radius:var(--radius);padding:12px 16px;line-height:1.7">
      ⚠ 추산값이며 실제 납부액은 세무사 신고 결과와 다를 수 있습니다. 중간예납, 성실신고 등 별도 사항은 반영되지 않습니다.
    </div>`;

  // AI 분석 요청용 텍스트 생성
  const psT = calcMonthlyPayslip(salary, {
    pension: parseNumNull('ti-pension'), health: parseNumNull('ti-health'),
    ltc: parseNumNull('ti-ltc'), employment: parseNumNull('ti-employment'), dependents,
  });
  const won = n => Math.round(n).toLocaleString('ko-KR') + '원';
  const pctT = psT.gross > 0 ? (psT.deductM / psT.gross * 100).toFixed(1) : '0.0';
  _taxAIText = [
    `아래는 개인사업자(겸 근로소득자)의 ${year}년 세금 현황 추산 데이터입니다.`,
    `세무 관점에서 검토해주세요.`,
    ``,
    `[근로소득 / 월급 명세]`,
    `- 세전 연봉: ${won(salary)}`,
    `- 세전 월급: ${won(psT.gross)}`,
    `- 월 공제: 소득세 ${won(psT.incomeTaxM)}, 주민세 ${won(psT.localTaxM)}, 국민연금 ${won(psT.pensionM)}, 건강보험 ${won(psT.healthM)}, 장기요양 ${won(psT.ltcM)}, 고용보험 ${won(psT.employmentM)}`,
    `- 월 공제총액: ${won(psT.deductM)} (공제율 ${pctT}%) / 세후 월급: ${won(psT.net)}`,
    ``,
    `[부가가치세 ${year}년]`,
    ...vatData.map(b => `- ${b.name}: 상반기 ${won(b.h1.due)}, 하반기 ${won(b.h2.due)}, 연간 ${won(b.h1.due + b.h2.due)}`),
    `- 전체 연간 합계: ${won(h1Total + h2Total)}`,
    ``,
    `[종합소득세 ${year}년]`,
    `- 근로소득금액: ${won(earnedIncome)} (세전연봉 ${won(salary)} - 근로소득공제 ${won(earnedDed)})`,
    `- 사업소득금액: ${won(bizIncome)} (매출 ${won(totalSales)} - 매입 ${won(totalPurchase)}${miscTotal > 0 ? ` - 기타경비 ${won(miscTotal)}` : ''})`,
    `- 종합소득금액: ${won(totalIncome)}`,
    `- 소득공제: 인적공제 ${won(dependentsDed)}(본인+부양 ${dependents}명), 4대보험 ${won(totalIns)}${cardDed > 0 ? `, 신용카드 ${won(cardDed)}` : ''}`,
    `- 과세표준: ${won(taxableIncome)} (구간 ${TAX_BRACKETS[curIdx]?.range}, 세율 ${TAX_BRACKETS[curIdx]?.rate})`,
    `- 산출세액: ${won(grossTax)}`,
    `- 세액공제: 근로소득세액공제 ${won(earnedCredit)}${startupReduction ? `, 창업중소기업 50%감면 ${won(startupCredit)}` : ''}${pensionCredit > 0 ? `, 연금세액공제 ${won(pensionCredit)}` : ''}`,
    `- 결정세액(소득세): ${won(finalTax)} + 지방소득세 ${won(localTax)} = ${won(totalTaxDue)}`,
    withheld > 0 ? `- 기납부세액(원천징수): ${won(withheld)} → ${netDue >= 0 ? '추가납부 예상' : '환급 예상'} ${won(Math.abs(netDue))}` : `- 최종 납부 예상: ${won(totalTaxDue)}`,
    miscTotal > 0 ? `- 기타 사업경비 ${won(miscTotal)} 반영 시 절세효과 약 ${won(taxSaving)}` : '',
    `- 연금저축/IRP 납입: ${won(pensionSavings)} / ${won(irp)}`,
    ``,
    `위 데이터 기준으로 (1) 추가로 절세할 수 있는 방법, (2) 놓치고 있는 공제·감면, (3) 주의할 점을 구체적으로 알려주세요.`,
  ].join('\n');
}

function saveTaxInputs() {
  const MISC_KEYS = ['접대비','차량유지비','통신비','비품구입','복리후생비','기타경비'];
  const misc = {};
  MISC_KEYS.forEach(k => { const v = parseNum('ti-misc-' + k); if (v) misc[k] = v; });
  saveTaxSettings({
    salary:          parseNum('ti-salary') || 52000000,
    withheld:        parseNum('ti-withheld'),
    dependents:      parseInt(document.getElementById('ti-dependents')?.value) || 0,
    creditCard:      parseNum('ti-creditcard'),
    debitCash:       parseNum('ti-debitcash'),
    pensionSavings:  parseNum('ti-pensionsavings'),
    irp:             parseNum('ti-irp'),
    startupReduction: document.getElementById('ti-startup')?.value !== 'false',
    pension:         parseNumNull('ti-pension'),
    health:          parseNumNull('ti-health'),
    ltc:             parseNumNull('ti-ltc'),
    employment:      parseNumNull('ti-employment'),
    misc,
  });
  const btn = document.querySelector('[onclick="saveTaxInputs()"]');
  if (btn) { const orig = btn.textContent; btn.textContent = '✓ 저장됨'; setTimeout(() => { btn.textContent = orig; }, 1500); }
}

function exportTaxToAI() {
  if (!_taxAIText) recalcTax();
  const text = _taxAIText || '세금 분석 데이터가 없습니다.';
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  openModal('🤖 AI에게 세금 분석 요청', `
    <div style="display:flex;flex-direction:column;gap:12px">
      <div style="font-size:12px;color:var(--gray-500);line-height:1.6">아래 내용을 복사해 ChatGPT·Gemini에 붙여넣으면 바로 분석해줍니다.<br>버튼을 누르면 <b>자동으로 복사</b>된 뒤 해당 사이트가 열립니다. (붙여넣기: Ctrl/⌘+V)</div>
      <textarea id="ai-export-text" class="form-control" style="height:300px;font-size:12px;line-height:1.5;white-space:pre" readonly>${esc}</textarea>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary btn-sm" onclick="copyTaxAIText(this)">📋 복사하기</button>
        <button class="btn btn-success btn-sm" onclick="openAIChat('chatgpt', this)">💬 ChatGPT 열기</button>
        <button class="btn btn-success btn-sm" onclick="openAIChat('gemini', this)">✨ Gemini 열기</button>
      </div>
    </div>`, true);
}

function _copyText(str) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(str).catch(() => _copyFallback(str));
  }
  return Promise.resolve(_copyFallback(str));
}
function _copyFallback(str) {
  const t = document.getElementById('ai-export-text');
  if (t) { t.focus(); t.select(); try { document.execCommand('copy'); } catch {} }
}
function copyTaxAIText(btn) {
  const t = document.getElementById('ai-export-text');
  _copyText(t ? t.value : _taxAIText).then(() => {
    if (btn) { const o = btn.textContent; btn.textContent = '✓ 복사됨'; setTimeout(() => { btn.textContent = o; }, 1500); }
  });
}
function openAIChat(which, btn) {
  const t = document.getElementById('ai-export-text');
  const text = t ? t.value : _taxAIText;
  _copyText(text);
  if (btn) { const o = btn.textContent; btn.textContent = '✓ 복사됨, 새 탭 열림'; setTimeout(() => { btn.textContent = o; }, 2000); }
  const url = which === 'chatgpt'
    ? 'https://chatgpt.com/?q=' + encodeURIComponent(text)
    : 'https://gemini.google.com/app';
  window.open(url, '_blank');
}

function showPayslipMethod() {
  openModal('월급 명세 계산 방법', `
    <div style="font-size:13px;line-height:1.8;color:var(--gray-700)">
      <p style="margin:0 0 12px"><b>세전 월급 = 세전 연봉 ÷ 12</b> (두 칸은 자동 연동되며, 어느 쪽이든 직접 입력할 수 있습니다.)</p>
      <p style="margin:0 0 6px;font-weight:700">공제 항목 (2025년 기준 요율)</p>
      <ul style="margin:0 0 12px;padding-left:18px">
        <li>국민연금 — 기준소득월액 × 4.5% (상한 6,170,000원)</li>
        <li>건강보험 — 보수월액 × 3.545%</li>
        <li>장기요양보험 — 건강보험료 × 12.95%</li>
        <li>고용보험 — 보수월액 × 0.9%</li>
        <li>소득세 — 연봉 기준 근로소득공제·인적공제·국민연금 공제 후 산출세액에서 근로소득세액공제를 차감해 연환산, ÷12</li>
        <li>주민세 (지방소득세) — 소득세 × 10%</li>
      </ul>
      <p style="margin:0 0 12px"><b>세후 월급 (실수령액) = 지급총액 − 공제총액</b></p>
      <p style="margin:0;font-size:12px;color:var(--gray-500)">※ 4대보험 실제 부과 기준(기준소득월액·보수월액)은 전년도 신고소득을 따르므로 추산값과 차이가 날 수 있습니다. 정확한 값은 4대보험/소득세 칸에 급여명세서 금액을 <b>직접 입력</b>하면 그 값이 우선 적용됩니다.</p>
    </div>`);
}


// ── 사업비 후보 ────────────────────────────────────────────
function loadCandidates()          { return DBshared.load('acc_expense_candidates', '[]'); }
function saveCandidates(list)      { DBshared.save('acc_expense_candidates', list); }
// 삭제한 후보 id 기록 → 동기화 시 되살아나지 않게
function loadDeletedCandIds()      { return DBshared.load('acc_deleted_candidates', '[]'); }
function markCandDeleted(id) {
  if (id == null) return;
  const ids = loadDeletedCandIds();
  if (!ids.includes(id)) { ids.push(id); DBshared.save('acc_deleted_candidates', ids); }
}

function suggestCategory(merchant) {
  const m = merchant || '';
  if (/주유|GS칼텍스|SK에너지|현대오일|오일뱅크|S-OIL|세차/i.test(m))   return '차량유지비';
  if (/KT|SKT|LGU|통신|휴대폰|알뜰폰|인터넷/i.test(m))                   return '통신비';
  if (/마트|이마트|홈플러스|코스트코|다이소|오피스|문구/i.test(m))         return '비품구입';
  if (/식당|고기|해장|치킨|피자|카페|커피|베이커리|파리바게|스타벅/i.test(m)) return '접대비';
  if (/AWS|Google|클라우드|호스팅|도메인|GPT|구독|소프트웨어/i.test(m))    return '통신비';
  if (/병원|약국|건강/i.test(m))                                           return '복리후생비';
  return '기타경비';
}

function parseSmsBody(body) {
  // 날짜: MM/DD 또는 YYYY-MM-DD 또는 MM-DD
  const dateMatch = body.match(/(\d{4})-(\d{2})-(\d{2})/) ||
                    body.match(/(\d{1,2})[\/.월](\d{1,2})/);
  let date = '';
  if (dateMatch) {
    if (dateMatch[0].includes('-') && dateMatch[1].length === 4) {
      date = dateMatch[0];
    } else {
      const y = new Date().getFullYear();
      const mm = String(dateMatch[1]).padStart(2, '0');
      const dd = String(dateMatch[2]).padStart(2, '0');
      date = `${y}-${mm}-${dd}`;
    }
  }
  // 시각(HH:MM)이 있으면 날짜에 붙임
  const tMatch = body.match(/(\d{1,2}):(\d{2})/);
  if (date && tMatch) date = `${date} ${String(tMatch[1]).padStart(2,'0')}:${tMatch[2]}`;
  // 금액: 숫자+쉼표+"원" (누적 제외)
  const amtMatch = body.replace(/누적\s*[\d,]+원/g, '').match(/([\d,]+)원/);
  const amount = amtMatch ? parseInt(amtMatch[1].replace(/,/g, '')) : 0;
  // 카드사 (라스베가스=롯데카드 별칭 → 롯데카드로 정규화)
  const cardMatch = body.match(/라스베가스|롯데카드|현대카드/);
  let cardType = cardMatch ? cardMatch[0] : '';
  if (cardType === '라스베가스') cardType = '롯데카드';
  // 가맹점: 첫 줄이 가맹점명 (예: 네이버파이낸셜), 아니면 키워드 제거 후 첫 단어
  const lines = body.split(/\n/).map(s => s.trim()).filter(Boolean);
  const NOISE = /[\d,]+원|라스베가스|롯데카드|현대카드|승인|취소/;
  let merchant;
  if (lines.length > 1 && lines[0] && !lines[0].includes('[') && !NOISE.test(lines[0])) {
    merchant = lines[0];
  } else {
    merchant = body
      .replace(/\[.*?\]/g, '')
      .replace(/라스베가스|롯데카드|현대카드/g, '')
      .replace(/\d{1,4}[\/\-\.월]\d{1,2}[일]?(\s*\d{1,2}:\d{2})?/g, '')
      .replace(/[\d,]+원/g, '')
      .replace(/승인|취소|일시불|할부|포인트|캐시백/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .split(/\s/)[0] || '(가맹점 미확인)';
  }
  return { date, amount, cardType, merchant };
}

function candidateId(date, merchant, amount) {
  return [date, merchant, amount].join('|');
}

let _candidatesCache = null;

async function fetchCandidatesFromGas(silent = false) {
  if (!APPS_SCRIPT_URL) { if (!silent) alert('⚙ 시트 URL이 설정되지 않았습니다.'); return; }
  try {
    const res  = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      body: JSON.stringify({ secretKey: SHEETS_SECRET, action: 'getExpenseCandidates' })
    });
    const json = await res.json();
    if (json.candidates) {
      const existing = loadCandidates();
      const existingIds = new Set(existing.map(c => c.id));
      const deletedIds  = new Set(loadDeletedCandIds());
      const merged = [...existing];
      json.candidates.forEach(c => {
        if (!existingIds.has(c.id) && !deletedIds.has(c.id)) merged.push(c);
      });
      saveCandidates(merged);
      _candidatesCache = merged;
      return merged;
    }
  } catch (err) {
    if (!silent) alert('GAS 연결 오류: ' + err.message);
  }
  return null;
}

// ── 입금 매칭 ──────────────────────────────────────────────
function loadDeposits()      { return DBshared.load('acc_deposits', '[]'); }
function saveDeposits(list)  { DBshared.save('acc_deposits', list); }
let _depositsCache = null;

async function fetchDepositsFromGas(silent = false) {
  if (!APPS_SCRIPT_URL) { if (!silent) alert('⚙ 시트 URL이 설정되지 않았습니다.'); return null; }
  try {
    const res  = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      body: JSON.stringify({ secretKey: SHEETS_SECRET, action: 'getDepositCandidates' })
    });
    const json = await res.json();
    if (json.deposits) {
      const existing    = loadDeposits();
      const existingIds = new Set(existing.map(d => d.id));
      const merged      = [...existing];
      json.deposits.forEach(d => { if (!existingIds.has(d.id)) merged.push(d); });
      saveDeposits(merged);
      _depositsCache = merged;
      return merged;
    }
  } catch (err) {
    if (!silent) alert('GAS 연결 오류: ' + err.message);
  }
  return null;
}

// 입금건 → 미수 매출 후보 찾기 (금액 일치 우선, 입금자명 유사 가산)
function findUnpaidMatches(dep) {
  const amt = Number(dep.amount) || 0;
  if (!amt) return [];
  const name = (dep.depositor || '').replace(/\s/g, '');
  return transactions
    .filter(t => t.type === '매출' && !t.isPaid &&
                 t.items.reduce((s, i) => s + i.amount + i.tax, 0) === amt)
    .map(t => {
      const v  = vendors.find(v => v.id === t.vendorId);
      const vn = (v ? v.companyName : t.payeeName || '').replace(/\s/g, '');
      const nameHit = name && vn && (vn.includes(name) || name.includes(vn));
      return { tx: t, vendorName: v ? v.companyName : (t.payeeName || '거래처 없음'), nameHit };
    })
    .sort((a, b) => (b.nameHit ? 1 : 0) - (a.nameHit ? 1 : 0) || b.tx.date.localeCompare(a.tx.date));
}

function setDepositStatus(id, status) {
  const list = (_depositsCache || loadDeposits()).map(d => d.id === id ? { ...d, status } : d);
  _depositsCache = list;
  saveDeposits(list);
  renderCandidatesPage(document.getElementById('page-candidates'));
}

// 입금건을 특정 미수 매출에 매칭 → 결제완료 처리
function applyDepositMatch(depId, txId) {
  const dep = (_depositsCache || loadDeposits()).find(d => d.id === depId);
  const idx = transactions.findIndex(t => t.id === txId);
  if (!dep || idx === -1) return;
  const v  = vendors.find(v => v.id === transactions[idx].vendorId);
  const vn = v ? v.companyName : (transactions[idx].payeeName || '거래처 없음');
  const amt = transactions[idx].items.reduce((s, i) => s + i.amount + i.tax, 0);
  if (!confirm(`${vn} · ${fmt(amt)}원 거래를 결제완료로 처리할까요?\n(입금일: ${String(dep.date).slice(0,10)})`)) return;
  transactions[idx].isPaid     = true;
  transactions[idx].paidAt     = String(dep.date).slice(0, 10) || today();
  transactions[idx].paidMethod = '계좌이체';
  saveTransactions();
  setDepositStatus(depId, 'matched');
}

async function syncDepositsUI() {
  const btn = document.getElementById('dep-sync-btn');
  if (btn) { btn.disabled = true; btn.textContent = '동기화 중...'; }
  await fetchDepositsFromGas();
  if (btn) { btn.disabled = false; btn.textContent = '↻ GAS 동기화'; }
  renderCandidatesPage(document.getElementById('page-candidates'));
}

function renderDepositTab(el, tabsHtml) {
  _depositsCache = _depositsCache || loadDeposits();
  const pending = _depositsCache.filter(d => d.status === 'pending');
  const done    = _depositsCache.filter(d => d.status !== 'pending');
  const unpaidTotal = transactions
    .filter(t => t.type === '매출' && !t.isPaid)
    .reduce((s, t) => s + t.items.reduce((a, i) => a + i.amount + i.tax, 0), 0);

  const rows = pending.length === 0
    ? `<tr><td colspan="5"><div class="empty-state"><div class="empty-icon">💰</div><p>대기 중인 입금 문자가 없습니다</p></div></td></tr>`
    : pending.map(d => {
        const matches = findUnpaidMatches(d);
        let matchCell;
        if (!matches.length) {
          matchCell = `<span style="color:var(--gray-500);font-size:12px">금액이 맞는 미수 매출 없음</span>`;
        } else {
          matchCell = matches.slice(0, 4).map(m => `
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px">
              ${m.nameHit ? '<span class="badge" style="background:#f0fdf4;color:#16a34a">이름 일치</span>' : ''}
              <span style="font-size:12px">${m.tx.date} · ${m.vendorName}</span>
              <button class="btn btn-success btn-sm" style="padding:2px 8px" onclick="applyDepositMatch('${d.id}','${m.tx.id}')">이 거래로 결제완료</button>
            </div>`).join('');
        }
        return `<tr>
          <td style="text-align:center;font-size:12px">${candDateText(d.date)}</td>
          <td>${d.depositor || '-'}${d.bank ? `<br><span style="font-size:11px;color:var(--gray-500)">${d.bank}</span>` : ''}</td>
          <td style="text-align:right"><strong>${fmt(Number(d.amount)||0)}원</strong></td>
          <td>${matchCell}</td>
          <td><div class="td-actions">
            <button class="btn btn-ghost btn-sm" onclick="setDepositStatus('${d.id}','ignored')">무시</button>
          </div></td>
        </tr>`;
      }).join('');

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">📱 사업비 후보</div>
        <div class="page-subtitle">은행 입금 문자 → 금액이 맞는 미수 매출을 찾아 결제완료 처리합니다</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn btn-primary" id="dep-sync-btn" onclick="syncDepositsUI()">↻ GAS 동기화</button>
      </div>
    </div>
    ${tabsHtml}
    <div style="display:flex;gap:12px;margin-bottom:14px;flex-wrap:wrap">
      <div class="card" style="flex:1;min-width:150px">
        <div class="card-title">미매칭 입금</div>
        <div style="font-size:18px;font-weight:700;color:var(--primary)">${pending.length}건</div>
      </div>
      <div class="card" style="flex:1;min-width:150px">
        <div class="card-title">처리됨</div>
        <div style="font-size:18px;font-weight:700;color:#16a34a">${done.length}건</div>
      </div>
      <div class="card" style="flex:1;min-width:150px">
        <div class="card-title">전체 미수금</div>
        <div style="font-size:18px;font-weight:700;color:#d97706">${fmt(unpaidTotal)}원</div>
      </div>
    </div>
    <div class="table-wrapper"><table>
      <thead><tr>
        <th style="text-align:center;width:150px">입금일</th><th style="width:140px">입금자</th>
        <th style="text-align:right;width:110px">금액</th><th>매칭 후보 (미수 매출)</th>
        <th class="no-sort" style="width:70px">관리</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div style="margin-top:10px;font-size:11px;color:var(--gray-400)">
      💡 입금 문자는 MacroDroid가 GAS로 보낸 뒤 여기서 금액이 일치하는 미수 매출과 대조됩니다. 입금자명이 거래처명과 겹치면 "이름 일치" 배지가 붙습니다.
    </div>`;
}

// 사업비 후보 페이지 자동 동기화 (입장 시 1회 + 1분마다)
let _candAutoTimer = null;
async function _candAutoSync() {
  if (currentPage !== 'candidates' || !APPS_SCRIPT_URL) return;
  const before    = (_candidatesCache || loadCandidates()).length;
  const befDep    = (_depositsCache   || loadDeposits()).length;
  const merged    = await fetchCandidatesFromGas(true);
  const mergedDep = await fetchDepositsFromGas(true);
  if (currentPage !== 'candidates') return;
  if ((merged && merged.length !== before) || (mergedDep && mergedDep.length !== befDep)) {
    const el = document.getElementById('page-candidates');
    if (el) renderCandidatesPage(el);
  }
}
function startCandidatesAutoSync() {
  stopCandidatesAutoSync();
  _candAutoSync();
  _candAutoTimer = setInterval(_candAutoSync, 60000);
}
function stopCandidatesAutoSync() {
  if (_candAutoTimer) { clearInterval(_candAutoTimer); _candAutoTimer = null; }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentPage === 'candidates') _candAutoSync();
});

const EXPENSE_CATS = ['접대비','차량유지비','통신비','비품구입','복리후생비','기타경비'];

// 후보 날짜 표시 → "2026년 06월 28일 20시 30분" (시각 없으면 날짜만)
function candDateText(d) {
  if (!d) return '<span style="color:var(--gray-500)">날짜미상</span>';
  const s = String(d);
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (m) {
    let [, y, mo, da, hh, mi] = m;
    if (/Z$/.test(s)) {                       // UTC 표기면 KST(+9)로 변환
      const dt = new Date(s);
      if (!isNaN(dt.getTime())) {
        const k = new Date(dt.getTime() + 9 * 3600 * 1000);
        y  = k.getUTCFullYear();
        mo = String(k.getUTCMonth() + 1).padStart(2, '0');
        da = String(k.getUTCDate()).padStart(2, '0');
        hh = String(k.getUTCHours()).padStart(2, '0');
        mi = String(k.getUTCMinutes()).padStart(2, '0');
      }
    }
    return `${y}년 ${mo}월 ${da}일 ${hh}시 ${mi}분`;
  }
  m = s.match(/(\d{4})-(\d{2})-(\d{2})/);      // 날짜만
  if (m) return `${m[1]}년 ${m[2]}월 ${m[3]}일`;
  return '<span style="color:var(--gray-500)">날짜미상</span>';
}

// ── 가맹점별 계정 학습 (3) ─────────────────────────────────
function loadMerchantCats()        { return DBshared.load('acc_merchant_cats', '{}'); }
function saveMerchantCats(map)     { DBshared.save('acc_merchant_cats', map); }
function learnMerchantCat(merchant, cat) {
  if (!merchant || !cat) return;
  const map = loadMerchantCats();
  map[merchant] = cat;
  saveMerchantCats(map);
}

// 후보의 계정: 직접 수정값 > 학습된 가맹점 계정 > 키워드 추천
function candCategory(c) {
  if (c.category) return c.category;
  const learned = loadMerchantCats()[c.merchant];
  if (learned) return learned;
  return c.suggestedCategory || '기타경비';
}

// 반영(confirmed)된 후보를 계정별로 합산 → 세금분석 연동용
function getConfirmedExpenseByCategory() {
  const sums = {};
  EXPENSE_CATS.forEach(k => sums[k] = 0);
  loadCandidates().forEach(c => {
    if (c.status === 'confirmed') {
      const k = candCategory(c);
      sums[k] = (sums[k] || 0) + (Number(c.amount) || 0);
    }
  });
  return sums;
}

function candMonth(c) {
  const d = c.date || '';
  return (/^\d{4}-\d{2}/.test(d)) ? d.slice(0, 7) : '';   // YYYY-MM (잘못된 날짜는 '')
}

const CAT_COLORS = { 접대비:'#ef4444', 차량유지비:'#f59e0b', 통신비:'#3b82f6', 비품구입:'#8b5cf6', 복리후생비:'#10b981', 기타경비:'#9ca3af' };

// ── (1) 월별 경비 추이 막대그래프 ─────────────────────────
function monthlyExpenseBarsHtml() {
  const byMonth = {};
  loadCandidates().forEach(c => {
    if (c.status === 'confirmed') {
      const m = candMonth(c) || '미상';
      byMonth[m] = (byMonth[m] || 0) + (Number(c.amount) || 0);
    }
  });
  const months = Object.keys(byMonth).sort().slice(-6);
  if (!months.length) return `<div style="color:var(--gray-500);font-size:12px;padding:20px 0;text-align:center">반영된 경비가 없습니다</div>`;
  const max = Math.max(...months.map(m => byMonth[m]), 1);
  const bars = months.map(m => {
    const pct = Math.round(byMonth[m] / max * 100);
    const label = m === '미상' ? '미상' : m.slice(2).replace('-', '.');
    return `<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:4px;min-width:0">
      <div style="font-size:10px;color:var(--gray-500);white-space:nowrap">${(byMonth[m]/10000).toFixed(byMonth[m]>=100000?0:1)}만</div>
      <div style="width:70%;max-width:34px;height:${Math.max(pct,2)}%;background:var(--primary);border-radius:4px 4px 0 0;transition:height .3s"></div>
      <div style="font-size:10px;color:var(--gray-700)">${label}</div>
    </div>`;
  }).join('');
  return `<div style="display:flex;align-items:flex-end;gap:6px;height:120px;padding-top:6px">${bars}</div>`;
}

// ── (2) 계정별 비중 도넛차트 ──────────────────────────────
function categoryDonutHtml() {
  const sums = getConfirmedExpenseByCategory();
  const entries = EXPENSE_CATS.map(k => [k, sums[k] || 0]).filter(e => e[1] > 0);
  const total = entries.reduce((s, e) => s + e[1], 0);
  if (!total) return `<div style="color:var(--gray-500);font-size:12px;padding:20px 0;text-align:center">반영된 경비가 없습니다</div>`;
  let acc = 0;
  const seg = entries.map(([k, v]) => {
    const from = acc / total * 100; acc += v;
    const to = acc / total * 100;
    return `${CAT_COLORS[k]} ${from}% ${to}%`;
  }).join(',');
  const legend = entries.map(([k, v]) => `<div style="display:flex;align-items:center;gap:6px;font-size:12px">
      <span style="width:10px;height:10px;border-radius:2px;background:${CAT_COLORS[k]};flex-shrink:0"></span>
      <span style="color:var(--gray-700)">${k}</span>
      <span style="color:var(--gray-500);margin-left:auto">${Math.round(v/total*100)}%</span>
    </div>`).join('');
  return `<div style="display:flex;align-items:center;gap:18px">
    <div style="width:110px;height:110px;border-radius:50%;background:conic-gradient(${seg});flex-shrink:0;position:relative">
      <div style="position:absolute;inset:26px;background:var(--white,#fff);border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--gray-500);text-align:center;line-height:1.3">계정별<br>비중</div>
    </div>
    <div style="flex:1;display:flex;flex-direction:column;gap:6px;min-width:0">${legend}</div>
  </div>`;
}

// ── (8) 경비 인정 위험(소명) 알림 ─────────────────────────
function expenseWarningsHtml() {
  const confirmed = loadCandidates().filter(c => c.status === 'confirmed');
  if (!confirmed.length) return '';
  const warns = [];

  // 주말 결제
  const weekendCnt = confirmed.filter(c => {
    const d = new Date(c.date);
    return !isNaN(d.getTime()) && (d.getDay() === 0 || d.getDay() === 6);
  }).length;
  if (weekendCnt) warns.push(`주말 결제 <b>${weekendCnt}건</b> — 업무 관련 여부 소명 대비`);

  // 단건 고액(50만원↑)
  const bigCnt = confirmed.filter(c => (Number(c.amount) || 0) >= 500000).length;
  if (bigCnt) warns.push(`50만원 이상 고액 <b>${bigCnt}건</b> — 증빙·업무관련성 확인`);

  // 접대비 한도(중소기업 기본 3,600만/년)
  const ent = getConfirmedExpenseByCategory()['접대비'] || 0;
  if (ent > 36000000) warns.push(`접대비 합계 <b>${ent.toLocaleString('ko-KR')}원</b> — 기본 한도(3,600만) 초과분은 손금 불산입`);
  else if (ent > 27000000) warns.push(`접대비 합계 <b>${ent.toLocaleString('ko-KR')}원</b> — 기본 한도(3,600만) 근접`);

  if (!warns.length) {
    return `<div style="font-size:12px;color:var(--success);background:var(--success-light);border-radius:6px;padding:10px 12px">✅ 소명 주의 항목 없음</div>`;
  }
  return `<div style="font-size:12px;color:var(--gray-700);background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:10px 12px;line-height:1.8">
    <div style="font-weight:700;color:#d97706;margin-bottom:4px">⚠ 소명 주의 항목</div>
    ${warns.map(w => `<div>· ${w}</div>`).join('')}
  </div>`;
}

// ── (7) 세무사용 경비 엑셀 내보내기 ───────────────────────
function exportExpensesExcel() {
  if (typeof XLSX === 'undefined') { alert('엑셀 모듈 로딩 중입니다. 잠시 후 다시 시도하세요.'); return; }
  const confirmed = loadCandidates().filter(c => c.status === 'confirmed');
  if (!confirmed.length) { alert('반영된 경비가 없습니다.'); return; }

  // 시트1: 상세 내역
  const detail = confirmed
    .slice().sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map(c => ({
      '날짜': (/^\d{4}-\d{2}-\d{2}/.test(c.date)) ? c.date : '날짜미상',
      '가맹점': c.merchant || '',
      '금액': Number(c.amount) || 0,
      '계정과목': candCategory(c),
      '카드': c.cardType || '',
      '메모(소명)': c.memo || '',
    }));
  // 시트2: 계정별 합계
  const sums = getConfirmedExpenseByCategory();
  const summary = EXPENSE_CATS.filter(k => sums[k] > 0).map(k => ({ '계정과목': k, '합계': sums[k] }));
  summary.push({ '계정과목': '총계', '합계': summary.reduce((s, r) => s + r['합계'], 0) });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(detail), '경비상세');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), '계정별합계');
  const today = localDateStr(new Date());
  XLSX.writeFile(wb, `사업경비_${today}.xlsx`);
}

function renderCandidatesPage(el) {
  const tab = el._tab || 'card';
  const _t  = (k, label) => `<button class="period-btn ${tab===k?'active':''}" onclick="this.closest('.page')._tab='${k}';renderCandidatesPage(this.closest('.page'))">${label}</button>`;
  const tabsHtml = `<div style="display:flex;gap:4px;margin-bottom:16px">${_t('card','💳 카드 경비')}${_t('deposit','💰 입금 매칭')}</div>`;
  if (tab === 'deposit') { renderDepositTab(el, tabsHtml); return; }

  _candidatesCache = loadCandidates();
  const filter = el._filter || 'pending';
  const month  = el._month  || 'all';   // 'all' | 'YYYY-MM'

  const counts = { all: 0, pending: 0, confirmed: 0, excluded: 0 };
  _candidatesCache.forEach(c => { counts.all++; if (counts[c.status] != null) counts[c.status]++; });

  // 중복(할부/취소 의심) 감지: 같은 가맹점+금액이 2건 이상 (4)
  const dupKey = c => (c.merchant || '') + '|' + (Number(c.amount) || 0);
  const dupCount = {};
  _candidatesCache.forEach(c => { const k = dupKey(c); dupCount[k] = (dupCount[k] || 0) + 1; });

  // 월 목록 (2)
  const months = [...new Set(_candidatesCache.map(candMonth).filter(Boolean))].sort().reverse();
  const monthOpts = `<option value="all" ${month==='all'?'selected':''}>전체 월</option>` +
    months.map(m => `<option value="${m}" ${month===m?'selected':''}>${m.replace('-','년 ')}월</option>`).join('');

  let list = filter === 'all' ? _candidatesCache
           : _candidatesCache.filter(c => c.status === filter);
  // 월 필터 (날짜미상 항목은 항상 표시해 놓치지 않게)
  if (month !== 'all') list = list.filter(c => candMonth(c) === month || candMonth(c) === '');

  // 반영된 금액 합계 (월 필터 반영)
  const confirmedTotal = _candidatesCache
    .filter(c => c.status === 'confirmed' && (month === 'all' || candMonth(c) === month || candMonth(c) === ''))
    .reduce((s, c) => s + (Number(c.amount) || 0), 0);

  const tabs = [
    { k: 'pending',   label: `대기 ${counts.pending}` },
    { k: 'confirmed', label: `반영됨 ${counts.confirmed}` },
    { k: 'excluded',  label: `제외됨 ${counts.excluded}` },
    { k: 'all',       label: `전체 ${counts.all}` },
  ].map(t => `<button class="btn btn-sm ${filter === t.k ? 'btn-primary' : 'btn-ghost'}" onclick="this.closest('.page')._filter='${t.k}';renderCandidatesPage(this.closest('.page'))">${t.label}</button>`).join('');

  const rows = list.length === 0
    ? `<tr><td colspan="7"><div class="empty-state"><div class="empty-icon">📱</div><p>항목이 없습니다</p></div></td></tr>`
    : list.map(c => {
        const realIdx = _candidatesCache.indexOf(c);
        const statusBadge = c.status === 'pending'   ? `<span class="badge" style="background:#fffbeb;color:#d97706">대기</span>`
                          : c.status === 'confirmed' ? `<span class="badge" style="background:#f0fdf4;color:#16a34a">반영됨</span>`
                          :                            `<span class="badge" style="background:#fef2f2;color:#dc2626">제외됨</span>`;
        const dupBadge = dupCount[dupKey(c)] > 1
          ? ` <span class="badge" style="background:#fef2f2;color:#dc2626" title="같은 가맹점·금액이 여러 건입니다. 할부/취소/중복 여부를 확인하세요">⚠ 중복?</span>` : '';
        const catSel = `<select class="form-control" style="padding:4px 6px;font-size:12px;min-width:96px" onchange="setCandidateCategory(${realIdx}, this.value)">
            ${EXPENSE_CATS.map(k => `<option value="${k}" ${candCategory(c)===k?'selected':''}>${k}</option>`).join('')}
          </select>`;
        let actions = '';
        if (c.status === 'pending') {
          actions = `<button class="btn btn-success btn-sm" onclick="setCandidateStatus(${realIdx},'confirmed')">반영</button>
                     <button class="btn btn-ghost btn-sm" onclick="setCandidateStatus(${realIdx},'excluded')">제외</button>`;
        } else if (c.status === 'confirmed') {
          actions = `<button class="btn btn-ghost btn-sm" onclick="setCandidateStatus(${realIdx},'pending')">대기로</button>
                     <button class="btn btn-ghost btn-sm" onclick="setCandidateStatus(${realIdx},'excluded')">제외</button>`;
        } else {
          actions = `<button class="btn btn-success btn-sm" onclick="setCandidateStatus(${realIdx},'confirmed')">반영</button>
                     <button class="btn btn-ghost btn-sm" onclick="setCandidateStatus(${realIdx},'pending')">대기로</button>`;
        }
        actions += `<button class="btn btn-danger btn-sm" onclick="deleteCandidate(${realIdx})">🗑</button>`;
        const memoLine = c.memo
          ? `<div style="font-size:11px;color:var(--gray-500);margin-top:2px">📝 ${c.memo}</div>`
          : '';
        return `<tr>
          <td style="text-align:center">${candDateText(c.date)}</td>
          <td>${c.merchant || '-'}${dupBadge}${memoLine}</td>
          <td style="text-align:right">${(Number(c.amount)||0).toLocaleString('ko-KR')}원</td>
          <td style="text-align:center">${c.cardType || '-'}</td>
          <td style="text-align:center">${catSel}</td>
          <td style="text-align:center">${statusBadge}</td>
          <td><div class="td-actions">
            <button class="btn btn-ghost btn-sm" title="소명 메모" onclick="openCandidateMemoModal(${realIdx})">${c.memo ? '📝' : '✏️'}</button>
            ${actions}
          </div></td>
        </tr>`;
      }).join('');

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">📱 사업비 후보</div>
        <div class="page-subtitle">카드 승인 문자 → 확인 후 반영 · 반영액은 세금분석 경비로 합산됩니다 · 🔄 1분마다 자동 갱신</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn btn-ghost" onclick="exportExpensesExcel()">📊 경비 엑셀</button>
        <button class="btn btn-ghost" onclick="openAddCandidateModal()">+ 직접 추가</button>
        <button class="btn btn-primary" id="cand-sync-btn" onclick="syncCandidatesUI()">↻ GAS 동기화</button>
      </div>
    </div>
    ${tabsHtml}
    <div class="card" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between">
      <div class="card-title" style="margin:0">반영된 사업비 합계 ${month==='all'?'(전체)':'('+month+')'}</div>
      <div style="font-size:18px;font-weight:700;color:var(--primary)">${confirmedTotal.toLocaleString('ko-KR')}원</div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px">
      <div class="card">
        <div class="card-title" style="margin:0 0 6px">📈 월별 경비 추이 <span style="font-size:11px;color:var(--gray-500)">(반영 기준)</span></div>
        ${monthlyExpenseBarsHtml()}
      </div>
      <div class="card">
        <div class="card-title" style="margin:0 0 10px">🍩 계정별 비중</div>
        ${categoryDonutHtml()}
      </div>
    </div>
    <div style="margin-bottom:14px">${expenseWarningsHtml()}</div>
    <div class="filter-bar" style="margin-bottom:14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      ${tabs}
      <span style="width:1px;height:20px;background:var(--gray-200);margin:0 2px"></span>
      <select class="form-control" style="width:auto;min-width:120px" onchange="this.closest('.page')._month=this.value;renderCandidatesPage(this.closest('.page'))">${monthOpts}</select>
    </div>
    <div class="table-wrapper"><table data-sort-id="candidates">
      <thead><tr>
        <th style="text-align:center">날짜</th><th>가맹점</th><th style="text-align:right">금액</th>
        <th style="text-align:center">카드</th><th style="text-align:center">계정</th>
        <th style="text-align:center">상태</th><th class="no-sort">관리</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

async function syncCandidatesUI() {
  const btn = document.getElementById('cand-sync-btn');
  if (btn) { btn.disabled = true; btn.textContent = '동기화 중...'; }
  const r = await fetchCandidatesFromGas();
  if (btn) { btn.disabled = false; btn.textContent = '↻ GAS 동기화'; }
  renderCandidatesPage(document.getElementById('page-candidates'));
}

function setCandidateStatus(idx, status) {
  const c = _candidatesCache[idx];
  if (!c) return;
  _candidatesCache[idx] = { ...c, status };
  saveCandidates(_candidatesCache);
  renderCandidatesPage(document.getElementById('page-candidates'));
}

function setCandidateCategory(idx, category) {
  const c = _candidatesCache[idx];
  if (!c) return;
  _candidatesCache[idx] = { ...c, category };
  saveCandidates(_candidatesCache);
  // 학습: 이 가맹점은 앞으로 이 계정으로 추천 (3)
  learnMerchantCat(c.merchant, category);
  // 반영됨 항목이면 세금분석 합계가 바뀌므로 화면 갱신
  if (c.status === 'confirmed') renderCandidatesPage(document.getElementById('page-candidates'));
}

function openCandidateMemoModal(idx) {
  const c = _candidatesCache[idx];
  if (!c) return;
  openModal('소명 메모', `
    <div style="display:flex;flex-direction:column;gap:12px">
      <div style="font-size:12px;color:var(--gray-500)">
        ${c.date || ''} · ${c.merchant || ''} · ${(Number(c.amount)||0).toLocaleString('ko-KR')}원
      </div>
      <div class="form-group">
        <label>메모 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">업무 관련성·동석자 등 (세무조사 소명 대비)</span></label>
        <textarea id="cm-memo" class="form-control" rows="3" placeholder="예: 거래처 김대표와 점심 / 사무실 프린터 토너 구입">${c.memo || ''}</textarea>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button class="btn btn-ghost" onclick="closeModal()">취소</button>
        <button class="btn btn-primary" onclick="saveCandidateMemo(${idx})">저장</button>
      </div>
    </div>`, false);
  setTimeout(() => document.getElementById('cm-memo')?.focus(), 50);
}

function saveCandidateMemo(idx) {
  const c = _candidatesCache[idx];
  if (!c) return;
  const memo = (document.getElementById('cm-memo')?.value || '').trim();
  _candidatesCache[idx] = { ...c, memo };
  saveCandidates(_candidatesCache);
  closeModal();
  renderCandidatesPage(document.getElementById('page-candidates'));
}

function deleteCandidate(idx) {
  const c = _candidatesCache[idx];
  if (!c || !confirm(`"${c.merchant}" 항목을 삭제할까요?`)) return;
  markCandDeleted(c.id);
  _candidatesCache.splice(idx, 1);
  saveCandidates(_candidatesCache);
  renderCandidatesPage(document.getElementById('page-candidates'));
}

function openAddCandidateModal() {
  openModal('사업비 직접 추가', `
    <div style="display:flex;flex-direction:column;gap:12px">
      <div class="form-group">
        <label>SMS 내용 붙여넣기 (또는 직접 입력)</label>
        <textarea id="ac-sms" class="form-control" rows="3" placeholder="[롯데카드] 06/28 14:23 파리바게뜨 15,000원 승인" oninput="autoFillFromSms()"></textarea>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div class="form-group">
          <label>날짜</label>
          <input id="ac-date" type="date" class="form-control" value="${localDateStr(new Date())}">
        </div>
        <div class="form-group">
          <label>카드</label>
          <input id="ac-card" type="text" class="form-control" placeholder="롯데카드">
        </div>
      </div>
      <div class="form-group">
        <label>가맹점명</label>
        <input id="ac-merchant" type="text" class="form-control" placeholder="파리바게뜨">
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div class="form-group">
          <label>금액 (원)</label>
          <input id="ac-amount" type="number" class="form-control" placeholder="15000">
        </div>
        <div class="form-group">
          <label>계정 분류</label>
          <select id="ac-cat" class="form-control">${EXPENSE_CATS.map(k=>`<option value="${k}">${k}</option>`).join('')}</select>
        </div>
      </div>
      <div class="form-group">
        <label>메모 <span style="font-size:11px;font-weight:400;color:var(--gray-500)">소명용 (선택)</span></label>
        <input id="ac-memo" type="text" class="form-control" placeholder="예: 거래처 김대표와 점심">
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
        <button class="btn btn-ghost" onclick="closeModal()">취소</button>
        <button class="btn btn-primary" onclick="doAddManualCandidate()">후보 등록</button>
      </div>
    </div>`, false);
}

function autoFillFromSms() {
  const body = document.getElementById('ac-sms')?.value || '';
  if (!body) return;
  const parsed = parseSmsBody(body);
  if (parsed.date)     document.getElementById('ac-date').value     = parsed.date;
  if (parsed.merchant) document.getElementById('ac-merchant').value = parsed.merchant;
  if (parsed.amount)   document.getElementById('ac-amount').value   = parsed.amount;
  if (parsed.cardType) document.getElementById('ac-card').value     = parsed.cardType;
  if (parsed.merchant) document.getElementById('ac-cat').value      = suggestCategory(parsed.merchant);
}

function doAddManualCandidate() {
  const date     = document.getElementById('ac-date')?.value || localDateStr(new Date());
  const merchant = (document.getElementById('ac-merchant')?.value || '').trim();
  const amount   = parseInt(document.getElementById('ac-amount')?.value) || 0;
  const cardType = (document.getElementById('ac-card')?.value || '').trim();
  const category = document.getElementById('ac-cat')?.value || suggestCategory(merchant);
  const memo     = (document.getElementById('ac-memo')?.value || '').trim();
  if (!merchant) { alert('가맹점명을 입력하세요.'); return; }
  const id = candidateId(date, merchant, amount);
  const list = loadCandidates();
  if (list.find(c => c.id === id)) { alert('이미 동일한 항목이 있습니다.'); return; }
  list.unshift({ id, date, merchant, amount, cardType, status: 'pending',
                 suggestedCategory: suggestCategory(merchant), category, memo, body: '', receivedAt: new Date().toISOString() });
  saveCandidates(list);
  _candidatesCache = list;
  closeModal();
  renderCandidatesPage(document.getElementById('page-candidates'));
}


// ── 홈택스 수기 도우미 ────────────────────────────────────
function renderHometax(el) {
  const f = _htFilter;
  const allSales = transactions.filter(t => t.type === '매출');
  const noBno    = allSales.filter(t => { const v = vendors.find(v => v.id === t.vendorId); return !v || !v.businessNumber; }).length;
  const issued   = allSales.filter(t => t.taxInvoiceIssued).length;

  let pool = allSales.filter(t => {
    const v = vendors.find(v => v.id === t.vendorId) || {};
    if (f.from && t.date < f.from) return false;
    if (f.to   && t.date > f.to)   return false;
    if (f.q) {
      const qq = f.q.toLowerCase();
      if (!(v.companyName||'').toLowerCase().includes(qq) && !(v.businessNumber||'').includes(qq)) return false;
    }
    return true;
  });

  // month → vendorKey → { vendor, txs[] }
  const groups = {};
  pool.forEach(t => {
    const month = t.date.slice(0, 7);
    const vKey  = t.vendorId || '__none__';
    const v     = vendors.find(v => v.id === t.vendorId) || null;
    if (!groups[month]) groups[month] = {};
    if (!groups[month][vKey]) groups[month][vKey] = { vendor: v, txs: [] };
    groups[month][vKey].txs.push(t);
  });

  const months = Object.keys(groups).sort().reverse();
  const qEsc   = (f.q || '').replace(/"/g, '&quot;');

  el.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title">🧾 홈택스 수기 도우미</div>
        <div class="page-subtitle">월별 · 업체별 합산으로 전자세금계산서 발행 정보를 정리해드려요</div>
      </div>
      <div style="display:flex;gap:6px">
        <button class="btn btn-primary btn-sm" onclick="openHtExportModal()">📥 일괄발급 엑셀</button>
        <button class="btn btn-ghost btn-sm" onclick="openHometaxGuide()">📋 발행 가이드</button>
      </div>
    </div>
    ${noBno ? `<div style="background:#fef3c7;border-radius:8px;padding:10px 14px;margin-bottom:12px;font-size:13px">
      ⚠ 사업자번호 미등록 거래처 매출 <b>${noBno}건</b>이 있습니다. 거래처 관리에서 사업자번호를 입력하면 발행할 수 있어요.
    </div>` : ''}
    <div class="filter-bar" style="margin-bottom:14px">
      <input type="date" class="form-control" value="${f.from}" style="width:140px"
        onchange="_htFilter.from=this.value;renderHometax(document.getElementById('page-hometax'))">
      <span style="color:var(--gray-400)">~</span>
      <input type="date" class="form-control" value="${f.to}" style="width:140px"
        onchange="_htFilter.to=this.value;renderHometax(document.getElementById('page-hometax'))">
      <input type="text" class="form-control search-input" value="${qEsc}" placeholder="거래처명 / 사업자번호" style="width:190px"
        oninput="_htFilter.q=this.value;renderHometax(document.getElementById('page-hometax'))">
      <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;white-space:nowrap">
        <input type="checkbox" ${f.showAll ? 'checked' : ''}
          onchange="_htFilter.showAll=this.checked;renderHometax(document.getElementById('page-hometax'))"> 발행완료 포함
      </label>
      ${(f.from||f.to||f.q) ? `<button class="btn btn-ghost btn-sm" onclick="_htFilter={from:'',to:'',q:'',showAll:_htFilter.showAll};renderHometax(document.getElementById('page-hometax'))">초기화</button>` : ''}
      <span style="margin-left:auto;font-size:13px;color:var(--gray-500);white-space:nowrap">
        매출 ${allSales.length}건 · 발행완료 ${issued}건
      </span>
    </div>
    ${!allSales.length
      ? `<div class="empty-state"><div class="empty-icon">🧾</div><div>매출 거래가 없어요</div></div>`
      : !months.length
        ? `<div class="empty-state"><div class="empty-icon">🔍</div><div>조건에 맞는 거래가 없습니다</div></div>`
        : months.map(m => htMonthSection(m, groups[m])).join('')
    }`;
}

function htMonthSection(month, vendorMap) {
  const [y, m] = month.split('-');
  const label  = `${y}년 ${parseInt(m)}월`;
  const f      = _htFilter;

  const entries = Object.entries(vendorMap).filter(([, g]) =>
    f.showAll || g.txs.some(t => !t.taxInvoiceIssued)
  );
  if (!entries.length) return '';

  return `<div style="margin-bottom:28px">
    <div style="font-size:15px;font-weight:700;color:var(--gray-700);margin-bottom:10px;padding-bottom:6px;border-bottom:2px solid var(--gray-200)">${label}</div>
    ${entries.map(([vKey, g]) => htVendorCard(vKey, g)).join('')}
  </div>`;
}

function htVendorCard(vKey, g) {
  const v       = g.vendor || {};
  const txs     = g.txs;
  const supply  = txs.reduce((s, t) => s + t.items.reduce((ss, i) => ss + (i.amount||0), 0), 0);
  const tax     = txs.reduce((s, t) => s + t.items.reduce((ss, i) => ss + (i.tax||0), 0), 0);
  const total   = supply + tax;
  const hasBno  = !!(v.businessNumber);
  const allDone = txs.every(t => t.taxInvoiceIssued);
  const anyDone = txs.some(t => t.taxInvoiceIssued);
  const bno     = (v.businessNumber || '').replace(/[^0-9]/g, '');
  const bnoFmt  = bno.length === 10 ? `${bno.slice(0,3)}-${bno.slice(3,5)}-${bno.slice(5)}` : (v.businessNumber || '');
  const txIds   = txs.map(t => t.id).join(',');
  const dates   = [...new Set(txs.map(t => t.date))].sort().join(', ');

  if (!hasBno) {
    return `<div class="card" style="margin-bottom:10px;border-left:3px solid #f59e0b;opacity:0.8">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <div>
          <span style="font-weight:700">${v.companyName || (vKey === '__none__' ? '(거래처 미지정)' : '(삭제된 거래처)')}</span>
          <span class="badge" style="background:#fef3c7;color:#92400e;margin-left:8px">⚠ 사업자번호 없음</span>
        </div>
        <span style="font-size:13px;color:var(--gray-500)">${txs.length}건 · 공급가액 ${fmt(supply)} / 세액 ${fmt(tax)}</span>
      </div>
      <div style="font-size:12px;color:var(--gray-400);margin-top:5px">거래처 관리에서 사업자번호를 등록하세요</div>
    </div>`;
  }

  const detailRows = txs.map(t => {
    const ts = t.items.reduce((s,i)=>s+(i.amount||0),0);
    const tt = t.items.reduce((s,i)=>s+(i.tax||0),0);
    const itemRows = t.items.map((i, n) => `<tr>
      <td style="padding:3px 8px;font-size:12px;color:var(--gray-400)">${n+1}</td>
      <td style="padding:3px 8px;font-size:12px">${i.itemName||''}</td>
      <td style="padding:3px 8px;font-size:12px">${i.unit||''}</td>
      <td style="padding:3px 8px;font-size:12px;text-align:right">${i.quantity != null ? fmt(i.quantity) : ''}</td>
      <td style="padding:3px 8px;font-size:12px;text-align:right">${i.unitPrice ? fmt(i.unitPrice) : ''}</td>
      <td style="padding:3px 8px;font-size:12px;text-align:right;font-weight:600">${fmt(i.amount||0)}</td>
      <td style="padding:3px 8px;font-size:12px;text-align:right">${fmt(i.tax||0)}</td>
    </tr>`).join('');
    return `<div style="border-bottom:1px solid var(--gray-100);padding:8px 0">
      <div style="font-size:12px;font-weight:600;color:var(--gray-600);margin-bottom:4px">${t.date}</div>
      <div class="table-wrapper" style="margin:0">
        <table data-sort-id="ht-item-${t.id}">
          <thead><tr style="background:var(--gray-50)">
            <th class="no-sort" style="width:32px;font-size:11px">No</th>
            <th style="font-size:11px">품목명</th>
            <th style="width:52px;font-size:11px">단위</th>
            <th style="width:72px;text-align:right;font-size:11px">수량</th>
            <th style="width:100px;text-align:right;font-size:11px">단가</th>
            <th style="width:100px;text-align:right;font-size:11px">공급가액</th>
            <th style="width:84px;text-align:right;font-size:11px">세액</th>
          </tr></thead>
          <tbody>${itemRows}</tbody>
          <tfoot><tr style="background:var(--gray-50);font-weight:700">
            <td colspan="5" style="padding:3px 8px;font-size:11px">소계</td>
            <td style="padding:3px 8px;font-size:11px;text-align:right">${fmt(ts)}</td>
            <td style="padding:3px 8px;font-size:11px;text-align:right">${fmt(tt)}</td>
          </tr></tfoot>
        </table>
      </div>
    </div>`;
  }).join('');

  return `<div class="card" style="margin-bottom:10px${allDone ? ';opacity:0.55' : ''}">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:12px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:15px;font-weight:700">${v.companyName||'(거래처 없음)'}</span>
        ${allDone
          ? '<span class="badge" style="background:#d1fae5;color:#065f46">✓ 발행완료</span>'
          : anyDone
            ? '<span class="badge" style="background:#e0e7ff;color:#3730a3">일부 발행</span>'
            : '<span class="badge" style="background:#fef3c7;color:#92400e">미발행</span>'}
        <span style="font-size:12px;color:var(--gray-400)">${txs.length}건 (${dates})</span>
      </div>
      <button class="btn btn-sm ${allDone ? 'btn-ghost' : 'btn-success'}"
        onclick="toggleHometaxGroupIssued('${txIds}',${!allDone})">
        ${allDone ? '↩ 미발행으로' : '✓ 발행완료 표시'}
      </button>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px;margin-bottom:12px">
      ${htField('상호 (공급받는자)', v.companyName||'')}
      ${htField('사업자번호', bnoFmt)}
      ${htField('대표자명', v.representative||'')}
      ${htField('이메일', v.email||'')}
      ${htField('월 공급가액 합계', fmt(supply)+'원')}
      ${htField('월 세액 합계 (10%)', fmt(tax)+'원')}
      ${htField('월 합계금액', fmt(total)+'원')}
    </div>
    <details>
      <summary style="cursor:pointer;user-select:none;font-size:12px;color:var(--gray-500)">▶ 건별 내역 ${txs.length}건</summary>
      <div style="margin-top:8px">${detailRows}</div>
    </details>
  </div>`;
}

function htField(label, value) {
  const attr = (value||'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
  return `<div style="background:var(--gray-50);border-radius:6px;padding:8px 10px">
    <div style="font-size:11px;color:var(--gray-500);margin-bottom:3px">${label}</div>
    <div style="display:flex;align-items:center;gap:6px">
      <span style="font-size:13px;font-weight:600;flex:1;word-break:break-all">${value||'<span style="color:var(--gray-400);font-weight:400">미입력</span>'}</span>
      ${value ? `<button class="btn btn-ghost btn-sm" style="padding:2px 8px;font-size:11px;flex-shrink:0" onclick="htCopy(this.dataset.v)" data-v="${attr}">복사</button>` : ''}
    </div>
  </div>`;
}

function htCopy(text) {
  navigator.clipboard.writeText(text).then(() => {
    showSheetsBackupStatus('📋 복사됨', 'success');
  }).catch(() => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showSheetsBackupStatus('📋 복사됨', 'success');
    } catch { alert('클립보드 복사 실패'); }
  });
}

function toggleHometaxGroupIssued(txIdsStr, val) {
  txIdsStr.split(',').forEach(id => {
    const tx = transactions.find(t => t.id === id);
    if (tx) tx.taxInvoiceIssued = val;
  });
  saveTransactions();
  renderHometax(document.getElementById('page-hometax'));
}

// ── 홈택스 엑셀 일괄발급 파일 생성 ─────────────────────────
// 홈택스에서 내려받은 공식 '일괄작성 양식'을 읽어 헤더 위치를 찾고 그 열에 데이터를 채운다.
// 양식은 백업 대상(acc_ 접두사)이 아니도록 ht_ 키로 브라우저에만 보관한다.
const HT_TPL_KEY = 'ht_template_b64';
const HT_TPL_NAME = 'ht_template_name';

const HT_FIELD_LABELS = {
  date: '작성일자', total: '합계금액', supply: '공급가액(합계)', tax: '세액(합계)', rc: '영수/청구', memo: '비고',
  sBno: '공급자 등록번호', sSub: '공급자 종사업장번호', sName: '공급자 상호', sRep: '공급자 성명', sAddr: '공급자 주소',
  sType: '공급자 업태', sItem: '공급자 종목', sEmail: '공급자 이메일',
  rBno: '공급받는자 등록번호', rSub: '공급받는자 종사업장번호', rName: '공급받는자 상호', rRep: '공급받는자 성명', rAddr: '공급받는자 주소',
  rType: '공급받는자 업태', rItem: '공급받는자 종목', rEmail: '공급받는자 이메일'
};
const HT_ITEM_LABELS = { idate: '일자', iname: '품목', ispec: '규격', iqty: '수량', iprice: '단가', isupply: '공급가액', itax: '세액', imemo: '품목비고' };
const HT_REQUIRED = ['date', 'rBno', 'rName', 'supply', 'tax'];

function htNorm(s) { return String(s == null ? '' : s).replace(/[\s\r\n()\[\]{}*·:：\-_/]/g, '').replace(/필수|선택/g, ''); }
function htDigits(s) { return String(s || '').replace(/[^0-9]/g, ''); }

function htScalarKey(n) {
  const S = n.includes('공급자') && !n.includes('공급받는');
  const R = n.includes('공급받는');
  const side = S ? 's' : R ? 'r' : '';
  if (n.includes('작성일')) return 'date';
  if (side) {
    if (n.includes('종사업장')) return side + 'Sub';
    if (/등록번호|사업자번호|사업자등록/.test(n)) return side + 'Bno';
    if (/상호|법인명/.test(n)) return side + 'Name';
    if (/성명|대표/.test(n)) return side + 'Rep';
    if (n.includes('주소')) return side + 'Addr';
    if (n.includes('업태')) return side + 'Type';
    if (n.includes('종목')) return side + 'Item';
    if (/이메일|email/i.test(n)) return side + 'Email';
    return null;
  }
  if (n.includes('합계금액') || n === '합계') return 'total';
  if (n.includes('공급가액')) return 'supply';
  if (n.includes('세액')) return 'tax';
  if (/영수|청구/.test(n)) return 'rc';
  if (n.includes('비고')) return 'memo';
  return null;
}

function htItemKey(n) {
  if (!n) return null;
  if (n.includes('비고')) return 'imemo';
  if (/일자|월일/.test(n) || n === '월' || n === '일') return 'idate';
  if (n.includes('규격')) return 'ispec';
  if (n.includes('수량')) return 'iqty';
  if (n.includes('단가')) return 'iprice';
  if (n.includes('공급가액')) return 'isupply';
  if (n.includes('세액')) return 'itax';
  if (n.includes('품목') || n.includes('품명')) return 'iname';
  return null;
}

// 양식 시트에서 헤더 행을 찾고 열 → 필드 매핑을 만든다
function htAnalyzeTemplate(wb) {
  const KW = ['작성일', '등록번호', '상호', '성명', '주소', '공급가액', '세액', '합계', '품목', '수량', '단가', '비고', '이메일', '업태', '종목'];
  let best = null;
  wb.SheetNames.forEach(name => {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) return;
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
    for (let r = 0; r < Math.min(aoa.length, 40); r++) {
      const score = aoa[r].filter(v => { const n = htNorm(v); return n && KW.some(k => n.includes(k)); }).length;
      if (!best || score > best.score) best = { name, ws, aoa, headerRow: r, score };
    }
  });
  if (!best || best.score < 5) return null;

  const { ws, aoa, headerRow: hr } = best;
  const merges = ws['!merges'] || [];
  const maxCol = Math.max(...aoa.slice(0, hr + 1).map(r => r.length));
  const cellVal = (r, c) => {
    const v = aoa[r] && aoa[r][c];
    if (v !== '' && v != null) return String(v);
    const m = merges.find(m => m.s.r <= r && r <= m.e.r && m.s.c <= c && c <= m.e.c);
    if (m && (m.e.c - m.s.c) < 12 && aoa[m.s.r]) { const mv = aoa[m.s.r][m.s.c]; return mv == null ? '' : String(mv); }
    return '';
  };

  const scalar = {}, itemsMap = { 1: {}, 2: {}, 3: {}, 4: {} }, cols = [];
  const occur = {};
  let itemStart = -1;

  const labels = [];
  for (let c = 0; c < maxCol; c++) {
    const own = cellVal(hr, c);
    const parts = [];
    for (let r = Math.max(0, hr - 2); r <= hr; r++) {
      const v = cellVal(r, c);
      if (v && v !== parts[parts.length - 1] && (r === hr || v.length <= 15)) parts.push(v);
    }
    labels.push({ own, full: parts.join('') });
  }
  for (let c = 0; c < maxCol; c++) {
    if (itemStart < 0 && htNorm(labels[c].full).includes('품목') && !htNorm(labels[c].full).includes('비고')) itemStart = c;
  }

  for (let c = 0; c < maxCol; c++) {
    const { own, full } = labels[c];
    const nOwn = htNorm(own), nFull = htNorm(full);
    if (!nFull) continue;
    let assigned = null;

    if (itemStart >= 0 && c >= itemStart) {
      const key = htItemKey(nOwn) || htItemKey(nFull);
      if (key) {
        const dOwn = String(own).match(/(\d)\s*$/);
        const dFull = String(full).match(/(\d)/);
        occur[key] = (occur[key] || 0) + 1;
        const slot = dOwn ? Number(dOwn[1]) : dFull ? Number(dFull[1]) : occur[key];
        if (slot >= 1 && slot <= 4 && itemsMap[slot][key] == null) {
          itemsMap[slot][key] = c;
          assigned = `품목${slot} ${HT_ITEM_LABELS[key]}`;
        }
      }
    }
    if (!assigned) {
      const key = htScalarKey(nFull);
      if (key && scalar[key] == null) { scalar[key] = c; assigned = HT_FIELD_LABELS[key]; }
    }
    cols.push({ c, label: nFull || nOwn, assigned });
  }

  return { ws, sheetName: best.name, aoa, headerRow: hr, scalar, items: itemsMap, cols };
}

function htExportGroups() {
  const map = {};
  transactions.forEach(t => {
    if (t.type !== '매출' || t.taxInvoiceIssued) return;
    const v = vendors.find(v => v.id === t.vendorId);
    if (!v || !htDigits(v.businessNumber)) return;
    const month = t.date.slice(0, 7), key = v.id + '|' + month;
    (map[key] = map[key] || { key, vendor: v, month, txs: [] }).txs.push(t);
  });
  return Object.values(map).sort((a, b) => b.month.localeCompare(a.month) || a.vendor.companyName.localeCompare(b.vendor.companyName, 'ko'));
}

function htBuildInvoices(groups, o) {
  const warns = [], out = [], t0 = today();
  const cap = d => d > t0 ? t0 : d;
  const specOf = lineSpec;

  groups.forEach(g => {
    const label = `${g.vendor.companyName} ${g.month}`;
    const before = out.length;
    let exemptSkipped = 0;
    const taxableOf = t => t.items.filter(i => { const ex = i.taxExempt && !i.tax; if (ex) exemptSkipped++; return !ex; });

    const push = (date, txs, lines) => {
      const supply = lines.reduce((s, i) => s + i.supply, 0), tax = lines.reduce((s, i) => s + i.tax, 0);
      if (!lines.length) { warns.push(`${label}: 과세 품목이 없어 제외했습니다 (면세는 전자계산서로 별도 발행).`); return; }
      if (supply + tax <= 0) { warns.push(`${label}: 합계가 0 이하라 제외했습니다.`); return; }
      out.push({ vendor: g.vendor, date: cap(date), lines, supply, tax, txIds: txs.map(t => t.id), label });
    };

    if (o.mode === 'month') {
      const [y, m] = g.month.split('-').map(Number);
      const end = localDateStr(new Date(y, m, 0));
      let supply = 0, tax = 0;
      g.txs.forEach(t => taxableOf(t).forEach(i => { supply += i.amount || 0; tax += i.tax || 0; }));
      const lines = (supply || tax) ? [{ name: (o.monthName || '{월}월분 물품대').replace('{월}', m), spec: '', qty: '', price: '', supply, tax }] : [];
      push(end, g.txs, lines);
    } else {
      g.txs.forEach(t => {
        let lines = taxableOf(t).map(i => ({ name: i.itemName || '', spec: specOf(i), qty: i.quantity, price: i.unitPrice, supply: i.amount || 0, tax: i.tax || 0 }));
        if (lines.length > 4) {
          const rest = lines.slice(3);
          lines = lines.slice(0, 3).concat([{ name: `${rest[0].name} 외 ${rest.length - 1}건`, spec: '', qty: '', price: '',
            supply: rest.reduce((s, i) => s + i.supply, 0), tax: rest.reduce((s, i) => s + i.tax, 0) }]);
          warns.push(`${label} (${t.date}): 품목이 4개를 넘어 4번째 줄에 "외 N건"으로 합쳤습니다.`);
        }
        push(t.date, [t], lines);
      });
    }
    if (exemptSkipped && out.length > before) warns.push(`${label}: 면세 품목 ${exemptSkipped}줄은 세금계산서에서 제외했습니다 (전자계산서 별도 발행).`);
  });
  return { invoices: out, warns };
}

function htFillWorkbook(an, invoices, o) {
  const ws = an.ws;
  const range = XLSX.utils.decode_range(ws['!ref']);
  const start0 = o.startRow ? o.startRow - 1 : an.headerRow + 1;
  for (let r = start0; r <= range.e.r; r++)
    for (let c = range.s.c; c <= range.e.c; c++) delete ws[XLSX.utils.encode_cell({ r, c })];

  const ci = companyInfo;
  const fmtDate = d => o.dateFmt === 'dash' ? d : d.replace(/-/g, '');
  invoices.forEach((inv, n) => {
    const r = start0 + n, v = inv.vendor;
    const put = (c, val) => {
      if (c == null || val === '' || val == null) return;
      ws[XLSX.utils.encode_cell({ r, c })] = typeof val === 'number' ? { t: 'n', v: val } : { t: 's', v: String(val) };
      if (c > range.e.c) range.e.c = c;
    };
    const S = an.scalar;
    put(S.date, fmtDate(inv.date));
    put(S.sBno, htDigits(ci.businessNumber)); put(S.sName, ci.name); put(S.sRep, ci.representative);
    put(S.sAddr, ci.address); put(S.sEmail, ci.email); put(S.sType, ci.bizType); put(S.sItem, ci.bizItem);
    put(S.rBno, htDigits(v.businessNumber)); put(S.rName, v.companyName); put(S.rRep, v.representative);
    put(S.rAddr, v.address); put(S.rEmail, v.email); put(S.rType, v.bizType); put(S.rItem, v.bizItem);
    put(S.total, inv.supply + inv.tax); put(S.supply, inv.supply); put(S.tax, inv.tax);
    put(S.rc, o.rc);
    inv.lines.slice(0, 4).forEach((ln, k) => {
      const m = an.items[k + 1];
      put(m.iname, ln.name); put(m.ispec, ln.spec); put(m.iqty, ln.qty === '' ? '' : Number(ln.qty));
      put(m.iprice, ln.price === '' ? '' : Number(ln.price)); put(m.isupply, ln.supply); put(m.itax, ln.tax);
    });
  });
  range.e.r = Math.max(range.e.r, start0 + invoices.length - 1);
  ws['!ref'] = XLSX.utils.encode_range(range);
}

function htReadOptions() {
  return {
    mode: document.querySelector('input[name="htx-mode"]:checked')?.value || 'month',
    dateFmt: document.getElementById('htx-datefmt')?.value || 'plain',
    rc: document.getElementById('htx-rc')?.value || '청구',
    monthName: document.getElementById('htx-monthname')?.value.trim() || '{월}월분 물품대',
    startRow: parseInt(document.getElementById('htx-start')?.value, 10) || 0
  };
}

let _htxLastIds = [];

async function htLoadTemplate(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  if (!xlsxCheck()) return;
  const b64 = await new Promise((res, rej) => {
    const rd = new FileReader();
    rd.onload = () => res(String(rd.result).split(',')[1]);
    rd.onerror = () => rej(new Error('파일을 읽을 수 없습니다'));
    rd.readAsDataURL(file);
  }).catch(e => { alert(e.message); return null; });
  if (!b64) return;
  let wb;
  try { wb = XLSX.read(b64, { type: 'base64', cellStyles: true }); } catch (e) { alert('엑셀 파일이 아닙니다: ' + e.message); return; }
  if (!htAnalyzeTemplate(wb)) { alert('헤더(작성일자·공급가액 등)를 찾지 못했습니다.\n홈택스 [일괄작성 양식 내리기]로 받은 원본 파일인지 확인하세요.'); return; }
  try {
    localStorage.setItem(HT_TPL_KEY, b64);
    localStorage.setItem(HT_TPL_NAME, file.name);
  } catch { alert('양식을 저장하지 못했습니다 (브라우저 저장 공간 부족).'); return; }
  openHtExportModal();
}

function openHtExportModal() {
  const groups = htExportGroups();
  const tplName = localStorage.getItem(HT_TPL_NAME);
  const ci = companyInfo;
  const noBno = transactions.filter(t => t.type === '매출' && !t.taxInvoiceIssued && !htDigits((vendors.find(v => v.id === t.vendorId) || {}).businessNumber)).length;

  const rows = groups.map(g => {
    const supply = g.txs.reduce((s, t) => s + t.items.reduce((a, i) => a + (i.amount || 0), 0), 0);
    const tax    = g.txs.reduce((s, t) => s + t.items.reduce((a, i) => a + (i.tax || 0), 0), 0);
    return `<label style="display:flex;align-items:center;gap:8px;padding:5px 2px;border-bottom:1px solid var(--gray-100);cursor:pointer;font-size:13px">
      <input type="checkbox" class="htx-cb" data-key="${g.key}" checked>
      <span style="flex:1"><b>${g.vendor.companyName}</b> <span style="color:var(--gray-500)">${g.month} · ${g.txs.length}건</span></span>
      <span style="color:var(--gray-600)">${fmt(supply + tax)}원</span>
    </label>`;
  }).join('') || `<div class="empty-state" style="padding:16px"><p>발행할 미발행 매출이 없습니다</p></div>`;

  openModal('📥 홈택스 일괄발급 엑셀 만들기', `
    ${!htDigits(ci.businessNumber) ? `<div style="background:#fef3c7;border-radius:8px;padding:8px 12px;margin-bottom:10px;font-size:12.5px">⚠ 내 회사 사업자번호가 없습니다. 홈 → ⚙ 내 회사 정보에서 입력하세요.</div>` : ''}
    <div style="background:var(--gray-50);border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:12.5px">
      <b>① 홈택스 양식</b> — 홈택스 → 전자(세금)계산서 발급 → 일괄발급 → <b>[일괄작성 양식 내리기]</b>로 받은 파일을 한 번만 올려두세요.<br>
      ${tplName ? `<span style="color:var(--success)">✓ 저장된 양식: ${tplName}</span>` : '<span style="color:var(--danger)">아직 양식이 없습니다</span>'}
      <label class="btn btn-ghost btn-sm" style="cursor:pointer;margin-left:8px">${tplName ? '양식 교체' : '양식 올리기'}
        <input type="file" accept=".xlsx,.xls" style="display:none" onchange="htLoadTemplate(this)"></label>
    </div>
    <div style="font-size:13px;font-weight:700;margin-bottom:6px">② 발행 방식</div>
    <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px">
      <label style="cursor:pointer"><input type="radio" name="htx-mode" value="month" checked> 월합계 (업체·월별 1장)</label>
      <label style="cursor:pointer"><input type="radio" name="htx-mode" value="tx"> 건별 (거래 1건 = 1장, 품목 최대 4줄)</label>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px;margin-bottom:12px">
      <div class="form-group"><label>월합계 품목명</label><input id="htx-monthname" class="form-control" value="{월}월분 물품대"></div>
      <div class="form-group"><label>날짜 형식</label><select id="htx-datefmt" class="form-control"><option value="plain">20260930</option><option value="dash">2026-09-30</option></select></div>
      <div class="form-group"><label>영수/청구</label><select id="htx-rc" class="form-control"><option>청구</option><option>영수</option></select></div>
      <div class="form-group"><label>데이터 시작 행 (비우면 자동)</label><input id="htx-start" class="form-control" type="text" inputmode="numeric" placeholder="자동"></div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
      <span style="font-size:13px;font-weight:700">③ 발행할 대상 <span style="font-weight:400;color:var(--gray-500)">(미발행 매출 · 사업자번호 있는 거래처)</span></span>
      <label style="font-size:12px;cursor:pointer"><input type="checkbox" checked onchange="document.querySelectorAll('.htx-cb').forEach(c=>c.checked=this.checked)"> 전체</label>
    </div>
    ${noBno ? `<div style="font-size:11.5px;color:#92400e;margin-bottom:4px">사업자번호가 없는 거래처 매출 ${noBno}건은 목록에서 제외됐습니다.</div>` : ''}
    <div style="max-height:220px;overflow-y:auto;border:1px solid var(--gray-200);border-radius:8px;padding:2px 10px;margin-bottom:12px">${rows}</div>
    <div id="htx-preview"></div>
    <div id="htx-after"></div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">닫기</button>
      <button class="btn btn-ghost" onclick="htRun(false)">🔍 양식 분석 · 미리보기</button>
      <button class="btn btn-primary" onclick="htRun(true)">📥 엑셀 다운로드</button>
    </div>`, true);
}

function htRun(download) {
  if (!xlsxCheck()) return;
  const b64 = localStorage.getItem(HT_TPL_KEY);
  if (!b64) { alert('먼저 홈택스 양식 파일을 올려주세요.'); return; }
  if (download && !htDigits(companyInfo.businessNumber)) { alert('내 회사 사업자번호가 없습니다. 홈 → 내 회사 정보에서 입력하세요.'); return; }

  const keys = new Set([...document.querySelectorAll('.htx-cb:checked')].map(c => c.dataset.key));
  const groups = htExportGroups().filter(g => keys.has(g.key));
  if (!groups.length) { alert('발행할 대상을 선택하세요.'); return; }

  let wb;
  try { wb = XLSX.read(b64, { type: 'base64', cellStyles: true }); } catch (e) { alert('양식을 읽을 수 없습니다: ' + e.message); return; }
  const an = htAnalyzeTemplate(wb);
  if (!an) { alert('저장된 양식에서 헤더를 찾지 못했습니다. 양식을 다시 올려주세요.'); return; }

  const o = htReadOptions();
  const { invoices, warns } = htBuildInvoices(groups, o);
  const missing = HT_REQUIRED.filter(k => an.scalar[k] == null);
  const startRow = o.startRow || an.headerRow + 2;
  const under = (an.aoa[startRow - 1] || []).filter(v => v !== '' && v != null).slice(0, 6).join(' | ');

  const mappedRows = an.cols.map(c => `<tr><td style="font-size:11px;color:var(--gray-500)">${XLSX.utils.encode_col(c.c)}</td>
    <td style="font-size:12px">${c.label}</td>
    <td style="font-size:12px;color:${c.assigned ? 'var(--success)' : 'var(--gray-400)'}">${c.assigned || '비워둠'}</td></tr>`).join('');

  const invRows = invoices.slice(0, 5).map(i => `<tr><td>${i.label}</td><td>${i.date}</td>
    <td style="text-align:right">${fmt(i.supply)}</td><td style="text-align:right">${fmt(i.tax)}</td>
    <td>${i.lines.map(l => l.name).join(', ')}</td></tr>`).join('');

  document.getElementById('htx-preview').innerHTML = `
    <div style="border:1px solid var(--gray-200);border-radius:8px;padding:10px 12px;margin-bottom:10px;font-size:12.5px">
      <div style="margin-bottom:6px"><b>양식 분석</b> — 헤더 ${an.headerRow + 1}행 · 데이터는 <b>${startRow}행</b>부터 입력 · 세금계산서 <b>${invoices.length}장</b>
        ${invoices.length > 50 ? '<span style="color:#b45309"> · 한 파일 발급 한도(50건 전후)를 넘을 수 있으니 나눠서 만드세요</span>' : ''}</div>
      ${missing.length ? `<div style="color:var(--danger);margin-bottom:6px">⚠ 양식에서 못 찾은 필수 항목: ${missing.map(k => HT_FIELD_LABELS[k]).join(', ')}</div>` : ''}
      ${under ? `<div style="color:var(--gray-500);margin-bottom:6px">헤더 바로 아래 줄 내용: <i>${under}</i> — 예시·안내 문구면 '데이터 시작 행'을 아래로 조정하세요 (이 줄부터 덮어씁니다).</div>` : ''}
      ${warns.length ? `<div style="color:#92400e;margin-bottom:6px">${warns.map(w => '• ' + w).join('<br>')}</div>` : ''}
      <details><summary style="cursor:pointer;color:var(--gray-600)">열 매핑 보기 (${an.cols.filter(c => c.assigned).length}/${an.cols.length}열 채움)</summary>
        <div class="table-wrapper" style="max-height:180px;overflow-y:auto;margin-top:6px"><table><thead><tr><th>열</th><th>양식 항목</th><th>채우는 값</th></tr></thead><tbody>${mappedRows}</tbody></table></div>
      </details>
      ${invRows ? `<div class="table-wrapper" style="margin-top:8px"><table><thead><tr><th>대상</th><th>작성일자</th><th style="text-align:right">공급가액</th><th style="text-align:right">세액</th><th>품목</th></tr></thead><tbody>${invRows}</tbody></table></div>` : ''}
    </div>`;

  if (!download) return;
  if (!invoices.length) { alert('발행 가능한 세금계산서가 없습니다.'); return; }
  if (missing.length && !confirm(`양식에서 못 찾은 필수 항목이 있습니다:\n${missing.map(k => HT_FIELD_LABELS[k]).join(', ')}\n\n그대로 다운로드할까요?`)) return;

  htFillWorkbook(an, invoices, o);
  const ext = /\.xls$/i.test(localStorage.getItem(HT_TPL_NAME) || '') ? 'xls' : 'xlsx';
  XLSX.writeFile(wb, `홈택스일괄발급_${today().replace(/-/g, '')}.${ext}`);

  _htxLastIds = [...new Set(invoices.flatMap(i => i.txIds))];
  document.getElementById('htx-after').innerHTML = `
    <div style="background:#f0fdf4;border-radius:8px;padding:10px 12px;margin-bottom:10px;font-size:12.5px">
      ✓ 다운로드했습니다. 홈택스에 업로드해 <b>발급까지 마친 뒤</b> 아래 버튼으로 발행완료 표시하세요.
      <button class="btn btn-success btn-sm" style="margin-left:8px" onclick="htMarkExported()">✓ 이 ${_htxLastIds.length}건 발행완료 표시</button>
    </div>`;
}

function htMarkExported() {
  if (!_htxLastIds.length) return;
  if (!confirm(`${_htxLastIds.length}건을 발행완료로 표시할까요?\n(홈택스에서 실제 발급을 마친 경우에만 누르세요)`)) return;
  toggleHometaxGroupIssued(_htxLastIds.join(','), true);
  _htxLastIds = [];
  closeModal();
}

function openHometaxGuide() {
  openModal('📋 홈택스 전자세금계산서 발행 가이드', `
    <div style="font-size:14px;line-height:1.9;padding:4px">
      <ol style="padding-left:22px;margin:0">
        <li style="margin-bottom:10px">
          <b>홈택스 접속 후 로그인</b><br>
          <span style="font-size:12px;color:var(--gray-500)">www.hometax.go.kr → 공동인증서 또는 간편인증</span>
        </li>
        <li style="margin-bottom:10px">
          <b>발급 메뉴 이동</b><br>
          <span style="font-size:12px;color:var(--gray-500)">상단 <b>세금계산서·영수증·카드</b> → <b>전자세금계산서 발급</b> → <b>건별발급</b> (또는 월합계발급)</span>
        </li>
        <li style="margin-bottom:10px">
          <b>공급받는자 정보 입력</b><br>
          <span style="font-size:12px;color:var(--gray-500)">사업자번호 입력 후 확인 버튼으로 상호·대표자 자동완성 가능<br>이메일 입력 시 발급 즉시 거래처에게 자동 발송됩니다</span>
        </li>
        <li style="margin-bottom:10px">
          <b>공급내역 입력</b><br>
          <span style="font-size:12px;color:var(--gray-500)">작성일자 → 공급가액 → 세액 → 품목별 내역 순 입력<br>월합계 발행 시 공급가액·세액 합산값 입력</span>
        </li>
        <li style="margin-bottom:10px">
          <b>발급하기 클릭 후 인증서 서명</b><br>
          <span style="font-size:12px;color:var(--gray-500)">발급 즉시 국세청 전송, 거래처 이메일로도 자동 발송됩니다</span>
        </li>
        <li>
          <b>앱에서 발행완료 표시</b><br>
          <span style="font-size:12px;color:var(--gray-500)">발행 후 ✓ 발행완료 표시 버튼을 눌러 관리하세요</span>
        </li>
      </ol>
      <div style="background:#fef3c7;border-radius:8px;padding:12px 14px;margin-top:16px;font-size:13px">
        ⚠ <b>발행 기한</b>: 공급일이 속하는 달의 다음달 10일까지 발행해야 합니다.<br>
        지연 발행 시 공급가액의 0.5% 가산세가 부과될 수 있어요.
      </div>
    </div>
  `, true);
}

// ── 테이블 다중 정렬 ──────────────────────────────────────
const _sorts = {};
let _sortObs = null;
const _koCol = new Intl.Collator('ko');

function _parseSortVal(text) {
  const s = (text || '').replace(/,/g, '').replace(/원/g, '').trim();
  const n = parseFloat(s);
  return isNaN(n) ? s : n;
}

function applyTableSort(table) {
  const sid = table.dataset.sortId;
  const sorts = _sorts[sid];
  if (!sid || !sorts || !sorts.length) return;
  const tbody = table.querySelector('tbody');
  if (!tbody) return;
  const rows = [...tbody.rows];
  const keyed = rows.map(r => ({ r, k: sorts.map(({ col }) => _parseSortVal(r.cells[col]?.textContent)) }));
  keyed.sort((a, b) => {
    for (let i = 0; i < sorts.length; i++) {
      const av = a.k[i], bv = b.k[i], { dir } = sorts[i];
      const cmp = (typeof av === 'number' && typeof bv === 'number')
        ? av - bv
        : _koCol.compare(String(av), String(bv));
      if (cmp) return dir === 'asc' ? cmp : -cmp;
    }
    return 0;
  });
  _sortObs?.disconnect();
  const frag = document.createDocumentFragment();
  keyed.forEach(({ r }) => frag.appendChild(r));
  tbody.appendChild(frag);
  _renderSortBadges(table);
  _sortObs?.observe(document.querySelector('.main-content'), { subtree: true, childList: true });
}

function _renderSortBadges(table) {
  const sid = table.dataset.sortId;
  const sorts = _sorts[sid] || [];
  table.querySelectorAll('thead th').forEach((th, i) => {
    th.querySelector('.sort-badge')?.remove();
    const found = sorts.find(s => s.col === i);
    if (found) {
      const span = document.createElement('span');
      span.className = 'sort-badge';
      span.textContent = (found.dir === 'asc' ? ' ▲' : ' ▼') + (sorts.length > 1 ? sorts.indexOf(found) + 1 : '');
      th.appendChild(span);
    }
  });
}

// ── Init ──────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.nav-item').forEach(el => el.addEventListener('click', () => navigate(el.dataset.page)));
  document.getElementById('modal-close-btn').addEventListener('click', closeModal);
  document.getElementById('modal-overlay').addEventListener('click', e => {
    if (e.target === document.getElementById('modal-overlay')) closeModal();
  });

  // 테이블 정렬: 이벤트 위임 (클릭 = 단일정렬, Shift+클릭 = 다중정렬 추가)
  document.addEventListener('click', e => {
    const th = e.target.closest('table[data-sort-id] thead th:not(.no-sort)');
    if (!th) return;
    const table = th.closest('table');
    const sid   = table.dataset.sortId;
    if (!_sorts[sid]) _sorts[sid] = [];
    const sorts = _sorts[sid];
    const col   = [...th.parentElement.children].indexOf(th);
    const ei    = sorts.findIndex(s => s.col === col);

    if (e.shiftKey && sorts.length) {
      if (ei >= 0) { sorts[ei].dir = sorts[ei].dir === 'asc' ? 'desc' : 'asc'; }
      else          { sorts.push({ col, dir: 'asc' }); }
    } else {
      if (ei >= 0 && sorts.length === 1) { sorts[0].dir = sorts[0].dir === 'asc' ? 'desc' : 'asc'; }
      else { _sorts[sid] = [{ col, dir: 'asc' }]; }
    }
    applyTableSort(table);
  });

  // 페이지 재렌더 후 기존 정렬 자동 재적용
  _sortObs = new MutationObserver(() => {
    document.querySelectorAll('table[data-sort-id]').forEach(t => {
      if (_sorts[t.dataset.sortId]?.length) applyTableSort(t);
    });
  });
  _sortObs.observe(document.querySelector('.main-content'), { subtree: true, childList: true });

  renderSidebarBiz();
  render('home');
  renderBackupStatus();
  const synced = sessionStorage.getItem('acc_auto_synced');
  if (synced) {
    sessionStorage.removeItem('acc_auto_synced');
    const msg = { undo: '↩ 복원 직전 상태로 되돌렸습니다', pull: '☁ 구글시트 데이터로 맞췄습니다', snapshot: '↩ 스냅샷 시점으로 되돌렸습니다', latest: '🔎 가장 최근 데이터로 복원했습니다' }[synced] || '☁ 다른 기기의 변경사항을 불러왔습니다';
    showSheetsBackupStatus(msg, 'success');
  }
  (async () => { await cloudInit(); lockInit(); })();
});

// ── AI_SALES_NAVI_START ──
(() => {
  const KEY_LOCAL_API = 'ledger_sales_gemini_key';
  const KEY_LOCAL_MODEL = 'ledger_sales_gemini_model';
  const KEY_SHARED_API = 'acc_sales_gemini_key';
  const KEY_SHARED_STATE = 'acc_sales_state_v2';

  const DEFAULT_PROFILES = {
    hanjin: {
      company: '(주)한진',
      team: '물류영업팀',
      name: '김은성',
      title: '매니저',
      phone: '010-0000-0000',
      email: '',
      strength: '전국 직영 거점·콜드체인 센터, 1~25톤 고정 배차망, 실시간 TMS 관제 및 복화 원가절감',
    },
    xo: {
      company: '엑스오패키징',
      team: '직공급 영업팀',
      name: '김은성',
      title: '대표',
      phone: '010-0000-0000',
      email: '',
      strength: '스티로폼·아이스팩·친환경 종이보냉박스·손잡이형파우치 중소 브랜드 공장 직공급, 무료 샘플 발송 및 포장원가 절감',
    },
  };

  const XO_PRODUCTS = [
    {
      id: 'styrofoam',
      name: '스티로폼',
      desc: '고밀도 EPS 보냉박스 · 다양한 규격 · 공장 직공급 단가 절감',
      pitch: '고밀도 EPS 스티로폼 박스는 규격별 상시 재고와 공장 직공급 단가로 기존 대비 6~12% 포장비 절감이 가능합니다.',
    },
    {
      id: 'icepack',
      name: '아이스팩',
      desc: '물 100% 친환경 / 젤 아이스팩 · 누수·터짐 방지 · 합포장 최적화',
      pitch: '물 100% 친환경 아이스팩 및 고강도 젤 아이스팩을 박스와 합배송 공급해 터짐 클레임과 발주 번거로움을 동시에 줄여드립니다.',
    },
    {
      id: 'coolerbox',
      name: '보냉박스',
      desc: '친환경 종이보냉박스 · 100% 종이 분리배출 · 프리미엄 선물/정기배송',
      pitch: '친환경 종이보냉박스는 스티로폼 분리배출 부담 없이 100% 종이 배출이 가능하며, 우수한 단열력으로 프리미엄 브랜드 이미지까지 높여줍니다.',
    },
    {
      id: 'pouch',
      name: '손잡이형파우치',
      desc: '은박 보냉 손잡이형 파우치 · 간편 픽업·배달·선물세트·소포장',
      pitch: '손잡이형 보냉 파우치는 별도 쇼핑백 없이 깔끔한 픽업·선물·소포장 출고가 가능해 고객 만족도와 작업 효율을 높여줍니다.',
    },
  ];

  const HJ_STRENGTHS = [
    { id: 'price', label: '단가 경쟁력', line: '구간별 복수 협력사 비교와 왕복 복화 배차로 불필요한 공차 비용을 줄여 합리적인 운임을 제안드립니다.' },
    { id: 'union', label: '무파업·안정 운영', line: '직영 차량과 대체 배차 풀을 상시 운영해 성수기나 돌발 변수에도 출고 지연 없는 안정 운영을 보장합니다.' },
    { id: 'funds', label: '재무·자금력', line: '탄탄한 재무 건전성과 정산 체계를 바탕으로 장기 계약 및 거점 투자까지 안정적으로 수행합니다.' },
    { id: 'hub', label: '인근 직영 거점', line: '귀사 사업장 인근 한진 직영 물류센터와 간선 네트워크를 연계해 리드타임과 긴급 대응 속도를 단축합니다.' },
    { id: 'track', label: '동종 업종 실적', line: '동종 산업군 대형 화주사의 장기 3PL·운송 수행 경험과 검증된 표준 SOP를 그대로 적용할 수 있습니다.' },
  ];

  const HJ_REFS = [
    { id: 'food', label: '식품·콜드체인', snippet: '국내 대표 식품 제조사의 전국 저온·상온 통합 물류 및 성수기 일 1,200대 규모 정시 배송을 무사고로 수행한 실적이 있습니다.' },
    { id: 'retail', label: '유통·이커머스', snippet: '대형 유통·이커머스 화주사의 수도권 허브 입고·피킹·익일 배송(정시율 99.4%)을 전담 운영한 레퍼런스를 보유하고 있습니다.' },
    { id: 'mfg', label: '제조·산업재', snippet: '중부권 제조 공장의 원자재 보관부터 전국 5톤·11톤 간선 배차까지 원스톱 3PL로 전환해 물류비를 9% 절감한 사례가 있습니다.' },
    { id: 'port', label: '수출입·항만', snippet: '부산신항·인천항 컨테이너 터미널 직연계와 보세창고·내륙 셔틀 통합 운영으로 디머리지 비용을 최소화한 실적이 있습니다.' },
  ];

  const HJ_GOALS = [
    { id: 'first', label: '첫 제안 (단서 기반)' },
    { id: 'followup', label: '미팅 재요청' },
    { id: 'proposal', label: '제안서·견적 송부' },
  ];

  const HJ_ATTACH = ['한진_맞춤_회사소개서.pdf', '구간별_비교_견적서.xlsx', '맞춤_물류_제안서.pptx'];

  let _seedTargets = [{"id":"xo_1","biz":"xo","industry":"한우/정육","name":"대한민국농수산","channel":"스마트스토어(공정위확보)","url":"https://koreanssan.com/","smartstoreUrl":"https://brand.naver.com/koreasusan1","emails":["whdcjd20@naver.com"],"phone":"02-168-8170","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 대한민국농수산 · 대표 정종청","followers":1492103,"wish":1752,"reviews":40000,"grade":""},{"id":"xo_2","biz":"xo","industry":"밀키트/간편식","name":"땡큐파머스","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/thankyoufarmers","smartstoreUrl":"https://brand.naver.com/thankyoufarmers","emails":["ty5229@naver.com"],"phone":"02-1833-3132","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)땡큐파머스 · 대표 이태엽 · 경기도 구리시","followers":801271,"wish":2818,"reviews":42000,"grade":""},{"id":"xo_3","biz":"xo","industry":"과일/농산","name":"과일꾼","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/fruitggun","smartstoreUrl":"https://brand.naver.com/fruitggun","emails":["fruitggun@naver.com"],"phone":"01083806278","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"농업회사법인주식회사과일꾼 · 대표 김성호 · 전라남도 나주시","followers":764845,"wish":1046,"reviews":18000,"grade":""},{"id":"xo_4","biz":"xo","industry":"게장/젓갈","name":"훈훈수산","channel":"스마트스토어+자사몰","url":"https://hunhun.co.kr/","smartstoreUrl":"https://brand.naver.com/hunhunsusan","emails":["hunhun_sp@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":651318,"wish":1860,"reviews":41000,"grade":"프리미엄"},{"id":"xo_5","biz":"xo","industry":"수산물","name":"비비수산","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/bbsusan","smartstoreUrl":"https://brand.naver.com/bbsusan","emails":["bmkim@bbsusan.com"],"phone":"010-2834-4138","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 비비수산 · 대표 박효진 · 부산광역시 강서구","followers":606248,"wish":1228,"reviews":26000,"grade":""},{"id":"xo_6","biz":"xo","industry":"수산물","name":"인어교주해적단","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/tpirates","smartstoreUrl":"https://brand.naver.com/tpirates","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":412691,"wish":467,"reviews":85000,"grade":"프리미엄"},{"id":"xo_7","biz":"xo","industry":"게장/젓갈","name":"장사의신몰","channel":"스마트스토어+자사몰","url":"https://jangsinmall.co.kr/","smartstoreUrl":"https://smartstore.naver.com/jangsinmall","emails":["dusonfood@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":412573,"wish":4010,"reviews":16000,"grade":"플래티넘"},{"id":"xo_8","biz":"xo","industry":"한우/정육","name":"엄마네한우","channel":"스마트스토어+자사몰","url":"https://www.momshanwoo.co.kr/","smartstoreUrl":"https://brand.naver.com/momshanwoo","emails":["djaaksp9911@naver.com"],"phone":"1877-4495","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"한우 정육 냉장택배 보냉 적합","followers":398820,"wish":17455,"reviews":10000,"grade":"프리미엄"},{"id":"xo_9","biz":"xo","industry":"밀키트/간편식","name":"백년밥상","channel":"스마트스토어+자사몰","url":"https://100bs.kr/","smartstoreUrl":"https://brand.naver.com/goodfoods","emails":["farmtt@naver.com","help@goodymall.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"신선·간편식 B2C 전문몰","followers":389094,"wish":637,"reviews":23000,"grade":""},{"id":"xo_10","biz":"xo","industry":"떡/디저트","name":"인포벨홈쇼핑","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/infobell","smartstoreUrl":"https://smartstore.naver.com/infobell","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":373855,"wish":1703,"reviews":7090,"grade":"프리미엄"},{"id":"xo_11","biz":"xo","industry":"게장/젓갈","name":"셰프애찬","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/chefechan","smartstoreUrl":"https://brand.naver.com/chefechan","emails":["owenfood0918@naver.com"],"phone":"1800-5147","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사 오웬푸드셰프애찬 · 대표 박우연 · 대전광역시 동구","followers":351242,"wish":0,"reviews":0,"grade":""},{"id":"xo_12","biz":"xo","industry":"김치","name":"더싱싱","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/thesingsing","smartstoreUrl":"https://brand.naver.com/thesingsing","emails":["thesingsingmall@naver.com"],"phone":"062-714-2552","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"더싱싱 주식회사 · 대표 손수은","followers":336753,"wish":1315,"reviews":60000,"grade":""},{"id":"xo_13","biz":"xo","industry":"과일/농산","name":"인하네","channel":"스마트스토어(공정위확보)","url":"https://inhane.com/","smartstoreUrl":"https://smartstore.naver.com/inhane","emails":["inhane1010@naver.com"],"phone":"010-2446-6652","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"인하네 농업회사법인 주식회사 · 대표 김지혜 · 제주특별자치도 서귀포시","followers":336188,"wish":0,"reviews":3685,"grade":""},{"id":"xo_14","biz":"xo","industry":"한우/정육","name":"유기농마루","channel":"스마트스토어(공정위확보)","url":"https://organicmaru.co.kr/","smartstoreUrl":"https://brand.naver.com/organicmaru","emails":["gustjs04@naver.com"],"phone":"062-1588-4057","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 주식회사 유기농마루 · 대표 김상범","followers":331161,"wish":125,"reviews":1975,"grade":""},{"id":"xo_15","biz":"xo","industry":"한우/정육","name":"화려한우","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/gorgeouscowofficial","smartstoreUrl":"https://brand.naver.com/gorgeouscowofficial","emails":[],"phone":"070-8065-3845","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":319172,"wish":12051,"reviews":144000,"grade":"프리미엄"},{"id":"xo_16","biz":"xo","industry":"수산물","name":"더꽃게","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/thecrab44","smartstoreUrl":"https://brand.naver.com/thecrab44","emails":["thecrab44@naver.com"],"phone":"032-710-9860","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 더꽃게 · 대표 정지영 · 인천광역시 계양구","followers":311383,"wish":572,"reviews":10000,"grade":""},{"id":"xo_17","biz":"xo","industry":"밀키트/간편식","name":"극소수","channel":"스마트스토어(공정위확보)","url":"https://inausmall.com/","smartstoreUrl":"https://smartstore.naver.com/kuksosu","emails":["inaus122@inaus.co.kr"],"phone":"02-2260-5703","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)조세통람 · 대표 서원진","followers":309138,"wish":8354,"reviews":25000,"grade":"플래티넘"},{"id":"xo_18","biz":"xo","industry":"수산물","name":"구룡포 하모니과메기","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/hamonni","smartstoreUrl":"https://smartstore.naver.com/hamonni","emails":["hamonni@naver.com"],"phone":"010-2292-1786","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 하모니과메기 · 대표 진혜경","followers":307796,"wish":629,"reviews":10000,"grade":"플래티넘"},{"id":"xo_19","biz":"xo","industry":"밀키트/간편식","name":"집에서 먹자","channel":"스마트스토어+자사몰","url":"https://zipmuk.com/","smartstoreUrl":"https://brand.naver.com/zipmuk","emails":["fs6066@naver.com"],"phone":"070-7717-7914","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":262539,"wish":7743,"reviews":260000,"grade":"프리미엄"},{"id":"xo_20","biz":"xo","industry":"김치","name":"선화동매운김치","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/djhotkimchi","smartstoreUrl":"https://brand.naver.com/djhotkimchi","emails":["dakang2893@naver.com"],"phone":"042-242-5529","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"선화동매운실비김치 주식회사 · 대표 김정민","followers":233667,"wish":3756,"reviews":126000,"grade":""},{"id":"xo_21","biz":"xo","industry":"다이어트/닭","name":"한끼통살","channel":"스마트스토어+자사몰","url":"https://hankkitongsal.com/","smartstoreUrl":"https://brand.naver.com/hanggitongsal","emails":["atem@egnis.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":233046,"wish":773,"reviews":44000,"grade":""},{"id":"xo_22","biz":"xo","industry":"밀키트/간편식","name":"인생식탁","channel":"스마트스토어+자사몰","url":"https://www.lifetablehub.com/","smartstoreUrl":"https://brand.naver.com/local","emails":["sousa1977@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":231000,"wish":0,"reviews":29000,"grade":""},{"id":"xo_23","biz":"xo","industry":"다이어트/닭","name":"굿스푼 다이어트","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/goodspoon","smartstoreUrl":"https://brand.naver.com/goodspoon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":226841,"wish":1378,"reviews":17000,"grade":""},{"id":"xo_24","biz":"xo","industry":"다이어트/닭","name":"아임닭","channel":"스마트스토어+자사몰","url":"https://www.imdak.co.kr/","smartstoreUrl":"https://brand.naver.com/imdak","emails":["imdak_mkt@wiseux.com"],"phone":"1661-0352","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":225767,"wish":915,"reviews":411000,"grade":""},{"id":"xo_25","biz":"xo","industry":"반찬/국탕","name":"참도깨비","channel":"스마트스토어(공정위확보)","url":"https://zfood.co.kr/","smartstoreUrl":"https://brand.naver.com/lohasmart","emails":["edn@zfood.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"참도깨비유통 · 대표 전기웅","followers":225210,"wish":2502,"reviews":65000,"grade":""},{"id":"xo_26","biz":"xo","industry":"떡/디저트","name":"널담","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/nuldam","smartstoreUrl":"https://brand.naver.com/nuldam","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":221374,"wish":6101,"reviews":76000,"grade":""},{"id":"xo_27","biz":"xo","industry":"과일/농산","name":"제주아꼼이네","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/jejuakkome","smartstoreUrl":"https://brand.naver.com/jejuakkome","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":202684,"wish":726,"reviews":5749,"grade":""},{"id":"xo_28","biz":"xo","industry":"밀키트/간편식","name":"곱창파는 청년들","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/goppacheong","smartstoreUrl":"https://brand.naver.com/goppacheong","emails":["jihyang2019@naver.com"],"phone":"010-9447-0030","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"곱창파는 청년들 · 대표 박지성 · 충청북도 충주시","followers":194103,"wish":3795,"reviews":233000,"grade":""},{"id":"xo_29","biz":"xo","industry":"김치","name":"김치명가 운림가","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/unlimga","smartstoreUrl":"https://brand.naver.com/unlimga","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":180277,"wish":0,"reviews":42000,"grade":""},{"id":"xo_30","biz":"xo","industry":"밀키트/간편식","name":"엉파","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/unclenpapa","smartstoreUrl":"https://smartstore.naver.com/unclenpapa","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":176360,"wish":474,"reviews":2354,"grade":"플래티넘"},{"id":"xo_31","biz":"xo","industry":"펫푸드/화식","name":"개밥왕","channel":"스마트스토어+자사몰","url":"https://www.onhealpet.com/","smartstoreUrl":"https://smartstore.naver.com/gaebabking","emails":["betterek@on-heal.co.kr","dbwodnr51@on-hea.co.kr"],"phone":"010-7134-3615","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"펫 화식 냉동택배 보냉 적합","followers":175099,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_32","biz":"xo","industry":"수산물","name":"그램원","channel":"스마트스토어(공정위확보)","url":"https://gramwonplus.com/","smartstoreUrl":"https://brand.naver.com/gramwon","emails":["gramwonfood@gmail.com"],"phone":"010-7324-1950","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 그램원 · 대표 김태석 · 부산광역시 서구","followers":164412,"wish":740,"reviews":23000,"grade":""},{"id":"xo_33","biz":"xo","industry":"떡/디저트","name":"명가삼대떡집","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/myeongga","smartstoreUrl":"https://brand.naver.com/myeongga","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":158452,"wish":2697,"reviews":10000,"grade":""},{"id":"xo_34","biz":"xo","industry":"반찬/국탕","name":"삼형제고기","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/3bgogi","smartstoreUrl":"https://brand.naver.com/3bgogi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":150847,"wish":97,"reviews":2336,"grade":""},{"id":"xo_35","biz":"xo","industry":"수산물","name":"바다의품격","channel":"스마트스토어 인기셀러","url":"https://hongpoom.com/","smartstoreUrl":"https://smartstore.naver.com/badapoomm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"바다의품격 · 대표 이가진","followers":150462,"wish":1160,"reviews":19000,"grade":"플래티넘"},{"id":"xo_36","biz":"xo","industry":"김치","name":"더 테이블","channel":"스마트스토어 인기셀러","url":"https://jejuonthetable.com/","smartstoreUrl":"https://smartstore.naver.com/andablanc","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"제주 온 더 테이블 · 대표 유나위","followers":148004,"wish":3171,"reviews":92000,"grade":"빅파워"},{"id":"xo_37","biz":"xo","industry":"수산물","name":"제주반했어","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/fallinlovefish","smartstoreUrl":"https://brand.naver.com/fallinlovefish","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":147197,"wish":7983,"reviews":75000,"grade":""},{"id":"xo_38","biz":"xo","industry":"수산물","name":"두팜","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/doofarm","smartstoreUrl":"https://brand.naver.com/doofarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":146613,"wish":5066,"reviews":59000,"grade":""},{"id":"xo_39","biz":"xo","industry":"한우/정육","name":"소소한형제","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/sosobro","smartstoreUrl":"https://brand.naver.com/sosobro","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":145866,"wish":9523,"reviews":101000,"grade":""},{"id":"xo_40","biz":"xo","industry":"수산물","name":"바른씨","channel":"스마트스토어(공정위확보)","url":"https://goodsea.co.kr/","smartstoreUrl":"https://brand.naver.com/goodsea","emails":["mchu37@nate.com"],"phone":"051-988-2105","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 바른씨 · 대표 추명화 · 부산광역시 사하구","followers":144480,"wish":2148,"reviews":77000,"grade":""},{"id":"xo_41","biz":"xo","industry":"김치","name":"파밍몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/farming_mall","smartstoreUrl":"https://smartstore.naver.com/farming_mall","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":141880,"wish":103,"reviews":4090,"grade":""},{"id":"xo_42","biz":"xo","industry":"밀키트/간편식","name":"하이마블","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/highmarble","smartstoreUrl":"https://brand.naver.com/highmarble","emails":["highmarblefarm@naver.com"],"phone":"010-2054-7194","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"하이마블영농조합법인 · 대표 정왕용","followers":137916,"wish":172,"reviews":4992,"grade":""},{"id":"xo_43","biz":"xo","industry":"게장/젓갈","name":"여수 나래식품","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/naraefood","smartstoreUrl":"https://brand.naver.com/naraefood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":137220,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_44","biz":"xo","industry":"다이어트/닭","name":"알엠푸드","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/6ki","smartstoreUrl":"https://brand.naver.com/6ki","emails":["kim653855@g-mail.net"],"phone":"010-2229-9480","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"아엠푸드펙토리 주식회사 · 대표 이석상","followers":136540,"wish":1490,"reviews":38000,"grade":""},{"id":"xo_45","biz":"xo","industry":"다이어트/닭","name":"피키다이어트","channel":"스마트스토어+자사몰","url":"https://pickydiet.co.kr/","smartstoreUrl":"https://smartstore.naver.com/pickydiet","emails":["help@foodnamoo.com"],"phone":"070-4497-3880","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":133262,"wish":472,"reviews":33000,"grade":""},{"id":"xo_46","biz":"xo","industry":"과일/농산","name":"다농이네","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/danongene","smartstoreUrl":"https://smartstore.naver.com/danongene","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":129491,"wish":24,"reviews":7112,"grade":""},{"id":"xo_47","biz":"xo","industry":"한우/정육","name":"솔직한농부","channel":"스마트스토어 인기셀러","url":"https://solgik.com/","smartstoreUrl":"https://smartstore.naver.com/solgik","emails":[],"phone":"061-335-4667","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"솔직한농부 · 대표 이은민","followers":128634,"wish":48,"reviews":12000,"grade":"프리미엄"},{"id":"xo_48","biz":"xo","industry":"김치","name":"고삐","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gobby","smartstoreUrl":"https://smartstore.naver.com/gobby","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":127529,"wish":0,"reviews":28000,"grade":""},{"id":"xo_49","biz":"xo","industry":"김치","name":"마녀바스켓","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/todam2015","smartstoreUrl":"https://brand.naver.com/todam2015","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":124200,"wish":33,"reviews":10000,"grade":"씨앗"},{"id":"xo_50","biz":"xo","industry":"반찬/국탕","name":"고수의집밥","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/gosoo","smartstoreUrl":"https://brand.naver.com/gosoo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":124066,"wish":0,"reviews":24000,"grade":""},{"id":"xo_51","biz":"xo","industry":"떡/디저트","name":"제주사월","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jeju4moon","smartstoreUrl":"https://smartstore.naver.com/jeju4moon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":115674,"wish":451,"reviews":8229,"grade":"빅파워"},{"id":"xo_52","biz":"xo","industry":"한우/정육","name":"이겼소","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/wincow","smartstoreUrl":"https://brand.naver.com/wincow","emails":["quiks28@naver.com"],"phone":"010-7274-4243","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 이겼소 · 대표 박두수","followers":112935,"wish":7519,"reviews":87000,"grade":""},{"id":"xo_53","biz":"xo","industry":"수산물","name":"신선만","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/sinsunbay","smartstoreUrl":"https://smartstore.naver.com/sinsunbay","emails":["junsubong@gmail.com"],"phone":"010-8989-7656","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 신선만 · 대표 김희정","followers":110814,"wish":2680,"reviews":7603,"grade":""},{"id":"xo_54","biz":"xo","industry":"수산물","name":"벌크푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/markfood","smartstoreUrl":"https://smartstore.naver.com/markfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":107381,"wish":0,"reviews":9098,"grade":"플래티넘"},{"id":"xo_55","biz":"xo","industry":"수산물","name":"미소과메기","channel":"스마트스토어 인기셀러","url":"https://smile88.co.kr/","smartstoreUrl":"https://smartstore.naver.com/smile88","emails":[],"phone":"054-244-2540","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"미소과메기 · 대표 윤종열","followers":107266,"wish":15635,"reviews":48295,"grade":"플래티넘"},{"id":"xo_56","biz":"xo","industry":"수산물","name":"달콤한농부들","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sweetfarmers","smartstoreUrl":"https://smartstore.naver.com/sweetfarmers","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":102204,"wish":1402,"reviews":37000,"grade":""},{"id":"xo_57","biz":"xo","industry":"떡/디저트","name":"픽미푸드","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/pickmefood","smartstoreUrl":"https://brand.naver.com/pickmefood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":101817,"wish":757,"reviews":10000,"grade":"프리미엄"},{"id":"xo_58","biz":"xo","industry":"다이어트/닭","name":"다신샵다이어트","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/dietshin","smartstoreUrl":"https://brand.naver.com/dietshin","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":99041,"wish":959,"reviews":1614,"grade":""},{"id":"xo_59","biz":"xo","industry":"한우/정육","name":"엄지 농수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/the_homme","smartstoreUrl":"https://smartstore.naver.com/the_homme","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":97202,"wish":414,"reviews":3037,"grade":"플래티넘"},{"id":"xo_60","biz":"xo","industry":"한우/정육","name":"안심한우축산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nhansim","smartstoreUrl":"https://smartstore.naver.com/nhansim","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":96848,"wish":5396,"reviews":28000,"grade":"프리미엄"},{"id":"xo_61","biz":"xo","industry":"수산물","name":"일공푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/freshgul","smartstoreUrl":"https://smartstore.naver.com/freshgul","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":94067,"wish":2974,"reviews":114000,"grade":"플래티넘"},{"id":"xo_62","biz":"xo","industry":"다이어트/닭","name":"닭고기몰","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/dakgogimall","smartstoreUrl":"https://smartstore.naver.com/dakgogimall","emails":["nayoun3566@naver.com"],"phone":"02-2296-6364","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)닭고기거래소 · 대표 표영준 · 경기도 포천시","followers":93913,"wish":0,"reviews":17000,"grade":"플래티넘"},{"id":"xo_63","biz":"xo","industry":"김치","name":"푸드공작소","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/foodcraft","smartstoreUrl":"https://smartstore.naver.com/foodcraft","emails":["cjhmir@naver.com"],"phone":"010-6324-6427","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 푸드공작소 · 대표 최진호 · 광주광역시 서구","followers":93558,"wish":408,"reviews":92000,"grade":"프리미엄"},{"id":"xo_64","biz":"xo","industry":"수산물","name":"완도총각네수산물","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wando1","smartstoreUrl":"https://smartstore.naver.com/wando1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":93527,"wish":2065,"reviews":95000,"grade":"빅파워"},{"id":"xo_65","biz":"xo","industry":"유제품/건강","name":"싸리재","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ssarijai","smartstoreUrl":"https://smartstore.naver.com/ssarijai","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":93236,"wish":102,"reviews":2519,"grade":"프리미엄"},{"id":"xo_66","biz":"xo","industry":"수산물","name":"청해수산몰","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/chsusanmall","smartstoreUrl":"https://smartstore.naver.com/chsusanmall","emails":["cheoghaedream@naver.com"],"phone":"010-2506-5966","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"어업회사법인 청해수산 주식회사 · 대표 김혜준 · 전라남도 완도군","followers":92858,"wish":0,"reviews":22000,"grade":"프리미엄"},{"id":"xo_67","biz":"xo","industry":"밀키트/간편식","name":"다이닝마켓","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/diningmarket","smartstoreUrl":"https://smartstore.naver.com/diningmarket","emails":["sangki1323@naver.com"],"phone":"010-2377-4534","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 미트다이닝랩 · 대표 최상기 · 경기도 김포시","followers":91611,"wish":652,"reviews":182000,"grade":"빅파워"},{"id":"xo_68","biz":"xo","industry":"반찬/국탕","name":"푸드케어","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/foodcare-cle","smartstoreUrl":"https://brand.naver.com/foodcare-cle","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":90555,"wish":638,"reviews":11000,"grade":""},{"id":"xo_69","biz":"xo","industry":"김치","name":"프레쉬하임","channel":"스마트스토어(공정위확보)","url":"https://freshheim.co.kr/","smartstoreUrl":"https://brand.naver.com/freshheim","emails":["earth_mars@naver.com"],"phone":"1566-3887","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"프레쉬하임(FRESHHEIM) · 대표 박세호","followers":90319,"wish":2850,"reviews":183000,"grade":""},{"id":"xo_70","biz":"xo","industry":"과일/농산","name":"원뽀농원","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/one4farm","smartstoreUrl":"https://brand.naver.com/one4farm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":88024,"wish":0,"reviews":2022,"grade":"프리미엄"},{"id":"xo_71","biz":"xo","industry":"수산물","name":"자연에더","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/miga01","smartstoreUrl":"https://brand.naver.com/miga01","emails":["miga01@hanmail.net"],"phone":"010-2322-3357","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)자연에더 · 대표 송대석","followers":86830,"wish":13,"reviews":6605,"grade":""},{"id":"xo_72","biz":"xo","industry":"게장/젓갈","name":"알품게 삼대인천게장","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/alpumge","smartstoreUrl":"https://brand.naver.com/alpumge","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":82192,"wish":6178,"reviews":177000,"grade":""},{"id":"xo_73","biz":"xo","industry":"떡/디저트","name":"김씨언니마켓","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/sisterkim","smartstoreUrl":"https://brand.naver.com/sisterkim","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":81658,"wish":635,"reviews":4348,"grade":""},{"id":"xo_74","biz":"xo","industry":"반찬/국탕","name":"초정담","channel":"스마트스토어+자사몰","url":"https://chojeongdam.com/","smartstoreUrl":"https://brand.naver.com/chojeongdam","emails":["factory@chojeongdam.com"],"phone":"043-211-9925","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":75374,"wish":2920,"reviews":36000,"grade":""},{"id":"xo_75","biz":"xo","industry":"수산물","name":"일등푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/skseafood","smartstoreUrl":"https://smartstore.naver.com/skseafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":74039,"wish":849,"reviews":23000,"grade":"프리미엄"},{"id":"xo_76","biz":"xo","industry":"밀키트/간편식","name":"한만두스토어","channel":"스마트스토어+자사몰","url":"https://hanmandushop.com/","smartstoreUrl":"https://brand.naver.com/hanmandoo","emails":["nmk10045@naver.com","support@snapvi.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"냉동만두 B2C 소매 브랜드","followers":72413,"wish":577,"reviews":37000,"grade":""},{"id":"xo_77","biz":"xo","industry":"떡/디저트","name":"하담몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hadammall","smartstoreUrl":"https://smartstore.naver.com/hadammall","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":71215,"wish":38,"reviews":942,"grade":"플래티넘"},{"id":"xo_78","biz":"xo","industry":"수산물","name":"농부가된해적왕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/job-flower92","smartstoreUrl":"https://smartstore.naver.com/job-flower92","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":71010,"wish":33,"reviews":7957,"grade":"빅파워"},{"id":"xo_79","biz":"xo","industry":"떡/디저트","name":"명가삼맥","channel":"스마트스토어+자사몰","url":"https://mgchal.com/","smartstoreUrl":"https://brand.naver.com/mgchal","emails":["namsu700@naver.com"],"phone":"02-3431-6637","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":70563,"wish":1327,"reviews":20000,"grade":""},{"id":"xo_80","biz":"xo","industry":"밀키트/간편식","name":"맛꾼밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mggtable","smartstoreUrl":"https://smartstore.naver.com/mggtable","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":69367,"wish":692,"reviews":2153,"grade":"프리미엄"},{"id":"xo_81","biz":"xo","industry":"펫푸드/화식","name":"듀먼","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/dhuman","smartstoreUrl":"https://brand.naver.com/dhuman","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":68971,"wish":1281,"reviews":18000,"grade":""},{"id":"xo_82","biz":"xo","industry":"수산물","name":"통영밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hotlead1","smartstoreUrl":"https://smartstore.naver.com/hotlead1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":68347,"wish":850,"reviews":41000,"grade":"빅파워"},{"id":"xo_83","biz":"xo","industry":"수산물","name":"샘물수산","channel":"스마트스토어(공정위확보)","url":"https://padadak.co.kr/","smartstoreUrl":"https://smartstore.naver.com/padadak","emails":["padadak1@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"샘물수산 · 대표 이치우","followers":67520,"wish":1800,"reviews":108032,"grade":"플래티넘"},{"id":"xo_84","biz":"xo","industry":"다이어트/닭","name":"더베네푸드 다이어트","channel":"스마트스토어(공정위확보)","url":"https://thebenefood.co.kr/","smartstoreUrl":"https://brand.naver.com/thebenefood","emails":["thebenefood@naver.com"],"phone":"1577-0914","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 더베네푸드 · 대표 김성민","followers":67462,"wish":1988,"reviews":64000,"grade":""},{"id":"xo_85","biz":"xo","industry":"게장/젓갈","name":"남일food","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kim-chi","smartstoreUrl":"https://smartstore.naver.com/kim-chi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":66587,"wish":1099,"reviews":117000,"grade":"프리미엄"},{"id":"xo_86","biz":"xo","industry":"한우/정육","name":"우메종","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/woomaison","smartstoreUrl":"https://brand.naver.com/woomaison","emails":[],"phone":"070-4232-9491","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"우메종 · 대표 오대현","followers":66097,"wish":3491,"reviews":21000,"grade":""},{"id":"xo_87","biz":"xo","industry":"떡/디저트","name":"백년화편","channel":"스마트스토어(공정위확보)","url":"https://100yearshop.co.kr/","smartstoreUrl":"https://brand.naver.com/100yearshop","emails":["100yearceo@naver.com"],"phone":"02-472-1988","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"(주)백년화편 · 대표 이정완,김명희","followers":66048,"wish":0,"reviews":4905,"grade":""},{"id":"xo_88","biz":"xo","industry":"유제품/건강","name":"우유팡","channel":"스마트스토어+자사몰","url":"https://xn--vo5b2h013a.com/","smartstoreUrl":"https://smartstore.naver.com/milkpang","emails":["police77@hanmail.net"],"phone":"010-6256-8911","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩/보냉박스/손잡이형파우치","note":"유제품 냉장택배 보냉포장 적합","followers":65933,"wish":888,"reviews":43000,"grade":"프리미엄"},{"id":"xo_89","biz":"xo","industry":"밀키트/간편식","name":"밀프레드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/heefoodstory","smartstoreUrl":"https://smartstore.naver.com/heefoodstory","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":65211,"wish":2339,"reviews":65000,"grade":"빅파워"},{"id":"xo_90","biz":"xo","industry":"한우/정육","name":"한우맘","channel":"스마트스토어+자사몰","url":"https://hanwoomom.com/","smartstoreUrl":"https://brand.naver.com/hanwoomom","emails":["dsd1990@naver.com"],"phone":"1833-3662","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"한우 정육 신선배송 보냉 적합","followers":64877,"wish":4982,"reviews":27000,"grade":""},{"id":"xo_91","biz":"xo","industry":"떡/디저트","name":"총각쓰떡","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/mensricecake","smartstoreUrl":"https://brand.naver.com/mensricecake","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":64728,"wish":55,"reviews":764,"grade":""},{"id":"xo_92","biz":"xo","industry":"떡/디저트","name":"약이되는밥상","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/directfarm","smartstoreUrl":"https://smartstore.naver.com/directfarm","emails":["emailid@naver.com"],"phone":"070-8711-7286","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 약이되는밥상 · 대표 고상주","followers":64580,"wish":0,"reviews":6765,"grade":"빅파워"},{"id":"xo_93","biz":"xo","industry":"수산물","name":"꿀맘스푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ggulmomsfood","smartstoreUrl":"https://smartstore.naver.com/ggulmomsfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":64142,"wish":4827,"reviews":20501,"grade":"빅파워"},{"id":"xo_94","biz":"xo","industry":"수산물","name":"앞치마수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/1sea","smartstoreUrl":"https://smartstore.naver.com/1sea","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":63304,"wish":0,"reviews":0,"grade":"플래티넘"},{"id":"xo_95","biz":"xo","industry":"수산물","name":"경상도수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wodal","smartstoreUrl":"https://smartstore.naver.com/wodal","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":63079,"wish":361,"reviews":20000,"grade":"프리미엄"},{"id":"xo_96","biz":"xo","industry":"밀키트/간편식","name":"고깃집 왕건","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wg-wanggogi","smartstoreUrl":"https://smartstore.naver.com/wg-wanggogi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":62769,"wish":327,"reviews":1761,"grade":"프리미엄"},{"id":"xo_97","biz":"xo","industry":"게장/젓갈","name":"착한미식가의 맛있는 꽃게장","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/cmgjgj","smartstoreUrl":"https://brand.naver.com/cmgjgj","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":62606,"wish":3761,"reviews":65000,"grade":""},{"id":"xo_98","biz":"xo","industry":"밀키트/간편식","name":"주식회사 봉이","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/bongyicorp","smartstoreUrl":"https://brand.naver.com/bongyicorp","emails":["bongyi1577@naver.com"],"phone":"010-5754-9700","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 봉이 · 대표 구자문","followers":62353,"wish":1045,"reviews":25000,"grade":""},{"id":"xo_99","biz":"xo","industry":"펫푸드/화식","name":"닥터맘마","channel":"스마트스토어+자사몰","url":"https://drmamma.co.kr/","smartstoreUrl":"https://brand.naver.com/drmamma","emails":["drmamma.corp@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"펫 화식·생식 냉동 보냉배송","followers":61599,"wish":0,"reviews":6917,"grade":"프리미엄"},{"id":"xo_100","biz":"xo","industry":"한우/정육","name":"갈비아저씨","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/thegalbi","smartstoreUrl":"https://brand.naver.com/thegalbi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":59940,"wish":1045,"reviews":75000,"grade":""},{"id":"xo_101","biz":"xo","industry":"한우/정육","name":"예담우","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/yedamwoo","smartstoreUrl":"https://brand.naver.com/yedamwoo","emails":["yedamwoo22@naver.com"],"phone":"010-7581-7600","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 예담우 · 대표 지성인 · 경기도 광주시","followers":59375,"wish":4289,"reviews":10000,"grade":"프리미엄"},{"id":"xo_102","biz":"xo","industry":"김치","name":"선김치","channel":"스마트스토어 인기셀러","url":"https://sunkimchi.net/","smartstoreUrl":"https://brand.naver.com/sunkimchi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"선김치 · 대표 박인영","followers":57334,"wish":2418,"reviews":44000,"grade":""},{"id":"xo_103","biz":"xo","industry":"밀키트/간편식","name":"프로즌","channel":"스마트스토어(공정위확보)","url":"https://frozenlab.co.kr/","smartstoreUrl":"https://brand.naver.com/frozen","emails":["main@frozenlab.co.kr"],"phone":"010-9968-8890","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)프로즌랩 · 대표 박우진","followers":57291,"wish":331,"reviews":7314,"grade":""},{"id":"xo_104","biz":"xo","industry":"게장/젓갈","name":"오팜 착한농장 장터","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ohfarm","smartstoreUrl":"https://smartstore.naver.com/ohfarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":56793,"wish":8,"reviews":1335,"grade":"빅파워"},{"id":"xo_105","biz":"xo","industry":"게장/젓갈","name":"명태잡는날","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/e_banchan","smartstoreUrl":"https://smartstore.naver.com/e_banchan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":56065,"wish":2764,"reviews":60000,"grade":"빅파워"},{"id":"xo_106","biz":"xo","industry":"과일/농산","name":"산지 마을","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/goryeong","smartstoreUrl":"https://smartstore.naver.com/goryeong","emails":[],"phone":"0233992042","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"산지마을 · 대표 김성훈","followers":55933,"wish":21,"reviews":4232,"grade":"빅파워"},{"id":"xo_107","biz":"xo","industry":"수산물","name":"싱싱이네","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/singsingfood7","smartstoreUrl":"https://smartstore.naver.com/singsingfood7","emails":["singsingcorp@gmail.net"],"phone":"010-9906-7800","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 싱싱이네 · 대표 유주희 · 전라남도 여수시","followers":55497,"wish":497,"reviews":39000,"grade":"빅파워"},{"id":"xo_108","biz":"xo","industry":"반찬/국탕","name":"한촌설렁탕 공식몰","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/hanchon","smartstoreUrl":"https://brand.naver.com/hanchon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":55454,"wish":614,"reviews":2179,"grade":"프리미엄"},{"id":"xo_109","biz":"xo","industry":"다이어트/닭","name":"하루단백바","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/protainmill","smartstoreUrl":"https://brand.naver.com/protainmill","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":55095,"wish":1612,"reviews":2654,"grade":""},{"id":"xo_110","biz":"xo","industry":"김치","name":"로지나 공식스토어","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/rodzina","smartstoreUrl":"https://brand.naver.com/rodzina","emails":["rodzina_official@naver.com"],"phone":"01054408182","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 로지나 · 대표 최우현 · 서울특별시 노원구","followers":54673,"wish":0,"reviews":27000,"grade":"프리미엄"},{"id":"xo_111","biz":"xo","industry":"수산물","name":"전복이야기","channel":"스마트스토어(공정위확보)","url":"https://junbokstory.com/","smartstoreUrl":"https://brand.naver.com/junbokstory","emails":["junbokstory@naver.com"],"phone":"010-3003-7643","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"전복이야기 유한회사 · 대표 정한솔 · 전라남도 진도군","followers":53622,"wish":1888,"reviews":38000,"grade":""},{"id":"xo_112","biz":"xo","industry":"한우/정육","name":"밀스온","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mealson","smartstoreUrl":"https://smartstore.naver.com/mealson","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":53274,"wish":63,"reviews":14000,"grade":"파워"},{"id":"xo_113","biz":"xo","industry":"게장/젓갈","name":"사계절반찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/happyjeotgal","smartstoreUrl":"https://smartstore.naver.com/happyjeotgal","emails":[],"phone":"0616810211","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"사계절반찬 · 대표 김영숙","followers":52912,"wish":0,"reviews":26000,"grade":"파워"},{"id":"xo_114","biz":"xo","industry":"수산물","name":"바다사나이","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/seaman","smartstoreUrl":"https://smartstore.naver.com/seaman","emails":["seaman9036@naver.com"],"phone":"032-425-3287","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)바다사나이 · 대표 이지환 · 인천광역시 중구","followers":51264,"wish":759,"reviews":59000,"grade":"프리미엄"},{"id":"xo_115","biz":"xo","industry":"밀키트/간편식","name":"도축하는 언니네","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/pigfarm_s","smartstoreUrl":"https://smartstore.naver.com/pigfarm_s","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":51135,"wish":154,"reviews":45000,"grade":"프리미엄"},{"id":"xo_116","biz":"xo","industry":"펫푸드/화식","name":"닥터독","channel":"스마트스토어+자사몰","url":"https://www.drdogmall.com/","smartstoreUrl":"https://brand.naver.com/doctordog","emails":["doctordog@ilhyun.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":50401,"wish":2,"reviews":65,"grade":""},{"id":"xo_117","biz":"xo","industry":"다이어트/닭","name":"포켓샐러드","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/pocketsalad","smartstoreUrl":"https://brand.naver.com/pocketsalad","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":50157,"wish":49,"reviews":1775,"grade":""},{"id":"xo_118","biz":"xo","industry":"수산물","name":"제주곱닥한갈치","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jejugalchi","smartstoreUrl":"https://smartstore.naver.com/jejugalchi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":49872,"wish":834,"reviews":15000,"grade":""},{"id":"xo_119","biz":"xo","industry":"다이어트/닭","name":"허니스윗팜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/honey_sweet","smartstoreUrl":"https://smartstore.naver.com/honey_sweet","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":48221,"wish":249,"reviews":25000,"grade":"프리미엄"},{"id":"xo_120","biz":"xo","industry":"반찬/국탕","name":"루솔","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/lusol","smartstoreUrl":"https://brand.naver.com/lusol","emails":["pig0972@nate.com"],"phone":"070-4423-7897","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 루솔 · 대표 이희수","followers":47514,"wish":287,"reviews":20000,"grade":""},{"id":"xo_121","biz":"xo","industry":"게장/젓갈","name":"여수엄마게장","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/yeosumomfood","smartstoreUrl":"https://brand.naver.com/yeosumomfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":47300,"wish":9988,"reviews":17000,"grade":"프리미엄"},{"id":"xo_122","biz":"xo","industry":"과일/농산","name":"참좋은 제주몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/goodvip","smartstoreUrl":"https://smartstore.naver.com/goodvip","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":47145,"wish":0,"reviews":2458,"grade":"빅파워"},{"id":"xo_123","biz":"xo","industry":"반찬/국탕","name":"에코맘의산골이유식","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/ecomommeal","smartstoreUrl":"https://brand.naver.com/ecomommeal","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":46151,"wish":186,"reviews":6639,"grade":""},{"id":"xo_124","biz":"xo","industry":"한우/정육","name":"제주로부터","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/fromjejudo","smartstoreUrl":"https://smartstore.naver.com/fromjejudo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":45597,"wish":169,"reviews":2315,"grade":"프리미엄"},{"id":"xo_125","biz":"xo","industry":"밀키트/간편식","name":"해남형제","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/brother108","smartstoreUrl":"https://smartstore.naver.com/brother108","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":45213,"wish":148,"reviews":7780,"grade":"빅파워"},{"id":"xo_126","biz":"xo","industry":"밀키트/간편식","name":"꿀맛컴퍼니","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gogi9","smartstoreUrl":"https://smartstore.naver.com/gogi9","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":44992,"wish":406,"reviews":6305,"grade":"빅파워"},{"id":"xo_127","biz":"xo","industry":"떡/디저트","name":"궁중본떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/goongjoong","smartstoreUrl":"https://smartstore.naver.com/goongjoong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":44816,"wish":0,"reviews":5948,"grade":"프리미엄"},{"id":"xo_128","biz":"xo","industry":"수산물","name":"이프로마켓","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/bichnalasusan","smartstoreUrl":"https://smartstore.naver.com/bichnalasusan","emails":["terran15@naver.com"],"phone":"010-7322-4722","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"어업회사법인 주식회사 이프로마켓 · 대표 이진철","followers":44310,"wish":1390,"reviews":6590,"grade":"프리미엄"},{"id":"xo_129","biz":"xo","industry":"수산물","name":"포항월포11번","channel":"스마트스토어 인기셀러","url":"https://facebook.com/","smartstoreUrl":"https://smartstore.naver.com/fishmarket11","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"포항월포11번수산 · 대표 이용구","followers":44260,"wish":5851,"reviews":16916,"grade":"플래티넘"},{"id":"xo_130","biz":"xo","industry":"김치","name":"무명김치","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nonamekimchi","smartstoreUrl":"https://smartstore.naver.com/nonamekimchi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":43879,"wish":1734,"reviews":29000,"grade":"프리미엄"},{"id":"xo_131","biz":"xo","industry":"수산물","name":"피터씨마켓","channel":"스마트스토어+자사몰","url":"https://peterseamarket.com/","smartstoreUrl":"https://brand.naver.com/peterseamarket","emails":["peter_sea@naver.com"],"phone":"1644-2590","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":43222,"wish":847,"reviews":13000,"grade":"프리미엄"},{"id":"xo_132","biz":"xo","industry":"수산물","name":"구룡포장원과메기","channel":"스마트스토어(공정위확보)","url":"https://myeongka.co.kr/","smartstoreUrl":"https://smartstore.naver.com/myeongka","emails":["bluethink21@hanmail.net"],"phone":"054-252-2120","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"구룡포장원과메기 · 대표 김영수","followers":42961,"wish":1655,"reviews":40586,"grade":"프리미엄"},{"id":"xo_133","biz":"xo","industry":"반찬/국탕","name":"엘빈즈","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/alvins","smartstoreUrl":"https://brand.naver.com/alvins","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":42878,"wish":49,"reviews":8117,"grade":""},{"id":"xo_134","biz":"xo","industry":"한우/정육","name":"한우이츠","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/hanwooeats","smartstoreUrl":"https://brand.naver.com/hanwooeats","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"한우이츠 · 대표 임준형,최재환","followers":42535,"wish":658,"reviews":5898,"grade":""},{"id":"xo_135","biz":"xo","industry":"김치","name":"안동 학가산김치","channel":"스마트스토어+자사몰","url":"https://www.hakkimchi.com/","smartstoreUrl":"https://smartstore.naver.com/naturetoday","emails":["hgskimchi8787@naver.com"],"phone":"054-856-8787","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":42180,"wish":5475,"reviews":69000,"grade":""},{"id":"xo_136","biz":"xo","industry":"밀키트/간편식","name":"자미곱 한우곱창","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/migafood","smartstoreUrl":"https://smartstore.naver.com/migafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":42175,"wish":0,"reviews":2447,"grade":"빅파워"},{"id":"xo_137","biz":"xo","industry":"게장/젓갈","name":"찬누리 channuri","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/chamnet3","smartstoreUrl":"https://smartstore.naver.com/chamnet3","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":41397,"wish":1353,"reviews":39000,"grade":"프리미엄"},{"id":"xo_138","biz":"xo","industry":"반찬/국탕","name":"오가닉네이처","channel":"스마트스토어(공정위확보)","url":"https://wsalad.co.kr/","smartstoreUrl":"https://smartstore.naver.com/organicnature","emails":["info@wsalad.co.kr"],"phone":"02-6959-3723","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"오가닉네이처(주) · 대표 이현수","followers":41158,"wish":429,"reviews":115000,"grade":"빅파워"},{"id":"xo_139","biz":"xo","industry":"수산물","name":"통영 국가대표농수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/top_seafood","smartstoreUrl":"https://smartstore.naver.com/top_seafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":40356,"wish":311,"reviews":28000,"grade":"빅파워"},{"id":"xo_140","biz":"xo","industry":"유제품/건강","name":"푸드앤플랜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/foodnplan","smartstoreUrl":"https://smartstore.naver.com/foodnplan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":39721,"wish":26,"reviews":10000,"grade":"프리미엄"},{"id":"xo_141","biz":"xo","industry":"수산물","name":"동광수산","channel":"스마트스토어 인기셀러","url":"https://coocha.co.kr/","smartstoreUrl":"https://smartstore.naver.com/ozzing27","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"동광수산 · 대표 오지훈","followers":39585,"wish":1074,"reviews":13000,"grade":"빅파워"},{"id":"xo_142","biz":"xo","industry":"반찬/국탕","name":"바로꾸어","channel":"스마트스토어(공정위확보)","url":"https://hanatour.com/","smartstoreUrl":"https://brand.naver.com/barokkooa","emails":["eunbi.choi@hanatour.com"],"phone":"1577-1233","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주) 하나투어 · 대표 조좌진","followers":39522,"wish":319,"reviews":2216,"grade":""},{"id":"xo_143","biz":"xo","industry":"유제품/건강","name":"우유청년","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/milkfactory7","smartstoreUrl":"https://smartstore.naver.com/milkfactory7","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":39421,"wish":2385,"reviews":22000,"grade":"프리미엄"},{"id":"xo_144","biz":"xo","industry":"과일/농산","name":"엘로아시스","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/eloasis","smartstoreUrl":"https://brand.naver.com/eloasis","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":38339,"wish":1223,"reviews":4566,"grade":"프리미엄"},{"id":"xo_145","biz":"xo","industry":"김치","name":"무진식품","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/mujinfnb","smartstoreUrl":"https://smartstore.naver.com/mujinfnb","emails":["moojinfood18@naver.com"],"phone":"031-544-8559","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 무진푸드 농업회사법인 · 대표 김정한","followers":37493,"wish":1133,"reviews":47000,"grade":"빅파워"},{"id":"xo_146","biz":"xo","industry":"게장/젓갈","name":"바다청년의 인생밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ohmytable","smartstoreUrl":"https://smartstore.naver.com/ohmytable","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":37283,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_147","biz":"xo","industry":"유제품/건강","name":"요거트빌리지","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yogurtvillage","smartstoreUrl":"https://smartstore.naver.com/yogurtvillage","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":37052,"wish":12337,"reviews":35000,"grade":"프리미엄"},{"id":"xo_148","biz":"xo","industry":"다이어트/닭","name":"꼬기다","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/ggogida","smartstoreUrl":"https://brand.naver.com/ggogida","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":35865,"wish":0,"reviews":3137,"grade":"프리미엄"},{"id":"xo_149","biz":"xo","industry":"게장/젓갈","name":"게들의 만찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/crabsparty","smartstoreUrl":"https://smartstore.naver.com/crabsparty","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":35814,"wish":2479,"reviews":33000,"grade":"프리미엄"},{"id":"xo_150","biz":"xo","industry":"유제품/건강","name":"인생식당","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/insaengsikdang","smartstoreUrl":"https://smartstore.naver.com/insaengsikdang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":35658,"wish":1197,"reviews":1702,"grade":"프리미엄"},{"id":"xo_151","biz":"xo","industry":"수산물","name":"삼해진미","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gnsmarket","smartstoreUrl":"https://smartstore.naver.com/gnsmarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":35442,"wish":286,"reviews":1534,"grade":"프리미엄"},{"id":"xo_152","biz":"xo","industry":"떡/디저트","name":"대월떡집1985","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/daewol1985","smartstoreUrl":"https://smartstore.naver.com/daewol1985","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":32481,"wish":1097,"reviews":4439,"grade":"프리미엄"},{"id":"xo_153","biz":"xo","industry":"수산물","name":"영앤피쉬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jejuchuja","smartstoreUrl":"https://smartstore.naver.com/jejuchuja","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":32275,"wish":283,"reviews":7459,"grade":"빅파워"},{"id":"xo_154","biz":"xo","industry":"펫푸드/화식","name":"씽크라이크펫","channel":"스마트스토어 인기셀러","url":"https://pet.com/","smartstoreUrl":"https://brand.naver.com/thinklikepet","emails":[],"phone":"1522-0107","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 씽크라이크펫 · 대표 신재혁 · 경기도 남양주시","followers":32025,"wish":521,"reviews":14000,"grade":""},{"id":"xo_155","biz":"xo","industry":"밀키트/간편식","name":"해와바다","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/sunandsea1","smartstoreUrl":"https://smartstore.naver.com/sunandsea1","emails":["lin2021@naver.com"],"phone":"010-9011-1237","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 해와바다 · 대표 서혜린","followers":31721,"wish":0,"reviews":1032,"grade":"빅파워"},{"id":"xo_156","biz":"xo","industry":"한우/정육","name":"우마왕","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/hanunara","smartstoreUrl":"https://brand.naver.com/hanunara","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":31680,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_157","biz":"xo","industry":"김치","name":"신아김치","channel":"스마트스토어+자사몰","url":"http://m.sinakimchi11.cafe24.com/","smartstoreUrl":"https://smartstore.naver.com/sinakimchi","emails":["sinakimchi11@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":31630,"wish":766,"reviews":18000,"grade":"프리미엄"},{"id":"xo_158","biz":"xo","industry":"한우/정육","name":"건화한우다","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kunhwahanwooda","smartstoreUrl":"https://smartstore.naver.com/kunhwahanwooda","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":31525,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_159","biz":"xo","industry":"게장/젓갈","name":"여수 정아식품","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/jafood","smartstoreUrl":"https://brand.naver.com/jafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":31406,"wish":448,"reviews":14000,"grade":"프리미엄"},{"id":"xo_160","biz":"xo","industry":"게장/젓갈","name":"코시롱제주","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/kosirong","smartstoreUrl":"https://brand.naver.com/kosirong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":30723,"wish":48,"reviews":56,"grade":"프리미엄"},{"id":"xo_161","biz":"xo","industry":"수산물","name":"통영해물1번지","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/haemul1","smartstoreUrl":"https://smartstore.naver.com/haemul1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":30715,"wish":65,"reviews":48000,"grade":"파워"},{"id":"xo_162","biz":"xo","industry":"떡/디저트","name":"떡함지","channel":"스마트스토어(공정위확보)","url":"https://okddvck.com/","smartstoreUrl":"https://brand.naver.com/dduckhamji","emails":["jaycha@lycos.co.kr"],"phone":"02-2144-6323","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"(주) 떡함지 · 대표 차재석 · 서울특별시 송파구","followers":30530,"wish":1036,"reviews":5260,"grade":"프리미엄"},{"id":"xo_163","biz":"xo","industry":"김치","name":"더맛있는.","channel":"스마트스토어(공정위확보)","url":"https://meatbox.co.kr/","smartstoreUrl":"https://brand.naver.com/moredelicious","emails":["office@theharu02.com"],"phone":"031-243-3588","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주) 더맛있는 하루 · 대표 박진호","followers":30394,"wish":8,"reviews":12758,"grade":""},{"id":"xo_164","biz":"xo","industry":"수산물","name":"더착한농부","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/onpick","smartstoreUrl":"https://smartstore.naver.com/onpick","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":30285,"wish":38,"reviews":1519,"grade":"파워"},{"id":"xo_165","biz":"xo","industry":"수산물","name":"친정 아빠","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/you_365","smartstoreUrl":"https://smartstore.naver.com/you_365","emails":["tjdwnss@naver.com"],"phone":"010-7355-0034","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 친정아빠건강식품 · 대표 조성준 · 경기도 성남시","followers":29975,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_166","biz":"xo","industry":"한우/정육","name":"한우장인","channel":"스마트스토어+자사몰","url":"https://hanujangin.com/","smartstoreUrl":"https://brand.naver.com/hanujangin","emails":["kimhan9430@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"한우 신선택배 보냉포장 적합","followers":29898,"wish":740,"reviews":23000,"grade":""},{"id":"xo_167","biz":"xo","industry":"김치","name":"안동 학가산김치 서울총판","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hakgasan","smartstoreUrl":"https://smartstore.naver.com/hakgasan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":29673,"wish":2692,"reviews":61000,"grade":"프리미엄"},{"id":"xo_168","biz":"xo","industry":"밀키트/간편식","name":"세방황칠푸드","channel":"스마트스토어+자사몰","url":"https://sbhcfood.com/","smartstoreUrl":"https://smartstore.naver.com/sbhcfood","emails":["ceo@sbhcfood.com"],"phone":"1833-6801","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스, 아이스팩, 손잡이형파우치","note":"황칠 삼계탕·간편식 브랜드","followers":29419,"wish":80,"reviews":2587,"grade":"빅파워"},{"id":"xo_169","biz":"xo","industry":"수산물","name":"오징어엄마","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ssseafood","smartstoreUrl":"https://smartstore.naver.com/ssseafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":28600,"wish":0,"reviews":5504,"grade":"프리미엄"},{"id":"xo_170","biz":"xo","industry":"게장/젓갈","name":"광천토굴젓갈수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gcmk","smartstoreUrl":"https://smartstore.naver.com/gcmk","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":28226,"wish":0,"reviews":13000,"grade":"빅파워"},{"id":"xo_171","biz":"xo","industry":"게장/젓갈","name":"세모수","channel":"스마트스토어(공정위확보)","url":"https://semosu.co.kr/","smartstoreUrl":"https://brand.naver.com/semosu","emails":["daesung7232@naver.com"],"phone":"02-2254-7130","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"(주)세모수씨푸드(Semosu Seafood) · 대표 이대성 · 서울특별시 동작구","followers":27669,"wish":0,"reviews":24000,"grade":""},{"id":"xo_172","biz":"xo","industry":"김치","name":"나물투데이","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/namultoday","smartstoreUrl":"https://smartstore.naver.com/namultoday","emails":["seatodayoffice@naver.com"],"phone":"010-5578-9131","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 나물투데이(Namultoday Co., Ltd.) · 대표 목광균","followers":27047,"wish":80,"reviews":2650,"grade":"빅파워"},{"id":"xo_173","biz":"xo","industry":"펫푸드/화식","name":"펫쉴드","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/petshield","smartstoreUrl":"https://brand.naver.com/petshield","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":25517,"wish":55,"reviews":6028,"grade":""},{"id":"xo_174","biz":"xo","industry":"과일/농산","name":"제주새별농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jejusebul","smartstoreUrl":"https://smartstore.naver.com/jejusebul","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":25499,"wish":303,"reviews":24000,"grade":"빅파워"},{"id":"xo_175","biz":"xo","industry":"반찬/국탕","name":"THE경희궁찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/banchangage","smartstoreUrl":"https://smartstore.naver.com/banchangage","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":25304,"wish":1568,"reviews":170000,"grade":""},{"id":"xo_176","biz":"xo","industry":"수산물","name":"마라도푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/marado_food","smartstoreUrl":"https://smartstore.naver.com/marado_food","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":24425,"wish":1101,"reviews":6753,"grade":"빅파워"},{"id":"xo_177","biz":"xo","industry":"한우/정육","name":"새롬한우","channel":"스마트스토어+자사몰","url":"https://saeromhw.com/","smartstoreUrl":"https://smartstore.naver.com/saerom7256","emails":["help@clothic.co.kr"],"phone":"010-8650-1890","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":23992,"wish":2262,"reviews":10000,"grade":"빅파워"},{"id":"xo_178","biz":"xo","industry":"유제품/건강","name":"메이준생활건강본사","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mayjune","smartstoreUrl":"https://smartstore.naver.com/mayjune","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":23835,"wish":49,"reviews":10000,"grade":"빅파워"},{"id":"xo_179","biz":"xo","industry":"떡/디저트","name":"틴베이크","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/teinbake","smartstoreUrl":"https://smartstore.naver.com/teinbake","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":23689,"wish":2317,"reviews":32000,"grade":"빅파워"},{"id":"xo_180","biz":"xo","industry":"게장/젓갈","name":"살롱드파파","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/sdppfood","smartstoreUrl":"https://brand.naver.com/sdppfood","emails":["sdppfood@naver.com"],"phone":"010-2426-7381","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사 살롱드파파푸드그룹 · 대표 박민진","followers":23184,"wish":36,"reviews":102,"grade":""},{"id":"xo_181","biz":"xo","industry":"떡/디저트","name":"일상미당","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/lifericehome","smartstoreUrl":"https://smartstore.naver.com/lifericehome","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":22872,"wish":876,"reviews":10000,"grade":"빅파워"},{"id":"xo_182","biz":"xo","industry":"한우/정육","name":"장가한우","channel":"스마트스토어+자사몰","url":"https://jgshop.kr/","smartstoreUrl":"https://smartstore.naver.com/younggwang_","emails":["jgfoodsystem2024@naver.com"],"phone":"054-474-4723","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":22769,"wish":2522,"reviews":16000,"grade":"프리미엄"},{"id":"xo_183","biz":"xo","industry":"수산물","name":"울릉염씨네","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/donghae_fd","smartstoreUrl":"https://smartstore.naver.com/donghae_fd","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":22700,"wish":11758,"reviews":6597,"grade":"플래티넘"},{"id":"xo_184","biz":"xo","industry":"수산물","name":"명정어가","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mjseafood","smartstoreUrl":"https://smartstore.naver.com/mjseafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":22376,"wish":341,"reviews":2180,"grade":""},{"id":"xo_185","biz":"xo","industry":"한우/정육","name":"조은장터 한우","channel":"스마트스토어+자사몰","url":"https://www.sanoee.co.kr/","smartstoreUrl":"https://brand.naver.com/joeunjangteo","emails":["isanoee@hanmail.net"],"phone":"1566-0542","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":22310,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_186","biz":"xo","industry":"펫푸드/화식","name":"하이독","channel":"스마트스토어(공정위확보)","url":"https://brand.naver.com/highdog","smartstoreUrl":"https://brand.naver.com/highdog","emails":["chohnss@naver.com"],"phone":"010-4579-4680","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 하이독 · 대표 조한울 · 경기도 용인시","followers":22265,"wish":0,"reviews":0,"grade":""},{"id":"xo_187","biz":"xo","industry":"수산물","name":"똑똑제주","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/ddockddockjeju","smartstoreUrl":"https://brand.naver.com/ddockddockjeju","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":21983,"wish":2061,"reviews":4402,"grade":"프리미엄"},{"id":"xo_188","biz":"xo","industry":"다이어트/닭","name":"팜에이트","channel":"스마트스토어(공정위확보)","url":"https://saladsmall.com/","smartstoreUrl":"https://smartstore.naver.com/farm8","emails":["help@farm8.co.kr"],"phone":"031-662-3832","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 팜에이트 주식회사(Farm 8 Co., Ltd) · 대표 강대현","followers":21873,"wish":29,"reviews":10000,"grade":"새싹"},{"id":"xo_189","biz":"xo","industry":"밀키트/간편식","name":"햄킷","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cfucos","smartstoreUrl":"https://smartstore.naver.com/cfucos","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":21853,"wish":12051,"reviews":5048,"grade":"빅파워"},{"id":"xo_190","biz":"xo","industry":"떡/디저트","name":"오복시루","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/oboksiroo","smartstoreUrl":"https://smartstore.naver.com/oboksiroo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":21746,"wish":49,"reviews":2490,"grade":"빅파워"},{"id":"xo_191","biz":"xo","industry":"펫푸드/화식","name":"룰루키친","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/lulukitchen","smartstoreUrl":"https://brand.naver.com/lulukitchen","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":21664,"wish":897,"reviews":13000,"grade":""},{"id":"xo_192","biz":"xo","industry":"반찬/국탕","name":"황씨네옹고집","channel":"스마트스토어(공정위확보)","url":"https://onggozip.com/","smartstoreUrl":"https://smartstore.naver.com/botanissmall","emails":["hkh0604@naver.com"],"phone":"070-7749-2215","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"황씨네옹고집 전통식품 · 대표 황강하","followers":21328,"wish":342,"reviews":8833,"grade":"빅파워"},{"id":"xo_193","biz":"xo","industry":"수산물","name":"완도맘","channel":"스마트스토어(공정위확보)","url":"https://wandomom.com/","smartstoreUrl":"https://brand.naver.com/wandomom","emails":["gsu219@hanmail.net"],"phone":"061-552-4503","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"완도맘영어조합법인 · 대표 이수화 · 전라남도 완도군","followers":20871,"wish":0,"reviews":11000,"grade":"프리미엄"},{"id":"xo_194","biz":"xo","industry":"밀키트/간편식","name":"기승전골","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hsmfood","smartstoreUrl":"https://smartstore.naver.com/hsmfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":20657,"wish":0,"reviews":24000,"grade":"빅파워"},{"id":"xo_195","biz":"xo","industry":"펫푸드/화식","name":"PPZ","channel":"스마트스토어+자사몰","url":"https://ppz.kr/","smartstoreUrl":"https://brand.naver.com/ppz","emails":["morenvy@hanmail.net","ppz@episodegroup.kr","support@snapvi.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"펫 화식·생식 신선 냉동배송","followers":20643,"wish":0,"reviews":6791,"grade":""},{"id":"xo_196","biz":"xo","industry":"과일/농산","name":"청온과","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cheongongwa","smartstoreUrl":"https://smartstore.naver.com/cheongongwa","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":19957,"wish":1909,"reviews":9237,"grade":"파워"},{"id":"xo_197","biz":"xo","industry":"반찬/국탕","name":"얼라맘마","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ur_ra_mamma","smartstoreUrl":"https://smartstore.naver.com/ur_ra_mamma","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":19794,"wish":225,"reviews":11000,"grade":"프리미엄"},{"id":"xo_198","biz":"xo","industry":"과일/농산","name":"보투아몽드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/votremonde","smartstoreUrl":"https://smartstore.naver.com/votremonde","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":19680,"wish":9,"reviews":5196,"grade":"파워"},{"id":"xo_199","biz":"xo","industry":"김치","name":"전라도김치 정휴선 김치가","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/junrado-kimchi","smartstoreUrl":"https://smartstore.naver.com/junrado-kimchi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":19670,"wish":273,"reviews":14000,"grade":"빅파워"},{"id":"xo_200","biz":"xo","industry":"떡/디저트","name":"다온브레드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/daonbread","smartstoreUrl":"https://smartstore.naver.com/daonbread","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":19303,"wish":176,"reviews":9887,"grade":"파워"},{"id":"xo_201","biz":"xo","industry":"과일/농산","name":"청정팜리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/farmri","smartstoreUrl":"https://smartstore.naver.com/farmri","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":19268,"wish":8,"reviews":4759,"grade":"빅파워"},{"id":"xo_202","biz":"xo","industry":"김치","name":"한경","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hankyeong","smartstoreUrl":"https://smartstore.naver.com/hankyeong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":19264,"wish":0,"reviews":27000,"grade":"파워"},{"id":"xo_203","biz":"xo","industry":"떡/디저트","name":"영도다리떡방","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/0bridge_tteok","smartstoreUrl":"https://smartstore.naver.com/0bridge_tteok","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":19255,"wish":1214,"reviews":10000,"grade":""},{"id":"xo_204","biz":"xo","industry":"게장/젓갈","name":"애담정","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/aedamjeong","smartstoreUrl":"https://brand.naver.com/aedamjeong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":19225,"wish":982,"reviews":9652,"grade":""},{"id":"xo_205","biz":"xo","industry":"한우/정육","name":"풍진축산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/poongjinmeat","smartstoreUrl":"https://smartstore.naver.com/poongjinmeat","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":19100,"wish":31,"reviews":1346,"grade":"프리미엄"},{"id":"xo_206","biz":"xo","industry":"밀키트/간편식","name":"미식가 봉순","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tangbongsoon","smartstoreUrl":"https://smartstore.naver.com/tangbongsoon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":18676,"wish":961,"reviews":7500,"grade":"프리미엄"},{"id":"xo_207","biz":"xo","industry":"반찬/국탕","name":"건강예찬 반찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ychan","smartstoreUrl":"https://smartstore.naver.com/ychan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":18504,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_208","biz":"xo","industry":"수산물","name":"호태아빠의 자연마을","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hotaepapa","smartstoreUrl":"https://smartstore.naver.com/hotaepapa","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":18319,"wish":14,"reviews":5809,"grade":""},{"id":"xo_209","biz":"xo","industry":"다이어트/닭","name":"얌쿡 맛있는 다이어트 식단","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/yumcook","smartstoreUrl":"https://brand.naver.com/yumcook","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":18244,"wish":1230,"reviews":10000,"grade":""},{"id":"xo_210","biz":"xo","industry":"수산물","name":"제주제일옥돔","channel":"스마트스토어(공정위확보)","url":"https://jeilokdom.com/","smartstoreUrl":"https://smartstore.naver.com/jeilokdom","emails":["jejujeil@hanmail.net"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"제주제일옥돔 · 대표 송정훈","followers":18208,"wish":1338,"reviews":1514,"grade":""},{"id":"xo_211","biz":"xo","industry":"떡/디저트","name":"삼산떡방앗간","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/samsan_ricecake","smartstoreUrl":"https://smartstore.naver.com/samsan_ricecake","emails":[],"phone":"061-535-5265","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"삼산떡방앗간 · 대표 조귀남","followers":18168,"wish":1218,"reviews":32000,"grade":"빅파워"},{"id":"xo_212","biz":"xo","industry":"떡/디저트","name":"소문떡","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/somuntteok","smartstoreUrl":"https://brand.naver.com/somuntteok","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":18011,"wish":1180,"reviews":2771,"grade":""},{"id":"xo_213","biz":"xo","industry":"떡/디저트","name":"에이쇼핑","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/ashop123","smartstoreUrl":"https://smartstore.naver.com/ashop123","emails":["abc@ms99.kr"],"phone":"010-3292-0473","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 에이쇼핑 · 대표 김민현","followers":17605,"wish":45,"reviews":14000,"grade":""},{"id":"xo_214","biz":"xo","industry":"수산물","name":"통영바다수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tybada","smartstoreUrl":"https://smartstore.naver.com/tybada","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":17504,"wish":421,"reviews":20000,"grade":"프리미엄"},{"id":"xo_215","biz":"xo","industry":"수산물","name":"바이킹마켓","channel":"스마트스토어+자사몰","url":"https://m.vkm101.com/","smartstoreUrl":"https://brand.naver.com/vikingsmarket","emails":["vikingsmarket@naver.com"],"phone":"070-4800-0443","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"갑각류·수산 냉장냉동 택배몰","followers":17277,"wish":0,"reviews":2390,"grade":""},{"id":"xo_216","biz":"xo","industry":"게장/젓갈","name":"청정게장촌","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/chungjung_crab","smartstoreUrl":"https://smartstore.naver.com/chungjung_crab","emails":[],"phone":"031-584-6698","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"청정게장촌 사랑방 · 대표 김영미","followers":17202,"wish":260,"reviews":3443,"grade":"프리미엄"},{"id":"xo_217","biz":"xo","industry":"밀키트/간편식","name":"배곱플땐 구이요","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/92yo","smartstoreUrl":"https://brand.naver.com/92yo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":17088,"wish":252,"reviews":13000,"grade":""},{"id":"xo_218","biz":"xo","industry":"밀키트/간편식","name":"먹거리를 부탁해","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nagoking","smartstoreUrl":"https://smartstore.naver.com/nagoking","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":17034,"wish":640,"reviews":2687,"grade":"빅파워"},{"id":"xo_219","biz":"xo","industry":"유제품/건강","name":"포레스트홈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/forest-home","smartstoreUrl":"https://smartstore.naver.com/forest-home","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":16951,"wish":339,"reviews":5696,"grade":""},{"id":"xo_220","biz":"xo","industry":"밀키트/간편식","name":"사그담","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/sagdam","smartstoreUrl":"https://smartstore.naver.com/sagdam","emails":["conan0712@naver.com"],"phone":"070-7762-8099","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 주식회사 사그담 · 대표 구서영 · 경기도 남양주시","followers":16909,"wish":0,"reviews":30000,"grade":"파워"},{"id":"xo_221","biz":"xo","industry":"김치","name":"맛사랑식품","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/tastelove","smartstoreUrl":"https://smartstore.naver.com/tastelove","emails":["tastelove7@gmail.com"],"phone":"010-9283-1686","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(유) 협동맛사랑식품 · 대표 최순옥","followers":16867,"wish":89,"reviews":2225,"grade":"프리미엄"},{"id":"xo_222","biz":"xo","industry":"게장/젓갈","name":"맛담","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/matdam","smartstoreUrl":"https://smartstore.naver.com/matdam","emails":["door0107@naver.com"],"phone":"010-5756-9707","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사 맛담 · 대표 권하늘 · 경상북도 구미시","followers":16460,"wish":64,"reviews":61000,"grade":"파워"},{"id":"xo_223","biz":"xo","industry":"다이어트/닭","name":"오쿡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ocook","smartstoreUrl":"https://smartstore.naver.com/ocook","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":16343,"wish":30,"reviews":15000,"grade":"파워"},{"id":"xo_224","biz":"xo","industry":"밀키트/간편식","name":"곱찬집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gobchanzip","smartstoreUrl":"https://smartstore.naver.com/gobchanzip","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":16291,"wish":926,"reviews":13000,"grade":""},{"id":"xo_225","biz":"xo","industry":"밀키트/간편식","name":"고스트 마라찌","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ghostmarazzi","smartstoreUrl":"https://smartstore.naver.com/ghostmarazzi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":16155,"wish":1269,"reviews":2815,"grade":"빅파워"},{"id":"xo_226","biz":"xo","industry":"떡/디저트","name":"엠에프랩","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/motherfatherlab","smartstoreUrl":"https://smartstore.naver.com/motherfatherlab","emails":["main@motherfatherlab.com"],"phone":"1670-0928","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 엠에프랩 · 대표 김지혜","followers":16111,"wish":178,"reviews":1641,"grade":"파워"},{"id":"xo_227","biz":"xo","industry":"수산물","name":"도화수산","channel":"스마트스토어 인기셀러","url":"https://facbook.com/","smartstoreUrl":"https://smartstore.naver.com/dohwaseafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"도화수산 · 대표 정승용","followers":15904,"wish":1889,"reviews":9631,"grade":"프리미엄"},{"id":"xo_228","biz":"xo","industry":"수산물","name":"독도사랑","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dokdolove09","smartstoreUrl":"https://smartstore.naver.com/dokdolove09","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":15890,"wish":55,"reviews":10292,"grade":""},{"id":"xo_229","biz":"xo","industry":"수산물","name":"제주항구","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jejuharbor","smartstoreUrl":"https://smartstore.naver.com/jejuharbor","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":15654,"wish":5382,"reviews":8440,"grade":"빅파워"},{"id":"xo_230","biz":"xo","industry":"수산물","name":"맘씨레","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/momsere","smartstoreUrl":"https://smartstore.naver.com/momsere","emails":[],"phone":"054-614-1325","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"맘씨레 · 대표 석동현","followers":15609,"wish":265,"reviews":12556,"grade":"빅파워"},{"id":"xo_231","biz":"xo","industry":"유제품/건강","name":"또그린 그릭요거트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/greekshop","smartstoreUrl":"https://smartstore.naver.com/greekshop","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":15548,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_232","biz":"xo","industry":"한우/정육","name":"럭키푸드 한우","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/luckyfood_hanwoo","smartstoreUrl":"https://brand.naver.com/luckyfood_hanwoo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":15526,"wish":0,"reviews":0,"grade":""},{"id":"xo_233","biz":"xo","industry":"반찬/국탕","name":"자연을닮은우리아이밥상뽀뽀뜨","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/popote","smartstoreUrl":"https://smartstore.naver.com/popote","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":15455,"wish":119,"reviews":7864,"grade":"프리미엄"},{"id":"xo_234","biz":"xo","industry":"김치","name":"미식가김치","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/namdaleun","smartstoreUrl":"https://smartstore.naver.com/namdaleun","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":15225,"wish":3,"reviews":2028,"grade":"파워"},{"id":"xo_235","biz":"xo","industry":"반찬/국탕","name":"행복한소반","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/allatmarket","smartstoreUrl":"https://smartstore.naver.com/allatmarket","emails":["three.bada.company@gmail.com"],"phone":"061-801-8969","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"남도소반 주식회사 · 대표 최용준","followers":15005,"wish":147,"reviews":58000,"grade":"파워"},{"id":"xo_236","biz":"xo","industry":"과일/농산","name":"로컬브로","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/globalstore","smartstoreUrl":"https://smartstore.naver.com/globalstore","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":14657,"wish":0,"reviews":1192,"grade":"빅파워"},{"id":"xo_237","biz":"xo","industry":"다이어트/닭","name":"그린어스샐러드","channel":"스마트스토어+자사몰","url":"https://greenussalad.cafe24.com/","smartstoreUrl":"https://smartstore.naver.com/ginsmartfarm","emails":["ginsmartfarm@naver.com"],"phone":"070-5056-6109","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":14543,"wish":487,"reviews":9908,"grade":"파워"},{"id":"xo_238","biz":"xo","industry":"밀키트/간편식","name":"연암곱창","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yunamfood","smartstoreUrl":"https://smartstore.naver.com/yunamfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":14152,"wish":1238,"reviews":8726,"grade":"빅파워"},{"id":"xo_239","biz":"xo","industry":"한우/정육","name":"진한우","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/boonli","smartstoreUrl":"https://smartstore.naver.com/boonli","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":14036,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_240","biz":"xo","industry":"반찬/국탕","name":"국제식품 공식쇼핑몰","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/kukjefood","smartstoreUrl":"https://brand.naver.com/kukjefood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":13996,"wish":149,"reviews":2388,"grade":""},{"id":"xo_241","biz":"xo","industry":"수산물","name":"포항 친정엄마","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/phmom","smartstoreUrl":"https://smartstore.naver.com/phmom","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":13944,"wish":725,"reviews":17966,"grade":"프리미엄"},{"id":"xo_242","biz":"xo","industry":"다이어트/닭","name":"다즐샵다이어트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dazzleshop","smartstoreUrl":"https://smartstore.naver.com/dazzleshop","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":13661,"wish":423,"reviews":18000,"grade":"파워"},{"id":"xo_243","biz":"xo","industry":"밀키트/간편식","name":"맛의비결","channel":"스마트스토어+자사몰","url":"https://www.matsecret.com/","smartstoreUrl":"https://smartstore.naver.com/man2shop","emails":["help@goodymall.co.kr","homan676@naver.com"],"phone":"070-8058-8387","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩, 보냉박스","note":"밀키트·냉동간편식 소매몰","followers":13600,"wish":416,"reviews":5036,"grade":"빅파워"},{"id":"xo_244","biz":"xo","industry":"게장/젓갈","name":"임가네","channel":"스마트스토어+자사몰","url":"https://imganefood.co.kr/","smartstoreUrl":"https://smartstore.naver.com/imga","emails":["sunjun.ihm@gmail.com"],"phone":"010-8074-2530","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"게장·젓갈 누수방지 보냉 적합","followers":13166,"wish":295,"reviews":13000,"grade":"파워"},{"id":"xo_245","biz":"xo","industry":"수산물","name":"미도수산","channel":"스마트스토어 인기셀러","url":"https://go.kr/","smartstoreUrl":"https://smartstore.naver.com/midosusan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"미도수산 · 대표 이수연","followers":13098,"wish":948,"reviews":9030,"grade":"프리미엄"},{"id":"xo_246","biz":"xo","industry":"수산물","name":"푸디콕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/chaligo","smartstoreUrl":"https://smartstore.naver.com/chaligo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":12944,"wish":0,"reviews":3074,"grade":"빅파워"},{"id":"xo_247","biz":"xo","industry":"다이어트/닭","name":"만물마켓-MANMA","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/manmoolmarket","smartstoreUrl":"https://smartstore.naver.com/manmoolmarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":12867,"wish":0,"reviews":9239,"grade":"빅파워"},{"id":"xo_248","biz":"xo","industry":"한우/정육","name":"행복을 드리는 소담소담","channel":"스마트스토어(공정위확보)","url":"https://sodamofkorea.com/","smartstoreUrl":"https://smartstore.naver.com/sodamsodam2020","emails":["amkorea2026@naver.com"],"phone":"010-6780-6452","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 소담코리아 · 대표 권경선","followers":12764,"wish":737,"reviews":5508,"grade":"파워"},{"id":"xo_249","biz":"xo","industry":"한우/정육","name":"쿡브라더스","channel":"스마트스토어(공정위확보)","url":"https://lotteimall.com/","smartstoreUrl":"https://smartstore.naver.com/cookbrothers","emails":["man338@lotte.net"],"phone":"080-000-2000","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)우리홈쇼핑 · 대표 김재겸","followers":12725,"wish":65,"reviews":1966,"grade":"빅파워"},{"id":"xo_250","biz":"xo","industry":"반찬/국탕","name":"아리향에프엔비","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/k-kitchen","smartstoreUrl":"https://smartstore.naver.com/k-kitchen","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":12708,"wish":246,"reviews":2918,"grade":"파워"},{"id":"xo_251","biz":"xo","industry":"수산물","name":"바다대장 과메기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/badaking17","smartstoreUrl":"https://smartstore.naver.com/badaking17","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":12701,"wish":1300,"reviews":4711,"grade":"프리미엄"},{"id":"xo_252","biz":"xo","industry":"반찬/국탕","name":"베리쿡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/verycook","smartstoreUrl":"https://smartstore.naver.com/verycook","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":12620,"wish":652,"reviews":12000,"grade":"빅파워"},{"id":"xo_253","biz":"xo","industry":"김치","name":"박막례푸드몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/korea_grandma","smartstoreUrl":"https://smartstore.naver.com/korea_grandma","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":12545,"wish":229,"reviews":2226,"grade":"파워"},{"id":"xo_254","biz":"xo","industry":"펫푸드/화식","name":"까까묵자 수제간식","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/ggaggamukja","smartstoreUrl":"https://brand.naver.com/ggaggamukja","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":12352,"wish":104,"reviews":5172,"grade":""},{"id":"xo_255","biz":"xo","industry":"다이어트/닭","name":"성원푸드","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/onsaemiroseongwon","smartstoreUrl":"https://smartstore.naver.com/onsaemiroseongwon","emails":["wkdcksrb@hanmail.net"],"phone":"010-4066-2990","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 성원푸드 · 대표 장찬규 · 부산광역시 해운대구","followers":12302,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_256","biz":"xo","industry":"유제품/건강","name":"즙스토리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jeupstory","smartstoreUrl":"https://smartstore.naver.com/jeupstory","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":12211,"wish":169,"reviews":9991,"grade":""},{"id":"xo_257","biz":"xo","industry":"유제품/건강","name":"요플","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bombomstory","smartstoreUrl":"https://smartstore.naver.com/bombomstory","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":12159,"wish":135,"reviews":9840,"grade":"프리미엄"},{"id":"xo_258","biz":"xo","industry":"밀키트/간편식","name":"GOGIGO","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gogigo0401","smartstoreUrl":"https://smartstore.naver.com/gogigo0401","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":12026,"wish":195,"reviews":10000,"grade":""},{"id":"xo_259","biz":"xo","industry":"수산물","name":"프리미엄씨푸드몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/roman_food","smartstoreUrl":"https://smartstore.naver.com/roman_food","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":12001,"wish":0,"reviews":6734,"grade":"프리미엄"},{"id":"xo_260","biz":"xo","industry":"다이어트/닭","name":"헬스앤뷰티스토어","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/hnbclub","smartstoreUrl":"https://smartstore.naver.com/hnbclub","emails":["hangrae.lim@almondkor.com"],"phone":"010-8903-7252","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 아몬드헬스앤뷰티 · 대표 김항래","followers":11975,"wish":233,"reviews":11000,"grade":"빅파워"},{"id":"xo_261","biz":"xo","industry":"반찬/국탕","name":"정래윤의오늘반찬","channel":"스마트스토어+자사몰","url":"https://mom100.co.kr/","smartstoreUrl":"https://smartstore.naver.com/mom100","emails":["raeyoon79@naver.com"],"phone":"010-5001-6615","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":11964,"wish":493,"reviews":34000,"grade":"빅파워"},{"id":"xo_262","biz":"xo","industry":"유제품/건강","name":"요거트 그릭요","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/greekyo","smartstoreUrl":"https://smartstore.naver.com/greekyo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":11819,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_263","biz":"xo","industry":"한우/정육","name":"탐식단","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tamsikdan","smartstoreUrl":"https://smartstore.naver.com/tamsikdan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":11749,"wish":1384,"reviews":4112,"grade":"빅파워"},{"id":"xo_264","biz":"xo","industry":"수산물","name":"미식한가","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jscompany9","smartstoreUrl":"https://smartstore.naver.com/jscompany9","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":11698,"wish":66,"reviews":4776,"grade":""},{"id":"xo_265","biz":"xo","industry":"반찬/국탕","name":"우정옥","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/0318842200","smartstoreUrl":"https://smartstore.naver.com/0318842200","emails":["mycnc@naver.com"],"phone":"031-884-2200","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 우정옥 · 대표 신병철","followers":11632,"wish":172,"reviews":8175,"grade":"빅파워"},{"id":"xo_266","biz":"xo","industry":"유제품/건강","name":"정담 두부집","channel":"스마트스토어+자사몰","url":"https://jungdamtofu.com/","smartstoreUrl":"https://brand.naver.com/jungdam_tofu","emails":["jungdam0087@naver.com"],"phone":"01072230087","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":11615,"wish":3544,"reviews":11000,"grade":""},{"id":"xo_267","biz":"xo","industry":"떡/디저트","name":"진짜를 맛보다","channel":"스마트스토어 인기셀러","url":"https://yoriplus.kr/","smartstoreUrl":"https://smartstore.naver.com/yoriplus","emails":[],"phone":"063-290-2100","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"진짜를맛보다 · 대표 천지예","followers":11431,"wish":76,"reviews":15000,"grade":""},{"id":"xo_268","biz":"xo","industry":"펫푸드/화식","name":"깡이간식","channel":"스마트스토어+자사몰","url":"https://pupoo.kr/","smartstoreUrl":"https://smartstore.naver.com/kangssnack","emails":["footgosu@naver.com","help@design102.co.kr"],"phone":"070-8671-2287","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"수제 펫간식 냉장·냉동배송","followers":11247,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_269","biz":"xo","industry":"게장/젓갈","name":"큰손 이말랑 간장게장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/marranglee","smartstoreUrl":"https://smartstore.naver.com/marranglee","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":11218,"wish":382,"reviews":10000,"grade":"빅파워"},{"id":"xo_270","biz":"xo","industry":"김치","name":"FRIEND FOOD","channel":"스마트스토어+자사몰","url":"http://www.friendfood.co.kr/","smartstoreUrl":"https://smartstore.naver.com/friendfoodcompany","emails":["violated@nate.com"],"phone":"1899-9621","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":11032,"wish":150,"reviews":15984,"grade":"프리미엄"},{"id":"xo_271","biz":"xo","industry":"밀키트/간편식","name":"해신푸드","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/haeshinfood","smartstoreUrl":"https://smartstore.naver.com/haeshinfood","emails":["haeshinfood@naver.com"],"phone":"031-311-8556","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)해신푸드 · 대표 임병도","followers":10928,"wish":304,"reviews":1235,"grade":"프리미엄"},{"id":"xo_272","biz":"xo","industry":"유제품/건강","name":"연서네두부집","channel":"스마트스토어+자사몰","url":"https://yeon-food.com/","smartstoreUrl":"https://smartstore.naver.com/tofu-s","emails":["tofu-s@naver.com"],"phone":"01093450486","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":10782,"wish":737,"reviews":1937,"grade":"빅파워"},{"id":"xo_273","biz":"xo","industry":"떡/디저트","name":"선물용수제떡전문점떡집삼촌","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jangdols","smartstoreUrl":"https://smartstore.naver.com/jangdols","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":10699,"wish":64,"reviews":1870,"grade":"파워"},{"id":"xo_274","biz":"xo","industry":"밀키트/간편식","name":"ENTREE","channel":"스마트스토어+자사몰","url":"https://factopin.com/","smartstoreUrl":"https://brand.naver.com/foodsupply","emails":["cs@hansbridge.co.kr"],"phone":"1644-1560","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":10668,"wish":8,"reviews":4010,"grade":""},{"id":"xo_275","biz":"xo","industry":"한우/정육","name":"고기컴퍼니","channel":"스마트스토어(공정위확보)","url":"https://gogicompany.com/","smartstoreUrl":"https://brand.naver.com/gogicompany","emails":["qbcrew7@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"고기컴퍼니 농업회사법인 유한회사 · 대표 이영훈 · 서울특별시 성동구","followers":10582,"wish":541,"reviews":37000,"grade":"프리미엄"},{"id":"xo_276","biz":"xo","industry":"수산물","name":"바당삼춘","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/unclebadang","smartstoreUrl":"https://smartstore.naver.com/unclebadang","emails":["badang656@naver.com"],"phone":"01082403922","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 바당삼춘 · 대표 신훈식","followers":10582,"wish":467,"reviews":5937,"grade":"파워"},{"id":"xo_277","biz":"xo","industry":"수산물","name":"청만이네 산지직송","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ceongman_e","smartstoreUrl":"https://smartstore.naver.com/ceongman_e","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":10545,"wish":1125,"reviews":3301,"grade":"빅파워"},{"id":"xo_278","biz":"xo","industry":"펫푸드/화식","name":"맛있는 도거박스","channel":"스마트스토어+자사몰","url":"https://dgbx.kr/","smartstoreUrl":"https://smartstore.naver.com/doggerbox","emails":["doggerbox@naver.com"],"phone":"010-8280-4814","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"반려동물 화식·생식 냉동배송","followers":10530,"wish":953,"reviews":10000,"grade":"프리미엄"},{"id":"xo_279","biz":"xo","industry":"게장/젓갈","name":"미남밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/202crab","smartstoreUrl":"https://smartstore.naver.com/202crab","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":10394,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_280","biz":"xo","industry":"과일/농산","name":"달콤팜 딸기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dalcomfarm_iksan","smartstoreUrl":"https://smartstore.naver.com/dalcomfarm_iksan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":10318,"wish":1922,"reviews":46000,"grade":"프리미엄"},{"id":"xo_281","biz":"xo","industry":"반찬/국탕","name":"반찬해결사","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/banchanhero","smartstoreUrl":"https://smartstore.naver.com/banchanhero","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":10232,"wish":3880,"reviews":33000,"grade":"프리미엄"},{"id":"xo_282","biz":"xo","industry":"수산물","name":"신진도꽃게","channel":"스마트스토어 인기셀러","url":"https://sinjindocrab.store/","smartstoreUrl":"https://smartstore.naver.com/crab0","emails":[],"phone":"041-673-2199","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"신진도꽃게장 · 대표 최상희","followers":9990,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_283","biz":"xo","industry":"떡/디저트","name":"남해중현떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/junghyun1978","smartstoreUrl":"https://smartstore.naver.com/junghyun1978","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":9949,"wish":0,"reviews":7080,"grade":"파워"},{"id":"xo_284","biz":"xo","industry":"다이어트/닭","name":"가치올림 다이어트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gachiollimdiet","smartstoreUrl":"https://smartstore.naver.com/gachiollimdiet","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":9947,"wish":85,"reviews":3158,"grade":"빅파워"},{"id":"xo_285","biz":"xo","industry":"밀키트/간편식","name":"고기가좋다","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/meat_co","smartstoreUrl":"https://smartstore.naver.com/meat_co","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":9937,"wish":1018,"reviews":3700,"grade":"빅파워"},{"id":"xo_286","biz":"xo","industry":"수산물","name":"해운대수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/haeundaesusan","smartstoreUrl":"https://smartstore.naver.com/haeundaesusan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":9923,"wish":0,"reviews":6861,"grade":"플래티넘"},{"id":"xo_287","biz":"xo","industry":"유제품/건강","name":"셀렉더요그","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/select_the_yog","smartstoreUrl":"https://smartstore.naver.com/select_the_yog","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":9863,"wish":448,"reviews":18000,"grade":"빅파워"},{"id":"xo_288","biz":"xo","industry":"밀키트/간편식","name":"이제곱","channel":"스마트스토어 인기셀러","url":"https://d-square.co.kr/","smartstoreUrl":"https://smartstore.naver.com/2square_kr","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"디이제곱 · 대표 이혜진","followers":9822,"wish":1309,"reviews":1809,"grade":"빅파워"},{"id":"xo_289","biz":"xo","industry":"밀키트/간편식","name":"우림축산식품","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/woorim7","smartstoreUrl":"https://smartstore.naver.com/woorim7","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":9760,"wish":457,"reviews":47000,"grade":"파워"},{"id":"xo_290","biz":"xo","industry":"수산물","name":"완도전복주식회사","channel":"스마트스토어(공정위확보)","url":"https://wakorea.kr/","smartstoreUrl":"https://smartstore.naver.com/abalonekr","emails":["abalonekr@naver.com"],"phone":"061-555-3600","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"완도전복주식회사 · 대표 이유성 · 전라남도 완도군","followers":9756,"wish":0,"reviews":13000,"grade":"파워"},{"id":"xo_291","biz":"xo","industry":"수산물","name":"태평양수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tpysusan","smartstoreUrl":"https://smartstore.naver.com/tpysusan","emails":[],"phone":"061-842-5010","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"태평양수산유통 · 대표 소원영","followers":9685,"wish":96,"reviews":18000,"grade":"빅파워"},{"id":"xo_292","biz":"xo","industry":"한우/정육","name":"미트킹","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/mkbutcher","smartstoreUrl":"https://smartstore.naver.com/mkbutcher","emails":["meatking0208@naver.com"],"phone":"010-4558-2516","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 미트킹 · 대표 박미연 · 경기도 광주시","followers":9677,"wish":36,"reviews":2549,"grade":"프리미엄"},{"id":"xo_293","biz":"xo","industry":"떡/디저트","name":"미소떡방앗간","channel":"스마트스토어+자사몰","url":"https://misoricecake.com/","smartstoreUrl":"https://smartstore.naver.com/miso_ricecake","emails":["snwrjt@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"아이스팩/보냉박스/손잡이형파우치","note":"수제떡 냉동택배 아이스팩 적합","followers":9500,"wish":117,"reviews":1380,"grade":"파워"},{"id":"xo_294","biz":"xo","industry":"수산물","name":"진강수산 과메기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jingangsusan","smartstoreUrl":"https://smartstore.naver.com/jingangsusan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":9499,"wish":2241,"reviews":4902,"grade":"프리미엄"},{"id":"xo_295","biz":"xo","industry":"반찬/국탕","name":"도시곳간스토어","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/dosigotgan","smartstoreUrl":"https://smartstore.naver.com/dosigotgan","emails":["dosigotgan.office@gmail.com"],"phone":"010-9879-8199","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 도시곳간 · 대표 민요한 · 서울특별시 광진구","followers":9394,"wish":296,"reviews":1987,"grade":"프리미엄"},{"id":"xo_296","biz":"xo","industry":"다이어트/닭","name":"베타그레인","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kmedicoop","smartstoreUrl":"https://smartstore.naver.com/kmedicoop","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":9346,"wish":112,"reviews":5220,"grade":"파워"},{"id":"xo_297","biz":"xo","industry":"반찬/국탕","name":"집반찬연구소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/zipbanchan","smartstoreUrl":"https://smartstore.naver.com/zipbanchan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":9340,"wish":108,"reviews":3438,"grade":"프리미엄"},{"id":"xo_298","biz":"xo","industry":"다이어트/닭","name":"ABC 샐러드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/salad_abc","smartstoreUrl":"https://smartstore.naver.com/salad_abc","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":9228,"wish":2351,"reviews":15000,"grade":"빅파워"},{"id":"xo_299","biz":"xo","industry":"수산물","name":"운수대통수산","channel":"스마트스토어 인기셀러","url":"https://seafoodlove.kr/","smartstoreUrl":"https://smartstore.naver.com/seafoodlove_kr","emails":[],"phone":"054-291-2547","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"운수대통수산물 · 대표 박소영","followers":9193,"wish":1080,"reviews":4461,"grade":"프리미엄"},{"id":"xo_300","biz":"xo","industry":"반찬/국탕","name":"락락한상","channel":"스마트스토어+자사몰","url":"https://www.laclachansang.co.kr/","smartstoreUrl":"https://smartstore.naver.com/laclachansang","emails":["laclachansang@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/손잡이형파우치","note":"반찬·국 정기배송 브랜드","followers":9154,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_301","biz":"xo","industry":"펫푸드/화식","name":"펫도담","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/petdodam0","smartstoreUrl":"https://smartstore.naver.com/petdodam0","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":9121,"wish":31,"reviews":1110,"grade":""},{"id":"xo_302","biz":"xo","industry":"게장/젓갈","name":"KS푸드컴퍼니","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/tongkencrab","smartstoreUrl":"https://brand.naver.com/tongkencrab","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":8940,"wish":759,"reviews":5245,"grade":""},{"id":"xo_303","biz":"xo","industry":"떡/디저트","name":"앱솔리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/absolli","smartstoreUrl":"https://smartstore.naver.com/absolli","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":8919,"wish":1386,"reviews":4631,"grade":"빅파워"},{"id":"xo_304","biz":"xo","industry":"유제품/건강","name":"룰루 요거트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/luluyogurt","smartstoreUrl":"https://smartstore.naver.com/luluyogurt","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":8908,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_305","biz":"xo","industry":"수산물","name":"늘보어부","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gomsak","smartstoreUrl":"https://smartstore.naver.com/gomsak","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":8898,"wish":397,"reviews":5589,"grade":"빅파워"},{"id":"xo_306","biz":"xo","industry":"한우/정육","name":"맛집양심갈비","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yangsimgalbee","smartstoreUrl":"https://smartstore.naver.com/yangsimgalbee","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":8754,"wish":104,"reviews":7541,"grade":""},{"id":"xo_307","biz":"xo","industry":"수산물","name":"해물대장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bossseafood","smartstoreUrl":"https://smartstore.naver.com/bossseafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":8663,"wish":277,"reviews":17000,"grade":"프리미엄"},{"id":"xo_308","biz":"xo","industry":"수산물","name":"정우네생선가게","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jwfish","smartstoreUrl":"https://smartstore.naver.com/jwfish","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":8585,"wish":310,"reviews":6282,"grade":"빅파워"},{"id":"xo_309","biz":"xo","industry":"떡/디저트","name":"달방아","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/dalbanga","smartstoreUrl":"https://brand.naver.com/dalbanga","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":8473,"wish":54,"reviews":2543,"grade":"프리미엄"},{"id":"xo_310","biz":"xo","industry":"김치","name":"반장 마켓","channel":"스마트스토어+자사몰","url":"https://marketbanjang.com/","smartstoreUrl":"https://smartstore.naver.com/csc2021","emails":["marketbanjang@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":8453,"wish":67,"reviews":8303,"grade":"파워"},{"id":"xo_311","biz":"xo","industry":"수산물","name":"영일만수산.건어물","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/youngilman","smartstoreUrl":"https://smartstore.naver.com/youngilman","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":8351,"wish":307,"reviews":5853,"grade":"빅파워"},{"id":"xo_312","biz":"xo","industry":"반찬/국탕","name":"율이네식탁","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yurinestore","smartstoreUrl":"https://smartstore.naver.com/yurinestore","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":8338,"wish":18,"reviews":3277,"grade":"프리미엄"},{"id":"xo_313","biz":"xo","industry":"한우/정육","name":"신선한고기로","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dongin8892","smartstoreUrl":"https://smartstore.naver.com/dongin8892","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":8171,"wish":112,"reviews":4185,"grade":"빅파워"},{"id":"xo_314","biz":"xo","industry":"유제품/건강","name":"블렌더주스","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/blenderjuice","smartstoreUrl":"https://smartstore.naver.com/blenderjuice","emails":["kiko@juice-inc.kr"],"phone":"010-6203-7145","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 주스코리아 · 대표 이상석,KAMBE TERUO(캄베테루오)","followers":8116,"wish":2313,"reviews":39000,"grade":"프리미엄"},{"id":"xo_315","biz":"xo","industry":"수산물","name":"안동간고등어공식홈페이지","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/godunga1","smartstoreUrl":"https://smartstore.naver.com/godunga1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":7953,"wish":343,"reviews":10000,"grade":""},{"id":"xo_316","biz":"xo","industry":"한우/정육","name":"사랑해몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/chloiej","smartstoreUrl":"https://smartstore.naver.com/chloiej","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":7873,"wish":289,"reviews":2537,"grade":"파워"},{"id":"xo_317","biz":"xo","industry":"게장/젓갈","name":"은자당","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/eunjacrab","smartstoreUrl":"https://smartstore.naver.com/eunjacrab","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":7856,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_318","biz":"xo","industry":"게장/젓갈","name":"모든반찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/allbanchan","smartstoreUrl":"https://smartstore.naver.com/allbanchan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":7844,"wish":77,"reviews":3273,"grade":"빅파워"},{"id":"xo_319","biz":"xo","industry":"한우/정육","name":"오래푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/oraefood","smartstoreUrl":"https://smartstore.naver.com/oraefood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":7767,"wish":621,"reviews":9913,"grade":"파워"},{"id":"xo_320","biz":"xo","industry":"게장/젓갈","name":"한끼루","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/moojj","smartstoreUrl":"https://smartstore.naver.com/moojj","emails":["hankiroo23@gmail.com"],"phone":"010-5627-8259","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"(주)한끼루 · 대표 정우현","followers":7705,"wish":934,"reviews":2251,"grade":"빅파워"},{"id":"xo_321","biz":"xo","industry":"반찬/국탕","name":"편리한끼","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/easyfood","smartstoreUrl":"https://smartstore.naver.com/easyfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":7701,"wish":5,"reviews":1695,"grade":""},{"id":"xo_322","biz":"xo","industry":"유제품/건강","name":"주스연구소","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/juicelab","smartstoreUrl":"https://smartstore.naver.com/juicelab","emails":["w2bpresident@naver.com"],"phone":"010-2603-5538","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 아임비 · 대표 김진석","followers":7658,"wish":91,"reviews":52000,"grade":"파워"},{"id":"xo_323","biz":"xo","industry":"밀키트/간편식","name":"마곱간","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/magopgan","smartstoreUrl":"https://smartstore.naver.com/magopgan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":7533,"wish":0,"reviews":2950,"grade":"파워"},{"id":"xo_324","biz":"xo","industry":"반찬/국탕","name":"감동키친 반찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/allbon_kitchen","smartstoreUrl":"https://smartstore.naver.com/allbon_kitchen","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":7528,"wish":935,"reviews":2320,"grade":"프리미엄"},{"id":"xo_325","biz":"xo","industry":"다이어트/닭","name":"샐러드판다","channel":"스마트스토어(공정위확보)","url":"https://saladpanda.co.kr/","smartstoreUrl":"https://smartstore.naver.com/saladpanda","emails":["hotsungkim@hanmail.net"],"phone":"031-427-3339","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 샐러드판다 · 대표 김성학","followers":7516,"wish":253,"reviews":2900,"grade":"파워"},{"id":"xo_326","biz":"xo","industry":"과일/농산","name":"아농이농원","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/anong-e","smartstoreUrl":"https://smartstore.naver.com/anong-e","emails":["kyskyscia@naver.com"],"phone":"010-4138-3387","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"농업회사법인 주식회사 아농 · 대표 김용성","followers":7358,"wish":0,"reviews":4329,"grade":"빅파워"},{"id":"xo_327","biz":"xo","industry":"밀키트/간편식","name":"최네집 부대찌개","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/choinaezip","smartstoreUrl":"https://smartstore.naver.com/choinaezip","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":7354,"wish":662,"reviews":6948,"grade":"빅파워"},{"id":"xo_328","biz":"xo","industry":"떡/디저트","name":"곁드림 스토어","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/realnogari","smartstoreUrl":"https://smartstore.naver.com/realnogari","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":7301,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_329","biz":"xo","industry":"김치","name":"우성물산","channel":"스마트스토어(공정위확보)","url":"https://woosungtrading.com/","smartstoreUrl":"https://smartstore.naver.com/woosungtrading","emails":["michelle-choi@woosungtrading.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"우성물산 · 대표 CUI MINHUI","followers":7251,"wish":71,"reviews":2376,"grade":"플래티넘"},{"id":"xo_330","biz":"xo","industry":"김치","name":"마이무","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mymu","smartstoreUrl":"https://smartstore.naver.com/mymu","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":7100,"wish":11,"reviews":5023,"grade":"빅파워"},{"id":"xo_331","biz":"xo","industry":"과일/농산","name":"초이스농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/choicenongjang","smartstoreUrl":"https://smartstore.naver.com/choicenongjang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":6923,"wish":124,"reviews":5598,"grade":"프리미엄"},{"id":"xo_332","biz":"xo","industry":"수산물","name":"옥돔피쉬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ogdom-fish","smartstoreUrl":"https://smartstore.naver.com/ogdom-fish","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":6731,"wish":208,"reviews":4044,"grade":"파워"},{"id":"xo_333","biz":"xo","industry":"게장/젓갈","name":"배터지는게장.","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/park_s_crab","smartstoreUrl":"https://smartstore.naver.com/park_s_crab","emails":[],"phone":"032-466-0304","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"배터지는게장 · 대표 박나은","followers":6731,"wish":170,"reviews":5931,"grade":"파워"},{"id":"xo_334","biz":"xo","industry":"떡/디저트","name":"달콤제주","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sweetjeju","smartstoreUrl":"https://smartstore.naver.com/sweetjeju","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":6591,"wish":326,"reviews":20000,"grade":"파워"},{"id":"xo_335","biz":"xo","industry":"밀키트/간편식","name":"올바름미트앤푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/allbarum01","smartstoreUrl":"https://smartstore.naver.com/allbarum01","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":6560,"wish":0,"reviews":944,"grade":"빅파워"},{"id":"xo_336","biz":"xo","industry":"반찬/국탕","name":"금성관나주곰탕","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/slow_naju","smartstoreUrl":"https://brand.naver.com/slow_naju","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":6529,"wish":639,"reviews":12000,"grade":"프리미엄"},{"id":"xo_337","biz":"xo","industry":"떡/디저트","name":"보약떡집","channel":"스마트스토어 인기셀러","url":"https://accounts.com/","smartstoreUrl":"https://smartstore.naver.com/boyakdduk","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"보약떡집 · 대표 최광수","followers":6448,"wish":0,"reviews":1504,"grade":"빅파워"},{"id":"xo_338","biz":"xo","industry":"밀키트/간편식","name":"더웅촌","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/soonde","smartstoreUrl":"https://smartstore.naver.com/soonde","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":6446,"wish":81,"reviews":4300,"grade":"파워"},{"id":"xo_339","biz":"xo","industry":"반찬/국탕","name":"여누반찬공방","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yeonu_sidedish","smartstoreUrl":"https://smartstore.naver.com/yeonu_sidedish","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":6439,"wish":1293,"reviews":6196,"grade":"파워"},{"id":"xo_340","biz":"xo","industry":"유제품/건강","name":"더레시피","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/therecipe","smartstoreUrl":"https://smartstore.naver.com/therecipe","emails":["kyun7793@gmail.com"],"phone":"010-5315-7793","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"더레시피 주식회사(TheRecipe Co.,Ltd.) · 대표 박철균","followers":6435,"wish":145,"reviews":90000,"grade":"파워"},{"id":"xo_341","biz":"xo","industry":"수산물","name":"랩쿡씨푸드","channel":"스마트스토어+자사몰","url":"http://www.labcookseafood.com/","smartstoreUrl":"https://smartstore.naver.com/labcook","emails":["foqznr@naver.com","labcookkorea@naver.com"],"phone":"063-581-6402","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"수산물 신선·냉동택배 보냉 적합","followers":6425,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_342","biz":"xo","industry":"수산물","name":"미듬수산","channel":"스마트스토어(공정위확보)","url":"https://cafe.com/","smartstoreUrl":"https://smartstore.naver.com/mideumnet","emails":["insider@cafe.com"],"phone":"070-7856-7400","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"미듬수산 · 대표 이수연","followers":6296,"wish":179,"reviews":7989,"grade":"빅파워"},{"id":"xo_343","biz":"xo","industry":"게장/젓갈","name":"오늘은푸드","channel":"스마트스토어(공정위확보)","url":"https://todayfood.co.kr/","smartstoreUrl":"https://smartstore.naver.com/todayfood365","emails":["todayfood365@gmail.com"],"phone":"010-2420-0929","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사 오늘은푸드 · 대표 이영석 · 인천광역시 부평구","followers":6293,"wish":61,"reviews":12000,"grade":""},{"id":"xo_344","biz":"xo","industry":"과일/농산","name":"제주달다","channel":"스마트스토어(공정위확보)","url":"https://idus.com/","smartstoreUrl":"https://smartstore.naver.com/daldagyuri","emails":["biz@backpac.kr"],"phone":"1668-3651","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"달다제주 소품샵 · 대표 하민정","followers":6258,"wish":67,"reviews":3579,"grade":""},{"id":"xo_345","biz":"xo","industry":"떡/디저트","name":"수성시루","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/siru1","smartstoreUrl":"https://smartstore.naver.com/siru1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":6119,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_346","biz":"xo","industry":"떡/디저트","name":"웅조네방앗간","channel":"스마트스토어 인기셀러","url":"https://woongbang.com/","smartstoreUrl":"https://smartstore.naver.com/woongbang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"웅조네방앗간 · 대표 전웅조","followers":6067,"wish":75,"reviews":660,"grade":"빅파워"},{"id":"xo_347","biz":"xo","industry":"김치","name":"바른푸드 으뜸깍두기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/baleunfood1","smartstoreUrl":"https://smartstore.naver.com/baleunfood1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":6060,"wish":211,"reviews":2909,"grade":"프리미엄"},{"id":"xo_348","biz":"xo","industry":"과일/농산","name":"아주마","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/azumafruits","smartstoreUrl":"https://smartstore.naver.com/azumafruits","emails":["cjjoo0730@hanmail.net"],"phone":"010-8705-1967","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"농업회사법인 아주마 주식회사 · 대표 정민자 · 충청북도 영동군","followers":6008,"wish":0,"reviews":2873,"grade":"프리미엄"},{"id":"xo_349","biz":"xo","industry":"수산물","name":"충무수산","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/chungmu","smartstoreUrl":"https://smartstore.naver.com/chungmu","emails":["jangtaemoon@naver.com"],"phone":"031-552-0011","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)충무수산 · 대표 장재문 · 경기도 구리시","followers":5874,"wish":28,"reviews":30000,"grade":"파워"},{"id":"xo_350","biz":"xo","industry":"김치","name":"박준면의 김치이야기","channel":"스마트스토어+자사몰","url":"https://m.parkskimchi.com/","smartstoreUrl":"https://smartstore.naver.com/parkskimchistory","emails":["neobplanplus@naver.com"],"phone":"1533-3430","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":5842,"wish":92,"reviews":1942,"grade":""},{"id":"xo_351","biz":"xo","industry":"게장/젓갈","name":"해드림명란","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hedream","smartstoreUrl":"https://smartstore.naver.com/hedream","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":5783,"wish":0,"reviews":11000,"grade":"빅파워"},{"id":"xo_352","biz":"xo","industry":"수산물","name":"효수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hyosusan","smartstoreUrl":"https://smartstore.naver.com/hyosusan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":5778,"wish":172,"reviews":2313,"grade":"빅파워"},{"id":"xo_353","biz":"xo","industry":"김치","name":"푸디허브","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/foodiehub","smartstoreUrl":"https://smartstore.naver.com/foodiehub","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":5745,"wish":166,"reviews":4148,"grade":"프리미엄"},{"id":"xo_354","biz":"xo","industry":"다이어트/닭","name":"532다이어트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/532diet","smartstoreUrl":"https://smartstore.naver.com/532diet","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":5713,"wish":1039,"reviews":1221,"grade":"빅파워"},{"id":"xo_355","biz":"xo","industry":"반찬/국탕","name":"옥순할매곰집 한우사골곰탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/oksungomtang1","smartstoreUrl":"https://smartstore.naver.com/oksungomtang1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":5622,"wish":287,"reviews":5809,"grade":"빅파워"},{"id":"xo_356","biz":"xo","industry":"유제품/건강","name":"콩물제작소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/soybeanshake","smartstoreUrl":"https://smartstore.naver.com/soybeanshake","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":5498,"wish":580,"reviews":9436,"grade":""},{"id":"xo_357","biz":"xo","industry":"과일/농산","name":"조에팜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ohberrygood4060","smartstoreUrl":"https://smartstore.naver.com/ohberrygood4060","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":5325,"wish":0,"reviews":4261,"grade":"프리미엄"},{"id":"xo_358","biz":"xo","industry":"김치","name":"이고마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ego_market","smartstoreUrl":"https://smartstore.naver.com/ego_market","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":5239,"wish":46,"reviews":4319,"grade":"파워"},{"id":"xo_359","biz":"xo","industry":"과일/농산","name":"단솜딸기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dansom","smartstoreUrl":"https://smartstore.naver.com/dansom","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":5193,"wish":354,"reviews":10000,"grade":"프리미엄"},{"id":"xo_360","biz":"xo","industry":"김치","name":"예소담김치","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/yesodamkimchi","smartstoreUrl":"https://brand.naver.com/yesodamkimchi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":5109,"wish":63,"reviews":827,"grade":""},{"id":"xo_361","biz":"xo","industry":"수산물","name":"피쉬앤 fishen","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/fishenfood","smartstoreUrl":"https://smartstore.naver.com/fishenfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":5025,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_362","biz":"xo","industry":"떡/디저트","name":"오메기명원","channel":"스마트스토어 인기셀러","url":"https://5megi.com/","smartstoreUrl":"https://smartstore.naver.com/5megi","emails":[],"phone":"064-726-2285","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"오메기명원 · 대표 김현정","followers":4912,"wish":789,"reviews":10000,"grade":"빅파워"},{"id":"xo_363","biz":"xo","industry":"밀키트/간편식","name":"성수노루","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/noru2021","smartstoreUrl":"https://smartstore.naver.com/noru2021","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":4875,"wish":0,"reviews":2460,"grade":""},{"id":"xo_364","biz":"xo","industry":"펫푸드/화식","name":"테이펫","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/taypet","smartstoreUrl":"https://smartstore.naver.com/taypet","emails":["dbsahgood@fullstay.co.kr"],"phone":"010-9337-2571","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"풀스테이 스테이펫 홍천 · 대표 제윤모","followers":4773,"wish":5,"reviews":250,"grade":"빅파워"},{"id":"xo_365","biz":"xo","industry":"떡/디저트","name":"돈워리 비해피샵","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jwaygroup","smartstoreUrl":"https://smartstore.naver.com/jwaygroup","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":4750,"wish":496,"reviews":18000,"grade":"파워"},{"id":"xo_366","biz":"xo","industry":"과일/농산","name":"달을보는농부","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dalnong","smartstoreUrl":"https://smartstore.naver.com/dalnong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":4708,"wish":0,"reviews":1609,"grade":"프리미엄"},{"id":"xo_367","biz":"xo","industry":"한우/정육","name":"톰슨마켓","channel":"스마트스토어(공정위확보)","url":"https://ts-don.co.kr/","smartstoreUrl":"https://smartstore.naver.com/thomsoncutlet","emails":["2thomson@daum.net"],"phone":"062-513-7820","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"톰슨에프앤씨 주식회사 · 대표 이정수","followers":4609,"wish":18,"reviews":1608,"grade":"빅파워"},{"id":"xo_368","biz":"xo","industry":"떡/디저트","name":"땅콩이네감자떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/lovepeanut","smartstoreUrl":"https://smartstore.naver.com/lovepeanut","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":4580,"wish":309,"reviews":3589,"grade":"파워"},{"id":"xo_369","biz":"xo","industry":"밀키트/간편식","name":"라라관","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/lalaguanmart","smartstoreUrl":"https://smartstore.naver.com/lalaguanmart","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":4556,"wish":1017,"reviews":2757,"grade":"빅파워"},{"id":"xo_370","biz":"xo","industry":"반찬/국탕","name":"장바요","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cheonanzhangbayo","smartstoreUrl":"https://smartstore.naver.com/cheonanzhangbayo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":4542,"wish":436,"reviews":1864,"grade":"빅파워"},{"id":"xo_371","biz":"xo","industry":"떡/디저트","name":"종로떡방앗간","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/zongro","smartstoreUrl":"https://smartstore.naver.com/zongro","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":4470,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_372","biz":"xo","industry":"과일/농산","name":"봉봉감귤체험농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jejubongbongfarm","smartstoreUrl":"https://smartstore.naver.com/jejubongbongfarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":4456,"wish":136,"reviews":884,"grade":"빅파워"},{"id":"xo_373","biz":"xo","industry":"한우/정육","name":"소문난정육점","channel":"스마트스토어(공정위확보)","url":"https://somunanbutchers.com/","smartstoreUrl":"https://smartstore.naver.com/somunnanbutchers","emails":["pkm9566@naver.com"],"phone":"02-522-9295","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 소문난정육점 · 대표 박시온","followers":4439,"wish":171,"reviews":3883,"grade":"프리미엄"},{"id":"xo_374","biz":"xo","industry":"반찬/국탕","name":"잼발라","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jamballa","smartstoreUrl":"https://smartstore.naver.com/jamballa","emails":[],"phone":"02-898-6555","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"잼발라(JAMBALLA) · 대표 김지혜","followers":4430,"wish":22,"reviews":2444,"grade":""},{"id":"xo_375","biz":"xo","industry":"과일/농산","name":"제주귤팜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jeju_gulfarm","smartstoreUrl":"https://smartstore.naver.com/jeju_gulfarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":4421,"wish":196,"reviews":4578,"grade":"빅파워"},{"id":"xo_376","biz":"xo","industry":"유제품/건강","name":"쿠잉 팩토리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cooingfactory","smartstoreUrl":"https://smartstore.naver.com/cooingfactory","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":4346,"wish":130,"reviews":3173,"grade":"파워"},{"id":"xo_377","biz":"xo","industry":"게장/젓갈","name":"이우김치젓갈게장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ewoo841215","smartstoreUrl":"https://smartstore.naver.com/ewoo841215","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":4258,"wish":371,"reviews":1743,"grade":""},{"id":"xo_378","biz":"xo","industry":"밀키트/간편식","name":"콩이밥","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kongibab1","smartstoreUrl":"https://smartstore.naver.com/kongibab1","emails":[],"phone":"02-897-8088","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"콩이밥본점 · 대표 강인걸","followers":4258,"wish":0,"reviews":2122,"grade":""},{"id":"xo_379","biz":"xo","industry":"반찬/국탕","name":"정직한식사","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/jungsik","smartstoreUrl":"https://smartstore.naver.com/jungsik","emails":["youbo2@nate.com"],"phone":"010-7441-4972","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)범이네식구들 · 대표 이석범","followers":4238,"wish":1499,"reviews":14000,"grade":"빅파워"},{"id":"xo_380","biz":"xo","industry":"유제품/건강","name":"착한주스","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/goodjuice","smartstoreUrl":"https://smartstore.naver.com/goodjuice","emails":["starfarms99@gmail.com"],"phone":"010-9524-8210","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"농업회사법인 주식회사 스타팜스 · 대표 황보윤","followers":4222,"wish":23,"reviews":31000,"grade":""},{"id":"xo_381","biz":"xo","industry":"떡/디저트","name":"별주부떡방","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/starmom1985","smartstoreUrl":"https://smartstore.naver.com/starmom1985","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":4173,"wish":350,"reviews":1606,"grade":"빅파워"},{"id":"xo_382","biz":"xo","industry":"밀키트/간편식","name":"코리원","channel":"스마트스토어+자사몰","url":"https://coreonemall.com/","smartstoreUrl":"https://smartstore.naver.com/coreonemall","emails":["dewfood@naver.com"],"phone":"042-523-5251","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩, 보냉박스","note":"밀키트·간편식 B2C 소매몰","followers":4158,"wish":1954,"reviews":3205,"grade":"플래티넘"},{"id":"xo_383","biz":"xo","industry":"떡/디저트","name":"의령망개떡","channel":"스마트스토어+자사몰","url":"https://bujatteok.com/","smartstoreUrl":"https://smartstore.naver.com/qnwk","emails":["choin2894@nate.com"],"phone":"0555735559","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩/보냉박스/손잡이형파우치","note":"전통 망개떡 신선 보냉배송 적합","followers":4083,"wish":344,"reviews":1555,"grade":"파워"},{"id":"xo_384","biz":"xo","industry":"게장/젓갈","name":"명이나라","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/myungeenara","smartstoreUrl":"https://smartstore.naver.com/myungeenara","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":3983,"wish":0,"reviews":13000,"grade":"빅파워"},{"id":"xo_385","biz":"xo","industry":"떡/디저트","name":"다리깨방앗간","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dariggae1964","smartstoreUrl":"https://smartstore.naver.com/dariggae1964","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":3918,"wish":46,"reviews":1053,"grade":""},{"id":"xo_386","biz":"xo","industry":"밀키트/간편식","name":"오뎅식당","channel":"스마트스토어(공정위확보)","url":"https://odengsikdang.com/","smartstoreUrl":"https://smartstore.naver.com/odengsikdang","emails":["greatodeng@naver.com"],"phone":"010-3747-0016","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 오뎅식당에프앤비 · 대표 김민우","followers":3880,"wish":588,"reviews":6280,"grade":"빅파워"},{"id":"xo_387","biz":"xo","industry":"밀키트/간편식","name":"노포축산","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/nopo-dadae","smartstoreUrl":"https://smartstore.naver.com/nopo-dadae","emails":["nopochuksan@naver.com"],"phone":"010-7585-5711","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 노포축산 · 대표 이하준","followers":3862,"wish":18,"reviews":410,"grade":""},{"id":"xo_388","biz":"xo","industry":"수산물","name":"착한물고기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/busan0725","smartstoreUrl":"https://smartstore.naver.com/busan0725","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":3840,"wish":0,"reviews":3287,"grade":"빅파워"},{"id":"xo_389","biz":"xo","industry":"과일/농산","name":"용용후르츠","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yyongfruits","smartstoreUrl":"https://smartstore.naver.com/yyongfruits","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":3782,"wish":0,"reviews":2733,"grade":"파워"},{"id":"xo_390","biz":"xo","industry":"밀키트/간편식","name":"어성호","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/driedfish1979","smartstoreUrl":"https://smartstore.naver.com/driedfish1979","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":3726,"wish":319,"reviews":4181,"grade":"빅파워"},{"id":"xo_391","biz":"xo","industry":"밀키트/간편식","name":"홍이부대찌개","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hong2bucci","smartstoreUrl":"https://smartstore.naver.com/hong2bucci","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":3648,"wish":0,"reviews":23000,"grade":"빅파워"},{"id":"xo_392","biz":"xo","industry":"펫푸드/화식","name":"뽀뽀제과 BBOBBO","channel":"스마트스토어 인기셀러","url":"https://brand.naver.com/bbobbo","smartstoreUrl":"https://brand.naver.com/bbobbo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":3537,"wish":28,"reviews":2338,"grade":""},{"id":"xo_393","biz":"xo","industry":"밀키트/간편식","name":"빨간음식연구소","channel":"스마트스토어(공정위확보)","url":"https://redfoodlabs.com/","smartstoreUrl":"https://smartstore.naver.com/redfoodlabs","emails":["dkdlxl051@naver.com"],"phone":"010-2605-8235","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 빨간음식연구소 · 대표 서정욱","followers":3532,"wish":624,"reviews":2351,"grade":"파워"},{"id":"xo_394","biz":"xo","industry":"과일/농산","name":"과일파밍","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hanyoung2","smartstoreUrl":"https://smartstore.naver.com/hanyoung2","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":3526,"wish":84,"reviews":1088,"grade":""},{"id":"xo_395","biz":"xo","industry":"떡/디저트","name":"싱싱밭","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/thefreshfood","smartstoreUrl":"https://smartstore.naver.com/thefreshfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":3510,"wish":27,"reviews":2246,"grade":""},{"id":"xo_396","biz":"xo","industry":"반찬/국탕","name":"짱죽","channel":"스마트스토어(공정위확보)","url":"https://jjangjuk.com/","smartstoreUrl":"https://smartstore.naver.com/jjangjuk","emails":["dokyye02@hanmail.net"],"phone":"061-337-7760","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 짱죽 · 대표 서동교","followers":3471,"wish":193,"reviews":12000,"grade":"빅파워"},{"id":"xo_397","biz":"xo","industry":"반찬/국탕","name":"부잣집설렁탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/richfamily_seolleongtang","smartstoreUrl":"https://smartstore.naver.com/richfamily_seolleongtang","emails":[],"phone":"0313228804","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"부잣집설렁탕 · 대표 오샛별","followers":3446,"wish":1688,"reviews":3445,"grade":""},{"id":"xo_398","biz":"xo","industry":"떡/디저트","name":"정성을 담은 쌀베이글","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jungdam2018","smartstoreUrl":"https://smartstore.naver.com/jungdam2018","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":3356,"wish":668,"reviews":7375,"grade":""},{"id":"xo_399","biz":"xo","industry":"다이어트/닭","name":"마켓옴니","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/marketomni","smartstoreUrl":"https://smartstore.naver.com/marketomni","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":3321,"wish":0,"reviews":4855,"grade":"파워"},{"id":"xo_400","biz":"xo","industry":"밀키트/간편식","name":"고부시","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/the_mans_room","smartstoreUrl":"https://smartstore.naver.com/the_mans_room","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":3294,"wish":0,"reviews":3024,"grade":"파워"},{"id":"xo_401","biz":"xo","industry":"반찬/국탕","name":"한우의 마음","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/warm-hearted-hanwoo","smartstoreUrl":"https://smartstore.naver.com/warm-hearted-hanwoo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":3155,"wish":27,"reviews":1969,"grade":""},{"id":"xo_402","biz":"xo","industry":"유제품/건강","name":"경주 the 두부","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/the-dooboo","smartstoreUrl":"https://smartstore.naver.com/the-dooboo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":3094,"wish":1107,"reviews":4152,"grade":"프리미엄"},{"id":"xo_403","biz":"xo","industry":"다이어트/닭","name":"데이밀","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/kimbada_cuisine","smartstoreUrl":"https://smartstore.naver.com/kimbada_cuisine","emails":["pcpc@hanmail.net"],"phone":"031-377-9972","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 데이밀 · 대표 서주형","followers":3022,"wish":90,"reviews":2765,"grade":"빅파워"},{"id":"xo_404","biz":"xo","industry":"떡/디저트","name":"유라케","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/your_ricecake","smartstoreUrl":"https://smartstore.naver.com/your_ricecake","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":3000,"wish":1159,"reviews":14000,"grade":"빅파워"},{"id":"xo_405","biz":"xo","industry":"펫푸드/화식","name":"잇츠얌","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/eats_yum21","smartstoreUrl":"https://smartstore.naver.com/eats_yum21","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":2989,"wish":990,"reviews":2545,"grade":"파워"},{"id":"xo_406","biz":"xo","industry":"한우/정육","name":"바른고기파는집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/barunmeatstore","smartstoreUrl":"https://smartstore.naver.com/barunmeatstore","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":2900,"wish":2,"reviews":158,"grade":""},{"id":"xo_407","biz":"xo","industry":"수산물","name":"박대리아","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/fish777","smartstoreUrl":"https://smartstore.naver.com/fish777","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":2881,"wish":110,"reviews":12076,"grade":""},{"id":"xo_408","biz":"xo","industry":"다이어트/닭","name":"브이에스다이어트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/vsfood","smartstoreUrl":"https://smartstore.naver.com/vsfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":2864,"wish":673,"reviews":1192,"grade":"빅파워"},{"id":"xo_409","biz":"xo","industry":"수산물","name":"마린 마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/marinemarket","smartstoreUrl":"https://smartstore.naver.com/marinemarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":2768,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_410","biz":"xo","industry":"게장/젓갈","name":"클릭365","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/clicks365","smartstoreUrl":"https://smartstore.naver.com/clicks365","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":2715,"wish":1,"reviews":131,"grade":"파워"},{"id":"xo_411","biz":"xo","industry":"밀키트/간편식","name":"동태밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dongtae10","smartstoreUrl":"https://smartstore.naver.com/dongtae10","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":2693,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_412","biz":"xo","industry":"수산물","name":"필렛 마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tlrwofyakxm","smartstoreUrl":"https://smartstore.naver.com/tlrwofyakxm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":2686,"wish":0,"reviews":0,"grade":""},{"id":"xo_413","biz":"xo","industry":"한우/정육","name":"뼈없는 맛갈비","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/matgalbi","smartstoreUrl":"https://smartstore.naver.com/matgalbi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":2653,"wish":159,"reviews":4308,"grade":""},{"id":"xo_414","biz":"xo","industry":"한우/정육","name":"푸짐마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/foogym","smartstoreUrl":"https://smartstore.naver.com/foogym","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":2641,"wish":36,"reviews":1842,"grade":""},{"id":"xo_415","biz":"xo","industry":"한우/정육","name":"패러미트","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/parameat","smartstoreUrl":"https://smartstore.naver.com/parameat","emails":["finance@onoffer.kr"],"phone":"010-9060-1808","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 패러미트 · 대표 박태환 · 경기도 포천시","followers":2628,"wish":223,"reviews":267,"grade":"빅파워"},{"id":"xo_416","biz":"xo","industry":"떡/디저트","name":"수라간떡방","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sulagan","smartstoreUrl":"https://smartstore.naver.com/sulagan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":2618,"wish":337,"reviews":250,"grade":"빅파워"},{"id":"xo_417","biz":"xo","industry":"김치","name":"먹보야 쇼핑몰","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/mugboyamall","smartstoreUrl":"https://smartstore.naver.com/mugboyamall","emails":["lifehome89@naver.com"],"phone":"02-1666-9049","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)먹보야 · 대표 김우석","followers":2578,"wish":117,"reviews":4668,"grade":"빅파워"},{"id":"xo_418","biz":"xo","industry":"반찬/국탕","name":"토담홈푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/todamhomefood","smartstoreUrl":"https://smartstore.naver.com/todamhomefood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":2453,"wish":409,"reviews":6019,"grade":"파워"},{"id":"xo_419","biz":"xo","industry":"한우/정육","name":"형제송정떡갈비","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tteokgalbi","smartstoreUrl":"https://smartstore.naver.com/tteokgalbi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":2447,"wish":182,"reviews":1302,"grade":"파워"},{"id":"xo_420","biz":"xo","industry":"한우/정육","name":"자연한우드림","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wkdusgksdnemfla","smartstoreUrl":"https://smartstore.naver.com/wkdusgksdnemfla","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":2386,"wish":0,"reviews":242,"grade":"빅파워"},{"id":"xo_421","biz":"xo","industry":"떡/디저트","name":"1달러베이글","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/atty-on","smartstoreUrl":"https://smartstore.naver.com/atty-on","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":2379,"wish":5132,"reviews":10000,"grade":""},{"id":"xo_422","biz":"xo","industry":"과일/농산","name":"집앞애딸기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kwijo","smartstoreUrl":"https://smartstore.naver.com/kwijo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":2365,"wish":0,"reviews":1200,"grade":"파워"},{"id":"xo_423","biz":"xo","industry":"떡/디저트","name":"남해이동복떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kangs_cake","smartstoreUrl":"https://smartstore.naver.com/kangs_cake","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":2335,"wish":0,"reviews":5427,"grade":"파워"},{"id":"xo_424","biz":"xo","industry":"수산물","name":"쌜모네키친","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/salmonekitchen","smartstoreUrl":"https://smartstore.naver.com/salmonekitchen","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":2280,"wish":0,"reviews":2039,"grade":"빅파워"},{"id":"xo_425","biz":"xo","industry":"반찬/국탕","name":"백암골 한우 가마솥 국밥","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bagamgol","smartstoreUrl":"https://smartstore.naver.com/bagamgol","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":2271,"wish":8,"reviews":3004,"grade":"파워"},{"id":"xo_426","biz":"xo","industry":"다이어트/닭","name":"다르게 담다","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dadamda_","smartstoreUrl":"https://smartstore.naver.com/dadamda_","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":2259,"wish":403,"reviews":1669,"grade":"빅파워"},{"id":"xo_427","biz":"xo","industry":"유제품/건강","name":"데일리앤그릭","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/dailyngreek","smartstoreUrl":"https://smartstore.naver.com/dailyngreek","emails":["dailyngreek@naver.com"],"phone":"010-3341-8280","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 데일리앤그릭 · 대표 윤동규,홍주호,김종혁 · 경기도 광명시","followers":2212,"wish":0,"reviews":0,"grade":""},{"id":"xo_428","biz":"xo","industry":"밀키트/간편식","name":"정을담고","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/onara","smartstoreUrl":"https://smartstore.naver.com/onara","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":2187,"wish":1,"reviews":2660,"grade":""},{"id":"xo_429","biz":"xo","industry":"한우/정육","name":"우리한우365","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wrihanwoo365","smartstoreUrl":"https://smartstore.naver.com/wrihanwoo365","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":2120,"wish":135,"reviews":4143,"grade":"빅파워"},{"id":"xo_430","biz":"xo","industry":"반찬/국탕","name":"반찬천국","channel":"스마트스토어(공정위확보)","url":"https://banchansale.com/","smartstoreUrl":"https://smartstore.naver.com/banchan","emails":["banchan365@nate.com"],"phone":"02-2612-7799","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 반찬천국 · 대표 김지은 · 경기도 광명시","followers":2091,"wish":201,"reviews":22000,"grade":""},{"id":"xo_431","biz":"xo","industry":"수산물","name":"포항 정직한 수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/happyplushappy","smartstoreUrl":"https://smartstore.naver.com/happyplushappy","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":2061,"wish":152,"reviews":3415,"grade":"빅파워"},{"id":"xo_432","biz":"xo","industry":"펫푸드/화식","name":"라운지펫","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/lounge_pet_","smartstoreUrl":"https://smartstore.naver.com/lounge_pet_","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":2050,"wish":3,"reviews":6,"grade":""},{"id":"xo_433","biz":"xo","industry":"게장/젓갈","name":"천하젓갈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/allchan","smartstoreUrl":"https://smartstore.naver.com/allchan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":2034,"wish":30,"reviews":2157,"grade":"파워"},{"id":"xo_434","biz":"xo","industry":"과일/농산","name":"돌콤제주","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/royal_fruitmarket","smartstoreUrl":"https://smartstore.naver.com/royal_fruitmarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":2009,"wish":226,"reviews":3337,"grade":""},{"id":"xo_435","biz":"xo","industry":"수산물","name":"삼면이바다","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/shinanfresh","smartstoreUrl":"https://smartstore.naver.com/shinanfresh","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":1987,"wish":6,"reviews":1402,"grade":""},{"id":"xo_436","biz":"xo","industry":"한우/정육","name":"그립소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sosell","smartstoreUrl":"https://smartstore.naver.com/sosell","emails":[],"phone":"053-201-7806","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"그립소 · 대표 박미애","followers":1969,"wish":274,"reviews":9397,"grade":"빅파워"},{"id":"xo_437","biz":"xo","industry":"떡/디저트","name":"권명화수제떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kmhwa","smartstoreUrl":"https://smartstore.naver.com/kmhwa","emails":[],"phone":"031-295-2380","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1898,"wish":140,"reviews":1996,"grade":"파워"},{"id":"xo_438","biz":"xo","industry":"떡/디저트","name":"논산찰고구마빵","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/potatonpotato","smartstoreUrl":"https://smartstore.naver.com/potatonpotato","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1889,"wish":0,"reviews":1901,"grade":"빅파워"},{"id":"xo_439","biz":"xo","industry":"밀키트/간편식","name":"효종식탁","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hyojongsiktak","smartstoreUrl":"https://smartstore.naver.com/hyojongsiktak","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":1868,"wish":870,"reviews":1439,"grade":""},{"id":"xo_440","biz":"xo","industry":"과일/농산","name":"시골 농산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bgh2785","smartstoreUrl":"https://smartstore.naver.com/bgh2785","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":1868,"wish":0,"reviews":47,"grade":"프리미엄"},{"id":"xo_441","biz":"xo","industry":"떡/디저트","name":"마카소 마카롱","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/street_4_1","smartstoreUrl":"https://smartstore.naver.com/street_4_1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1858,"wish":19,"reviews":46,"grade":""},{"id":"xo_442","biz":"xo","industry":"게장/젓갈","name":"입술 LIPSUL","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/lipsul","smartstoreUrl":"https://smartstore.naver.com/lipsul","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":1855,"wish":2227,"reviews":1526,"grade":"빅파워"},{"id":"xo_443","biz":"xo","industry":"밀키트/간편식","name":"한솔수육","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hansolfood119","smartstoreUrl":"https://smartstore.naver.com/hansolfood119","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":1851,"wish":268,"reviews":2147,"grade":"파워"},{"id":"xo_444","biz":"xo","industry":"과일/농산","name":"봉봉과수원bonbon","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bonbonshine","smartstoreUrl":"https://smartstore.naver.com/bonbonshine","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":1799,"wish":0,"reviews":1705,"grade":"프리미엄"},{"id":"xo_445","biz":"xo","industry":"떡/디저트","name":"미르오메기떡","channel":"스마트스토어 인기셀러","url":"https://nawoorio.net/","smartstoreUrl":"https://smartstore.naver.com/miromaegi","emails":[],"phone":"064-726-4003","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"미르오메기떡 · 대표 김용진","followers":1768,"wish":201,"reviews":2912,"grade":"파워"},{"id":"xo_446","biz":"xo","industry":"밀키트/간편식","name":"소문난 원조조방낙지","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jb-food","smartstoreUrl":"https://smartstore.naver.com/jb-food","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":1701,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_447","biz":"xo","industry":"펫푸드/화식","name":"펫스튜리petschurri","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/petschurri","smartstoreUrl":"https://smartstore.naver.com/petschurri","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":1667,"wish":1022,"reviews":2001,"grade":""},{"id":"xo_448","biz":"xo","industry":"떡/디저트","name":"오마이마카롱","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ohmymacaron","smartstoreUrl":"https://smartstore.naver.com/ohmymacaron","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1663,"wish":104,"reviews":862,"grade":""},{"id":"xo_449","biz":"xo","industry":"반찬/국탕","name":"금왕설렁탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/geumwangtang","smartstoreUrl":"https://smartstore.naver.com/geumwangtang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":1655,"wish":101,"reviews":1897,"grade":"파워"},{"id":"xo_450","biz":"xo","industry":"떡/디저트","name":"호떡당마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/grandvista","smartstoreUrl":"https://smartstore.naver.com/grandvista","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1654,"wish":170,"reviews":2130,"grade":"파워"},{"id":"xo_451","biz":"xo","industry":"떡/디저트","name":"광양기정떡","channel":"스마트스토어+자사몰","url":"https://haerangfood.com/","smartstoreUrl":"https://smartstore.naver.com/gijeong","emails":["princeddeok@gmail.com"],"phone":"0316388837","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩/보냉박스/손잡이형파우치","note":"기정떡 보냉·파우치 택배 적합","followers":1651,"wish":0,"reviews":0,"grade":""},{"id":"xo_452","biz":"xo","industry":"밀키트/간편식","name":"원조할매곱창","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wonjohalmaegopechang","smartstoreUrl":"https://smartstore.naver.com/wonjohalmaegopechang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":1647,"wish":371,"reviews":2247,"grade":""},{"id":"xo_453","biz":"xo","industry":"한우/정육","name":"선궁","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sungung2002","smartstoreUrl":"https://smartstore.naver.com/sungung2002","emails":[],"phone":"055-338-0903","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"선궁 · 대표 윤금순,고성진","followers":1647,"wish":40,"reviews":4214,"grade":""},{"id":"xo_454","biz":"xo","industry":"펫푸드/화식","name":"멍멍과자점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mm_bakery","smartstoreUrl":"https://smartstore.naver.com/mm_bakery","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":1603,"wish":284,"reviews":3348,"grade":"파워"},{"id":"xo_455","biz":"xo","industry":"반찬/국탕","name":"너를 위한","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/foryou00","smartstoreUrl":"https://smartstore.naver.com/foryou00","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":1557,"wish":1323,"reviews":5091,"grade":"프리미엄"},{"id":"xo_456","biz":"xo","industry":"반찬/국탕","name":"더담은 반찬","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/the-dameun","smartstoreUrl":"https://smartstore.naver.com/the-dameun","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":1522,"wish":131,"reviews":4326,"grade":"파워"},{"id":"xo_457","biz":"xo","industry":"다이어트/닭","name":"잇라이킷 샐러드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/eat_like_it","smartstoreUrl":"https://smartstore.naver.com/eat_like_it","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":1489,"wish":169,"reviews":1602,"grade":"파워"},{"id":"xo_458","biz":"xo","industry":"반찬/국탕","name":"소담밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sodambab","smartstoreUrl":"https://smartstore.naver.com/sodambab","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":1480,"wish":454,"reviews":2099,"grade":"빅파워"},{"id":"xo_459","biz":"xo","industry":"한우/정육","name":"현풍떡갈비","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hyunpoongdd","smartstoreUrl":"https://smartstore.naver.com/hyunpoongdd","emails":[],"phone":"070-7636-5536","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"현풍떡갈비 · 대표 임재록","followers":1422,"wish":5,"reviews":1561,"grade":"파워"},{"id":"xo_460","biz":"xo","industry":"떡/디저트","name":"다도네오븐연구소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dadonemacaroon","smartstoreUrl":"https://smartstore.naver.com/dadonemacaroon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1382,"wish":97,"reviews":827,"grade":""},{"id":"xo_461","biz":"xo","industry":"떡/디저트","name":"광카롱","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gwangcaron","smartstoreUrl":"https://smartstore.naver.com/gwangcaron","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1333,"wish":192,"reviews":6566,"grade":""},{"id":"xo_462","biz":"xo","industry":"반찬/국탕","name":"수미푸드몰","channel":"스마트스토어(공정위확보)","url":"https://sumifoodmall.com/","smartstoreUrl":"https://smartstore.naver.com/sumifoodmall","emails":["sumifoodmall@naver.com"],"phone":"010.8251.5500","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"수미푸드몰 · 대표 신현오,정혜운","followers":1324,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_463","biz":"xo","industry":"김치","name":"김치왕국","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kimchikingdom","smartstoreUrl":"https://smartstore.naver.com/kimchikingdom","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":1298,"wish":38,"reviews":2408,"grade":""},{"id":"xo_464","biz":"xo","industry":"수산물","name":"원일 씨푸드","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/yosusan","smartstoreUrl":"https://smartstore.naver.com/yosusan","emails":["yongyong577@naver.com"],"phone":"010-8229-8664","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 원일씨푸드 · 대표 김상용 · 서울특별시 종로구","followers":1294,"wish":0,"reviews":5347,"grade":"프리미엄"},{"id":"xo_465","biz":"xo","industry":"한우/정육","name":"마장동소하나","channel":"스마트스토어(공정위확보)","url":"https://kbeef.com/","smartstoreUrl":"https://smartstore.naver.com/sohana","emails":["hanwoo1998@naver.com"],"phone":"02-2295-5005","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)한우고향 · 대표 정윤선","followers":1179,"wish":0,"reviews":797,"grade":"빅파워"},{"id":"xo_466","biz":"xo","industry":"반찬/국탕","name":"최부자푸드","channel":"스마트스토어+자사몰","url":"https://choibuja.co.kr/","smartstoreUrl":"https://smartstore.naver.com/choibuja","emails":["jangteo3@gmail.com","yangsig@hanmail.net"],"phone":"010-8291-1526","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스, 아이스팩, 손잡이형파우치","note":"반찬·국탕류 소매 중소브랜드","followers":1173,"wish":0,"reviews":23000,"grade":""},{"id":"xo_467","biz":"xo","industry":"한우/정육","name":"아이미트","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/imeat","smartstoreUrl":"https://smartstore.naver.com/imeat","emails":["simeat@naver.com"],"phone":"010-7520-1599","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)에스아이미트 · 대표 이동일","followers":1146,"wish":66,"reviews":2342,"grade":""},{"id":"xo_468","biz":"xo","industry":"떡/디저트","name":"KAKARON","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kakaron_","smartstoreUrl":"https://smartstore.naver.com/kakaron_","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":1105,"wish":139,"reviews":1316,"grade":""},{"id":"xo_469","biz":"xo","industry":"한우/정육","name":"남도로컬푸드팜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/3haeng","smartstoreUrl":"https://smartstore.naver.com/3haeng","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":1068,"wish":316,"reviews":1019,"grade":"파워"},{"id":"xo_470","biz":"xo","industry":"반찬/국탕","name":"다인쿡 가정식반찬","channel":"스마트스토어+자사몰","url":"https://daincook.com/","smartstoreUrl":"https://smartstore.naver.com/daincook","emails":["gcchanbang@daincook.com"],"phone":"02-503-7878","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":1051,"wish":8,"reviews":1802,"grade":""},{"id":"xo_471","biz":"xo","industry":"수산물","name":"연어 팩토리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/factorysalmon","smartstoreUrl":"https://smartstore.naver.com/factorysalmon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":1035,"wish":0,"reviews":2748,"grade":"빅파워"},{"id":"xo_472","biz":"xo","industry":"밀키트/간편식","name":"채선당","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/chaesundang","smartstoreUrl":"https://smartstore.naver.com/chaesundang","emails":["csdmk6191@daum.net"],"phone":"010-6878-9176","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 채선당밀키트 · 대표 김익수","followers":1024,"wish":21,"reviews":600,"grade":"프리미엄"},{"id":"xo_473","biz":"xo","industry":"반찬/국탕","name":"더매미골","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/themaemi","smartstoreUrl":"https://smartstore.naver.com/themaemi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":1014,"wish":210,"reviews":1993,"grade":""},{"id":"xo_474","biz":"xo","industry":"수산물","name":"생선정육점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/seafoodofficial","smartstoreUrl":"https://smartstore.naver.com/seafoodofficial","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":1010,"wish":0,"reviews":0,"grade":"파워"},{"id":"xo_475","biz":"xo","industry":"김치","name":"웅이랑이","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/woong2rang2","smartstoreUrl":"https://smartstore.naver.com/woong2rang2","emails":[],"phone":"054-243-5093","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"웅이랑이 · 대표 김경진","followers":980,"wish":7,"reviews":2134,"grade":""},{"id":"xo_476","biz":"xo","industry":"떡/디저트","name":"더팬닝","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/thepanning","smartstoreUrl":"https://smartstore.naver.com/thepanning","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":978,"wish":18,"reviews":8826,"grade":""},{"id":"xo_477","biz":"xo","industry":"떡/디저트","name":"풀하우스카페","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/j1224098","smartstoreUrl":"https://smartstore.naver.com/j1224098","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":967,"wish":537,"reviews":10000,"grade":"빅파워"},{"id":"xo_478","biz":"xo","industry":"반찬/국탕","name":"외손자곰탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/oesonjagomtang","smartstoreUrl":"https://smartstore.naver.com/oesonjagomtang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":946,"wish":1802,"reviews":1134,"grade":"빅파워"},{"id":"xo_479","biz":"xo","industry":"수산물","name":"들어오는날","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/badaday-","smartstoreUrl":"https://smartstore.naver.com/badaday-","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":916,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_480","biz":"xo","industry":"떡/디저트","name":"누니카롱","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nunius","smartstoreUrl":"https://smartstore.naver.com/nunius","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":902,"wish":446,"reviews":1955,"grade":"빅파워"},{"id":"xo_481","biz":"xo","industry":"과일/농산","name":"대한민국맛대장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/feelja","smartstoreUrl":"https://smartstore.naver.com/feelja","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":872,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_482","biz":"xo","industry":"떡/디저트","name":"화순애떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hwasundduck","smartstoreUrl":"https://smartstore.naver.com/hwasundduck","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":800,"wish":0,"reviews":0,"grade":""},{"id":"xo_483","biz":"xo","industry":"다이어트/닭","name":"샐러드 스튜디오","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/saladstudio","smartstoreUrl":"https://smartstore.naver.com/saladstudio","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":768,"wish":485,"reviews":2873,"grade":"빅파워"},{"id":"xo_484","biz":"xo","industry":"떡/디저트","name":"만나찰떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/manna6644","smartstoreUrl":"https://smartstore.naver.com/manna6644","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":749,"wish":0,"reviews":0,"grade":""},{"id":"xo_485","biz":"xo","industry":"떡/디저트","name":"하늘콩마카롱","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/haneul_kong","smartstoreUrl":"https://smartstore.naver.com/haneul_kong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":733,"wish":57,"reviews":539,"grade":""},{"id":"xo_486","biz":"xo","industry":"밀키트/간편식","name":"원조 김태주선산곱창","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tlsgksdnl","smartstoreUrl":"https://smartstore.naver.com/tlsgksdnl","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":710,"wish":3905,"reviews":8125,"grade":""},{"id":"xo_487","biz":"xo","industry":"떡/디저트","name":"황금빛떡방","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hgbttok","smartstoreUrl":"https://smartstore.naver.com/hgbttok","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":682,"wish":66,"reviews":3471,"grade":""},{"id":"xo_488","biz":"xo","industry":"밀키트/간편식","name":"맛나고기곱창유통","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tastes-good","smartstoreUrl":"https://smartstore.naver.com/tastes-good","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":677,"wish":369,"reviews":5344,"grade":"파워"},{"id":"xo_489","biz":"xo","industry":"과일/농산","name":"참달아","channel":"스마트스토어(공정위확보)","url":"https://charmdalda.com/","smartstoreUrl":"https://smartstore.naver.com/-sweet","emails":["ojueyo@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/보냉박스/아이스팩","note":"참달다 · 대표 김지혜","followers":630,"wish":0,"reviews":60,"grade":""},{"id":"xo_490","biz":"xo","industry":"떡/디저트","name":"콩설기마카롱","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kongsulgi","smartstoreUrl":"https://smartstore.naver.com/kongsulgi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"콩설기마카롱 · 대표 이보람","followers":586,"wish":74,"reviews":1363,"grade":""},{"id":"xo_491","biz":"xo","industry":"떡/디저트","name":"윤미당","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yunmidang","smartstoreUrl":"https://smartstore.naver.com/yunmidang","emails":[],"phone":"062-671-3297","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"윤미당 · 대표 윤정호","followers":565,"wish":30,"reviews":729,"grade":""},{"id":"xo_492","biz":"xo","industry":"펫푸드/화식","name":"망고쿠로 강아지 화식 간식","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mangokuro","smartstoreUrl":"https://smartstore.naver.com/mangokuro","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":563,"wish":0,"reviews":0,"grade":"빅파워"},{"id":"xo_493","biz":"xo","industry":"펫푸드/화식","name":"코코베이커리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cocobakery","smartstoreUrl":"https://smartstore.naver.com/cocobakery","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":508,"wish":51,"reviews":1072,"grade":""},{"id":"xo_494","biz":"xo","industry":"한우/정육","name":"돌쇠네 농수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dolfarm","smartstoreUrl":"https://smartstore.naver.com/dolfarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":497,"wish":123,"reviews":322,"grade":""},{"id":"xo_495","biz":"xo","industry":"밀키트/간편식","name":"규온","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kyunabae","smartstoreUrl":"https://smartstore.naver.com/kyunabae","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":463,"wish":16,"reviews":579,"grade":""},{"id":"xo_496","biz":"xo","industry":"밀키트/간편식","name":"햄찌와베찌 익스프레스","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hamjjibajjiexpress","smartstoreUrl":"https://smartstore.naver.com/hamjjibajjiexpress","emails":[],"phone":"02-334-6856","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"햄찌와베찌 익스프레스 · 대표 김익태","followers":462,"wish":195,"reviews":4771,"grade":""},{"id":"xo_497","biz":"xo","industry":"김치","name":"갓고파푸드-","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/godgopa","smartstoreUrl":"https://smartstore.naver.com/godgopa","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":434,"wish":1,"reviews":124,"grade":""},{"id":"xo_498","biz":"xo","industry":"수산물","name":"어부의꿈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hellofisher","smartstoreUrl":"https://smartstore.naver.com/hellofisher","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":432,"wish":0,"reviews":0,"grade":""},{"id":"xo_499","biz":"xo","industry":"한우/정육","name":"삼남매우리한우","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/3woorihanwoo","smartstoreUrl":"https://smartstore.naver.com/3woorihanwoo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":396,"wish":284,"reviews":2086,"grade":"빅파워"},{"id":"xo_500","biz":"xo","industry":"수산물","name":"정진수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/marketabout","smartstoreUrl":"https://smartstore.naver.com/marketabout","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":396,"wish":0,"reviews":0,"grade":""},{"id":"xo_501","biz":"xo","industry":"반찬/국탕","name":"한일옥","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hanilok_gunsan","smartstoreUrl":"https://smartstore.naver.com/hanilok_gunsan","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":275,"wish":395,"reviews":2004,"grade":""},{"id":"xo_502","biz":"xo","industry":"한우/정육","name":"똑돈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/smartpork","smartstoreUrl":"https://smartstore.naver.com/smartpork","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":224,"wish":42,"reviews":243,"grade":"파워"},{"id":"xo_503","biz":"xo","industry":"과일/농산","name":"숩딸기 농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/suph","smartstoreUrl":"https://smartstore.naver.com/suph","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":198,"wish":0,"reviews":1277,"grade":""},{"id":"xo_504","biz":"xo","industry":"다이어트/닭","name":"사계단백연구소","channel":"스마트스토어+자사몰","url":"https://sadanyeon.com/","smartstoreUrl":"https://smartstore.naver.com/sadanyeon","emails":["dongin5151@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":183,"wish":372,"reviews":1083,"grade":""},{"id":"xo_505","biz":"xo","industry":"반찬/국탕","name":"옛날옛집 대왕갈비탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/9662","smartstoreUrl":"https://smartstore.naver.com/9662","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":155,"wish":70,"reviews":1492,"grade":""},{"id":"xo_506","biz":"xo","industry":"수산물","name":"THE DODO","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dodo2026","smartstoreUrl":"https://smartstore.naver.com/dodo2026","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":115,"wish":0,"reviews":0,"grade":"프리미엄"},{"id":"xo_507","biz":"xo","industry":"유제품/건강","name":"오롯이주스","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/juice_orosy","smartstoreUrl":"https://smartstore.naver.com/juice_orosy","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":78,"wish":4,"reviews":9,"grade":""},{"id":"xo_508","biz":"xo","industry":"게장/젓갈","name":"삿갓봉초밥","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wiwei7","smartstoreUrl":"https://smartstore.naver.com/wiwei7","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":46,"wish":46,"reviews":169,"grade":""},{"id":"xo_509","biz":"xo","industry":"펫푸드/화식","name":"멍멍푸드연구소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dogsfoodlap","smartstoreUrl":"https://smartstore.naver.com/dogsfoodlap","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":43,"wish":5,"reviews":2,"grade":"프리미엄"},{"id":"xo_510","biz":"xo","industry":"과일/농산","name":"달다:팜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/daldafarm","smartstoreUrl":"https://smartstore.naver.com/daldafarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":40,"wish":39,"reviews":928,"grade":""},{"id":"xo_511","biz":"xo","industry":"펫푸드/화식","name":"펫끼니 PET KKiNi","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/petkkini","smartstoreUrl":"https://smartstore.naver.com/petkkini","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":24,"wish":12,"reviews":31,"grade":""},{"id":"xo_512","biz":"xo","industry":"반찬/국탕","name":"반찬뜰","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/banchanddel","smartstoreUrl":"https://smartstore.naver.com/banchanddel","emails":["ssk22000@naver.com"],"phone":"010-6730-3020","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 반찬뜰 · 대표 서석규","followers":0,"wish":4919,"reviews":1911,"grade":""},{"id":"xo_513","biz":"xo","industry":"게장/젓갈","name":"온담게장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ondamfood7","smartstoreUrl":"https://smartstore.naver.com/ondamfood7","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":1271,"reviews":1771,"grade":""},{"id":"xo_514","biz":"xo","industry":"떡/디저트","name":"제주한마음떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hanmaum_jeju","smartstoreUrl":"https://smartstore.naver.com/hanmaum_jeju","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":939,"reviews":1681,"grade":""},{"id":"xo_515","biz":"xo","industry":"떡/디저트","name":"섬나라오메기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/010-3375-4545","smartstoreUrl":"https://smartstore.naver.com/010-3375-4545","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":864,"reviews":1411,"grade":""},{"id":"xo_516","biz":"xo","industry":"게장/젓갈","name":"곽가네기깔난게장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jwub1212","smartstoreUrl":"https://smartstore.naver.com/jwub1212","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":743,"reviews":541,"grade":""},{"id":"xo_517","biz":"xo","industry":"유제품/건강","name":"현진식품스무디와건강즙","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/healthyjuicehyunjin","smartstoreUrl":"https://smartstore.naver.com/healthyjuicehyunjin","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":658,"reviews":1374,"grade":""},{"id":"xo_518","biz":"xo","industry":"게장/젓갈","name":"K-꽃게","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/k-crab","smartstoreUrl":"https://smartstore.naver.com/k-crab","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":638,"reviews":877,"grade":""},{"id":"xo_519","biz":"xo","industry":"한우/정육","name":"젠틀한우","channel":"스마트스토어(공정위확보)","url":"https://sujinpet.co.kr/","smartstoreUrl":"https://smartstore.naver.com/gentlehanu","emails":["jeek57@hanmail.net"],"phone":"031-949-6842","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사수진코리아 · 대표 황병수","followers":0,"wish":406,"reviews":368,"grade":""},{"id":"xo_520","biz":"xo","industry":"떡/디저트","name":"궁중오메기","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/gjomegi","smartstoreUrl":"https://smartstore.naver.com/gjomegi","emails":["ome8i6880@naver.com"],"phone":"010-2698-0816","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"궁중오메기 주식회사 · 대표 강은미","followers":0,"wish":394,"reviews":1867,"grade":""},{"id":"xo_521","biz":"xo","industry":"한우/정육","name":"극진한우","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/kukjinhanu_market","smartstoreUrl":"https://smartstore.naver.com/kukjinhanu_market","emails":["wonsuck7@daum.net"],"phone":"02-2297-8601","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 극진한우 · 대표 조원석","followers":0,"wish":382,"reviews":1117,"grade":""},{"id":"xo_522","biz":"xo","industry":"유제품/건강","name":"런쿡","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/runcook","smartstoreUrl":"https://smartstore.naver.com/runcook","emails":["kim88csco@naver.com"],"phone":"010-6296-9501","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"런쿡 주식회사 · 대표 김동환","followers":0,"wish":341,"reviews":1146,"grade":""},{"id":"xo_523","biz":"xo","industry":"떡/디저트","name":"한성오메기떡","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/hanseong_jeju","smartstoreUrl":"https://smartstore.naver.com/hanseong_jeju","emails":["kii572@naver.com"],"phone":"010-3250-8546","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 한성오메기떡 · 대표 김기주","followers":0,"wish":323,"reviews":1731,"grade":""},{"id":"xo_524","biz":"xo","industry":"떡/디저트","name":"미지떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/migfood","smartstoreUrl":"https://smartstore.naver.com/migfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":310,"reviews":192,"grade":""},{"id":"xo_525","biz":"xo","industry":"반찬/국탕","name":"푸드트리","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/ifoodtree","smartstoreUrl":"https://smartstore.naver.com/ifoodtree","emails":["kfoodtrimming@naver.com"],"phone":"010-2878-8982","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 케이푸드트리밍 · 대표 송지윤","followers":0,"wish":283,"reviews":100,"grade":""},{"id":"xo_526","biz":"xo","industry":"한우/정육","name":"한우21번가","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hanu21st","smartstoreUrl":"https://smartstore.naver.com/hanu21st","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":274,"reviews":674,"grade":""},{"id":"xo_527","biz":"xo","industry":"유제품/건강","name":"아임굿즈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/iamgoods0426","smartstoreUrl":"https://smartstore.naver.com/iamgoods0426","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":267,"reviews":1032,"grade":""},{"id":"xo_528","biz":"xo","industry":"한우/정육","name":"대한민국한우 무무미트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mmmeat","smartstoreUrl":"https://smartstore.naver.com/mmmeat","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":253,"reviews":1896,"grade":""},{"id":"xo_529","biz":"xo","industry":"한우/정육","name":"설로인","channel":"스마트스토어(공정위확보)","url":"https://sirloin.co.kr/","smartstoreUrl":"https://smartstore.naver.com/sirloin","emails":["jisoo.kim@sirloin.co.kr"],"phone":"010-2048-1353","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"설로인 주식회사 · 대표 변준원","followers":0,"wish":250,"reviews":427,"grade":""},{"id":"xo_530","biz":"xo","industry":"한우/정육","name":"목사골 한우","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/moksagoalfarm","smartstoreUrl":"https://smartstore.naver.com/moksagoalfarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":240,"reviews":851,"grade":""},{"id":"xo_531","biz":"xo","industry":"과일/농산","name":"임금농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/imgeum","smartstoreUrl":"https://smartstore.naver.com/imgeum","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":225,"reviews":326,"grade":""},{"id":"xo_532","biz":"xo","industry":"게장/젓갈","name":"양님이 쭈꾸미","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/heeyee","smartstoreUrl":"https://smartstore.naver.com/heeyee","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":203,"reviews":1523,"grade":""},{"id":"xo_533","biz":"xo","industry":"과일/농산","name":"산해직송","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/baro_delivery","smartstoreUrl":"https://smartstore.naver.com/baro_delivery","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":201,"reviews":895,"grade":""},{"id":"xo_534","biz":"xo","industry":"펫푸드/화식","name":"강아지수제간식 슈퍼멍멍","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/supermungmung","smartstoreUrl":"https://smartstore.naver.com/supermungmung","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":200,"reviews":636,"grade":""},{"id":"xo_535","biz":"xo","industry":"한우/정육","name":"꽃돌이네 한우팜","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/flowermeat","smartstoreUrl":"https://smartstore.naver.com/flowermeat","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":199,"reviews":495,"grade":""},{"id":"xo_536","biz":"xo","industry":"과일/농산","name":"아빠가딴귤","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/daddysfarms","smartstoreUrl":"https://smartstore.naver.com/daddysfarms","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":196,"reviews":1299,"grade":""},{"id":"xo_537","biz":"xo","industry":"수산물","name":"노포수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/noposeafood","smartstoreUrl":"https://smartstore.naver.com/noposeafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":0,"wish":193,"reviews":462,"grade":""},{"id":"xo_538","biz":"xo","industry":"유제품/건강","name":"노랑바나나.디톡스쿨","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/detoxschool","smartstoreUrl":"https://smartstore.naver.com/detoxschool","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":188,"reviews":351,"grade":""},{"id":"xo_539","biz":"xo","industry":"수산물","name":"키움농수산 산지직송","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/kiwoomfarm","smartstoreUrl":"https://smartstore.naver.com/kiwoomfarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":0,"wish":171,"reviews":1820,"grade":""},{"id":"xo_540","biz":"xo","industry":"떡/디저트","name":"떡미당","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/ricepieorg","smartstoreUrl":"https://smartstore.naver.com/ricepieorg","emails":["henryjung@naver.com"],"phone":"010-6555-6840","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 한라산쑥떡미당 · 대표 정영호,빈숙경","followers":0,"wish":164,"reviews":875,"grade":""},{"id":"xo_541","biz":"xo","industry":"떡/디저트","name":"Fresh FORUS","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/freshforus","smartstoreUrl":"https://smartstore.naver.com/freshforus","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":163,"reviews":790,"grade":""},{"id":"xo_542","biz":"xo","industry":"유제품/건강","name":"유이로움","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/youejuice","smartstoreUrl":"https://smartstore.naver.com/youejuice","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":148,"reviews":708,"grade":""},{"id":"xo_543","biz":"xo","industry":"다이어트/닭","name":"샐그램다이어트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/salgram","smartstoreUrl":"https://smartstore.naver.com/salgram","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":0,"wish":139,"reviews":500,"grade":""},{"id":"xo_544","biz":"xo","industry":"떡/디저트","name":"추부깻담","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sdsfood","smartstoreUrl":"https://smartstore.naver.com/sdsfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":138,"reviews":298,"grade":""},{"id":"xo_545","biz":"xo","industry":"한우/정육","name":"한우공장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bffactory","smartstoreUrl":"https://smartstore.naver.com/bffactory","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":124,"reviews":257,"grade":""},{"id":"xo_546","biz":"xo","industry":"한우/정육","name":"뚜레 한우","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dureoffice2","smartstoreUrl":"https://smartstore.naver.com/dureoffice2","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":122,"reviews":888,"grade":""},{"id":"xo_547","biz":"xo","industry":"밀키트/간편식","name":"애슐리 홈스토랑","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/elandparkfood","smartstoreUrl":"https://smartstore.naver.com/elandparkfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":121,"reviews":720,"grade":""},{"id":"xo_548","biz":"xo","industry":"수산물","name":"휴고몰","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hugomall","smartstoreUrl":"https://smartstore.naver.com/hugomall","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":0,"wish":116,"reviews":936,"grade":""},{"id":"xo_549","biz":"xo","industry":"떡/디저트","name":"더바른 떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/thebareun_ts","smartstoreUrl":"https://smartstore.naver.com/thebareun_ts","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":112,"reviews":141,"grade":""},{"id":"xo_550","biz":"xo","industry":"게장/젓갈","name":"가시제거연구소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/koreapelagic","smartstoreUrl":"https://smartstore.naver.com/koreapelagic","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":109,"reviews":1253,"grade":""},{"id":"xo_551","biz":"xo","industry":"밀키트/간편식","name":"호미가 in JEJU","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/haoweijia","smartstoreUrl":"https://smartstore.naver.com/haoweijia","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":109,"reviews":227,"grade":""},{"id":"xo_552","biz":"xo","industry":"게장/젓갈","name":"은이세끼","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/euni3","smartstoreUrl":"https://smartstore.naver.com/euni3","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":106,"reviews":327,"grade":""},{"id":"xo_553","biz":"xo","industry":"펫푸드/화식","name":"도기머기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/doggy_meoggy","smartstoreUrl":"https://smartstore.naver.com/doggy_meoggy","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":99,"reviews":1799,"grade":""},{"id":"xo_554","biz":"xo","industry":"김치","name":"사계절제철밥상","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/flowerstmother","smartstoreUrl":"https://smartstore.naver.com/flowerstmother","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 김치 인기셀러","followers":0,"wish":99,"reviews":1724,"grade":""},{"id":"xo_555","biz":"xo","industry":"유제품/건강","name":"힐 러","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/healer_","smartstoreUrl":"https://smartstore.naver.com/healer_","emails":["jong-seo.han@healernet.co.kr"],"phone":"070-4411-0429","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 힐러넷 · 대표 한종서","followers":0,"wish":97,"reviews":350,"grade":""},{"id":"xo_556","biz":"xo","industry":"유제품/건강","name":"그리니팅","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/greeniting","smartstoreUrl":"https://smartstore.naver.com/greeniting","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":88,"reviews":393,"grade":""},{"id":"xo_557","biz":"xo","industry":"떡/디저트","name":"수가성오메기떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sgs5megi","smartstoreUrl":"https://smartstore.naver.com/sgs5megi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":88,"reviews":300,"grade":""},{"id":"xo_558","biz":"xo","industry":"김치","name":"고운푸드","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/gowoon05","smartstoreUrl":"https://smartstore.naver.com/gowoon05","emails":["jho0505@naver.com"],"phone":"010-3645-0515","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"고운푸드(주) · 대표 이장호","followers":0,"wish":87,"reviews":1848,"grade":""},{"id":"xo_559","biz":"xo","industry":"떡/디저트","name":"제주몰랑몰랑","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/molang-molang","smartstoreUrl":"https://smartstore.naver.com/molang-molang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":82,"reviews":1707,"grade":""},{"id":"xo_560","biz":"xo","industry":"펫푸드/화식","name":"펫하루","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/petharu2025","smartstoreUrl":"https://smartstore.naver.com/petharu2025","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":82,"reviews":412,"grade":""},{"id":"xo_561","biz":"xo","industry":"펫푸드/화식","name":"견강하개","channel":"스마트스토어+자사몰","url":"https://tailfriends.co.kr/","smartstoreUrl":"https://smartstore.naver.com/tailfriendss","emails":["sapiens0422@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":79,"reviews":718,"grade":""},{"id":"xo_562","biz":"xo","industry":"과일/농산","name":"귤대장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gyuldaejang","smartstoreUrl":"https://smartstore.naver.com/gyuldaejang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":79,"reviews":854,"grade":""},{"id":"xo_563","biz":"xo","industry":"게장/젓갈","name":"진간장게장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jingejang","smartstoreUrl":"https://smartstore.naver.com/jingejang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":76,"reviews":1103,"grade":""},{"id":"xo_564","biz":"xo","industry":"다이어트/닭","name":"팔팔식단연구소","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/88dietlab","smartstoreUrl":"https://smartstore.naver.com/88dietlab","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":0,"wish":76,"reviews":458,"grade":""},{"id":"xo_565","biz":"xo","industry":"한우/정육","name":"한품한우","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/k_beef","smartstoreUrl":"https://smartstore.naver.com/k_beef","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":76,"reviews":552,"grade":""},{"id":"xo_566","biz":"xo","industry":"과일/농산","name":"꿀복농원","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/honeypeach-","smartstoreUrl":"https://smartstore.naver.com/honeypeach-","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":75,"reviews":49,"grade":""},{"id":"xo_567","biz":"xo","industry":"떡/디저트","name":"해금당","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hgd","smartstoreUrl":"https://smartstore.naver.com/hgd","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":74,"reviews":239,"grade":""},{"id":"xo_568","biz":"xo","industry":"한우/정육","name":"물천한우","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mulcheon","smartstoreUrl":"https://smartstore.naver.com/mulcheon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":73,"reviews":258,"grade":""},{"id":"xo_569","biz":"xo","industry":"유제품/건강","name":"주스뮤지엄","channel":"스마트스토어 인기셀러","url":"https://facebook.com/","smartstoreUrl":"https://smartstore.naver.com/juicemuseum","emails":[],"phone":"054-281-3930","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"주스뮤지엄 · 대표 이동호","followers":0,"wish":72,"reviews":1698,"grade":""},{"id":"xo_570","biz":"xo","industry":"반찬/국탕","name":"류대협명인곰탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/lyugane","smartstoreUrl":"https://smartstore.naver.com/lyugane","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":70,"reviews":1723,"grade":""},{"id":"xo_571","biz":"xo","industry":"과일/농산","name":"룐RYON","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ryon1194","smartstoreUrl":"https://smartstore.naver.com/ryon1194","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":68,"reviews":1439,"grade":""},{"id":"xo_572","biz":"xo","industry":"반찬/국탕","name":"설성목장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sulsung","smartstoreUrl":"https://smartstore.naver.com/sulsung","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":65,"reviews":1526,"grade":""},{"id":"xo_573","biz":"xo","industry":"떡/디저트","name":"블루탐","channel":"스마트스토어(공정위확보)","url":"https://bluetam.com/","smartstoreUrl":"https://smartstore.naver.com/bluetam","emails":["jun057869@naver.com"],"phone":"064-721-3400","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"블루탐 영농조합법인 · 대표 고익준","followers":0,"wish":62,"reviews":1973,"grade":""},{"id":"xo_574","biz":"xo","industry":"밀키트/간편식","name":"오도구 SHOP","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/wudaokou_shop","smartstoreUrl":"https://smartstore.naver.com/wudaokou_shop","emails":["tagesilcom@daum.net"],"phone":"062-512-2539","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 오도원 · 대표 오도원","followers":0,"wish":61,"reviews":224,"grade":""},{"id":"xo_575","biz":"xo","industry":"떡/디저트","name":"춘심이네오메기떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/choonsimomegi","smartstoreUrl":"https://smartstore.naver.com/choonsimomegi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":61,"reviews":1432,"grade":""},{"id":"xo_576","biz":"xo","industry":"펫푸드/화식","name":"멍개펫","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mkmkpet","smartstoreUrl":"https://smartstore.naver.com/mkmkpet","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":60,"reviews":137,"grade":""},{"id":"xo_577","biz":"xo","industry":"밀키트/간편식","name":"밀키트랜드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mealkitland","smartstoreUrl":"https://smartstore.naver.com/mealkitland","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":57,"reviews":627,"grade":""},{"id":"xo_578","biz":"xo","industry":"떡/디저트","name":"복샘떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bsddukbanga","smartstoreUrl":"https://smartstore.naver.com/bsddukbanga","emails":[],"phone":"053-851-9941","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"복샘떡방앗간 · 대표 도필자","followers":0,"wish":56,"reviews":880,"grade":""},{"id":"xo_579","biz":"xo","industry":"한우/정육","name":"점육점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dmd1989","smartstoreUrl":"https://smartstore.naver.com/dmd1989","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":55,"reviews":411,"grade":""},{"id":"xo_580","biz":"xo","industry":"밀키트/간편식","name":"고래미","channel":"스마트스토어(공정위확보)","url":"https://seapost.co.kr/","smartstoreUrl":"https://smartstore.naver.com/seapost","emails":["goremi@goremi.co.kr"],"phone":"031-904-8875","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"고래미 주식회사 · 대표 김정진","followers":0,"wish":51,"reviews":301,"grade":""},{"id":"xo_581","biz":"xo","industry":"반찬/국탕","name":"고려옥","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wsfood","smartstoreUrl":"https://smartstore.naver.com/wsfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":51,"reviews":587,"grade":""},{"id":"xo_582","biz":"xo","industry":"밀키트/간편식","name":"진지아 본점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jinjiaa","smartstoreUrl":"https://smartstore.naver.com/jinjiaa","emails":[],"phone":"02-418-5354","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"진지아 · 대표 임성희","followers":0,"wish":50,"reviews":625,"grade":""},{"id":"xo_583","biz":"xo","industry":"떡/디저트","name":"영의정","channel":"스마트스토어(공정위확보)","url":"https://kukmindduck.com/","smartstoreUrl":"https://smartstore.naver.com/yuj","emails":["kukmindduck@naver.com"],"phone":"032-656-9700","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"(주)영의정 · 대표 김덕식","followers":0,"wish":42,"reviews":803,"grade":""},{"id":"xo_584","biz":"xo","industry":"떡/디저트","name":"고씨집안","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ko-house","smartstoreUrl":"https://smartstore.naver.com/ko-house","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":42,"reviews":859,"grade":""},{"id":"xo_585","biz":"xo","industry":"떡/디저트","name":"온누리떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/onnuridduk","smartstoreUrl":"https://smartstore.naver.com/onnuridduk","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":42,"reviews":327,"grade":""},{"id":"xo_586","biz":"xo","industry":"다이어트/닭","name":"시그니처벨 다이어트","channel":"스마트스토어+자사몰","url":"https://signaturebell.com/","smartstoreUrl":"https://smartstore.naver.com/signaturebell","emails":["freshtable7@naver.com"],"phone":"032-561-3730","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":0,"wish":41,"reviews":775,"grade":""},{"id":"xo_587","biz":"xo","industry":"유제품/건강","name":"젊은농부","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sangsang-e","smartstoreUrl":"https://smartstore.naver.com/sangsang-e","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":39,"reviews":221,"grade":""},{"id":"xo_588","biz":"xo","industry":"반찬/국탕","name":"아라정원","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/arajungone","smartstoreUrl":"https://smartstore.naver.com/arajungone","emails":[],"phone":"055-544-5776","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"아라정원 경화점 · 대표 신경희","followers":0,"wish":38,"reviews":798,"grade":""},{"id":"xo_589","biz":"xo","industry":"과일/농산","name":"귤밭디농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gyulbatdi","smartstoreUrl":"https://smartstore.naver.com/gyulbatdi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":37,"reviews":695,"grade":""},{"id":"xo_590","biz":"xo","industry":"과일/농산","name":"제주땡큐베리팜 영농조합법인","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/jeju-thankyouveryfarm","smartstoreUrl":"https://smartstore.naver.com/jeju-thankyouveryfarm","emails":["aua1215@naver.com"],"phone":"010-9879-5881","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"제주땡큐베리팜 영농조합법인 · 대표 박병서","followers":0,"wish":36,"reviews":783,"grade":""},{"id":"xo_591","biz":"xo","industry":"떡/디저트","name":"큐레잇팅","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cureating","smartstoreUrl":"https://smartstore.naver.com/cureating","emails":[],"phone":"02-2695-7257","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"큐레잇팅 · 대표 임유화","followers":0,"wish":33,"reviews":436,"grade":""},{"id":"xo_592","biz":"xo","industry":"떡/디저트","name":"엄지장터","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/umjinestore","smartstoreUrl":"https://smartstore.naver.com/umjinestore","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":32,"reviews":529,"grade":""},{"id":"xo_593","biz":"xo","industry":"수산물","name":"정오의마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/12sijang","smartstoreUrl":"https://smartstore.naver.com/12sijang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":0,"wish":32,"reviews":254,"grade":""},{"id":"xo_594","biz":"xo","industry":"과일/농산","name":"랑이준이네농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/rudgml8029","smartstoreUrl":"https://smartstore.naver.com/rudgml8029","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":31,"reviews":1858,"grade":""},{"id":"xo_595","biz":"xo","industry":"펫푸드/화식","name":"스위트멍 수제간식","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/suklee811010","smartstoreUrl":"https://smartstore.naver.com/suklee811010","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":31,"reviews":22,"grade":""},{"id":"xo_596","biz":"xo","industry":"게장/젓갈","name":"메가로","channel":"스마트스토어(공정위확보)","url":"https://megaroe.com/","smartstoreUrl":"https://smartstore.naver.com/megaroe","emails":["csmoa@naver.com"],"phone":"033-631-3366","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"메가로 · 대표 최건화","followers":0,"wish":29,"reviews":380,"grade":""},{"id":"xo_597","biz":"xo","industry":"수산물","name":"생선대장","channel":"스마트스토어 인기셀러","url":"https://fishcaptain.net/","smartstoreUrl":"https://smartstore.naver.com/fishcaptain","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"생선대장 · 대표 권혜숙","followers":0,"wish":29,"reviews":377,"grade":""},{"id":"xo_598","biz":"xo","industry":"게장/젓갈","name":"바다장독","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ollbareun","smartstoreUrl":"https://smartstore.naver.com/ollbareun","emails":[],"phone":"031-769-2168","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"바다장독 · 대표 서정호","followers":0,"wish":27,"reviews":1089,"grade":""},{"id":"xo_599","biz":"xo","industry":"과일/농산","name":"제라마신","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jeramasin","smartstoreUrl":"https://smartstore.naver.com/jeramasin","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":26,"reviews":1828,"grade":""},{"id":"xo_600","biz":"xo","industry":"유제품/건강","name":"준이네클렌즈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jh7200","smartstoreUrl":"https://smartstore.naver.com/jh7200","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":26,"reviews":491,"grade":""},{"id":"xo_601","biz":"xo","industry":"과일/농산","name":"할애비농장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/bs_group","smartstoreUrl":"https://smartstore.naver.com/bs_group","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":26,"reviews":946,"grade":""},{"id":"xo_602","biz":"xo","industry":"다이어트/닭","name":"함생밀 다이어트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/airbear_market","smartstoreUrl":"https://smartstore.naver.com/airbear_market","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 다이어트/닭 인기셀러","followers":0,"wish":26,"reviews":802,"grade":""},{"id":"xo_603","biz":"xo","industry":"다이어트/닭","name":"낭만스토아","channel":"스마트스토어(공정위확보)","url":"https://n0ra.co.kr/","smartstoreUrl":"https://smartstore.naver.com/goodlifeon","emails":["nangmanst@gmail.com"],"phone":"01023861305","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"스튜디오낭만 · 대표 공충성","followers":0,"wish":25,"reviews":697,"grade":""},{"id":"xo_604","biz":"xo","industry":"떡/디저트","name":"별미힘떡 단백질떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/byeolmidduk","smartstoreUrl":"https://smartstore.naver.com/byeolmidduk","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":25,"reviews":123,"grade":""},{"id":"xo_605","biz":"xo","industry":"유제품/건강","name":"알알이거둠터","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/alale","smartstoreUrl":"https://smartstore.naver.com/alale","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":24,"reviews":827,"grade":""},{"id":"xo_606","biz":"xo","industry":"반찬/국탕","name":"서울깍두기","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/seoggag","smartstoreUrl":"https://smartstore.naver.com/seoggag","emails":["sjfng80@naver.com"],"phone":"062-371-2123","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 서울깍두기 · 대표 김홍주","followers":0,"wish":23,"reviews":20,"grade":""},{"id":"xo_607","biz":"xo","industry":"한우/정육","name":"서준엄마네","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/seojunmom","smartstoreUrl":"https://smartstore.naver.com/seojunmom","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":23,"reviews":933,"grade":""},{"id":"xo_608","biz":"xo","industry":"펫푸드/화식","name":"힐링펫","channel":"스마트스토어(공정위확보)","url":"https://healingpet.co.kr/","smartstoreUrl":"https://smartstore.naver.com/healingpet","emails":["sd1206@nate.com"],"phone":"010-3242-9133","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 힐링펫 · 대표 김현준","followers":0,"wish":22,"reviews":2083,"grade":""},{"id":"xo_609","biz":"xo","industry":"떡/디저트","name":"이레맛담","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/eraemaedam","smartstoreUrl":"https://smartstore.naver.com/eraemaedam","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":22,"reviews":220,"grade":""},{"id":"xo_610","biz":"xo","industry":"펫푸드/화식","name":"바잇미 Inc.","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/biteme1","smartstoreUrl":"https://smartstore.naver.com/biteme1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":21,"reviews":248,"grade":""},{"id":"xo_611","biz":"xo","industry":"유제품/건강","name":"아보아보주스","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/avoavojuice","smartstoreUrl":"https://smartstore.naver.com/avoavojuice","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":21,"reviews":178,"grade":""},{"id":"xo_612","biz":"xo","industry":"펫푸드/화식","name":"더펫코리아","channel":"스마트스토어+자사몰","url":"https://www.thepetkorea.com/","smartstoreUrl":"https://smartstore.naver.com/thepetkorea","emails":["dohun1218@hanmail.net"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":20,"reviews":76,"grade":""},{"id":"xo_613","biz":"xo","industry":"유제품/건강","name":"베이직-마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/basic_mart","smartstoreUrl":"https://smartstore.naver.com/basic_mart","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":20,"reviews":0,"grade":""},{"id":"xo_614","biz":"xo","industry":"떡/디저트","name":"신사임당 떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/shinsaim","smartstoreUrl":"https://smartstore.naver.com/shinsaim","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":20,"reviews":466,"grade":""},{"id":"xo_615","biz":"xo","industry":"떡/디저트","name":"탐라올레오메기떡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tamraolleh","smartstoreUrl":"https://smartstore.naver.com/tamraolleh","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":20,"reviews":1442,"grade":""},{"id":"xo_616","biz":"xo","industry":"게장/젓갈","name":"아이마코","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/imaco","smartstoreUrl":"https://smartstore.naver.com/imaco","emails":["ibiz7375@hanmail.net"],"phone":"02-2235-8754","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사 아이마코 · 대표 유재엽","followers":0,"wish":18,"reviews":214,"grade":""},{"id":"xo_617","biz":"xo","industry":"과일/농산","name":"초록 섬","channel":"스마트스토어(공정위확보)","url":"https://g-market.co.kr/","smartstoreUrl":"https://smartstore.naver.com/sanjiman","emails":["vadajuin@daum.net"],"phone":"01032184067","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"농업회사법인 주식회사 초록섬상사 · 대표 양순효","followers":0,"wish":18,"reviews":2007,"grade":""},{"id":"xo_618","biz":"xo","industry":"밀키트/간편식","name":"쿠킹박스 심쿡","channel":"스마트스토어+자사몰","url":"https://www.sim-cook.com/","smartstoreUrl":"https://smartstore.naver.com/sim-cook","emails":["simcook01@naver.com"],"phone":"070-8845-3461","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":18,"reviews":254,"grade":""},{"id":"xo_619","biz":"xo","industry":"한우/정육","name":"백운몽","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/k-pay","smartstoreUrl":"https://smartstore.naver.com/k-pay","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":17,"reviews":677,"grade":""},{"id":"xo_620","biz":"xo","industry":"과일/농산","name":"지은농가","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/meister_peach","smartstoreUrl":"https://smartstore.naver.com/meister_peach","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":17,"reviews":6,"grade":""},{"id":"xo_621","biz":"xo","industry":"한우/정육","name":"반하네.","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/banhane100","smartstoreUrl":"https://smartstore.naver.com/banhane100","emails":["banhane100@naver.com"],"phone":"010-3964-5815","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 반하네 · 대표 김기백","followers":0,"wish":16,"reviews":387,"grade":""},{"id":"xo_622","biz":"xo","industry":"펫푸드/화식","name":"쥬쥬도르","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/joujoudor","smartstoreUrl":"https://smartstore.naver.com/joujoudor","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":14,"reviews":86,"grade":""},{"id":"xo_623","biz":"xo","industry":"펫푸드/화식","name":"망고당","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mangodang","smartstoreUrl":"https://smartstore.naver.com/mangodang","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":13,"reviews":13,"grade":""},{"id":"xo_624","biz":"xo","industry":"수산물","name":"순천 녹동수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nokdongseafood","smartstoreUrl":"https://smartstore.naver.com/nokdongseafood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":0,"wish":12,"reviews":410,"grade":""},{"id":"xo_625","biz":"xo","industry":"게장/젓갈","name":"젓갈이야기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/saltedstory1980","smartstoreUrl":"https://smartstore.naver.com/saltedstory1980","emails":[],"phone":"031-568-0504","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"젓갈이야기 · 대표 김혜민 외 1명","followers":0,"wish":12,"reviews":377,"grade":""},{"id":"xo_626","biz":"xo","industry":"밀키트/간편식","name":"마이셰프","channel":"스마트스토어(공정위확보)","url":"https://mychef.kr/","smartstoreUrl":"https://smartstore.naver.com/recipebox_mychef","emails":["vivi0410@mychef.kr"],"phone":"02-743-5255","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 마이셰프 · 대표 변지환","followers":0,"wish":11,"reviews":9,"grade":""},{"id":"xo_627","biz":"xo","industry":"펫푸드/화식","name":"TNA 미트랩","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/meatlab_official","smartstoreUrl":"https://smartstore.naver.com/meatlab_official","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":11,"reviews":79,"grade":""},{"id":"xo_628","biz":"xo","industry":"게장/젓갈","name":"속초 생선아줌마","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sokchofish","smartstoreUrl":"https://smartstore.naver.com/sokchofish","emails":[],"phone":"032-566-9111","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"속초 생선아줌마 · 대표 진유빈","followers":0,"wish":11,"reviews":186,"grade":""},{"id":"xo_629","biz":"xo","industry":"게장/젓갈","name":"시드시스터즈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/motherfarmers","smartstoreUrl":"https://smartstore.naver.com/motherfarmers","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":11,"reviews":1725,"grade":""},{"id":"xo_630","biz":"xo","industry":"떡/디저트","name":"영광금호떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/khmosi","smartstoreUrl":"https://smartstore.naver.com/khmosi","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 떡/디저트 인기셀러","followers":0,"wish":11,"reviews":565,"grade":""},{"id":"xo_631","biz":"xo","industry":"게장/젓갈","name":"속초식품","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/sokchofood","smartstoreUrl":"https://smartstore.naver.com/sokchofood","emails":["sokchofood@naver.com"],"phone":"010-3715-0749","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사속초식품 · 대표 정세원","followers":0,"wish":9,"reviews":406,"grade":""},{"id":"xo_632","biz":"xo","industry":"펫푸드/화식","name":"도꾸네","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/doggune","smartstoreUrl":"https://smartstore.naver.com/doggune","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":9,"reviews":194,"grade":""},{"id":"xo_633","biz":"xo","industry":"게장/젓갈","name":"동네집간장게장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jsm4290","smartstoreUrl":"https://smartstore.naver.com/jsm4290","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":9,"reviews":500,"grade":""},{"id":"xo_634","biz":"xo","industry":"펫푸드/화식","name":"간식곳간","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/puppykansik","smartstoreUrl":"https://smartstore.naver.com/puppykansik","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":8,"reviews":292,"grade":""},{"id":"xo_635","biz":"xo","industry":"펫푸드/화식","name":"나니스펫푸드 애견수제간식","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nanispetfood","smartstoreUrl":"https://smartstore.naver.com/nanispetfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":8,"reviews":166,"grade":""},{"id":"xo_636","biz":"xo","industry":"펫푸드/화식","name":"대한견식","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/daehanpetfood","smartstoreUrl":"https://smartstore.naver.com/daehanpetfood","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":8,"reviews":132,"grade":""},{"id":"xo_637","biz":"xo","industry":"게장/젓갈","name":"속초통큰젓갈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/tongkeun_sokcho","smartstoreUrl":"https://smartstore.naver.com/tongkeun_sokcho","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":8,"reviews":189,"grade":""},{"id":"xo_638","biz":"xo","industry":"수산물","name":"장스토어","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jangsoft","smartstoreUrl":"https://smartstore.naver.com/jangsoft","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 수산물 인기셀러","followers":0,"wish":8,"reviews":314,"grade":""},{"id":"xo_639","biz":"xo","industry":"과일/농산","name":"동호농산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/donghofarm","smartstoreUrl":"https://smartstore.naver.com/donghofarm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":7,"reviews":950,"grade":""},{"id":"xo_640","biz":"xo","industry":"떡/디저트","name":"희망이 샘솟는 떡집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/aa3516330","smartstoreUrl":"https://smartstore.naver.com/aa3516330","emails":[],"phone":"061-351-6330","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"희망이 샘솟는 떡집 · 대표 김현주","followers":0,"wish":7,"reviews":182,"grade":""},{"id":"xo_641","biz":"xo","industry":"반찬/국탕","name":"투데이팜","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/todayfarm","smartstoreUrl":"https://smartstore.naver.com/todayfarm","emails":["todayfarm@naver.com"],"phone":"070-4870-2235","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사투데이팜 · 대표 김준규","followers":0,"wish":6,"reviews":1367,"grade":""},{"id":"xo_642","biz":"xo","industry":"반찬/국탕","name":"농업회사법인리베로인터내셔날","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/libero7590","smartstoreUrl":"https://smartstore.naver.com/libero7590","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":6,"reviews":137,"grade":""},{"id":"xo_643","biz":"xo","industry":"펫푸드/화식","name":"도담펫케이크","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dodam-petcake","smartstoreUrl":"https://smartstore.naver.com/dodam-petcake","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":6,"reviews":5,"grade":""},{"id":"xo_644","biz":"xo","industry":"펫푸드/화식","name":"반려여왕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/queen_of_pets","smartstoreUrl":"https://smartstore.naver.com/queen_of_pets","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":6,"reviews":793,"grade":""},{"id":"xo_645","biz":"xo","industry":"반찬/국탕","name":"명품횡성한우로","channel":"스마트스토어(공정위확보)","url":"https://luxhanu.com/","smartstoreUrl":"https://smartstore.naver.com/hanwooro","emails":["luxhanu@hanmail.net"],"phone":"033-345-7566","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"(주)명품횡성청정한우 · 대표 최규환","followers":0,"wish":5,"reviews":282,"grade":""},{"id":"xo_646","biz":"xo","industry":"펫푸드/화식","name":"멈머다냥","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/mmdn","smartstoreUrl":"https://smartstore.naver.com/mmdn","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":5,"reviews":44,"grade":""},{"id":"xo_647","biz":"xo","industry":"게장/젓갈","name":"속초부부젓갈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/10045005","smartstoreUrl":"https://smartstore.naver.com/10045005","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":5,"reviews":188,"grade":""},{"id":"xo_648","biz":"xo","industry":"게장/젓갈","name":"싱싱쿡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/singsingcook","smartstoreUrl":"https://smartstore.naver.com/singsingcook","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":5,"reviews":741,"grade":""},{"id":"xo_649","biz":"xo","industry":"게장/젓갈","name":"초록햇살 스토어","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/sura2012","smartstoreUrl":"https://smartstore.naver.com/sura2012","emails":["chorog747@naver.com"],"phone":"031-949-0925","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"주식회사 초록햇살 · 대표 황정화","followers":0,"wish":4,"reviews":0,"grade":""},{"id":"xo_650","biz":"xo","industry":"과일/농산","name":"단양햇살복숭아","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/danyangpeachland","smartstoreUrl":"https://smartstore.naver.com/danyangpeachland","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":4,"reviews":0,"grade":""},{"id":"xo_651","biz":"xo","industry":"펫푸드/화식","name":"펫바프","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/petbarf","smartstoreUrl":"https://smartstore.naver.com/petbarf","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":4,"reviews":52,"grade":""},{"id":"xo_652","biz":"xo","industry":"펫푸드/화식","name":"수제명가","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/010pet","smartstoreUrl":"https://smartstore.naver.com/010pet","emails":["jun6936@nate.com"],"phone":"010-8940-1006","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"펫츠헬스(수제명가)(주) · 대표 우상준","followers":0,"wish":3,"reviews":95,"grade":""},{"id":"xo_653","biz":"xo","industry":"유제품/건강","name":"오내추럴","channel":"스마트스토어+자사몰","url":"https://aunatural.co.kr/","smartstoreUrl":"https://smartstore.naver.com/aunatural","emails":["globis2@daum.net"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":3,"reviews":319,"grade":""},{"id":"xo_654","biz":"xo","industry":"펫푸드/화식","name":"2tails 투테일스","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/2tails","smartstoreUrl":"https://smartstore.naver.com/2tails","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":3,"reviews":7,"grade":""},{"id":"xo_655","biz":"xo","industry":"한우/정육","name":"고기팜365","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gogifarm365","smartstoreUrl":"https://smartstore.naver.com/gogifarm365","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":3,"reviews":271,"grade":""},{"id":"xo_656","biz":"xo","industry":"펫푸드/화식","name":"멍냥구멍가게","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/neulchanpet","smartstoreUrl":"https://smartstore.naver.com/neulchanpet","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":3,"reviews":483,"grade":""},{"id":"xo_657","biz":"xo","industry":"과일/농산","name":"비선상회","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/biseonmarket","smartstoreUrl":"https://smartstore.naver.com/biseonmarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":3,"reviews":1,"grade":""},{"id":"xo_658","biz":"xo","industry":"펫푸드/화식","name":"플러페어리fluffairy","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/fluffairy","smartstoreUrl":"https://smartstore.naver.com/fluffairy","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":3,"reviews":0,"grade":""},{"id":"xo_659","biz":"xo","industry":"과일/농산","name":"과톡","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gwatalk","smartstoreUrl":"https://smartstore.naver.com/gwatalk","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":2,"reviews":0,"grade":""},{"id":"xo_660","biz":"xo","industry":"밀키트/간편식","name":"마켓포레스트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/market_forest","smartstoreUrl":"https://smartstore.naver.com/market_forest","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":2,"reviews":15,"grade":""},{"id":"xo_661","biz":"xo","industry":"과일/농산","name":"봉파파프루트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/i_um","smartstoreUrl":"https://smartstore.naver.com/i_um","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":2,"reviews":19,"grade":""},{"id":"xo_662","biz":"xo","industry":"밀키트/간편식","name":"영희네식탁","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/youngheetable","smartstoreUrl":"https://smartstore.naver.com/youngheetable","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":2,"reviews":3,"grade":""},{"id":"xo_663","biz":"xo","industry":"펫푸드/화식","name":"퍼피니스 반려견 수제간식","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/puppiness","smartstoreUrl":"https://smartstore.naver.com/puppiness","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":2,"reviews":0,"grade":""},{"id":"xo_664","biz":"xo","industry":"게장/젓갈","name":"YS푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/foodys","smartstoreUrl":"https://smartstore.naver.com/foodys","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":1,"reviews":0,"grade":""},{"id":"xo_665","biz":"xo","industry":"과일/농산","name":"디에이유통","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dautong","smartstoreUrl":"https://smartstore.naver.com/dautong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":1,"reviews":1,"grade":""},{"id":"xo_666","biz":"xo","industry":"과일/농산","name":"아미고 마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/amigo-store","smartstoreUrl":"https://smartstore.naver.com/amigo-store","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":1,"reviews":0,"grade":""},{"id":"xo_667","biz":"xo","industry":"과일/농산","name":"오늘도 맛있게 간편한 식탁","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/best_table","smartstoreUrl":"https://smartstore.naver.com/best_table","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":1,"reviews":0,"grade":""},{"id":"xo_668","biz":"xo","industry":"펫푸드/화식","name":"와다다펫푸드","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sanduu","smartstoreUrl":"https://smartstore.naver.com/sanduu","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":1,"reviews":248,"grade":""},{"id":"xo_669","biz":"xo","industry":"반찬/국탕","name":"원천 설렁탕","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/woncheon1000","smartstoreUrl":"https://smartstore.naver.com/woncheon1000","emails":[],"phone":"031-234-8188","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"원천설렁탕 · 대표 박종호","followers":0,"wish":1,"reviews":39,"grade":""},{"id":"xo_670","biz":"xo","industry":"펫푸드/화식","name":"제주댕댕스푼","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jejupetspoon","smartstoreUrl":"https://smartstore.naver.com/jejupetspoon","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":1,"reviews":113,"grade":""},{"id":"xo_671","biz":"xo","industry":"펫푸드/화식","name":"코코도도","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cocododo","smartstoreUrl":"https://smartstore.naver.com/cocododo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":1,"reviews":0,"grade":""},{"id":"xo_672","biz":"xo","industry":"반찬/국탕","name":"파라잭","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/paracosmetic","smartstoreUrl":"https://smartstore.naver.com/paracosmetic","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":1,"reviews":9,"grade":""},{"id":"xo_673","biz":"xo","industry":"과일/농산","name":"푸른마을농수산","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sk760909","smartstoreUrl":"https://smartstore.naver.com/sk760909","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":1,"reviews":0,"grade":""},{"id":"xo_674","biz":"xo","industry":"펫푸드/화식","name":"하이멍 Himung","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hi_mung_","smartstoreUrl":"https://smartstore.naver.com/hi_mung_","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":1,"reviews":2,"grade":""},{"id":"xo_675","biz":"xo","industry":"밀키트/간편식","name":"1567태백산물닭갈비","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["dhdygks5@gmail.com"],"phone":"01071792340","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사1567태백산물닭갈비 · 물닭갈비 밀키트 냉장·냉동","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_676","biz":"xo","industry":"과일/농산","name":"PICKBRIX","channel":"B2C 자사몰 소매","url":"https://www.farmgridmall.com/","smartstoreUrl":"","emails":["support@farmgrid.kr"],"phone":"010-9695-5097","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩","note":"전국 제철과일·농산물 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_677","biz":"xo","industry":"게장/젓갈","name":"강경애젓갈","channel":"B2C 자사몰 소매","url":"https://msseafood.co.kr/","smartstoreUrl":"","emails":["kangsl6033@naver.com"],"phone":"010-4219-6033","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"강경 젓갈·게장 선물세트","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_678","biz":"xo","industry":"떡/디저트","name":"강릉 사임당 인절미","channel":"B2C 자사몰 소매","url":"http://www.saimdanginjeolmi.co.kr/","smartstoreUrl":"","emails":["superisiruman@naver.com","supersiruman@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/스티로폼","note":"커피인절미 냉동택배 떡 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_679","biz":"xo","industry":"과일/농산","name":"강할모니","channel":"스마트스토어+자사몰","url":"https://ganghalmoni.com/","smartstoreUrl":"https://smartstore.naver.com/hamgayeo","emails":["hamgayeo@ganghalmoni.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"전통 바른먹거리 B2C 식품몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_680","biz":"xo","industry":"김치","name":"건강한밥상","channel":"B2C 자사몰 소매","url":"http://www.xn--939a1gm44b4oes74a.com/","smartstoreUrl":"","emails":["okmoon21@daum.net"],"phone":"062-972-1500","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"전라도 김치·반찬 택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_681","biz":"xo","industry":"수산물","name":"게구쟁이","channel":"B2C 자사몰 소매","url":"https://crabjang.com/","smartstoreUrl":"","emails":["rkdrudwns1324@naver.com"],"phone":"010-6816-9932","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"홍게·대게 등 갑각류 전문","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_682","biz":"xo","industry":"과일/농산","name":"고강농원","channel":"B2C 자사몰 소매","url":"https://gogangrove.com/","smartstoreUrl":"","emails":["jejumi@naver.com"],"phone":"010-3054-3925","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩, 보냉박스","note":"서귀포 노지감귤 산지직송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_683","biz":"xo","industry":"펫푸드/화식","name":"고메이퍼피","channel":"B2C 자사몰 소매","url":"https://thegourmetpuppy.co.kr/","smartstoreUrl":"","emails":["tinygourmet@naver.com"],"phone":"031-970-2845","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩, 보냉박스","note":"수제 펫화식 냉동 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_684","biz":"xo","industry":"한우/정육","name":"고성공룡나라한우","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["lhd0596@naver.com"],"phone":"01038865188","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 주식회사 고성공룡나라 한우 · 한우 신선육 냉장 택배 적합","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_685","biz":"xo","industry":"과일/농산","name":"귤레귤레","channel":"B2C 자사몰 소매","url":"https://www.xn--ii0ba109eba.com/","smartstoreUrl":"","emails":["jeju-gule@naver.com"],"phone":"010-6456-4110","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩, 보냉박스","note":"제주 감귤·레몬 산지직송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_686","biz":"xo","industry":"유제품/건강","name":"그릭데이","channel":"B2C 자사몰 소매","url":"https://greekday.co.kr/","smartstoreUrl":"","emails":["contact@sweetbio.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/스티로폼","note":"그릭요거트 냉장 B2C 대표몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_687","biz":"xo","industry":"김치","name":"김치원","channel":"B2C 자사몰 소매","url":"https://kimchiwon.co.kr/","smartstoreUrl":"","emails":["kimchiwon@tojongwon.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩","note":"김치·반찬·장아찌 전문","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_688","biz":"xo","industry":"떡/디저트","name":"낙원떡백화점","channel":"B2C 자사몰 소매","url":"https://www.nakwondduk.co.kr/","smartstoreUrl":"","emails":["mnakwondduk@naver.com"],"phone":"02-2695-9532","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"전통 떡 소매·선물 택배몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_689","biz":"xo","industry":"한우/정육","name":"내 손안에 정육점","channel":"B2C 자사몰 소매","url":"https://myhandmeat.com/","smartstoreUrl":"","emails":["yp5989@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"초신선 육회·곱창 직송 정육몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_690","biz":"xo","industry":"김치","name":"농수산구조대","channel":"B2C 자사몰 소매","url":"https://nongsusan.co.kr/","smartstoreUrl":"","emails":["hanipgadeuk@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"전국 김치 신선택배 보냉 적합","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_691","biz":"xo","industry":"떡/디저트","name":"뉴욕라츠오베이글스","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["sbs1004pd@gmail.com"],"phone":"010-3113-3738","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 뉴욕라츠오베이글스 · 베이글 스마트스토어 냉동배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_692","biz":"xo","industry":"한우/정육","name":"늘한우(대양푸드)","channel":"B2C 자사몰 소매","url":"https://www.xn--vk1b88au42a96n.kr/","smartstoreUrl":"","emails":["daeyang_food00@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"HACCP 인증 한우·한돈 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_693","biz":"xo","industry":"떡/디저트","name":"다복솔떡","channel":"B2C 자사몰 소매","url":"https://www.daboksol.co.kr/","smartstoreUrl":"","emails":["unju4700@hanmail.net"],"phone":"063-545-8844","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스, 아이스팩","note":"떡류 전문 B2C 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_694","biz":"xo","industry":"수산물","name":"다온씨푸드","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["wanpauls@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩","note":"유한회사 다온씨푸드 · 스마트스토어 수산물 신선배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_695","biz":"xo","industry":"한우/정육","name":"다우한우","channel":"B2C 자사몰 소매","url":"https://www.dawoohanu.co.kr/","smartstoreUrl":"","emails":["nsdw6884@nate.com"],"phone":"041-736-1484","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"한우·곰탕 6차산업 직영 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_696","biz":"xo","industry":"유제품/건강","name":"달심","channel":"B2C 자사몰 소매","url":"https://dalsim.kr/","smartstoreUrl":"","emails":["cs@dalsim.kr","dalsim@ds-nature.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/손잡이형파우치","note":"클렌즈주스 냉장·냉동 직배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_697","biz":"xo","industry":"수산물","name":"담미소","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["dammiso@naver.com"],"phone":"010-8004-9804","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"어업회사법인담미소 유한회사 · 토스쇼핑 수산물 냉장배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_698","biz":"xo","industry":"밀키트/간편식","name":"담짜몰","channel":"B2C 자사몰 소매","url":"https://www.damzzamall.co.kr/","smartstoreUrl":"","emails":["damzzamall@naver.com"],"phone":"1577-9169","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩, 보냉박스, 손잡이형파우치","note":"간편식·밀키트 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_699","biz":"xo","industry":"수산물","name":"대산굴비","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/daesan1991","smartstoreUrl":"https://smartstore.naver.com/daesan1991","emails":["daesan9929@naver.com"],"phone":"010-8934-9929","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"유한회사 대산굴비 · 스마트스토어 굴비 냉장·냉동","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_700","biz":"xo","industry":"수산물","name":"더원코리아해마영어조합법인","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["wook951225@gmail.com"],"phone":"01066380998","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"더원코리아해마영어조합법인 · 해마 수산물·건강 스마트스토어","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_701","biz":"xo","industry":"한우/정육","name":"더푸드마켓","channel":"B2C 자사몰 소매","url":"https://thefoodmarket.co.kr/","smartstoreUrl":"","emails":["thefoodmarket@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"수입육 자사몰·선물세트","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_702","biz":"xo","industry":"펫푸드/화식","name":"도그쿡","channel":"B2C 자사몰 소매","url":"https://dogcook.co.kr/","smartstoreUrl":"","emails":["dogcook777@naver.com","morenvy@hanmail.net"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"반려견 화식·퓨레 B2C 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_703","biz":"xo","industry":"떡/디저트","name":"도로시떡집","channel":"스마트스토어+자사몰","url":"https://dorothyshop.kr/","smartstoreUrl":"https://smartstore.naver.com/dorothyt","emails":["hodo22322@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"크림떡·찹쌀떡 냉동 배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_704","biz":"xo","industry":"김치","name":"돌산댁 제철식탁","channel":"B2C 자사몰 소매","url":"https://dolsan-market.imweb.me/","smartstoreUrl":"","emails":["bptdolsan1800@naver.com"],"phone":"010-5601-2129","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"여수 돌산 김치·제철식품 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_705","biz":"xo","industry":"유제품/건강","name":"동화가든 두부연구소","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["2ucheul@naver.com"],"phone":"010-9850-7112","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 동화가든 두부연구소 주식회사 · 순두부 냉장·밀키트 택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_706","biz":"xo","industry":"게장/젓갈","name":"두꺼비게장","channel":"B2C 자사몰 소매","url":"https://www.dukkeobi.kr/","smartstoreUrl":"","emails":["toto100@hanmail.net"],"phone":"061-643-1880","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"여수 원조 게장·갓김치 택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_707","biz":"xo","industry":"과일/농산","name":"마담주","channel":"B2C 자사몰 소매","url":"https://madamjoo.store/","smartstoreUrl":"","emails":["ejgadamda@naver.com","ycsfamily@madamjoo.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"아이스팩, 보냉박스, 손잡이형파우치","note":"프리미엄 과일 선물세트 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_708","biz":"xo","industry":"펫푸드/화식","name":"마이펫미트","channel":"B2C 자사몰 소매","url":"https://mypetmeat.com/","smartstoreUrl":"","emails":["mypetmeat@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"반려동물 전문 생식 정육점","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_709","biz":"xo","industry":"수산물","name":"마켓수","channel":"스마트스토어+자사몰","url":"https://www.marketsoo.kr/","smartstoreUrl":"https://smartstore.naver.com/matdamstory","emails":["1987fnb@naver.com"],"phone":"010-8179-0111","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"산지직송 수산·제철먹거리","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_710","biz":"xo","industry":"김치","name":"명가삼대농수산","channel":"B2C 자사몰 소매","url":"https://www.nongsal.com/","smartstoreUrl":"","emails":["leejun7728@naver.com"],"phone":"062-972-8257","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"산지직송 김치·농수산물","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_711","biz":"xo","industry":"펫푸드/화식","name":"모글래","channel":"B2C 자사몰 소매","url":"https://mogule.co.kr/","smartstoreUrl":"","emails":["mogule.co@gmail.com"],"phone":"070-8065-4795","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/스티로폼","note":"반려견 생식·화식 냉동 전문","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_712","biz":"xo","industry":"밀키트/간편식","name":"모밥 공식몰","channel":"B2C 자사몰 소매","url":"http://mobab.co.kr/","smartstoreUrl":"","emails":["chansol.lee@mobab.co.kr","cs@mobab.co.kr","help@goodymall.co.kr"],"phone":"070-7954-7839","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"밀키트·신선식품 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_713","biz":"xo","industry":"게장/젓갈","name":"민하네식탁","channel":"스마트스토어+자사몰","url":"https://stefood.cafe24.com/","smartstoreUrl":"https://smartstore.naver.com/minhastable","emails":["stefood@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":0,"reviews":349,"grade":""},{"id":"xo_714","biz":"xo","industry":"유제품/건강","name":"밀키요","channel":"B2C 자사몰 소매","url":"https://milkyyo.com/","smartstoreUrl":"","emails":["master@fidgroup.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/스티로폼","note":"그릭요거트·푸드 냉장 택배몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_715","biz":"xo","industry":"수산물","name":"바다향기수산","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["baram1244@hanmail.net"],"phone":"010-2769-2922","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"어업회사법인 바다향기수산 주식회사 · 어업법인 수산물 신선 택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_716","biz":"xo","industry":"펫푸드/화식","name":"바르다펫","channel":"B2C 자사몰 소매","url":"http://www.bardapet.com/","smartstoreUrl":"","emails":["bardapet@gmail.com"],"phone":"070-8151-0511","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"반려동물 수제간식 보냉택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_717","biz":"xo","industry":"다이어트/닭","name":"바르닭","channel":"B2C 자사몰 소매","url":"http://www.barudak.co.kr/","smartstoreUrl":"","emails":["marketing@techfood.kr","sales@barudak.co.kr","sales@techfood.kr"],"phone":"1566-3197","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"닭가슴살·도시락 냉동 B2C","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_718","biz":"xo","industry":"반찬/국탕","name":"바른한그릇 이가네식품","channel":"B2C 자사몰 소매","url":"https://leeganefood.co.kr/","smartstoreUrl":"","emails":["leegane66@daum.net"],"phone":"1551-2933","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"명인 국탕·찜·육수 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_719","biz":"xo","industry":"펫푸드/화식","name":"바프독","channel":"B2C 자사몰 소매","url":"https://barfdog.co.kr/","smartstoreUrl":"","emails":["info@freshour.co.kr","kyeonghoim@freshour.co.kr","privacy@posthog.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/스티로폼","note":"강아지 맞춤 생식 정기배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_720","biz":"xo","industry":"수산물","name":"배들어오는날","channel":"B2C 자사몰 소매","url":"https://badaday.co.kr/","smartstoreUrl":"","emails":["master9903@naver.com"],"phone":"010-5958-9709","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"B2C 수산물 소매 쇼핑몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_721","biz":"xo","industry":"유제품/건강","name":"보넬드","channel":"B2C 자사몰 소매","url":"https://bonheurde.com/","smartstoreUrl":"","emails":["hp1970@naver.com"],"phone":"070-8645-0315","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"NFC 착즙주스 B2C 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_722","biz":"xo","industry":"수산물","name":"비타민 고향촌 과메기","channel":"B2C 자사몰 소매","url":"https://vitamin25.co.kr/","smartstoreUrl":"","emails":["kkh4900@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩","note":"구룡포 과메기 산지직송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_723","biz":"xo","industry":"수산물","name":"살몬퀸","channel":"B2C 자사몰 소매","url":"https://m.salmonqueen.co.kr/","smartstoreUrl":"","emails":["20zenith@naver.com"],"phone":"010-2226-3155","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"생연어·수산물 냉장택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_724","biz":"xo","industry":"떡/디저트","name":"삼봉","channel":"B2C 자사몰 소매","url":"https://www.3bong.kr/","smartstoreUrl":"","emails":["sambong7405@gmail.com"],"phone":"1577-0968","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"떡·디저트 자사몰(품목 확인요)","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_725","biz":"xo","industry":"과일/농산","name":"새농몰","channel":"B2C 자사몰 소매","url":"https://saenong.com/","smartstoreUrl":"","emails":["sales.online@saenong.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"산지직송 신선·밀키트 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_726","biz":"xo","industry":"김치","name":"새벽팜","channel":"B2C 자사몰 소매","url":"https://www.saebyeokfarm.com/","smartstoreUrl":"","emails":["e-morning@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩","note":"남도 국산 김치 직배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_727","biz":"xo","industry":"과일/농산","name":"새암영농조합법인","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["na2max@naver.com"],"phone":"010-8663-2013","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩","note":"새암영농조합법인 · 농산물 온라인 판매 영농법인","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_728","biz":"xo","industry":"다이어트/닭","name":"샐러드얌","channel":"B2C 자사몰 소매","url":"https://saladyum.com/","smartstoreUrl":"","emails":["yghworks@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"제주 신선 샐러드 배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_729","biz":"xo","industry":"떡/디저트","name":"설봄","channel":"스마트스토어+자사몰","url":"https://seolbom.co.kr/","smartstoreUrl":"https://smartstore.naver.com/seolbom","emails":["bk@seolbom.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스/아이스팩/손잡이형파우치","note":"프리미엄 떡 선물세트 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_730","biz":"xo","industry":"과일/농산","name":"성주참외몰","channel":"B2C 자사몰 소매","url":"https://sungjumelon.kr/","smartstoreUrl":"","emails":["grace080901@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 보냉박스","note":"성주참외 산지직송 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_731","biz":"xo","industry":"과일/농산","name":"셋째딸농부네","channel":"B2C 자사몰 소매","url":"https://3rdfarm.com/","smartstoreUrl":"","emails":["farm2343@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"유기농 블루베리·과즙 농가","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_732","biz":"xo","industry":"한우/정육","name":"수성산해","channel":"스마트스토어+자사몰","url":"https://susungsanhae.kr/","smartstoreUrl":"https://smartstore.naver.com/hyaa120","emails":["vvkevin49@gmail.com","webgood77@naver.com"],"phone":"010-7609-0330","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩, 손잡이형파우치","note":"정육·막창·장어 택배 직판","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_733","biz":"xo","industry":"떡/디저트","name":"시루엔젤 떡집","channel":"B2C 자사몰 소매","url":"https://www.siruangel.co.kr/","smartstoreUrl":"","emails":["goodgomi@naver.com","ui.fandango@gmail.com"],"phone":"052-256-3953","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩/보냉박스","note":"B2C 떡 전문 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_734","biz":"xo","industry":"펫푸드/화식","name":"아르밀","channel":"스마트스토어+자사몰","url":"https://www.armeal.kr/","smartstoreUrl":"https://smartstore.naver.com/armeal","emails":["armeal@thepetplace.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"반려동물 자연식·생식 냉동몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_735","biz":"xo","industry":"수산물","name":"안동맛자반","channel":"B2C 자사몰 소매","url":"https://www.jaban.kr/","smartstoreUrl":"","emails":["business@jaban.kr","cs@jaban.kr"],"phone":"054-823-0026","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩","note":"안동 간고등어·자반 전문","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_736","biz":"xo","industry":"게장/젓갈","name":"안스게장","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["ahn-sgegang@naver.com"],"phone":"010-6371-0416","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 안스게장 · 스마트스토어 게장 신선배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_737","biz":"xo","industry":"떡/디저트","name":"안중풍년떡집","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["violet-ensemble@hanmail.net"],"phone":"031-681-6939","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"주식회사 안중풍년떡집 · 스마트스토어 떡 냉동·냉장배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_738","biz":"xo","industry":"반찬/국탕","name":"애플스푼","channel":"B2C 자사몰 소매","url":"http://applespoon.co.kr/","smartstoreUrl":"","emails":["admin@eunsoofnb.com","oneul_dgn@naver.com"],"phone":"1661-2834","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"HACCP 냉동 이유식큐브","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_739","biz":"xo","industry":"다이어트/닭","name":"얌샐러드","channel":"B2C 자사몰 소매","url":"https://yumsalad.co.kr/","smartstoreUrl":"","emails":["yumsalad@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"샐러드 정기배송 소매 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_740","biz":"xo","industry":"수산물","name":"어부수산","channel":"B2C 자사몰 소매","url":"https://www.xn--or3bi2d34at7g.kr/","smartstoreUrl":"","emails":["krsma1107a@naver.com","kumchon3050@hanmail.net"],"phone":"061-641-3050","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"중소 수산물 직판 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_741","biz":"xo","industry":"과일/농산","name":"언니네텃밭","channel":"B2C 자사몰 소매","url":"https://www.sistersgarden.org/","smartstoreUrl":"","emails":["sistersgarden@hanmail.net"],"phone":"02-582-1416","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩, 보냉박스","note":"여성농민 제철 꾸러미 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_742","biz":"xo","industry":"김치","name":"영심푸드 갓돌이갓김치","channel":"B2C 자사몰 소매","url":"https://www.xn--hy1br0yvlciyv.com/","smartstoreUrl":"","emails":["maskbuy@naver.com","youngsimfood@naver.com"],"phone":"061-662-4571","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"여수 갓김치·간장게장","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_743","biz":"xo","industry":"떡/디저트","name":"영의정 떡일번지","channel":"B2C 자사몰 소매","url":"https://www.t1st.kr/","smartstoreUrl":"","emails":["master@t1st.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"HACCP 인절미·답례떡 냉동몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_744","biz":"xo","industry":"게장/젓갈","name":"오늘도바다해","channel":"스마트스토어+자사몰","url":"https://oh-badahae.com/","smartstoreUrl":"https://smartstore.naver.com/ohbadahae","emails":["myosiris00@naver.com"],"phone":"055-646-0666","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":0,"reviews":278,"grade":""},{"id":"xo_745","biz":"xo","industry":"과일/농산","name":"오라관광농원","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["kks5817@hanmail.net"],"phone":"010-6700-6868","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 주식회사 오라관광농원 · 쿠팡 입점 감귤·과일 농원","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_746","biz":"xo","industry":"다이어트/닭","name":"오케이프레시","channel":"B2C 자사몰 소매","url":"https://okfresh.co.kr/","smartstoreUrl":"","emails":["hsdak@naver.com","hsfoodsys01@daum.net"],"phone":"1644-0267","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"국내산 닭가슴살 냉동택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_747","biz":"xo","industry":"과일/농산","name":"왕궁굿파머스","channel":"공정위법인(온라인식품)","url":"https://xn--9y2b34b60gescg65an9f.com/","smartstoreUrl":"","emails":["sdfarm6807@gmail.com"],"phone":"010-8704-6807","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인유한회사 왕궁굿파머스 · 자사몰 농산물 신선 택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_748","biz":"xo","industry":"수산물","name":"용이씨푸드","channel":"공정위법인(온라인식품)","url":"https://flexg.shop/","smartstoreUrl":"","emails":["ooster3342@nate.com"],"phone":"010-7574-3127","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"주식회사 용이씨푸드 · 자사몰 수산물(굴류) 냉장배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_749","biz":"xo","industry":"과일/농산","name":"월간푸드","channel":"B2C 자사몰 소매","url":"https://m.monfood.co.kr/","smartstoreUrl":"","emails":["cs@dreameut.co.kr"],"phone":"1877-8404","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩, 보냉박스","note":"농축수산·반찬 신선 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_750","biz":"xo","industry":"게장/젓갈","name":"이유에프앤씨","channel":"B2C 자사몰 소매","url":"https://www.leeyoo-food.com/","smartstoreUrl":"","emails":["leeyoo_office@naver.com"],"phone":"1660-1962","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"수산물·한식장 전문 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_751","biz":"xo","industry":"수산물","name":"일품전복","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["shb1793@naver.com"],"phone":"01076970529","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"영어조합법인 일품전복 · 전복 어업조합 신선 택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_752","biz":"xo","industry":"김치","name":"전주찬방 김치","channel":"B2C 자사몰 소매","url":"https://www.jeonjuchanbang.com/","smartstoreUrl":"","emails":["hoyn1313@naver.com"],"phone":"063-433-9155","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"유기농 전라도 김치 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_753","biz":"xo","industry":"펫푸드/화식","name":"정글키친","channel":"B2C 자사몰 소매","url":"https://m.junglekitchen.co.kr/","smartstoreUrl":"","emails":["alice@fantapet.com","cs@fantapet.com","n@bami.haru"],"phone":"02-1661-7011","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/스티로폼","note":"반려동물 생식 냉동배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_754","biz":"xo","industry":"떡/디저트","name":"제라헌","channel":"B2C 자사몰 소매","url":"https://jerahun.com/","smartstoreUrl":"","emails":["jerahunj@naver.com"],"phone":"064-764-7603","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼, 아이스팩, 보냉박스","note":"제주 전통 먹거리·떡 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_755","biz":"xo","industry":"과일/농산","name":"제주마누카","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/myguul","smartstoreUrl":"https://smartstore.naver.com/myguul","emails":["jejumanuka@naver.com"],"phone":"01067981505","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"농업회사법인 주식회사 제주마누카 · 제주 감귤(myguul) 신선배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_756","biz":"xo","industry":"과일/농산","name":"제주어멍똘농장","channel":"B2C 자사몰 소매","url":"https://www.jejumom-ddol.com/","smartstoreUrl":"","emails":["kku1010@naver.com"],"phone":"010-2069-7180","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩","note":"제주 감귤·레드향 직거래","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_757","biz":"xo","industry":"게장/젓갈","name":"제주오름젓갈","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["yssmj@naver.com"],"phone":"010-8824-7866","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 제주오름젓갈 · 스마트스토어 젓갈 냉장배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_758","biz":"xo","industry":"과일/농산","name":"제주한일농수산","channel":"B2C 자사몰 소매","url":"https://jejuhanil.com/","smartstoreUrl":"","emails":["gkwlgy111@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"제주 특산물·농수산 직송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_759","biz":"xo","industry":"반찬/국탕","name":"집밥온상","channel":"B2C 자사몰 소매","url":"https://www.onsang.net/","smartstoreUrl":"","emails":["yh861111@gmail.com"],"phone":"01029009996","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"수제 반찬 정기 택배몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_760","biz":"xo","industry":"떡/디저트","name":"집에서방앗간","channel":"B2C 자사몰 소매","url":"https://www.athomemill.com/","smartstoreUrl":"","emails":["tinysea0809@naver.com"],"phone":"031-873-1209","inquiryUrl":"","mode":"이메일+전화","box":"아이스팩/보냉박스","note":"건강·답례떡 전문 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_761","biz":"xo","industry":"게장/젓갈","name":"째보식당","channel":"B2C 자사몰 소매","url":"https://m.jjaebo.co.kr/","smartstoreUrl":"","emails":["er9891@naver.com"],"phone":"070-8860-5312","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"게장·장류 전문 B2C 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_762","biz":"xo","industry":"떡/디저트","name":"참순찰떡방","channel":"B2C 자사몰 소매","url":"https://www.chamsoon1984.com/","smartstoreUrl":"","emails":["dlthdud135@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"강릉 무첨가 찰떡 전문점","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_763","biz":"xo","industry":"수산물","name":"천지가전복","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["ming1833@naver.com"],"phone":"01047112098","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"어업회사법인천지가전복주식회사 · 활전복 신선 택배 스티로폼 필수","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_764","biz":"xo","industry":"유제품/건강","name":"청림원","channel":"B2C 자사몰 소매","url":"https://www.cheonglimwon.com/","smartstoreUrl":"","emails":["cheonglimwon@cheonglimwon.com","cheonglimwon@naver.com"],"phone":"070-8884-3004","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/스티로폼","note":"녹즙 재료·착즙주스 신선택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_765","biz":"xo","industry":"유제품/건강","name":"청숨","channel":"B2C 자사몰 소매","url":"https://cheongsum.com/","smartstoreUrl":"","emails":["admin@taegyeongfnb.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스, 손잡이형파우치","note":"건강식품 전문 중소 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_766","biz":"xo","industry":"과일/농산","name":"초록지음","channel":"B2C 자사몰 소매","url":"https://gzium.com/","smartstoreUrl":"","emails":["official@mail.gzium.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 보냉박스","note":"제주 과일·갈치·흑돼지 직송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_767","biz":"xo","industry":"과일/농산","name":"초이스 맘앤맘","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/2025roan","smartstoreUrl":"https://smartstore.naver.com/2025roan","emails":["jys@daddyforbebe.com"],"phone":"010-5379-7022","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/보냉박스/아이스팩","note":"주식회사 대디포베베 · 대표 전영석","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_768","biz":"xo","industry":"한우/정육","name":"초정한우","channel":"B2C 자사몰 소매","url":"https://www.chojeong.co.kr/","smartstoreUrl":"","emails":["cjhanwoo1@naver.com"],"phone":"043-233-3366","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"HACCP 한우 소매·선물세트 냉장택배","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_769","biz":"xo","industry":"한우/정육","name":"총각한우","channel":"B2C 자사몰 소매","url":"https://www.chonggakhanwoo.co.kr/","smartstoreUrl":"","emails":["support@chonggakhanwoo.co.kr"],"phone":"070-8028-3503","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"프리미엄 한우 B2C 택배몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_770","biz":"xo","industry":"김치","name":"태백골","channel":"B2C 자사몰 소매","url":"https://www.tbg11.co.kr/","smartstoreUrl":"","emails":["sheh3015@naver.com"],"phone":"010-6222-2301","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"김치 자사몰 소매 판매 추정","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_771","biz":"xo","industry":"떡/디저트","name":"태창방앗간","channel":"B2C 자사몰 소매","url":"https://t-chang.co.kr/","smartstoreUrl":"","emails":["t-chang@naver.com"],"phone":"043-645-2890","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"50년 전통 떡방앗간 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_772","biz":"xo","industry":"한우/정육","name":"텃밭정육","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["yjkim386@gmail.com"],"phone":"010-9458-2359","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"주식회사 텃밭정육 · 네이버 판매 정육 냉장배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_773","biz":"xo","industry":"수산물","name":"통수산","channel":"B2C 자사몰 소매","url":"https://www.tong-susan.com/","smartstoreUrl":"","emails":["tong_2018@naver.com"],"phone":"055-725-8660","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"통영 수산물 산지직송 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_774","biz":"xo","industry":"펫푸드/화식","name":"펫츠맘마","channel":"스마트스토어(공정위확보)","url":"https://petsmamma.com/","smartstoreUrl":"https://smartstore.naver.com/petsmam","emails":["petsmam@naver.com"],"phone":"010-3400-3210","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"펫츠맘마 주식회사 · 대표 이영옥","followers":0,"wish":0,"reviews":84,"grade":""},{"id":"xo_775","biz":"xo","industry":"김치","name":"평창꽃순이","channel":"B2C 자사몰 소매","url":"https://www.kimchi2.co.kr/","smartstoreUrl":"","emails":["all2635@naver.com","hk5911@hanmail.net","ih860511@hanmail.net"],"phone":"1533-2635","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"평창 지역 김치 전문 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_776","biz":"xo","industry":"펫푸드/화식","name":"푸드덕 펫푸드","channel":"B2C 자사몰 소매","url":"https://www.foodduck.co.kr/","smartstoreUrl":"","emails":["tailswaltz@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"반려동물 정육·신선 원육몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_777","biz":"xo","industry":"과일/농산","name":"푸드마인","channel":"B2C 자사몰 소매","url":"https://foodmine.co.kr/","smartstoreUrl":"","emails":["foodmine2015@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"제철과일·전복 등 농수산 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_778","biz":"xo","industry":"게장/젓갈","name":"푸드지","channel":"B2C 자사몰 소매","url":"https://foodg.co.kr/","smartstoreUrl":"","emails":["contact.foodg@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"산지직송 신선 먹거리 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_779","biz":"xo","industry":"과일/농산","name":"푸르름","channel":"B2C 자사몰 소매","url":"https://pureureum.com/","smartstoreUrl":"","emails":["pureureum@pureureum.com"],"phone":"070-4010-5352","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/스티로폼","note":"국산·수입 과일 프리미엄 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_780","biz":"xo","industry":"펫푸드/화식","name":"피엠큐","channel":"스마트스토어+자사몰","url":"https://pmq.co.kr/","smartstoreUrl":"https://smartstore.naver.com/pmq","emails":["pmqhost@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"아이스팩/보냉박스/손잡이형파우치","note":"강아지 수제간식 소매 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_781","biz":"xo","industry":"반찬/국탕","name":"하우스맘마","channel":"B2C 자사몰 소매","url":"https://www.housemamma.com/","smartstoreUrl":"","emails":["help@housemamma.com"],"phone":"070-8802-2626","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩/손잡이형파우치","note":"수제 이유식·아기반찬","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_782","biz":"xo","industry":"과일/농산","name":"한경농가주부모임 영농조합법인","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["chanyi2@hanmail.net"],"phone":"010-2382-7243","inquiryUrl":"","mode":"이메일+전화","box":"보냉박스/아이스팩","note":"한경농가주부모임 영농조합법인 · 농산물 스마트스토어 판매 법인","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_783","biz":"xo","industry":"떡/디저트","name":"한섬떡케익","channel":"B2C 자사몰 소매","url":"https://hansumcake.com/","smartstoreUrl":"","emails":["hanfea@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스, 아이스팩","note":"떡케익 B2C 소매 브랜드","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_784","biz":"xo","industry":"게장/젓갈","name":"한일푸드","channel":"B2C 자사몰 소매","url":"https://www.hanil-food.co.kr/","smartstoreUrl":"","emails":["2017hanil@naver.com"],"phone":"061-644-8100","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"여수 게장·젓갈·김치","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_785","biz":"xo","industry":"수산물","name":"해남별","channel":"스마트스토어(공정위확보)","url":"https://smartstore.naver.com/haenambyeol","smartstoreUrl":"https://smartstore.naver.com/haenambyeol","emails":["haenambyeol@naver.com"],"phone":"010-7599-7506","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"어업회사법인 해남별 주식회사 · 스마트스토어 해남 수산물 배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_786","biz":"xo","industry":"한우/정육","name":"해드림에프앤비","channel":"스마트스토어+자사몰","url":"https://haedreamfnb.com/","smartstoreUrl":"https://smartstore.naver.com/haedreamfnb","emails":["jfnb1010@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼, 아이스팩, 손잡이형파우치","note":"김치·1++한우 신선배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_787","biz":"xo","industry":"김치","name":"해든네","channel":"B2C 자사몰 소매","url":"https://haedeunne.com/","smartstoreUrl":"","emails":["mundy88@naver.com"],"phone":"010-8611-4806","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩","note":"김치·즉석요리·반찬 소매","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_788","biz":"xo","industry":"수산물","name":"해물총각","channel":"B2C 자사몰 소매","url":"https://haemulmall.com/","smartstoreUrl":"","emails":["hmck8600@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"스티로폼/아이스팩/보냉박스","note":"손질생선·해물 냉동 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_789","biz":"xo","industry":"게장/젓갈","name":"해성젓갈","channel":"B2C 자사몰 소매","url":"http://www.hsfoodmall.com/","smartstoreUrl":"","emails":["haesungfood@naver.com"],"phone":"033-631-9933","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"속초 젓갈 제조사 직영 소매몰","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_790","biz":"xo","industry":"떡/디저트","name":"허생떡방","channel":"B2C 자사몰 소매","url":"https://hs-fnb.com/","smartstoreUrl":"","emails":["hsfood7@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"보냉박스, 아이스팩","note":"답례떡·떡케익 당일배송","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_791","biz":"xo","industry":"수산물","name":"훈희수산영어조합법인","channel":"공정위법인(온라인식품)","url":"","smartstoreUrl":"","emails":["jhl7162@naver.com"],"phone":"01048119924","inquiryUrl":"","mode":"이메일+전화","box":"스티로폼/아이스팩/보냉박스","note":"훈희수산영어조합법인 · 수산물 택배 판매 영어조합법인","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_792","biz":"xo","industry":"펫푸드/화식","name":"901M2","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/901m02","smartstoreUrl":"https://smartstore.naver.com/901m02","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_793","biz":"xo","industry":"유제품/건강","name":"All day Market","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/unistars16","smartstoreUrl":"https://smartstore.naver.com/unistars16","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_794","biz":"xo","industry":"펫푸드/화식","name":"EverSky","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/eversky","smartstoreUrl":"https://smartstore.naver.com/eversky","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_795","biz":"xo","industry":"과일/농산","name":"GOLD","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/goldmiso","smartstoreUrl":"https://smartstore.naver.com/goldmiso","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":2,"grade":""},{"id":"xo_796","biz":"xo","industry":"과일/농산","name":"귤섬마켓호준청과","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/gyulsum","smartstoreUrl":"https://smartstore.naver.com/gyulsum","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":620,"grade":""},{"id":"xo_797","biz":"xo","industry":"펫푸드/화식","name":"꽃채운소담","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ohenewflwoer","smartstoreUrl":"https://smartstore.naver.com/ohenewflwoer","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_798","biz":"xo","industry":"한우/정육","name":"남선한우직판장","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/nshanwoo","smartstoreUrl":"https://smartstore.naver.com/nshanwoo","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":0,"reviews":193,"grade":""},{"id":"xo_799","biz":"xo","industry":"과일/농산","name":"남혁도리","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/whgidal2000","smartstoreUrl":"https://smartstore.naver.com/whgidal2000","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_800","biz":"xo","industry":"유제품/건강","name":"너곧내생활","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yjtrading","smartstoreUrl":"https://smartstore.naver.com/yjtrading","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_801","biz":"xo","industry":"과일/농산","name":"달곰이 딸기","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dalgom2_farm","smartstoreUrl":"https://smartstore.naver.com/dalgom2_farm","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":722,"grade":""},{"id":"xo_802","biz":"xo","industry":"펫푸드/화식","name":"달다란인생","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/sosweetlife","smartstoreUrl":"https://smartstore.naver.com/sosweetlife","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_803","biz":"xo","industry":"밀키트/간편식","name":"대관령곱창본가","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dmarket2002","smartstoreUrl":"https://smartstore.naver.com/dmarket2002","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":0,"reviews":604,"grade":""},{"id":"xo_804","biz":"xo","industry":"펫푸드/화식","name":"대박윈","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/winwin79","smartstoreUrl":"https://smartstore.naver.com/winwin79","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_805","biz":"xo","industry":"과일/농산","name":"델푸릇","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/delfruits","smartstoreUrl":"https://smartstore.naver.com/delfruits","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":1008,"grade":""},{"id":"xo_806","biz":"xo","industry":"한우/정육","name":"모던한담","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/modernhandam","smartstoreUrl":"https://smartstore.naver.com/modernhandam","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 한우/정육 인기셀러","followers":0,"wish":0,"reviews":172,"grade":""},{"id":"xo_807","biz":"xo","industry":"반찬/국탕","name":"모두감동해","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/modoogamdong","smartstoreUrl":"https://smartstore.naver.com/modoogamdong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_808","biz":"xo","industry":"펫푸드/화식","name":"미니멀테크","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/minitech","smartstoreUrl":"https://smartstore.naver.com/minitech","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_809","biz":"xo","industry":"과일/농산","name":"바로팜 BaroFarm","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/barofarm_","smartstoreUrl":"https://smartstore.naver.com/barofarm_","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_810","biz":"xo","industry":"펫푸드/화식","name":"브루클린펫코","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/brooklynpetco","smartstoreUrl":"https://smartstore.naver.com/brooklynpetco","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":65,"grade":""},{"id":"xo_811","biz":"xo","industry":"펫푸드/화식","name":"새나로","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/senaro","smartstoreUrl":"https://smartstore.naver.com/senaro","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_812","biz":"xo","industry":"펫푸드/화식","name":"수제로만","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dweeb","smartstoreUrl":"https://smartstore.naver.com/dweeb","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":175,"grade":""},{"id":"xo_813","biz":"xo","industry":"펫푸드/화식","name":"스타일브릿지","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/simple_store1","smartstoreUrl":"https://smartstore.naver.com/simple_store1","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_814","biz":"xo","industry":"펫푸드/화식","name":"시원한 여름 따뜻한 겨울","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/dreamdream3","smartstoreUrl":"https://smartstore.naver.com/dreamdream3","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_815","biz":"xo","industry":"밀키트/간편식","name":"신선테이블","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/so_delicious","smartstoreUrl":"https://smartstore.naver.com/so_delicious","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":0,"reviews":2,"grade":""},{"id":"xo_816","biz":"xo","industry":"펫푸드/화식","name":"아지-상점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/aji-handmade","smartstoreUrl":"https://smartstore.naver.com/aji-handmade","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_817","biz":"xo","industry":"펫푸드/화식","name":"아크윈터","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/archwinter","smartstoreUrl":"https://smartstore.naver.com/archwinter","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_818","biz":"xo","industry":"밀키트/간편식","name":"안동곱창 안동한우곱창","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/andonggop","smartstoreUrl":"https://smartstore.naver.com/andonggop","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":0,"reviews":752,"grade":""},{"id":"xo_819","biz":"xo","industry":"펫푸드/화식","name":"여름 여자 봄가을 남자","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/room-essentials","smartstoreUrl":"https://smartstore.naver.com/room-essentials","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_820","biz":"xo","industry":"과일/농산","name":"영이농원","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/roadlink","smartstoreUrl":"https://smartstore.naver.com/roadlink","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":609,"grade":""},{"id":"xo_821","biz":"xo","industry":"과일/농산","name":"오늘에장바구니","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/todayshoppingbasket","smartstoreUrl":"https://smartstore.naver.com/todayshoppingbasket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_822","biz":"xo","industry":"과일/농산","name":"완판맛집","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/wanpanking","smartstoreUrl":"https://smartstore.naver.com/wanpanking","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_823","biz":"xo","industry":"밀키트/간편식","name":"용자곱창","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yongjafnc","smartstoreUrl":"https://smartstore.naver.com/yongjafnc","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":0,"reviews":1059,"grade":""},{"id":"xo_824","biz":"xo","industry":"과일/농산","name":"우리과 남이과","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/semoca","smartstoreUrl":"https://smartstore.naver.com/semoca","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_825","biz":"xo","industry":"밀키트/간편식","name":"원앤모어마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/buzzi_uijeong","smartstoreUrl":"https://smartstore.naver.com/buzzi_uijeong","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 밀키트/간편식 인기셀러","followers":0,"wish":0,"reviews":1883,"grade":""},{"id":"xo_826","biz":"xo","industry":"게장/젓갈","name":"월정식품점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/woljung","smartstoreUrl":"https://smartstore.naver.com/woljung","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/손잡이형파우치","note":"네이버 쇼핑 게장/젓갈 인기셀러","followers":0,"wish":0,"reviews":375,"grade":""},{"id":"xo_827","biz":"xo","industry":"펫푸드/화식","name":"윤스스토어go","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/yoonsstorego","smartstoreUrl":"https://smartstore.naver.com/yoonsstorego","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_828","biz":"xo","industry":"반찬/국탕","name":"자연맛남","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/ifoodmall","smartstoreUrl":"https://smartstore.naver.com/ifoodmall","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_829","biz":"xo","industry":"과일/농산","name":"정직푸드마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/honestfoodmarket","smartstoreUrl":"https://smartstore.naver.com/honestfoodmarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_830","biz":"xo","industry":"반찬/국탕","name":"제이삐상점","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/jayppymarket","smartstoreUrl":"https://smartstore.naver.com/jayppymarket","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_831","biz":"xo","industry":"반찬/국탕","name":"조이시스템","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/joysystem","smartstoreUrl":"https://smartstore.naver.com/joysystem","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 반찬/국탕 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_832","biz":"xo","industry":"과일/농산","name":"치즈네마켓","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/cheesepickk","smartstoreUrl":"https://smartstore.naver.com/cheesepickk","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_833","biz":"xo","industry":"과일/농산","name":"칼리파맨션","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/khalifa_mansion","smartstoreUrl":"https://smartstore.naver.com/khalifa_mansion","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_834","biz":"xo","industry":"펫푸드/화식","name":"클릭커머스 2","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/clickcommerce","smartstoreUrl":"https://smartstore.naver.com/clickcommerce","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_835","biz":"xo","industry":"펫푸드/화식","name":"프로툴임포트","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/protoolimport","smartstoreUrl":"https://smartstore.naver.com/protoolimport","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/아이스팩/보냉박스","note":"네이버 쇼핑 펫푸드/화식 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_836","biz":"xo","industry":"과일/농산","name":"피치파머","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/peachfarmer_","smartstoreUrl":"https://smartstore.naver.com/peachfarmer_","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"스티로폼/보냉박스/아이스팩","note":"네이버 쇼핑 과일/농산 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"xo_837","biz":"xo","industry":"유제품/건강","name":"하비허비","channel":"스마트스토어 인기셀러","url":"https://smartstore.naver.com/hobbyherby","smartstoreUrl":"https://smartstore.naver.com/hobbyherby","emails":[],"phone":"","inquiryUrl":"","mode":"스마트스토어","box":"보냉박스/아이스팩/손잡이형파우치","note":"네이버 쇼핑 유제품/건강 인기셀러","followers":0,"wish":0,"reviews":0,"grade":""},{"id":"hj_auto_2027-01-02_378","biz":"hanjin","source":"auto_signal","industry":"바이오/헬스케어","name":"엘앤케이바이오","url":"https://www.lnkbiomed.com/","emails":["info@lnkbiomed.com"],"phone":"1600-0841","inquiryUrl":"https://www.lnkbiomed.com/m54.php","mode":"이메일+문의","box":"[2027-01-02] 수출확대 · 아태 4개국 등 J&J 글로벌 납품·항공수출 확대","newsTitle":"엘앤케이바이오, J&J 드퓨신테스와 아태지역 마스터 계약","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHBk971SKbE3V2D7nKpEzPLBmLjhWsPpkOJ4U0WuPoET6ufCQpEGPIQBEAGGsg-1pIylfOFzFVXM_WJYEOmQBtsfr8nq4_32BN_CGmG1KWf4gnCluJzzaRTZMo90HYoYcetf4HbfoXw","addedAt":"2027-01-02"},{"id":"hj_auto_2027-01-02_379","biz":"hanjin","source":"auto_signal","industry":"전자/부품","name":"기가비스","url":"https://www.gigavis.com/","emails":["company@gigavis.com"],"phone":"031-615-2199","inquiryUrl":"","mode":"이메일","box":"[2027-01-02] 수출확대 · 일본향 69억 정밀장비 수주, 해외 특수운송 수요","newsTitle":"기가비스, 일본 반도체 기판 제조회사와 69억원 규모 공급계약","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFnfzf7_zqCSFfdgarUaYaXAPnkhSJurcRrwUMfSXOY8DBzlMOIq_7FsHc-QPQaTd57Qj1rUGFu1IvDB6TVuZ_nNmoYBE60iHNxqkrklJjdiub51yKPbyUOHpIOe6-ow19ymXkimhiWZHXotHCzpZN8CXGDhtqllA==","addedAt":"2027-01-02"},{"id":"hj_auto_2027-01-02_380","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"에이치투메디","url":"https://www.lhalala.co.kr/","emails":["lhalapeel@naver.com"],"phone":"02-522-4984","inquiryUrl":"https://www.lhalala.co.kr/page/55","mode":"이메일+문의","box":"[2027-01-02] 수출확대 · 50개국 수출 70% 비중, 해외 볼트온 물량 확대","newsTitle":"UCK, 병원용 필링 '라라필' 에이치투메디 품는다","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHBQxD9ETUlDDoc-Ie469T8vswogEuGhbEiFADzjnoOHCJsevZuhF5L7ZN8y6qExs_7ysH4O8_GGpPJ-n7m6L3ME-sNbNL5ZU5xSxOgtw88zzg8vLCDuMbY2fQQvg4=","addedAt":"2027-01-02"},{"id":"hj_auto_2027-01-02_381","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"지엔씨에너지","url":"https://www.gncenergy.co.kr/","emails":["gncenergy@gncenergy.co.kr"],"phone":"02-2164-7200","inquiryUrl":"https://www.gncenergy.co.kr/contact/inquiry-list.php","mode":"이메일+문의","box":"[2027-01-02] 물류센터/3PL · 1306억 발전기 대형 수주, 중량물 운송·보관 수요","newsTitle":"지엔씨에너지, 1306억원 규모 AI 데이터센터 발전기 공급계약 체결…지난해 매출액 대비 49.8%","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHj5gzm8QKirt4lndcpoHiUzp3VPiO4IA8E7T1C5GlqFB_SL3NrVFJv-2epqiilNxYslCbhykUMJePLiLSJ1NJkE3V5SyKskzPNCYAS0X7fIT9ymGlXPRPSsP11UpkoV_J8rOfS4dHMUU9h1s1A7A==","addedAt":"2027-01-02"},{"id":"hj_auto_2027-01-02_382","biz":"hanjin","source":"auto_signal","industry":"유통/이커머스","name":"CJ올리브영","url":"https://corp.oliveyoung.com/","emails":[],"phone":"1577-4887","inquiryUrl":"https://corp.oliveyoung.com/ko/inquiry/business","mode":"문의링크","box":"[2027-01-02] 수출확대 · 미국 매장 7곳 확대, 현지 물류거점 가동","newsTitle":"CJ올리브영, 美 3호점 '어바인 스펙트럼센터점' 오픈…내년 상반기 7곳 확대","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHtA5s1Lm73XYqC_UuAZqo3hYfYzILCP7tgcEXKgDn40XGTFgXNHJslWxWMMIx7iltQgY_TKfJkXZeKVr_MnRXWbXVaXX9WZK-b_GWNsbX1-ol-61j6GXCLXiHG1wN6mjYDbq8S9JVtqXaoNpBIlH_Aup6CRg==","addedAt":"2027-01-02"},{"id":"hj_auto_2027-01-02_383","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"CJ제일제당","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2027-01-02] 콜드체인 · 美·유럽 냉동식품 신공장 가동, 글로벌 콜드체인 확대","newsTitle":"해외 매출 6兆 시대 여는 CJ제일제당… 내년 美·유럽 공장 잇달아 가동","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQH3c7tpRcO8wOg-Jrzn5nRv8kKs-IZ0xbOcivR_UUSMkeNUnTtjSLu4Q7o26RlaraRkLbV2B6Vg7up6Rt9Jus78HpMwMkFEp2S-59g85BW7Cf-z4K2ZwxtU971tA2yyD6gvKQIzhrx-ML8l7UrY4soTbx_9ihNKhkxK9GSH9_EJJTgvJpU6","addedAt":"2027-01-02"},{"id":"hj_auto_2027-01-01_371","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"남양유업","url":"https://m-app.nydp.co.kr/","emails":[],"phone":"02-734-1305","inquiryUrl":"","mode":"공홈확인","box":"[2027-01-01] 수출확대 · 유럽·동남아 5천만불 수출 및 품목 다각화","newsTitle":"남양유업, K-푸드+ 수출탑 최우수상 수상","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEPQmrhR9ToP6JY5-y0U4HFwuZZXOkrnKJvdjPvN5IZaoRvf3e74za9caVcv1OEMemIxpBG0wqmqdUfEPweunYIaO4vF_tk4XViAEVt5xXo6l6PsdQmE27-U4q_IxkZBNArFpCZO5gNRZfYGewJYGSPyXHLdDUfNPXWnnOKtOMpc3agY6M=","addedAt":"2027-01-01"},{"id":"hj_auto_2027-01-01_372","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"이미인","url":"https://www.imineskin.com/","emails":["mns@imineskin.com"],"phone":"","inquiryUrl":"","mode":"이메일","box":"[2027-01-01] 수출확대 · 마스크팩 2공장 증설로 미국 수출물량 급증","newsTitle":"“붙이고 자면 투명해진다”…미국서 대박 난 K마스크팩, 공장까지 늘린다","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQG_4jeYj1xfglGCnVb9QPyusl_8u4IhDrcdZlpOKo1tCZym1_ssjeUK7e09HU5r8rCBjrn-jFD6Kf5YKpQM68n5Qf-euFb1b23VRGZBn9n_nERxuLTUjRPuK0uS5-6YLrf3","addedAt":"2027-01-01"},{"id":"hj_auto_2027-01-01_373","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"아톰에스지","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2027-01-01] 신공장/증설 · 음성 특수가스 2공장 준공으로 특수운송 수요","newsTitle":"아톰에스지, 150억 투자 고순도 특수가스 생산 제2공장 준공","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGh6EL2uyAmJtIq1lSunwe_AvreJQV0E4X05wTK6y4W-_q16_xYDYGVr7Spz9ppplEhPQwKhi01NSH3ubwmEonuPZjaJShJBqbxRIP0jdSdYQOXsU1Fz8LhMWVhBwG0lD390KZZtPWD8SiWwAfw","addedAt":"2027-01-01"},{"id":"hj_auto_2027-01-01_374","biz":"hanjin","source":"auto_signal","industry":"유통/이커머스","name":"아성다이소","url":"https://www.daiso.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.daiso.co.kr/cs/faq","mode":"문의링크","box":"[2027-01-01] 물류센터/3PL · 세종 물류센터 완공 앞둬 온라인 급증","newsTitle":"\"2030 사로잡았다\"…다이소몰, 통합 출범 3년 만에 회원 1000만명 돌파","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEsxj87P5V8Zl81b7A1A8RwQpnTlsOF5J5l23iwiu-ZlcYKUvqqnUV9FewVwRSUhiqTF_Vhgw3nGDrg09R-6zpWMVtN28_Drufwh_vZuY0OLVxn_NM0SFrGSMNGhOqSBL9I4WUimu0Cvt3CUIjhxlIZW3r8ck8hSVxOMzVw2DF4uEo=","addedAt":"2027-01-01"},{"id":"hj_auto_2027-01-01_375","biz":"hanjin","source":"auto_signal","industry":"유통/이커머스","name":"컬리","url":"https://www.broadcally.com/","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2027-01-01] 물류센터/3PL · 풀필먼트 확대·NFA 물량 21배 급증","newsTitle":"컬리, 물류 인프라+사업 다각화 …수익 기반 확대","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQF6qrlcUkk2mOuS4VpBK7zMZZO8pIf1IvV6A1XpY7FvkhOnZoy9ZUEnUf6rF3iyBmKQRDwfr7LzBGHyblPrgrQ5_RKURx3regVJOmY5IbCCPEp-0jTQyBRZzdpBBvFgb_cYN0nGZWscETZNjCw=","addedAt":"2027-01-01"},{"id":"hj_auto_2027-01-01_376","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"포레스트에비뉴","url":"https://menokin.career.greetinghr.com/","emails":[],"phone":"02-3482-9882","inquiryUrl":"","mode":"공홈확인","box":"[2027-01-01] 수출확대 · 미·유럽 세포라 및 코스트코 입점 수출 물량 확대","newsTitle":"메노킨, 올해 연매출 500억 원 돌파 전망… 내년 1000억 원 정조준","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGCzsDDJf4_DkD2yy2ve0Jl7bJYFtlla0g6CfeCAQ8qn6HcdKANFkYXKPLJhWCwVqbNKQAfBRk1JEsI6nWmvnmo4dimrsFPSms1hSiJOp58cI_LPQuRv_l8_zIclTl8uhc8PZXh_fHQZ7o=","addedAt":"2027-01-01"},{"id":"hj_auto_2027-01-01_377","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"엔지틴","url":"https://engitein.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2027-01-01] 신공장/증설 · FGF1 원료 대량 생산 및 북미·중남미 공급","newsTitle":"엔지틴, 화장품 원료용 FGF1 대량 생산 체계 구축…글로벌 시장 공략","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHpM2hgrTk-bRd2gp-bLWsfWv_nsqXq3Qc5BScpDPRqKvbimaQm6MujZraBYM_92ucND7KKEKMBoDHECyodT5yol5S-PIpeeQ0uTwsBfVpKC7ykW5NNRNmnYLtGE3qLofTMNTyeIFscLa4sJZXzZj0=","addedAt":"2027-01-01"},{"id":"hj_auto_2026-12-31_363","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"롯데웰푸드","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-31] 콜드체인 · 천안 빙과공장 2641억·평택 CDC 증설","newsTitle":"군살 빼고 6200억 투입…롯데 식품군, 생산·물류 '판갈이' 승부수","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFwL9SBh6qNaTwuCISPzBs_Ij7VVzl3TnHgPLrb25MFKogOvPjUHizgEqMaq30RYHsgemQIZkFs61Sz_8JAfam1c9dUPFNfY8DfE8igu7Le4eq_jxkkPjkByzF3PzU7GMQ=","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_364","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"제로슬래쉬","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-31] 수출확대 · 미 아마존·일본 스킨케어 수출 물량 확대","newsTitle":"스킨케어 브랜드 운영 '제로슬래쉬', 씨엔티테크서 투자유치","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEp_0johqJ-j_x7dygLSsZz5ZOU4CTthYFc2iz-mLcPJ6fHb_Lze-mzjxdP7JyoluCWVlXuAvGUSqb4MPvKlsbMEEyorg-vcZ88XeBQB6XooU3s0h-Mk_S9_C-KIg==","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_365","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"에이피알","url":"https://www.apr-in.com/","emails":[],"phone":"02-6335-0574","inquiryUrl":"https://www.apr-in.com/ir-contact.html","mode":"문의링크","box":"[2026-12-31] 수출확대 · 해외매출 94%·美 대형 유통망 입점 확대","newsTitle":"[2026년 화장품 10대 뉴스] 수출 신기록 쓴 K뷰티…시장 판도 바꾼 신흥 강자들","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQH9FRtahVmcMIuhXBOTg_dg8S7Z7qVQXuOJtRg4UJQ2qpmLfhPBsA6lPKHWQOn-YQMaNRccAsPfsX6cz1hMeL77n6luNtRSTqf5uMWLrcb9iSOx8e5g56C-MK2GaJsp5KM_hKr1B13mfMXCz-bk9kpXjA==","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_366","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"기아","url":"https://www.kia.com/","emails":[],"phone":"","inquiryUrl":"https://www.kia.com/kr/buy/build-your-car","mode":"문의링크","box":"[2026-12-31] 신공장/증설 · 광주3공장 증설·부품조달 물류 증가","newsTitle":"[단독] 기아, 광주3공장 증설 첫삽…2029년 전기 SUV 생산","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHJacHs1kHTqeheRjdXg5BIVxwfpbWxPDldqxQm15pcNX4yGPjxtsozx8G6LhrENfIhS7r3doodYbDQgsilFsCEjJNky0MXFa5P0VNDF34CSYKkIfqFc4Kqei-a4Be_ITOzd_qk2X6d3bHOqPYAoHA=","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_367","biz":"hanjin","source":"auto_signal","industry":"유통/이커머스","name":"네이버","url":"https://www.navercorp.com/","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-31] 물류센터/3PL · 메가 풀필먼트 10곳·오늘/새벽배송 확대","newsTitle":"네이버로직스, 물류 기업 딜리버스 인수... 배송 경쟁력 강화","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQF34YzhxtEKHIOj0g4m9IVr0WCdC2jYxk_Oa18es0LbZ9RoZRaD3E7pexrv93TLKUBi6jSQjmx7ygDB3eHJFFsEnlNqfz8u0VkExtu7yfhmoYXAYt7NCQHEkWF-ShEulfIrxnGOnphc1Zeg2wGrGy--vqg=","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_368","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"크라이오에이치앤아이","url":"https://www.cryohi.com/","emails":["cryohi@cryohi.com","nuri.shin@monem.net"],"phone":"","inquiryUrl":"https://www.cryohi.com/Contact-us","mode":"이메일+문의","box":"[2026-12-31] 수출확대 · 시리즈B 후 해외 반도체 냉각장비 수출","newsTitle":"크라이오에이치앤아이, 80억원 규모 시리즈B 투자 유치…누적 230억원","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGy8CJ7TolYdSM6F__ynOydckUofkKwmOcawkve7i4Z54A6d1XZ4oYjEC15v6cd-lbMdZ31V0MsTORg4J2gvdi7L2F9m1gSTGfXeSXADAAA_GEJWloEKr2iXTveZeV5zfoTcBvtgnMQLGVNySAkcahmaJ0uLpEpwb0=","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_369","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"제룡전기","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-31] 수출확대 · 미국 DDP 조건 변압기 중량물 해상운송","newsTitle":"제룡전기, 미국 PSE&G와 614억4359만원 규모 배전 변압기 공급 계약","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEdBi71Zok--GpWPYcKB4MjN2h92QWeljtQeRa5HZxV4Yrr2fhMxojPrvjJ5Gxr_Yz4toB2UrzfBtwbV73ij_S5R23JJMWt_-CQ6IABaBWdlwQ9EzvKqQbUmFIOdzXha6tRhrFobYqfRiPtZpXRq5KPUKtkwrnx54-RhesTng==","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-31_370","biz":"hanjin","source":"auto_signal","industry":"전자/부품","name":"파두","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-31] 수출확대 · 해외 대규모 반도체 컨트롤러 수출 물량","newsTitle":"파두, 해외 낸드 제조사에 472억 규모 기업용 SSD 컨트롤러 공급","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEyxB3CnjQciEiZi8S5-QHCg2iAgG215pHfN-10arUGdE9jTNnzAPollJNW7X13V7ty72pyx8DAWqIT89zj7Ry0wR-EGQNkWcjd8N-mPC_rly0Gt-9WL4UnuGo8BzvKKFxgGs1pQyAjIWO53P1g_Lpk","addedAt":"2026-12-31"},{"id":"hj_auto_2026-12-30_352","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"대봉엘에스","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-30] 수출확대 · 이탈리아 첫 발주, 유럽·동남아 원료 수출 확대","newsTitle":"대봉엘에스, 이탈리아 화장품 소재 첫 발주 확보···유럽·동남아 공략 속도","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHQg-Th0xyN3OfhB-I2L8JTj4kgQlA-ccn4Gjav1AgbN9_JMyxpPpsFVUbqxZjzuu8aGBZVxPp4tfABUKWnzIVpj3pxML_P4D2ZGB9aqOiGV9xAgUOoC_ezAdVNxhp5E_pup0JhsyDpIyNoENRICUMsunU=","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_353","biz":"hanjin","source":"auto_signal","industry":"바이오/헬스케어","name":"셀론텍","url":"https://www.cellontech.com/","emails":["leesb@cellontech.com","mfm24@cellontech.com"],"phone":"02-460-3130","inquiryUrl":"https://www.cellontech.com/board/contact/inquiry.php","mode":"이메일+문의","box":"[2026-12-30] 신공장/증설 · 연 300만개 양산체제 및 해외 공급망 확장","newsTitle":"셀론텍, 금곡 신공장 GMP 적합인정 획득...생산능력 5배 확대","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGCQsZe7Qn_6WRoKjw_1O8U3HaseQYYix6BU5WEmk3QlGmljBVxCDTAmtyAaMAKxeO7HZY3LqJ2ZRjivmEivEpEkPczV1xiawQZjfIiTOhWOLikLsF-etZlGkqaB19tNhJ6hrnuWkJr_joiL47xQgf66FU=","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_354","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"CJ씨푸드","url":"https://www.cjseafood.net/","emails":[],"phone":"031-730-9144","inquiryUrl":"https://www.cjseafood.net/support.php","mode":"문의링크","box":"[2026-12-30] 물류센터/3PL · 1710억 식품 공급, 전국 유통·3PL 수요","newsTitle":"CJ씨푸드, 최대주주 씨제이제일제당과 1710억7900만원 규모 상품공급 계약","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEMed3mMJn14ioy7t3nDra3xZIajHnq-Mvkdmdff8z5llPRna_Zq5_jLVKQO19BkIiVQx_q36cM3ydI7CbwekHdg0NVtamCBTMgRhLSPO99PIn0ZzNTPYr65IpOVa99PqlxQoPqInXCZTqOq_BowTA4RPoUyN-L_u5mNluegg==","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_355","biz":"hanjin","source":"auto_signal","industry":"전자/부품","name":"SFA반도체","url":"https://www.sfasemicon.com/","emails":[],"phone":"041-520-6400","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-30] 신공장/증설 · 생산능력 7배 확대에 따른 장비·물량 증가","newsTitle":"SFA반도체, 천안 본사에 834억원 증설…고객 요청 서버·PC 제품 생산능력 7배","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQF9zM97sNkEyxkSzFt6_Div4oa5qo6AYMIXxbJ8WBYF8uZtRzzFP6mn2FgacFsxHiURdo9GnDOYPMLymsQvubnzFsAvn9KF9nJsRRX_FSipw0Qa75MczL2x--6p_57AdGnuqogvfKkfwgFQvF_GCEFDB4WD","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_356","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"크리스틴컴퍼니","url":"https://www.kristinkorea.com/","emails":["jinsi0609@kristinkorea.com","kristin@kristinkorea.com"],"phone":"02-2039-2345","inquiryUrl":"","mode":"이메일","box":"[2026-12-30] 수출확대 · 시리즈B 150억, 일본 등 글로벌 신발 공급 확대","newsTitle":"크리스틴컴퍼니, 150억 시리즈B 유치…신발 제조 기간 2개월로 단축","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGvQ_QzjJdIt0iEaUk2N46Qav6brSeCyap4TImMkrXKKpFe0Pc8jR6wdbCCDzMv7mi4_stOzTm7iZcBUqsVsxK_j2Vyzr-MyCkKPbWlr7yFXPyIPaXAoJDhN45M3P_Pm85W-kXFR00PnQdqGpY=","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_357","biz":"hanjin","source":"auto_signal","industry":"전자/부품","name":"대덕전자","url":"https://www.daeduck.com/","emails":[],"phone":"031-8040-8000","inquiryUrl":"https://www.daeduck.com/ko/inquiring.do","mode":"문의링크","box":"[2026-12-30] 신공장/증설 · 반도체 기판 설비 증설·정밀화물 운송 수요","newsTitle":"대덕전자, 5040억 추가 증설…반도체 기판에 베팅","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGkZWEVa6jbkWLPzkk4hGUDbBkCZIef0oQFJs6k8ikDLosuRLQttO9tJ5o6J0xRAOhaawZzHvQTIpom6F9pFUpTKClqqk6zwQrDPZXgPLyYPTtY9ffhhOzlQ456yN6C2G0lcBd3SRIpYhE-REmOSPo=","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_358","biz":"hanjin","source":"auto_signal","industry":"화장품/뷰티","name":"실리콘투","url":"https://www.siliconii.com/","emails":["siliconii@siliconii.net"],"phone":"070-8622-5826","inquiryUrl":"https://www.siliconii.com/ir/contact","mode":"이메일+문의","box":"[2026-12-30] 물류센터/3PL · 폴란드·영국 물류거점 증설 및 해외 확장","newsTitle":"[뷰티 프론티어] 유럽 수출 두 배로 늘어난 K뷰티…이젠 '물류 경쟁력' 싸움","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGyMIOyG1-FOjezT5LECVyT48LXgl7oCwR4PXCjWlbmq1DKiMvG9VH8PFFDy-oaTMaqcI_rSzqjARDpHDUoTCOzNaS4u6X1zpU1jUAxPTC_cdIvRL7B-RA7iXcRZNs9GLKjFrZF1As7T3-ZWasVMFfC3g==","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_359","biz":"hanjin","source":"auto_signal","industry":"제조/산업재","name":"OCI","url":"https://www.oci.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.oci.co.kr/products/service-center","mode":"문의링크","box":"[2026-12-30] 신공장/증설 · 특수화학 원료 조달 및 반도체 소재 물동량 증가","newsTitle":"[단독] \"반도체 소재 승부수\" … OCI, 인산설비 증설","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFl4wJfgK58e0d6G-i8e-vxE1QARstBBTO25AmxZCgTVYVJqrT1v4ixgvWHV3ykENHW-WWWRmPkI-_8Z-Xj4pdrDT4CBrTbQrd1VxmPJ8o4906zMk3y0t9ooamDBZEyqq0=","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_360","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"올곧","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-30] 콜드체인 · 150억 투자 유치, 냉동김밥 해외 수출 확대","newsTitle":"농심, 냉동김밥 제조사 올곧에 150억 투자","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEEWM6n7wjnWWzw_oztzXGxIqd8n7JB0Ggt3OPUmhNYRG97hJXlPa9E9xhcY4hEaVzD_Dhw2Gq_KHyH46W4tnSobYMp5yd_J8OqfWgMJV5cQiuJl3jh7uADiQNQWY1Ndt1nbzSvD3CwygClENkarWgg","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_361","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"휴밀","url":"https://humeal.com/","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-30] 신공장/증설 · 김해 신공장·B2B 소재 출하 및 수출 확대","newsTitle":"휴밀, 40억원 시리즈A 투자 유치… 김해 신공장ㆍB2B 소재 확대","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQG1SJ6-lwNPuQMaR6-6H2XhFwfODsgRmFSvrrnf7N2OlRQ8GGAeBck-AhHPZ0j1qkuCtEA-9YUnNm1EHPswlvIjtCK9VtDq9knqdgLGxCfav4JtiGzOCu8S1rmDi7zWZx0tGb28uksYHSDOVtmsZrWT3-2n","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-30_362","biz":"hanjin","source":"auto_signal","industry":"식품/음료","name":"동원F&B","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-30] 수출확대 · 참치캔 수출 60% 급증·내년 50% 추가 확대","newsTitle":"\"식품수출 통했다\"… 동원, 매출 10조 돌파","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFCYnhUuie0_Rh9hcL1X2F9Y9JfE6O6EVqgRWn--Amrop5KMLV0A1PoErz_jCG9GaAZzg8dgKdve_kLxeUu_vFop3odsVuBLcfjM39s3ZFu-27GgcUNZol2QaoWNTZm9AU=","addedAt":"2026-12-30"},{"id":"hj_auto_2026-12-29_333","biz":"hanjin","industry":"제조/산업재","name":"HD현대일렉트릭","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 신공장/증설 · 울산 변압기·발전기 신공장으로 중량물 수출 증가","newsTitle":"HD현대일렉트릭, 울산에 4802억 투자…전력변압기·발전기 신공장 건설","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEbj83AzX6x1UMOD0zBJW_xX-h_m3aBckEKz9EMtnQT-uL_gnwIuFzPAkQm8n2b-4M_ffoIlhCT7pXAHVorRwQG3P-f2GLYJoQMO_Kz0NJc1vd2OGXOm39fvVm8dOculF-WCHFTOYH25XzIasvcH_Pr","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_334","biz":"hanjin","industry":"화장품/뷰티","name":"진코스텍","url":"https://www.jincostech.com/","emails":["cs@jincostech.com"],"phone":"","inquiryUrl":"https://www.jincostech.com/contact/inquiry/index.php","mode":"이메일+문의","box":"[2026-12-29] 신공장/증설 · 3공장 증설·생산능력 40% 확대 따른 출하량 증가","newsTitle":"[모닝 리포트] \"진코스텍, 하이드로겔 마스크팩 수요 급증에 내년 증설 효과 기대\"","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEAFc-ocHY51Lt35tsxJqHkUy6dGUqCj7J_K7uzpJQ_vNc3UgE1b69hQwe6CINifLn5NMpyoGFVaIJIuDPsatxvK0cYlch2IJnRZNLlDpCJLSTnHS2bP3g8EKEe9NnfJKepswc=","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_335","biz":"hanjin","industry":"바이오/헬스케어","name":"엘앤씨바이오","url":"https://www.lncbio.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 신공장/증설 · 성남 4공장 증설·생산 75% 확대로 의료물류 증가","newsTitle":"엘앤씨바이오, 성남공장 증설 허가…'리투오' 내년 초 증산","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHqU1zmdApZPFlO_tAmnV5T463Uwjlb89Sa4X8eenij5ypTMU0-lyZtizENhG2zu4gJSXhGgEs65gB0hMZTTJFTvJnFghWcNZmS4-_ZPJP4-5HMcgJeVJKyqX0QFigfAoyJbEIuqnAUUwTqb7ZWYZ3SxkN_eZN-YPuDY9LZorz9QmtUtd6w7w==","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_336","biz":"hanjin","industry":"전자/부품","name":"삼성전자","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 신공장/증설 · 평택 HBM 증설로 장비 반입 및 수출 물동량 폭증","newsTitle":"[단독] HBM에 20조+α…삼성, 물량 총공세","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGNXAvVR1hLDFpgfWLesouAXjQ9amW1KdE4K8WL6IVyvY4GWUOoBjaamrzGw8PawYlcn8kRnjjPyafiMVWoBBYeAlJtT5uaVU-VLd5xLP3j86FGJuC3-ISmVKmhl-5tofM_rSYr","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_337","biz":"hanjin","industry":"유통/이커머스","name":"G마켓","url":"https://corp.gmarket.com/","emails":["gmarket@corp.gmarket.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일","box":"[2026-12-29] 물류센터/3PL · 스타배송 확대 및 제휴 택배 픽업·관리 위탁","newsTitle":"G마켓, 판매자 대신 배송 관리하는 'G마켓배송' 21일 시작","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFLNj_TfGXadO3vhaUzB_V-U6Tgr6Iu-9Oui9PBd7MRP7bM5VE2pwUm2fPXIY32lesb6HmoF49ymVEGs9MTOg1-yfewBRNuu59kZJH0afwtQDbfqyUoNecDa_6pHYIpGEyRLS6Ba_TXvbtuJGBegvEENoiwEQ==","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_338","biz":"hanjin","industry":"유통/이커머스","name":"롯데홈쇼핑","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 건강식품 일본 독점 수출권 확보·판로 확대","newsTitle":"롯데홈쇼핑, '그레인온' 일본 독점 수출권 확보","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQElSNxYtEaneftIIzYPlhSG9MLqqd64WdOOJMxGhAMDL3ZHomiwDJ7ftocNidn3LjI63EYLFcSHS7DVOkuEDFXP4Jc3cJPZicekmYASLIi5I2mPJfXqzp_m3PSfXior0ISK","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_339","biz":"hanjin","industry":"식품/음료","name":"삼양식품","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 자싱공장 액상스프 한국조달 및 해외수출 물량 증가","newsTitle":"삼양식품, 2072억원 투입한 中 자싱공장 준공","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQELIyayfqjL_FmWJUVlP7g8CWr7IYrPu5hg6-7kSlQSkjA8OR6wrmYe19zGpHwMcD-ltaN78JCVlRE-xPi-NSE7dyMXoGNcjMhKZOQ2rKAzs3UPi9wxAPsahLPLLmSxLbEHApM1YIsIYWjSH0uZeD6DyxnCCWrpXt-mgL2YpCbm1UkJLDo=","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_340","biz":"hanjin","industry":"제조/산업재","name":"두산","url":"https://www.doosanbears.com/","emails":[],"phone":"1844-1543","inquiryUrl":"https://www.doosanbears.com/bears/partner","mode":"문의링크","box":"[2026-12-29] 신공장/증설 · 김제 CCL 증설로 AI 소재 내수·수출 물동량 확대","newsTitle":"김제시, ㈜두산 3,992억 원 증설투자 '원스톱 행정지원' 본격화","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEC5jsTgVkvynFwRs3PbTqbGxkae6UVN-9dvN-aE3rBH_wQzaCE5RFHIXY5nOguFohoSeBoRMY3hITqb3DPnIPk4pB3xVrjBOQIMlaqJe5MPsCBSWg2b6SZSWD9K6R3gbhpeE1nRxRlekduvA==","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_341","biz":"hanjin","industry":"전자/부품","name":"삼성전기","url":"http://www.sseht.co.kr/","emails":["kimanytime@hanmail.net"],"phone":"02-2612-1155","inquiryUrl":"","mode":"이메일","box":"[2026-12-29] 신공장/증설 · 부산 8천억 MLCC 증설로 정밀부품 운송수요 확대","newsTitle":"[단독] 삼성전기, 부산 MLCC 라인에 8000억 투입","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHipeTnwVYEopgiZPJo6lwQgIHiZKDxd_kfhSci4g89zw49e8d8aZsYAa1uMHQEFUglXzxepoO2LLsPVWem2m4G5Kym1gMchFKG7JJIAeM5N0Rjlp7NZNi4BkWa091QB4hwL_w=","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_342","biz":"hanjin","industry":"식품/음료","name":"CJ프레시웨이","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 콜드체인 · 식봄 콜드체인 통합배송 상품 185% 급증","newsTitle":"이건일 CJ프레시웨이 대표, 상생물류로 소상공인 어깨 가볍게","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHxoZJrg8Gqf716aR6SzwRt7L6vqaJTNC6HeMt2S7tzbGS78b5h7bcvTqCSonADM8FfI0I10YLOWbE2nETRnBlQFopzCahomqrVY4KRBBEDOCUZc3WOIVQEAOiINlYMicrU2fgPE_0JDDR4zYy0ZHWCZKTrWi5Krw==","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_343","biz":"hanjin","industry":"바이오/헬스케어","name":"HEM파마","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 미국 초도 10만세트 선적·물류센터 가동 임박","newsTitle":"HEM파마, 암웨이 공동개발 프로바이오틱스 미국 첫 수출","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHt2PIXBlCGcNxBzLbUPD5FxbRSVzPobL_3QWFltz1UQPu3UwAu3a7hzJIJWqyYimgcXNnwzXk1xyucjzGKZvuvYCCk59KqIeFKR28WUQ9NpJtvsSlAmUuiC7pGinGjsZ1MgbJPJk1mcy47P86q","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_344","biz":"hanjin","industry":"화장품/뷰티","name":"케이버브","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 美 달러트리 3300매장 K뷰티 대량 납품","newsTitle":"케이버브, 미국 달러트리 3300개 매장 공급 계약…K뷰티 해외 유통 확대","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGbYBR5tcsz7U5NX-LhlKdyE1sde-EzfuhW5HHrfnSHnrteMGvsZxGTbJHXK3QXm-WwFC2kH1lg8-fwnW80XUovF61D5wW1XJyusW50EMZrjfxLEX6_OShdBAOIdFcZv6Bcey","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_345","biz":"hanjin","industry":"화장품/뷰티","name":"차AI헬스케어","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 日 526억 스킨부스터 장기 공급·정기 출하","newsTitle":"차AI헬스케어, 526억원 규모 日 공급계약 이행 시작…첫 납품 5억원","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQE8SfgkvupJuCc5LwQtMVydp1b6uZhhL-bBwwufWMgV-RR4Lk0Yy41I6SKZK8aCua30joIP5K2TY-vyCTJQgegQZoamoIP3ATkUSFbyubH0uyrSvAfOd4AfDvubihCp4Ff0Gy4tH-PVeaV_oXDEByO1UI2f","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_346","biz":"hanjin","industry":"식품/음료","name":"제이앤와이푸드","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 호주 70만달러 수출 MOU·미국 판로 확대","newsTitle":"제이앤와이푸드, 신제품 호주 수출…70만 달러 규모 MOU 체결","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEdsAgohGGl_mIHblBMeebcIvfobAwF0mXmhDnBeHqNk84foTWS1B7fN7EOplGX9xzfwFxvyLczszrM-qtNd7M4-RFGhOAiDIXdkaqs_pfQc5qYyESDQEJGel7Y5rT4AnoD6ebT","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_347","biz":"hanjin","industry":"바이오/헬스케어","name":"메디인테크","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · 시리즈C 438억 유치·해외 공급망 확대","newsTitle":"메디인테크, '시리즈C' 438억 클로징…치료·수술로봇 개발 속도","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGgYez-RbpNf77pOB69omCI__2Ask15niSFU5DxnoSHCMIGeuTTWA8GbLM9NRIhjZ-cKmYfauCmYDu2W8rB-YG8htUuyNxIpzxcDDn87LbyitF29G2yu8QDK9G9yxIiHU45knoYOB4gfWWFyPuqnTNv0_w=","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_348","biz":"hanjin","industry":"바이오/헬스케어","name":"엘앤케이바이오메드","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 수출확대 · J&J 자회사 아태 4개국 임플란트 공급","newsTitle":"엘앤케이바이오메드, 드퓨 신테스와 아태지역 공급계약","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEh_nrP7ldOC3fQrjJOSOawy3wbqUo8UyXuNey1bnK14QLkIvZl8XiANhShdlug3RrZ0-nSCWzgt5tsEvwaviHxxSnLqPFruqu6tVdHV3YeMQ1upKLBrSOsjLxFAQjS8lvNEEBm9ij2Oh05urtaEM0GAg==","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_349","biz":"hanjin","industry":"전자/부품","name":"브이엠","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 신공장/증설 · SK하이닉스 453억 장비 납품·특수화물 운송","newsTitle":"브이엠, SK하이닉스와 약 453억원 장비 공급계약 체결","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGje4lQBoZzt1NgaM6W0RNc86a-xK9sqvDwNIGULV2q9uycMuyWp3amH4Offd11NrUrnEb4BSNz1r9UfRPini62sHFlRVNHPXGVK1tQu12wi_kEoc-UUKJ4VYr6uImESvchG_alF3X9Hw==","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_350","biz":"hanjin","industry":"제조/산업재","name":"한국주강","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 신공장/증설 · 2년간 잉곳 9만톤 납품·중량물 운송 수요","newsTitle":"한국주강, 1000억 규모 단조용 잉곳 수주…지난해 매출 2.5배","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGOhdufEtlG38jFypDquBMBUoTN-vV-lNA4BtrJgVmV64oz-towx0VKRUWSdLbMiIoTsGj7C0_MIaHqx8h3dtiuXDYl0wqOFbf4877bV6YUVLqrMUG8zsjViZHz0fHwXhxld1wHDOOYm7fGkT5hbZw=","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_auto_2026-12-29_351","biz":"hanjin","industry":"식품/음료","name":"파지티브호텔","url":"","emails":[],"phone":"","inquiryUrl":"","mode":"공홈확인","box":"[2026-12-29] 물류센터/3PL · 70억 유치·건기식·신규 의류 3PL 수요","newsTitle":"삼성벤처투자·LB인베, 파지티브호텔에 70억 투자","newsUrl":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFJAwVBrtvrz183a8UZAg2NskbvY2zWtjchqgZwSd7JlQRirNkVzr5-UblKTdR3Av8dlrtCkhHOQnV7JDJ-j1BswbjWJ3fX3Si2siJ0tDvj7K-CnN-a1_5vZiRQ331nm3hiGUVwFgXflWpVP8anylFBsYeglY25","addedAt":"2026-12-29","source":"auto_signal"},{"id":"hj_1","biz":"hanjin","industry":"식품/음료","name":"파리크라상","origName":"(주)파리크라상","url":"https://pariscroissantorder.com/","emails":["baekih1001@spc.co.kr","yw.choi@spc.co.kr","paris.privacy@spc.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_3","biz":"hanjin","industry":"식품/음료","name":"코스맥스엔비티","origName":"코스맥스엔비티(주)","url":"https://www.cosmaxnbt.com/","emails":["webmaster@cosmaxnbt.com","nbtusa.it@cosmax.com"],"phone":"","inquiryUrl":"https://www.cosmaxnbt.com/biz/biz_consult.jsp","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_4","biz":"hanjin","industry":"식품/음료","name":"오아시스","origName":"(주)오아시스 제2공장","url":"https://www.oasis.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"접속불가","box":"","source":"user_db"},{"id":"hj_5","biz":"hanjin","industry":"식품/음료","name":"서흥","origName":"(주)서흥","url":"https://www.suheung.com/","emails":[],"phone":"","inquiryUrl":"https://www.suheung.com/bbs/write.php?bo_table=contact","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_6","biz":"hanjin","industry":"식품/음료","name":"크라운제과","origName":"(주)크라운제과","url":"https://www.crown.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.crown.co.kr/cs/inquiry","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_7","biz":"hanjin","industry":"식품/음료","name":"한강식품","origName":"(주)한강식품","url":"https://hangangfood.shop/","emails":["robincom@naver.com"],"phone":"","inquiryUrl":"https://hangangfood.shop/board/consult/list.html?board_no=9","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_8","biz":"hanjin","industry":"식품/음료","name":"오리온","origName":"(주)오리온 제4청주공장","url":"https://www.orionworld.com/","emails":["orionir@orionworld.com"],"phone":"","inquiryUrl":"https://www.orionworld.com/counsel/write/95","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_9","biz":"hanjin","industry":"식품/음료","name":"체리부로","origName":"(주)체리부로","url":"https://cherrybro.com/","emails":[],"phone":"","inquiryUrl":"https://cherrybro.com/%ea%b3%a0%ea%b0%9d%ec%83%81%eb%8b%b4-%ed%98%84%ed%99%a9/","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_10","biz":"hanjin","industry":"식품/음료","name":"하이트진로","origName":"하이트진로(주)","url":"https://www.hitejinro.com/","emails":[],"phone":"","inquiryUrl":"https://www.hitejinro.com/esg/justice_bsn.asp","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_11","biz":"hanjin","industry":"식품/음료","name":"비지에프리테일","origName":"(주)비지에프리테일","url":"https://www.bgfretail.com/","emails":["cu_proposal@bgf.co.kr","cu_partners@bgf.co.kr","mc@bgf.co.kr"],"phone":"","inquiryUrl":"https://cu.bgfretail.com/consult/consult03.do","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_12","biz":"hanjin","industry":"식품/음료","name":"오비맥주","origName":"오비맥주(주)","url":"https://www.ob.co.kr/","emails":["partnership@ob.co.kr","obc_compliance@ob.co.kr","buea_procurement@ob.co.kr"],"phone":"","inquiryUrl":"https://www.ob.co.kr/about/partner.php","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_13","biz":"hanjin","industry":"식품/음료","name":"팔도","origName":"(주)팔도","url":"https://www.paldofood.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.paldofood.co.kr/helpdesk","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_15","biz":"hanjin","industry":"식품/음료","name":"보라티알","origName":"(주)보라티알","url":"https://www.boratr.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_16","biz":"hanjin","industry":"식품/음료","name":"농심","origName":"(주)농심","url":"https://www.nongshim.com/","emails":[],"phone":"","inquiryUrl":"","mode":"접속불가","box":"","source":"user_db"},{"id":"hj_17","biz":"hanjin","industry":"식품/음료","name":"조흥","origName":"(주)조흥","url":"https://choheung.co.kr/","emails":[],"phone":"","inquiryUrl":"https://choheung.co.kr/%EA%B3%A0%EA%B0%9D%EC%9D%98%EC%86%8C%EB%A6%AC/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_18","biz":"hanjin","industry":"식품/음료","name":"정식품","origName":"(주)정식품","url":"https://www.vegemil.co.kr/","emails":["cs@vegemil.co.kr"],"phone":"","inquiryUrl":"https://www.vegemil.co.kr/communication/voc","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_20","biz":"hanjin","industry":"식품/음료","name":"종근당건강","origName":"종근당건강 주식회사","url":"https://www.ckdhc.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_21","biz":"hanjin","industry":"식품/음료","name":"한국데리카후레쉬","origName":"(주)한국데리카후레쉬","url":"https://myfactory.co.kr/","emails":["factory@carestore.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_22","biz":"hanjin","industry":"식품/음료","name":"넥스로지스","origName":"넥스로지스","url":"http://www.gonex.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_23","biz":"hanjin","industry":"식품/음료","name":"우리델리카","origName":"주식회사 우리델리카","url":"https://blue-cow.co.kr/","emails":["bluecowkorea@naver.com","blue-cow@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_24","biz":"hanjin","industry":"식품/음료","name":"삼육식품","origName":"삼육식품","url":"https://www.36mall.co.kr/","emails":["godo@godo.co.kr","36mall@sahmyook.co.kr"],"phone":"","inquiryUrl":"https://www.36mall.co.kr/service/qa.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_25","biz":"hanjin","industry":"식품/음료","name":"노바렉스","origName":"주식회사 노바렉스","url":"https://lifebase.co.kr/","emails":["laba6661@naver.com"],"phone":"","inquiryUrl":"https://lifebase.co.kr/CONTACT","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_27","biz":"hanjin","industry":"식품/음료","name":"행복모아","origName":"행복모아(주)","url":"https://happymoreplus-mo.imweb.me/","emails":["wart0415@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_28","biz":"hanjin","industry":"식품/음료","name":"삼양패키징","origName":"(주)삼양패키징","url":"https://samyangpackaging.co.kr/","emails":["taewook.park@samyang.com","sol.kim@samyang.com","youchan.lee@samyang.com"],"phone":"","inquiryUrl":"https://samyangpackaging.co.kr/kr/support/library","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_29","biz":"hanjin","industry":"식품/음료","name":"청우식품","origName":"(주)청우식품","url":"https://cwfood.co.kr/","emails":[],"phone":"","inquiryUrl":"https://cwfood.co.kr/contact-us-cw/","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_30","biz":"hanjin","industry":"식품/음료","name":"예소담","origName":"농업회사법인(주)예소담","url":"https://yesodampension.imweb.me/","emails":[],"phone":"","inquiryUrl":"https://yesodampension.imweb.me/qna","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_31","biz":"hanjin","industry":"식품/음료","name":"샘표식품","origName":"샘표식품(주)","url":"https://www.sempio.com/","emails":[],"phone":"","inquiryUrl":"https://www.sempio.com/misc/inquiry","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_32","biz":"hanjin","industry":"식품/음료","name":"바프","origName":"(주)바프","url":"https://hbaf.co.kr/","emails":["cs@hbaf.co.kr","hbaf@hbaf.co.kr","export@hbaf.co.kr"],"phone":"","inquiryUrl":"https://hbaf.co.kr/contact","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_33","biz":"hanjin","industry":"식품/음료","name":"미미식품유통","origName":"(주)미미식품유통","url":"https://dalcomfood.com/","emails":["dalcom@dalcomfood.com"],"phone":"","inquiryUrl":"https://dalcomfood.com/customer/","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_34","biz":"hanjin","industry":"식품/음료","name":"주원산오리","origName":"농업회사법인 주원산오리(주)","url":"https://casiopea95.cafe24.com/","emails":["casiopea95@naver.com"],"phone":"","inquiryUrl":"https://casiopea95.cafe24.com/board/free/list.html?board_no=1","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_35","biz":"hanjin","industry":"식품/음료","name":"칠갑농산","origName":"칠갑농산(주)","url":"https://www.chilkab.co.kr/","emails":["dh_lee2@chilkab.co.kr"],"phone":"","inquiryUrl":"https://www.chilkab.co.kr/front/php/b/board_list.php?board_no=3001&is_pcver=T","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_36","biz":"hanjin","industry":"식품/음료","name":"한울","origName":"농업회사법인(주) 한울","url":"https://www.hanul.com/","emails":["bmgu@hanul.com"],"phone":"","inquiryUrl":"https://www.hanul.com/board/consult/write.html?board_no=9","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_37","biz":"hanjin","industry":"식품/음료","name":"한국에스비식품","origName":"한국에스비식품(주)","url":"https://ksbmall.net/","emails":["ksbfood@ksbfood.com","jh.oh@ksbfood.com"],"phone":"","inquiryUrl":"https://ksbmall.net/board/product/list.html?board_no=6","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_38","biz":"hanjin","industry":"식품/음료","name":"태원식품산업","origName":"태원식품산업(주)","url":"https://www.taewonfd.com/","emails":[],"phone":"","inquiryUrl":"https://www.taewonfd.com/cs/inquiry/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_40","biz":"hanjin","industry":"식품/음료","name":"금호통상","origName":"(주)금호통상","url":"https://keumhofnb.com/","emails":["dantean@keumhofnb.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_41","biz":"hanjin","industry":"식품/음료","name":"원앤원","origName":"원앤원(주)","url":"https://wonandone.co.kr/","emails":[],"phone":"","inquiryUrl":"https://wonandone.co.kr/founding/consult.asp","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_42","biz":"hanjin","industry":"식품/음료","name":"피피이씨음성생면","origName":"(주)피피이씨음성생면","url":"https://blue-cow.co.kr/","emails":["bluecowkorea@naver.com","blue-cow@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_43","biz":"hanjin","industry":"식품/음료","name":"허스델리","origName":"(주)허스델리","url":"http://www.hersdeli.com/","emails":["hersdeli@hersdeli.com","hersdeli@hanmail.net"],"phone":"","inquiryUrl":"http://www.hersdeli.com/bbs/write.php?bo_table=s7_2","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_44","biz":"hanjin","industry":"식품/음료","name":"티와이","origName":"(주)티와이","url":"https://tyind.co.kr/","emails":["sales@tyind.co.kr","tyind@tyind.co.kr","frit@tyind.co.kr"],"phone":"","inquiryUrl":"https://tyind.co.kr/contactus/","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_45","biz":"hanjin","industry":"식품/음료","name":"프레시지","origName":"(주)프레시지","url":"https://corp.fresheasy.co.kr/","emails":["cs@fresheasy.co.kr","help@heodak.co.kr"],"phone":"","inquiryUrl":"https://corp.fresheasy.co.kr/contact","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_46","biz":"hanjin","industry":"식품/음료","name":"엠디에스코리아","origName":"(주)엠디에스코리아","url":"https://www.mdskor.com/","emails":["info@mdskor.com","imdsk-helpdesk@dxc.com","hyy@mdskor.com"],"phone":"","inquiryUrl":"https://www.mdskor.com/MDSKorea_Contact","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_47","biz":"hanjin","industry":"식품/음료","name":"광동헬스바이오","origName":"광동헬스바이오(주)","url":"https://www.kdhealthbio.com/","emails":["kdhb@kdhealthbio.com","abc@naver.com"],"phone":"","inquiryUrl":"https://www.kdhealthbio.com/05-2-contact-%EC%9D%BC%EB%B0%98-%EC%A0%9C%ED%9C%B4%EB%AC%B8%EC%9D%98/","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_48","biz":"hanjin","industry":"식품/음료","name":"참조은에스에프","origName":"주식회사 참조은에스에프","url":"http://www.chamjoeunsf.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.chamjoeunsf.co.kr/customer_service/qna.php?PHPSESSID=d6d267b3dcd682245cf589283d29d7ec","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_49","biz":"hanjin","industry":"식품/음료","name":"하이푸드텍","origName":"하이푸드텍 3공장","url":"https://www.highfoodtech.com/","emails":[],"phone":"","inquiryUrl":"https://www.highfoodtech.com/contact_us","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_50","biz":"hanjin","industry":"식품/음료","name":"무학","origName":"(주)무학 충주공장","url":"https://www.muhak.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.muhak.co.kr/customer-service-center/","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_51","biz":"hanjin","industry":"식품/음료","name":"면사랑","origName":"(주)면사랑","url":"https://www.noodlelovers.com/","emails":["00000@noodlelovers.com"],"phone":"","inquiryUrl":"https://www.noodlelovers.com/site/main/archive/post/category/BtoB","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_52","biz":"hanjin","industry":"식품/음료","name":"진주햄","origName":"(주)진주햄 논산공장","url":"https://www.jinju1963.co.kr/","emails":["jjm3331@naver.com","jinjuham@jinju.co.kr"],"phone":"","inquiryUrl":"https://www.jinju1963.co.kr/QnA","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_53","biz":"hanjin","industry":"식품/음료","name":"대동고려삼","origName":"대동고려삼(주)","url":"https://qshoop.co.kr/","emails":["qshoop@baver.com","qshoop@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_54","biz":"hanjin","industry":"식품/음료","name":"사세","origName":"주식회사 사세","url":"https://gachisase.kr/","emails":["0728shine@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_55","biz":"hanjin","industry":"식품/음료","name":"삼광식품","origName":"(주)삼광식품","url":"http://www.samkwangfood.com/","emails":[],"phone":"","inquiryUrl":"http://www.samkwangfood.com/customer/inquiry4","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_56","biz":"hanjin","industry":"식품/음료","name":"신미씨앤에프","origName":"주식회사 신미씨앤에프","url":"http://www.sinmiyubu.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.sinmiyubu.co.kr/sub0301_01.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_57","biz":"hanjin","industry":"식품/음료","name":"농심켈로그","origName":"농심켈로그(주)","url":"https://www.kellogg.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.kellogg.co.kr/ContactUs","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_58","biz":"hanjin","industry":"식품/음료","name":"천일식품","origName":"천일식품(주)","url":"https://chunilfood.co.kr/","emails":[],"phone":"","inquiryUrl":"https://chunilfood.co.kr/customer/inquiry","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_59","biz":"hanjin","industry":"식품/음료","name":"태림에프웰","origName":"(주)태림에프웰","url":"https://taelimfwell.com/","emails":[],"phone":"","inquiryUrl":"https://taelimfwell.com/bbs/write.php?bo_table=cooperate","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_60","biz":"hanjin","industry":"식품/음료","name":"삼진식품","origName":"삼진식품","url":"https://samjinfoods.com/","emails":["help@samjinfoods.com"],"phone":"","inquiryUrl":"https://samjinfoods.com/community/contact/","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_61","biz":"hanjin","industry":"식품/음료","name":"서흥헬스케어","origName":"(주)서흥헬스케어","url":"https://www.suheunghealthcare.com/","emails":[],"phone":"","inquiryUrl":"https://www.suheunghealthcare.com/bbs/write.php?bo_table=contact_new","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_63","biz":"hanjin","industry":"식품/음료","name":"국제제과","origName":"국제제과(주)","url":"http://www.melland.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_64","biz":"hanjin","industry":"식품/음료","name":"상신종합식품","origName":"(주)상신종합식품","url":"https://ss-food.com/","emails":[],"phone":"","inquiryUrl":"https://ss-food.com/page/customer/alliance.php","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_65","biz":"hanjin","industry":"식품/음료","name":"우일수산","origName":"우일수산(주)","url":"http://www.wooilfood.co.kr/","emails":["wooilfood@wooilfood.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_66","biz":"hanjin","industry":"식품/음료","name":"푸르온","origName":"(주)푸르온","url":"https://mandooshop.co.kr/","emails":["pruonfng@gmail.com"],"phone":"","inquiryUrl":"https://mandooshop.co.kr/board/product/list.html?board_no=6","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_67","biz":"hanjin","industry":"식품/음료","name":"백제","origName":"농업회사법인(주)백제","url":"https://baekjemuseum.seoul.go.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_68","biz":"hanjin","industry":"식품/음료","name":"대오","origName":"주식회사 대오","url":"http://daeofood.com/","emails":["daeo001@naver.com"],"phone":"","inquiryUrl":"http://daeofood.com/subpage.php?sd=1&sc=1_2","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_69","biz":"hanjin","industry":"식품/음료","name":"삼해상사","origName":"삼해상사(주) 김포공장","url":"http://samhae4929.cafe24.com/","emails":["webmaster@samhae.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_70","biz":"hanjin","industry":"식품/음료","name":"취영루","origName":"㈜취영루","url":"http://cyr.co.kr/","emails":["cyr-manager@naver.com"],"phone":"","inquiryUrl":"http://cyr.co.kr/?page_id=8161","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_71","biz":"hanjin","industry":"식품/음료","name":"신라명과","origName":"(주)신라명과","url":"https://www.shillabakery.com/","emails":["shillasp@bakery.kr"],"phone":"","inquiryUrl":"https://www.shillabakery.com/%EA%B3%A0%EA%B0%9D%EC%A7%80%EC%9B%90/b2b-consultation/","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_72","biz":"hanjin","industry":"식품/음료","name":"한결엘에스","origName":"(주)한결엘에스","url":"http://www.hangyulls.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_73","biz":"hanjin","industry":"식품/음료","name":"한성식품","origName":"(주)한성식품","url":"https://www.hskimchi.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_74","biz":"hanjin","industry":"식품/음료","name":"금화식품","origName":"금화식품(주) 보령공장","url":"https://chickenfarmers.kr/","emails":["guswhd7894@naver.com","franchise@kumhwa.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_75","biz":"hanjin","industry":"식품/음료","name":"논산계룡축산업협동조합","origName":"논산계룡축산업협동조합 축산물유통센터","url":"https://bloomjda.net/","emails":["bloomjda@bloomjda.net"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_76","biz":"hanjin","industry":"식품/음료","name":"이가자연면","origName":"(주)이가자연면","url":"https://igamall.co.kr/","emails":["igamall@igan.co.kr"],"phone":"","inquiryUrl":"https://igamall.co.kr/board/consult/list.html?board_no=9","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_77","biz":"hanjin","industry":"식품/음료","name":"신송식품","origName":"신송식품(주)","url":"https://www.singsongfood.com/","emails":["masterss@singsong.co.kr"],"phone":"","inquiryUrl":"https://www.singsongfood.com/sub/sub04_03.php","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_78","biz":"hanjin","industry":"식품/음료","name":"그린","origName":"(주)그린","url":"https://griin.com/","emails":["contact@griin.com"],"phone":"","inquiryUrl":"https://griin.com/contact","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_79","biz":"hanjin","industry":"식품/음료","name":"대웅","origName":"(주)대웅","url":"https://www.dwfoods.kr/","emails":["daewoong9@gmail.com"],"phone":"","inquiryUrl":"https://www.dwfoods.kr/bbs/write.php?bo_table=online_01","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_80","biz":"hanjin","industry":"식품/음료","name":"진미식품","origName":"(주)진미식품","url":"http://www.jinmifoods.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.jinmifoods.co.kr/bbs/content.php?co_id=sub1_6","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_83","biz":"hanjin","industry":"식품/음료","name":"뉴엘팜","origName":"주식회사 뉴엘팜","url":"https://www.dhnp.co.kr/","emails":["webmaster@dhnp.co.kr"],"phone":"","inquiryUrl":"https://www.dhnp.co.kr/contact.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_84","biz":"hanjin","industry":"식품/음료","name":"정원푸드","origName":"주식회사 정원푸드","url":"https://jungwonfood.kr/","emails":["contact@jungwonfood.com"],"phone":"","inquiryUrl":"https://jungwonfood.kr/contact.html","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_85","biz":"hanjin","industry":"식품/음료","name":"덕산식품","origName":"(주)덕산식품","url":"http://www.duksanfood.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.duksanfood.co.kr/community/online01","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_87","biz":"hanjin","industry":"식품/음료","name":"감동란","origName":"(주)감동란","url":"https://www.maruegg.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.maruegg.co.kr/sub61.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_88","biz":"hanjin","industry":"식품/음료","name":"내담에프앤비","origName":"(주)내담에프앤비","url":"https://www.pillyze.com/","emails":["support@pillyze.com","cs-reply@amazon.com","googlekrsupport@google.com"],"phone":"","inquiryUrl":"https://www.pillyze.com/etc/partnership","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_90","biz":"hanjin","industry":"식품/음료","name":"대선제분","origName":"대선제분(주)","url":"https://www.daesunfm.co.kr/","emails":["eunhae@daesunfm.co.kr"],"phone":"","inquiryUrl":"https://www.daesunfm.co.kr/kr/cs/online.asp?board_name=TBL_KR_ONLINE","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_91","biz":"hanjin","industry":"식품/음료","name":"부송화학","origName":"부송화학(주)","url":"https://bioinorg.snu.ac.kr/","emails":[],"phone":"","inquiryUrl":"https://bioinorg.snu.ac.kr/contact-me","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_92","biz":"hanjin","industry":"식품/음료","name":"광천김","origName":"주식회사 광천김 제2공장","url":"https://www.kckim.com/","emails":["dean4682@kckim.com","shoka465@kckim.com"],"phone":"","inquiryUrl":"https://www.kckim.com/contact-us/","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_93","biz":"hanjin","industry":"식품/음료","name":"서울장수","origName":"서울장수(주)","url":"https://koreawine.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_94","biz":"hanjin","industry":"식품/음료","name":"미락훼미리","origName":"(주)미락훼미리","url":"https://www.mychef.kr/","emails":["mkt@mychef.kr","mychef_it@mychef.kr"],"phone":"","inquiryUrl":"https://www.mychef.kr/partnership","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_95","biz":"hanjin","industry":"식품/음료","name":"자연그대로컴퍼니","origName":"자연그대로컴퍼니(주)","url":"https://infresh.kr/","emails":["infresh_cs@infresh.kr","infresh_official@naver.com","infreshkorea@gmail.com"],"phone":"","inquiryUrl":"https://www.infresh.kr/board/%EB%8C%80%EB%9F%89%EA%B5%AC%EB%A7%A4/3001/","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_96","biz":"hanjin","industry":"식품/음료","name":"빔보큐에스알코리아","origName":"빔보큐에스알코리아 주식회사","url":"https://jasoseol.com/","emails":[],"phone":"","inquiryUrl":"https://jasoseol.com/search?businessTypes=big_business&dutyGroupIds=96%2C194%2C195%2C196%2C197%2C198%2C199%2C200%2C201","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_97","biz":"hanjin","industry":"식품/음료","name":"신양","origName":"(주)신양 포승지점","url":"http://www.sylc.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.sylc.co.kr/page/s0301.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_98","biz":"hanjin","industry":"식품/음료","name":"아하식품","origName":"(주)아하식품","url":"https://papasplate.com/","emails":["hanseul@ahafood.co.kr"],"phone":"","inquiryUrl":"https://papasplate.com/board/product/list.html?board_no=6","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_99","biz":"hanjin","industry":"식품/음료","name":"꽃샘식품","origName":"(주)꽃샘식품","url":"http://ksfs.co.kr/","emails":["ysh2008@ksfs.co.kr"],"phone":"","inquiryUrl":"http://ksfs.co.kr/bbs/qalist.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_100","biz":"hanjin","industry":"식품/음료","name":"남부미트","origName":"(주)남부미트","url":"https://www.nbmt.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_101","biz":"hanjin","industry":"식품/음료","name":"선농종합식품","origName":"선농종합식품(주)","url":"https://www.foodspring.co.kr/","emails":["info@foodspring.co.kr","biz_partner@marketboro.com"],"phone":"","inquiryUrl":"https://www.foodspring.co.kr/plan/detail/781","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_102","biz":"hanjin","industry":"식품/음료","name":"저스트그린","origName":"농업회사법인(주)저스트그린","url":"https://justgreen.co.kr/","emails":["sales@justgreen.co.kr","mail@justgreen.co.kr"],"phone":"","inquiryUrl":"https://justgreen.co.kr/contact","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_103","biz":"hanjin","industry":"식품/음료","name":"로뎀푸드","origName":"(주)로뎀푸드","url":"https://rodemfood-kor.imweb.me/","emails":["admin@rodemfood.com"],"phone":"","inquiryUrl":"https://rodemfood-kor.imweb.me/41","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_104","biz":"hanjin","industry":"식품/음료","name":"비에이치푸드케어","origName":"비에이치푸드케어(주)","url":"https://www.bhfoodcare.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_105","biz":"hanjin","industry":"식품/음료","name":"금강비앤에프","origName":"(주)금강비앤에프","url":"http://keumkangbnf.com/","emails":["info.keumkang@gmail.com","kkbnf.order@gmail.com"],"phone":"","inquiryUrl":"http://keumkangbnf.com/en/contact-us-4/","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_106","biz":"hanjin","industry":"식품/음료","name":"혜인식품","origName":"(주)혜인식품","url":"https://www.haeindam.com/","emails":["qc@haeinn.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_107","biz":"hanjin","industry":"식품/음료","name":"대천맛김","origName":"대천맛김 주식회사","url":"https://chamkim.com/","emails":["hotel2255@hanmail.net"],"phone":"","inquiryUrl":"https://chamkim.com/support/inquiry","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_108","biz":"hanjin","industry":"식품/음료","name":"와이제이푸드","origName":"농업회사법인(주)와이제이푸드","url":"http://yjfood.co.kr/","emails":["yjf4300@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_109","biz":"hanjin","industry":"식품/음료","name":"영미산업","origName":"영미산업(주)","url":"https://www.ymfoodmall.com/","emails":["hiy1027@ymfood.com"],"phone":"","inquiryUrl":"https://www.ymfoodmall.com/board/list.php?bdId=Questions","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_110","biz":"hanjin","industry":"식품/음료","name":"데코리아제과","origName":"데코리아제과(주)","url":"https://decoriaconf.co.kr/","emails":["info@decoriaconf.co.kr"],"phone":"","inquiryUrl":"https://decoriaconf.co.kr/Partner","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_111","biz":"hanjin","industry":"식품/음료","name":"이앤에스","origName":"이앤에스(주)","url":"https://enscorp.co.kr/","emails":["ens@ens7852.mycafe24.com"],"phone":"","inquiryUrl":"https://enscorp.co.kr/oem-odm-contact/","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_112","biz":"hanjin","industry":"식품/음료","name":"청원오가닉","origName":"(주)청원오가닉","url":"http://m.purushop.firstmall.kr/","emails":["online_biz@nsgtl.co.kr"],"phone":"","inquiryUrl":"http://m.purushop.firstmall.kr/board/?id=goods_qna","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_113","biz":"hanjin","industry":"식품/음료","name":"진로발효","origName":"(주)진로발효","url":"http://www.jrdcl.com/","emails":["jrdcl@jrdcl.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_115","biz":"hanjin","industry":"제지/포장/인쇄","name":"양지사","origName":"(주)양지사","url":"https://yangjisa.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_116","biz":"hanjin","industry":"제지/포장/인쇄","name":"깨끗한나라","origName":"깨끗한나라(주)","url":"http://jjclean.inspi.kr/","emails":[],"phone":"","inquiryUrl":"http://jjclean.inspi.kr/bbs_list.php?tb=board_mini_board_5552&id=jjclean?mobile=off","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_117","biz":"hanjin","industry":"제지/포장/인쇄","name":"한솔제지","origName":"한솔제지(주)장항공장","url":"https://mizecore-hansol.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_118","biz":"hanjin","industry":"제지/포장/인쇄","name":"롯데인프라셀","origName":"롯데인프라셀(주)안산공장","url":"https://www.lotteenergymaterials.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_119","biz":"hanjin","industry":"제지/포장/인쇄","name":"대원화성","origName":"대원화성(주)","url":"http://www.daewon21.co.kr/","emails":["webjeck@hotmail.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_120","biz":"hanjin","industry":"제지/포장/인쇄","name":"태림포장","origName":"태림포장(주)","url":"https://www.tailim.com/","emails":[],"phone":"","inquiryUrl":"https://www.tailim.com/customer/inquiry.php","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_121","biz":"hanjin","industry":"제지/포장/인쇄","name":"부국티엔씨","origName":"부국티엔씨(주)","url":"https://www.bookuktnc.com/","emails":["sar78@bookuktnc.com"],"phone":"","inquiryUrl":"https://www.bookuktnc.com/archive/cs","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_122","biz":"hanjin","industry":"제지/포장/인쇄","name":"모닝글로리","origName":"(주)모닝글로리","url":"http://www.morningglory.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_123","biz":"hanjin","industry":"제지/포장/인쇄","name":"나우스","origName":"주식회사 나우스","url":"http://nauswork.godohosting.com/","emails":[],"phone":"","inquiryUrl":"http://nauswork.godohosting.com/company/c4-1.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_124","biz":"hanjin","industry":"제지/포장/인쇄","name":"제일산업","origName":"제일산업(주)","url":"https://www.cheilacc.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.cheilacc.co.kr/sub/sub4_5.php","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_127","biz":"hanjin","industry":"제지/포장/인쇄","name":"종이나라","origName":"주식회사 종이나라","url":"https://www.jongienara.co.kr/","emails":["webmaster@jongienara.co.kr"],"phone":"","inquiryUrl":"https://www.jongienara.co.kr/board/inquiry","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_128","biz":"hanjin","industry":"제지/포장/인쇄","name":"삼보팩","origName":"(주)삼보팩","url":"http://www.sambopack.com/","emails":["info@sambopack.com"],"phone":"","inquiryUrl":"http://sambopack.com/bbs/content.php?co_id=question","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_129","biz":"hanjin","industry":"제지/포장/인쇄","name":"대한제지","origName":"대한제지(주)","url":"https://www.daehanpaper.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_130","biz":"hanjin","industry":"제지/포장/인쇄","name":"대림제지","origName":"(주)대림제지","url":"https://www.daelimpaper.co.kr/","emails":["c10040202@naver.com","it@daelimpaper.co.kr"],"phone":"","inquiryUrl":"https://www.daelimpaper.co.kr/%EC%A0%9C%ED%92%88%EB%AC%B8%EC%9D%98","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_131","biz":"hanjin","industry":"제지/포장/인쇄","name":"동광","origName":"주식회사 동광","url":"https://donggwang.net/","emails":["dg@donggwang.net"],"phone":"","inquiryUrl":"https://donggwang.net/sub5_2","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_132","biz":"hanjin","industry":"제지/포장/인쇄","name":"한국조폐공사","origName":"한국조폐공사 제지본부","url":"https://komsco.nhi.go.kr/","emails":[],"phone":"","inquiryUrl":"https://komsco.nhi.go.kr/helpdesk/guide/hlpGuide.do;jsessionid=8DcMHmECU2O5EotfQ274fdNN.node211","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_133","biz":"hanjin","industry":"제지/포장/인쇄","name":"삼화제지","origName":"삼화제지(주)","url":"https://samwhapaper.com/","emails":[],"phone":"","inquiryUrl":"https://samwhapaper.com/contactus/inquiry","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_135","biz":"hanjin","industry":"제지/포장/인쇄","name":"삼보판지","origName":"(주)삼보판지","url":"https://isambo.com/","emails":[],"phone":"","inquiryUrl":"https://isambo.com/81","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_136","biz":"hanjin","industry":"제지/포장/인쇄","name":"남현","origName":"유한회사 남현","url":"https://namhyun-kimchi.com/","emails":["manzz8317@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_137","biz":"hanjin","industry":"제지/포장/인쇄","name":"송운사","origName":"(주)송운사 1공장","url":"https://www.songunsa.com/","emails":["sales@songunsa.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_138","biz":"hanjin","industry":"제지/포장/인쇄","name":"신대한판지","origName":"신대한판지(주)","url":"http://www.dygroup.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.dygroup.co.kr/?page_id=2339","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_139","biz":"hanjin","industry":"제지/포장/인쇄","name":"유진판지","origName":"유진판지(주)","url":"https://www.yujinpanji.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.yujinpanji.co.kr/sub/sub4_5.php","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_140","biz":"hanjin","industry":"제지/포장/인쇄","name":"동아출판","origName":"동아출판(주)","url":"https://www.bookdonga.com/","emails":["service@dong-a.com"],"phone":"","inquiryUrl":"https://www.bookdonga.com/customer/qna_form.donga","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_141","biz":"hanjin","industry":"제지/포장/인쇄","name":"대원","origName":"유한회사 대원","url":"https://www.daewonshop.com/","emails":["cs@daewonmedia.com","jw@daewonmedia.com"],"phone":"","inquiryUrl":"https://www.daewonshop.com/my/inquiry","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_142","biz":"hanjin","industry":"제지/포장/인쇄","name":"아세아제지","origName":"아세아제지(주)","url":"https://asiapaper.career.greetinghr.com/","emails":["recruit@asiapaper.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_143","biz":"hanjin","industry":"제지/포장/인쇄","name":"고려제지","origName":"(주)고려제지","url":"https://koreapaper.co.kr/","emails":["webmaster@koreapaper.co.kr"],"phone":"","inquiryUrl":"https://koreapaper.co.kr/37","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_144","biz":"hanjin","industry":"제지/포장/인쇄","name":"광신판지","origName":"(주)광신판지","url":"http://www.dygroup.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.dygroup.co.kr/?page_id=2339","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_145","biz":"hanjin","industry":"제지/포장/인쇄","name":"신한벽지","origName":"신한벽지(주)","url":"http://www.sinhanbj.com/","emails":["master@adw.co.kr"],"phone":"","inquiryUrl":"http://www.sinhanbj.com/html/sub5.html?db=qna&id=9787&type=read","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_146","biz":"hanjin","industry":"제지/포장/인쇄","name":"블루산업개발","origName":"블루산업개발(주)","url":"http://www.khblue.com/","emails":[],"phone":"","inquiryUrl":"http://www.khblue.com/inquiry/write","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_148","biz":"hanjin","industry":"제지/포장/인쇄","name":"나투라페이퍼","origName":"나투라페이퍼(주)","url":"https://www.papercorea.co.kr/","emails":["webmaster@papercorea.co.kr","jjunssum@papercorea.co.kr","ljh4977@papercorea.co.kr"],"phone":"","inquiryUrl":"https://www.papercorea.co.kr/sub7/sub2.html?smenu=sub7&stitle=subtitle7_2","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_149","biz":"hanjin","industry":"제지/포장/인쇄","name":"현진제업","origName":"현진제업(주)","url":"http://www.hyunjin.co.kr/","emails":["webmaster@papercups.co.kr","webmaster-m@papercups.co.kr","papercups@papercups.co.kr"],"phone":"","inquiryUrl":"http://www.hyunjin.co.kr/?param=contact_enquiries","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_151","biz":"hanjin","industry":"제지/포장/인쇄","name":"한국수출포장공업","origName":"한국수출포장공업(주)","url":"http://www.keppack.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_152","biz":"hanjin","industry":"제지/포장/인쇄","name":"서울벽지","origName":"(주)서울벽지","url":"https://www.seoulwallpaper.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.seoulwallpaper.co.kr/customer_service/inquiry/write/board_list.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_153","biz":"hanjin","industry":"제지/포장/인쇄","name":"동서","origName":"(주)동서","url":"https://www.dongsuh.com/","emails":[],"phone":"","inquiryUrl":"https://www.dongsuh.com/kor/company/location.asp","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_156","biz":"hanjin","industry":"제지/포장/인쇄","name":"신대양제지","origName":"신대양제지(주)","url":"http://www.dygroup.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.dygroup.co.kr/?page_id=2339","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_157","biz":"hanjin","industry":"제지/포장/인쇄","name":"보우테이프","origName":"(주)보우테이프","url":"https://bowtape.com/","emails":["support@bowtape.com","bowtape@bowtape.com","bowchina@bowtape.com"],"phone":"","inquiryUrl":"https://bowtape.com/Support","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_158","biz":"hanjin","industry":"제지/포장/인쇄","name":"에스아이지패키징코리아","origName":"에스아이지패키징코리아주식회사","url":"https://www.kopast.or.kr/","emails":["kopast2021@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_159","biz":"hanjin","industry":"제지/포장/인쇄","name":"우먼패키지","origName":"(주) 우먼패키지","url":"https://www.wmpack.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_160","biz":"hanjin","industry":"제지/포장/인쇄","name":"동진판지","origName":"(주)동진판지","url":"https://www.dongjinpaper.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_161","biz":"hanjin","industry":"제지/포장/인쇄","name":"삼화판지","origName":"(주)삼화판지","url":"https://www.isambo-sh.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_162","biz":"hanjin","industry":"제지/포장/인쇄","name":"대양제지공업","origName":"대양제지공업(주)","url":"http://www.dygroup.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.dygroup.co.kr/?page_id=2339","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_163","biz":"hanjin","industry":"제지/포장/인쇄","name":"타라티피에스","origName":"(주)타라티피에스","url":"https://www.taratps.com/","emails":["info@taratps.com","u003einfo@taratps.com","tara_online@taragrp.co.kr"],"phone":"","inquiryUrl":"https://www.taratps.com/ask-us/","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_165","biz":"hanjin","industry":"제지/포장/인쇄","name":"개나리벽지","origName":"개나리벽지(주)","url":"http://hyunil.e-web.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_166","biz":"hanjin","industry":"제지/포장/인쇄","name":"신안포장산업","origName":"신안포장산업(주)","url":"https://www.shinanpnt.com/","emails":[],"phone":"","inquiryUrl":"https://www.shinanpnt.com/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_167","biz":"hanjin","industry":"제지/포장/인쇄","name":"태림페이퍼","origName":"태림페이퍼(주)","url":"https://www.tailimpaper.com/","emails":[],"phone":"","inquiryUrl":"https://www.tailimpaper.com/customer/qna.php","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_168","biz":"hanjin","industry":"제지/포장/인쇄","name":"재능인쇄","origName":"(주)재능인쇄","url":"https://www.jeiprinting.com/","emails":["jei-printing@jeigroup.com"],"phone":"","inquiryUrl":"https://www.jeiprinting.com/support/contact","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_169","biz":"hanjin","industry":"제지/포장/인쇄","name":"삼륭물산","origName":"삼륭물산(주)","url":"http://www.srpack.com/","emails":["wood@kyeongin.com"],"phone":"","inquiryUrl":"http://www.srpack.com/bbs/write.php?bo_table=mailform","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_170","biz":"hanjin","industry":"제지/포장/인쇄","name":"한국팩키지","origName":"(주)한국팩키지","url":"https://www.hkpak.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.hkpak.co.kr/bbs/write.php?bo_table=m06_02","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_171","biz":"hanjin","industry":"제지/포장/인쇄","name":"좋은상자","origName":"(주)좋은상자","url":"https://www.goodpackage.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.goodpackage.co.kr/inquiry/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_172","biz":"hanjin","industry":"화학/소재/플라스틱","name":"한국타이어앤테크놀로지","origName":"한국타이어앤테크놀로지(주)","url":"https://www.hktechnojo.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_173","biz":"hanjin","industry":"화학/소재/플라스틱","name":"율촌화학","origName":"율촌화학(주) 전자소재공장","url":"https://www.youlchon.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_174","biz":"hanjin","industry":"화학/소재/플라스틱","name":"베르상스퍼시픽","origName":"(주)베르상스퍼시픽","url":"http://www.bluebizlab.co.kr/","emails":["bizinfo@bluebizlab.co.kr","careers@bluebizlab.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_175","biz":"hanjin","industry":"화학/소재/플라스틱","name":"오타종패키징퍼시픽","origName":"(주)오타종패키징퍼시픽","url":"https://www.autajon.com/","emails":[],"phone":"","inquiryUrl":"https://www.autajon.com/kr/contact/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_176","biz":"hanjin","industry":"화학/소재/플라스틱","name":"에스케이마이크로웍스","origName":"에스케이마이크로웍스 주식회사","url":"https://sol.micro-works.kr/","emails":["pla@m-wks.com","cybercid@spo.go.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_177","biz":"hanjin","industry":"화학/소재/플라스틱","name":"더블유스코프코리아","origName":"더블유스코프코리아(주)","url":"https://zurigo.kr/","emails":["hi@wej.co.kr"],"phone":"","inquiryUrl":"https://zurigo.kr/inquiry","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_179","biz":"hanjin","industry":"화학/소재/플라스틱","name":"일신하이폴리","origName":"일신하이폴리(주)","url":"http://www.ghouse.kr/","emails":[],"phone":"","inquiryUrl":"http://www.ghouse.kr/bbs/write.php?bo_table=service&sca=%EC%82%B0%EC%97%85%EC%9A%A9","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_180","biz":"hanjin","industry":"화학/소재/플라스틱","name":"태성산업","origName":"(주)태성산업","url":"http://www.onsesang.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_182","biz":"hanjin","industry":"화학/소재/플라스틱","name":"스타플렉스","origName":"(주)스타플렉스","url":"http://f-market.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_183","biz":"hanjin","industry":"화학/소재/플라스틱","name":"서일","origName":"(주)서일","url":"http://www.sicast.co.kr/","emails":["sicasting@sicasting.com","sicast5333@sicasting.com","jimetalss@hanmail.net"],"phone":"","inquiryUrl":"http://www.sicast.co.kr/?doc=sub_05","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_184","biz":"hanjin","industry":"화학/소재/플라스틱","name":"청호나이스","origName":"청호나이스(주)","url":"https://www.chungho.com/","emails":["b2b@chungho.com"],"phone":"","inquiryUrl":"https://www.chungho.com/customer/companies","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_185","biz":"hanjin","industry":"화학/소재/플라스틱","name":"화승케미칼","origName":"(주)화승케미칼 아산공장","url":"http://www.hschm.co.kr/","emails":["webmaster@hschway.co.kr"],"phone":"","inquiryUrl":"http://www.hschm.co.kr/board/list.php?bdId=qnna","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_186","biz":"hanjin","industry":"화학/소재/플라스틱","name":"케이디에프","origName":"(주)케이디에프","url":"https://www.ikdf.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.ikdf.co.kr/support/quote/","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_188","biz":"hanjin","industry":"화학/소재/플라스틱","name":"연희","origName":"주식회사 연희","url":"https://yonhi.sen.ms.kr/","emails":[],"phone":"","inquiryUrl":"https://yonhi.sen.ms.kr/91802/subMenu.do","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_189","biz":"hanjin","industry":"화학/소재/플라스틱","name":"케이씨씨글라스","origName":"(주)케이씨씨글라스 아산공장","url":"https://www.tradingmain.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_190","biz":"hanjin","industry":"화학/소재/플라스틱","name":"탭코리아","origName":"(주)탭코리아","url":"https://www.tapkorea.kr/","emails":["sales@tapkorea.net","abcdef@email.com"],"phone":"","inquiryUrl":"https://www.tapkorea.kr/?p=18","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_191","biz":"hanjin","industry":"화학/소재/플라스틱","name":"신도산업","origName":"신도산업(주)","url":"https://www.moosago.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_192","biz":"hanjin","industry":"화학/소재/플라스틱","name":"파커스","origName":"(주)파커스 2공장","url":"https://pakers.co.kr/","emails":[],"phone":"","inquiryUrl":"https://pakers.co.kr/layout/subpage/contact.html","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_193","biz":"hanjin","industry":"화학/소재/플라스틱","name":"우성플라테크","origName":"(주)우성플라테크","url":"https://www.wspkg.com/","emails":["ws987@wspkg.com"],"phone":"","inquiryUrl":"https://www.wspkg.com/consult/consult/index.jsp","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_195","biz":"hanjin","industry":"화학/소재/플라스틱","name":"희성폴리머","origName":"희성폴리머(주)","url":"https://www.hspd.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.hspd.co.kr/6_customer/sub01.html","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_196","biz":"hanjin","industry":"화학/소재/플라스틱","name":"헨켈코리아","origName":"헨켈코리아(유)오토모티브지점","url":"https://www.henkelconsumerbrand.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_197","biz":"hanjin","industry":"화학/소재/플라스틱","name":"광성텍","origName":"(주)광성텍","url":"http://www.ksroll.co.kr/","emails":["rogt@kwangsungtech.com"],"phone":"","inquiryUrl":"http://www.ksroll.co.kr/main.php?mm=s54","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_198","biz":"hanjin","industry":"화학/소재/플라스틱","name":"국도화학","origName":"국도화학(주)","url":"https://www.kukdo.com/","emails":["sales1@kukdo.com","sales2@kukdo.com","hardenerbiz@kukdo.com"],"phone":"","inquiryUrl":"https://www.kukdo.com/etc/inquiry.do","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_199","biz":"hanjin","industry":"화학/소재/플라스틱","name":"원지","origName":"(주)원지","url":"https://wonjiindustry.co.kr/","emails":["cwy850ci@naver.com"],"phone":"","inquiryUrl":"https://wonjiindustry.co.kr/inquiry","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_200","biz":"hanjin","industry":"화학/소재/플라스틱","name":"한국바스프","origName":"한국바스프(주)","url":"http://ysbasfnodong.or.kr/","emails":[],"phone":"","inquiryUrl":"http://ysbasfnodong.or.kr/bbs/qalist.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_201","biz":"hanjin","industry":"화학/소재/플라스틱","name":"송학장갑","origName":"송학장갑 주식회사","url":"https://yesclover1.co.kr/","emails":["yesclover7@hanmail.net"],"phone":"","inquiryUrl":"https://yesclover1.co.kr/board/free/list.html?board_no=3","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_203","biz":"hanjin","industry":"화학/소재/플라스틱","name":"신호인더스트리","origName":"(주)신호인더스트리","url":"https://www.shinhodecor.com/","emails":["info@shinhodecor.com"],"phone":"","inquiryUrl":"https://www.shinhodecor.com/sub/customer02.php?PHPSESSID=aca038f90ff45fb608ce619a073e5e69","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_204","biz":"hanjin","industry":"화학/소재/플라스틱","name":"태성전장","origName":"태성전장(주)","url":"http://www.tecstar.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_205","biz":"hanjin","industry":"화학/소재/플라스틱","name":"국보화학","origName":"(주)국보화학","url":"http://www.kbchem.com/","emails":["kboptics@kboptics.co.kr","kookbochem@kbchem.com"],"phone":"","inquiryUrl":"http://www.kbchem.com/lmth/07_cust/cust03.php","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_206","biz":"hanjin","industry":"화학/소재/플라스틱","name":"위스컴","origName":"(주)위스컴","url":"http://www.wiscom.co.kr/","emails":["webmaster@wiscom.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_207","biz":"hanjin","industry":"화학/소재/플라스틱","name":"상진기업","origName":"상진기업(주)","url":"http://sangjinltd.co.kr/","emails":[],"phone":"","inquiryUrl":"http://sangjinltd.co.kr/inquiry/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_208","biz":"hanjin","industry":"화학/소재/플라스틱","name":"케이팩","origName":"(주)케이팩","url":"https://www.ekpack.com/","emails":["kpack@ekpack.com"],"phone":"","inquiryUrl":"https://www.ekpack.com/page/inq.php","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_209","biz":"hanjin","industry":"화학/소재/플라스틱","name":"탱크마스타","origName":"(주)탱크마스타 제2공장","url":"https://www.tankmaster.co.kr/","emails":["tminc@hanmail.net"],"phone":"","inquiryUrl":"https://www.tankmaster.co.kr/%EA%B3%A0%EA%B0%9D%EC%A7%80%EC%9B%90","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_210","biz":"hanjin","industry":"화학/소재/플라스틱","name":"하나로샤시","origName":"(주)하나로샤시","url":"http://www.hanarosash.co.kr/","emails":["hanarosash@hanmail.net"],"phone":"","inquiryUrl":"http://www.hanarosash.co.kr/bbs/board.php?bo_table=in","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_211","biz":"hanjin","industry":"화학/소재/플라스틱","name":"대양공업","origName":"(주)대양공업","url":"https://www.grommet.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.grommet.co.kr/bbs/partner.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_212","biz":"hanjin","industry":"화학/소재/플라스틱","name":"광산","origName":"(주)광산","url":"https://www.gwangsan.go.kr/","emails":["choju90@korea.kr"],"phone":"","inquiryUrl":"https://www.gwangsan.go.kr/contentsView.do?pageId=www124","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_213","biz":"hanjin","industry":"화학/소재/플라스틱","name":"금성실업","origName":"금성실업(주)","url":"http://www.daewoncable.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_214","biz":"hanjin","industry":"화학/소재/플라스틱","name":"씨밀렉스코리아","origName":"(주)씨밀렉스코리아","url":"http://cimelatr7684.godomall.com/","emails":["cimelaxkorea@cimelax.com"],"phone":"","inquiryUrl":"http://cimelatr7684.godomall.com/goods/goods_view.php?goodsNo=1000000412&mtn=1%5E%7C%5EWEEKLY+BEST%5E%7C%5En","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_215","biz":"hanjin","industry":"화장품/생활용품","name":"씨앤씨인터내셔널","origName":"(주)씨앤씨인터내셔널","url":"https://cnccosmetic.com/","emails":[],"phone":"","inquiryUrl":"https://cnccosmetic.com/ko/contact","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_216","biz":"hanjin","industry":"화장품/생활용품","name":"유한킴벌리","origName":"유한킴벌리(주)","url":"https://www.ykprofessional.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.ykprofessional.co.kr/CS/ProductCounsel","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_217","biz":"hanjin","industry":"화장품/생활용품","name":"애경산업","origName":"애경산업(주)","url":"https://www.loveandrespect.co.kr/","emails":["musign@musign.net"],"phone":"","inquiryUrl":"https://www.loveandrespect.co.kr/cs_consult","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_218","biz":"hanjin","industry":"화장품/생활용품","name":"한국화장품제조","origName":"(주)한국화장품제조","url":"https://nutriadvisor.co.kr/","emails":["help@nutriadvisor.co.kr"],"phone":"","inquiryUrl":"https://nutriadvisor.co.kr/roma/inquiry/index.html","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_219","biz":"hanjin","industry":"화장품/생활용품","name":"씨엔에프","origName":"주식회사 씨엔에프","url":"https://www.cnfcos.com/","emails":["cn1996@cnfcos.com"],"phone":"","inquiryUrl":"https://www.cnfcos.com/?module=Inquiry&action=SiteInquiry&sMode=INSERT_FORM&iInquiryNo=1","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_220","biz":"hanjin","industry":"화장품/생활용품","name":"코스메카코리아","origName":"(주)코스메카코리아","url":"http://www.cosmecca-esg.com/","emails":["saza1978@cosmecca.com"],"phone":"","inquiryUrl":"http://www.cosmecca-esg.com/development_consultation","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_221","biz":"hanjin","industry":"화장품/생활용품","name":"코리아나화장품","origName":"(주)코리아나화장품","url":"http://www.coreanabio.co.kr/","emails":["coreanabio@coreanabio.co.kr","ych76@biocos.co.kr"],"phone":"","inquiryUrl":"http://www.coreanabio.co.kr/m53.php","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_223","biz":"hanjin","industry":"화장품/생활용품","name":"코스맥스","origName":"코스맥스(주)평택2공장","url":"https://www.cosmaxneo.com/","emails":[],"phone":"","inquiryUrl":"https://www.cosmaxneo.com/contact/office.jsp","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_224","biz":"hanjin","industry":"화장품/생활용품","name":"네오팜","origName":"(주)네오팜","url":"https://www.neo-farm.co.kr/","emails":["lifevalue@naver.com"],"phone":"","inquiryUrl":"https://www.neo-farm.co.kr/front/php/b/board_list.php?board_no=1002","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_225","biz":"hanjin","industry":"화장품/생활용품","name":"아이큐어","origName":"아이큐어(주)","url":"https://icure.cafe24.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_226","biz":"hanjin","industry":"화장품/생활용품","name":"켄뷰코리아","origName":"켄뷰코리아(주)","url":"https://www.neutrogena.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_227","biz":"hanjin","industry":"화장품/생활용품","name":"리베코스","origName":"(주)리베코스","url":"http://www.liebecos.com/","emails":["duoyan@saenggreen.com","kyd7802@gmail.com"],"phone":"","inquiryUrl":"http://www.liebecos.com/bbs/write.php?bo_table=consult","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_228","biz":"hanjin","industry":"화장품/생활용품","name":"삼정펄프","origName":"삼정펄프(주)","url":"https://sjpulp.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_229","biz":"hanjin","industry":"화장품/생활용품","name":"한국콜마","origName":"한국콜마(주)부천지점","url":"https://www.kolmar.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.kolmar.co.kr/ko/tour-inquiry","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_230","biz":"hanjin","industry":"화장품/생활용품","name":"지에스켐","origName":"(주)지에스켐","url":"http://gschem.com/","emails":["wyjung@drcc.co.kr","gsmg@drcc.co.kr"],"phone":"","inquiryUrl":"http://gschem.com/?page_id=15","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_231","biz":"hanjin","industry":"화장품/생활용품","name":"씨엔티드림","origName":"(주)씨엔티드림","url":"https://cntdream.com/","emails":["help@liquid-themes.com","sales@ctd.co.kr","info@ctd.co.kr"],"phone":"","inquiryUrl":"https://cntdream.com/contact-us/","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_232","biz":"hanjin","industry":"화장품/생활용품","name":"일진코스메틱","origName":"(주)일진코스메틱","url":"https://iljincosmetics.co.kr/","emails":["help@iljincosmetics.co.kr","iljinco123@gmail.com"],"phone":"","inquiryUrl":"https://iljincosmetics.co.kr/105","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_233","biz":"hanjin","industry":"화장품/생활용품","name":"라피끄","origName":"(주)라피끄","url":"https://rafiqcosmetics.com/","emails":["sales@rafiqcosmetics.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_235","biz":"hanjin","industry":"화장품/생활용품","name":"더스킨스","origName":"(주)더스킨스","url":"https://www.justwatch.com/","emails":["privacy@justwatch.com","u003eprivacy@justwatch.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_236","biz":"hanjin","industry":"화장품/생활용품","name":"세화피앤씨","origName":"(주)세화피앤씨","url":"http://shehwa.co.kr/","emails":["qc@shehwa.co.kr","bckoo@sewhatrade.com"],"phone":"","inquiryUrl":"http://shehwa.co.kr/sub/inquiry.php","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_237","biz":"hanjin","industry":"화장품/생활용품","name":"제닉","origName":"(주)제닉","url":"http://www.xenyc.com/","emails":["jinys1358@hanmail.net"],"phone":"","inquiryUrl":"http://www.xenyc.com/bbs/page.php?hid=intro3","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_238","biz":"hanjin","industry":"화장품/생활용품","name":"남경","origName":"(주)남경","url":"http://www.nkac.co.kr/","emails":["nkcpa@nkac.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_239","biz":"hanjin","industry":"화장품/생활용품","name":"씨아이티","origName":"(주)씨아이티","url":"https://citeng.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_241","biz":"hanjin","industry":"화장품/생활용품","name":"위노바","origName":"(주)위노바","url":"https://www.winnova.co.kr/","emails":["info@winnova.co.kr","ezang5@naver.com"],"phone":"","inquiryUrl":"https://www.winnova.co.kr/bbs/write.php?bo_table=m06_01","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_242","biz":"hanjin","industry":"화장품/생활용품","name":"한울생약","origName":"한울생약(주)","url":"https://hanuldomemall.com/","emails":["shinha@hanul.co.kr","k_designs@naver.com","minhee@hanul.co.kr"],"phone":"","inquiryUrl":"https://hanuldomemall.com/consult/list.html","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_245","biz":"hanjin","industry":"화장품/생활용품","name":"뉴앤뉴","origName":"(주)뉴앤뉴","url":"https://www.newnnew.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.newnnew.co.kr/online_consult","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_246","biz":"hanjin","industry":"화장품/생활용품","name":"메디앙스","origName":"메디앙스(주)","url":"https://www.medience.co.kr/","emails":["neo0016@medience.co.kr","hjc0504@medience.co.kr","recruit@medience.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_247","biz":"hanjin","industry":"화장품/생활용품","name":"한스텍","origName":"한스텍(주)","url":"https://hanstech.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_248","biz":"hanjin","industry":"기계/장비/공구","name":"티케이엘리베이터코리아","origName":"티케이엘리베이터코리아(주)천안공장","url":"https://www.tkelevator.com/","emails":["press@tkelevator.com","amy.flecher@tkelevator.com","mediarelations.na@tkelevator.com"],"phone":"","inquiryUrl":"https://www.tkelevator.com/global-en/contact.html","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_249","biz":"hanjin","industry":"기계/장비/공구","name":"이화다이아몬드공업","origName":"이화다이아몬드공업(주)","url":"https://ehwadia.co.kr/","emails":["salesinfo@ehwadia.co.kr","voice@ehwadia.co.kr","semi@ehwadia.co.kr"],"phone":"","inquiryUrl":"http://www.ehwadia.co.kr/contact-us-2/","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_250","biz":"hanjin","industry":"기계/장비/공구","name":"우진플라임","origName":"(주)우진플라임","url":"https://woojinplaimm.com/","emails":["info@wjpim.com"],"phone":"","inquiryUrl":"https://woojinplaimm.com/bbs/qalist.php?me_code=6020","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_251","biz":"hanjin","industry":"기계/장비/공구","name":"현대엘리베이터","origName":"현대엘리베이터(주)","url":"https://www.hyundaielevator.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_252","biz":"hanjin","industry":"기계/장비/공구","name":"와이지원","origName":"(주)와이지원 충주공장","url":"https://product.yg1.solutions/","emails":[],"phone":"","inquiryUrl":"https://product.yg1.solutions/contact","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_253","biz":"hanjin","industry":"기계/장비/공구","name":"한양기술공업","origName":"(주)한양기술공업","url":"http://www.hyttech.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.hyttech.co.kr/customer/sub01.php","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_254","biz":"hanjin","industry":"기계/장비/공구","name":"한양이엔지","origName":"한양이엔지(주)","url":"https://www.hanyangeng.co.kr/","emails":["chkim@hanyangeng.co.kr"],"phone":"","inquiryUrl":"https://www.hanyangeng.co.kr/sub08/select_sub08.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_255","biz":"hanjin","industry":"기계/장비/공구","name":"한국야금","origName":"한국야금(주)","url":"http://www.meistertool.co.kr/","emails":["meistertool@naver.com"],"phone":"","inquiryUrl":"http://www.meistertool.co.kr/board/list.php?bdId=goodsqa","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_256","biz":"hanjin","industry":"기계/장비/공구","name":"도루코","origName":"(주)도루코","url":"https://www.dorco.co.kr/","emails":["webmaster@dorco.co.kr"],"phone":"","inquiryUrl":"https://www.dorco.co.kr/kor/customer/inquiry.html","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_257","biz":"hanjin","industry":"기계/장비/공구","name":"유니락","origName":"(주)유니락","url":"http://unilocksvc.co.kr/","emails":["jskim@unilocksvc.co.kr"],"phone":"","inquiryUrl":"http://unilocksvc.co.kr/bbs/board.php?bo_table=31","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_258","biz":"hanjin","industry":"기계/장비/공구","name":"카스","origName":"(주)카스","url":"http://cashome.co.kr/","emails":["cas3489@naver.com"],"phone":"","inquiryUrl":"http://cashome.co.kr/sub/inquiry.php","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_260","biz":"hanjin","industry":"기계/장비/공구","name":"우진","origName":"주식회사 우진","url":"https://www.woojininc.com/","emails":["webmaster@woojininc.com","kdk@woojininc.com","stsong@woojininc.com"],"phone":"","inquiryUrl":"https://www.woojininc.com/?module=Html&action=SiteComp&sSubNo=21","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_261","biz":"hanjin","industry":"기계/장비/공구","name":"아폴로산업","origName":"(주)아폴로산업","url":"https://apolloind.co.kr/","emails":["sale@apolloind.co.kr","trade@apolloind.co.kr"],"phone":"","inquiryUrl":"https://apolloind.co.kr/support/customer","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_262","biz":"hanjin","industry":"기계/장비/공구","name":"미래컴퍼니","origName":"(주)미래컴퍼니","url":"https://www.miraeevent.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_263","biz":"hanjin","industry":"기계/장비/공구","name":"대신건기산업","origName":"대신건기산업(주)","url":"https://www.erounews.kr/","emails":["mytripmade68@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_264","biz":"hanjin","industry":"기계/장비/공구","name":"카피어랜드","origName":"카피어랜드(주)","url":"https://officedealer.co.kr/","emails":["webmaster@copierland.co.kr","dealer@copierland.co.kr"],"phone":"","inquiryUrl":"https://officedealer.co.kr/inquiry/","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_265","biz":"hanjin","industry":"기계/장비/공구","name":"잉크테크","origName":"(주)잉크테크","url":"http://kr.inktec.com/","emails":["ywjung@inktec.com","junhkwon@inktec.com","isseo@inktec.com"],"phone":"","inquiryUrl":"http://kr.inktec.com/service/contactus.do","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_266","biz":"hanjin","industry":"기계/장비/공구","name":"피스코리아","origName":"(주)피스코리아","url":"https://peace.co.kr/","emails":["hsh943@peace.co.kr"],"phone":"","inquiryUrl":"https://peace.co.kr/customer/?method=mwsw&page_code=9AE29A","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_267","biz":"hanjin","industry":"기계/장비/공구","name":"범진아이엔디","origName":"범진아이엔디(주)","url":"http://www.csrgroup.co.kr/","emails":["help@csrgroup.co.kr","help@csrgruop.co.kr","ghg@csrgroup.co.kr"],"phone":"","inquiryUrl":"http://www.csrgroup.co.kr/Application/QuoteGHG/Quote_GHG_Form.html?Class=GHGInq","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_268","biz":"hanjin","industry":"전자/가전","name":"캐논코리아","origName":"캐논코리아(주)","url":"https://kr.canon/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_269","biz":"hanjin","industry":"전자/가전","name":"삼화콘덴서공업","origName":"삼화콘덴서공업(주)","url":"https://samwhacapacitor.applyin.co.kr/","emails":["ldh@samwha.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_270","biz":"hanjin","industry":"전자/가전","name":"파세코","origName":"(주)파세코","url":"https://www.paseco.co.kr/","emails":["webmaster@paseco.co.kr"],"phone":"","inquiryUrl":"https://www.paseco.co.kr/service/qa.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_271","biz":"hanjin","industry":"전자/가전","name":"쿠쿠전자","origName":"쿠쿠전자(주)","url":"https://cdw-bs1410uwe.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_272","biz":"hanjin","industry":"전자/가전","name":"코웨이","origName":"코웨이(주)","url":"https://i.cowaymall.co.kr/","emails":[],"phone":"","inquiryUrl":"https://i.cowaymall.co.kr/shop/200036","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_273","biz":"hanjin","industry":"전자/가전","name":"쿠쿠홈시스","origName":"쿠쿠홈시스(주)","url":"https://www.cuckoo1st.com/","emails":["cscenter@cuckoo1st.com"],"phone":"","inquiryUrl":"https://www.cuckoo1st.com/bbs/qalist.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_274","biz":"hanjin","industry":"전자/가전","name":"한솔테크닉스","origName":"한솔테크닉스(주)","url":"https://www.hansoltechnics.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_275","biz":"hanjin","industry":"전자/가전","name":"모베이스","origName":"(주)모베이스","url":"https://mobase.com/","emails":["privacy@mobase.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_276","biz":"hanjin","industry":"전자/가전","name":"블루닉스","origName":"블루닉스(주)","url":"https://www.nicks.co.kr/","emails":["nicksnblue@nicks.co.kr"],"phone":"","inquiryUrl":"https://www.nicks.co.kr/Customer","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_277","biz":"hanjin","industry":"전자/가전","name":"귀뚜라미","origName":"(주)귀뚜라미","url":"https://krb.co.kr/","emails":["krbconfirm@krb.co.kr"],"phone":"","inquiryUrl":"https://krb.co.kr/as02","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_278","biz":"hanjin","industry":"전자/가전","name":"위닉스","origName":"(주)위닉스","url":"http://www.winixkorea.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_279","biz":"hanjin","industry":"전자/가전","name":"비렉스테크","origName":"비렉스테크(주)","url":"https://www.berextech.com/","emails":[],"phone":"","inquiryUrl":"https://www.berextech.com/sub/sub04_01.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_280","biz":"hanjin","industry":"전자/가전","name":"경동나비엔","origName":"(주)경동나비엔","url":"https://www.navien.or.kr/","emails":["kdncb@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_281","biz":"hanjin","industry":"전자/가전","name":"바디프랜드","origName":"주식회사 바디프랜드","url":"https://cs.bodyfriend.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_282","biz":"hanjin","industry":"전자/가전","name":"우성기업","origName":"(주)우성기업","url":"https://www.wsdf.co.kr/","emails":["woosung7468@hanmail.net"],"phone":"","inquiryUrl":"https://www.wsdf.co.kr/contact","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_284","biz":"hanjin","industry":"전자/가전","name":"스웨코","origName":"(주)스웨코","url":"https://swecomica.net/","emails":["sweco_sd@swecomica.net","sweco@swecomica.com"],"phone":"","inquiryUrl":"https://swecomica.net/support-2/","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_285","biz":"hanjin","industry":"전자/가전","name":"한국단자공업","origName":"한국단자공업(주)","url":"https://www.ket.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_286","biz":"hanjin","industry":"전선/전기/부품","name":"연합정밀","origName":"연합정밀(주)","url":"https://www.yeonhab.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_287","biz":"hanjin","industry":"전선/전기/부품","name":"경신전선","origName":"(주)경신전선","url":"https://kscable.kr/","emails":["k2361@hanmail.net"],"phone":"","inquiryUrl":"https://kscable.kr/board/free/list.html?board_no=6","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_288","biz":"hanjin","industry":"전선/전기/부품","name":"티엠씨","origName":"(주)티엠씨","url":"https://www.tmc-cable.com/","emails":[],"phone":"","inquiryUrl":"https://www.tmc-cable.com/introduce/location_headoffice","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_289","biz":"hanjin","industry":"전선/전기/부품","name":"대원전선","origName":"대원전선(주)","url":"http://www.daewoncable.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_290","biz":"hanjin","industry":"전선/전기/부품","name":"케이비아이코스모링크","origName":"케이비아이코스모링크(주)","url":"https://www.kbicosmolink.co.kr/","emails":["nskoo@cosmolink.com","lovance@cosmolink.com"],"phone":"","inquiryUrl":"https://www.kbicosmolink.co.kr/write/contact","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_291","biz":"hanjin","industry":"전선/전기/부품","name":"대한광통신","origName":"대한광통신(주)","url":"https://www.komachine.com/","emails":["sales@braummpower.com","sales@wandfluh.com","sales@tissin.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_292","biz":"hanjin","industry":"전선/전기/부품","name":"지앤피","origName":"(주)지앤피1공장(목행)","url":"http://gnpco.co.kr/","emails":[],"phone":"","inquiryUrl":"http://gnpco.co.kr/bbs/content.php?co_id=sub11_03","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_293","biz":"hanjin","industry":"전선/전기/부품","name":"서울전선","origName":"서울전선(주)","url":"http://cnfcable.co.kr/","emails":["cnf2727@naver.com"],"phone":"","inquiryUrl":"http://cnfcable.co.kr/Cbbs/content.php?co_id=contact","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_294","biz":"hanjin","industry":"전선/전기/부품","name":"서일전선","origName":"서일전선(주)","url":"http://seoilcable.co.kr/","emails":["master@seoilcable.co.kr","mater@seoilcabie.co.kr","seoilcable@daum.net"],"phone":"","inquiryUrl":"http://seoilcable.co.kr/html/dh_board/write/qna","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_295","biz":"hanjin","industry":"전선/전기/부품","name":"한미전선","origName":"한미전선(주)","url":"https://hanmicable.com/","emails":["sales@hanmicable.com"],"phone":"","inquiryUrl":"https://hanmicable.com/#contact","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_297","biz":"hanjin","industry":"전선/전기/부품","name":"동일전선","origName":"동일전선(주)","url":"https://www.ms-enc.co.kr/","emails":["mse@ms-enc.co.kr"],"phone":"","inquiryUrl":"https://www.ms-enc.co.kr/bbs/board.php?bo_table=04_01","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_298","biz":"hanjin","industry":"전선/전기/부품","name":"대륭전선","origName":"(주)대륭전선","url":"http://www.drcable.co.kr/","emails":["drcable@hanmail.net"],"phone":"","inquiryUrl":"http://www.drcable.co.kr/customer4","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_299","biz":"hanjin","industry":"전선/전기/부품","name":"토마스엔지니어링","origName":"(주)토마스엔지니어링","url":"https://www.thompod.co.kr/","emails":["info@thethomas.kr"],"phone":"","inquiryUrl":"https://www.thompod.co.kr/customer/customer-inquiry","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_300","biz":"hanjin","industry":"석유화학/도료/가스","name":"한화토탈에너지스","origName":"한화토탈에너지스(주)","url":"https://www.htpchem.com/","emails":["sukwon83.kim@htpchem.com","sy94.moon@htpchem.com","taehoon.gwon@htpchem.com"],"phone":"","inquiryUrl":"https://www.htpchem.com/support/customer_inquiries","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_301","biz":"hanjin","industry":"석유화학/도료/가스","name":"노루페인트","origName":"(주)노루페인트","url":"https://www.autorefinishes.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.autorefinishes.co.kr/colorbanksystem/help.asp","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_302","biz":"hanjin","industry":"석유화학/도료/가스","name":"케이에스팩","origName":"케이에스팩 주식회사","url":"https://www.ikspack.com/","emails":["kk_sun@nate.com"],"phone":"","inquiryUrl":"https://www.ikspack.com/board/?id=goods_qna","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_303","biz":"hanjin","industry":"석유화학/도료/가스","name":"강남제비스코","origName":"강남제비스코(주)","url":"https://kangnamchem.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_305","biz":"hanjin","industry":"석유화학/도료/가스","name":"애경케미칼","origName":"애경케미칼주식회사 청양1공장","url":"https://aekyungchemical.applyin.co.kr/","emails":["aekyungchemical@aekyung.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_306","biz":"hanjin","industry":"석유화학/도료/가스","name":"한진화학","origName":"한진화학(주)","url":"http://www.hanjinhh.net/","emails":["hanjinhh@hanmail.net"],"phone":"","inquiryUrl":"http://www.hanjinhh.net/5?qvac=fjp46e","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_307","biz":"hanjin","industry":"석유화학/도료/가스","name":"린데코리아","origName":"린데코리아(주)","url":"https://www.linde.kr/","emails":[],"phone":"","inquiryUrl":"https://www.linde.kr/ko/접촉","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_308","biz":"hanjin","industry":"석유화학/도료/가스","name":"노루케미칼","origName":"(주)노루케미칼","url":"http://www.nowchemical.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_309","biz":"hanjin","industry":"석유화학/도료/가스","name":"금호석유화학","origName":"금호석유화학(주)","url":"https://www.kkpc.com/","emails":[],"phone":"","inquiryUrl":"https://www.kkpc.com/kor/util/qnaWrite/","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_310","biz":"hanjin","industry":"석유화학/도료/가스","name":"미원화학","origName":"미원화학(주) 탄천공장","url":"https://www.miwonchemicals.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_311","biz":"hanjin","industry":"석유화학/도료/가스","name":"송원산업","origName":"송원산업 주식회사","url":"http://www.hisongwon.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_312","biz":"hanjin","industry":"건자재/유리/요업","name":"에스엠알오토모티브모듈코리아","origName":"(주)에스엠알오토모티브모듈코리아","url":"https://slacker.zzxxccvv.com/","emails":["support@zzxxccvv.com"],"phone":"","inquiryUrl":"https://slacker.zzxxccvv.com/c/한국거래소","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_314","biz":"hanjin","industry":"건자재/유리/요업","name":"한국도자기","origName":"한국도자기(주)","url":"https://mallhankook.com/","emails":["online@hankook.com","brand@hankook.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_315","biz":"hanjin","industry":"건자재/유리/요업","name":"성신양회","origName":"성신양회(주)","url":"https://www.sungshinpeople.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_316","biz":"hanjin","industry":"건자재/유리/요업","name":"경동원","origName":"(주)경동원 아산공장","url":"https://www.kdone.co.kr/","emails":["kdone@kdiwin.com"],"phone":"","inquiryUrl":"https://www.kdone.co.kr/service/contactus","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_317","biz":"hanjin","industry":"건자재/유리/요업","name":"대림바스","origName":"대림바스 주식회사 제천공장","url":"https://www.daelimbath.com/","emails":[],"phone":"","inquiryUrl":"https://www.daelimbath.com/CustomerCenter/CustomerQnA","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_318","biz":"hanjin","industry":"건자재/유리/요업","name":"대우에스티","origName":"(주)대우에스티","url":"https://www.daewoost.com/","emails":[],"phone":"","inquiryUrl":"https://www.daewoost.com/afterservice","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_319","biz":"hanjin","industry":"건자재/유리/요업","name":"동아에코팩","origName":"동아에코팩 주식회사","url":"https://www.donga-ecopack.com/","emails":["s2191202@donga.co.kr","b820711@donga.co.kr","s3180705@donga.co.kr"],"phone":"","inquiryUrl":"https://www.donga-ecopack.com/kr/page/inquiry/customer","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_320","biz":"hanjin","industry":"건자재/유리/요업","name":"금비","origName":"(주)금비","url":"http://saehanmnd.com/","emails":["saehan@saehanmnd.com","cid@spo.go.kr"],"phone":"","inquiryUrl":"http://saehanmnd.com/index.php#comm","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_321","biz":"hanjin","industry":"건자재/유리/요업","name":"에스와이","origName":"에스와이(주)인주지점","url":"https://systeeltech.com/","emails":["422754@naver.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_323","biz":"hanjin","industry":"건자재/유리/요업","name":"티와이코퍼레이션","origName":"주식회사 티와이코퍼레이션","url":"http://www.tyceramic.com/","emails":[],"phone":"","inquiryUrl":"http://www.tyceramic.com/contents/ko/sub01_04.php","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_324","biz":"hanjin","industry":"건자재/유리/요업","name":"디앤케이켐텍","origName":"주식회사 디앤케이켐텍","url":"https://www.dnkchemtech.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_325","biz":"hanjin","industry":"건자재/유리/요업","name":"천광산업","origName":"천광산업(주)","url":"http://cksteel.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_326","biz":"hanjin","industry":"건자재/유리/요업","name":"삼표산업","origName":"(주)삼표산업 양주사업소","url":"https://www.sampyoconst.com/","emails":["sp_vendor@sampyo.co.kr"],"phone":"","inquiryUrl":"https://www.sampyoconst.com/company/contact.asp","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_327","biz":"hanjin","industry":"건자재/유리/요업","name":"이화산업","origName":"이화산업(주)예산공장","url":"http://www.rifa.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.rifa.co.kr/contact.html","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_328","biz":"hanjin","industry":"금속/제관/철강","name":"능원금속공업","origName":"능원금속공업(주)","url":"https://www.nwmmetal.com/","emails":["sales@nwmmetal.com","lhk4921@copperlee.co.kr","lhk4921@nwmmetal.com"],"phone":"","inquiryUrl":"https://www.nwmmetal.com/contact.php","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_329","biz":"hanjin","industry":"금속/제관/철강","name":"대륙제관","origName":"(주)대륙제관","url":"http://www.maxsun.co.kr/","emails":["maxsunkorea@gmail.com","ljh938@drcc.co.kr","minu@drcc.co.kr"],"phone":"","inquiryUrl":"http://www.maxsun.co.kr/bbs/write.php?bo_table=table50","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_330","biz":"hanjin","industry":"금속/제관/철강","name":"삼화왕관","origName":"삼화왕관(주)","url":"http://www.samhwacrown.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_331","biz":"hanjin","industry":"금속/제관/철강","name":"삼동","origName":"(주)삼동","url":"https://samdong-p.gne.go.kr/","emails":[],"phone":"","inquiryUrl":"https://samdong-p.gne.go.kr/samdong-p/na/ntt/selectNttList.do?mi=44746&bbsId=37519","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_332","biz":"hanjin","industry":"금속/제관/철강","name":"삼아알미늄","origName":"삼아알미늄(주)","url":"https://www.ifoil.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_333","biz":"hanjin","industry":"금속/제관/철강","name":"PN풍년","origName":"주식회사 PN풍년","url":"https://pnshop.co.kr/","emails":["web@pn.co.kr"],"phone":"","inquiryUrl":"https://pnshop.co.kr/pnshop/customer/qna.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_334","biz":"hanjin","industry":"금속/제관/철강","name":"한국알미늄","origName":"(주)한국알미늄","url":"http://www.koal.co.kr/","emails":[],"phone":"","inquiryUrl":"http://www.koal.co.kr/sub.php?code=22","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_335","biz":"hanjin","industry":"금속/제관/철강","name":"한일캔","origName":"한일캔주식회사","url":"http://www.albaf.net/","emails":[],"phone":"","inquiryUrl":"http://www.albaf.net/contact.html","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_336","biz":"hanjin","industry":"금속/제관/철강","name":"동일제강","origName":"동일제강(주)","url":"https://dongil-steel.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_337","biz":"hanjin","industry":"금속/제관/철강","name":"오제이씨커머스","origName":"(주)오제이씨커머스","url":"http://www.ojc-comm.co.kr/","emails":["admin@ojc-comm.co.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_338","biz":"hanjin","industry":"금속/제관/철강","name":"대한제강","origName":"대한제강(주)","url":"https://dhscorp.kr/","emails":["parkch@idaehan.com","parkhj@idaehan.com","jklee@idaehan.com"],"phone":"","inquiryUrl":"https://dhscorp.kr/compliancemanagement","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_339","biz":"hanjin","industry":"제약/의료기기","name":"대웅제약","origName":"(주)대웅제약","url":"https://www.daewoong.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_340","biz":"hanjin","industry":"제약/의료기기","name":"대한약품공업","origName":"대한약품공업(주)","url":"https://www.blpharm.co.kr/","emails":["univ@andromeda.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_341","biz":"hanjin","industry":"제약/의료기기","name":"휴온스","origName":"(주)휴온스","url":"https://www.huonsshop.com/","emails":["shop@huons.com"],"phone":"","inquiryUrl":"https://www.huonsshop.com/mypage/counsel_step1.php","mode":"이메일+문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_342","biz":"hanjin","industry":"제약/의료기기","name":"덴티움","origName":"(주)덴티움 광교공장","url":"https://find.dentium.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_343","biz":"hanjin","industry":"제약/의료기기","name":"태극제약","origName":"태극제약(주)","url":"https://www.taiguk.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_344","biz":"hanjin","industry":"제약/의료기기","name":"동아제약","origName":"동아제약 주식회사","url":"https://www.dapharm.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_345","biz":"hanjin","industry":"제약/의료기기","name":"환인제약","origName":"환인제약(주)","url":"https://asyoukorea.com/","emails":["info@asyoukorea.com"],"phone":"","inquiryUrl":"https://asyoukorea.com/board/index.html","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_347","biz":"hanjin","industry":"제약/의료기기","name":"서울광학산업","origName":"서울광학산업(주)","url":"http://www.seoulopt.co.kr/","emails":["seoulopt@seoulopt.co.kr"],"phone":"","inquiryUrl":"http://www.seoulopt.co.kr/sub0501.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_348","biz":"hanjin","industry":"사료/축산","name":"카길애그리퓨리나","origName":"(주)카길애그리퓨리나","url":"https://ifactoryhub.com/","emails":[],"phone":"","inquiryUrl":"https://ifactoryhub.com/11%eb%ac%b8%ec%9d%98%ed%95%98%ea%b8%b0/","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_349","biz":"hanjin","industry":"사료/축산","name":"에이티바이오","origName":"(주)에이티바이오","url":"https://atbio-miso.co.kr/","emails":["marketing@atbio.co.kr","miso1@misono1.com"],"phone":"","inquiryUrl":"https://atbio-miso.co.kr/inquiry/","mode":"이메일+문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_350","biz":"hanjin","industry":"사료/축산","name":"우성사료","origName":"(주)우성사료","url":"https://www.woosungfeed.co.kr/","emails":["privacy@woosung.kr"],"phone":"","inquiryUrl":"https://www.woosungfeed.co.kr/m51.php","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_351","biz":"hanjin","industry":"사료/축산","name":"수원축협사료","origName":"수원축협사료","url":"http://xn--2d3b27b46q56l.xn--hu5b25b77nvwc.xn--3e0b707e/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_352","biz":"hanjin","industry":"사료/축산","name":"팜스코","origName":"(주)팜스코","url":"https://farmsco.com/","emails":[],"phone":"","inquiryUrl":"https://farmsco.com/%ea%b3%a0%ea%b0%9d%ec%84%bc%ed%84%b0/","mode":"문의페이지(수동확인)","box":"","source":"user_db"},{"id":"hj_354","biz":"hanjin","industry":"사료/축산","name":"대주산업","origName":"대주산업(주)장항공장","url":"https://daeju-in.co.kr/","emails":["daeju@daeju-in.co.kr"],"phone":"","inquiryUrl":"https://daeju-in.co.kr/bbs/board.php?bo_table=0103","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_355","biz":"hanjin","industry":"자동차부품","name":"두원공조","origName":"(주)두원공조","url":"https://dwdcc.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_356","biz":"hanjin","industry":"자동차부품","name":"모트라스","origName":"모트라스 주식회사","url":"https://motras.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_357","biz":"hanjin","industry":"자동차부품","name":"대원산업","origName":"대원산업(주)","url":"https://www.dwsu.co.kr/","emails":[],"phone":"","inquiryUrl":"https://www.dwsu.co.kr/ko/online-inquiries/","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_358","biz":"hanjin","industry":"자동차부품","name":"카이스","origName":"카이스(주)","url":"https://www.kaisinc.com/","emails":["shjang@kaisinc.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_359","biz":"hanjin","industry":"자동차부품","name":"인팩","origName":"주식회사 인팩","url":"http://www.infac.com/","emails":[],"phone":"","inquiryUrl":"http://www.infac.com/ko/contact/product_inquiry","mode":"문의폼(자동입력가능)","box":"","source":"user_db"},{"id":"hj_360","biz":"hanjin","industry":"자동차부품","name":"부국산업","origName":"부국산업(주)","url":"https://www.boogook.co.kr/","emails":["info.georgia@boogook.co.kr","inquiry@boogook.co.kr"],"phone":"","inquiryUrl":"https://www.boogook.co.kr/location.html","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_361","biz":"hanjin","industry":"자동차부품","name":"삼일이노팩","origName":"(주)삼일이노팩","url":"https://www.samilip.com/","emails":[],"phone":"","inquiryUrl":"https://www.samilip.com/cs/","mode":"문의폼(캡차/인증)","box":"","source":"user_db"},{"id":"hj_362","biz":"hanjin","industry":"기타/생활","name":"유만개발","origName":"(주)유만개발","url":"https://www.gosunin.co.kr/","emails":["gosunin2025@gmail.com"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_364","biz":"hanjin","industry":"기타/생활","name":"한국쓰리엠","origName":"한국쓰리엠(주)","url":"https://www.exgold.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_365","biz":"hanjin","industry":"기타/생활","name":"시몬스","origName":"(주)시몬스","url":"https://www.simmons.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_366","biz":"hanjin","industry":"기타/생활","name":"홍라","origName":"(주)홍라","url":"https://bnkalliance.com/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_367","biz":"hanjin","industry":"기타/생활","name":"퓨리텍","origName":"(주)퓨리텍","url":"https://www.puritech.co.kr/","emails":[],"phone":"","inquiryUrl":"","mode":"수동확인(이메일·폼 미발견)","box":"","source":"user_db"},{"id":"hj_368","biz":"hanjin","industry":"기타/생활","name":"아모스","origName":"(주)아모스 안성공장","url":"https://www.amosprofessional.com/","emails":["amosprofessional@amoshair.co.kr"],"phone":"","inquiryUrl":"https://www.amosprofessional.com/board/free/list.html?board_no=2","mode":"이메일+문의페이지","box":"","source":"user_db"},{"id":"hj_369","biz":"hanjin","industry":"기타/생활","name":"한일통상","origName":"(주)한일통상","url":"https://www.kojac.or.kr/","emails":["kojac@kojac.or.kr"],"phone":"","inquiryUrl":"","mode":"이메일만","box":"","source":"user_db"},{"id":"hj_370","biz":"hanjin","industry":"기타/생활","name":"두양","origName":"(주)두양","url":"http://www.dymachine.com/","emails":["dwcha@dymachine.com"],"phone":"","inquiryUrl":"http://www.dymachine.com/theme/dooyang/04/customer03.php","mode":"이메일+문의페이지","box":"","source":"user_db"}];
  let _biz = 'hanjin';
  let _tab = 'signals';
  let _hjSubTab = 'auto_signals';
  let _xoTab = 'mail';
  let _search = '';
  let _industry = '전체';
  let _filterMode = 'all';
  let _xoChFilter = 'all';
  let _xoSort = 'followers';
  let _signalQ = { hanjin: '', xo: '' };
  let _busy = '';
  let _msg = '';
  let _msgErr = false;

  let _xo = {
    company: '',
    industry: '정육/신선',
    email: '',
    phone: '',
    homepage: '',
    products: ['styrofoam', 'icepack'],
    tone: '담백·실무',
    extra: '',
    subject: '',
    subjects: [],
    body: '',
    inquiryShort: '',
    phoneOpening: '',
    histFilter: '전체',
  };

  let _hj = {
    company: '',
    industry: '식품/음료',
    homepage: '',
    email: '',
    inquiryUrl: '',
    context: '',
    goal: 'first',
    refId: 'food',
    strengths: ['price', 'hub', 'track'],
    attach: ['한진_맞춤_회사소개서.pdf'],
    subject: '',
    subjects: [],
    body: '',
    callScript: '',
    visitBrief: '',
    inquiryShort: '',
    rfpFile: null,
    rfpText: '',
    rfpResult: null,
    lanes: [
      { id: 'l1', origin: '경기 평택', destination: '수도권 센터', vehicle: '11톤 냉장', qty: 60, cur: 280000, our: 262000, cost: 228000 },
      { id: 'l2', origin: '충북 청주', destination: '영남권 허브', vehicle: '11톤 상온', qty: 45, cur: 360000, our: 338000, cost: 295000 },
    ],
    quoteMemo: '',
    quoteReview: null,
    serviceType: '3PL 통합물류 · 전국 간선운송',
    extraNotes: '',
    proposal: null,
  };

  function snEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function loadState() {
    const base = {
      profiles: JSON.parse(JSON.stringify(DEFAULT_PROFILES)),
      contacted: {},
      customTargets: [],
      signals: { hanjin: [], xo: [] },
      sentHistory: { hanjin: [], xo: [] },
    };
    const saved = typeof DBshared !== 'undefined' ? DBshared.load(KEY_SHARED_STATE, 'null') : null;
    if (!saved || typeof saved !== 'object') return base;
    const XO_LEAK_RE = /스티로폼|아이스팩|보냉박스|보냉백|손잡이형파우치|보냉파우치|포장재|엑스오패키징|스마트스토어|B2C\s*자사몰|수제\s*떡|전통떡/;
    const rawHjSigs = Array.isArray(saved.signals && saved.signals.hanjin) ? saved.signals.hanjin : [];
    const cleanHjSigs = rawHjSigs.filter((s) => !XO_LEAK_RE.test(`${s.companyName || ''} ${s.title || ''} ${s.box || ''} ${s.reason || ''} ${s.salesAngle || ''}`));
    let dirty = cleanHjSigs.length !== rawHjSigs.length;
    const rawCustom = Array.isArray(saved.customTargets) ? saved.customTargets : [];
    const cleanCustom = rawCustom.map((t) => {
      if (t && t.biz === 'hanjin' && XO_LEAK_RE.test(`${t.name || ''} ${t.industry || ''} ${t.box || ''} ${t.note || ''}`)) {
        dirty = true;
        return { ...t, biz: 'xo', channel: t.channel || 'B2C 자사몰 소매' };
      }
      return t;
    });
    const result = {
      profiles: {
        hanjin: { ...DEFAULT_PROFILES.hanjin, ...(saved.profiles && saved.profiles.hanjin) },
        xo: { ...DEFAULT_PROFILES.xo, ...(saved.profiles && saved.profiles.xo) },
      },
      contacted: saved.contacted || {},
      customTargets: cleanCustom,
      signals: {
        hanjin: cleanHjSigs,
        xo: Array.isArray(saved.signals && saved.signals.xo) ? saved.signals.xo : [],
      },
      sentHistory: {
        hanjin: Array.isArray(saved.sentHistory && saved.sentHistory.hanjin) ? saved.sentHistory.hanjin : [],
        xo: Array.isArray(saved.sentHistory && saved.sentHistory.xo) ? saved.sentHistory.xo : [],
      },
    };
    if (dirty && typeof DBshared !== 'undefined') {
      DBshared.save(KEY_SHARED_STATE, result);
    }
    return result;
  }

  function saveState(st) {
    if (typeof DBshared !== 'undefined') DBshared.save(KEY_SHARED_STATE, st);
  }

  function getApiKey() {
    let shared = '';
    try { shared = typeof DBshared !== 'undefined' ? (DBshared.load(KEY_SHARED_API, '""') || '') : ''; } catch {}
    return String(localStorage.getItem(KEY_LOCAL_API) || shared || '').trim();
  }

  function setApiKey(k) {
    const clean = (k || '').trim();
    if (clean) {
      localStorage.setItem(KEY_LOCAL_API, clean);
      if (typeof DBshared !== 'undefined') DBshared.save(KEY_SHARED_API, clean);
    } else {
      localStorage.removeItem(KEY_LOCAL_API);
      if (typeof DBshared !== 'undefined') DBshared.save(KEY_SHARED_API, '');
    }
  }

  function getModel() { return localStorage.getItem(KEY_LOCAL_MODEL) || 'gemini-helium'; }

  function setStatus(text, isErr = false) {
    _msg = text;
    _msgErr = isErr;
    rerender();
  }

  function rerender() {
    const el = document.getElementById('page-sales');
    if (el && !el.classList.contains('hidden')) renderSalesNavi(el);
  }

  function extractText(data) {
    if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text.trim();
    const steps = Array.isArray(data.steps) ? data.steps : [];
    const chunks = [];
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].type === 'model_output') {
        for (const c of steps[i].content || []) {
          if (c.type === 'text' && c.text) chunks.unshift(c.text);
        }
        if (chunks.length) break;
      }
    }
    return chunks.join('\n').trim();
  }

  function parseJsonLoose(text) {
    const cleaned = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    try { return JSON.parse(cleaned); } catch {}
    const m = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (m) return JSON.parse(m[1]);
    throw new Error('AI 응답 JSON 파싱 실패');
  }

  async function callGemini({ system, prompt, schema, doc, useSearch }) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('Gemini API 키가 없습니다. 우측 상단 [⚙ 설정]에서 API 키를 한 번만 저장해주세요.');
    const body = {
      model: getModel(),
      system_instruction: system,
      input: doc
        ? [{ type: 'document', mime_type: doc.mimeType, data: doc.base64 }, { type: 'text', text: prompt }]
        : prompt,
      store: false,
    };
    if (useSearch) body.tools = [{ type: 'google_search' }];
    else if (schema) body.response_format = { type: 'text', mime_type: 'application/json', schema };

    const res = await fetch('https://generativelanguage.googleapis.com/v1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && data.error.message) || `HTTP ${res.status}`);
    const text = extractText(data);
    if (!text) throw new Error('Gemini 응답이 비어 있습니다.');
    return schema || useSearch ? parseJsonLoose(text) : text;
  }

  function composeXoDraft() {
    const st = loadState();
    const prof = st.profiles.xo;
    const picked = XO_PRODUCTS.filter((p) => _xo.products.includes(p.id));
    const names = picked.map((p) => p.name);
    const nameStr = names.length ? names.join(' · ') : '보냉·택배 포장재';
    const co = _xo.company.trim() || '귀사';
    const subject = `[엑스오패키징] ${co} ${nameStr} 직공급 단가 비교 및 무료 샘플 안내`;
    const bodyLines = [
      `${co} 담당자님, 안녕하세요.`,
      `보냉·택배 포장재 직공급 전문 ${prof.company} ${prof.name} ${prof.title}입니다.`,
      '',
      `${co}의 신선·택배 출고 현장에서 바로 포장 원가를 낮추실 수 있도록 아래 품목의 공장 직공급 조건을 안내드립니다.`,
      '',
      ...picked.map((p) => `• ${p.name}: ${p.pitch}`),
      _xo.extra.trim() ? `\n• 추가 안내: ${_xo.extra.trim()}` : '',
      '',
      `현재 사용 중이신 규격(가로×세로×높이)과 월 대략 수량만 회신해주시면, 오늘 바로 비교 견적표와 실물 샘플을 무료로 보내드리겠습니다.`,
      '',
      `감사합니다.`,
      `${prof.company} ${prof.name} ${prof.title} 드림`,
      `연락처: ${prof.phone}${prof.email ? ` | ${prof.email}` : ''}`,
    ].filter((x) => x !== null);
    _xo.subject = subject;
    _xo.subjects = [
      subject,
      `[${prof.company}] ${co} 전용 ${nameStr} 포장비 10% 절감 샘플 제안`,
      `${co} 담당자님, ${nameStr} 현재 단가와 한 번만 비교해보시겠습니까?`,
    ];
    _xo.body = bodyLines.join('\n').replace(/\n{3,}/g, '\n\n');
    _xo.inquiryShort = `안녕하세요, 포장재 직공급 ${prof.company} ${prof.name}입니다. ${co}에 ${nameStr}을 공장 직공급 단가로 납품 제안드리고자 문의 남깁니다. ${picked.map((p) => p.name).join('/')} 실물 샘플 무료 발송 및 현재 단가 비교표 제공 가능합니다. 회신 부탁드립니다. (${prof.phone})`;
    _xo.phoneOpening = `안녕하세요 담당자님, ${nameStr} 공장 직공급하는 ${prof.company} ${prof.name}입니다. 혹시 지금 쓰시는 박스 단가 비교표랑 무료 샘플 한 세트 받아보실 수 있을까요?`;
  }

  function composeHjDraft() {
    const st = loadState();
    const prof = st.profiles.hanjin;
    const co = _hj.company.trim() || '귀사';
    const ref = HJ_REFS.find((r) => r.id === _hj.refId) || HJ_REFS[0];
    const picked = HJ_STRENGTHS.filter((s) => _hj.strengths.includes(s.id));
    const subMap = {
      first: `[한진] ${co} ${_hj.industry} 물류 운영 효율화 제안 (${ref.label} 수행 사례 공유)`,
      followup: `[한진] ${co} 맞춤 거점·단가 비교 안내 및 15분 미팅 요청`,
      proposal: `[한진] ${co} 맞춤 물류 제안서 및 구간별 비교 견적 송부`,
    };
    const openMap = {
      first: `${co} 물류 담당자님, 안녕하십니까. ${prof.company} ${prof.team} ${prof.name} ${prof.title}입니다.\n${_hj.context ? `최근 "${_hj.context.slice(0, 80)}" 관련 흐름을 보고, 귀사 현장에 바로 참고하실 수 있는 운영 방안을 공유드리고자 연락드렸습니다.` : `귀사의 ${_hj.industry} 물류 운영 효율화와 운임 절감 방안을 공유드리고자 연락드렸습니다.`}`,
      followup: `${co} 물류 담당자님, 안녕하십니까. ${prof.company} ${prof.name}입니다.\n지난번 인사드린 이후 귀사 구간에 바로 비교해 보실 수 있는 동종 업종 사례와 인근 거점 가용 현황을 정리해 다시 연락드렸습니다.`,
      proposal: `${co} 물류 담당자님, 안녕하십니까. ${prof.company} ${prof.name}입니다.\n논의드린 물동량과 구간 조건을 반영해 귀사 맞춤 물류 제안서 및 비교 견적 초안을 송부드립니다.`,
    };
    const attachStr = _hj.attach.length ? `\n[첨부 자료]\n${_hj.attach.map((a) => `- ${a}`).join('\n')}` : '';
    const body = [
      openMap[_hj.goal] || openMap.first,
      '',
      `[동종 업종 수행 사례 — ${ref.label}]`,
      ref.snippet,
      '',
      '[당사 핵심 제안 포인트]',
      ...picked.map((s) => `• ${s.label}: ${s.line}`),
      attachStr,
      '',
      '바쁘시겠지만 15분 정도 통화 또는 짧은 방문 일정을 주시면, 귀사 구간에 맞춘 1페이지 요약안과 비교 견적을 준비해 인사드리겠습니다.',
      '',
      `감사합니다.\n${prof.company} ${prof.team} ${prof.name} ${prof.title}\n${prof.phone}${prof.email ? ` | ${prof.email}` : ''}`,
    ].join('\n').replace(/\n{3,}/g, '\n\n');

    _hj.subject = subMap[_hj.goal] || subMap.first;
    _hj.subjects = Object.values(subMap);
    _hj.body = body;
    _hj.callScript = `안녕하십니까, ${prof.company} ${prof.team} ${prof.name}입니다. ${co} ${ref.label} 구간과 관련해 인근 직영 거점 복화 배차로 물류비를 낮출 수 있는 사례가 있어 1분만 말씀드려도 될까요?`;
    _hj.visitBrief = `[15분 미팅 브리프 — ${co}]\n1. 아이스브레이킹: ${ref.label} 수행 사례 공유\n2. 핵심 진단 질문: 현행 성수기 배차율, 권역별 공차·단가 애로사항\n3. 제안 카드: ${picked.map((p) => p.label).join(', ')}\n4. 다음 액션: 주요 5개 구간 단가표 수령 → 48시간 내 비교 견적 회신`;
    _hj.inquiryShort = `안녕하십니까, ${prof.company} ${prof.team} ${prof.name}입니다. ${co} ${_hj.industry} 물류·간선 운송 효율화 및 물류비 절감 방안을 제안드리고자 문의 남깁니다. ${ref.label} 수행 사례 및 주요 구간 비교 견적 무료 제공 가능합니다. (${prof.phone})`;
  }

  function calcQuoteLanes(lanes) {
    const rows = lanes.map((l) => {
      const qty = Math.max(0, Number(l.qty) || 0);
      const cur = Math.max(0, Number(l.cur) || 0);
      const our = Math.max(0, Number(l.our) || 0);
      const cost = Math.max(0, Number(l.cost) || 0);
      const rev = qty * our;
      const totCost = qty * cost;
      const profit = rev - totCost;
      const margin = rev > 0 ? (profit / rev) * 100 : 0;
      const sav = cur > 0 ? qty * cur - rev : 0;
      return { ...l, qty, cur, our, cost, rev, totCost, profit, margin, sav };
    });
    const totalQty = rows.reduce((s, r) => s + r.qty, 0);
    const totalCur = rows.reduce((s, r) => s + r.qty * r.cur, 0);
    const totalRev = rows.reduce((s, r) => s + r.rev, 0);
    const totalCost = rows.reduce((s, r) => s + r.totCost, 0);
    const totalProfit = totalRev - totalCost;
    const avgMargin = totalRev > 0 ? (totalProfit / totalRev) * 100 : 0;
    const totalSav = rows.reduce((s, r) => s + r.sav, 0);
    const savPct = totalCur > 0 ? (totalSav / totalCur) * 100 : 0;
    return { rows, totalQty, totalCur, totalRev, totalCost, totalProfit, avgMargin, totalSav, savPct, annualRev: totalRev * 12 };
  }

  function recordSent(mode, rec) {
    const st = loadState();
    const now = new Date();
    const ts = `${now.toISOString().slice(0, 10)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    st.sentHistory[mode].unshift({
      id: `sent_${Date.now()}`,
      time: ts,
      company: rec.company || '미입력',
      email: rec.email || '',
      items: rec.items || [],
      subject: rec.subject || '',
      body: rec.body || '',
      channel: rec.channel || 'Gmail',
      status: '발송완료',
      memo: '',
    });
    // 동일 기업 DB에 있으면 연락완료 자동 체크
    const allT = [...st.customTargets, ...(_seedTargets || [])];
    const match = allT.find((t) => t.biz === mode && t.name === rec.company);
    if (match) st.contacted[match.id] = true;
    saveState(st);
  }

  async function tryGasSendMail(to, subject, body) {
    const url = localStorage.getItem('acc_sheets_url') || '';
    const secret = localStorage.getItem('acc_sheets_key') || '';
    if (!url || !secret) throw new Error('GAS 시트 설정(URL/Secret)이 없습니다. 먼저 [Gmail로 바로 보내기]를 사용하거나 시트설정을 확인하세요.');
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ secretKey: secret, action: 'sendSalesMail', to, subject, body }),
    });
    const d = await res.json().catch(() => ({}));
    if (!d.success) throw new Error(d.error || 'GAS 메일 발송 실패 (Code.gs에 sendSalesMail 배포 필요)');
    return d;
  }

  // ── 전역 액션 핸들러 ──
  window.snSwitchBiz = (b) => { _biz = b; _industry = '전체'; _search = ''; rerender(); };
  window.snSwitchTab = (t) => { _tab = t; rerender(); };
  window.snSwitchHjSub = (sub) => { _hjSubTab = sub; _search = ''; _industry = '전체'; _filterMode = 'all'; rerender(); };
  window.snSwitchXoTab = (t) => { _xoTab = t; rerender(); };
  window.snRerender = () => rerender();
  window.snCopy = (txt, lb) => navigator.clipboard.writeText(decodeURIComponent(txt)).then(() => setStatus(`${lb} 복사 완료`));

  window.snOpenSettings = function () {
    const st = loadState();
    const p = st.profiles[_biz];
    const lb = _biz === 'xo' ? '엑스오패키징' : '한진 영업네비';
    openModal(
      '⚙ AI 영업네비 설정',
      `
      <div class="form-group">
        <label>Gemini API 키 (PIN 잠금된 내 장부 DB에 저장 · GitHub 미노출)</label>
        <input id="sn-api-key" type="password" class="form-control" placeholder="API 키 붙여넣기" value="${snEsc(getApiKey())}">
      </div>
      <div class="form-group">
        <label>Gemini 모델</label>
        <select id="sn-model" class="form-control">
          <option value="gemini-helium" ${getModel() === 'gemini-helium' ? 'selected' : ''}>gemini-helium (빠름 · 일상 영업 추천)</option>
          <option value="gemini-4-neon" ${getModel() === 'gemini-4-neon' ? 'selected' : ''}>gemini-4-neon (고지능 · 정밀 RFP/제안)</option>
        </select>
      </div>
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:14px 0">
      <div style="font-weight:700;margin-bottom:10px">[${lb}] 발신자 정보</div>
      <div class="sn-grid-2">
        <div class="form-group"><label>회사명</label><input id="sn-p-co" class="form-control" value="${snEsc(p.company)}"></div>
        <div class="form-group"><label>부서/팀</label><input id="sn-p-team" class="form-control" value="${snEsc(p.team)}"></div>
        <div class="form-group"><label>이름</label><input id="sn-p-name" class="form-control" value="${snEsc(p.name)}"></div>
        <div class="form-group"><label>직급</label><input id="sn-p-title" class="form-control" value="${snEsc(p.title)}"></div>
        <div class="form-group"><label>연락처</label><input id="sn-p-phone" class="form-control" value="${snEsc(p.phone)}"></div>
        <div class="form-group"><label>이메일</label><input id="sn-p-email" class="form-control" value="${snEsc(p.email)}"></div>
      </div>
      <div class="form-group"><label>핵심 강점</label><textarea id="sn-p-str" class="form-control" rows="2">${snEsc(p.strength)}</textarea></div>
      <div id="sn-test-out" style="font-size:12.5px;margin:8px 0"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
        <button class="btn btn-ghost" onclick="snTestApi()">연결 테스트</button>
        <button class="btn btn-primary" onclick="snSaveSettings()">저장</button>
      </div>`,
      true,
    );
  };

  window.snSaveSettings = function () {
    setApiKey(document.getElementById('sn-api-key')?.value || '');
    localStorage.setItem(KEY_LOCAL_MODEL, document.getElementById('sn-model')?.value || 'gemini-helium');
    const st = loadState();
    st.profiles[_biz] = {
      company: document.getElementById('sn-p-co')?.value.trim() || DEFAULT_PROFILES[_biz].company,
      team: document.getElementById('sn-p-team')?.value.trim() || '',
      name: document.getElementById('sn-p-name')?.value.trim() || '',
      title: document.getElementById('sn-p-title')?.value.trim() || '',
      phone: document.getElementById('sn-p-phone')?.value.trim() || '',
      email: document.getElementById('sn-p-email')?.value.trim() || '',
      strength: document.getElementById('sn-p-str')?.value.trim() || '',
    };
    saveState(st);
    closeModal();
    setStatus('설정이 저장되었습니다 (모든 기기 자동 동기화).');
  };

  window.snTestApi = async function () {
    const out = document.getElementById('sn-test-out');
    setApiKey(document.getElementById('sn-api-key')?.value || '');
    localStorage.setItem(KEY_LOCAL_MODEL, document.getElementById('sn-model')?.value || 'gemini-helium');
    if (out) out.innerHTML = '<span style="color:#64748b">Gemini 연결 확인 중...</span>';
    try {
      const reply = await callGemini({ system: '간결하게 답하라.', prompt: "한 단어로 '연결성공'이라고만 답해줘." });
      if (out) out.innerHTML = `<span style="color:#15803d;font-weight:700">✅ 연결 성공 (${snEsc(getModel())}): ${snEsc(reply)}</span>`;
    } catch (e) {
      if (out) out.innerHTML = `<span style="color:#dc2626">❌ 실패: ${snEsc(e.message)}</span>`;
    }
  };

  // ── 엑스오패키징 전용 핸들러 ──
  window.snXoToggleProd = function (id) {
    if (_xo.products.includes(id)) _xo.products = _xo.products.filter((x) => x !== id);
    else _xo.products.push(id);
    composeXoDraft();
    rerender();
  };
  window.snXoSet = (k, v) => { _xo[k] = v; };
  window.snXoSetCompose = (k, v) => { _xo[k] = v; composeXoDraft(); rerender(); };
  window.snXoPickTarget = function (payloadJson) {
    const t = JSON.parse(decodeURIComponent(payloadJson));
    _xo.company = t.name || '';
    _xo.industry = t.industry || '식품/신선';
    _xo.email = (t.emails && t.emails[0]) || t.email || '';
    _xo.phone = t.phone || '';
    _xo.homepage = t.url || '';
    if (t.box) {
      const autoProds = [];
      if (t.box.includes('스티로폼')) autoProds.push('styrofoam');
      if (t.box.includes('아이스팩')) autoProds.push('icepack');
      if (t.box.includes('보냉')) autoProds.push('coolerbox');
      if (t.box.includes('파우치')) autoProds.push('pouch');
      if (autoProds.length) _xo.products = autoProds;
    }
    if (t.note) _xo.extra = t.note;
    composeXoDraft();
    _xoTab = 'mail';
    rerender();
  };

  window.snXoAiDraft = async function () {
    if (!_xo.company.trim()) return setStatus('받는 업체명을 먼저 입력해주세요.', true);
    if (!_xo.products.length) return setStatus('제안할 품목을 1개 이상 체크해주세요.', true);
    _busy = 'xo_mail';
    rerender();
    try {
      const st = loadState();
      const prof = st.profiles.xo;
      const picked = XO_PRODUCTS.filter((p) => _xo.products.includes(p.id));
      const prompt = [
        `[받는 중소 업체] ${_xo.company} (${_xo.industry}) ${_xo.homepage ? `/ ${_xo.homepage}` : ''}`,
        `[선택된 제안 품목 — 반드시 체크된 품목 내용만 구체적으로 작성]`,
        ...picked.map((p) => `- ${p.name}: ${p.pitch}`),
        _xo.extra ? `[추가 메모] ${_xo.extra}` : '',
        `[문체 톤] ${_xo.tone}`,
        `[발신자] ${prof.company} ${prof.name} ${prof.title} | ${prof.phone} | ${prof.email}`,
        '요구사항: AI 번역체 금지. 실제 대표가 중소 식품·신선 브랜드 담당자에게 보내는 담백하고 회신율 높은 영업 메일 제목 3안, 본문(서명 포함), 공홈 문의폼용 450자 요약, 전화 15초 멘트를 작성해줘.',
      ].filter(Boolean).join('\n');

      const res = await callGemini({
        system: '너는 포장재(스티로폼·아이스팩·보냉박스·손잡이형파우치) 직공급 영업 전문가다. 선택된 품목만 자연스럽게 강조하고 무료 샘플·단가비교 회신을 이끌어낸다.',
        prompt,
        schema: {
          type: 'object',
          properties: {
            subjects: { type: 'array', items: { type: 'string' } },
            emailBody: { type: 'string' },
            inquiryShortBody: { type: 'string' },
            phoneOpening: { type: 'string' },
          },
          required: ['subjects', 'emailBody', 'inquiryShortBody', 'phoneOpening'],
        },
      });
      _xo.subjects = res.subjects || [];
      _xo.subject = _xo.subjects[0] || _xo.subject;
      _xo.body = res.emailBody || _xo.body;
      _xo.inquiryShort = res.inquiryShortBody || _xo.inquiryShort;
      _xo.phoneOpening = res.phoneOpening || _xo.phoneOpening;
      setStatus('Gemini 품목 맞춤 영업 멘트 생성 완료!');
    } catch (e) {
      setStatus(`멘트 생성 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snXoSend = async function (via) {
    if (!_xo.company.trim()) return setStatus('업체명을 먼저 입력해주세요.', true);
    if (!_xo.body.trim()) composeXoDraft();
    const items = XO_PRODUCTS.filter((p) => _xo.products.includes(p.id)).map((p) => p.name);

    if (via === 'gas') {
      if (!_xo.email.trim()) return setStatus('수신 이메일 주소를 입력해주세요.', true);
      _busy = 'xo_send';
      rerender();
      try {
        await tryGasSendMail(_xo.email.trim(), _xo.subject, _xo.body);
        recordSent('xo', { company: _xo.company, email: _xo.email, items, subject: _xo.subject, body: _xo.body, channel: 'GAS 자동발송' });
        setStatus(`✅ '${_xo.company}' (${_xo.email}) 메일 자동 발송 + 이력 기록 완료!`);
      } catch (e) {
        setStatus(e.message, true);
      } finally {
        _busy = '';
        rerender();
      }
      return;
    }

    if (via === 'gmail') {
      const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(_xo.email.trim())}&su=${encodeURIComponent(_xo.subject)}&body=${encodeURIComponent(_xo.body)}`;
      window.open(gmailUrl, '_blank');
      recordSent('xo', { company: _xo.company, email: _xo.email, items, subject: _xo.subject, body: _xo.body, channel: 'Gmail' });
      setStatus(`📨 Gmail 작성창 오픈 + '${_xo.company}' 발송 이력 자동 기록 완료!`);
      return;
    }

    await navigator.clipboard.writeText(`${_xo.subject}\n\n${_xo.body}`).catch(() => {});
    recordSent('xo', { company: _xo.company, email: _xo.email, items, subject: _xo.subject, body: _xo.body, channel: '복사/문의폼' });
    setStatus(`📋 멘트 복사 + '${_xo.company}' 발송 이력 기록 완료!`);
  };

  window.snUpdateSentStatus = function (mode, id, field, val) {
    const st = loadState();
    const row = (st.sentHistory[mode] || []).find((x) => x.id === id);
    if (!row) return;
    row[field] = val;
    saveState(st);
    if (field === 'status') rerender();
  };

  window.snDeleteSent = function (mode, id) {
    if (!confirm('이 발송 이력을 삭제할까요?')) return;
    const st = loadState();
    st.sentHistory[mode] = (st.sentHistory[mode] || []).filter((x) => x.id !== id);
    saveState(st);
    rerender();
  };

  window.snViewSentBody = function (mode, id) {
    const st = loadState();
    const row = (st.sentHistory[mode] || []).find((x) => x.id === id);
    if (!row) return;
    openModal(
      `📨 발송 멘트 기록 — ${snEsc(row.company)}`,
      `
      <div style="font-size:12.5px;color:#64748b;margin-bottom:10px">
        ${snEsc(row.time)} · ${snEsc(row.email || '이메일 미기재')} · ${snEsc(row.channel)}
        ${row.items && row.items.length ? `<div style="margin-top:6px">${row.items.map((x) => `<span class="sn-pill teal" style="margin-right:4px">${snEsc(x)}</span>`).join('')}</div>` : ''}
      </div>
      <div style="font-weight:700;margin-bottom:8px;padding:8px 10px;background:#f8fafc;border-radius:6px">${snEsc(row.subject)}</div>
      <div style="white-space:pre-wrap;font-size:13px;line-height:1.65;padding:12px;border:1px solid #e2e8f0;border-radius:8px;max-height:360px;overflow-y:auto">${snEsc(row.body)}</div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
        <button class="btn btn-ghost" onclick="snCopy('${encodeURIComponent(row.subject + '\n\n' + row.body)}','발송 멘트')">복사</button>
        <button class="btn btn-primary" onclick="closeModal()">닫기</button>
      </div>`,
      true,
    );
  };

  // ── 한진 영업네비 핸들러 ──
  window.snHjSet = (k, v) => { _hj[k] = v; };
  window.snHjSetCompose = (k, v) => { _hj[k] = v; composeHjDraft(); rerender(); };
  window.snHjToggleStrength = (id) => {
    _hj.strengths = _hj.strengths.includes(id) ? _hj.strengths.filter((x) => x !== id) : [..._hj.strengths, id];
    composeHjDraft();
    rerender();
  };
  window.snHjToggleAttach = (nm) => {
    _hj.attach = _hj.attach.includes(nm) ? _hj.attach.filter((x) => x !== nm) : [..._hj.attach, nm];
    composeHjDraft();
    rerender();
  };

  window.snHjPick = function (nextTab, payloadJson) {
    const p = JSON.parse(decodeURIComponent(payloadJson));
    _hj.company = p.name || p.companyName || _hj.company;
    _hj.industry = p.industry || _hj.industry;
    _hj.homepage = p.url || p.homepage || '';
    _hj.email = (p.emails && p.emails[0]) || p.email || '';
    _hj.inquiryUrl = p.inquiryUrl || '';
    if (p.context) _hj.context = p.context;
    composeHjDraft();
    _tab = nextTab;
    rerender();
  };

  window.snHjResearch = async function (name, industry, url) {
    openModal(`🔎 AI 회사 조사 — ${snEsc(name)}`, '<div style="padding:30px;text-align:center;color:#64748b">Gemini가 기업 물류 수요와 접근 전략을 분석 중입니다...</div>', true);
    try {
      const res = await callGemini({
        system: '너는 한진 물류사업부 수석 영업 전략가다. 화주사의 물류 수요, 추정 거점·물동량, 접근 전략 체크리스트 5가지를 실무적으로 분석한다. 순수 JSON으로만 답한다.',
        prompt: `구글 검색으로 "${name} (${industry}) ${url}" 기업의 최근 사업 현황, 공장/물류센터 위치, 물류(3PL·간선·콜드체인·수출) 수요 근거, 추정 물동량, 영업 접근 전략 5가지를 JSON으로 정리해줘:\n{"summary":"기업 및 물류 현황 요약","hubs":"추정 거점/공장 위치","logisticsNeed":"핵심 물류 수요(예: 냉장 3PL + 전국 간선)","strategies":["접근전략1","접근전략2","접근전략3","접근전략4","접근전략5"],"hookLine":"첫 통화/메일 훅 한 문장"}`,
        useSearch: true,
      });
      const bodyEl = document.getElementById('modal-body');
      if (bodyEl) {
        bodyEl.innerHTML = `
          <div style="display:grid;gap:12px">
            <div style="padding:12px;background:#eff6ff;border-radius:8px;font-size:13px;line-height:1.6"><strong>핵심 요약:</strong> ${snEsc(res.summary || '')}</div>
            <div class="sn-grid-2">
              <div class="sn-card"><div class="sn-kpi-lb">추정 거점 · 공장</div><div style="font-size:13.5px;font-weight:700;margin-top:4px">${snEsc(res.hubs || '확인 필요')}</div></div>
              <div class="sn-card"><div class="sn-kpi-lb">예상 물류 수요</div><div style="font-size:13.5px;font-weight:700;margin-top:4px;color:#00458c">${snEsc(res.logisticsNeed || '')}</div></div>
            </div>
            <div>
              <div style="font-weight:700;margin-bottom:6px;font-size:13.5px">✅ 접근 전략 체크리스트</div>
              <ul style="padding-left:18px;font-size:13px;line-height:1.65">${(res.strategies || []).map((s) => `<li>${snEsc(s)}</li>`).join('')}</ul>
            </div>
            <div style="padding:10px 12px;background:#f8fafc;border-left:4px solid #00458c;border-radius:6px;font-size:13px"><strong>💡 첫 연락 훅:</strong> ${snEsc(res.hookLine || '')}</div>
            <div style="display:flex;justify-content:flex-end;gap:8px">
              <button class="btn btn-primary" onclick="closeModal();snHjPick('mail','${encodeURIComponent(JSON.stringify({ name, industry, url, context: `${res.summary || ''}\n${res.hookLine || ''}` }))}')">이 내용으로 메일 쓰기 →</button>
              <button class="btn btn-ghost" onclick="closeModal()">닫기</button>
            </div>
          </div>`;
      }
    } catch (e) {
      const bodyEl = document.getElementById('modal-body');
      if (bodyEl) bodyEl.innerHTML = `<div style="color:#dc2626;padding:14px">분석 실패: ${snEsc(e.message)}</div>`;
    }
  };

  window.snHjAiMail = async function () {
    if (!_hj.company.trim()) return setStatus('화주사명을 먼저 입력해주세요.', true);
    _busy = 'hj_mail';
    rerender();
    try {
      const st = loadState();
      const prof = st.profiles.hanjin;
      const ref = HJ_REFS.find((r) => r.id === _hj.refId) || HJ_REFS[0];
      const picked = HJ_STRENGTHS.filter((s) => _hj.strengths.includes(s.id));
      const prompt = [
        `[타겟 화주사] ${_hj.company} (${_hj.industry}) ${_hj.homepage}`,
        `[영업 단서/맥락] ${_hj.context || '정기 물류비 절감 및 3PL·간선 효율화'}`,
        `[목적] ${(HJ_GOALS.find((g) => g.id === _hj.goal) || HJ_GOALS[0]).label}`,
        `[강조 레퍼런스] ${ref.label}: ${ref.snippet}`,
        `[선택된 한진 강점] ${picked.map((p) => `${p.label}(${p.line})`).join(' / ')}`,
        `[첨부] ${_hj.attach.join(', ') || '없음'}`,
        `[발신자] ${prof.company} ${prof.team} ${prof.name} ${prof.title} | ${prof.phone} | ${prof.email}`,
        '자연스러운 한국어 비즈니스 문체로 제목 3안, 이메일 본문, 통화 30초 스크립트, 방문 15분 미팅 브리프, 공홈 문의폼 450자 요약을 작성해줘.',
      ].join('\n');

      const res = await callGemini({
        system: '너는 한진 물류사업부 최고 성과 영업 담당자다. AI 번역체 없이 실전 물류 영업 문서를 작성한다.',
        prompt,
        schema: {
          type: 'object',
          properties: {
            subjects: { type: 'array', items: { type: 'string' } },
            emailBody: { type: 'string' },
            callScript: { type: 'string' },
            visitBrief: { type: 'string' },
            inquiryShort: { type: 'string' },
          },
          required: ['subjects', 'emailBody', 'callScript', 'visitBrief', 'inquiryShort'],
        },
      });
      _hj.subjects = res.subjects || [];
      _hj.subject = _hj.subjects[0] || _hj.subject;
      _hj.body = res.emailBody || _hj.body;
      _hj.callScript = res.callScript || _hj.callScript;
      _hj.visitBrief = res.visitBrief || _hj.visitBrief;
      _hj.inquiryShort = res.inquiryShort || _hj.inquiryShort;
      setStatus('한진 4종 컨택 문서(메일·통화·방문·문의폼) 생성 완료!');
    } catch (e) {
      setStatus(`컨택 생성 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snHjSendMail = async function (via) {
    if (!_hj.company.trim()) return setStatus('화주사명을 먼저 입력해주세요.', true);
    if (!_hj.body.trim()) composeHjDraft();
    const items = HJ_STRENGTHS.filter((s) => _hj.strengths.includes(s.id)).map((s) => s.label);
    if (via === 'gmail') {
      window.open(`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(_hj.email.trim())}&su=${encodeURIComponent(_hj.subject)}&body=${encodeURIComponent(_hj.body)}`, '_blank');
      recordSent('hanjin', { company: _hj.company, email: _hj.email, items, subject: _hj.subject, body: _hj.body, channel: 'Gmail' });
      setStatus(`📨 Gmail 작성창 오픈 + '${_hj.company}' 컨택 이력 기록 완료`);
      return;
    }
    if (via === 'gas') {
      if (!_hj.email.trim()) return setStatus('수신 이메일을 입력해주세요.', true);
      _busy = 'hj_send';
      rerender();
      try {
        await tryGasSendMail(_hj.email.trim(), _hj.subject, _hj.body);
        recordSent('hanjin', { company: _hj.company, email: _hj.email, items, subject: _hj.subject, body: _hj.body, channel: 'GAS 자동발송' });
        setStatus(`✅ '${_hj.company}' 메일 자동 발송 + 이력 기록 완료`);
      } catch (e) {
        setStatus(e.message, true);
      } finally {
        _busy = '';
        rerender();
      }
      return;
    }
    await navigator.clipboard.writeText(`${_hj.subject}\n\n${_hj.body}`).catch(() => {});
    recordSent('hanjin', { company: _hj.company, email: _hj.email, items, subject: _hj.subject, body: _hj.body, channel: '복사/문의폼' });
    setStatus(`📋 복사 + '${_hj.company}' 컨택 이력 기록 완료`);
  };

  // ── 실시간 발굴 (양쪽 모드 완전 분리) ──
  window.snClearSignals = function (biz) {
    const targetBiz = biz || _biz;
    const st = loadState();
    st.signals[targetBiz] = [];
    saveState(st);
    setStatus(`${targetBiz === 'xo' ? '엑스오패키징' : '한진'} 실시간 신호 목록을 비웠습니다.`);
  };

  window.snRunDiscover = async function (quickQ) {
    const targetBiz = _biz;
    if (quickQ) _signalQ[targetBiz] = quickQ;
    _busy = `discover_${targetBiz}`;
    _msg = '';
    rerender();
    try {
      const q = (_signalQ[targetBiz] || '').trim();
      let prompt, system;
      if (targetBiz === 'xo') {
        system = '너는 한국 B2B 포장재(스티로폼·아이스팩·보냉박스·손잡이형파우치) 영업 리서처다. 대기업·중견기업(CJ, 오뚜기, 농심, 대상, 동원, 풀무원, 롯데, 신세계, 하림, 쿠팡, 컬리, 오리온, 크라운, SPC, 프레시지 등)과 도매몰·식자재몰·B2B업소용몰은 100% 제외하고, 소비자에게 직접 신선·냉동 택배를 판매하는 중소 스마트스토어·B2C 자사몰 소매 브랜드만 찾는다. 순수 JSON만 출력한다.';
        prompt = `구글 검색으로 "${q || '한우 정육 수산물 김치 반찬 간장게장 밀키트 수제떡 반려동물 화식 스마트스토어 자사몰'}" 관련 소비자에게 직접 신선·냉동 택배 판매하는 중소 소매 브랜드 8곳을 찾아줘. 대기업·중견·도매몰·식자재몰·오픈마켓·뉴스 제외. JSON:\n{"items":[{"companyName":"업체명","industry":"업종","url":"https://...","email":"","phone":"","box":"스티로폼/아이스팩/보냉박스/손잡이형파우치 중 추천","reason":"포장 수요 근거","salesAngle":"영업 포인트","score":85}]}`;
      } else {
        system = '너는 (주)한진 물류사업부 15년차 B2B 영업 전략가다. 구글 검색으로 한국 중견·대기업·제조/유통 화주의 신공장·증설·물류센터·3PL·수출 물동량 뉴스만 찾고, 소상공인 포장재·스마트스토어 내용은 절대 포함하지 않는다. 순수 JSON만 출력한다.';
        prompt = `구글 검색으로 최근 30일 내 한국 제조·식품·바이오·화장품·유통 화주 기업의 "${q || '신공장 착공 OR 공장 증설 OR 물류센터 신축 OR 3PL 위탁 OR 수출 물량 확대'}" 실제 뉴스 8건을 찾아줘. 물류회사·포장재업체 제외. JSON:\n{"items":[{"companyName":"기업명","industry":"업종","title":"기사 제목","url":"URL","box":"물류유형(신공장/냉장3PL/간선/수출 등)","reason":"물류 수요 근거","salesAngle":"한진 영업 접근 포인트","score":85}]}`;
      }
      const res = await callGemini({ system, prompt, useSearch: true });
      const items = Array.isArray(res) ? res : Array.isArray(res.items) ? res.items : [];
      const st = loadState();
      st.signals[targetBiz] = items.map((it, idx) => ({
        id: `sig_${Date.now()}_${idx}`,
        companyName: it.companyName || '미확인',
        industry: it.industry || (targetBiz === 'xo' ? '식품/신선' : '제조/물류'),
        title: it.title || `${it.companyName || ''} — ${it.box || ''}`,
        url: it.url || '',
        email: it.email || '',
        phone: it.phone || '',
        box: it.box || '',
        reason: it.reason || '',
        salesAngle: it.salesAngle || '',
        score: Number(it.score) || 75,
      }));
      saveState(st);
      setStatus(`[${targetBiz === 'xo' ? '엑스오패키징' : '한진'}] 실시간 AI 발굴 완료 (${items.length}건)`);
    } catch (e) {
      setStatus(`발굴 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snSaveSignalToTargets = function (idx) {
    const st = loadState();
    const s = st.signals[_biz][idx];
    if (!s) return;
    st.customTargets.unshift({
      id: `custom_${Date.now()}`,
      biz: _biz,
      industry: s.industry || 'AI발굴',
      name: s.companyName,
      url: s.url || '',
      emails: s.email ? [s.email] : [],
      phone: s.phone || '',
      inquiryUrl: s.url || '',
      mode: s.email ? '이메일' : s.phone ? '전화' : 'AI발굴',
      box: s.box || '',
    });
    saveState(st);
    setStatus(`'${s.companyName}'을(를) 내 DB에 저장했습니다.`);
  };

  window.snToggleContacted = function (id) {
    const st = loadState();
    st.contacted[id] = !st.contacted[id];
    saveState(st);
    rerender();
  };

  window.snOpenAddTarget = function () {
    openModal(
      `＋ [${_biz === 'xo' ? '엑스오패키징' : '한진'}] 타겟 기업 추가`,
      `
      <div class="form-group"><label>기업명 *</label><input id="sn-nt-name" class="form-control"></div>
      <div class="sn-grid-2">
        <div class="form-group"><label>업종</label><input id="sn-nt-ind" class="form-control" value="${_biz === 'xo' ? '정육/신선' : '식품/음료'}"></div>
        <div class="form-group"><label>홈페이지</label><input id="sn-nt-url" class="form-control" placeholder="https://..."></div>
        <div class="form-group"><label>이메일</label><input id="sn-nt-email" class="form-control"></div>
        <div class="form-group"><label>전화번호</label><input id="sn-nt-phone" class="form-control"></div>
      </div>
      <div class="form-group"><label>${_biz === 'xo' ? '추천 품목' : '메모'}</label><input id="sn-nt-box" class="form-control" placeholder="${_biz === 'xo' ? '스티로폼/아이스팩/보냉박스/손잡이형파우치' : '냉장 3PL'}"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
        <button class="btn btn-ghost" onclick="closeModal()">취소</button>
        <button class="btn btn-primary" onclick="snDoAddTarget()">등록</button>
      </div>`,
    );
  };

  window.snDoAddTarget = function () {
    const name = (document.getElementById('sn-nt-name')?.value || '').trim();
    if (!name) return alert('기업명을 입력하세요.');
    const email = (document.getElementById('sn-nt-email')?.value || '').trim();
    const phone = (document.getElementById('sn-nt-phone')?.value || '').trim();
    const st = loadState();
    st.customTargets.unshift({
      id: `custom_${Date.now()}`,
      biz: _biz,
      industry: document.getElementById('sn-nt-ind')?.value.trim() || '기타',
      name,
      url: document.getElementById('sn-nt-url')?.value.trim() || '',
      emails: email ? [email] : [],
      phone,
      inquiryUrl: '',
      mode: email ? '이메일' : phone ? '전화' : '직접등록',
      box: document.getElementById('sn-nt-box')?.value.trim() || '',
    });
    saveState(st);
    closeModal();
    setStatus(`'${name}' 추가 완료`);
  };

  // ── 한진 RFP / 견적 / 제안서 핸들러 ──
  window.snOnRfpFile = (el) => { _hj.rfpFile = (el.files && el.files[0]) || null; rerender(); };
  window.snAnalyzeRfp = async function () {
    if (!_hj.rfpFile && !_hj.rfpText.trim()) return setStatus('PDF·엑셀·워드 파일을 올리거나 텍스트를 붙여넣어 주세요.', true);
    _busy = 'rfp';
    rerender();
    try {
      let doc = null;
      let extraText = _hj.rfpText.trim();
      let fileName = _hj.rfpFile ? _hj.rfpFile.name : '직접 입력 문서';
      if (_hj.rfpFile) {
        const f = _hj.rfpFile;
        const ext = f.name.slice(f.name.lastIndexOf('.')).toLowerCase();
        if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
          if (typeof XLSX === 'undefined') throw new Error('XLSX 로딩 중입니다. 잠시 후 다시 시도하세요.');
          const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
          extraText = `${extraText}\n\n${wb.SheetNames.slice(0, 5).map((nm) => `[시트:${nm}]\n${XLSX.utils.sheet_to_csv(wb.Sheets[nm]).slice(0, 12000)}`).join('\n\n')}`.trim();
        } else if (ext === '.txt' || ext === '.md') {
          extraText = `${extraText}\n\n${(await f.text()).slice(0, 30000)}`.trim();
        } else {
          const mimeMap = { '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.doc': 'application/msword', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
          const b64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
            reader.onerror = reject;
            reader.readAsDataURL(f);
          });
          doc = { mimeType: mimeMap[ext] || f.type || 'application/pdf', base64: b64 };
        }
      }
      const res = await callGemini({
        system: '너는 대형 물류사 입찰 심사 팀장이다. 화주사 RFP/RFQ에서 요구조건, 독소조항, 페널티, SLA, 운송 구간을 정확히 추출한다.',
        prompt: `첨부 문서(${fileName})를 정밀 분석해줘.\n${extraText ? `[내용]\n${extraText.slice(0, 35000)}` : ''}\n문서에 없는 정보는 '문서 미기재'로 표기하고, 확인되는 운송 구간은 extractedLanes에 담아줘.`,
        doc,
        schema: {
          type: 'object',
          properties: {
            clientName: { type: 'string' },
            docType: { type: 'string' },
            summary: { type: 'string' },
            deadline: { type: 'string' },
            routeSummary: { type: 'string' },
            monthlyVolumeSummary: { type: 'string' },
            fitScore: { type: 'integer' },
            fitVerdict: { type: 'string' },
            requirements: { type: 'array', items: { type: 'object', properties: { item: { type: 'string' }, customerReq: { type: 'string' }, ourFit: { type: 'string' }, status: { type: 'string', enum: ['충족', '협의필요', '주의'] } }, required: ['item', 'customerReq', 'ourFit', 'status'] } },
            risks: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, severity: { type: 'string', enum: ['높음', '중간', '낮음'] }, mitigation: { type: 'string' } }, required: ['title', 'severity', 'mitigation'] } },
            questionsForClient: { type: 'array', items: { type: 'string' } },
            extractedLanes: { type: 'array', items: { type: 'object', properties: { origin: { type: 'string' }, destination: { type: 'string' }, vehicle: { type: 'string' }, qty: { type: 'integer' }, cur: { type: 'integer' } }, required: ['origin', 'destination', 'vehicle', 'qty', 'cur'] } },
          },
          required: ['clientName', 'docType', 'summary', 'deadline', 'routeSummary', 'monthlyVolumeSummary', 'fitScore', 'fitVerdict', 'requirements', 'risks', 'questionsForClient', 'extractedLanes'],
        },
      });
      _hj.rfpResult = { ...res, fileName };
      if (res.clientName && res.clientName !== '문서 미기재') _hj.company = res.clientName;
      setStatus(`'${fileName}' RFP 정밀 분석 완료`);
    } catch (e) {
      setStatus(`RFP 분석 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snApplyRfpLanes = function () {
    const r = _hj.rfpResult;
    if (r && r.extractedLanes && r.extractedLanes.length) {
      _hj.lanes = r.extractedLanes.map((l, i) => ({
        id: `rfp_${i}_${Date.now()}`,
        origin: l.origin || '상차지',
        destination: l.destination || '하차지',
        vehicle: l.vehicle || '5톤',
        qty: Number(l.qty) || 20,
        cur: Number(l.cur) || 0,
        our: l.cur ? Math.round(l.cur * 0.94) : 0,
        cost: l.cur ? Math.round(l.cur * 0.83) : 0,
      }));
      setStatus(`RFP 추출 ${_hj.lanes.length}개 구간을 견적 분석으로 넘겼습니다.`);
    }
    _tab = 'quote';
    rerender();
  };

  window.snUpdateLane = (i, k, v) => { _hj.lanes[i][k] = v; rerender(); };
  window.snAddLane = () => { _hj.lanes.push({ id: `l_${Date.now()}`, origin: '', destination: '', vehicle: '5톤', qty: 20, cur: 250000, our: 238000, cost: 205000 }); rerender(); };
  window.snDelLane = (i) => { _hj.lanes.splice(i, 1); rerender(); };

  window.snImportQuoteExcel = async function (input) {
    const f = input.files && input.files[0];
    if (!f) return;
    if (typeof XLSX === 'undefined') return setStatus('XLSX 라이브러리 로딩 중입니다.', true);
    try {
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
      let hIdx = 0;
      for (let i = 0; i < Math.min(10, rows.length); i++) if (/출발|상차|도착|차종|톤수|수량|대수|단가|운임/.test(rows[i].join(' '))) { hIdx = i; break; }
      const hdr = (rows[hIdx] || []).map((c) => String(c).replace(/\s+/g, ''));
      const col = (re) => hdr.findIndex((h) => re.test(h));
      const toN = (v) => { const n = Number(String(v || '').replace(/[^0-9.-]/g, '')); return Number.isFinite(n) ? Math.round(n) : 0; };
      const c0 = col(/출발|상차|거점/), c1 = col(/도착|하차|권역/), c2 = col(/차종|톤수/), c3 = col(/물량|대수|수량/), c4 = col(/현행|기존|단가|운임/), c5 = col(/제안|견적/), c6 = col(/원가|실행/);
      const parsed = [];
      for (let r = hIdx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row || row.every((x) => !String(x).trim())) continue;
        const o = String(row[c0 >= 0 ? c0 : 0] || '').trim();
        const d = String(row[c1 >= 0 ? c1 : 1] || '').trim();
        if (!o && !d || /합계|총계|소계|total/i.test(o + d)) continue;
        const cur = c4 >= 0 ? toN(row[c4]) : 0;
        const our = c5 >= 0 ? toN(row[c5]) : cur ? Math.round(cur * 0.94) : 0;
        const cost = c6 >= 0 ? toN(row[c6]) : our ? Math.round(our * 0.85) : 0;
        parsed.push({ id: `xl_${r}_${Date.now()}`, origin: o || '상차지', destination: d || '-', vehicle: c2 >= 0 ? String(row[c2] || '').trim() : '5톤', qty: (c3 >= 0 ? toN(row[c3]) : 10) || 10, cur, our, cost });
      }
      if (!parsed.length) return setStatus('유효한 구간 행을 찾지 못했습니다.', true);
      _hj.lanes = parsed;
      setStatus(`'${f.name}'에서 ${parsed.length}개 구간 불러오기 완료`);
    } catch (e) { setStatus(`엑셀 오류: ${e.message}`, true); } finally { input.value = ''; }
  };

  window.snReviewQuote = async function () {
    _busy = 'quote';
    rerender();
    try {
      const q = calcQuoteLanes(_hj.lanes);
      const lines = q.rows.map((r, i) => `${i + 1}) ${r.origin}→${r.destination} (${r.vehicle}) | 월 ${r.qty}대 | 현행 ${fmt(r.cur)} | 제안 ${fmt(r.our)} | 원가 ${fmt(r.cost)} | 마진 ${r.margin.toFixed(1)}%`);
      const res = await callGemini({
        system: '너는 대형 물류사 원가·견적 심사 팀장이다. 마진 위험 노선, 복화 원가절감안, 화주사 단가 방어 스크립트를 한국어로 작성한다.',
        prompt: `[화주] ${_hj.company || '검토 화주사'}\n[요약] 월 ${fmt(q.totalQty)}대 / 월매출 ${fmt(q.totalRev)}원(연 ${fmt(q.annualRev)}원) / 평균마진 ${q.avgMargin.toFixed(1)}% / 화주절감 ${q.savPct.toFixed(1)}%\n${_hj.quoteMemo ? `[메모] ${_hj.quoteMemo}\n` : ''}${lines.join('\n')}`,
        schema: {
          type: 'object',
          properties: {
            verdict: { type: 'string' },
            marginWarnings: { type: 'array', items: { type: 'string' } },
            costOptimizationIdeas: { type: 'array', items: { type: 'string' } },
            negotiationScript: { type: 'string' },
          },
          required: ['verdict', 'marginWarnings', 'costOptimizationIdeas', 'negotiationScript'],
        },
      });
      _hj.quoteReview = res;
      setStatus('Gemini 견적·마진 심사 완료');
    } catch (e) { setStatus(`견적 심사 오류: ${e.message}`, true); } finally { _busy = ''; rerender(); }
  };

  window.snFillQuickProposal = function () {
    const nm = _hj.company.trim() || '신규 화주사';
    _hj.proposal = {
      title: `${nm} 맞춤형 물류 운영 제안서`,
      subtitle: `${_hj.industry || '식품/제조'} 특화 ${_hj.serviceType} 효율화 및 총 물류비 절감 방안`,
      execHighlights: [
        { label: '예상 물류비 절감', value: '5.5 ~ 8.0%', desc: '권역 통합 배차 및 왕복 복화 연계로 공차율 최소화' },
        { label: '목표 정시 도착률', value: '99.2% 이상', desc: '전담 고정 차량 풀 + 본사 TMS 24시간 실시간 관제' },
        { label: '무중단 안정 이관', value: 'D-30 표준화', desc: '현장 실사·시범 배차·전담 PM 상주로 초기 리스크 0%' },
      ],
      painPoints: [
        { title: '성수기·급증 물량 배차 불안정', detail: '명절·프로모션 시 용차 단가 급등 및 미배차 리스크 발생' },
        { title: '단일 편도 운행에 따른 운임 부담', detail: '복화 연계 부재로 고정 간선비 절감 한계' },
        { title: '실시간 배송·온도 가시성 부족', detail: '수기 확인 위주 정산·추적으로 현장 대응 지연' },
      ],
      solutions: [
        { title: '고정·예비 이중 배차 체계', detail: '핵심 노선 고정차량 + 성수기 24시간 내 예비차 투입 풀 운영', impact: '성수기 미배차 0건' },
        { title: '인근 화주 복화·권역 통합', detail: '전국 거점·화주 네트워크 연계 복화 배차로 실행 원가 절감', impact: '물류비 5~8% 절감' },
        { title: '실시간 TMS 관제·e-POD', detail: 'GPS·온도·도착증빙 실시간 공유 및 월간 KPI 리포트 제공', impact: '관리 공수 60% 단축' },
        { title: '현장 안전·품질 표준화(TBM)', detail: '일일 출고 전 TBM 및 파손·오배송 원인 시정조치', impact: '클레임 40% 감소' },
      ],
      operationPoints: [
        { area: '거점 운영', plan: `${nm} 출고지 인접 한진 직영 거점 연계 및 크로스도킹 지원` },
        { area: '배차 체계', plan: '전담 고정 배차(80%) + 변동 탄력 풀(20%) 이중 운영' },
        { area: '비상 대응', plan: '차량 고장·사고 시 2시간 내 대체차 투입 및 즉시 보고' },
      ],
      kpiTargets: [
        { metric: '정시 도착률', target: '99.2% 이상', method: 'TMS GPS 도착 시각 기준 자동 집계' },
        { metric: '배차 이행률', target: '99.8% 이상', method: '전일 확정 오더 대비 당일 출고 실적' },
        { metric: '파손·오배송률', target: '0.05% 미만', method: 'e-POD 검수 및 월간 품질 리뷰' },
      ],
      schedule: [
        { phase: '1단계. 현장 실사', period: 'D-30 ~ D-21', tasks: '도크 점검, 노선·물량 확정, SLA 협의' },
        { phase: '2단계. 차량·IT 셋업', period: 'D-20 ~ D-10', tasks: '전담 기사 배정·교육, TMS 연동' },
        { phase: '3단계. 시범·본 오픈', period: 'D-9 ~ D+30', tasks: '파일럿 배차 후 전 노선 가동 및 집중 안정화' },
      ],
      closingMessage: `${nm}과 함께 성장하는 최적의 물류 파트너, 주식회사 한진이 되겠습니다.`,
    };
    setStatus('한진 표준 제안서 템플릿 채우기 완료!');
  };

  window.snGenerateProposal = async function () {
    if (!_hj.company.trim()) return setStatus('고객사명을 먼저 입력해주세요.', true);
    _busy = 'proposal';
    rerender();
    try {
      const st = loadState();
      const prof = st.profiles.hanjin;
      const q = _hj.lanes.length ? calcQuoteLanes(_hj.lanes) : null;
      const rfpCtx = _hj.rfpResult ? `요약:${_hj.rfpResult.summary} / 노선:${_hj.rfpResult.routeSummary} / 요구:${(_hj.rfpResult.requirements || []).map((x) => x.item).join(',')}` : '';
      const qCtx = q ? `월 ${fmt(q.totalQty)}대, 월 제안액 ${fmt(q.totalRev)}원(연 ${(q.annualRev / 1e8).toFixed(1)}억), 절감 ${q.savPct.toFixed(1)}%` : '';
      const res = await callGemini({
        system: '너는 한진 물류사업부 임원 보고 제안 PM이다. 개조식·수치 중심의 설득력 있는 한국어 PPTX 제안서 콘텐츠를 작성한다.',
        prompt: `[고객사] ${_hj.company} (${_hj.industry})\n[서비스] ${_hj.serviceType}\n${rfpCtx ? `[RFP] ${rfpCtx}\n` : ''}${qCtx ? `[견적] ${qCtx}\n` : ''}${_hj.extraNotes ? `[강조] ${_hj.extraNotes}\n` : ''}[제안사] ${prof.company} ${prof.team} (${prof.strength})`,
        schema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            subtitle: { type: 'string' },
            execHighlights: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'string' }, desc: { type: 'string' } }, required: ['label', 'value', 'desc'] } },
            painPoints: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title', 'detail'] } },
            solutions: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' }, impact: { type: 'string' } }, required: ['title', 'detail', 'impact'] } },
            operationPoints: { type: 'array', items: { type: 'object', properties: { area: { type: 'string' }, plan: { type: 'string' } }, required: ['area', 'plan'] } },
            kpiTargets: { type: 'array', items: { type: 'object', properties: { metric: { type: 'string' }, target: { type: 'string' }, method: { type: 'string' } }, required: ['metric', 'target', 'method'] } },
            schedule: { type: 'array', items: { type: 'object', properties: { phase: { type: 'string' }, period: { type: 'string' }, tasks: { type: 'string' } }, required: ['phase', 'period', 'tasks'] } },
            closingMessage: { type: 'string' },
          },
          required: ['title', 'subtitle', 'execHighlights', 'painPoints', 'solutions', 'operationPoints', 'kpiTargets', 'schedule', 'closingMessage'],
        },
      });
      _hj.proposal = res;
      setStatus('한진 맞춤 제안서 초안 생성 완료!');
    } catch (e) { setStatus(`제안서 생성 오류: ${e.message}`, true); } finally { _busy = ''; rerender(); }
  };

  window.snDownloadPptx = async function () {
    if (!_hj.proposal) return setStatus('먼저 제안서 초안을 생성하거나 템플릿을 채워주세요.', true);
    _busy = 'pptx';
    rerender();
    try {
      if (!window.PptxGenJS) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js';
          s.onload = resolve;
          s.onerror = () => reject(new Error('PPTX 라이브러리 로드 실패'));
          document.head.appendChild(s);
        });
      }
      const pptx = new window.PptxGenJS();
      pptx.layout = 'LAYOUT_WIDE';
      const st = loadState();
      const prof = st.profiles.hanjin;
      const d = _hj.proposal;
      const client = _hj.company || '고객사';
      const ROYAL = '00458C', DARK = '1B2A4A', ICE = 'EBF2F8', GRAY = 'F5F7FA', LINE = 'C8D2DE', INK = '1E293B', SUB = '5A677A', FONT = 'Malgun Gothic';
      const today = new Date().toISOString().slice(0, 10);
      let pno = 1;
      const chrome = (sl, sec, title, lead) => {
        pno++;
        sl.background = { color: 'FFFFFF' };
        sl.addShape('rect', { x: 0, y: 0, w: 13.333, h: 0.08, fill: { color: ROYAL } });
        sl.addText(sec, { x: 0.58, y: 0.24, w: 4, h: 0.24, fontSize: 9.5, bold: true, color: ROYAL, fontFace: FONT });
        sl.addText(title, { x: 0.58, y: 0.46, w: 11, h: 0.44, fontSize: 20, bold: true, color: DARK, fontFace: FONT });
        sl.addText(lead, { x: 0.58, y: 0.92, w: 12, h: 0.3, fontSize: 10.5, color: SUB, fontFace: FONT });
        sl.addShape('rect', { x: 0.58, y: 1.28, w: 12.17, h: 0.015, fill: { color: LINE } });
        sl.addText(`${prof.company}  |  ${client} 물류 제안서`, { x: 0.58, y: 7.12, w: 8, h: 0.24, fontSize: 8.5, color: SUB, fontFace: FONT });
        sl.addText(String(pno), { x: 11.8, y: 7.12, w: 0.95, h: 0.24, fontSize: 9, bold: true, color: ROYAL, align: 'right', fontFace: FONT });
      };
      const tbl = (hdrs, rows) => [
        hdrs.map((t) => ({ text: t, options: { bold: true, color: 'FFFFFF', fill: { color: DARK }, align: 'center', valign: 'middle' } })),
        ...rows.map((r, ri) => r.map((t, ci) => ({ text: String(t), options: { color: ci === 0 ? DARK : INK, bold: ci === 0, fill: { color: ri % 2 === 0 ? 'FFFFFF' : GRAY }, valign: 'middle' } }))),
      ];
      {
        const sl = pptx.addSlide();
        sl.addShape('rect', { x: 0, y: 0, w: 0.24, h: 7.5, fill: { color: ROYAL } });
        sl.addShape('rect', { x: 8.6, y: 0, w: 4.733, h: 7.5, fill: { color: DARK } });
        sl.addText(prof.company, { x: 0.8, y: 0.7, w: 6, h: 0.4, fontSize: 17, bold: true, color: ROYAL, fontFace: FONT });
        sl.addText(d.title || `${client} 물류 제안서`, { x: 0.8, y: 2.1, w: 7.3, h: 1.6, fontSize: 30, bold: true, color: DARK, fontFace: FONT });
        sl.addText(d.subtitle || '', { x: 0.8, y: 3.85, w: 7.2, h: 0.8, fontSize: 13.5, color: SUB, fontFace: FONT });
        sl.addShape('rect', { x: 0.8, y: 5.65, w: 6.8, h: 1.05, fill: { color: ICE }, line: { color: LINE, width: 0.6 } });
        sl.addText(`제출일: ${today}\n제출: ${prof.company} ${prof.team}\n담당: ${prof.name} ${prof.title} (${prof.phone})`, { x: 1.0, y: 5.78, w: 6.4, h: 0.8, fontSize: 10.5, color: DARK, fontFace: FONT });
        sl.addText('HANJIN\nLOGISTICS', { x: 9.0, y: 2.8, w: 4.0, h: 1.8, fontSize: 28, bold: true, color: 'FFFFFF', align: 'center', fontFace: FONT });
      }
      {
        const sl = pptx.addSlide();
        chrome(sl, '01 . EXECUTIVE SUMMARY', '제안 핵심 요약', `${client} 물류 경쟁력 강화를 위한 핵심 제안 가치`);
        (d.execHighlights || []).slice(0, 3).forEach((c, i) => {
          const cx = 0.58 + i * 4.16;
          sl.addShape('rect', { x: cx, y: 1.56, w: 3.85, h: 2.3, fill: { color: i === 0 ? ICE : GRAY }, line: { color: LINE, width: 0.7 } });
          sl.addShape('rect', { x: cx, y: 1.56, w: 3.85, h: 0.06, fill: { color: ROYAL } });
          sl.addText(c.label, { x: cx + 0.2, y: 1.78, w: 3.45, h: 0.3, fontSize: 11, bold: true, color: ROYAL, fontFace: FONT });
          sl.addText(c.value, { x: cx + 0.2, y: 2.15, w: 3.45, h: 0.55, fontSize: 22, bold: true, color: DARK, fontFace: FONT });
          sl.addText(c.desc, { x: cx + 0.2, y: 2.82, w: 3.45, h: 0.85, fontSize: 10.5, color: INK, fontFace: FONT });
        });
        sl.addShape('rect', { x: 0.58, y: 4.2, w: 12.17, h: 2.5, fill: { color: 'FFFFFF' }, line: { color: ROYAL, width: 1 } });
        sl.addText((d.solutions || []).slice(0, 3).map((s) => `• ${s.title}: ${s.detail} (${s.impact})`).join('\n\n'), { x: 0.85, y: 4.45, w: 11.6, h: 2.0, fontSize: 11, color: INK, fontFace: FONT });
      }
      {
        const sl = pptx.addSlide();
        chrome(sl, '02 . 현황 및 과제', `${client} 물류 운영 핵심 과제 진단`, '현장 운영 및 비용 구조 개선 포인트');
        (d.painPoints || []).slice(0, 4).forEach((p, i) => {
          const py = 1.56 + i * 1.3;
          sl.addShape('rect', { x: 0.58, y: py, w: 12.17, h: 1.1, fill: { color: GRAY }, line: { color: LINE, width: 0.6 } });
          sl.addShape('rect', { x: 0.58, y: py, w: 0.09, h: 1.1, fill: { color: ROYAL } });
          sl.addText(`0${i + 1}. ${p.title}`, { x: 0.85, y: py + 0.12, w: 11.5, h: 0.32, fontSize: 12.5, bold: true, color: DARK, fontFace: FONT });
          sl.addText(p.detail, { x: 0.85, y: py + 0.48, w: 11.5, h: 0.5, fontSize: 10.5, color: INK, fontFace: FONT });
        });
      }
      {
        const sl = pptx.addSlide();
        chrome(sl, '03 . 맞춤형 솔루션', '핵심 물류 혁신 및 효율화 방안', '원가 절감·정시율 제고·실시간 가시성 동시 확보');
        (d.solutions || []).slice(0, 4).forEach((s, i) => {
          const sx = 0.58 + (i % 2) * 6.22, sy = 1.56 + Math.floor(i / 2) * 2.65;
          sl.addShape('rect', { x: sx, y: sy, w: 5.95, h: 2.4, fill: { color: 'FFFFFF' }, line: { color: LINE, width: 0.8 } });
          sl.addShape('rect', { x: sx, y: sy, w: 5.95, h: 0.42, fill: { color: i === 0 ? ROYAL : DARK } });
          sl.addText(`SOLUTION 0${i + 1} | ${s.title}`, { x: sx + 0.18, y: sy + 0.06, w: 5.6, h: 0.3, fontSize: 11.5, bold: true, color: 'FFFFFF', fontFace: FONT });
          sl.addText(s.detail, { x: sx + 0.2, y: sy + 0.56, w: 5.55, h: 1.12, fontSize: 10.5, color: INK, fontFace: FONT });
          sl.addShape('rect', { x: sx + 0.2, y: sy + 1.82, w: 5.55, h: 0.42, fill: { color: ICE } });
          sl.addText(`기대효과: ${s.impact}`, { x: sx + 0.32, y: sy + 1.88, w: 5.3, h: 0.3, fontSize: 10, bold: true, color: ROYAL, fontFace: FONT });
        });
      }
      if (_hj.lanes.length) {
        const sl = pptx.addSlide();
        const q = calcQuoteLanes(_hj.lanes);
        chrome(sl, '04 . 제안 견적', '구간별 제안 운임 및 비용 절감 요약', `월 ${fmt(q.totalQty)}대 · 연 ${(q.annualRev / 1e8).toFixed(1)}억원 규모`);
        sl.addTable(tbl(['운송 구간', '차종', '월 대수', '현행 단가', '제안 단가', '월 제안액'], q.rows.slice(0, 8).map((r) => [`${r.origin} → ${r.destination}`, r.vehicle, `${r.qty}대`, r.cur ? `${fmt(r.cur)}원` : '-', `${fmt(r.our)}원`, `${fmt(Math.round(r.rev / 10000))}만원`])), {
          x: 0.58, y: 1.6, w: 12.17, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.52, colW: [3.6, 1.5, 1.2, 1.8, 1.8, 2.27],
        });
      }
      {
        const sl = pptx.addSlide();
        chrome(sl, '05 . 운영 · KPI · 일정', '운영 체계 · SLA 목표 및 이관 로드맵', '무중단 이관 및 투명한 성과 관리');
        sl.addTable(tbl(['운영 영역', '실행 계획'], (d.operationPoints || []).slice(0, 4).map((o) => [o.area, o.plan])), { x: 0.58, y: 1.54, w: 6.0, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.68, colW: [1.7, 4.3] });
        sl.addTable(tbl(['KPI', '목표', '관리 방안'], (d.kpiTargets || []).slice(0, 4).map((k) => [k.metric, k.target, k.method])), { x: 6.78, y: 1.54, w: 5.97, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.68, colW: [1.5, 1.4, 3.07] });
        sl.addTable(tbl(['추진 단계', '기간', '주요 과업'], (d.schedule || []).slice(0, 4).map((s) => [s.phase, s.period, s.tasks])), { x: 0.58, y: 4.55, w: 12.17, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.52, colW: [2.4, 2.0, 7.77] });
      }
      {
        const sl = pptx.addSlide();
        sl.background = { color: ICE };
        sl.addShape('rect', { x: 0, y: 0, w: 13.333, h: 0.1, fill: { color: ROYAL } });
        sl.addText('감사합니다', { x: 0, y: 2.3, w: 13.333, h: 0.9, fontSize: 38, bold: true, color: DARK, align: 'center', fontFace: FONT });
        sl.addText(d.closingMessage || '', { x: 1.2, y: 3.35, w: 10.9, h: 0.6, fontSize: 14, color: SUB, align: 'center', fontFace: FONT });
        sl.addShape('rect', { x: 3.6, y: 4.35, w: 6.1, h: 1.15, fill: { color: 'FFFFFF' }, line: { color: LINE, width: 0.8 } });
        sl.addText(`${prof.company}  |  ${prof.team}\n${prof.name} ${prof.title}  |  ${prof.phone}  |  ${prof.email}`, { x: 3.7, y: 4.5, w: 5.9, h: 0.85, fontSize: 11, bold: true, color: DARK, align: 'center', valign: 'middle', fontFace: FONT });
      }
      await pptx.writeFile({ fileName: `${client.replace(/[\\/:*?"<>|]/g, '_')}_한진물류_제안서_${today}.pptx` });
      setStatus('한진 16:9 PPTX 다운로드를 시작했습니다!');
    } catch (e) { setStatus(`PPTX 오류: ${e.message}`, true); } finally { _busy = ''; rerender(); }
  };

  window.snSetSigQ = (v) => { _signalQ[_biz] = v; };
  window.snSetSearch = (v) => { _search = v; rerender(); };
  window.snSetInd = (v) => { _industry = v; rerender(); };
  window.snSetFilter = (v) => { _filterMode = v; rerender(); };
  window.snSetXoCh = (v) => { _xoChFilter = v; rerender(); };
  window.snSetXoSort = (v) => { _xoSort = v; rerender(); };
  window.snEditProp = (k, v) => { if (_hj.proposal) _hj.proposal[k] = v; };

  function shortUrlLabel(u) {
    if (!u) return '';
    if (u.includes('vertexaisearch.cloud.google.com')) return '기사 보기';
    const clean = u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '');
    return clean.length > 26 ? `${clean.slice(0, 24)}…` : clean;
  }

  function fmtKorStat(n) {
    const num = Number(n) || 0;
    if (!num) return '';
    if (num >= 10000) return `${(num / 10000).toFixed(num >= 100000 ? 0 : 1)}만`;
    return num.toLocaleString();
  }

  // ── 엑스오패키징 전용 렌더러 (자동 메일 + 4품목 체크박스 + 발송 이력 관리) ──
  function renderXoView(st, targets) {
    const xoTargets = [...st.customTargets.filter((t) => t.biz === 'xo'), ...targets.filter((t) => t.biz === 'xo')];
    const hist = st.sentHistory.xo || [];
    if (!_xo.body) composeXoDraft();

    const tabsHtml = `
      <div class="sn-tabs">
        <button class="sn-tab ${_xoTab === 'mail' ? 'on xo' : ''}" onclick="snSwitchXoTab('mail')">✉️ 1. 품목 체크 · 메일 자동 작성 & 발송</button>
        <button class="sn-tab ${_xoTab === 'history' ? 'on xo' : ''}" onclick="snSwitchXoTab('history')">📋 2. 발송 이력 관리 (${hist.length}) · 중소업체 DB (${xoTargets.length})</button>
      </div>`;

    if (_xoTab === 'mail') {
      return tabsHtml + `
        <div class="sn-grid-2-wide">
          <div class="sn-card">
            <div class="sn-card-head">
              <div class="sn-card-h">📦 받는 중소업체 & 제안 품목 선택</div>
              <select class="form-control" style="width:210px" onchange="if(this.value)snXoPickTarget(this.value)">
                <option value="">▾ 내 DB에서 업체 바로 고르기</option>
                ${xoTargets.map((t) => `<option value="${encodeURIComponent(JSON.stringify(t))}" ${t.name === _xo.company ? 'selected' : ''}>${snEsc(t.name)} (${snEsc((t.emails && t.emails[0]) || '메일없음')})</option>`).join('')}
              </select>
            </div>

            <div class="sn-grid-2" style="margin-bottom:10px">
              <div class="form-group"><label>업체명 *</label><input class="form-control" placeholder="예: 초정한우" value="${snEsc(_xo.company)}" oninput="snXoSetCompose('company',this.value)"></div>
              <div class="form-group"><label>업종</label><input class="form-control" value="${snEsc(_xo.industry)}" oninput="snXoSet('industry',this.value)"></div>
              <div class="form-group"><label>수신 이메일</label><input class="form-control" placeholder="sales@company.co.kr" value="${snEsc(_xo.email)}" oninput="snXoSet('email',this.value)"></div>
              <div class="form-group"><label>전화 / 홈페이지</label><input class="form-control" placeholder="043-... 또는 https://..." value="${snEsc(_xo.phone || _xo.homepage)}" oninput="snXoSet('phone',this.value)"></div>
            </div>

            <div class="form-group">
              <label style="font-weight:700;color:#0f172a;margin-bottom:6px;display:block">✅ 제안할 품목 체크 (체크한 품목 내용이 메일에 자동 작성됩니다)</label>
              <div class="sn-prod-grid">
                ${XO_PRODUCTS.map((p) => {
                  const on = _xo.products.includes(p.id);
                  return `
                    <label class="sn-prod-box ${on ? 'on' : ''}">
                      <input type="checkbox" ${on ? 'checked' : ''} onchange="snXoToggleProd('${p.id}')" style="margin-top:3px;width:16px;height:16px;accent-color:#0f766e">
                      <div>
                        <div class="sn-prod-name">${p.name}</div>
                        <div class="sn-prod-desc">${p.desc}</div>
                      </div>
                    </label>`;
                }).join('')}
              </div>
            </div>

            <div class="sn-grid-2">
              <div class="form-group">
                <label>멘트 톤</label>
                <select class="form-control" onchange="snXoSet('tone',this.value)">
                  ${['담백·실무', '짧고 직구', '무료샘플 강조'].map((t) => `<option ${t === _xo.tone ? 'selected' : ''}>${t}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label>추가 메모 (규격·지역·특이사항)</label>
                <input class="form-control" placeholder="예: 10호 박스 월 2천개 추정, 수도권 직배송" value="${snEsc(_xo.extra)}" oninput="snXoSet('extra',this.value)">
              </div>
            </div>

            <button class="btn btn-success" style="width:100%;justify-content:center;padding:11px" ${_busy === 'xo_mail' ? 'disabled' : ''} onclick="snXoAiDraft()">
              ${_busy === 'xo_mail' ? '✨ Gemini가 선택 품목 맞춤 멘트 작성 중...' : '✨ Gemini AI로 선택 품목 맞춤 멘트 고도화'}
            </button>
          </div>

          <div class="sn-card">
            <div class="sn-card-head">
              <div class="sn-card-h">✉️ 완성된 메일 멘트 · 원클릭 발송 & 이력 기록</div>
              <span class="sn-pill teal">${XO_PRODUCTS.filter((p) => _xo.products.includes(p.id)).map((p) => p.name).join(' · ') || '품목 미선택'}</span>
            </div>

            ${_xo.subjects.length > 1 ? `
              <div class="form-group">
                <label>추천 제목 (클릭해 전환)</label>
                <div class="sn-chips">
                  ${_xo.subjects.map((s, i) => `<span class="sn-chip xo ${_xo.subject === s ? 'on' : ''}" onclick="snXoSet('subject',decodeURIComponent('${encodeURIComponent(s)}'));snRerender()">제목 ${i + 1}</span>`).join('')}
                </div>
              </div>` : ''}

            <div class="form-group">
              <label>메일 제목</label>
              <input class="form-control" style="font-weight:700" value="${snEsc(_xo.subject)}" oninput="snXoSet('subject',this.value)">
            </div>
            <div class="form-group">
              <label>메일 본문 (바로 수정 가능)</label>
              <textarea class="form-control" rows="10" oninput="snXoSet('body',this.value)">${snEsc(_xo.body)}</textarea>
            </div>

            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
              <button class="btn btn-success" style="flex:1;justify-content:center" onclick="snXoSend('gmail')">📨 Gmail로 바로 보내기 + 이력 기록</button>
              <button class="btn btn-primary" ${_busy === 'xo_send' ? 'disabled' : ''} onclick="snXoSend('gas')">⚡ GAS 자동발송 + 기록</button>
              <button class="btn btn-ghost" onclick="snXoSend('copy')">📋 복사 + 보냄 기록</button>
            </div>

            <div class="form-group">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
                <label style="margin:0">공홈 [문의하기] 폼 붙여넣기용 (${_xo.inquiryShort.length}자)</label>
                <button class="btn btn-ghost btn-sm" onclick="snCopy('${encodeURIComponent(_xo.inquiryShort)}','문의글')">복사</button>
              </div>
              <textarea class="form-control" rows="3" oninput="snXoSet('inquiryShort',this.value)">${snEsc(_xo.inquiryShort)}</textarea>
            </div>

            <div style="background:#ecfdf5;border-left:4px solid #0f766e;padding:10px 12px;border-radius:6px;font-size:12.5px">
              <strong>📞 전화 15초 오프닝:</strong> ${snEsc(_xo.phoneOpening)}
            </div>
          </div>
        </div>`;
    }

    // 발송 이력 관리 + 중소업체 DB & AI 발굴
    const replied = hist.filter((h) => ['회신옴', '샘플발송', '거래성사'].includes(h.status)).length;
    const won = hist.filter((h) => h.status === '거래성사').length;
    const sigs = st.signals.xo || [];
    const filtHist = _xo.histFilter === '전체' ? hist : hist.filter((h) => h.status === _xo.histFilter);

    return tabsHtml + `
      <div class="sn-kpi-grid">
        <div class="sn-kpi xo"><div class="sn-kpi-lb">총 발송 이력</div><div class="sn-kpi-v">${hist.length}건</div></div>
        <div class="sn-kpi ok"><div class="sn-kpi-lb">회신 · 샘플 진행</div><div class="sn-kpi-v">${replied}건</div></div>
        <div class="sn-kpi"><div class="sn-kpi-lb">거래 성사</div><div class="sn-kpi-v">${won}건</div></div>
        <div class="sn-kpi warn"><div class="sn-kpi-lb">보유 중소 타겟 DB</div><div class="sn-kpi-v">${xoTargets.length}곳</div></div>
      </div>

      <div class="sn-card" style="margin-bottom:16px">
        <div class="sn-card-head">
          <div class="sn-card-h">📋 엑스오패키징 메일 발송 이력 (멘트 포함 자동 보관)</div>
          <div class="sn-chips">
            ${['전체', '발송완료', '회신옴', '샘플발송', '거래성사', '보류'].map((s) => `<span class="sn-chip xo ${_xo.histFilter === s ? 'on' : ''}" onclick="snXoSet('histFilter','${s}');snRerender()">${s}</span>`).join('')}
          </div>
        </div>
        ${!filtHist.length ? `<div class="empty-state"><div>아직 발송 이력이 없습니다. [1. 메일 작성 & 발송] 탭에서 보내시면 자동으로 쌓입니다.</div></div>` : `
          <div class="table-wrapper">
            <table>
              <thead><tr><th>발송일시</th><th>업체명</th><th>이메일</th><th>제안 품목</th><th>제목 / 멘트</th><th>진행 상태</th><th>메모</th><th style="width:40px"></th></tr></thead>
              <tbody>
                ${filtHist.map((h) => `
                  <tr>
                    <td style="font-size:12px;white-space:nowrap">${snEsc(h.time)}</td>
                    <td><strong>${snEsc(h.company)}</strong></td>
                    <td style="font-size:12px">${snEsc(h.email || '-')}</td>
                    <td>${(h.items || []).map((it) => `<span class="sn-pill teal" style="margin:1px">${snEsc(it)}</span>`).join('')}</td>
                    <td style="font-size:12.5px">
                      <div>${snEsc(h.subject).slice(0, 38)}</div>
                      <button class="btn btn-ghost btn-sm" style="margin-top:3px" onclick="snViewSentBody('xo','${h.id}')">멘트 보기</button>
                    </td>
                    <td>
                      <select class="form-control" style="padding:4px 8px;font-size:12px;width:96px" onchange="snUpdateSentStatus('xo','${h.id}','status',this.value)">
                        ${['발송완료', '회신옴', '샘플발송', '거래성사', '보류'].map((opt) => `<option ${h.status === opt ? 'selected' : ''}>${opt}</option>`).join('')}
                      </select>
                    </td>
                    <td><input class="form-control" style="padding:4px 8px;font-size:12px;min-width:120px" placeholder="회신/샘플 메모" value="${snEsc(h.memo || '')}" onchange="snUpdateSentStatus('xo','${h.id}','memo',this.value)"></td>
                    <td><button class="btn btn-ghost btn-sm" onclick="snDeleteSent('xo','${h.id}')">✕</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="sn-card" style="margin-bottom:16px">
        <div class="sn-card-head">
          <div class="sn-card-h">🔍 대기업·중견·도매몰 제외 중소 소매·스마트스토어 브랜드 AI 발굴</div>
          <div class="sn-chips">
            ${['한우 정육 스마트스토어', '국산 수제김치 자사몰', '수제 반찬 정기배송', '간장게장 새우장 택배', '강아지 화식 생식', '수제 떡 베이글 냉동택배'].map((kw) => `<span class="sn-chip xo" onclick="snRunDiscover('${kw}')">${kw}</span>`).join('')}
          </div>
        </div>
        <div class="filter-bar">
          <input class="form-control" style="flex:1" placeholder="업종·지역 직접 입력 (예: 전라도 수제김치 자사몰, 남도 간장게장 스마트스토어)" value="${snEsc(_signalQ.xo)}" oninput="snSetSigQ(this.value)">
          <button class="btn btn-success" ${_busy === 'discover_xo' ? 'disabled' : ''} onclick="snRunDiscover()">${_busy === 'discover_xo' ? 'AI 탐색 중...' : '🔍 중소 소매브랜드 실시간 발굴'}</button>
          ${sigs.length ? `<button class="btn btn-ghost btn-sm" onclick="snClearSignals('xo')">🧹 비우기</button>` : ''}
        </div>
        ${sigs.length ? `<div style="display:grid;gap:8px">${sigs.map((s, idx) => `
          <div class="sn-sig-card xo">
            <div style="flex:1;min-width:220px">
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
                <span class="sn-pill ok">${s.score}점</span>
                <strong>${snEsc(s.companyName)}</strong>
                <span class="sn-pill teal">${snEsc(s.box || '보냉/박스')}</span>
                ${s.email ? `<span style="font-size:12px;color:#0f766e">${snEsc(s.email)}</span>` : ''}
                ${s.phone ? `<span style="font-size:12px">${snEsc(s.phone)}</span>` : ''}
              </div>
              <div style="font-size:12.5px;color:#475569">${snEsc(s.reason)}</div>
              ${s.url ? `<a href="${snEsc(s.url)}" target="_blank" style="font-size:12px">${snEsc(s.url)} ↗</a>` : ''}
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-ghost btn-sm" onclick="snSaveSignalToTargets(${idx})">＋ DB저장</button>
              <button class="btn btn-success btn-sm" onclick="snXoPickTarget('${encodeURIComponent(JSON.stringify({ name: s.companyName, industry: s.industry, email: s.email, phone: s.phone, url: s.url }))}')">✉️ 메일 쓰기</button>
            </div>
          </div>`).join('')}</div>` : ''}
      </div>

      ${(() => {
        const xoInds = ['전체', ...Array.from(new Set(xoTargets.map((t) => t.industry).filter(Boolean)))];
        const emailCnt = xoTargets.filter((t) => t.emails && t.emails[0]).length;
        const ssCnt = xoTargets.filter((t) => t.smartstoreUrl || (t.channel || '').includes('스마트스토어')).length;
        const q = _search.trim().toLowerCase();
        const filteredXo = xoTargets.filter((t) => {
          if (_xoChFilter === 'email' && !(t.emails && t.emails[0])) return false;
          if (_xoChFilter === 'smartstore' && !(t.smartstoreUrl || (t.channel || '').includes('스마트스토어'))) return false;
          if (_industry !== '전체' && t.industry !== _industry) return false;
          if (q && ![t.name, t.industry, t.channel, t.box, t.note, t.grade, (t.emails || []).join(' '), t.phone].join(' ').toLowerCase().includes(q)) return false;
          return true;
        });
        filteredXo.sort((a, b) => {
          if (_xoSort === 'followers') return (b.followers || 0) - (a.followers || 0) || (b.wish || 0) - (a.wish || 0) || ((b.emails && b.emails[0]) ? 1 : 0) - ((a.emails && a.emails[0]) ? 1 : 0);
          if (_xoSort === 'wish') return (b.wish || 0) - (a.wish || 0) || (b.followers || 0) - (a.followers || 0);
          if (_xoSort === 'reviews') return (b.reviews || 0) - (a.reviews || 0) || (b.followers || 0) - (a.followers || 0);
          return (((b.emails && b.emails[0]) ? 1 : 0) - ((a.emails && a.emails[0]) ? 1 : 0)) || (b.followers || 0) - (a.followers || 0);
        });
        return `<div class="sn-card">
        <div class="sn-card-head">
          <div class="sn-card-h">🏢 엑스오패키징 중소 소매·스마트스토어 타겟 DB (${filteredXo.length} / ${xoTargets.length}곳)</div>
          <button class="btn btn-ghost btn-sm" onclick="snOpenAddTarget()">＋ 업체 직접 추가</button>
        </div>
        <div class="sn-chips" style="margin-bottom:10px">
          <span class="sn-chip xo ${_xoChFilter === 'all' ? 'on' : ''}" style="${_xoChFilter === 'all' ? 'background:#0f766e;color:#fff;border-color:#0f766e' : ''}" onclick="snSetXoCh('all')">전체 (${xoTargets.length}곳)</span>
          <span class="sn-chip xo ${_xoChFilter === 'email' ? 'on' : ''}" style="${_xoChFilter === 'email' ? 'background:#0f766e;color:#fff;border-color:#0f766e' : ''}" onclick="snSetXoCh('email')">✉️ 이메일 확보 (${emailCnt}곳)</span>
          <span class="sn-chip xo ${_xoChFilter === 'smartstore' ? 'on' : ''}" style="${_xoChFilter === 'smartstore' ? 'background:#0f766e;color:#fff;border-color:#0f766e' : ''}" onclick="snSetXoCh('smartstore')">🟢 스마트스토어 인기셀러 (${ssCnt}곳)</span>
        </div>
        <div class="filter-bar" style="margin-bottom:10px">
          <input class="form-control" style="flex:1;min-width:170px" placeholder="업체명·업종·이메일·품목 검색..." value="${snEsc(_search)}" oninput="snSetSearch(this.value)">
          <select class="form-control" style="width:145px" onchange="snSetInd(this.value)">
            ${xoInds.map((ind) => `<option value="${snEsc(ind)}" ${ind === _industry ? 'selected' : ''}>${snEsc(ind)}</option>`).join('')}
          </select>
          <select class="form-control" style="width:160px" onchange="snSetXoSort(this.value)">
            <option value="followers" ${_xoSort === 'followers' ? 'selected' : ''}>❤️ 관심고객 많은 순</option>
            <option value="wish" ${_xoSort === 'wish' ? 'selected' : ''}>⭐ 찜 많은 순</option>
            <option value="reviews" ${_xoSort === 'reviews' ? 'selected' : ''}>💬 리뷰 많은 순</option>
            <option value="email" ${_xoSort === 'email' ? 'selected' : ''}>✉️ 이메일 확보 우선</option>
          </select>
        </div>
        <div class="table-wrapper">
          <table>
            <thead><tr><th style="width:40px">발송</th><th>업체명 / 채널</th><th>관심고객 · 찜 · 리뷰</th><th>업종</th><th>이메일 / 전화</th><th>추천 품목</th><th style="width:92px">메일</th></tr></thead>
            <tbody>
              ${filteredXo.map((t) => {
                const done = Boolean(st.contacted[t.id]);
                const chBadge = t.channel ? `<span class="sn-pill ${t.channel.includes('스마트스토어') ? 'ok' : ''}" style="font-size:10.5px;margin-left:4px">${snEsc(t.channel)}</span>` : '';
                const grBadge = t.grade ? `<span class="sn-pill" style="font-size:10px;margin-left:3px;background:#fef3c7;color:#92400e">${snEsc(t.grade)}</span>` : '';
                const statBits = [];
                if (t.followers) statBits.push(`<span style="color:#be123c;font-weight:700">❤️ 관심 ${fmtKorStat(t.followers)}</span>`);
                if (t.wish) statBits.push(`<span style="color:#b45309">⭐ 찜 ${fmtKorStat(t.wish)}</span>`);
                if (t.reviews) statBits.push(`<span style="color:#475569">💬 리뷰 ${fmtKorStat(t.reviews)}</span>`);
                const emailVal = (t.emails && t.emails[0]) || '';
                return `<tr style="${done ? 'opacity:.55' : ''}">
                  <td><input type="checkbox" ${done ? 'checked' : ''} onchange="snToggleContacted('${snEsc(t.id)}')"></td>
                  <td>
                    <div><strong>${snEsc(t.name)}</strong>${chBadge}${grBadge}</div>
                    ${t.note ? `<div style="font-size:11.5px;color:#64748b">${snEsc(t.note)}</div>` : ''}
                    <div style="display:flex;gap:8px;flex-wrap:wrap">
                      ${t.url && !t.url.includes('smartstore.naver.com') && !t.url.includes('brand.naver.com') ? `<a href="${snEsc(t.url)}" target="_blank" style="font-size:11.5px">공식몰 ↗</a>` : ''}
                      ${t.smartstoreUrl ? `<a href="${snEsc(t.smartstoreUrl)}" target="_blank" style="font-size:11.5px;color:#059669">스마트스토어 ↗</a>` : ''}
                    </div>
                  </td>
                  <td style="font-size:12px;line-height:1.5;white-space:nowrap">${statBits.length ? statBits.join('<br>') : '<span style="color:#94a3b8">-</span>'}</td>
                  <td><span class="sn-pill">${snEsc(t.industry)}</span></td>
                  <td style="font-size:12px">${emailVal ? `<span style="color:#0f766e;font-weight:600">${snEsc(emailVal)}</span>` : '<span style="color:#94a3b8">스토어확인</span>'}${t.phone ? `<div>${snEsc(t.phone)}</div>` : ''}</td>
                  <td><span class="sn-pill teal">${snEsc(t.box || '보냉/박스')}</span></td>
                  <td><button class="btn btn-success btn-sm" onclick="snXoPickTarget('${encodeURIComponent(JSON.stringify(t))}')">✉️ 메일</button></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
      })()}`;
  }

  // ── 한진 영업네비 전용 렌더러 (hj-sales-navi 풀 기능 + 고급 UI) ──
  function renderHjView(st, targets) {
    const hjTargets = [...st.customTargets.filter((t) => t.biz === 'hanjin'), ...targets.filter((t) => t.biz === 'hanjin')];
    const hist = st.sentHistory.hanjin || [];
    if (!_hj.body) composeHjDraft();

    const tabs = [
      ['signals', `📡 1. 물류신호 · 기업DB (${hjTargets.length})`],
      ['mail', `✉️ 2. 컨택 스튜디오 (${hist.length})`],
      ['rfp', '📄 3. RFP 정밀 분석'],
      ['quote', '🧮 4. 견적 · 마진 분석'],
      ['proposal', '📊 5. 제안서 · 16:9 PPTX'],
    ];

    const navHtml = `
      <div class="sn-tabs">
        ${tabs.map(([k, lb]) => `<button class="sn-tab ${_tab === k ? 'on' : ''}" onclick="snSwitchTab('${k}')">${lb}</button>`).join('')}
      </div>
      ${_hj.company ? `
        <div class="sn-ctx-bar">
          <div>현재 작업 화주: <strong>${snEsc(_hj.company)}</strong> <span class="sn-pill blue" style="margin-left:6px">${snEsc(_hj.industry)}</span> ${_hj.email ? `<span style="opacity:.8;margin-left:8px">${snEsc(_hj.email)}</span>` : ''} ${_hj.rfpResult ? `<span class="sn-pill ok" style="margin-left:6px">RFP ${_hj.rfpResult.fitScore}점</span>` : ''}</div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-sm btn-ghost" style="color:#fff;border-color:#475569" onclick="snSwitchTab('mail')">컨택</button>
            <button class="btn btn-sm btn-ghost" style="color:#fff;border-color:#475569" onclick="snSwitchTab('rfp')">RFP</button>
            <button class="btn btn-sm btn-ghost" style="color:#fff;border-color:#475569" onclick="snSwitchTab('quote')">견적</button>
            <button class="btn btn-sm btn-primary" onclick="snSwitchTab('proposal')">제안서 PPTX</button>
          </div>
        </div>` : ''}`;

    if (_tab === 'signals') {
      const autoSignals = hjTargets.filter((t) => t.source === 'auto_signal' || (t.id && String(t.id).startsWith('hj_auto_')));
      const userDbTargets = hjTargets.filter((t) => !(t.source === 'auto_signal' || (t.id && String(t.id).startsWith('hj_auto_'))));
      const sigs = st.signals.hanjin || [];
      const emailCnt = hjTargets.filter((t) => t.emails && t.emails.length).length;
      const inqCnt = hjTargets.filter((t) => t.inquiryUrl).length;
      const doneCnt = hjTargets.filter((t) => st.contacted[t.id]).length;

      const subTabHtml = `
        <div class="sn-kpi-grid">
          <div class="sn-kpi"><div class="sn-kpi-lb">📡 최신 물류신호 (자동+실시간)</div><div class="sn-kpi-v">${autoSignals.length + sigs.length}건</div><div class="sn-kpi-sub">매일 오전 8시 자동 업데이트</div></div>
          <div class="sn-kpi"><div class="sn-kpi-lb">📂 내가 올린 기존 DB</div><div class="sn-kpi-v">${userDbTargets.length}곳</div><div class="sn-kpi-sub">실명 공홈 교차검증 완료</div></div>
          <div class="sn-kpi ok"><div class="sn-kpi-lb">이메일 / 문의링크 확보</div><div class="sn-kpi-v">${emailCnt} / ${inqCnt}</div><div class="sn-kpi-sub">바로 콜드메일·문의폼 대응</div></div>
          <div class="sn-kpi warn"><div class="sn-kpi-lb">컨택 완료</div><div class="sn-kpi-v">${doneCnt}곳</div><div class="sn-kpi-sub">Supabase 전 기기 동기화</div></div>
        </div>

        <div class="sn-chips" style="margin-bottom:14px">
          <span class="sn-chip" style="padding:8px 14px;font-size:13px;font-weight:700;${_hjSubTab === 'auto_signals' ? 'background:#00458c;color:#fff;border-color:#00458c' : ''}" onclick="snSwitchHjSub('auto_signals')">📡 최신 물류신호 (${autoSignals.length + sigs.length}건)</span>
          <span class="sn-chip" style="padding:8px 14px;font-size:13px;font-weight:700;${_hjSubTab === 'user_db' ? 'background:#00458c;color:#fff;border-color:#00458c' : ''}" onclick="snSwitchHjSub('user_db')">📂 내가 올린 기존 DB (${userDbTargets.length}곳)</span>
        </div>`;

      if (_hjSubTab === 'auto_signals') {
        const sigInds = ['전체', ...Array.from(new Set(autoSignals.map((t) => t.industry).filter(Boolean)))];
        const filteredAuto = autoSignals.filter((t) => {
          if (_industry !== '전체' && t.industry !== _industry) return false;
          if (_search.trim() && !`${t.name} ${t.industry} ${t.box || ''} ${t.newsTitle || ''}`.toLowerCase().includes(_search.trim().toLowerCase())) return false;
          return true;
        });

        return navHtml + subTabHtml + `
          <div class="sn-card" style="margin-bottom:16px">
            <div class="sn-card-head">
              <div class="sn-card-h">🔍 실시간 물류 수요 신호 추가 발굴</div>
              <div class="sn-chips">
                ${['신공장 착공', '물류센터 신축', '콜드체인 3PL 위탁', '식품 화장품 수출 확대', '공장 증설 준공'].map((kw) => `<span class="sn-chip" onclick="snRunDiscover('${kw}')">${kw}</span>`).join('')}
              </div>
            </div>
            <div class="filter-bar">
              <input class="form-control" style="flex:1" placeholder="한진 물류신호 키워드 입력 후 발굴 클릭" value="${snEsc(_signalQ.hanjin)}" oninput="snSetSigQ(this.value)">
              <button class="btn btn-primary" ${_busy === 'discover_hanjin' ? 'disabled' : ''} onclick="snRunDiscover()">${_busy === 'discover_hanjin' ? 'Gemini 실시간 탐색 중...' : '🔍 실시간 발굴'}</button>
              ${sigs.length ? `<button class="btn btn-ghost btn-sm" onclick="snClearSignals('hanjin')">🧹 비우기</button>` : ''}
            </div>
            ${sigs.length ? `<div style="display:grid;gap:10px;margin-top:10px">${sigs.map((s, idx) => `
              <div class="sn-sig-card">
                <div style="flex:1;min-width:240px">
                  <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:5px">
                    <span class="sn-pill ${s.score >= 75 ? 'ok' : 'blue'}">실시간 ${s.score}점</span>
                    <strong style="font-size:14.5px">${snEsc(s.companyName)}</strong>
                    <span class="sn-pill ai">${snEsc(s.box || '3PL/운송')}</span>
                  </div>
                  <div style="font-weight:600;font-size:13.5px;color:#0f172a">${snEsc(s.title)} ${s.url ? `<a href="${snEsc(s.url)}" target="_blank" style="font-size:12px;margin-left:4px">기사 ↗</a>` : ''}</div>
                  <div style="font-size:12.5px;color:#334155;margin-top:4px">• ${snEsc(s.reason)}</div>
                  ${s.salesAngle ? `<div style="font-size:12.5px;color:#00458c;font-weight:600;margin-top:2px">• 훅: ${snEsc(s.salesAngle)}</div>` : ''}
                </div>
                <div style="display:flex;gap:6px;align-items:flex-start">
                  <button class="btn btn-ghost btn-sm" onclick="snSaveSignalToTargets(${idx})">＋ 저장</button>
                  <button class="btn btn-primary btn-sm" onclick="snHjPick('mail','${encodeURIComponent(JSON.stringify({ name: s.companyName, industry: s.industry, url: s.url, context: `${s.title}\n${s.reason}\n${s.salesAngle}` }))}')">✉️ 메일</button>
                </div>
              </div>`).join('')}</div>` : ''}
          </div>

          <div class="sn-card">
            <div class="sn-card-head">
              <div class="sn-card-h">📡 매일 자동수집 최신 물류신호 (${filteredAuto.length} / ${autoSignals.length}건)</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <input class="form-control" style="width:200px" placeholder="기업명·신호 검색..." value="${snEsc(_search)}" oninput="snSetSearch(this.value)">
                <select class="form-control" style="width:140px" onchange="snSetInd(this.value)">${sigInds.map((x) => `<option ${x === _industry ? 'selected' : ''}>${snEsc(x)}</option>`).join('')}</select>
              </div>
            </div>
            <div style="display:grid;gap:10px">
              ${filteredAuto.map((t) => {
                const done = Boolean(st.contacted[t.id]);
                const em = (t.emails && t.emails[0]) || '';
                const rawBox = (t.box || '').replace(/^\[[^\]]+\]\s*/, '');
                const [sigType, ...rest] = rawBox.split(' · ');
                const sigReason = rest.join(' · ') || rawBox;
                const payload = encodeURIComponent(JSON.stringify({ name: t.name, industry: t.industry, url: t.url, emails: t.emails, inquiryUrl: t.inquiryUrl, context: `${t.newsTitle || ''}\n${t.box || ''}`.trim() }));
                return `
                  <div class="sn-sig-card" style="${done ? 'opacity:.55' : ''};align-items:center">
                    <div style="flex:1;min-width:260px">
                      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:5px">
                        <input type="checkbox" ${done ? 'checked' : ''} onchange="snToggleContacted('${snEsc(t.id)}')" title="컨택 완료">
                        <span class="sn-pill blue">${snEsc(t.addedAt || '최신')}</span>
                        <span class="sn-pill ai">${snEsc(sigType || '물류신호')}</span>
                        <strong style="font-size:15px;color:#0f172a">${snEsc(t.name)}</strong>
                        <span class="sn-pill">${snEsc(t.industry)}</span>
                        ${em ? `<span class="sn-pill ok">📧 ${snEsc(em)}</span>` : ''}
                      </div>
                      <div style="font-size:13px;color:#334155;line-height:1.5">${snEsc(sigReason)}</div>
                      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:5px;font-size:12px">
                        ${t.url && !t.url.includes('vertexaisearch.cloud.google.com') ? `<a href="${snEsc(t.url)}" target="_blank">🌐 ${snEsc(shortUrlLabel(t.url))} ↗</a>` : ''}
                        ${t.inquiryUrl ? `<a href="${snEsc(t.inquiryUrl)}" target="_blank">📝 문의페이지 ↗</a>` : ''}
                        ${t.newsUrl ? `<a href="${snEsc(t.newsUrl)}" target="_blank" style="color:#64748b">📰 관련 기사 ↗</a>` : ''}
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;flex-shrink:0">
                      <button class="btn btn-ghost btn-sm" onclick="snHjResearch('${snEsc(t.name)}','${snEsc(t.industry)}','${snEsc(t.url || '')}')">🔎 조사</button>
                      <button class="btn btn-primary btn-sm" onclick="snHjPick('mail','${payload}')">✉️ 메일</button>
                      <button class="btn btn-ghost btn-sm" onclick="snHjPick('proposal','${payload}')">제안서</button>
                    </div>
                  </div>`;
              }).join('')}
            </div>
          </div>`;
      }

      const inds = ['전체', ...Array.from(new Set(userDbTargets.map((t) => t.industry).filter(Boolean)))];
      const filtered = userDbTargets.filter((t) => {
        if (_industry !== '전체' && t.industry !== _industry) return false;
        if (_filterMode === 'email' && !(t.emails && t.emails.length)) return false;
        if (_filterMode === 'inquiry' && !t.inquiryUrl) return false;
        if (_filterMode === 'todo' && st.contacted[t.id]) return false;
        if (_search.trim() && !`${t.name} ${t.industry} ${t.url} ${(t.emails || []).join(' ')}`.toLowerCase().includes(_search.trim().toLowerCase())) return false;
        return true;
      });

      return navHtml + subTabHtml + `
        <div class="sn-card">
          <div class="sn-card-head">
            <div class="sn-card-h">📂 내가 올린 기존 화주 DB (검색 ${filtered.length} / 전체 ${userDbTargets.length}곳)</div>
            <button class="btn btn-ghost btn-sm" onclick="snOpenAddTarget()">＋ 화주사 추가</button>
          </div>
          <div class="filter-bar">
            <input class="search-input" placeholder="기업명·업종·이메일 검색..." value="${snEsc(_search)}" oninput="snSetSearch(this.value)">
            <select onchange="snSetInd(this.value)">${inds.map((x) => `<option ${x === _industry ? 'selected' : ''}>${snEsc(x)}</option>`).join('')}</select>
            <select onchange="snSetFilter(this.value)">
              <option value="all" ${_filterMode === 'all' ? 'selected' : ''}>전체 (${userDbTargets.length})</option>
              <option value="email" ${_filterMode === 'email' ? 'selected' : ''}>이메일 보유</option>
              <option value="inquiry" ${_filterMode === 'inquiry' ? 'selected' : ''}>문의링크 보유</option>
              <option value="todo" ${_filterMode === 'todo' ? 'selected' : ''}>미연락만</option>
            </select>
          </div>
          <div class="table-wrapper">
            <table>
              <thead><tr><th style="width:40px">완료</th><th>화주사</th><th style="width:120px">산업군</th><th>이메일 / 문의</th><th style="width:92px">상태</th><th style="width:205px">바로 실행</th></tr></thead>
              <tbody>
                ${filtered.slice(0, 100).map((t) => {
                  const done = Boolean(st.contacted[t.id]);
                  const em = (t.emails && t.emails[0]) || '';
                  const payload = encodeURIComponent(JSON.stringify({ name: t.name, industry: t.industry, url: t.url, emails: t.emails, inquiryUrl: t.inquiryUrl }));
                  return `<tr style="${done ? 'opacity:.55' : ''}">
                    <td><input type="checkbox" ${done ? 'checked' : ''} onchange="snToggleContacted('${snEsc(t.id)}')"></td>
                    <td>
                      <strong>${snEsc(t.name)}</strong>
                      ${t.url && !t.url.includes('vertexaisearch.cloud.google.com') ? `<div><a href="${snEsc(t.url)}" target="_blank" style="font-size:11.5px">${snEsc(shortUrlLabel(t.url))} ↗</a></div>` : ''}
                    </td>
                    <td style="white-space:nowrap"><span class="sn-pill">${snEsc(t.industry)}</span></td>
                    <td style="font-size:12px">${em ? `<div style="color:#0f766e;font-weight:600">${snEsc(em)}</div>` : ''}${t.inquiryUrl ? `<a href="${snEsc(t.inquiryUrl)}" target="_blank">문의페이지 ↗</a>` : (!em ? '<span style="color:#94a3b8">-</span>' : '')}</td>
                    <td style="white-space:nowrap"><span class="sn-pill ${em ? 'ok' : 'warn'}">${snEsc(t.mode || '미확인')}</span></td>
                    <td class="td-actions" style="white-space:nowrap">
                      <button class="btn btn-ghost btn-sm" onclick="snHjResearch('${snEsc(t.name)}','${snEsc(t.industry)}','${snEsc(t.url || '')}')">🔎 조사</button>
                      <button class="btn btn-primary btn-sm" onclick="snHjPick('mail','${payload}')">메일</button>
                      <button class="btn btn-ghost btn-sm" onclick="snHjPick('proposal','${payload}')">제안서</button>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
          ${filtered.length > 100 ? `<div style="font-size:12px;color:#64748b;margin-top:8px">상위 100건 표시 중 — 검색어로 원하는 기업을 바로 찾을 수 있습니다.</div>` : ''}
        </div>`;
    }

    if (_tab === 'mail') {
      return navHtml + `
        <div class="sn-grid-2-wide" style="margin-bottom:16px">
          <div class="sn-card">
            <div class="sn-card-head"><div class="sn-card-h">✉️ 한진 컨택 스튜디오 설정</div></div>
            <div class="sn-grid-2">
              <div class="form-group"><label>화주사명 *</label><input class="form-control" value="${snEsc(_hj.company)}" oninput="snHjSetCompose('company',this.value)"></div>
              <div class="form-group"><label>산업군</label><input class="form-control" value="${snEsc(_hj.industry)}" oninput="snHjSetCompose('industry',this.value)"></div>
              <div class="form-group"><label>수신 이메일</label><input class="form-control" value="${snEsc(_hj.email)}" oninput="snHjSet('email',this.value)"></div>
              <div class="form-group"><label>공홈 문의 URL</label><input class="form-control" value="${snEsc(_hj.inquiryUrl)}" oninput="snHjSet('inquiryUrl',this.value)"></div>
            </div>
            <div class="form-group"><label>영업 단서 / 맥락</label><textarea class="form-control" rows="3" placeholder="예: 청주 제4공장 신설, 냉장 간선 및 3PL 효율화" oninput="snHjSet('context',this.value)">${snEsc(_hj.context)}</textarea></div>
            <div class="form-group">
              <label>목적</label>
              <div class="sn-chips">${HJ_GOALS.map((g) => `<span class="sn-chip ${_hj.goal === g.id ? 'on' : ''}" onclick="snHjSetCompose('goal','${g.id}')">${g.label}</span>`).join('')}</div>
            </div>
            <div class="form-group">
              <label>동종 업종 레퍼런스</label>
              <div class="sn-chips">${HJ_REFS.map((r) => `<span class="sn-chip ${_hj.refId === r.id ? 'on' : ''}" onclick="snHjSetCompose('refId','${r.id}')">${r.label}</span>`).join('')}</div>
            </div>
            <div class="form-group">
              <label>한진 강점 포인트 (복수 선택 → 본문 자동 반영)</label>
              <div class="sn-chips">${HJ_STRENGTHS.map((s) => `<span class="sn-chip ${_hj.strengths.includes(s.id) ? 'on' : ''}" onclick="snHjToggleStrength('${s.id}')">${_hj.strengths.includes(s.id) ? '✓ ' : ''}${s.label}</span>`).join('')}</div>
            </div>
            <div class="form-group">
              <label>첨부 자료 표시</label>
              <div class="sn-chips">${HJ_ATTACH.map((a) => `<span class="sn-chip ${_hj.attach.includes(a) ? 'on' : ''}" onclick="snHjToggleAttach('${a}')">${_hj.attach.includes(a) ? '📎 ' : ''}${a}</span>`).join('')}</div>
            </div>
            <button class="btn btn-primary" style="width:100%;justify-content:center;padding:11px" ${_busy === 'hj_mail' ? 'disabled' : ''} onclick="snHjAiMail()">
              ${_busy === 'hj_mail' ? '✨ Gemini가 4종 컨택 문서 고도화 중...' : '✨ Gemini AI로 4종 컨택(메일·통화·방문·문의폼) 고도화'}
            </button>
          </div>

          <div class="sn-card">
            <div class="sn-card-head"><div class="sn-card-h">📨 완성 초안 · 발송 & 이력 기록</div></div>
            <div class="form-group"><label>제목</label><input class="form-control" style="font-weight:700" value="${snEsc(_hj.subject)}" oninput="snHjSet('subject',this.value)"></div>
            <div class="form-group"><label>이메일 본문</label><textarea class="form-control" rows="10" oninput="snHjSet('body',this.value)">${snEsc(_hj.body)}</textarea></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
              <button class="btn btn-primary" style="flex:1;justify-content:center" onclick="snHjSendMail('gmail')">📨 Gmail로 보내기 + 이력 기록</button>
              <button class="btn btn-ghost" ${_busy === 'hj_send' ? 'disabled' : ''} onclick="snHjSendMail('gas')">⚡ GAS 자동발송</button>
              <button class="btn btn-ghost" onclick="snHjSendMail('copy')">📋 복사 + 기록</button>
            </div>
            <div class="sn-grid-2" style="margin-bottom:10px">
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;font-size:12.5px">
                <div style="font-weight:700;color:#00458c;margin-bottom:4px">📞 통화 30초 스크립트</div>
                <div style="white-space:pre-wrap;line-height:1.5">${snEsc(_hj.callScript)}</div>
              </div>
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;font-size:12.5px">
                <div style="font-weight:700;color:#00458c;margin-bottom:4px">🤝 방문 15분 미팅 브리프</div>
                <div style="white-space:pre-wrap;line-height:1.5">${snEsc(_hj.visitBrief)}</div>
              </div>
            </div>
            <div class="form-group" style="margin-bottom:0">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
                <label style="margin:0">공홈 [문의하기] 붙여넣기용</label>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-ghost btn-sm" onclick="snCopy('${encodeURIComponent(_hj.inquiryShort)}','문의글')">복사</button>
                  ${_hj.inquiryUrl ? `<a class="btn btn-ghost btn-sm" href="${snEsc(_hj.inquiryUrl)}" target="_blank">문의페이지 ↗</a>` : ''}
                </div>
              </div>
              <textarea class="form-control" rows="3" oninput="snHjSet('inquiryShort',this.value)">${snEsc(_hj.inquiryShort)}</textarea>
            </div>
          </div>
        </div>

        <div class="sn-card">
          <div class="sn-card-head"><div class="sn-card-h">📋 한진 발송 · 컨택 이력 (${hist.length}건)</div></div>
          ${!hist.length ? '<div style="font-size:13px;color:#64748b">메일 발송 또는 복사 기록을 누르면 자동으로 쌓입니다.</div>' : `
            <div class="table-wrapper"><table><thead><tr><th>일시</th><th>화주사</th><th>이메일</th><th>제목</th><th>상태</th><th>메모</th><th></th></tr></thead><tbody>
              ${hist.map((h) => `<tr>
                <td style="font-size:12px">${snEsc(h.time)}</td>
                <td><strong>${snEsc(h.company)}</strong></td>
                <td style="font-size:12px">${snEsc(h.email || '-')}</td>
                <td style="font-size:12.5px">${snEsc(h.subject).slice(0, 42)} <button class="btn btn-ghost btn-sm" onclick="snViewSentBody('hanjin','${h.id}')">보기</button></td>
                <td><select class="form-control" style="padding:4px;font-size:12px;width:96px" onchange="snUpdateSentStatus('hanjin','${h.id}','status',this.value)">${['발송완료', '미팅확정', '제안진행', '거래성사', '보류'].map((o) => `<option ${h.status === o ? 'selected' : ''}>${o}</option>`).join('')}</select></td>
                <td><input class="form-control" style="padding:4px 8px;font-size:12px" value="${snEsc(h.memo || '')}" onchange="snUpdateSentStatus('hanjin','${h.id}','memo',this.value)"></td>
                <td><button class="btn btn-ghost btn-sm" onclick="snDeleteSent('hanjin','${h.id}')">✕</button></td>
              </tr>`).join('')}
            </tbody></table></div>`}
        </div>`;
    }

    if (_tab === 'rfp') {
      const r = _hj.rfpResult;
      return navHtml + `
        <div class="sn-card" style="margin-bottom:16px">
          <div class="sn-card-head"><div class="sn-card-h">📄 고객사 RFP / RFQ 정밀 분석 (PDF · XLSX · DOCX · CSV · TXT)</div></div>
          <div class="sn-grid-2">
            <div style="border:2px dashed #94a3b8;border-radius:10px;padding:22px;text-align:center;background:#f8fafc">
              <div style="font-size:14px;font-weight:700;margin-bottom:8px">${_hj.rfpFile ? `📎 ${snEsc(_hj.rfpFile.name)}` : '여기에 RFP/RFQ 파일 선택'}</div>
              <input type="file" class="form-control" accept=".pdf,.xlsx,.xls,.csv,.docx,.doc,.pptx,.txt,.md" onchange="snOnRfpFile(this)">
              <div style="font-size:12px;color:#64748b;margin-top:6px">Gemini가 실제 문서를 통째로 읽고 요구조건·독소조항·구간표를 추출합니다</div>
            </div>
            <div>
              <label style="font-size:12px;font-weight:700;color:#475569;display:block;margin-bottom:5px">또는 메일/문서 텍스트 직접 붙여넣기</label>
              <textarea class="form-control" rows="5" oninput="snHjSet('rfpText',this.value)">${snEsc(_hj.rfpText)}</textarea>
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:12px">
            <button class="btn btn-primary" ${_busy === 'rfp' ? 'disabled' : ''} onclick="snAnalyzeRfp()">${_busy === 'rfp' ? '✨ Gemini 정밀 분석 중...' : '✨ RFP 정밀 분석 실행'}</button>
          </div>
        </div>
        ${r ? `
          <div class="sn-kpi-grid">
            <div class="sn-kpi"><div class="sn-kpi-lb">고객사 / 문서</div><div class="sn-kpi-v" style="font-size:17px">${snEsc(r.clientName)}</div><div class="sn-kpi-sub">${snEsc(r.docType)}</div></div>
            <div class="sn-kpi ${r.fitScore >= 75 ? 'ok' : 'warn'}"><div class="sn-kpi-lb">입찰 적합도</div><div class="sn-kpi-v">${r.fitScore}점</div><div class="sn-bar"><div class="sn-bar-fill ${r.fitScore >= 75 ? 'ok' : 'warn'}" style="width:${Math.min(100, r.fitScore)}%"></div></div><div class="sn-kpi-sub">${snEsc(r.fitVerdict)}</div></div>
            <div class="sn-kpi"><div class="sn-kpi-lb">핵심 노선 · 물량</div><div style="font-size:13.5px;font-weight:700;margin-top:4px">${snEsc(r.routeSummary)}</div><div class="sn-kpi-sub">${snEsc(r.monthlyVolumeSummary)}</div></div>
            <div class="sn-kpi"><div class="sn-kpi-lb">마감일 · 다음 단계</div><div class="sn-kpi-v" style="font-size:17px">${snEsc(r.deadline)}</div><div style="display:flex;gap:6px;margin-top:6px"><button class="btn btn-primary btn-sm" onclick="snApplyRfpLanes()">견적으로 →</button><button class="btn btn-ghost btn-sm" onclick="snSwitchTab('proposal')">제안서로 →</button></div></div>
          </div>
          <div class="sn-card" style="margin-bottom:16px"><div class="sn-card-head"><div class="sn-card-h">요구조건 vs 한진 대응 전략 (${(r.requirements || []).length}건)</div></div><div class="table-wrapper"><table><thead><tr><th style="width:150px">항목</th><th>고객사 요구</th><th>당사 대응 전략</th><th style="width:85px">판정</th></tr></thead><tbody>${(r.requirements || []).map((x) => `<tr><td><strong>${snEsc(x.item)}</strong></td><td>${snEsc(x.customerReq)}</td><td>${snEsc(x.ourFit)}</td><td><span class="sn-pill ${x.status === '충족' ? 'ok' : x.status === '협의필요' ? 'warn' : 'danger'}">${snEsc(x.status)}</span></td></tr>`).join('')}</tbody></table></div></div>
          <div class="sn-grid-2">
            <div class="sn-card"><div class="sn-card-head"><div class="sn-card-h" style="color:#b91c1c">⚠️ 독소조항 · 리스크 매트릭스</div></div>${(r.risks || []).map((rk) => `<div style="padding:10px 12px;border-radius:8px;margin-bottom:8px;background:${rk.severity === '높음' ? '#fef2f2' : '#fffbeb'};border-left:4px solid ${rk.severity === '높음' ? '#dc2626' : '#d97706'}"><strong>[${snEsc(rk.severity)}] ${snEsc(rk.title)}</strong><div style="font-size:12.5px;margin-top:3px">대응: ${snEsc(rk.mitigation)}</div></div>`).join('')}</div>
            <div class="sn-card"><div class="sn-card-head"><div class="sn-card-h">❓ 화주사 사전 질의 체크리스트</div><button class="btn btn-ghost btn-sm" onclick="snCopy('${encodeURIComponent((r.questionsForClient || []).map((q, i) => `${i + 1}. ${q}`).join('\n'))}','질의서')">복사</button></div><ul style="padding-left:18px;font-size:13px;line-height:1.7">${(r.questionsForClient || []).map((q) => `<li>${snEsc(q)}</li>`).join('')}</ul></div>
          </div>` : ''}`;
    }

    if (_tab === 'quote') {
      const q = calcQuoteLanes(_hj.lanes);
      return navHtml + `
        <div class="sn-kpi-grid">
          <div class="sn-kpi"><div class="sn-kpi-lb">총 월 물동량</div><div class="sn-kpi-v">${fmt(q.totalQty)}대 / 월</div></div>
          <div class="sn-kpi"><div class="sn-kpi-lb">월 제안 매출 (연 환산)</div><div class="sn-kpi-v">${fmt(Math.round(q.totalRev / 10000))}만원</div><div class="sn-kpi-sub">연 ${(q.annualRev / 1e8).toFixed(2)}억원</div></div>
          <div class="sn-kpi ${q.avgMargin < 8 ? 'warn' : 'ok'}"><div class="sn-kpi-lb">월 예상 이익 / 평균 마진</div><div class="sn-kpi-v">${fmt(Math.round(q.totalProfit / 10000))}만원 (${q.avgMargin.toFixed(1)}%)</div><div class="sn-bar"><div class="sn-bar-fill ${q.avgMargin < 8 ? 'danger' : 'ok'}" style="width:${Math.min(100, q.avgMargin * 4)}%"></div></div></div>
          <div class="sn-kpi ok"><div class="sn-kpi-lb">화주사 예상 물류비 절감</div><div class="sn-kpi-v">${q.totalSav > 0 ? `-${q.savPct.toFixed(1)}%` : '-'}</div><div class="sn-kpi-sub">${q.totalSav > 0 ? `월 ${fmt(Math.round(q.totalSav / 10000))}만원 절감` : '현행 단가 입력 시 계산'}</div></div>
        </div>
        <div class="sn-card" style="margin-bottom:16px">
          <div class="sn-card-head">
            <div class="sn-card-h">🧮 노선별 운임 · 마진 시뮬레이터</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <label class="btn btn-ghost btn-sm" style="cursor:pointer">📊 엑셀/CSV 단가표 불러오기<input type="file" accept=".xlsx,.xls,.csv" style="display:none" onchange="snImportQuoteExcel(this)"></label>
              <button class="btn btn-ghost btn-sm" onclick="snAddLane()">＋ 구간 추가</button>
              <button class="btn btn-primary btn-sm" onclick="snSwitchTab('proposal')">제안서 반영 →</button>
            </div>
          </div>
          <div class="table-wrapper"><table><thead><tr><th>출발지</th><th>도착지</th><th>차종</th><th style="width:74px">월 대수</th><th style="width:105px">현행단가</th><th style="width:105px">제안단가</th><th style="width:105px">실행원가</th><th>마진율</th><th>월 이익</th><th style="width:36px"></th></tr></thead><tbody>
            ${q.rows.map((r, i) => `<tr>
              <td><input class="form-control" value="${snEsc(r.origin)}" onchange="snUpdateLane(${i},'origin',this.value)"></td>
              <td><input class="form-control" value="${snEsc(r.destination)}" onchange="snUpdateLane(${i},'destination',this.value)"></td>
              <td><input class="form-control" value="${snEsc(r.vehicle)}" onchange="snUpdateLane(${i},'vehicle',this.value)"></td>
              <td><input class="form-control" type="number" value="${r.qty}" onchange="snUpdateLane(${i},'qty',Number(this.value))"></td>
              <td><input class="form-control" type="number" value="${r.cur}" onchange="snUpdateLane(${i},'cur',Number(this.value))"></td>
              <td><input class="form-control" type="number" value="${r.our}" onchange="snUpdateLane(${i},'our',Number(this.value))"></td>
              <td><input class="form-control" type="number" value="${r.cost}" onchange="snUpdateLane(${i},'cost',Number(this.value))"></td>
              <td><span class="sn-pill ${r.margin < 5 ? 'danger' : r.margin < 10 ? 'warn' : 'ok'}">${r.margin.toFixed(1)}%</span></td>
              <td style="font-weight:700">${fmt(Math.round(r.profit / 10000))}만</td>
              <td><button class="btn btn-ghost btn-sm" onclick="snDelLane(${i})">✕</button></td>
            </tr>`).join('')}
          </tbody></table></div>
          <div class="filter-bar" style="margin-top:12px;margin-bottom:0">
            <input class="form-control" style="flex:1" placeholder="특이사항 (예: 하절기 냉동기 가동비, 복화 노선, 야간 할증)" value="${snEsc(_hj.quoteMemo)}" oninput="snHjSet('quoteMemo',this.value)">
            <button class="btn btn-primary" ${_busy === 'quote' ? 'disabled' : ''} onclick="snReviewQuote()">${_busy === 'quote' ? 'Gemini 견적 심사 중...' : '✨ AI 마진 · 복화절감 · 협상멘트 심사'}</button>
          </div>
        </div>
        ${_hj.quoteReview ? `
          <div class="sn-grid-2">
            <div class="sn-card">
              <div class="sn-card-head"><div class="sn-card-h">AI 심사 의견: ${snEsc(_hj.quoteReview.verdict)}</div></div>
              <div style="font-size:12.5px;font-weight:700;color:#b91c1c;margin-bottom:4px">마진 주의</div>
              <ul style="padding-left:18px;font-size:13px;margin-bottom:10px">${(_hj.quoteReview.marginWarnings || []).map((w) => `<li>${snEsc(w)}</li>`).join('')}</ul>
              <div style="font-size:12.5px;font-weight:700;color:#00458c;margin-bottom:4px">복화 · 원가 절감 아이디어</div>
              <ul style="padding-left:18px;font-size:13px">${(_hj.quoteReview.costOptimizationIdeas || []).map((w) => `<li>${snEsc(w)}</li>`).join('')}</ul>
            </div>
            <div class="sn-card">
              <div class="sn-card-head"><div class="sn-card-h">화주사 단가 방어 · 협상 스크립트</div><button class="btn btn-ghost btn-sm" onclick="snCopy('${encodeURIComponent(_hj.quoteReview.negotiationScript || '')}','협상 멘트')">복사</button></div>
              <div style="white-space:pre-wrap;font-size:13px;line-height:1.7">${snEsc(_hj.quoteReview.negotiationScript || '')}</div>
            </div>
          </div>` : ''}`;
    }

    // 제안서 · 16:9 슬라이드 시각 미리보기 + PPTX
    const d = _hj.proposal;
    return navHtml + `
      <div class="sn-card" style="margin-bottom:16px">
        <div class="sn-card-head">
          <div class="sn-card-h">📊 한진 16:9 임원 보고 제안서 스튜디오</div>
          <div style="display:flex;gap:6px">
            ${_hj.rfpResult ? '<span class="sn-pill ok">RFP 분석 자동 연동</span>' : ''}
            ${_hj.lanes.length ? `<span class="sn-pill blue">견적 ${_hj.lanes.length}개 구간 포함</span>` : ''}
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px">
          <div class="form-group"><label>화주사명 *</label><input class="form-control" value="${snEsc(_hj.company)}" oninput="snHjSet('company',this.value)"></div>
          <div class="form-group"><label>산업군</label><input class="form-control" value="${snEsc(_hj.industry)}" oninput="snHjSet('industry',this.value)"></div>
          <div class="form-group"><label>제안 서비스</label><input class="form-control" value="${snEsc(_hj.serviceType)}" oninput="snHjSet('serviceType',this.value)"></div>
        </div>
        <div class="form-group"><label>추가 강조 포인트</label><input class="form-control" value="${snEsc(_hj.extraNotes)}" oninput="snHjSet('extraNotes',this.value)"></div>
        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div style="display:flex;gap:8px">
            <button class="btn btn-primary" ${_busy === 'proposal' ? 'disabled' : ''} onclick="snGenerateProposal()">${_busy === 'proposal' ? '✨ Gemini 작성 중...' : '✨ AI 맞춤 제안서 생성'}</button>
            <button class="btn btn-ghost" onclick="snFillQuickProposal()">🪄 한진 표준 템플릿 채우기</button>
          </div>
          ${d ? `<button class="btn btn-success" ${_busy === 'pptx' ? 'disabled' : ''} onclick="snDownloadPptx()">${_busy === 'pptx' ? 'PPTX 생성 중...' : '⬇ 한진 16:9 PPTX 다운로드 (.pptx)'}</button>` : ''}
        </div>
      </div>
      ${d ? `
        <div class="sn-card" style="margin-bottom:16px">
          <div class="sn-card-head"><div class="sn-card-h">표지 · 핵심 문구 인라인 수정 (PPTX 즉시 반영)</div></div>
          <div class="sn-grid-2">
            <div class="form-group"><label>제안서 제목</label><input class="form-control" value="${snEsc(d.title)}" oninput="snEditProp('title',this.value)"></div>
            <div class="form-group"><label>부제목</label><input class="form-control" value="${snEsc(d.subtitle)}" oninput="snEditProp('subtitle',this.value)"></div>
          </div>
          <div class="form-group" style="margin-bottom:0"><label>끝표지 마무리 메시지</label><input class="form-control" value="${snEsc(d.closingMessage)}" oninput="snEditProp('closingMessage',this.value)"></div>
        </div>
        <div class="sn-slide-grid">
          <div class="sn-slide"><div class="sn-slide-top"><span>P1. 표지</span><span>HANJIN</span></div><div class="sn-slide-body" style="display:flex;flex-direction:column;justify-content:center;background:linear-gradient(120deg,#fff 68%,#1b2a4a 68%)"><div style="max-width:65%"><div style="font-size:15px;font-weight:800;color:#0c1c3e">${snEsc(d.title)}</div><div style="font-size:11px;color:#64748b;margin-top:4px">${snEsc(d.subtitle)}</div></div></div></div>
          <div class="sn-slide"><div class="sn-slide-top"><span>P2. 경영진 요약</span><span>01</span></div><div class="sn-slide-body"><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px">${(d.execHighlights || []).slice(0, 3).map((h) => `<div style="background:#eff6ff;padding:6px;border-radius:4px"><div style="font-size:10px;color:#00458c;font-weight:700">${snEsc(h.label)}</div><div style="font-size:13px;font-weight:800;color:#0c1c3e">${snEsc(h.value)}</div><div style="font-size:9.5px;color:#475569">${snEsc(h.desc)}</div></div>`).join('')}</div></div></div>
          <div class="sn-slide"><div class="sn-slide-top"><span>P3. 화주 과제 진단</span><span>02</span></div><div class="sn-slide-body">${(d.painPoints || []).slice(0, 3).map((p, i) => `<div style="margin-bottom:5px;padding-left:6px;border-left:3px solid #00458c"><strong>0${i + 1}. ${snEsc(p.title)}</strong> — ${snEsc(p.detail)}</div>`).join('')}</div></div>
          <div class="sn-slide"><div class="sn-slide-top"><span>P4. 맞춤형 솔루션</span><span>03</span></div><div class="sn-slide-body"><div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">${(d.solutions || []).slice(0, 4).map((s) => `<div style="border:1px solid #e2e8f0;padding:5px;border-radius:4px"><strong style="color:#00458c">${snEsc(s.title)}</strong><div style="font-size:10px">${snEsc(s.impact)}</div></div>`).join('')}</div></div></div>
        </div>` : ''}`;
  }

  window.renderSalesNavi = function (el) {
    const targets = _seedTargets || [];
    const st = loadState();
    const hasKey = Boolean(getApiKey());
    el.innerHTML = `
      <div class="sn-hero ${_biz === 'xo' ? 'xo' : ''}">
        <div>
          <div class="sn-hero-title">
            ${_biz === 'xo' ? '📦 엑스오패키징 자동 메일 · 이력 관리' : '🚛 한진 1인 AI 영업네비'}
          </div>
          <div class="sn-hero-sub">
            ${_biz === 'xo'
              ? '스티로폼 · 아이스팩 · 보냉박스 · 손잡이형파우치 품목 체크 → 맞춤 멘트 · Gmail/GAS 발송 · 발송 이력 자동 관리'
              : '물류신호 발굴 · 332개 기업DB · AI 회사조사 · 4종 컨택 스튜디오 · RFP 분석 · 견적 마진 · 16:9 PPTX'}
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div class="sn-mode-switch">
            <button class="sn-mode-btn ${_biz === 'hanjin' ? 'on' : ''}" onclick="snSwitchBiz('hanjin')">🚛 한진 영업네비</button>
            <button class="sn-mode-btn ${_biz === 'xo' ? 'on' : ''}" onclick="snSwitchBiz('xo')">📦 엑스오패키징</button>
          </div>
          <button class="btn btn-sm" style="background:${hasKey ? 'rgba(255,255,255,0.18)' : '#ef4444'};color:#fff;border:1px solid rgba(255,255,255,0.3)" onclick="snOpenSettings()">
            ${hasKey ? '⚙ Gemini 연결됨' : '⚙ API 키 연결'}
          </button>
        </div>
      </div>

      ${_msg ? `<div style="padding:10px 14px;border-radius:8px;margin-bottom:14px;font-size:13px;background:${_msgErr ? '#fef2f2' : '#ecfdf5'};color:${_msgErr ? '#b91c1c' : '#15803d'};border:1px solid ${_msgErr ? '#fecaca' : '#a7f3d0'};font-weight:600">${snEsc(_msg)}</div>` : ''}

      ${_biz === 'xo' ? renderXoView(st, targets) : renderHjView(st, targets)}
    `;
  };
})();
