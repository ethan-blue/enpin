//! Deterministic performance probe for the `enpin_core::search` hot and cold paths.
//!
//! The probe never runs under plain `cargo test`. Run it explicitly in release mode:
//!
//! ```text
//! cargo test --release -p enpin-core --test search_perf_invariants -- --ignored --nocapture bench_probe
//! ```
//!
//! Workload: a deterministic 1,500-file repository mixing UTF-8, GBK and UTF-16 (LE/BE) text plus
//! binary noise, with three tracked > 2 MiB files. Every latency figure below is wall time of
//! `SearchEngine::search` and is reported as p50 / p95 over the iteration count shown.

use enpin_core::search::{SearchEngine, SearchQuery};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const TEXT_FILES: usize = 1_500;
const LARGE_UTF8_BYTES: usize = 3 * 1024 * 1024;
const LARGE_GBK_BYTES: usize = 2_500_000;
const LARGE_UTF16_BYTES: usize = 4 * 1024 * 1024;

const RARE_ASCII: &str = "RARE_HOOK_7F3A";
const COMMON_ASCII: &str = "dispatch_request";
const FORMAT_NEEDLE: &str = "render_panel";
const GBK_CHINESE: &str = "电机控制";
const UTF16_CHINESE: &str = "驱动目标";
const FILES_ONLY_NEEDLE: &str = "config_parse_token";
const REGEX_TARGET: &str = r"target_speed\s*=\s*\d+";
const REGEX_COMPLEX: &str = r"[A-Z]{2,4}_\d{2,5}";

struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Enc {
    Utf8,
    Gbk,
    Utf16Le,
    Utf16Be,
    Binary,
}

