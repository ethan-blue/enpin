# Editing engine design and reading guide

The [original design, transcribed from the Chinese Word document](zh-CN/EDITING-PLAN.md), was written against enpin 0.1.4 at `bed85e5367a7f6d502ac993d46571548e9ce4d63`. It preserves the original estimates, proposals, architecture diagram, test scenarios and pinned sources. Read the [implementation and benchmark record](PROGRESS.md) for measured results.

| Task | Contract to preserve |
| --- | --- |
| T01 | Freeze the Pi host, edit parameters, failure states and baseline corpus. |
| T02 | Resolve all exact replacements against one snapshot. Count overlapping occurrences and reject ambiguous edits. |
| T03 | Use one edit plan for preview and execution. |
| T04 | Scope observed versions to the session. Preview must not approve a newer file. |
| T05 | Serialize writes per file, verify identity and bytes before replacement, then read back. Preserve encoding, BOM and line endings. |
| T06 | Return bounded diagnostics from actual source, including the failed edit index and commit state. |
| T07 | Check original bytes after rejection and untouched bytes after success. Exercise Windows file sharing and the supported host matrix. |
| T08 | Compare matched cold and warm workloads, retain raw measurements, verify packaging and maintain both documentation languages. |

Sections 5–8 of the original give the matching, concurrency, encoding and error contracts. Sections 10–12 describe the release gates and separate engine timing from model-assisted task outcomes. Appendix A provides interface sketches, B records the historical probes, and C identifies the source revisions. Raw byte splicing, Hashline, unified diff input, automatic indentation recovery and multi-file transactions require separate evidence and design.
