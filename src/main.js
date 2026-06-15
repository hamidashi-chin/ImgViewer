const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { getCurrentWindow } = window.__TAURI__.window;

// ---- DOM ----
const stage = document.getElementById("stage");
const img = document.getElementById("image");
const welcome = document.getElementById("welcome");
const toastEl = document.getElementById("toast");
const dropOverlay = document.getElementById("drop-overlay");

// ---- 状態 ----
let files = []; // フォルダ内の画像パス一覧
let index = 0; // 表示中のインデックス
let currentDir = null; // 表示中のフォルダ（フォルダ跨ぎ用）
let naturalW = 0;
let naturalH = 0;

// ビュー変換
let mode = "fit"; // "fit" = ウィンドウに収める / "free" = 自由ズーム・パン
let scale = 1; // free のときの実スケール
let rotation = 0; // 回転（度）
let flipH = false;
let flipV = false;
let offsetX = 0; // パン（画面px）
let offsetY = 0;

// ズーム倍率
const ZOOM_COARSE = 1.25; // 通常
const ZOOM_FINE = 1.05; // 小刻み（無段階的）
const WHEEL_COARSE = 1.12;
const WHEEL_FINE = 1.04;

// 先読みキャッシュ（GC されないよう参照を保持）
const prefetchCache = new Map();

// ---- ユーティリティ ----
function basename(p) {
  return p.split(/[\\/]/).pop();
}

let toastTimer = null;
function showToast(text, ms = 1500) {
  toastEl.textContent = text;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), ms);
}

function stageSize() {
  return { w: stage.clientWidth, h: stage.clientHeight };
}

