//! Recoverable Windows removal. The caller supplies a pre-provisioned vault in a trusted,
//! local NTFS workspace and controls writes to that vault. Each intent survives process
//! restart. File flushes alone do not guarantee namespace durability after power loss.

use super::{require_plain_streams, sha1_hex, RecoveryState};
use crate::lock::{file_identity_for_file, FileIdentity};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use sha2::Sha256;
use std::ffi::{c_void, OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::mem::{offset_of, size_of, zeroed};
use std::os::windows::{ffi::{OsStrExt, OsStringExt}, io::{AsRawHandle, FromRawHandle}};
use std::path::{Component, Path, Prefix};
use std::ptr::{addr_of_mut, null, null_mut};
use windows_sys::Win32::{
    Foundation::{RtlNtStatusToDosError, GENERIC_READ, GENERIC_WRITE, HANDLE, NTSTATUS, UNICODE_STRING},
    Storage::FileSystem::*,
    System::WindowsProgramming::DRIVE_FIXED,
};

const VAULT: &str = ".enpin-recovery";
const FORMAT: u32 = 1;
const MAX_INTENT_BYTES: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Identity {
    volume: u64,
    object: [u8; 16],
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    format: u32,
    operation: [u8; 16],
    workspace: Identity,
    vault: Identity,
    parent: Identity,
    source: Vec<String>,
    object: Identity,
    version: String,
}

impl Intent {
    fn id(&self) -> io::Result<String> {
        self.id_in_domain(b"enpin/windows-recoverable-remove/v1\0")
    }

    fn id_in_domain(&self, domain: &[u8]) -> io::Result<String> {
        let mut digest = Sha256::new();
        digest.update(domain);
        digest.update(serde_json::to_vec(self)?);
        Ok(format!("{:x}", digest.finalize()))
    }
}

#[cfg(test)]
struct PreparedRemoval {
    id: String,
    intent: Intent,
    workspace: Workspace,
    source: Source,
    file: File,
    _record: File,
}

#[cfg(test)]
impl PreparedRemoval {
    fn id(&self) -> &str {
        &self.id
    }

    fn remove(self) -> io::Result<()> {
        let payload = payload_name(&self.id);
        move_checked(
            &self.workspace,
            &self.source,
            &self.intent,
            &self.file,
            (&self.source.parent, self.source.name()),
            (&self.workspace.vault, &payload),
            |_| Ok(()),
        ).map_err(MoveError::into_io)
    }
}

#[cfg(test)]
fn prepare_remove(
    workspace_path: &Path,
    relative_source: &str,
    operation: [u8; 16],
    expected_version: &str,
) -> io::Result<PreparedRemoval> {
    let names = relative_source.split(['\\', '/']).map(str::to_owned).collect();
    let workspace = Workspace::open(workspace_path)?;
    let source = Source::bind(&workspace, names)?;
    let file = open_child(&source.parent, source.name(), GENERIC_READ | DELETE, FILE_SHARE_READ)?;
    let object = regular_identity(&file, source.name())?;
    if version(&file)? != expected_version {
        return Err(conflict("source version changed"));
    }
    let (id, intent, record) = persist_intent(&workspace, &source, object, operation, expected_version.to_owned())?;
    Ok(PreparedRemoval { id, intent, workspace, source, file, _record: record })
}

fn persist_intent(
    workspace: &Workspace,
    source: &Source,
    object: Identity,
    operation: [u8; 16],
    version: String,
) -> io::Result<(String, Intent, File)> {
    if object.volume != workspace.root().id.volume {
        return Err(conflict("source volume changed"));
    }
    let intent = Intent {
        format: FORMAT,
        operation,
        workspace: workspace.root().id,
        vault: workspace.vault.id,
        parent: source.parent.id,
        source: source.names.clone(),
        object,
        version,
    };
    let id = intent.id()?;
    require_absent(&workspace.vault, &payload_name(&id))?;
    workspace.validate(source)?;
    let bytes = serde_json::to_vec(&intent)?;
    if bytes.len() as u64 > MAX_INTENT_BYTES {
        return Err(invalid("recovery intent exceeds size limit"));
    }
    let mut record = open_nt(
        workspace.vault.file.as_raw_handle(),
        OsStr::new(&intent_name(&id)),
        GENERIC_WRITE,
        FILE_SHARE_READ,
        CREATE_NEW,
        WRITE_THROUGH,
    )?;
    record.write_all(&bytes).and_then(|()| record.sync_all()).map_err(|err| {
        io::Error::new(err.kind(), format!("recovery intent {id} was retained after a write error: {err}"))
    })?;
    Ok((id, intent, record))
}

pub(super) fn list_ids(workspace_path: &Path) -> io::Result<Vec<String>> {
    let workspace = Workspace::open(workspace_path)?;
    // The open directory chain pins the vault name on the normalized volume path.
    let vault = OsString::from_wide(&final_name(&workspace.vault.file)?);
    let mut ids = Vec::new();
    for entry in std::fs::read_dir(vault)? {
        let name = entry?.file_name();
        if let Some(id) = name.to_str().and_then(|name| {
            name.strip_suffix(".json").or_else(|| name.strip_suffix(".file"))
        }).filter(|id| lower_hex(id, 64)) {
            ids.push(id.to_owned());
        }
    }
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

pub(super) fn inspect(workspace_path: &Path, id: &str) -> io::Result<RecoveryState> {
    let (workspace, source, intent, _record) = open_intent(workspace_path, id)?;
    let payload = payload_name(id);
    let at_source = probe(&source.parent, source.name(), FILE_SHARE_READ)?;
    let in_vault = probe(&workspace.vault, &payload, FILE_SHARE_READ)?;
    let (file, name, state) = match (&at_source, &in_vault) {
        (Some(file), None) => (file, source.name(), RecoveryState::AtSource),
        (None, Some(file)) => (file, payload.as_str(), RecoveryState::InVault),
        _ => return Ok(RecoveryState::Conflict),
    };
    if regular_identity(file, name).ok() != Some(intent.object) || version(file)? != intent.version {
        return Ok(RecoveryState::Conflict);
    }
    workspace.validate(&source)?;
    Ok(state)
}

#[cfg(test)]
fn restore(workspace_path: &Path, id: &str) -> io::Result<()> {
    let (workspace, source, intent, _record) = open_intent(workspace_path, id)?;
    let payload = payload_name(id);
    let file = open_child(&workspace.vault, &payload, GENERIC_READ | DELETE, FILE_SHARE_READ)?;
    if regular_identity(&file, &payload)? != intent.object || version(&file)? != intent.version {
        return Err(conflict("quarantined object or version changed"));
    }
    move_checked(
        &workspace,
        &source,
        &intent,
        &file,
        (&workspace.vault, &payload),
        (&source.parent, source.name()),
        |_| Ok(()),
    ).map_err(MoveError::into_io)
}

fn open_intent(workspace_path: &Path, id: &str) -> io::Result<(Workspace, Source, Intent, File)> {
    if !lower_hex(id, 64) {
        return Err(invalid("invalid recovery ID"));
    }
    let workspace = Workspace::open(workspace_path)?;
    let name = intent_name(id);
    let record = open_child(&workspace.vault, &name, GENERIC_READ, FILE_SHARE_READ)?;
    regular_identity(&record, &name)?;
    let mut bytes = Vec::new();
    (&record).take(MAX_INTENT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_INTENT_BYTES {
        return Err(invalid("recovery intent exceeds size limit"));
    }
    let intent: Intent = serde_json::from_slice(&bytes)?;
    // Historical records bind the same fields under the original v1 domain.
    if intent.format != FORMAT || !lower_hex(&intent.version, 40)
        || (intent.id()? != id && intent.id_in_domain(b"pi-charset/windows-recoverable-remove/v1\0")? != id)
        || intent.workspace != workspace.root().id || intent.vault != workspace.vault.id
        || intent.object.volume != intent.workspace.volume
    {
        return Err(conflict("recovery intent binding mismatch"));
    }
    let source = Source::bind(&workspace, intent.source.clone())?;
    if intent.parent != source.parent.id {
        return Err(conflict("source directory binding changed"));
    }
    Ok((workspace, source, intent, record))
}

enum MoveError {
    Refused(io::Error),
    StreamGuard(String),
    Uncertain(io::Error),
}

#[cfg(test)]
impl MoveError {
    fn into_io(self) -> io::Error {
        match self {
            Self::Refused(err) | Self::Uncertain(err) => err,
            Self::StreamGuard(err) => io::Error::other(err),
        }
    }
}

fn move_checked(
    workspace: &Workspace,
    source: &Source,
    intent: &Intent,
    file: &File,
    from: (&Directory, &str),
    to: (&Directory, &str),
    check_streams: impl FnOnce(&File) -> Result<(), String>,
) -> Result<(), MoveError> {
    require_absent(to.0, to.1).map_err(MoveError::Refused)?;
    workspace.validate(source).map_err(MoveError::Refused)?;
    if regular_identity(file, from.1).map_err(MoveError::Refused)? != intent.object {
        return Err(MoveError::Refused(conflict("object binding changed before rename")));
    }
    check_streams(file).map_err(MoveError::StreamGuard)?;
    rename_no_replace(file, to.0, to.1).map_err(MoveError::Uncertain)?;
    let verify = || -> io::Result<()> {
        let landed = open_child(to.0, to.1, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_DELETE)?;
        if regular_identity(&landed, to.1)? != intent.object {
            return Err(conflict("destination identity mismatch"));
        }
        require_absent(from.0, from.1)?;
        workspace.validate(source)
    };
    verify().map_err(|err| MoveError::Uncertain(io::Error::new(err.kind(), format!(
        "rename returned success but verification failed; the intent and both names were left for inspection: {err}"
    ))))
}

fn require_absent(parent: &Directory, name: &str) -> io::Result<()> {
    match open_child(parent, name, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE) {
        Ok(_) => Err(io::Error::new(io::ErrorKind::AlreadyExists, "destination name is occupied")),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn probe(parent: &Directory, name: &str, share: u32) -> io::Result<Option<File>> {
    match open_child(parent, name, GENERIC_READ, share) {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub(super) struct Workspace {
    chain: Vec<Directory>,
    vault: Directory,
}

impl Workspace {
    pub(super) fn open(path: &Path) -> io::Result<Self> {
        let (chain, _) = open_directory_chain(path)?;
        if chain.len() == 1 {
            return Err(invalid("a volume root cannot be the recovery workspace"));
        }
        let name = if path.join(VAULT).try_exists()? { VAULT } else { ".pi-charset-recovery" };
        let vault = chain.last().unwrap().child(name)?;
        Ok(Self { chain, vault })
    }

    pub(super) fn bind_source(&self, path: &Path) -> io::Result<Source> {
        let leaf = path.file_name().and_then(OsStr::to_str)
            .ok_or_else(|| invalid("recovery requires a Unicode file name"))?;
        validate_leaf(leaf)?;
        let parent = path.parent().ok_or_else(|| invalid("recovery source has no parent directory"))?;
        let (mut chain, mut names) = open_directory_chain(parent)?;
        let root_index = chain.iter().position(|dir| dir.id == self.root().id)
            .ok_or_else(|| invalid("undo source is outside the configured recovery workspace"))?;
        let source_chain = chain.split_off(root_index + 1);
        let mut source_names = names.split_off(root_index);
        source_names.push(leaf.to_owned());
        Source::from_chain(self, source_names, source_chain)
    }

    pub(super) fn remove_created(
        &self,
        source: &Source,
        expected_bytes: &[u8],
        expected_identity: FileIdentity,
    ) -> Result<(), String> {
        let refuse = |err| format!("[RECOVERY_REFUSED; not_applied] {err}");
        let file = open_child(&source.parent, source.name(), GENERIC_READ | DELETE, FILE_SHARE_READ)
            .map_err(refuse)?;
        let object = regular_identity(&file, source.name()).map_err(refuse)?;
        if file_identity_for_file(&file) != Some(expected_identity) {
            return Err("[STALE_PLAN; not_applied] File identity changed before recovery.".into());
        }
        let mut current = Vec::with_capacity(expected_bytes.len());
        (&file).take(expected_bytes.len() as u64 + 1).read_to_end(&mut current).map_err(refuse)?;
        if current != expected_bytes {
            return Err("[STALE_PLAN; not_applied] File contents changed before recovery.".into());
        }
        require_plain_streams(&file)?;
        let operation = new_operation_id().map_err(refuse)?;
        let (id, intent, _record) = persist_intent(
            self, source, object, operation, sha1_hex(expected_bytes),
        ).map_err(refuse)?;

        let payload = payload_name(&id);
        move_checked(
            self, source, &intent, &file,
            (&source.parent, source.name()),
            (&self.vault, &payload),
            require_plain_streams,
        ).map_err(|err| match err {
            MoveError::Refused(err) => format!("[RECOVERY_REFUSED; not_applied] Recovery {id}: {err}"),
            MoveError::StreamGuard(err) => format!("{err} Recovery {id} was retained."),
            MoveError::Uncertain(err) => format!("[ROLLBACK_FAILED; uncertain] Recovery {id}: {err}"),
        })
    }

    fn root(&self) -> &Directory {
        self.chain.last().unwrap()
    }

    fn validate(&self, source: &Source) -> io::Result<()> {
        for dir in self.chain.iter().chain([&self.vault, &source.parent]).chain(&source.chain) {
            if directory_identity(&dir.file)? != dir.id {
                return Err(conflict("directory binding changed"));
            }
        }
        Ok(())
    }
}

pub(super) struct Source {
    names: Vec<String>,
    chain: Vec<Directory>,
    parent: Directory,
}

impl Source {
    fn bind(workspace: &Workspace, names: Vec<String>) -> io::Result<Self> {
        let (_, parents) = names.split_last().ok_or_else(|| invalid("empty source path"))?;
        for name in &names {
            validate_leaf(name)?;
        }
        let mut chain = Vec::new();
        let mut dir = workspace.root();
        for name in parents {
            chain.push(dir.child(name)?);
            dir = chain.last().unwrap();
        }
        Self::from_chain(workspace, names, chain)
    }

    fn from_chain(workspace: &Workspace, names: Vec<String>, mut chain: Vec<Directory>) -> io::Result<Self> {
        if chain.iter().any(|dir| dir.id == workspace.vault.id) {
            return Err(invalid("source cannot be inside the recovery vault"));
        }
        let parent = match chain.pop() {
            Some(parent) => parent,
            None => Directory { file: workspace.root().file.try_clone()?, id: workspace.root().id },
        };
        Ok(Self { names, chain, parent })
    }

    fn name(&self) -> &str {
        self.names.last().unwrap()
    }
}

fn open_directory_chain(path: &Path) -> io::Result<(Vec<Directory>, Vec<String>)> {
    let mut components = path.components();
    let drive = match components.next() {
        Some(Component::Prefix(p)) => match p.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
            _ => return Err(invalid("recovery requires a local drive path")),
        },
        _ => return Err(invalid("recovery requires an absolute path")),
    };
    if components.next() != Some(Component::RootDir) {
        return Err(invalid("recovery requires an absolute path"));
    }
    let dos_root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    if unsafe { GetDriveTypeW(dos_root.as_ptr()) } != DRIVE_FIXED {
        return Err(invalid("recovery requires a fixed local drive"));
    }

    let nt_root = format!(r"\??\{}:\", char::from(drive));
    let root = Directory::open(null_mut(), OsStr::new(&nt_root))?;
    require_ntfs_root(&root.file)?;
    let mut chain = vec![root];
    let mut names = Vec::new();
    for component in components {
        let Component::Normal(name) = component else {
            return Err(invalid("invalid directory component"));
        };
        let name = name.to_str().ok_or_else(|| invalid("directory component is not Unicode"))?;
        validate_leaf(name)?;
        let parent = chain.last().unwrap();
        chain.push(parent.child(name)?);
        names.push(name.to_owned());
    }
    Ok((chain, names))
}

#[link(name = "advapi32")]
extern "system" {
    #[link_name = "SystemFunction036"]
    fn rtl_gen_random(buffer: *mut c_void, length: u32) -> u8;
}

fn new_operation_id() -> io::Result<[u8; 16]> {
    let mut operation = [0u8; 16];
    if unsafe { rtl_gen_random(operation.as_mut_ptr().cast(), operation.len() as u32) } == 0 {
        return Err(io::Error::other("cannot generate a recovery operation ID"));
    }
    Ok(operation)
}

struct Directory {
    file: File,
    id: Identity,
}

impl Directory {
    fn open(parent: HANDLE, name: &OsStr) -> io::Result<Self> {
        let file = open_nt(parent, name, FILE_TRAVERSE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING_NT, 0)?;
        let id = directory_identity(&file)?;
        Ok(Self { file, id })
    }

    fn child(&self, name: &str) -> io::Result<Self> {
        let child = Self::open(self.file.as_raw_handle(), OsStr::new(name))?;
        if child.id.volume != self.id.volume {
            return Err(conflict("directory is on another volume"));
        }
        Ok(child)
    }
}

fn file_info(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

fn identity(file: &File) -> io::Result<Identity> {
    let mut info: FILE_ID_INFO = unsafe { zeroed() };
    if unsafe {
        GetFileInformationByHandleEx(file.as_raw_handle(), FileIdInfo, addr_of_mut!(info).cast(), size_of::<FILE_ID_INFO>() as u32)
    } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Identity { volume: info.VolumeSerialNumber, object: info.FileId.Identifier })
}

fn directory_identity(file: &File) -> io::Result<Identity> {
    let attrs = file_info(file)?.dwFileAttributes;
    if attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != FILE_ATTRIBUTE_DIRECTORY {
        return Err(conflict("directory is missing or is a reparse point"));
    }
    identity(file)
}

fn regular_identity(file: &File, name: &str) -> io::Result<Identity> {
    let info = file_info(file)?;
    let forbidden = FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_READONLY;
    if info.dwFileAttributes & forbidden != 0 || info.nNumberOfLinks != 1 {
        return Err(conflict("file must be writable, regular, and have one link"));
    }
    let path = final_name(file)?;
    if !path.rsplit(|&word| word == b'\\' as u16).next().unwrap().iter().copied().eq(name.encode_utf16()) {
        return Err(conflict("file name is an alias or has changed"));
    }
    identity(file)
}

fn final_name(file: &File) -> io::Result<Vec<u16>> {
    let mut name = vec![0u16; 512];
    loop {
        let count = unsafe {
            GetFinalPathNameByHandleW(file.as_raw_handle(), name.as_mut_ptr(), name.len() as u32, VOLUME_NAME_GUID)
        } as usize;
        if count == 0 {
            return Err(io::Error::last_os_error());
        }
        if count < name.len() {
            name.truncate(count);
            return Ok(name);
        }
        if count > 32768 || count == name.len() {
            return Err(invalid("invalid normalized Windows path length"));
        }
        name.resize(count, 0);
    }
}

fn require_ntfs_root(file: &File) -> io::Result<()> {
    let root = String::from_utf16(&final_name(file)?).map_err(|_| invalid("invalid volume root name"))?;
    if !root.starts_with(r"\\?\Volume{") || !root.ends_with("}\\") || root.matches('\\').count() != 4 {
        return Err(invalid("workspace must be anchored at a local volume root"));
    }
    let mut fs = [0u16; 16];
    if unsafe {
        GetVolumeInformationByHandleW(file.as_raw_handle(), null_mut(), 0, null_mut(), null_mut(), null_mut(), fs.as_mut_ptr(), fs.len() as u32)
    } == 0 {
        return Err(io::Error::last_os_error());
    }
    if !fs.starts_with(&[78, 84, 70, 83, 0]) {
        return Err(invalid("recovery requires NTFS"));
    }
    Ok(())
}

fn version(mut file: &File) -> io::Result<String> {
    let mut digest = Sha1::new();
    io::copy(&mut file, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

fn validate_leaf(name: &str) -> io::Result<()> {
    if name.is_empty() || name.ends_with([' ', '.']) || name.encode_utf16().count() > 255
        || name.chars().any(|c| c < ' ' || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return Err(invalid("invalid recovery path component"));
    }
    Ok(())
}

fn lower_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn intent_name(id: &str) -> String {
    format!("{id}.json")
}

fn payload_name(id: &str) -> String {
    format!("{id}.file")
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn conflict(message: &str) -> io::Error {
    io::Error::other(message)
}

fn open_child(parent: &Directory, name: &str, access: u32, share: u32) -> io::Result<File> {
    open_nt(parent.file.as_raw_handle(), OsStr::new(name), access, share, OPEN_EXISTING_NT, 0)
}

// The native calls open and rename files relative to directory handles.
#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root: HANDLE,
    name: *mut UNICODE_STRING,
    attributes: u32,
    security: *const c_void,
    quality_of_service: *const c_void,
}

#[repr(C)]
struct IoStatusBlock {
    status_or_pointer: usize,
    information: usize,
}

#[repr(C)]
struct FileRenameInformation {
    replace_if_exists: u8,
    root_directory: HANDLE,
    file_name_length: u32,
    file_name: [u16; 1],
}

#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        handle: *mut HANDLE,
        access: u32,
        attributes: *const ObjectAttributes,
        status: *mut IoStatusBlock,
        allocation: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: *const c_void,
        ea_length: u32,
    ) -> NTSTATUS;
    fn NtSetInformationFile(
        handle: HANDLE,
        status: *mut IoStatusBlock,
        information: *const c_void,
        length: u32,
        class: u32,
    ) -> NTSTATUS;
}

const FILE_RENAME_INFORMATION_CLASS: u32 = 10;
const OPEN_EXISTING_NT: u32 = 1;
const CREATE_NEW: u32 = 2;
const WRITE_THROUGH: u32 = 2;
const SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const CASE_INSENSITIVE: u32 = 0x40;
const DONT_REPARSE: u32 = 0x1000;

fn open_nt(parent: HANDLE, name: &OsStr, access: u32, share: u32, disposition: u32, options: u32) -> io::Result<File> {
    let mut wide: Vec<u16> = name.encode_wide().collect();
    let length = u16::try_from(wide.len() * 2).map_err(|_| invalid("native path is too long"))?;
    let mut name = UNICODE_STRING { Length: length, MaximumLength: length, Buffer: wide.as_mut_ptr() };
    let attributes = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root: parent,
        name: &mut name,
        attributes: CASE_INSENSITIVE | if parent.is_null() { 0 } else { DONT_REPARSE },
        security: null(),
        quality_of_service: null(),
    };
    let mut status = IoStatusBlock { status_or_pointer: 0, information: 0 };
    let mut handle = null_mut();
    let result = unsafe {
        NtCreateFile(&mut handle, access | SYNCHRONIZE, &attributes, &mut status, null(),
            FILE_ATTRIBUTE_NORMAL, share, disposition, options | SYNCHRONOUS_IO_NONALERT | OPEN_REPARSE_POINT,
            null(), 0)
    };
    if result < 0 {
        return Err(io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(result) } as i32));
    }
    Ok(unsafe { File::from_raw_handle(handle) })
}

fn rename_no_replace(file: &File, parent: &Directory, name: &str) -> io::Result<()> {
    let wide: Vec<u16> = name.encode_utf16().collect();
    let bytes = wide.len() * 2;
    let size = size_of::<FileRenameInformation>() + bytes;
    let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
    let buffer = storage.as_mut_ptr().cast::<u8>();
    let info = buffer.cast::<FileRenameInformation>();
    let mut status = IoStatusBlock { status_or_pointer: 0, information: 0 };
    // The zeroed buffer supplies ReplaceIfExists = FALSE and terminates the UTF-16 tail.
    let result = unsafe {
        (*info).root_directory = parent.file.as_raw_handle();
        (*info).file_name_length = bytes as u32;
        let tail = buffer.add(offset_of!(FileRenameInformation, file_name)).cast::<u16>();
        std::ptr::copy_nonoverlapping(wide.as_ptr(), tail, wide.len());
        NtSetInformationFile(
            file.as_raw_handle(),
            &mut status,
            info.cast(),
            size as u32,
            FILE_RENAME_INFORMATION_CLASS,
        )
    };
    if result < 0 {
        return Err(io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(result) } as i32));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    struct Fixture {
        root: tempfile::TempDir,
        source: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir(root.path().join(VAULT)).unwrap();
            fs::create_dir(root.path().join("nested")).unwrap();
            let source = root.path().join("nested").join("电机.c");
            fs::write(&source, b"original").unwrap();
            Self { root, source }
        }

        fn root(&self) -> &Path {
            self.root.path()
        }

        fn vault(&self, name: &str) -> PathBuf {
            self.root().join(VAULT).join(name)
        }

        fn prepare(&self) -> PreparedRemoval {
            prepare_remove(self.root(), "nested/电机.c", [7; 16], &super::super::sha1_hex(b"original")).unwrap()
        }

        fn removed(&self) -> String {
            let removal = self.prepare();
            let id = removal.id().to_owned();
            removal.remove().unwrap();
            id
        }
    }

    fn stream(path: &Path, name: &str) -> PathBuf {
        let mut stream = path.as_os_str().to_os_string();
        stream.push(":");
        stream.push(name);
        PathBuf::from(stream)
    }

    #[test]
    fn configured_create_undo_runtime() {
        use super::super::{inspect_recovery, list_recovery_ids, CharsetStore, UndoTestPoint, RECOVERY_ROOT_ENV};
        use std::process::Command;

        const CASE: &str = "ENPIN_TEST_CONFIGURED_UNDO_CASE";
        const ROOT: &str = "ENPIN_TEST_CONFIGURED_UNDO_ROOT";
        const BODY: &[u8] = b"created\n";
        if let Some(case) = std::env::var_os(CASE) {
            let case = case.to_str().unwrap();
            let root = PathBuf::from(std::env::var_os(ROOT).unwrap());
            let workspace = root.join("workspace");
            let outside = root.join("outside.c");
            let source = match case {
                "vault_target" => workspace.join(VAULT).join("created.c"),
                _ => workspace.join("nested").join("created.c"),
            };
            let store = CharsetStore::new();
            let patch = match case {
                "outside_batch" => "*** Begin Patch\n*** Add File: outside.c\n+created\n*** Add File: workspace/nested/created.c\n+created\n*** End Patch",
                "vault_target" => "*** Begin Patch\n*** Add File: workspace/.enpin-recovery/created.c\n+created\n*** End Patch",
                _ => "*** Begin Patch\n*** Add File: workspace/nested/created.c\n+created\n*** End Patch",
            };
            crate::edit::execute_apply_patch(&store, &root, patch, None, None).unwrap();
            assert_eq!(fs::read(&source).unwrap(), BODY);

            if matches!(case, "default" | "quarantine") {
                let original = identity(&File::open(&source).unwrap()).unwrap();
                assert_eq!(store.undo_last(None, &root, true).unwrap()[0].action, "removed");
                assert_eq!(fs::read(&source).unwrap(), BODY);
                assert!(list_recovery_ids(&workspace).unwrap().is_empty());

                assert_eq!(store.undo_last(None, &root, false).unwrap()[0].action, "removed");
                assert!(!source.exists());
                assert!(store.undo_last(None, &root, false).unwrap_err().starts_with("[NOT_FOUND;"));
                if case == "quarantine" {
                    let ids = list_recovery_ids(&workspace).unwrap();
                    assert_eq!(ids.len(), 1);
                    let payload = workspace.join(VAULT).join(payload_name(&ids[0]));
                    assert_eq!(identity(&File::open(&payload).unwrap()).unwrap(), original);
                    assert_eq!(fs::read(payload).unwrap(), BODY);
                } else {
                    assert!(list_recovery_ids(&workspace).unwrap().is_empty());
                }
                return;
            }

            let expected = match case {
                "invalid" | "missing_vault" => "[RECOVERY_CONFIG_INVALID; not_applied]",
                "outside_batch" | "vault_target" => "[RECOVERY_REFUSED; not_applied]",
                "streams" => {
                    fs::write(stream(&source, "empty"), []).unwrap();
                    "[NAMED_STREAMS_UNDO_RESTORE_REFUSED; not_applied]"
                }
                "late_stream" => "[NAMED_STREAMS_REFUSED; not_applied]",
                "hardlink" => {
                    fs::hard_link(&source, root.join("alias.c")).unwrap();
                    "[UNSUPPORTED_FILE; not_applied]"
                }
                "replaced" => "[STALE_PLAN; not_applied]",
                "uncertain" => "[ROLLBACK_FAILED; uncertain]",
                _ => panic!("unexpected test case"),
            };

            let mut receipt = None;
            let error = store.undo_last_inner(None, &root, false, &mut receipt, |point| {
                if point == UndoTestPoint::BeforeStep(0) {
                    if case == "replaced" {
                        fs::rename(&source, root.join("original.c")).unwrap();
                        fs::write(&source, BODY).unwrap();
                    }
                    if case == "late_stream" {
                        fs::write(stream(&source, "late"), b"preserved").unwrap();
                    }
                }
                if case == "uncertain" && point == UndoTestPoint::BeforeRemoveVerification(0) {
                    return Err("[ROLLBACK_FAILED; uncertain] Test-only loss of removal verification.".into());
                }
                Ok(())
            }).unwrap_err();
            assert!(error.starts_with(expected), "{case}: {error}");
            let remaining = store.select_undo_records(None, &root).unwrap();
            assert_eq!(remaining.len(), if case == "outside_batch" { 2 } else { 1 });
            if case == "uncertain" {
                let receipt = receipt.unwrap();
                assert!(receipt.completed.is_empty());
                assert!(receipt.failed_operation_may_have_mutated);
                assert_eq!(receipt.remaining_ids, [remaining[0].id()]);
                assert!(!source.exists());
            } else {
                assert!(receipt.is_none());
                assert_eq!(fs::read(&source).unwrap(), BODY);
                if case == "outside_batch" {
                    assert_eq!(fs::read(outside).unwrap(), BODY);
                }
                if case == "late_stream" {
                    assert_eq!(fs::read(stream(&source, "late")).unwrap(), b"preserved");
                }
            }
            return;
        }

        for case in [
            "default", "quarantine", "invalid", "missing_vault", "outside_batch",
            "vault_target", "streams", "late_stream", "hardlink", "replaced", "uncertain",
        ] {
            let root = tempfile::tempdir().unwrap();
            let workspace = root.path().join("workspace");
            fs::create_dir_all(workspace.join("nested")).unwrap();
            if case != "missing_vault" {
                fs::create_dir(workspace.join(VAULT)).unwrap();
            }
            let mut command = Command::new(std::env::current_exe().unwrap());
            command.args(["--exact", "store::recovery::tests::configured_create_undo_runtime"])
                .env(CASE, case).env(ROOT, root.path());
            match case {
                "default" => { command.env_remove(RECOVERY_ROOT_ENV); }
                "invalid" => { command.env(RECOVERY_ROOT_ENV, "relative"); }
                "quarantine" => { command.env(RECOVERY_ROOT_ENV, fs::canonicalize(&workspace).unwrap()); }
                _ => { command.env(RECOVERY_ROOT_ENV, &workspace); }
            }
            let result = command.output().unwrap();
            assert!(result.status.success(), "{case}: {}", String::from_utf8_lossy(&result.stdout));
            if matches!(case, "quarantine" | "uncertain") {
                let ids = list_recovery_ids(&workspace).unwrap();
                assert_eq!(ids.len(), 1);
                let record = workspace.join(VAULT).join(intent_name(&ids[0]));
                let before = fs::read(&record).unwrap();
                assert_eq!(inspect_recovery(&workspace, &ids[0]).unwrap(), RecoveryState::InVault);
                assert_eq!(fs::read(&record).unwrap(), before);
                assert_eq!(fs::read(workspace.join(VAULT).join(payload_name(&ids[0]))).unwrap(), BODY);
            } else if case != "missing_vault" {
                assert!(list_recovery_ids(&workspace).unwrap().is_empty());
            }
        }
    }

    #[test]
    fn recovery_process_exit() {
        const CHILD: &str = "ENPIN_TEST_RECOVERY_CHILD_ROOT";
        if let Some(root) = std::env::var_os(CHILD) {
            let root = PathBuf::from(root);
            let removal = prepare_remove(&root, "nested/电机.c", [7; 16],
                &super::super::sha1_hex(b"original")).unwrap();
            if root.join("move-first").exists() {
                removal.remove().unwrap();
            }
            // Skip all Rust destructors, including any cleanup of pending work.
            std::process::exit(73);
        }
        for moved in [false, true] {
            let f = Fixture::new();
            fs::write(stream(&f.source, "note"), b"kept").unwrap();
            fs::write(stream(&f.source, "empty"), []).unwrap();
            let original = identity(&File::open(&f.source).unwrap()).unwrap();
            if moved {
                fs::write(f.root().join("move-first"), []).unwrap();
            }
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "store::recovery::tests::recovery_process_exit"])
                .env(CHILD, f.root()).status().unwrap();
            assert_eq!(status.code(), Some(73));
            let ids = list_ids(f.root()).unwrap();
            assert_eq!(ids.len(), 1);
            let id = &ids[0];
            let expected = if moved { RecoveryState::InVault } else { RecoveryState::AtSource };
            assert_eq!(inspect(f.root(), id).unwrap(), expected);
            if moved {
                assert!(!f.source.exists());
                fs::write(&f.source, b"successor").unwrap();
                assert_eq!(inspect(f.root(), id).unwrap(), RecoveryState::Conflict);
                assert!(restore(f.root(), id).is_err());
                assert_eq!(fs::read(&f.source).unwrap(), b"successor");
            }
            let kept = if moved { f.vault(&payload_name(id)) } else { f.source.clone() };
            assert_eq!(identity(&File::open(&kept).unwrap()).unwrap(), original);
            assert_eq!(fs::read(&kept).unwrap(), b"original");
            assert_eq!(fs::read(stream(&kept, "note")).unwrap(), b"kept");
            assert_eq!(fs::read(stream(&kept, "empty")).unwrap(), b"");
        }
    }

    #[test]
    fn round_trip_preserves_identity_and_nonempty_and_empty_named_streams() {
        let f = Fixture::new();
        fs::write(stream(&f.source, "注"), b"kept").unwrap();
        fs::write(stream(&f.source, "empty"), []).unwrap();

        let removal = f.prepare();
        let object = removal.intent.object;
        let id = removal.id().to_owned();
        let record = f.vault(&intent_name(&id));
        assert!(record.exists());
        removal.remove().unwrap();
        assert!(!f.source.exists());
        let payload = f.vault(&payload_name(&id));
        assert_eq!(identity(&File::open(&payload).unwrap()).unwrap(), object);
        assert_eq!(fs::read(stream(&payload, "注")).unwrap(), b"kept");
        assert_eq!(fs::read(stream(&payload, "empty")).unwrap(), b"");

        let before = fs::read(&record).unwrap();
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::InVault);
        assert!(!f.source.exists());
        assert_eq!(fs::read(&record).unwrap(), before);

        restore(f.root(), &id).unwrap();
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::AtSource);
        assert_eq!(identity(&File::open(&f.source).unwrap()).unwrap(), object);
        assert_eq!(fs::read(&f.source).unwrap(), b"original");
        assert_eq!(fs::read(stream(&f.source, "注")).unwrap(), b"kept");
        assert_eq!(fs::read(stream(&f.source, "empty")).unwrap(), b"");
        assert!(!payload.exists());
        assert_eq!(fs::read(record).unwrap(), before);
    }

    #[test]
    fn abandoned_intent_is_read_only_on_reopen_and_operation_cannot_be_reissued() {
        let f = Fixture::new();
        let prepared = f.prepare();
        let id = prepared.id().to_owned();
        drop(prepared);
        let record = f.vault(&intent_name(&id));
        let before = fs::read(&record).unwrap();
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::AtSource);
        assert!(restore(f.root(), &id).is_err());
        let again = prepare_remove(f.root(), "nested/电机.c", [7; 16], &super::super::sha1_hex(b"original"));
        assert_eq!(again.err().unwrap().kind(), io::ErrorKind::AlreadyExists);
        let different = prepare_remove(f.root(), "nested/电机.c", [8; 16], &super::super::sha1_hex(b"original")).unwrap();
        assert_ne!(different.id(), id);
        assert_eq!(fs::read(record).unwrap(), before);
        assert_eq!(fs::read(&f.source).unwrap(), b"original");
    }

    #[test]
    fn occupied_destination_preserves_both_objects_and_intent() {
        let f = Fixture::new();
        let prepared = f.prepare();
        let id = prepared.id().to_owned();
        let payload_name = payload_name(&id);
        let payload = f.vault(&payload_name);
        fs::write(&payload, b"external").unwrap();

        // Exercise the kernel collision check even when the preflight cannot see a late arrival.
        let collision = rename_no_replace(&prepared.file, &prepared.workspace.vault, &payload_name).unwrap_err();
        assert_eq!(collision.kind(), io::ErrorKind::AlreadyExists);
        assert!(prepared.remove().is_err());
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::Conflict);
        assert_eq!(fs::read(&payload).unwrap(), b"external");
        assert_eq!(fs::read(&f.source).unwrap(), b"original");

        fs::remove_file(&payload).unwrap();
        let id = prepare_remove(f.root(), "nested/电机.c", [8; 16], &super::super::sha1_hex(b"original")).unwrap();
        let payload = f.vault(&self::payload_name(id.id()));
        let record = f.vault(&intent_name(id.id()));
        let recovery_id = id.id().to_owned();
        id.remove().unwrap();
        fs::write(&f.source, b"new occupant").unwrap();
        assert!(restore(f.root(), &recovery_id).is_err());
        assert_eq!(inspect(f.root(), &recovery_id).unwrap(), RecoveryState::Conflict);
        assert_eq!(fs::read(&f.source).unwrap(), b"new occupant");
        assert_eq!(fs::read(payload).unwrap(), b"original");
        assert!(record.exists());
    }

    #[test]
    fn same_object_conflicts_preserve_both_links() {
        let f = Fixture::new();
        let alias = f.root().join("hardlink");
        fs::hard_link(&f.source, &alias).unwrap();
        assert!(prepare_remove(f.root(), "nested/电机.c", [7; 16], &super::super::sha1_hex(b"original")).is_err());
        assert_eq!(fs::read(&alias).unwrap(), b"original");
        fs::remove_file(&alias).unwrap();

        let id = f.removed();
        let payload = f.vault(&payload_name(&id));
        fs::hard_link(&payload, &f.source).unwrap();
        assert!(restore(f.root(), &id).is_err());
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::Conflict);
        assert_eq!(fs::read(&f.source).unwrap(), b"original");
        assert_eq!(fs::read(&payload).unwrap(), b"original");
    }

    #[test]
    fn stale_version_and_equal_bytes_replacement_cannot_be_applied() {
        let f = Fixture::new();
        assert!(prepare_remove(f.root(), "nested/电机.c", [7; 16], &super::super::sha1_hex(b"stale")).is_err());
        assert_eq!(fs::read_dir(f.vault("")).unwrap().count(), 0);
        let id = f.removed();
        let payload = f.vault(&payload_name(&id));
        fs::write(&payload, b"changed").unwrap();
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::Conflict);
        assert!(restore(f.root(), &id).is_err());
        assert_eq!(fs::read(&payload).unwrap(), b"changed");

        let original = f.vault("original.file");
        fs::rename(&payload, &original).unwrap();
        fs::write(&payload, b"original").unwrap();
        assert_eq!(inspect(f.root(), &id).unwrap(), RecoveryState::Conflict);
        assert!(restore(f.root(), &id).is_err());
        assert_eq!(fs::read(&payload).unwrap(), b"original");
        assert_eq!(fs::read(&original).unwrap(), b"changed");
        assert!(!f.source.exists());
    }

    #[test]
    fn workspace_and_directory_rebindings_are_refused() {
        let f = Fixture::new();
        let id = f.removed();
        let displaced = f.root().join("displaced");
        let parent = f.source.parent().unwrap();
        fs::rename(parent, &displaced).unwrap();
        fs::create_dir(parent).unwrap();
        assert!(inspect(f.root(), &id).is_err());
        assert!(restore(f.root(), &id).is_err());
        assert!(!f.source.exists());

        let record = intent_name(&id);
        let other = Fixture::new();
        fs::copy(f.vault(&record), other.vault(&record)).unwrap();
        assert!(inspect(other.root(), &id).is_err());
        assert!(restore(other.root(), &id).is_err());

        let old_vault = f.root().join("old-vault");
        fs::rename(f.vault(""), &old_vault).unwrap();
        fs::create_dir(f.vault("")).unwrap();
        fs::copy(old_vault.join(&record), f.vault(&record)).unwrap();
        assert!(inspect(f.root(), &id).is_err());
        assert!(restore(f.root(), &id).is_err());
        assert_eq!(fs::read(old_vault.join(payload_name(&id))).unwrap(), b"original");
    }

    #[test]
    fn malformed_intent_and_unsafe_paths_leave_objects_in_place() {
        let f = Fixture::new();
        for name in ["../nested/电机.c", "nested/电机.c:stream", ".enpin-recovery/file"] {
            assert!(prepare_remove(f.root(), name, [7; 16], &super::super::sha1_hex(b"original")).is_err());
        }
        let id = f.removed();
        let path = f.vault(&intent_name(&id));
        let mut edited: Intent = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        edited.operation[0] ^= 1;
        fs::write(&path, serde_json::to_vec(&edited).unwrap()).unwrap();
        assert!(inspect(f.root(), &id).is_err());
        assert!(restore(f.root(), &id).is_err());

        fs::write(&path, b"{").unwrap();
        assert_eq!(list_ids(f.root()).unwrap(), [id.clone()]);
        assert!(inspect(f.root(), &id).is_err());
        assert!(restore(f.root(), &id).is_err());
        fs::remove_file(&path).unwrap();
        assert_eq!(list_ids(f.root()).unwrap(), [id.clone()]);
        assert!(inspect(f.root(), &id).is_err());
        assert_eq!(fs::read(f.vault(&payload_name(&id))).unwrap(), b"original");
        assert!(!f.source.exists());
    }
}
