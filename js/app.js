import {
  firebaseConfig, FUNCTIONS_REGION, RECAPTCHA_SITE_KEY, ADMIN_EMAILS,
  isFirebaseConfigured, isAppCheckConfigured,
} from "./firebase-config.js";
import { SAMPLE_POSTS } from "./samples.js";

// functions/index.js の定数と同じ内容にしてください
const CATEGORIES = {
  skill: ["家具の組み立て", "DIY・修理", "チラシデザイン", "サムネイルデザイン", "名刺デザイン",
    "その他デザイン", "動画・写真", "Web・IT", "ライティング・翻訳", "家事・暮らし",
    "料理・お菓子", "美容・健康", "子育て・介護サポート", "運搬・力仕事", "その他"],
  lesson: ["音楽", "語学", "ダンス", "スポーツ・運動", "ヨガ・ピラティス", "料理・お菓子",
    "絵画・工作", "書道・習字", "手芸・ハンドメイド", "プログラミング・パソコン",
    "学習・受験", "写真・動画", "その他"],
};
const PAYMENT_METHODS = ["現金", "PayPay", "Stripe", "銀行振込", "クレジットカード", "その他"];
const TYPE_LABEL = { skill: "スキルシェア", lesson: "習い事シェア" };

const state = {
  tab: "skill",
  keyword: "",
  category: null, // null = すべて
  posts: [],
  demo: !isFirebaseConfigured(),
  user: null,
  isAdmin: false,
  editingPost: null,
  editingPasscode: "",
  imageBase64: null, // 投稿フォームで選んだ画像（クロップ済み）
  detailPostId: null,
};

let fb = null; // { app, db, auth, functions, httpsCallable, ... }

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function yen(n) { return `${Number(n).toLocaleString("ja-JP")}円`; }

function priceLabel(post) {
  if (post.type === "lesson") {
    const parts = [];
    if (post.durationMin) parts.push(`${post.durationMin}分`);
    if (post.priceType === "consult") {
      if (post.billingType === "monthly") parts.push("月謝・要相談");
      else if (post.billingType === "single") parts.push("単発・要相談");
      else parts.push("要相談");
    } else if (post.billingType === "monthly") {
      parts.push(`月謝${yen(post.price)}`);
    } else {
      parts.push(`単発${yen(post.price)}`);
    }
    let label = parts.join("／");
    if (post.billingType === "monthly" && post.sessionsPerMonth) {
      label += `・月${post.sessionsPerMonth}回`;
    }
    return label;
  }
  return post.priceType === "consult" ? "要相談" : yen(post.price);
}

let toastTimer = null;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

async function copyText(text, doneMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(doneMsg || "コピーしました");
  } catch {
    toast("コピーできませんでした。長押しでコピーしてください");
  }
}

// ---------- シート開閉 ----------
const sheetStack = [];
function openSheet(id) {
  const sheet = document.getElementById(id);
  if (!sheet || !sheet.hidden) return;
  sheet.hidden = false;
  sheetStack.push(id);
  $("#sheet-backdrop").hidden = false;
  document.body.style.overflow = "hidden";
}
function closeSheet(id) {
  const target = id || sheetStack[sheetStack.length - 1];
  if (!target) return;
  document.getElementById(target).hidden = true;
  const i = sheetStack.indexOf(target);
  if (i >= 0) sheetStack.splice(i, 1);
  if (sheetStack.length === 0) {
    $("#sheet-backdrop").hidden = true;
    document.body.style.overflow = "";
  }
}
$("#sheet-backdrop").addEventListener("click", () => closeSheet());
$$("[data-close-sheet]").forEach((btn) =>
  btn.addEventListener("click", () => closeSheet(btn.closest(".sheet").id)));
$$("[data-open-rules]").forEach((btn) => btn.addEventListener("click", () => openSheet("rules-sheet")));
$$("[data-open-inquiry]").forEach((btn) => btn.addEventListener("click", () => {
  if (state.demo) { toast("問い合わせ機能は準備中です"); return; }
  openSheet("inquiry-sheet");
}));

// ---------- 描画 ----------
function tabPosts() {
  return state.posts.filter((p) => p.type === state.tab);
}
function filteredPosts() {
  const kw = state.keyword.trim().toLowerCase();
  return tabPosts().filter((p) => {
    if (state.category && p.category !== state.category) return false;
    if (!kw) return true;
    const hay = `${p.title} ${p.name} ${p.content} ${p.category}`.toLowerCase();
    return hay.includes(kw);
  });
}
function categoryCounts() {
  const counts = {};
  for (const p of tabPosts()) counts[p.category] = (counts[p.category] || 0) + 1;
  return counts;
}

