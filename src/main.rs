mod browser_fallback;
mod windows_token;

use axum::{
    extract::{ConnectInfo, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{delete, get, put},
    Json, Router,
};
use photoframe_sync::organization::{
    Move as OrganizationMove, Options as OrganizationOptions, Plan as OrganizationPlan,
};
use photoframe_sync::{
    add_album_photo, album_photo_ids, create_album, create_virtual_album, date_memories,
    deactivate_source, delete_album, exact_duplicates, generate_media_for_source,
    generate_media_for_source_with_progress, init, list_albums, meta, organization,
    page_with_folders, perceptual_duplicates, registered_source_roots, remove_album_photo,
    resolve_preview, scan, scan_additional_source, scan_additional_source_with_progress,
    scan_registered_root, scan_registered_root_with_progress, scan_with_progress, timeline,
    validate_preview_jpeg, virtual_album_photo_ids, VirtualAlbumRule, MAX_PREVIEW_BYTES,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions},
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, RwLock,
    },
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::WebviewWindowBuilder,
    Manager, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

#[derive(Clone, Serialize)]
struct ScanProgress {
    active: bool,
    phase: String,
    files_processed: usize,
    bytes_hashed: u64,
    total_files: Option<usize>,
    message: Option<String>,
}

impl Default for ScanProgress {
    fn default() -> Self {
        Self {
            active: false,
            phase: "idle".into(),
            files_processed: 0,
            bytes_hashed: 0,
            total_files: None,
            message: None,
        }
    }
}

#[derive(Clone)]
struct AppState {
    db: Arc<Mutex<Connection>>,
    root: Arc<RwLock<Option<PathBuf>>>,
    scan_ok: Arc<AtomicBool>,
    scan_progress: Arc<RwLock<ScanProgress>>,
    organization_root: Arc<RwLock<Option<PathBuf>>>,
    data_dir: PathBuf,
    api_port: u16,
    lan_enabled: bool,
    pairing_token: Arc<RwLock<Option<String>>>,
    _catalog_lock: Arc<File>,
    desk_test_root: Option<PathBuf>,
    desk_test_hashes: Option<Vec<String>>,
    desk_test_id: Option<Uuid>,
    desk_gateway: Option<DeskGateway>,
}

fn publish_scan_progress(state: &AppState, progress: ScanProgress) {
    if let Ok(mut current) = state.scan_progress.write() {
        *current = progress;
    }
}

fn scan_progress(
    active: bool,
    phase: &str,
    files: usize,
    bytes: u64,
    total: Option<usize>,
    message: Option<String>,
) -> ScanProgress {
    ScanProgress {
        active,
        phase: phase.into(),
        files_processed: files,
        bytes_hashed: bytes,
        total_files: total,
        message,
    }
}

#[derive(Deserialize)]
struct Paging {
    page_size: Option<usize>,
    include_folder: Option<bool>,
    cursor: Option<String>,
    library_id: Option<String>,
    generation: Option<String>,
    revision: Option<u64>,
}

#[derive(Deserialize)]
struct FavoriteUpdate {
    favorite: bool,
}

#[derive(Deserialize)]
struct CreateAlbumRequest {
    name: String,
}

#[derive(Deserialize)]
struct CreateVirtualAlbumRequest {
    name: String,
    rule: VirtualAlbumRule,
}

#[derive(Deserialize)]
struct MemoryQuery {
    month_day: Option<String>,
    before_year: Option<i32>,
}

#[derive(Deserialize)]
struct AlbumPaging {
    offset: Option<usize>,
    page_size: Option<usize>,
}

#[derive(Serialize)]
struct OrganizationPreview {
    valid: bool,
    moves: Vec<OrganizationMove>,
    error: Option<String>,
    conflicts: Vec<String>,
}

async fn desktop() -> Html<&'static str> {
    Html(include_str!("../apps/desktop/index.html"))
}
async fn desktop_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../apps/desktop/app.js"),
    )
}
async fn desktop_css() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("../apps/desktop/app.css"),
    )
}
async fn ipad() -> Html<&'static str> {
    Html(include_str!("../ipad/index.html"))
}
async fn ipad_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("../ipad/app.js"),
    )
}
async fn ipad_css() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("../ipad/styles.css"),
    )
}

async fn health(State(s): State<AppState>) -> impl IntoResponse {
    let ready = s.scan_ok.load(Ordering::Acquire);
    Json(serde_json::json!({
        "ok": ready,
        "status": if ready { "ready" } else { "degraded" },
        "architecture": "A",
        "api_origin": format!("http://127.0.0.1:{}", s.api_port),
        "source_configured": s.root.read().map(|r| r.is_some()).unwrap_or(false),
        "message": if ready { "Catalog scan completed" } else { "Choose an available photo folder; no missing-file evidence has been inferred" }
    }))
}

async fn scan_progress_api(State(s): State<AppState>) -> impl IntoResponse {
    match s.scan_progress.read() {
        Ok(progress) => Json(progress.clone()).into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "scan progress unavailable",
        )
            .into_response(),
    }
}

async fn snapshot(
    State(s): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Query(q): Query<Paging>,
) -> Result<Response, (StatusCode, String)> {
    let include_folder = q.include_folder.unwrap_or(false);
    if include_folder && (!is_loopback_peer(remote) || s.desk_gateway.is_some()) {
        return Err((StatusCode::FORBIDDEN, "folder data is local-only".into()));
    }
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    let exp = match (q.library_id, q.generation, q.revision) {
        (Some(l), Some(g), Some(r)) => Some((l, g, r)),
        (None, None, None) => None,
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                "identity tuple must be complete".into(),
            ))
        }
    };
    let snapshot = page_with_folders(
        &db,
        q.cursor.as_deref(),
        q.page_size.unwrap_or(100),
        exp,
        include_folder,
    )
    .map_err(|e| (StatusCode::CONFLICT, e.to_string()))?;
    drop(db);
    let mut response = Json(snapshot).into_response();
    if include_folder {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    Ok(response)
}

#[derive(Serialize)]
struct SourceAvailability {
    #[serde(flatten)]
    source: photoframe_sync::SourceRoot,
    availability: &'static str,
}

async fn sources_api(
    State(s): State<AppState>,
) -> Result<Json<Vec<SourceAvailability>>, (StatusCode, String)> {
    let roots = {
        let db = s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
        registered_source_roots(&db)
            .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    };
    let rows = tokio::task::spawn_blocking(move || {
        roots.into_iter().map(|source| {
            let availability = if source.status != "active" {
                "inactive"
            } else if desk_regular_path(&source.canonical_root, true).is_err() {
                "unavailable"
            } else {
                match source.canonical_root.canonicalize() {
                    Ok(path) if path == source.canonical_root => {
                        if std::fs::read_dir(&path).is_ok() { "readable" } else { "unavailable" }
                    }
                    Ok(_) => "path_changed",
                    Err(_) => "unavailable",
                }
            };
            SourceAvailability { source, availability }
        }).collect::<Vec<_>>()
    }).await.map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(Json(rows))
}

async fn albums_api(
    State(s): State<AppState>,
) -> Result<Json<Vec<photoframe_sync::AlbumSummary>>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    list_albums(&db)
        .map(|albums| {
            Json(
                albums
                    .into_iter()
                    .filter(|album| album.kind == "manual")
                    .collect(),
            )
        })
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn virtual_albums_api(
    State(s): State<AppState>,
) -> Result<Json<Vec<photoframe_sync::AlbumSummary>>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    list_albums(&db)
        .map(|albums| {
            Json(
                albums
                    .into_iter()
                    .filter(|album| album.kind == "virtual")
                    .collect(),
            )
        })
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn create_virtual_album_api(
    State(s): State<AppState>,
    Json(request): Json<CreateVirtualAlbumRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    if !s.scan_ok.load(Ordering::Acquire) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "library is not fully validated".into(),
        ));
    }
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    let id = create_virtual_album(&db, &request.name, &request.rule)
        .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({"album_id": id})),
    ))
}

async fn virtual_album_photos_api(
    State(s): State<AppState>,
    axum::extract::Path(album_id): axum::extract::Path<String>,
    Query(query): Query<AlbumPaging>,
) -> Result<Json<Vec<String>>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    virtual_album_photo_ids(
        &db,
        &album_id,
        query.offset.unwrap_or(0),
        query.page_size.unwrap_or(100),
    )
    .map(Json)
    .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))
}

async fn memories_api(
    State(s): State<AppState>,
    Query(query): Query<MemoryQuery>,
) -> Result<Json<Vec<photoframe_sync::DateMemory>>, (StatusCode, String)> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let today = photoframe_sync::utc_date(now);
    let month_day = query.month_day.unwrap_or_else(|| today[5..].to_string());
    let current_year = today[..4].parse::<i32>().unwrap_or(1970);
    let before_year = query.before_year.unwrap_or(current_year);
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    date_memories(&db, &month_day, before_year)
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))
}

async fn create_album_api(
    State(s): State<AppState>,
    Json(request): Json<CreateAlbumRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    if !s.scan_ok.load(Ordering::Acquire) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "library is not fully validated".into(),
        ));
    }
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    let id = create_album(&db, &request.name)
        .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({"album_id": id})),
    ))
}

async fn album_photos_api(
    State(s): State<AppState>,
    axum::extract::Path(album_id): axum::extract::Path<String>,
    Query(query): Query<AlbumPaging>,
) -> Result<Json<Vec<String>>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    album_photo_ids(
        &db,
        &album_id,
        query.offset.unwrap_or(0),
        query.page_size.unwrap_or(100),
    )
    .map(Json)
    .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))
}

async fn add_album_photo_api(
    State(s): State<AppState>,
    axum::extract::Path((album_id, uid)): axum::extract::Path<(String, String)>,
) -> Result<StatusCode, (StatusCode, String)> {
    if !s.scan_ok.load(Ordering::Acquire) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "library is not fully validated".into(),
        ));
    }
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    add_album_photo(&db, &album_id, &uid, 0)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

