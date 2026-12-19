/**
 * 港区のできる人！（スキルシェア／習い事シェア掲示板）Cloud Functions 2nd gen
 *
 * セキュリティ方針:
 * - 投稿・問い合わせ・削除申請の作成、編集、削除、パスキー照合はすべてここ（サーバー側）で行う。
 * - クライアントから Firestore へ直接書き込むことはできない（firestore.rules で禁止）。
 * - 編集用パスコード／削除用パスキーは平文保存しない（SHA-256 + ソルトのハッシュのみ）。
 *   削除用パスキーは管理人がDMで伝える必要があるため、加えて AES-256-GCM で暗号化して保存し、
 *   管理人認証を通った getAdminData でのみ復号して返す。暗号鍵は Secret Manager の
 *   PASSKEY_ENCRYPTION_KEY（`firebase functions:secrets:set PASSKEY_ENCRYPTION_KEY` で設定）。
 * - 入力検証・レート制限（IPハッシュ）・ハニーポットで荒らしを抑える。
 * - App Check: サイト側で有効化したら、各関数の enforceAppCheck を true にして再デプロイする。
 */
const crypto = require("crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

admin.initializeApp();
const db = admin.firestore();
const bucket = admin.storage().bucket();

const PASSKEY_ENCRYPTION_KEY = defineSecret("PASSKEY_ENCRYPTION_KEY");

// 管理人メールアドレス。js/firebase-config.js と firestore.rules / storage.rules も同じ内容にすること。
const ADMIN_EMAILS = ["empathy550@gmail.com"];

const REGION = "asia-northeast1";
const baseOptions = { region: REGION, enforceAppCheck: false }; // App Check 有効化後は true に
const secretOptions = { ...baseOptions, secrets: [PASSKEY_ENCRYPTION_KEY] };
const imageOptions = { ...baseOptions, memory: "512MiB", timeoutSeconds: 120 };

const CATEGORIES = {
  skill: ["家具の組み立て", "DIY・修理", "チラシデザイン", "サムネイルデザイン", "名刺デザイン",
    "その他デザイン", "動画・写真", "Web・IT", "ライティング・翻訳", "家事・暮らし",
    "料理・お菓子", "美容・健康", "子育て・介護サポート", "運搬・力仕事", "その他"],
  lesson: ["音楽", "語学", "ダンス", "スポーツ・運動", "ヨガ・ピラティス", "料理・お菓子",
    "絵画・工作", "書道・習字", "手芸・ハンドメイド", "プログラミング・パソコン",
    "学習・受験", "写真・動画", "その他"],
};
const PAYMENT_METHODS = ["現金", "PayPay", "Stripe", "銀行振込", "クレジットカード", "その他"];
const INQUIRY_KINDS = ["投稿について", "削除について", "規約違反の報告", "その他"];
const PASSKEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PASSKEY_ATTEMPTS = 5;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

// ---------- 共通ユーティリティ ----------
function invalid(msg) { return new HttpsError("invalid-argument", msg); }

function requireAdmin(request) {
  const email = request.auth?.token?.email;
  const verified = request.auth?.token?.email_verified;
  if (!email || !verified ||
      !ADMIN_EMAILS.map((a) => a.toLowerCase()).includes(String(email).toLowerCase())) {
    throw new HttpsError("permission-denied", "管理人権限が必要です");
  }
}

function checkHoneypot(data) {
  if (data && typeof data.website2 === "string" && data.website2.trim() !== "") {
    throw invalid("送信できませんでした");
  }
}

function str(v, field, max, { required = true } = {}) {
  if (typeof v !== "string") {
    if (!required && (v === undefined || v === null)) return "";
    throw invalid(`${field}を入力してください`);
  }
  const s = v.trim();
  if (required && !s) throw invalid(`${field}を入力してください`);
  if (s.length > max) throw invalid(`${field}は${max}文字以内にしてください`);
  return s;
}

function intOrNull(v, field, min, max) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw invalid(`${field}は${min}〜${max}の整数で入力してください`);
  }
  return n;
}