function renderCategoryRow() {
  const counts = categoryCounts();
  const row = $("#category-row");
  const chips = [];
  chips.push(`<button type="button" class="chip ${state.category === null ? "is-active" : ""}" data-cat="">すべて<span class="count">${tabPosts().length}</span></button>`);
  for (const cat of CATEGORIES[state.tab]) {
    const n = counts[cat] || 0;
    if (n >= 1 || state.category === cat) {
      chips.push(`<button type="button" class="chip ${state.category === cat ? "is-active" : ""}" data-cat="${esc(cat)}">${esc(cat)}<span class="count">${n}</span></button>`);
    }
  }
  chips.push(`<button type="button" class="chip chip-category-btn" id="category-open-btn">カテゴリー</button>`);
  row.innerHTML = chips.join("");
  row.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.category = btn.dataset.cat || null;
      renderAll();
    });
  });
  $("#category-open-btn").addEventListener("click", renderCategorySheet);
}

function renderCategorySheet() {
  const counts = categoryCounts();
  const list = $("#category-sheet-list");
  const items = [`<button type="button" class="category-sheet-item ${state.category === null ? "is-active" : ""}" data-cat="">
      <span>すべて</span><span class="count">${tabPosts().length}件</span></button>`];
  for (const cat of CATEGORIES[state.tab]) {
    const n = counts[cat] || 0;
    items.push(`<button type="button" class="category-sheet-item ${state.category === cat ? "is-active" : ""} ${n === 0 ? "is-zero" : ""}" data-cat="${esc(cat)}">
      <span>${esc(cat)}</span><span class="count">${n}件</span></button>`);
  }
  list.innerHTML = items.join("");
  list.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.category = btn.dataset.cat || null;
      closeSheet("category-sheet");
      renderAll();
    });
  });
  openSheet("category-sheet");
}

function tileBadges(post) {
  const badges = [];
  if (post.isSample) badges.push(`<span class="badge badge-sample">サンプル</span>`);
  if (post.deletionPending) badges.push(`<span class="badge badge-pending">削除申請中</span>`);
  return badges.length ? `<span class="tile-badges">${badges.join("")}</span>` : "";
}

function renderTiles() {
  const grid = $("#tile-grid");
  const posts = filteredPosts();
  $("#empty-state").hidden = posts.length > 0;
  grid.innerHTML = posts.map((p) => `
    <button type="button" class="tile" data-post-id="${esc(p.id)}">
      ${tileBadges(p)}
      <img src="${esc(p.imageUrl || "assets/hero.webp")}" alt="" loading="lazy">
      <span class="tile-body" style="display:block">
        <span class="badge">${esc(p.category)}</span>
        <span class="tile-title" style="display:block">${esc(p.title)}</span>
        <span class="tile-price" style="display:block">${esc(priceLabel(p))}</span>
        <span class="tile-name" style="display:block">${esc(p.name)}</span>
      </span>
    </button>`).join("");
  grid.querySelectorAll("[data-post-id]").forEach((el) =>
    el.addEventListener("click", () => openDetail(el.dataset.postId)));
}

