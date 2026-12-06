/* suggest.js
 * 座席サジェストのアルゴリズム（設計書 5章）。純粋関数。Firestore に依存させない。
 *
 * suggestSeats(availableIds, seatList, n)
 *   → [{ seats: string[], rank: 1|2|3, contiguous: boolean }, ...]  上位4件まで
 *
 * 優先順位:
 *   rank 1: 同一行に連続する n 席（行は rowLabels 順、行内は列番号の小さい順）
 *   rank 2: 行をまたいで連続する n 席（「行順→列順」の1次元列で連続。またぐ回数が少ない順）
 *   rank 3: 空席を行順・列順に先頭から n 席（contiguous: false）
 *
 * ・同一の座席集合は重複させない。
 * ・空席が n 未満なら空配列を返す。
 *
 * 公開するグローバル: window.suggestSeats（+ window.suggest.suggestSeats）
 */
(function () {
  'use strict';

  // 座席集合の一意キー（順不同で同一視）
  function keyOf(seats) {
    return seats.slice().sort().join('\u0000');
  }

  function suggestSeats(availableIds, seatList, n) {
    var out = [];
    if (!Array.isArray(availableIds) || !Array.isArray(seatList)) return out;
    if (!Number.isInteger(n) || n < 1) return out;

    // seatList を「行順→列順」の1次元列として扱う（buildSeatList の返り順がそのまま）。
    var order = [];              // 座席IDの1次元列
    var info = Object.create(null); // id -> { row, colNumber, seq }
    for (var i = 0; i < seatList.length; i++) {
      var s = seatList[i];
      order.push(s.id);
      info[s.id] = { row: s.row, colNumber: s.colNumber, seq: i };
    }

    // 販売可能集合（seatList に存在するものだけ、重複除去、列順は order に従う）
    var availSet = Object.create(null);
    var availCount = 0;
    for (var a = 0; a < availableIds.length; a++) {
      var id = availableIds[a];
      if (info[id] && !availSet[id]) { availSet[id] = true; availCount++; }
    }
    if (availCount < n) return out;

    var seen = Object.create(null);
    function add(seats, rank, contiguous) {
      var k = keyOf(seats);
      if (seen[k]) return;
      seen[k] = true;
      out.push({ seats: seats.slice(), rank: rank, contiguous: contiguous });
    }

    // ---- rank 1: 同一行に連続する n 席 --------------------------------
    // 行ごとに、販売可能席を列番号順に並べ、列番号が連続する run を切り出す。
    // run が n 席以上なら、その中の長さ n の窓すべてを候補にする。
    var rowsOrder = [];
    var rows = Object.create(null);
    for (var j = 0; j < order.length; j++) {
      var jid = order[j];
      if (!availSet[jid]) continue;
      var rr = info[jid].row;
      if (!rows[rr]) { rows[rr] = []; rowsOrder.push(rr); }
      rows[rr].push({ id: jid, colNumber: info[jid].colNumber });
    }

    var perRowWindows = []; // 行順に、各行の窓（id配列）のリスト
    for (var r = 0; r < rowsOrder.length; r++) {
      var cells = rows[rowsOrder[r]].slice().sort(function (x, y) { return x.colNumber - y.colNumber; });
      var windows = [];
      var run = [];
      for (var c = 0; c <= cells.length; c++) {
        var cont = c < cells.length &&
          (run.length === 0 || cells[c].colNumber === run[run.length - 1].colNumber + 1);
        if (cont) {
          run.push(cells[c]);
        } else {
          if (run.length >= n) {
            for (var w = 0; w + n <= run.length; w++) {
              windows.push(run.slice(w, w + n).map(function (o) { return o.id; }));
            }
          }
          run = c < cells.length ? [cells[c]] : [];
        }
      }
      perRowWindows.push(windows);
    }

    // pass A: 各行の先頭の窓（行をまたいだ多様性を優先）
    for (var pa = 0; pa < perRowWindows.length && out.length < 4; pa++) {
      if (perRowWindows[pa].length) add(perRowWindows[pa][0], 1, true);
    }
    // pass B: 残りの窓
    for (var pb = 0; pb < perRowWindows.length && out.length < 4; pb++) {
      for (var wb = 1; wb < perRowWindows[pb].length && out.length < 4; wb++) {
        add(perRowWindows[pb][wb], 1, true);
      }
    }

    // ---- rank 2: 行をまたいで連続する n 席 --------------------------
    // 1次元列 order の中で、長さ n の窓がすべて販売可能なものを集める。
    // 窓内での行インデックスの変化回数（またぐ回数）が少ない順に採用する。
    if (out.length < 4) {
      var cand2 = [];
      for (var p = 0; p + n <= order.length; p++) {
        var ok = true;
        for (var q = 0; q < n; q++) {
          if (!availSet[order[p + q]]) { ok = false; break; }
        }
        if (!ok) continue;
        var crossings = 0;
        for (var q2 = 1; q2 < n; q2++) {
          if (info[order[p + q2]].row !== info[order[p + q2 - 1]].row) crossings++;
        }
        cand2.push({ seats: order.slice(p, p + n), crossings: crossings, at: p });
      }
      cand2.sort(function (u, v) { return (u.crossings - v.crossings) || (u.at - v.at); });
      for (var d = 0; d < cand2.length && out.length < 4; d++) {
        add(cand2[d].seats, 2, true);
      }
    }

    // ---- rank 3: 空席を行順・列順に先頭から n 席 -------------------
    if (out.length < 4) {
      var firstN = [];
      for (var e = 0; e < order.length && firstN.length < n; e++) {
        if (availSet[order[e]]) firstN.push(order[e]);
      }
      if (firstN.length === n) add(firstN, 3, false);
    }

    return out.slice(0, 4);
  }

  window.suggestSeats = suggestSeats;
  window.suggest = { suggestSeats: suggestSeats };
})();
