// Run with: cargo run --release -p enpin-core --example commit_latency -- [samples] [temp-parent]
//
// Each sample creates a new staging file, writes and syncs it, replaces an existing
// file in the same directory, then reopens that name and checks all 860 bytes.

#[cfg(windows)]
fn main() -> std::io::Result<()> {
    windows::run()
}

#[cfg(not(windows))]
fn main() -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "commit_latency requires Windows",
    ))
}

#[cfg(windows)]
mod windows {
    use std::fs::{self, File};
    use std::io::{self, Write};
    use std::mem::{offset_of, size_of};
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use std::path::Path;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
    use windows_sys::Win32::Storage::FileSystem::{
        FileRenameInfo, MoveFileExW, SetFileInformationByHandle, DELETE, FILE_FLAG_WRITE_THROUGH,
        FILE_RENAME_INFO, FILE_SHARE_READ, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    const PAYLOAD_LEN: usize = 860;
    const WARMUP: usize = 20;
    const DEFAULT_SAMPLES: usize = 500;

    #[derive(Clone, Copy)]
    enum Rename {
        ByHandle,
        MoveWriteThrough,
    }

    struct Method {
        name: &'static str,
        create_flags: u32,
        rename: Rename,
    }

    const METHODS: [Method; 4] = [
        Method {
            name: "sync_all + handle rename",
            create_flags: 0,
            rename: Rename::ByHandle,
        },
        Method {
            name: "write-through + sync_all + handle rename",
            create_flags: FILE_FLAG_WRITE_THROUGH,
            rename: Rename::ByHandle,
        },
        Method {
            name: "sync_all + MoveFileExW(write-through)",
            create_flags: 0,
            rename: Rename::MoveWriteThrough,
        },
        Method {
            name: "write-through + sync_all + MoveFileExW(write-through)",
            create_flags: FILE_FLAG_WRITE_THROUGH,
            rename: Rename::MoveWriteThrough,
        },
    ];

    pub(super) fn run() -> io::Result<()> {
        let mut args = std::env::args_os().skip(1);
        let usage = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "usage: commit_latency [positive sample count] [temp parent directory]",
            )
        };
        let samples = match args.next() {
            Some(arg) => arg
                .to_str()
                .and_then(|arg| arg.parse::<usize>().ok())
                .filter(|&count| count > 0 && count <= usize::MAX - WARMUP)
                .ok_or_else(usage)?,
            None => DEFAULT_SAMPLES,
        };
        let parent = args.next().map_or_else(std::env::temp_dir, Into::into);
        if args.next().is_some() {
            return Err(usage());
        }

        let dir = tempfile::Builder::new()
            .prefix("pi-commit-latency-")
            .tempdir_in(std::path::absolute(parent)?)?;
        let destinations: [_; METHODS.len()] =
            std::array::from_fn(|index| dir.path().join(format!("target-{index}.bin")));
        for path in &destinations {
            let mut file = File::options().write(true).create_new(true).open(path)?;
            file.write_all(&[0; PAYLOAD_LEN])?;
            file.sync_all()?;
        }

        println!("Windows, {PAYLOAD_LEN} bytes, {samples} samples and {WARMUP} warmups per method");
        println!("Temporary directory: {}", dir.path().display());
        println!("Timing: create, write, sync_all, atomic replace, reopen, verify all bytes");

        let mut latencies = METHODS.each_ref().map(|_| Vec::with_capacity(samples));
        for round in 0..WARMUP + samples {
            let mut payload = [0xa5; PAYLOAD_LEN];
            payload[..8].copy_from_slice(&(round as u64).to_le_bytes());

            // Rotate the execution order to distribute warm-cache and device load effects.
            for slot in 0..METHODS.len() {
                let index = (round % METHODS.len() + slot) % METHODS.len();
                let method = &METHODS[index];
                let start = Instant::now();
                let stage = dir.path().join(format!("stage-{index}-{round:08}.tmp"));
                commit(method, &stage, &destinations[index], &payload).map_err(|err| {
                    io::Error::new(
                        err.kind(),
                        format!("{} failed in round {}: {err}", method.name, round + 1),
                    )
                })?;
                if round >= WARMUP {
                    latencies[index].push(start.elapsed());
                }
            }
        }

        println!("{:<56} {:>10} {:>10}", "Method", "p50 (ms)", "p95 (ms)");
        for (method, times) in METHODS.iter().zip(&mut latencies) {
            times.sort_unstable();
            // Nearest rank on one-based sample indices.
            let p50 = times[times.len().div_ceil(2) - 1];
            let p95 = times[times.len() - times.len() / 20 - 1];
            println!(
                "{:<56} {:>10.3} {:>10.3}",
                method.name,
                milliseconds(p50),
                milliseconds(p95),
            );
        }
        dir.close()
    }

    fn commit(
        method: &Method,
        stage: &Path,
        destination: &Path,
        expected: &[u8; PAYLOAD_LEN],
    ) -> io::Result<()> {
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(method.create_flags)
            .open(stage)?;
        file.write_all(expected)?;
        file.sync_all()?;

        match method.rename {
            Rename::ByHandle => {
                rename_by_handle(&file, destination)?;
                drop(file);
            }
            Rename::MoveWriteThrough => {
                drop(file);
                move_write_through(stage, destination)?;
            }
        }

        if fs::read(destination)? != expected {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "replacement did not match the full staged payload",
            ));
        }
        Ok(())
    }

    fn rename_by_handle(file: &File, destination: &Path) -> io::Result<()> {
        let name: Vec<u16> = destination.as_os_str().encode_wide().collect();
        let name_bytes = name.len() * size_of::<u16>();
        let size = size_of::<FILE_RENAME_INFO>() + name_bytes;
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let buffer = storage.as_mut_ptr().cast::<u8>();
        let info = buffer.cast::<FILE_RENAME_INFO>();

        // The aligned buffer has space for the header and the variable-length UTF-16 name.
        let result = unsafe {
            (*info).Anonymous.ReplaceIfExists = 1;
            (*info).FileNameLength = name_bytes as u32;
            let tail = buffer
                .add(offset_of!(FILE_RENAME_INFO, FileName))
                .cast::<u16>();
            std::ptr::copy_nonoverlapping(name.as_ptr(), tail, name.len());
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileRenameInfo,
                buffer.cast(),
                size as u32,
            )
        };
        if result == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn move_write_through(stage: &Path, destination: &Path) -> io::Result<()> {
        let to_wide =
            |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain(Some(0)).collect() };
        let from = to_wide(stage);
        let to = to_wide(destination);
        // Both buffers are NUL-terminated. Copy fallback is disabled.
        let result = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if result == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn milliseconds(duration: Duration) -> f64 {
        duration.as_secs_f64() * 1000.0
    }
}