struct Spec {
    rel: String,
    enc: Enc,
    target_bytes: usize,
    /// `(needle, number of distinct lines carrying it)` injected into the generated text.
    needles: Vec<(&'static str, usize)>,
}

const CODE_LINES: &[&str] = &[
    "static const char *k_names_{n}[] = { \"alpha\", \"beta\", \"gamma\", \"delta\" };",
    "int compute_{n}(int value) { return value * {m} + offset; }",
    "static void release_buffer_{n}(struct ctx *c) { if (c->len > {m}) { free(c->data); c->data = NULL; } }",
    "/* TODO({n}): revisit the parser path for nested tokens and {m} edge cases */",
    "export function handler_{n}(input: Request): Response { return ok(input, {m}); }",
    "    if (status == {m}) { enqueue(req_{n}, {m}); }",
    "    return ERR_{n:05};",
    "#define CFG_{n:04} {m}",
    "    let scale_{n} = {m} * 1.5;",
];

const ZH_LINES: &[&str] = &[
    "// 电机模块 step {n}: 校验参数 {m}",
    "// 目标转速 {m} rpm, 编号 {n}",
    "/* 采样 {n}, 阈值 {m} */",
    "fn init_{n}() -> Result<(), Error> { let scale = {m}; Ok(()) }",
    "/// 配置项 {n} 的默认值是 {m}",
];

const INJECT_LINES: &[(&str, &str)] = &[
    (RARE_ASCII, "    hooks[RARE_HOOK_7F3A] = {n};"),
    (COMMON_ASCII, "    dispatch_request(&req_{n}, {m});"),
    (FORMAT_NEEDLE, "    render_panel(ctx, panel_{n}, {m});"),
    (GBK_CHINESE, "    // 电机控制 loop {n} gain {m}"),
    (UTF16_CHINESE, "    // 驱动目标 id {n}"),
    (FILES_ONLY_NEEDLE, "    tok = config_parse_token(&lexer_{n}, {m});"),
];

const TARGET_SPEED_LINES: &[&str] =
    &["int target_speed = {m};", "int target_speed={m};", "int target_speed  = {m};"];

fn render(template: &str, n: u64, m: u64) -> String {
    let n5 = format!("{n:05}");
    let n4 = format!("{n:04}");
    template
        .replace("{n:05}", &n5)
        .replace("{n:04}", &n4)
        .replace("{n}", &n.to_string())
        .replace("{m}", &m.to_string())
}

fn corpus_spec() -> Vec<Spec> {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let dirs = [
        "src/core",
        "src/net",
        "src/ui",
        "src/util",
        "legacy/cn",
        "legacy/tools",
        "docs",
        "res/strings",
        "web/client",
        "web/server",
    ];
    let mut specs = Vec::with_capacity(TEXT_FILES + 3);
    for i in 0..TEXT_FILES {
        let dir = dirs[i % dirs.len()];
        let enc = match i % 20 {
            19 => Enc::Binary,
            8 => Enc::Utf16Le,
            18 if i % 4 == 0 => Enc::Utf16Be,
            18 => Enc::Utf16Le,
            6 | 7 | 16 | 17 => Enc::Gbk,
            _ => Enc::Utf8,
        };
        let ext = match enc {
            Enc::Binary => "bin",
            Enc::Gbk => "c",
            Enc::Utf16Le | Enc::Utf16Be => "txt",
            Enc::Utf8 if dir == "docs" => "md",
            Enc::Utf8 if dir.starts_with("web/") => "ts",
            Enc::Utf8 => "c",
        };
        let target_bytes = match rng.below(100) {
            r if r < 40 => 600 + rng.below(1_400) as usize,
            r if r < 85 => 2_000 + rng.below(6_000) as usize,
            r if r < 97 => 8_000 + rng.below(40_000) as usize,
            _ => 48_000 + rng.below(72_000) as usize,
        };
        let mut needles = Vec::new();
        if enc != Enc::Binary {
            if i % 125 == 7 {
                needles.push((RARE_ASCII, 3));
            }
            if i % 3 == 0 {
                needles.push((COMMON_ASCII, 4));
            }
            if i % 15 == 3 {
                needles.push((FORMAT_NEEDLE, 5));
            }
            if i % 25 == 11 {
                needles.push((GBK_CHINESE, 2));
            }
            if i % 75 == 2 {
                needles.push((UTF16_CHINESE, 2));
            }
            if i % 5 == 1 {
                needles.push((FILES_ONLY_NEEDLE, 2));
            }
            if i % 10 == 4 {
                needles.push(("target_speed", 2));
            }
        }
        specs.push(Spec {
            rel: format!("{dir}/file_{i:04}.{ext}"),
            enc,
            target_bytes,
            needles,
        });
    }
    specs.push(Spec {
        rel: "large/huge_utf8.log".into(),
        enc: Enc::Utf8,
        target_bytes: LARGE_UTF8_BYTES,
        needles: vec![(RARE_ASCII, 40), (COMMON_ASCII, 300)],
    });
    specs.push(Spec {
        rel: "large/huge_gbk.c".into(),
        enc: Enc::Gbk,
        target_bytes: LARGE_GBK_BYTES,
        needles: vec![(GBK_CHINESE, 30)],
    });
    specs.push(Spec {
        rel: "large/huge_utf16.txt".into(),
        enc: Enc::Utf16Le,
        target_bytes: LARGE_UTF16_BYTES,
        needles: vec![(UTF16_CHINESE, 20)],
    });
    specs
}

fn encode_text(text: &str, enc: Enc) -> Vec<u8> {
    match enc {
        Enc::Utf8 => text.as_bytes().to_vec(),
        Enc::Gbk => {
            let (bytes, _, _) = encoding_rs::GBK.encode(text);
            bytes.into_owned()
        }
        Enc::Utf16Le | Enc::Utf16Be => {
            let mut out = Vec::with_capacity(2 + text.len() * 2);
            out.extend_from_slice(if enc == Enc::Utf16Le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
            for unit in text.encode_utf16() {
                let b = if enc == Enc::Utf16Le { unit.to_le_bytes() } else { unit.to_be_bytes() };
                out.extend_from_slice(&b);
            }
            out
        }
        Enc::Binary => unreachable!("binary specs never carry text"),
    }
}

fn build_text(spec: &Spec, seed: u64, rng: &mut Rng) -> String {
    let zh_share = match spec.enc {
        Enc::Gbk => 7,
        Enc::Utf16Le | Enc::Utf16Be => 3,
        _ => 1,
    };
    let mut lines: Vec<String> = Vec::new();
    let mut bytes = 0usize;
    let mut n = seed;
    while bytes < spec.target_bytes {
        n = n.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        let m = (n >> 33) % 100_000;
        let zh = rng.below(10) < zh_share;
        let pool = if zh { ZH_LINES } else { CODE_LINES };
        let template = pool[rng.below(pool.len() as u64) as usize];
        let line = render(template, m, (n >> 7) % 65_536);
        bytes += line.len() + 1;
        lines.push(line);
    }
    // Spread every injected needle over distinct lines at pseudo-random positions.
    let line_count = lines.len();
    for (needle, count) in &spec.needles {
        let inject = INJECT_LINES.iter().find(|(k, _)| k == needle).map(|(_, l)| *l);
        for k in 0..*count {
            let pos = (rng.below(line_count as u64) as usize).min(lines.len());
            let template = match inject {
                Some(t) => t,
                None => TARGET_SPEED_LINES[k % TARGET_SPEED_LINES.len()],
            };
            let needle_line = render(template, (n >> 3) % 90_000 + k as u64, (n >> 9) % 9_000 + k as u64);
            lines.insert(pos, needle_line);
            n = n.wrapping_add(0x9E37_79B9_7F4A_7C15);
        }
    }
    let mut text = lines.join("\n");
    text.push('\n');
    text
}

fn write_corpus(root: &Path) -> (Vec<(String, Enc, usize)>, usize) {
    let specs = corpus_spec();
    let mut rng = Rng(0x1234_5678_9ABC_DEF0);
    let mut written = Vec::new();
    let mut total_bytes = 0usize;
    for (idx, spec) in specs.iter().enumerate() {
        let path = root.join(&spec.rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let bytes = if spec.enc == Enc::Binary {
            let mut buf = Vec::with_capacity(spec.target_bytes);
            // Leading 0x7F keeps the buffer clear of the sniffed image signatures.
            buf.push(0x7F);
            while buf.len() < spec.target_bytes {
                buf.extend_from_slice(&rng.next_u64().to_le_bytes());
            }
            buf
        } else {
            let text = build_text(spec, 0x51ED_270B + idx as u64, &mut rng);
            encode_text(&text, spec.enc)
        };
        fs::write(&path, &bytes).unwrap();
        total_bytes += bytes.len();
        written.push((spec.rel.clone(), spec.enc, bytes.len()));
    }
    (written, total_bytes)
}

fn q(pattern: &str) -> SearchQuery {
    SearchQuery {
        pattern: pattern.to_string(),
        literal: true,
        ..SearchQuery::default()
    }
}

struct Sample {
    name: &'static str,
    iters: usize,
    p50_us: u128,
    p95_us: u128,
    min_us: u128,
    mean_us: u128,
    matches: usize,
    bytes: usize,
    mode: String,
}

fn percentile(sorted: &[Duration], pct: usize) -> u128 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() - 1) * pct) / 100;
    sorted[idx].as_micros()
}