// PF18: synthetic loopback-only browser desk. Never expose via a proxy.
type DeskHttpError = (StatusCode, String);
fn desk_conflict() -> DeskHttpError {
    (StatusCode::CONFLICT, "catalog or album changed; refresh".into())
}
fn desk_internal(_: rusqlite::Error) -> DeskHttpError {
    (StatusCode::INTERNAL_SERVER_ERROR, "album transaction failed".into())
}
fn desk_guard(s: &AppState, remote: SocketAddr, headers: &HeaderMap, write: bool) -> Result<(), DeskHttpError> {
    let host = format!("127.0.0.1:{}", s.api_port);
    if s.desk_gateway.is_some() {
        return desk_gateway_guard(s, remote, headers, true, write);
    }
    let origin = format!("http://{host}");
    if s.lan_enabled || !is_loopback_peer(remote) || s.desk_test_id.is_none()
        || headers.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(host.as_str())
        || (write && headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) != Some(origin.as_str()))
    {
        return Err((StatusCode::FORBIDDEN, "synthetic same-origin loopback session required".into()));
    }
    Ok(())
}
async fn desk_capabilities_api(
    State(s): State<AppState>, ConnectInfo(remote): ConnectInfo<SocketAddr>, headers: HeaderMap,
) -> Result<Json<serde_json::Value>, DeskHttpError> {
    desk_guard(&s, remote, &headers, false)?;
    let db = s.db.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    desk_test_catalog_root(&s, &db).map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "synthetic source not validated".into()))?;
    Ok(Json(serde_json::json!({"album_write":true,"session":s.desk_test_id,"transport":if s.desk_gateway.is_some(){"https-gateway"}else{"loopback"}})))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DeskAlbumItem {
    uid: String,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeskAlbumBatch {
    library_id: String,
    generation: String,
    revision: u64,
    album_id: String,
    items: Vec<DeskAlbumItem>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeskAlbumUndo {
    library_id: String,
    generation: String,
    revision: u64,
    receipt: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeskAlbumCreate {
    library_id: String,
    generation: String,
    revision: u64,
    name: String,
}
#[derive(Deserialize, Serialize)]
struct DeskUndoReceipt {
    receipt: String,
    library_id: String,
    generation: String,
    revision: u64,
    album_id: String,
    added: Vec<DeskAlbumItem>,
}
// One ephemeral receipt per connection. Legacy desktop changes also invalidate it,
// even when those APIs do not increment the catalog revision. No schema migration.
fn desk_receipt_setup(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("
        CREATE TEMP TABLE IF NOT EXISTS desk_album_receipt (payload TEXT NOT NULL);
        CREATE TEMP TRIGGER IF NOT EXISTS desk_receipt_insert AFTER INSERT ON main.album_items
            BEGIN DELETE FROM desk_album_receipt; END;
        CREATE TEMP TRIGGER IF NOT EXISTS desk_receipt_delete AFTER DELETE ON main.album_items
            BEGIN DELETE FROM desk_album_receipt; END;
        CREATE TEMP TRIGGER IF NOT EXISTS desk_receipt_update AFTER UPDATE ON main.album_items
            BEGIN DELETE FROM desk_album_receipt; END;
        CREATE TEMP TRIGGER IF NOT EXISTS desk_receipt_album_delete AFTER DELETE ON main.albums
            BEGIN DELETE FROM desk_album_receipt; END;
        CREATE TEMP TRIGGER IF NOT EXISTS desk_receipt_album_update AFTER UPDATE ON main.albums
            BEGIN DELETE FROM desk_album_receipt; END;
    ")
}
fn desk_identity(db: &Connection, library: &str, generation: &str, revision: u64) -> Result<(), DeskHttpError> {
    if meta(db, "library_id").map_err(desk_internal)? != library
        || meta(db, "generation").map_err(desk_internal)? != generation
        || photoframe_sync::revision(db).map_err(desk_internal)? != revision {
        return Err(desk_conflict());
    }
    Ok(())
}
fn desk_next_revision(db: &Connection, revision: u64) -> Result<u64, DeskHttpError> {
    let next = revision.checked_add(1).filter(|n| *n <= i64::MAX as u64).ok_or_else(desk_conflict)?;
    db.execute("UPDATE meta SET value=?1 WHERE key='revision'", [next.to_string()]).map_err(desk_internal)?;
    Ok(next)
}
async fn desk_album_batch_api(
    State(s): State<AppState>, ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap, Json(request): Json<DeskAlbumBatch>,
) -> Result<Json<serde_json::Value>, DeskHttpError> {
    desk_guard(&s, remote, &headers, true)?;
    let mut db = s.db.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    desk_test_catalog_root(&s, &db).map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "synthetic source not validated".into()))?;
    desk_album_batch(&mut db, request).map(Json)
}
fn desk_album_batch(db: &mut Connection, request: DeskAlbumBatch) -> Result<serde_json::Value, DeskHttpError> {
    let invalid = || (StatusCode::BAD_REQUEST, "invalid album batch".to_string());
    if request.items.is_empty() || request.items.len() > 48 || request.album_id.is_empty() || request.album_id.len() > 128 {
        return Err(invalid());
    }
    let mut seen = std::collections::HashSet::new();
    for item in &request.items {
        if item.uid.is_empty() || item.uid.len() > 128 || item.sha256.len() != 64 ||
            !item.sha256.bytes().all(|b| b.is_ascii_hexdigit()) || !seen.insert(item.uid.as_str()) {
            return Err(invalid());
        }
    }
    desk_receipt_setup(db).map_err(desk_internal)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(desk_internal)?;
    desk_identity(&tx, &request.library_id, &request.generation, request.revision)?;
    let manual: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM albums WHERE album_id=?1 AND kind='manual')",
        [&request.album_id], |r| r.get(0)).map_err(desk_internal)?;
    if !manual { return Err(desk_conflict()); }
    for item in &request.items {
        let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM photos WHERE uid=?1 AND sha256=?2 AND status='active')",
            rusqlite::params![item.uid,item.sha256], |r| r.get(0)).map_err(desk_internal)?;
        if !valid { return Err(desk_conflict()); }
    }
    let mut added = Vec::new();
    for item in &request.items {
        if add_album_photo(&tx, &request.album_id, &item.uid, 0).map_err(desk_internal)? {
            added.push(DeskAlbumItem {uid:item.uid.clone(), sha256:item.sha256.clone()});
        }
    }
    tx.execute("DELETE FROM temp.desk_album_receipt", []).map_err(desk_internal)?;
    let revision = if added.is_empty() { request.revision } else { desk_next_revision(&tx, request.revision)? };
    let receipt = if added.is_empty() { None } else {
        let id = Uuid::new_v4().to_string();
        let record = DeskUndoReceipt {receipt:id.clone(),library_id:request.library_id.clone(),
            generation:request.generation.clone(),revision,album_id:request.album_id.clone(),added};
        let payload = serde_json::to_string(&record).map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR,"receipt serialization".into()))?;
        tx.execute("INSERT INTO temp.desk_album_receipt(payload) VALUES(?1)", [payload]).map_err(desk_internal)?;
        Some((id, record.added.into_iter().map(|i| i.uid).collect::<Vec<_>>()))
    };
    let (receipt, added) = match receipt {Some((id, ids)) => (Some(id),ids), None => (None,Vec::new())};
    tx.commit().map_err(desk_internal)?;
    Ok(serde_json::json!({"revision":revision,"album_id":request.album_id,"added":added,"receipt":receipt,
        "confirmed":request.items.iter().map(|i| &i.uid).collect::<Vec<_>>() }))
}
async fn desk_album_undo_api(
    State(s): State<AppState>, ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap, Json(request): Json<DeskAlbumUndo>,
) -> Result<Json<serde_json::Value>, DeskHttpError> {
    desk_guard(&s, remote, &headers, true)?;
    let mut db = s.db.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    desk_test_catalog_root(&s, &db).map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "synthetic source not validated".into()))?;
    desk_album_undo(&mut db, request).map(Json)
}
fn desk_album_undo(db: &mut Connection, request: DeskAlbumUndo) -> Result<serde_json::Value, DeskHttpError> {
    desk_receipt_setup(db).map_err(desk_internal)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(desk_internal)?;
    desk_identity(&tx, &request.library_id, &request.generation, request.revision)?;
    let payload: String = tx.query_row("SELECT payload FROM temp.desk_album_receipt", [], |r| r.get(0))
        .map_err(|e| if matches!(e,rusqlite::Error::QueryReturnedNoRows) {desk_conflict()} else {desk_internal(e)})?;
    let record: DeskUndoReceipt = serde_json::from_str(&payload).map_err(|_| desk_conflict())?;
    if record.receipt != request.receipt || record.revision != request.revision
        || record.library_id != request.library_id || record.generation != request.generation {
        return Err(desk_conflict());
    }
    for item in &record.added {
        let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM photos p JOIN album_items i ON i.uid=p.uid
            JOIN albums a ON a.album_id=i.album_id WHERE p.uid=?1 AND p.sha256=?2 AND p.status='active'
            AND a.album_id=?3 AND a.kind='manual')", rusqlite::params![item.uid,item.sha256,record.album_id],
            |r| r.get(0)).map_err(desk_internal)?;
        if !valid { return Err(desk_conflict()); }
    }
    for item in &record.added {
        if !remove_album_photo(&tx,&record.album_id,&item.uid).map_err(desk_internal)? {
            return Err(desk_conflict());
        }
    }
    tx.execute("DELETE FROM temp.desk_album_receipt", []).map_err(desk_internal)?;
    let revision = desk_next_revision(&tx,request.revision)?;
    tx.commit().map_err(desk_internal)?;
    Ok(serde_json::json!({"revision":revision,"album_id":record.album_id,
        "removed":record.added.iter().map(|i| &i.uid).collect::<Vec<_>>() }))
}
async fn desk_album_create_api(
    State(s): State<AppState>, ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap, Json(request): Json<DeskAlbumCreate>,
) -> Result<Json<serde_json::Value>, DeskHttpError> {
    desk_guard(&s, remote, &headers, true)?;
    let mut db = s.db.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    desk_test_catalog_root(&s, &db).map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "synthetic source not validated".into()))?;
    desk_receipt_setup(&db).map_err(desk_internal)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(desk_internal)?;
    desk_identity(&tx,&request.library_id,&request.generation,request.revision)?;
    let id = create_album(&tx,&request.name).map_err(|_| (StatusCode::BAD_REQUEST,"invalid album name".into()))?;
    tx.execute("DELETE FROM temp.desk_album_receipt", []).map_err(desk_internal)?;
    let revision = desk_next_revision(&tx,request.revision)?;
    tx.commit().map_err(desk_internal)?;
    Ok(Json(serde_json::json!({"album_id":id,"revision":revision})))
}

async fn remove_album_photo_api(
    State(s): State<AppState>,
    axum::extract::Path((album_id, uid)): axum::extract::Path<(String, String)>,
) -> Result<StatusCode, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    remove_album_photo(&db, &album_id, &uid)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_album_api(
    State(s): State<AppState>,
    axum::extract::Path(album_id): axum::extract::Path<String>,
) -> Result<StatusCode, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    delete_album(&db, &album_id)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn timeline_api(
    State(s): State<AppState>,
) -> Result<Json<Vec<photoframe_sync::TimelineDay>>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    timeline(&db)
        .map(Json)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn duplicates_api(
    State(s): State<AppState>,
) -> Result<Json<Vec<photoframe_sync::ExactDuplicateGroup>>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    exact_duplicates(&db)
        .map(Json)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn perceptual_duplicates_api(
    State(s): State<AppState>,
) -> Result<Json<photoframe_sync::PerceptualDuplicateReport>, (StatusCode, String)> {
    let db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    perceptual_duplicates(&db, 6).map(Json).map_err(|error| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            format!("visual similarity scan unavailable: {error}"),
        )
    })
}

async fn preview(
    State(s): State<AppState>,
    axum::extract::Path(uid): axum::extract::Path<String>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    let (hash, size): (String, u64) = {
        let db =
            s.db.lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
        db.query_row(
            "SELECT m.preview_sha256,m.preview_size FROM photo_media m JOIN photos p ON p.uid=m.uid AND p.sha256=m.source_sha256 WHERE p.uid=?1 AND p.status='active'",
            [uid],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(|_| (StatusCode::NOT_FOUND, "preview not found".into()))?
    };
    let path = resolve_preview(&s.data_dir.join("previews"), &hash)
        .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
    let mut bytes = Vec::new();
    file.take(size.min(MAX_PREVIEW_BYTES) + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "preview read failed".into(),
            )
        })?;
    let bytes = tokio::task::spawn_blocking(move || {
        validate_preview_jpeg(&bytes, size, &hash).then_some(bytes)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "preview integrity check failed".into(),
        )
    })?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        bytes,
    ))
}

async fn set_favorite(
    State(s): State<AppState>,
    axum::extract::Path(uid): axum::extract::Path<String>,
    headers: HeaderMap,
    Json(request): Json<FavoriteUpdate>,
) -> Result<StatusCode, (StatusCode, String)> {
    if !s.scan_ok.load(Ordering::Acquire) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "source/catalog validation is incomplete".into(),
        ));
    }
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let api_origin = format!("http://127.0.0.1:{}", s.api_port);
    if origin != Some(api_origin.as_str()) && origin != Some("http://tauri.localhost") {
        return Err((
            StatusCode::FORBIDDEN,
            "desktop same-origin request required".into(),
        ));
    }
    let mut db =
        s.db.lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    let changed = tx
        .execute(
            "UPDATE photos SET favorite=?1 WHERE uid=?2 AND status='active'",
            rusqlite::params![if request.favorite { 1_i64 } else { 0_i64 }, uid],
        )
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    if changed == 0 {
        return Err((StatusCode::NOT_FOUND, "not found".into()));
    }
    tx.execute(
        "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'",
        [],
    )
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    tx.commit()
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn asset(
    State(s): State<AppState>,
    axum::extract::Path(uid): axum::extract::Path<String>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    if !s.scan_ok.load(Ordering::Acquire) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "source is unavailable or not fully validated".into(),
        ));
    }
    let (root, rel): (PathBuf, String) = {
        let db =
            s.db.lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "database lock".into()))?;
        db.query_row(
            "SELECT r.canonical_root,p.rel_path FROM photos p JOIN source_roots r ON r.root_id=p.source_id WHERE p.uid=?1 AND p.status='active' AND r.status='active'",
            [uid],
            |row| Ok((PathBuf::from(row.get::<_, String>(0)?), row.get(1)?)),
        )
        .map_err(|_| (StatusCode::NOT_FOUND, "not found".into()))?
    };
    let p = photoframe_sync::resolve_asset(&root, &rel)
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
    let file = tokio::fs::File::open(&p)
        .await
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
    let metadata = file
        .metadata()
        .await
        .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
    const MAX_MEDIA_BYTES: u64 = 64 * 1024 * 1024;
    if metadata.len() > MAX_MEDIA_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "media file exceeds 64 MiB response limit".into(),
        ));
    }
    let content_type = match p
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "tif" | "tiff" => "image/tiff",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    };
    let mut bytes = Vec::with_capacity(metadata.len().min(MAX_MEDIA_BYTES) as usize);
    file.take(MAX_MEDIA_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    if bytes.len() as u64 > MAX_MEDIA_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "media file grew beyond 64 MiB response limit".into(),
        ));
    }
    Ok(([(header::CONTENT_TYPE, content_type)], bytes))
}

fn generate_pairing_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn is_loopback_peer(remote: SocketAddr) -> bool {
    remote.ip().is_loopback()
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right.iter())
        .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}

fn lan_path_is_local_only(path: &str) -> bool {
    let path = path.strip_prefix("/api").unwrap_or(path);
    path == "/v1/sources"
        || path == "/v1/progress"
        || path == "/v1/assets"
        || path.starts_with("/v1/assets/")
}

async fn lan_auth(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    if !state.lan_enabled {
        return next.run(request).await;
    }
    if is_loopback_peer(remote) {
        return next.run(request).await;
    }
    if request.method() != axum::http::Method::GET && request.method() != axum::http::Method::HEAD {
        return (StatusCode::FORBIDDEN, "LAN pairing is read-only").into_response();
    }
    if lan_path_is_local_only(request.uri().path()) {
        return (
            StatusCode::FORBIDDEN,
            "LAN pairing cannot access this local-only endpoint",
        )
            .into_response();
    }
    let supplied = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let valid = state
        .pairing_token
        .read()
        .ok()
        .and_then(|guard| {
            guard.as_ref().map(|token| {
                let expected = format!("Bearer {token}");
                constant_time_equal(supplied.as_bytes(), expected.as_bytes())
            })
        })
        .unwrap_or(false);
    if !valid {
        return (StatusCode::UNAUTHORIZED, "pairing token required").into_response();
    }
    next.run(request).await
}

