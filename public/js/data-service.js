/* data-service.js
 * Firestore への読み書き・トランザクション（設計書 7章）。
 *
 * 依存（読み込み順）: firebase-init.js → seat-config.js → suggest.js → data-service.js
 *   window.db, window.buildSeatList, window.availableSeats, window.suggestSeats, window.calcTotal
 *
 * 重要な制約:
 *  - runTransaction は「すべての読み取りを書き込みより前」に行う。書き込み後に tx.get() を呼ばない。
 *  - 対象日 (date) は必ず引数で受け取る。new Date() から日付キーを作らない。
 *  - cancelOrder / changeSeats は seatMap[seat] === orderId を確認してから席を解放する。
 *
 * 公開するグローバル:
 *   参照ヘルパ: dayRef, slotRef, ordersCol, stocksRef, pricesRef, configRef, layoutRef, activeDateRef
 *   トランザクション: createOrder, cancelOrder, changeSeats, changeItems
 *   まとめて: window.dataService
 */
(function () {
  'use strict';

  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function db() {
    if (!window.db) {
      throw new Error('data-service: firebase-init.js が読み込まれていません（window.db 未定義）。');
    }
    return window.db;
  }

  // ---- 参照ヘルパ（ここに集約する） ----------------------------------
  function dayRef(date) { return db().collection('days').doc(String(date)); }
  function slotRef(date, slot) { return dayRef(date).collection('slots').doc(String(slot)); }
  function ordersCol(date) { return dayRef(date).collection('orders'); }
  function stocksRef(date) { return dayRef(date).collection('meta').doc('stocks'); }
  function pricesRef(date) { return dayRef(date).collection('meta').doc('prices'); }
  function configRef(date) { return dayRef(date).collection('meta').doc('config'); }
  function layoutRef(date) { return dayRef(date).collection('meta').doc('layout'); }
  function activeDateRef() { return db().collection('config').doc('activeDate'); }

  // ---- 小ヘルパ -----------------------------------------------------
  function FieldValue() { return firebase.firestore.FieldValue; }
  function Timestamp() { return firebase.firestore.Timestamp; }
  function serverTs() { return FieldValue().serverTimestamp(); }

  // 種類を判別できるエラー。err.code / err.seats などで分岐する。
  //   例: { code: 'SEAT_TAKEN', seats: [...] }
  function svcError(code, extra) {
    var e = new Error((extra && extra.message) || code);
    e.code = code;
    if (extra) {
      Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    }
    return e;
  }

  function assertDate(date) {
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      throw svcError('BAD_DATE', { message: '対象日は "YYYY-MM-DD" 形式の文字列で指定してください: ' + date });
    }
  }

  function normItems(items) {
    return {
      main: Math.trunc(Number(items && items.main) || 0),
      dry: Math.trunc(Number(items && items.dry) || 0),
    };
  }

  function assertSeatArray(seats, field) {
    if (!Array.isArray(seats) || seats.length === 0) {
      throw svcError('EMPTY_ORDER', { message: field + ' が空です。' });
    }
    var seen = Object.create(null);
    for (var i = 0; i < seats.length; i++) {
      if (typeof seats[i] !== 'string' || seats[i] === '') {
        throw svcError('BAD_SEAT', { message: field + ' に不正な座席IDがあります: ' + JSON.stringify(seats[i]) });
      }
      if (seen[seats[i]]) {
        throw svcError('DUP_SEAT', { message: field + ' に同じ座席が重複しています: ' + seats[i] });
      }
      seen[seats[i]] = true;
    }
  }

  function newOrderId() { return db().collection('_').doc().id; }

  // ==================================================================
  // 7.1 予約の登録
  // ==================================================================
  // 1トランザクション分の処理。検証失敗時は svcError を投げる。
  function _createOnce(date, slot, seats, items, orderId) {
    return db().runTransaction(async function (tx) {
      // ---- 読み取り（すべて書き込みより前に） ----
      var slotSnap = await tx.get(slotRef(date, slot));
      var stockSnap = await tx.get(stocksRef(date));
      var priceSnap = await tx.get(pricesRef(date));
      var layoutSnap = await tx.get(layoutRef(date));

      if (!slotSnap.exists) {
        throw svcError('NO_SLOT', {
          message: 'slots/' + slot + ' が存在しません。管理画面で時間帯を作成してください。',
          slot: slot,
        });
      }
      if (!stockSnap.exists || !priceSnap.exists || !layoutSnap.exists) {
        throw svcError('NOT_CONFIGURED', {
          message: 'meta/stocks・meta/prices・meta/layout のいずれかが未設定です。',
        });
      }

      var slotDoc = slotSnap.data();
      var stocks = stockSnap.data();
      var prices = priceSnap.data();
      var layout = layoutSnap.data();
      var seatMap = slotDoc.seatMap || {};
      var disabled = slotDoc.disabled || [];
      var disabledAll = layout.disabledAll || [];

      // ---- 検証（設計書 7.1 の5項目） ----
      // 1. items.main + items.dry === seats.length （不変条件）
      if (items.main + items.dry !== seats.length) {
        throw svcError('ITEM_SEAT_MISMATCH', {
          message: 'items.main + items.dry (' + (items.main + items.dry) +
            ') が seats.length (' + seats.length + ') と一致しません。',
        });
      }
      // 2 & 3. 各 seat が disabledAll / slotDoc.disabled に含まれない
      var blocked = seats.filter(function (s) {
        return disabledAll.indexOf(s) >= 0 || disabled.indexOf(s) >= 0;
      });
      if (blocked.length) {
        throw svcError('BLOCKED', {
          message: '販売停止席が含まれています: ' + blocked.join(', '),
          seats: blocked,
        });
      }
      // 4. 各 seat の seatMap が空である
      var taken = seats.filter(function (s) { return (seatMap[s] || '') !== ''; });
      if (taken.length) {
        throw svcError('SEAT_TAKEN', {
          message: '既に確保されている席があります: ' + taken.join(', '),
          seats: taken,
        });
      }
      // 5. stocks.main >= items.main かつ stocks.dry >= items.dry
      var haveMain = Number(stocks.main) || 0;
      var haveDry = Number(stocks.dry) || 0;
      if (haveMain < items.main || haveDry < items.dry) {
        throw svcError('OUT_OF_STOCK', {
          message: '在庫が不足しています。',
          need: { main: items.main, dry: items.dry },
          have: { main: haveMain, dry: haveDry },
        });
      }

      var total = window.calcTotal(items, {
        main: Number(prices.main) || 0,
        dry: Number(prices.dry) || 0,
      });
      var qty = seats.length;

      // ---- 書き込み ----
      var nextSeatMap = Object.assign({}, seatMap);
      seats.forEach(function (s) { nextSeatMap[s] = orderId; });
      tx.set(slotRef(date, slot), { seatMap: nextSeatMap, updatedAt: serverTs() }, { merge: true });

      tx.set(ordersCol(date).doc(orderId), {
        slot: slot,
        seats: seats.slice(),
        items: { main: items.main, dry: items.dry },
        qty: qty,
        total: total,
        status: '予約',
        createdAt: serverTs(),
        canceledAt: null,
        history: [],
      });

      tx.update(stocksRef(date), {
        main: haveMain - items.main,
        dry: haveDry - items.dry,
      });

      return {
        orderId: orderId,
        slot: slot,
        seats: seats.slice(),
        items: { main: items.main, dry: items.dry },
        qty: qty,
        total: total,
      };
    });
  }

  // 最新の slots を読み直して自動選択の候補を再計算する（リトライ用）。
  // 返り値: n 席の座席ID配列 / 席が足りなければ null
  async function _recomputeAutoSeats(date, slot, n) {
    var layoutSnap = await layoutRef(date).get();
    var slotSnap = await slotRef(date, slot).get();
    if (!layoutSnap.exists || !slotSnap.exists) return null;
    var seatList = window.buildSeatList(layoutSnap.data());
    var avail = window.availableSeats(seatList, slotSnap.data());
    var cands = window.suggestSeats(avail, seatList, n);
    if (!cands.length) return null;
    return cands[0].seats.slice();
  }

  // createOrder(date, slot, seats, items, isAutoSelected)
  //  - isAutoSelected=true で SEAT_TAKEN のときのみ、候補を組み直して最大3回まで自動リトライ。
  //  - 手動指定(false)はリトライせず、埋まった席IDを含むエラーを返す。
  //  - 在庫不足(OUT_OF_STOCK)・その他はリトライしない。
  async function createOrder(date, slot, seats, items, isAutoSelected) {
    assertDate(date);
    if (typeof slot !== 'string' || !slot) {
      throw svcError('BAD_SLOT', { message: 'slot は "HH:MM" 形式の文字列で指定してください。' });
    }
    assertSeatArray(seats, 'seats');
    var it = normItems(items);
    if (it.main < 0 || it.dry < 0) {
      throw svcError('BAD_ITEMS', { message: 'items に負数は指定できません。' });
    }
    if (it.main + it.dry !== seats.length) {
      throw svcError('ITEM_SEAT_MISMATCH', {
        message: 'items.main + items.dry (' + (it.main + it.dry) +
          ') が seats.length (' + seats.length + ') と一致しません。',
      });
    }

    var orderId = newOrderId();
    var auto = !!isAutoSelected;
    var maxAttempts = auto ? 4 : 1; // 初回 + 最大3回リトライ
    var curSeats = seats.slice();
    var attempt = 0;

    while (true) {
      attempt++;
      try {
        return await _createOnce(date, slot, curSeats, it, orderId);
      } catch (err) {
        var isSeatTaken = err && err.code === 'SEAT_TAKEN';
        if (isSeatTaken && auto && attempt < maxAttempts) {
          var next = await _recomputeAutoSeats(date, slot, it.main + it.dry);
          if (!next || next.length !== curSeats.length) {
            throw svcError('SEAT_TAKEN', {
              message: '空席が不足しているため自動で席を組み直せませんでした。',
              seats: (err && err.seats) || [],
              exhausted: true,
            });
          }
          curSeats = next;
          continue;
        }
        throw err;
      }
    }
  }

  // ==================================================================
  // 7.3 取消
  // ==================================================================
  async function cancelOrder(date, orderId) {
    assertDate(date);
    if (!orderId) throw svcError('BAD_ORDER_ID', { message: 'orderId を指定してください。' });

    return db().runTransaction(async function (tx) {
      // ---- 読み取り ----
      var orderSnap = await tx.get(ordersCol(date).doc(orderId));
      if (!orderSnap.exists) {
        throw svcError('NOT_FOUND', { message: 'orders/' + orderId + ' が見つかりません。' });
      }
      var order = orderSnap.data();
      var theSlotRef = slotRef(date, order.slot);
      var slotSnap = await tx.get(theSlotRef);
      var stockSnap = await tx.get(stocksRef(date));

      // 冪等: すでに取消済みなら何もしない
      if (order.status !== '予約') {
        return { orderId: orderId, status: order.status, noop: true, released: [] };
      }

      var items = order.items || { main: 0, dry: 0 };
      var released = [];

      // ---- 書き込み ----
      // seatMap[seat] === orderId の席のみを空文字に戻す（他の予約の席を消さない）
      if (slotSnap.exists) {
        var seatMap = slotSnap.data().seatMap || {};
        var nextSeatMap = Object.assign({}, seatMap);
        (order.seats || []).forEach(function (s) {
          if (nextSeatMap[s] === orderId) {
            nextSeatMap[s] = '';
            released.push(s);
          }
        });
        tx.set(theSlotRef, { seatMap: nextSeatMap, updatedAt: serverTs() }, { merge: true });
      }

      if (stockSnap.exists) {
        var st = stockSnap.data();
        tx.update(stocksRef(date), {
          main: (Number(st.main) || 0) + (Number(items.main) || 0),
          dry: (Number(st.dry) || 0) + (Number(items.dry) || 0),
        });
      }

      tx.update(ordersCol(date).doc(orderId), {
        status: '取消',
        canceledAt: serverTs(),
      });

      return { orderId: orderId, status: '取消', released: released };
    });
  }

  // ==================================================================
  // 7.4 座席変更（同一時間帯内。席数は変えない）
  // ==================================================================
  async function changeSeats(date, orderId, newSeats) {
    assertDate(date);
    if (!orderId) throw svcError('BAD_ORDER_ID', { message: 'orderId を指定してください。' });
    assertSeatArray(newSeats, 'newSeats');

    return db().runTransaction(async function (tx) {
      // ---- 読み取り ----
      var orderSnap = await tx.get(ordersCol(date).doc(orderId));
      if (!orderSnap.exists) {
        throw svcError('NOT_FOUND', { message: 'orders/' + orderId + ' が見つかりません。' });
      }
      var order = orderSnap.data();
      var theSlotRef = slotRef(date, order.slot);
      var slotSnap = await tx.get(theSlotRef);
      var layoutSnap = await tx.get(layoutRef(date));

      if (!slotSnap.exists) {
        throw svcError('NO_SLOT', { message: 'slots/' + order.slot + ' が存在しません。' });
      }
      if (order.status !== '予約') {
        throw svcError('NOT_ACTIVE', { message: 'この予約は "' + order.status + '" 状態のため変更できません。' });
      }

      // ---- 検証 ----
      if (newSeats.length !== order.qty) {
        throw svcError('QTY_MISMATCH', {
          message: 'newSeats.length (' + newSeats.length + ') が qty (' + order.qty +
            ') と一致しません。人数変更は未対応です（取消して取り直す運用）。',
        });
      }

      var seatMap = slotSnap.data().seatMap || {};
      var disabled = slotSnap.data().disabled || [];
      var disabledAll = (layoutSnap.exists && layoutSnap.data().disabledAll) || [];

      var blocked = newSeats.filter(function (s) {
        return disabledAll.indexOf(s) >= 0 || disabled.indexOf(s) >= 0;
      });
      if (blocked.length) {
        throw svcError('BLOCKED', {
          message: '販売停止席が含まれています: ' + blocked.join(', '),
          seats: blocked,
        });
      }

      // seatMap が空、または自分自身の orderId のみ許容
      var taken = newSeats.filter(function (s) {
        var owner = seatMap[s] || '';
        return owner !== '' && owner !== orderId;
      });
      if (taken.length) {
        throw svcError('SEAT_TAKEN', {
          message: '既に確保されている席があります: ' + taken.join(', '),
          seats: taken,
        });
      }

      // ---- 書き込み ----
      var nextSeatMap = Object.assign({}, seatMap);
      // 旧座席のうち seatMap[seat] === orderId のものを空にする
      (order.seats || []).forEach(function (s) {
        if (nextSeatMap[s] === orderId) nextSeatMap[s] = '';
      });
      // 新座席に orderId を書く
      newSeats.forEach(function (s) { nextSeatMap[s] = orderId; });
      tx.set(theSlotRef, { seatMap: nextSeatMap, updatedAt: serverTs() }, { merge: true });

      tx.update(ordersCol(date).doc(orderId), {
        seats: newSeats.slice(),
        history: FieldValue().arrayUnion({
          action: '座席変更',
          before: { seats: (order.seats || []).slice() },
          after: { seats: newSeats.slice() },
          at: Timestamp().now(),
        }),
      });

      return { orderId: orderId, seats: newSeats.slice() };
    });
  }

  // ==================================================================
  // 7.5 券種変更（items の内訳を変更。合計人数は変えない）
  // ==================================================================
  async function changeItems(date, orderId, newItems) {
    assertDate(date);
    if (!orderId) throw svcError('BAD_ORDER_ID', { message: 'orderId を指定してください。' });
    var ni = normItems(newItems);
    if (ni.main < 0 || ni.dry < 0) {
      throw svcError('BAD_ITEMS', { message: 'newItems に負数は指定できません。' });
    }

    return db().runTransaction(async function (tx) {
      // ---- 読み取り ----
      var orderSnap = await tx.get(ordersCol(date).doc(orderId));
      if (!orderSnap.exists) {
        throw svcError('NOT_FOUND', { message: 'orders/' + orderId + ' が見つかりません。' });
      }
      var order = orderSnap.data();
      var stockSnap = await tx.get(stocksRef(date));
      var priceSnap = await tx.get(pricesRef(date));

      if (!stockSnap.exists || !priceSnap.exists) {
        throw svcError('NOT_CONFIGURED', { message: 'meta/stocks または meta/prices が未設定です。' });
      }
      if (order.status !== '予約') {
        throw svcError('NOT_ACTIVE', { message: 'この予約は "' + order.status + '" 状態のため変更できません。' });
      }

      // ---- 検証 ----
      if (ni.main + ni.dry !== order.qty) {
        throw svcError('QTY_MISMATCH', {
          message: 'newItems.main + newItems.dry (' + (ni.main + ni.dry) + ') が qty (' + order.qty +
            ') と一致しません。人数変更は未対応です。',
        });
      }

      var oldItems = order.items || { main: 0, dry: 0 };
      var oldMain = Number(oldItems.main) || 0;
      var oldDry = Number(oldItems.dry) || 0;
      var st = stockSnap.data();
      var stMain = Number(st.main) || 0;
      var stDry = Number(st.dry) || 0;

      // 旧内訳を戻したうえで新内訳を引けるか
      var haveMain = stMain + oldMain;
      var haveDry = stDry + oldDry;
      if (haveMain < ni.main || haveDry < ni.dry) {
        throw svcError('OUT_OF_STOCK', {
          message: '差分ぶんの在庫が不足しています。',
          have: { main: haveMain, dry: haveDry },
          need: { main: ni.main, dry: ni.dry },
        });
      }

      var prices = {
        main: Number(priceSnap.data().main) || 0,
        dry: Number(priceSnap.data().dry) || 0,
      };
      var total = window.calcTotal(ni, prices);

      // ---- 書き込み ----
      tx.update(stocksRef(date), {
        main: stMain + oldMain - ni.main,
        dry: stDry + oldDry - ni.dry,
      });
      tx.update(ordersCol(date).doc(orderId), {
        items: { main: ni.main, dry: ni.dry },
        total: total,
        history: FieldValue().arrayUnion({
          action: '券種変更',
          before: { items: { main: oldMain, dry: oldDry } },
          after: { items: { main: ni.main, dry: ni.dry } },
          at: Timestamp().now(),
        }),
      });

      return { orderId: orderId, items: { main: ni.main, dry: ni.dry }, total: total };
    });
  }

  // ---- 公開 -------------------------------------------------------
  var api = {
    dayRef: dayRef,
    slotRef: slotRef,
    ordersCol: ordersCol,
    stocksRef: stocksRef,
    pricesRef: pricesRef,
    configRef: configRef,
    layoutRef: layoutRef,
    activeDateRef: activeDateRef,
    createOrder: createOrder,
    cancelOrder: cancelOrder,
    changeSeats: changeSeats,
    changeItems: changeItems,
  };

  Object.keys(api).forEach(function (k) { window[k] = api[k]; });
  window.dataService = api;
})();