/// `ENPIN_BENCH_ONLY=<substring>` restricts the probe to scenarios whose name contains it (focused A/B runs).
fn scenario_enabled(name: &str) -> bool {
    match std::env::var("ENPIN_BENCH_ONLY") {
        Ok(filter) => name.contains(&filter),
        Err(_) => true,
    }
}

fn run_scenario(name: &'static str, iters: usize, mut search: impl FnMut() -> enpin_core::search::SearchOutput) -> Sample {
    if !scenario_enabled(name) {
        // Still exercise the scenario once so later scenarios see the same engine state.
        std::hint::black_box(search());
        return Sample {
            name,
            iters: 0,
            p50_us: 0,
            p95_us: 0,
            min_us: 0,
            mean_us: 0,
            matches: 0,
            bytes: 0,
            mode: String::new(),
        };
    }
    // Three unmeasured warm-up iterations absorb lazy thread-pool and allocator initialization.
    for _ in 0..3 {
        std::hint::black_box(search());
    }
    let mut samples = Vec::with_capacity(iters);
    let mut last = None;
    for _ in 0..iters {
        let t0 = Instant::now();
        let out = search();
        samples.push(t0.elapsed());
        last = Some(out);
    }
    samples.sort();
    let out = last.unwrap();
    let total: Duration = samples.iter().sum();
    Sample {
        name,
        iters,
        p50_us: percentile(&samples, 50),
        p95_us: percentile(&samples, 95),
        min_us: samples[0].as_micros(),
        mean_us: total.as_micros() / iters as u128,
        matches: out.match_count,
        bytes: out.text.len(),
        mode: out.stats.mode,
    }
}

