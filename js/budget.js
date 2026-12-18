// 支払い・割り勘の関数（担当: 支払い・割り勘ペア）
// 仕様書 B-1〜B-5 に対応
// おすすめ: calc の3関数を先に作り、ダミーデータで計算が合うか確かめてから画面を作る

import {
  supabase, getCurrentUser, getTripIdFromUrl, fetchTrip, fetchMembers,
  renderHeader, renderTabBar, subscribeChanges, formatYen, formatDate, showMessage,
} from './common.js';
import { USE_DUMMY } from './config.js';
import { DUMMY } from './dummy.js';

// ---- データの読み書き ----

/** 支払いを日付の新しい順に読み込む */
export async function fetchExpenses(tripId) {
  const { data, error } = await supabase
    .from("expenses")
    .select("*")
    .eq("trip_id", tripId)
    .order("paid_on", { ascending: false })
    .order("created_at", { ascending: false });

  if (error) throw error;

  return data;
}

/**
 * 「追加する」で呼ぶ。金額が0以下・未入力なら追加しない
 * @param {string} tripId
 * @param {{payerId: string, title: string, amount: number, paidOn: string}} expense
 */
export async function addExpense(tripId, expense) {
  if (!expense.amount || expense.amount <= 0) return;

  const { error } = await supabase
    .from("expenses")
    .insert({
      trip_id: tripId,
      payer_id: expense.payerId,
      title: expense.title,
      amount: expense.amount,
      paid_on: expense.paidOn
    });

  if (error) throw error;
}

/** 支払い履歴から編集 */
export async function updateExpense(expenseId, expense) {
  const { error } = await supabase
    .from("expenses")
    .update({
      payer_id: expense.payerId,
      title: expense.title,
      amount: expense.amount,
      paid_on: expense.paidOn
    })
    .eq("id", expenseId);

  if (error) throw error;
}

/** 支払い履歴から削除 */
export async function deleteExpense(expenseId) {
  const { error } = await supabase
    .from("expenses")
    .delete()
    .eq("id", expenseId);

  if (error) throw error;
}

/** 精算の行に「支払い済み」を付ける */
export async function markSettlementPaid(tripId, from, to) {
  const { error } = await supabase
    .from("settlements")
    .update({ is_paid: true })
    .eq("trip_id", tripId)
    .eq("from_user_id", from)
    .eq("to_user_id", to);

  if (error) throw error;
}

// ---- 計算（データベースは使わない） ----

/** 「旅の合計」用 */
export function calcTotal(expenses) {
  return expenses.reduce((sum, expense) => {
    return sum + Number(expense.amount);
  }, 0);
}

/**
 * 各自の「払った額 − 合計÷人数」。プラス＝もらう側、マイナス＝払う側
 * @returns {Array<{userId: string, balance: number}>}
 */
export function calcBalances(expenses, members) {
  const total = calcTotal(expenses);
  const share = Math.floor(total / members.length);

  const paidMap = {};

  members.forEach(member => {
    paidMap[member.user_id] = 0;
  });

  expenses.forEach(expense => {
    paidMap[expense.payer_id] += Number(expense.amount);
  });

  return members.map(member => ({
    userId: member.user_id,
    balance: paidMap[member.user_id] - share
  }));
}

/**
 * 払う額が一番大きい人から、もらう額が一番大きい人へ順に割り当てる。端数は切り捨て
 * 確かめ方: 3人でAさんが9,000円払った → [{from:B,to:A,amount:3000},{from:C,to:A,amount:3000}]
 * @returns {Array<{from: string, to: string, amount: number}>}
 */
