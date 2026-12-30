// 利益商品リスト - ログインしたオーナーだけが結果を読める (RLS)
import { createSettings } from './arbitrage-settings.js';
import { createResearch } from './arbitrage-research.js';
import { createStores } from './arbitrage-stores.js';

const SOURCE_LABELS = { kaitorishouten: '買取商店', rudeya: '買取ルデヤ', kaitoriwiki: '買取wiki' };
const MAX_ROWS = 200;      // 仕入候補の一覧に出す件数の上限 (絞り込んだ後の、利益率の高い順)
const PAGE_SIZE = 1000;   // PostgREST の 1 リクエストあたりの上限
const RESULT_COLUMNS = 'id,jan_code,item_name,category,store_id,store_name,item_url,sale_price,premium_price,coupon,' +
  'coupon_discount,points,points_total,capped_campaigns,effective_price,buyback_price,buyback_source,' +
  'buyback_date,profit,profit_rate,checked_at';
// 仕入れない商品を一覧から外す印 (非表示にした時刻。null = 表示)。列は db/arbitrage.sql の 2026-12-12 追加分。
// 未追加の DB でも一覧は読めるようにし、その間は非表示の操作を出さない
const HIDDEN_COLUMN = 'hidden_at';
// 納期の表示 (確認した時点の文言)。これも後から足した列で、古い run の行は null
const DELIVERY_COLUMN = 'delivery_text';
const UNDEFINED_COLUMN = '42703';   // PostgreSQL: 列が無い
// 「一覧に戻す」を押した時刻。除外キーワードによる自動の非表示より優先する (戻した商品がまた隠れないように)
const UNHIDDEN_COLUMN = 'unhidden_at';
let optionalColumns = [HIDDEN_COLUMN, DELIVERY_COLUMN, UNHIDDEN_COLUMN];   // DB に無いと分かった列は外していく
const MAX_KEYWORDS = 50;
const MAX_KEYWORD_LENGTH = 30;

// 検索ページ (index.html) は未ログインのまま使うので、ログイン情報の保存先を分ける。
// 既定の保存先だと、ここでログインした後に検索ページもログイン状態で DB を読みに行き、
// 公開テーブルのポリシー (未ログイン向け) に当たらず 0 件になる
const supabase = window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY, {
  auth: { storageKey: 'kaitori-arbitrage-auth', persistSession: true, detectSessionInUrl: true },
});

const $ = (id) => document.getElementById(id);
const $loginCard = $('login-card');
const $loginForm = $('login-form');
const $loginEmail = $('login-email');
const $loginSubmit = $('login-submit');
const $loginMessage = $('login-message');
const $logout = $('logout-btn');
const $app = $('app');
const $runSelect = $('run-select');
const $minRate = $('min-rate');
const $category = $('category-select');
const $store = $('store-select');
const $view = $('view-select');
const $keywordBox = $('keyword-box');
const $keywordSummary = $('keyword-summary');
const $keywordInput = $('keyword-input');
const $keywordSave = $('keyword-save');
const $keywordMessage = $('keyword-message');
const $status = $('status');
const $tbody = $('result-tbody');
const $tabs = $('tabs');
const $tabButtons = { results: $('tab-results'), research: $('tab-research'), stores: $('tab-stores'), settings: $('tab-settings') };
const $research = $('research');
const $stores = $('stores');
const $settings = $('settings');