async fn desktop_cors(req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .filter(|value| matches!(*value, "http://tauri.localhost" | "tauri://localhost"))
        .map(str::to_owned);
    if req.method() == axum::http::Method::OPTIONS && origin.is_some() {
        let mut response = StatusCode::NO_CONTENT.into_response();
        add_tauri_cors_headers(response.headers_mut(), origin.as_deref());
        return response;
    }
    let mut response = next.run(req).await;
    add_tauri_cors_headers(response.headers_mut(), origin.as_deref());
    response
}

fn add_tauri_cors_headers(headers: &mut axum::http::HeaderMap, origin: Option<&str>) {
    if let Some(origin) = origin {
        if let Ok(value) = HeaderValue::from_str(origin) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, PUT, POST, DELETE, OPTIONS"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("content-type, authorization"),
            );
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
    }
}

// Dedicated synthetic HTTPS gateway. The existing desktop router is NEVER
// mounted here. TLS terminates in an explicitly configured local Caddy process.
// Forwarded-Proto / Forwarded / client address headers are not trusted.
#[derive(Clone)]
struct DeskGateway {
    origin: String,
    proxy_key: String,
    bearer: String,
    started: std::time::Instant,
}
impl DeskGateway {
    fn from_env() -> Result<Self, Box<dyn std::error::Error>> {
        let origin = std::env::var("PFS_DESK_GATEWAY_ORIGIN")?;
        let authority = origin.strip_prefix("https://").ok_or("Gateway requires HTTPS.")?;
        let address: std::net::SocketAddrV4 = authority.parse().map_err(|_| "Gateway requires a private IPv4 and explicit port.")?;
        // Canonical origin prevents alternate host spellings, embedded credentials,
        // paths, public interfaces and default-port normalization ambiguity.
        if !address.ip().is_private() || address.port() < 1024 || origin != format!("https://{address}") {
            return Err("Gateway requires canonical private IPv4 HTTPS origin with port >= 1024.".into());
        }
        let proxy_key = std::env::var("PFS_DESK_GATEWAY_KEY")?;
        let bearer = std::env::var("PFS_DESK_GATEWAY_TOKEN")?;
        let valid_secret = |v: &str| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit());
        if !valid_secret(&proxy_key) || !valid_secret(&bearer) || proxy_key == bearer {
            return Err("Gateway needs two different random 64-hex secrets.".into());
        }
        Ok(Self { origin, proxy_key, bearer: format!("Bearer {bearer}"), started: std::time::Instant::now() })
    }
}
fn desk_single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() { None } else { Some(value) }
}
fn desk_gateway_guard(s: &AppState, remote: SocketAddr, headers: &HeaderMap, api: bool, write: bool) -> Result<(), DeskHttpError> {
    let forbidden = || (StatusCode::FORBIDDEN, "gateway request rejected".to_string());
    let gateway = s.desk_gateway.as_ref().ok_or_else(forbidden)?;
    let host = format!("127.0.0.1:{}", s.api_port);
    if s.lan_enabled || s.desk_test_id.is_none() || !remote.ip().is_loopback()
        || gateway.started.elapsed() >= std::time::Duration::from_secs(8*60*60)
        || desk_single_header(headers,"host") != Some(host.as_str())
        || !desk_single_header(headers,"x-pfs-gateway-key").is_some_and(|v| constant_time_equal(v.as_bytes(),gateway.proxy_key.as_bytes())) {
        return Err(forbidden());
    }
    if api && !desk_single_header(headers,"authorization").is_some_and(|v| constant_time_equal(v.as_bytes(),gateway.bearer.as_bytes())) {
        return Err((StatusCode::UNAUTHORIZED,"desk pairing token required".into()));
    }
    if write && desk_single_header(headers,"origin") != Some(gateway.origin.as_str()) {
        return Err(forbidden());
    }
    Ok(())
}
async fn desk_gateway_auth(
    State(s): State<AppState>, ConnectInfo(remote): ConnectInfo<SocketAddr>,
    request: Request, next: Next,
) -> Response {
    let api = request.uri().path().starts_with("/api/");
    let write = request.method() != axum::http::Method::GET && request.method() != axum::http::Method::HEAD;
    let mut response = match desk_gateway_guard(&s,remote,request.headers(),api,write) {
        Ok(()) => next.run(request).await,
        Err(error) => error.into_response(),
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL,HeaderValue::from_static("no-store"));
    headers.insert(header::REFERRER_POLICY,HeaderValue::from_static("no-referrer"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS,HeaderValue::from_static("nosniff"));
    headers.insert(header::CONTENT_SECURITY_POLICY,HeaderValue::from_static("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"));
    response
}
fn desk_gateway_router(state: AppState) -> Router {
    Router::new()
        .route("/ipad/desk/", get(|| async { Html(include_str!("../ipad/desk.html")) }))
        .route("/ipad/desk.js", get(|| async { ([(header::CONTENT_TYPE,"application/javascript; charset=utf-8")],include_str!("../ipad/desk.js")) }))
        .route("/api/v1/snapshot", get(snapshot))
        .route("/api/v1/previews/:uid", get(preview))
        .route("/api/v1/albums", get(albums_api))
        .route("/api/v1/albums/:album_id/photos", get(album_photos_api))
        .route("/api/v1/desk/capabilities", get(desk_capabilities_api))
        .route("/api/v1/desk/album-batch", axum::routing::post(desk_album_batch_api))
        .route("/api/v1/desk/album-undo", axum::routing::post(desk_album_undo_api))
        .route("/api/v1/desk/album-create", axum::routing::post(desk_album_create_api))
        .layer(axum::extract::DefaultBodyLimit::max(64*1024))
        .layer(middleware::from_fn_with_state(state.clone(),desk_gateway_auth))
        .with_state(state)
}

fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/healthz", get(health))
        .route("/status", get(health))
        .route("/v1/progress", get(scan_progress_api))
        .route("/photos", get(snapshot))
        .route("/timeline", get(timeline_api))
        .route("/timeline/summary", get(timeline_api))
        .route("/v1/timeline", get(timeline_api))
        .route("/v1/sources", get(sources_api))
        .route("/v1/albums", get(albums_api).post(create_album_api))
        .route("/v1/desk/capabilities", get(desk_capabilities_api))
        .route("/v1/desk/album-batch", axum::routing::post(desk_album_batch_api))
        .route("/v1/desk/album-undo", axum::routing::post(desk_album_undo_api))
        .route("/v1/desk/album-create", axum::routing::post(desk_album_create_api))
        .route(
            "/v1/virtual-albums",
            get(virtual_albums_api).post(create_virtual_album_api),
        )
        .route(
            "/v1/virtual-albums/:album_id/photos",
            get(virtual_album_photos_api),
        )
        .route("/v1/memories", get(memories_api))
        .route("/v1/albums/:album_id", delete(delete_album_api))
        .route("/v1/albums/:album_id/photos", get(album_photos_api))
        .route(
            "/v1/albums/:album_id/photos/:uid",
            put(add_album_photo_api).delete(remove_album_photo_api),
        )
        .route("/duplicates/exact", get(duplicates_api))
        .route("/v1/duplicates/exact", get(duplicates_api))
        .route("/v1/duplicates/perceptual", get(perceptual_duplicates_api))
        .route("/v1/snapshot", get(snapshot))
        .route("/v1/photos/:uid/favorite", put(set_favorite))
        .route("/v1/assets/:uid", get(asset))
        .route("/v1/previews/:uid", get(preview))
        .route_layer(middleware::from_fn_with_state(state.clone(), lan_auth));

    Router::new()
        .route("/", get(desktop))
        .route("/app.js", get(desktop_js))
        .route("/app.css", get(desktop_css))
        .route("/ipad/desk/", get(|| async { Html(include_str!("../ipad/desk.html")) }))
        .route("/ipad/desk.js", get(|| async { ([(header::CONTENT_TYPE, "application/javascript; charset=utf-8")], include_str!("../ipad/desk.js")) }))
        .route("/ipad/", get(ipad))
        .route("/ipad/app.js", get(ipad_js))
        .route("/ipad/styles.css", get(ipad_css))
        .nest("/api", api)
        .layer(middleware::from_fn(desktop_cors))
        .with_state(state)
}

fn data_directory() -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Some(path) = std::env::var_os("PFS_DATA_DIR") {
        return Ok(PathBuf::from(path));
    }
    let exe = std::env::current_exe()?;
    let parent = exe
        .parent()
        .ok_or("executable path has no containing directory")?;
    Ok(parent.join("PhotoFrameData"))
}

fn configured_lan_enabled() -> Result<bool, Box<dyn std::error::Error>> {
    if let Ok(value) = std::env::var("PFS_LAN_ENABLED") {
        return Ok(matches!(value.as_str(), "1" | "true" | "TRUE" | "yes"));
    }
    let database = data_directory()?.join("catalog.sqlite3");
    if !database.exists() {
        return Ok(false);
    }
    let db = Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    Ok(meta(&db, "lan_enabled")
        .map(|value| value == "1")
        .unwrap_or(false))
}

/// A dedicated launch mode creates both roots from scratch. It never opens an
/// existing production catalog or accepts an existing photo folder for writes.
#[derive(Serialize, Deserialize)]
struct DeskTestMarker {
    id: Uuid,
    source: PathBuf,
    hashes: Vec<String>,
    #[serde(default)]
    volume_identity: Option<String>,
}

struct DeskTest {
    source: PathBuf,
    data: PathBuf,
    id: Uuid,
    hashes: Vec<String>,
    resuming: bool,
}

fn desk_regular_path(path: &Path, directory: bool) -> Result<(), Box<dyn std::error::Error>> {
    let metadata = std::fs::symlink_metadata(path)?;
    let reparse = metadata.file_type().is_symlink();
    #[cfg(windows)]
    let reparse = {
        use std::os::windows::fs::MetadataExt;
        reparse || metadata.file_attributes() & 0x400 != 0
    };
    if reparse || (directory && !metadata.is_dir()) || (!directory && !metadata.is_file()) {
        return Err("Небезопасный путь тестовой сессии.".into());
    }
    Ok(())
}

#[cfg(windows)]
fn desk_volume_identity(root: &Path) -> std::io::Result<String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetVolumeInformationByHandleW(handle: *mut c_void, name: *mut u16, name_size: u32,
            serial: *mut u32, max_component: *mut u32, flags: *mut u32,
            fs_name: *mut u16, fs_size: u32) -> i32;
    }
    let handle = OpenOptions::new().read(true).custom_flags(0x02000000).open(root)?;
    let mut serial = 0u32;
    let mut fs_name = [0u16; 64];
    let result = unsafe { GetVolumeInformationByHandleW(handle.as_raw_handle(), std::ptr::null_mut(), 0,
        &mut serial, std::ptr::null_mut(), std::ptr::null_mut(), fs_name.as_mut_ptr(), fs_name.len() as u32) };
    if result == 0 { return Err(std::io::Error::last_os_error()); }
    let end = fs_name.iter().position(|&c| c == 0).unwrap_or(fs_name.len());
    Ok(format!("win:{serial:08x}:{}", String::from_utf16_lossy(&fs_name[..end])))
}

#[cfg(unix)]
fn desk_volume_identity(root: &Path) -> std::io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    Ok(format!("unix:{}", std::fs::metadata(root)?.dev()))
}

#[cfg(not(any(windows, unix)))]
fn desk_volume_identity(_: &Path) -> std::io::Result<String> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "volume identity unavailable"))
}

