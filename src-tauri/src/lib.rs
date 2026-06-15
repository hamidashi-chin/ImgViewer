use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// Image extensions that browsers / WebView can render.
const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jfif", "png", "gif", "webp", "bmp", "avif", "svg", "ico",
];

#[derive(Serialize)]
struct ListResult {
    /// Absolute paths of every image in the directory, naturally sorted.
    files: Vec<String>,
    /// Index of the file that was opened (0 when a directory was dropped).
    current: usize,
    /// The directory that was scanned.
    dir: String,
}

fn is_image(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| IMAGE_EXTS.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

/// Natural / human order so that `img2.png` sorts before `img10.png`.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();

    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ca), Some(cb)) => {
                if ca.is_ascii_digit() && cb.is_ascii_digit() {
                    // Compare runs of digits by numeric value.
                    let mut na = String::new();
                    while let Some(&c) = ai.peek() {
                        if c.is_ascii_digit() {
                            na.push(c);
                            ai.next();
                        } else {
                            break;
                        }
                    }
                    let mut nb = String::new();
                    while let Some(&c) = bi.peek() {
                        if c.is_ascii_digit() {
                            nb.push(c);
                            bi.next();
                        } else {
                            break;
                        }
                    }
                    let va = na.trim_start_matches('0');
                    let vb = nb.trim_start_matches('0');
                    let ord = va.len().cmp(&vb.len()).then_with(|| va.cmp(vb));
                    if ord != Ordering::Equal {
                        return ord;
                    }
                } else {
                    let la = ca.to_ascii_lowercase();
                    let lb = cb.to_ascii_lowercase();
                    if la != lb {
                        return la.cmp(&lb);
                    }
                    ai.next();
                    bi.next();
                }
            }
        }
    }
}

#[derive(Serialize)]
struct SiblingResult {
    /// 同階層で画像を含むディレクトリ（自然順）。
    dirs: Vec<String>,
    /// 現在のディレクトリの位置。
    current: usize,
}

fn dir_has_image(dir: &Path) -> bool {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_file() && is_image(&p) {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
fn sibling_dirs(path: String) -> Result<SiblingResult, String> {
    let p = Path::new(&path);
    let dir: PathBuf = if p.is_dir() {
        p.to_path_buf()
    } else {
        p.parent()
            .map(|d| d.to_path_buf())
            .ok_or_else(|| "no parent directory".to_string())?
    };
    let parent = dir
        .parent()
        .ok_or_else(|| "no parent directory".to_string())?;

    let mut dirs: Vec<PathBuf> = std::fs::read_dir(parent)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_dir() && dir_has_image(p))
        .collect();

    // 現在のディレクトリは必ず含める（既に画像を表示中なので普通は含まれる）
    if !dirs.iter().any(|d| d == &dir) {
        dirs.push(dir.clone());
    }

    dirs.sort_by(|a, b| {
        let an = a.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let bn = b.file_name().and_then(|n| n.to_str()).unwrap_or("");
        natural_cmp(an, bn)
    });

    let dirs: Vec<String> = dirs
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let cur = dir.to_string_lossy().to_string();
    let current = dirs.iter().position(|d| d == &cur).unwrap_or(0);

    Ok(SiblingResult { dirs, current })
}

#[tauri::command]
fn list_dir_images(path: String) -> Result<ListResult, String> {
    let p = Path::new(&path);
    let dir: PathBuf = if p.is_dir() {
        p.to_path_buf()
    } else {
        p.parent()
            .map(|d| d.to_path_buf())
            .ok_or_else(|| "no parent directory".to_string())?
    };

    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file() && is_image(p))
        .collect();

    files.sort_by(|a, b| {
        let an = a.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let bn = b.file_name().and_then(|n| n.to_str()).unwrap_or("");
        natural_cmp(an, bn)
    });

    let files: Vec<String> = files
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();

    let current = if p.is_file() {
        files.iter().position(|f| f == &path).unwrap_or(0)
    } else {
        0
    };

    Ok(ListResult {
        files,
        current,
        dir: dir.to_string_lossy().to_string(),
    })
}

/// 起動直後の「このファイルで開かれた」パスを保持しておくための状態。
/// （Finder からダブルクリック等で開いたとき、まだフロントが listen していない
///   タイミングで通知が来るため、一旦ここに溜めてフロントから取りに来る）
#[derive(Default)]
struct PendingOpen(Mutex<Option<String>>);

/// フロントが起動時に呼んで、保留中の「開くファイル」を受け取る。
#[tauri::command]
fn take_pending_open(state: tauri::State<PendingOpen>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

/// 新しいビューワーウィンドウを生成する。
/// `path` を渡すとそのフォルダ・画像を開いた状態で開く（⌘N の「現フォルダ複製」用）。
fn create_window(app: &tauri::AppHandle, path: Option<String>) -> tauri::Result<()> {
    static COUNTER: AtomicUsize = AtomicUsize::new(1);
    let n = COUNTER.fetch_add(1, AtomicOrdering::Relaxed);
    let label = format!("viewer-{n}");

    // 開くパスは初期化スクリプトでウィンドウ側に渡す（JSON で安全にエスケープ）
    let script = format!(
        "window.__OPEN_PATH__ = {};",
        serde_json::to_string(&path).unwrap_or_else(|_| "null".into())
    );

    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("ImgViewer")
        .inner_size(1100.0, 750.0)
        .initialization_script(&script)
        .build()?;
    Ok(())
}

#[tauri::command]
fn open_new_window(app: tauri::AppHandle, path: Option<String>) -> Result<(), String> {
    create_window(&app, path).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(PendingOpen::default())
        .invoke_handler(tauri::generate_handler![
            list_dir_images,
            sibling_dirs,
            take_pending_open,
            open_new_window
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // 起動が完了したか（コールドスタートと起動中の区別に使う）
    let ready = Arc::new(AtomicBool::new(false));

    app.run(move |app_handle, event| match event {
        tauri::RunEvent::Ready => {
            ready.store(true, AtomicOrdering::Relaxed);
        }
        // macOS で「ImgViewer で開く」やデフォルトアプリ起動時に届くイベント
        tauri::RunEvent::Opened { urls } => {
            let paths: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .collect();

            if !ready.load(AtomicOrdering::Relaxed) {
                // コールドスタート：最初のウィンドウに表示させる
                if let Some(first) = paths.first() {
                    if let Some(state) = app_handle.try_state::<PendingOpen>() {
                        if let Ok(mut g) = state.0.lock() {
                            *g = Some(first.clone());
                        }
                    }
                }
            } else {
                // 起動中：開いたファイルごとに新しいウィンドウ
                for p in paths {
                    let _ = create_window(app_handle, Some(p));
                }
            }
        }
        _ => {}
    });
}