const settings = createSettings({ supabase, $root: $settings });
const research = createResearch({
  supabase,
  $root: $research,
  onEditSettings: () => switchTab('settings'),
  onOpenStores: () => switchTab('stores'),
  // 完了した実行の結果へ: 実行一覧を読み直して、その実行を選ぶ
  onShowResults: (runId) => { runsStale = false; switchTab('results'); loadRuns(runId); },
  // リサーチ画面が設定の購入予定日を書き換えた → 設定画面は次に開いたとき読み直す
  onSettingsChanged: () => settings.discard(),
  // リサーチ画面の表示中に依頼が終わった → 次に結果タブを開いたとき実行一覧を読み直す
  onRunFinished: () => { runsStale = true; },
});
// 店舗リスト画面の更新依頼はリサーチ画面の履歴にも出るが、リサーチ画面は開くたびに読み直すので通知は不要
const stores = createStores({ supabase, $root: $stores });
// 実行一覧を読み直す必要があるか。リサーチ画面を開いたら立てる
// (離れている間はポーリングが止まるので、その間に終わった依頼は onRunFinished では分からない)
let runsStale = false;
// 実行中の run (途中結果) を選んでいる間は、一定間隔で一覧と結果を読み直す
const LIVE_REFRESH_MS = 30000;
let runStatusById = new Map();
let liveTimer = null;
let currentTab = 'results';

let results = [];          // 選択中の実行の全結果 (利益率の高い順。非表示にした行も含む)
let canHide = true;        // hidden_at 列があるか (無ければ非表示の操作を出さない)
// 除外キーワード (arbitrage_settings.exclude_keywords)。商品名に含む行を自動で非表示の側に入れる。
// 照合用に正規化した形で持つ。列が無い DB (db/arbitrage_settings.sql の追加分が未実行) では null のままで、欄も出さない
let excludeKeywords = null;
let loadToken = 0;         // 実行日を素早く切り替えたとき、古い応答を捨てるための番号

// ---------- ログイン ----------
function showMessage(text, isError = false) {
  $loginMessage.textContent = text;
  $loginMessage.className = `text-sm mt-3 ${isError ? 'text-red-600' : 'text-emerald-700'}`;
}

$loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  $loginSubmit.disabled = true;
  showMessage('送信中…');
  const { error } = await supabase.auth.signInWithOtp({
    email: $loginEmail.value.trim(),
    options: {
      shouldCreateUser: false,   // 新規登録はしない
      emailRedirectTo: location.origin + location.pathname,
    },
  });
  $loginSubmit.disabled = false;
  if (error) {
    console.error('signInWithOtp failed', error);
    showMessage('リンクを送信できませんでした。メールアドレスを確認し、少し待ってからもう一度お試しください。', true);
    return;
  }
  showMessage('ログイン用のリンクを送りました。メールを開いてリンクを押してください。');
});

$logout.addEventListener('click', async () => {
  if (!confirmDiscard()) return;
  await supabase.auth.signOut();
});

supabase.auth.onAuthStateChange((_event, session) => {
  // コールバック内で Supabase を直接 await するとロックで固まるため、次のタスクに回す
  setTimeout(() => render(session), 0);
});

function render(session) {
  const loggedIn = Boolean(session);
  $loginCard.classList.toggle('hidden', loggedIn);
  $logout.classList.toggle('hidden', !loggedIn);
  $tabs.classList.toggle('hidden', !loggedIn);
  if (!loggedIn) {
    settings.discard();
    research.discard();
    stores.discard();
    currentTab = 'results';
  }
  showTab(loggedIn);
  if (loggedIn) {
    loadRuns();
  } else {
    results = [];
    $tbody.replaceChildren();
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.get('error_description')) {
      showMessage('リンクが無効か、期限が切れています。もう一度リンクを送信してください。', true);
    }
  }
}

// ---------- タブ (利益商品リスト / リサーチ / 店舗リスト / 設定) ----------
function showTab(loggedIn = true) {
  $app.classList.toggle('hidden', !loggedIn || currentTab !== 'results');
  $research.classList.toggle('hidden', !loggedIn || currentTab !== 'research');
  $stores.classList.toggle('hidden', !loggedIn || currentTab !== 'stores');
  $settings.classList.toggle('hidden', !loggedIn || currentTab !== 'settings');
  for (const [name, $btn] of Object.entries($tabButtons)) {
    const selected = name === currentTab;
    $btn.setAttribute('aria-selected', String(selected));
    $btn.className = `tab-btn px-4 py-2 rounded-lg text-sm font-medium ${selected
      ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 shadow-sm hover:bg-slate-100'}`;
  }
  if (loggedIn && currentTab === 'settings') settings.open();
  // リサーチ画面は表示中だけ状態を読み直す (タブを離れたら止める)
  if (loggedIn && currentTab === 'research') research.open();
  else research.close();
  // 店舗リスト画面も同じく、表示中だけ状態を読み直す
  if (loggedIn && currentTab === 'stores') stores.open();
  else stores.close();
}

