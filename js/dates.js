// 日程調整の関数（担当: 日程調整ペア）
// 仕様書 D-1〜D-12 に対応
// ○△× はデータ上 'ok' / 'maybe' / 'ng' と書きます

import {
  supabase, getCurrentUser, getTripIdFromUrl, fetchTrip, fetchMembers,
  renderHeader, renderTabBar, subscribeChanges, formatDate, showMessage,
} from './common.js';
import { USE_DUMMY } from './config.js';
import { DUMMY } from './dummy.js';

// 画面内の状態保持（画面②・③やリアルタイム再描画で利用）
const viewState = {
  tripId: null,
  trip: null,
  members: [],
  candidateDates: [],
  availabilities: [],
  currentUserId: null,
  weekIndex: 0, // D-2: 何番目の週を表示しているか
  viewHistory: ['view-main'],
};

const STATUS_LABEL = {
  ok: { symbol: '○', text: '行ける', cls: 'status-ok' },
  maybe: { symbol: '△', text: '微妙', cls: 'status-maybe' },
  ng: { symbol: '✕', text: '行けない', cls: 'status-ng' },
};

// ---- データの読み書き ----

/** 候補日を日付の早い順に読み込む */
export async function fetchCandidateDates(tripId) {
  const { data, error } = await supabase
    .from('candidate_dates')
    .select('*')
    .eq('trip_id', tripId)
    .order('date', { ascending: true });

  if (error) {
    console.error('fetchCandidateDates error:', error);
    showMessage('候補日の読み込みに失敗しました', 'error');
    return [];
  }
  return data || [];
}

/** 候補日を追加する */
export async function addCandidateDate(tripId, date) {
  const { data, error } = await supabase
    .from('candidate_dates')
    .insert([{ trip_id: tripId, date }])
    .select()
    .single();

  if (error) {
    console.error('addCandidateDate error:', error);
    showMessage('候補日の追加に失敗しました', 'error');
    return null;
  }
  return data;
}

/** 全員の○△×を読み込む */
export async function fetchAvailabilities(tripId) {
  const { data, error } = await supabase
    .from('availabilities')
    .select('*')
    .eq('trip_id', tripId);

  if (error) {
    console.error('fetchAvailabilities error:', error);
    showMessage('回答データの読み込みに失敗しました', 'error');
    return [];
  }
  return data || [];
}

/**
 * 自分の回答を保存する（前の回答は上書き）。「保存してみんなに共有」で呼ぶ
 * @param {string} tripId
 * @param {Array<{candidate_date_id: string, status: 'ok'|'maybe'|'ng'}>} answers
 */
export async function saveMyAvailabilities(tripId, answers) {
  if (!answers || answers.length === 0) return;

  const user = await getCurrentUser();
  const userId = user?.id ?? viewState.currentUserId;
  if (!userId) {
    showMessage('ユーザー情報を取得できませんでした', 'error');
    return;
  }

  const rows = answers.map((ans) => ({
    trip_id: tripId,
    candidate_date_id: ans.candidate_date_id,
    user_id: userId,
    status: ans.status,
  }));

  const { error } = await supabase
    .from('availabilities')
    .upsert(rows, { onConflict: 'candidate_date_id,user_id' });

  if (error) {
    console.error('saveMyAvailabilities error:', error);
    showMessage('回答の保存に失敗しました', 'error');
    return;
  }

  showMessage('回答を保存してみんなに共有しました', 'success');
}

/** 旅の日程を確定して保存する（trips.confirmed_date） */
export async function confirmDate(tripId, date) {
  const { error } = await supabase
    .from('trips')
    .update({ confirmed_date: date })
    .eq('id', tripId);

  if (error) {
    console.error('confirmDate error:', error);
    showMessage('日程の確定に失敗しました', 'error');
    return false;
  }

  if (viewState.trip) {
    viewState.trip.confirmed_date = date;
  }
  showMessage(`${formatDate(date)} で日程を確定しました`, 'success');
  return true;
}

