/* admin.js — 管理画面ロジック（設計書 8章）
 *
 * 依存（admin.html で先に読み込む）:
 *   Firebase SDK compat 10.12.5
 *   firebase-init.js  … window.db
 *   seat-config.js    … window.buildSeatList / validateLayout / seatConfig.DEFAULT_LAYOUT
 *   suggest.js        … （このファイルでは未使用だが読み込み順を統一）
 *   local-config.js   … window.ADMIN_PASSCODE（Git 管理外）
 *   data-service.js   … window.dayRef / slotRef / ordersCol / stocksRef / pricesRef /
 *                       configRef / layoutRef / activeDateRef
 *
 * 受付画面からのリンクは置かない（URL直打ち運用）。入室時に prompt() でパスコードを要求し、
 * 一致しなければ画面を表示しない。クライアント側チェックのみ（部内の誤操作防止が目的）。
 */
(function () {
  'use strict';

  // ⚠ 本格的な認証ではない。誤操作防止のためのパスコード。
  // 値はリポジトリに含めない。Git 管理外の public/js/local-config.js で
  // window.ADMIN_PASSCODE に設定する（local-config.example.js をコピーして作成）。
  var PASSCODE = window.ADMIN_PASSCODE;

  if (typeof PASSCODE !== 'string' || !PASSCODE) {
    document.body.innerHTML =
      '<div class="gate"><div>' +
      '<div class="h1">設定エラー</div>' +
      '<p class="muted">public/js/local-config.js が読み込まれていません。' +
      'local-config.example.js をコピーして作成してください。</p>' +
      '</div></div>';
    return;
  }

  var entered = window.prompt('管理画面パスコードを入力してください');
  if (entered !== PASSCODE) {
    document.body.innerHTML =
      '<div class="gate"><div>' +
      '<div class="h1">アクセスできません</div>' +
      '<p class="muted">パスコードが違います。ページを再読み込みしてやり直してください。</p>' +
      '</div></div>';
    return;
  }

  if (!window.db || !window.buildSeatList || !window.validateLayout ||
      !window.dayRef || !window.configRef || !window.activeDateRef) {
    document.body.innerHTML =
      '<div class="gate"><div>' +
      '<div class="h1">読み込みエラー</div>' +
      '<p class="muted">共通モジュール（firebase-init.js / seat-config.js / data-service.js）が読み込まれていません。</p>' +
      '</div></div>';
    return;
  }

  // ---- ショートハンド ------------------------------------------------
  var db = window.db;
  var $ = function (sel) { return document.querySelector(sel); };
  var ts = function () { return firebase.firestore.FieldValue.serverTimestamp(); };
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var TIME_RE = /^\d{2}:\d{2}$/;

  function isDate(s) { return typeof s === 'string' && DATE_RE.test(s); }
  function workingDate() { return $('#working-date').value; }

  function todayISO() {
    // 「編集する日付」ピッカーの初期値にのみ使用。
    // 受付の対象日（config/activeDate）とは無関係。
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function defaultLabel(i) { return i < 26 ? String.fromCharCode(65 + i) : '行' + (i + 1); }

  var toMin = function (t) {
    var m = /^(\d{2}):(\d{2})$/.exec(t || '');
    return m ? (+m[1]) * 60 + (+m[2]) : NaN;
  };
  var toHHMM = function (mins) {
    return String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');
  };
  function genSlots(start, end, step) {
    var s = toMin(start), e = toMin(end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || !Number.isFinite(step) || step <= 0 || e < s) return null;
    var out = [];
    for (var m = s; m <= e && out.length < 100; m += step) out.push(toHHMM(m));
    return out;
  }

  function el(tag, attrs) {
    var n = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') n.className = attrs[k];
        else if (k === 'text') n.textContent = attrs[k];
        else n.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      n.append(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return n;
  }

  function showMsg(node, text, kind) {
    node.textContent = text;
    node.className = 'alert alert--' + (kind || 'info');
    node.hidden = false;
  }
  function hideMsg(node) { node.hidden = true; }

  function fmtYen(n) { return '¥' + (Number(n) || 0).toLocaleString('ja-JP'); }
  function tsMillis(t) {
    if (!t) return 0;
    if (typeof t.toMillis === 'function') return t.toMillis();
    if (typeof t.seconds === 'number') return t.seconds * 1000;
    return 0;
  }
  function fmtDateTime(t) {
    var ms = tsMillis(t);
    if (!ms) return '';
    var d = new Date(ms);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // CSV 先頭に付ける BOM（U+FEFF）。Excel で開いたときの文字化けを防ぐ。
  var BOM = String.fromCharCode(0xFEFF);

  var toastTimer = null;
  function toast(text) {
    var t = $('#toast') || document.body.appendChild(el('div', { id: 'toast', class: 'toast' }));
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4000);
  }

  // 二重送信防止つき実行
  async function guard(btn, fn) {
    if (btn.dataset.busy) return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    try {
      await fn();
    } catch (e) {
      console.error(e);
      toast('エラー: ' + ((e && e.message) || e));
    } finally {
      delete btn.dataset.busy;
      btn.disabled = false;
    }
  }

  function buildEmptySeatMap(layout) {
    if (!layout || !Array.isArray(layout.rowLabels) || !layout.rowLabels.length || !layout.cols) return {};
    var m = {};
    window.buildSeatList(layout).forEach(function (s) { m[s.id] = ''; });
    return m;
  }

  function occupiedSet(seatMap) {
    var set = new Set();
    Object.keys(seatMap || {}).forEach(function (k) {
      if ((seatMap[k] || '') !== '') set.add(k);
    });
    return set;
  }

  function countOrdersBySlot(orders) {
    var m = {};
    (orders || []).forEach(function (o) {
      var s = o.slot || '(不明)';
      if (!m[s]) m[s] = { 予約: 0, 取消: 0 };
      if (o.status === '取消') m[s].取消++;
      else m[s].予約++;
    });
    return m;
  }

  // ==================================================================
  // 状態
  // ==================================================================
  var state = {
    layout: null, config: null, prices: null, stocks: null,
    orders: [], slotDocs: {},
  };
  var layoutDisabledDraft = new Set(); // レイアウトタブの disabledAll 編集中
  var blockedDisabledDraft = new Set(); // 停止席タブの disabled 編集中
  var slotsDraft = [];                  // 時間帯タブの slots 編集中

  // ==================================================================
  // 読み込み
  // ==================================================================
  async function loadDay() {
    var date = workingDate();
    if (!isDate(date)) {
      showMsg($('#day-msg'), '「編集する日付」を選択してください。', 'error');
      return;
    }
    hideMsg($('#day-msg'));

    var res = await Promise.all([
      window.layoutRef(date).get(),
      window.configRef(date).get(),
      window.pricesRef(date).get(),
      window.stocksRef(date).get(),
      window.ordersCol(date).get(),
      window.dayRef(date).collection('slots').get(),
    ]);

    state.layout = res[0].exists ? res[0].data() : null;
    state.config = res[1].exists ? res[1].data() : null;
    state.prices = res[2].exists ? res[2].data() : null;
    state.stocks = res[3].exists ? res[3].data() : null;
    state.orders = [];
    res[4].forEach(function (d) { state.orders.push(Object.assign({ id: d.id }, d.data())); });
    state.slotDocs = {};
    res[5].forEach(function (d) { state.slotDocs[d.id] = d.data(); });

    renderAll();
  }

  function renderAll() {
    renderSlotsTab();
    renderLayoutTab();
    renderBlockedTab();
    renderInvTab();
    renderReportTab();
    var n = state.orders.length;
    var badge = ' — レイアウト:' + (state.layout ? '設定済' : '未') +
      ' / 時間帯:' + ((state.config && state.config.slots || []).length) + '枠' +
      ' / 予約:' + n + '件';
    $('.app-header__title').textContent = '稲稜祭 予約システム — 管理' + badge;
  }

  // ==================================================================
  // 8.1 対象日の切り替え / 複製
  // ==================================================================
  function subscribeActiveDate() {
    var unsub = window.activeDateRef().onSnapshot(function (snap) {
      var d = snap.exists ? snap.data().date : null;
      var node = $('#active-date');
      node.textContent = d || '未設定';
      node.classList.toggle('is-unset', !d);
    }, function (err) {
      console.error('activeDate 購読エラー', err);
    });
    window.addEventListener('beforeunload', function () { unsub(); });
  }

  async function setActiveDate() {
    var d = workingDate();
    if (!isDate(d)) { showMsg($('#day-msg'), '日付を選択してください。', 'error'); return; }
    if (!window.confirm('受付画面が対象とする日付が「' + d + '」に変わります。\n' +
      '前日までに全設定を仕込み、当日朝に1回だけ行う操作です。\nよろしいですか？')) return;
    await window.activeDateRef().set({ date: d, updatedAt: ts() }, { merge: true });
    showMsg($('#day-msg'), '受付の対象日を ' + d + ' に切り替えました。', 'ok');
  }

  async function duplicateFrom() {
    var src = $('#dup-from').value;
    var dst = workingDate();
    if (!isDate(src)) { showMsg($('#day-msg'), '複製元の日付を選択してください。', 'error'); return; }
    if (!isDate(dst)) { showMsg($('#day-msg'), '複製先（編集する日付）を選択してください。', 'error'); return; }
    if (src === dst) { showMsg($('#day-msg'), '複製元と複製先が同じです。', 'error'); return; }

    var srcRes = await Promise.all([
      window.layoutRef(src).get(), window.configRef(src).get(), window.pricesRef(src).get(),
    ]);
    var sLayout = srcRes[0], sConfig = srcRes[1], sPrices = srcRes[2];
    if (!sLayout.exists && !sConfig.exists && !sPrices.exists) {
      showMsg($('#day-msg'), src + ' に複製できる設定（レイアウト・時間帯・価格）がありません。', 'error');
      return;
    }

    var willOverwrite = [];
    if (sLayout.exists && state.layout) willOverwrite.push('レイアウト');
    if (sConfig.exists && state.config) willOverwrite.push('時間帯');
    if (sPrices.exists && state.prices) willOverwrite.push('価格');

    var warn = src + ' の設定を ' + dst + ' に複製します（レイアウト・時間帯・価格）。';
    if (willOverwrite.length) warn += '\n' + dst + ' の既存の ' + willOverwrite.join('・') + ' は上書きされます。';
    if (state.orders.length) warn += '\n※ ' + dst + ' には既に予約が ' + state.orders.length + ' 件あります。';
    if (!window.confirm(warn + '\nよろしいですか？')) return;

    var batch = db.batch();
    if (sLayout.exists) batch.set(window.layoutRef(dst), Object.assign({}, sLayout.data(), { updatedAt: ts() }));
    if (sConfig.exists) batch.set(window.configRef(dst), Object.assign({}, sConfig.data(), { updatedAt: ts() }));
    if (sPrices.exists) batch.set(window.pricesRef(dst), Object.assign({}, sPrices.data()));
    await batch.commit();

    // 複製した時間帯ぶん、存在しない slots/{t} を空の seatMap で作成
    if (sConfig.exists && Array.isArray(sConfig.data().slots)) {
      var layoutForMap = sLayout.exists ? sLayout.data() : state.layout;
      var emptyMap = buildEmptySeatMap(layoutForMap);
      var b2 = db.batch();
      var made = 0;
      sConfig.data().slots.forEach(function (s) {
        if (!state.slotDocs[s]) {
          b2.set(window.slotRef(dst, s), { seatMap: emptyMap, disabled: [], updatedAt: ts() }, { merge: true });
          made++;
        }
      });
      if (made) await b2.commit();
    }

    showMsg($('#day-msg'), src + ' から設定を複製しました。', 'ok');
    await loadDay();
  }

  // ==================================================================
  // 8.2 時間帯の設定
  // ==================================================================
  function renderSlotsTab() {
    slotsDraft = ((state.config && state.config.slots) || []).slice();
    renderSlotList();
    hideMsg($('#slots-msg'));
  }

  function renderSlotList() {
    var box = $('#slot-list');
    box.innerHTML = '';
    if (!slotsDraft.length) {
      box.appendChild(el('p', { class: 'muted' }, '時間帯がありません。上で一括生成するか、下の欄から追加してください。'));
      return;
    }
    var counts = countOrdersBySlot(state.orders);
    slotsDraft.slice().sort().forEach(function (s) {
      var cnt = counts[s] && counts[s].予約 || 0;
      var chip = el('span', { class: 'chip' }, s + (cnt ? '（予約' + cnt + '）' : ''));
      var x = el('button', { class: 'chip__x', type: 'button', 'aria-label': s + ' を削除' }, '✕');
      x.addEventListener('click', function () {
        slotsDraft = slotsDraft.filter(function (v) { return v !== s; });
        renderSlotList();
      });
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }

  function generateSlots() {
    var gen = genSlots($('#slot-start').value, $('#slot-end').value, parseInt($('#slot-interval').value, 10));
    if (!gen || !gen.length) {
      showMsg($('#slots-msg'), '開始・終了・間隔を正しく入力してください（終了は開始以降）。', 'error');
      return;
    }
    if (slotsDraft.length && !window.confirm('現在の ' + slotsDraft.length + ' 枠を、生成した ' + gen.length + ' 枠で置き換えます。よろしいですか？')) return;
    slotsDraft = gen;
    renderSlotList();
    showMsg($('#slots-msg'), gen.length + ' 枠を生成しました。「時間帯を保存」で確定します。', 'info');
  }

  function addSlot() {
    var v = $('#slot-add').value;
    if (!TIME_RE.test(v)) { showMsg($('#slots-msg'), '追加する時刻を選んでください。', 'error'); return; }
    if (slotsDraft.indexOf(v) >= 0) { showMsg($('#slots-msg'), 'すでにある時間帯です: ' + v, 'error'); return; }
    slotsDraft.push(v);
    slotsDraft.sort();
    renderSlotList();
    hideMsg($('#slots-msg'));
  }

  async function saveSlots() {
    var date = workingDate();
    if (!isDate(date)) return;

    var next = slotsDraft.slice().sort();
    if (!next.length) { showMsg($('#slots-msg'), '時間帯が0件です。1枠以上設定してください。', 'error'); return; }

    var saved = (state.config && state.config.slots) || [];
    var removed = saved.filter(function (s) { return next.indexOf(s) < 0; });

    // 予約が入っている枠は削除拒否（件数を表示）
    var counts = countOrdersBySlot(state.orders);
    var blockedRemoval = removed.filter(function (s) { return (counts[s] && counts[s].予約) > 0; });
    if (blockedRemoval.length) {
      showMsg($('#slots-msg'),
        '予約が入っているため削除できない時間帯があります:\n・' +
        blockedRemoval.map(function (s) { return s + '（' + counts[s].予約 + '件）'; }).join('\n・') +
        '\n先に該当予約を取消してください。', 'error');
      return;
    }

    if (!window.confirm('時間帯を保存します（' + next.length + ' 枠）。' +
      (removed.length ? '\n削除される枠: ' + removed.join(', ') : '') + '\nよろしいですか？')) return;

    await window.configRef(date).set({ slots: next, updatedAt: ts() }, { merge: true });

    var emptyMap = buildEmptySeatMap(state.layout);
    var batch = db.batch();
    next.forEach(function (s) {
      if (!state.slotDocs[s]) {
        batch.set(window.slotRef(date, s), { seatMap: emptyMap, disabled: [], updatedAt: ts() }, { merge: true });
      }
    });
    removed.forEach(function (s) { batch.delete(window.slotRef(date, s)); });
    await batch.commit();

    showMsg($('#slots-msg'), '保存しました（' + next.length + ' 枠）。', 'ok');
    await loadDay();
  }

  // ==================================================================
  // 8.3 座席レイアウトの設定
  // ==================================================================
  function appendLabelInput(value, index) {
    var wrap = el('label', { class: 'field field--tiny' });
    wrap.appendChild(el('span', { class: 'field__label' }, '行 ' + (index + 1)));
    var inp = el('input', { class: 'input', type: 'text', maxlength: '12', value: value == null ? defaultLabel(index) : value });
    inp.addEventListener('input', renderLayoutPreview);
    wrap.appendChild(inp);
    $('#row-labels').appendChild(wrap);
  }

  function rowLabelInputs() {
    return Array.prototype.slice.call($('#row-labels').querySelectorAll('input'));
  }

  function syncRowLabelInputs(n) {
    var cur = rowLabelInputs().map(function (i) { return i.value; });
    $('#row-labels').innerHTML = '';
    if (!Number.isFinite(n) || n < 1) return;
    for (var i = 0; i < Math.min(n, 12); i++) appendLabelInput(cur[i], i);
    renderLayoutPreview();
  }

  function currentLayoutDraft() {
    return {
      rows: parseInt($('#layout-rows').value, 10),
      cols: parseInt($('#layout-cols').value, 10),
      rowLabels: rowLabelInputs().map(function (i) { return i.value.trim(); }),
      disabledAll: Array.from(layoutDisabledDraft),
    };
  }

  function renderLayoutTab() {
    var L = state.layout || window.seatConfig.DEFAULT_LAYOUT;
    $('#layout-rows').value = L.rows;
    $('#layout-cols').value = L.cols;
    layoutDisabledDraft = new Set(L.disabledAll || []);
    $('#row-labels').innerHTML = '';
    (L.rowLabels || []).forEach(function (lb, i) { appendLabelInput(lb, i); });
    renderLayoutPreview();
    hideMsg($('#layout-msg'));
  }

  function renderLayoutPreview() {
    var layout = currentLayoutDraft();
    renderSeatGrid($('#layout-preview'), {
      layout: layout,
      offSet: layoutDisabledDraft,
      permanentOff: new Set(),
      reserved: new Set(),
      onToggle: function (id) {
        if (layoutDisabledDraft.has(id)) layoutDisabledDraft.delete(id);
        else layoutDisabledDraft.add(id);
        renderLayoutPreview();
      },
    });
  }

  async function saveLayout() {
    var date = workingDate();
    if (!isDate(date)) return;

    var layout = currentLayoutDraft();
    // ラベル変更で消えた席IDを disabledAll から除く
    var validIds = new Set(window.buildSeatList(layout).map(function (s) { return s.id; }));
    layout.disabledAll = layout.disabledAll.filter(function (id) { return validIds.has(id); });

    var v = window.validateLayout(layout);
    if (!v.ok) {
      showMsg($('#layout-msg'), '保存できません:\n・' + v.errors.join('\n・'), 'error');
      return;
    }

    var orderCount = state.orders.filter(function (o) { return o.status === '予約'; }).length;
    if (orderCount > 0 && !window.confirm(
      'この日には予約が ' + orderCount + ' 件あります。\n' +
      '座席IDが変わると既存予約と整合しなくなります。続行しますか？')) return;
    if (!window.confirm('座席レイアウトを保存します。よろしいですか？')) return;

    await window.layoutRef(date).set({
      rows: layout.rows,
      cols: layout.cols,
      rowLabels: layout.rowLabels,
      disabledAll: layout.disabledAll,
      updatedAt: ts(),
    }, { merge: true });

    await reconcileSeatMaps(date, layout);

    showMsg($('#layout-msg'), '保存しました。', 'ok');
    await loadDay();
  }

  // 既存 slots/{t} の seatMap に、現在のレイアウトの全座席IDが載るよう補う。
  // 既存キー（予約済みを含む）は消さない・触らない。追加のみ。
  async function reconcileSeatMaps(date, layout) {
    var ids = window.buildSeatList(layout).map(function (s) { return s.id; });
    var snap = await window.dayRef(date).collection('slots').get();
    var batch = db.batch();
    var touched = 0;
    snap.forEach(function (d) {
      var seatMap = Object.assign({}, d.data().seatMap || {});
      var changed = false;
      ids.forEach(function (id) { if (!(id in seatMap)) { seatMap[id] = ''; changed = true; } });
      if (changed) { batch.set(d.ref, { seatMap: seatMap, updatedAt: ts() }, { merge: true }); touched++; }
    });
    if (touched) await batch.commit();
  }

  // ==================================================================
  // 8.4 時間帯別の販売停止席（+ 他の時間帯へのコピー）
  // ==================================================================
  function renderBlockedTab() {
    var sel = $('#blocked-slot');
    var slots = (state.config && state.config.slots) || [];
    var prev = sel.value;
    sel.innerHTML = '';
    if (!slots.length) {
      sel.appendChild(el('option', { value: '' }, '（時間帯が未設定）'));
      $('#blocked-preview').innerHTML = '';
      $('#blocked-preview').appendChild(el('p', { class: 'muted' }, '「時間帯」タブで枠を保存してください。'));
      $('#blocked-copy-list').innerHTML = '';
      hideMsg($('#blocked-msg'));
      return;
    }
    slots.forEach(function (s) { sel.appendChild(el('option', { value: s }, s)); });
    if (slots.indexOf(prev) >= 0) sel.value = prev;
    onBlockedSlotChange();
  }

  function onBlockedSlotChange() {
    var slot = $('#blocked-slot').value;
    var doc = state.slotDocs[slot] || {};
    blockedDisabledDraft = new Set(doc.disabled || []);
    renderBlockedPreview();
    renderBlockedCopyList();
    hideMsg($('#blocked-msg'));
  }

  function renderBlockedPreview() {
    var slot = $('#blocked-slot').value;
    var doc = state.slotDocs[slot] || {};
    renderSeatGrid($('#blocked-preview'), {
      layout: state.layout,
      offSet: blockedDisabledDraft,
      permanentOff: new Set((state.layout && state.layout.disabledAll) || []),
      reserved: occupiedSet(doc.seatMap),
      onToggle: function (id) {
        if (blockedDisabledDraft.has(id)) blockedDisabledDraft.delete(id);
        else blockedDisabledDraft.add(id);
        renderBlockedPreview();
      },
    });
  }

  function renderBlockedCopyList() {
    var box = $('#blocked-copy-list');
    box.innerHTML = '';
    var cur = $('#blocked-slot').value;
    var others = ((state.config && state.config.slots) || []).filter(function (s) { return s !== cur; });
    if (!others.length) {
      box.appendChild(el('p', { class: 'muted' }, '他に時間帯がありません。'));
      return;
    }
    var counts = countOrdersBySlot(state.orders);
    others.forEach(function (s) {
      var item = el('label', { class: 'checklist__item' });
      var cb = el('input', { type: 'checkbox', value: s });
      item.appendChild(cb);
      item.appendChild(document.createTextNode(' ' + s + (counts[s] && counts[s].予約 ? '（予約' + counts[s].予約 + '）' : '')));
      box.appendChild(item);
    });
  }

  function draftForCopy() {
    var permanent = new Set((state.layout && state.layout.disabledAll) || []);
    return Array.from(blockedDisabledDraft).filter(function (id) { return !permanent.has(id); });
  }

  async function saveBlocked() {
    var date = workingDate();
    var slot = $('#blocked-slot').value;
    if (!isDate(date) || !slot) return;

    var draft = draftForCopy();

    // 保存直前に seatMap を読み直し、予約席が含まれていないか検証
    var snap = await window.slotRef(date, slot).get();
    var seatMap = (snap.exists && snap.data().seatMap) || {};
    var conflicts = draft.filter(function (id) { return (seatMap[id] || '') !== ''; });
    if (conflicts.length) {
      showMsg($('#blocked-msg'),
        '次の席は予約が入っているため販売停止にできません:\n' + conflicts.join(', ') +
        '\n（他端末の予約が入った可能性があります。画面を再読込してください）', 'error');
      return;
    }

    await window.slotRef(date, slot).set({ disabled: draft, updatedAt: ts() }, { merge: true });
    showMsg($('#blocked-msg'), slot + ' の販売停止席を保存しました（' + draft.length + ' 席）。', 'ok');
    await loadDay();
  }

  async function copyBlocked() {
    var date = workingDate();
    if (!isDate(date)) return;
    var targets = Array.prototype.slice
      .call($('#blocked-copy-list').querySelectorAll('input:checked'))
      .map(function (i) { return i.value; });
    if (!targets.length) {
      showMsg($('#blocked-msg'), 'コピー先の時間帯を選んでください。', 'error');
      return;
    }
    var draft = draftForCopy();
    if (!window.confirm('現在編集中の停止席（' + draft.length + ' 席）を ' + targets.length + ' 枠へコピーします。\n' +
      '予約席を含む枠はスキップします。よろしいですか？')) return;

    var done = [], skipped = [];
    for (var k = 0; k < targets.length; k++) {
      var t = targets[k];
      var snap = await window.slotRef(date, t).get();
      var seatMap = (snap.exists && snap.data().seatMap) || {};
      var conflicts = draft.filter(function (id) { return (seatMap[id] || '') !== ''; });
      if (conflicts.length) { skipped.push({ slot: t, conflicts: conflicts }); continue; }
      await window.slotRef(date, t).set({ disabled: draft, updatedAt: ts() }, { merge: true });
      done.push(t);
    }

    var msg = done.length ? (done.length + ' 枠にコピーしました（' + done.join(', ') + '）。') : 'コピーできた枠はありません。';
    if (skipped.length) {
      msg += '\n予約席を含むためスキップ:\n・' +
        skipped.map(function (x) { return x.slot + '（' + x.conflicts.join('・') + '）'; }).join('\n・');
    }
    showMsg($('#blocked-msg'), msg, skipped.length ? 'warn' : 'ok');
    await loadDay();
  }

  // ==================================================================
  // 8.5 在庫・価格
  // ==================================================================
  function renderInvTab() {
    var s = state.stocks || {};
    var p = state.prices || {};
    $('#stock-main').value = s.main != null ? s.main : '';
    $('#stock-dry').value = s.dry != null ? s.dry : '';
    $('#price-main').value = p.main != null ? p.main : '';
    $('#price-dry').value = p.dry != null ? p.dry : '';

    hideMsg($('#inv-msg'));
  }

  async function saveInventory() {
    var date = workingDate();
    if (!isDate(date)) return;
    var sm = Number($('#stock-main').value);
    var sd = Number($('#stock-dry').value);
    var pm = Number($('#price-main').value);
    var pd = Number($('#price-dry').value);
    if ([sm, sd, pm, pd].some(function (n) { return !Number.isFinite(n) || n < 0; })) {
      showMsg($('#inv-msg'), '在庫・価格は 0 以上の数値で入力してください。', 'error');
      return;
    }
    if (!window.confirm('在庫・価格を保存します。\n在庫  主 ' + sm + ' / 干 ' + sd +
      '\n価格  主 ¥' + pm + ' / 干 ¥' + pd +
      '\n在庫は棚卸しとして絶対値で上書きされます。よろしいですか？')) return;

    await Promise.all([
      window.stocksRef(date).set({ main: sm, dry: sd }, { merge: true }),
      window.pricesRef(date).set({ main: pm, dry: pd }, { merge: true }),
    ]);
    showMsg($('#inv-msg'), '保存しました。', 'ok');
    await loadDay();
  }

  // ==================================================================
  // 8.6 データ初期化
  // ==================================================================
  async function resetDay() {
    var date = workingDate();
    if (!isDate(date)) return;
    if ($('#reset-confirm').value.trim() !== date) {
      showMsg($('#reset-msg'), '確認のため、対象日「' + date + '」を正確に入力してください。', 'error');
      return;
    }
    if (!window.confirm('「' + date + '」の予約・座席・設定（orders / slots / meta）をすべて削除します。\n' +
      'この操作は取り消せません。実行しますか？')) return;

    var cols = [
      window.ordersCol(date),
      window.dayRef(date).collection('slots'),
      window.dayRef(date).collection('meta'),
    ];
    var deleted = 0;
    for (var c = 0; c < cols.length; c++) {
      var snap = await cols[c].get();
      var batch = db.batch();
      var n = 0;
      for (var i = 0; i < snap.docs.length; i++) {
        batch.delete(snap.docs[i].ref);
        n++; deleted++;
        if (n === 400) { await batch.commit(); batch = db.batch(); n = 0; }
      }
      if (n) await batch.commit();
    }

    $('#reset-confirm').value = '';
    showMsg($('#reset-msg'), date + ' のデータを削除しました（' + deleted + ' 件）。', 'ok');
    await loadDay();
  }

  // ==================================================================
  // 9章 集計と出力
  //   集計対象は status === '予約' のみ（取消は売上に混ぜない）。
  //   全件をクライアントで取得済み（state.orders）なので JS で分類する。
  // ==================================================================
  function aggregate() {
    var orders = state.orders || [];
    var reserved = orders.filter(function (o) { return o.status === '予約'; });
    var canceled = orders.filter(function (o) { return o.status === '取消'; });
    var prices = state.prices || {};
    var pMain = Number(prices.main) || 0;
    var pDry = Number(prices.dry) || 0;

    function sum(arr, f) {
      return arr.reduce(function (a, o) { return a + (Number(f(o)) || 0); }, 0);
    }
    var qMain = function (o) { return o.items && o.items.main; };
    var qDry = function (o) { return o.items && o.items.dry; };

    var mainQty = sum(reserved, qMain);
    var dryQty = sum(reserved, qDry);
    var mainAmt = mainQty * pMain;
    var dryAmt = dryQty * pDry;
    var salesTotal = mainAmt + dryAmt; // 券種別の金額合計 ＝ 総売上（精算シートで一致）
    var canceledAmt = sum(canceled, function (o) { return o.total; });

    var slots = ((state.config && state.config.slots) || []).slice();
    var seatList = state.layout ? window.buildSeatList(state.layout) : null;
    var bySlot = slots.map(function (t) {
      var rs = reserved.filter(function (o) { return o.slot === t; });
      var m = sum(rs, qMain);
      var d = sum(rs, qDry);
      var remain = seatList
        ? window.availableSeats(seatList, state.slotDocs[t] || {}).length
        : null;
      return {
        slot: t,
        seats: sum(rs, function (o) { return o.qty; }),
        main: m, dry: d,
        sales: m * pMain + d * pDry,
        remain: remain,
      };
    });

    return {
      reservedCount: reserved.length,
      seatsSold: sum(reserved, function (o) { return o.qty; }),
      salesTotal: salesTotal,
      sumOrderTotal: sum(reserved, function (o) { return o.total; }),
      mainQty: mainQty, dryQty: dryQty, mainAmt: mainAmt, dryAmt: dryAmt,
      pMain: pMain, pDry: pDry,
      canceledCount: canceled.length, canceledAmt: canceledAmt,
      net: salesTotal - canceledAmt,
      bySlot: bySlot,
      orders: orders,
    };
  }

  function kpiCard(label, val) {
    var c = el('div', { class: 'kpicard' });
    c.appendChild(el('div', { class: 'kpicard__label' }, label));
    c.appendChild(el('div', { class: 'kpicard__val' }, val));
    return c;
  }
  function rptTable(headers, rows) {
    var t = el('table', { class: 'rpt' });
    var thead = el('thead');
    var htr = el('tr');
    headers.forEach(function (h) { htr.appendChild(el('th', {}, String(h))); });
    thead.appendChild(htr);
    t.appendChild(thead);
    var tb = el('tbody');
    rows.forEach(function (r) {
      var tr = el('tr');
      r.forEach(function (c) { tr.appendChild(el('td', {}, String(c))); });
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    return t;
  }

  function renderReportTab() {
    var box = $('#report-body');
    box.innerHTML = '';
    hideMsg($('#report-msg'));

    if (!state.orders.length) {
      box.appendChild(el('p', { class: 'muted' }, 'この日の予約データはまだありません。'));
      return;
    }

    var agg = aggregate();

    // KPI
    var kpi = el('div', { class: 'kpigrid' });
    kpi.appendChild(kpiCard('予約件数', agg.reservedCount + ' 組'));
    kpi.appendChild(kpiCard('販売席数', agg.seatsSold + ' 席'));
    kpi.appendChild(kpiCard('売上合計', fmtYen(agg.salesTotal)));
    box.appendChild(kpi);
    if (agg.salesTotal !== agg.sumOrderTotal) {
      box.appendChild(el('p', { class: 'muted' },
        '※ 予約明細（orders.total）の合計は ' + fmtYen(agg.sumOrderTotal) +
        '。価格変更の履歴により券種別集計と差が出ています。'));
    }

    // 券種別
    box.appendChild(el('h3', { class: 'h2' }, '券種別'));
    box.appendChild(rptTable(['券種', '数量', '単価', '金額'], [
      ['主菓子', agg.mainQty, fmtYen(agg.pMain), fmtYen(agg.mainAmt)],
      ['干菓子', agg.dryQty, fmtYen(agg.pDry), fmtYen(agg.dryAmt)],
      ['合計', agg.mainQty + agg.dryQty, '', fmtYen(agg.salesTotal)],
    ]));

    // 時間帯別 販売席数（div バー）
    box.appendChild(el('h3', { class: 'h2' }, '時間帯別 販売席数'));
    var maxSeats = Math.max.apply(null, agg.bySlot.map(function (b) { return b.seats; }).concat([1]));
    var bars = el('div', { class: 'bars' });
    agg.bySlot.forEach(function (b) {
      var row = el('div', { class: 'barrow' });
      row.appendChild(el('span', { class: 'barrow__label' }, b.slot));
      var track = el('div', { class: 'barrow__track' });
      var fill = el('div', { class: 'barrow__fill' });
      fill.style.setProperty('width', (b.seats / maxSeats * 100) + '%');
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(el('span', { class: 'barrow__val' }, String(b.seats)));
      bars.appendChild(row);
    });
    box.appendChild(bars);

    // 時間帯別（席・残席・券種）
    box.appendChild(el('h3', { class: 'h2' }, '時間帯別（席・券種）'));
    box.appendChild(rptTable(['時間帯', '販売席数', '残席数', '主菓子', '干菓子', '売上'],
      agg.bySlot.map(function (b) {
        return [b.slot, b.seats, (b.remain == null ? '—' : b.remain), b.main, b.dry, fmtYen(b.sales)];
      })));

    // 取消
    box.appendChild(el('h3', { class: 'h2' }, '取消（返金額の確認用）'));
    box.appendChild(rptTable(['件数', '金額'],
      [[agg.canceledCount + ' 件', fmtYen(agg.canceledAmt)]]));
  }

  // ---- Excel / CSV 出力（設計書 9.2） ----
  function ordersForExport(agg) {
    return agg.orders.slice().sort(function (a, b) {
      return tsMillis(a.createdAt) - tsMillis(b.createdAt);
    });
  }
  function buildSheets(agg) {
    var s1 = [['日時', '時間帯', '座席', '主菓子数', '干菓子数', '合計人数', '金額', '状態']];
    ordersForExport(agg).forEach(function (o) {
      s1.push([
        fmtDateTime(o.createdAt),
        o.slot || '',
        (o.seats || []).join(' '),
        (o.items && o.items.main) || 0,
        (o.items && o.items.dry) || 0,
        o.qty || 0,
        o.total || 0,
        o.status || '',
      ]);
    });

    var s2 = [['時間帯', '販売席数', '主菓子数', '干菓子数', '売上']];
    agg.bySlot.forEach(function (b) { s2.push([b.slot, b.seats, b.main, b.dry, b.sales]); });
    s2.push(['合計', agg.seatsSold, agg.mainQty, agg.dryQty, agg.salesTotal]);

    var s3 = [
      ['券種', '販売数', '単価', '金額'],
      ['主菓子', agg.mainQty, agg.pMain, agg.mainAmt],
      ['干菓子', agg.dryQty, agg.pDry, agg.dryAmt],
      [],
      ['総売上', '', '', agg.salesTotal],
      ['取消額（返金）', agg.canceledCount + '件', '', -agg.canceledAmt],
      ['差引', '', '', agg.net],
    ];
    return { s1: s1, s2: s2, s3: s3 };
  }

  function exportXlsx() {
    var date = workingDate();
    if (!isDate(date)) return;
    if (!window.XLSX) {
      showMsg($('#report-msg'), 'Excel ライブラリ（SheetJS）を読み込めませんでした。通信環境を確認して再読み込みしてください。', 'error');
      return;
    }
    if (!state.orders.length) {
      showMsg($('#report-msg'), 'この日の予約データがありません。', 'error');
      return;
    }
    var sh = buildSheets(aggregate());
    var wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(sh.s1), '予約一覧');
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(sh.s2), '時間帯別集計');
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(sh.s3), '精算');
    window.XLSX.writeFile(wb, 'toryosai_' + date + '.xlsx');
    showMsg($('#report-msg'), 'toryosai_' + date + '.xlsx を出力しました（3シート）。', 'ok');
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportCsv() {
    var date = workingDate();
    if (!isDate(date)) return;
    if (!state.orders.length) {
      showMsg($('#report-msg'), 'この日の予約データがありません。', 'error');
      return;
    }
    var agg = aggregate();
    var rows = [['日時', '時間帯', '座席', '主菓子数', '干菓子数', '合計人数', '金額', '状態']];
    ordersForExport(agg).forEach(function (o) {
      rows.push([
        fmtDateTime(o.createdAt), o.slot || '', (o.seats || []).join(' '),
        (o.items && o.items.main) || 0, (o.items && o.items.dry) || 0,
        o.qty || 0, o.total || 0, o.status || '',
      ]);
    });
    // 先頭に BOM (U+FEFF) を付ける（Excel での文字化け防止）
    var csv = BOM + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', 'toryosai_' + date + '.csv');
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    showMsg($('#report-msg'), 'toryosai_' + date + '.csv を出力しました（BOM付き）。', 'ok');
  }

  // ==================================================================
  // 座席グリッド描画（レイアウトプレビュー / 停止席プレビュー 共通）
  //   opts: { layout, offSet:Set, permanentOff:Set, reserved:Set, onToggle:fn }
  //   状態の優先度: permanentOff > reserved > offSet(クリックで解除可) > available
  // ==================================================================
  function renderSeatGrid(wrap, opts) {
    var layout = opts.layout;
    wrap.innerHTML = '';
    if (!layout || !Array.isArray(layout.rowLabels) || !layout.rowLabels.length ||
        !Number.isFinite(layout.cols) || layout.cols < 1) {
      wrap.appendChild(el('p', { class: 'muted' }, '座席レイアウトが未設定です。「レイアウト」タブで保存してください。'));
      return;
    }

    var grid = el('div', { class: 'seatgrid' });
    grid.style.setProperty('--cols', String(layout.cols));
    grid.appendChild(el('span', { class: 'seatgrid__corner' }));
    for (var c = 1; c <= layout.cols; c++) {
      grid.appendChild(el('span', { class: 'seatgrid__colnum' }, String(c)));
    }

    var seatList = window.buildSeatList(layout);
    var byRow = {};
    seatList.forEach(function (s) { (byRow[s.row] = byRow[s.row] || []).push(s); });

    layout.rowLabels.forEach(function (label, r) {
      grid.appendChild(el('span', { class: 'seatgrid__rowlabel' }, label));
      (byRow[r] || []).forEach(function (s) {
        var b = el('button', { class: 'seat', type: 'button', title: s.id }, String(s.colNumber));
        var st;
        if (opts.permanentOff.has(s.id)) st = 'perm';
        else if (opts.reserved.has(s.id)) st = 'reserved';
        else if (opts.offSet.has(s.id)) st = 'off';
        else st = 'available';

        if (st === 'perm') { b.classList.add('seat--blocked', 'seat--perm'); b.disabled = true; }
        else if (st === 'reserved') { b.classList.add('seat--reserved'); b.disabled = true; }
        else if (st === 'off') { b.classList.add('seat--blocked'); }
        else { b.classList.add('seat--available'); }

        if ((st === 'available' || st === 'off') && opts.onToggle) {
          b.addEventListener('click', function () { opts.onToggle(s.id); });
        } else if (st === 'available' || st === 'off') {
          b.disabled = true;
        }
        grid.appendChild(b);
      });
    });

    wrap.appendChild(grid);
  }

  // ==================================================================
  // タブ切り替え + 配線
  // ==================================================================
  function showTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.tabbar__btn'), function (b) {
      b.setAttribute('aria-selected', String(b.dataset.tab === name));
    });
    Array.prototype.forEach.call(document.querySelectorAll('.panel'), function (p) {
      p.hidden = p.dataset.panel !== name;
    });
  }

  function wire() {
    Array.prototype.forEach.call(document.querySelectorAll('.tabbar__btn'), function (b) {
      b.addEventListener('click', function () { showTab(b.dataset.tab); });
    });

    $('#working-date').addEventListener('change', function () { loadDay(); });

    $('#btn-set-active').addEventListener('click', function (e) { guard(e.currentTarget, setActiveDate); });
    $('#btn-set-active-2').addEventListener('click', function (e) { guard(e.currentTarget, setActiveDate); });
    $('#btn-duplicate').addEventListener('click', function (e) { guard(e.currentTarget, duplicateFrom); });

    $('#btn-slots-gen').addEventListener('click', generateSlots);
    $('#btn-slot-add').addEventListener('click', addSlot);
    $('#btn-slots-save').addEventListener('click', function (e) { guard(e.currentTarget, saveSlots); });

    $('#layout-rows').addEventListener('change', function () {
      syncRowLabelInputs(parseInt($('#layout-rows').value, 10));
    });
    $('#layout-cols').addEventListener('change', renderLayoutPreview);
    $('#btn-labels-reset').addEventListener('click', function () {
      var n = parseInt($('#layout-rows').value, 10) || 0;
      $('#row-labels').innerHTML = '';
      for (var i = 0; i < Math.min(n, 12); i++) appendLabelInput(defaultLabel(i), i);
      renderLayoutPreview();
    });
    $('#btn-layout-save').addEventListener('click', function (e) { guard(e.currentTarget, saveLayout); });

    $('#blocked-slot').addEventListener('change', onBlockedSlotChange);
    $('#btn-blocked-copy').addEventListener('click', function (e) { guard(e.currentTarget, copyBlocked); });
    $('#btn-blocked-save').addEventListener('click', function (e) { guard(e.currentTarget, saveBlocked); });

    $('#btn-inv-save').addEventListener('click', function (e) { guard(e.currentTarget, saveInventory); });

    $('#btn-export-xlsx').addEventListener('click', function (e) { guard(e.currentTarget, exportXlsx); });
    $('#btn-export-csv').addEventListener('click', function (e) { guard(e.currentTarget, exportCsv); });

    $('#btn-reset').addEventListener('click', function (e) { guard(e.currentTarget, resetDay); });
  }

  async function init() {
    wire();
    showTab('day');

    var initialDate = todayISO();
    try {
      var s = await window.activeDateRef().get();
      if (s.exists && isDate(s.data().date)) initialDate = s.data().date;
    } catch (e) { /* 未設定でも続行 */ }
    $('#working-date').value = initialDate;

    subscribeActiveDate();
    await loadDay();
  }

  init();
})();