function validateLinkUrl(v) {
  const url = str(v, "SNS／ホームページURL", 500);
  let parsed;
  try { parsed = new URL(url); } catch { throw invalid("URLの形式が正しくありません"); }
  if (parsed.protocol !== "https:") throw invalid("URLは https:// から始まる形で入力してください");
  if (!parsed.hostname.includes(".")) throw invalid("URLの形式が正しくありません");
  if (parsed.username || parsed.password) throw invalid("URLの形式が正しくありません");
  return url;
}

function validatePostInput(input, fixedType) {
  if (!input || typeof input !== "object") throw invalid("投稿内容がありません");
  const type = fixedType || input.type;
  if (type !== "skill" && type !== "lesson") throw invalid("投稿の種類が正しくありません");
  const category = str(input.category, "カテゴリー", 40);
  if (!CATEGORIES[type].includes(category)) throw invalid("カテゴリーを選択してください");
  const priceType = input.priceType;
  if (priceType !== "amount" && priceType !== "consult") throw invalid("料金の指定が正しくありません");
  const price = priceType === "amount"
    ? intOrNull(input.price, "金額", 0, 10000000)
    : null;
  if (priceType === "amount" && price === null) throw invalid("金額を入力してください");

  let paymentMethods = input.paymentMethods;
  if (!Array.isArray(paymentMethods)) paymentMethods = [];
  paymentMethods = [...new Set(paymentMethods.map(String))];
  if (paymentMethods.some((m) => !PAYMENT_METHODS.includes(m))) {
    throw invalid("支払い方法の指定が正しくありません");
  }
  const paymentOther = str(input.paymentOther, "その他の支払い方法", 60, { required: false });
  if (paymentMethods.includes("その他") && !paymentOther) {
    throw invalid("その他の支払い方法を入力してください");
  }

  const post = {
    type,
    name: str(input.name, "お名前", 40),
    title: str(input.title, "タイトル", 60),
    category,
    content: str(input.content, "内容", 2000),
    linkUrl: validateLinkUrl(input.linkUrl),
    priceType,
    price,
    paymentMethods,
    paymentOther: paymentMethods.includes("その他") ? paymentOther : "",
    durationMin: null,
    billingType: null,
    sessionsPerMonth: null,
  };
  if (type === "lesson") {
    if (input.billingType !== "single" && input.billingType !== "monthly") {
      throw invalid("単発払いか月謝かを選択してください");
    }
    post.billingType = input.billingType;
    post.durationMin = intOrNull(input.durationMin, "1回あたりの時間（分）", 5, 600);
    post.sessionsPerMonth = input.billingType === "monthly"
      ? intOrNull(input.sessionsPerMonth, "月何回", 1, 31)
      : null;
  }
  return post;
}

// ---------- パスコード／パスキー ----------
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
function randomCode(length) {
  const bytes = crypto.randomBytes(length);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}
function hashCode(code, salt) {
  return crypto.createHash("sha256").update(`${salt}:${code}`).digest("hex");
}
function makeCodeRecord(code) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: hashCode(code, salt) };
}
function verifyCode(code, salt, hash) {
  if (!code || !salt || !hash) return false;
  const a = Buffer.from(hashCode(String(code).trim(), salt), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function encryptionKey() {
  const secret = PASSKEY_ENCRYPTION_KEY.value();
  if (!secret || secret.length < 16) {
    throw new HttpsError("failed-precondition",
      "サーバー設定が未完了です（PASSKEY_ENCRYPTION_KEY を設定してください）");
  }
  return crypto.createHash("sha256").update(secret).digest();
}
function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: enc.toString("base64"),
  };
}
function decryptText(record) {
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm", encryptionKey(), Buffer.from(record.iv, "base64"));
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(record.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

// ---------- レート制限（IPはハッシュ化して保存） ----------
async function rateLimit(request, action, limit, windowMs) {
  const rawIp = request.rawRequest?.ip ||
    String(request.rawRequest?.headers?.["x-forwarded-for"] || "").split(",")[0].trim() ||
    "unknown";
  const key = crypto.createHash("sha256").update(`${action}:${rawIp}`).digest("hex");
  const ref = db.collection("private").doc(`rateLimit_${key}`);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const stamps = (snap.exists ? snap.data().stamps || [] : [])
      .filter((t) => now - t < windowMs);
    if (stamps.length >= limit) {
      throw new HttpsError("resource-exhausted",
        "短時間に操作が多すぎます。少し待ってからお試しください");
    }
    stamps.push(now);
    tx.set(ref, { stamps, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  });
}

// ---------- 画像 ----------
function decodeImage(base64) {
  if (typeof base64 !== "string" || !base64) throw invalid("画像データがありません");
  if (base64.length > Math.ceil(MAX_IMAGE_BYTES * 1.4)) throw invalid("画像は2MB以下にしてください");
  const buf = Buffer.from(base64, "base64");
  if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) throw invalid("画像は2MB以下にしてください");
  let ext = null; let contentType = null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) { ext = "jpg"; contentType = "image/jpeg"; }
  else if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) { ext = "png"; contentType = "image/png"; }
  else if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") { ext = "webp"; contentType = "image/webp"; }
  else throw invalid("画像はJPEG・PNG・WebP形式にしてください");
  return { buf, ext, contentType };
}