/** 「この日で確定」が押されたときの共通処理（D-12） */
async function handleConfirm(date) {
  if (!date) return;
  if (viewState.trip?.confirmed_date === date) {
    showMessage(`${formatDate(date)} はすでに確定済みです`);
    return;
  }
  if (!window.confirm(`${formatDate(date)} で日程を確定しますか？`)) return;

  if (USE_DUMMY) {
    // ダミー中は保存せず、画面上の状態だけ更新する
    if (viewState.trip) viewState.trip.confirmed_date = date;
    showMessage(`${formatDate(date)} で日程を確定しました（ダミー）`, 'success');
  } else {
    const ok = await confirmDate(viewState.tripId, date);
    if (!ok) return;
  }

  // 確定後の表示に更新（メイン画面とランキング画面の両方）
  renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
  if (document.getElementById('view-ranking')) {
    const ranked = rankDates(countByDate(viewState.candidateDates, viewState.availabilities));
    renderRanking(ranked);
  }
}

// ---- 計算（データベースは使わない） ----

/** ○ → △ → × → ○ の順に切り替える */
export function nextStatus(status) {
  if (status === 'ok') return 'maybe';
  if (status === 'maybe') return 'ng';
  return 'ok';
}

/**
 * 日ごとに○・△・×の人数を数える
 * @returns {Array<{candidate_date_id, date, ok, maybe, ng}>}
 */
export function countByDate(dates, answers) {
  return (dates || []).map((d) => {
    const forDate = (answers || []).filter((a) => a.candidate_date_id === d.id);
    let ok = 0;
    let maybe = 0;
    let ng = 0;

    for (const ans of forDate) {
      if (ans.status === 'ok') ok += 1;
      else if (ans.status === 'maybe') maybe += 1;
      else if (ans.status === 'ng') ng += 1;
    }

    return {
      candidate_date_id: d.id,
      date: d.date,
      ok,
      maybe,
      ng,
    };
  });
}

/**
 * 比較ヘルパー:
 * 1. ○が多い順（降順）
 * 2. ×が少ない順（昇順）
 * 3. 日付が早い順（昇順）
 */
function compareCounts(a, b) {
  if (b.ok !== a.ok) return b.ok - a.ok;
  if (a.ng !== b.ng) return a.ng - b.ng;
  return String(a.date).localeCompare(String(b.date));
}

/** 最適日を返す。○が最多 → 同数なら×が少ない日 → それも同じなら早い日 */
export function findBestDate(counts) {
  if (!counts || counts.length === 0) return null;
  return [...counts].sort(compareCounts)[0];
}

/** 画面③のランキング用に並べ替える。並べ方は findBestDate と同じ */
export function rankDates(counts) {
  if (!counts || counts.length === 0) return [];
  return [...counts].sort(compareCounts);
}

/** 「回答 4/5」用 @returns {{answered: number, total: number}} */
export function countAnswered(answers, members) {
  const memberList = members || [];
  const memberIds = new Set(memberList.map((m) => m.id ?? m.user_id));
  const answeredIds = new Set();

  for (const ans of answers || []) {
    if (ans.user_id && (memberIds.size === 0 || memberIds.has(ans.user_id))) {
      answeredIds.add(ans.user_id);
    }
  }

  return {
    answered: answeredIds.size,
    total: memberList.length,
  };
}

// ---- 画面遷移・共通UI補助 ----

function ensureRoot() {
  let root = document.getElementById('dates-root');
  if (!root) {
    root = document.createElement('main');
    root.id = 'dates-root';
    document.body.appendChild(root);
  }
  return root;
}

function showSection(sectionId) {
  const root = ensureRoot();
  root.querySelectorAll('.dates-view').forEach((sec) => {
    sec.hidden = sec.id !== sectionId;
  });
}

function navigateTo(sectionId) {
  const current = viewState.viewHistory[viewState.viewHistory.length - 1];
  if (current === sectionId) {
    showSection(sectionId);
    return;
  }
  viewState.viewHistory.push(sectionId);
  showSection(sectionId);
}