fn print_table(title: &str, rows: &[Sample]) {
    println!("\n{title}");
    println!(
        "{:<34} {:>6} {:>9} {:>9} {:>9} {:>9} {:>8} {:>8}  mode",
        "scenario", "iters", "p50_us", "p95_us", "min_us", "mean_us", "matches", "out_B"
    );
    for s in rows.iter().filter(|s| s.iters > 0) {
        println!(
            "{:<34} {:>6} {:>9} {:>9} {:>9} {:>9} {:>8} {:>8}  {}",
            s.name, s.iters, s.p50_us, s.p95_us, s.min_us, s.mean_us, s.matches, s.bytes, s.mode
        );
    }
}

fn describe_corpus(files: &[(String, Enc, usize)], total_bytes: usize) {
    let mut by_enc: Vec<(Enc, usize, usize)> = Vec::new();
    for (_, enc, len) in files {
        match by_enc.iter_mut().find(|(e, _, _)| e == enc) {
            Some(entry) => {
                entry.1 += 1;
                entry.2 += len;
            }
            None => by_enc.push((*enc, 1, *len)),
        }
    }
    println!(
        "corpus: {} files, {:.1} MiB total; large files: {}",
        files.len(),
        total_bytes as f64 / (1024.0 * 1024.0),
        files.iter().filter(|(_, _, l)| *l as u64 > 2 * 1024 * 1024).count()
    );
    for (enc, count, bytes) in by_enc {
        println!("  {:<9} {:>5} files {:>10} bytes", format!("{enc:?}"), count, bytes);
    }
}