// ---------- 新着カルーセル ----------
const carousel = { timer: null, resumeTimer: null, paused: false };
function renderCarousel() {
  const posts = [...tabPosts()]
    .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0))
    .slice(0, 10);
  const track = $("#carousel-track");
  $("#carousel-section").hidden = posts.length === 0;
  track.innerHTML = posts.map((p) => `
    <button type="button" class="carousel-card" data-post-id="${esc(p.id)}">
      <img src="${esc(p.imageUrl || "assets/hero.webp")}" alt="" loading="lazy">
      <span class="carousel-card-body" style="display:block">
        <span class="badge">${esc(p.category)}</span>
        <span class="carousel-card-title" style="display:block">${esc(p.title)}</span>
        <span class="carousel-card-price" style="display:block">${esc(priceLabel(p))}</span>
      </span>
    </button>`).join("");
  track.querySelectorAll("[data-post-id]").forEach((el) =>
    el.addEventListener("click", () => openDetail(el.dataset.postId)));
  $("#carousel-viewport").scrollLeft = 0;
  startCarouselAuto();
}
function carouselStep() {
  const vp = $("#carousel-viewport");
  const card = vp.querySelector(".carousel-card");
  if (!card) return;
  const w = card.getBoundingClientRect().width + 14;
  if (vp.scrollLeft + vp.clientWidth >= vp.scrollWidth - w / 2) {
    vp.scrollTo({ left: 0, behavior: "smooth" });
  } else {
    vp.scrollBy({ left: w, behavior: "smooth" });
  }
}
function startCarouselAuto() {
  stopCarouselAuto();
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  carousel.timer = setInterval(() => {
    if (carousel.paused || document.hidden) return;
    carouselStep();
  }, 3000);
}
function stopCarouselAuto() {
  if (carousel.timer) clearInterval(carousel.timer);
  carousel.timer = null;
}
function pauseCarousel() {
  carousel.paused = true;
  clearTimeout(carousel.resumeTimer);
}
function resumeCarouselLater() {
  clearTimeout(carousel.resumeTimer);
  carousel.resumeTimer = setTimeout(() => { carousel.paused = false; }, 5000);
}
{
  const vp = $("#carousel-viewport");
  vp.addEventListener("pointerdown", pauseCarousel);
  vp.addEventListener("pointerup", resumeCarouselLater);
  vp.addEventListener("pointercancel", resumeCarouselLater);
  vp.addEventListener("touchstart", pauseCarousel, { passive: true });
  vp.addEventListener("touchend", resumeCarouselLater, { passive: true });
  vp.addEventListener("mouseenter", pauseCarousel);
  vp.addEventListener("mouseleave", resumeCarouselLater);
  vp.addEventListener("wheel", () => { pauseCarousel(); resumeCarouselLater(); }, { passive: true });
}

function renderAll() {
  renderCategoryRow();
  renderCarousel();
  renderTiles();
}

// ---------- タブ・検索 ----------
$$(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    state.tab = tab.dataset.tab;
    state.category = null;
    $$(".tab").forEach((t) => {
      const active = t === tab;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", String(active));
    });
    renderAll();
  });
});
$("#search-input").addEventListener("input", (e) => {
  state.keyword = e.target.value;
  renderTiles();
});
$("#clear-filter-btn").addEventListener("click", () => {
  state.category = null;
  state.keyword = "";
  $("#search-input").value = "";
  renderAll();
});

// ---------- 詳細 ----------
function findPost(id) { return state.posts.find((p) => p.id === id); }

function openDetail(id) {
  const post = findPost(id);
  if (!post) return;
  state.detailPostId = id;
  state.detailDeletionPending = Boolean(post.deletionPending);
  const payChips = (post.paymentMethods || []).map((m) =>
    `<span class="pay-chip">${esc(m === "その他" && post.paymentOther ? `その他：${post.paymentOther}` : m)}</span>`).join("");
  $("#detail-content").innerHTML = `
    <img class="detail-img" src="${esc(post.imageUrl || "assets/hero.webp")}" alt="">
    <h2 class="detail-title">${esc(post.title)}</h2>
    <p class="detail-price">${esc(priceLabel(post))}</p>
    <p class="detail-name">${esc(post.name)} ／ ${esc(TYPE_LABEL[post.type])}</p>
    <span class="badge">${esc(post.category)}</span>
    ${post.isSample ? `<span class="badge badge-sample">サンプル投稿</span>` : ""}
    ${post.deletionPending ? `<span class="badge badge-pending">削除申請中</span>` : ""}
    <p class="detail-content">${esc(post.content)}</p>
    ${payChips ? `<p class="detail-section-label">対応できる支払い方法</p><div class="pay-chips">${payChips}</div>` : ""}
    <a class="detail-link" href="${esc(post.linkUrl)}" target="_blank" rel="noopener noreferrer">SNS・ホームページで連絡する</a>
    <div class="detail-actions">
      <p class="detail-section-label" style="margin-top:0">投稿した方へ</p>
      <button type="button" class="btn btn-ghost-dark" id="detail-edit-btn">パスコードで編集</button>
      <button type="button" class="btn btn-ghost-dark" id="detail-delete-own-btn">パスコードで削除</button>
      <div id="own-passcode-area"></div>
      <p class="detail-section-label">削除の申請</p>
      ${post.deletionPending ? `
        <p>この投稿は削除申請中です。管理人から削除用パスキーを受け取った方は、ここに入力してください。</p>
        <div class="passkey-row">
          <input type="text" id="passkey-input" maxlength="8" placeholder="削除用パスキー（8文字）" autocomplete="off">
          <button type="button" class="btn btn-primary" id="passkey-submit-btn">パスキーで削除</button>
        </div>` : `
        <button type="button" class="btn btn-ghost-dark" id="detail-deletion-request-btn">削除申請</button>
        <div id="deletion-request-area"></div>`}
      <p class="form-error" id="detail-error" role="alert"></p>
    </div>`;
  openSheet("detail-sheet");
  bindDetailActions(post);
}

