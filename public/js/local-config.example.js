/* local-config.example.js — ローカル設定のテンプレート
 *
 * 使い方:
 *   このファイルを同じディレクトリに local-config.js という名前でコピーし、
 *   値を実際のものに書き換える。local-config.js は .gitignore 済みで、
 *   リポジトリには含まれない（Firebase Hosting へはデプロイされる）。
 *
 * 注意:
 *   静的サイトなので、デプロイ後は誰でもブラウザから js/local-config.js を
 *   閲覧できる。ここに置く値は「本当の秘密」にはならない。
 *   パスコードは部内の誤操作防止が目的（設計書 1.3 / 8章）。
 */

// 管理画面（admin.html）入室時に prompt() で要求されるパスコード。
window.ADMIN_PASSCODE = 'ここに管理画面パスコードを書く';

// Firebase コンソール → プロジェクトの設定 → マイアプリ（ウェブ）からコピーする。
window.FIREBASE_CONFIG = {
  apiKey: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT_ID.firebasestorage.app',
  messagingSenderId: '000000000000',
  appId: '1:000000000000:web:0000000000000000000000',
};