fn desk_verify_volume(data: &Path, root: &Path, id: Uuid) -> Result<(), String> {
    let marker_path = data.join("desk-session.json");
    desk_regular_path(&marker_path, false).map_err(|e| e.to_string())?;
    if std::fs::metadata(&marker_path).map_err(|e| e.to_string())?.len() > 16384 {
        return Err("Некорректный маркер источника.".into());
    }
    let marker: DeskTestMarker = serde_json::from_reader(File::open(marker_path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let current = desk_volume_identity(root).map_err(|e| e.to_string())?;
    if marker.id != id || marker.source != root || marker.volume_identity.as_deref() != Some(current.as_str()) {
        return Err("Том источника не подтверждён. Создайте новую изолированную сессию.".into());
    }
    Ok(())
}

fn resume_desk_test(id: Uuid) -> Result<DeskTest, Box<dyn std::error::Error>> {
    let temp = std::env::temp_dir().canonicalize()?;
    let data = temp.join(format!("PhotoFrame-DeskData-{id}"));
    desk_regular_path(&data, true)?;
    let data = data.canonicalize()?;
    if data.parent() != Some(temp.as_path()) { return Err("Некорректная папка тестовых данных.".into()); }
    let path = data.join("desk-session.json");
    desk_regular_path(&path, false)?;
    if std::fs::metadata(&path)?.len() > 16384 { return Err("Некорректная сессия.".into()); }
    let marker: DeskTestMarker = serde_json::from_reader(File::open(path)?)?;
    if marker.id != id || marker.hashes.len() != 5
        || marker.hashes.iter().any(|hash| hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err("Недействительная синтетическая сессия.".into());
    }
    desk_regular_path(&marker.source, true)?;
    let source = marker.source.canonicalize()?;
    if source != marker.source || source.file_name().and_then(|name| name.to_str()) != Some(format!("PhotoFrame-DeskTest-{id}").as_str()) {
        return Err("Источник не является ранее созданной тестовой папкой.".into());
    }
    desk_verify_volume(&data, &source, id)?;
    desk_regular_path(&data.join("catalog.sqlite3"), false)?;
    let mut hashes = marker.hashes;
    hashes.sort();
    Ok(DeskTest { source, data, id, hashes, resuming: true })
}

fn desk_fixture_catalog_matches(db: &Connection, expected: &[String]) -> rusqlite::Result<bool> {
    let mut stmt = db.prepare("SELECT sha256 FROM photos WHERE status='active' ORDER BY sha256")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let actual = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(actual.as_slice() == expected)
}

fn prepare_desk_test(base: &Path) -> Result<DeskTest, Box<dyn std::error::Error>> {
    let base = base.canonicalize()?;
    if !base.is_dir() {
        return Err("Требуется существующий диск или тестовая папка".into());
    }
    let id = Uuid::new_v4();
    let data = std::env::temp_dir().join(format!("PhotoFrame-DeskData-{id}"));
    std::fs::create_dir(&data)?;
    let probe = data.join("storage-probe");
    let link = data.join("storage-probe-link");
    std::fs::write(&probe, b"test-only")?;
    // Existing preview publication needs hard-link-capable local storage.
    std::fs::hard_link(&probe, &link)
        .map_err(|e| format!("Служебные данные теста требуют NTFS-совместимого TEMP: {e}"))?;
    std::fs::remove_file(&link)?;
    std::fs::remove_file(&probe)?;
    let source = base.join(format!("PhotoFrame-DeskTest-{id}"));
    std::fs::create_dir(&source)?;
    std::fs::create_dir(source.join("Разобранные"))?;
    image::RgbImage::from_pixel(640, 480, image::Rgb([65, 107, 102]))
        .save(source.join("01.png"))?;
    std::fs::copy(source.join("01.png"), source.join("02.png"))?;
    image::RgbImage::from_pixel(480, 640, image::Rgb([164, 138, 184]))
        .save(source.join("03.png"))?;
    std::fs::create_dir(source.join("Семья"))?;
    std::fs::create_dir(source.join("Путешествия"))?;
    image::RgbImage::from_fn(800, 540, |x,y| image::Rgb([(x % 255) as u8, (y % 255) as u8, 110]))
        .save(source.join("04.png"))?;
    image::RgbImage::from_fn(540, 800, |x,y| image::Rgb([180, (x % 255) as u8, (y % 255) as u8]))
        .save(source.join("05.png"))?;
    use sha2::{Digest, Sha256};
    let source = source.canonicalize()?;
    let data = data.canonicalize()?;
    let mut hashes = Vec::new();
    for index in 1..=5 {
        hashes.push(format!("{:x}", Sha256::digest(std::fs::read(source.join(format!("{index:02}.png")))?)));
    }
    hashes.sort();
    let marker = DeskTestMarker { id, source: source.clone(), hashes: hashes.clone(), volume_identity: Some(desk_volume_identity(&source)?) };
    let mut marker_file = OpenOptions::new().create_new(true).write(true).open(data.join("desk-session.json"))?;
    serde_json::to_writer(&mut marker_file, &marker)?;
    marker_file.sync_all()?;
    Ok(DeskTest { source, data, id, hashes, resuming: false })
}

fn initialize_state(
    api_port: u16,
    lan_enabled: bool,
    desk_test: Option<&DeskTest>,
) -> Result<AppState, Box<dyn std::error::Error>> {
    let data_dir = match desk_test {
        Some(test) => test.data.clone(),
        None => data_directory()?,
    };
    std::fs::create_dir_all(&data_dir)?;
    let catalog_lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join("catalog.lock"))?;
    catalog_lock.try_lock()?;
    let mut db = Connection::open(data_dir.join("catalog.sqlite3"))?;
    init(&db)?;
    if let Some(test) = desk_test.filter(|test| test.resuming) {
        let roots = registered_source_roots(&db)?;
        if roots.len() != 1 || roots[0].canonical_root != test.source || roots[0].status != "active"
            || !desk_fixture_catalog_matches(&db, &test.hashes)? {
            return Err("Сессия не соответствует синтетическому каталогу.".into());
        }
    }
    // Finish or roll back journaled catalog/file operations before scans can reconcile paths.
    organization::recover_catalog_moves(&mut db, data_dir.join("organization-journals"))?;
    db.execute(
        "INSERT OR IGNORE INTO meta(key,value) VALUES('lan_enabled','0')",
        [],
    )?;
    let registered_roots = registered_source_roots(&db)?;
    let configured_root = desk_test.map(|test| test.source.clone()).or_else(|| {
        std::env::var_os("PFS_SOURCE_DIR").map(PathBuf::from)
    }).or_else(|| {
            if registered_roots.is_empty() {
                return meta(&db, "source_root").ok().map(PathBuf::from);
            }
            registered_roots
                .iter()
                .find(|source| source.status == "active" && source.root_id == "default")
                .or_else(|| {
                    registered_roots
                        .iter()
                        .find(|source| source.status == "active")
                })
                .map(|source| source.canonical_root.clone())
        });
    let scan_ok = if let Some(root) = configured_root.as_ref() {
        let selected = if meta(&db, "source_root").is_ok() {
            scan_additional_source(&mut db, root).map(|(source_id, count)| (source_id, count))
        } else {
            scan(&mut db, root).map(|count| ("default".to_string(), count))
        };
        match selected {
            Ok((selected_id, _)) => {
                let mut complete = true;
                match registered_source_roots(&db) {
                    Ok(roots) => {
                        for source in roots.into_iter().filter(|source| source.status == "active") {
                            let source_result = if source.root_id == selected_id {
                                Ok(())
                            } else {
                                scan_registered_root(
                                    &mut db,
                                    &source.root_id,
                                    &source.canonical_root,
                                )
                                .map(|_| ())
                            };
                            if let Err(error) = source_result {
                                eprintln!(
                                    "Source {} unavailable; existing snapshot retained: {error}",
                                    source.root_id
                                );
                                complete = false;
                                continue;
                            }
                            if let Err(error) = generate_media_for_source(
                                &db,
                                &source.root_id,
                                &source.canonical_root,
                                &data_dir.join("previews"),
                            ) {
                                eprintln!(
                                    "Media pipeline for source {} reported an error: {error}",
                                    source.root_id
                                );
                                complete = false;
                            }
                        }
                    }
                    Err(error) => {
                        eprintln!("Could not read registered sources: {error}");
                        complete = false;
                    }
                }
                complete
            }
            Err(error) => {
                eprintln!("Initial scan failed; catalog retained and service is degraded: {error}");
                false
            }
        }
    } else {
        false
    };
    let scan_ok = if let Some(test) = desk_test {
        scan_ok && desk_fixture_catalog_matches(&db, &test.hashes)?
    } else { scan_ok };
    Ok(AppState {
        db: Arc::new(Mutex::new(db)),
        root: Arc::new(RwLock::new(configured_root)),
        scan_ok: Arc::new(AtomicBool::new(scan_ok)),
        scan_progress: Arc::new(RwLock::new(ScanProgress::default())),
        organization_root: Arc::new(RwLock::new(None)),
        data_dir,
        api_port,
        lan_enabled,
        pairing_token: Arc::new(RwLock::new(lan_enabled.then(generate_pairing_token))),
        _catalog_lock: Arc::new(catalog_lock),
        desk_test_root: desk_test.map(|test| test.source.clone()),
        desk_test_hashes: desk_test.map(|test| test.hashes.clone()),
        desk_test_id: desk_test.map(|test| test.id),
        desk_gateway: None,
    })
}

fn bind_listener(
    lan_enabled: bool,
) -> Result<(std::net::TcpListener, u16), Box<dyn std::error::Error>> {
    let port = std::env::var("PFS_PORT")
        .ok()
        .map(|value| value.parse::<u16>())
        .transpose()?
        .unwrap_or(8000);
    if port == 0 {
        return Err("PFS_PORT=0 is not allowed; LAN/client origin must remain stable".into());
    }
    let bind_address = if lan_enabled { "0.0.0.0" } else { "127.0.0.1" };
    let listener = std::net::TcpListener::bind((bind_address, port))?;
    listener.set_nonblocking(true)?;
    Ok((listener, port))
}

async fn serve(listener: tokio::net::TcpListener, state: AppState) -> Result<(), std::io::Error> {
    let routes = if state.desk_gateway.is_some() { desk_gateway_router(state) } else { router(state) };
    serve_router(listener, routes).await
}

async fn serve_router(
    listener: tokio::net::TcpListener,
    routes: Router,
) -> Result<(), std::io::Error> {
    axum::serve(
        listener,
        routes.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
}

fn tray_image() -> tauri::image::Image<'static> {
    let mut rgba = vec![0_u8; 32 * 32 * 4];
    for y in 3..29 {
        for x in 3..29 {
            let border = x < 6 || x > 25 || y < 6 || y > 25;
            let i = (y * 32 + x) * 4;
            if border {
                rgba[i..i + 4].copy_from_slice(&[48, 143, 99, 255]);
            } else if (x + y) % 7 < 4 {
                rgba[i..i + 4].copy_from_slice(&[242, 249, 244, 255]);
            }
        }
    }
    tauri::image::Image::new_owned(rgba, 32, 32)
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
async fn choose_source(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    if state.desk_test_root.is_some() {
        return Err("Тестовый каталог изолирован; добавление источников запрещено.".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |selection| {
        let _ = tx.send(selection);
    });
    let selected = rx
        .await
        .map_err(|_| "folder picker was cancelled".to_string())?
        .ok_or_else(|| "folder picker was cancelled".to_string())?;
    let selected = selected
        .into_path()
        .map_err(|error| format!("invalid selected folder: {error}"))?;
    let mut db = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    state.scan_ok.store(false, Ordering::Release);
    publish_scan_progress(&state, scan_progress(true, "hashing", 0, 0, None, None));
    let progress_state = state.scan_progress.clone();
    let mut report_hash = |files: usize, bytes: u64| {
        if let Ok(mut progress) = progress_state.write() {
            *progress = scan_progress(true, "hashing", files, bytes, None, None);
        }
    };
    let scan_result = if meta(&db, "source_root").is_ok() {
        scan_additional_source_with_progress(&mut db, &selected, &mut report_hash)
    } else {
        scan_with_progress(&mut db, &selected, &mut report_hash)
            .map(|count| ("default".to_string(), count))
    };
    let (source_id, count) = match scan_result {
        Ok(result) => result,
        Err(error) => {
            publish_scan_progress(
                &state,
                scan_progress(false, "error", 0, 0, None, Some(error.to_string())),
            );
            return Err(error.to_string());
        }
    };
    publish_scan_progress(
        &state,
        scan_progress(true, "previews", 0, 0, Some(count), None),
    );
    let progress_state = state.scan_progress.clone();
    let mut report_media = |processed: usize, total: usize| {
        if let Ok(mut progress) = progress_state.write() {
            *progress = scan_progress(true, "previews", processed, 0, Some(total), None);
        }
    };
    let preview_result = generate_media_for_source_with_progress(
        &db,
        &source_id,
        &selected,
        &state.data_dir.join("previews"),
        &mut report_media,
    );
    let preview_count = match preview_result {
        Ok(count) => count,
        Err(error) => {
            publish_scan_progress(
                &state,
                scan_progress(false, "error", 0, 0, Some(count), Some(error.to_string())),
            );
            return Err(format!("preview processing failed: {error}"));
        }
    };
    let mut complete = true;
    let roots = registered_source_roots(&db).map_err(|error| error.to_string())?;
    for source in roots.into_iter().filter(|source| source.status == "active") {
        if source.root_id == source_id {
            continue;
        }
        let progress_state = state.scan_progress.clone();
        let mut report_hash = |files: usize, bytes: u64| {
            if let Ok(mut progress) = progress_state.write() {
                *progress = scan_progress(true, "hashing", files, bytes, None, None);
            }
        };
        let root_scan = scan_registered_root_with_progress(
            &mut db,
            &source.root_id,
            &source.canonical_root,
            &mut report_hash,
        );
        if let Err(error) = root_scan {
            eprintln!(
                "Source {} unavailable; prior entries retained: {error}",
                source.root_id
            );
            complete = false;
            continue;
        }
        publish_scan_progress(&state, scan_progress(true, "previews", 0, 0, None, None));
        let progress_state = state.scan_progress.clone();
        let mut report_media = |processed: usize, total: usize| {
            if let Ok(mut progress) = progress_state.write() {
                *progress = scan_progress(true, "previews", processed, 0, Some(total), None);
            }
        };
        let media_result = generate_media_for_source_with_progress(
            &db,
            &source.root_id,
            &source.canonical_root,
            &state.data_dir.join("previews"),
            &mut report_media,
        );
        if let Err(error) = media_result {
            eprintln!(
                "Media pipeline for source {} failed: {error}",
                source.root_id
            );
            complete = false;
        }
    }
    let root = selected
        .canonicalize()
        .map_err(|error| format!("cannot resolve selected folder: {error}"))?;
    *state
        .root
        .write()
        .map_err(|_| "source lock poisoned".to_string())? = Some(root);
    if !complete {
        publish_scan_progress(&state, scan_progress(false, "incomplete", count, 0, Some(count), Some("Один или несколько источников недоступны; каталог сохранён без предположений об удалении.".into())));
        return Err(
            "one or more registered source roots are unavailable; snapshot remains degraded".into(),
        );
    }
    publish_scan_progress(
        &state,
        scan_progress(false, "complete", count, 0, Some(count), None),
    );
    state.scan_ok.store(true, Ordering::Release);
    Ok(format!(
        "Indexed {count} files; generated {preview_count} previews"
    ))
}

#[tauri::command]
async fn choose_organization_root(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    if state.desk_test_root.is_some() {
        return Err("В тесте доступен только фотостол и его синтетический источник.".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |selection| {
        let _ = tx.send(selection);
    });
    let selected = rx
        .await
        .map_err(|_| "folder picker was cancelled".to_string())?
        .ok_or_else(|| "folder picker was cancelled".to_string())?
        .into_path()
        .map_err(|error| format!("invalid selected folder: {error}"))?;
    let meta = std::fs::symlink_metadata(&selected).map_err(|error| error.to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err("Папка организации недоступна или является ссылкой.".into());
    }
    let root = selected.canonicalize().map_err(|error| error.to_string())?;
    *state
        .organization_root
        .write()
        .map_err(|_| "organization root lock poisoned".to_string())? = Some(root.clone());
    Ok(root.to_string_lossy().into_owned())
}

fn selected_organization_root(state: &AppState) -> Result<PathBuf, String> {
    state
        .organization_root
        .read()
        .map_err(|_| "organization root lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "Сначала выберите папку для организации.".into())
}

#[tauri::command]
fn preview_organization(
    state: tauri::State<'_, AppState>,
    moves: Vec<OrganizationMove>,
) -> Result<OrganizationPreview, String> {
    if moves.is_empty() || moves.len() > 500 {
        return Err("План должен содержать от 1 до 500 перемещений.".into());
    }
    let root = selected_organization_root(&state)?;
    let plan = OrganizationPlan {
        moves: moves.clone(),
    };
    let mut conflicts = Vec::new();
    for movement in &moves {
        if let Err(error) = organization::preview(
            &root,
            &OrganizationPlan {
                moves: vec![movement.clone()],
            },
        ) {
            conflicts.push(format!(
                "{} → {}: {}",
                movement.from.display(),
                movement.to.display(),
                error
            ));
        }
    }
    let error = organization::preview(&root, &plan)
        .err()
        .map(|error| error.to_string());
    if conflicts.is_empty() {
        if let Some(message) = error.as_deref() {
            conflicts.push(message.to_string());
        }
    }
    Ok(OrganizationPreview {
        valid: error.is_none(),
        moves,
        error,
        conflicts,
    })
}

#[tauri::command]
fn apply_organization(
    state: tauri::State<'_, AppState>,
    moves: Vec<OrganizationMove>,
    confirmed: bool,
) -> Result<serde_json::Value, String> {
    if !confirmed {
        return Err("Операция не подтверждена.".into());
    }
    if moves.is_empty() || moves.len() > 500 {
        return Err("План должен содержать от 1 до 500 перемещений.".into());
    }
    let root = selected_organization_root(&state)?;
    let journal_dir = state.data_dir.join("organization-journals");
    std::fs::create_dir_all(&journal_dir).map_err(|error| error.to_string())?;
    let id = Uuid::new_v4();
    let journal = journal_dir.join(format!("{id}.jsonl"));
    organization::apply(
        &root,
        &OrganizationPlan {
            moves: moves.clone(),
        },
        &OrganizationOptions {
            allow_writes: true,
            journal: Some(journal),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(serde_json::json!({"journal_id": id.to_string(), "moved_count": moves.len()}))
}

#[tauri::command]
fn list_organization_journals(state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    let journal_dir = state.data_dir.join("organization-journals");
    let entries = match std::fs::read_dir(&journal_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let meta = std::fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        if meta.is_file() && !meta.file_type().is_symlink() {
            if let Some(name) = entry.path().file_stem().and_then(|name| name.to_str()) {
                if entry.path().extension().and_then(|ext| ext.to_str()) == Some("jsonl")
                    && Uuid::parse_str(name).is_ok()
                {
                    ids.push(name.to_string());
                }
            }
        }
    }
    ids.sort();
    Ok(ids)
}

#[tauri::command]
fn rollback_organization(
    state: tauri::State<'_, AppState>,
    journal_id: String,
) -> Result<(), String> {
    let id = Uuid::parse_str(&journal_id)
        .map_err(|_| "Некорректный идентификатор журнала.".to_string())?;
    let root = selected_organization_root(&state)?;
    let journal = state
        .data_dir
        .join("organization-journals")
        .join(format!("{id}.jsonl"));
    let meta = std::fs::symlink_metadata(&journal).map_err(|error| error.to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err("Журнал недоступен или не является обычным файлом.".into());
    }
    organization::rollback(&root, &journal).map_err(|error| error.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeskMoveRequest {
    source_id: String,
    uid: String,
    from: String,
    to: String,
}

fn desk_test_catalog_root(state: &AppState, db: &Connection) -> Result<(PathBuf, String), String> {
    let root = state.desk_test_root.as_ref()
        .ok_or("Физические операции доступны только в изолированном тесте.")?;
    if !state.scan_ok.load(Ordering::Acquire) {
        return Err("Каталог требует проверки; запись остановлена.".into());
    }
    desk_regular_path(root, true).map_err(|e| e.to_string())?;
    if root.canonicalize().map_err(|e| e.to_string())? != *root {
        return Err("Путь источника изменился; запись запрещена.".into());
    }
    std::fs::read_dir(root).map_err(|e| e.to_string())?;
    desk_verify_volume(&state.data_dir, root, state.desk_test_id.ok_or("Нет идентификатора сессии.")?)?;
    let roots = registered_source_roots(db).map_err(|e| e.to_string())?;
    if roots.len() != 1 || roots[0].status != "active" || roots[0].canonical_root != *root {
        return Err("Источник не принадлежит синтетической медиатеке.".into());
    }
    let hashes = state.desk_test_hashes.as_deref().ok_or("Нет списка тестовых файлов.")?;
    if !desk_fixture_catalog_matches(db, hashes).map_err(|e| e.to_string())? {
        return Err("В тестовой медиатеке появились другие файлы; запись отключена.".into());
    }
    Ok((root.clone(), roots[0].root_id.clone()))
}

fn validate_desk_batch(state: &AppState, db: &Connection, requests: &[DeskMoveRequest]) -> Result<PathBuf, String> {
    let (root, source_id) = desk_test_catalog_root(state, db)?;
    if requests.is_empty() || requests.len() > 48 {
        return Err("Выберите от 1 до 48 фотографий.".into());
    }
    let mut uids = std::collections::HashSet::new();
    let mut moves = Vec::new();
    for request in requests {
        if request.source_id != source_id || !uids.insert(&request.uid) {
            return Err("Повторный UID или другой источник.".into());
        }
        let from = organization::desk_relative_path(&request.from).map_err(|e| e.to_string())?;
        let to = organization::desk_relative_path(&request.to).map_err(|e| e.to_string())?;
        if from.extension() != to.extension() {
            return Err("Расширение исходного файла должно сохраняться.".into());
        }
        let matched: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM photos WHERE uid=?1 AND source_id=?2 AND rel_path=?3 AND status='active')",
            rusqlite::params![request.uid, request.source_id, request.from], |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        if !matched {
            return Err("Фотография изменилась; обновите каталог.".into());
        }
        let conflict: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM photos WHERE source_id=?1 AND rel_path=?2 COLLATE NOCASE AND status='active' AND uid<>?3)",
            rusqlite::params![request.source_id, request.to, request.uid], |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        if conflict { return Err(format!("Путь уже занят в каталоге: {}", request.to)); }
        moves.push(OrganizationMove { from, to });
    }
    // One combined preflight also detects duplicate targets before any write.
    organization::preview(&root, &OrganizationPlan { moves }).map_err(|e| e.to_string())?;
    Ok(root)
}

#[tauri::command]
fn catalog_desk_folders(state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let (root, _) = desk_test_catalog_root(&state, &db)?;
    organization::desk_folders(&root).map_err(|e| e.to_string())
}

#[tauri::command]
fn catalog_desk_create_folder(state: tauri::State<'_, AppState>, relative: String) -> Result<(), String> {
    catalog_desk_create_folder_impl(&state, relative)
}

fn catalog_desk_create_folder_impl(state: &AppState, relative: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let (root, _) = desk_test_catalog_root(&state, &db)?;
    organization::desk_create_folder(&root, &relative).map_err(|e| e.to_string())
}

#[tauri::command]
fn catalog_desk_preview(state: tauri::State<'_, AppState>, requests: Vec<DeskMoveRequest>) -> Result<u64, String> {
    catalog_desk_preview_impl(&state, requests)
}

fn catalog_desk_preview_impl(state: &AppState, requests: Vec<DeskMoveRequest>) -> Result<u64, String> {
    let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    validate_desk_batch(&state, &db, &requests)?;
    photoframe_sync::revision(&db).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct DeskMoveOutcome {
    uid: String,
    from: String,
    to: String,
    id: String,
}

#[derive(Serialize)]
struct DeskBatchOutcome {
    completed: Vec<DeskMoveOutcome>,
    error: Option<String>,
}

#[tauri::command]
fn catalog_desk_move(
    state: tauri::State<'_, AppState>, requests: Vec<DeskMoveRequest>, revision: u64, confirmed: bool,
) -> Result<DeskBatchOutcome, String> {
    catalog_desk_move_impl(&state, requests, revision, confirmed)
}

fn catalog_desk_move_impl(state: &AppState, requests: Vec<DeskMoveRequest>, revision: u64, confirmed: bool) -> Result<DeskBatchOutcome, String> {
    if !confirmed { return Err("Требуется подтверждение переноса.".into()); }
    let mut db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let root = validate_desk_batch(&state, &db, &requests)?;
    if photoframe_sync::revision(&db).map_err(|e| e.to_string())? != revision {
        return Err("Каталог изменился после предпросмотра. Повторите подтверждение.".into());
    }
    organization::desk_undo_stack(&root, &state.data_dir.join("organization-journals"))
        .map_err(|e| e.to_string())?;
    state.scan_ok.store(false, Ordering::Release);
    let mut completed = Vec::new();
    for request in requests {
        match organization::catalog_move_for_desk_test(
            &mut db, &root, &request.source_id, &request.uid,
            Path::new(&request.from), Path::new(&request.to), &state.data_dir.join("organization-journals"),
        ) {
            Ok(id) => {
                completed.push(DeskMoveOutcome { uid: request.uid, from: request.from, to: request.to, id });
            }
            Err(e) => {
                // A batch is not an atomic filesystem transaction. Preserve and
                // report the completed prefix; never guess about the failed move.
                return Ok(DeskBatchOutcome {
                    completed,
                    error: Some(format!("Операция прервана; дальнейшая запись заблокирована: {e}")),
                });
            }
        }
    }
    state.scan_ok.store(true, Ordering::Release);
    Ok(DeskBatchOutcome { completed, error: None })
}

#[tauri::command]
fn catalog_metadata_read(state: tauri::State<'_, AppState>, uids: Vec<String>) -> Result<serde_json::Value, String> {
    let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    desk_test_catalog_root(&state, &db)?;
    if uids.is_empty() || uids.len() > 48 { return Err("Выберите от 1 до 48 снимков.".into()); }
    let entries = uids.iter().map(|uid| photoframe_sync::read_user_metadata(&db, uid))
        .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "revision": photoframe_sync::revision(&db).map_err(|e| e.to_string())?, "entries": entries }))
}

#[tauri::command]
fn catalog_metadata_save(state: tauri::State<'_, AppState>, revision: u64, edits: Vec<photoframe_sync::UserMetadataEdit>) -> Result<(), String> {
    catalog_metadata_save_impl(&state, revision, edits)
}

fn catalog_metadata_save_impl(state: &AppState, revision: u64, edits: Vec<photoframe_sync::UserMetadataEdit>) -> Result<(), String> {
    let mut db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    desk_test_catalog_root(&state, &db)?;
    photoframe_sync::save_user_metadata_batch(&mut db, revision, &edits)
        .map_err(|e| format!("Метаданные не сохранены. Проверьте поля и актуальность каталога: {e}"))
}

#[tauri::command]
fn catalog_desk_history(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    // History remains readable even when file writes have stopped.
    let root = state.desk_test_root.as_ref().ok_or("Доступно только в тесте.")?;
    let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let directory = state.data_dir.join("organization-journals");
    let entries = organization::desk_journal_entries(root, &directory).map_err(|e| e.to_string())?;
    let last = if desk_test_catalog_root(&state, &db).is_ok() {
        organization::desk_undo_stack(root, &directory).ok().and_then(|mut rows| rows.pop())
    } else { None };
    Ok(serde_json::json!({ "entries": entries, "last": last, "session": state.desk_test_id }))
}

#[tauri::command]
fn catalog_desk_backup(state: tauri::State<'_, AppState>) -> Result<String, String> {
    catalog_desk_backup_impl(&state)
}

fn catalog_desk_backup_impl(state: &AppState) -> Result<String, String> {
    let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let (root, _) = desk_test_catalog_root(&state, &db)?;
    let journals = state.data_dir.join("organization-journals");
    let records = organization::desk_journal_entries(&root, &journals).map_err(|e| e.to_string())?;
    if records.iter().any(|r| r.state == "pending") {
        return Err("Есть незавершённая операция. Копирование каталога заблокировано.".into());
    }
    // A unique private directory prevents overwriting any previous backup.
    let destination = state.data_dir.join(format!("catalog-backup-{}", Uuid::new_v4()));
    std::fs::create_dir(&destination).map_err(|e| e.to_string())?;
    let copy_path = destination.join("catalog.sqlite3");
    db.backup(rusqlite::DatabaseName::Main, &copy_path, None).map_err(|e| e.to_string())?;
    let copy = Connection::open_with_flags(&copy_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let integrity: String = copy.query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let revision = photoframe_sync::revision(&db).map_err(|e| e.to_string())?;
    if integrity != "ok" || photoframe_sync::revision(&copy).map_err(|e| e.to_string())? != revision {
        return Err("Копия не прошла проверку; не используйте её.".into());
    }
    drop(copy);
    OpenOptions::new().read(true).write(true).open(&copy_path)
        .map_err(|e| e.to_string())?.sync_all().map_err(|e| e.to_string())?;
    let manifest = serde_json::json!({
        "kind": "catalog-only-synthetic-backup-v2",
        "session": state.desk_test_id,
        "sha256": catalog_backup_hash(&copy_path)?,
        "source": root,
        "revision": revision,
        "journal_summary": records,
        "integrity": "ok",
        "originals_included": false
    });
    let mut file = OpenOptions::new().create_new(true).write(true)
        .open(destination.join("COMPLETE.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut file, &manifest).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    Ok(destination.to_string_lossy().into_owned())
}

// Only private synthetic-session backups are accepted. A restored database is
// a detached artifact, never installed over the live catalog or journal.
fn catalog_backup_hash(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    desk_regular_path(path, false).map_err(|e| e.to_string())?;
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 { break; }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn catalog_backup_validate(db: &Connection, root: &Path, hashes: &[String], revision: u64) -> Result<(), String> {
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |row| row.get(0)).map_err(|e| e.to_string())?;
    let foreign_errors: bool = db.prepare("PRAGMA foreign_key_check").and_then(|mut stmt| {
        let mut rows = stmt.query([])?;
        Ok(rows.next()?.is_some())
    }).map_err(|e| e.to_string())?;
    let roots = registered_source_roots(db).map_err(|e| e.to_string())?;
    if integrity != "ok" || foreign_errors || photoframe_sync::revision(db).map_err(|e| e.to_string())? != revision
        || roots.len() != 1 || roots[0].canonical_root != root || roots[0].status != "active"
        || !desk_fixture_catalog_matches(db, hashes).map_err(|e| e.to_string())? {
        return Err("Копия не соответствует изолированному каталогу.".into());
    }
    Ok(())
}

// Compare every active row against the actual synthetic source, not merely
// the hashes stored in the backed-up database. Never follow reparse points.
fn catalog_file_check(db: &Connection, root: &Path) -> Result<serde_json::Value, String> {
    desk_regular_path(root, true).map_err(|e| e.to_string())?;
    if root.canonicalize().map_err(|e| e.to_string())? != root {
        return Err("Путь источника изменился.".into());
    }
    let mut stmt = db.prepare("SELECT rel_path,sha256,size FROM photos WHERE status='active' ORDER BY rel_path").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, u64>(2)?))).map_err(|e| e.to_string())?;
    let mut checked = 0usize;
    let mut issues = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for row in rows {
        let (relative, expected, size) = row.map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            let rel = organization::desk_relative_path(&relative).map_err(|e| e.to_string())?;
            if !seen.insert(relative.to_lowercase()) { return Err("Повторяющийся путь.".into()); }
            let mut path = root.to_path_buf();
            let count = rel.components().count();
            for (i, part) in rel.components().enumerate() {
                path.push(part.as_os_str());
                desk_regular_path(&path, i + 1 < count).map_err(|e| e.to_string())?;
            }
            if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() != size
                || catalog_backup_hash(&path)? != expected {
                return Err("Размер или SHA-256 не совпадает.".into());
            }
            Ok(())
        })();
        match result {
            Ok(()) => checked += 1,
            Err(error) => issues.push(serde_json::json!({"path":relative,"reason":error})),
        }
    }
    Ok(serde_json::json!({"matched":checked,"issues":issues,"all_matched":issues.is_empty()}))
}

#[tauri::command]
fn catalog_desk_restore_copy(state: tauri::State<'_, AppState>, backup_id: String, activate: Option<bool>) -> Result<serde_json::Value, String> {
    catalog_desk_restore_copy_impl(&state, backup_id, activate)
}

fn catalog_desk_restore_copy_impl(state: &AppState, backup_id: String, activate: Option<bool>) -> Result<serde_json::Value, String> {
    let mut live_guard = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let session = state.desk_test_id.ok_or("Доступно только в тестовой сессии.")?;
    let root = state.desk_test_root.as_ref().ok_or("Нет тестового источника.")?;
    let hashes = state.desk_test_hashes.as_deref().ok_or("Нет контрольных хешей.")?;
    desk_verify_volume(&state.data_dir, root, session)?;
    let id = Uuid::parse_str(&backup_id).map_err(|_| "Некорректный идентификатор копии.")?;
    let directory = state.data_dir.join(format!("catalog-backup-{id}"));
    desk_regular_path(&directory, true).map_err(|e| e.to_string())?;
    if directory.canonicalize().map_err(|e| e.to_string())?.parent() != Some(state.data_dir.as_path()) {
        return Err("Копия находится вне тестовой сессии.".into());
    }
    let manifest_path = directory.join("COMPLETE.json");
    desk_regular_path(&manifest_path, false).map_err(|e| e.to_string())?;
    if std::fs::metadata(&manifest_path).map_err(|e| e.to_string())?.len() > 16 * 1024 * 1024 {
        return Err("Слишком большой манифест.".into());
    }
    let manifest: serde_json::Value = serde_json::from_reader(File::open(manifest_path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    if manifest["kind"].as_str() != Some("catalog-only-synthetic-backup-v2")
        || manifest["session"] != serde_json::json!(session)
        || manifest["source"] != serde_json::json!(root)
        || manifest["originals_included"].as_bool() != Some(false) {
        return Err("Несовместимая копия. Создайте новую копию в этой сессии.".into());
    }
    let revision = manifest["revision"].as_u64().ok_or("Нет ревизии копии.")?;
    let expected = manifest["sha256"].as_str().ok_or("Нет контрольной суммы.")?;
    let source = directory.join("catalog.sqlite3");
    if catalog_backup_hash(&source)? != expected { return Err("Контрольная сумма не совпадает.".into()); }
    for suffix in ["catalog.sqlite3-wal", "catalog.sqlite3-shm", "catalog.sqlite3-journal"] {
        if std::fs::symlink_metadata(directory.join(suffix)).is_ok() { return Err("Обнаружены дополнительные файлы SQLite.".into()); }
    }
    let db = Connection::open_with_flags(&source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    catalog_backup_validate(&db, root, hashes, revision)?;
    let destination = state.data_dir.join(format!("catalog-restored-{}", Uuid::new_v4()));
    std::fs::create_dir(&destination).map_err(|e| e.to_string())?;
    let output = destination.join("catalog.sqlite3");
    db.backup(rusqlite::DatabaseName::Main, &output, None).map_err(|e| e.to_string())?;
    drop(db);
    if catalog_backup_hash(&source)? != expected { return Err("Копия изменилась во время восстановления.".into()); }
    let restored = Connection::open_with_flags(&output, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    catalog_backup_validate(&restored, root, hashes, revision)?;
    let file_check = catalog_file_check(&restored, root)?;
    drop(restored);
    OpenOptions::new().write(true).open(&output).map_err(|e| e.to_string())?.sync_all().map_err(|e| e.to_string())?;
    let report = serde_json::json!({"kind":"detached-catalog", "revision":revision, "backup_id":id,
        "sha256":catalog_backup_hash(&output)?, "active_catalog_changed":false, "originals_included":false,
        "file_locations_verified":file_check["all_matched"], "file_check":file_check});
    let mut marker = OpenOptions::new().create_new(true).write(true).open(destination.join("COMPLETE.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut marker, &report).map_err(|e| e.to_string())?;
    marker.sync_all().map_err(|e| e.to_string())?;
    if activate.unwrap_or(false) {
        let result = activate_desk_catalog(&state, &mut live_guard, &output, &manifest, &file_check, revision)?;
        return Ok(serde_json::json!({"path":destination, "revision":result.0, "active_catalog_changed":true, "file_check":file_check, "safety_backup":result.1}));
    }
    Ok(serde_json::json!({"path":destination, "revision":revision, "active_catalog_changed":false, "file_check":file_check}))
}

// Activation is deliberately restricted to a synthetic catalog whose file
// mapping AND journal are unchanged. Restoring an older physical layout is
// not supported; the detached recovery artifact remains available.
fn catalog_mapping(db: &Connection) -> Result<Vec<(String,String,String,String,u64,String)>, String> {
    let mut stmt = db.prepare("SELECT uid,source_id,rel_path,sha256,size,status FROM photos ORDER BY uid").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())
}

fn activate_desk_catalog(state: &AppState, live: &mut Connection, output: &Path, manifest: &serde_json::Value, file_check: &serde_json::Value, old_revision: u64) -> Result<(u64, PathBuf), String> {
    let (root, _) = desk_test_catalog_root(state, live)?;
    if state.lan_enabled || file_check["all_matched"].as_bool() != Some(true) {
        return Err("Активация запрещена: источник или файлы не подтверждены.".into());
    }
    let journals = state.data_dir.join("organization-journals");
    let records = organization::desk_journal_entries(&root, &journals).map_err(|e| e.to_string())?;
    if records.iter().any(|r| r.state == "pending") || serde_json::to_value(&records).map_err(|e| e.to_string())? != manifest["journal_summary"] {
        return Err("История файловых операций изменилась; доступно только отдельное восстановление.".into());
    }
    organization::desk_undo_stack(&root, &journals).map_err(|e| e.to_string())?;
    let restored = Connection::open_with_flags(output, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    if catalog_mapping(live)? != catalog_mapping(&restored)? {
        return Err("Состав или расположение файлов изменились.".into());
    }
    for key in ["library_id", "generation", "schema_version"] {
        if meta(live, key).map_err(|e| e.to_string())? != meta(&restored, key).map_err(|e| e.to_string())? {
            return Err("Несовместимая идентичность или схема каталога.".into());
        }
    }
    let revision = photoframe_sync::revision(live).map_err(|e| e.to_string())?;
    let next = revision.max(old_revision).checked_add(1).filter(|n| *n <= i64::MAX as u64).ok_or("Переполнение ревизии.")?;
    // Use a separate staged database; never change the original backup.
    let mut staged = Connection::open_in_memory().map_err(|e| e.to_string())?;
    let page_size: u32 = restored.query_row("PRAGMA page_size", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    staged.pragma_update(None, "page_size", page_size).map_err(|e| e.to_string())?;
    {
        let backup = rusqlite::backup::Backup::new(&restored, &mut staged).map_err(|e| e.to_string())?;
        if !matches!(backup.step(-1).map_err(|e| e.to_string())?, rusqlite::backup::StepResult::Done) {
            return Err("Не удалось подготовить каталог.".into());
        }
    }
    staged.execute("UPDATE meta SET value=?1 WHERE key='revision'", [next.to_string()]).map_err(|e| e.to_string())?;
    let hashes = state.desk_test_hashes.as_deref().ok_or("Нет контрольных хешей.")?;
    catalog_backup_validate(&staged, &root, hashes, next)?;
    // Save the current catalog before modifying the live connection.
    let safety = state.data_dir.join(format!("catalog-backup-{}", Uuid::new_v4()));
    std::fs::create_dir(&safety).map_err(|e| e.to_string())?;
    let safety_db = safety.join("catalog.sqlite3");
    live.backup(rusqlite::DatabaseName::Main, &safety_db, None).map_err(|e| e.to_string())?;
    let verified = Connection::open_with_flags(&safety_db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    catalog_backup_validate(&verified, &root, hashes, revision)?;
    drop(verified);
    OpenOptions::new().write(true).open(&safety_db).map_err(|e| e.to_string())?.sync_all().map_err(|e| e.to_string())?;
    let safety_manifest = serde_json::json!({"kind":"catalog-only-synthetic-backup-v2","session":state.desk_test_id,
        "source":root,"revision":revision,"sha256":catalog_backup_hash(&safety_db)?,
        "journal_summary":records,"integrity":"ok","originals_included":false});
    let mut marker = OpenOptions::new().create_new(true).write(true).open(safety.join("COMPLETE.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut marker,&safety_manifest).map_err(|e| e.to_string())?;
    marker.sync_all().map_err(|e| e.to_string())?;
    desk_verify_volume(&state.data_dir,&root,state.desk_test_id.ok_or("Нет сессии.")?)?;
    if catalog_file_check(&staged,&root)?["all_matched"].as_bool() != Some(true) {
        return Err("Файлы изменились во время подготовки.".into());
    }
    state.scan_ok.store(false, Ordering::Release);
    {
        let backup = rusqlite::backup::Backup::new(&staged, live).map_err(|e| e.to_string())?;
        if !matches!(backup.step(-1).map_err(|e| e.to_string())?, rusqlite::backup::StepResult::Done) {
            return Err("Активация не завершилась; запись остановлена.".into());
        }
    }
    catalog_backup_validate(live,&root,hashes,next)?;
    state.scan_ok.store(true, Ordering::Release);
    Ok((next,safety))
}

#[tauri::command]
fn catalog_desk_undo(state: tauri::State<'_, AppState>, journal_id: String) -> Result<(), String> {
    catalog_desk_undo_impl(&state, journal_id)
}

fn catalog_desk_undo_impl(state: &AppState, journal_id: String) -> Result<(), String> {
    let mut db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let (root, _) = desk_test_catalog_root(&state, &db)?;
    let directory = state.data_dir.join("organization-journals");
    let history = organization::desk_undo_stack(&root, &directory).map_err(|e| e.to_string())?;
    if history.last().map(|row| row.id.as_str()) != Some(journal_id.as_str()) {
        return Err("Можно отменить только последнее подтверждённое перемещение.".into());
    }
    state.scan_ok.store(false, Ordering::Release);
    match organization::undo_catalog_move_for_desk_test(
        &mut db, &root, &directory, &journal_id,
    ) {
        Ok(_) => {
            state.scan_ok.store(true, Ordering::Release);
            Ok(())
        }
        Err(e) => Err(format!("Отмена остановлена, дальнейшая запись заблокирована: {e}")),
    }
}

#[tauri::command]
fn remove_source(state: tauri::State<'_, AppState>, source_id: String) -> Result<String, String> {
    if state.desk_test_root.is_some() {
        return Err("Нельзя отключать синтетический источник в тесте.".into());
    }
    let mut db = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let _source = registered_source_roots(&db)
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|source| source.root_id == source_id && source.status == "active")
        .ok_or_else(|| "Источник не найден или уже отключён".to_string())?;
    state.scan_ok.store(false, Ordering::Release);
    let removed = deactivate_source(&mut db, &source_id).map_err(|error| error.to_string())?;
    let roots = registered_source_roots(&db).map_err(|error| error.to_string())?;
    let active: Vec<_> = roots
        .into_iter()
        .filter(|root| root.status == "active")
        .collect();
    let mut complete = !active.is_empty();
    for root in &active {
        if let Err(error) = scan_registered_root(&mut db, &root.root_id, &root.canonical_root) {
            eprintln!(
                "Source {} unavailable after source removal: {error}",
                root.root_id
            );
            complete = false;
            continue;
        }
        if let Err(error) = generate_media_for_source(
            &db,
            &root.root_id,
            &root.canonical_root,
            &state.data_dir.join("previews"),
        ) {
            eprintln!("Media pipeline for source {} failed: {error}", root.root_id);
            complete = false;
        }
    }
    let selected_root = active
        .iter()
        .find(|root| root.root_id == "default")
        .or_else(|| active.first())
        .map(|root| root.canonical_root.clone());
    *state
        .root
        .write()
        .map_err(|_| "source lock poisoned".to_string())? = selected_root;
    state.scan_ok.store(complete, Ordering::Release);
    Ok(format!(
        "Источник отключён; помечено отсутствующими записей: {removed}. Остальные источники: {}.",
        active.len()
    ))
}

#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|error| error.to_string())
}

#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    if app.state::<AppState>().desk_test_root.is_some() {
        return Err("В тестовом режиме автозапуск не изменяется.".into());
    }
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|error| error.to_string())
    } else {
        manager.disable().map_err(|error| error.to_string())
    }
}

#[tauri::command]
fn set_lan_enabled(state: tauri::State<'_, AppState>, enabled: bool) -> Result<String, String> {
    if state.desk_test_root.is_some() {
        return Err("LAN в изолированном тесте отключён.".into());
    }
    let db = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    db.execute(
        "INSERT INTO meta(key,value) VALUES('lan_enabled',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [if enabled { "1" } else { "0" }],
    ).map_err(|error| error.to_string())?;
    Ok("Сохранено. Перезапустите приложение, чтобы изменить сетевой интерфейс. В локальной сети передача идёт по незашифрованному HTTP.".into())
}

#[tauri::command]
fn get_network_settings(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    let pairing_token = state
        .pairing_token
        .read()
        .map_err(|_| "pairing token lock poisoned".to_string())?
        .clone();
    Ok(serde_json::json!({
        "lan_enabled": state.lan_enabled,
        "pairing_token": pairing_token,
        "port": state.api_port,
    }))
}

#[tauri::command]
fn rotate_pairing_token(state: tauri::State<'_, AppState>) -> Result<String, String> {
    if !state.lan_enabled {
        return Err("LAN is not enabled for this application session".into());
    }
    let mut pairing_token = state
        .pairing_token
        .write()
        .map_err(|_| "pairing token lock poisoned".to_string())?;
    let token = generate_pairing_token();
    *pairing_token = Some(token.clone());
    Ok(token)
}

fn run_headless(
    listener: std::net::TcpListener,
    state: AppState,
) -> Result<(), Box<dyn std::error::Error>> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        serve(listener, state).await
    })?;
    Ok(())
}

fn probe_log_file(path: &Path) -> std::io::Result<()> {
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map(drop)
}

fn prepare_file_log(log_dir: &Path, app_name: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(log_dir).map_err(|error| {
        format!(
            "create log directory `{}` failed: {error}",
            log_dir.display()
        )
    })?;
    let log_path = log_dir.join(app_name).with_extension("log");
    probe_log_file(&log_path).map_err(|error| {
        format!(
            "open log file `{}` for append/create failed: {error}",
            log_path.display()
        )
    })?;
    Ok(log_path)
}

fn report_logging_diagnostic(message: &str) {
    use std::io::Write as _;
    let mut stderr = std::io::stderr().lock();
    let _ = writeln!(stderr, "PhotoFrame Sync logging: {message}");
}

fn install_console_logging(app: &tauri::AppHandle) {
    use tauri_plugin_log::{Target, TargetKind};

    match tauri_plugin_log::Builder::new()
        .targets([Target::new(TargetKind::Stderr)])
        .split(app)
    {
        Ok((_, max_level, logger)) => match tauri_plugin_log::attach_logger(max_level, logger) {
            Ok(()) => report_logging_diagnostic("file logging unavailable; stderr fallback active"),
            Err(error) => report_logging_diagnostic(&format!(
                "stderr fallback could not attach: {error}; startup will continue"
            )),
        },
        Err(error) => report_logging_diagnostic(&format!(
            "stderr fallback could not be constructed: {error}; startup will continue"
        )),
    }
}

fn install_application_logging(app: &tauri::AppHandle) {
    use tauri_plugin_log::{Target, TargetKind};

    let override_dir = std::env::var_os("PFS_STARTUP_LOG_DIR").filter(|value| !value.is_empty());
    let resolved = match override_dir.as_ref() {
        Some(path) => Ok(PathBuf::from(path)),
        None => app.path().app_log_dir(),
    };
    let log_dir = match resolved {
        Ok(path) => path,
        Err(error) => {
            report_logging_diagnostic(&format!(
                "cannot resolve the application log directory: {error}; using stderr"
            ));
            install_console_logging(app);
            return;
        }
    };
    let log_path = match prepare_file_log(&log_dir, &app.package_info().name) {
        Ok(path) => path,
        Err(error) => {
            report_logging_diagnostic(&format!("{error}; using stderr"));
            install_console_logging(app);
            return;
        }
    };

    let mut builder = tauri_plugin_log::Builder::new();
    if override_dir.is_some() {
        builder = builder.targets([Target::new(TargetKind::Folder {
            path: log_dir,
            file_name: Some(app.package_info().name.clone()),
        })]);
    }
    match builder.split(app) {
        Ok((_, max_level, logger)) => match tauri_plugin_log::attach_logger(max_level, logger) {
            Ok(()) => report_logging_diagnostic(&format!(
                "file logger active at `{}`",
                log_path.display()
            )),
            Err(error) => report_logging_diagnostic(&format!(
                "attach file logger for `{}` failed: {error}; startup will continue",
                log_path.display()
            )),
        },
        Err(error) => {
            report_logging_diagnostic(&format!(
                "file logger initialization for `{}` failed: {error}; using stderr",
                log_path.display()
            ));
            install_console_logging(app);
        }
    }
}

#[derive(Clone)]
struct StartupTrace(Option<Arc<PathBuf>>);

impl StartupTrace {
    fn open() -> Self {
        let dir = std::env::var_os("PFS_STARTUP_LOG_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("LOCALAPPDATA").map(|root| {
                    PathBuf::from(root)
                        .join("com.photoframe.sync")
                        .join("startup")
                })
            });
        let Some(dir) = dir else { return Self(None) };
        let path = dir.join("startup.log");
        match std::fs::create_dir_all(&dir).and_then(|()| probe_log_file(&path)) {
            Ok(()) => Self(Some(Arc::new(path))),
            Err(error) => {
                report_logging_diagnostic(&format!(
                    "журнал запуска `{}` недоступен: {error}",
                    path.display()
                ));
                Self(None)
            }
        }
    }

    fn record(&self, stage: &str, details: &str) {
        use std::io::Write as _;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let details = details.replace(['\r', '\n'], " ");
        let line = format!("{now} pid={} {stage} {details}\n", std::process::id());
        if let Some(path) = self.0.as_ref() {
            let saved = OpenOptions::new()
                .append(true)
                .open(path.as_ref())
                .and_then(|mut file| file.write_all(line.as_bytes()));
            if saved.is_ok() {
                return;
            }
        }
        let _ = std::io::stderr().lock().write_all(line.as_bytes());
    }
}

fn main() -> std::process::ExitCode {
    let trace = StartupTrace::open();
    trace.record("startup.token", &windows_token::describe_current());
    let panic_trace = trace.clone();
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        panic_trace.record("panic", &info.to_string());
        default_hook(info);
    }));
    match run(trace.clone()) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            trace.record("startup.failed", &format!("{error:#?}"));
            report_logging_diagnostic(&format!("запуск невозможен: {error}"));
            std::process::ExitCode::FAILURE
        }
    }
}