// 現在の回転を考慮して「ウィンドウに収まる」スケールを計算（拡大はしない）
function fitScale() {
  if (!naturalW || !naturalH) return 1;
  const rad = (rotation * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const bboxW = naturalW * c + naturalH * s;
  const bboxH = naturalW * s + naturalH * c;
  const { w, h } = stageSize();
  return Math.min(w / bboxW, h / bboxH, 1);
}

function currentScale() {
  return mode === "fit" ? fitScale() : scale;
}

// 回転・スケールを反映した、画面上の見かけサイズ
function displayedSize() {
  const s = currentScale();
  const rad = (rotation * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const sn = Math.abs(Math.sin(rad));
  return {
    w: (naturalW * c + naturalH * sn) * s,
    h: (naturalW * sn + naturalH * c) * s,
  };
}

// パンが画像の外（余白）へ行かないようにクランプ
function clampOffsets() {
  const { w, h } = displayedSize();
  const vs = stageSize();
  const maxX = Math.max(0, (w - vs.w) / 2);
  const maxY = Math.max(0, (h - vs.h) / 2);
  offsetX = Math.min(maxX, Math.max(-maxX, offsetX));
  offsetY = Math.min(maxY, Math.max(-maxY, offsetY));
}

function applyTransform() {
  const s = currentScale();
  const sx = s * (flipH ? -1 : 1);
  const sy = s * (flipV ? -1 : 1);
  const ox = mode === "fit" ? 0 : offsetX;
  const oy = mode === "fit" ? 0 : offsetY;
  img.style.transform =
    `translate(-50%, -50%) translate(${ox}px, ${oy}px) ` +
    `rotate(${rotation}deg) scale(${sx}, ${sy})`;
}

// ---- 表示 ----
function show(i) {
  if (files.length === 0) return;
  index = Math.max(0, Math.min(i, files.length - 1));
  const path = files[index];

  // 画像を切り替えるときはビューをリセット
  mode = "fit";
  rotation = 0;
  flipH = false;
  flipV = false;
  offsetX = 0;
  offsetY = 0;

  img.classList.remove("loaded");
  img.onload = () => {
    naturalW = img.naturalWidth;
    naturalH = img.naturalHeight;
    img.classList.add("loaded");
    applyTransform();
    prefetch();
  };
  img.onerror = () => {
    showToast(`開けませんでした: ${basename(path)}`, 2500);
  };
  img.src = convertFileSrc(path);

  welcome.classList.add("hidden");
  showToast(`${index + 1} / ${files.length}   ${basename(path)}`);
}

function prefetch() {
  const wanted = new Set();
  for (const d of [1, -1, 2, -2, 3]) {
    const j = index + d;
    if (j >= 0 && j < files.length) {
      const path = files[j];
      wanted.add(path);
      if (!prefetchCache.has(path)) {
        const im = new Image();
        im.src = convertFileSrc(path);
        prefetchCache.set(path, im);
      }
    }
  }
  // 遠い画像はキャッシュから外す
  for (const key of prefetchCache.keys()) {
    if (!wanted.has(key) && key !== files[index]) prefetchCache.delete(key);
  }
}

// ---- ナビゲーション ----
function next() {
  if (files.length === 0) return;
  show(index < files.length - 1 ? index + 1 : 0);
}
function prev() {
  if (files.length === 0) return;
  show(index > 0 ? index - 1 : files.length - 1);
}

// ---- フォルダ跨ぎ（Tab / Shift+Tab） ----
async function crossFolder(delta) {
  if (!currentDir) return;
  try {
    const res = await invoke("sibling_dirs", { path: currentDir });
    const dirs = res.dirs || [];
    const target = res.current + delta;
    if (target < 0) {
      showToast("前のフォルダはありません");
      return;
    }
    if (target >= dirs.length) {
      showToast("次のフォルダはありません");
      return;
    }
    await openPath(dirs[target]);
    showToast(`📁 ${basename(dirs[target])}   (${res.current + 1 + delta}/${dirs.length})`);
  } catch (e) {
    showToast(`エラー: ${e}`, 3000);
  }
}

// ---- 回転・反転 ----
function rotateBy(delta) {
  if (files.length === 0) return;
  rotation = (rotation + delta) % 360;
  applyTransform();
  showToast(`回転 ${Math.round(((rotation % 360) + 360) % 360)}°`);
}
function toggleFlipH() {
  flipH = !flipH;
  applyTransform();
  showToast(flipH ? "左右反転 ON" : "左右反転 OFF");
}
function toggleFlipV() {
  flipV = !flipV;
  applyTransform();
  showToast(flipV ? "上下反転 ON" : "上下反転 OFF");
}

// ---- ズーム ----
function zoomAt(factor, cx, cy) {
  if (files.length === 0) return;
  const { w, h } = stageSize();
  const centerX = w / 2;
  const centerY = h / 2;

  if (mode === "fit") {
    // fit から free へ移行：今の見た目スケールを引き継ぐ
    scale = fitScale();
    offsetX = 0;
    offsetY = 0;
    mode = "free";
  }

  const newScale = Math.max(0.02, Math.min(scale * factor, 40));
  const f = newScale / scale;

  // カーソル位置 (cx,cy) を固定したままズーム
  const imgCenterX = centerX + offsetX;
  const imgCenterY = centerY + offsetY;
  offsetX += (cx - imgCenterX) * (1 - f);
  offsetY += (cy - imgCenterY) * (1 - f);
  scale = newScale;

  applyTransform();
  showToast(`${Math.round(scale * 100)}%`);
}

function zoomCenter(factor) {
  zoomAt(factor, stage.clientWidth / 2, stage.clientHeight / 2);
}

function fitToWindow() {
  mode = "fit";
  offsetX = 0;
  offsetY = 0;
  applyTransform();
  showToast("フィット");
}

function actualSize() {
  mode = "free";
  scale = 1;
  offsetX = 0;
  offsetY = 0;
  applyTransform();
  showToast("100%");
}

// ---- 上下スクロール（↑↓ = 小刻み / Shift+↑↓ = 大きく） ----
function scrollBy(dx, dy) {
  if (files.length === 0 || mode !== "free") return;
  offsetX += dx;
  offsetY += dy;
  clampOffsets();
  applyTransform();
}

// ---- 開く ----
async function openPath(path) {
  try {
    const res = await invoke("list_dir_images", { path });
    if (!res.files || res.files.length === 0) {
      showToast("このフォルダに画像がありません", 2500);
      return;
    }
    files = res.files;
    currentDir = res.dir;
    prefetchCache.clear();
    show(res.current);
  } catch (e) {
    showToast(`エラー: ${e}`, 3000);
  }
}

async function openFolderDialog() {
  try {
    const selected = await invoke("plugin:dialog|open", {
      options: { directory: true, multiple: false, recursive: false },
    });
    if (selected) openPath(selected);
  } catch (e) {
    showToast(`ダイアログを開けません: ${e}`, 3000);
  }
}

async function toggleFullscreen() {
  const win = getCurrentWindow();
  const isFs = await win.isFullscreen();
  await win.setFullscreen(!isFs);
}

// ---- 入力: キーボード ----
window.addEventListener("keydown", async (e) => {
  // ⌘N: 現フォルダを複製した新しいウィンドウ
  if (e.metaKey && (e.key === "n" || e.key === "N")) {
    e.preventDefault();
    invoke("open_new_window", {
      path: files.length > 0 ? files[index] : null,
    }).catch((err) => showToast(`ウィンドウを開けません: ${err}`, 3000));
    return;
  }

  // ズーム（物理キーで判定 / Shift で小刻み）
  if (e.code === "Equal" || e.code === "NumpadAdd") {
    e.preventDefault();
    zoomCenter(e.shiftKey ? ZOOM_FINE : ZOOM_COARSE);
    return;
  }
  if (e.code === "Minus" || e.code === "NumpadSubtract") {
    e.preventDefault();
    zoomCenter(e.shiftKey ? 1 / ZOOM_FINE : 1 / ZOOM_COARSE);
    return;
  }

  // 矢印キー
  if (
    e.key === "ArrowRight" ||
    e.key === "ArrowLeft" ||
    e.key === "ArrowUp" ||
    e.key === "ArrowDown"
  ) {
    e.preventDefault();
    const vh = stage.clientHeight;
    const small = Math.max(40, vh * 0.1);
    const big = vh * 0.85;
    if (e.key === "ArrowRight") e.shiftKey ? rotateBy(1) : next();
    else if (e.key === "ArrowLeft") e.shiftKey ? rotateBy(-1) : prev();
    else if (e.key === "ArrowUp") scrollBy(0, e.shiftKey ? big : small);
    else if (e.key === "ArrowDown") scrollBy(0, -(e.shiftKey ? big : small));
    return;
  }

  // フォルダ跨ぎ
  if (e.key === "Tab") {
    e.preventDefault();
    crossFolder(e.shiftKey ? -1 : 1);
    return;
  }

  switch (e.key) {
    case "Home":
      e.preventDefault();
      show(0);
      break;
    case "End":
      e.preventDefault();
      show(files.length - 1);
      break;
    case "r":
    case "R":
    case "]":
      rotateBy(90);
      break;
    case "l":
    case "L":
    case "[":
      rotateBy(-90);
      break;
    case "h":
    case "H":
      toggleFlipH();
      break;
    case "v":
    case "V":
      toggleFlipV();
      break;
    case "f":
    case "F":
      toggleFullscreen();
      break;
    case "0":
      fitToWindow();
      break;
    case "1":
      actualSize();
      break;
    case "o":
    case "O":
      openFolderDialog();
      break;
    case "Escape":
      if (await getCurrentWindow().isFullscreen()) {
        await getCurrentWindow().setFullscreen(false);
      }
      break;
  }
});

// ---- 入力: ホイールでズーム（Shift で小刻み） ----
stage.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (files.length === 0) return;
    const step = e.shiftKey ? WHEEL_FINE : WHEEL_COARSE;
    const factor = e.deltaY < 0 ? step : 1 / step;
    zoomAt(factor, e.clientX, e.clientY);
  },
  { passive: false }
);