function detailError(msg) { $("#detail-error").textContent = msg || ""; }

function bindDetailActions(post) {
  $("#detail-edit-btn").addEventListener("click", () => showOwnPasscode(post, "edit"));
  $("#detail-delete-own-btn").addEventListener("click", () => showOwnPasscode(post, "delete"));
  const reqBtn = $("#detail-deletion-request-btn");
  if (reqBtn) reqBtn.addEventListener("click", () => showDeletionRequestForm(post));
  const pkBtn = $("#passkey-submit-btn");
  if (pkBtn) pkBtn.addEventListener("click", async () => {
    if (state.demo) { detailError("この機能は準備中です"); return; }
    const passkey = $("#passkey-input").value.trim();
    if (!passkey) { detailError("パスキーを入力してください"); return; }
    pkBtn.disabled = true;
    try {
      await callFunction("verifyDeletionPasskey", { postId: post.id, passkey });
      closeSheet("detail-sheet");
      toast("投稿を削除しました");
    } catch (e) {
      detailError(friendlyError(e));
    } finally { pkBtn.disabled = false; }
  });
}

function showOwnPasscode(post, mode) {
  const area = $("#own-passcode-area");
  area.innerHTML = `
    <div class="passkey-row" style="margin-top:10px">
      <input type="text" id="own-passcode-input" maxlength="20" placeholder="管理用パスコード" autocomplete="off">
      <button type="button" class="btn btn-primary" id="own-passcode-submit">
        ${mode === "edit" ? "編集フォームを開く" : "この投稿を削除する"}</button>
    </div>`;
  $("#own-passcode-submit").addEventListener("click", async (ev) => {
    if (state.demo) { detailError("この機能は準備中です"); return; }
    const passcode = $("#own-passcode-input").value.trim();
    if (!passcode) { detailError("パスコードを入力してください"); return; }
    if (mode === "edit") {
      // 照合は保存時にサーバー側で行う。ここではフォームを開くだけ。
      closeSheet("detail-sheet");
      openPostForm(post, passcode);
      return;
    }
    if (!confirm("この投稿を削除しますか？")) return;
    ev.target.disabled = true;
    try {
      await callFunction("deleteOwnPost", { postId: post.id, passcode });
      closeSheet("detail-sheet");
      toast("投稿を削除しました");
    } catch (e) {
      detailError(friendlyError(e));
    } finally { ev.target.disabled = false; }
  });
}

function showDeletionRequestForm(post) {
  const area = $("#deletion-request-area");
  area.innerHTML = `
    <form id="deletion-request-form" style="margin-top:10px">
      <input type="text" name="website2" class="honeypot" tabindex="-1" autocomplete="off" aria-hidden="true">
      <label class="field"><span>申請の理由（任意）</span>
        <textarea name="reason" rows="3" maxlength="500" placeholder="例：自分の投稿を削除したい"></textarea>
      </label>
      <p style="line-height:1.8">申請すると、管理人が投稿のSNSへ削除用パスキーをお送りします。パスキーをこの投稿の詳細画面に入力すると削除できます。</p>
      <button type="submit" class="btn btn-primary">削除を申請する</button>
    </form>`;
  $("#deletion-request-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.demo) { detailError("この機能は準備中です"); return; }
    const fd = new FormData(e.target);
    const btn = e.target.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await callFunction("createDeletionRequest", {
        postId: post.id,
        reason: String(fd.get("reason") || ""),
        website2: String(fd.get("website2") || ""),
      });
      toast("削除申請を受け付けました");
      // deletionPending の反映は onSnapshot で行われる
    } catch (err) {
      detailError(friendlyError(err));
    } finally { btn.disabled = false; }
  });
}

