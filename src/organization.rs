//! Safe, preview-first batch file organization. Plans contain root-relative file moves.
//! `preview` is read-only; writes require explicit opt-in in `Options`. Each move intent
//! is synchronously appended before rename and completion after it, allowing recovery
//! from interruption. Journals are create-new append-only files (never replaced).
//! Existing files are never overwritten; cross-process per-root locks, atomic no-replace
//! hard links, and content/object fingerprints protect apply and rollback races.

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Move {
    pub from: PathBuf,
    pub to: PathBuf,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    pub moves: Vec<Move>,
}
#[derive(Clone, Debug, Default)]
pub struct Options {
    /// Must be true to permit filesystem changes.
    pub allow_writes: bool,
    /// New append-only journal path; must not already exist.
    pub journal: Option<PathBuf>,
}
#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Unsafe(String),
    Conflict(String),
    WritesDisabled,
    InvalidJournal(String),
    Database(rusqlite::Error),
}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Database(e)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(e) => write!(f, "I/O error: {e}"),
            Self::Unsafe(s) => write!(f, "unsafe path: {s}"),
            Self::Conflict(s) => write!(f, "target conflict: {s}"),
            Self::WritesDisabled => write!(
                f,
                "writes disabled; enable Options::allow_writes explicitly"
            ),
            Self::InvalidJournal(s) => write!(f, "invalid journal: {s}"),
            Self::Database(e) => write!(f, "catalog database error: {e}"),
        }
    }
}
impl std::error::Error for Error {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Fingerprint {
    size: u64,
    sha256: String,
    object_id: String,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "record", content = "value")]
enum Record {
    Header {
        root: PathBuf,
    },
    Intent {
        movement: Move,
        fingerprint: Fingerprint,
    },
    Done,
}

/// Validate the proposed plan without modifying the filesystem.
pub fn preview(root: impl AsRef<Path>, plan: &Plan) -> Result<(), Error> {
    let root = canonical_root(root.as_ref())?;
    let mut targets = HashSet::new();
    for m in &plan.moves {
        let src = checked_path(&root, &m.from, false)?;
        let dst = checked_path(&root, &m.to, true)?;
        let meta = fs::symlink_metadata(&src)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(Error::Unsafe(format!(
                "source is not a regular file: {}",
                m.from.display()
            )));
        }
        if src == dst {
            return Err(Error::Conflict(format!(
                "source equals target: {}",
                src.display()
            )));
        }
        if !targets.insert(key(&dst)) {
            return Err(Error::Conflict(format!(
                "duplicate target: {}",
                dst.display()
            )));
        }
        if exists_no_follow(&dst)? {
            return Err(Error::Conflict(format!("target exists: {}", dst.display())));
        }
    }
    Ok(())
}
/// Apply a validated plan. Validation is repeated just before each move.
pub fn apply(root: impl AsRef<Path>, plan: &Plan, options: &Options) -> Result<(), Error> {
    if !options.allow_writes {
        return Err(Error::WritesDisabled);
    }
    let root = canonical_root(root.as_ref())?;
    let _root_lock = acquire_root_lock(&root)?;
    apply_under_lock(root, plan, options, None)
}

/// Caller holds the root lock for the entire operation.
fn apply_under_lock(
    root: PathBuf,
    plan: &Plan,
    options: &Options,
    expected_source: Option<&Fingerprint>,
) -> Result<(), Error> {
    if !options.allow_writes {
        return Err(Error::WritesDisabled);
    }
    preview(&root, plan)?;
    let jp = options
        .journal
        .as_ref()
        .ok_or_else(|| Error::InvalidJournal("journal path is required".into()))?;
    let mut journal = OpenOptions::new()
        .write(true)
        .append(true)
        .create_new(true)
        .open(jp)?;
    append(&mut journal, &Record::Header { root: root.clone() })?;
    for m in &plan.moves {
        let src = checked_path(&root, &m.from, false)?;
        let fingerprint = file_fingerprint(&src)?;
        if expected_source.is_some_and(|expected| expected != &fingerprint) {
            return Err(Error::Conflict("source identity changed after catalog validation".into()));
        }
        append(
            &mut journal,
            &Record::Intent {
                movement: m.clone(),
                fingerprint: fingerprint.clone(),
            },
        )?;
        let dst = checked_path(&root, &m.to, true)?;
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        checked_path(&root, &m.to, true)?;
        if file_fingerprint(&src)? != fingerprint {
            return Err(Error::Conflict(format!(
                "source changed after preview: {}",
                src.display()
            )));
        }
        // hard_link creates the destination atomically and fails if another actor won the race;
        // the source is removed only after both names are verified as the same file and content.
        hard_link_no_replace(&src, &dst)?;
        let linked = file_fingerprint(&dst)?;
        if linked != fingerprint || !same_file_object(&src, &dst)? {
            if same_file_object(&src, &dst).unwrap_or(false) {
                fs::remove_file(&dst)?;
            }
            return Err(Error::Conflict(format!(
                "source identity changed while moving: {}",
                src.display()
            )));
        }
        if file_fingerprint(&src)? != fingerprint || !same_file_object(&src, &dst)? {
            return Err(Error::Conflict(format!(
                "source identity changed before unlink: {}",
                src.display()
            )));
        }
        fs::remove_file(&src)?;
        append(&mut journal, &Record::Done)?;
    }
    Ok(())
}
/// Recover/undo journaled moves. `expected_root` is canonicalized and must match the
/// journal header; the journal never chooses which tree recovery is allowed to touch.
pub fn rollback(
    expected_root: impl AsRef<Path>,
    journal_path: impl AsRef<Path>,
) -> Result<(), Error> {
    let root = canonical_root(expected_root.as_ref())?;
    let _root_lock = acquire_root_lock(&root)?;
    rollback_under_lock(root, journal_path.as_ref())
}

