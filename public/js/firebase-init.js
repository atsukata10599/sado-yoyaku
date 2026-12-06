/* firebase-init.js
 * Firebase の初期化。設定値（firebaseConfig）は Git 管理外の local-config.js から読む。
 * 前提: Firebase compat 版 10.12.5 を、このファイルより前に読み込んでおくこと。
 *   <script src="https://www.gstatic.com/firebasejs/10.12.5/firebase-app-compat.js"></script>
 *   <script src="https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore-compat.js"></script>
 *
 * 公開するグローバル:
 *   window.firebaseConfig … 設定オブジェクト（window.FIREBASE_CONFIG と同じ参照）
 *   window.db             … firebase.firestore() インスタンス
 */
(function () {
  'use strict';

  // プロジェクト設定はリポジトリに含めない。Git 管理外の public/js/local-config.js で
  // window.FIREBASE_CONFIG に設定する（local-config.example.js をコピーして作成）。
  var firebaseConfig = window.FIREBASE_CONFIG;

  if (!firebaseConfig || !firebaseConfig.projectId) {
    throw new Error(
      'public/js/local-config.js が読み込まれていないか、window.FIREBASE_CONFIG が未設定です。' +
      'local-config.example.js をコピーして local-config.js を作成してください。'
    );
  }

  if (typeof firebase === 'undefined' || !firebase.initializeApp) {
    throw new Error(
      'Firebase SDK (compat 10.12.5) が読み込まれていません。' +
      'firebase-init.js より前に firebase-app-compat.js / firebase-firestore-compat.js を読み込んでください。'
    );
  }

  if (!firebase.apps || !firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
  }

  var db = firebase.firestore();

  // ローカル永続化（複数タブ対応）。
  // 読み取り（座席図・在庫の表示）を回線断でも継続できるようにする。
  // 失敗（複数タブで既に有効 = 'failed-precondition' / 非対応ブラウザ = 'unimplemented'）は
  // 握りつぶして続行する。トランザクションは元々オンライン必須なのでここで止めない。
  try {
    var p = db.enablePersistence({ synchronizeTabs: true });
    if (p && typeof p.catch === 'function') {
      p.catch(function (err) {
        if (window.console && console.warn) {
          console.warn('[firebase-init] persistence 無効:', (err && err.code) || err);
        }
      });
    }
  } catch (err) {
    if (window.console && console.warn) {
      console.warn('[firebase-init] persistence 例外:', err);
    }
  }

  window.firebaseConfig = firebaseConfig;
  window.db = db;
})();
