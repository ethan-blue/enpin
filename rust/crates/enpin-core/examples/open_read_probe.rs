// Usage: open_read_probe <read|write> <path>
// Prints elapsed ms for a single open+read (or write) of a 32KiB ASCII payload. Used with the
// cross-runtime probe scripts to attribute first-open-after-modification costs (antivirus
// real-time scanning) to the writer or the reader side.
use std::fs;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    assert!(args.len() == 3, "usage: open_read_probe <read|write> <path>");
    let mode = args[1].clone();
    let path = args[2].clone();
    let raw: Vec<u8> = {
        let mut v = vec![b'a'; 32768];
        let prefix = b"int motor = 17;\n// aa\n";
        v[..prefix.len()].copy_from_slice(prefix);
        v
    };
    match mode.as_str() {
        "write" => {
            let t = Instant::now();
            fs::write(&path, &raw).unwrap();
            println!("rust write: {:.3} ms", t.elapsed().as_secs_f64() * 1000.0);
        }
        "read" => {
            let t = Instant::now();
            let got = fs::read(&path).unwrap();
            let d = t.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(got.len(), 32768);
            println!("rust read: {:.3} ms", d);
        }
        _ => panic!("mode must be read or write"),
    }
}
