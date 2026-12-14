# 精确编辑引擎

[English](../EDIT-ENGINE.md) | 简体中文

## 契约

- 每次只编辑一个已存在、可写的普通文件。目标为软链接或硬链接、原字节损坏、读取编码与字节判定冲突、含裸 CR 或混合行尾时拒绝编辑。多个传统编码都能无损往返时，按配置偏好与候选顺序判定。
- `edit` 在同一不可变快照与共享预览之上支持四种编码安全编辑模式（每次调用只传一种）：
  - **Search/Replace（`edits`）**：精确唯一匹配 `oldText -> newText`（默认 Pi 契约）。
  - **Hashline（`hashlines`）**：基于内容哈希的行锚定编辑（`replace` / `delete` / `insert_after` / `insert_before`），配合 `read(hashlines=true)`、`read(outline=true)` 或 `grep(hashlines=true)`（或 `.enpin.json` 中 `"hashlines": true`）生成的 `<行号>:<2位十六进制>` 标签；兼容 `:`/`#`/`L` 锚点方言、安全剥离回显前缀、修改后自动回传新锚点与行偏移（连续编辑免重读）并内置 `NOOP_LOOP` 防死循环护栏；若目标行发生偏移或改动，立即以 `HASH_MISMATCH` 拒绝并返回去重后的 ±2 行上下文与 ±25 行漂移提示，一轮即可自纠。
  - **Apply Patch（`patch`）**：单文件标准 unified diff（`@@ -a,b +c,d @@`）、Codex 块（`@@ [标题]` / `*** End of File`）或 Aider `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` 块（单文件模式显式拒绝 `*** Move to:`）。跨多文件的 Codex `*** Begin Patch`（含 `*** Hashline File:`）、Aider 多文件 `SEARCH/REPLACE` 与 `diff --git` 补丁使用独立注册的 `apply_patch` 工具，具备全有或全无预检、有序多路径加锁、TUI 差异渲染、可选的单次路径限定 Git 提交（`autoCommit`），并支持按批次选择 `/enpin-undo`。批量撤销先预检全部选中项，再逐文件恢复或删除。执行中出错或取消可留下部分结果；应用和撤销批次都不是跨文件事务。
  - **Whole File（`wholeFile`）**：整文件替换，自动保留原编码、BOM 与统一行尾，内容一致时返回 `unchanged` 不写盘。
- 所有 `oldText` 在同一原始快照中查找；只兼容源文件统一的 CRLF/LF 表示。空查找文本、重复命中（包括自身相互重叠的命中），或者多项替换范围相交，都会拒绝整批。空替换表示删除。后一项不能匹配前一项新插入的内容。
- 不自动模糊替换、调整缩进，引号、全角半角或 Unicode 规范形式也不自动变更。失败提示只取少量真实原文，不会自动用提示里的内容替换。
- 保留原始编码、BOM 和未编辑区域。原有 LF/CRLF 一致时，新文本沿用其行尾。末尾换行只有明确被编辑时才变化；原本没有任何换行的文件允许引入单一行尾样式。原样替换返回 `unchanged`，不写盘、不改时间戳。
- 本会话成功读取文本后记录已读版本；预览和工具的内部读取不刷新它。执行若复用预览，仍受预览时的字节、文件身份与生效配置约束。出现陈旧版本时先重新读取，再发起新调用。
- 同一进程内，同一路径的编辑和写入串行执行。替换前检查编码和取消状态，替换后读回核对字节。替换一旦开始，如实报告结果；校验失败后不自动重试或回滚。
- 同目录临时文件加原子替换用于本地文件。最后的身份和字节复核只能缩小外部进程竞态窗口。这不是跨进程原子比较交换、跨文件事务或断电持久性承诺；特殊 ACL、扩展流和网络盘未验收。

## 失败后怎么做

| 结果 | 下一步 |
| --- | --- |
| `NOT_FOUND`、`AMBIGUOUS_MATCH`、`OVERLAPPING_EDITS`、`INVALID_INPUT` | 重读，拿唯一的原文或拆成不交叠的替换范围。 |
| `HASH_MISMATCH` | 一个或多个 Hashline `<行号>:<2位十六进制>` 锚点与当前文件不匹配。根据错误信息中给出的真实 `<行号>:<哈希>\|...` 重新提交。 |
| `STALE_READ`、`STALE_PLAN` | 查看内容或配置变更后重新发起编辑。 |
| `UNENCODABLE`、`UNSUPPORTED_FILE` | 检查编码或调整替换内容。如果编辑结果会被判为二进制，写入前即拒绝。显式转码用 `write`。 |
| `AMBIGUOUS_ENCODING` | 字节可按多个编码家族无损往返，无法确定真实编码。纯 ASCII 替换允许；其他内容需在 `.enpin.json` 中声明 `encoding`。未写入任何内容。 |
| `CANCELLED` | 尚未开始替换。 |
| `TEMP_WRITE_FAILED` | 临时文件准备失败，未尝试替换目标。检查磁盘空间和写权限。 |
| `VERIFY_FAILED`、`COMMIT_UNKNOWN` | 重新读取磁盘，不要盲目重试或回滚。 |

## 候选版验收

使用 Node 22.19+ 或 Node 24，执行 `npm ci` 和 `npm run verify`。先覆盖锁文件固定的 Pi，再验证实际使用的宿主版本。Linux 通过不代表 Windows 实际文件占用和路径场景通过。建议先在一次性 Git 副本上试，再使用真实旧工程。

PowerShell 下可选跑端到端性能采样：

```powershell
$env:CHARSET_BENCH_OUT = "$PWD/edit-bench.json"
npx vitest run test/perf/edit-engine.bench.test.ts
```

语料由测试生成并逐字节检查：UTF-8、GBK、GB18030 和 UTF-16LE，约 10 KiB、100 KiB、1 MiB，以及 1、5、20 次替换。请在同一机器、文件系统、Node 和 Pi 版本下采样，保留字节校验。报告单列每组首次执行（并非每次都重启进程）、原始热路径样本与测试进程峰值 RSS。

`CHARSET_BENCH_SIZES`（KiB）与 `CHARSET_BENCH_EDITS` 替换默认网格，`CHARSET_BENCH_FILTER` 按 `encoding:KiB:edits` 选取用例，`CHARSET_PHASES_SIZES` 对分阶段探针做同样的事。10 MiB 属于压力诊断，不是预算目标。搜索计时有各自的按需探针：`CHARSET_HITS_TIMINGS`（`test/perf/grep-hits.test.ts`）、`CHARSET_GREP_TIMINGS`、`CHARSET_TREE_TIMINGS`、`CHARSET_DENSE_TIMINGS` 与 `CHARSET_LOOKUP_TIMINGS`。`.github/workflows/bench.yml` 可按需在托管 Ubuntu 与 Windows runner 上运行全部探针并将 JSON 作为产物上传。
