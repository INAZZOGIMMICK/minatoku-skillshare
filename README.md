# 港区のできる人！（スキルシェア／習い事シェア掲示板）公開版

大阪市港区の区民同士がスキルや習い事をシェアする掲示板です。
**GitHub Pages（静的ホスティング）＋ Firebase（Firestore／Storage／Auth／Cloud Functions 2nd gen）** で稼働します。

- 投稿・編集・削除・削除申請・問い合わせはすべて Cloud Functions（サーバー側）経由
- 編集用パスコード／削除用パスキーは平文保存しません（SHA-256＋ソルトのハッシュ保存。削除用パスキーは管理人表示用に AES-256-GCM 暗号化も併用）
- 荒らし対策：セキュリティルール、サーバー側入力検証、レート制限（IPハッシュ）、ハニーポット、App Check（任意で有効化）
- Firebase 設定が未入力の間は、サンプル8件を表示する**デモモード**で画面だけ確認できます

## ファイル構成

```
index.html              トップページ
css/style.css           スタイル
js/app.js               画面ロジック（Firebase modular SDK を CDN から読み込み）
js/firebase-config.js   ★Firebase設定を貼る場所（＋管理人メール、App Check サイトキー）
js/samples.js           サンプル投稿8件（デモ表示用）
assets/hero.webp        メインイラスト
assets/samples/*.webp   サンプル投稿のサムネイル8枚
functions/index.js      Cloud Functions（投稿・削除・パスキー照合・管理人機能）
functions/package.json
firestore.rules         Firestore セキュリティルール
firestore.indexes.json  Firestore 複合インデックス
storage.rules           Storage セキュリティルール
firebase.json           Firebase CLI 設定
.firebaserc.example     プロジェクトID設定のひな形
```

## セットアップ手順

### 0. 前提：Blaze プラン（従量課金）が必要です

Cloud Functions 2nd gen のデプロイには **Blaze プラン**（クレジットカード登録）が必要です。
この掲示板の規模（投稿・閲覧が1日数百件程度）であれば、Firestore／Functions／Storage の
無料枠内に収まり、請求は月0円〜数百円程度に収まる見込みです（料金体系は変わることがあるため、
Firebase の料金ページで最新を確認してください）。
念のため、Google Cloud コンソールで**予算アラート**（例：月1,000円）を設定しておくと安心です。

### 1. Firebase プロジェクトの準備