// ---- 入力: ドラッグでパン ----
let dragging = false;
let dragMoved = false;
let lastX = 0;
let lastY = 0;

stage.addEventListener("mousedown", (e) => {
  if (files.length === 0 || e.button !== 0) return;
  dragging = true;
  dragMoved = false;
  lastX = e.clientX;
  lastY = e.clientY;
});

window.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  if (!dragMoved && Math.abs(dx) + Math.abs(dy) < 3) return;
  dragMoved = true;
  img.classList.add("dragging");

  if (mode === "fit") {
    // ドラッグし始めたら自由モードへ
    scale = fitScale();
    mode = "free";
  }
  offsetX += dx;
  offsetY += dy;
  lastX = e.clientX;
  lastY = e.clientY;
  applyTransform();
});

window.addEventListener("mouseup", () => {
  dragging = false;
  img.classList.remove("dragging");
});

// ダブルクリックで フィット ⇄ 100% を切替
stage.addEventListener("dblclick", () => {
  if (files.length === 0) return;
  if (mode === "fit") actualSize();
  else fitToWindow();
});

// ---- 入力: ドラッグ＆ドロップ（Tauri） ----
listen("tauri://drag-enter", () => dropOverlay.classList.add("active"));
listen("tauri://drag-over", () => dropOverlay.classList.add("active"));
listen("tauri://drag-leave", () => dropOverlay.classList.remove("active"));
listen("tauri://drag-drop", (e) => {
  dropOverlay.classList.remove("active");
  const paths = e.payload && e.payload.paths;
  if (paths && paths.length > 0) openPath(paths[0]);
});

// ---- ウィンドウリサイズ時、フィット表示を追従 ----
window.addEventListener("resize", () => {
  if (mode === "fit") applyTransform();
});

// ---- 起動時に開くパスの決定 ----
// 1) ⌘N / 新規ウィンドウ生成時に初期化スクリプトで渡されたパス
// 2) Finder から「ImgViewer で開く」コールドスタート時の保留パス
if (window.__OPEN_PATH__) {
  openPath(window.__OPEN_PATH__);
} else {
  invoke("take_pending_open")
    .then((p) => {
      if (p) openPath(p);
    })
    .catch(() => {});
}
