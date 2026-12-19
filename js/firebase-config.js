// ============================================================
// Firebase 設定（ここに自分のプロジェクトの値を貼ってください）
// 取得場所：Firebaseコンソール → プロジェクトの設定（歯車）
//   → 「全般」タブ → マイアプリ → ウェブアプリの firebaseConfig
// 詳しい手順は README.md を見てください。
// 未入力（プレースホルダのまま）の間は、サンプル表示のデモモードで動きます。
// ============================================================
export const firebaseConfig = {
  apiKey: "AIzaSyBDo-8hXUbm5SUKO-QQRljpcYeBvUifaPI",
  authDomain: "minatoku-skillshare.firebaseapp.com",
  projectId: "minatoku-skillshare",
  storageBucket: "minatoku-skillshare.firebasestorage.app",
  messagingSenderId: "915064856629",
  appId: "1:915064856629:web:18bb28c9c2b5d52151d17c",
};

// Cloud Functions のリージョン（functions/index.js の region と合わせる）
export const FUNCTIONS_REGION = "asia-northeast1";

// App Check（reCAPTCHA v3）のサイトキー。
// Firebaseコンソール → App Check → アプリ登録 で取得したサイトキーを貼ると有効化されます。
// 未入力の間は App Check なしで動きます（README の手順で有効化してください）。
export const RECAPTCHA_SITE_KEY = "ここに貼る（reCAPTCHA v3 サイトキー）";

// 管理人として扱うメールアドレス（Googleログインのアドレス）。
// ※ functions/index.js と firestore.rules / storage.rules の ADMIN_EMAILS も同じ内容にしてください。
export const ADMIN_EMAILS = ["empathy550@gmail.com"];

export function isFirebaseConfigured() {
  return Boolean(
    firebaseConfig.apiKey &&
    !firebaseConfig.apiKey.includes("ここに貼る") &&
    firebaseConfig.projectId &&
    !firebaseConfig.projectId.includes("ここに貼る")
  );
}

export function isAppCheckConfigured() {
  return Boolean(RECAPTCHA_SITE_KEY && !RECAPTCHA_SITE_KEY.includes("ここに貼る"));
}