// ---------- 投稿・編集フォーム ----------
function buildPaymentCheckboxes(selected = []) {
  $("#payment-methods").innerHTML = PAYMENT_METHODS.map((m) => `
    <label><input type="checkbox" name="paymentMethods" value="${esc(m)}" ${selected.includes(m) ? "checked" : ""}> ${esc(m)}</label>`).join("");
  $$('#payment-methods input[name="paymentMethods"]').forEach((cb) =>
    cb.addEventListener("change", syncPaymentOther));
  syncPaymentOther();
}
function syncPaymentOther() {
  const other = $$('#payment-methods input[name="paymentMethods"]')
    .some((cb) => cb.value === "その他" && cb.checked);
  $("#payment-other-field").hidden = !other;
}
function syncPriceField() {
  const type = document.querySelector('input[name="priceType"]:checked')?.value;
  $("#price-field").hidden = type !== "amount";
}
function syncLessonFields() {
  const billing = document.querySelector('input[name="billingType"]:checked')?.value;
  $("#sessions-field").hidden = billing !== "monthly";
  $("#price-label").textContent = state.tab === "lesson"
    ? (billing === "monthly" ? "月謝（円）" : "1回分の金額（円）")
    : "金額（円）";
}
$$('input[name="priceType"]').forEach((r) => r.addEventListener("change", syncPriceField));
$$('input[name="billingType"]').forEach((r) => r.addEventListener("change", syncLessonFields));

function openPostForm(editPost = null, passcode = "") {
  if (state.demo) { toast("投稿機能は準備中です（デモ表示中）"); return; }
  state.editingPost = editPost;
  state.editingPasscode = passcode;
  state.imageBase64 = null;
  const type = editPost ? editPost.type : state.tab;
  const form = $("#post-form");
  form.reset();
  $("#post-form-error").textContent = "";
  $("#image-preview").hidden = true;
  $("#post-form-title").textContent = editPost ? "投稿を編集する" : "投稿する";
  $("#post-form-type").textContent = TYPE_LABEL[type];
  $("#post-submit-btn").textContent = editPost ? "変更を保存する" : "投稿する";
  $("#title-label").textContent = type === "lesson" ? "習い事のタイトル *" : "スキルのタイトル *";
  $("#lesson-fields").hidden = type !== "lesson";
  const catSelect = $("#category-select");
  catSelect.innerHTML = `<option value="">選択してください</option>` +
    CATEGORIES[type].map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  buildPaymentCheckboxes(editPost?.paymentMethods || []);
  if (editPost) {
    form.elements.name.value = editPost.name || "";
    form.elements.title.value = editPost.title || "";
    form.elements.category.value = editPost.category || "";
    form.elements.content.value = editPost.content || "";
    form.elements.linkUrl.value = editPost.linkUrl || "";
    form.elements.paymentOther.value = editPost.paymentOther || "";
    const pt = form.querySelector(`input[name="priceType"][value="${editPost.priceType}"]`);
    if (pt) pt.checked = true;
    form.elements.price.value = editPost.price ?? "";
    if (type === "lesson") {
      form.elements.durationMin.value = editPost.durationMin ?? "";
      const bt = form.querySelector(`input[name="billingType"][value="${editPost.billingType || "single"}"]`);
      if (bt) bt.checked = true;
      form.elements.sessionsPerMonth.value = editPost.sessionsPerMonth ?? "";
    }
    if (editPost.imageUrl) {
      const prev = $("#image-preview");
      prev.src = editPost.imageUrl;
      prev.hidden = false;
    }
  } else if (type === "lesson") {
    const bt = form.querySelector('input[name="billingType"][value="single"]');
    if (bt) bt.checked = true;
  }
  syncPriceField();
  syncLessonFields();
  syncPaymentOther();
  openSheet("post-sheet");
}
$("#fab").addEventListener("click", () => openPostForm());

// 画像を正方形にクロップして base64 化
$("#image-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) { toast("画像が大きすぎます（10MB以下にしてください）"); return; }
  try {
    const bmp = await createImageBitmap(file);
    const side = Math.min(bmp.width, bmp.height);
    const sx = (bmp.width - side) / 2;
    const sy = (bmp.height - side) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = 720; canvas.height = 720;
    canvas.getContext("2d").drawImage(bmp, sx, sy, side, side, 0, 0, 720, 720);
    let blob = await new Promise((r) => canvas.toBlob(r, "image/webp", 0.85));
    if (!blob) blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (blob.size > 2 * 1024 * 1024) { toast("画像が大きすぎます"); return; }
    state.imageBase64 = await blobToBase64(blob);
    const prev = $("#image-preview");
    prev.src = URL.createObjectURL(blob);
    prev.hidden = false;
  } catch {
    toast("画像を読み込めませんでした");
  }
});
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