#[test]
#[ignore]
fn bench_probe() {
    let tmp = tempfile::tempdir().unwrap();
    let root: PathBuf = tmp.path().join("repo");
    fs::create_dir_all(&root).unwrap();
    let (files, total_bytes) = write_corpus(&root);
    describe_corpus(&files, total_bytes);

    let engine = SearchEngine::default();
    // Warm the OS cache and the index before measuring anything.
    let warm = engine.search(&root, &q(RARE_ASCII)).unwrap();
    assert_eq!(warm.stats.mode, "trigram_index", "{}", warm.text);
    let mut cold = Vec::new();
    cold.push(run_scenario("cold_index_build(rare literal)", 9, || {
        SearchEngine::default().search(&root, &q(RARE_ASCII)).unwrap()
    }));
    cold.push(run_scenario("cold_bypass_scan(rare literal)", 9, || {
        let mut query = q(RARE_ASCII);
        query.bypass_index = true;
        engine.search(&root, &query).unwrap()
    }));

    let mut hot = Vec::new();
    hot.push(run_scenario("hot_literal_rare_ascii", 50, || engine.search(&root, &q(RARE_ASCII)).unwrap()));
    hot.push(run_scenario("hot_literal_common_ascii", 50, || engine.search(&root, &q(COMMON_ASCII)).unwrap()));
    hot.push(run_scenario("hot_literal_gbk_chinese", 50, || engine.search(&root, &q(GBK_CHINESE)).unwrap()));
    hot.push(run_scenario("hot_literal_utf16_chinese", 50, || engine.search(&root, &q(UTF16_CHINESE)).unwrap()));
    hot.push(run_scenario("hot_regex_context2", 50, || {
        let mut query = q(REGEX_TARGET);
        query.literal = false;
        query.context = 2;
        engine.search(&root, &query).unwrap()
    }));
    hot.push(run_scenario("hot_regex_hashlines", 50, || {
        let mut query = q(REGEX_TARGET);
        query.literal = false;
        query.hashlines = true;
        engine.search(&root, &query).unwrap()
    }));
    hot.push(run_scenario("hot_regex_complex_no_literal", 50, || {
        let mut query = q(REGEX_COMPLEX);
        query.literal = false;
        engine.search(&root, &query).unwrap()
    }));
    hot.push(run_scenario("hot_files_only_default_limit", 50, || {
        let mut query = q(FILES_ONLY_NEEDLE);
        query.files_only = true;
        engine.search(&root, &query).unwrap()
    }));
    hot.push(run_scenario("hot_files_only_limit_50", 50, || {
        let mut query = q(FILES_ONLY_NEEDLE);
        query.files_only = true;
        query.limit = Some(50);
        engine.search(&root, &query).unwrap()
    }));
    hot.push(run_scenario("hot_files_only_limit_500", 50, || {
        let mut query = q(FILES_ONLY_NEEDLE);
        query.files_only = true;
        query.limit = Some(500);
        engine.search(&root, &query).unwrap()
    }));

    let mut fmt = Vec::new();
    fmt.push(run_scenario("format_500_hits", 50, || {
        let mut query = q(FORMAT_NEEDLE);
        query.limit = Some(600);
        engine.search(&root, &query).unwrap()
    }));
    fmt.push(run_scenario("format_500_hits_context2", 50, || {
        let mut query = q(FORMAT_NEEDLE);
        query.limit = Some(600);
        query.context = 2;
        engine.search(&root, &query).unwrap()
    }));
    fmt.push(run_scenario("format_500_hits_hashlines", 50, || {
        let mut query = q(FORMAT_NEEDLE);
        query.limit = Some(600);
        query.hashlines = true;
        engine.search(&root, &query).unwrap()
    }));
    fmt.push(run_scenario("format_500_hits_files_only", 50, || {
        let mut query = q(FORMAT_NEEDLE);
        query.limit = Some(600);
        query.files_only = true;
        engine.search(&root, &query).unwrap()
    }));

    let mut bypass = Vec::new();
    for (name, pattern) in [
        ("bypass_literal_rare_ascii", RARE_ASCII),
        ("bypass_literal_common_ascii", COMMON_ASCII),
        ("bypass_literal_gbk_chinese", GBK_CHINESE),
        ("bypass_literal_utf16_chinese", UTF16_CHINESE),
    ] {
        bypass.push(run_scenario(name, 15, || {
            let mut query = q(pattern);
            query.bypass_index = true;
            engine.search(&root, &query).unwrap()
        }));
    }
    bypass.push(run_scenario("bypass_regex_target", 15, || {
        let mut query = q(REGEX_TARGET);
        query.literal = false;
        query.bypass_index = true;
        engine.search(&root, &query).unwrap()
    }));
    bypass.push(run_scenario("bypass_files_only_no_limit", 15, || {
        let mut query = q(FILES_ONLY_NEEDLE);
        query.files_only = true;
        query.bypass_index = true;
        engine.search(&root, &query).unwrap()
    }));

    let probe = engine.search(&root, &q(RARE_ASCII)).unwrap();
    println!("\nindex_mem_bytes = {} ({:.1} MiB)", probe.stats.index_mem_bytes, probe.stats.index_mem_bytes as f64 / (1024.0 * 1024.0));
    println!("indexed_files = {}", probe.stats.indexed_files);
    print_table("COLD (fresh engine / live scan)", &cold);
    print_table("HOT (indexed)", &hot);
    print_table("FORMATTING (indexed)", &fmt);
    print_table("BYPASS INDEX (live scan)", &bypass);
}

