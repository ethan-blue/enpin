// Usage: handle_probe <path>
// Windows probe: writes 32KiB via one handle, then measures, in order:
//   1. same-handle seek-0 read-back (no new CreateFile),
//   2. attributes-only open of the path (FILE_READ_ATTRIBUTES, no data access),
//   3. data open + full read of the path (the classic Gate-2 re-read),
//   4. second data open + full read (should hit the scan cache).
// Each step prints its own elapsed ms so the first-open-after-modification cost
// can be attributed to create-time data access vs handle reuse.
#[cfg(windows)]
fn main() {
    use std::fs::OpenOptions;
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::os::windows::fs::OpenOptionsExt;
    use std::time::Instant;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
    };

    let path = std::env::args().nth(1).expect("usage: handle_probe <path>");
    let payload: Vec<u8> = vec![b'a'; 32768];

    for round in 0..6 {
        // 1. Write through a dedicated handle and close it (fresh modified revision).
        std::fs::write(&path, &payload).unwrap();

        // 2. Same-handle read-back: reopen write handle, write, then read via the SAME handle.
        let same_handle_ms;
        {
            let mut f = OpenOptions::new()
                .read(true)
                .write(true)
                .truncate(true)
                .open(&path)
                .unwrap();
            f.write_all(&payload).unwrap();
            f.flush().unwrap();

            let t = Instant::now();
            f.seek(SeekFrom::Start(0)).unwrap();
            let mut buf = Vec::with_capacity(payload.len());
            f.read_to_end(&mut buf).unwrap();
            same_handle_ms = t.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(buf, payload);
        }

        // 3. Attributes-only open (no data access requested).
        let attrs_ms = {
            let t = Instant::now();
            let _f = OpenOptions::new()
                .read(true)
                .custom_flags(FILE_READ_ATTRIBUTES | FILE_FLAG_BACKUP_SEMANTICS)
                .open(&path)
                .unwrap();
            t.elapsed().as_secs_f64() * 1000.0
        };

        // 4. Classic data open + full read.
        let data_ms = {
            let t = Instant::now();
            let got = std::fs::read(&path).unwrap();
            let d = t.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(got.len(), payload.len());
            d
        };

        // 5. Second data read (scan-cache warm).
        let data2_ms = {
            let t = Instant::now();
            let _ = std::fs::read(&path).unwrap();
            t.elapsed().as_secs_f64() * 1000.0
        };
        println!(
            "round {round}: same-handle read {same_handle_ms:.3} ms | attrs-open {attrs_ms:.3} ms | data open+read {data_ms:.3} ms | second data read {data2_ms:.3} ms"
        );
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("handle_probe requires Windows");
}