fn run_in_browser(trace: &StartupTrace) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write as _;

    trace.record(
        "browser.begin",
        "локальный браузерный режим; WebView2 и LAN отключены для этого процесса",
    );
    let (listener, port) = browser_fallback::BrowserSession::bind()?;
    trace.record("catalog.begin", "открытие каталога");
    // Не читаем и не изменяем сохранённый выбор LAN для обычного запуска.
    let state = initialize_state(port, false, None)?;
    trace.record("catalog.ready", "каталог открыт");
    let (session, open_url) = browser_fallback::BrowserSession::new(port);
    let routes = session.protect(router(state));
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    trace.record(
        "browser.ready",
        "HTTP готов на 127.0.0.1; секрет в журнал не записан",
    );
    {
        let mut output = std::io::stdout().lock();
        writeln!(
            output,
            "Скопируйте одноразовый адрес в строку браузера. Остановка сервера: Ctrl+C."
        )?;
        writeln!(output, "{open_url}")?;
        output.flush()?;
    }
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        serve_router(listener, routes).await
    })?;
    Ok(())
}

fn run_webview_probe(trace: StartupTrace) -> Result<(), Box<dyn std::error::Error>> {
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some_and(|path| !path.is_empty()) {
        return Err(
            "Для пробы требуется обычное окружение без заданного WEBVIEW2_USER_DATA_FOLDER".into(),
        );
    }
    let profile = std::env::temp_dir().join(format!("PhotoFrame-WebViewProbe-{}", Uuid::new_v4()));
    std::fs::create_dir(&profile)?;
    trace.record(
        "probe.begin",
        "минимальное окно; каталог PhotoFrame, HTTP-сервер и плагины не загружаются",
    );
    let page = tauri::Url::parse("about:blank")?;
    tauri::Builder::default()
        .setup(move |app| {
            let progress = trace.clone();
            trace.record("probe.webview.begin", "создание минимального WebView2");
            WebviewWindowBuilder::new(app, "probe", tauri::WebviewUrl::External(page))
                .title("PhotoFrame — проверка WebView2")
                .inner_size(560.0, 320.0)
                .data_directory(profile)
                .on_page_load(move |window, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                        progress.record("probe.page.finished", "WebView сообщил о загрузке пустой страницы");
                        if let Err(error) = window.eval("document.body.textContent = 'WebView2 отрисовал диагностическое окно';") {
                            progress.record("probe.eval.failed", &error.to_string());
                        }
                    }
                })
                .build()
                .map_err(|error| {
                    trace.record("probe.webview.failed", &format!("{error:#?}"));
                    error
                })?;
            trace.record("probe.webview.created", "конструктор окна завершился без ошибки");
            Ok(())
        })
        .run(tauri::generate_context!())?;
    Ok(())
}