// 未保存の変更があれば確認する。捨ててよければ true
function confirmDiscard() {
  if (!settings.isDirty()) return true;
  if (!confirm('設定に未保存の変更があります。保存せずに移動すると、変更は失われます。移動しますか？')) return false;
  settings.discard();
  return true;
}

// タブを切り替える。設定に未保存の変更があって移動をやめたら false
function switchTab(name) {
  if (name === currentTab) return true;
  if (currentTab === 'settings' && !confirmDiscard()) return false;
  if (name === 'research') runsStale = true;
  currentTab = name;
  showTab();
  // 新しい実行が増えているかもしれないとき (リサーチ画面を開いた後) だけ読み直す。選択中の実行は保つ
  if (name === 'results' && runsStale) loadRuns(Number($runSelect.value) || null);
  return true;
}

for (const [name, $btn] of Object.entries($tabButtons)) {
  $btn.addEventListener('click', () => switchTab(name));
}

// ---------- 実行一覧 ----------
// selectRunId: 選択した状態にする実行 (一覧に無ければ最新を選ぶ)
// quiet: 自動更新。「読み込み中…」を出さず、読み込み中にユーザーが選び直した run を優先する
async function loadRuns(selectRunId = null, quiet = false) {
  runsStale = false;
  if (!quiet) loadKeywords();   // 結果の読み込みは待たせない (届いたら一覧を描き直す)
  if (!quiet) $status.textContent = '読み込み中…';
  const { data, error } = await supabase
    .from('arbitrage_runs')
    .select('id,started_at,finished_at,status,coupon_margin,jan_count,candidate_count,result_count')
    // running = 確定判定の途中結果が順次入る / failed = 中断して途中結果だけが入っている (再開すれば completed になる)
    .in('status', ['running', 'completed', 'failed'])
    .order('started_at', { ascending: false })
    .limit(200);
  if (error) {
    console.error('load runs failed', error);
    $status.textContent = '実行一覧を読み込めませんでした。時間をおいて再読み込みしてください。';
    return;
  }
  if (data.length === 0) {
    $runSelect.replaceChildren();
    $status.textContent = '表示できる結果がありません（まだ実行していないか、このアカウントに閲覧権限がありません）。';
    return;
  }
  runStatusById = new Map(data.map((run) => [run.id, run.status]));
  const current = Number($runSelect.value) || null;   // 読み込み中に選び直されていればそちらを優先
  $runSelect.replaceChildren(...data.map((run) => {
    const opt = document.createElement('option');
    opt.value = run.id;
    const live = run.status === 'running' ? '実行中・途中 ' : run.status === 'failed' ? '中断・途中 ' : '';
    opt.textContent = `${formatDateTime(run.started_at)}（${live}${run.result_count ?? 0}件）`;
    return opt;
  }));
  const wanted = quiet && current !== selectRunId ? current : selectRunId;
  const selected = data.find((run) => run.id === wanted) ?? data[0];
  $runSelect.value = String(selected.id);
  loadResults(selected.id, quiet);
}

$runSelect.addEventListener('change', () => {
  if (liveTimer) clearTimeout(liveTimer);   // 前の run の自動更新は止める (必要なら loadResults が張り直す)
  liveTimer = null;
  loadResults(Number($runSelect.value));
});

