// Run with: cargo run --release -p enpin-core --example read_edit_latency
//
// Stage-level latency attribution for the `enpin_read` / `enpin_edit` / undo paths,
// mirroring the offline RPC benchmark content (UTF-8 with one CJK token vs pure ASCII).
// Each phase is timed in isolation so the per-call hot path can be attributed to
// syscalls, classification, decode, SHA-1, view building, or the durable commit.

use enpin_core::edit::{execute_single_edit, ExactEdit};
use enpin_core::encoding::{classify_bytes, decode_strict, detect_line_ending, normalize_encoding};
use enpin_core::read_view::slice_lines_bounded;
use enpin_core::store::{sha1_hex, CharsetStore};
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

const ITERATIONS: usize = 60;
const WARMUP: usize = 8;

fn build_content(size: usize, utf8: bool) -> Vec<u8> {
    // Mirrors the RPC benchmark: one CJK token after the first comment, then 76-char
    // ASCII comment lines, exactly `size` bytes, LF line endings.
    let mut out = Vec::with_capacity(size + 80);
    out.extend_from_slice(b"int motor = 17;\n// ");
    if utf8 {
        out.extend_from_slice("\u{7535}\u{673a}".as_bytes());
    }
    out.push(b'\n');
    while out.len() < size {
        let room = size - out.len();
        if room > 80 {
            out.extend_from_slice(b"// ");
            out.extend(std::iter::repeat(b'a').take(76));
            out.push(b'\n');
        } else {
            out.extend(std::iter::repeat(b'a').take(room.saturating_sub(1)));
            out.push(b'\n');
            break;
        }
    }
    out.truncate(size);
    // Keep the final newline invariant the benchmark relies on.
    let mut out = out;
    out[size - 1] = b'\n';
    assert!(out.len() == size);
    assert!(out.windows(15).any(|w| w == b"int motor = 17;"));
    out
}

#[derive(Default)]
struct Stats {
    samples: Vec<Duration>,
}

impl Stats {
    fn push(&mut self, d: Duration) {
        self.samples.push(d);
    }
    fn report(&self, label: &str) {
        let mut v = self.samples.clone();
        v.sort();
        if v.is_empty() {
            return;
        }
        let p50 = v[v.len() / 2];
        let p95 = v[v.len() - v.len() / 20 - 1];
        println!(
            "  {:<34} p50 {:>9.3} ms   p95 {:>9.3} ms   (n={})",
            label,
            p50.as_secs_f64() * 1000.0,
            p95.as_secs_f64() * 1000.0,
            v.len()
        );
    }
}