$("#post-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const err = (msg) => { $("#post-form-error").textContent = msg; };
  err("");
  const type = state.editingPost ? state.editingPost.type : state.tab;
  const fd = new FormData(form);
  const priceType = String(fd.get("priceType") || "amount");
  const payload = {
    type,
    name: String(fd.get("name") || "").trim(),
    title: String(fd.get("title") || "").trim(),
    category: String(fd.get("category") || ""),
    content: String(fd.get("content") || "").trim(),
    linkUrl: String(fd.get("linkUrl") || "").trim(),
    priceType,
    price: priceType === "amount" ? Number(fd.get("price")) : null,
    paymentMethods: fd.getAll("paymentMethods").map(String),
    paymentOther: String(fd.get("paymentOther") || "").trim(),
    website2: String(fd.get("website2") || ""),
  };
  if (type === "lesson") {
    payload.durationMin = fd.get("durationMin") ? Number(fd.get("durationMin")) : null;
    payload.billingType = String(fd.get("billingType") || "");
    payload.sessionsPerMonth = payload.billingType === "monthly" && fd.get("sessionsPerMonth")
      ? Number(fd.get("sessionsPerMonth")) : null;
  }
  if (state.imageBase64) payload.imageBase64 = state.imageBase64;

  // クライアント側の簡易チェック（最終検証はサーバー側）
  if (!payload.name || !payload.title || !payload.content) return err("名前・タイトル・内容を入力してください");
  if (!payload.category) return err("カテゴリーを選択してください");
  if (!/^https:\/\/.+/.test(payload.linkUrl)) return err("SNS／ホームページURLは https:// から始まる形で入力してください");
  if (priceType === "amount" && (!Number.isFinite(payload.price) || payload.price < 0)) return err("金額を入力してください");
  if (type === "lesson" && !payload.billingType) return err("単発払いか月謝かを選択してください");
  if (!$("#agree-checkbox").checked) return err("投稿規約への同意チェックが必要です");

  const btn = $("#post-submit-btn");
  btn.disabled = true;
  try {
    if (state.editingPost) {
      await callFunction("updatePost", {
        postId: state.editingPost.id,
        passcode: state.editingPasscode,
        post: payload,
      });
      closeSheet("post-sheet");
      toast("投稿を更新しました");
    } else {
      const res = await callFunction("createPost", { post: payload });
      closeSheet("post-sheet");
      $("#passcode-value").textContent = res.passcode;
      openSheet("passcode-sheet");
    }
  } catch (ex) {
    err(friendlyError(ex));
  } finally { btn.disabled = false; }
});
$("#passcode-copy-btn").addEventListener("click", () =>
  copyText($("#passcode-value").textContent.trim(), "パスコードをコピーしました"));

// ---------- 問い合わせ ----------
$("#inquiry-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const btn = e.target.querySelector("button[type=submit]");
  btn.disabled = true;
  $("#inquiry-form-error").textContent = "";
  try {
    await callFunction("createInquiry", {
      name: String(fd.get("name") || "").trim(),
      replyTo: String(fd.get("replyTo") || "").trim(),
      kind: String(fd.get("kind") || ""),
      body: String(fd.get("body") || "").trim(),
      website2: String(fd.get("website2") || ""),
    });
    e.target.reset();
    closeSheet("inquiry-sheet");
    toast("問い合わせを送信しました");
  } catch (ex) {
    $("#inquiry-form-error").textContent = friendlyError(ex);
  } finally { btn.disabled = false; }
});

// ---------- Firebase 連携 ----------
function friendlyError(e) {
  const code = e?.code || "";
  const msg = e?.message || "";
  if (code.includes("resource-exhausted")) return "短時間に操作が多すぎます。少し待ってからお試しください";
  if (code.includes("permission-denied")) return "権限がありません";
  if (code.includes("unauthenticated")) return "ログインが必要です";
  if (code.includes("not-found")) return "対象が見つかりませんでした";
  if (code.includes("already-exists")) return msg || "すでに申請されています";
  if (code.includes("invalid-argument")) return msg || "入力内容を確認してください";
  if (code.includes("failed-precondition")) return msg || "現在の状態では実行できません";
  return msg || "エラーが発生しました。時間をおいてお試しください";
}

async function callFunction(name, data) {
  if (!fb) throw new Error("現在準備中です");
  const fn = fb.httpsCallable(fb.functions, name);
  const res = await fn(data);
  return res.data;
}

