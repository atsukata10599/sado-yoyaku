/* seat-config.js
 * 座席まわりの共通処理（設計書 4章）。
 * loadLayout を除いてすべて純粋関数。Firestore への依存を持ち込まない。
 *
 * 座席ID は `${rowLabel}-${列番号}` 形式（列番号は1始まり）。例: "A-1", "茣蓙-3"。
 * 既存の SEAT_ROWS / ALL_SEATS / "A1" 形式の座席IDは廃止。
 *
 * 公開するグローバル（個別 + まとめて window.seatConfig）:
 *   seatId, buildSeatList, validateLayout, availableSeats, seatState, calcTotal, loadLayout
 */
(function () {
  'use strict';

  var DEFAULT_LAYOUT = {
    rows: 8,
    cols: 6,
    rowLabels: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
    disabledAll: [],
  };

  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  // ---- 小ヘルパ ---------------------------------------------------------------

  function toSet(v) {
    if (v instanceof Set) return v;
    var s = new Set();
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) s.add(v[i]);
    }
    return s;
  }

  // ---- 座席ID生成 -----------------------------------------------------------
  // colIndex は 0 始まり。seatId('A', 0) === 'A-1'
  function seatId(rowLabel, colIndex) {
    return String(rowLabel) + '-' + (Number(colIndex) + 1);
  }

  // ---- layout → 座席オブジェクト配列 --------------------------------------
  // 返り値の各要素: { id, row, col, rowLabel, colNumber, disabledAll }
  //   row       … 行インデックス（0 始まり、rowLabels の順）
  //   col       … 列インデックス（0 始まり）
  //   colNumber … 列番号（1 始まり）
  //   disabledAll … この席が layout.disabledAll に含まれるか（boolean）
  // 走査順は「行順（rowLabels の先頭から）→ 列順（列番号の小さい順）」。
  function buildSeatList(layout) {
    layout = layout || {};
    var rowLabels = Array.isArray(layout.rowLabels) ? layout.rowLabels : [];
    var cols = Number(layout.cols) || 0;
    var disabledAll = toSet(layout.disabledAll || []);
    var list = [];
    for (var r = 0; r < rowLabels.length; r++) {
      for (var c = 0; c < cols; c++) {
        var id = seatId(rowLabels[r], c);
        list.push({
          id: id,
          row: r,
          col: c,
          rowLabel: rowLabels[r],
          colNumber: c + 1,
          disabledAll: disabledAll.has(id),
        });
      }
    }
    return list;
  }

  // ---- レイアウトの妥当性検証（管理画面の保存前に使う） ------------------
  // 返り値: { ok: boolean, errors: string[] }
  // 検証項目: rows/cols の範囲、rowLabels の長さ・重複・空文字
  function validateLayout(layout) {
    var errors = [];
    layout = layout || {};
    var rows = layout.rows;
    var cols = layout.cols;
    var rowLabels = layout.rowLabels;

    if (!Number.isInteger(rows) || rows < 1 || rows > 12) {
      errors.push('rows は 1〜12 の整数で指定してください（現在: ' + JSON.stringify(rows) + '）。');
    }
    if (!Number.isInteger(cols) || cols < 1 || cols > 10) {
      errors.push('cols は 1〜10 の整数で指定してください（現在: ' + JSON.stringify(cols) + '）。');
    }

    if (!Array.isArray(rowLabels)) {
      errors.push('rowLabels は配列で指定してください。');
    } else {
      if (Number.isInteger(rows) && rowLabels.length !== rows) {
        errors.push('rowLabels の長さ (' + rowLabels.length + ') が rows (' + rows + ') と一致しません。');
      }
      var seen = Object.create(null);
      for (var i = 0; i < rowLabels.length; i++) {
        var label = rowLabels[i];
        if (typeof label !== 'string' || label.trim() === '') {
          errors.push('rowLabels[' + i + '] が空です。空文字の行ラベルは使えません。');
          continue;
        }
        if (seen[label] !== undefined) {
          errors.push(
            '行ラベル "' + label + '" が重複しています（' + seen[label] + ' 行目と ' + (i + 1) + ' 行目）。' +
            '座席IDが衝突するため保存できません。'
          );
        } else {
          seen[label] = i + 1;
        }
      }
    }

    return { ok: errors.length === 0, errors: errors };
  }

  // ---- 販売可能な座席IDの配列（座席リスト順） ---------------------------
  // = 全座席 − layout.disabledAll − slotDoc.disabled − seatMap に予約IDが入っている席
  function availableSeats(seatList, slotDoc) {
    slotDoc = slotDoc || {};
    var seatMap = slotDoc.seatMap || {};
    var disabled = toSet(slotDoc.disabled || []);
    var out = [];
    for (var i = 0; i < seatList.length; i++) {
      var s = seatList[i];
      if (s.disabledAll) continue;
      if (disabled.has(s.id)) continue;
      if ((seatMap[s.id] || '') !== '') continue;
      out.push(s.id);
    }
    return out;
  }

  // ---- 座席の表示状態 -----------------------------------------------------
  // 返り値: 'available' | 'selected' | 'reserved' | 'blocked'
  // 優先度: blocked > reserved > selected > available
  //   （選択中の席が他端末に取られたら reserved を返す。設計書 6.5 の再組み立ての契機）
  // blocked は disabledAll と slotDoc.disabled の両方を含む。
  function seatState(seatId_, seatList, slotDoc, selectedIds) {
    slotDoc = slotDoc || {};
    var selected = toSet(selectedIds || []);
    var disabled = toSet(slotDoc.disabled || []);
    var seatMap = slotDoc.seatMap || {};

    var entry = null;
    for (var i = 0; i < seatList.length; i++) {
      if (seatList[i].id === seatId_) { entry = seatList[i]; break; }
    }

    var isBlocked = (entry && entry.disabledAll) || disabled.has(seatId_);
    if (isBlocked) return 'blocked';
    if ((seatMap[seatId_] || '') !== '') return 'reserved';
    if (selected.has(seatId_)) return 'selected';
    return 'available';
  }

  // ---- 料金計算 ---------------------------------------------------------
  function calcTotal(items, prices) {
    items = items || {};
    prices = prices || {};
    var main = (Number(items.main) || 0) * (Number(prices.main) || 0);
    var dry = (Number(items.dry) || 0) * (Number(prices.dry) || 0);
    return main + dry;
  }

  // ---- loadLayout（唯一 Firestore を読む関数） -------------------------
  // days/{date}/meta/layout を読む。未作成ならデフォルトを書き込んで返す。
  // date は必ず引数で受け取る（YYYY-MM-DD）。端末の時計から作らない。
  async function loadLayout(date) {
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      throw new Error('loadLayout: 対象日は "YYYY-MM-DD" 形式の文字列で指定してください: ' + date);
    }
    if (!window.db) {
      throw new Error('loadLayout: firebase-init.js が読み込まれていません（window.db 未定義）。');
    }
    var ref = window.db
      .collection('days').doc(date)
      .collection('meta').doc('layout');

    var snap = await ref.get();
    if (snap.exists) return snap.data();

    var def = {
      rows: DEFAULT_LAYOUT.rows,
      cols: DEFAULT_LAYOUT.cols,
      rowLabels: DEFAULT_LAYOUT.rowLabels.slice(),
      disabledAll: [],
    };
    await ref.set(
      Object.assign({}, def, {
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      })
    );
    return def;
  }

  // ---- 公開 -----------------------------------------------------------
  var api = {
    seatId: seatId,
    buildSeatList: buildSeatList,
    validateLayout: validateLayout,
    availableSeats: availableSeats,
    seatState: seatState,
    calcTotal: calcTotal,
    loadLayout: loadLayout,
    DEFAULT_LAYOUT: DEFAULT_LAYOUT,
  };

  window.seatId = seatId;
  window.buildSeatList = buildSeatList;
  window.validateLayout = validateLayout;
  window.availableSeats = availableSeats;
  window.seatState = seatState;
  window.calcTotal = calcTotal;
  window.loadLayout = loadLayout;
  window.seatConfig = api;
})();
