# Model-task evaluation: Pi native `edit` versus enpin

English | [简体中文](./zh-CN/MODEL-EVAL.md)

---

## 1. Question and design

The [editing plan](EDITING-PLAN.md) separates engine timing from model-assisted task outcomes (§11.2) and asks for evidence that strict exact editing does not cost more model rounds than the host's native tools. This evaluation runs the same Pi host, model, prompt and tools against the same corpus, changing only whether the enpin extension is loaded.

| Element | Value |
| --- | --- |
| Host | Pi `1.8.0` (`--mode json --print`), tools allowlisted to `read,edit,grep,find`; no bash, no `write`, no MCP, no skills, no context files |
| Model | Zhipu `glm-5.3-flash`, thinking `low` (follow-ups: thinking `medium`; `glm-5.4`) |
| Arms | `baseline`: no extension. `charset`: `-e src/index.ts` at `81b4ebd`, zero-config (no `.enpin.json`) |
| Corpus | `github.com/Semi77/2026TI_gimbal` at `b163916` — a National Undergraduate Electronic Design Contest gimbal (two-axis F32C brushless motors, encoders, PID, ADC) with Chinese comments, Keil/CCS on Windows. The same tree naturally mixes 25 GBK files with 35 UTF-8 files and one file of mixed damaged bytes. CRLF throughout. Provenance and encoding census: `test/eval/corpus.json`. The corpus is not redistributed. |
| Variants | `natural` (bytes as cloned), `utf8` (every GBK file transcoded to UTF-8), `gbk` (every UTF-8 file transcoded to GBK), `natural-config` (natural plus a root `.enpin.json` declaring GBK with a narrowed candidate list). The damaged file is left untouched in all of them. |
| Tasks | 20 single-file edits with deterministic expected bytes: constants, macros, a cast, an operator, arguments, Chinese comments (GBK), a rename across three sites, two occurrences of the same text, disambiguation by neighbouring lines, a Chinese directory path and the damaged file. Reference bytes are produced by byte-level splicing, so untouched regions are the original bytes by construction. Frozen in `test/eval/tasks.json`. |
| Repetition | 3 runs per task per arm per variant: 6 × 20 × 3 = 360 runs. Each run copies the corpus into a fresh directory and starts a new session. |
| Outcome | `PASS` (bytes equal reference), `MOJIBAKE_*` (U+FFFD or `EF BF BD` present that was not in the original; `*_ACHIEVED` when the requested text is present), `TIMEOUT` (300 s), `UNCHANGED`, `DRIFT`, `DIVERGED`. `intact` means non-target bytes were preserved. Any change to another `.c`/`.h` file is recorded as collateral. |

The prompt names the file, states the change in Chinese, and asks for `read` then `edit` with no other modification. Token figures are provider-reported usage summed over assistant messages: `input`, `cacheRead`, `output`, `reasoning`, `total`.

## 2. Results

Per arm, 60 runs each (`test/eval/results/<variant>-<tool>.jsonl`):

| Variant / arm | PASS | Intact | Mojibake | Timeout | Turns | Edit errors | Tokens in | cacheRead | out | reasoning | total | Wall p50 | Wall mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| natural / baseline | 30 | 33 | 24 | 6 | 4.20 | 36 | 6,517 | 16,808 | 3,400 | 3,167 | 26,726 | 4.6 s | 42.8 s |
| natural / charset | **60** | **60** | 0 | 0 | 3.10 | 3 | 3,282 | 2,747 | 241 | 153 | **6,271** | 4.5 s | **4.7 s** |
| utf8 / baseline | 57 | 57 | 3 | 0 | 3.07 | 2 | 1,873 | 4,226 | 242 | 153 | 6,341 | 4.2 s | 4.7 s |
| utf8 / charset | **60** | **60** | 0 | 0 | 3.05 | 1 | 2,126 | 3,834 | 256 | 161 | 6,217 | 4.5 s | 4.8 s |
| gbk / baseline | 0 | 5 | 54 | 6 | 3.88 | 16 | 4,590 | 12,115 | 2,962 | 2,765 | 19,668 | 4.6 s | 38.0 s |
| gbk / charset | **60** | **60** | 0 | 0 | 3.07 | 3 | 1,761 | 4,205 | 239 | 156 | **6,206** | 4.6 s | **4.8 s** |

Across all 360 runs the native arm passed 87 of 180 and silently corrupted 81 files; enpin passed 180 of 180 with no corruption, no timeout and no collateral change. In the native arm the three `utf8`-variant mojibake runs are the damaged file.

**Where the native arm fails.** Every edit to a GBK file is wrong: ASCII-only changes (T01, T03, T05, T07, T08) apply at normal cost but replace every Chinese comment in the file with U+FFFD, and the model reports success. Changes that must type Chinese text (T02, T04, T06, T09) cannot match what the model sees: it re-reads, retries and reasons for 47k–164k tokens per run, then either corrupts the file or hits the 300 s limit. Reasoning tokens average 3,167 against 153 — the model thinks twenty times harder about mojibake.

**Where the two arms are equal.** On UTF-8 files where both arms pass, enpin is not more expensive: natural variant 6,413 vs 6,609 tokens per run (−3.0%), `utf8` variant 6,274 vs 6,515 (−3.7%), with the same number of turns (3.2 vs 3.2, 3.1 vs 3.1). The measured saving therefore comes entirely from avoided rework on non-UTF-8 files.