async function initFirebase() {
  const [{ initializeApp }, firestore, authMod, functionsMod] = await Promise.all([
    import("firebase/app"),
    import("firebase/firestore"),
    import("firebase/auth"),
    import("firebase/functions"),
  ]);
  const app = initializeApp(firebaseConfig);
  if (isAppCheckConfigured()) {
    try {
      const { initializeAppCheck, ReCaptchaV3Provider } = await import("firebase/app-check");
      initializeAppCheck(app, {
        provider: new ReCaptchaV3Provider(RECAPTCHA_SITE_KEY),
        isTokenAutoRefreshEnabled: true,
      });
    } catch (e) {
      console.warn("App Check の初期化に失敗しました", e);
    }
  }
  fb = {
    app,
    db: firestore.getFirestore(app),
    auth: authMod.getAuth(app),
    functions: functionsMod.getFunctions(app, FUNCTIONS_REGION),
    httpsCallable: functionsMod.httpsCallable,
    firestore,
    authMod,
  };

  // 投稿の購読（読み取りのみ公開）
  const q = firestore.query(
    firestore.collection(fb.db, "posts"),
    firestore.orderBy("createdAt", "desc"),
    firestore.limit(300),
  );
  firestore.onSnapshot(q, (snap) => {
    state.posts = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        ...data,
        createdAtMs: data.createdAt?.toMillis ? data.createdAt.toMillis() : 0,
      };
    });
    renderAll();
    if (state.detailPostId && !$("#detail-sheet").hidden) {
      const p = findPost(state.detailPostId);
      if (!p) closeSheet("detail-sheet");
      else if (Boolean(p.deletionPending) !== state.detailDeletionPending) openDetail(p.id);
    }
  }, (e) => {
    console.error("投稿の読み込みに失敗しました", e);
    toast("投稿の読み込みに失敗しました");
  });

  authMod.onAuthStateChanged(fb.auth, async (user) => {
    state.user = user;
    state.isAdmin = Boolean(user?.email && user.emailVerified &&
      ADMIN_EMAILS.map((a) => a.toLowerCase()).includes(user.email.toLowerCase()));
    $("#admin-notify-btn").hidden = !state.isAdmin;
    $("#admin-login-btn").textContent = user ? "管理人ログアウト" : "管理人ログイン";
    $("#admin-status").textContent = user
      ? (state.isAdmin ? `管理人としてログイン中（${user.email}）` : `ログイン中（${user.email}）※管理人権限はありません`)
      : "";
    if (state.isAdmin) refreshAdminBadge();
  });
}

// ---------- 管理人 ----------
async function refreshAdminBadge() {
  try {
    const data = await callFunction("getAdminData", {});
    const count = (data.deletionRequests?.length || 0) +
      (data.inquiries?.filter((i) => !i.handled).length || 0);
    const badge = $("#admin-badge");
    badge.textContent = String(count);
    badge.hidden = count === 0;
    return data;
  } catch (e) {
    console.warn("管理人データの取得に失敗しました", e);
    return null;
  }
}

function fmtDate(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
}

async function openAdmin() {
  openSheet("admin-sheet");
  $("#admin-error").textContent = "";
  $("#admin-deletion-list").innerHTML = "<p>読み込み中…</p>";
  $("#admin-inquiry-list").innerHTML = "";
  const data = await refreshAdminBadge();
  if (!data) {
    $("#admin-error").textContent = "管理人データを取得できませんでした";
    $("#admin-deletion-list").innerHTML = "";
    return;
  }
  renderAdmin(data);
}

