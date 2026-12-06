/* reception.js — 受付画面ロジック（設計書 6章）
 *
 * 依存（index.html で先に読み込む）:
 *   Firebase SDK compat 10.12.5
 *   firebase-init.js  … window.db
 *   seat-config.js    … buildSeatList / availableSeats / seatState / calcTotal
 *   suggest.js        … suggestSeats
 *   data-service.js   … activeDateRef / configRef / layoutRef / pricesRef / stocksRef /
 *                       slotRef / ordersCol / createOrder / cancelOrder / changeSeats / changeItems
 *
 * 設計上の重要点:
 *  - 新規登録フローと「変更・取消」フローは、DOM もイベントハンドラも一切共有しない。
 *    ハンドラ登録は init() で1回だけ。.onclick への代入や動的差し替えは行わない。
 *  - [4]「登録する」を押すまで Firestore への書き込みは一切行わない。
 *  - 端末の時計は参照しない。対象日は config/activeDate から取得する。
 *  - onSnapshot は画面を離れるときに必ず unsubscribe する。
 *  - オフライン時はトランザクションが動かないため、赤帯を出して登録ボタンを無効化する。
 */
(function () {
  'use strict';

  if (!window.db || !window.buildSeatList || !window.suggestSeats ||
      !window.createOrder || !window.activeDateRef) {
    document.body.innerHTML =
      '<div class="gate"><div><div class="h1">読み込みエラー</div>' +
      '<p class="muted">共通モジュールが読み込まれていません。</p></div></div>';
    return;
  }

  // ---- ショートハンド --------------------------------------------------
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmtYen(n) { return '¥' + (Number(n) || 0).toLocaleString('ja-JP'); }

  function showMsg(node, text, kind) {
    node.textContent = text;
    node.className = 'alert alert--' + (kind || 'info');
    node.hidden = false;
  }
  function hideMsg(node) { node.hidden = true; }
  function tsMillis(t) {
    if (!t) return 0;
    if (typeof t.toMillis === 'function') return t.toMillis();
    if (typeof t.seconds === 'number') return t.seconds * 1000;
    return 0;
  }
  function errText(err) {
    var c = err && err.code;
    if (c === 'SEAT_TAKEN') return '使用できない席があります: ' + ((err.seats || []).join(', ')) + '。別の席にしてください。';
    if (c === 'QTY_MISMATCH') return '席数・人数が合っていません。';
    if (c === 'OUT_OF_STOCK') return '在庫が不足しています。';
    if (c === 'BLOCKED') return '販売停止の席が含まれています。';
    if (c === 'NOT_ACTIVE') return 'この予約はすでに取消されています。';
    if (c === 'NOT_FOUND') return '予約が見つかりません。';
    return '処理できませんでした。通信状態を確認してもう一度お試しください。';
  }

  // 二重送信防止つき実行（結果メッセージは node に出す）
  async function guardMsg(btn, node, fn) {
    if (btn.dataset.busy) return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      console.error(err);
      showMsg(node, errText(err), 'error');
    } finally {
      delete btn.dataset.busy;
      btn.disabled = false;
    }
  }

  // ==================================================================
  // 全体の状態
  // ==================================================================
  var DATE = null;
  var LAYOUT = null;
  var SEATLIST = [];
  var SLOTS = [];
  var PRICES = { main: 0, dry: 0 };
  var STOCKS = { main: 0, dry: 0 };
  var slotDocs = {};        // [1] で読み込んだ各枠のスナップショット
  var isOffline = !navigator.onLine;
  var tab = 'new';
  var cur = 1;              // 新規フローの現在ステップ

  // 新規フローの状態
  function freshWiz() {
    return {
      step: 1, slot: null,
      items: { main: 0, dry: 0 },
      candidates: [], candIndex: 0,
      selected: new Set(),
      autoSelected: true,   // サジェスト由来か（手動タップで false）
      builtFor: null,       // { slot, itemsKey } … 現在の候補・選択を組んだ条件（戻り時の保持判定に使う）
      slotDoc: { seatMap: {}, disabled: [] },
      result: null,
      submitting: false,
    };
  }
  var wiz = freshWiz();

  // 変更・取消フローの状態（新規フローとは完全に別）
  var orders = [];
  var mgrOrder = null;
  var mgrSel = new Set();
  var mgrItems = { main: 0, dry: 0 };
  var mgrSlotDoc = { seatMap: {}, disabled: [] };
  var pendingDetailId = null;

  // 購読ハンドル
  var subActiveDate = null, subStocks = null, subSlot = null, subOrders = null;
  function teardownSlot() { if (subSlot) { subSlot(); subSlot = null; } }
  function teardownOrders() { if (subOrders) { subOrders(); subOrders = null; } }
  function teardownStocks() { if (subStocks) { subStocks(); subStocks = null; } }

  // ==================================================================
  // 座席グリッド描画（[3] と 座席変更 で共用。純粋に seatState で判定）
  // ==================================================================
  function cell(tag, cls, txt) {
    var n = document.createElement(tag);
    n.className = cls;
    n.textContent = txt;
    return n;
  }
  function renderSeatGridInto(wrap, slotDoc, selectedSet) {
    wrap.innerHTML = '';
    if (!LAYOUT || !SEATLIST.length) { wrap.textContent = 'レイアウトが未設定です。'; return; }
    var grid = document.createElement('div');
    grid.className = 'seatgrid';
    grid.style.setProperty('--cols', String(LAYOUT.cols));
    grid.appendChild(cell('span', 'seatgrid__corner', ''));
    for (var c = 1; c <= LAYOUT.cols; c++) grid.appendChild(cell('span', 'seatgrid__colnum', String(c)));

    var byRow = {};
    SEATLIST.forEach(function (s) { (byRow[s.row] = byRow[s.row] || []).push(s); });
    var selArr = Array.from(selectedSet);

    LAYOUT.rowLabels.forEach(function (label, r) {
      grid.appendChild(cell('span', 'seatgrid__rowlabel', label));
      (byRow[r] || []).forEach(function (s) {
        var st = window.seatState(s.id, SEATLIST, slotDoc || {}, selArr);
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'seat seat--' + st;
        // 選択中の席にのみ座席IDを表示する（設計書 10.5）。空席・予約済み・停止席は無表示。
        b.textContent = (st === 'selected') ? s.id : '';
        b.title = s.id;
        b.dataset.id = s.id;
        b.dataset.state = st;
        if (st === 'reserved' || st === 'blocked') b.disabled = true;
        grid.appendChild(b);
      });
    });
    wrap.appendChild(grid);
  }

  // ==================================================================
  // 共通ヘッダ（対象日・在庫）
  // ==================================================================
  function setStockCell(node, v) {
    node.textContent = v;
    node.className = v === 0 ? 'stock-zero' : (v <= 5 ? 'stock-warn' : '');
  }
  function renderStockLine() {
    setStockCell($('#stock-main'), Number(STOCKS.main) || 0);
    setStockCell($('#stock-dry'), Number(STOCKS.dry) || 0);
  }

  // ==================================================================
  // オンライン / オフライン
  // ==================================================================
  function updateOnlineUI() {
    $('#offline-bar').hidden = !isOffline;
    if (tab === 'new') {
      if (cur === 2) renderStep2();
      else if (cur === 3) renderStep3();
      else if (cur === 4) renderStep4();
    } else if (mgrOrder) {
      renderMgrDetail();
    }
  }

  // ==================================================================
  // 新規フロー
  // ==================================================================
  function setStep(n) {
    if (cur === 3 && n !== 3) teardownSlot();
    cur = n;
    wiz.step = n;
    for (var i = 1; i <= 5; i++) $('#step-' + i).hidden = (i !== n);
    if (n === 1) enterStep1();
    else if (n === 2) enterStep2();
    else if (n === 3) enterStep3();
    else if (n === 4) renderStep4();
    else if (n === 5) renderStep5();
  }

  // ---- [1] 時間帯 ----
  async function loadSlotDocs() {
    var snaps = await Promise.all(SLOTS.map(function (s) { return window.slotRef(DATE, s).get(); }));
    slotDocs = {};
    SLOTS.forEach(function (s, i) {
      slotDocs[s] = snaps[i].exists ? snaps[i].data() : { seatMap: {}, disabled: [] };
    });
  }
  function slotRemaining(slot) {
    return window.availableSeats(SEATLIST, slotDocs[slot] || { seatMap: {}, disabled: [] }).length;
  }
  async function enterStep1() {
    hideMsg($('#new-msg'));
    $('#slot-grid').textContent = '読み込み中…';
    await loadSlotDocs();
    renderStep1();
  }
  function renderStep1() {
    var g = $('#slot-grid');
    g.innerHTML = '';
    if (!SLOTS.length) { g.textContent = '時間帯が設定されていません。'; return; }
    SLOTS.forEach(function (s) {
      var rem = slotRemaining(s);
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'slot-btn';
      b.dataset.slot = s;
      b.disabled = rem <= 0;
      b.appendChild(cell('span', 'slot-btn__time', s));
      b.appendChild(cell('span', 'slot-btn__left', '残 ' + rem));
      g.appendChild(b);
    });
  }

  // ---- [2] 券種 ----
  function step2Limits() {
    var rem = slotRemaining(wiz.slot);
    var n = wiz.items.main + wiz.items.dry;
    return {
      rem: rem,
      n: n,
      mainPlus: n < rem && wiz.items.main < (Number(STOCKS.main) || 0),
      dryPlus: n < rem && wiz.items.dry < (Number(STOCKS.dry) || 0),
    };
  }
  async function enterStep2() {
    hideMsg($('#new-msg'));
    try {
      var s = await window.slotRef(DATE, wiz.slot).get();
      slotDocs[wiz.slot] = s.exists ? s.data() : { seatMap: {}, disabled: [] };
    } catch (e) { /* 直近の [1] のスナップショットで続行 */ }
    $('#step2-head').textContent = wiz.slot + ' の券種';
    renderStep2();
  }
  function renderStep2() {
    $('#price-main').textContent = fmtYen(PRICES.main);
    $('#price-dry').textContent = fmtYen(PRICES.dry);
    $('#n-main-val').textContent = wiz.items.main;
    $('#n-dry-val').textContent = wiz.items.dry;
    var lim = step2Limits();
    $('#n-main-plus').disabled = !lim.mainPlus;
    $('#n-dry-plus').disabled = !lim.dryPlus;
    $('#n-main-minus').disabled = wiz.items.main <= 0;
    $('#n-dry-minus').disabled = wiz.items.dry <= 0;
    var total = window.calcTotal(wiz.items, PRICES);
    $('#items-total').textContent = lim.n + ' 名 ／ ' + fmtYen(total);
    $('#step2-note').textContent =
      'この枠の残席 ' + lim.rem + ' ／ 在庫 主' + (Number(STOCKS.main) || 0) + '・干' + (Number(STOCKS.dry) || 0);
    $('#btn-s2-next').disabled = lim.n === 0;
  }

  // ---- [3] 座席 ----
  function recomputeCandidates() {
    var n = wiz.items.main + wiz.items.dry;
    var avail = window.availableSeats(SEATLIST, wiz.slotDoc);
    wiz.candidates = window.suggestSeats(avail, SEATLIST, n);
  }
  function enterStep3() {
    teardownSlot();
    hideMsg($('#new-msg'));
    var n = wiz.items.main + wiz.items.dry;
    $('#step3-head').textContent = wiz.slot + ' ／ ' + n + '名（主' + wiz.items.main + '・干' + wiz.items.dry + '）';
    var first = true;
    subSlot = window.slotRef(DATE, wiz.slot).onSnapshot(function (snap) {
      wiz.slotDoc = snap.exists ? snap.data() : { seatMap: {}, disabled: [] };
      if (first) {
        first = false;
        // 戻ってきたときの保持（設計書 10.6）:
        //   同じ時間帯 & 同じ券種で、選択が今も有効なら候補・選択をそのまま残す。
        //   時間帯や券種が変わった / 席が埋まった / 数が合わない場合は候補を作り直す。
        var itemsKey = wiz.items.main + '/' + wiz.items.dry;
        var availSet = new Set(window.availableSeats(SEATLIST, wiz.slotDoc));
        var stale = Array.from(wiz.selected).some(function (id) { return !availSet.has(id); });
        var keep = wiz.builtFor &&
          wiz.builtFor.slot === wiz.slot &&
          wiz.builtFor.itemsKey === itemsKey &&
          n > 0 && wiz.selected.size === n && !stale;
        if (!keep) {
          recomputeCandidates();
          wiz.candIndex = 0;
          wiz.selected = wiz.candidates.length ? new Set(wiz.candidates[0].seats) : new Set();
          wiz.autoSelected = true;
          wiz.builtFor = { slot: wiz.slot, itemsKey: itemsKey };
        }
        renderStep3();
      } else {
        onSlotUpdate();
      }
    }, function (err) { console.error('slot 購読エラー', err); });
  }
  // 表示中に他端末が席を確保した場合の処理
  function onSlotUpdate() {
    var avail = new Set(window.availableSeats(SEATLIST, wiz.slotDoc));
    var taken = Array.from(wiz.selected).filter(function (id) { return !avail.has(id); });
    if (taken.length) {
      if (wiz.autoSelected) {
        recomputeCandidates();
        wiz.candIndex = 0;
        wiz.selected = wiz.candidates.length ? new Set(wiz.candidates[0].seats) : new Set();
        wiz.autoSelected = true;
        showMsg($('#new-msg'), '候補が変わりました。', 'info');
      } else {
        taken.forEach(function (id) { wiz.selected.delete(id); });
        showMsg($('#new-msg'), '選択していた席（' + taken.join(', ') + '）が埋まりました。選び直してください。', 'warn');
      }
    }
    renderStep3();
  }
  function renderStep3() {
    var n = wiz.items.main + wiz.items.dry;
    var availCount = window.availableSeats(SEATLIST, wiz.slotDoc).length;

    var warn = $('#seat-warn');
    var cand = wiz.autoSelected ? wiz.candidates[wiz.candIndex] : null;
    if (wiz.candidates.length === 0 && wiz.selected.size < n) {
      warn.textContent = '⚠ この枠は残り ' + availCount + ' 席です。券種を減らすか、別の時間帯を選んでください。';
      warn.hidden = false;
    } else if (cand && cand.contiguous === false) {
      warn.textContent = '⚠ 連続した席が確保できません。席が離れます。';
      warn.hidden = false;
    } else {
      warn.hidden = true;
    }

    renderSeatGridInto($('#seat-grid'), wiz.slotDoc, wiz.selected);

    var size = wiz.selected.size;
    var cnt = '選択 ' + size + ' / ' + n + ' 席';
    if (size < n) cnt += '　あと' + (n - size) + '席';
    else if (size > n) cnt += '　' + (size - n) + '席多い';
    else cnt += '　✓';
    $('#seat-count').textContent = cnt;

    var line = $('#seat-line');
    if (size >= 7 || n >= 7) {
      line.hidden = false;
      line.textContent = Array.from(wiz.selected).sort().join(', ') + '（' + size + '席）';
    } else {
      line.hidden = true;
    }

    $('#btn-other-cand').disabled = wiz.candidates.length <= 1;
    $('#btn-s3-next').disabled = (size !== n) || n === 0;
  }
  function toggleSeat(id) {
    if (wiz.selected.has(id)) wiz.selected.delete(id);
    else wiz.selected.add(id);
    wiz.autoSelected = false; // 手動指定になった
    renderStep3();
  }
  function otherCandidate() {
    if (wiz.candidates.length <= 1) return;
    wiz.candIndex = (wiz.candIndex + 1) % wiz.candidates.length;
    wiz.selected = new Set(wiz.candidates[wiz.candIndex].seats);
    wiz.autoSelected = true;
    renderStep3();
  }

  // ---- [4] 確認 ----
  function summaryRow(h, d) { return '<tr><th>' + esc(h) + '</th><td>' + esc(d) + '</td></tr>'; }
  function renderStep4() {
    var n = wiz.items.main + wiz.items.dry;
    var total = window.calcTotal(wiz.items, PRICES);
    var seats = Array.from(wiz.selected).sort();
    $('#confirm-summary').innerHTML =
      summaryRow('時間帯', wiz.slot) +
      summaryRow('人数', n + ' 名') +
      '<tr><th>内訳</th><td>' +
        '主菓子 ' + wiz.items.main + ' ／ 干菓子 ' + wiz.items.dry +
      '</td></tr>' +
      summaryRow('座席', seats.join(', ')) +
      '<tr class="total"><th>合計</th><td>' + fmtYen(total) + '</td></tr>';
    var b = $('#btn-register');
    b.disabled = isOffline || wiz.submitting;
    b.textContent = wiz.submitting ? '登録中…' : '登録する';
  }
  async function onRegister() {
    if (wiz.submitting || isOffline) return;
    var n = wiz.items.main + wiz.items.dry;
    if (wiz.selected.size !== n || n === 0) { setStep(3); return; }

    wiz.submitting = true;
    renderStep4();
    try {
      var res = await window.createOrder(
        DATE, wiz.slot, Array.from(wiz.selected),
        { main: wiz.items.main, dry: wiz.items.dry },
        wiz.autoSelected
      );
      wiz.result = res;
      wiz.submitting = false;
      setStep(5);
    } catch (err) {
      console.error(err);
      wiz.submitting = false;
      handleCreateError(err);
    }
  }
  function handleCreateError(err) {
    var c = err && err.code;
    if (c === 'SEAT_TAKEN') {
      var msg = wiz.autoSelected
        ? '空席が不足していました。座席を選び直してください。'
        : '次の席は確保できませんでした: ' + ((err.seats || []).join(', ')) + '。別の席を選んでください。';
      setStep(3);
      showMsg($('#new-msg'), msg, 'error');
    } else if (c === 'OUT_OF_STOCK') {
      var have = err.have || {};
      setStep(2);
      showMsg($('#new-msg'),
        '在庫が不足しています（主 残 ' + (have.main != null ? have.main : '?') +
        ' ／ 干 残 ' + (have.dry != null ? have.dry : '?') + '）。券種を減らしてください。', 'error');
    } else if (c === 'BLOCKED') {
      setStep(3);
      showMsg($('#new-msg'), '選択した席が販売停止になりました。選び直してください。', 'error');
    } else if (c === 'NO_SLOT' || c === 'NOT_CONFIGURED' || c === 'BAD_DATE') {
      renderStep4();
      showMsg($('#new-msg'), '設定に問題があります。管理画面を確認してください。（' + c + '）', 'error');
    } else {
      renderStep4();
      showMsg($('#new-msg'), '登録できませんでした。通信状態を確認して、もう一度お試しください。', 'error');
    }
  }

  // ---- [5] 完了 ----
  function renderStep5() {
    var r = wiz.result;
    if (!r) return;
    var seats = (r.seats || []).slice().sort();
    var ds = $('#done-seats');
    ds.textContent = seats.join(' ／ ');
    ds.classList.toggle('done__seats--split', seats.length > 6);
    var im = r.items ? r.items.main : 0;
    var idry = r.items ? r.items.dry : 0;
    $('#done-detail').innerHTML =
      esc(r.slot) + '　主菓子 ' + esc(im) + ' ／ 干菓子 ' + esc(idry) + '　' +
      esc(fmtYen(r.total));
  }

  // ==================================================================
  // 変更・取消フロー（新規フローと DOM・ハンドラを一切共有しない）
  // ==================================================================
  function enterManage() {
    $('#mgr-detail').hidden = true;
    mgrOrder = null;
    teardownOrders();
    subOrders = window.ordersCol(DATE).onSnapshot(function (qs) {
      orders = [];
      qs.forEach(function (d) { orders.push(Object.assign({ id: d.id }, d.data())); });
      orders.sort(function (a, b) { return tsMillis(b.createdAt) - tsMillis(a.createdAt); });
      renderMgrList();
      if (pendingDetailId) {
        var id = pendingDetailId;
        pendingDetailId = null;
        openMgrDetail(id);
      }
    }, function (err) { console.error('orders 購読エラー', err); });
  }
  function renderMgrList() {
    var tb = $('#mgr-list').querySelector('tbody');
    tb.innerHTML = '';
    if (!orders.length) { $('#mgr-list-msg').textContent = 'この日の予約はまだありません。'; return; }
    $('#mgr-list-msg').textContent = '';
    orders.forEach(function (o) {
      var tr = document.createElement('tr');
      tr.dataset.id = o.id;
      if (o.status !== '予約') tr.setAttribute('aria-disabled', 'true');
      var it = o.items || {};
      tr.innerHTML =
        '<td>' + esc(o.slot || '') + '</td>' +
        '<td>' + esc((o.seats || []).join(' ')) + '</td>' +
        '<td>主' + (it.main || 0) + '/干' + (it.dry || 0) + '</td>' +
        '<td>' + fmtYen(o.total) + '</td>' +
        '<td>' + esc(o.status || '') + '</td>';
      tb.appendChild(tr);
    });
  }
  async function openMgrDetail(id) {
    var o = orders.find(function (x) { return x.id === id; });
    if (!o) return;
    mgrOrder = o;
    mgrSel = new Set(o.seats || []);
    mgrItems = { main: (o.items && o.items.main) || 0, dry: (o.items && o.items.dry) || 0 };
    hideMsg($('#mgr-msg'));
    try {
      var s = await window.slotRef(DATE, o.slot).get();
      mgrSlotDoc = s.exists ? s.data() : { seatMap: {}, disabled: [] };
    } catch (e) {
      mgrSlotDoc = { seatMap: {}, disabled: [] };
    }
    $('#mgr-detail').hidden = false;
    renderMgrDetail();
  }
  function renderMgrDetail() {
    var o = mgrOrder;
    if (!o) return;
    var active = o.status === '予約';
    var it = o.items || {};
    $('#mgr-summary').textContent =
      o.slot + '　' + o.qty + '名（現在 主' + (it.main || 0) + '・干' + (it.dry || 0) + '）　' + o.status;

    // 自分の予約席は seatMap から外して「選択可能」に見せる
    var adj = { disabled: (mgrSlotDoc.disabled || []).slice(), seatMap: {} };
    Object.keys(mgrSlotDoc.seatMap || {}).forEach(function (k) {
      var v = mgrSlotDoc.seatMap[k];
      adj.seatMap[k] = (v === o.id ? '' : v);
    });
    renderSeatGridInto($('#mgr-seat-grid'), adj, mgrSel);
    $('#mgr-seat-count').textContent =
      '選択 ' + mgrSel.size + ' / ' + o.qty + ' 席' + (mgrSel.size !== o.qty ? '（席数を合わせてください）' : '');
    $('#btn-mgr-seat').disabled = isOffline || !active || mgrSel.size !== o.qty;

    $('#m-main-val').textContent = mgrItems.main;
    $('#m-dry-val').textContent = mgrItems.dry;
    $('#m-main-plus').disabled = !active || mgrItems.main >= o.qty;
    $('#m-main-minus').disabled = !active || mgrItems.main <= 0;
    $('#m-dry-plus').disabled = !active || mgrItems.dry >= o.qty;
    $('#m-dry-minus').disabled = !active || mgrItems.dry <= 0;
    var sum = mgrItems.main + mgrItems.dry;
    var changed = mgrItems.main !== (it.main || 0) || mgrItems.dry !== (it.dry || 0);
    $('#mgr-item-count').textContent =
      '合計 ' + sum + ' / ' + o.qty + ' 名' + (sum !== o.qty ? '（合計を合わせてください）' : '');
    $('#btn-mgr-item').disabled = isOffline || !active || sum !== o.qty || !changed;

    $('#btn-mgr-cancel').disabled = isOffline || !active;
  }

  // ==================================================================
  // タブ
  // ==================================================================
  function setTab(t) {
    if (tab === 'new' && cur === 3) teardownSlot();
    if (tab === 'manage') teardownOrders();
    tab = t;
    $('#tab-new').hidden = t !== 'new';
    $('#tab-manage').hidden = t !== 'manage';
    $$('#rtabbar .tabbar__btn').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.dataset.rtab === t));
    });
    if (t === 'new') setStep(cur);
    else enterManage();
  }

  // ==================================================================
  // 設定エラー画面
  // ==================================================================
  function showConfigError(text) {
    $('#config-error-text').textContent = text;
    $('#config-error').hidden = false;
    document.querySelector('.app-header').hidden = true;
    $('#rtabbar').hidden = true;
    document.querySelector('.app-main').hidden = true;
    teardownSlot(); teardownOrders(); teardownStocks();
  }
  function hideConfigError() {
    $('#config-error').hidden = true;
    document.querySelector('.app-header').hidden = false;
    $('#rtabbar').hidden = false;
    document.querySelector('.app-main').hidden = false;
  }

  // ==================================================================
  // 対象日の解決 & 当日設定の読み込み
  // ==================================================================
  async function onActiveDate(snap) {
    var d = (snap.exists && snap.data()) ? snap.data().date : null;
    if (!d) {
      showConfigError('対象日が設定されていません。管理画面で対象日（config/activeDate）を設定してください。');
      return;
    }
    if (d === DATE) return;
    DATE = d;
    await loadDayConfig();
  }

  async function loadDayConfig() {
    var res;
    try {
      res = await Promise.all([
        window.configRef(DATE).get(),
        window.layoutRef(DATE).get(),
        window.pricesRef(DATE).get(),
      ]);
    } catch (e) {
      showConfigError('当日設定の読み込みに失敗しました。通信状態を確認して再読み込みしてください。');
      return;
    }
    var c = res[0], l = res[1], p = res[2];
    if (!c.exists || !Array.isArray(c.data().slots) || !c.data().slots.length) {
      showConfigError('この日の時間帯が設定されていません。管理画面で設定してください。');
      return;
    }
    if (!l.exists) {
      showConfigError('この日の座席レイアウトが設定されていません。管理画面で設定してください。');
      return;
    }
    if (!p.exists) {
      showConfigError('この日の価格が設定されていません。管理画面で設定してください。');
      return;
    }

    SLOTS = c.data().slots.slice();
    LAYOUT = l.data();
    SEATLIST = window.buildSeatList(LAYOUT);
    PRICES = {
      main: Number(p.data().main) || 0,
      dry: Number(p.data().dry) || 0,
    };

    hideConfigError();
    $('#active-date').textContent = DATE;

    teardownStocks();
    subStocks = window.stocksRef(DATE).onSnapshot({ includeMetadataChanges: true }, function (snap) {
      if (snap.exists) STOCKS = snap.data() || { main: 0, dry: 0 };
      renderStockLine();
      if (tab === 'new' && cur === 2) renderStep2();
    }, function (err) { console.error('stocks 購読エラー', err); });

    wiz = freshWiz();
    cur = 1;
    setTab('new');
  }

  // ==================================================================
  // 初期化（イベント登録は「ここで1回だけ」）
  // ==================================================================
  function wireOnce() {
    // タブ
    $$('#rtabbar .tabbar__btn').forEach(function (b) {
      b.addEventListener('click', function () { setTab(b.dataset.rtab); });
    });

    // ---- 新規フロー ----
    $('#slot-grid').addEventListener('click', function (e) {
      var b = e.target.closest('.slot-btn');
      if (!b || b.disabled) return;
      var picked = b.dataset.slot;
      if (picked !== wiz.slot) {
        // 別の時間帯を選び直した … 券種は残し、座席の選択は破棄して候補を作り直す（設計書 10.6）
        wiz.slot = picked;
        wiz.selected = new Set();
        wiz.candidates = [];
        wiz.candIndex = 0;
        wiz.autoSelected = true;
        wiz.builtFor = null;
      }
      // 同じ時間帯を選び直した … 券種・座席とも残す（何もしない）
      setStep(2);
    });

    $('#n-main-plus').addEventListener('click', function () {
      if (step2Limits().mainPlus) { wiz.items.main++; renderStep2(); }
    });
    $('#n-main-minus').addEventListener('click', function () {
      if (wiz.items.main > 0) { wiz.items.main--; renderStep2(); }
    });
    $('#n-dry-plus').addEventListener('click', function () {
      if (step2Limits().dryPlus) { wiz.items.dry++; renderStep2(); }
    });
    $('#n-dry-minus').addEventListener('click', function () {
      if (wiz.items.dry > 0) { wiz.items.dry--; renderStep2(); }
    });
    $('#btn-s2-back').addEventListener('click', function () { setStep(1); });
    $('#btn-s2-next').addEventListener('click', function () {
      if ((wiz.items.main + wiz.items.dry) > 0) setStep(3);
    });

    $('#seat-grid').addEventListener('click', function (e) {
      var b = e.target.closest('.seat');
      if (!b) return;
      if (b.dataset.state === 'reserved' || b.dataset.state === 'blocked') return;
      toggleSeat(b.dataset.id);
    });
    $('#btn-other-cand').addEventListener('click', otherCandidate);
    $('#btn-s3-back').addEventListener('click', function () { setStep(2); });
    $('#btn-s3-next').addEventListener('click', function () {
      var n = wiz.items.main + wiz.items.dry;
      if (wiz.selected.size === n && n > 0) setStep(4);
    });

    $('#btn-s4-back').addEventListener('click', function () { setStep(3); });
    $('#btn-register').addEventListener('click', onRegister);

    $('#btn-next-customer').addEventListener('click', function () {
      wiz = freshWiz();
      setStep(1);
    });

    // ---- 変更・取消フロー（別 DOM・別ハンドラ） ----
    $('#mgr-list').addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-id]');
      if (!tr) return;
      openMgrDetail(tr.dataset.id);
    });
    $('#mgr-seat-grid').addEventListener('click', function (e) {
      var b = e.target.closest('.seat');
      if (!b || !mgrOrder) return;
      if (b.dataset.state === 'reserved' || b.dataset.state === 'blocked') return;
      var id = b.dataset.id;
      if (mgrSel.has(id)) mgrSel.delete(id);
      else mgrSel.add(id);
      renderMgrDetail();
    });
    $('#m-main-plus').addEventListener('click', function () {
      if (mgrOrder && mgrItems.main < mgrOrder.qty) { mgrItems.main++; renderMgrDetail(); }
    });
    $('#m-main-minus').addEventListener('click', function () {
      if (mgrItems.main > 0) { mgrItems.main--; renderMgrDetail(); }
    });
    $('#m-dry-plus').addEventListener('click', function () {
      if (mgrOrder && mgrItems.dry < mgrOrder.qty) { mgrItems.dry++; renderMgrDetail(); }
    });
    $('#m-dry-minus').addEventListener('click', function () {
      if (mgrItems.dry > 0) { mgrItems.dry--; renderMgrDetail(); }
    });

    $('#btn-mgr-seat').addEventListener('click', function (e) {
      if (!mgrOrder) return;
      var id = mgrOrder.id;
      guardMsg(e.currentTarget, $('#mgr-msg'), async function () {
        await window.changeSeats(DATE, id, Array.from(mgrSel));
        showMsg($('#mgr-msg'), '座席を変更しました。', 'ok');
        pendingDetailId = id;
      });
    });
    $('#btn-mgr-item').addEventListener('click', function (e) {
      if (!mgrOrder) return;
      var id = mgrOrder.id;
      guardMsg(e.currentTarget, $('#mgr-msg'), async function () {
        await window.changeItems(DATE, id, { main: mgrItems.main, dry: mgrItems.dry });
        showMsg($('#mgr-msg'), '券種を変更しました。', 'ok');
        pendingDetailId = id;
      });
    });
    $('#btn-mgr-cancel').addEventListener('click', function (e) {
      if (!mgrOrder) return;
      if (!window.confirm('この予約を取り消します。座席を解放し、在庫を戻します。よろしいですか？')) return;
      var id = mgrOrder.id;
      guardMsg(e.currentTarget, $('#mgr-msg'), async function () {
        var r = await window.cancelOrder(DATE, id);
        showMsg($('#mgr-msg'), (r && r.noop) ? 'すでに取消済みです。' : '取り消しました。', 'ok');
        pendingDetailId = id;
      });
    });
    $('#btn-mgr-back').addEventListener('click', function () {
      $('#mgr-detail').hidden = true;
      mgrOrder = null;
    });

    // ---- オンライン / オフライン ----
    window.addEventListener('online', function () { isOffline = false; updateOnlineUI(); });
    window.addEventListener('offline', function () { isOffline = true; updateOnlineUI(); });

    $('#btn-reload').addEventListener('click', function () { location.reload(); });

    window.addEventListener('beforeunload', function () {
      teardownSlot(); teardownOrders(); teardownStocks();
      if (subActiveDate) subActiveDate();
    });
  }

  function init() {
    wireOnce();
    isOffline = !navigator.onLine;
    $('#offline-bar').hidden = !isOffline;
    subActiveDate = window.activeDateRef().onSnapshot(onActiveDate, function (err) {
      console.error('activeDate 購読エラー', err);
      showConfigError('対象日の取得に失敗しました。通信状態を確認して再読み込みしてください。');
    });
  }

  init();
})();