// Functional acceptance uses the same implementations as the IPC wrappers.
// No network listener, WebView, production catalog or user-supplied photo root.
fn organizer_self_test() -> Result<(), Box<dyn std::error::Error>> {
    let test = prepare_desk_test(&std::env::temp_dir())?;
    println!("Тестовая медиатека: {}", test.source.display());
    println!("Служебные данные: {}", test.data.display());
    let state = initialize_state(0, false, Some(&test))?;
    let root = &test.source;
    let (uid, hash, original, initial_meta) = {
        let db = state.db.lock().map_err(|_| "database lock poisoned")?;
        desk_test_catalog_root(&state, &db)?;
        let (uid, hash, relative): (String,String,String) = db.query_row(
            "SELECT uid,sha256,rel_path FROM photos WHERE status='active' AND rel_path='01.png'", [],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        let metadata = photoframe_sync::read_user_metadata(&db,&uid)?.metadata;
        (uid,hash,relative,metadata)
    };
    let revision = || -> Result<u64, String> {
        let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
        photoframe_sync::revision(&db).map_err(|e| e.to_string())
    };
    let verify_files = || -> Result<(), String> {
        let db = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
        if catalog_file_check(&db,root)?["all_matched"].as_bool() != Some(true) {
            return Err("Снимки не соответствуют каталогу.".into());
        }
        Ok(())
    };
    verify_files()?;
    let backup = catalog_desk_backup_impl(&state)?;
    let backup_id = Path::new(&backup).file_name().and_then(|v|v.to_str())
        .and_then(|v|v.strip_prefix("catalog-backup-")).ok_or("Нет UUID копии.")?.to_string();
    let mut edited = initial_meta.clone();
    edited.capture_date = Some("2001-02-03".into());
    edited.note = "Organizer acceptance".into();
    catalog_metadata_save_impl(&state,revision()?,vec![photoframe_sync::UserMetadataEdit{
        uid:uid.clone(),sha256:hash.clone(),metadata:edited.clone()
    }])?;
    let before = revision()?;
    let detached = catalog_desk_restore_copy_impl(&state,backup_id.clone(),Some(false))?;
    if detached["active_catalog_changed"].as_bool()!=Some(false)
        || detached["file_check"]["all_matched"].as_bool()!=Some(true)
        || revision()? != before {
        return Err("Отдельное восстановление не прошло проверку.".into());
    }
    {
        let db = state.db.lock().map_err(|_| "database lock poisoned")?;
        if photoframe_sync::read_user_metadata(&db,&uid)?.metadata != edited {
            return Err("Отдельное восстановление изменило рабочие метаданные.".into());
        }
    }
    let activated = catalog_desk_restore_copy_impl(&state,backup_id.clone(),Some(true))?;
    let safety = PathBuf::from(activated["safety_backup"].as_str().ok_or("Нет страховочной копии.")?);
    if activated["active_catalog_changed"].as_bool()!=Some(true) || revision()?<=before
        || !safety.join("COMPLETE.json").is_file() {
        return Err("Активация или страховочная копия не подтверждены.".into());
    }
    {
        let db = state.db.lock().map_err(|_| "database lock poisoned")?;
        if photoframe_sync::read_user_metadata(&db,&uid)?.metadata != initial_meta {
            return Err("Метаданные не восстановлены.".into());
        }
        let saved = Connection::open_with_flags(safety.join("catalog.sqlite3"),rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        if photoframe_sync::read_user_metadata(&saved,&uid)?.metadata != edited {
            return Err("Страховочная копия не сохранила правки.".into());
        }
    }
    verify_files()?;
    println!("PASS: backup, detached restore, metadata activation, revision, safety backup");
    catalog_desk_create_folder_impl(&state,"Acceptance".into())?;
    let requests = {
        let db = state.db.lock().map_err(|_| "database lock poisoned")?;
        let (_, source_id) = desk_test_catalog_root(&state,&db)?;
        let second_uid: String = db.query_row("SELECT uid FROM photos WHERE status='active' AND rel_path='03.png'",[],|r|r.get(0))?;
        vec![
            DeskMoveRequest{source_id:source_id.clone(),uid:uid.clone(),from:original.clone(),to:"Acceptance/01-renamed.png".into()},
            DeskMoveRequest{source_id,uid:second_uid,from:"03.png".into(),to:"Acceptance/03-renamed.png".into()}
        ]
    };
    let preview = catalog_desk_preview_impl(&state,requests.iter().map(|r|DeskMoveRequest{
        source_id:r.source_id.clone(),uid:r.uid.clone(),from:r.from.clone(),to:r.to.clone()
    }).collect())?;
    let moved = catalog_desk_move_impl(&state,requests,preview,true)?;
    if moved.error.is_some() || moved.completed.len()!=2 { return Err("Групповой перенос не завершён.".into()); }
    verify_files()?;
    let before_reject = revision()?;
    let rejected = catalog_desk_restore_copy_impl(&state,backup_id.clone(),Some(true));
    match rejected {
        Err(error) if error.contains("источник или файлы не подтверждены") => {},
        _ => return Err("Не подтверждён отказ активации при изменении путей.".into()),
    }
    if revision()? != before_reject { return Err("Отказ изменил ревизию.".into()); }
    for item in moved.completed.iter().rev() {
        catalog_desk_undo_impl(&state,item.id.clone())?;
    }
    verify_files()?;
    let before_reject = revision()?;
    match catalog_desk_restore_copy_impl(&state,backup_id,Some(true)) {
        Err(error) if error.contains("История файловых операций изменилась") => {},
        _ => return Err("Не подтверждён отказ активации при изменении журнала.".into()),
    }
    if revision()? != before_reject { return Err("Отказ изменил ревизию.".into()); }
    println!("PASS: folder, batch move/rename, undo, path/journal activation guards");
    println!("PASS: organizer-self-test; GUI/IPC rendering not tested");
    Ok(())
}

fn run(trace: StartupTrace) -> Result<(), Box<dyn std::error::Error>> {
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(std::ffi::OsStr::to_str)
    {
        Some("--organizer-self-test") => return organizer_self_test(),
        Some("--ipad-desk-gateway-test") => {
            let gateway = DeskGateway::from_env()?;
            let base = std::env::args_os().nth(2).ok_or("Укажите существующую тестовую папку.")?;
            let (listener,port) = bind_listener(false)?;
            let test = prepare_desk_test(Path::new(&base))?;
            let mut state = initialize_state(port,false,Some(&test))?;
            {
                let db = state.db.lock().map_err(|_| "database lock poisoned")?;
                desk_test_catalog_root(&state,&db)?;
            }
            println!("Тестовый HTTPS-фотостол: {}/ipad/desk/ (до 8 часов)",gateway.origin);
            state.desk_gateway = Some(gateway);
            return run_headless(listener,state);
        },
        Some("--browser") => return run_in_browser(&trace),
        Some("--probe-webview2") => return run_webview_probe(trace),
        _ => {}
    }
    let desk_test = if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--catalog-desk-test")) {
        let base = std::env::args_os().nth(2).ok_or("Укажите диск для синтетических фото.")?;
        let test = prepare_desk_test(Path::new(&base))?;
        trace.record("desk.test", &format!("Синтетический источник: {}; служебные данные: {}",
            test.source.display(), test.data.display()));
        Some(test)
    } else if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--catalog-desk-resume")) {
        let raw = std::env::args().nth(2).ok_or("Укажите UUID тестовой сессии.")?;
        let test = resume_desk_test(Uuid::parse_str(&raw)?)?;
        trace.record("desk.resume", &format!("Возобновление синтетической сессии {}", test.id));
        Some(test)
    } else { None };
    // Explicit opt-in for testing the browser desk without WebView2.
    let headless = if desk_test.is_some() {
        std::env::var_os("PFS_DESK_HEADLESS").is_some()
    } else {
        std::env::var_os("PFS_HEADLESS").is_some()
    };
    let mode = if headless {
        "без окна"
    } else {
        "настольный"
    };
    trace.record(
        "startup.begin",
        &format!("версия {}; режим: {mode}", env!("CARGO_PKG_VERSION")),
    );
    trace.record("config.begin", "чтение настроек сети");
    let lan_enabled = if desk_test.is_some() { false } else { configured_lan_enabled()? };
    trace.record("listener.begin", "открытие порта");
    let (std_listener, port) = bind_listener(lan_enabled)?;
    trace.record("catalog.begin", "открытие каталога");
    let state = initialize_state(port, lan_enabled, desk_test.as_ref())?;
    trace.record("catalog.ready", "каталог открыт");
    if headless {
        trace.record("headless.begin", "запуск сервера без окна");
        if desk_test.is_some() {
            println!("Синтетический фотостол: http://127.0.0.1:{port}/ipad/desk/");
        }
        return run_headless(std_listener, state);
    }
    let api_url = format!("http://127.0.0.1:{port}");
    trace.record("tauri.begin", "инициализация Tauri");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_log::Builder::new().skip_logger().build())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app)
        }))
        .invoke_handler(tauri::generate_handler![
            choose_source,
            choose_organization_root,
            preview_organization,
            list_organization_journals,
            catalog_desk_folders,
            catalog_desk_create_folder,
            catalog_desk_preview,
            catalog_desk_move,
            catalog_desk_undo,
            catalog_metadata_read,
            catalog_metadata_save,
            catalog_desk_history,
            catalog_desk_backup,
            catalog_desk_restore_copy,
            remove_source,
            get_autostart,
            set_autostart,
            set_lan_enabled,
            get_network_settings,
            rotate_pairing_token
        ])
        .setup(move |app| {
            trace.record("tauri.setup", "плагины инициализированы");
            install_application_logging(app.handle());
            app.manage(state.clone());
            let server_state = state.clone();
            std::thread::Builder::new()
                .name("photoframe-http".into())
                .spawn(move || {
                    let runtime = tokio::runtime::Builder::new_multi_thread()
                        .enable_all()
                        .build();
                    match runtime {
                        Ok(runtime) => {
                            let result = runtime.block_on(async move {
                                let listener = tokio::net::TcpListener::from_std(std_listener)?;
                                serve(listener, server_state).await
                            });
                            if let Err(error) = result {
                                eprintln!("HTTP server stopped: {error}");
                            }
                        }
                        Err(error) => eprintln!("Could not start local runtime: {error}"),
                    }
                })?;
            trace.record("webview.begin", "создание главного окна и WebView2");
            let page_trace = trace.clone();
            let mut webview_builder =
                WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()));
            let test_mode = state.desk_test_root.is_some();
            let profile = if test_mode { Some(state.data_dir.join("WebView2")) } else {
                std::env::var_os("PFS_WEBVIEW_DATA_DIR").filter(|value| !value.is_empty()).map(PathBuf::from)
            };
            if let Some(path) = profile {
                std::fs::create_dir_all(&path)?;
                webview_builder = webview_builder.data_directory(path);
            }
            webview_builder
                .initialization_script(format!("window.__PFS_API_BASE__ = {api_url:?}; window.__PFS_DESK_TEST__ = {test_mode};"))
                .title(if test_mode { "PhotoFrame — ТЕСТ ФОТОСТОЛА" } else { "PhotoFrame Sync 2.0" })
                .inner_size(1200.0, 850.0)
                .min_inner_size(760.0, 520.0)
                .on_page_load(move |_, payload| match payload.event() {
                    tauri::webview::PageLoadEvent::Started => {
                        page_trace
                            .record("webview.page.started", "WebView сообщил о начале загрузки");
                    }
                    tauri::webview::PageLoadEvent::Finished => {
                        page_trace.record(
                            "webview.page.finished",
                            "WebView сообщил об окончании загрузки",
                        );
                    }
                })
                .build()
                .map_err(|error| {
                    trace.record("webview.failed", &format!("{error:#?}"));
                    error
                })?;
            trace.record("webview.created", "конструктор окна завершился без ошибки");
            let show_item = MenuItem::with_id(app, "show", "Показать окно", true, None::<&str>)?;
            let exit_item = MenuItem::with_id(app, "exit", "Выход", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &exit_item])?;
            TrayIconBuilder::new()
                .icon(tray_image())
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_main(app),
                    "exit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            trace.record(
                "tauri.setup.finished",
                "окно и значок в области уведомлений созданы",
            );
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())?;
    Ok(())
}

