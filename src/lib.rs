pub mod organization;

use exif::{In, Reader as ExifReader, Tag, Value as ExifValue};
use image::{codecs::jpeg::JpegEncoder, metadata::Orientation, ImageReader, Limits};
use image_hasher::{HashAlg, HasherConfig, ImageHash};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{BufReader, Cursor, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;
use walkdir::WalkDir;

pub const SCHEMA: &str = r#"
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS source_roots(root_id TEXT PRIMARY KEY, canonical_root TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active');
CREATE TABLE IF NOT EXISTS photos(uid TEXT PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, name TEXT NOT NULL, rel_path TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', favorite INTEGER NOT NULL DEFAULT 0, generation TEXT NOT NULL, source_id TEXT NOT NULL DEFAULT 'default');
CREATE INDEX IF NOT EXISTS photos_order ON photos(status,uid);
CREATE INDEX IF NOT EXISTS photos_content ON photos(status,sha256,size);
CREATE TABLE IF NOT EXISTS photo_versions(uid TEXT NOT NULL REFERENCES photos(uid), sha256 TEXT NOT NULL, size INTEGER NOT NULL, source_mtime INTEGER NOT NULL, PRIMARY KEY(uid,sha256));
CREATE TABLE IF NOT EXISTS tombstones(uid TEXT PRIMARY KEY REFERENCES photos(uid), generation TEXT NOT NULL, removed_revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS photo_media(uid TEXT PRIMARY KEY REFERENCES photos(uid), source_sha256 TEXT NOT NULL, capture_date TEXT NOT NULL, capture_date_source TEXT NOT NULL, media_kind TEXT NOT NULL, exif_json TEXT, preview_sha256 TEXT, preview_size INTEGER, preview_rel_path TEXT, preview_algorithm_version TEXT, perceptual_hash TEXT, perceptual_hash_version TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS photo_user_metadata(uid TEXT NOT NULL REFERENCES photos(uid) ON DELETE CASCADE, source_sha256 TEXT NOT NULL, capture_date TEXT, metadata_json TEXT NOT NULL, PRIMARY KEY(uid,source_sha256));
CREATE TABLE IF NOT EXISTS albums(album_id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'manual', rule_json TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS album_items(album_id TEXT NOT NULL REFERENCES albums(album_id) ON DELETE CASCADE, uid TEXT NOT NULL REFERENCES photos(uid) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(album_id,uid));
"#;

/// User-confirmed annotations are stored separately from extracted metadata
/// and keyed to a particular UID/content version, not a path or hash alone.
#[derive(Clone, Debug, Default, PartialEq, Serialize, serde::Deserialize)]
pub struct UserMetadata {
    pub capture_date: Option<String>,
    pub rating: u8,
    pub color: Option<String>,
    pub tags: Vec<String>,
    pub note: String,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
}

#[derive(Serialize)]
pub struct UserMetadataView {
    pub uid: String,
    pub sha256: String,
    pub original_date: Option<String>,
    pub original_date_source: Option<String>,
    pub metadata: UserMetadata,
}

#[derive(serde::Deserialize)]
pub struct UserMetadataEdit {
    pub uid: String,
    pub sha256: String,
    pub metadata: UserMetadata,
}

fn decode_user_metadata(raw: Option<String>) -> rusqlite::Result<UserMetadata> {
    raw.map(|json| serde_json::from_str(&json).map_err(|_| rusqlite::Error::InvalidQuery))
        .transpose().map(|value| value.unwrap_or_default())
}

pub fn read_user_metadata(conn: &Connection, uid: &str) -> rusqlite::Result<UserMetadataView> {
    conn.query_row(
        "SELECT p.sha256,m.capture_date,m.capture_date_source,u.metadata_json
         FROM photos p LEFT JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256
         LEFT JOIN photo_user_metadata u ON u.uid=p.uid AND u.source_sha256=p.sha256
         WHERE p.uid=?1 AND p.status='active'",
        [uid], |r| Ok(UserMetadataView {
            uid: uid.into(), sha256: r.get(0)?, original_date: r.get(1)?,
            original_date_source: r.get(2)?, metadata: decode_user_metadata(r.get(3)?)?,
        }),
    )
}

fn validate_user_metadata(value: &UserMetadata) -> rusqlite::Result<()> {
    let tags: HashSet<_> = value.tags.iter().map(|tag| tag.to_lowercase()).collect();
    if value.capture_date.as_deref().is_some_and(|date| !valid_iso_date(date))
        || value.rating > 5
        || value.color.as_deref().is_some_and(|c| !matches!(c, "red"|"orange"|"yellow"|"green"|"blue"|"purple"))
        || value.tags.len() > 20 || tags.len() != value.tags.len()
        || value.tags.iter().any(|tag| tag.is_empty() || tag.trim() != tag || tag.chars().count() > 40 || tag.chars().any(char::is_control))
        || value.note.chars().count() > 2000
        || value.note.chars().any(|c| c.is_control() && !matches!(c, '\n'|'\r'|'\t'))
        || value.latitude.is_some() != value.longitude.is_some()
        || value.latitude.is_some_and(|v| !v.is_finite() || !(-90.0..=90.0).contains(&v))
        || value.longitude.is_some_and(|v| !v.is_finite() || !(-180.0..=180.0).contains(&v))
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}

/// All annotations in a batch commit together. No source file is opened or
/// modified. A stale snapshot or changed content version rejects the batch.
pub fn save_user_metadata_batch(conn: &mut Connection, expected_revision: u64, edits: &[UserMetadataEdit]) -> rusqlite::Result<()> {
    if edits.is_empty() || edits.len() > 48 { return Err(rusqlite::Error::InvalidQuery); }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if revision(&tx)? != expected_revision { return Err(rusqlite::Error::InvalidQuery); }
    let mut seen = HashSet::new();
    for edit in edits {
        if !seen.insert(&edit.uid) { return Err(rusqlite::Error::InvalidQuery); }
        validate_user_metadata(&edit.metadata)?;
        let current = read_user_metadata(&tx, &edit.uid)?;
        if current.sha256 != edit.sha256 { return Err(rusqlite::Error::InvalidQuery); }
        let json = serde_json::to_string(&edit.metadata).map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO photo_user_metadata(uid,source_sha256,capture_date,metadata_json) VALUES(?1,?2,?3,?4)
             ON CONFLICT(uid,source_sha256) DO UPDATE SET capture_date=excluded.capture_date,metadata_json=excluded.metadata_json",
            params![edit.uid, edit.sha256, edit.metadata.capture_date, json],
        )?;
    }
    tx.execute("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'", [])?;
    tx.commit()
}

#[derive(Clone, Serialize)]
pub struct Photo {
    pub photo_uid: String,
    pub sha256: String,
    pub size: u64,
    pub mtime: i64,
    pub capture_date: String,
    pub capture_date_source: String,
    pub media_kind: String,
    pub preview_url: Option<String>,
    pub preview_sha256: Option<String>,
    pub preview_size: Option<u64>,
    pub preview_algorithm_version: Option<String>,
    pub perceptual_hash: Option<String>,
    pub perceptual_hash_version: Option<String>,
    pub exif: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_metadata: Option<UserMetadata>,
    pub name: String,
    #[serde(skip_serializing)]
    pub rel_path: String,
    #[serde(flatten)]
    desktop_location: Option<DesktopLocation>,
    pub favorite: bool,
    pub deleted: bool,
}
#[derive(Clone, Serialize)]
struct DesktopLocation {
    folder: String,
    source_id: String,
}

fn relative_folder(rel_path: &str) -> Option<String> {
    let mut parts = Path::new(rel_path)
        .components()
        .map(|part| match part {
            std::path::Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    parts.pop()?;
    Some(parts.join("/"))
}

#[derive(Clone, Serialize)]
pub struct Page {
    pub library_id: String,
    pub generation: String,
    pub revision: u64,
    pub items: Vec<Photo>,
    pub next_cursor: Option<String>,
    pub complete: bool,
    pub total: u64,
}

pub fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA)?;
    for (k, v) in [
        ("library_id", Uuid::new_v4().to_string()),
        ("generation", Uuid::new_v4().to_string()),
        ("revision", "0".to_string()),
        ("schema_version", "6".to_string()),
    ] {
        conn.execute(
            "INSERT OR IGNORE INTO meta(key,value) VALUES(?1,?2)",
            params![k, v],
        )?;
    }
    let columns = {
        let mut statement = conn.prepare("PRAGMA table_info(photos)")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
        rows.collect::<Result<HashSet<_>, _>>()?
    };
    if !columns.contains("source_id") {
        conn.execute(
            "ALTER TABLE photos ADD COLUMN source_id TEXT NOT NULL DEFAULT 'default'",
            [],
        )?;
    }
    let media_columns = {
        let mut statement = conn.prepare("PRAGMA table_info(photo_media)")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
        rows.collect::<Result<HashSet<_>, _>>()?
    };
    if !media_columns.contains("preview_algorithm_version") {
        conn.execute(
            "ALTER TABLE photo_media ADD COLUMN preview_algorithm_version TEXT",
            [],
        )?;
    }
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS photos_source_path ON photos(source_id,rel_path,status)",
    )?;
    conn.execute(
        "UPDATE meta SET value='6' WHERE key='schema_version' AND value IN ('2','3','4','5')",
        [],
    )?;
    if let Ok(primary_root) = meta(conn, "source_root") {
        conn.execute(
            "INSERT OR IGNORE INTO source_roots(root_id,canonical_root) VALUES('default',?1)",
            [primary_root],
        )?;
    }
    conn.execute(
        "INSERT OR IGNORE INTO photo_versions(uid,sha256,size,source_mtime) SELECT uid,sha256,size,mtime FROM photos",
        [],
    )?;
    // A missing status can only be committed by a complete scan. Preserve that removal evidence across upgrades.
    conn.execute(
        "INSERT OR IGNORE INTO tombstones(uid,generation,removed_revision) SELECT uid,generation,CAST((SELECT value FROM meta WHERE key='revision') AS INTEGER) FROM photos WHERE status='missing'",
        [],
    )?;
    Ok(())
}
pub fn meta(conn: &Connection, key: &str) -> rusqlite::Result<String> {
    conn.query_row("SELECT value FROM meta WHERE key=?1", [key], |r| r.get(0))
}
pub fn revision(conn: &Connection) -> rusqlite::Result<u64> {
    Ok(meta(conn, "revision")?.parse().unwrap_or(0))
}

fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        return metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn canonical_source_root(root: &Path) -> rusqlite::Result<PathBuf> {
    let root_metadata = std::fs::symlink_metadata(root)
        .map_err(|_| rusqlite::Error::InvalidPath(root.to_path_buf()))?;
    if !root_metadata.is_dir() || is_reparse_point(&root_metadata) {
        return Err(rusqlite::Error::InvalidPath(root.to_path_buf()));
    }
    root.canonicalize()
        .map_err(|_| rusqlite::Error::InvalidPath(root.to_path_buf()))
}

/// Preserve the original primary root binding while allowing separately registered roots.
pub fn ensure_source_root(conn: &Connection, root: &Path) -> rusqlite::Result<PathBuf> {
    let canonical = canonical_source_root(root)?;
    let canonical_text = canonical.to_string_lossy().into_owned();
    conn.execute(
        "INSERT OR IGNORE INTO meta(key,value) VALUES('source_root',?1)",
        [&canonical_text],
    )?;
    let recorded = meta(conn, "source_root")?;
    if recorded != canonical_text {
        return Err(rusqlite::Error::InvalidPath(root.to_path_buf()));
    }
    Ok(canonical)
}

#[derive(Clone, Serialize)]
pub struct SourceRoot {
    pub root_id: String,
    pub label: String,
    pub status: String,
    #[serde(skip_serializing)]
    pub canonical_root: PathBuf,
}

pub fn registered_source_roots(conn: &Connection) -> rusqlite::Result<Vec<SourceRoot>> {
    let mut statement =
        conn.prepare("SELECT root_id,canonical_root,status FROM source_roots ORDER BY root_id")?;
    let rows = statement.query_map([], |row| {
        let canonical_root = PathBuf::from(row.get::<_, String>(1)?);
        let label = canonical_root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Photo folder".to_string());
        Ok(SourceRoot {
            root_id: row.get(0)?,
            label,
            canonical_root,
            status: row.get(2)?,
        })
    })?;
    rows.collect()
}

pub fn deactivate_source(conn: &mut Connection, root_id: &str) -> rusqlite::Result<usize> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE source_roots SET status='removed' WHERE root_id=?1 AND status='active'",
        [root_id],
    )?;
    if changed == 0 {
        tx.commit()?;
        return Ok(0);
    }
    let removed = tx.execute(
        "UPDATE photos SET status='missing' WHERE source_id=?1 AND status='active'",
        [root_id],
    )?;
    if removed > 0 {
        let next_revision: u64 = tx.query_row(
            "SELECT CAST(value AS INTEGER)+1 FROM meta WHERE key='revision'",
            [],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO tombstones(uid,generation,removed_revision) SELECT uid,generation,?1 FROM photos WHERE source_id=?2 AND status='missing'",
            params![next_revision, root_id],
        )?;
        tx.execute(
            "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'",
            [],
        )?;
    }
    tx.commit()?;
    Ok(removed)
}

pub fn scan_registered_root(
    conn: &mut Connection,
    root_id: &str,
    root: &Path,
) -> rusqlite::Result<usize> {
    scan_registered_root_with_progress(conn, root_id, root, &mut |_, _| {})
}

pub fn scan_registered_root_with_progress(
    conn: &mut Connection,
    root_id: &str,
    root: &Path,
    progress: &mut dyn FnMut(usize, u64),
) -> rusqlite::Result<usize> {
    let canonical = canonical_source_root(root)?;
    let registered: String = conn.query_row(
        "SELECT canonical_root FROM source_roots WHERE root_id=?1 AND status='active'",
        [root_id],
        |row| row.get(0),
    )?;
    if registered != canonical.to_string_lossy() {
        return Err(rusqlite::Error::InvalidPath(root.to_path_buf()));
    }
    scan_registered_source_with_progress(conn, root_id, &canonical, progress)
}

pub fn scan_additional_source(
    conn: &mut Connection,
    root: &Path,
) -> rusqlite::Result<(String, usize)> {
    scan_additional_source_with_progress(conn, root, &mut |_, _| {})
}

pub fn scan_additional_source_with_progress(
    conn: &mut Connection,
    root: &Path,
    progress: &mut dyn FnMut(usize, u64),
) -> rusqlite::Result<(String, usize)> {
    let canonical = canonical_source_root(root)?;
    let canonical_text = canonical.to_string_lossy().into_owned();
    let existing: Option<String> = conn
        .query_row(
            "SELECT root_id FROM source_roots WHERE canonical_root=?1",
            [&canonical_text],
            |row| row.get(0),
        )
        .optional()?;
    let root_id = existing.unwrap_or_else(|| Uuid::new_v4().to_string());
    let count = scan_registered_source_with_progress(conn, &root_id, &canonical, progress)?;
    Ok((root_id, count))
}
fn hash_file(p: &Path) -> std::io::Result<(String, u64)> {
    let before = std::fs::metadata(p)?;
    let mut f = BufReader::new(File::open(p)?);
    let mut h = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut n = 0u64;
    loop {
        let got = f.read(&mut buf)?;
        if got == 0 {
            break;
        }
        h.update(&buf[..got]);
        n += got as u64;
    }
    let after = std::fs::metadata(p)?;
    if before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || n != after.len()
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "file changed while hashing",
        ));
    }
    Ok((format!("{:x}", h.finalize()), n))
}
pub fn scan(conn: &mut Connection, root: &Path) -> rusqlite::Result<usize> {
    scan_with_progress(conn, root, &mut |_, _| {})
}

