use crate::config::DurabilityMode;
use std::fs::File;
#[cfg(not(windows))]
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::Path;

#[cfg(windows)]
use std::os::windows::{
    ffi::OsStrExt,
    io::{AsRawHandle, FromRawHandle},
};
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{
        ERROR_INVALID_FUNCTION, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, GENERIC_READ,
        GENERIC_WRITE, INVALID_HANDLE_VALUE,
    },
    Storage::FileSystem::*,
};

#[cfg(windows)]
const FILE_RENAME_FLAG_REPLACE_IF_EXISTS: u32 = 0x0000_0001;
#[cfg(windows)]
const FILE_RENAME_FLAG_POSIX_SEMANTICS: u32 = 0x0000_0002;

pub(crate) struct StagedFile {
    pub(super) file: File,
    #[cfg(not(windows))]
    path: std::path::PathBuf,
    pub(super) preserve: bool,
    #[allow(dead_code)]
    pub(super) strict_durability: bool,
}

impl StagedFile {
    #[allow(dead_code)]
    pub(super) fn create(path: &Path, bytes: &[u8]) -> io::Result<Self> {
        Self::create_with_durability(path, bytes, DurabilityMode::from_env_default())
    }

    pub(super) fn create_with_durability(
        path: &Path,
        bytes: &[u8],
        durability: DurabilityMode,
    ) -> io::Result<Self> {
        let strict = durability.is_strict();
        #[cfg(windows)]
        let writer = {
            // Strict mode flushes explicitly. Write-through mode requests synchronous writes.
            let mut stack_wide = [0u16; 512];
            let mut heap_wide: Vec<u16> = Vec::new();
            let mut len = 0usize;
            for u in path.as_os_str().encode_wide() {
                if u == 0 {
                    return Err(io::Error::from(io::ErrorKind::InvalidInput));
                }
                if heap_wide.is_empty() && len + 1 < stack_wide.len() {
                    stack_wide[len] = u;
                    len += 1;
                } else {
                    if heap_wide.is_empty() {
                        heap_wide.extend_from_slice(&stack_wide[..len]);
                    }
                    heap_wide.push(u);
                    len += 1;
                }
            }
            let ptr = if heap_wide.is_empty() {
                stack_wide[len] = 0;
                stack_wide.as_ptr()
            } else {
                heap_wide.push(0);
                heap_wide.as_ptr()
            };
            let flags = if strict { FILE_ATTRIBUTE_NORMAL } else { FILE_FLAG_WRITE_THROUGH };
            let handle = unsafe {
                CreateFileW(
                    ptr,
                    GENERIC_READ | GENERIC_WRITE | DELETE,
                    FILE_SHARE_READ,
                    std::ptr::null(),
                    CREATE_NEW,
                    flags,
                    std::ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE || handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            unsafe { File::from_raw_handle(handle as _) }
        };
        #[cfg(not(windows))]
        let writer = {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            opts.open(path)?
        };
        let stage = Self {
            file: writer,
            #[cfg(not(windows))]
            path: path.to_owned(),
            preserve: false,
            strict_durability: strict,
        };
        let mut writer = &stage.file;
        writer.write_all(bytes)?;
        #[cfg(windows)]
        if strict {
            writer.sync_all()?;
        }
        #[cfg(not(windows))]
        {
            if strict {
                writer.sync_all()?;
            } else {
                writer.sync_data()?;
            }
        }
        Ok(stage)
    }

    pub(super) fn commit(&mut self, dest: &Path, replace: bool) -> io::Result<()> {
        #[cfg(windows)]
        self.rename(dest, replace)?;
        #[cfg(unix)]
        if !self.owns_name() {
            self.preserve = true;
            return Err(io::Error::other("Staging identity changed"));
        }
        #[cfg(target_os = "linux")]
        if replace {
            std::fs::rename(&self.path, dest)?;
        } else {
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            let from = CString::new(self.path.as_os_str().as_bytes())?;
            let to = CString::new(dest.as_os_str().as_bytes())?;
            // Fail closed when the kernel or filesystem cannot enforce no-replace.
            let result = unsafe {
                libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, from.as_ptr(),
                    libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE)
            };
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        #[cfg(target_os = "macos")]
        if replace {
            std::fs::rename(&self.path, dest)?;
        } else {
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            let from = CString::new(self.path.as_os_str().as_bytes())?;
            let to = CString::new(dest.as_os_str().as_bytes())?;
            // RENAME_EXCL fails with EEXIST instead of clobbering a destination created after pre-flight.
            let rc = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
            if rc != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        #[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
        if replace {
            std::fs::rename(&self.path, dest)?;
        } else {
            // No atomic no-replace rename syscall: hard_link fails with EEXIST when `dest` exists.
            // Once the link exists the commit is durable, so a failed stage-name cleanup must not
            // report the write as failed; `Drop` skips the name because the inode then has two links.
            std::fs::hard_link(&self.path, dest)?;
            let _ = std::fs::remove_file(&self.path);
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = replace;
            std::fs::rename(&self.path, dest)?;
        }

        self.preserve = true;
        Ok(())
    }

    #[cfg(unix)]
    fn owns_name(&self) -> bool {
        use std::os::unix::fs::MetadataExt;
        let (Ok(pin), Ok(name)) = (self.file.metadata(), std::fs::symlink_metadata(&self.path)) else {
            return false;
        };
        name.is_file() && name.nlink() == 1 && pin.dev() == name.dev() && pin.ino() == name.ino()
    }

    #[cfg(windows)]
    fn rename(&self, dest: &Path, replace: bool) -> io::Result<()> {
        let owned_abs;
        let target: &Path = if dest.is_absolute() {
            dest
        } else {
            owned_abs = std::path::absolute(dest)?;
            &owned_abs
        };
        let mut name_stack = [0u16; 512];
        let mut name_heap: Vec<u16> = Vec::new();
        let mut name_len = 0usize;
        for u in target.as_os_str().encode_wide() {
            if u == 0 {
                return Err(io::Error::from(io::ErrorKind::InvalidInput));
            }
            if name_heap.is_empty() && name_len < name_stack.len() {
                name_stack[name_len] = u;
                name_len += 1;
            } else {
                if name_heap.is_empty() {
                    name_heap.extend_from_slice(&name_stack[..name_len]);
                }
                name_heap.push(u);
                name_len += 1;
            }
        }
        if name_len > 32767 {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let name_slice: &[u16] = if name_heap.is_empty() { &name_stack[..name_len] } else { &name_heap };
        let bytes = name_len * 2;
        let info_size = std::mem::size_of::<FILE_RENAME_INFO>() + bytes;
        let words = info_size.div_ceil(std::mem::size_of::<usize>());
        let mut stack_storage = [0usize; 144];
        let mut heap_storage: Vec<usize> = Vec::new();
        let info_ptr: *mut FILE_RENAME_INFO = if words <= stack_storage.len() {
            stack_storage.as_mut_ptr().cast::<FILE_RENAME_INFO>()
        } else {
            heap_storage.resize(words, 0);
            heap_storage.as_mut_ptr().cast::<FILE_RENAME_INFO>()
        };

        // On NTFS (Windows 10 1607+), FileRenameInfoEx with POSIX semantics atomically unlinks
        // the replaced destination even while our write-exclusive source fence handle stays open.
        if replace {
            let ok = unsafe {
                (*info_ptr).Anonymous.Flags =
                    FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
                (*info_ptr).RootDirectory = std::ptr::null_mut();
                (*info_ptr).FileNameLength = bytes as u32;
                std::ptr::copy_nonoverlapping(
                    name_slice.as_ptr(),
                    std::ptr::addr_of_mut!((*info_ptr).FileName).cast::<u16>(),
                    name_len,
                );
                SetFileInformationByHandle(
                    self.file.as_raw_handle(),
                    FileRenameInfoEx,
                    info_ptr.cast(),
                    info_size as u32,
                )
            };
            if ok != 0 {
                return Ok(());
            }
            let err = io::Error::last_os_error();
            let raw = err.raw_os_error().map(|c| c as u32);
            if !matches!(raw, Some(ERROR_INVALID_FUNCTION | ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED)) {
                return Err(err);
            }
        }

        // Pointer-aligned storage includes the variable UTF-16 tail. RootDirectory stays null.
        unsafe {
            (*info_ptr).Anonymous.Flags = 0;
            (*info_ptr).Anonymous.ReplaceIfExists = replace.into();
            (*info_ptr).RootDirectory = std::ptr::null_mut();
            (*info_ptr).FileNameLength = bytes as u32;
            std::ptr::copy_nonoverlapping(
                name_slice.as_ptr(),
                std::ptr::addr_of_mut!((*info_ptr).FileName).cast::<u16>(),
                name_len,
            );
            if SetFileInformationByHandle(self.file.as_raw_handle(), FileRenameInfo, info_ptr.cast(), info_size as u32) == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }
}

// The no-replace contract is exercised on every Unix target that has a distinct commit path.
#[cfg(all(test, any(windows, unix)))]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn create_refuses_a_late_destination_and_cleans_only_stage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stage");
        let dest = dir.path().join("motor.c");
        let mut stage = StagedFile::create(&path, b"candidate").unwrap();
        fs::write(&dest, b"external").unwrap();
        assert!(stage.commit(&dest, false).is_err());
        drop(stage);
        assert!(!path.exists());
        assert_eq!(fs::read(dest).unwrap(), b"external");
    }

    #[test]
    fn committed_stage_never_deletes_a_successor_and_gate_two_rejects_same_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stage");
        let dest = dir.path().join("电机.c");
        let mut stage = StagedFile::create(&path, b"same").unwrap();
        let id = super::super::file_identity_for_file(&stage.file).unwrap();
        stage.commit(&dest, false).unwrap();
        fs::write(&path, b"successor").unwrap();
        drop(stage);
        assert_eq!(fs::read(path).unwrap(), b"successor");
        fs::rename(&dest, dir.path().join("original")).unwrap();
        fs::write(&dest, b"same").unwrap();
        let released = super::super::CommittedStage {
            identity: Some(id),
            #[cfg(windows)]
            writer: None,
            #[cfg(windows)]
            old_pinned: None,
            #[cfg(windows)]
            deferred_cleanup: None,
        };
        assert!(super::super::verify_written_bytes_and_identity(&dest, b"same", released)
            .unwrap_err().contains("uncertain"));
    }

    #[cfg(windows)]
    #[test]
    fn failed_stage_with_late_empty_stream_survives_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stage");
        let stage = StagedFile::create(&path, b"candidate").unwrap();
        let stream = dir.path().join("stage:empty");
        fs::write(&stream, b"").unwrap();
        drop(stage);
        assert_eq!(fs::read(path).unwrap(), b"candidate");
        assert_eq!(fs::read(stream).unwrap(), b"");
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        if self.preserve {
            return;
        }
        #[cfg(windows)]
        {
            if super::require_plain_streams(&self.file).is_err() {
                return;
            }
            let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };
            // Delete only the still-open stage, never a later occupant of its name.
            unsafe {
                SetFileInformationByHandle(self.file.as_raw_handle(), FileDispositionInfo,
                    (&disposition as *const FILE_DISPOSITION_INFO).cast(), std::mem::size_of_val(&disposition) as u32);
            }
        }
        #[cfg(unix)]
        if !self.owns_name() {
            return;
        }
        #[cfg(not(windows))]
        let _ = std::fs::remove_file(&self.path);
    }
}