#[cfg(test)]
mod security_tests {
    use super::{
        constant_time_equal, generate_pairing_token, is_loopback_peer, lan_path_is_local_only,
    };
    use std::net::SocketAddr;

    #[test]
    fn file_log_probe_succeeds_for_a_writable_temporary_directory() {
        let temp_dir = tempfile::tempdir().unwrap();
        let log_path = super::prepare_file_log(temp_dir.path(), "PhotoFrame Sync 2.0").unwrap();
        assert!(log_path.is_file());
        assert_eq!(log_path.metadata().unwrap().len(), 0);
    }

    #[test]
    fn unavailable_log_file_is_reported_as_an_open_error() {
        let temp_dir = tempfile::tempdir().unwrap();
        let blocked_path = temp_dir.path().join("photoframe-sync.log");
        std::fs::create_dir(&blocked_path).unwrap();

        let error = super::prepare_file_log(temp_dir.path(), "photoframe-sync").unwrap_err();
        assert!(error.contains("open log file"));
        assert!(error.contains(&blocked_path.display().to_string()));
    }

    #[test]
    fn unavailable_log_directory_is_reported_without_panicking() {
        let temp_dir = tempfile::tempdir().unwrap();
        let blocked_dir = temp_dir.path().join("not-a-directory");
        std::fs::write(&blocked_dir, b"not a directory").unwrap();

        let error = super::prepare_file_log(&blocked_dir, "photoframe-sync").unwrap_err();
        assert!(error.contains("create log directory"));
        assert!(error.contains(&blocked_dir.display().to_string()));
    }

