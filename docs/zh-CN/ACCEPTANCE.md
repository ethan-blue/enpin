# 验收与测试矩阵

[English](../ACCEPTANCE.md) | 简体中文

---

## 验证命令

```bash
npm run typecheck       # tsc --noEmit (0 错误)
npm test                # vitest run；输出当前通过与跳过计数
npm run check:release   # 核对版本同步、变更日志、Markdown 链接与打包清单
npm run verify          # 依次执行 typecheck + test + check:release
```

下表用于对照预期行为与测试位置，不是当前版本的实时 CI 报告。请运行上方命令验证本次检出代码，并同时查看失败和跳过项：宿主集成测试、平台相关测试受本机环境影响。Windows 测试通过不能证明 POSIX 权限或符号链接行为已实测，性能 smoke 阈值也不代表延迟承诺。

## 1. 端到端验收矩阵（A-01 ~ A-24）

| 编号 | 验收场景 | 状态 | 验证位置 |
|---|---|---|---|
| A-01 | GBK 中文文件读取 | PASS | `test/acceptance.test.ts`（含整树未修改文件 SHA-256 对照） |
| A-02 | `edit` 工具替换 GBK 中文与数值，保持原编码与 `CRLF` | PASS | `test/acceptance.test.ts`、`test/host-integration.test.ts` |
| A-03 | 无 `.enpin.json` 目录下的零配置自适应读写与同目录邻居推断 | PASS | `test/zero-config.test.ts`、`test/operations.test.ts` |
| A-04 | UTF-8 BOM 文件编辑后保留单个 BOM | PASS | `test/acceptance.test.ts`、`test/roundtrip.test.ts` |
| A-05 | 纯 ASCII 源文件首次写入中文按 `override` 写为 GBK | PASS | `test/acceptance.test.ts`、`test/roundtrip.test.ts` |
| A-06 | 新建 `.c`/`.h` 按 `newFileLineEnding` 写 `GBK + CRLF`，新建文档写 `UTF-8` | PASS | `test/acceptance.test.ts`、`test/operations.test.ts` |
| A-07 | 无末尾换行文件编辑后不追加换行 | PASS | `test/acceptance.test.ts`、`test/operations.test.ts` |
| A-08 | 混合换行（`CRLF` + `LF`）文件可读，拒绝 `edit` 与 `write` 且磁盘字节不变 | PASS | `test/acceptance.test.ts`、`test/operations.test.ts`、`test/regressions.test.ts` |
| A-09 | 不可映射字符（如 `䶇` 写入 GBK）被闸门 1 拦截，不产生 `0x3F` | PASS | `test/gates.test.ts`、`test/acceptance.test.ts` |
| A-10 | 截断或未知字节序列判为 `UNKNOWN`，拒绝写入 | PASS | `test/classify.test.ts`、`test/resolve.test.ts`、`test/gates.test.ts` |
| A-11 | PNG/JPEG/GIF/WebP/BMP 图片原样读取并返回 `image` 内容块 | PASS | `test/operations.test.ts`、`test/acceptance.test.ts` |
| A-12 | GBK 与 UTF-8 混合目录搜索中文，双侧命中且不重复计数 | PASS | `test/grep.test.ts`、`test/acceptance.test.ts`、`test/perf/grep-scale.test.ts` |
| A-13 | `grep` 支持 `glob`、`literal`、`ignoreCase`、`context`、`limit` 与 `AbortSignal` 取消 | PASS | `test/grep.test.ts`、`test/perf/grep-scale.test.ts` |
| A-14 | 默认排除 `.git`、`.svn`、`.hg`、`node_modules` 副本 | PASS | `test/grep.test.ts`、`test/acceptance.test.ts` |
| A-15 | 配置文件 JSON 语法损坏时输出警告并按默认值保护受管文件 | PASS | `test/acceptance.test.ts`、`test/resolve.test.ts` |
| A-16 | 读取后文件被外部修改或删除，再次写入时检测基线冲突并拒写 | PASS | `test/acceptance.test.ts`、`test/operations.test.ts`、`test/regressions.test.ts` |
| A-17 | 落盘后自校验发现外部并发改写时报错并保留磁盘现场，不回滚覆盖外部新内容 | PASS | `test/gates.test.ts`、`test/regressions.test.ts` |
| A-18 | 只读文件或锁冲突写入失败时如实报错并清理 `.tmp` 临时文件 | PASS | `test/acceptance.test.ts`、`test/gates.test.ts` |
| A-19 | 同一文件 20 路并发写入串行化，无交错损坏与临时文件残留 | PASS | `test/concurrency.test.ts` |
| A-20 | 配置文件修改或会话重载后自动失效缓存 | PASS | `test/resolve.test.ts`、`test/edit-preview.test.ts` |
| A-21 | 子会话工具继承 | 未覆盖 | 取决于宿主子会话创建方式，已在 [`README.zh-CN.md`](../../README.zh-CN.md) 边界表说明 |
| A-22 | 宿主真实加载器加载 `src/index.ts` 与 RPC 模式启动 | PASS | `test/host-integration.test.ts` |
| A-23 | 非 UTF-8 文件 `edit` 预览 diff 计算与缓存失效 | PASS | `test/edit-preview.test.ts` |
| A-24 | npm 包内容、链接及干净目录安装加载验证 | PASS | `tools/check-release.mjs` 与[候选版验收记录](PROGRESS.md) |
| A-25 | 所有编辑在同一快照中按唯一精确匹配定位；歧义（包括自身重叠的命中）和相交范围在写入前拒绝 | PASS | `test/edit-plan.test.ts`，契约见 [`EDIT-ENGINE.md`](EDIT-ENGINE.md) |
| A-26 | 预览与执行共用同一计划；预览过期或参数变化时以 `STALE_PLAN` 拒绝 | PASS | `test/edit-preview.test.ts`、`test/edit-transaction.test.ts` |
| A-27 | 已读版本按会话隔离：模型可见读取后文件被外部修改则报 `STALE_READ`；预览与内部读取不刷新该版本 | PASS | `test/edit-preview.test.ts`、`test/edit-transaction.test.ts` |
| A-28 | UTF-8 BOM、GBK、GB18030、UTF-16LE/BE 编辑保持编码、BOM、行尾、EOF 及未触及字节；不可编码、会被判成二进制以及整份删空的输出在写入前拒绝且不动字节 | PASS | `test/edit-transaction.test.ts`、`test/roundtrip.test.ts` |
| A-29 | 替换前复核文件身份与字节，替换后回读；`TEMP_WRITE_FAILED`、`VERIFY_FAILED`、`COMMIT_UNKNOWN` 均带提交状态且从不回滚 | PASS | `test/edit-transaction.test.ts`、`test/edit-win-lock.test.ts` |
| A-30 | `edit` 与 `write` 均拒绝符号链接、硬链接和只读目标，原始字节不变 | PASS | `test/edit-transaction.test.ts`、`test/regressions.test.ts` |
| A-31 | 失败诊断取自真实原文，JSON 转义后仍不超过 4 KiB | PASS | `test/edit-plan.test.ts` |
| A-32 | 在混编码语料上用模型驱动任务对照原生 `edit` 与 enpin | PASS | `test/eval/` 脚本与原始记录；结果见 [`MODEL-EVAL.md`](./MODEL-EVAL.md) |
| A-33 | 零配置下无法判定的字节保持 `unknown`：`read` 给出 UNKNOWN 提示，`edit` 与 `write` 均拒绝 | PASS | `test/zero-config.test.ts` |
| A-34 | 兄弟推断与穷尽候选列表得到相同的编码与行尾，按目录缓存，兄弟文件变化后重算 | PASS | `test/zero-config.test.ts` |
| A-35 | 纯 ASCII 命中行无需读取文件即可显示，编码无法判定的文本亦然；绝不暴露二进制文件 | PASS | `test/grep.test.ts` |
| A-36 | 按解码后的文本区分 CJK 家族：零配置下 Big5、GBK、Shift_JIS、EUC-JP、EUC-KR 文件各按自身编码读取，包括短注释与混有其他文字的文件 | PASS | `test/family.test.ts`、`test/classify.test.ts` |
| A-37 | 没有文字证据的字节标记 `crossFamilyAmbiguous`：读取时警告，非 ASCII 的 `write`/`edit` 以 `AMBIGUOUS_ENCODING` 拒绝，ASCII 替换允许，声明的 `encoding` 优先 | PASS | `test/family.test.ts` |
| A-38 | 每次通过验证的写入都记入日志并可用 `/enpin-undo` 撤销：恢复写入前的精确字节，删除新建文件，文件其后有变化或被删除时拒绝，并同步已读版本 | PASS | `test/undo.test.ts`，命令注册见 `test/host-integration.test.ts` |
| A-39 | 启用 `autoCommit` 时只把写入的文件提交到 git，其他已暂存改动保持暂存；提交失败只产生提示，不影响写入 | PASS | `test/undo.test.ts` |