/// Caller holds the root lock, including subsequent catalog reconciliation.
fn rollback_under_lock(root: PathBuf, journal_path: &Path) -> Result<(), Error> {
    let mut data = Vec::new();
    File::open(journal_path)?.read_to_end(&mut data)?;
    let complete = data.ends_with(b"\n");
    let mut records = Vec::new();
    let mut lines = data.split(|b| *b == b'\n').collect::<Vec<_>>();
    if !complete {
        lines.pop();
    }
    for line in lines {
        if line.is_empty() {
            continue;
        }
        records.push(
            serde_json::from_slice::<Record>(line)
                .map_err(|e| Error::InvalidJournal(e.to_string()))?,
        );
    }
    let mut header = None;
    let mut intents = Vec::<(Move, Fingerprint)>::new();
    let mut pending = None;
    for rec in records {
        match rec {
            Record::Header { root: r } => {
                if header.is_some() {
                    return Err(Error::InvalidJournal("duplicate header".into()));
                }
                header = Some(r)
            }
            Record::Intent {
                movement,
                fingerprint,
            } => {
                if pending.is_some() {
                    return Err(Error::InvalidJournal(
                        "intent before prior completion".into(),
                    ));
                }
                pending = Some((movement, fingerprint))
            }
            Record::Done => {
                let entry = pending
                    .take()
                    .ok_or_else(|| Error::InvalidJournal("completion without intent".into()))?;
                intents.push(entry);
            }
        }
    }
    if header.as_deref() != Some(root.as_path()) {
        return Err(Error::Unsafe(
            "journal root does not match expected root".into(),
        ));
    }
    // An incomplete intent is ambiguous but recoverable by inspecting both paths.
    if let Some(entry) = pending {
        intents.push(entry);
    }
    for (m, expected) in intents.iter().rev() {
        let src = checked_path(&root, &m.from, true)?;
        let dst = checked_path(&root, &m.to, true)?;
        let source_exists = exists_no_follow(&src)?;
        let dest_exists = exists_no_follow(&dst)?;
        let source_identity = if source_exists {
            Some(file_fingerprint(&src)?)
        } else {
            None
        };
        let destination_identity = if dest_exists {
            Some(file_fingerprint(&dst)?)
        } else {
            None
        };
        match (source_identity, destination_identity) {
            (Some(source), None) if &source == expected => continue,
            (Some(source), Some(destination))
                if &source == expected
                    && &destination == expected
                    && same_file_object(&src, &dst)? =>
            {
                // Incomplete hard-link intent: both names still reference the original file.
                fs::remove_file(&dst)?;
            }
            (None, Some(destination)) if &destination == expected => {
                if let Some(parent) = src.parent() {
                    fs::create_dir_all(parent)?;
                }
                checked_path(&root, &m.from, true)?;
                hard_link_no_replace(&dst, &src).map_err(|error| match error {
                    Error::Conflict(_) => {
                        Error::Conflict(format!("rollback source appeared: {}", src.display()))
                    }
                    other => other,
                })?;
                if file_fingerprint(&src)? != *expected || !same_file_object(&src, &dst)? {
                    return Err(Error::Conflict(format!(
                        "restored file identity mismatch: {}",
                        src.display()
                    )));
                }
                fs::remove_file(&dst)?;
            }
            (Some(_), Some(_)) => {
                return Err(Error::Conflict(format!(
                    "rollback content/object identity mismatch: {}",
                    dst.display()
                )));
            }
            (Some(_), None) | (None, Some(_)) => {
                return Err(Error::Conflict(format!(
                    "rollback content identity differs from journal: {}",
                    if source_exists {
                        src.display()
                    } else {
                        dst.display()
                    }
                )));
            }
            (None, None) => {
                return Err(Error::InvalidJournal(format!(
                    "neither move path exists: {}",
                    m.to.display()
                )));
            }
        }
    }
    Ok(())
}
fn append(f: &mut File, r: &Record) -> Result<(), Error> {
    serde_json::to_writer(&mut *f, r).map_err(|e| Error::InvalidJournal(e.to_string()))?;
    f.write_all(b"\n")?;
    f.sync_all()?;
    Ok(())
}
fn acquire_root_lock(root: &Path) -> Result<File, Error> {
    let mut root_key = root.to_string_lossy().into_owned();
    if cfg!(windows) {
        root_key = root_key.to_lowercase();
    }
    let digest = Sha256::digest(root_key.as_bytes());
    let lock_path = std::env::temp_dir().join(format!("photoframe-org-{digest:x}.lock"));
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(lock_path)?;
    lock.try_lock()
        .map_err(|error| Error::Conflict(format!("source root is busy: {error}")))?;
    Ok(lock)
}
fn file_fingerprint(path: &Path) -> Result<Fingerprint, Error> {
    let path_before = fs::symlink_metadata(path)?;
    if is_reparse(&path_before) || !path_before.is_file() {
        return Err(Error::Unsafe(format!(
            "not a regular file: {}",
            path.display()
        )));
    }
    let mut file = File::open(path)?;
    let before = file.metadata()?;
    let object_id = file_object_id_from_handle(&file, &before)?;
    if file_object_id(path)? != object_id {
        return Err(Error::Conflict(format!(
            "file changed while opening: {}",
            path.display()
        )));
    }
    let mut hasher = Sha256::new();
    let mut size = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        size += read as u64;
    }
    let after = file.metadata()?;
    let path_after = fs::symlink_metadata(path)?;
    if before.len() != after.len()
        || size != after.len()
        || before.modified().ok() != after.modified().ok()
        || file_object_id_from_handle(&file, &after)? != object_id
        || file_object_id(path)? != object_id
        || is_reparse(&path_after)
    {
        return Err(Error::Conflict(format!(
            "file changed while hashing: {}",
            path.display()
        )));
    }
    Ok(Fingerprint {
        size,
        sha256: format!("{:x}", hasher.finalize()),
        object_id,
    })
}
fn file_object_id(path: &Path) -> Result<String, Error> {
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    file_object_id_from_handle(&file, &metadata)
}
fn file_object_id_from_handle(file: &File, metadata: &fs::Metadata) -> Result<String, Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = file;
        return Ok(format!("unix:{}:{}", metadata.dev(), metadata.ino()));
    }
    #[cfg(windows)]
    {
        use std::{ffi::c_void, os::windows::io::AsRawHandle};
        #[allow(dead_code)]
        #[repr(C)]
        struct FileTime {
            low: u32,
            high: u32,
        }
        #[allow(dead_code)]
        #[repr(C)]
        struct ByHandleFileInformation {
            attributes: u32,
            creation_time: FileTime,
            last_access_time: FileTime,
            last_write_time: FileTime,
            volume_serial_number: u32,
            file_size_high: u32,
            file_size_low: u32,
            number_of_links: u32,
            file_index_high: u32,
            file_index_low: u32,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetFileInformationByHandle(
                handle: *mut c_void,
                info: *mut ByHandleFileInformation,
            ) -> i32;
        }
        let _ = metadata;
        let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::uninit();
        let succeeded =
            unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
        if succeeded == 0 {
            return Err(Error::Io(io::Error::last_os_error()));
        }
        let info = unsafe { info.assume_init() };
        let index = ((info.file_index_high as u64) << 32) | info.file_index_low as u64;
        return Ok(format!("windows:{}:{index}", info.volume_serial_number));
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (file, metadata);
        Err(Error::Unsafe(
            "stable file identity is unsupported on this platform".into(),
        ))
    }
}
fn hard_link_no_replace(source: &Path, destination: &Path) -> Result<(), Error> {
    fs::hard_link(source, destination).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            Error::Conflict(format!(
                "destination appeared during operation: {}",
                destination.display()
            ))
        } else {
            Error::Io(error)
        }
    })
}
fn same_file_object(left: &Path, right: &Path) -> Result<bool, Error> {
    Ok(file_object_id(left)? == file_object_id(right)?)
}
fn canonical_root(p: &Path) -> Result<PathBuf, Error> {
    let original = fs::symlink_metadata(p)?;
    if is_reparse(&original) {
        return Err(Error::Unsafe("root is a symlink/reparse point".into()));
    }
    let c = fs::canonicalize(p)?;
    let m = fs::symlink_metadata(&c)?;
    if is_reparse(&m) {
        return Err(Error::Unsafe("root is a symlink/reparse point".into()));
    }
    Ok(c)
}
fn is_reparse(m: &fs::Metadata) -> bool {
    m.file_type().is_symlink() || cfg!(windows) && windows_reparse(m)
}
#[cfg(windows)]
fn windows_reparse(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}
#[cfg(not(windows))]
fn windows_reparse(_: &fs::Metadata) -> bool {
    false
}
fn exists_no_follow(p: &Path) -> Result<bool, Error> {
    match fs::symlink_metadata(p) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(Error::Io(e)),
    }
}
fn key(p: &Path) -> String {
    let s = p.to_string_lossy();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.into_owned()
    }
}
fn checked_path(root: &Path, rel: &Path, allow_missing: bool) -> Result<PathBuf, Error> {
    if rel.as_os_str().is_empty()
        || rel.is_absolute()
        || rel.components().any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(Error::Unsafe(format!(
            "path must contain only normal relative components: {}",
            rel.display()
        )));
    }
    let comps: Vec<_> = rel.components().collect();
    let mut cur = root.to_path_buf();
    for (i, c) in comps.iter().enumerate() {
        cur.push(c.as_os_str());
        match fs::symlink_metadata(&cur) {
            Ok(m) => {
                if is_reparse(&m) {
                    return Err(Error::Unsafe(format!(
                        "symlink/reparse point: {}",
                        cur.display()
                    )));
                }
                if i + 1 < comps.len() && !m.is_dir() {
                    return Err(Error::Unsafe(format!(
                        "non-directory parent: {}",
                        cur.display()
                    )));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && allow_missing => {}
            Err(e) => return Err(Error::Io(e)),
        }
    }
    if !cur.starts_with(root) {
        return Err(Error::Unsafe(format!("escaped root: {}", cur.display())));
    }
    Ok(cur)
}

/// Strict, portable relative names for the isolated organizer. Reject aliases
/// and Windows device names before any filesystem operation.
pub fn desk_relative_path(value: &str) -> Result<PathBuf, Error> {
    if value.is_empty() || value.encode_utf16().count() > 512 {
        return Err(Error::Unsafe("empty or overly long relative path".into()));
    }
    for part in value.split('/') {
        let stem = part.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
            || ["COM", "LPT"].iter().any(|prefix| stem.strip_prefix(*prefix)
                .is_some_and(|suffix| matches!(suffix, "1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9"|"¹"|"²"|"³")));
        if part.is_empty() || part == "." || part == ".." || part.starts_with(' ')
            || part.ends_with('.') || part.ends_with(' ') || reserved
            || part.encode_utf16().count() > 255
            || part.chars().any(|c| c.is_control() || matches!(c, '\\'|':'|'<'|'>'|'"'|'|'|'?'|'*')) {
            return Err(Error::Unsafe(format!("invalid folder or file name: {part}")));
        }
    }
    Ok(PathBuf::from(value))
}

/// Include empty folders, never traverse reparse points, and bound the result.
pub fn desk_folders(root: &Path) -> Result<Vec<String>, Error> {
    let root = canonical_root(root)?;
    let _lock = acquire_root_lock(&root)?;
    let mut folders = vec![String::new()];
    let mut pending = vec![(root, String::new())];
    while let Some((directory, parent)) = pending.pop() {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if !metadata.is_dir() || is_reparse(&metadata) { continue; }
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue; };
            let relative = if parent.is_empty() { name.to_string() } else { format!("{parent}/{name}") };
            if desk_relative_path(&relative).is_err() { continue; }
            if folders.len() >= 1024 { return Err(Error::Unsafe("too many test folders".into())); }
            folders.push(relative.clone());
            pending.push((entry.path(), relative));
        }
    }
    folders.sort();
    Ok(folders)
}