    #[test]
    fn local_peer_allowlist_uses_socket_address_not_host_header() {
        assert!(is_loopback_peer(SocketAddr::from(([127, 0, 0, 1], 8000))));
        assert!(is_loopback_peer(SocketAddr::from((
            [0, 0, 0, 0, 0, 0, 0, 1],
            8000
        ))));
        assert!(!is_loopback_peer(SocketAddr::from((
            [192, 168, 1, 22],
            8000
        ))));
    }

    #[test]
    fn lan_path_filter_handles_nested_and_full_api_paths() {
        assert!(lan_path_is_local_only("/v1/assets/photo"));
        assert!(lan_path_is_local_only("/api/v1/assets/photo"));
        assert!(lan_path_is_local_only("/v1/sources"));
        assert!(lan_path_is_local_only("/api/v1/sources"));
        assert!(lan_path_is_local_only("/v1/progress"));
        assert!(lan_path_is_local_only("/api/v1/progress"));
        assert!(!lan_path_is_local_only("/v1/previews/photo"));
        assert!(!lan_path_is_local_only("/api/v1/snapshot"));
    }

    #[test]
    fn pairing_tokens_are_random_per_session() {
        let first = generate_pairing_token();
        let second = generate_pairing_token();
        assert_eq!(first.len(), 64);
        assert_ne!(first, second);
    }

    #[test]
    fn bearer_comparison_requires_equal_bytes() {
        assert!(constant_time_equal(
            b"same-session-token",
            b"same-session-token"
        ));
        assert!(!constant_time_equal(
            b"same-session-token",
            b"different-session-token"
        ));
        assert!(!constant_time_equal(b"short", b"shorter"));
    }
}