function goBack() {
  if (viewState.viewHistory.length > 1) {
    viewState.viewHistory.pop();
  }
  const prev = viewState.viewHistory[viewState.viewHistory.length - 1] || 'view-main';
  showSection(prev);
}

function bindHeaderBack() {
  const backBtn = document.getElementById('btn-header-back') || document.querySelector('[data-action="back"]');
  if (backBtn && !backBtn.dataset.boundBack) {
    backBtn.dataset.boundBack = 'true';
    backBtn.addEventListener('click', goBack);
  }
}

function getMemberLabel(member, index) {
  return member.name || member.display_name || member.user_name || `メンバー${index + 1}`;
}

function getMemberId(member) {
  return member.id ?? member.user_id;
}

// HTMLに文字を入れるとき、< や " などを無害な文字に置き換える
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// D-1: メンバーのアイコン。画像があれば画像、なければ名前の先頭1文字の丸いアイコン
function renderAvatar(member, label) {
  if (member.icon) {
    return `<img class="avatar" src="${escapeHtml(member.icon)}" alt="">`;
  }
  let hue = 0;
  for (const ch of String(label)) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return `<span class="avatar avatar-initial" style="background:hsl(${hue}, 55%, 42%)">${escapeHtml(String(label).charAt(0))}</span>`;
}