/// Only create a new directory below an existing checked parent; no overwrite.
pub fn desk_create_folder(root: &Path, relative: &str) -> Result<(), Error> {
    let root = canonical_root(root)?;
    let _lock = acquire_root_lock(&root)?;
    let path = desk_relative_path(relative)?;
    let parent = path.parent().ok_or_else(|| Error::Unsafe("missing parent".into()))?;
    if !parent.as_os_str().is_empty() {
        let directory = checked_path(&root, parent, false)?;
        if !fs::symlink_metadata(directory)?.is_dir() {
            return Err(Error::Unsafe("parent is not a directory".into()));
        }
    }
    let destination = checked_path(&root, &path, true)?;
    fs::create_dir(destination)?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct CatalogHeader {
    id: String,
    root: PathBuf,
    source_id: String,
    uid: String,
    from: PathBuf,
    to: PathBuf,
    sha256: String,
    size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desk_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    undo_of: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "record", content = "value")]
enum CatalogRecord {
    Header { header: CatalogHeader },
    ExfatPrepared { fingerprint: Fingerprint },
    ExfatMoved { fingerprint: Fingerprint },
    CatalogApplied,
    Complete,
    Recovered,
}

#[derive(Default)]
struct CatalogJournalState {
    header: Option<CatalogHeader>,
    applied: bool,
    complete: bool,
    recovered: bool,
    valid_len: u64,
    exfat_prepared: Option<Fingerprint>,
    exfat_moved: Option<Fingerprint>,
}

fn append_catalog_record(file: &mut File, record: &CatalogRecord) -> Result<(), Error> {
    serde_json::to_writer(&mut *file, record)
        .map_err(|error| Error::InvalidJournal(error.to_string()))?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(())
}

fn catalog_manifest_state(path: &Path) -> Result<CatalogJournalState, Error> {
    let mut bytes = Vec::new();
    File::open(path)?.read_to_end(&mut bytes)?;
    let mut lines: Vec<_> = bytes.split(|byte| *byte == b'\n').collect();
    if !bytes.ends_with(b"\n") {
        lines.pop(); // An interrupted final append is not a committed state transition.
    }
    let mut state = CatalogJournalState {
        valid_len: bytes.iter().rposition(|byte| *byte == b'\n')
            .map_or(0, |index| (index + 1) as u64),
        ..Default::default()
    };
    for (index, line) in lines
        .into_iter()
        .filter(|line| !line.is_empty())
        .enumerate()
    {
        let record: CatalogRecord = serde_json::from_slice(line)
            .map_err(|error| Error::InvalidJournal(error.to_string()))?;
        match (index, record) {
            (0, CatalogRecord::Header { header }) if state.header.is_none() => {
                state.header = Some(header);
            }
            (_, CatalogRecord::ExfatPrepared { fingerprint })
                if state.header.is_some() && !state.applied && !state.recovered
                    && state.exfat_prepared.is_none() =>
            {
                state.exfat_prepared = Some(fingerprint);
            }
            (_, CatalogRecord::ExfatMoved { fingerprint })
                if state.exfat_prepared.is_some() && state.exfat_moved.is_none()
                    && !state.applied && !state.recovered =>
            {
                state.exfat_moved = Some(fingerprint);
            }
            (_, CatalogRecord::CatalogApplied) if state.header.is_some() && !state.applied
                && !state.recovered
                && (state.exfat_prepared.is_none() || state.exfat_moved.is_some()) =>
            {
                state.applied = true;
            }
            (_, CatalogRecord::Complete) if state.applied && !state.complete && !state.recovered => {
                state.complete = true;
            }
            (_, CatalogRecord::Recovered)
                if state.header.is_some() && !state.complete && !state.recovered =>
            {
                state.recovered = true;
            }
            _ => {
                return Err(Error::InvalidJournal(
                    "unexpected catalog journal state".into(),
                ))
            }
        }
    }
    if state.header.is_none() || state.complete && state.recovered {
        return Err(Error::InvalidJournal(
            "missing or contradictory catalog header/state".into(),
        ));
    }
    Ok(state)
}

// Windows exFAT has no hard links or metadata journal. Use a separate, opt-in
// catalog protocol: intent -> handle-bound no-replace rename -> observed new
// fingerprint -> SQLite commit. Never infer a changed file ID from a hash alone.
#[cfg(windows)]
fn is_exfat(path: &Path) -> Result<bool, Error> {
    use std::{ffi::c_void, os::windows::io::AsRawHandle};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetVolumeInformationByHandleW(
            file: *mut c_void, volume_name: *mut u16, volume_name_size: u32,
            serial: *mut u32, maximum_component: *mut u32, flags: *mut u32,
            filesystem_name: *mut u16, filesystem_name_size: u32,
        ) -> i32;
    }
    let file = File::open(path)?;
    let mut name = [0u16; 32];
    let result = unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(), std::ptr::null_mut(), 0, std::ptr::null_mut(),
            std::ptr::null_mut(), std::ptr::null_mut(), name.as_mut_ptr(),
            name.len() as u32,
        )
    };
    if result == 0 {
        return Err(Error::Io(io::Error::last_os_error()));
    }
    let end = name.iter().position(|value| *value == 0).unwrap_or(name.len());
    Ok(String::from_utf16_lossy(&name[..end]).eq_ignore_ascii_case("exFAT"))
}

#[cfg(not(windows))]
fn is_exfat(_path: &Path) -> Result<bool, Error> {
    Ok(false)
}

#[cfg(windows)]
fn validate_exfat_relative_path(path: &Path) -> Result<(), Error> {
    for component in path.components() {
        let Component::Normal(value) = component else {
            return Err(Error::Unsafe("invalid relative exFAT path".into()));
        };
        let value = value.to_str().ok_or_else(|| Error::Unsafe("invalid UTF-16 name".into()))?;
        if value.ends_with('.') || value.ends_with(' ') || value.chars().any(|c|
            c.is_control() || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*')) {
            return Err(Error::Unsafe("unsafe Windows file name".into()));
        }
    }
    Ok(())
}