// ---------- 結果 ----------
async function loadResults(runId, quiet = false) {
  const token = ++loadToken;
  if (!quiet) $status.textContent = '読み込み中…';
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let { data, error } = await fetchResultPage(runId, from);
    // 後から足した列が DB に無ければ (db/arbitrage.sql の追加分が未実行)、その列を外して読み直す
    while (error?.code === UNDEFINED_COLUMN && optionalColumns.length) {
      const missing = optionalColumns.find((c) => String(error.message).includes(c)) ?? optionalColumns[0];
      console.warn(`arbitrage_results.${missing} が無いので外して読む (db/arbitrage.sql の追加分が未実行)`);
      optionalColumns = optionalColumns.filter((c) => c !== missing);
      canHide = optionalColumns.includes(HIDDEN_COLUMN);
      updateKeywordBox();
      ({ data, error } = await fetchResultPage(runId, from));
    }
    if (token !== loadToken) return;
    if (error) {
      console.error('load results failed', error);
      $status.textContent = '結果を読み込めませんでした。時間をおいて再読み込みしてください。';
      return;
    }
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  results = rows;
  $view.disabled = !canHide;
  if (!canHide) $view.value = 'active';
  fillFilter($category, 'すべてのカテゴリ', rows.map((r) => [r.category || '', r.category || '（不明）']));
  fillFilter($store, 'すべての店舗', rows.map((r) => [r.store_id, r.store_name || r.store_id]));
  renderTable();
  scheduleLiveRefresh(runId);
}

function fetchResultPage(runId, from) {
  return supabase
    .from('arbitrage_results')
    .select([RESULT_COLUMNS, ...optionalColumns].join(','))
    .eq('run_id', runId)
    .order('profit_rate', { ascending: false })
    .order('id', { ascending: true })
    .range(from, from + PAGE_SIZE - 1);
}

// 実行中の run を見ている間だけ、LIVE_REFRESH_MS ごとに一覧 (件数・完了) と結果を読み直す。
// タブが隠れている間は読まず、再表示されたときにすぐ読み直す
function scheduleLiveRefresh(runId) {
  if (liveTimer) clearTimeout(liveTimer);
  liveTimer = null;
  if (runStatusById.get(runId) !== 'running') return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    if (Number($runSelect.value) !== runId) return;      // 別の run に切り替わっていれば、その run の分が張られている
    if (document.hidden) { liveTimer = 'paused'; return; }
    loadRuns(runId, true);
  }, LIVE_REFRESH_MS);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden || liveTimer !== 'paused') return;
  liveTimer = null;
  const runId = Number($runSelect.value);
  if (runStatusById.get(runId) === 'running' && currentTab === 'results') loadRuns(runId, true);
});