export function calcSettlements(balances) {
  const debtors = balances
    .filter(b => b.balance < 0)
    .map(b => ({
      userId: b.userId,
      amount: Math.abs(b.balance)
    }))
    .sort((a, b) => b.amount - a.amount);

  const creditors = balances
    .filter(b => b.balance > 0)
    .map(b => ({
      userId: b.userId,
      amount: b.balance
    }))
    .sort((a, b) => b.amount - a.amount);

  const settlements = [];

  let i = 0;
  let j = 0;

  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(
      debtors[i].amount,
      creditors[j].amount
    );

    settlements.push({
      from: debtors[i].userId,
      to: creditors[j].userId,
      amount: Math.floor(amount)
    });

    debtors[i].amount -= amount;
    creditors[j].amount -= amount;

    if (debtors[i].amount === 0) i++;
    if (creditors[j].amount === 0) j++;
  }

  return settlements;
}

// ---- 表示 ----

/** 画面上部の「旅の合計：47,000円」 */
export function renderSummary(total) {
  const amountEl = document.querySelector(".budget-total-amount");

  if (amountEl) {
    amountEl.textContent = formatYen(total);
  }
}

/** 「自分 レンタカー代 12,000」の一覧 */
export function renderExpenseHistory(expenses, members) {
  const list = document.querySelector(".budget-history");

  if (!list) return;

  list.innerHTML = "";

  expenses.forEach(expense => {
    const member = members.find(
      m => m.user_id === expense.payer_id
    );

    const li = document.createElement("li");
    li.className = "budget-history-item";

    li.innerHTML = `
      <div class="budget-history-info">
        <p class="budget-history-title">${expense.title}</p>
        <p class="budget-history-detail">
          ${member?.display_name ?? "不明"}・${formatDate(expense.paid_on)}
        </p>
      </div>
      <span class="budget-history-amount">
        ${formatYen(expense.amount)}
      </span>
    `;

    list.appendChild(li);
  });
}

/** 「ケン → ミカ 3,500円」の一覧 */
export function renderSettlements(settlements, members) {
  const container =
    document.querySelector(".budget-settlement");

  if (!container) return;

  container.innerHTML = "";

  settlements.forEach(settlement => {
    const fromUser = members.find(
      m => m.user_id === settlement.from
    );

    const toUser = members.find(
      m => m.user_id === settlement.to
    );

    const div = document.createElement("div");

    div.className =
      "budget-settlement-item";

    div.innerHTML = `
      <div class="budget-settlement-info">
        <strong>
          ${fromUser?.display_name}
          →
          ${toUser?.display_name}
        </strong>
      </div>

      <span class="budget-settlement-amount">
        ${formatYen(settlement.amount)}
      </span>
    `;

    container.appendChild(div);
  });
}

// ---- ページを開いたときの処理 ----
async function init() {
  renderTabBar('budget');

  if (USE_DUMMY) {
    renderHeader(DUMMY.trip, DUMMY.members.length);
    const total = calcTotal(DUMMY.expenses);

    const balances = calcBalances(
      DUMMY.expenses,
      DUMMY.members
    );

    const settlements =
      calcSettlements(balances);

    renderSummary(total);

    renderExpenseHistory(
      DUMMY.expenses,
      DUMMY.members
    );

    renderSettlements(
      settlements,
      DUMMY.members
    );

    return;
  }

  const tripId = getTripIdFromUrl();
  const [trip, members] = await Promise.all([fetchTrip(tripId), fetchMembers(tripId)]);
  renderHeader(trip, members.length);
  const expenses = await fetchExpenses(tripId);

  const total = calcTotal(expenses);

  const balances = calcBalances(
    expenses,
    members
  );

  const settlements =
    calcSettlements(balances);

  renderSummary(total);

  renderExpenseHistory(
    expenses,
    members
  );

  renderSettlements(
    settlements,
    members
  );

  subscribeChanges("expenses", tripId, async () => {
    const expenses = await fetchExpenses(tripId);

    const total = calcTotal(expenses);

    const balances = calcBalances(
      expenses,
      members
    );

    const settlements =
      calcSettlements(balances);

    renderSummary(total);

    renderExpenseHistory(
      expenses,
      members
    );

    renderSettlements(
      settlements,
      members
    );
  });
}

init();