fn run_suite(dir: &Path, size: usize, utf8: bool) {
    let label = format!("{} {}", if utf8 { "utf8+cjk" } else { "ascii" }, size);
    println!("[{label}]");
    enpin_core::phase::reset();
    enpin_core::phase::dump();
    let raw = build_content(size, utf8);
    let path = dir.join(format!("bench-{}-{}.c", if utf8 { "utf" } else { "asc" }, size));
    let expected = sha1_hex(&raw);
    let edits = [ExactEdit {
        old_text: "int motor = 17;".into(),
        new_text: "int motor = 29;".into(),
    }];
    let changed: Vec<u8> = {
        let text = decode_strict(&raw, "UTF-8").unwrap();
        let new = text.replace("int motor = 17;", "int motor = 29;");
        new.into_bytes()
    };

    // --- Full MCP-equivalent sequence: write, read, edit, undo ---
    let store = CharsetStore::new();
    let mut s_read = Stats::default();
    let mut s_edit = Stats::default();
    let mut s_undo = Stats::default();
    for i in 0..ITERATIONS + WARMUP {
        fs::write(&path, &raw).unwrap();
        let t0 = Instant::now();
        let snap = store.read_snapshot(&path, None).unwrap();
        let t1 = Instant::now();
        let t_edit = if i % 2 == 0 {
            let out = execute_single_edit(
                &store, &path, Some(&edits), None, None, None, Some(&expected), None,
            )
            .unwrap();
            assert!(out.applied);
            let t2 = Instant::now();
            store.undo_last(Some(&path.display().to_string()), dir, false).unwrap();
            let t3 = Instant::now();
            assert_eq!(fs::read(&path).unwrap(), raw);
            let _ = snap;
            s_undo.push(t3 - t2);
            t2 - t1
        } else {
            // Alternate without undo so the undo journal does not grow unbounded.
            let out = execute_single_edit(
                &store, &path, Some(&edits), None, None, None, Some(&expected), None,
            )
            .unwrap();
            assert!(out.applied);
            // Restore via a second edit (also exercises the commit path).
            let back = [ExactEdit {
                old_text: "int motor = 29;".into(),
                new_text: "int motor = 17;".into(),
            }];
            let out2 = execute_single_edit(
                &store, &path, Some(&back), None, None, None, None, None,
            )
            .unwrap();
            assert!(out2.applied);
            assert_eq!(fs::read(&path).unwrap(), raw);
            t2_minus(t1)
        };
        if i >= WARMUP {
            s_read.push(t1 - t0);
            s_edit.push(t_edit);
        }
    }
    s_read.report("read_snapshot (cold, post-write)");
    s_edit.report("execute_single_edit");
    s_undo.report("undo_last");

    // --- Isolated sub-phases ---
    let mut s_open = Stats::default();
    let mut s_classify = Stats::default();
    let mut s_decode = Stats::default();
    let mut s_eol = Stats::default();
    let mut s_sha = Stats::default();
    let mut s_view = Stats::default();
    let text = decode_strict(&raw, "UTF-8").unwrap();
    for i in 0..ITERATIONS + WARMUP {
        if i % 2 == 0 {
            fs::write(&path, &raw).unwrap();
        }
        let t = Instant::now();
        let mut f = fs::File::open(&path).unwrap();
        let meta = f.metadata().unwrap();
        let mut buf = Vec::with_capacity(meta.len() as usize);
        use std::io::Read;
        f.read_to_end(&mut buf).unwrap();
        drop(f);
        if i >= WARMUP {
            s_open.push(t.elapsed());
        }
    }
    for _ in 0..ITERATIONS + WARMUP {
        let t = Instant::now();
        let verdict = classify_bytes(&raw, None, false);
        if t.elapsed().as_nanos() == 0 {
            let _ = verdict.kind;
        }
        s_classify.push(t.elapsed());
    }
    for _ in 0..ITERATIONS + WARMUP {
        let t = Instant::now();
        let decoded = decode_strict(&raw, "UTF-8").unwrap();
        assert_eq!(decoded.len(), text.len());
        s_decode.push(t.elapsed());
    }
    for _ in 0..ITERATIONS + WARMUP {
        let t = Instant::now();
        let eol = detect_line_ending(&raw, "UTF-8");
        s_eol.push(t.elapsed());
        let _ = eol;
    }
    for _ in 0..ITERATIONS + WARMUP {
        let t = Instant::now();
        let h = sha1_hex(&raw);
        s_sha.push(t.elapsed());
        let _ = h;
    }
    for _ in 0..ITERATIONS + WARMUP {
        let t = Instant::now();
        let view = slice_lines_bounded(&text, 1, 2000, false, 50 * 1024);
        s_view.push(t.elapsed());
        let _ = view;
    }
    // Warm cache validation: file unchanged between reads.
    fs::write(&path, &raw).unwrap();
    let mut s_warm = Stats::default();
    for i in 0..ITERATIONS + WARMUP {
        if i == WARMUP {
            fs::write(&path, &raw).unwrap();
            let _ = store.read_snapshot(&path, None).unwrap();
        }
        let t = Instant::now();
        let snap = store.read_snapshot(&path, None).unwrap();
        let _ = snap.sha1 == expected;
        if i >= WARMUP {
            s_warm.push(t.elapsed());
        }
    }
    s_open.report("open+metadata+read_to_end");
    s_classify.report("classify_bytes");
    s_decode.report("decode_strict");
    s_eol.report("detect_line_ending");
    s_sha.report("sha1_hex");
    s_view.report("slice_lines_bounded");
    s_warm.report("read_snapshot (warm cache)");
    enpin_core::phase::dump();
    let _ = normalize_encoding("UTF-8").unwrap();
    let _ = &changed;
}