/// Rename only the opened object. The exclusive write/delete sharing mode keeps
/// other processes from substituting or editing that file while it is moved.
#[cfg(windows)]
fn rename_open_file_no_replace(file: &File, destination: &Path) -> Result<(), Error> {
    use std::{ffi::c_void, mem::{offset_of, size_of}, os::windows::{ffi::OsStrExt, io::AsRawHandle}};
    #[repr(C)]
    struct RenameInfo {
        flags: u32, // FILE_RENAME_INFO union: ReplaceIfExists = FALSE
        root_directory: *mut c_void,
        file_name_length: u32,
        file_name: [u16; 1],
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetFileInformationByHandle(
            file: *mut c_void, class: i32, information: *mut c_void, size: u32,
        ) -> i32;
    }
    let name: Vec<u16> = destination.as_os_str().encode_wide().collect();
    if name.is_empty() || name.contains(&0) || !destination.is_absolute() {
        return Err(Error::Unsafe("invalid absolute rename destination".into()));
    }
    let name_bytes = name.len().checked_mul(2)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| Error::Unsafe("rename destination is too long".into()))?;
    let offset = offset_of!(RenameInfo, file_name);
    let len = (offset + name_bytes as usize + 2).max(size_of::<RenameInfo>());
    let buffer_size = u32::try_from(len)
        .map_err(|_| Error::Unsafe("rename buffer is too large".into()))?;
    // Native-pointer alignment, zero flags, NULL RootDirectory, trailing NUL.
    let mut buffer = vec![0usize; len.div_ceil(size_of::<usize>())];
    let base = buffer.as_mut_ptr().cast::<u8>();
    let result = unsafe {
        let info = base.cast::<RenameInfo>();
        std::ptr::addr_of_mut!((*info).file_name_length).write(name_bytes);
        std::ptr::copy_nonoverlapping(name.as_ptr(), base.add(offset).cast::<u16>(), name.len());
        // FileRenameInfo = 3. No replace; no cross-volume copy fallback.
        SetFileInformationByHandle(file.as_raw_handle(), 3, base.cast::<c_void>(), buffer_size)
    };
    if result == 0 {
        return Err(Error::Io(io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(windows)]
fn guarded_exfat_fingerprint(path: &Path) -> Result<(File, Fingerprint), Error> {
    use std::os::windows::fs::OpenOptionsExt;
    let guard = OpenOptions::new().read(true).access_mode(0x80000000 | 0x00010000)
        .share_mode(0x00000001).custom_flags(0x00200000).open(path)?;
    let metadata = guard.metadata()?;
    if is_reparse(&metadata) || !metadata.is_file() || !is_exfat(path)? {
        return Err(Error::Unsafe("expected a regular exFAT file".into()));
    }
    let fingerprint = file_fingerprint(path)?;
    if file_object_id_from_handle(&guard, &metadata)? != fingerprint.object_id {
        return Err(Error::Conflict("exFAT object changed while opening".into()));
    }
    Ok((guard, fingerprint))
}

#[cfg(not(windows))]
fn guarded_exfat_fingerprint(_path: &Path) -> Result<(File, Fingerprint), Error> {
    Err(Error::Unsafe("Windows exFAT identity is unavailable".into()))
}

#[cfg(windows)]
fn exfat_move_under_lock(
    root: &Path, header: &CatalogHeader, expected: &Fingerprint, journal: &mut File,
) -> Result<File, Error> {
    validate_exfat_relative_path(&header.from)?;
    validate_exfat_relative_path(&header.to)?;
    if header.from.extension().map(|s| s.to_string_lossy().to_ascii_lowercase())
        != header.to.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()) {
        return Err(Error::Unsafe("exFAT rename must preserve the media extension".into()));
    }
    let source = checked_path(root, &header.from, false)?;
    let destination = checked_path(root, &header.to, true)?;
    // GENERIC_READ | DELETE; permit readers only; open the object, not a link.
    let (guard, actual) = guarded_exfat_fingerprint(&source)?;
    if actual != *expected {
        return Err(Error::Conflict("exFAT source changed before rename".into()));
    }
    append_catalog_record(journal, &CatalogRecord::ExfatPrepared { fingerprint: expected.clone() })?;
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    checked_path(root, &header.to, true)?;
    if exists_no_follow(&destination)? {
        return Err(Error::Conflict("exFAT destination already exists".into()));
    }
    rename_open_file_no_replace(&guard, &destination)?;
    let target = checked_path(root, &header.to, false)?;
    let observed = file_fingerprint(&target)?;
    // A rename can legitimately change the file ID. Bind the new path to the
    // still-open renamed object and record the NEW identity before SQLite.
    if exists_no_follow(&source)? || observed.sha256 != expected.sha256
        || observed.size != expected.size
        || file_object_id_from_handle(&guard, &guard.metadata()?)? != observed.object_id {
        return Err(Error::Conflict("exFAT rename could not be verified; recovery required".into()));
    }
    append_catalog_record(journal, &CatalogRecord::ExfatMoved { fingerprint: observed })?;
    Ok(guard) // Keep the file protected until the catalog commit and marker.
}

#[cfg(not(windows))]
fn exfat_move_under_lock(
    _root: &Path, _header: &CatalogHeader, _expected: &Fingerprint, _journal: &mut File,
) -> Result<File, Error> {
    Err(Error::Unsafe("exFAT Windows rename is unavailable on this platform".into()))
}

fn catalog_paths(journal_dir: &Path, id: &str) -> (PathBuf, PathBuf) {
    (
        journal_dir.join(format!("{id}.catalog.jsonl")),
        journal_dir.join(format!("{id}.fs.jsonl")),
    )
}

fn normalized_rel(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn registered_catalog_root(
    conn: &Connection,
    root_id: &str,
    expected_root: &Path,
) -> Result<PathBuf, Error> {
    let stored: String = conn
        .query_row(
            "SELECT canonical_root FROM source_roots WHERE root_id=?1 AND status='active'",
            [root_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| Error::Conflict("source is not registered and active".into()))?;
    let canonical = canonical_root(expected_root)?;
    if PathBuf::from(stored) != canonical {
        return Err(Error::Unsafe(
            "selected root does not match the registered source".into(),
        ));
    }
    Ok(canonical)
}

fn current_catalog_row(
    conn: &Connection,
    source_id: &str,
    uid: &str,
) -> Result<(String, String, u64, String), Error> {
    conn.query_row(
        "SELECT rel_path,sha256,size,status FROM photos WHERE uid=?1 AND source_id=?2",
        params![uid, source_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .optional()?
    .ok_or_else(|| Error::Conflict("indexed UID/source pair was not found".into()))
}

fn update_catalog_path(
    conn: &mut Connection,
    header: &CatalogHeader,
    old_path: &Path,
    new_path: &Path,
    bump_revision: bool,
) -> Result<(), Error> {
    let old_rel = normalized_rel(old_path);
    let new_rel = normalized_rel(new_path);
    let new_name = new_path
        .file_name()
        .ok_or_else(|| Error::Unsafe("destination must name a file".into()))?
        .to_string_lossy()
        .into_owned();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let root: String = tx.query_row(
        "SELECT canonical_root FROM source_roots WHERE root_id=?1 AND status='active'",
        [&header.source_id],
        |row| row.get(0),
    )?;
    if PathBuf::from(root) != header.root {
        return Err(Error::Conflict(
            "registered source changed during move".into(),
        ));
    }
    let collisions: i64 = tx.query_row(
        "SELECT count(*) FROM photos WHERE source_id=?1 AND rel_path=?2 AND status='active' AND uid<>?3",
        params![header.source_id, new_rel, header.uid],
        |row| row.get(0),
    )?;
    if collisions != 0 {
        return Err(Error::Conflict(
            "destination path is already indexed".into(),
        ));
    }
    let changed = tx.execute(
        "UPDATE photos SET rel_path=?1,name=?2 WHERE uid=?3 AND source_id=?4 AND rel_path=?5 AND sha256=?6 AND size=?7 AND status='active'",
        params![new_rel, new_name, header.uid, header.source_id, old_rel, header.sha256, header.size],
    )?;
    if changed != 1 {
        return Err(Error::Conflict(
            "indexed row changed during filesystem operation".into(),
        ));
    }
    if bump_revision {
        tx.execute(
            "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'",
            [],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Move one explicitly indexed UID and journal enough information to recover the
/// filesystem/catalog pair. The caller must keep ordinary production apply disabled.
pub fn catalog_move(
    conn: &mut Connection,
    root: impl AsRef<Path>,
    source_id: &str,
    uid: &str,
    from: impl AsRef<Path>,
    to: impl AsRef<Path>,
    journal_dir: impl AsRef<Path>,
) -> Result<String, Error> {
    catalog_move_impl(conn, root.as_ref(), source_id, uid, from.as_ref(), to.as_ref(),
        journal_dir.as_ref(), cfg!(test), None)
}

enum DeskAction {
    Forward,
    Undo(String),
}

/// Only the desktop synthetic acceptance session may call this entry point.
/// The caller must enforce a freshly generated, private synthetic source and catalog.
pub fn catalog_move_for_desk_test(
    conn: &mut Connection, root: &Path, source_id: &str, uid: &str,
    from: &Path, to: &Path, journal_dir: &Path,
) -> Result<String, Error> {
    catalog_move_impl(conn, root, source_id, uid, from, to, journal_dir, true, Some(DeskAction::Forward))
}

fn catalog_move_impl(
    conn: &mut Connection, root: &Path, source_id: &str, uid: &str,
    from: &Path, to: &Path, journal_dir: &Path, allow_exfat: bool,
    desk_action: Option<DeskAction>,
) -> Result<String, Error> {
    let root = registered_catalog_root(conn, source_id, root)?;
    // Hold the same root lock across file changes, SQLite and completion markers.
    let _root_lock = acquire_root_lock(&root)?;
    let (indexed_path, sha256, size, status) = current_catalog_row(conn, source_id, uid)?;
    if status != "active" || indexed_path != normalized_rel(from) {
        return Err(Error::Conflict(
            "UID is not active at the requested source path".into(),
        ));
    }
    let source = checked_path(&root, from, false)?;
    let fingerprint = file_fingerprint(&source)?;
    if fingerprint.sha256 != sha256 || fingerprint.size != size {
        return Err(Error::Conflict(
            "source file no longer matches the indexed UID".into(),
        ));
    }
    let use_exfat = is_exfat(&source)?;
    // The normal library entry point cannot enable exFAT in release builds.
    // The only additional caller is the isolated desktop acceptance session.
    if use_exfat && !allow_exfat {
        return Err(Error::WritesDisabled);
    }
    let plan = Plan {
        moves: vec![Move {
            from: from.to_path_buf(),
            to: to.to_path_buf(),
        }],
    };
    preview(&root, &plan)?;
    let destination_indexed: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM photos WHERE source_id=?1 AND rel_path=?2 AND status='active' AND uid<>?3)",
        params![source_id, normalized_rel(to), uid], |row| row.get(0),
    )?;
    if destination_indexed {
        return Err(Error::Conflict("destination path is already indexed".into()));
    }
    let directory = journal_dir;
    if let Ok(metadata) = fs::symlink_metadata(directory) {
        if is_reparse(&metadata) || !metadata.is_dir() {
            return Err(Error::Unsafe(
                "catalog journal directory is not a regular directory".into(),
            ));
        }
    }
    fs::create_dir_all(directory)?;
    let id = Uuid::new_v4().to_string();
    let (manifest, filesystem_journal) = catalog_paths(directory, &id);
    // Reserve a durable monotonically increasing order before any file change.
    // Gaps from failed operations are harmless; no timestamp inference is used.
    let desk_sequence = if desk_action.is_some() {
        conn.execute("INSERT INTO meta(key,value) VALUES('desk_operation_order','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1", [])?;
        let order = crate::meta(conn, "desk_operation_order")?.parse::<u64>()
            .map_err(|_| Error::InvalidJournal("invalid desk sequence".into()))?;
        if order == 0 { return Err(Error::InvalidJournal("invalid desk sequence".into())); }
        Some(order)
    } else { None };
    let undo_of = match desk_action { Some(DeskAction::Undo(id)) => Some(id), _ => None };
    let header = CatalogHeader {
        id: id.clone(),
        root: root.clone(),
        source_id: source_id.to_string(),
        uid: uid.to_string(),
        from: from.to_path_buf(),
        to: to.to_path_buf(),
        sha256,
        size,
        desk_sequence,
        undo_of,
    };
    let mut journal = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&manifest)?;
    append_catalog_record(
        &mut journal,
        &CatalogRecord::Header {
            header: header.clone(),
        },
    )?;
    if use_exfat {
        let result = (|| {
            let _guard = exfat_move_under_lock(&root, &header, &fingerprint, &mut journal)?;
            update_catalog_path(conn, &header, from, to, true)?;
            append_catalog_record(&mut journal, &CatalogRecord::CatalogApplied)?;
            append_catalog_record(&mut journal, &CatalogRecord::Complete)
        })();
        drop(journal);
        if let Err(error) = result {
            // Do not turn an uncertain move into success. Startup recovery
            // may reconcile a recorded destination, or stop without guessing.
            return Err(recover_after_failure(conn, directory, &manifest, error, &root));
        }
        return Ok(id);
    }
    drop(journal);

    if let Err(error) = apply_under_lock(
        root.clone(),
        &plan,
        &Options {
            allow_writes: true,
            journal: Some(filesystem_journal),
        },
        Some(&fingerprint),
    ) {
        return Err(recover_after_failure(conn, directory, &manifest, error, &root));
    }
    let destination = match checked_path(&root, to, false) {
        Ok(path) => path,
        Err(error) => return Err(recover_after_failure(conn, directory, &manifest, error, &root)),
    };
    let destination_fingerprint = match file_fingerprint(&destination) {
        Ok(value) => value,
        Err(error) => return Err(recover_after_failure(conn, directory, &manifest, error, &root)),
    };
    if destination_fingerprint != fingerprint {
        let error = Error::Conflict("destination identity changed before catalog update".into());
        return Err(recover_after_failure(conn, directory, &manifest, error, &root));
    }
    if let Err(error) = update_catalog_path(conn, &header, from, to, true) {
        return Err(recover_after_failure(conn, directory, &manifest, error, &root));
    }
    let marker_result = (|| {
        let mut journal = OpenOptions::new().append(true).open(&manifest)?;
        append_catalog_record(&mut journal, &CatalogRecord::CatalogApplied)?;
        append_catalog_record(&mut journal, &CatalogRecord::Complete)
    })();
    if let Err(error) = marker_result {
        return Err(recover_after_failure(conn, directory, &manifest, error, &root));
    }
    Ok(id)
}

fn recover_after_failure(
    conn: &mut Connection,
    journal_dir: &Path,
    manifest: &Path,
    original: Error,
    root: &Path,
) -> Error {
    // catalog_move retains the root lock while handling errors.
    match recover_catalog_manifest_under_lock(conn, journal_dir, manifest, root) {
        Ok(()) => original,
        Err(recovery) => Error::Conflict(format!(
            "operation failed: {original}; automatic recovery also failed: {recovery}"
        )),
    }
}

fn recover_catalog_manifest(
    conn: &mut Connection,
    journal_dir: &Path,
    manifest: &Path,
) -> Result<(), Error> {
    let initial = catalog_manifest_state(manifest)?;
    if initial.complete || initial.recovered {
        return Ok(());
    }
    let header = initial.header.ok_or_else(|| Error::InvalidJournal("missing header".into()))?;
    let root = registered_catalog_root(conn, &header.source_id, &header.root)?;
    let _root_lock = acquire_root_lock(&root)?;
    recover_catalog_manifest_under_lock(conn, journal_dir, manifest, &root)
}

fn recover_catalog_manifest_under_lock(
    conn: &mut Connection,
    journal_dir: &Path,
    manifest: &Path,
    locked_root: &Path,
) -> Result<(), Error> {
    let state = catalog_manifest_state(manifest)?;
    if state.complete || state.recovered {
        return Ok(());
    }
    let header = state
        .header
        .expect("validated catalog journal has a header");
    let file_name = manifest
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| Error::InvalidJournal("invalid catalog journal filename".into()))?;
    let file_id = file_name
        .strip_suffix(".catalog.jsonl")
        .ok_or_else(|| Error::InvalidJournal("invalid catalog journal filename".into()))?;
    if Uuid::parse_str(file_id).is_err() || header.id != file_id {
        return Err(Error::InvalidJournal(
            "catalog journal identity mismatch".into(),
        ));
    }
    let root = registered_catalog_root(conn, &header.source_id, &header.root)?;
    if locked_root != root.as_path() {
        return Err(Error::Conflict("journal root changed during recovery".into()));
    }
    let (db_path, hash, size, status) = current_catalog_row(conn, &header.source_id, &header.uid)?;
    if status != "active"
        || hash != header.sha256
        || size != header.size
        || (db_path != normalized_rel(&header.from) && db_path != normalized_rel(&header.to))
    {
        return Err(Error::Conflict(
            "catalog row conflicts with pending recovery record".into(),
        ));
    }
    if let Some(prepared) = state.exfat_prepared.as_ref() {
        if !cfg!(windows) {
            return Err(Error::Unsafe("Windows exFAT recovery requires Windows".into()));
        }
        return recover_exfat_catalog(conn, &root, &header, &db_path, manifest,
            prepared, state.exfat_moved.as_ref(), state.applied, state.valid_len);
    }
    let (_, filesystem_journal) = catalog_paths(journal_dir, file_id);
    match fs::symlink_metadata(&filesystem_journal) {
        Ok(metadata) if is_reparse(&metadata) || !metadata.is_file() => {
            return Err(Error::Unsafe(
                "filesystem journal is not a regular file".into(),
            ));
        }
        Ok(_) => rollback_under_lock(root.clone(), &filesystem_journal)?,
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                && db_path == normalized_rel(&header.from) => {}
        Err(error) => return Err(Error::Io(error)),
    }
    let restored = checked_path(&root, &header.from, false)?;
    let restored_fingerprint = file_fingerprint(&restored)?;
    if restored_fingerprint.sha256 != header.sha256 || restored_fingerprint.size != header.size {
        return Err(Error::Conflict(
            "recovered source does not match catalog UID".into(),
        ));
    }
    let target = checked_path(&root, &header.to, true)?;
    if exists_no_follow(&target)? {
        return Err(Error::Conflict(
            "destination remains after filesystem recovery".into(),
        ));
    }
    if db_path == normalized_rel(&header.to) {
        update_catalog_path(conn, &header, &header.to, &header.from, true)?;
    }
    // Discard only the uncommitted, unterminated tail before appending recovery.
    // Otherwise a second startup would try to parse the torn JSON plus Recovered.
    let mut journal = OpenOptions::new().read(true).write(true).open(manifest)?;
    journal.set_len(state.valid_len)?;
    journal.seek(SeekFrom::End(0))?;
    journal.sync_all()?;
    append_catalog_record(&mut journal, &CatalogRecord::Recovered)?;
    Ok(())
}

/// exFAT recovery is forward-only after a verified rename; before it, retain
/// the old path. Ambiguous states are never resolved by matching content alone.
fn recover_exfat_catalog(
    conn: &mut Connection, root: &Path, header: &CatalogHeader, db_path: &str,
    manifest: &Path, prepared: &Fingerprint, moved: Option<&Fingerprint>,
    applied: bool, valid_len: u64,
) -> Result<(), Error> {
    let src = checked_path(root, &header.from, true)?;
    let dst = checked_path(root, &header.to, true)?;
    if prepared.sha256 != header.sha256 || prepared.size != header.size
        || moved.is_some_and(|value| value.sha256 != header.sha256 || value.size != header.size) {
        return Err(Error::InvalidJournal("exFAT fingerprints conflict with indexed content".into()));
    }
    let source_exists = exists_no_follow(&src)?;
    let target_exists = exists_no_follow(&dst)?;
    let mut journal = OpenOptions::new().read(true).write(true).open(manifest)?;
    if source_exists && !target_exists && moved.is_none() && !applied
        && db_path == normalized_rel(&header.from) {
        let (_guard, actual) = guarded_exfat_fingerprint(&src)?;
        if actual != *prepared {
            return Err(Error::Conflict("exFAT original identity changed during recovery".into()));
        }
        journal.set_len(valid_len)?;
        journal.seek(SeekFrom::End(0))?;
        journal.sync_all()?;
        return append_catalog_record(&mut journal, &CatalogRecord::Recovered);
    }
    if !source_exists && target_exists {
        if let Some(expected) = moved {
            // A confirmed new fingerprint is mandatory. Even a byte-identical
            // file cannot substitute for an unrecorded post-rename identity.
            let (_guard, actual) = guarded_exfat_fingerprint(&dst)?;
            if actual == *expected {
                if exists_no_follow(&src)? {
                    return Err(Error::Conflict("exFAT source reappeared during recovery".into()));
                }
                if db_path == normalized_rel(&header.from) {
                    update_catalog_path(conn, header, &header.from, &header.to, true)?;
                } else if db_path != normalized_rel(&header.to) {
                    return Err(Error::Conflict("exFAT catalog path changed".into()));
                }
                journal.set_len(valid_len)?;
                journal.seek(SeekFrom::End(0))?;
                journal.sync_all()?;
                if !applied {
                    append_catalog_record(&mut journal, &CatalogRecord::CatalogApplied)?;
                }
                return append_catalog_record(&mut journal, &CatalogRecord::Complete);
            }
        }
    }
    Err(Error::Conflict(format!(
        "Ambiguous exFAT recovery for {}; no automatic file change or scan allowed",
        header.uid
    )))
}

/// Reconcile all unfinished catalog-aware operations before any source scan.
pub fn recover_catalog_moves(
    conn: &mut Connection,
    journal_dir: impl AsRef<Path>,
) -> Result<usize, Error> {
    let directory = journal_dir.as_ref();
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(Error::Io(error)),
    };
    let mut manifests = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        let Some(stem) = file_name.strip_suffix(".catalog.jsonl") else {
            continue;
        };
        if Uuid::parse_str(stem).is_err() {
            continue;
        }
        let metadata = fs::symlink_metadata(&path)?;
        if is_reparse(&metadata) || !metadata.is_file() {
            return Err(Error::Unsafe(
                "catalog journal is not a regular file".into(),
            ));
        }
        manifests.push(path);
    }
    manifests.sort();
    let mut recovered = 0;
    for manifest in manifests {
        let state = catalog_manifest_state(&manifest)?;
        if !state.complete && !state.recovered {
            recover_catalog_manifest(conn, directory, &manifest)?;
            recovered += 1;
        }
    }
    Ok(recovered)
}

#[derive(Serialize)]
pub struct DeskJournalEntry {
    pub id: String,
    pub uid: String,
    pub from: String,
    pub to: String,
    pub state: String,
    pub modified: u64,
    pub sequence: Option<u64>,
    pub undo_of: Option<String>,
}

/// Read actual persisted records, including reverse moves and incomplete states.
/// This is an audit trail, not an inferred persistent undo stack.
pub fn desk_journal_entries(root: &Path, directory: &Path) -> Result<Vec<DeskJournalEntry>, Error> {
    let root = canonical_root(root)?;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut output = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".catalog.jsonl")) else { continue; };
        if Uuid::parse_str(id).is_err() { continue; }
        let metadata = fs::symlink_metadata(entry.path())?;
        if is_reparse(&metadata) || !metadata.is_file() || metadata.len() > 1024 * 1024 {
            return Err(Error::InvalidJournal("invalid journal file".into()));
        }
        let state = catalog_manifest_state(&entry.path())?;
        let header = state.header.ok_or_else(|| Error::InvalidJournal("missing header".into()))?;
        if header.root != root || header.id != id {
            return Err(Error::InvalidJournal("journal belongs to another source".into()));
        }
        let status = if state.complete { "completed" } else if state.recovered { "recovered" } else { "pending" };
        let modified = metadata.modified()?.duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default().as_secs();
        output.push(DeskJournalEntry {
            id: id.to_string(), uid: header.uid, from: normalized_rel(&header.from),
            to: normalized_rel(&header.to), state: status.into(), modified,
            sequence: header.desk_sequence, undo_of: header.undo_of,
        });
    }
    output.sort_by(|a,b| b.sequence.cmp(&a.sequence).then_with(|| b.modified.cmp(&a.modified)).then_with(|| a.id.cmp(&b.id)));
    Ok(output)
}