function fillFilter($select, allLabel, pairs) {
  const counts = new Map();
  for (const [value, label] of pairs) {
    const entry = counts.get(value) || { label, count: 0 };
    entry.count += 1;
    counts.set(value, entry);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
  const previous = $select.value;   // 自動更新で option を作り直しても、選んでいた値が残っていれば保つ
  const all = document.createElement('option');
  all.value = '__all__';
  all.textContent = allLabel;
  $select.replaceChildren(all, ...sorted.map(([value, { label, count }]) => {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = `${label}（${count}）`;
    return opt;
  }));
  if (previous && counts.has(previous)) $select.value = previous;
}

for (const $el of [$minRate, $category, $store, $view]) {
  $el.addEventListener('input', renderTable);
}

function renderTable() {
  // 空欄は絞り込みなし (--min-profit で保存した赤字の商品も表示する)
  const minRate = $minRate.value.trim() === '' ? -Infinity : (Number($minRate.value) || 0) / 100;
  const showHidden = $view.value === 'hidden';
  const hiddenCount = results.filter(isHidden).length;
  const matched = results.filter((r) =>
    isHidden(r) === showHidden &&
    Number(r.profit_rate) >= minRate &&
    ($category.value === '__all__' || (r.category || '') === $category.value) &&
    ($store.value === '__all__' || r.store_id === $store.value));
  // results は利益率の高い順。非表示の一覧は、戻す商品を探せるように全件出す
  const rows = showHidden ? matched : matched.slice(0, MAX_ROWS);
  const cut = matched.length > rows.length ? `${matched.length} 件のうち上位 ` : '';
  const st = runStatusById.get(Number($runSelect.value));
  const live = st === 'running' ? '。実行中の途中結果 (30 秒ごとに更新)' : st === 'failed' ? '。中断した run の途中結果' : '';
  const scope = showHidden
    ? `非表示にした ${hiddenCount} 件のうち ${rows.length} 件を表示`
    : `${cut}${rows.length} 件を表示（全 ${results.length} 件${hiddenCount ? `、うち非表示 ${hiddenCount} 件` : ''}`;
  $status.textContent = showHidden ? `${scope}（利益率の高い順${live}）` : `${scope}、利益率の高い順${live}）`;
  const empty = showHidden ? '非表示にした商品はありません' : '条件に合う商品がありません';
  $tbody.innerHTML = rows.map(rowHtml).join('') ||
    `<tr><td colspan="7" class="px-3 py-6 text-center text-slate-400">${empty}</td></tr>`;
}

function rowHtml(r) {
  const couponLabel = r.coupon?.source === 'manual' ? '手持ちクーポン' : 'クーポン';
  const coupon = r.coupon_discount > 0
    ? `<span class="ml-1 text-xs text-rose-600 whitespace-nowrap">${couponLabel} −${yen(r.coupon_discount)}</span>` : '';
  const capped = (r.capped_campaigns || []).length
    ? '<span class="ml-1 text-xs text-amber-600 whitespace-nowrap">上限到達あり</span>' : '';
  return `
    <tr class="result-row border-t border-slate-100 hover:bg-slate-50 cursor-pointer" data-id="${r.id}" tabindex="0" aria-expanded="false">
      <td class="px-3 py-2 text-right font-semibold ${r.profit > 0 ? 'text-emerald-700' : 'text-rose-600'} whitespace-nowrap">${percent(r.profit_rate)}</td>
      <td class="px-3 py-2 text-right whitespace-nowrap ${r.profit > 0 ? '' : 'text-rose-600'}">${r.profit < 0 ? '−' : '+'}${yen(Math.abs(r.profit))}</td>
      <td class="px-3 py-2">
        <div class="font-medium text-slate-700">${escapeHtml(r.item_name)}</div>
        <div class="text-xs text-slate-500">${escapeHtml(r.store_name || r.store_id)}${coupon}${capped}</div>
        <div class="text-xs text-slate-500 mt-0.5">
          <button type="button" class="jan-copy font-mono px-1.5 py-0.5 rounded border border-slate-200 hover:bg-slate-100" data-jan="${escapeHtml(r.jan_code)}" title="JAN コードをコピー">JAN ${escapeHtml(r.jan_code)}</button>
          ${r.delivery_text ? `<span class="ml-1" title="商品ページを確認した時点 (${escapeHtml(formatDateTime(r.checked_at))}) の表示">納期: ${escapeHtml(r.delivery_text)}</span>` : ''}
        </div>
      </td>
      <td class="px-3 py-2 text-right whitespace-nowrap">${yen(r.sale_price)}</td>
      <td class="px-3 py-2 text-right whitespace-nowrap">${yen(r.effective_price)}</td>
      <td class="px-3 py-2 text-right whitespace-nowrap">${yen(r.buyback_price)}
        <div class="text-xs text-slate-500">${escapeHtml(SOURCE_LABELS[r.buyback_source] || r.buyback_source)}</div></td>
      <td class="px-3 py-2 text-right whitespace-nowrap">${hideButtonHtml(r)}</td>
    </tr>`;
}

// ---------- 除外キーワード ----------
// 照合は全角・半角と大文字・小文字を区別しない
function normalizeText(s) { return String(s ?? '').normalize('NFKC').toLowerCase(); }

// 入力欄の文字列 → キーワードの配列 (空白・改行・読点・カンマ区切り。重複と空は除く)
function parseKeywords(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text ?? '').split(/[\s,、，]+/)) {
    const word = raw.trim().slice(0, MAX_KEYWORD_LENGTH);
    const key = normalizeText(word);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

// 商品名に含まれる最初の除外キーワードを返す (無ければ null)。
// 直前が「未」の一致は数えない (「開封」で「未開封」を、「使用」で「未使用」を隠さないため)
function matchedKeyword(itemName) {
  if (!excludeKeywords?.length) return null;
  const name = normalizeText(itemName);
  for (const { word, key } of excludeKeywords) {
    for (let at = name.indexOf(key); at !== -1; at = name.indexOf(key, at + 1)) {
      if (at === 0 || name[at - 1] !== '未') return word;
    }
  }
  return null;
}

// 非表示の側に入る行か: 手で非表示にした行、または除外キーワードに当たり「一覧に戻す」をしていない行
function isHidden(r) {
  if (r.hidden_at) return true;
  if (r.unhidden_at || !keywordsUsable()) return false;
  return matchedKeyword(r.item_name) !== null;
}

// キーワードで隠した行を戻すには unhidden_at 列が要るので、無い DB ではキーワードを使わない
function keywordsUsable() {
  return canHide && excludeKeywords !== null && optionalColumns.includes(UNHIDDEN_COLUMN);
}

function setKeywords(words) {
  excludeKeywords = words.map((word) => ({ word, key: normalizeText(word) })).filter((k) => k.key);
  $keywordInput.value = words.join(' ');
  updateKeywordBox();
}

function updateKeywordBox() {
  $keywordBox.classList.toggle('hidden', !keywordsUsable());
  $keywordSummary.textContent = excludeKeywords?.length ? `（${excludeKeywords.length} 語: ${excludeKeywords.map((k) => k.word).join('、')}）` : '（未設定）';
}

async function loadKeywords() {
  const { data, error } = await supabase
    .from('arbitrage_settings').select('exclude_keywords').eq('singleton', true).maybeSingle();
  if (error) {
    // 列が無い (追加分の SQL が未実行) なら欄を出さないだけ。それ以外の失敗でも一覧は使えるようにする
    if (error.code !== UNDEFINED_COLUMN) console.error('load exclude_keywords failed', error);
    return;
  }
  setKeywords(Array.isArray(data?.exclude_keywords) ? data.exclude_keywords.filter((w) => typeof w === 'string') : []);
  if (results.length) renderTable();
}

$keywordSave.addEventListener('click', async () => {
  const words = parseKeywords($keywordInput.value);
  $keywordSave.disabled = true;
  $keywordMessage.textContent = '保存中…';
  // 設定の行 (1 行) の exclude_keywords だけを書き換える。.select() で更新できた行を受け取る
  const { data, error } = await supabase
    .from('arbitrage_settings').update({ exclude_keywords: words }).eq('singleton', true).select('exclude_keywords');
  $keywordSave.disabled = false;
  if (error || data?.length !== 1) {
    console.error('save exclude_keywords failed', error ?? '設定の行が無い');
    $keywordMessage.textContent = error ? '保存できませんでした。時間をおいてやり直してください。'
      : '保存できませんでした。先に「設定」タブで設定を一度保存してください。';
    return;
  }
  setKeywords(data[0].exclude_keywords ?? words);
  $keywordMessage.textContent = '保存しました。';
  renderTable();
});

function hideButtonHtml(r) {
  if (!canHide) return '';
  const hidden = isHidden(r);
  const label = hidden ? '一覧に戻す' : '非表示';
  const keyword = hidden && !r.hidden_at ? matchedKeyword(r.item_name) : null;
  const title = !hidden ? '仕入れない商品として一覧から外す'
    : keyword ? `除外キーワード「${keyword}」で非表示になった商品を、仕入候補の一覧に戻す`
      : `${formatDateTime(r.hidden_at)} に非表示にした商品を、仕入候補の一覧に戻す`;
  const reason = keyword ? `<div class="text-xs text-slate-400 mb-1">キーワード「${escapeHtml(keyword)}」</div>` : '';
  return `${reason}<button type="button" class="hide-btn px-2 py-1 rounded border border-slate-300 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-50" data-id="${r.id}" title="${escapeHtml(title)}">${label}</button>`;
}

// 非表示にする / 一覧に戻す。その run のその行だけが対象 (他の run の同じ商品には影響しない)。
// 先に画面を書き換え、保存に失敗したら元に戻す
async function toggleHidden(id) {
  const r = results.find((x) => String(x.id) === String(id));
  if (!r) return;
  const before = { hidden_at: r.hidden_at ?? null, unhidden_at: r.unhidden_at ?? null };
  const now = new Date().toISOString();
  // 戻すときは unhidden_at を立てる (除外キーワードに当たる商品がまた隠れないように)。列が無い DB では hidden_at だけ書く
  const hiding = !isHidden(r);
  const after = { hidden_at: hiding ? now : null };
  if (optionalColumns.includes(UNHIDDEN_COLUMN)) after.unhidden_at = hiding ? null : now;
  Object.assign(r, after);
  ++loadToken;   // 読み込み途中の自動更新は、書き換え前の状態を持っているので捨てる
  renderTable();
  scheduleLiveRefresh(Number($runSelect.value));
  // .select() で更新できた行を受け取る (権限が無いと、エラーにならず 0 行になる)
  const { data, error } = await supabase
    .from('arbitrage_results').update(after).eq('id', r.id).select('id');
  if (!error && data?.length === 1) return;
  console.error('toggle hidden failed', error ?? '更新できた行が無い');
  Object.assign(r, before);
  renderTable();
  $status.textContent = `${hiding ? '非表示にできませんでした' : '一覧に戻せませんでした'}。時間をおいてやり直してください。`;
}

// JAN コードを 1 クリックでコピーし、ボタンの表示で結果を知らせる
async function copyJan($btn) {
  const jan = $btn.dataset.jan;
  let ok = true;
  try {
    await navigator.clipboard.writeText(jan);
  } catch (e) {
    console.error('copy jan failed', e);
    ok = false;
  }
  $btn.textContent = ok ? 'コピーしました' : 'コピーできませんでした';
  setTimeout(() => { if ($btn.isConnected) $btn.textContent = `JAN ${jan}`; }, 1200);
}

// 行を開くとポイント内訳とクーポンを表示
function toggleDetail($row) {
  const $next = $row.nextElementSibling;
  if ($next && $next.classList.contains('detail-row')) {
    $next.remove();
    $row.setAttribute('aria-expanded', 'false');
    return;
  }
  const r = results.find((x) => String(x.id) === $row.dataset.id);
  if (!r) return;
  $row.insertAdjacentHTML('afterend', detailHtml(r));
  $row.setAttribute('aria-expanded', 'true');
}

$tbody.addEventListener('click', (e) => {
  const $hide = e.target.closest('.hide-btn');
  if ($hide) { toggleHidden($hide.dataset.id); return; }
  const $jan = e.target.closest('.jan-copy');
  if ($jan) { copyJan($jan); return; }
  if (e.target.closest('a')) return;
  const $row = e.target.closest('.result-row');
  if ($row) toggleDetail($row);
});
$tbody.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('result-row')) {
    e.preventDefault();
    toggleDetail(e.target);
  }
});