// D-2: 'YYYY-MM-DD' を日付として扱うための小さな関数
function toDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function toDateStr(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
// その日を含む週の月曜日（週の始まり）
function getWeekStart(dateStr) {
  const dt = toDate(dateStr);
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
  return toDateStr(dt);
}
function addDays(dateStr, n) {
  const dt = toDate(dateStr);
  dt.setDate(dt.getDate() + n);
  return toDateStr(dt);
}

function getCurrentUserId() {
  if (viewState.currentUserId) return viewState.currentUserId;
  if (USE_DUMMY && DUMMY.currentUser?.id) return DUMMY.currentUser.id;
  const firstMember = viewState.members?.[0];
  return firstMember ? getMemberId(firstMember) : 'me';
}

// ---- 表示 ----

/** 画面①: 全員の○△×の表。最適日の列を色つきにする */
export function renderDateTable(dates, members, answers) {
  const root = ensureRoot();
  bindHeaderBack();

  viewState.candidateDates = dates || [];
  viewState.members = members || [];
  viewState.availabilities = answers || [];

  const counts = countByDate(viewState.candidateDates, viewState.availabilities);
  const bestDate = findBestDate(counts);
  const bestDateId = bestDate?.candidate_date_id ?? null;
  const answeredInfo = countAnswered(viewState.availabilities, viewState.members);
  const myId = getCurrentUserId();

  // 回答ルックアップ: `${userId}_${candidateDateId}` -> status
  const answerMap = new Map();
  for (const ans of viewState.availabilities) {
    answerMap.set(`${ans.user_id}_${ans.candidate_date_id}`, ans.status);
  }

  let mainSec = document.getElementById('view-main');
  if (!mainSec) {
    mainSec = document.createElement('section');
    mainSec.id = 'view-main';
    mainSec.className = 'dates-view';
    root.appendChild(mainSec);
  }

  const confirmedDate = viewState.trip?.confirmed_date || null;
  const confirmedHtml = confirmedDate
    ? `<div class="confirmed-banner">✅ 確定日: ${formatDate(confirmedDate)}</div>`
    : '';

  const bestSummaryHtml = bestDate
    ? `
      <div class="optimal-card">
        <div class="optimal-label">最適日: ${formatDate(bestDate.date)}</div>
        <div class="optimal-detail">○ ${bestDate.ok}人 / △ ${bestDate.maybe}人 / ✕ ${bestDate.ng}人</div>
        ${
          confirmedDate === bestDate.date
            ? '<button type="button" class="btn btn-confirm-quick" id="btn-confirm-best" disabled>確定済み</button>'
            : '<button type="button" class="btn btn-confirm-quick" id="btn-confirm-best">この日で確定</button>'
        }
      </div>
    `
    : `<div class="optimal-card"><div class="optimal-label">候補日がまだありません</div></div>`;

  // D-2: 候補日を週ごとに分けて、いま表示する週の分だけを表に出す
  const weekStarts = [...new Set(viewState.candidateDates.map((d) => getWeekStart(d.date)))].sort();
  viewState.weekIndex = Math.min(Math.max(viewState.weekIndex, 0), Math.max(weekStarts.length - 1, 0));
  const currentWeekStart = weekStarts[viewState.weekIndex];
  const visibleDates = viewState.candidateDates
    .filter((d) => getWeekStart(d.date) === currentWeekStart)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const visibleIds = new Set(visibleDates.map((d) => d.id));
  const weekLabel = currentWeekStart
    ? `${formatDate(currentWeekStart)}〜${formatDate(addDays(currentWeekStart, 6))}`
    : '候補日なし';

  const headerCellsHtml = visibleDates
    .map((d) => {
      const highlightCls = d.id === bestDateId ? ' class="highlight-date"' : '';
      return `<th${highlightCls}>${formatDate(d.date)}</th>`;
    })
    .join('');

  // D-1: 自分の行を先頭にする（それ以外のメンバーは元の順番のまま）
  const orderedMembers = [...viewState.members].sort((a, b) => {
    const aIsMe = String(getMemberId(a)) === String(myId) ? 0 : 1;
    const bIsMe = String(getMemberId(b)) === String(myId) ? 0 : 1;
    return aIsMe - bIsMe;
  });

  const bodyRowsHtml = orderedMembers
    .map((m) => {
      const idx = viewState.members.indexOf(m); // 名前が無い人の「メンバー◯」の番号は元の順のまま
      const mId = getMemberId(m);
      const isMe = String(mId) === String(myId);
      const rowCls = isMe ? ' class="row-user"' : '';
      const label = getMemberLabel(m, idx);
      const nameText = isMe && label !== '自分' ? `${label} (自分)` : label;

      const cellsHtml = visibleDates
        .map((d) => {
          const highlightCls = d.id === bestDateId ? ' highlight-date' : '';
          const st = answerMap.get(`${mId}_${d.id}`);
          const info = st ? STATUS_LABEL[st] : null;
          const badgeHtml = info
            ? `<span class="status ${info.cls}" title="${info.text}">${info.symbol}</span>`
            : `<span class="status status-empty">-</span>`;
          return `<td class="${highlightCls.trim()}">${badgeHtml}</td>`;
        })
        .join('');

      return `<tr${rowCls} data-member-id="${mId}"><td class="user-name"><span class="member-cell">${renderAvatar(m, label)}<span class="member-name">${escapeHtml(nameText)}</span></span></td>${cellsHtml}</tr>`;
    })
    .join('');

  const okSummaryCellsHtml = counts
    .filter((c) => visibleIds.has(c.candidate_date_id))
    .map((c) => {
      const highlightCls = c.candidate_date_id === bestDateId ? ' class="highlight-date"' : '';
      return `<td${highlightCls}><strong>${c.ok}</strong></td>`;
    })
    .join('');

  mainSec.innerHTML = `
    <div class="dates-toolbar">
      <span class="response-status">回答 ${answeredInfo.answered}/${answeredInfo.total}</span>
      <div class="toolbar-actions">
        <button type="button" class="btn btn-primary" id="btn-go-input">自分の予定を入力</button>
        <button type="button" class="btn btn-secondary" id="btn-go-ranking">ランキングを見る</button>
      </div>
    </div>

    ${confirmedHtml}
    ${bestSummaryHtml}

    <form id="add-candidate-form" class="add-candidate-form">
      <input type="date" id="new-candidate-date" required aria-label="新しい候補日">
      <button type="submit" class="btn btn-add">＋ 候補日を追加</button>
    </form>

    <div class="week-nav">
      <button type="button" class="btn-week" id="btn-week-prev" aria-label="前の週" ${viewState.weekIndex <= 0 ? 'disabled' : ''}>‹</button>
      <span class="week-label">${weekLabel}</span>
      <button type="button" class="btn-week" id="btn-week-next" aria-label="次の週" ${viewState.weekIndex >= weekStarts.length - 1 ? 'disabled' : ''}>›</button>
    </div>

    <div class="matrix-container">
      <table class="dates-matrix">
        <thead>
          <tr>
            <th>メンバー</th>
            ${headerCellsHtml}
          </tr>
        </thead>
        <tbody>
          ${bodyRowsHtml}
        </tbody>
        <tfoot>
          <tr class="row-summary">
            <td>○の数</td>
            ${okSummaryCellsHtml}
          </tr>
        </tfoot>
      </table>
    </div>
  `;

  // 自分の行または「自分の予定を入力」ボタンで画面②へ
  const openInput = () => {
    const myAnswers = viewState.availabilities.filter(
      (a) => String(a.user_id) === String(myId)
    );
    renderInputForm(viewState.candidateDates, myAnswers);
    navigateTo('view-input');
  };

  // D-2: 「‹ ›」で週を前後に動かす
  const moveWeek = (step) => {
    viewState.weekIndex += step;
    renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
  };
  mainSec.querySelector('#btn-week-prev')?.addEventListener('click', () => moveWeek(-1));
  mainSec.querySelector('#btn-week-next')?.addEventListener('click', () => moveWeek(1));

  mainSec.querySelector('#btn-go-input')?.addEventListener('click', openInput);
  mainSec.querySelector('.row-user')?.addEventListener('click', openInput);

  // 「ランキングを見る」ボタンで画面③へ
  mainSec.querySelector('#btn-go-ranking')?.addEventListener('click', () => {
    const ranked = rankDates(countByDate(viewState.candidateDates, viewState.availabilities));
    renderRanking(ranked);
    navigateTo('view-ranking');
  });

  // 最適日で確定ボタン
  mainSec.querySelector('#btn-confirm-best')?.addEventListener('click', () => {
    if (bestDate) handleConfirm(bestDate.date);
  });

  // 候補日追加フォーム
  mainSec.querySelector('#add-candidate-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = mainSec.querySelector('#new-candidate-date');
    const dateVal = input?.value;
    if (!dateVal) return;

    if (USE_DUMMY) {
      const newId = `d_${Date.now()}`;
      viewState.candidateDates.push({ id: newId, trip_id: viewState.trip?.id || 'dummy', date: dateVal });
      viewState.candidateDates.sort((a, b) => String(a.date).localeCompare(String(b.date)));
      input.value = '';
      renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
      showMessage('候補日を追加しました（ダミー）', 'success');
      return;
    }

    const created = await addCandidateDate(viewState.tripId, dateVal);
    if (created) {
      input.value = '';
      viewState.candidateDates = await fetchCandidateDates(viewState.tripId);
      renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
      showMessage('候補日を追加しました', 'success');
    }
  });

  showSection(viewState.viewHistory[viewState.viewHistory.length - 1] || 'view-main');
}

