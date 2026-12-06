# 茶道部 稲稜祭 予約システム

稲稜祭（文化祭）茶道部企画の当日受付・予約システム。Firebase Hosting の静的サイト +
Firestore で動く。ビルド工程はなく、`public/` 以下をそのまま配信する。

詳細な仕様は [`稲稜祭予約システム設計書v1 (2).md`](./稲稜祭予約システム設計書v1%20(2).md) を参照。

## 構成

```
public/
  index.html                受付画面
  admin.html                管理画面（URL 直打ち運用）
  404.html
  css/style.css
  js/
    local-config.js         ★ Git 管理外。パスコードと Firebase 設定
    local-config.example.js   そのテンプレート
    firebase-init.js        Firebase 初期化 → window.db
    seat-config.js          座席レイアウトの共通処理
    suggest.js              連席サジェスト
    data-service.js         Firestore 参照とトランザクション
    reception.js            受付画面ロジック
    admin.js                管理画面ロジック
firestore.rules             Firestore セキュリティルール
firebase.json
.firebaserc                 ★ Git 管理外。デプロイ先プロジェクト
.firebaserc.example           そのテンプレート
```

JS はモジュールではなくグローバル公開方式なので、HTML での **読み込み順が意味を持つ**
（`local-config` → `firebase-init` → `seat-config` → `suggest` → `data-service` → 画面別）。

## セットアップ

★ の 2 ファイルはリポジトリに含めていない。clone 後に各自で作成する。

```bash
git clone <このリポジトリ>
cd sado-toryo

cp public/js/local-config.example.js public/js/local-config.js
cp .firebaserc.example .firebaserc
```

作成したら中身を実際の値に書き換える。

| ファイル | 書き換える内容 |
| --- | --- |
| `public/js/local-config.js` | `ADMIN_PASSCODE`（管理画面パスコード）と `FIREBASE_CONFIG`（Firebase コンソール → プロジェクトの設定 → マイアプリ（ウェブ）からコピー） |
| `.firebaserc` | デプロイ先の Firebase プロジェクト ID |

値は部内で別途共有する（リポジトリや Issue には書かない）。

作らないまま開くと、受付画面・管理画面とも Firebase 初期化で例外になり、
管理画面は「設定エラー」を表示する。

Firebase CLI も必要:

```bash
npm install -g firebase-tools
firebase login
```

## ローカル確認

```bash
firebase emulators:start --only hosting
```

`public/` を直接 `file://` で開くと Firestore に繋がらないので、必ず HTTP で配信する。

## デプロイ

```bash
firebase deploy --only hosting            # 画面のみ
firebase deploy --only firestore:rules    # ルールのみ
firebase deploy                           # 両方
```

`public/js/local-config.js` は Git 管理外だが、デプロイ対象には含まれる。

## セキュリティ上の注意

このシステムは**部内利用を前提に、認証を意図的に省いている**（設計書 1.3 / 14.7）。

- **管理画面のパスコードは本当の秘密ではない。** 静的サイトなので、デプロイ後は誰でも
  ブラウザから `js/local-config.js` を読める。部内の誤操作防止が目的。
- **Firestore ルールは `days/{date}/**` と `config/activeDate` への読み書きを全員に許可している**
  （`allow read, write: if true`）。Firebase Authentication を使わないため、プロジェクト ID を
  知っている人はアプリを経由せず直接 API で予約データを読み書き・削除できる。
  そのためプロジェクト ID をリポジトリに置かず `local-config.js` / `.firebaserc` に分けている。
- 配信中のサイトの URL を知っている人は JS から設定値を読めるため、**URL の共有範囲が
  実質的なアクセス制御**になる。恒久的に守りたい場合は Firebase Authentication を導入して
  ルールを締める必要がある。
- 実在の予約者情報（氏名・連絡先など）はリポジトリにコミットしない。