/// Restore only a proven LIFO chain, not a guessed list based on file mtimes.
/// Incomplete, legacy or contradictory journals cannot authorize another undo.
pub fn desk_undo_stack(root: &Path, directory: &Path) -> Result<Vec<DeskJournalEntry>, Error> {
    let mut rows = desk_journal_entries(root, directory)?;
    rows.sort_by_key(|row| row.sequence);
    let mut seen = HashSet::new();
    let mut stack: Vec<DeskJournalEntry> = Vec::new();
    for row in rows {
        let sequence = row.sequence.ok_or_else(|| Error::InvalidJournal("legacy desk journal has no order".into()))?;
        if sequence == 0 || !seen.insert(sequence) || row.state == "pending" {
            return Err(Error::InvalidJournal("incomplete or duplicate desk journal order".into()));
        }
        if row.state == "recovered" { continue; }
        if let Some(original) = &row.undo_of {
            let top = stack.last().ok_or_else(|| Error::InvalidJournal("undo without a prior move".into()))?;
            if &top.id != original || top.uid != row.uid || top.from != row.to || top.to != row.from {
                return Err(Error::InvalidJournal("contradictory undo relationship".into()));
            }
            stack.pop();
        } else {
            stack.push(row);
        }
    }
    Ok(stack)
}

