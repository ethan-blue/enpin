use enpin_core::edit::execute_apply_patch;
use enpin_core::store::{sha1_hex, CharsetStore, UndoEntry, MAX_UNDO_ENTRIES};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::{tempdir, TempDir};

const PATCH: &str = concat!(
    "*** Begin Patch\n",
    "*** Update File: a.c\n@@\n-before\n+after\n",
    "*** Update File: c.c\n@@\n-before\n+after\n",
    "*** End Patch\n",
);

struct Fixture {
    root: TempDir,
    store: CharsetStore,
    sub: PathBuf,
    literal: PathBuf,
}

impl Fixture {
    fn start() -> Self {
        let root = tempdir().unwrap();
        let store = CharsetStore::new();
        for file in ["a.c", "c.c"] {
            fs::write(root.path().join(file), b"before\n").unwrap();
        }
        let out = execute_apply_patch(&store, root.path(), PATCH, None, None).unwrap();
        assert_eq!(out.batch_id, Some(1));
        let sub = root.path().join("sub");
        fs::create_dir(&sub).unwrap();
        let literal = sub.join("b1");
        fs::write(&literal, b"disk\n").unwrap();
        Self { root, store, sub, literal }
    }

    fn add_literal_history(&self) -> u64 {
        self.store
            .write_file_safe(&self.literal, "edited\n", Some(&sha1_hex(b"disk\n")), None, None, "edit")
            .unwrap()
            .undo_id
            .unwrap()
    }

    fn assert_files(&self, batch: &[u8], literal: &[u8]) {
        for file in ["a.c", "c.c"] {
            assert_eq!(fs::read(self.root.path().join(file)).unwrap(), batch);
        }
        assert_eq!(fs::read(&self.literal).unwrap(), literal);
    }
}

#[test]
fn journaled_collision_refuses_preview_and_apply_and_leaves_both_selectors_usable() {
    let f = Fixture::start();
    let literal_id = f.add_literal_history();
    for dry_run in [true, false] {
        let err = f.store.undo_last(Some("b1"), &f.sub, dry_run).unwrap_err();
        assert!(err.starts_with("[INVALID_INPUT; not_applied]"), "{err}");
        assert!(err.contains("\"./b1\"") && err.contains("\"batch:1\""), "{err}");
        f.assert_files(b"after\n", b"edited\n");
    }

    let batch = f.store.undo_last(Some("batch:1"), &f.sub, true).unwrap();
    assert_eq!(batch.len(), 2);
    let actions = f.store.undo_last(Some("batch:1"), &f.sub, false).unwrap();
    assert_eq!(batch.iter().map(|e| e.id).collect::<Vec<_>>(),
        actions.iter().map(|e| e.id).collect::<Vec<_>>());
    f.assert_files(b"before\n", b"edited\n");

    let file = f.store.undo_last(Some("b1"), &f.sub, false).unwrap();
    assert_eq!(file.len(), 1);
    assert_eq!(file[0].id, literal_id);
    assert_eq!(Path::new(&file[0].path).file_name().unwrap(), "b1");
    f.assert_files(b"before\n", b"disk\n");
}

#[test]
fn bare_batch_keeps_existing_scope_and_ignores_on_disk_file_without_history() {
    let f = Fixture::start();
    // A history for the same basename in another cwd does not make this selector ambiguous.
    let other = f.root.path().join("b1");
    fs::write(&other, b"other before\n").unwrap();
    let other_edit = f.store
        .write_file_safe(&other, "other after\n", None, None, None, "edit")
        .unwrap();
    assert!(other_edit.applied);

    let batch = f.store.undo_last(Some("b1"), &f.sub, false).unwrap();
    assert_eq!(batch.len(), 2);
    f.assert_files(b"before\n", b"disk\n");
    assert_eq!(fs::read(other).unwrap(), b"other after\n");
}

#[test]
fn whole_batch_eviction_leaves_only_the_live_literal_selector() {
    let f = Fixture::start();
    let literal_id = f.add_literal_history();
    // Push inert journal fixtures, not writes. The old batch is evicted as one group.
    for _ in 0..MAX_UNDO_ENTRIES - 2 {
        f.store.push_undo(UndoEntry {
            id: f.store.allocate_undo_id(),
            batch_id: None,
            op: "write".into(),
            abs_path: f.sub.join("journal-filler"),
            before: None,
            after: None,
            after_identity: None,
        });
    }
    let err = f.store.undo_last(Some("batch:1"), &f.sub, true).unwrap_err();
    assert!(err.starts_with("[NOT_FOUND;"), "{err}");
    let actions = f.store.undo_last(Some("b1"), &f.sub, false).unwrap();
    assert_eq!(actions.len(), 1);
    assert_eq!(actions[0].id, literal_id);
    f.assert_files(b"after\n", b"disk\n");
}