fn write_scaled_corpus(root: &Path, count: usize) -> usize {
    let dirs = [
        "src/core", "src/net", "src/ui", "src/util", "legacy/cn",
        "legacy/tools", "docs", "res/strings", "web/client", "web/server",
    ];
    let mut rng = Rng(0x71A2_3B4C_5D6E_7F80);
    let mut total_bytes = 0usize;
    for i in 0..count {
        let dir = dirs[i % dirs.len()];
        let enc = match i % 20 {
            19 => Enc::Binary,
            8 | 18 => Enc::Utf16Le,
            6 | 7 | 16 | 17 => Enc::Gbk,
            _ => Enc::Utf8,
        };
        let ext = match enc {
            Enc::Binary => "bin",
            Enc::Gbk => "c",
            Enc::Utf16Le | Enc::Utf16Be => "txt",
            Enc::Utf8 if dir == "docs" => "md",
            Enc::Utf8 if dir.starts_with("web/") => "ts",
            Enc::Utf8 => "c",
        };
        let mut needles = Vec::new();
        if enc != Enc::Binary {
            if i % 500 == 7 {
                needles.push((RARE_ASCII, 2));
            }
            if i % 3 == 0 {
                needles.push((COMMON_ASCII, 3));
            }
            if i % 5 == 1 {
                needles.push((FILES_ONLY_NEEDLE, 2));
            }
        }
        let spec = Spec {
            rel: format!("{dir}/file_{i:05}.{ext}"),
            enc,
            target_bytes: 2_400 + rng.below(4_000) as usize,
            needles,
        };
        let path = root.join(&spec.rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let bytes = if enc == Enc::Binary {
            let mut buf = vec![0x7F];
            while buf.len() < spec.target_bytes {
                buf.extend_from_slice(&rng.next_u64().to_le_bytes());
            }
            buf
        } else {
            let text = build_text(&spec, 0xCAFE_BABE + i as u64, &mut rng);
            encode_text(&text, enc)
        };
        fs::write(&path, &bytes).unwrap();
        total_bytes += bytes.len();
    }
    total_bytes
}

#[test]
#[ignore]
fn bench_probe_scale_and_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo5k");
    let cache_dir = tmp.path().join("idx_cache");
    fs::create_dir_all(&root).unwrap();
    let total_bytes = write_scaled_corpus(&root, 5_000);
    println!(
        "5k corpus: 5000 files, {:.1} MiB total",
        total_bytes as f64 / (1024.0 * 1024.0)
    );

    // Seed OS page cache + persistent index cache once.
    {
        let seed = SearchEngine::default().with_index_cache_dir(Some(cache_dir.clone()));
        let r = seed.search(&root, &q(RARE_ASCII)).unwrap();
        assert_eq!(r.stats.mode, "trigram_index");
        seed.flush_index_cache();
    }

    let mut rows = Vec::new();
    rows.push(run_scenario("5k_cold_build_no_cache", 5, || {
        SearchEngine::default()
            .with_index_cache_dir(None)
            .search(&root, &q(RARE_ASCII))
            .unwrap()
    }));
    rows.push(run_scenario("5k_warm_restart_cached", 5, || {
        SearchEngine::default()
            .with_index_cache_dir(Some(cache_dir.clone()))
            .search(&root, &q(RARE_ASCII))
            .unwrap()
    }));

    let warm = SearchEngine::default().with_index_cache_dir(Some(cache_dir.clone()));
    let _ = warm.search(&root, &q(RARE_ASCII)).unwrap();
    std::thread::sleep(Duration::from_millis(60));
    rows.push(run_scenario("5k_bypass_rare_ascii", 5, || {
        let mut query = q(RARE_ASCII);
        query.bypass_index = true;
        warm.search(&root, &query).unwrap()
    }));
    rows.push(run_scenario("5k_hot_rare_ascii", 30, || {
        warm.search(&root, &q(RARE_ASCII)).unwrap()
    }));
    rows.push(run_scenario("5k_hot_common_ascii", 30, || {
        warm.search(&root, &q(COMMON_ASCII)).unwrap()
    }));
    rows.push(run_scenario("5k_hot_regex_no_literal", 30, || {
        let mut query = q(REGEX_COMPLEX);
        query.literal = false;
        warm.search(&root, &query).unwrap()
    }));
    rows.push(run_scenario("5k_hot_files_only_500", 30, || {
        let mut query = q(FILES_ONLY_NEEDLE);
        query.files_only = true;
        query.limit = Some(500);
        warm.search(&root, &query).unwrap()
    }));
    print_table("5,000-FILE SCALE & CACHED RESTART", &rows);
}