**Medians hide the tail.** On the natural corpus the native arm's median run costs 6,780 tokens against 6,217, and three turns each; its 90th-percentile wall time is 273 s against 5 s. A typical ASCII-only edit of a GBK file (T01, T03, T05, T07, T08) costs the native arm 6,063 tokens and enpin 5,724 — the same money, but 0 of 15 native runs preserve the file. The Chinese-comment family (T02, T04, T06, T09) averages 107k tokens and 8.6 turns for the native arm against 5.6k and 3.0 for enpin.

**The model does not surface the problem.** Of the 81 corrupted native runs, 78 end with the model stating the change is done ("已完成…"). Only 13 of 120 native runs on non-UTF-8 files mention the encoding or garbled text in their final reply, and 7 of those are timeouts.

**Diagnostics.** All seven enpin edit errors are the two-occurrence task (T16): `[NOT_FOUND; not_applied] Could not exactly locate edits[0] … Actual source lines …`. The model widened `oldText` on the next call and passed every time. The native arm produced 54 edit errors across the same task set.

**The damaged file (T10).** `new/SYSTEM/usart/usart.c` is mostly UTF-8 with every `。` truncated to `E3 80 3F` and four GBK lines in the middle. Only GBK round-trips those bytes, so the classifier reports `cjk:GBK` and the model sees mojibake for the UTF-8 portion. The ASCII edit still writes back byte-exactly (3/3 PASS in every variant), while the native arm corrupts it (9/9). enpin guarantees byte preservation here, not a correct view; Chinese-text edits on such a file would not match and were not tested.

## 3. Follow-ups: thinking level and a stronger model

Two more pairs ran on the natural variant only (60 runs each, `test/eval/results/natural-<tool>-<suffix>.jsonl`):

| Natural / arm | PASS | Mojibake | Timeout | Unchanged | Turns | Tokens | Reasoning | Wall mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| baseline, glm-5.3-flash, low (main) | 30 | 24 | 6 | 0 | 4.20 | 26,726 | 3,167 | 42.8 s |
| baseline, glm-5.3-flash, medium | 30 | 24 | 6 | 0 | 4.10 | 22,575 | 3,046 | 41.5 s |
| baseline, glm-5.4, low | 30 | 23 | 4 | 3 | 3.88 | 20,256 | 3,068 | 47.4 s |
| charset, glm-5.3-flash, low (main) | 60 | 0 | 0 | 0 | 3.10 | 6,271 | 153 | 4.7 s |
| charset, glm-5.3-flash, medium | 60 | 0 | 0 | 0 | 3.07 | 6,270 | 155 | 4.9 s |
| charset, glm-5.4, low | 60 | 0 | 0 | 0 | 3.05 | 6,091 | 157 | 6.1 s |
| baseline, glm-5.3-flash, low, `.enpin.json` = GBK | 30 | 24 | 6 | 0 | 4.07 | 23,910 | 3,119 | 41.0 s |
| charset, glm-5.3-flash, low, `.enpin.json` = GBK | 60 | 0 | 0 | 0 | 3.05 | 6,706 | 152 | 4.8 s |

Neither more thinking nor a stronger model changes the native outcome: the tool rewrites the bytes whatever the model decides, and the model still reports success. Reasoning tokens in the native arm stay near 3,000 at every setting — the extra thinking is triggered by mojibake, not by the level. glm-5.4 gave up without writing in three runs (counted as unchanged) but was still wrong on all 15 ASCII-only GBK edits. enpin's cost is flat across both dimensions (6,091–6,271 tokens, 153–157 reasoning, three turns). A configured deployment (`.enpin.json` with `sourceEncoding: "GBK"` and a narrowed candidate list at the corpus root, `natural-config` variant) reproduces the split exactly: 30/60 against 60/60, because existing files are still classified by their bytes and the declared encoding only governs ASCII and new files.

## 4. Interpretation and limits

- Zero-config enpin is strictly better on this corpus: 100% byte-correct against 48%, 65% fewer tokens overall (77% on the natural corpus), one-sixth of the wall time overall (one-ninth on the natural corpus), and no measurable overhead on UTF-8 files.
- The native arm's "successes" on GBK files are the dangerous case: the tool and the model both report completion and the file loses its comments.
- One contest codebase, one model family, Chinese prompts, single-file deterministic edits, three repetitions. Multi-file refactors, compile or test verification and other models are outside this run. Token counts are provider-reported; monetary cost was not computed.
- Timeouts count as failures; they are the model still working at 300 s, not a tool crash.

## 5. Reproduction

The harness lives in `test/eval/` and keeps the corpus and generated files under `%TEMP%\charset-eval` (override with `EVAL_WORK`). It needs a global Pi install with a configured provider; `EVAL_MODEL`, `EVAL_THINKING` and `EVAL_TIMEOUT_MS` override the defaults.

```powershell
$work = Join-Path $env:TEMP 'charset-eval'
New-Item -ItemType Directory -Force -Path "$work/cand" | Out-Null
git clone https://github.com/Semi77/2026TI_gimbal.git "$work/cand/Semi77_2026TI_gimbal"
git -C "$work/cand/Semi77_2026TI_gimbal" checkout b163916211596d0185bfd7147ed2b39e57b37454
node test/eval/build-tasks.cjs      # validates uniqueness and writes tasks.json
node test/eval/build-variants.cjs   # natural / utf8 / gbk plus per-variant task files
foreach ($v in 'natural','utf8','gbk') { foreach ($t in 'baseline','charset') {
    node test/eval/run.cjs $v $t --reps 3 --workers 4
} }
node test/eval/report.cjs "$work/results"
```

Raw records for the 360 main runs and 360 follow-up runs are committed under `test/eval/results/`. Each line holds the outcome, hashes, tool counts, edit-error excerpts, per-message usage sums and wall time for one run.