function renderAdmin(data) {
  const del = $("#admin-deletion-list");
  if (!data.deletionRequests?.length) {
    del.innerHTML = "<p>削除申請はありません。</p>";
  } else {
    del.innerHTML = data.deletionRequests.map((r) => `
      <div class="admin-card" data-request-id="${esc(r.id)}">
        <h4>${esc(r.postTitle || "(削除済み)")}（${esc(TYPE_LABEL[r.postType] || "")}）</h4>
        <p class="meta">投稿者：${esc(r.postName || "")} ／ 申請：${esc(fmtDate(r.createdAtMs))}</p>
        ${r.reason ? `<p>理由：${esc(r.reason)}</p>` : ""}
        <p>削除用パスキー：<span class="passkey-display">${esc(r.passkey || "取得できません")}</span></p>
        <p class="meta">有効期限：${esc(fmtDate(r.expiresAtMs))} ／ 誤入力：${esc(r.attempts ?? 0)}回</p>
        <p>投稿のSNS：<a href="${esc(r.postLinkUrl || "#")}" target="_blank" rel="noopener noreferrer">${esc(r.postLinkUrl || "")}</a></p>
        <button type="button" class="btn btn-ghost-dark" data-act="copy-passkey">パスキーをコピー</button>
        <button type="button" class="btn btn-ghost-dark" data-act="copy-dm">DM用文面をコピー</button>
        <button type="button" class="btn btn-ghost-dark" data-act="reissue">パスキーを再発行</button>
        <button type="button" class="btn btn-primary" data-act="approve">削除を承認</button>
        <button type="button" class="btn btn-ghost-dark" data-act="reject">却下（投稿を残す）</button>
      </div>`).join("");
    del.querySelectorAll(".admin-card").forEach((card) => {
      const req = data.deletionRequests.find((r) => r.id === card.dataset.requestId);
      card.querySelectorAll("[data-act]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const act = btn.dataset.act;
          if (act === "copy-passkey") return copyText(req.passkey, "パスキーをコピーしました");
          if (act === "copy-dm") {
            const text = `こんにちは。「港区のできる人！」管理人です。\n投稿「${req.postTitle}」の削除申請を受け付けました。\n削除用パスキーは「${req.passkey}」です（有効期限：${fmtDate(req.expiresAtMs)}）。\nサイトで投稿を開き、パスキーを入力すると削除できます。`;
            return copyText(text, "DM用文面をコピーしました");
          }
          btn.disabled = true;
          try {
            if (act === "reissue") {
              await callFunction("reissuePasskey", { requestId: req.id });
              toast("パスキーを再発行しました（旧パスキーは無効です）");
            } else if (act === "approve") {
              if (!confirm("この投稿を削除しますか？")) { btn.disabled = false; return; }
              await callFunction("approveDeletion", { requestId: req.id });
              toast("投稿を削除しました");
            } else if (act === "reject") {
              await callFunction("rejectDeletionRequest", { requestId: req.id });
              toast("削除申請を却下しました");
            }
            openAdmin();
          } catch (e) {
            $("#admin-error").textContent = friendlyError(e);
            btn.disabled = false;
          }
        });
      });
    });
  }

  const inq = $("#admin-inquiry-list");
  if (!data.inquiries?.length) {
    inq.innerHTML = "<p>問い合わせはありません。</p>";
  } else {
    inq.innerHTML = data.inquiries.map((i) => `
      <div class="admin-card" data-inquiry-id="${esc(i.id)}">
        <h4>${esc(i.kind)}${i.handled ? "（対応済み）" : ""}</h4>
        <p class="meta">${esc(i.name)} ／ 返信先：${esc(i.replyTo)} ／ ${esc(fmtDate(i.createdAtMs))}</p>
        <p style="white-space:pre-wrap">${esc(i.body)}</p>
        ${i.handled ? "" : `<button type="button" class="btn btn-primary" data-act="handled">対応済みにする</button>`}
      </div>`).join("");
    inq.querySelectorAll("[data-act=handled]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await callFunction("markInquiryHandled", {
            inquiryId: btn.closest(".admin-card").dataset.inquiryId,
          });
          openAdmin();
        } catch (e) {
          $("#admin-error").textContent = friendlyError(e);
          btn.disabled = false;
        }
      });
    });
  }
}

$("#admin-notify-btn").addEventListener("click", openAdmin);
$("#admin-reload-btn").addEventListener("click", openAdmin);
$("#admin-logout-btn").addEventListener("click", async () => {
  if (fb) await fb.authMod.signOut(fb.auth);
  closeSheet("admin-sheet");
  toast("ログアウトしました");
});
$("#seed-samples-btn").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try {
    const res = await callFunction("seedSamples", {});
    toast(res.seeded > 0 ? `サンプル投稿を${res.seeded}件投入しました` : "サンプル投稿は投入済みです");
  } catch (ex) {
    $("#admin-error").textContent = friendlyError(ex);
  } finally { e.target.disabled = false; }
});
$("#admin-login-btn").addEventListener("click", async () => {
  if (state.demo) { toast("管理人ログインは準備中です（Firebase設定後に使えます）"); return; }
  if (!fb) return;
  if (state.user) {
    await fb.authMod.signOut(fb.auth);
    toast("ログアウトしました");
    return;
  }
  try {
    const provider = new fb.authMod.GoogleAuthProvider();
    await fb.authMod.signInWithPopup(fb.auth, provider);
  } catch (e) {
    console.error(e);
    toast("ログインに失敗しました");
  }
});

// ---------- 起動 ----------
if (state.demo) {
  state.posts = SAMPLE_POSTS;
  $("#demo-banner").hidden = false;
  renderAll();
} else {
  renderAll();
  initFirebase().catch((e) => {
    console.error("Firebase の初期化に失敗しました", e);
    state.demo = true;
    state.posts = SAMPLE_POSTS;
    $("#demo-banner").hidden = false;
    renderAll();
    toast("接続に失敗したためデモ表示に切り替えました");
  });
}