pub fn scan_with_progress(
    conn: &mut Connection,
    root: &Path,
    progress: &mut dyn FnMut(usize, u64),
) -> rusqlite::Result<usize> {
    let root = ensure_source_root(conn, root)?;
    scan_registered_source_with_progress(conn, "default", &root, progress)
}

fn scan_registered_source_with_progress(
    conn: &mut Connection,
    source_id: &str,
    root: &Path,
    progress: &mut dyn FnMut(usize, u64),
) -> rusqlite::Result<usize> {
    let generation = meta(conn, "generation")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut seen = HashSet::new();
    let mut pending = Vec::new();
    let mut changed = false;
    let mut files_hashed = 0usize;
    let mut bytes_hashed = 0u64;
    for item in WalkDir::new(&root).follow_links(false) {
        let entry = item.map_err(|_| rusqlite::Error::InvalidQuery)?;
        let p = entry.path();
        let entry_metadata = std::fs::symlink_metadata(p)
            .map_err(|_| rusqlite::Error::InvalidPath(p.to_path_buf()))?;
        if is_reparse_point(&entry_metadata) {
            return Err(rusqlite::Error::InvalidPath(entry.path().to_path_buf()));
        }
        if !entry_metadata.is_file() {
            continue;
        }
        let ext = p
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ![
            "jpg", "jpeg", "png", "gif", "webp", "heic", "tif", "tiff", "mp4", "mov",
        ]
        .contains(&ext.as_str())
        {
            continue;
        }
        let (hash, size) = hash_file(p)
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
        files_hashed = files_hashed.saturating_add(1);
        bytes_hashed = bytes_hashed.saturating_add(size);
        progress(files_hashed, bytes_hashed);
        let Ok(rel) = p.strip_prefix(&root) else {
            continue;
        };
        let rel = rel.to_string_lossy().replace('\\', "/");
        seen.insert(rel.clone());
        let m = std::fs::metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let name = p
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        pending.push((hash, size, m, name, rel));
    }
    // Only a completely readable walk reaches this reconciliation stage.
    {
        let mut st =
            tx.prepare("SELECT uid,rel_path FROM photos WHERE source_id=?1 AND status='active'")?;
        let paths = st
            .query_map([source_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(st);
        for (uid, path) in paths {
            if !seen.contains(&path) {
                tx.execute("UPDATE photos SET status='missing' WHERE uid=?1", [&uid])?;
                changed = true;
            }
        }
    }
    for (hash, size, m, name, rel) in pending.iter() {
        let existing: Option<(String, String, u64, i64, String, String)> = tx
            .query_row(
                "SELECT uid,sha256,size,mtime,name,status FROM photos WHERE source_id=?1 AND rel_path=?2",
                params![source_id, rel],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()?;
        let uid = if let Some((uid, old_hash, old_size, old_mtime, old_name, old_status)) = existing
        {
            if old_hash != *hash
                || old_size != *size
                || old_mtime != *m
                || old_name != *name
                || old_status != "active"
            {
                changed = true;
            }
            uid
        } else {
            changed = true;
            let mut candidates = tx.prepare(
                "SELECT uid,status FROM photos WHERE source_id=?1 AND sha256=?2 AND size=?3 ORDER BY uid LIMIT 2",
            )?;
            let mut rows = candidates.query(params![source_id, hash, size])?;
            match rows.next()? {
                Some(row) => {
                    let uid: String = row.get(0)?;
                    let status: String = row.get(1)?;
                    if status == "missing" && rows.next()?.is_none() {
                        uid
                    } else {
                        Uuid::new_v4().to_string()
                    }
                }
                None => Uuid::new_v4().to_string(),
            }
        };
        tx.execute("INSERT INTO photos(uid,sha256,size,mtime,name,rel_path,status,generation,source_id) VALUES(?1,?2,?3,?4,?5,?6,'active',?7,?8) ON CONFLICT(uid) DO UPDATE SET sha256=excluded.sha256,size=excluded.size,mtime=excluded.mtime,name=excluded.name,rel_path=excluded.rel_path,status='active',source_id=excluded.source_id",params![uid,hash,size,m,name,rel,generation,source_id])?;
        tx.execute(
            "INSERT OR IGNORE INTO photo_versions(uid,sha256,size,source_mtime) VALUES(?1,?2,?3,?4)",
            params![uid, hash, size, m],
        )?;
        tx.execute("DELETE FROM tombstones WHERE uid=?1", [&uid])?;
    }
    let next_revision: u64 = tx.query_row(
        "SELECT CAST(value AS INTEGER)+1 FROM meta WHERE key='revision'",
        [],
        |row| row.get(0),
    )?;
    if tx.execute(
        "INSERT OR IGNORE INTO tombstones(uid,generation,removed_revision) SELECT uid,generation,?1 FROM photos WHERE status='missing'",
        [next_revision],
    )? > 0 {
        changed = true;
    }
    let count = pending.len();
    if changed {
        tx.execute(
            "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'",
            [],
        )?;
    }
    tx.execute(
        "INSERT INTO source_roots(root_id,canonical_root,status) VALUES(?1,?2,'active') ON CONFLICT(root_id) DO UPDATE SET canonical_root=excluded.canonical_root,status='active'",
        params![source_id, root.to_string_lossy()],
    )?;
    tx.commit()?;
    Ok(count)
}
/// Convert Unix seconds to an ISO-8601 UTC calendar date without extra dependencies.
pub fn utc_date(timestamp: i64) -> String {
    let days = timestamp.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 }.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

pub fn page(
    conn: &Connection,
    cursor: Option<&str>,
    limit: usize,
    expected: Option<(String, String, u64)>,
) -> rusqlite::Result<Page> {
    page_with_folders(conn, cursor, limit, expected, false)
}

pub fn page_with_folders(
    conn: &Connection,
    cursor: Option<&str>,
    limit: usize,
    expected: Option<(String, String, u64)>,
    include_folder: bool,
) -> rusqlite::Result<Page> {
    if limit == 0 || limit > 500 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let lib = meta(conn, "library_id")?;
    let generation = meta(conn, "generation")?;
    let rev = revision(conn)?;
    if let Some((l, g, r)) = expected {
        if l != lib || g != generation || r != rev {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    let offset = cursor
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let total: u64 = conn.query_row(
        "SELECT count(*) FROM photos p LEFT JOIN tombstones t ON t.uid=p.uid WHERE p.status='active' OR t.uid IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    let mut st=conn.prepare("SELECT p.uid,p.sha256,p.size,p.mtime,p.name,p.rel_path,p.favorite,CASE WHEN t.uid IS NULL THEN 0 ELSE 1 END,COALESCE(u.capture_date,m.capture_date),CASE WHEN u.capture_date IS NOT NULL THEN 'manual' ELSE m.capture_date_source END,m.media_kind,m.preview_sha256,m.preview_size,m.preview_algorithm_version,m.perceptual_hash,m.perceptual_hash_version,m.exif_json,p.source_id,u.metadata_json FROM photos p LEFT JOIN tombstones t ON t.uid=p.uid LEFT JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256 LEFT JOIN photo_user_metadata u ON u.uid=p.uid AND u.source_sha256=p.sha256 WHERE p.status='active' OR t.uid IS NOT NULL ORDER BY p.uid LIMIT ?1 OFFSET ?2")?;
    let items = st
        .query_map(params![limit as u64, (offset as u64)], |r| {
            let mtime: i64 = r.get(3)?;
            let uid: String = r.get(0)?;
            let preview_sha256: Option<String> = r.get(11)?;
            let preview_size: Option<u64> = r.get(12)?;
            let preview_algorithm_version: Option<String> = r.get(13)?;
            let exif_json: Option<String> = r.get(16)?;
            let rel_path: String = r.get(5)?;
            let deleted = r.get::<_, i64>(7)? != 0;
            let desktop_location = if include_folder && !deleted {
                match relative_folder(&rel_path) {
                    Some(folder) => Some(DesktopLocation {
                        folder,
                        source_id: r.get(17)?,
                    }),
                    None => None,
                }
            } else {
                None
            };
            Ok(Photo {
                photo_uid: uid.clone(),
                sha256: r.get(1)?,
                size: r.get(2)?,
                mtime,
                capture_date: r
                    .get::<_, Option<String>>(8)?
                    .unwrap_or_else(|| utc_date(mtime)),
                capture_date_source: r
                    .get::<_, Option<String>>(9)?
                    .unwrap_or_else(|| "file_mtime".to_string()),
                media_kind: r
                    .get::<_, Option<String>>(10)?
                    .unwrap_or_else(|| "unknown".to_string()),
                preview_url: preview_sha256
                    .as_ref()
                    .map(|_| format!("/api/v1/previews/{uid}")),
                preview_sha256,
                preview_size,
                preview_algorithm_version,
                perceptual_hash: r.get(14)?,
                perceptual_hash_version: r.get(15)?,
                exif: exif_json.and_then(|value| serde_json::from_str(&value).ok()),
                user_metadata: if include_folder && !deleted {
                    r.get::<_, Option<String>>(18)?.map(|raw| decode_user_metadata(Some(raw))).transpose()?
                } else { None },
                name: r.get(4)?,
                rel_path,
                desktop_location,
                favorite: r.get::<_, i64>(6)? != 0,
                deleted,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let next = if offset + items.len() < (total as usize) {
        Some((offset + items.len()).to_string())
    } else {
        None
    };
    let complete = next.is_none();
    Ok(Page {
        library_id: lib,
        generation,
        revision: rev,
        items,
        next_cursor: next,
        complete,
        total,
    })
}

#[derive(Clone, Serialize)]
pub struct TimelineDay {
    pub capture_date: String,
    pub photo_count: u64,
}

#[derive(Clone, Serialize)]
pub struct AlbumSummary {
    pub album_id: String,
    pub name: String,
    pub kind: String,
    pub photo_count: u64,
}

#[derive(Clone, Debug, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct VirtualAlbumRule {
    #[serde(default)]
    pub capture_year: Option<i32>,
    #[serde(default)]
    pub favorite: Option<bool>,
    #[serde(default)]
    pub media_kind: Option<String>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct DateMemory {
    pub capture_year: i32,
    pub capture_date: String,
    pub photo_count: u64,
}

#[derive(Clone, Serialize)]
pub struct ExactDuplicateGroup {
    pub sha256: String,
    pub size: u64,
    pub photo_uids: Vec<String>,
}

pub fn timeline(conn: &Connection) -> rusqlite::Result<Vec<TimelineDay>> {
    // Empty capture_date explicitly denotes an unknown shooting date.
    let mut stmt = conn.prepare("SELECT CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END FROM photos p LEFT JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256 LEFT JOIN photo_user_metadata u ON u.uid=p.uid AND u.source_sha256=p.sha256 WHERE p.status='active'")?;
    let dates = stmt.query_map([], |row| row.get::<_, Option<String>>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut counts = std::collections::BTreeMap::<String, u64>::new();
    for capture_date in dates {
        *counts.entry(capture_date.filter(|value| valid_iso_date(value)).unwrap_or_default()).or_default() += 1;
    }
    Ok(counts
        .into_iter()
        .rev()
        .map(|(capture_date, photo_count)| TimelineDay {
            capture_date,
            photo_count,
        })
        .collect())
}

pub fn list_albums(conn: &Connection) -> rusqlite::Result<Vec<AlbumSummary>> {
    let mut statement = conn.prepare("SELECT a.album_id,a.name,a.kind,COUNT(p.uid),a.rule_json FROM albums a LEFT JOIN album_items i ON i.album_id=a.album_id AND a.kind='manual' LEFT JOIN photos p ON p.uid=i.uid AND p.status='active' GROUP BY a.album_id ORDER BY a.created_at DESC,a.album_id")?;
    let rows = statement.query_map([], |row| {
        let mut album = AlbumSummary {
            album_id: row.get(0)?,
            name: row.get(1)?,
            kind: row.get(2)?,
            photo_count: row.get(3)?,
        };
        if album.kind == "virtual" {
            let raw: Option<String> = row.get(4)?;
            let rule = raw
                .as_deref()
                .and_then(|json| serde_json::from_str::<VirtualAlbumRule>(json).ok())
                .ok_or_else(|| rusqlite::Error::InvalidQuery)?;
            album.photo_count = virtual_album_count(conn, &rule)?;
        }
        Ok(album)
    })?;
    rows.collect()
}

pub fn create_album(conn: &Connection, name: &str) -> rusqlite::Result<String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let id = Uuid::new_v4().to_string();
    let now = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    conn.execute(
        "INSERT INTO albums(album_id,name,kind,created_at) VALUES(?1,?2,'manual',?3)",
        params![id, name, now],
    )?;
    Ok(id)
}

pub fn create_virtual_album(
    conn: &Connection,
    name: &str,
    rule: &VirtualAlbumRule,
) -> rusqlite::Result<String> {
    validate_album_name(name)?;
    validate_virtual_rule(rule)?;
    let name = name.trim();
    let id = Uuid::new_v4().to_string();
    let now = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let rule_json = serde_json::to_string(rule).map_err(|_| rusqlite::Error::InvalidQuery)?;
    conn.execute(
        "INSERT INTO albums(album_id,name,kind,rule_json,created_at) VALUES(?1,?2,'virtual',?3,?4)",
        params![id, name, rule_json, now],
    )?;
    Ok(id)
}

fn validate_album_name(name: &str) -> rusqlite::Result<()> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}

fn valid_iso_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return false;
    }
    let year = value[0..4].parse::<i32>().unwrap_or(0);
    let month = value[5..7].parse::<u32>().unwrap_or(0);
    let day = value[8..10].parse::<u32>().unwrap_or(0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 400 == 0 || year % 4 == 0 && year % 100 != 0 => 29,
        2 => 28,
        _ => 0,
    };
    year > 0 && day > 0 && day <= max_day
}

fn validate_virtual_rule(rule: &VirtualAlbumRule) -> rusqlite::Result<()> {
    if rule.capture_year.is_none()
        && rule.favorite.is_none()
        && rule.media_kind.is_none()
        && rule.date_from.is_none()
        && rule.date_to.is_none()
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if rule
        .capture_year
        .is_some_and(|year| !(1900..=9999).contains(&year))
        || rule
            .media_kind
            .as_deref()
            .is_some_and(|kind| !matches!(kind, "image" | "video"))
        || rule
            .date_from
            .as_deref()
            .is_some_and(|date| !valid_iso_date(date))
        || rule
            .date_to
            .as_deref()
            .is_some_and(|date| !valid_iso_date(date))
        || matches!((&rule.date_from, &rule.date_to), (Some(from), Some(to)) if from > to)
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}

fn virtual_album_count(conn: &Connection, rule: &VirtualAlbumRule) -> rusqlite::Result<u64> {
    validate_virtual_rule(rule)?;
    conn.query_row(
        "SELECT COUNT(*) FROM photos p LEFT JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256 LEFT JOIN photo_user_metadata u ON u.uid=p.uid AND u.source_sha256=p.sha256 WHERE p.status='active' AND (?1 IS NULL OR CAST(substr((CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END),1,4) AS INTEGER)=?1) AND (?2 IS NULL OR p.favorite=?2) AND (?3 IS NULL OR m.media_kind=?3) AND (?4 IS NULL OR (CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END)>=?4) AND (?5 IS NULL OR (CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END)<=?5)",
        params![rule.capture_year, rule.favorite.map(i64::from), rule.media_kind, rule.date_from, rule.date_to],
        |row| row.get(0),
    )
}

pub fn virtual_album_photo_ids(
    conn: &Connection,
    album_id: &str,
    offset: usize,
    limit: usize,
) -> rusqlite::Result<Vec<String>> {
    if limit == 0 || limit > 500 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let raw: String = conn.query_row(
        "SELECT rule_json FROM albums WHERE album_id=?1 AND kind='virtual'",
        [album_id],
        |row| row.get(0),
    )?;
    let rule: VirtualAlbumRule =
        serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
    validate_virtual_rule(&rule)?;
    let mut statement = conn.prepare(
        "SELECT p.uid FROM photos p LEFT JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256 LEFT JOIN photo_user_metadata u ON u.uid=p.uid AND u.source_sha256=p.sha256 WHERE p.status='active' AND (?1 IS NULL OR CAST(substr((CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END),1,4) AS INTEGER)=?1) AND (?2 IS NULL OR p.favorite=?2) AND (?3 IS NULL OR m.media_kind=?3) AND (?4 IS NULL OR (CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END)>=?4) AND (?5 IS NULL OR (CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END)<=?5) ORDER BY (CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END) DESC,p.uid LIMIT ?6 OFFSET ?7",
    )?;
    let rows = statement.query_map(
        params![
            rule.capture_year,
            rule.favorite.map(i64::from),
            rule.media_kind,
            rule.date_from,
            rule.date_to,
            limit as u64,
            offset as u64
        ],
        |row| row.get(0),
    )?;
    rows.collect()
}

pub fn date_memories(
    conn: &Connection,
    month_day: &str,
    before_year: i32,
) -> rusqlite::Result<Vec<DateMemory>> {
    if month_day.len() != 5
        || month_day.as_bytes()[2] != b'-'
        || !month_day
            .as_bytes()
            .iter()
            .enumerate()
            .all(|(i, b)| i == 2 || b.is_ascii_digit())
        || !valid_iso_date(&format!("2000-{month_day}"))
        || !(1900..=9999).contains(&before_year)
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let mut statement = conn.prepare(
        "SELECT (CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END) AS effective_date,COUNT(*) FROM photos p LEFT JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256 LEFT JOIN photo_user_metadata u ON u.uid=p.uid AND u.source_sha256=p.sha256 WHERE p.status='active' AND substr((CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END),6,5)=?1 AND CAST(substr((CASE WHEN u.capture_date IS NOT NULL THEN u.capture_date WHEN m.capture_date_source='exif' THEN m.capture_date END),1,4) AS INTEGER)<?2 GROUP BY effective_date ORDER BY effective_date DESC",
    )?;
    let rows = statement.query_map(params![month_day, before_year], |row| {
        let capture_date: String = row.get(0)?;
        let photo_count: u64 = row.get(1)?;
        let capture_year = capture_date[0..4].parse().unwrap_or(0);
        Ok(DateMemory {
            capture_year,
            capture_date,
            photo_count,
        })
    })?;
    rows.collect()
}

pub fn add_album_photo(
    conn: &Connection,
    album_id: &str,
    uid: &str,
    position: i64,
) -> rusqlite::Result<bool> {
    let changed = conn.execute("INSERT OR IGNORE INTO album_items(album_id,uid,position) SELECT ?1,p.uid,?3 FROM photos p JOIN albums a ON a.album_id=?1 AND a.kind='manual' WHERE p.uid=?2 AND p.status='active'", params![album_id,uid,position])?;
    Ok(changed > 0)
}

pub fn remove_album_photo(conn: &Connection, album_id: &str, uid: &str) -> rusqlite::Result<bool> {
    let changed = conn.execute(
        "DELETE FROM album_items WHERE album_id=?1 AND uid=?2 AND EXISTS(SELECT 1 FROM albums WHERE album_id=?1 AND kind='manual')",
        params![album_id, uid],
    )?;
    Ok(changed > 0)
}

pub fn delete_album(conn: &Connection, album_id: &str) -> rusqlite::Result<bool> {
    let changed = conn.execute("DELETE FROM albums WHERE album_id=?1", [album_id])?;
    Ok(changed > 0)
}

pub fn album_photo_ids(
    conn: &Connection,
    album_id: &str,
    offset: usize,
    limit: usize,
) -> rusqlite::Result<Vec<String>> {
    if limit == 0 || limit > 500 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let mut statement = conn.prepare("SELECT p.uid FROM album_items i JOIN photos p ON p.uid=i.uid WHERE i.album_id=?1 AND p.status='active' ORDER BY i.position,p.uid LIMIT ?2 OFFSET ?3")?;
    let rows = statement.query_map(params![album_id, limit as u64, offset as u64], |row| {
        row.get(0)
    })?;
    rows.collect()
}

pub fn exact_duplicates(conn: &Connection) -> rusqlite::Result<Vec<ExactDuplicateGroup>> {
    let mut stmt = conn.prepare(
        "SELECT sha256,size FROM photos WHERE status='active' GROUP BY sha256,size HAVING COUNT(*)>1 ORDER BY sha256",
    )?;
    let groups = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, u64>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut result = Vec::with_capacity(groups.len());
    for (sha256, size) in groups {
        let mut ids = conn.prepare(
            "SELECT uid FROM photos WHERE status='active' AND sha256=?1 AND size=?2 ORDER BY uid",
        )?;
        let photo_uids = ids
            .query_map(params![sha256, size], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        result.push(ExactDuplicateGroup {
            sha256,
            size,
            photo_uids,
        });
    }
    Ok(result)
}

pub const PREVIEW_ALGORITHM_VERSION: &str = "jpeg-1024-q75-v1";
pub const MAX_PREVIEW_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PREVIEW_DIMENSION: u32 = 1024;

pub fn validate_preview_jpeg(bytes: &[u8], expected_size: u64, expected_sha256: &str) -> bool {
    if bytes.len() as u64 != expected_size
        || expected_size > MAX_PREVIEW_BYTES
        || !bytes.starts_with(&[0xff, 0xd8])
        || !bytes.ends_with(&[0xff, 0xd9])
        || format!("{:x}", Sha256::digest(bytes)) != expected_sha256
    {
        return false;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_PREVIEW_DIMENSION);
    limits.max_image_height = Some(MAX_PREVIEW_DIMENSION);
    limits.max_alloc = Some(MAX_PREVIEW_BYTES);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), image::ImageFormat::Jpeg);
    reader.limits(limits);
    reader.decode().is_ok_and(|image| {
        (1..=MAX_PREVIEW_DIMENSION).contains(&image.width())
            && (1..=MAX_PREVIEW_DIMENSION).contains(&image.height())
    })
}
pub const PERCEPTUAL_ALGORITHM_VERSION: &str = "gradient-8x8-image-hasher3-v1";

#[derive(Clone, Serialize)]
pub struct PerceptualDuplicateGroup {
    pub photo_uids: Vec<String>,
    pub distance: u32,
}

#[derive(Clone, Serialize)]
pub struct PerceptualDuplicateReport {
    pub algorithm_version: String,
    pub threshold: u32,
    pub groups: Vec<PerceptualDuplicateGroup>,
}

fn exif_string(exif: &exif::Exif, tag: Tag) -> Option<String> {
    exif.get_field(tag, In::PRIMARY)
        .map(|field| field.display_value().to_string())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn exif_raw_ascii(exif: &exif::Exif, tag: Tag) -> Option<String> {
    let field = exif.get_field(tag, In::PRIMARY)?;
    match &field.value {
        ExifValue::Ascii(values) => values.first().map(|value| {
            String::from_utf8_lossy(value)
                .trim_matches('\0')
                .trim()
                .to_string()
        }),
        _ => None,
    }
}

fn exif_date_to_iso(raw: &str) -> Option<String> {
    let date = raw.split_whitespace().next()?;
    let mut parts = date.split(':');
    let year = parts.next()?;
    let month = parts.next()?;
    let day = parts.next()?;
    if parts.next().is_some()
        || year.len() != 4
        || month.len() != 2
        || day.len() != 2
        || !year.bytes().all(|c| c.is_ascii_digit())
        || !month.bytes().all(|c| c.is_ascii_digit())
        || !day.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    Some(format!("{year}-{month}-{day}"))
}

fn exif_fields(path: &Path) -> (Option<String>, Option<u8>, serde_json::Value) {
    let exif = File::open(path).ok().and_then(|file| {
        ExifReader::new()
            .read_from_container(&mut BufReader::new(file))
            .ok()
    });
    let Some(exif) = exif else {
        return (None, None, serde_json::json!({}));
    };
    let capture_date = [Tag::DateTimeOriginal, Tag::DateTimeDigitized, Tag::DateTime]
        .iter()
        .find_map(|tag| exif_raw_ascii(&exif, *tag).and_then(|value| exif_date_to_iso(&value)));
    let orientation = exif
        .get_field(Tag::Orientation, In::PRIMARY)
        .and_then(|field| field.value.get_uint(0))
        .and_then(|value| u8::try_from(value).ok());
    let mut details = serde_json::Map::new();
    for (key, tag) in [
        ("make", Tag::Make),
        ("model", Tag::Model),
        ("lens_model", Tag::LensModel),
        ("aperture", Tag::FNumber),
        ("exposure_time", Tag::ExposureTime),
        ("focal_length", Tag::FocalLength),
    ] {
        if let Some(value) = exif_string(&exif, tag) {
            details.insert(key.to_string(), serde_json::Value::String(value));
        }
    }
    if let Some(value) = exif_string(&exif, Tag::PhotographicSensitivity) {
        details.insert("iso".to_string(), serde_json::Value::String(value));
    }
    (
        capture_date,
        orientation,
        serde_json::Value::Object(details),
    )
}

fn media_kind(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "mov" => "video",
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "tif" | "tiff" | "bmp" => "image",
        "heic" => "image_unsupported",
        _ => "unsupported",
    }
}

fn write_preview(preview_root: &Path, hash: &str, bytes: &[u8]) -> std::io::Result<String> {
    let relative = format!("{PREVIEW_ALGORITHM_VERSION}/{hash}.jpg");
    let directory = preview_root.join(PREVIEW_ALGORITHM_VERSION);
    std::fs::create_dir_all(&directory)?;
    let destination = directory.join(format!("{hash}.jpg"));
    if !destination.exists() {
        let temporary = directory.join(format!(".{hash}.{}.tmp", Uuid::new_v4()));
        std::fs::write(&temporary, bytes)?;
        match std::fs::hard_link(&temporary, &destination) {
            Ok(()) => {}
            Err(error) if destination.exists() => {
                let _ = error;
            }
            Err(error) => {
                let _ = std::fs::remove_file(&temporary);
                return Err(error);
            }
        }
        let _ = std::fs::remove_file(&temporary);
    }
    Ok(relative)
}

/// Generate bounded, orientation-corrected JPEG previews and source-scoped EXIF metadata.
/// Unsupported codecs remain indexed but do not receive fabricated previews.
pub fn generate_media(
    conn: &Connection,
    root: &Path,
    preview_root: &Path,
) -> rusqlite::Result<usize> {
    generate_media_for_source(conn, "default", root, preview_root)
}

pub fn generate_media_for_source(
    conn: &Connection,
    source_id: &str,
    root: &Path,
    preview_root: &Path,
) -> rusqlite::Result<usize> {
    generate_media_for_source_with_progress(conn, source_id, root, preview_root, &mut |_, _| {})
}

pub fn generate_media_for_source_with_progress(
    conn: &Connection,
    source_id: &str,
    root: &Path,
    preview_root: &Path,
    progress: &mut dyn FnMut(usize, usize),
) -> rusqlite::Result<usize> {
    let rows = {
        let mut statement = conn.prepare(
            "SELECT p.uid,p.sha256,p.rel_path,p.mtime,p.size,m.source_sha256,m.media_kind,m.preview_sha256,m.preview_algorithm_version FROM photos p LEFT JOIN photo_media m ON m.uid=p.uid WHERE p.source_id=?1 AND p.status='active' ORDER BY p.uid",
        )?;
        let rows = statement
            .query_map([source_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, u64>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let total_rows = rows.len();
    let mut processed = 0usize;
    for (
        row_index,
        (
            uid,
            source_hash,
            rel,
            mtime,
            _source_size,
            processed_hash,
            old_kind,
            old_preview,
            old_preview_version,
        ),
    ) in rows.into_iter().enumerate()
    {
        progress(row_index + 1, total_rows);
        let path = match resolve_asset(root, &rel) {
            Ok(path) => path,
            Err(_) => continue,
        };
        let current_hash = hash_file(&path).ok();
        if current_hash.as_ref().map(|(hash, _)| hash.as_str()) != Some(source_hash.as_str()) {
            continue;
        }
        if processed_hash.as_deref() == Some(source_hash.as_str()) {
            if old_kind.as_deref() != Some("image") {
                if old_kind.as_deref() != Some("image_error") {
                    continue;
                }
            } else if old_preview_version.as_deref() == Some(PREVIEW_ALGORITHM_VERSION) {
                if let Some(preview_hash) = old_preview.as_deref() {
                    if let Ok(preview_path) = resolve_preview(preview_root, preview_hash) {
                        if hash_file(&preview_path).ok().map(|(hash, _)| hash)
                            == Some(preview_hash.to_string())
                        {
                            continue;
                        }
                    }
                }
            }
        }
        let (exif_date, orientation, mut details) = exif_fields(&path);
        let date_source = if exif_date.is_some() {
            "exif"
        } else {
            "file_mtime"
        };
        let capture_date = exif_date.unwrap_or_else(|| utc_date(mtime));
        let mut kind = media_kind(&path);
        let mut preview_hash: Option<String> = None;
        let mut preview_size: Option<u64> = None;
        let mut preview_relative: Option<String> = None;
        let mut preview_algorithm_version: Option<String> = None;
        let mut perceptual: Option<String> = None;
        let mut perceptual_version: Option<String> = None;
        if kind == "image" {
            let mut limits = Limits::default();
            limits.max_image_width = Some(80_000);
            limits.max_image_height = Some(80_000);
            limits.max_alloc = Some(512 * 1024 * 1024);
            let decoded = ImageReader::open(&path)
                .ok()
                .and_then(|reader| reader.with_guessed_format().ok())
                .and_then(|mut reader| {
                    reader.limits(limits);
                    reader.decode().ok()
                });
            if let Some(mut image) = decoded {
                if let Some(value) = orientation.and_then(Orientation::from_exif) {
                    image.apply_orientation(value);
                }
                details
                    .as_object_mut()
                    .unwrap()
                    .insert("width".into(), image.width().into());
                details
                    .as_object_mut()
                    .unwrap()
                    .insert("height".into(), image.height().into());
                let thumbnail = if image.width() > 1024 || image.height() > 1024 {
                    image.thumbnail(1024, 1024)
                } else {
                    image.clone()
                };
                let mut encoded = Cursor::new(Vec::new());
                if JpegEncoder::new_with_quality(&mut encoded, 75)
                    .encode_image(&thumbnail)
                    .is_ok()
                {
                    let bytes = encoded.into_inner();
                    let digest = format!("{:x}", Sha256::digest(&bytes));
                    match write_preview(preview_root, &digest, &bytes) {
                        Ok(relative) => {
                            preview_hash = Some(digest);
                            preview_size = Some(bytes.len() as u64);
                            preview_relative = Some(relative);
                            preview_algorithm_version = Some(PREVIEW_ALGORITHM_VERSION.to_string());
                        }
                        Err(_) => kind = "image_error",
                    }
                } else {
                    kind = "image_error";
                }
                if preview_hash.is_some() {
                    let hasher = HasherConfig::new()
                        .hash_alg(HashAlg::Gradient)
                        .hash_size(8, 8)
                        .to_hasher();
                    perceptual = Some(hasher.hash_image(&image).to_base64());
                    perceptual_version = Some(PERCEPTUAL_ALGORITHM_VERSION.to_string());
                }
            } else {
                kind = "image_unsupported";
            }
        }
        if hash_file(&path).ok().map(|(hash, _)| hash) != Some(source_hash.clone()) {
            continue;
        }
        let exif_json = serde_json::to_string(&details).unwrap_or_else(|_| "{}".to_string());
        conn.execute(
            "INSERT INTO photo_media(uid,source_sha256,capture_date,capture_date_source,media_kind,exif_json,preview_sha256,preview_size,preview_rel_path,preview_algorithm_version,perceptual_hash,perceptual_hash_version,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(uid) DO UPDATE SET source_sha256=excluded.source_sha256,capture_date=excluded.capture_date,capture_date_source=excluded.capture_date_source,media_kind=excluded.media_kind,exif_json=excluded.exif_json,preview_sha256=excluded.preview_sha256,preview_size=excluded.preview_size,preview_rel_path=excluded.preview_rel_path,preview_algorithm_version=excluded.preview_algorithm_version,perceptual_hash=excluded.perceptual_hash,perceptual_hash_version=excluded.perceptual_hash_version,updated_at=excluded.updated_at",
            params![uid, source_hash, capture_date, date_source, kind, exif_json, preview_hash, preview_size, preview_relative, preview_algorithm_version, perceptual, perceptual_version, std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64],
        )?;
        processed += 1;
    }
    Ok(processed)
}

fn hash_bytes8(hash: &ImageHash<Box<[u8]>>) -> Option<[u8; 8]> {
    hash.as_bytes().try_into().ok()
}

fn find_root(parent: &mut [usize], mut item: usize) -> usize {
    while parent[item] != item {
        let next = parent[item];
        parent[item] = parent[next];
        item = parent[item];
    }
    item
}

pub fn perceptual_duplicates(
    conn: &Connection,
    threshold: u32,
) -> rusqlite::Result<PerceptualDuplicateReport> {
    let rows = {
        let mut statement = conn.prepare("SELECT p.uid,m.perceptual_hash FROM photos p JOIN photo_media m ON m.uid=p.uid AND m.source_sha256=p.sha256 WHERE p.status='active' AND m.perceptual_hash_version=?1 ORDER BY p.uid")?;
        let rows = statement
            .query_map([PERCEPTUAL_ALGORITHM_VERSION], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let decoded: Vec<(String, ImageHash<Box<[u8]>>)> = rows
        .into_iter()
        .filter_map(|(uid, hash)| {
            ImageHash::from_base64(&hash)
                .ok()
                .map(|decoded| (uid, decoded))
        })
        .collect();
    let mut buckets: Vec<std::collections::HashMap<u8, Vec<usize>>> =
        (0..8).map(|_| std::collections::HashMap::new()).collect();
    let bytes: Vec<[u8; 8]> = decoded
        .iter()
        .filter_map(|(_, hash)| hash_bytes8(hash))
        .collect();
    if bytes.len() != decoded.len() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    for (index, hash) in bytes.iter().enumerate() {
        for band in 0..8 {
            buckets[band].entry(hash[band]).or_default().push(index);
        }
    }
    let mut parent: Vec<usize> = (0..decoded.len()).collect();
    let mut min_distance = std::collections::HashMap::<(usize, usize), u32>::new();
    let mut comparisons = 0usize;
    const MAX_COMPARISONS: usize = 20_000_000;
    for i in 0..decoded.len() {
        let mut candidates = HashSet::new();
        for band in 0..8 {
            if let Some(indices) = buckets[band].get(&bytes[i][band]) {
                for &j in indices {
                    if j > i {
                        candidates.insert(j);
                    }
                }
            }
        }
        for j in candidates {
            comparisons += 1;
            if comparisons > MAX_COMPARISONS {
                return Err(rusqlite::Error::InvalidQuery);
            }
            let distance = decoded[i].1.dist(&decoded[j].1);
            if distance <= threshold {
                let left = find_root(&mut parent, i);
                let right = find_root(&mut parent, j);
                if left != right {
                    parent[right] = left;
                }
                min_distance
                    .entry((i, j))
                    .and_modify(|value| *value = (*value).min(distance))
                    .or_insert(distance);
            }
        }
    }
    let mut groups = std::collections::BTreeMap::<usize, Vec<String>>::new();
    let mut group_distances = std::collections::HashMap::<usize, u32>::new();
    for i in 0..decoded.len() {
        let root = find_root(&mut parent, i);
        groups.entry(root).or_default().push(decoded[i].0.clone());
    }
    for ((i, j), distance) in min_distance {
        let root = find_root(&mut parent, i);
        group_distances
            .entry(root)
            .and_modify(|value| *value = (*value).min(distance))
            .or_insert(distance);
        let _ = j;
    }
    let result = groups
        .into_iter()
        .filter_map(|(root, photo_uids)| {
            if photo_uids.len() < 2 {
                None
            } else {
                Some(PerceptualDuplicateGroup {
                    photo_uids,
                    distance: group_distances.get(&root).copied().unwrap_or(0),
                })
            }
        })
        .collect();
    Ok(PerceptualDuplicateReport {
        algorithm_version: PERCEPTUAL_ALGORITHM_VERSION.to_string(),
        threshold,
        groups: result,
    })
}

pub fn resolve_preview(preview_root: &Path, hash: &str) -> std::io::Result<PathBuf> {
    if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid preview hash",
        ));
    }
    let path = preview_root
        .join(PREVIEW_ALGORITHM_VERSION)
        .join(format!("{hash}.jpg"));
    let canonical_root = preview_root.canonicalize()?;
    let canonical_path = path.canonicalize()?;
    if !canonical_path.starts_with(&canonical_root) || !canonical_path.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "preview escaped derivative root",
        ));
    }
    Ok(canonical_path)
}

pub fn resolve_asset(root: &Path, rel: &str) -> std::io::Result<PathBuf> {
    let root_metadata = std::fs::symlink_metadata(root)?;
    if !root_metadata.is_dir() || is_reparse_point(&root_metadata) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "source root is a symlink/reparse point or not a directory",
        ));
    }
    let requested = Path::new(rel);
    if requested.is_absolute()
        || requested.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "invalid relative path",
        ));
    }
    let canonical_root = root.canonicalize()?;
    let unresolved = canonical_root.join(requested);
    let mut current = canonical_root.clone();
    for component in requested.components() {
        if let std::path::Component::Normal(part) = component {
            current.push(part);
            let metadata = std::fs::symlink_metadata(&current)?;
            if is_reparse_point(&metadata) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "source contains a symlink/reparse point",
                ));
            }
        }
    }
    let candidate = unresolved.canonicalize()?;
    if !candidate.starts_with(&canonical_root) || !candidate.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "outside source root",
        ));
    }
    Ok(candidate)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn incomplete_walk_with_symlink_preserves_previous_catalog() {
        use std::os::unix::fs::symlink;
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("keep.jpg"), b"synthetic").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let before = page(&conn, None, 10, None).unwrap();
        let outside = d.path().join("outside.jpg");
        std::fs::write(&outside, b"outside").unwrap();
        symlink(&outside, root.join("bad.jpg")).unwrap();
        assert!(scan(&mut conn, &root).is_err());
        let after = page(&conn, None, 10, None).unwrap();
        assert_eq!(after.revision, before.revision);
        assert_eq!(after.items[0].photo_uid, before.items[0].photo_uid);
        assert_eq!(after.items.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn asset_resolution_rejects_in_root_symlinks() {
        use std::os::unix::fs::symlink;
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("real.jpg"), b"synthetic").unwrap();
        symlink(root.join("real.jpg"), root.join("link.jpg")).unwrap();
        assert!(resolve_asset(&root, "link.jpg").is_err());
    }

    #[test]
    fn db_page_and_hash() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("а.jpg"), b"synthetic").unwrap();
        let mut c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        assert_eq!(scan(&mut c, &root).unwrap(), 1);
        let p = page(&c, None, 100, None).unwrap();
        assert!(p.complete);
        assert_ne!(p.items[0].sha256, "synthetic");
        assert!(resolve_asset(&root, "../outside").is_err());
    }
    #[test]
    fn bounded_pagination() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        assert!(page(&c, None, 501, None).is_err());
    }

    #[test]
    fn catalog_move_and_undo_preserve_selected_duplicate_uid_and_associations_after_reopen() {
        let temp_root = std::env::var_os("PFS_TEST_TEMP_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        std::fs::create_dir_all(&temp_root).unwrap();
        let d = tempfile::tempdir_in(temp_root).unwrap();
        let root = d.path().join("registered-test-source");
        // The source may be exFAT, but preview publication still requires hard
        // links. Keep application data on the separate system test volume.
        let data = tempfile::tempdir().unwrap();
        let previews = data.path().join("previews");
        let journal_dir = data.path().join("organization-journals");
        let database = data.path().join("test-catalog.sqlite3");
        std::fs::create_dir(&root).unwrap();
        image::RgbImage::from_pixel(12, 8, image::Rgb([31, 80, 144]))
            .save(root.join("first.png"))
            .unwrap();
        std::fs::copy(root.join("first.png"), root.join("second.png")).unwrap();

        let mut conn = Connection::open(&database).unwrap();
        init(&conn).unwrap();
        let (source_id, count) = scan_additional_source(&mut conn, &root).unwrap();
        assert_eq!(count, 2);
        generate_media_for_source(&conn, &source_id, &root, &previews).unwrap();
        let rows = {
            let mut statement = conn
                .prepare("SELECT uid,rel_path,sha256,size FROM photos WHERE source_id=?1 AND status='active' ORDER BY rel_path")
                .unwrap();
            statement
                .query_map([&source_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u64>(3)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].2, rows[1].2);
        assert_ne!(rows[0].0, rows[1].0);
        let selected_uid = rows[0].0.clone();
        let untouched_uid = rows[1].0.clone();
        let selected_hash = rows[0].2.clone();
        let selected_size = rows[0].3;
        let album_id = create_album(&conn, "Synthetic selection").unwrap();
        assert!(add_album_photo(&conn, &album_id, &selected_uid, 0).unwrap());
        conn.execute("UPDATE photos SET favorite=1 WHERE uid=?1", [&selected_uid])
            .unwrap();
        let preview_before: String = conn
            .query_row(
                "SELECT preview_sha256 FROM photo_media WHERE uid=?1 AND source_sha256=?2",
                params![selected_uid, selected_hash],
                |row| row.get(0),
            )
            .unwrap();
        let revision_before = revision(&conn).unwrap();

        let apply_id = organization::catalog_move(
            &mut conn,
            &root,
            &source_id,
            &selected_uid,
            "first.png",
            "organized/renamed.png",
            &journal_dir,
        )
        .unwrap();
        let moved: (String, String, u64, i64, String, String) = conn
            .query_row(
                "SELECT rel_path,sha256,size,favorite,name,source_id FROM photos WHERE uid=?1",
                [&selected_uid],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(moved.0, "organized/renamed.png");
        assert_eq!(moved.1, selected_hash);
        assert_eq!(moved.2, selected_size);
        assert_eq!(moved.3, 1);
        assert_eq!(moved.4, "renamed.png");
        assert_eq!(moved.5, source_id);
        assert_eq!(
            album_photo_ids(&conn, &album_id, 0, 10).unwrap(),
            vec![selected_uid.clone()]
        );
        assert_eq!(
            conn.query_row(
                "SELECT preview_sha256 FROM photo_media WHERE uid=?1",
                [&selected_uid],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            preview_before
        );
        assert_eq!(
            conn.query_row(
                "SELECT rel_path FROM photos WHERE uid=?1",
                [&untouched_uid],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "second.png"
        );
        assert!(revision(&conn).unwrap() > revision_before);

        organization::undo_catalog_move(&mut conn, &root, &journal_dir, &apply_id).unwrap();
        let undone_path: String = conn
            .query_row(
                "SELECT rel_path FROM photos WHERE uid=?1",
                [&selected_uid],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(undone_path, "first.png");
        assert!(root.join("first.png").is_file());
        assert!(!root.join("organized/renamed.png").exists());
        assert_eq!(
            album_photo_ids(&conn, &album_id, 0, 10).unwrap(),
            vec![selected_uid.clone()]
        );
        drop(conn);

        let mut reopened = Connection::open(&database).unwrap();
        init(&reopened).unwrap();
        assert_eq!(
            scan_registered_root(&mut reopened, &source_id, &root).unwrap(),
            2
        );
        generate_media_for_source(&reopened, &source_id, &root, &previews).unwrap();
        let final_rows: Vec<(String, String, String, i64)> = {
            let mut statement = reopened
                .prepare("SELECT uid,rel_path,sha256,favorite FROM photos WHERE source_id=?1 AND status='active' ORDER BY rel_path")
                .unwrap();
            statement
                .query_map([&source_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(final_rows.len(), 2);
        assert_eq!(final_rows[0].0, selected_uid);
        assert_eq!(final_rows[0].1, "first.png");
        assert_eq!(final_rows[0].2, selected_hash);
        assert_eq!(final_rows[0].3, 1);
        assert_eq!(final_rows[1].0, untouched_uid);
        assert_eq!(final_rows[1].1, "second.png");
        assert_eq!(final_rows[1].2, selected_hash);
        assert_eq!(
            album_photo_ids(&reopened, &album_id, 0, 10).unwrap(),
            vec![selected_uid]
        );
        let media_count: i64 = reopened
            .query_row(
                "SELECT count(*) FROM photo_media WHERE uid IN (?1,?2)",
                params![final_rows[0].0, final_rows[1].0],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(media_count, 2);
    }

    #[test]
    fn startup_recovery_reverts_a_move_committed_before_catalog_journal_completion() {
        let temp_root = std::env::var_os("PFS_TEST_TEMP_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let d = tempfile::tempdir_in(temp_root).unwrap();
        let root = d.path().join("registered-test-source");
        let journal_dir = d.path().join("organization-journals");
        let database = d.path().join("recovery-catalog.sqlite3");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("one.png"), b"recovery synthetic photo").unwrap();
        std::fs::create_dir_all(&journal_dir).unwrap();
        let mut conn = Connection::open(&database).unwrap();
        init(&conn).unwrap();
        let (source_id, _) = scan_additional_source(&mut conn, &root).unwrap();
        let (uid, sha256, size): (String, String, u64) = conn
            .query_row(
                "SELECT uid,sha256,size FROM photos WHERE source_id=?1 AND rel_path='one.png'",
                [&source_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        let id = Uuid::new_v4().to_string();
        let manifest = journal_dir.join(format!("{id}.catalog.jsonl"));
        let filesystem_journal = journal_dir.join(format!("{id}.fs.jsonl"));
        let header = serde_json::json!({
            "record": "Header",
            "value": {"header": {
                "id": id,
                "root": root.canonicalize().unwrap(),
                "source_id": source_id,
                "uid": uid,
                "from": "one.png",
                "to": "folder/renamed.png",
                "sha256": sha256,
                "size": size
            }}
        });
        let mut manifest_file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&manifest)
            .unwrap();
        std::io::Write::write_all(
            &mut manifest_file,
            format!("{}\n", serde_json::to_string(&header).unwrap()).as_bytes(),
        )
        .unwrap();
        manifest_file.sync_all().unwrap();
        organization::apply(
            &root,
            &organization::Plan {
                moves: vec![organization::Move {
                    from: "one.png".into(),
                    to: "folder/renamed.png".into(),
                }],
            },
            &organization::Options {
                allow_writes: true,
                journal: Some(filesystem_journal),
            },
        )
        .unwrap();
        conn.execute(
            "UPDATE photos SET rel_path='folder/renamed.png',name='renamed.png' WHERE uid=?1",
            [&uid],
        )
        .unwrap();
        conn.execute(
            "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'",
            [],
        )
        .unwrap();
        // Simulate a torn final JSON record, not merely a missing completion marker.
        std::io::Write::write_all(&mut manifest_file, b"{\"record\":\"CatalogApp").unwrap();
        manifest_file.sync_all().unwrap();
        drop(manifest_file);
        drop(conn); // Симуляция перезапуска между commit SQLite и завершением manifest.

        let mut reopened = Connection::open(&database).unwrap();
        init(&reopened).unwrap();
        assert_eq!(
            organization::recover_catalog_moves(&mut reopened, &journal_dir).unwrap(),
            1
        );
        assert_eq!(
            organization::recover_catalog_moves(&mut reopened, &journal_dir).unwrap(),
            0
        );
        assert!(root.join("one.png").is_file());
        assert!(!root.join("folder/renamed.png").exists());
        let restored: (String, String) = reopened
            .query_row(
                "SELECT rel_path,name FROM photos WHERE uid=?1",
                [&uid],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(restored, ("one.png".into(), "one.png".into()));
        assert_eq!(
            scan_registered_root(&mut reopened, &source_id, &root).unwrap(),
            1
        );
        assert_eq!(
            reopened
                .query_row(
                    "SELECT uid FROM photos WHERE rel_path='one.png' AND status='active'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            uid
        );
    }

    #[test]
    fn unique_rename_preserves_photo_uid() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        let original = root.join("before.jpg");
        std::fs::write(&original, b"synthetic photo").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let uid = page(&conn, None, 10, None).unwrap().items[0]
            .photo_uid
            .clone();
        std::fs::rename(original, root.join("after.jpg")).unwrap();
        scan(&mut conn, &root).unwrap();
        let snapshot = page(&conn, None, 10, None).unwrap();
        assert_eq!(snapshot.items.len(), 1);
        assert_eq!(snapshot.items[0].photo_uid, uid);
    }

    #[test]
    fn ambiguous_duplicate_is_not_merged_on_move() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("copy-a.jpg"), b"same bytes").unwrap();
        std::fs::write(root.join("copy-b.jpg"), b"same bytes").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let known: HashSet<String> = page(&conn, None, 10, None)
            .unwrap()
            .items
            .into_iter()
            .map(|photo| photo.photo_uid)
            .collect();
        std::fs::remove_file(root.join("copy-a.jpg")).unwrap();
        std::fs::write(root.join("copy-c.jpg"), b"same bytes").unwrap();
        scan(&mut conn, &root).unwrap();
        let snapshot = page(&conn, None, 10, None).unwrap();
        let new_uid = snapshot
            .items
            .iter()
            .find(|photo| photo.name == "copy-c.jpg")
            .unwrap()
            .photo_uid
            .clone();
        assert!(!known.contains(&new_uid));
        assert_eq!(
            snapshot.items.iter().filter(|photo| !photo.deleted).count(),
            2
        );
        assert_eq!(
            snapshot.items.iter().filter(|photo| photo.deleted).count(),
            1
        );
    }

    #[test]
    fn same_size_same_mtime_edit_is_detected_by_full_scan() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        let photo_path = root.join("same.jpg");
        std::fs::write(&photo_path, b"first bytes").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let before = page(&conn, None, 10, None).unwrap().items.remove(0);
        let old_modified = std::fs::metadata(&photo_path).unwrap().modified().unwrap();
        std::fs::write(&photo_path, b"other bytes").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&photo_path)
            .unwrap()
            .set_modified(old_modified)
            .unwrap();
        let after_mtime = std::fs::metadata(&photo_path).unwrap().modified().unwrap();
        assert_eq!(old_modified, after_mtime);
        scan(&mut conn, &root).unwrap();
        let after = page(&conn, None, 10, None).unwrap().items.remove(0);
        assert_eq!(before.photo_uid, after.photo_uid);
        assert_eq!(before.size, after.size);
        assert_ne!(before.sha256, after.sha256);
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM photo_versions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(versions, 2);
    }

    #[test]
    fn unavailable_source_does_not_reconcile_catalog() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("keep.jpg"), b"synthetic").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let before = page(&conn, None, 10, None).unwrap();
        let rev = before.revision;
        assert!(scan(&mut conn, &d.path().join("unavailable")).is_err());
        let after = page(&conn, None, 10, None).unwrap();
        assert_eq!(after.revision, rev);
        assert_eq!(after.items.len(), 1);
        assert_eq!(after.items[0].photo_uid, before.items[0].photo_uid);
    }

    #[test]
    fn schema_two_missing_rows_migrate_to_tombstone_evidence() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let generation = meta(&conn, "generation").unwrap();
        conn.execute_batch(
            "DROP TABLE tombstones; UPDATE meta SET value='2' WHERE key='schema_version';",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO photos(uid,sha256,size,mtime,name,rel_path,status,generation) VALUES('missing-uid','abc',3,0,'gone.jpg','gone.jpg','missing',?1)",
            [&generation],
        ).unwrap();
        init(&conn).unwrap();
        assert_eq!(meta(&conn, "schema_version").unwrap(), "6");
        let (uid, removed_revision): (String, i64) = conn
            .query_row("SELECT uid,removed_revision FROM tombstones", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(uid, "missing-uid");
        assert_eq!(removed_revision, 0);
    }

    #[test]
    fn schema_four_media_table_gains_preview_algorithm_version() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        conn.execute_batch(
            "DROP TABLE photo_media;
             CREATE TABLE photo_media(uid TEXT PRIMARY KEY REFERENCES photos(uid), source_sha256 TEXT NOT NULL, capture_date TEXT NOT NULL, capture_date_source TEXT NOT NULL, media_kind TEXT NOT NULL, exif_json TEXT, preview_sha256 TEXT, preview_size INTEGER, preview_rel_path TEXT, perceptual_hash TEXT, perceptual_hash_version TEXT, updated_at INTEGER NOT NULL);
             UPDATE meta SET value='4' WHERE key='schema_version';",
        )
        .unwrap();
        init(&conn).unwrap();
        let columns = {
            let mut statement = conn.prepare("PRAGMA table_info(photo_media)").unwrap();
            statement
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .collect::<Result<HashSet<_>, _>>()
                .unwrap()
        };
        assert!(columns.contains("preview_algorithm_version"));
        assert_eq!(meta(&conn, "schema_version").unwrap(), "6");
    }

    #[test]
    fn confirmed_missing_file_emits_persistent_tombstone_and_restore_clears_it() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        let path = root.join("photo.jpg");
        std::fs::write(&path, b"synthetic-photo").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let initial = page(&conn, None, 10, None).unwrap();
        let uid = initial.items[0].photo_uid.clone();

        std::fs::remove_file(&path).unwrap();
        scan(&mut conn, &root).unwrap();
        let removed = page(&conn, None, 10, None).unwrap();
        assert_eq!(removed.total, 1);
        assert_eq!(removed.items[0].photo_uid, uid);
        assert!(removed.items[0].deleted);
        let tombstone_revision: i64 = conn
            .query_row(
                "SELECT removed_revision FROM tombstones WHERE uid=?1",
                [&uid],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tombstone_revision as u64, removed.revision);

        scan(&mut conn, &root).unwrap();
        let repeated = page(&conn, None, 10, None).unwrap();
        assert_eq!(repeated.revision, removed.revision);
        assert!(repeated.items[0].deleted);

        std::fs::write(&path, b"synthetic-photo").unwrap();
        scan(&mut conn, &root).unwrap();
        let restored = page(&conn, None, 10, None).unwrap();
        assert_eq!(restored.items[0].photo_uid, uid);
        assert!(!restored.items[0].deleted);
        let count: i64 = conn
            .query_row("SELECT count(*) FROM tombstones", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn twenty_thousand_record_snapshot_is_paged_boundedly() {
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let tx = conn.transaction().unwrap();
        for i in 0..20_000_u64 {
            tx.execute(
                "INSERT INTO photos(uid,sha256,size,mtime,name,rel_path,status,generation) VALUES(?1,?2,1,0,?1,?1,'active',?3)",
                params![format!("photo-{i:05}"), format!("{:064x}", i), meta(&tx, "generation").unwrap()],
            ).unwrap();
        }
        tx.commit().unwrap();
        let mut cursor = None;
        let mut identity = None;
        let mut count = 0;
        let mut pages = 0;
        loop {
            let snapshot = page(&conn, cursor.as_deref(), 100, identity.clone()).unwrap();
            if identity.is_none() {
                identity = Some((
                    snapshot.library_id.clone(),
                    snapshot.generation.clone(),
                    snapshot.revision,
                ));
            }
            assert!(snapshot.items.len() <= 100);
            count += snapshot.items.len();
            pages += 1;
            if snapshot.complete {
                assert_eq!(snapshot.total, 20_000);
                break;
            }
            cursor = snapshot.next_cursor;
            assert!(cursor.is_some());
        }
        assert_eq!(count, 20_000);
        assert_eq!(pages, 200);
    }

    #[test]
    fn stale_snapshot_identity_is_rejected() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let first = page(&conn, None, 10, None).unwrap();
        conn.execute("UPDATE meta SET value='1' WHERE key='revision'", [])
            .unwrap();
        assert!(page(
            &conn,
            None,
            10,
            Some((first.library_id, first.generation, first.revision))
        )
        .is_err());
    }

    #[test]
    fn scan_progress_reports_hashed_files_and_bytes_without_guessing_total() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("one.jpg"), b"synthetic-one").unwrap();
        std::fs::write(root.join("two.png"), b"synthetic-two").unwrap();
        std::fs::write(root.join("ignored.txt"), b"not media").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let mut reports = Vec::new();
        let count = scan_with_progress(&mut conn, &root, &mut |files, bytes| {
            reports.push((files, bytes))
        })
        .unwrap();
        assert_eq!(count, 2);
        assert_eq!(reports.last().copied(), Some((2, 26)));
        assert!(reports
            .windows(2)
            .all(|pair| pair[0].0 < pair[1].0 && pair[0].1 < pair[1].1));
    }

    #[test]
    fn unchanged_scan_keeps_revision_stable() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("only.jpg"), b"synthetic bytes").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let rev = revision(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        assert_eq!(revision(&conn).unwrap(), rev);
    }

    #[test]
    fn exact_duplicate_groups_are_reported_without_merging_ids() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("a.jpg"), b"same synthetic content").unwrap();
        std::fs::write(root.join("b.jpg"), b"same synthetic content").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        let groups = exact_duplicates(&conn).unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].photo_uids.len(), 2);
        assert_ne!(groups[0].photo_uids[0], groups[0].photo_uids[1]);
        let days = timeline(&conn).unwrap();
        assert_eq!(days.iter().map(|day| day.photo_count).sum::<u64>(), 2);
    }

    #[test]
    fn catalog_file_lock_prevents_second_writer() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("catalog.lock");
        let first = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(&path)
            .unwrap();
        first.try_lock().unwrap();
        let second = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(&path)
            .unwrap();
        assert!(second.try_lock().is_err());
        drop(first);
        second.try_lock().unwrap();
    }

    #[test]
    fn catalog_library_and_generation_survive_reopen() {
        let d = tempfile::tempdir().unwrap();
        let db_path = d.path().join("catalog.sqlite3");
        let first_identity;
        {
            let conn = Connection::open(&db_path).unwrap();
            init(&conn).unwrap();
            first_identity = (
                meta(&conn, "library_id").unwrap(),
                meta(&conn, "generation").unwrap(),
            );
        }
        {
            let conn = Connection::open(&db_path).unwrap();
            init(&conn).unwrap();
            assert_eq!(meta(&conn, "library_id").unwrap(), first_identity.0);
            assert_eq!(meta(&conn, "generation").unwrap(), first_identity.1);
            assert_eq!(meta(&conn, "schema_version").unwrap(), "6");
        }
    }

    #[test]
    fn utc_date_handles_epoch_and_pre_epoch() {
        assert_eq!(utc_date(0), "1970-01-01");
        assert_eq!(utc_date(-1), "1969-12-31");
    }

    #[test]
    fn catalog_rejects_silent_source_root_switch() {
        let d = tempfile::tempdir().unwrap();
        let one = d.path().join("one");
        let two = d.path().join("two");
        std::fs::create_dir(&one).unwrap();
        std::fs::create_dir(&two).unwrap();
        std::fs::write(one.join("keep.jpg"), b"source one").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &one).unwrap();
        let before = page(&conn, None, 10, None).unwrap();
        assert!(ensure_source_root(&conn, &two).is_err());
        let after = page(&conn, None, 10, None).unwrap();
        assert_eq!(before.library_id, after.library_id);
        assert_eq!(before.generation, after.generation);
        assert_eq!(before.revision, after.revision);
        assert_eq!(before.items[0].photo_uid, after.items[0].photo_uid);
    }

    #[test]
    fn manual_albums_are_validated_revisioned_and_stable() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("one.jpg"), b"album photo").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        assert!(create_album(&conn, "   ").is_err());
        let before = revision(&conn).unwrap();
        let album = create_album(&conn, " Weekend ").unwrap();
        assert_eq!(revision(&conn).unwrap(), before);
        let uid = page(&conn, None, 10, None).unwrap().items[0]
            .photo_uid
            .clone();
        assert!(add_album_photo(&conn, &album, &uid, 0).unwrap());
        assert!(!add_album_photo(&conn, &album, &uid, 0).unwrap());
        assert_eq!(
            album_photo_ids(&conn, &album, 0, 10).unwrap(),
            vec![uid.clone()]
        );
        assert_eq!(list_albums(&conn).unwrap()[0].photo_count, 1);
        assert!(remove_album_photo(&conn, &album, &uid).unwrap());
        assert!(album_photo_ids(&conn, &album, 0, 10).unwrap().is_empty());
        assert!(delete_album(&conn, &album).unwrap());
        assert!(list_albums(&conn).unwrap().is_empty());
    }

    #[test]
    fn memories_and_virtual_albums_use_verified_current_metadata() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        let previews = d.path().join("previews");
        std::fs::create_dir(&root).unwrap();
        for (name, color) in [
            ("one.png", [90, 20, 30]),
            ("two.png", [20, 90, 30]),
            ("three.png", [20, 30, 90]),
        ] {
            image::RgbImage::from_pixel(8, 8, image::Rgb(color))
                .save(root.join(name))
                .unwrap();
        }
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        generate_media(&conn, &root, &previews).unwrap();
        conn.execute("UPDATE photo_media SET capture_date='2023-05-12',capture_date_source='exif' WHERE uid=(SELECT uid FROM photos WHERE name='one.png')", []).unwrap();
        conn.execute("UPDATE photo_media SET capture_date='2024-05-12',capture_date_source='exif' WHERE uid=(SELECT uid FROM photos WHERE name='two.png')", []).unwrap();
        conn.execute("UPDATE photo_media SET capture_date='2024-05-13',capture_date_source='exif' WHERE uid=(SELECT uid FROM photos WHERE name='three.png')", []).unwrap();
        conn.execute("UPDATE photos SET favorite=1 WHERE name='one.png'", [])
            .unwrap();

        let memories = date_memories(&conn, "05-12", 2025).unwrap();
        assert_eq!(
            memories
                .iter()
                .map(|m| (m.capture_year, m.photo_count))
                .collect::<Vec<_>>(),
            vec![(2024, 1), (2023, 1)]
        );
        assert!(date_memories(&conn, "02-30", 2025).is_err());
        assert!(date_memories(&conn, "05-12", 1899).is_err());

        let id = create_virtual_album(
            &conn,
            "Избранное за 2023",
            &VirtualAlbumRule {
                capture_year: Some(2023),
                favorite: Some(true),
                media_kind: Some("image".into()),
                date_from: None,
                date_to: None,
            },
        )
        .unwrap();
        let members = virtual_album_photo_ids(&conn, &id, 0, 10).unwrap();
        assert_eq!(members.len(), 1);
        assert_eq!(virtual_album_photo_ids(&conn, &id, 1, 10).unwrap().len(), 0);
        assert!(!add_album_photo(&conn, &id, &members[0], 0).unwrap());
        assert!(!remove_album_photo(&conn, &id, &members[0]).unwrap());
        assert_eq!(list_albums(&conn).unwrap()[0].photo_count, 1);
        assert!(create_virtual_album(
            &conn,
            "Пустое правило",
            &VirtualAlbumRule {
                capture_year: None,
                favorite: None,
                media_kind: None,
                date_from: None,
                date_to: None,
            }
        )
        .is_err());
    }

    #[test]
    fn corrupted_still_is_classified_without_blocking_other_items() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        let previews = d.path().join("previews");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("broken.jpg"), b"not a jpeg image").unwrap();
        let valid = image::RgbImage::from_fn(8, 8, |x, y| {
            image::Rgb([(x * 10) as u8, (y * 10) as u8, 40])
        });
        valid.save(root.join("valid.png")).unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        assert_eq!(generate_media(&conn, &root, &previews).unwrap(), 2);
        let items = page(&conn, None, 10, None).unwrap().items;
        let broken = items.iter().find(|item| item.name == "broken.jpg").unwrap();
        assert_eq!(broken.media_kind, "image_unsupported");
        assert!(broken.preview_sha256.is_none());
        assert!(items
            .iter()
            .any(|item| item.name == "valid.png" && item.preview_sha256.is_some()));
    }

    #[test]
    fn multiple_roots_are_scoped_and_keep_stable_ids() {
        let d = tempfile::tempdir().unwrap();
        let one = d.path().join("one");
        let two = d.path().join("two");
        std::fs::create_dir(&one).unwrap();
        std::fs::create_dir(&two).unwrap();
        std::fs::write(one.join("shared.jpg"), b"same synthetic bytes").unwrap();
        std::fs::write(two.join("shared.jpg"), b"same synthetic bytes").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &one).unwrap();
        let first_uid = page(&conn, None, 10, None).unwrap().items[0]
            .photo_uid
            .clone();
        let (second_source, _) = scan_additional_source(&mut conn, &two).unwrap();
        let roots = registered_source_roots(&conn).unwrap();
        assert!(roots.iter().any(|root| root.label == "one"));
        assert!(roots.iter().any(|root| root.label == "two"));
        let snapshot = page(&conn, None, 10, None).unwrap();
        assert_eq!(snapshot.items.len(), 2);
        let second_uid = snapshot
            .items
            .iter()
            .find(|item| item.photo_uid != first_uid)
            .unwrap()
            .photo_uid
            .clone();
        assert_ne!(first_uid, second_uid);
        std::fs::remove_file(one.join("shared.jpg")).unwrap();
        scan(&mut conn, &one).unwrap();
        let after = page(&conn, None, 10, None).unwrap();
        assert!(after
            .items
            .iter()
            .any(|item| item.photo_uid == first_uid && item.deleted));
        assert!(after
            .items
            .iter()
            .any(|item| item.photo_uid == second_uid && !item.deleted));
        assert_eq!(
            registered_source_roots(&conn)
                .unwrap()
                .iter()
                .filter(|r| r.status == "active")
                .count(),
            2
        );
        assert!(!second_source.is_empty());
        assert_eq!(deactivate_source(&mut conn, &second_source).unwrap(), 1);
        let after_deactivate = page(&conn, None, 10, None).unwrap();
        assert!(after_deactivate
            .items
            .iter()
            .any(|item| item.photo_uid == second_uid && item.deleted));
        assert_eq!(
            registered_source_roots(&conn)
                .unwrap()
                .iter()
                .filter(|root| root.status == "active")
                .count(),
            1
        );
        std::fs::remove_dir_all(&two).unwrap();
        assert!(scan_additional_source(&mut conn, &two).is_err());
        assert_eq!(
            registered_source_roots(&conn)
                .unwrap()
                .iter()
                .find(|root| root.root_id == second_source)
                .unwrap()
                .status,
            "removed"
        );
        assert!(page(&conn, None, 10, None)
            .unwrap()
            .items
            .iter()
            .any(|item| item.photo_uid == second_uid && item.deleted));
        std::fs::create_dir(&two).unwrap();
        std::fs::write(two.join("shared.jpg"), b"same synthetic bytes").unwrap();
        let (reactivated, _) = scan_additional_source(&mut conn, &two).unwrap();
        assert_eq!(reactivated, second_source);
        let after_restore = page(&conn, None, 10, None).unwrap();
        assert!(after_restore
            .items
            .iter()
            .any(|item| item.photo_uid == second_uid && !item.deleted));
    }

    #[test]
    fn snapshot_folder_is_opt_in_and_source_relative() {
        let d = tempfile::tempdir().unwrap();
        let nested = d.path().join("album").join("summer");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("nested.jpg"), b"nested").unwrap();
        std::fs::write(d.path().join("root.jpg"), b"root").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, d.path()).unwrap();

        let ordinary = serde_json::to_value(page(&conn, None, 10, None).unwrap()).unwrap();
        for item in ordinary["items"].as_array().unwrap() {
            assert!(item.get("folder").is_none());
            assert!(item.get("source_id").is_none());
            assert!(item.get("rel_path").is_none());
        }
        let enriched =
            serde_json::to_value(page_with_folders(&conn, None, 10, None, true).unwrap()).unwrap();
        let items = enriched["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        for item in items {
            let folder = if item["name"] == "nested.jpg" {
                "album/summer"
            } else {
                ""
            };
            assert_eq!(item["folder"], folder);
            assert_eq!(item["source_id"], "default");
            assert!(item.get("rel_path").is_none());
        }
        assert!(relative_folder("../outside.jpg").is_none());
    }

    #[test]
    fn preview_pipeline_records_separate_digest_and_safe_jpeg() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        let previews = d.path().join("previews");
        std::fs::create_dir(&root).unwrap();
        let source = root.join("synthetic.png");
        let image = image::RgbImage::from_fn(80, 40, |x, y| {
            image::Rgb([(x * 3) as u8, (y * 5) as u8, ((x + y) * 2) as u8])
        });
        image.save(&source).unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        assert_eq!(generate_media(&conn, &root, &previews).unwrap(), 1);
        assert_eq!(generate_media(&conn, &root, &previews).unwrap(), 0);
        let photo = &page(&conn, None, 10, None).unwrap().items[0];
        assert_eq!(photo.media_kind, "image");
        assert_eq!(photo.capture_date_source, "file_mtime");
        assert_eq!(
            photo.preview_algorithm_version.as_deref(),
            Some(PREVIEW_ALGORITHM_VERSION)
        );
        assert!(photo
            .preview_url
            .as_deref()
            .unwrap()
            .starts_with("/api/v1/previews/"));
        let preview_hash = photo.preview_sha256.as_deref().unwrap();
        assert_ne!(preview_hash, photo.sha256);
        let preview_path = resolve_preview(&previews, preview_hash).unwrap();
        let preview_bytes = std::fs::read(preview_path).unwrap();
        assert_eq!(preview_bytes.len() as u64, photo.preview_size.unwrap());
        assert!(validate_preview_jpeg(
            &preview_bytes,
            photo.preview_size.unwrap(),
            preview_hash,
        ));
        assert!(!validate_preview_jpeg(
            &preview_bytes,
            photo.preview_size.unwrap() + 1,
            preview_hash,
        ));
        let malformed = [0xff, 0xd8, 0xff, 0xd9];
        let malformed_hash = format!("{:x}", Sha256::digest(malformed));
        assert!(!validate_preview_jpeg(&malformed, 4, &malformed_hash));
        assert_eq!(
            format!("{:x}", Sha256::digest(&preview_bytes)),
            preview_hash
        );
        let decoded_preview = image::ImageReader::open(
            previews
                .join(PREVIEW_ALGORITHM_VERSION)
                .join(format!("{preview_hash}.jpg")),
        )
        .unwrap()
        .decode()
        .unwrap();
        assert_eq!(
            (decoded_preview.width(), decoded_preview.height()),
            (80, 40)
        );
        assert_eq!(
            photo.perceptual_hash_version.as_deref(),
            Some(PERCEPTUAL_ALGORITHM_VERSION)
        );
    }

    #[test]
    fn perceptual_algorithm_is_versioned_and_never_merges_uids() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        let previews = d.path().join("previews");
        std::fs::create_dir(&root).unwrap();
        let source = root.join("first.png");
        let image = image::RgbImage::from_fn(64, 64, |x, y| {
            image::Rgb([
                ((x * 3 + y * 5) % 180) as u8,
                ((x * 7 + y * 11) % 180) as u8,
                ((x * 13 + y * 3) % 180) as u8,
            ])
        });
        image.save(&source).unwrap();
        let shifted = image::RgbImage::from_fn(64, 64, |x, y| {
            let base = image::Rgb([
                ((x * 3 + y * 5) % 180) as u8,
                ((x * 7 + y * 11) % 180) as u8,
                ((x * 13 + y * 3) % 180) as u8,
            ]);
            image::Rgb([base[0] + 20, base[1] + 20, base[2] + 20])
        });
        shifted.save(root.join("second.png")).unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        generate_media(&conn, &root, &previews).unwrap();
        let report = perceptual_duplicates(&conn, 6).unwrap();
        assert_eq!(report.algorithm_version, PERCEPTUAL_ALGORITHM_VERSION);
        assert_eq!(report.groups.len(), 1);
        assert_eq!(report.groups[0].photo_uids.len(), 2);
        let all = page(&conn, None, 10, None).unwrap();
        assert_ne!(all.items[0].photo_uid, all.items[1].photo_uid);
        assert_ne!(all.items[0].sha256, all.items[1].sha256);
    }

    #[test]
    fn user_metadata_overrides_dates_without_touching_originals() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("photos");
        let previews = d.path().join("previews");
        std::fs::create_dir(&root).unwrap();
        let path = root.join("test.png");
        image::RgbImage::from_pixel(8, 8, image::Rgb([12,34,56])).save(&path).unwrap();
        let original = std::fs::read(&path).unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        scan(&mut conn, &root).unwrap();
        generate_media(&conn, &root, &previews).unwrap();
        let photo = page(&conn, None, 10, None).unwrap().items.remove(0);
        let mut metadata = UserMetadata {
            capture_date: Some("2020-05-12".into()), rating: 4,
            tags: vec!["Семья".into()], ..Default::default()
        };
        let rev = revision(&conn).unwrap();
        save_user_metadata_batch(&mut conn, rev, &[UserMetadataEdit {
            uid: photo.photo_uid.clone(), sha256: photo.sha256.clone(), metadata: metadata.clone(),
        }]).unwrap();
        assert!(save_user_metadata_batch(&mut conn, rev, &[UserMetadataEdit {
            uid: photo.photo_uid.clone(), sha256: photo.sha256.clone(), metadata: UserMetadata::default(),
        }]).is_err());
        scan(&mut conn, &root).unwrap();
        generate_media(&conn, &root, &previews).unwrap();
        let local = page_with_folders(&conn, None, 10, None, true).unwrap().items.remove(0);
        assert_eq!(local.capture_date, "2020-05-12");
        assert_eq!(local.capture_date_source, "manual");
        assert_eq!(local.user_metadata, Some(metadata.clone()));
        assert!(page(&conn, None, 10, None).unwrap().items[0].user_metadata.is_none());
        assert_eq!(date_memories(&conn, "05-12", 2025).unwrap()[0].capture_year, 2020);
        assert_eq!(timeline(&conn).unwrap()[0].capture_date, "2020-05-12");
        let album = create_virtual_album(&conn, "2020", &VirtualAlbumRule {
            capture_year: Some(2020), favorite: None, media_kind: None, date_from: None, date_to: None,
        }).unwrap();
        assert_eq!(virtual_album_photo_ids(&conn, &album, 0, 10).unwrap(), vec![photo.photo_uid.clone()]);
        assert_eq!(read_user_metadata(&conn, &photo.photo_uid).unwrap().original_date_source.as_deref(), Some("file_mtime"));
        assert_eq!(std::fs::read(&path).unwrap(), original);
        metadata.capture_date = None;
        let rev = revision(&conn).unwrap();
        save_user_metadata_batch(&mut conn, rev, &[UserMetadataEdit {
            uid: photo.photo_uid.clone(), sha256: photo.sha256.clone(), metadata,
        }]).unwrap();
        assert_eq!(page(&conn, None, 10, None).unwrap().items[0].capture_date_source, "file_mtime");
        assert!(date_memories(&conn, "05-12", 2025).unwrap().is_empty());
        assert!(timeline(&conn).unwrap()[0].capture_date.is_empty());
        assert!(virtual_album_photo_ids(&conn, &album, 0, 10).unwrap().is_empty());
    }

    #[test]
    fn exif_date_conversion_uses_calendar_only_and_rejects_bad_input() {
        assert_eq!(
            exif_date_to_iso("2024:02:03 04:05:06"),
            Some("2024-02-03".into())
        );
        assert_eq!(exif_date_to_iso("not-a-date"), None);
    }
}
