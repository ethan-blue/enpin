# Design review: the encoding-safety approach re-examined

English | [简体中文](./zh-CN/DESIGN-REVIEW.md)

---

This is a senior-engineer pass over the whole approach, written after the audit and optimization round that followed `d2da356`. It separates what the evidence supports from what I would change with unlimited time, and it names the changes I would not make. Numbers come from the records under `test/perf/results/`.

## 1. What holds up

- **Deterministic in-process classification with an exact round-trip as the safety primitive.** Every guarantee the project makes — Gate 1, Gate 3, the edit snapshot, byte-exact untouched regions — rests on one question: "do these bytes decode and re-encode to themselves under encoding X?" That is the right primitive. It is cheap to test, impossible to fake, and it is what the model evaluation showed the native tools lack: 81 silently corrupted files out of 180 native runs, each reported as success.
- **One plan for preview and execution, bound to a snapshot.** The stale-plan and stale-read cases are boring in the best way: they fail before any write, and the tests prove the bytes did not move.
- **Byte-level reference tests instead of string assertions.** Every regression in this round was caught by a test that compared buffers: the whole-body deletion cases, the hard-link refusal, the Gate 3 bypass, the sibling-inference rewrite. String comparisons would have hidden all four.
- **The measured posture on Raw splice.** Profiling showed diff generation, not codec work, dominating at large sizes. Leaving Raw splice unimplemented was the right call and remains so.

## 2. Where the design cost more than it should

The audit found one pattern behind most of the waste: **the classifier always computed the exhaustive candidate list, and every consumer paid for it, although only `/enpin-init` ever reads the list.** `grep` needed the verdict; `read`, `write` and `edit` needed the narrowest candidate; nobody needed all seven round-trips.

That pattern also hid two real bugs. Classifying the same bytes a second time "under the inferred rule" turned an `unknown` verdict into `config/undecidable`, so the UNKNOWN notice never fired in zero-config mode and `write` was allowed to overwrite undecodable bytes as UTF-8. The fix was to reuse the first verdict instead of recomputing under a preference — the bug disappeared with the waste.

A third finding mattered more than any cost: **a byte-exact round-trip does not identify an encoding family.** Most Big5, Shift_JIS and EUC-KR text also decodes and re-encodes losslessly as GBK, as different characters, so the fixed candidate order read those files as GBK mojibake and would have written new text into them as GBK — a mixed-encoding file with every gate silent. The fix decides the family from the decoded text (common and frequent Han characters, kana plus common kanji, frequent Hangul) and refuses non-ASCII writes when the evidence is thin. It is a heuristic, and the design now says so instead of presenting a fixed order as determinism.

Two more costs had never been measured: the sibling scan ran on every read of an ASCII file and every new-file write (90 ms each time in a legacy directory), and a pure-ASCII hit line in `grep` triggered classification and a file read although ASCII is identical in every supported encoding.

| Change | Effect (Windows 11, Node 24.18.0) |
| --- | --- |
| Narrowest-first classification, verdict reuse, sibling cache | Read legacy 408 KB file 36 → 8 ms; ASCII read in a legacy directory 89 → 28 ms cold, 93 → 1.9 ms with the directory cache |
| ASCII-line grep fast path | Identifier search over 60 GBK files 293 → 44 ms cold, which is ripgrep's own scan time |

## 3. What I would change with unlimited time

Ranked by expected value, not by ease.

1. **Split the verdict into "identifiable" and "exhaustive".** `exhaustive` is currently an option on a shared cache entry, which works but needs a `limited` flag to stay correct. A dedicated `candidatesFor(bytes)` query used only by `/enpin-init`, with the shared cache holding only the narrow-candidate verdict, would remove the flag and the subtlety.
2. **Lenient read, strict write.** A GBK file that uses one of the duplicate byte sequences fails the round-trip and is `unknown` today: it cannot be read, searched or edited. Displaying it with the narrowest candidate that decodes without U+FFFD is always correct for the reader, while `write` and `edit` can keep demanding the exact round-trip. Measure how often real corpora hit this before building it; the model evaluation corpus did not.
3. **Use ripgrep's `--context` when the pass encoding matches the file.** Context lines would come straight from rg for the common case, and only mismatched-pass hits would need our own decode. The dense-context output format and the limit cutoff make this fiddlier than it looks, which is why it is not done.
4. **Window the display diff around the planned ranges.** At 10 MiB the host's Myers diff is the largest phase in every codec. The plan already knows the changed ranges; a diff built from them would be exact and linear. This is host-side behavior shared with the native `edit`, so it is an upstream contribution as much as a local one.
5. **A native codec, only if the numbers demand it.** The remaining cold cost is one decode-and-encode per hit file at roughly 100 MB/s in iconv-lite. A prebuilt N-API GB18030/GBK codec would be 10–20× faster and is the only route to another order of magnitude; it must be proven byte-identical to iconv-lite by exhaustive table comparison first, and it adds a per-platform dependency. Current numbers do not justify it.
6. **Take synchronous filesystem calls off the event loop.** `classifyFileCached` (stat, read), `findRg` (spawn) and the Windows console probe are synchronous. They are cached and short, but they run inside the host's loop. The grep data handler is synchronous by nature; the rest can be made async at the call sites that already are.
7. **Decide the language of tool messages.** Errors are Chinese with English code prefixes, docs are bilingual. I would make machine-facing messages English and keep the guidance in both docs, because a tool error that a non-Chinese contributor cannot read is a support cost. This is a product decision, not a technical one.
8. **Shrink the configuration surface.** `readStrategy: "config"`, `protectUtf8`, `drop-to-gb18030` and `force` each guard a tested branch, and the matrix is hard to hold in one head. `protectUtf8: false` is `writeIntent` under another name; `readStrategy: "config"` changes only the display and could be a `read` option instead of a project setting.
9. **One invalidation model.** Four caches (classifier, config directory, sibling inference, grep line source) use three different evidences: mtime and size, a config generation counter, and a stat signature. A single "evidence" abstraction with one test suite would make staleness reasoning uniform.
10. **Property tests for the classifier and the stream transcoder.** The edit planner has them; the classifier deserves random valid GBK, Big5 and UTF-8 streams checked against an independent decode, and the chunk splitter deserves random split points.

## 4. Borrowing from Aider

Aider's reliability model, read from its source at `5dc9490`, is lean in the right way: an edit applies only when its search block matches exactly, every applied change is committed to git, and `/undo` undoes only commits Aider itself made in the session, after checking that the files are not dirty since, that they existed before, and that nothing was pushed. The extension now mirrors that contract without owning the user's git: a session journal records the bytes before every verified write, `/enpin-undo` restores them only while the file is unchanged since (so newer work is never clobbered), and the optional `autoCommit` stages and commits only the file the extension wrote, exactly as Aider does with `git commit -- <files>`. What was not borrowed: committing by default (the host owns its own git workflow) and the lint-and-revert loop (out of scope for an encoding extension).

## 5. What I would not change

- **Raw byte splicing, more edit modes, multi-file transactions.** The plan's own stop condition — do not expand the abstraction layer once the measured goal is met — still holds, and the measurements still do not call for them.
- **The exact-match contract.** The model evaluation showed the strict contract costs nothing on UTF-8 files (3–5% fewer tokens than the native fuzzy matcher) and saves 65% overall. Loosening it would give the savings back.
- **Zero-config as the default.** It is what makes the extension useful without a configuration file, and this round removed its hidden costs instead of trading them for configuration.