async function uploadPostImage(postId, base64) {
  const { buf, ext, contentType } = decodeImage(base64);
  const path = `post-images/${postId}.${ext}`;
  const token = crypto.randomUUID();
  await bucket.file(path).save(buf, {
    contentType,
    metadata: { metadata: { firebaseStorageDownloadTokens: token } },
  });
  const imageUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/` +
    `${encodeURIComponent(path)}?alt=media&token=${token}`;
  return { imageUrl, imagePath: path };
}

async function deleteImageQuietly(imagePath) {
  if (!imagePath) return;
  try { await bucket.file(imagePath).delete(); } catch { /* 既に無い場合は無視 */ }
}

// 編集用パスコードの照合（誤入力が続くと一時ロック）
async function verifyEditPasscode(postId, passcode) {
  const ref = db.collection("private").doc(postId);
  const snap = await ref.get();
  const secret = snap.exists ? snap.data() : {};
  if (!secret.editHash) {
    throw new HttpsError("permission-denied", "この投稿はパスコードで編集できません");
  }
  const now = Date.now();
  if (secret.editLockUntil && secret.editLockUntil > now) {
    throw new HttpsError("resource-exhausted", "パスコードの誤入力が続いたため、一時的にロックしています");
  }
  if (!verifyCode(passcode, secret.editSalt, secret.editHash)) {
    const attempts = (secret.editAttempts || 0) + 1;
    const update = { editAttempts: attempts };
    if (attempts >= MAX_PASSKEY_ATTEMPTS) {
      update.editLockUntil = now + 30 * 60 * 1000;
      update.editAttempts = 0;
    }
    await ref.set(update, { merge: true });
    throw new HttpsError("permission-denied", "パスコードが違います");
  }
  if (secret.editAttempts) await ref.set({ editAttempts: 0 }, { merge: true });
  return secret;
}

async function deletePostAndImage(postId) {
  const postRef = db.collection("posts").doc(postId);
  const snap = await postRef.get();
  const imagePath = snap.exists ? snap.data().imagePath : null;
  const batch = db.batch();
  batch.delete(postRef);
  batch.delete(db.collection("private").doc(postId));
  await batch.commit();
  await deleteImageQuietly(imagePath);
}

// ---------- 投稿 ----------
exports.createPost = onCall(imageOptions, async (request) => {
  const data = request.data || {};
  checkHoneypot(data.post || {});
  await rateLimit(request, "createPost", 5, 60 * 60 * 1000);
  const post = validatePostInput(data.post);

  const postRef = db.collection("posts").doc();
  let image = { imageUrl: "", imagePath: "" };
  if (data.post.imageBase64) {
    image = await uploadPostImage(postRef.id, data.post.imageBase64);
  }
  const passcode = randomCode(10);
  const rec = makeCodeRecord(passcode);
  try {
    const batch = db.batch();
    batch.set(postRef, {
      ...post,
      imageUrl: image.imageUrl,
      imagePath: image.imagePath,
      isSample: false,
      sampleKey: null,
      deletionPending: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    batch.set(db.collection("private").doc(postRef.id), {
      editSalt: rec.salt,
      editHash: rec.hash,
      editAttempts: 0,
    });
    await batch.commit();
  } catch (e) {
    await deleteImageQuietly(image.imagePath);
    throw e;
  }
  // パスコードはこの応答でのみ返す（保存はハッシュのみ）
  return { postId: postRef.id, passcode };
});

exports.updatePost = onCall(imageOptions, async (request) => {
  const { postId, passcode, post: input } = request.data || {};
  if (typeof postId !== "string" || !postId) throw invalid("投稿が指定されていません");
  checkHoneypot(input || {});
  await rateLimit(request, "updatePost", 30, 60 * 60 * 1000);
  const postRef = db.collection("posts").doc(postId);
  const snap = await postRef.get();
  if (!snap.exists) throw new HttpsError("not-found", "投稿が見つかりません");
  const existing = snap.data();
  await verifyEditPasscode(postId, passcode);
  const post = validatePostInput(input, existing.type); // 種類（スキル/習い事）は変更不可

  const update = {
    ...post,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  let oldImagePath = null;
  if (input.imageBase64) {
    const image = await uploadPostImage(postId, input.imageBase64);
    update.imageUrl = image.imageUrl;
    update.imagePath = image.imagePath;
    if (existing.imagePath && existing.imagePath !== image.imagePath) {
      oldImagePath = existing.imagePath;
    }
  }
  await postRef.update(update);
  await deleteImageQuietly(oldImagePath);
  return { ok: true };
});

exports.deleteOwnPost = onCall(baseOptions, async (request) => {
  const { postId, passcode } = request.data || {};
  if (typeof postId !== "string" || !postId) throw invalid("投稿が指定されていません");
  await rateLimit(request, "deleteOwnPost", 20, 60 * 60 * 1000);
  const snap = await db.collection("posts").doc(postId).get();
  if (!snap.exists) throw new HttpsError("not-found", "投稿が見つかりません");
  await verifyEditPasscode(postId, passcode);
  await deletePostAndImage(postId);
  // 進行中の削除申請があれば完了扱いに
  const pending = await db.collection("deletionRequests")
    .where("postId", "==", postId).where("status", "==", "pending").get();
  await Promise.all(pending.docs.map((d) => d.ref.update({ status: "completed" })));
  return { ok: true };
});

// ---------- 削除申請とパスキー ----------
function newPasskeyFields() {
  const passkey = randomCode(8);
  const rec = makeCodeRecord(passkey);
  return {
    passkey,
    fields: {
      deletionSalt: rec.salt,
      deletionHash: rec.hash,
      deletionCipher: encryptText(passkey), // 管理人表示用（平文では保存しない）
      deletionExpiresAt: Date.now() + PASSKEY_TTL_MS,
      deletionAttempts: 0,
    },
  };
}

exports.createDeletionRequest = onCall(secretOptions, async (request) => {
  const data = request.data || {};
  checkHoneypot(data);
  const { postId } = data;
  if (typeof postId !== "string" || !postId) throw invalid("投稿が指定されていません");
  const reason = str(data.reason, "理由", 500, { required: false });
  await rateLimit(request, "createDeletionRequest", 5, 60 * 60 * 1000);

  const postRef = db.collection("posts").doc(postId);
  const requestRef = db.collection("deletionRequests").doc();
  const { fields } = newPasskeyFields();
  await db.runTransaction(async (tx) => {
    const postSnap = await tx.get(postRef);
    if (!postSnap.exists) throw new HttpsError("not-found", "投稿が見つかりません");
    if (postSnap.data().deletionPending) {
      throw new HttpsError("already-exists", "この投稿はすでに削除申請中です");
    }
    tx.update(postRef, { deletionPending: true });
    tx.set(requestRef, {
      postId,
      reason,
      status: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.set(db.collection("private").doc(postId),
      { ...fields, deletionRequestId: requestRef.id }, { merge: true });
  });
  // パスキーは申請者には返さない（管理人がSNSのDMで伝える）
  return { ok: true };
});

exports.verifyDeletionPasskey = onCall(baseOptions, async (request) => {
  const { postId, passkey } = request.data || {};
  if (typeof postId !== "string" || !postId) throw invalid("投稿が指定されていません");
  await rateLimit(request, "verifyDeletionPasskey", 20, 60 * 60 * 1000);

  const postRef = db.collection("posts").doc(postId);
  const privateRef = db.collection("private").doc(postId);
  const outcome = await db.runTransaction(async (tx) => {
    const [postSnap, privateSnap] = await Promise.all([tx.get(postRef), tx.get(privateRef)]);
    if (!postSnap.exists) return { error: "not-found", message: "投稿が見つかりません" };
    const secret = privateSnap.exists ? privateSnap.data() : {};
    if (!secret.deletionHash || !secret.deletionRequestId) {
      return { error: "failed-precondition", message: "削除申請がありません" };
    }
    const requestRef = db.collection("deletionRequests").doc(secret.deletionRequestId);
    const clearPasskey = {
      deletionSalt: null, deletionHash: null, deletionCipher: null,
      deletionExpiresAt: null, deletionAttempts: 0, deletionRequestId: null,
    };
    if (!secret.deletionExpiresAt || secret.deletionExpiresAt < Date.now()) {
      tx.update(postRef, { deletionPending: false });
      tx.update(requestRef, { status: "expired" });
      tx.set(privateRef, clearPasskey, { merge: true });
      return { error: "failed-precondition", message: "パスキーの有効期限が切れています。再度申請してください" };
    }
    if (!verifyCode(passkey, secret.deletionSalt, secret.deletionHash)) {
      const attempts = (secret.deletionAttempts || 0) + 1;
      if (attempts >= MAX_PASSKEY_ATTEMPTS) {
        tx.update(postRef, { deletionPending: false });
        tx.update(requestRef, { status: "invalidated" });
        tx.set(privateRef, clearPasskey, { merge: true });
        return { error: "permission-denied", message: "誤入力が続いたためパスキーを無効化しました。再度申請してください" };
      }
      tx.set(privateRef, { deletionAttempts: attempts }, { merge: true });
      return { error: "permission-denied", message: `パスキーが違います（あと${MAX_PASSKEY_ATTEMPTS - attempts}回で無効になります）` };
    }
    const imagePath = postSnap.data().imagePath || null;
    tx.delete(postRef);
    tx.delete(privateRef);
    tx.update(requestRef, { status: "completed" });
    return { ok: true, imagePath };
  });
  if (!outcome.ok) throw new HttpsError(outcome.error, outcome.message);
  await deleteImageQuietly(outcome.imagePath);
  return { ok: true };
});

// ---------- 問い合わせ ----------
exports.createInquiry = onCall(baseOptions, async (request) => {
  const data = request.data || {};
  checkHoneypot(data);
  await rateLimit(request, "createInquiry", 5, 60 * 60 * 1000);
  const kind = str(data.kind, "種別", 30);
  if (!INQUIRY_KINDS.includes(kind)) throw invalid("種別を選択してください");
  await db.collection("inquiries").add({
    name: str(data.name, "お名前", 40),
    replyTo: str(data.replyTo, "返信先", 200),
    kind,
    body: str(data.body, "本文", 2000),
    handled: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { ok: true };
});

// ---------- 管理人 ----------
exports.getAdminData = onCall(secretOptions, async (request) => {
  requireAdmin(request);
  const [reqSnap, inqSnap] = await Promise.all([
    db.collection("deletionRequests").where("status", "==", "pending")
      .orderBy("createdAt", "desc").limit(100).get(),
    db.collection("inquiries").orderBy("createdAt", "desc").limit(100).get(),
  ]);
  const deletionRequests = [];
  for (const doc of reqSnap.docs) {
    const r = doc.data();
    const [postSnap, privateSnap] = await Promise.all([
      db.collection("posts").doc(r.postId).get(),
      db.collection("private").doc(r.postId).get(),
    ]);
    const post = postSnap.exists ? postSnap.data() : {};
    const secret = privateSnap.exists ? privateSnap.data() : {};
    deletionRequests.push({
      id: doc.id,
      postId: r.postId,
      reason: r.reason || "",
      createdAtMs: r.createdAt?.toMillis ? r.createdAt.toMillis() : null,
      postTitle: post.title || "",
      postName: post.name || "",
      postType: post.type || "",
      postLinkUrl: post.linkUrl || "",
      passkey: secret.deletionCipher ? decryptText(secret.deletionCipher) : null,
      expiresAtMs: secret.deletionExpiresAt || null,
      attempts: secret.deletionAttempts || 0,
    });
  }
  const inquiries = inqSnap.docs.map((doc) => {
    const i = doc.data();
    return {
      id: doc.id,
      name: i.name, replyTo: i.replyTo, kind: i.kind, body: i.body,
      handled: Boolean(i.handled),
      createdAtMs: i.createdAt?.toMillis ? i.createdAt.toMillis() : null,
    };
  });
  return { deletionRequests, inquiries };
});

exports.reissuePasskey = onCall(secretOptions, async (request) => {
  requireAdmin(request);
  const { requestId } = request.data || {};
  const reqRef = db.collection("deletionRequests").doc(String(requestId || ""));
  const snap = await reqRef.get();
  if (!snap.exists || snap.data().status !== "pending") {
    throw new HttpsError("not-found", "削除申請が見つかりません");
  }
  const { fields } = newPasskeyFields(); // 旧パスキーは上書きされ無効になる
  await db.collection("private").doc(snap.data().postId)
    .set({ ...fields, deletionRequestId: reqRef.id }, { merge: true });
  return { ok: true };
});

exports.approveDeletion = onCall(baseOptions, async (request) => {
  requireAdmin(request);
  const { requestId } = request.data || {};
  const reqRef = db.collection("deletionRequests").doc(String(requestId || ""));
  const snap = await reqRef.get();
  if (!snap.exists || snap.data().status !== "pending") {
    throw new HttpsError("not-found", "削除申請が見つかりません");
  }
  await deletePostAndImage(snap.data().postId);
  await reqRef.update({ status: "approved" });
  return { ok: true };
});

exports.rejectDeletionRequest = onCall(baseOptions, async (request) => {
  requireAdmin(request);
  const { requestId } = request.data || {};
  const reqRef = db.collection("deletionRequests").doc(String(requestId || ""));
  const snap = await reqRef.get();
  if (!snap.exists || snap.data().status !== "pending") {
    throw new HttpsError("not-found", "削除申請が見つかりません");
  }
  const postId = snap.data().postId;
  const batch = db.batch();
  batch.update(reqRef, { status: "rejected" });
  batch.update(db.collection("posts").doc(postId), { deletionPending: false });
  batch.set(db.collection("private").doc(postId), {
    deletionSalt: null, deletionHash: null, deletionCipher: null,
    deletionExpiresAt: null, deletionAttempts: 0, deletionRequestId: null,
  }, { merge: true });
  await batch.commit();
  return { ok: true };
});

exports.markInquiryHandled = onCall(baseOptions, async (request) => {
  requireAdmin(request);
  const { inquiryId } = request.data || {};
  const ref = db.collection("inquiries").doc(String(inquiryId || ""));
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "問い合わせが見つかりません");
  await ref.update({ handled: true });
  return { ok: true };
});

// ---------- サンプル投稿の初期投入（管理人のみ・重複防止） ----------
// js/samples.js と同じ内容にすること
const SAMPLE_POSTS = [
  { sampleKey: "bicycle", type: "skill", name: "サンプル投稿", title: "自転車修理（サンプル）", category: "DIY・修理",
    content: "パンク修理やブレーキ調整など、自転車の困りごとに対応します。港区内なら出張も可能です。これはサンプル投稿です。",
    priceType: "amount", price: 2000, durationMin: null, billingType: null, sessionsPerMonth: null,
    paymentMethods: ["現金", "PayPay"], paymentOther: "", imageUrl: "assets/samples/bicycle.webp", hoursAgo: 8 },
  { sampleKey: "smartphone", type: "skill", name: "サンプル投稿", title: "スマホ教室（サンプル）", category: "Web・IT",
    content: "スマホの基本操作からLINEや写真の整理まで、ゆっくり丁寧にお教えします。これはサンプル投稿です。",
    priceType: "amount", price: 1500, durationMin: null, billingType: null, sessionsPerMonth: null,
    paymentMethods: ["現金"], paymentOther: "", imageUrl: "assets/samples/smartphone.webp", hoursAgo: 7 },
  { sampleKey: "bread", type: "skill", name: "サンプル投稿", title: "パン作り（サンプル）", category: "料理・お菓子",
    content: "自宅で焼ける簡単パンの作り方をお伝えします。焼きたてパンのお渡しも相談可能です。これはサンプル投稿です。",
    priceType: "consult", price: null, durationMin: null, billingType: null, sessionsPerMonth: null,
    paymentMethods: ["現金", "銀行振込"], paymentOther: "", imageUrl: "assets/samples/bread.webp", hoursAgo: 6 },
  { sampleKey: "pet-photo", type: "skill", name: "サンプル投稿", title: "ペット撮影（サンプル）", category: "動画・写真",
    content: "わんちゃん・ねこちゃんの可愛い瞬間を撮影します。港区内の公園での撮影が得意です。これはサンプル投稿です。",
    priceType: "amount", price: 5000, durationMin: null, billingType: null, sessionsPerMonth: null,
    paymentMethods: ["現金", "PayPay", "銀行振込"], paymentOther: "", imageUrl: "assets/samples/pet-photo.webp", hoursAgo: 5 },
  { sampleKey: "piano", type: "lesson", name: "サンプル投稿", title: "ピアノ（サンプル）", category: "音楽",
    content: "子どもから大人まで、楽しく続けられるピアノレッスンです。体験レッスンもあります。これはサンプル投稿です。",
    priceType: "amount", price: 8000, durationMin: 45, billingType: "monthly", sessionsPerMonth: 4,
    paymentMethods: ["現金", "銀行振込"], paymentOther: "", imageUrl: "assets/samples/piano.webp", hoursAgo: 4 },
  { sampleKey: "yoga", type: "lesson", name: "サンプル投稿", title: "朝ヨガ（サンプル）", category: "ヨガ・ピラティス",
    content: "朝の港区の公園で、気持ちよく体を伸ばすヨガです。初心者の方も大歓迎。これはサンプル投稿です。",
    priceType: "amount", price: 1500, durationMin: 60, billingType: "single", sessionsPerMonth: null,
    paymentMethods: ["現金", "PayPay"], paymentOther: "", imageUrl: "assets/samples/yoga.webp", hoursAgo: 3 },
  { sampleKey: "watercolor", type: "lesson", name: "サンプル投稿", title: "水彩画（サンプル）", category: "絵画・工作",
    content: "港の風景を描く水彩画教室です。道具の貸し出しもあるので手ぶらでOK。これはサンプル投稿です。",
    priceType: "amount", price: 6000, durationMin: 90, billingType: "monthly", sessionsPerMonth: 2,
    paymentMethods: ["現金"], paymentOther: "", imageUrl: "assets/samples/watercolor.webp", hoursAgo: 2 },
  { sampleKey: "programming", type: "lesson", name: "サンプル投稿", title: "プログラミング（サンプル）", category: "プログラミング・パソコン",
    content: "小学生から大人まで、楽しく学べるプログラミング教室です。まずは相談からどうぞ。これはサンプル投稿です。",
    priceType: "consult", price: null, durationMin: 60, billingType: "monthly", sessionsPerMonth: 4,
    paymentMethods: ["銀行振込", "クレジットカード"], paymentOther: "", imageUrl: "assets/samples/programming.webp", hoursAgo: 1 },
];

exports.seedSamples = onCall(baseOptions, async (request) => {
  requireAdmin(request);
  const existing = await db.collection("posts").where("isSample", "==", true).get();
  const existingKeys = new Set(existing.docs.map((d) => d.data().sampleKey));
  const now = Date.now();
  let seeded = 0;
  const batch = db.batch();
  for (const s of SAMPLE_POSTS) {
    if (existingKeys.has(s.sampleKey)) continue;
    const { hoursAgo, ...fields } = s;
    const ref = db.collection("posts").doc();
    batch.set(ref, {
      ...fields,
      linkUrl: "https://example.com/",
      imagePath: "",
      isSample: true,
      deletionPending: false,
      createdAt: admin.firestore.Timestamp.fromMillis(now - hoursAgo * 60 * 60 * 1000),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    seeded += 1;
  }
  if (seeded > 0) await batch.commit();
  return { seeded };
});
