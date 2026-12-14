(() => {
  'use strict';

  const STORAGE_KEY = 'neoref_ipad_pwa_auth_v1';
  const DEFAULT_URL = 'https://dkmxixpvrebqifljkxhf.supabase.co';
  const DEFAULT_KEY = 'sb_publishable_fygSdieBEoesrrV0t8QCQw_FBEyGQ4_';
  const TAP_ACTIVITIES = ['めし', '散歩/外出', 'トイレ', '休憩/仮眠', 'その他'];
  const IDLE_GAP_THRESHOLD_MIN = 30;
  const MIN_MS = 60000;

  const KIND_LABELS = {
    work: '作業',
    extension: '延長',
    break: '休憩',
    interrupt: '中断',
    note: 'メモ',
    manual: '手動',
    idle_gap: '無の時間'
  };

  let auth = loadAuth();
  let activeSession = null;
  let sessionEvents = [];
  let runningEvent = null;
  let ticker = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function loadAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.supabaseUrl && parsed.anonKey ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveAuth(next) {
    auth = next;
    if (!next) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  }

  function showToast(msg) {
    const el = $('status-toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 2800);
  }

  function randomUuid() {
    if (crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function formatLocalYmd(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function getDayStartMs(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '');
    if (!m) {
      const n = new Date();
      return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    }
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  }

  function formatOver24Clock(ms, ymd) {
    const diffMin = Math.floor((ms - getDayStartMs(ymd)) / MIN_MS);
    if (diffMin >= 0 && diffMin < 48 * 60) {
      return `${String(Math.floor(diffMin / 60)).padStart(2, '0')}:${String(diffMin % 60).padStart(2, '0')}`;
    }
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function parseOver24Clock(hhmm, ymd) {
    const m = /^(\d{1,2})\s*:\s*(\d{2})$/.exec((hhmm || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 47 || min < 0 || min > 59) return null;
    return getDayStartMs(ymd) + (h * 60 + min) * MIN_MS;
  }

  function formatDuration(ms) {
    const m = Math.max(0, Math.round(ms / MIN_MS));
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h > 0 && rem > 0) return `${h}h${rem}m`;
    if (h > 0) return `${h}h`;
    return `${rem}m`;
  }

  async function refreshTokenIfNeeded(force) {
    if (!auth || !auth.refreshToken) return false;
    if (!force && auth.accessToken && Date.now() < (auth.expiresAtMs || 0) - 60000) {
      return true;
    }
    const res = await fetch(`${auth.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        apikey: auth.anonKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ refresh_token: auth.refreshToken })
    });
    if (!res.ok) {
      saveAuth(null);
      renderAuthState();
      showToast('認証期限切れのため再ログインしてください');
      return false;
    }
    const data = await res.json();
    saveAuth({
      ...auth,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || auth.refreshToken,
      userId: (data.user && data.user.id) || auth.userId,
      expiresAtMs: data.expires_at
        ? data.expires_at * 1000
        : Date.now() + (data.expires_in || 3600) * 1000
    });
    return true;
  }

  async function restFetch(relPath, opts) {
    await refreshTokenIfNeeded(false);
    if (!auth || !auth.accessToken) throw new Error('未ログイン');

    const doReq = () =>
      fetch(`${auth.supabaseUrl}/rest/v1/${relPath}`, {
        method: opts.method || 'GET',
        headers: {
          apikey: auth.anonKey,
          Authorization: `Bearer ${auth.accessToken}`,
          ...(opts.headers || {})
        },
        body: opts.body
      });

    let res = await doReq();
    if (res.status === 401 && (await refreshTokenIfNeeded(true))) {
      res = await doReq();
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 100)}`);
    }
    return res;
  }

  async function loginWithPassword(supabaseUrl, anonKey, email, password) {
    const cleanUrl = supabaseUrl.trim().replace(/\/+$/, '');
    const cleanKey = anonKey.trim();
    const res = await fetch(`${cleanUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: cleanKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email: email.trim(), password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token || !data.user || !data.user.id) {
      throw new Error(data.error_description || data.msg || `ログイン失敗 (HTTP ${res.status})`);
    }
    saveAuth({
      supabaseUrl: cleanUrl,
      anonKey: cleanKey,
      email: data.user.email || email.trim(),
      userId: data.user.id,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresAtMs: data.expires_at
        ? data.expires_at * 1000
        : Date.now() + (data.expires_in || 3600) * 1000
    });
  }

  async function fetchActiveSessionAndEvents() {
    if (!auth) return;
    try {
      const sessRes = await restFetch(
        'activity_sessions?status=eq.active&deleted_at_ms=is.null&order=created_at_ms.desc&limit=1',
        { method: 'GET' }
      );
      const list = await sessRes.json();
      activeSession = list[0] || null;
      if (activeSession) {
        const evRes = await restFetch(
          `activity_events?session_id=eq.${encodeURIComponent(activeSession.id)}&deleted_at_ms=is.null&order=started_at_ms.asc`,
          { method: 'GET' }
        );
        sessionEvents = await evRes.json();
        runningEvent =
          sessionEvents.find(
            (e) => e.source === 'ipad' && e.kind !== 'note' && e.ended_at_ms === null
          ) || null;
      } else {
        sessionEvents = [];
        runningEvent = null;
      }
      renderMain();
      const nowD = new Date();
      $('sync-time-meta').textContent =
        `${String(nowD.getHours()).padStart(2, '0')}:${String(nowD.getMinutes()).padStart(2, '0')} 同期`;
    } catch (err) {
      showToast(`同期エラー: ${err.message}`);
    }
  }

  async function startTodaySession() {
    const now = Date.now();
    const row = {
      id: randomUuid(),
      user_id: auth.userId,
      session_date: formatLocalYmd(now),
      status: 'active',
      wake_at_ms: now,
      first_work_at_ms: null,
      closed_at_ms: null,
      pre_work_note: '',
      outcome_text: '',
      reflection_text: '',
      created_at_ms: now,
      updated_at_ms: now,
      deleted_at_ms: null
    };
    await restFetch('activity_sessions?on_conflict=id', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify([row])
    });
    showToast('今日のセッションを開始しました');
    await fetchActiveSessionAndEvents();
  }

  async function updateActiveSessionPatch(patch) {
    if (!activeSession) return;
    const now = Date.now();
    await restFetch(`activity_sessions?id=eq.${encodeURIComponent(activeSession.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ ...patch, updated_at_ms: now })
    });
    await fetchActiveSessionAndEvents();
  }

  async function stopRunningActivity() {
    if (!runningEvent) return;
    const now = Date.now();
    await restFetch(`activity_events?id=eq.${encodeURIComponent(runningEvent.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ ended_at_ms: now, updated_at_ms: now })
    });
    showToast(`${runningEvent.tag || '行動'} を終了しました`);
    await fetchActiveSessionAndEvents();
  }

  async function toggleActivityTag(tag) {
    if (!activeSession) return;
    const now = Date.now();
    if (runningEvent && runningEvent.tag === tag) {
      await stopRunningActivity();
      return;
    }
    if (runningEvent) {
      await restFetch(`activity_events?id=eq.${encodeURIComponent(runningEvent.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ ended_at_ms: now, updated_at_ms: now })
      });
    }
    const newEv = {
      id: randomUuid(),
      user_id: auth.userId,
      session_id: activeSession.id,
      kind: 'manual',
      source: 'ipad',
      started_at_ms: now,
      ended_at_ms: null,
      tag,
      board_name: '',
      note: '',
      updated_at_ms: now,
      deleted_at_ms: null
    };
    await restFetch('activity_events?on_conflict=id', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify([newEv])
    });
    showToast(`${tag} を開始しました`);
    await fetchActiveSessionAndEvents();
  }

  async function sendQuickNote(text) {
    if (!activeSession || !text.trim()) return;
    const now = Date.now();
    const row = {
      id: randomUuid(),
      user_id: auth.userId,
      session_id: activeSession.id,
      kind: 'note',
      source: 'ipad',
      started_at_ms: now,
      ended_at_ms: null,
      tag: '',
      board_name: '',
      note: text.trim(),
      updated_at_ms: now,
      deleted_at_ms: null
    };
    await restFetch('activity_events?on_conflict=id', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify([row])
    });
    showToast('メモを送信しました');
    await fetchActiveSessionAndEvents();
  }

  function computeIdleGaps(session, events, nowMs) {
    let earliest = null;
    for (const ev of events) {
      if (earliest === null || ev.started_at_ms < earliest) earliest = ev.started_at_ms;
    }
    let rangeStart = session.wake_at_ms !== null ? Number(session.wake_at_ms) : earliest;
    if (rangeStart !== null && earliest !== null && earliest < rangeStart) rangeStart = earliest;
    const rangeEnd = session.closed_at_ms !== null ? Number(session.closed_at_ms) : nowMs;
    if (rangeStart === null || rangeEnd <= rangeStart) return [];

    const covered = [];
    for (const ev of events) {
      if (ev.kind === 'note') continue;
      const s = Math.max(rangeStart, Number(ev.started_at_ms));
      const e = Math.min(rangeEnd, ev.ended_at_ms !== null ? Number(ev.ended_at_ms) : nowMs);
      if (e > s) covered.push({ start: s, end: e });
    }
    covered.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const iv of covered) {
      const prev = merged[merged.length - 1];
      if (!prev || iv.start > prev.end) merged.push({ ...iv });
      else if (iv.end > prev.end) prev.end = iv.end;
    }

    const thresh = IDLE_GAP_THRESHOLD_MIN * MIN_MS;
    const gaps = [];
    let cur = rangeStart;
    for (const m of merged) {
      if (m.start - cur >= thresh) {
        gaps.push({ startedAtMs: cur, endedAtMs: m.start, durationMs: m.start - cur });
      }
      if (m.end > cur) cur = m.end;
    }
    if (rangeEnd - cur >= thresh) {
      gaps.push({ startedAtMs: cur, endedAtMs: rangeEnd, durationMs: rangeEnd - cur });
    }
    return gaps;
  }

  function updateRunningBanner() {
    const banner = $('running-banner');
    if (!runningEvent) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    const elapsedMin = Math.max(0, Math.floor((Date.now() - Number(runningEvent.started_at_ms)) / MIN_MS));
    $('running-label').textContent = `現在：${runningEvent.tag || '行動'}中（経過 ${elapsedMin}分）`;
  }

  function renderMain() {
    const noCard = $('no-session-card');
    const controls = $('session-controls');

    updateRunningBanner();

    if (!activeSession) {
      noCard.classList.remove('hidden');
      controls.classList.add('hidden');
      return;
    }

    noCard.classList.add('hidden');
    controls.classList.remove('hidden');

    const ymd = activeSession.session_date;
    $('session-date-title').textContent = `アクティブ日: ${ymd}`;
    const wakeStr =
      activeSession.wake_at_ms !== null
        ? formatOver24Clock(Number(activeSession.wake_at_ms), ymd)
        : '未設定';
    $('session-wake-meta').textContent = `起床: ${wakeStr}`;
    if (document.activeElement !== $('inp-wake-hhmm')) {
      $('inp-wake-hhmm').value = wakeStr === '未設定' ? '' : wakeStr;
    }
    if (document.activeElement !== $('inp-pre-note')) {
      $('inp-pre-note').value = activeSession.pre_work_note || '';
    }

    // 1-Tap Grid
    const grid = $('activity-btn-grid');
    grid.innerHTML = '';
    for (const tag of TAP_ACTIVITIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isRunning = runningEvent && runningEvent.tag === tag;
      btn.className = 'tap-btn' + (isRunning ? ' active' : '');
      btn.textContent = isRunning ? `${tag}（計測中）` : tag;
      btn.addEventListener('click', () => {
        void toggleActivityTag(tag).catch((err) => showToast(`失敗: ${err.message}`));
      });
      grid.appendChild(btn);
    }

    // Timeline + Work / Idle KPIs
    const nowMs = Date.now();
    let workMs = 0;
    for (const ev of sessionEvents) {
      if (ev.kind === 'work' || ev.kind === 'extension') {
        const end = ev.ended_at_ms !== null ? Number(ev.ended_at_ms) : nowMs;
        workMs += Math.max(0, end - Number(ev.started_at_ms));
      }
    }
    const gaps = computeIdleGaps(activeSession, sessionEvents, nowMs);
    const idleMs = gaps.reduce((sum, g) => sum + g.durationMs, 0);
    $('kpi-work').textContent = formatDuration(workMs);
    $('kpi-idle').textContent = `${gaps.length}回 (${formatDuration(idleMs)})`;

    const rows = [
      ...sessionEvents.map((ev) => ({ type: 'event', ev, sort: Number(ev.started_at_ms) })),
      ...gaps.map((g) => ({ type: 'gap', gap: g, sort: g.startedAtMs }))
    ].sort((a, b) => a.sort - b.sort);

    const listEl = $('timeline-list');
    listEl.innerHTML = '';
    if (rows.length === 0) {
      listEl.innerHTML = '<div class="hint">まだイベントはありません</div>';
      return;
    }

    for (const item of rows) {
      const div = document.createElement('div');
      if (item.type === 'gap') {
        div.className = 'tl-row kind-idle_gap';
        const s = formatOver24Clock(item.gap.startedAtMs, ymd);
        const e = formatOver24Clock(item.gap.endedAtMs, ymd);
        div.innerHTML = `<span>${s}〜${e} (${formatDuration(item.gap.durationMs)}) [無の時間]</span><span class="tl-badge">空白</span>`;
      } else {
        const ev = item.ev;
        div.className = `tl-row kind-${ev.kind}`;
        const s = formatOver24Clock(Number(ev.started_at_ms), ymd);
        const srcBadge = ev.source === 'ipad' ? 'iPad' : 'PC';
        let text;
        if (ev.kind === 'note') {
          text = `${s} [メモ] ${ev.note || ''}`;
        } else {
          const eStr =
            ev.ended_at_ms !== null ? formatOver24Clock(Number(ev.ended_at_ms), ymd) : '進行中';
          const dur =
            ev.ended_at_ms !== null
              ? ` (${formatDuration(Math.max(0, Number(ev.ended_at_ms) - Number(ev.started_at_ms)))})`
              : '';
          const parts = [KIND_LABELS[ev.kind] || ev.kind];
          if (ev.tag) parts.push(ev.tag);
          if (ev.board_name) parts.push(ev.board_name);
          text = `${s}〜${eStr}${dur} [${parts.join(' / ')}]${ev.note ? ' ' + ev.note : ''}`;
        }
        const spanText = document.createElement('span');
        spanText.textContent = text;
        const badge = document.createElement('span');
        badge.className = 'tl-badge';
        badge.textContent = srcBadge;
        div.append(spanText, badge);
      }
      listEl.appendChild(div);
    }
  }

  function renderAuthState() {
    const signedIn = Boolean(auth && auth.accessToken && auth.userId);
    $('view-login').classList.toggle('hidden', signedIn);
    $('view-main').classList.toggle('hidden', !signedIn);
    $('btn-refresh').classList.toggle('hidden', !signedIn);
    $('btn-logout').classList.toggle('hidden', !signedIn);

    if (!signedIn) {
      const params = new URLSearchParams(window.location.search);
      $('inp-url').value = params.get('url') || (auth && auth.supabaseUrl) || DEFAULT_URL;
      $('inp-key').value = params.get('key') || (auth && auth.anonKey) || DEFAULT_KEY;
    } else {
      void fetchActiveSessionAndEvents();
    }
  }

  function wireEvents() {
    $('login-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const btn = $('btn-login-submit');
      btn.disabled = true;
      btn.textContent = 'ログイン中...';
      void loginWithPassword(
        $('inp-url').value,
        $('inp-key').value,
        $('inp-email').value,
        $('inp-password').value
      )
        .then(() => {
          $('inp-password').value = '';
          showToast('ログインしました');
          renderAuthState();
        })
        .catch((err) => {
          showToast(err.message);
        })
        .finally(() => {
          btn.disabled = false;
          btn.textContent = 'ログイン';
        });
    });

    $('btn-logout').addEventListener('click', () => {
      saveAuth(null);
      activeSession = null;
      sessionEvents = [];
      runningEvent = null;
      renderAuthState();
    });

    $('btn-refresh').addEventListener('click', () => {
      void fetchActiveSessionAndEvents();
    });

    $('btn-start-today').addEventListener('click', () => {
      void startTodaySession().catch((err) => showToast(`開始失敗: ${err.message}`));
    });

    $('btn-stop-running').addEventListener('click', () => {
      void stopRunningActivity().catch((err) => showToast(`終了失敗: ${err.message}`));
    });

    $('btn-set-wake-now').addEventListener('click', () => {
      void updateActiveSessionPatch({ wake_at_ms: Date.now() })
        .then(() => showToast('起床時刻を現在時刻に更新しました'))
        .catch((err) => showToast(`更新失敗: ${err.message}`));
    });

    $('btn-save-wake').addEventListener('click', () => {
      if (!activeSession) return;
      const ms = parseOver24Clock($('inp-wake-hhmm').value, activeSession.session_date);
      if (ms === null) {
        showToast('HH:MM 形式で入力してください');
        return;
      }
      void updateActiveSessionPatch({ wake_at_ms: ms })
        .then(() => showToast('起床時刻を保存しました'))
        .catch((err) => showToast(`更新失敗: ${err.message}`));
    });

    $('btn-save-pre-note').addEventListener('click', () => {
      void updateActiveSessionPatch({ pre_work_note: $('inp-pre-note').value.trim() })
        .then(() => showToast('着手前メモを保存しました'))
        .catch((err) => showToast(`更新失敗: ${err.message}`));
    });

    $('quick-note-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = $('inp-quick-note');
      const val = inp.value.trim();
      if (!val) return;
      inp.value = '';
      void sendQuickNote(val).catch((err) => showToast(`送信失敗: ${err.message}`));
    });

    ticker = setInterval(() => {
      updateRunningBanner();
    }, 10000);
  }

  wireEvents();
  renderAuthState();
})();