/** 画面②: 自分の予定の入力画面 */
export function renderInputForm(dates, myAnswers) {
  const root = ensureRoot();
  bindHeaderBack();

  const candidateList = dates && dates.length > 0 ? dates : viewState.candidateDates;
  const answeredInfo = countAnswered(viewState.availabilities, viewState.members);

  // 現在の自分の回答マップを作成（未回答は 'ok' 初期値）
  const draftMap = new Map();
  for (const d of candidateList) {
    draftMap.set(d.id, 'ok');
  }
  for (const ans of myAnswers || []) {
    draftMap.set(ans.candidate_date_id, ans.status);
  }

  let inputSec = document.getElementById('view-input');
  if (!inputSec) {
    inputSec = document.createElement('section');
    inputSec.id = 'view-input';
    inputSec.className = 'dates-view';
    root.appendChild(inputSec);
  }

  const renderItemsHtml = () =>
    candidateList
      .map((d) => {
        const current = draftMap.get(d.id) || 'ok';
        const info = STATUS_LABEL[current] || STATUS_LABEL.ok;
        return `
          <div class="date-item" data-date-id="${d.id}">
            <div class="date-item-header">
              <span class="date-name">${formatDate(d.date)}</span>
              <button type="button" class="btn-cycle ${info.cls}" data-action="cycle" title="タップで切替">
                ${info.symbol} ${info.text}
              </button>
            </div>
            <div class="toggle-buttons">
              <button type="button" class="btn-choice ${current === 'ok' ? 'active-ok' : ''}" data-val="ok">○ 行ける</button>
              <button type="button" class="btn-choice ${current === 'maybe' ? 'active-maybe' : ''}" data-val="maybe">△ 微妙</button>
              <button type="button" class="btn-choice ${current === 'ng' ? 'active-ng' : ''}" data-val="ng">✕ 行けない</button>
            </div>
          </div>
        `;
      })
      .join('');

  inputSec.innerHTML = `
    <div class="subpage-header">
      <button type="button" class="btn-back" id="btn-back-input-view">‹ 戻る</button>
      <span class="response-status">回答 ${answeredInfo.answered}/${answeredInfo.total}</span>
    </div>
    <p class="guide-text">参加できる日程を選んで「保存してみんなに共有」を押してください。</p>
    <div class="date-selector-list" id="input-date-list">
      ${renderItemsHtml()}
    </div>
    <button type="button" class="btn btn-primary btn-save" id="btn-save-availabilities">保存してみんなに共有</button>
  `;

  const attachChoiceEvents = () => {
    inputSec.querySelectorAll('.date-item').forEach((itemEl) => {
      const dateId = itemEl.dataset.dateId;

      itemEl.querySelectorAll('.btn-choice').forEach((btn) => {
        btn.addEventListener('click', () => {
          draftMap.set(dateId, btn.dataset.val);
          renderInputForm(candidateList, Array.from(draftMap.entries()).map(([candidate_date_id, status]) => ({
            candidate_date_id,
            status,
          })));
        });
      });

      itemEl.querySelector('[data-action="cycle"]')?.addEventListener('click', () => {
        const current = draftMap.get(dateId) || 'ok';
        draftMap.set(dateId, nextStatus(current));
        renderInputForm(candidateList, Array.from(draftMap.entries()).map(([candidate_date_id, status]) => ({
          candidate_date_id,
          status,
        })));
      });
    });
  };

  attachChoiceEvents();

  inputSec.querySelector('#btn-back-input-view')?.addEventListener('click', goBack);

  inputSec.querySelector('#btn-save-availabilities')?.addEventListener('click', async () => {
    const payload = candidateList.map((d) => ({
      candidate_date_id: d.id,
      status: draftMap.get(d.id) || 'ok',
    }));

    const myId = getCurrentUserId();

    if (USE_DUMMY) {
      viewState.availabilities = [
        ...viewState.availabilities.filter((a) => String(a.user_id) !== String(myId)),
        ...payload.map((p) => ({
          candidate_date_id: p.candidate_date_id,
          user_id: myId,
          status: p.status,
        })),
      ];
      showMessage('回答を保存しました（ダミー）', 'success');
      renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
      navigateTo('view-main');
      return;
    }

    await saveMyAvailabilities(viewState.tripId, payload);
    viewState.availabilities = await fetchAvailabilities(viewState.tripId);
    renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
    navigateTo('view-main');
  });
}