function detailHtml(r) {
  const capped = new Set(r.capped_campaigns || []);
  const points = (r.points || []).map((p) => `
    <tr>
      <td class="pr-3 py-0.5">${escapeHtml(p.name)}${capped.has(p.name) ? ' <span class="text-amber-600">（上限 ' + number(p.cap) + 'pt に到達）</span>' : ''}</td>
      <td class="pr-3 py-0.5 text-right whitespace-nowrap">${percent(p.rate)}${p.base === 'tax_included' ? '（税込）' : ''}</td>
      <td class="py-0.5 text-right whitespace-nowrap">${number(p.points)} pt</td>
    </tr>`).join('');
  const couponHtml = couponDetailHtml(r);
  return `
    <tr class="detail-row bg-slate-50 border-t border-slate-100">
      <td colspan="7" class="px-3 py-3">
        <div class="grid gap-4 sm:grid-cols-2">
          <div>
            <div class="text-xs font-semibold text-slate-500 mb-1">ポイント内訳（合計 ${number(r.points_total)} pt）</div>
            <table class="text-sm"><tbody>${points}</tbody></table>
          </div>
          <div class="space-y-3">
            <div>
              <div class="text-xs font-semibold text-slate-500 mb-1">クーポン</div>
              ${couponHtml}
            </div>
            <div class="text-xs text-slate-500">
              実質 ${yen(r.effective_price)} ＝ ${r.premium_price ? `LYP会員価格 ${yen(r.premium_price)}` : `販売 ${yen(r.sale_price)}`} − クーポン ${yen(r.coupon_discount)} − ポイント ${number(r.points_total)}<br>
              ${r.premium_price ? `LYPプレミアム会員限定価格で計算（通常価格 ${yen(r.sale_price)} より ${yen(r.sale_price - r.premium_price)} 安い。購入する端末は LYP 会員）<br>` : ''}
              買取 ${yen(r.buyback_price)}（${escapeHtml(SOURCE_LABELS[r.buyback_source] || r.buyback_source)}、${escapeHtml(r.buyback_date || '')} 時点）<br>
              JAN ${escapeHtml(r.jan_code)} ／ ${escapeHtml(r.category || 'カテゴリ不明')} ／ 確認 ${formatDateTime(r.checked_at)}
            </div>
            <div class="flex flex-wrap gap-3 text-sm">
              ${safeLink(r.item_url, '商品ページを開く')}
              <a class="text-blue-600 hover:underline" href="index.html?jan=${encodeURIComponent(r.jan_code)}" target="_blank" rel="noopener">買取価格を比較</a>
            </div>
          </div>
        </div>
      </td>
    </tr>`;
}