1. [Firebase コンソール](https://console.firebase.google.com/) でプロジェクトを作成（既存プロジェクトでも可）
2. 左メニュー「構築 → Firestore Database」→ データベースを作成（**本番モード**、ロケーションは `asia-northeast1` 推奨）
3. 左メニュー「構築 → Storage」→ 開始（ロケーションは Firestore と同じ）
4. 左メニュー「構築 → Authentication」→ 開始 → ログイン方法で **Google** を有効化
5. Authentication → Settings → 承認済みドメインに、公開先ドメインを追加
   （GitHub Pages の場合は `inazzogimmick.github.io`。`localhost` は最初から入っています）
6. プロジェクトの設定（歯車）→「全般」→ マイアプリ → ウェブアプリ（`</>`）を追加し、
   表示される `firebaseConfig` の値をコピー

### 2. 設定値を貼る

`js/firebase-config.js` の `firebaseConfig` に、手順1-6でコピーした値を貼ります。

```js
export const firebaseConfig = {
  apiKey: "AIza...",              // ← ここに貼る
  authDomain: "xxxx.firebaseapp.com",
  projectId: "xxxx",
  storageBucket: "xxxx.appspot.com",
  messagingSenderId: "1234567890",
  appId: "1:1234567890:web:abcd...",
};
```

※ `apiKey` は秘密情報ではありません（ブラウザに公開される前提の識別子です）。
不正利用はセキュリティルールと App Check で防ぎます。

### 3. 管理人メールアドレスの確認

管理人として扱う Google アカウントのメールアドレスが、以下**4か所すべて**で一致しているか確認してください。
初期値は `empathy550@gmail.com` です。変更する場合は4か所とも書き換えます。

1. `js/firebase-config.js` の `ADMIN_EMAILS`
2. `functions/index.js` の `ADMIN_EMAILS`
3. `firestore.rules` の `isAdmin()` 内のアドレス
4. `storage.rules` の `isAdmin()` 内のアドレス

### 4. Firebase CLI でデプロイ

パソコン（または作業環境）で以下を実行します。

```bash
npm install -g firebase-tools   # 初回のみ
firebase login
cd minatoku-skillshare
firebase use --add              # プロジェクトを選択（.firebaserc が作られます）
cd functions && npm install && cd ..
```

削除用パスキーの暗号化キー（16文字以上のランダムな文字列）を Secret Manager に登録します。
このキーを失うと、発行済みパスキーを管理画面で表示できなくなります（再発行で対応可能）。

```bash
firebase functions:secrets:set PASSKEY_ENCRYPTION_KEY
# プロンプトが出たら、長くてランダムな文字列を貼って Enter
```

ルール・インデックス・Functions をデプロイします。

```bash
firebase deploy --only firestore:rules,firestore:indexes,storage,functions
```

※ インデックスの作成には数分かかることがあります。作成完了前に削除申請一覧を開くと
エラーになる場合があるので、Firebase コンソールの Firestore → インデックス で
「有効」になっていることを確認してください。

### 5. GitHub Pages で公開

1. GitHub に新規リポジトリ `minatoku-skillshare` を作成（Public）
2. このフォルダの中身を push（`functions/` やルール類も一緒で問題ありません）
3. リポジトリの Settings → Pages → Branch を `main` / `(root)` にして保存
4. 数分後、`https://inazzogimmick.github.io/minatoku-skillshare/` で公開されます
   （相対パスで書いてあるので、サブパスでもそのまま動きます）

### 6. サンプル投稿の投入と動作確認

1. 公開ページのフッター「管理人ログイン」から、管理人メールで Google ログイン
2. ヘッダーに「管理人への通知」ボタンが出ることを確認
3. そのボタンを開き「サンプル投稿を投入」を押す（8件が入ります。再度押しても重複しません）
4. 別ブラウザ／シークレットウィンドウで、投稿→パスコード表示→編集→削除申請→
   管理画面でパスキー確認→パスキー入力で削除、まで一通り試してください

## App Check（荒らし対策の強化・任意）

reCAPTCHA v3 を使って「本物のサイトからのアクセスか」を検証できます。

1. Firebase コンソール → App Check → アプリを登録（reCAPTCHA v3）
   - reCAPTCHA の管理画面でサイトキーとシークレットキーを発行し、ドメインに
     `inazzogimmick.github.io` を登録
   - シークレットキーは Firebase コンソール側に入力
2. サイトキーを `js/firebase-config.js` の `RECAPTCHA_SITE_KEY` に貼って push
3. しばらく App Check のモニタリング画面で、正規アクセスが検証を通っているか確認
4. 問題なければ強制を有効化：
   - `functions/index.js` の `enforceAppCheck: false` を `true` にして再デプロイ
   - Firebase コンソール → App Check で Firestore／Storage の強制も有効化

## 仕組みメモ（運用）

- **投稿**：完了時に管理用パスコード（10文字）が1回だけ表示されます。編集・自己削除は
  このパスコードで照合します（誤入力5回で30分ロック）。
- **パスコードを忘れた場合**：投稿詳細の「削除申請」→ 管理画面に削除用パスキー（8文字）が
  表示されるので、管理人が投稿のSNSへDMで伝えます → 投稿者が詳細画面でパスキーを入力すると
  削除されます（有効期限7日、誤入力5回で無効、管理人は再発行・直接承認・却下も可能）。
- **問い合わせ**：管理画面に一覧表示されます。「対応済みにする」で消し込めます。
- **レート制限**：投稿・問い合わせ・削除申請は同一IPから1時間に5回まで（IPはハッシュ化して保存）。
- **画像**：投稿時にブラウザ側で正方形720pxに切り取り、サーバー側で形式・サイズ（2MB以下）を
  検証して Storage の `post-images/` に保存します。
- サンプル投稿は管理画面からの削除申請承認で消せます（パスコード編集はできません）。

## ローカルで確認する

```bash
cd minatoku-skillshare
python3 -m http.server 8000
# ブラウザで http://localhost:8000/ を開く
```

Firebase 設定が未入力ならデモモード（サンプル表示のみ）で開きます。
設定済みの場合は本番 Firebase に接続します。Functions のローカル実行は
`firebase emulators:start` でも可能ですが、その場合は `js/app.js` 側に
エミュレータ接続のコード追加が必要です（初期状態では未対応）。
