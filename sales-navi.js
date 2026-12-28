(() => {
  const KEY_LOCAL_API = 'ledger_sales_gemini_key';
  const KEY_LOCAL_MODEL = 'ledger_sales_gemini_model';
  const KEY_SHARED_STATE = 'acc_sales_state';

  const DEFAULT_PROFILES = {
    hanjin: {
      company: '(주)한진',
      team: '물류영업팀',
      name: '김은성',
      title: '매니저',
      phone: '010-0000-0000',
      email: '',
      strength: '전국 직영 거점·콜드체인 센터, 1~25톤 고정 배차망, 실시간 TMS 관제 및 물류비 절감 컨설팅',
    },
    xo: {
      company: '엑스오패키징',
      team: '포장재 직공급팀',
      name: '김은성',
      title: '대표',
      phone: '010-0000-0000',
      email: '',
      strength: '스티로폼 박스·골판지 택배박스·친환경 종이보냉박스 중소 브랜드 소량~대량 직공급, 맞춤 규격·샘플 즉시 발송 및 포장원가 절감',
    },
  };

  let _seedTargets = null;
  let _tab = 'signals';
  let _biz = 'hanjin';
  let _search = '';
  let _industry = '전체';
  let _filterMode = 'all';
  let _signalQuery = '';
  let _busy = '';
  let _msg = '';
  let _msgErr = false;

  let _deal = {
    companyName: '',
    industry: '식품/음료',
    homepage: '',
    email: '',
    inquiryUrl: '',
    phone: '',
    signalContext: '',
    mailTone: '정중·실무',
    mailGoal: '',
    mailResult: null,
    mailSubjectIdx: 0,
    rfpFile: null,
    rfpText: '',
    rfpResult: null,
    lanes: [
      { id: 'l1', origin: '경기 평택', destination: '수도권 센터', vehicle: '11톤 냉장', qty: 60, cur: 280000, our: 262000, cost: 228000 },
      { id: 'l2', origin: '충북 청주', destination: '영남권 허브', vehicle: '11톤 상온', qty: 45, cur: 360000, our: 338000, cost: 295000 },
    ],
    quoteMemo: '',
    quoteReview: null,
    serviceType: '',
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
    };
    const saved = typeof DBshared !== 'undefined' ? DBshared.load(KEY_SHARED_STATE, null) : null;
    if (!saved || typeof saved !== 'object') return base;
    return {
      profiles: {
        hanjin: { ...DEFAULT_PROFILES.hanjin, ...(saved.profiles && saved.profiles.hanjin) },
        xo: { ...DEFAULT_PROFILES.xo, ...(saved.profiles && saved.profiles.xo) },
      },
      contacted: saved.contacted || {},
      customTargets: Array.isArray(saved.customTargets) ? saved.customTargets : [],
      signals: {
        hanjin: Array.isArray(saved.signals && saved.signals.hanjin) ? saved.signals.hanjin : [],
        xo: Array.isArray(saved.signals && saved.signals.xo) ? saved.signals.xo : [],
      },
    };
  }

  function saveState(st) {
    if (typeof DBshared !== 'undefined') {
      DBshared.save(KEY_SHARED_STATE, st);
    }
  }

  function getApiKey() { return (localStorage.getItem(KEY_LOCAL_API) || '').trim(); }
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

  async function ensureSeedTargets() {
    if (_seedTargets !== null) return _seedTargets;
    try {
      const res = await fetch('sales-targets.json');
      _seedTargets = res.ok ? await res.json() : [];
    } catch {
      _seedTargets = [];
    }
    return _seedTargets;
  }

  function extractInteractionText(data) {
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
    if (!apiKey) throw new Error('Gemini API 키가 없습니다. 우측 상단 [⚙ 영업네비 설정]에서 키를 입력해주세요.');
    const body = {
      model: getModel(),
      system_instruction: system,
      input: doc
        ? [{ type: 'document', mime_type: doc.mimeType, data: doc.base64 }, { type: 'text', text: prompt }]
        : prompt,
      store: false,
    };
    if (useSearch) {
      body.tools = [{ type: 'google_search' }];
    } else if (schema) {
      body.response_format = { type: 'text', mime_type: 'application/json', schema };
    }
    const res = await fetch('https://generativelanguage.googleapis.com/v1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errMsg = (data.error && data.error.message) || `HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    const text = extractInteractionText(data);
    if (!text) throw new Error('Gemini 응답이 비어 있습니다.');
    return schema || useSearch ? parseJsonLoose(text) : text;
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

  function switchBiz(nextBiz) {
    _biz = nextBiz;
    _industry = '전체';
    _search = '';
    if (nextBiz === 'xo' && _deal.lanes.length && _deal.lanes[0].id === 'l1') {
      _deal.lanes = [
        { id: 'x1', origin: '스티로폼 박스 (중형 10호)', destination: '신선/정육용', vehicle: 'EPS 보냉', qty: 3000, cur: 1450, our: 1320, cost: 1080 },
        { id: 'x2', origin: '친환경 종이보냉박스', destination: '프리미엄 택배', vehicle: '종이보냉', qty: 1500, cur: 2300, our: 2050, cost: 1680 },
        { id: 'x3', origin: '골판지 택배박스 (A골)', destination: '일반 합포장', vehicle: '골판지', qty: 4000, cur: 680, our: 610, cost: 490 },
      ];
    } else if (nextBiz === 'hanjin' && _deal.lanes.length && _deal.lanes[0].id === 'x1') {
      _deal.lanes = [
        { id: 'l1', origin: '경기 평택', destination: '수도권 센터', vehicle: '11톤 냉장', qty: 60, cur: 280000, our: 262000, cost: 228000 },
        { id: 'l2', origin: '충북 청주', destination: '영남권 허브', vehicle: '11톤 상온', qty: 45, cur: 360000, our: 338000, cost: 295000 },
      ];
    }
    rerender();
  }

  function copyText(text, label) {
    navigator.clipboard.writeText(text).then(() => setStatus(`${label} 복사 완료`));
  }

  function openSettingsModal() {
    const st = loadState();
    const p = st.profiles[_biz];
    const modeLabel = _biz === 'xo' ? '엑스오패키징' : '한진 물류';
    openModal(
      '⚙ AI 영업네비 설정',
      `
      <div class="form-group">
        <label>Gemini API 키 (이 기기 브라우저에만 저장 · GitHub/시트 미전송)</label>
        <input id="sn-api-key" type="password" class="form-control" placeholder="AQ.... 또는 AIza..." value="${snEsc(getApiKey())}">
      </div>
      <div class="form-group">
        <label>Gemini 모델</label>
        <select id="sn-model" class="form-control">
          <option value="gemini-helium" ${getModel() === 'gemini-helium' ? 'selected' : ''}>gemini-helium (빠름 · 일상 영업 추천)</option>
          <option value="gemini-4-neon" ${getModel() === 'gemini-4-neon' ? 'selected' : ''}>gemini-4-neon (고지능 · 정밀 RFP/제안)</option>
        </select>
      </div>
      <hr style="border:none;border-top:1px solid var(--gray-200);margin:14px 0">
      <div style="font-weight:700;margin-bottom:10px;color:var(--gray-900)">[${modeLabel}] 발신자 프로필 (메일 서명 · PPTX 표지 반영)</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div class="form-group"><label>회사명</label><input id="sn-p-co" class="form-control" value="${snEsc(p.company)}"></div>
        <div class="form-group"><label>부서/팀</label><input id="sn-p-team" class="form-control" value="${snEsc(p.team)}"></div>
        <div class="form-group"><label>이름</label><input id="sn-p-name" class="form-control" value="${snEsc(p.name)}"></div>
        <div class="form-group"><label>직급</label><input id="sn-p-title" class="form-control" value="${snEsc(p.title)}"></div>
        <div class="form-group"><label>연락처</label><input id="sn-p-phone" class="form-control" value="${snEsc(p.phone)}"></div>
        <div class="form-group"><label>이메일</label><input id="sn-p-email" class="form-control" value="${snEsc(p.email)}"></div>
      </div>
      <div class="form-group">
        <label>핵심 강점 (AI 프롬프트 자동 주입)</label>
        <textarea id="sn-p-str" class="form-control" rows="2">${snEsc(p.strength)}</textarea>
      </div>
      <div id="sn-test-out" style="font-size:12.5px;margin:8px 0"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button class="btn btn-ghost" onclick="snTestApi()">연결 테스트</button>
        <button class="btn btn-primary" onclick="snSaveSettings()">저장</button>
      </div>`,
      true,
    );
  }

  window.snSaveSettings = function () {
    const key = (document.getElementById('sn-api-key')?.value || '').trim();
    const model = document.getElementById('sn-model')?.value || 'gemini-helium';
    if (key) localStorage.setItem(KEY_LOCAL_API, key);
    else localStorage.removeItem(KEY_LOCAL_API);
    localStorage.setItem(KEY_LOCAL_MODEL, model);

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
    setStatus('설정이 저장되었습니다.');
  };

  window.snTestApi = async function () {
    const out = document.getElementById('sn-test-out');
    const key = (document.getElementById('sn-api-key')?.value || '').trim();
    const model = document.getElementById('sn-model')?.value || 'gemini-helium';
    if (key) localStorage.setItem(KEY_LOCAL_API, key);
    localStorage.setItem(KEY_LOCAL_MODEL, model);
    if (out) out.innerHTML = '<span style="color:var(--gray-500)">Gemini 연결 확인 중...</span>';
    try {
      const reply = await callGemini({ system: '간결하게 답하라.', prompt: "한 단어로 '연결성공'이라고만 답해줘." });
      if (out) out.innerHTML = `<span style="color:var(--success);font-weight:700">✅ 연결 성공 (${snEsc(model)}): ${snEsc(reply)}</span>`;
    } catch (e) {
      if (out) out.innerHTML = `<span style="color:var(--danger)">❌ 실패: ${snEsc(e.message)}</span>`;
    }
  };

  window.snRunDiscover = async function () {
    _busy = 'discover';
    _msg = '';
    rerender();
    try {
      const q = _signalQuery.trim();
      let prompt, system;
      if (_biz === 'xo') {
        system = '너는 한국 B2B 포장재(스티로폼·골판지·종이보냉박스) 영업 리서처다. 반드시 대기업과 중견기업(CJ, 오뚜기, 농심, 대상, 동원, 풀무원, 롯데, 신세계, 하림, 쿠팡, 컬리, 오리온, 크라운, SPC, 프레시지 등)은 100% 제외하고, 실제 택배 출고하는 중소 자사몰·도매몰·농업/영어조합법인만 찾는다. 반드시 순수 JSON만 출력한다.';
        prompt = [
          `구글 검색으로 "${q || '한우 정육 수산물 김치 밀키트 반려동물 생식 자사몰 사업자등록번호'}" 관련 실제 택배 출고 중소기업·소상공인 브랜드 8곳을 찾아줘.`,
          '대기업·중견기업·오픈마켓(쿠팡/지마켓/스마트스토어)·뉴스기사는 절대 제외.',
          '각 업체별로 실제 공식 홈페이지 URL, 공개된 이메일 또는 전화번호(없으면 빈 문자열), 주력 품목, 추천 박스(스티로폼/종이보냉박스/골판지박스 중 선택), 영업 포인트를 JSON 객체로 반환해줘:',
          '{"items":[{"companyName":"업체명","industry":"업종","url":"https://...","email":"","phone":"","box":"스티로폼/종이보냉","reason":"왜 박스 수요가 큰지","salesAngle":"첫 연락 훅","score":85}]}',
        ].join('\n');
      } else {
        system = '너는 대한민국 B2B 물류(3PL·간선운송·콜드체인·수출입) 15년차 영업 전략가다. 구글 검색으로 최신 실제 뉴스/공시를 찾고 순수 JSON만 출력한다.';
        prompt = [
          `구글 검색으로 최근 30일 내 한국 제조·식품·유통 기업의 "${q || '신공장 착공 OR 공장 증설 OR 물류센터 신축 OR 3PL 위탁 OR 수출 물량 확대'}" 실제 기사 8건을 찾아줘.`,
          '각 기사별로 JSON 객체를 반환해줘:',
          '{"items":[{"companyName":"기업명","industry":"업종","title":"기사 제목","url":"기사 또는 기업 URL","box":"물류유형(냉장3PL/간선/수출 등)","reason":"물류 수요 근거","salesAngle":"영업 접근 포인트","score":85}]}',
        ].join('\n');
      }
      const res = await callGemini({ system, prompt, useSearch: true });
      const items = Array.isArray(res) ? res : Array.isArray(res.items) ? res.items : [];
      const st = loadState();
      st.signals[_biz] = items.map((it, idx) => ({
        id: `sig_${Date.now()}_${idx}`,
        companyName: it.companyName || '미확인',
        industry: it.industry || (_biz === 'xo' ? '식품/신선' : '제조/물류'),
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
      setStatus(`실시간 AI 발굴 완료 (${items.length}건)`);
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
    const item = {
      id: `custom_${Date.now()}`,
      biz: _biz,
      industry: s.industry || '직접발굴',
      name: s.companyName,
      url: s.url || '',
      emails: s.email ? [s.email] : [],
      phone: s.phone || '',
      inquiryUrl: s.url || '',
      mode: s.email ? '이메일' : s.phone ? '전화' : 'AI발굴',
      box: s.box || '',
    };
    st.customTargets.unshift(item);
    saveState(st);
    setStatus(`'${s.companyName}'을(를) 내 기업DB에 저장했습니다.`);
  };

  window.snToggleContacted = function (id) {
    const st = loadState();
    st.contacted[id] = !st.contacted[id];
    saveState(st);
    rerender();
  };

  window.snOpenAddTarget = function () {
    openModal(
      `＋ [${_biz === 'xo' ? '엑스오패키징' : '한진 물류'}] 타겟 기업 추가`,
      `
      <div class="form-group"><label>기업명 *</label><input id="sn-nt-name" class="form-control" placeholder="예: 초정한우"></div>
      <div class="form-group"><label>업종</label><input id="sn-nt-ind" class="form-control" value="${_biz === 'xo' ? '정육/신선' : '식품/음료'}"></div>
      <div class="form-group"><label>홈페이지 URL</label><input id="sn-nt-url" class="form-control" placeholder="https://..."></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <div class="form-group"><label>이메일</label><input id="sn-nt-email" class="form-control" placeholder="sales@..."></div>
        <div class="form-group"><label>전화번호</label><input id="sn-nt-phone" class="form-control" placeholder="02-..."></div>
      </div>
      <div class="form-group"><label>추천 박스 / 메모</label><input id="sn-nt-box" class="form-control" placeholder="${_biz === 'xo' ? '스티로폼/종이보냉/골판지' : '냉장 3PL / 간선'}"></div>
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

  window.snPickFor = function (nextTab, payloadJson) {
    const p = JSON.parse(decodeURIComponent(payloadJson));
    _deal = { ..._deal, ...p };
    _tab = nextTab;
    rerender();
  };

  window.snGenerateMail = async function () {
    if (!_deal.companyName.trim()) return setStatus('기업명을 먼저 입력해주세요.', true);
    _busy = 'mail';
    _msg = '';
    rerender();
    try {
      const st = loadState();
      const prof = st.profiles[_biz];
      const defaultGoal = _biz === 'xo'
        ? '무료 샘플 박스 발송 또는 현재 사용 중인 규격 단가 비교표 제공'
        : '15분 무료 물류비 진단 미팅 또는 주요 구간 단가 비교표 제공';
      const prompt = [
        `[영업 모드] ${_biz === 'xo' ? '엑스오패키징 (스티로폼·골판지·종이보냉박스 중소 브랜드 직공급)' : '한진 B2B 물류 (3PL·간선·콜드체인)'}`,
        `[타겟 기업] ${_deal.companyName} (${_deal.industry || '제조/유통'})`,
        _deal.homepage ? `[홈페이지] ${_deal.homepage}` : '',
        `[영업 맥락] ${_deal.signalContext || (_biz === 'xo' ? '택배 출고용 스티로폼/종이보냉/골판지 박스 원가 절감 및 샘플 제안' : '정기 물류비 절감 및 3PL·간선 운송 효율화 제안')}`,
        `[문체 톤] ${_deal.mailTone}`,
        `[목표 행동] ${_deal.mailGoal || defaultGoal}`,
        `[발신자] ${prof.company} ${prof.team} ${prof.name} ${prof.title} | ${prof.phone} | ${prof.email}`,
        `[강점] ${prof.strength}`,
        'AI 번역체·과장 상투어 없이 실무 담당자가 30초 만에 읽고 회신하고 싶게 작성해줘.',
      ].filter(Boolean).join('\n');

      const res = await callGemini({
        system: '너는 한국 B2B 최상위 영업 클로저다. 자연스럽고 담백한 실전 한국어 영업 메일과 문의글, 전화 멘트를 작성한다.',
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
      _deal.mailResult = res;
      _deal.mailSubjectIdx = 0;
      setStatus('메일·문의글·전화 멘트 생성 완료');
    } catch (e) {
      setStatus(`메일 생성 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snAnalyzeRfp = async function () {
    if (!_deal.rfpFile && !_deal.rfpText.trim()) return setStatus('PDF·엑셀·워드 파일을 선택하거나 내용을 붙여넣어 주세요.', true);
    _busy = 'rfp';
    _msg = '';
    rerender();
    try {
      let doc = null;
      let extraText = _deal.rfpText.trim();
      let fileName = _deal.rfpFile ? _deal.rfpFile.name : '직접 입력 문서';

      if (_deal.rfpFile) {
        const f = _deal.rfpFile;
        const ext = f.name.slice(f.name.lastIndexOf('.')).toLowerCase();
        if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
          if (typeof XLSX === 'undefined') throw new Error('XLSX 라이브러리가 아직 로드되지 않았습니다. 잠시 후 다시 시도해주세요.');
          const ab = await f.arrayBuffer();
          const wb = XLSX.read(ab, { type: 'array' });
          const texts = wb.SheetNames.slice(0, 5).map((nm) => `[시트:${nm}]\n${XLSX.utils.sheet_to_csv(wb.Sheets[nm]).slice(0, 12000)}`);
          extraText = `${extraText}\n\n${texts.join('\n\n')}`.trim();
        } else if (ext === '.txt' || ext === '.md') {
          extraText = `${extraText}\n\n${(await f.text()).slice(0, 30000)}`.trim();
        } else {
          const mimeMap = {
            '.pdf': 'application/pdf',
            '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            '.doc': 'application/msword',
            '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          };
          const b64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
            reader.onerror = reject;
            reader.readAsDataURL(f);
          });
          doc = { mimeType: mimeMap[ext] || f.type || 'application/pdf', base64: b64 };
        }
      }

      const prompt = [
        `첨부된 고객사 요청서(${fileName})를 정밀 분석해줘.`,
        extraText ? `\n[문서 내용]\n${extraText.slice(0, 35000)}` : '',
        '문서에 실제 적힌 근거만 추출하고, 없는 정보는 "문서 미기재"로 표시해줘. 운송 구간 또는 포장 규격/수량/단가가 있으면 extractedLanes에 넣어줘.',
      ].join('\n');

      const res = await callGemini({
        system: '너는 물류·포장재 B2B 입찰 심사 팀장이다. 독소조항, 물량 변동, 페널티, SLA, 규격 요건을 날카롭게 뽑아낸다.',
        prompt,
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
            requirements: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  item: { type: 'string' },
                  customerReq: { type: 'string' },
                  ourFit: { type: 'string' },
                  status: { type: 'string', enum: ['충족', '협의필요', '주의'] },
                },
                required: ['item', 'customerReq', 'ourFit', 'status'],
              },
            },
            risks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  severity: { type: 'string', enum: ['높음', '중간', '낮음'] },
                  mitigation: { type: 'string' },
                },
                required: ['title', 'severity', 'mitigation'],
              },
            },
            questionsForClient: { type: 'array', items: { type: 'string' } },
            extractedLanes: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  origin: { type: 'string' },
                  destination: { type: 'string' },
                  vehicle: { type: 'string' },
                  qty: { type: 'integer' },
                  cur: { type: 'integer' },
                },
                required: ['origin', 'destination', 'vehicle', 'qty', 'cur'],
              },
            },
          },
          required: ['clientName', 'docType', 'summary', 'deadline', 'routeSummary', 'monthlyVolumeSummary', 'fitScore', 'fitVerdict', 'requirements', 'risks', 'questionsForClient', 'extractedLanes'],
        },
      });
      _deal.rfpResult = { ...res, fileName };
      if (res.clientName && res.clientName !== '문서 미기재') _deal.companyName = res.clientName;
      setStatus(`'${fileName}' RFP 정밀 분석 완료`);
    } catch (e) {
      setStatus(`RFP 분석 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snApplyRfpLanes = function () {
    const r = _deal.rfpResult;
    if (r && Array.isArray(r.extractedLanes) && r.extractedLanes.length) {
      _deal.lanes = r.extractedLanes.map((l, i) => ({
        id: `rfp_${i}_${Date.now()}`,
        origin: l.origin || '구간/품목',
        destination: l.destination || '도착/규격',
        vehicle: l.vehicle || '기본',
        qty: Number(l.qty) || 20,
        cur: Number(l.cur) || 0,
        our: l.cur ? Math.round(l.cur * 0.94) : 0,
        cost: l.cur ? Math.round(l.cur * 0.83) : 0,
      }));
      setStatus(`RFP에서 추출된 ${_deal.lanes.length}개 항목을 견적으로 넘겼습니다.`);
    }
    _tab = 'quote';
    rerender();
  };

  window.snImportQuoteExcel = async function (input) {
    const f = input.files && input.files[0];
    if (!f) return;
    if (typeof XLSX === 'undefined') return setStatus('XLSX 라이브러리 로딩 중입니다. 잠시 후 다시 눌러주세요.', true);
    try {
      const ab = await f.arrayBuffer();
      const wb = XLSX.read(ab, { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
      let hIdx = 0;
      for (let i = 0; i < Math.min(10, rows.length); i++) {
        if (/출발|상차|도착|품목|규격|차종|톤수|수량|대수|단가|운임/.test(rows[i].join(' '))) { hIdx = i; break; }
      }
      const hdr = (rows[hIdx] || []).map((c) => String(c).replace(/\s+/g, ''));
      const col = (re) => hdr.findIndex((h) => re.test(h));
      const toN = (v) => { const n = Number(String(v || '').replace(/[^0-9.-]/g, '')); return Number.isFinite(n) ? Math.round(n) : 0; };
      const c0 = col(/출발|상차|품목|박스/);
      const c1 = col(/도착|하차|규격|용도/);
      const c2 = col(/차종|톤수|재질|구분/);
      const c3 = col(/물량|대수|수량|횟수/);
      const c4 = col(/현행|기존|기준단가|단가|운임/);
      const c5 = col(/제안|견적/);
      const c6 = col(/원가|실행|매입/);
      const parsed = [];
      for (let r = hIdx + 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row || row.every((x) => !String(x).trim())) continue;
        const o = String(row[c0 >= 0 ? c0 : 0] || '').trim();
        const d = String(row[c1 >= 0 ? c1 : 1] || '').trim();
        if (!o && !d) continue;
        if (/합계|총계|소계|total/i.test(o + d)) continue;
        const cur = c4 >= 0 ? toN(row[c4]) : 0;
        const our = c5 >= 0 ? toN(row[c5]) : cur ? Math.round(cur * 0.94) : 0;
        const cost = c6 >= 0 ? toN(row[c6]) : our ? Math.round(our * 0.85) : 0;
        parsed.push({
          id: `xl_${r}_${Date.now()}`,
          origin: o || '품목',
          destination: d || '-',
          vehicle: c2 >= 0 ? String(row[c2] || '').trim() : '기본',
          qty: (c3 >= 0 ? toN(row[c3]) : 10) || 10,
          cur, our, cost,
        });
      }
      if (!parsed.length) return setStatus('엑셀에서 유효한 행을 찾지 못했습니다.', true);
      _deal.lanes = parsed;
      setStatus(`'${f.name}'에서 ${parsed.length}개 항목을 불러왔습니다.`);
    } catch (e) {
      setStatus(`엑셀 읽기 오류: ${e.message}`, true);
    } finally {
      input.value = '';
    }
  };

  window.snReviewQuote = async function () {
    _busy = 'quote';
    _msg = '';
    rerender();
    try {
      const q = calcQuoteLanes(_deal.lanes);
      const lines = q.rows.map((r, i) => `${i + 1}) ${r.origin} / ${r.destination} (${r.vehicle}) | 월 ${r.qty} | 현행 ${fmt(r.cur)}원 | 제안 ${fmt(r.our)}원 | 원가 ${fmt(r.cost)}원 | 마진 ${r.margin.toFixed(1)}%`);
      const prompt = [
        `[모드] ${_biz === 'xo' ? '엑스오패키징 포장재(스티로폼·골판지·종이보냉) 견적' : '한진 물류 운송/3PL 견적'}`,
        `[고객사] ${_deal.companyName || '검토 화주사'}`,
        `[요약] 월 매출 ${fmt(q.totalRev)}원 (연 ${fmt(q.annualRev)}원) / 월 이익 ${fmt(q.totalProfit)}원 (마진 ${q.avgMargin.toFixed(1)}%) / 고객 절감 월 ${fmt(q.totalSav)}원 (${q.savPct.toFixed(1)}%)`,
        _deal.quoteMemo ? `[메모] ${_deal.quoteMemo}` : '',
        ...lines,
      ].filter(Boolean).join('\n');

      const res = await callGemini({
        system: '너는 물류·포장재 원가 및 견적 심사 전문가다. 마진 위험, 원가 절감안, 고객 설득용 단가 방어 멘트를 한국어로 제시한다.',
        prompt,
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
      _deal.quoteReview = res;
      setStatus('AI 견적·마진 심사 완료');
    } catch (e) {
      setStatus(`견적 심사 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snFillQuickProposal = function () {
    const nm = _deal.companyName.trim() || '신규 고객사';
    if (_biz === 'xo') {
      _deal.proposal = {
        title: `${nm} 맞춤형 보냉·택배 포장재 직공급 제안서`,
        subtitle: '스티로폼 · 친환경 종이보냉박스 · 골판지박스 원가 절감 및 품질 안정화 방안',
        execHighlights: [
          { label: '예상 포장원가 절감', value: '6 ~ 12%', desc: '공장 직공급 및 규격 표준화로 중간 유통 마진 제거' },
          { label: '보냉 성능 유지', value: '24~48시간', desc: '하절기 신선·냉동 변질 클레임 최소화' },
          { label: '유연한 납기 대응', value: '소량~대량 즉시', desc: '명절·프로모션 급증 물량 긴급 추가 납품 지원' },
        ],
        painPoints: [
          { title: '중간 도매 거치며 높아진 박스 단가', detail: '소량 다품종 발주 시 개당 단가 상승 및 운임 부담 가중' },
          { title: '하절기 보냉력 저하 및 파손 클레임', detail: '저가 박스 사용 시 택배 상하차 파손·해동 민원 발생' },
          { title: '친환경 포장 전환 요구 대응', detail: '소비자 스티로폼 분리배출 피로도 증가에 따른 종이보냉 대안 필요' },
        ],
        solutions: [
          { title: '맞춤 규격 최적화 컨설팅', detail: '실제 출고 상품 부피에 맞춘 박스 리사이징으로 공극·아이스팩 동시 절감', impact: '포장+택배비 동시 절감' },
          { title: '스티로폼·종이보냉 듀얼 라인업', detail: '일반 신선은 고밀도 EPS, 프리미엄 선물·정기배송은 친환경 종이보냉박스 공급', impact: '브랜드 이미지 제고' },
          { title: '골판지 고강도 원지 직생산', detail: '습기·적재 하중에 강한 발수/고강도 골판지 택배박스 공급', impact: '파손 클레임 50% 감소' },
          { title: '안전재고 보관 및 분할 납품', detail: '창고 공간 부족 시 당사 보관 후 주간/격주 필요 수량만 분할 출고', impact: '보관 공간·현금흐름 개선' },
        ],
        operationPoints: [
          { area: '샘플 테스트', plan: '실물 샘플 무료 발송 후 실제 상품 적재·보냉 테스트 진행' },
          { area: '발주·납기', plan: '기성 규격 익일 출고, 인쇄·맞춤 규격 5~7영업일 납품' },
          { area: '품질 보증', plan: '원지 강도·발포 밀도 출고 전 검수 및 불량 즉시 무상 교환' },
        ],
        kpiTargets: [
          { metric: '포장 원가 절감', target: '기존 대비 6~12%', method: '규격 최적화 + 직공급 단가 적용' },
          { metric: '납기 준수율', target: '99.5% 이상', method: '안전재고 연동 사전 알림 발주' },
          { metric: '배송 파손률', target: '0.1% 미만', method: '강도 보강 원지·밀도 표준화' },
        ],
        schedule: [
          { phase: '1단계. 규격·단가 진단', period: '1~2일', tasks: '현재 사용 규격·월 물량 파악 및 비교 견적 제출' },
          { phase: '2단계. 실물 샘플 테스트', period: '3~5일', tasks: '무료 샘플 발송, 적재·보냉 성능 현장 검증' },
          { phase: '3단계. 초도 납품·정기화', period: '1~2주', tasks: '안전재고 설정 및 정기 분할 납품 개시' },
        ],
        closingMessage: `${nm}의 포장 원가는 낮추고 배송 품질은 높이는 든든한 파트너, 엑스오패키징이 함께하겠습니다.`,
      };
    } else {
      _deal.proposal = {
        title: `${nm} 맞춤형 물류 운영 제안서`,
        subtitle: `${_deal.industry || '식품/제조'} 특화 3PL · 전국 간선운송 효율화 및 물류비 절감 방안`,
        execHighlights: [
          { label: '예상 물류비 절감', value: '5.5 ~ 8.0%', desc: '권역 통합 배차 및 왕복 복화 연계로 공차율 최소화' },
          { label: '목표 정시 도착률', value: '99.2% 이상', desc: '전담 고정 차량 풀 + 본사 TMS 24시간 실시간 관제' },
          { label: '무중단 안정 이관', value: 'D-30 표준화', desc: '현장 실사·시범 배차·전담 PM 상주로 초기 리스크 0%' },
        ],
        painPoints: [
          { title: '성수기·급증 물량 배차 불안정', detail: '명절·프로모션 시 용차 단가 급등 및 미배차 리스크' },
          { title: '단일 편도 운행에 따른 운임 부담', detail: '복화 연계 부재로 고정 간선비 절감 한계' },
          { title: '실시간 배송·온도 가시성 부족', detail: '수기 확인 위주 정산·추적으로 현장 대응 지연' },
        ],
        solutions: [
          { title: '고정·예비 이중 배차 체계', detail: '핵심 노선 고정차량 + 성수기 24시간 내 예비차 투입 풀 운영', impact: '성수기 미배차 0건' },
          { title: '인근 화주 복화·권역 통합', detail: '전국 거점·화주 네트워크 연계 복화 배차로 실행 원가 절감', impact: '물류비 5~8% 절감' },
          { title: '실시간 TMS 관제·e-POD', detail: 'GPS·온도·도착증빙 실시간 공유 및 월간 KPI 리포트 제공', impact: '관리 공수 60% 단축' },
          { title: '현장 안전·품질 표준화', detail: '일일 출고 전 TBM 및 파손·오배송 원인 시정조치', impact: '클레임 40% 감소' },
        ],
        operationPoints: [
          { area: '거점 운영', plan: `${nm} 출고지 인접 직영 거점 연계 및 크로스도킹 지원` },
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
        closingMessage: `${nm}과 함께 성장하는 최적의 물류 파트너가 되겠습니다.`,
      };
    }
    setStatus('표준 제안서 템플릿을 채웠습니다. 수정 후 바로 PPTX 다운로드 가능합니다.');
  };

  window.snGenerateProposal = async function () {
    if (!_deal.companyName.trim()) return setStatus('고객사명을 먼저 입력해주세요.', true);
    _busy = 'proposal';
    _msg = '';
    rerender();
    try {
      const st = loadState();
      const prof = st.profiles[_biz];
      const q = _deal.lanes.length ? calcQuoteLanes(_deal.lanes) : null;
      const rfpCtx = _deal.rfpResult ? `요약:${_deal.rfpResult.summary} / 노선:${_deal.rfpResult.routeSummary} / 요구:${(_deal.rfpResult.requirements || []).map((x) => x.item).join(',')}` : '';
      const qCtx = q ? `월 수량 ${fmt(q.totalQty)}, 월 제안액 ${fmt(q.totalRev)}원(연 ${fmt(q.annualRev)}원), 절감 ${q.savPct.toFixed(1)}%` : '';
      const prompt = [
        `[제안 모드] ${_biz === 'xo' ? '엑스오패키징 (스티로폼·골판지·종이보냉박스 공급 제안)' : '한진 물류 (3PL·간선·콜드체인 운영 제안)'}`,
        `[고객사] ${_deal.companyName} (${_deal.industry})`,
        `[서비스 영역] ${_deal.serviceType || (_biz === 'xo' ? '스티로폼·종이보냉·골판지 박스 직공급' : '3PL 통합물류 · 전국 간선운송')}`,
        rfpCtx ? `[RFP 요약] ${rfpCtx}` : '',
        qCtx ? `[견적 요약] ${qCtx}` : '',
        _deal.extraNotes ? `[강조사항] ${_deal.extraNotes}` : '',
        `[제안사] ${prof.company} ${prof.team} (${prof.strength})`,
        '16:9 임원 보고용 PPTX 슬라이드에 바로 들어갈 개조식 한국어 콘텐츠를 작성해줘.',
      ].filter(Boolean).join('\n');

      const res = await callGemini({
        system: '너는 대기업·중소 B2B 제안 전략 PM이다. 개조식·수치 중심의 설득력 있는 한국어 제안서 콘텐츠를 작성한다.',
        prompt,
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
      _deal.proposal = res;
      setStatus('AI 맞춤 제안서 초안 생성 완료');
    } catch (e) {
      setStatus(`제안서 생성 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  async function ensurePptxLib() {
    if (window.PptxGenJS) return window.PptxGenJS;
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('PPTX 라이브러리 로드 실패'));
      document.head.appendChild(s);
    });
    return window.PptxGenJS;
  }

  window.snDownloadPptx = async function () {
    if (!_deal.proposal) return setStatus('먼저 제안서 초안을 생성하거나 템플릿을 채워주세요.', true);
    _busy = 'pptx';
    rerender();
    try {
      const PptxGenJS = await ensurePptxLib();
      const pptx = new PptxGenJS();
      pptx.layout = 'LAYOUT_WIDE';
      const st = loadState();
      const prof = st.profiles[_biz];
      const d = _deal.proposal;
      const client = _deal.companyName || '고객사';
      const ROYAL = _biz === 'xo' ? '0F766E' : '00458C';
      const DARK = '1B2A4A';
      const ICE = _biz === 'xo' ? 'ECFDF5' : 'EBF2F8';
      const GRAY = 'F5F7FA';
      const LINE = 'C8D2DE';
      const INK = '1E293B';
      const SUB = '5A677A';
      const FONT = 'Malgun Gothic';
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
        sl.addText(`${prof.company}  |  ${client} 제안서`, { x: 0.58, y: 7.12, w: 8, h: 0.24, fontSize: 8.5, color: SUB, fontFace: FONT });
        sl.addText(String(pno), { x: 11.8, y: 7.12, w: 0.95, h: 0.24, fontSize: 9, bold: true, color: ROYAL, align: 'right', fontFace: FONT });
      };
      const tbl = (hdrs, rows) => [
        hdrs.map((t) => ({ text: t, options: { bold: true, color: 'FFFFFF', fill: { color: DARK }, align: 'center', valign: 'middle' } })),
        ...rows.map((r, ri) => r.map((t, ci) => ({ text: String(t), options: { color: ci === 0 ? DARK : INK, bold: ci === 0, fill: { color: ri % 2 === 0 ? 'FFFFFF' : GRAY }, valign: 'middle' } }))),
      ];

      // P1 표지
      {
        const sl = pptx.addSlide();
        sl.background = { color: 'FFFFFF' };
        sl.addShape('rect', { x: 0, y: 0, w: 0.24, h: 7.5, fill: { color: ROYAL } });
        sl.addShape('rect', { x: 8.6, y: 0, w: 4.733, h: 7.5, fill: { color: DARK } });
        sl.addText(prof.company, { x: 0.8, y: 0.7, w: 6, h: 0.4, fontSize: 17, bold: true, color: ROYAL, fontFace: FONT });
        sl.addText(d.title || `${client} 맞춤형 제안서`, { x: 0.8, y: 2.1, w: 7.3, h: 1.6, fontSize: 30, bold: true, color: DARK, fontFace: FONT });
        sl.addText(d.subtitle || '', { x: 0.8, y: 3.85, w: 7.2, h: 0.8, fontSize: 13.5, color: SUB, fontFace: FONT });
        sl.addShape('rect', { x: 0.8, y: 5.65, w: 6.8, h: 1.05, fill: { color: ICE }, line: { color: LINE, width: 0.6 } });
        sl.addText(`제출일: ${today}\n제출: ${prof.company} ${prof.team}\n담당: ${prof.name} ${prof.title} (${prof.phone})`, { x: 1.0, y: 5.78, w: 6.4, h: 0.8, fontSize: 10.5, color: DARK, fontFace: FONT });
        sl.addText(_biz === 'xo' ? 'XO\nPACKAGING' : 'HANJIN\nLOGISTICS', { x: 9.0, y: 2.8, w: 4.0, h: 1.8, fontSize: 28, bold: true, color: 'FFFFFF', align: 'center', fontFace: FONT });
      }
      // P2 요약
      {
        const sl = pptx.addSlide();
        chrome(sl, '01 . EXECUTIVE SUMMARY', '제안 핵심 요약', `${client} 맞춤형 핵심 가치 및 기대효과`);
        (d.execHighlights || []).slice(0, 3).forEach((c, i) => {
          const cx = 0.58 + i * 4.16;
          sl.addShape('rect', { x: cx, y: 1.56, w: 3.85, h: 2.3, fill: { color: i === 0 ? ICE : GRAY }, line: { color: LINE, width: 0.7 } });
          sl.addShape('rect', { x: cx, y: 1.56, w: 3.85, h: 0.06, fill: { color: ROYAL } });
          sl.addText(c.label, { x: cx + 0.2, y: 1.78, w: 3.45, h: 0.3, fontSize: 11, bold: true, color: ROYAL, fontFace: FONT });
          sl.addText(c.value, { x: cx + 0.2, y: 2.15, w: 3.45, h: 0.55, fontSize: 22, bold: true, color: DARK, fontFace: FONT });
          sl.addText(c.desc, { x: cx + 0.2, y: 2.82, w: 3.45, h: 0.85, fontSize: 10.5, color: INK, fontFace: FONT });
        });
        sl.addShape('rect', { x: 0.58, y: 4.2, w: 12.17, h: 2.5, fill: { color: 'FFFFFF' }, line: { color: ROYAL, width: 1 } });
        const bullets = (d.solutions || []).slice(0, 3).map((s) => `• ${s.title}: ${s.detail} (${s.impact})`).join('\n\n');
        sl.addText(bullets || d.closingMessage, { x: 0.85, y: 4.45, w: 11.6, h: 2.0, fontSize: 11, color: INK, fontFace: FONT });
      }
      // P3 과제
      {
        const sl = pptx.addSlide();
        chrome(sl, '02 . 현황 및 과제', `${client} 핵심 개선 과제 진단`, '현장 운영 및 비용 구조 개선 포인트');
        (d.painPoints || []).slice(0, 4).forEach((p, i) => {
          const py = 1.56 + i * 1.3;
          sl.addShape('rect', { x: 0.58, y: py, w: 12.17, h: 1.1, fill: { color: GRAY }, line: { color: LINE, width: 0.6 } });
          sl.addShape('rect', { x: 0.58, y: py, w: 0.09, h: 1.1, fill: { color: ROYAL } });
          sl.addText(`0${i + 1}. ${p.title}`, { x: 0.85, y: py + 0.12, w: 11.5, h: 0.32, fontSize: 12.5, bold: true, color: DARK, fontFace: FONT });
          sl.addText(p.detail, { x: 0.85, y: py + 0.48, w: 11.5, h: 0.5, fontSize: 10.5, color: INK, fontFace: FONT });
        });
      }
      // P4 솔루션
      {
        const sl = pptx.addSlide();
        chrome(sl, '03 . 맞춤형 솔루션', '핵심 실행 솔루션 및 기대효과', '비용 절감과 운영 품질을 동시에 확보하는 실행 방안');
        (d.solutions || []).slice(0, 4).forEach((s, i) => {
          const sx = 0.58 + (i % 2) * 6.22;
          const sy = 1.56 + Math.floor(i / 2) * 2.65;
          sl.addShape('rect', { x: sx, y: sy, w: 5.95, h: 2.4, fill: { color: 'FFFFFF' }, line: { color: LINE, width: 0.8 } });
          sl.addShape('rect', { x: sx, y: sy, w: 5.95, h: 0.42, fill: { color: i === 0 ? ROYAL : DARK } });
          sl.addText(`SOLUTION 0${i + 1} | ${s.title}`, { x: sx + 0.18, y: sy + 0.06, w: 5.6, h: 0.3, fontSize: 11.5, bold: true, color: 'FFFFFF', fontFace: FONT });
          sl.addText(s.detail, { x: sx + 0.2, y: sy + 0.56, w: 5.55, h: 1.12, fontSize: 10.5, color: INK, fontFace: FONT });
          sl.addShape('rect', { x: sx + 0.2, y: sy + 1.82, w: 5.55, h: 0.42, fill: { color: ICE } });
          sl.addText(`기대효과: ${s.impact}`, { x: sx + 0.32, y: sy + 1.88, w: 5.3, h: 0.3, fontSize: 10, bold: true, color: ROYAL, fontFace: FONT });
        });
      }
      // P5 견적 요약
      if (_deal.lanes.length > 0) {
        const sl = pptx.addSlide();
        const q = calcQuoteLanes(_deal.lanes);
        chrome(sl, '04 . 제안 견적', '품목·구간별 제안 단가 및 절감 요약', '경쟁력 있는 직공급·최적화 단가 구성');
        const rows = q.rows.slice(0, 8).map((r) => [
          `${r.origin} / ${r.destination}`,
          r.vehicle,
          fmt(r.qty),
          r.cur ? `${fmt(r.cur)}원` : '-',
          `${fmt(r.our)}원`,
          `${fmt(r.rev)}원`,
        ]);
        sl.addTable(tbl(['구간 / 품목', '구분', '월 수량', '현행 단가', '제안 단가', '월 제안액'], rows), {
          x: 0.58, y: 1.6, w: 12.17, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.52, colW: [3.6, 1.5, 1.2, 1.8, 1.8, 2.27],
        });
      }
      // P6 운영 · KPI
      {
        const sl = pptx.addSlide();
        chrome(sl, '05 . 운영 및 KPI', '운영 체계 · 품질 목표 및 추진 일정', '체계적인 사전 점검과 투명한 성과 관리');
        const opsRows = (d.operationPoints || []).slice(0, 4).map((o) => [o.area, o.plan]);
        sl.addTable(tbl(['운영 영역', '실행 계획'], opsRows.length ? opsRows : [['전담 운영', '맞춤 관리 체계 적용']]), {
          x: 0.58, y: 1.54, w: 6.0, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.68, colW: [1.7, 4.3],
        });
        const kpiRows = (d.kpiTargets || []).slice(0, 4).map((k) => [k.metric, k.target, k.method]);
        sl.addTable(tbl(['KPI 지표', '목표', '관리 방안'], kpiRows.length ? kpiRows : [['정시율', '99.2%', '월간 리포트']]), {
          x: 6.78, y: 1.54, w: 5.97, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.68, colW: [1.5, 1.4, 3.07],
        });
        const schRows = (d.schedule || []).slice(0, 4).map((s) => [s.phase, s.period, s.tasks]);
        sl.addTable(tbl(['추진 단계', '기간', '주요 과업'], schRows.length ? schRows : [['1단계', '1주', '현장 실사 및 셋업']]), {
          x: 0.58, y: 4.55, w: 12.17, fontSize: 9.8, fontFace: FONT, border: { type: 'solid', color: LINE, pt: 0.5 }, rowH: 0.52, colW: [2.4, 2.0, 7.77],
        });
      }
      // P7 끝표지
      {
        const sl = pptx.addSlide();
        sl.background = { color: ICE };
        sl.addShape('rect', { x: 0, y: 0, w: 13.333, h: 0.1, fill: { color: ROYAL } });
        sl.addText('감사합니다', { x: 0, y: 2.3, w: 13.333, h: 0.9, fontSize: 38, bold: true, color: DARK, align: 'center', fontFace: FONT });
        sl.addText(d.closingMessage || '', { x: 1.2, y: 3.35, w: 10.9, h: 0.6, fontSize: 14, color: SUB, align: 'center', fontFace: FONT });
        sl.addShape('rect', { x: 3.6, y: 4.35, w: 6.1, h: 1.15, fill: { color: 'FFFFFF' }, line: { color: LINE, width: 0.8 } });
        sl.addText(`${prof.company}  |  ${prof.team}\n${prof.name} ${prof.title}  |  ${prof.phone}  |  ${prof.email}`, {
          x: 3.7, y: 4.5, w: 5.9, h: 0.85, fontSize: 11, bold: true, color: DARK, align: 'center', valign: 'middle', fontFace: FONT,
        });
      }

      const safe = client.replace(/[\\/:*?"<>|]/g, '_');
      await pptx.writeFile({ fileName: `${safe}_${_biz === 'xo' ? '엑스오패키징' : '한진물류'}_제안서_${today}.pptx` });
      setStatus('PPTX 파일 다운로드를 시작했습니다!');
    } catch (e) {
      setStatus(`PPTX 오류: ${e.message}`, true);
    } finally {
      _busy = '';
      rerender();
    }
  };

  window.snSwitchTab = (t) => { _tab = t; rerender(); };
  window.snSwitchBiz = (b) => switchBiz(b);
  window.snOpenSettings = () => openSettingsModal();
  window.snCopy = (txt, lb) => copyText(decodeURIComponent(txt), lb);
  window.snSetDeal = (k, v) => { _deal[k] = v; };
  window.snSetDealRender = (k, v) => { _deal[k] = v; rerender(); };
  window.snUpdateLane = (idx, k, v) => { _deal.lanes[idx][k] = v; rerender(); };
  window.snAddLane = () => {
    _deal.lanes.push(_biz === 'xo'
      ? { id: `x_${Date.now()}`, origin: '새 박스 규격', destination: '신선/일반', vehicle: '종이보냉', qty: 1000, cur: 1800, our: 1620, cost: 1320 }
      : { id: `l_${Date.now()}`, origin: '', destination: '', vehicle: '5톤', qty: 20, cur: 250000, our: 238000, cost: 205000 });
    rerender();
  };
  window.snDelLane = (idx) => { _deal.lanes.splice(idx, 1); rerender(); };

  function renderSignalsTab(st, targets) {
    const bizTargets = [...st.customTargets.filter((t) => t.biz === _biz), ...targets.filter((t) => t.biz === _biz)];
    const inds = ['전체', ...Array.from(new Set(bizTargets.map((t) => t.industry).filter(Boolean)))];
    const filtered = bizTargets.filter((t) => {
      if (_industry !== '전체' && t.industry !== _industry) return false;
      if (_filterMode === 'email' && !(t.emails && t.emails.length)) return false;
      if (_filterMode === 'inquiry' && !t.inquiryUrl) return false;
      if (_filterMode === 'todo' && st.contacted[t.id]) return false;
      if (_search.trim()) {
        const q = _search.trim().toLowerCase();
        if (!`${t.name} ${t.industry} ${t.url} ${(t.emails || []).join(' ')} ${t.phone || ''} ${t.box || ''}`.toLowerCase().includes(q)) return false;
      }
      return true;
    });
    const sigs = st.signals[_biz] || [];

    return `
      <div class="card" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px">
          <div style="font-weight:700;font-size:15px">${_biz === 'xo' ? '📦 실시간 중소 보냉·박스 수요업체 AI 발굴 (대기업·중견 자동 제외)' : '📡 실시간 물류 수요 신호 AI 발굴 (구글 검색 연동)'}</div>
          <span style="font-size:12px;color:var(--gray-500)">Gemini Google Search 실시간 탐색</span>
        </div>
        <div class="filter-bar" style="margin-bottom:10px">
          <input class="form-control" style="flex:1;min-width:240px" placeholder="${_biz === 'xo' ? '예: 한우 정육 자사몰, 수산물 직송, 김치 쇼핑몰, 강아지 화식 (비우면 자동)' : '예: 신공장 착공, 물류센터 신축, 콜드체인 3PL (비우면 자동)'}" value="${snEsc(_signalQuery)}" oninput="snSetSigQ(this.value)">
          <button class="btn btn-primary" ${_busy === 'discover' ? 'disabled' : ''} onclick="snRunDiscover()">${_busy === 'discover' ? 'AI 탐색 중...' : '🔍 실시간 AI 발굴'}</button>
        </div>
        ${sigs.length ? `
          <div style="display:grid;gap:8px">
            ${sigs.map((s, idx) => {
              const p = encodeURIComponent(JSON.stringify({
                companyName: s.companyName,
                industry: s.industry,
                homepage: s.url || '',
                email: s.email || '',
                phone: s.phone || '',
                inquiryUrl: s.url || '',
                signalContext: `${s.title}\n${s.reason}\n${s.salesAngle}`.trim(),
              }));
              return `
                <div style="border:1px solid var(--gray-200);border-radius:8px;padding:12px 14px;display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap">
                  <div style="flex:1;min-width:240px">
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
                      <span class="badge badge-sales">적합도 ${s.score}점</span>
                      <span class="badge">${snEsc(s.companyName)}</span>
                      ${s.box ? `<span class="badge badge-purchase">${snEsc(s.box)}</span>` : ''}
                      ${s.email ? `<span style="font-size:12px;color:var(--primary)">${snEsc(s.email)}</span>` : ''}
                      ${s.phone ? `<span style="font-size:12px;color:var(--gray-700)">${snEsc(s.phone)}</span>` : ''}
                    </div>
                    <div style="font-weight:700;font-size:13.5px">${s.url ? `<a href="${snEsc(s.url)}" target="_blank">${snEsc(s.title)} ↗</a>` : snEsc(s.title)}</div>
                    ${s.reason ? `<div style="font-size:12.5px;color:var(--gray-700);margin-top:4px">• 근거: ${snEsc(s.reason)}</div>` : ''}
                    ${s.salesAngle ? `<div style="font-size:12.5px;color:var(--primary);margin-top:2px">• 포인트: ${snEsc(s.salesAngle)}</div>` : ''}
                  </div>
                  <div style="display:flex;gap:6px">
                    <button class="btn btn-ghost btn-sm" onclick="snSaveSignalToTargets(${idx})">＋ DB저장</button>
                    <button class="btn btn-primary btn-sm" onclick="snPickFor('mail','${p}')">✉️ 메일</button>
                  </div>
                </div>`;
            }).join('')}
          </div>` : `<div style="font-size:13px;color:var(--gray-500)">버튼을 누르면 Gemini가 최신 구글 검색으로 ${_biz === 'xo' ? '대기업·중견을 제외한 중소 보냉박스 수요업체' : '신공장·증설·물류센터 수요 기업'}를 바로 찾아옵니다.</div>`}
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px">
          <div style="font-weight:700;font-size:15px">🏢 내 타겟 기업 DB (${bizTargets.length}건 · 검색 ${filtered.length}건)</div>
          <button class="btn btn-ghost btn-sm" onclick="snOpenAddTarget()">＋ 기업 직접 추가</button>
        </div>
        <div class="filter-bar">
          <input class="search-input" placeholder="기업명·업종·이메일·전화 검색..." value="${snEsc(_search)}" oninput="snSetSearch(this.value)">
          <select onchange="snSetInd(this.value)">${inds.map((x) => `<option ${x === _industry ? 'selected' : ''}>${snEsc(x)}</option>`).join('')}</select>
          <select onchange="snSetFilter(this.value)">
            <option value="all" ${_filterMode === 'all' ? 'selected' : ''}>전체</option>
            <option value="email" ${_filterMode === 'email' ? 'selected' : ''}>이메일 보유</option>
            <option value="inquiry" ${_filterMode === 'inquiry' ? 'selected' : ''}>문의링크 보유</option>
            <option value="todo" ${_filterMode === 'todo' ? 'selected' : ''}>미연락만</option>
          </select>
        </div>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th style="width:44px">완료</th>
                <th>기업명</th>
                <th>업종</th>
                <th>공홈 / 연락처</th>
                <th>${_biz === 'xo' ? '추천 박스' : '방식'}</th>
                <th style="width:155px">실행</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.slice(0, 80).map((t) => {
                const done = Boolean(st.contacted[t.id]);
                const email0 = (t.emails && t.emails[0]) || '';
                const p = encodeURIComponent(JSON.stringify({
                  companyName: t.name,
                  industry: t.industry,
                  homepage: t.url || '',
                  email: email0,
                  phone: t.phone || '',
                  inquiryUrl: t.inquiryUrl || '',
                  signalContext: _biz === 'xo'
                    ? `${t.industry} 중소 브랜드(${t.name}) 대상 ${t.box || '스티로폼·종이보냉·골판지'} 박스 직공급 및 샘플 제안`
                    : `${t.industry} 화주사(${t.name}) 대상 물류비 절감 및 3PL·간선 운송 제안`,
                }));
                return `
                  <tr style="${done ? 'opacity:.5' : ''}">
                    <td><input type="checkbox" ${done ? 'checked' : ''} onchange="snToggleContacted('${snEsc(t.id)}')"></td>
                    <td><strong>${snEsc(t.name)}</strong>${t.url ? `<div><a href="${snEsc(t.url)}" target="_blank" style="font-size:11.5px">${snEsc(t.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''))} ↗</a></div>` : ''}</td>
                    <td><span class="badge">${snEsc(t.industry)}</span></td>
                    <td style="font-size:12px">
                      ${email0 ? `<div>${snEsc(email0)}</div>` : ''}
                      ${t.phone ? `<div>${snEsc(t.phone)}</div>` : ''}
                      ${t.inquiryUrl ? `<a href="${snEsc(t.inquiryUrl)}" target="_blank">문의링크 ↗</a>` : ''}
                    </td>
                    <td><span class="badge ${email0 ? 'badge-sales' : ''}">${snEsc(_biz === 'xo' ? (t.box || t.mode) : t.mode)}</span></td>
                    <td class="td-actions">
                      <button class="btn btn-primary btn-sm" onclick="snPickFor('mail','${p}')">메일</button>
                      <button class="btn btn-ghost btn-sm" onclick="snPickFor('proposal','${p}')">제안서</button>
                    </td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function renderMailTab() {
    const r = _deal.mailResult;
    const activeSub = r && r.subjects && r.subjects[_deal.mailSubjectIdx] ? r.subjects[_deal.mailSubjectIdx] : '';
    const mailto = _deal.email && r ? `mailto:${encodeURIComponent(_deal.email)}?subject=${encodeURIComponent(activeSub)}&body=${encodeURIComponent(r.emailBody || '')}` : '';
    return `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
        <div class="card">
          <div style="font-weight:700;font-size:15px;margin-bottom:12px">발송 대상 · 맥락</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div class="form-group"><label>기업명 *</label><input class="form-control" value="${snEsc(_deal.companyName)}" oninput="snSetDeal('companyName',this.value)"></div>
            <div class="form-group"><label>업종</label><input class="form-control" value="${snEsc(_deal.industry)}" oninput="snSetDeal('industry',this.value)"></div>
            <div class="form-group"><label>상대 이메일</label><input class="form-control" value="${snEsc(_deal.email)}" oninput="snSetDeal('email',this.value)"></div>
            <div class="form-group"><label>공홈 문의 URL</label><input class="form-control" value="${snEsc(_deal.inquiryUrl)}" oninput="snSetDeal('inquiryUrl',this.value)"></div>
          </div>
          <div class="form-group">
            <label>영업 맥락 / 물류·포장 신호</label>
            <textarea class="form-control" rows="4" oninput="snSetDeal('signalContext',this.value)">${snEsc(_deal.signalContext)}</textarea>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div class="form-group">
              <label>문체 톤</label>
              <select class="form-control" onchange="snSetDeal('mailTone',this.value)">
                ${['정중·실무', '짧고 직구', '임원·전략'].map((t) => `<option ${t === _deal.mailTone ? 'selected' : ''}>${t}</option>`).join('')}
              </select>
            </div>
            <div class="form-group"><label>목표 행동(CTA)</label><input class="form-control" placeholder="${_biz === 'xo' ? '무료 샘플 박스 발송 / 단가표 비교' : '15분 무료 물류비 진단 미팅'}" value="${snEsc(_deal.mailGoal)}" oninput="snSetDeal('mailGoal',this.value)"></div>
          </div>
          <button class="btn btn-primary" style="width:100%;justify-content:center" ${_busy === 'mail' ? 'disabled' : ''} onclick="snGenerateMail()">
            ${_busy === 'mail' ? 'Gemini 초안 작성 중...' : '✨ AI 메일 · 공홈문의글 · 전화멘트 생성'}
          </button>
        </div>

        <div class="card">
          <div style="font-weight:700;font-size:15px;margin-bottom:12px">생성된 영업 초안</div>
          ${!r ? `<div class="empty-state"><div class="empty-icon">✉️</div><div>기업을 입력하거나 [신호·기업DB]에서 골라 생성 버튼을 누르세요.</div></div>` : `
            <div class="form-group">
              <label>추천 제목 3안 (클릭해 선택)</label>
              <div style="display:grid;gap:6px">
                ${(r.subjects || []).map((s, i) => `
                  <div onclick="snSetDealRender('mailSubjectIdx',${i})" style="padding:8px 10px;border-radius:6px;border:1px solid ${i === _deal.mailSubjectIdx ? 'var(--primary)' : 'var(--gray-200)'};background:${i === _deal.mailSubjectIdx ? 'var(--primary-light)' : '#fff'};cursor:pointer;display:flex;justify-content:space-between;align-items:center;font-size:13px">
                    <span>${i + 1}. ${snEsc(s)}</span>
                    <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();snCopy('${encodeURIComponent(s)}','제목')">복사</button>
                  </div>`).join('')}
              </div>
            </div>
            <div class="form-group">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
                <label style="margin:0">이메일 본문</label>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-ghost btn-sm" onclick="snCopy('${encodeURIComponent(activeSub + '\n\n' + (r.emailBody || ''))}','메일 전체')">복사</button>
                  ${mailto ? `<a class="btn btn-primary btn-sm" href="${snEsc(mailto)}">메일 앱 열기</a>` : ''}
                </div>
              </div>
              <textarea class="form-control" rows="8" oninput="snEditMail('emailBody',this.value)">${snEsc(r.emailBody || '')}</textarea>
            </div>
            <div class="form-group">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
                <label style="margin:0">공홈 [문의하기] 붙여넣기용 (${(r.inquiryShortBody || '').length}자)</label>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-ghost btn-sm" onclick="snCopy('${encodeURIComponent(r.inquiryShortBody || '')}','문의글')">복사</button>
                  ${_deal.inquiryUrl ? `<a class="btn btn-ghost btn-sm" href="${snEsc(_deal.inquiryUrl)}" target="_blank">문의페이지 ↗</a>` : ''}
                </div>
              </div>
              <textarea class="form-control" rows="4" oninput="snEditMail('inquiryShortBody',this.value)">${snEsc(r.inquiryShortBody || '')}</textarea>
            </div>
            <div style="background:var(--primary-light);padding:10px 12px;border-radius:8px;font-size:13px">
              <strong>📞 전화 15초 오프닝:</strong> ${snEsc(r.phoneOpening || '')}
            </div>`}
        </div>
      </div>`;
  }

  function renderRfpTab() {
    const r = _deal.rfpResult;
    return `
      <div class="card" style="margin-bottom:16px">
        <div style="font-weight:700;font-size:15px;margin-bottom:10px">📄 고객사 RFP / RFQ 실제 문서 업로드</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
          <div>
            <input type="file" id="sn-rfp-file" class="form-control" accept=".pdf,.xlsx,.xls,.csv,.docx,.doc,.pptx,.txt,.md" onchange="snOnRfpFile(this)">
            <div style="font-size:12px;color:var(--gray-500);margin-top:6px">${_deal.rfpFile ? `선택됨: ${snEsc(_deal.rfpFile.name)}` : 'PDF · XLSX · DOCX · CSV · TXT 직접 분석 지원'}</div>
          </div>
          <div>
            <textarea class="form-control" rows="4" placeholder="또는 입찰 안내 메일/요구조건 텍스트 직접 붙여넣기" oninput="snSetDeal('rfpText',this.value)">${snEsc(_deal.rfpText)}</textarea>
          </div>
        </div>
        <div style="margin-top:12px;display:flex;justify-content:flex-end">
          <button class="btn btn-primary" ${_busy === 'rfp' ? 'disabled' : ''} onclick="snAnalyzeRfp()">${_busy === 'rfp' ? 'Gemini 문서 분석 중...' : '✨ RFP 정밀 분석 실행'}</button>
        </div>
      </div>
      ${r ? `
        <div class="stats-grid">
          <div class="card"><div class="card-title">고객사 / 마감일</div><div class="card-value" style="font-size:18px">${snEsc(r.clientName)}</div><div style="font-size:12px;color:var(--gray-500);margin-top:4px">${snEsc(r.docType)} · ${snEsc(r.deadline)}</div></div>
          <div class="card"><div class="card-title">적합도 판정</div><div class="card-value positive">${r.fitScore}점</div><div style="font-size:12px;color:var(--gray-500);margin-top:4px">${snEsc(r.fitVerdict)}</div></div>
          <div class="card"><div class="card-title">노선 · 물량</div><div style="font-size:13.5px;font-weight:700">${snEsc(r.routeSummary)}</div><div style="font-size:12px;color:var(--gray-500);margin-top:4px">${snEsc(r.monthlyVolumeSummary)}</div><div style="display:flex;gap:6px;margin-top:8px"><button class="btn btn-primary btn-sm" onclick="snApplyRfpLanes()">견적으로 →</button><button class="btn btn-ghost btn-sm" onclick="snSwitchTab('proposal')">제안서로 →</button></div></div>
        </div>
        <div class="card" style="margin-bottom:16px"><div style="font-weight:700;margin-bottom:6px">핵심 요약</div><div style="font-size:13.5px;line-height:1.6">${snEsc(r.summary)}</div></div>
        <div class="card" style="margin-bottom:16px">
          <div style="font-weight:700;margin-bottom:10px">요구조건 vs 대응 전략 (${(r.requirements || []).length}건)</div>
          <div class="table-wrapper"><table><thead><tr><th>항목</th><th>고객사 요구</th><th>당사 대응</th><th>판정</th></tr></thead><tbody>
            ${(r.requirements || []).map((x) => `<tr><td><strong>${snEsc(x.item)}</strong></td><td>${snEsc(x.customerReq)}</td><td>${snEsc(x.ourFit)}</td><td><span class="badge ${x.status === '충족' ? 'badge-sales' : 'badge-purchase'}">${snEsc(x.status)}</span></td></tr>`).join('')}
          </tbody></table></div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
          <div class="card"><div style="font-weight:700;margin-bottom:8px;color:var(--danger)">⚠️ 독소조항 · 리스크</div>${(r.risks || []).map((rk) => `<div style="padding:8px 10px;background:var(--danger-light);border-radius:6px;margin-bottom:8px;font-size:12.5px"><strong>[${snEsc(rk.severity)}] ${snEsc(rk.title)}</strong><div>대응: ${snEsc(rk.mitigation)}</div></div>`).join('')}</div>
          <div class="card"><div style="font-weight:700;margin-bottom:8px">❓ 화주사 사전 질의 체크리스트</div><ul style="padding-left:18px;font-size:13px;line-height:1.65">${(r.questionsForClient || []).map((q) => `<li>${snEsc(q)}</li>`).join('')}</ul></div>
        </div>` : ''}`;
  }

  function renderQuoteTab() {
    const q = calcQuoteLanes(_deal.lanes);
    return `
      <div class="stats-grid" style="grid-template-columns:repeat(4,1fr)">
        <div class="card"><div class="card-title">총 월 수량</div><div class="card-value">${fmt(q.totalQty)}</div></div>
        <div class="card"><div class="card-title">월 제안 매출 (연 환산)</div><div class="card-value positive">${fmt(Math.round(q.totalRev / 10000))}만원</div><div style="font-size:12px;color:var(--gray-500)">연 ${(q.annualRev / 1e8).toFixed(2)}억원</div></div>
        <div class="card"><div class="card-title">월 이익 / 평균 마진</div><div class="card-value ${q.avgMargin < 8 ? 'negative' : 'success'}">${fmt(Math.round(q.totalProfit / 10000))}만원 (${q.avgMargin.toFixed(1)}%)</div></div>
        <div class="card"><div class="card-title">고객사 절감액</div><div class="card-value">${q.totalSav > 0 ? `월 ${fmt(Math.round(q.totalSav / 10000))}만 (-${q.savPct.toFixed(1)}%)` : '-'}</div></div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px">
          <div style="font-weight:700;font-size:15px">🧮 ${_biz === 'xo' ? '박스 규격별 단가·마진 계산기' : '운송 구간별 운임·마진 계산기'}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <label class="btn btn-ghost btn-sm" style="cursor:pointer">📊 엑셀/CSV 불러오기<input type="file" accept=".xlsx,.xls,.csv" style="display:none" onchange="snImportQuoteExcel(this)"></label>
            <button class="btn btn-ghost btn-sm" onclick="snAddLane()">＋ 행 추가</button>
            <button class="btn btn-primary btn-sm" onclick="snSwitchTab('proposal')">제안서 반영 →</button>
          </div>
        </div>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>${_biz === 'xo' ? '박스 품목' : '출발지'}</th>
                <th>${_biz === 'xo' ? '용도/규격' : '도착지'}</th>
                <th>${_biz === 'xo' ? '재질' : '차종'}</th>
                <th style="width:76px">월 수량</th>
                <th style="width:105px">현행단가(원)</th>
                <th style="width:105px">제안단가(원)</th>
                <th style="width:105px">원가(원)</th>
                <th>마진율</th>
                <th>월 이익</th>
                <th style="width:36px"></th>
              </tr>
            </thead>
            <tbody>
              ${q.rows.map((r, i) => `
                <tr>
                  <td><input class="form-control" value="${snEsc(r.origin)}" onchange="snUpdateLane(${i},'origin',this.value)"></td>
                  <td><input class="form-control" value="${snEsc(r.destination)}" onchange="snUpdateLane(${i},'destination',this.value)"></td>
                  <td><input class="form-control" value="${snEsc(r.vehicle)}" onchange="snUpdateLane(${i},'vehicle',this.value)"></td>
                  <td><input class="form-control" type="number" value="${r.qty}" onchange="snUpdateLane(${i},'qty',Number(this.value))"></td>
                  <td><input class="form-control" type="number" value="${r.cur}" onchange="snUpdateLane(${i},'cur',Number(this.value))"></td>
                  <td><input class="form-control" type="number" value="${r.our}" onchange="snUpdateLane(${i},'our',Number(this.value))"></td>
                  <td><input class="form-control" type="number" value="${r.cost}" onchange="snUpdateLane(${i},'cost',Number(this.value))"></td>
                  <td><span class="badge ${r.margin < 5 ? 'badge-purchase' : 'badge-sales'}">${r.margin.toFixed(1)}%</span></td>
                  <td style="font-weight:700;white-space:nowrap">${fmt(Math.round(r.profit / 10000))}만원</td>
                  <td><button class="btn btn-ghost btn-sm" onclick="snDelLane(${i})">✕</button></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="filter-bar" style="margin-top:12px;margin-bottom:0">
          <input class="form-control" style="flex:1" placeholder="특이사항 메모 (예: 하절기 냉동비, 인쇄 동판비, 복화 가능 여부)" value="${snEsc(_deal.quoteMemo)}" oninput="snSetDeal('quoteMemo',this.value)">
          <button class="btn btn-primary" ${_busy === 'quote' ? 'disabled' : ''} onclick="snReviewQuote()">${_busy === 'quote' ? 'Gemini 심사 중...' : '✨ AI 마진·협상멘트 심사'}</button>
        </div>
      </div>

      ${_deal.quoteReview ? `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
          <div class="card">
            <div style="font-weight:700;margin-bottom:8px">AI 종합 심사: ${snEsc(_deal.quoteReview.verdict)}</div>
            <div style="font-size:12.5px;font-weight:700;color:var(--danger);margin-bottom:4px">마진 주의</div>
            <ul style="padding-left:18px;font-size:13px;margin-bottom:10px">${(_deal.quoteReview.marginWarnings || []).map((w) => `<li>${snEsc(w)}</li>`).join('')}</ul>
            <div style="font-size:12.5px;font-weight:700;color:var(--primary);margin-bottom:4px">원가 절감 아이디어</div>
            <ul style="padding-left:18px;font-size:13px">${(_deal.quoteReview.costOptimizationIdeas || []).map((w) => `<li>${snEsc(w)}</li>`).join('')}</ul>
          </div>
          <div class="card">
            <div style="font-weight:700;margin-bottom:8px">고객사 단가 방어 · 협상 멘트</div>
            <div style="white-space:pre-wrap;font-size:13px;line-height:1.65">${snEsc(_deal.quoteReview.negotiationScript || '')}</div>
          </div>
        </div>` : ''}`;
  }

  function renderProposalTab() {
    const d = _deal.proposal;
    return `
      <div class="card" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px">
          <div style="font-weight:700;font-size:15px">📊 맞춤 제안서 · 16:9 PPTX 생성</div>
          <div style="display:flex;gap:6px">
            ${_deal.rfpResult ? '<span class="badge badge-sales">RFP 분석 연동됨</span>' : ''}
            ${_deal.lanes.length ? `<span class="badge">견적 ${_deal.lanes.length}건 자동 포함</span>` : ''}
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px">
          <div class="form-group"><label>고객사명 *</label><input class="form-control" value="${snEsc(_deal.companyName)}" oninput="snSetDeal('companyName',this.value)"></div>
          <div class="form-group"><label>업종</label><input class="form-control" value="${snEsc(_deal.industry)}" oninput="snSetDeal('industry',this.value)"></div>
          <div class="form-group"><label>제안 영역</label><input class="form-control" placeholder="${_biz === 'xo' ? '스티로폼·종이보냉·골판지 직공급' : '3PL 통합물류·전국 간선'}" value="${snEsc(_deal.serviceType)}" oninput="snSetDeal('serviceType',this.value)"></div>
        </div>
        <div class="form-group"><label>추가 강조 포인트</label><input class="form-control" value="${snEsc(_deal.extraNotes)}" oninput="snSetDeal('extraNotes',this.value)"></div>
        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div style="display:flex;gap:8px">
            <button class="btn btn-primary" ${_busy === 'proposal' ? 'disabled' : ''} onclick="snGenerateProposal()">${_busy === 'proposal' ? 'Gemini 작성 중...' : '✨ AI 제안서 초안 생성'}</button>
            <button class="btn btn-ghost" onclick="snFillQuickProposal()">🪄 표준 템플릿 바로 채우기</button>
          </div>
          ${d ? `<button class="btn btn-success" ${_busy === 'pptx' ? 'disabled' : ''} onclick="snDownloadPptx()">${_busy === 'pptx' ? 'PPTX 생성 중...' : '⬇ 편집가능 PPTX 다운로드 (.pptx)'}</button>` : ''}
        </div>
      </div>

      ${d ? `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
          <div class="card">
            <div style="font-weight:700;margin-bottom:10px">표지 · 요약 수정 (PPTX 즉시 반영)</div>
            <div class="form-group"><label>제목</label><input class="form-control" value="${snEsc(d.title)}" oninput="snEditProp('title',this.value)"></div>
            <div class="form-group"><label>부제목</label><input class="form-control" value="${snEsc(d.subtitle)}" oninput="snEditProp('subtitle',this.value)"></div>
            <div class="form-group"><label>마무리 메시지</label><input class="form-control" value="${snEsc(d.closingMessage)}" oninput="snEditProp('closingMessage',this.value)"></div>
          </div>
          <div class="card">
            <div style="font-weight:700;margin-bottom:8px">슬라이드 구성 미리보기 (${_deal.lanes.length ? 7 : 6}장 · 16:9)</div>
            <div style="font-size:12.5px;font-weight:700;margin-bottom:4px">핵심 과제</div>
            <ul style="padding-left:18px;font-size:12.5px;margin-bottom:10px">${(d.painPoints || []).map((p) => `<li><strong>${snEsc(p.title)}</strong> — ${snEsc(p.detail)}</li>`).join('')}</ul>
            <div style="font-size:12.5px;font-weight:700;margin-bottom:4px">맞춤 솔루션</div>
            <ul style="padding-left:18px;font-size:12.5px">${(d.solutions || []).map((s) => `<li><strong>${snEsc(s.title)}</strong>: ${snEsc(s.detail)} (${snEsc(s.impact)})</li>`).join('')}</ul>
          </div>
        </div>` : ''}`;
  }

  window.snSetSigQ = (v) => { _signalQuery = v; };
  window.snSetSearch = (v) => { _search = v; rerender(); };
  window.snSetInd = (v) => { _industry = v; rerender(); };
  window.snSetFilter = (v) => { _filterMode = v; rerender(); };
  window.snEditMail = (k, v) => { if (_deal.mailResult) _deal.mailResult[k] = v; };
  window.snEditProp = (k, v) => { if (_deal.proposal) _deal.proposal[k] = v; };
  window.snOnRfpFile = (el) => { _deal.rfpFile = (el.files && el.files[0]) || null; rerender(); };

  window.renderSalesNavi = async function (el) {
    const targets = await ensureSeedTargets();
    const st = loadState();
    const hasKey = Boolean(getApiKey());
    const subTabs = [
      ['signals', '🔍 1. 신호·기업DB'],
      ['mail', '✉️ 2. 메일 초안'],
      ['rfp', '📄 3. RFP 분석'],
      ['quote', '🧮 4. 견적 분석'],
      ['proposal', '📊 5. 제안서·PPTX'],
    ];

    el.innerHTML = `
      <div class="page-header" style="flex-wrap:wrap;gap:12px">
        <div>
          <h1 class="page-title">🧭 1인 AI 영업네비</h1>
          <p class="page-subtitle">한진 물류 · 엑스오패키징 듀얼 모드 — 신호발굴 · 메일초안 · RFP분석 · 견적 · PPTX 제안서</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <div style="display:inline-flex;background:#fff;border:1px solid var(--gray-300);border-radius:8px;padding:3px">
            <button class="btn btn-sm ${_biz === 'hanjin' ? 'btn-primary' : 'btn-ghost'}" style="border:none" onclick="snSwitchBiz('hanjin')">🚛 한진 물류</button>
            <button class="btn btn-sm ${_biz === 'xo' ? 'btn-success' : 'btn-ghost'}" style="border:none" onclick="snSwitchBiz('xo')">📦 엑스오패키징</button>
          </div>
          <button class="btn btn-sm ${hasKey ? 'btn-ghost' : 'btn-danger'}" onclick="snOpenSettings()">
            ${hasKey ? '⚙ Gemini 연결됨' : '⚙ Gemini 키 입력'}
          </button>
        </div>
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">
        ${subTabs.map(([k, lb]) => `<button class="btn ${_tab === k ? 'btn-primary' : 'btn-ghost'}" onclick="snSwitchTab('${k}')">${lb}</button>`).join('')}
      </div>

      ${_deal.companyName ? `
        <div style="background:#1e293b;color:#fff;padding:10px 14px;border-radius:8px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:13px">
          <div>현재 대상: <strong>${snEsc(_deal.companyName)}</strong> (${snEsc(_deal.industry)}) ${_deal.email ? `· ${snEsc(_deal.email)}` : ''}</div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-sm btn-ghost" style="color:#fff;border-color:#475569" onclick="snSwitchTab('mail')">메일</button>
            <button class="btn btn-sm btn-ghost" style="color:#fff;border-color:#475569" onclick="snSwitchTab('quote')">견적</button>
            <button class="btn btn-sm btn-primary" onclick="snSwitchTab('proposal')">PPTX</button>
          </div>
        </div>` : ''}

      ${_msg ? `<div style="padding:10px 14px;border-radius:8px;margin-bottom:14px;font-size:13px;background:${_msgErr ? 'var(--danger-light)' : 'var(--success-light)'};color:${_msgErr ? 'var(--danger)' : 'var(--success)'};font-weight:600">${snEsc(_msg)}</div>` : ''}

      ${_tab === 'signals' ? renderSignalsTab(st, targets) : ''}
      ${_tab === 'mail' ? renderMailTab() : ''}
      ${_tab === 'rfp' ? renderRfpTab() : ''}
      ${_tab === 'quote' ? renderQuoteTab() : ''}
      ${_tab === 'proposal' ? renderProposalTab() : ''}
    `;
  };
})();