/** 画面③: 候補日ランキング（緑○・黄△・灰×の棒つき） */
export function renderRanking(rankedCounts) {
  const root = ensureRoot();
  bindHeaderBack();

  const list = rankedCounts || [];
  const totalMembers = Math.max(viewState.members.length, 1);

  let rankSec = document.getElementById('view-ranking');
  if (!rankSec) {
    rankSec = document.createElement('section');
    rankSec.id = 'view-ranking';
    rankSec.className = 'dates-view';
    root.appendChild(rankSec);
  }

  const confirmedNow = viewState.trip?.confirmed_date || null;
  const cardsHtml =
    list.length === 0
      ? '<p class="empty-text">集計できる候補日がありません。</p>'
      : list
          .map((item, idx) => {
            const rankNum = idx + 1;
            const rate = Math.round(((item.ok + item.maybe * 0.5) / totalMembers) * 100);
            const okPct = Math.round((item.ok / totalMembers) * 100);
            const maybePct = Math.round((item.maybe / totalMembers) * 100);
            const ngPct = Math.max(0, 100 - okPct - maybePct);

            return `
              <div class="ranking-card rank-${rankNum}">
                <div class="rank-header">
                  <span class="rank-badge">${rankNum}位${rankNum === 1 ? '（最適日）' : ''}</span>
                  <span class="rank-rate">参加可能率 ${rate}%</span>
                </div>
                <div class="rank-date">${formatDate(item.date)}</div>
                <div class="breakdown-counts">
                  <span class="count-ok">○ ${item.ok}人</span>
                  <span class="count-maybe">△ ${item.maybe}人</span>
                  <span class="count-ng">✕ ${item.ng}人</span>
                </div>
                <div class="ratio-bar" aria-label="回答内訳バー">
                  <div class="bar-segment-ok" style="width: ${okPct}%;"></div>
                  <div class="bar-segment-maybe" style="width: ${maybePct}%;"></div>
                  <div class="bar-segment-ng" style="width: ${ngPct}%;"></div>
                </div>
                <button
                  type="button"
                  class="btn ${rankNum === 1 ? 'btn-primary' : 'btn-secondary'} btn-confirm-date"
                  data-date="${item.date}"
                  ${confirmedNow === item.date ? 'disabled' : ''}
                >
                  ${confirmedNow === item.date ? '✅ 確定済み' : `${formatDate(item.date)} で確定する`}
                </button>
              </div>
            `;
          })
          .join('');

  rankSec.innerHTML = `
    <div class="subpage-header">
      <button type="button" class="btn-back" id="btn-back-ranking-view">‹ 戻る</button>
      <h3 class="ranking-title">候補日ランキング</h3>
    </div>
    <div class="ranking-list">
      ${cardsHtml}
    </div>
  `;

  rankSec.querySelector('#btn-back-ranking-view')?.addEventListener('click', goBack);

  rankSec.querySelectorAll('.btn-confirm-date').forEach((btn) => {
    btn.addEventListener('click', () => handleConfirm(btn.dataset.date));
  });
}