/// Undo one completed catalog move as a new journaled, single-UID move.
pub fn undo_catalog_move(
    conn: &mut Connection,
    root: impl AsRef<Path>,
    journal_dir: impl AsRef<Path>,
    journal_id: &str,
) -> Result<String, Error> {
    undo_catalog_move_impl(conn, root.as_ref(), journal_dir.as_ref(), journal_id, cfg!(test), false)
}

pub fn undo_catalog_move_for_desk_test(
    conn: &mut Connection, root: &Path, journal_dir: &Path, journal_id: &str,
) -> Result<String, Error> {
    let stack = desk_undo_stack(root, journal_dir)?;
    if stack.last().map(|row| row.id.as_str()) != Some(journal_id) {
        return Err(Error::Conflict("only the latest persisted move can be undone".into()));
    }
    undo_catalog_move_impl(conn, root, journal_dir, journal_id, true, true)
}

fn undo_catalog_move_impl(
    conn: &mut Connection, root: &Path, directory: &Path, journal_id: &str,
    allow_exfat: bool, desk: bool,
) -> Result<String, Error> {
    let parsed = Uuid::parse_str(journal_id)
        .map_err(|_| Error::InvalidJournal("invalid catalog journal ID".into()))?;
    let id = parsed.to_string();
    let (manifest, _) = catalog_paths(directory, &id);
    let state = catalog_manifest_state(&manifest)?;
    if !state.complete || state.recovered {
        return Err(Error::Conflict(
            "only a completed, unrecovered catalog move can be undone".into(),
        ));
    }
    let header = state
        .header
        .expect("validated catalog journal has a header");
    let canonical = registered_catalog_root(conn, &header.source_id, root)?;
    if canonical != header.root {
        return Err(Error::Unsafe(
            "selected root does not match the journal source".into(),
        ));
    }
    catalog_move_impl(
        conn,
        &canonical,
        &header.source_id,
        &header.uid,
        &header.to,
        &header.from,
        directory,
        allow_exfat,
        if desk { Some(DeskAction::Undo(id)) } else { None },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    fn put(p: &Path, s: &str) {
        fs::write(p, s).unwrap()
    }
    #[test]
    fn desk_journal_undo_order_survives_catalog_reopen() {
        let d = tempdir().unwrap();
        let root = d.path().join("photos");
        let journals = d.path().join("journals");
        let database = d.path().join("catalog.sqlite3");
        fs::create_dir(&root).unwrap();
        image::RgbImage::from_pixel(8, 8, image::Rgb([20,40,60])).save(root.join("a.png")).unwrap();
        fs::copy(root.join("a.png"), root.join("b.png")).unwrap();
        let mut conn = Connection::open(&database).unwrap();
        crate::init(&conn).unwrap();
        let (source, count) = crate::scan_additional_source(&mut conn, &root).unwrap();
        assert_eq!(count, 2);
        let uid = |conn: &Connection, name: &str| -> String {
            conn.query_row("SELECT uid FROM photos WHERE source_id=?1 AND rel_path=?2", params![source, name], |row| row.get(0)).unwrap()
        };
        let first = uid(&conn, "a.png");
        let second = uid(&conn, "b.png");
        let a = catalog_move_for_desk_test(&mut conn, &root, &source, &first,
            Path::new("a.png"), Path::new("sorted/a.png"), &journals).unwrap();
        let b = catalog_move_for_desk_test(&mut conn, &root, &source, &second,
            Path::new("b.png"), Path::new("sorted/b.png"), &journals).unwrap();
        drop(conn);
        let mut conn = Connection::open(&database).unwrap();
        crate::init(&conn).unwrap();
        assert_eq!(recover_catalog_moves(&mut conn, &journals).unwrap(), 0);
        let stack = desk_undo_stack(&root, &journals).unwrap();
        assert_eq!(stack.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), vec![a.as_str(),b.as_str()]);
        assert!(undo_catalog_move_for_desk_test(&mut conn, &root, &journals, &a).is_err());
        undo_catalog_move_for_desk_test(&mut conn, &root, &journals, &b).unwrap();
        drop(conn);
        let mut conn = Connection::open(&database).unwrap();
        crate::init(&conn).unwrap();
        assert_eq!(desk_undo_stack(&root, &journals).unwrap().last().unwrap().id, a);
        undo_catalog_move_for_desk_test(&mut conn, &root, &journals, &a).unwrap();
        assert!(desk_undo_stack(&root, &journals).unwrap().is_empty());
        assert_eq!(uid(&conn, "a.png"), first);
        assert_eq!(uid(&conn, "b.png"), second);
        assert!(root.join("a.png").exists() && root.join("b.png").exists());
        assert!(!root.join("sorted/a.png").exists() && !root.join("sorted/b.png").exists());
        assert_eq!(desk_journal_entries(&root, &journals).unwrap().len(), 4);
    }
    #[test]
    fn preview_apply_rollback() {
        let d = tempdir().unwrap();
        let r = d.path();
        put(&r.join("a"), "a");
        let p = Plan {
            moves: vec![Move {
                from: "a".into(),
                to: "Photos/a".into(),
            }],
        };
        preview(r, &p).unwrap();
        let j = r.join("journal");
        assert!(matches!(
            apply(
                r,
                &p,
                &Options {
                    allow_writes: false,
                    journal: Some(j.clone())
                }
            ),
            Err(Error::WritesDisabled)
        ));
        apply(
            r,
            &p,
            &Options {
                allow_writes: true,
                journal: Some(j.clone()),
            },
        )
        .unwrap();
        assert_eq!(fs::read_to_string(r.join("Photos/a")).unwrap(), "a");
        rollback(r, &j).unwrap();
        assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "a");
    }
    #[test]
    fn atomic_destination_creation_never_replaces_racing_file() {
        let d = tempdir().unwrap();
        let source = d.path().join("source");
        let destination = d.path().join("destination");
        put(&source, "planned-source");
        put(&destination, "racing-file");
        assert!(matches!(
            hard_link_no_replace(&source, &destination),
            Err(Error::Conflict(_))
        ));
        assert_eq!(fs::read_to_string(source).unwrap(), "planned-source");
        assert_eq!(fs::read_to_string(destination).unwrap(), "racing-file");
    }

    #[test]
    fn rollback_refuses_content_replaced_after_apply() {
        let d = tempdir().unwrap();
        let root = d.path();
        put(&root.join("a"), "original-content");
        let journal = root.join("journal.jsonl");
        let plan = Plan {
            moves: vec![Move {
                from: "a".into(),
                to: "Photos/a".into(),
            }],
        };
        apply(
            root,
            &plan,
            &Options {
                allow_writes: true,
                journal: Some(journal.clone()),
            },
        )
        .unwrap();
        put(&root.join("Photos/a"), "replacement-content");
        assert!(matches!(rollback(root, &journal), Err(Error::Conflict(_))));
        assert_eq!(
            fs::read_to_string(root.join("Photos/a")).unwrap(),
            "replacement-content"
        );
        assert!(!root.join("a").exists());
    }

    #[test]
    fn rollback_recovers_interrupted_hard_link_intent() {
        let d = tempdir().unwrap();
        let root = d.path();
        let source = root.join("a");
        let destination = root.join("Photos/a");
        fs::create_dir_all(destination.parent().unwrap()).unwrap();
        put(&source, "original-content");
        let movement = Move {
            from: "a".into(),
            to: "Photos/a".into(),
        };
        let identity = file_fingerprint(&source).unwrap();
        let journal_path = root.join("journal.jsonl");
        let mut journal = OpenOptions::new()
            .create_new(true)
            .append(true)
            .open(&journal_path)
            .unwrap();
        append(
            &mut journal,
            &Record::Header {
                root: root.canonicalize().unwrap(),
            },
        )
        .unwrap();
        append(
            &mut journal,
            &Record::Intent {
                movement,
                fingerprint: identity,
            },
        )
        .unwrap();
        fs::hard_link(&source, &destination).unwrap();
        drop(journal);
        rollback(root, &journal_path).unwrap();
        assert!(source.exists());
        assert!(!destination.exists());
        assert_eq!(fs::read_to_string(source).unwrap(), "original-content");
    }

    #[test]
    fn traversal_conflict_and_wrong_root() {
        let d = tempdir().unwrap();
        put(&d.path().join("a"), "a");
        put(&d.path().join("b"), "b");
        assert!(matches!(
            preview(
                d.path(),
                &Plan {
                    moves: vec![Move {
                        from: "a".into(),
                        to: "../b".into()
                    }]
                }
            ),
            Err(Error::Unsafe(_))
        ));
        assert!(matches!(
            preview(
                d.path(),
                &Plan {
                    moves: vec![Move {
                        from: "a".into(),
                        to: "b".into()
                    }]
                }
            ),
            Err(Error::Conflict(_))
        ));
        let j = d.path().join("j");
        apply(
            d.path(),
            &Plan {
                moves: vec![Move {
                    from: "a".into(),
                    to: "c".into(),
                }],
            },
            &Options {
                allow_writes: true,
                journal: Some(j.clone()),
            },
        )
        .unwrap();
        let other = tempdir().unwrap();
        assert!(matches!(rollback(other.path(), j), Err(Error::Unsafe(_))));
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "requires explicitly selected synthetic exFAT directory"]
    fn exfat_catalog_recovery_requires_recorded_new_identity() {
        let volume_dir = PathBuf::from(std::env::var_os("PFS_TEST_TEMP_DIR")
            .expect("Set PFS_TEST_TEMP_DIR to an existing isolated exFAT test directory"));
        let photos = tempfile::tempdir_in(volume_dir).unwrap();
        let data = tempfile::tempdir().unwrap();
        let root = photos.path().canonicalize().unwrap();
        let source = root.join("first.png");
        let target = root.join("organized/longer-renamed.png");
        let duplicate = root.join("second.png");
        image::RgbImage::from_pixel(8, 6, image::Rgb([12, 34, 56])).save(&source).unwrap();
        fs::copy(&source, &duplicate).unwrap();
        assert!(is_exfat(&source).unwrap(), "test source is not exFAT");
        let database = data.path().join("synthetic.sqlite3");
        let journal_dir = data.path().join("journals");
        fs::create_dir(&journal_dir).unwrap();
        let mut conn = Connection::open(&database).unwrap();
        assert!(!is_exfat(&database).unwrap(), "recovery test DB should be on separate non-exFAT storage");
        crate::init(&conn).unwrap();
        let (source_id, count) = crate::scan_additional_source(&mut conn, &root).unwrap();
        assert_eq!(count, 2);
        let uid: String = conn.query_row(
            "SELECT uid FROM photos WHERE source_id=?1 AND rel_path='first.png'",
            [&source_id], |row| row.get(0),
        ).unwrap();
        let fingerprint = file_fingerprint(&source).unwrap();
        let id = Uuid::new_v4().to_string();
        let (manifest, _) = catalog_paths(&journal_dir, &id);
        let header = CatalogHeader {
            id: id.clone(), root: root.clone(), source_id: source_id.clone(), uid: uid.clone(),
            from: "first.png".into(), to: "organized/longer-renamed.png".into(),
            sha256: fingerprint.sha256.clone(), size: fingerprint.size,
            desk_sequence: None, undo_of: None,
        };
        {
            let _lock = acquire_root_lock(&root).unwrap();
            let mut journal = OpenOptions::new().create_new(true).write(true).open(&manifest).unwrap();
            append_catalog_record(&mut journal, &CatalogRecord::Header { header: header.clone() }).unwrap();
            let _guard = exfat_move_under_lock(&root, &header, &fingerprint, &mut journal).unwrap();
        }
        assert!(!source.exists());
        assert!(target.is_file() && duplicate.is_file());
        let recorded = fs::read(&manifest).unwrap();
        let last = recorded[..recorded.len() - 1].iter().rposition(|b| *b == b'\n').unwrap() + 1;
        let mut torn = recorded[..last].to_vec();
        torn.extend_from_slice(b"{\"record\":\"ExfatMov");
        // Only in this disposable fixture: model a lost post-rename marker.
        fs::write(&manifest, torn).unwrap();
        drop(conn);
        let mut conn = Connection::open(&database).unwrap();
        assert!(matches!(recover_catalog_moves(&mut conn, &journal_dir), Err(Error::Conflict(_))));
        assert_eq!(current_catalog_row(&conn, &source_id, &uid).unwrap().0, "first.png");
        assert!(!source.exists() && target.is_file() && duplicate.is_file());
        // Restore the captured, genuine marker in the synthetic test only.
        fs::write(&manifest, recorded).unwrap();
        assert_eq!(recover_catalog_moves(&mut conn, &journal_dir).unwrap(), 1);
        assert_eq!(recover_catalog_moves(&mut conn, &journal_dir).unwrap(), 0);
        assert_eq!(current_catalog_row(&conn, &source_id, &uid).unwrap().0, "organized/longer-renamed.png");
        undo_catalog_move(&mut conn, &root, &journal_dir, &id).unwrap();
        assert_eq!(current_catalog_row(&conn, &source_id, &uid).unwrap().0, "first.png");
        assert!(source.is_file() && duplicate.is_file() && !target.exists());
        assert_eq!(file_fingerprint(&source).unwrap().sha256, fingerprint.sha256);
        assert_eq!(file_fingerprint(&duplicate).unwrap().sha256, fingerprint.sha256);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink() {
        use std::os::unix::fs::symlink;
        let d = tempdir().unwrap();
        put(&d.path().join("real"), "x");
        symlink(d.path().join("real"), d.path().join("link")).unwrap();
        assert!(matches!(
            preview(
                d.path(),
                &Plan {
                    moves: vec![Move {
                        from: "link".into(),
                        to: "out".into()
                    }]
                }
            ),
            Err(Error::Unsafe(_))
        ));
    }
}