function couponDetailHtml(r) {
  const c = r.coupon;
  if (!c) return '<div class="text-slate-400">使えるクーポンなし</div>';
  if (c.source === 'manual') {
    // 設定画面で登録した手持ちクーポン (商品ページには出ないので、獲得済みかは自分で確認する)
    const until = c.valid_until ? `有効期限 ${escapeHtml(c.valid_until)} まで` : '有効期限の登録なし';
    return `
    <div><span class="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 whitespace-nowrap">手持ちクーポン</span>
      ${escapeHtml(c.name || '（名前なし）')} <span class="text-rose-600">−${yen(c.discount ?? r.coupon_discount)}</span></div>
    <div class="text-xs text-slate-500">${until} / 設定画面で登録したクーポンです。購入前に獲得済みか確認してください</div>`;
  }
  return `
    <div>${safeLink(c.url, c.text || 'クーポン')} <span class="text-rose-600">−${yen(r.coupon_discount)}</span></div>
    <div class="text-xs text-slate-500">${[c.name, c.condition_text, c.limit_text, c.end_text].filter(Boolean).map(escapeHtml).join(' / ')}</div>`;
}

// ---------- ユーティリティ ----------
function yen(n) { return `¥${number(n)}`; }
function number(n) { return Number(n ?? 0).toLocaleString('ja-JP'); }
function percent(rate) { return `${(Number(rate) * 100).toFixed(1)}%`; }

function formatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
}

// DB の URL をそのまま href に入れない (https のみ許可)
function safeLink(url, label) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return escapeHtml(label);
  return `<a class="text-blue-600 hover:underline" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