// ---- ページを開いたときの処理 ----
async function init() {
  renderTabBar('dates');
  bindHeaderBack();

  if (USE_DUMMY) {
    viewState.trip = DUMMY.trip;
    viewState.members = DUMMY.members || [];
    viewState.candidateDates = DUMMY.candidateDates || [];
    viewState.availabilities = DUMMY.availabilities || [];
    viewState.currentUserId = DUMMY.currentUser?.id ?? getMemberId(viewState.members[0] || {});

    renderHeader(viewState.trip, viewState.members.length);
    renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
    return;
  }

  const tripId = getTripIdFromUrl();
  viewState.tripId = tripId;

  const [trip, members, user] = await Promise.all([
    fetchTrip(tripId),
    fetchMembers(tripId),
    getCurrentUser(),
  ]);

  viewState.trip = trip;
  viewState.members = members || [];
  viewState.currentUserId = user?.id ?? null;

  renderHeader(trip, viewState.members.length);

  const [dates, answers] = await Promise.all([
    fetchCandidateDates(tripId),
    fetchAvailabilities(tripId),
  ]);

  viewState.candidateDates = dates;
  viewState.availabilities = answers;
  renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);

  subscribeChanges('availabilities', tripId, async () => {
    viewState.availabilities = await fetchAvailabilities(tripId);
    renderDateTable(viewState.candidateDates, viewState.members, viewState.availabilities);
  });
}

init();