## 2. 测试套件分布

| 测试文件 | 覆盖内容 |
|---|---|
| `test/classify.test.ts` | 16 类样本编码判定、UTF-8 优先级、单字节排除、1MB 判定延迟与缓存 |
| `test/converter.test.ts` | 编码别名规整、GB 族识别、不可映射字符检测与 `\uXXXX` 转义 |
| `test/regressions.test.ts` | GBK 合法问号与 Emoji；UTF-8/UTF-16 行尾与 BOM；读取后外部删除与重命名前冲突检测；跨平台路径键；不支持的 Shell 编码透传；Rust 正则；POSIX 权限与符号链接拦截（按平台条件执行） |
| `test/config.test.ts` | `.enpin.json` 向上查找、override 特异度评分与配置校验 |
| `test/resolve.test.ts` | 读写决策矩阵、`writeIntent` 判定、UTF-8 保护、BOM 规则与配置热更新 |
| `test/gates.test.ts` | 闸门 1（`error`/`escape`/`drop-to-gb18030`）、闸门 2（写后回读保留磁盘现场）、闸门 3 |
| `test/roundtrip.test.ts` | 12 种编码 `read -> write` 逐字节无损往返、纯 ASCII 转 GBK、`CRLF` 幂等性 |
| `test/utf8-protect.test.ts` | GBK 目录树内 UTF-8 文件保护与整树混合编码读写校验 |
| `test/line-endings.test.ts` | `CRLF`、`LF`、`MIXED` 与 `NONE` 行尾识别与还原 |
| `test/operations.test.ts` | `read`/`write`/`edit` 工具操作、`newFileLineEnding`、混合换行拦截、SHA-1 基线校验 |
| `test/grep.test.ts` | 多趟编码搜索、逐文件判定过滤、上下文按文件编码解码、零配置多编码搜索 |
| `test/edit-preview.test.ts` | 预览与执行共用计划、过期计划与过期读取拒绝、流式参数只渲染最新一次 |
| `test/edit-plan.test.ts` | 纯函数精确规划：含重叠命中的唯一性、批量相交、CRLF 映射、原样替换与显式 EOF 修改的区分、有界诊断、100 次乱序批次对照独立拼接 |
| `test/edit-transaction.test.ts` | 多编码字节级编辑安全、BOM 与 EOF 保持、整份删空、链接与只读目标、会话快照、取消与提交故障注入 |
| `test/edit-win-lock.test.ts` | 原生 Windows 共享占用超过重试窗口（仅 Windows） |
| `test/shell.test.ts` | 流式 Shell 输出转码、跨块多字节拆分、尾部截断 UTF-8 识别、单文件读取命令识别 |
| `test/sysnote.test.ts` | 条件式系统提示注入与 `tool_result` 消息队列 |
| `test/zero-config.test.ts` | 零配置自适应读写编辑与同目录邻居编码推断 |
| `test/scan-init.test.ts` | `tools/scan-encoding.mjs` 参数校验、`--init` 工程声明提取、最窄编码选择与 `--damaged` |
| `test/concurrency.test.ts` | 单文件 20 路并发串行化写入与多文件并发写入 |
| `test/host-integration.test.ts` | 扩展注册、`/enpin-status` + `/enpin-init` + `/enpin-scan` 脚手架命令与 `discoverAndLoadExtensions` 加载器验证 |
| `test/perf/io-latency.test.ts` | 300 次 8.7KB GBK 读写循环与 1MB 文件读写延迟 |
| `test/perf/grep-scale.test.ts` | 2000 个 GBK/UTF-8 混合文件搜索与 `AbortSignal` 取消延迟 |
| `test/perf/grep-mismatched-pass.test.ts`、`test/perf/search-tree.test.ts` | 错误编码趟正则命中拒绝并保持 GBK 上下文与行号、子进程收尾、按需计时探针 |
| `test/perf/grep-hits.test.ts` | 逐命中文件访问：多 GBK 文件分散命中、ASCII 行标识符搜索与大文件深处单命中，冷热分类器；`CHARSET_HITS_TIMINGS` 按需计时
| `test/perf/read-zero-config.test.ts` | 零配置读取路径：传统编码文件、传统编码兄弟中的 ASCII 文件、目录缓存、读取加编辑；`CHARSET_READ_TIMINGS` 按需计时 |
| `test/perf/grep-native-vs-charset.test.ts` | 按需在相同的 UTF-8 与 GBK 树上同台运行原生与编码感知 grep（`CHARSET_NATIVE_VS`）：延迟、命中数、U+FFFD 与中文显示；只断言本扩展的结果 |
| `test/edit-modes.test.ts` | 四种编辑模式（Hashline、Search/Replace 与 Aider 块、单/多文件 Codex 与 unified diff Apply Patch、Whole File）、100 组 Hashline 乱序置换不变性、100 组 unified diff 往返一致性、多文件全有或全无预检与无死锁并发 |
| `test/invariants.test.ts` | 穷举 DFA 往返证明（23.1 万字节序列）、BMP 可编码性证明（65.5 万项）、RFC 3629 尾部截断证明、200 组窗口 diff 逐字节一致测试与历史缺陷属性测试 |
| `test/family.test.ts` | 五个 CJK 家族的跨家族消歧、歧义拒绝与 ASCII 放行、声明覆盖、兄弟推断按家族、Big5 编辑往返 |
| `test/undo.test.ts` | 会话撤销日志：写入与编辑后恢复、删除新建文件、拒绝条件、已读版本同步、路径限定自动提交及其失败提示 |
| `test/perf/edit-engine.bench.test.ts`、`test/perf/edit-engine-phases.bench.test.ts` | 按需启用的 36 场景编辑基准与分阶段计时（`CHARSET_BENCH_OUT`、`CHARSET_PHASES_OUT`）；原始样本在 `test/perf/results/` |
| `test/eval/` | 原生与 enpin 成对模型任务对照的脚本、冻结任务集、语料来源与原始记录；用 Node 运行，不属于 vitest |