fn t2_minus(t1: Instant) -> Duration {
    t1.elapsed()
}

fn main() {
    let dir = tempfile::tempdir().unwrap();
    println!(
        "read/edit latency staging, temp dir: {}",
        dir.path().display()
    );
    println!("iterations per phase: {ITERATIONS} (+{WARMUP} warmup)\n");
    for &size in &[862usize, 32768] {
        run_suite(dir.path(), size, true);
        run_suite(dir.path(), size, false);
        println!();
    }
    probe_post_write_open(dir.path());
    steady_state_sibling_scan(dir.path());
}

/// Steady-state single-writer scenario: an ASCII target edited repeatedly inside a directory of
/// unchanged GBK siblings. The write target never votes for itself and unchanged siblings are
/// served from the per-file classification cache, so sibling file reads happen only once.
fn steady_state_sibling_scan(dir: &Path) {
    use enpin_core::edit::ExactEdit;
    println!("[steady-state ASCII edit among 8 unchanged GBK siblings]");
    let sibling_dir = dir.join("siblings");
    fs::create_dir_all(&sibling_dir).unwrap();
    for i in 0..8 {
        let text = format!("// 电机{i}\r\nint s{i} = {i};\r\n");
        let bytes = enpin_core::encoding::encode_strict(&text, "GBK", false).unwrap();
        fs::write(sibling_dir.join(format!("s{i}.c")), bytes).unwrap();
    }
    let target = sibling_dir.join("target.c");
    fs::write(&target, b"int motor = 17;\n").unwrap();
    let store = CharsetStore::new();
    let mut stats = Stats::default();
    let total = 40usize;
    for round in 0..total + 4 {
        let edits = [ExactEdit {
            old_text: if round % 2 == 0 { "int motor = 17;" } else { "int motor = 29;" }.into(),
            new_text: if round % 2 == 0 { "int motor = 29;" } else { "int motor = 17;" }.into(),
        }];
        let t = Instant::now();
        let out = execute_single_edit(&store, &target, Some(&edits), None, None, None, None, None).unwrap();
        assert!(out.applied);
        if round >= 4 {
            stats.push(t.elapsed());
        }
    }
    stats.report("ascii edit (8 GBK siblings, steady)");
    let (scans, reads) = store.sibling_io_stats();
    println!(
        "  sibling inference scans: {scans}, physical sibling file reads: {reads} (unchanged siblings are never re-read)"
    );
}

/// Characterizes the cost of opening a file immediately after modifying it on this machine.
fn probe_post_write_open(dir: &Path) {
    println!("[post-write open probe]");
    let raw = build_content(32768, true);
    let path = dir.join("probe-open.c");
    let mut immediate = Stats::default();
    let mut repeat = Stats::default();
    let mut delayed = Stats::default();
    for i in 0..20 {
        fs::write(&path, &raw).unwrap();
        {
            let t = Instant::now();
            let _ = fs::read(&path).unwrap();
            if i >= 4 {
                immediate.push(t.elapsed());
            }
        }
        {
            let t = Instant::now();
            let _ = fs::read(&path).unwrap();
            if i >= 4 {
                repeat.push(t.elapsed());
            }
        }
        fs::write(&path, &raw).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(120));
        {
            let t = Instant::now();
            let _ = fs::read(&path).unwrap();
            if i >= 4 {
                delayed.push(t.elapsed());
            }
        }
    }
    immediate.report("read immediately after write");
    repeat.report("second read (same revision)");
    delayed.report("read after write + 120ms");
}
