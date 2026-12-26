# 版本变更日志

[English](./CHANGELOG.md) | 简体中文

本文件记录项目的重要版本变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与[语义化版本](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

## [0.3.5] - 2026-12-26

- **Pi 内置工具身份标识与常驻身份提示（`#2`）（`src/index.ts`、`src/sysnote.ts`、`skills/enpin-rules/SKILL.md`、`docs/zh-CN/{INSTALL,COMPATIBILITY,MCP-AND-MULTI-AGENT}.md`）**：为全部五个被覆盖的 Pi 内置工具描述添加 `[enpin] ` 前缀、在 `promptSnippet` 中标明 `via enpin` 并使用 `<tool> (enpin)` 标签；通过 `piSystemNoteFor` 注入精简常驻 `PI_IDENTITY_NOTE`（支持按行幂等去重与 `/enpin-init` 缓存刷新，同时在零配置目录继续保持 `systemNoteFor(cwd) === null`）；并更新中英文安装、兼容性与多客户端文档。
- **Windows 闸门 2 `WRITE_VERIFY_FAILED`、重试/长路径加固与 NTFS USN 热读快路径（`rust/crates/enpin-core/src/{store,lock}.rs`、`rust/crates/enpin-core/src/store/{staged_file,wal_recovery}.rs`）**：在无备用数据流的 FAT/FAT32/exFAT 卷上跳过流枚举并仅对 Windows 瞬态打开/共享冲突错误码（`5`/`32`/`33`/`303`）执行有界重试，消除 `WRITE_VERIFY_FAILED` 误报且绝不掩盖真实字节失配或 `NotFound`；统一加固暂存、WAL 恢复与锁路径的 Windows `\\?\` 长路径处理；新增写独占 NTFS USN 热读校验快路径（4 MiB UTF-8/GBK 热读提速 **14×–21×**，1 MiB 提速约 **1.5×**，异常时安全回退全字节校验）；并加入有界 Windows 批量锁句柄固定，同时完整保留跨进程锁格式与单次获取令牌语义。
- **MCP 传输、`--shared` 守护进程死锁修复、`SEARCH_ENGINE_FAILED` 与 N-API 快路径（`rust/crates/enpin-mcp/src/{main,daemon,incidents}.rs`、`rust/crates/enpin-napi/src/lib.rs`、`src/{native-napi,native-client,grep-core}.ts`、`src/setup/adapters.ts`）**：改用非工作窃取专用线程池消除多客户端 `--shared` 并发 `edit`、`invalidate_path` 与 `grep` 下的死锁；加固 Windows 命名管道监听队列、BOM 分帧、对端正常断开/EOF 处理、原子事件记录（`MCP_PROTOCOL_ERROR`）及 `ENPIN_SHARED_DAEMON=auto` 停止后不误拉起行为；修复 Node `grep-core` 的 `SEARCH_ENGINE_FAILED`（缺失路径返回 `NOT_FOUND`、`>4 KiB` 模式走 `rg -f -`、非致命退出码 2 保留结果、滑动熔断恢复）；支持直接 `process.dlopen` 加载原始 `.dll` N-API 模块，竞争态 `write`/`editGeneral` 保持 libuv 异步非阻塞，并为 `apply_patch`/`undo` 统一规范基线键。
- **监视器可信零 stat 热搜、持久化 `ENPINIDX` 索引缓存与 Rayon 防死锁（`rust/crates/enpin-core/src/search.rs`）**：新增监视器可信零 stat 热搜快路径与单锁全校验未稳定回退路径、大文件布隆预筛缓存、波次并行正则扫描、私密且拒绝符号链接的持久化 `ENPINIDX` 索引缓存（Unix `0o700`/`0o600`）及 Rayon 线程池防死锁机制（2,000 文件密集 `filesOnly` 热搜提速 **24×**，无字面量正则热搜提速 **81×**，持久化缓存冷重启加载提速 **3.4×**）。
- **移除旧版别名（`package.json`、`src/index.ts`）**：移除 npm `"bin"` 中的旧 `pi-charset` / `pi-charset-mcp` 命令 shim，并停止在 Pi 扩展中为 `/enpin*` 双注册 `/charset*` 斜杠命令别名。
- **Rust 搜索与三元组索引性能优化（`rust/crates/enpin-core/src/search.rs`）**：新增 UTF-16 原始字节预筛、基于 `GetFileAttributesExW` 的并发候选新鲜度校验、按高字节分片的 `TrigramIndex` 并行归并、快速哈希三元组去重、单遍 UTF-16 解码与预分配读取、零额外分配原地命中行格式化及单分支候选求交（冷建索引 **1.96×**，热字面量/正则/`filesOnly`/大批量格式化 **3.2×–6.6×**）。
- **Rust 编码分类与编解码热路径优化（`rust/crates/enpin-core/src/{encoding,fast_codec,common_scripts}.rs`）**：优化 ASCII/NUL/UTF-16 SWAR 扫描、`decide_family` 缓冲复用、`exact_round_trip` 快路径与查表循环（`classify_bytes` 中位数 **2.29×**、`classify_bytes_policy` **1.67×**、`encode_text` **1.59×**、`exact_round_trip` **2.07×**）。
- **Rust 存储、提交与锁路径优化（`rust/crates/enpin-core/src/{store,lock}.rs`）**：预计算兄弟推断小写排序键（400 文件目录热推断 **-24%**），热读延迟调用 `FSCTL_READ_FILE_USN_DATA` 并在写后首次 USN 升级时复用派生字段（热读 **-5%～-13%**），撤销日志跳过冗余规范化（撤销 **-8%**），非固定路径写入复用快速句柄规范化、改用查表十六进制编码，并用单次 `GetFileAttributesW` 复核普通锁根目录。
- **Rust 编辑计划、Hashline 与 Read-View 优化（`rust/crates/enpin-core/src/{edit,hashline,read_view}.rs`）**：为多语言扫描器加入字节表快跳、等价手写/预筛声明匹配、前缀行切分、缓冲追加式 ASCII FNV-1a 哈希、`memchr::memmem` 精确编辑查找、借用行表 Hashline/补丁规划与单流 `memchr_iter` 差异窗口（`outline`/`symbol` **1.8×–2.4×**，编辑/补丁规划 **2.0×–3.7×**，`slice_lines_bounded` Hashline 最高 **9.1×**）。
- **MCP 分帧、守护进程 IPC、N-API 与 TS/CLI 热路径优化（`rust/crates/enpin-mcp/src/{main,daemon}.rs`、`rust/crates/enpin-napi/src/lib.rs`、`src/encoding/classify.ts`、`src/edit/hashline.ts`、`src/{config,grep-core,read-view,shell-guard}.ts`、`src/edit/patch.ts`、`src/mcp/validate.ts`、`tools/enpin-cli.mjs`）**：复用分帧缓冲与 Windows 重叠 I/O 事件并采用 `Cow` 零拷贝 N-API 反序列化（流水线 MCP/守护进程 **-11%～-18%**、1 MiB N-API `pi_read` p50 **-13%**）；加速 TS `classifyBuffer`（**-21%～-78%**）与 `formatHashlines`（**-35%**）；缓存 `micromatch` 覆盖规则与单次搜索分类结果；`evaluateShellGuard` 对安全命令零配置 I/O 直接放行；`validate.ts` 改为写时复制与惰性错误路径；`enpin check --staged` 改用 `git cat-file --batch` 批量取 blob（**39×**）并按目录缓存工作区策略（**-36%**）。

## [0.3.4] - 2026-12-22

- 扩展 npm 关键词并重写包描述，提升搜索可发现性。新增通用编码词（`iconv`、`codepage`、`cjk`、`legacy-encoding`）、语言词（`japanese`、`korean`）与 `coding-agent` 场景词，移除裸 `pi` 关键词。
- **编辑引擎与补丁解析**：收紧 TS Hashline 回显前缀剥离，避免误删合法的 `HH:MM|...` 内容；修复删除无末尾换行符最后一行时与相邻插入误报 `OVERLAPPING_EDITS`；`EditError.toFaultMetadata().applied` 改为按 `commitState` 准确派生；对齐 TS `edit`/`apply_patch` 的 `STALE_READ` 与 `STALE_VERSION` 区分、单文件多补丁报错携带路径、`HASH_MISMATCH` 严格限制在 4 KiB UTF-8 字节内，并支持解码 Git `core.quotePath=true` 的 C 转义非 ASCII 路径；对齐 Rust unified/Codex 补丁的整行匹配、纯插入定位、`*** End of File` 锚定、`@@ <header>` 消歧、严格 `*** End Patch`/`*** Add File` 校验、按 `@@` 声明行数消费、单次剥离 `a/`/`b/`、Hashline 重叠拒绝及 120 字符 `HASH_MISMATCH` 截断。
- **搜索（`grep`）**：修复 Rust 正则 `{n,m}` 量词泄漏为必含字面量导致的漏检；对齐 Rust `CompiledGlob` 的 `!` 取反与含 `/` 根锚定规则；将 `>2 MiB` 大文件按路径顺序归并，消除 indexed 与 `bypassIndex` 在 `limit` 下的顺序分歧；修复 TS `filesOnly` 恰好等于 `limit` 时的误报截断并统一字节序路径排序。
- **MCP 服务、守护进程与 N-API**：加固 Rust JSON-RPC 分帧（仅识别合法头前缀、严格校验 `Content-Length`、有界读行、显式返回 `-32600` 分帧错误、fast-meta 前置重复 ID 检查、支持整型浮点参数，以及写后不确定状态回报 `applied: true`）；对齐 Antigravity/客户端名称匹配与 Node 通知/错误标签行为；补齐 Unix 守护进程 socket 排他锁、`setsid()` 与子进程回收、Windows 管道关闭限时取消、事件客户端归因及 N-API 空指针/整型安全校验。
- **存储、锁与撤销**：修复 TS `edit`/`apply_patch` 跟随叶子符号链接的问题，与 `write` 拒绝策略保持一致；对齐 Node 与 Rust 无 passwd 容器的锁目录回退（`uid:<uid>`）；新增 Windows 崩溃写进程 `WAIT_ABANDONED` 互斥锁残留清理；补齐 macOS/Unix 创建提交防覆盖（`renamex_np`/`hard_link`）、Rust 随机暂存后缀与基线保护写入的 `STALE_READ` 错误码一致。
- **CLI、配置与安装适配器**：对非 UTF-8/UTF-16 宿主规则与 Codex TOML 文件 fail-closed 拒绝修改，回滚改为原字节二进制写回；识别 Codex TOML 点号键与 Pi JSONC 注释；统一剥离 `.enpin.json` 前导 UTF-8 BOM；加固畸形 `overrides` 与工作区 `enpin check` 策略校验；`check --staged` 跳过 submodule/符号链接、检出未合并（`U`）冲突索引并兼容旧版 Git `core.autocrlf`，`enpin hints` 同步向上遍历 3 层父目录，通过 Git 展开 `core.hooksPath` 中的 `~`，并修复 `INVALID_CONFIG`/`READ_FAILED` 文本输出打印 `undefined`。
- **编码分类与流式转码**：修复 Rust `decide_family` 在 8192 字节硬切落在多字节字符中间时丢弃合法 CJK 语言族的问题；在 Rust 分类与 `DecodePolicy` 中接通单字节 `ISO-8859-1`/`windows-1252` 与 `force: true`；对齐 Rust 8192 字节 NUL 探测窗口、UTF-16 BOM 损坏体返回 `Unknown` 与 `\r\r\n` 转 LF；在 Rust/TS 双端优化纯假名日文消歧；修复 `stream-transcode` 5 项属性测试反例（未设 `priorityEncoding` 跨族判别、非候选 `fallbackEncoding` 边界扩展、UTF-16 奇字节与代理对跨块缓冲、GB18030 四字节单字节分块解码及极小 `sampleBytes <= 2` 防护）。
- **属性测试**：新增 TS 与 Rust 种子确定性属性测试套件，覆盖分类器、编解码、二进制守卫、换行符、Gate 1 与流式转码器。
- **读取视图（`outline`/`symbol`）**：将完整多语言 TS 符号扫描器移植至 Rust（`enpin-core::read_view`），支持 Python docstring、Rust 嵌套注释与原始字符串、JS/TS 类方法与私有方法、C 函数指针 `typedef`、Unicode 标识符与单行压缩文件有界提示，并在双端加入线性正则扫描预算与 `open_braces` 门控消除 O(n²) 退化。
- **ShellGuard**：补齐复合命令、`cd` 目录折叠、heredoc 管道、`>|`/`&>`、PowerShell、运行器包装与换行续行绕过，同时消除对 `perl -M`/`-F`、`ruby -r`、`Bun.file().text()`、Python 标准输出/内存流与只读 `iconv -l`/`iconv ... | grep` 的误杀。
- **文档与 Schema**：同步中英文 `CONFIG-GUIDE`、`COMPATIBILITY`、`MCP-AND-MULTI-AGENT`、`README` 与 `schema/enpin.schema.json`，补全所有配置项、环境变量、UTF-8 原生扩展名零配置继承、`shellGuard` 边界及 Pi 直连 MCP `exposure`/`toolExposure` 配置说明。

## [0.3.3] - 2026-12-20

- `enpin doctor` 识别 Pi 的四工具 MCP 直连，检查入口和版本提示，并报告重复注册。

## [0.3.2] - 2026-12-15

- Pi 直连的批量读取、大纲、符号和区间读取共享 20 KiB 文本预算。成功校验的写入会返回新版本号，超长行会明确提示。
- 改进 Rust 跳过索引搜索时的小结果上限处理。稀疏命中可切换为并行扫描，密集命中仍可提前结束。

- 修复 Rust 大纲和符号读取在 JavaScript 与 TypeScript 正则表达式、模板字符串之后漏检声明的问题，补充对局部箭头函数和类型别名的识别。
- 精简托管路由规则和 MCP 工具说明。使用 `--client pi` 时，常规文本读取会显示 SHA-1 版本号，单文件读取按 Pi 的 20 KiB 上限分页。

## [0.3.1] - 2026-12-14

### 变更

- **MCP 工具改为短名称（`tools/list`）**：`enpin-mcp` 的 `tools/list` 现仅公开短名 `read`、`write`、`edit`、`grep`、`patch`、`check` 与 `fix`（其中 `patch` 对应多文件 `apply_patch`）。
- **隐藏调用兼容与权限迁移**：旧版 `enpin_*` 与 `charset_*` 工具名仍作为隐藏兼容别名在 `tools/call` 中保留支持。已有 MCP 客户端升级后可能需要重新连接或刷新工具发现，宿主权限规则也需同步迁移至短名（例如 `mcp__enpin__read`）。Pi 自身工具（`read`、`write`、`edit`、`apply_patch`、`grep`）保持不变。

## [0.3.0] - 2026-12-14

- 项目更名为 Enpin。独立 MCP 服务和 CLI 无需安装 Pi。旧命令、配置和工具调用的兼容规则见[迁移指南](docs/zh-CN/INSTALL.md)。

### 新增与架构升级

- 进程内 Node-API 插件支持读取、精确编辑、搜索和相应的撤销。小文件命中缓存时可以同步尝试加锁，磁盘操作仍可能阻塞主线程。其余编辑可交给 libuv 工作线程。设置 `ENPIN_DISABLE_NAPI=1` 可关闭插件。
- 可用 `--shared` 或 `ENPIN_SHARED_DAEMON=1` 启用本地守护进程。兼容的会话共享搜索索引和解码缓存，分别维护读基线与撤销记录。
- 在包含私有 `.enpin-recovery` 目录的工作区设置 `ENPIN_RECOVERY_ROOT`。Rust 对写入、编辑、补丁删除及移动源、换行规范化和转码保存修改前记录。新建文件需额外设置 `ENPIN_RECOVERY_WAL=1`。

### 性能

- 运行 `node tools/pi-edit-gate.mjs <report.json>`。每个样本使用新路径并验证写入字节。每组统计 192 个预热后样本，分别报告编辑及读取加编辑的 p50 和 p95。未正确解码的原生 GBK 样本不参与排名。旧版双方重置方式不同，成绩不可直接比较。
- **有界单行密集补丁匹配器**：Rust MCP 对符合条件的密集补丁使用有界单行匹配器（每个文件至少 128 个修改块）。较小的补丁和不符合条件的输入仍走顺序匹配，连续替换时复用文本缓冲区。修改顺序、编码与撤销行为不变。

### 可靠性加固

- 修复 Windows 临时目录使用 8.3 短路径时，写入后残留锁文件导致后续编辑和撤销超时的问题。兼容旧版托管 Git 钩子、客户端注册与恢复记录。
- Windows 写入期间持续持有磁盘锁，复用缓存前核对实际字节。Rust 默认使用 `strict`，可显式选择 `write-through`。
- **CI/发布双原生制品门禁（`.github/workflows/{ci,release}.yml`、`tools/candidate-gate.mjs`）**：同步构建、测试、签名（Windows 证书配置时）、打包并验收冻结归档中的 `enpin-mcp` 与 `enpin-napi` 双原生制品。

## [0.2.5] - 2026-12-09

### 修复

- 锁记录使用 Unix 毫秒时间。单文件锁持有原文件句柄，批量锁使用每次获取独有的令牌，防止延迟释放误删已替换的声明。
- 在 Windows NTFS 同口径基准中，Rust 后端的无变化写入中位耗时从 v0.2.3 的 5.30 ms 降到 1.21 ms。实际写入和编辑的中位耗时分别增加 1.8% 和 2.6%。

## [0.2.4] - 2026-12-08

### 修复

- 同一进程对同一文件重复加锁时复用声明内容。本机隔离测试中，固定内容和变化内容的锁周期中位数分别为 1.07 和 4.68 ms。

## [0.2.3] - 2026-12-08

### 修复与加固

- **Windows 快照缓存从不命中 + 写后缓存回填（rust/crates/pi-charset-core/src/store.rs）**：统一读缓存与写路径的 FileStamp 构造（from_win_handle_info / from_meta_and_id），Windows 上热缓存真正命中；缓存直接从 Gate 2 回读句柄回填，并带 verdict.bom == plan.add_bom 守卫（写入字面前导 U+FEFF 时缓存文本保持去 BOM）。
- **0x80（€）被误判为 GBK 双字节引导字节（rust/crates/pi-charset-core/src/encoding.rs）**：contains_gb18030_four_byte 改为严格四字节判定，单字节欧元符号不再强制走 GB18030 路径。
- **Schema minItems/maxItems 双端一致与 MCP 原地校验（src/mcp/validate.ts、rust/crates/pi-charset-mcp/src/main.rs）**：两个校验器均强制数组边界；Rust 用 OnceLock 缓存工具 schema、批量成员原地校验，edits/expectedVersions 免重克隆反序列化。
- **分页搜索正确性与性能（rust/crates/pi-charset-core/src/search.rs）**：bypassIndex 分页扫描改为并行遍历 + 每工作线程缓冲 + BTreeMap 合并——冷 300 文件首页实测串行 282 ms 对并行 41 ms（6.9 倍），比 Node 参照（86 ms）快 2.1 倍；索引模式冷首页（52 ms）同样快于 Node。bypassIndex 的 schema 描述写明取舍，客户端可自行选择。

### 优化

- **单趟 O(1) CJK 编解码器（rust/crates/pi-charset-core/src/fast_codec.rs）**：每编解码器一张单趟构建的查找表取代 O(N x 24k) 编码器线性扫描，覆盖 exact_round_trip 与 encode_strict；全部 65,536 个 BMP 码点 × 6 个 CJK 编解码器逐字节等价验证；restore_line_endings_cow 行尾已匹配时返回借用视图。Windows NTFS 上 1 MiB GBK 读取 152.6 -> 8.0 ms、写入 83.8 -> 18.1 ms、4 文件补丁 64.8 -> 19.1 ms。
- **索引预算成为峰值硬上限、LRU 根与 watcher 韧性（rust/crates/pi-charset-core/src/search.rs）**：解码时逐文档原子预留（峰值贴近预算而非事后核算）、单根全预算 + LRU 淘汰、Arc<IndexedDoc> 零拷贝格式化、tombstone 时回收 trigram/symbol 倒排项、祖先非递归监视失败时 watcher 保持激活。
- **锁与 staging 开销（rust/crates/pi-charset-core/src/{lock,store,edit,config}.rs）**：单次 canonicalize 加锁、Windows 单句柄打开/校验/回读、stamp 校验的兄弟推断缓存、Arc 共享撤销字节、2 个以上非 move 补丁文件并行临时文件 staging + sync_all（std::thread::scope，RAII 清理）。
- 配置发布证书密钥后，工作流支持为 Windows 原生二进制签名。

### 新增

- **真实宿主客户端验收（test/pi-cli-end-to-end.test.ts、test/pi-native-bridge.test.ts）**：真实 Pi CLI 对打包候选执行搜索、读取和编辑并核对字节；原生桥接在请求挂起期间保持子进程引用；structuredContent.text 现在携带 grep/read 正文，Claude Code 模型可见结果包含命中行。
- **分页 grep 基准记录（test/perf/native-review-v022.mjs、test/perf/results/windows-native-review-v022.json）**：安装版 v0.2.2、候选版与 Node 参照的 A/B/A/B 读写/编辑/补丁/热搜索矩阵。


## [0.2.2] - 2026-12-08

### 正确性与并发加固

- **双端主线程强类型参数校验（`src/mcp/validate.ts`、`rust/crates/pi-charset-mcp/src/main.rs`）**：在调度、加锁与触盘前按发布 `inputSchema` 严格校验类型、枚举、必填项、未知键及无 `properties` 场景的 `additionalProperties`（覆盖 `expectedVersions` 与 `edits.items`/`hashlines.items`）；非法 `dryRun:"true"`、`to:"banana"` 或非法 `expectedVersions` 均在零副作用下返回 `[INVALID_INPUT; not_applied]`，同时双端一致保留 JSON 字符串数组与 `x-single-object` LLM 兼容契约。
- **Rust 与 Node 编码迁移策略及 CJK 家族消歧统一（`rust/crates/pi-charset-core/src/{config,encoding,common_scripts,store}.rs`、`src/encoding/classify.ts`、`src/operations.ts`）**：完整移植 `.pi-charset.json` 规则解析（`ConfigResolver` `HashMap` 缓存 + `mtime+size` 校验、`overrides` glob 特异性、`writeEncoding` 迁移意图、`force`、`protectUtf8`、`unmappable` 及双端一致的 BOM 写 GB 族拒写与 `force:true` 剥离），并同步跨编码家族打分逻辑（L1 常驻 64 KiB BMP 位图查找表 + 最小汉字证据门限）。
- **热索引新鲜度、忽略规则一致与 Unicode 折叠完备（`rust/crates/pi-charset-core/src/search.rs`、`src/grep-core.ts`）**：补齐目录整树移入/移出清理、新增嵌套 `.pi-charset.json` 与祖先 `overrides` 重解码、按 `self.root` 祖先链评估 `.gitignore`/`.ignore` 目录规则且保留 `.github/ci.yml` 等点文件、以及 `k`↔`K`/`s`↔`ſ` Unicode simple-fold 在预筛/索引/Node 侧全链路覆盖且不误伤含元字符正则。
- **普通读实时新鲜度与 POSIX 权限保持（`rust/crates/pi-charset-core/src/store.rs`）**：`charset_read` 复用解码缓存前核对磁盘实时字节，彻底消除“同长度外改且还原 `mtime`”读到旧文本/旧版本问题；Unix 原子替换在 rename 前同步保留原文件权限位。
- **有界资源与运行中取消贯穿（`rust/crates/pi-charset-core/src/search.rs`、`rust/crates/pi-charset-mcp/src/main.rs`）**：建索引逐文档原子扣减预算、`tombstone_doc` 精确回收 `mem_bytes` 与旧 trigram/symbol 倒排、`WalkParallel` 严格受限于进程线程预算、热点单路径 `path_active_reads` 持续清理完成节点，并将 `notifications/cancelled` 贯穿至 `parallel_cold_scan`、`trigram_index` 与 `in_memory_parallel_regex`。

### 新增与性能优化

- **Pi 薄适配层接入常驻原生 Rust 核心（`src/native-client.ts`、`src/grep.ts`、`src/index.ts`）**：新增 `NativeCharsetClient` 单会话复用常驻 `pi-charset-mcp` 子进程，内置版本强握手、`AbortSignal` → `notifications/cancelled`、崩溃熔断、`os.tmpdir()` 启动避免 Windows 目录锁与 `PI_CHARSET_ENGINE=node` 无感回退；Pi 的 `grep` 与嵌入式 C `read({ symbol })` 直走常驻 Rust 核心，`/charset-status` 如实区分后端分工。
- **64 KiB BMP 位图查找表、高置信单趟分类与读锁优先热搜（`rust/crates/pi-charset-core/src/{common_scripts,encoding,search}.rs`）**：用 64 KiB 扁平位图替代 SipHash `HashSet` 查找并在高置信家族判定后 1 趟回环即止（Windows 11 NTFS 实测 500 文件 `charset_check` 从 `163.5 ms → 62.1 ms`，1,500 文件冷建索引从 `560.6 ms → 311.5 ms`）；热索引搜索改为 `RwLock::read()` 读锁优先并发（16 个独立 Agent 进程并发压同仓稳态 p50 `3.29 ms`、p99 `7.94 ms`）。
- **真实候选包 CI/发布门禁与 6 条核心性质测试（`tools/candidate-gate.mjs`、`.github/workflows/{ci,release}.yml`、`test/review-v021-*.test.ts`、`test/pi-native-bridge.test.ts`）**：每次合入与发布均打包真实 tarball 并装入预编译原生二进制，校验体积预算与双端握手，在 `PI_CHARSET_REQUIRE_RUST=1` 下跑完全部差分、新鲜度、Pi 桥接与 6 条核心性质不变量测试后才允许发布。

## [0.2.1] - 2026-12-07

### 正确性与并发加固

- **系统监听实时热索引、`> 2 MiB` 大文件覆盖与花括号 Glob（`rust/crates/pi-charset-core/src/search.rs`）**：为 `RootIndex` 挂载原生 OS 文件监听（`notify`：Windows `ReadDirectoryChangesW` / Linux `inotify`）并支持 `need_rescan` 溢出全量对账，外部新建/修改/重命名/删除文件及 `.gitignore` / `.pi-charset.json` 变更均实时生效且不牺牲三元组索引；新增 `large_files` 旁路确保 `> 2 MiB` 文件绝不静默遗漏；支持 `*.{c,h}` 花括号 glob 展开与 Unicode 非 ASCII `ignoreCase` 精确匹配。
- **写、编辑、撤销与多文件补丁安全加固（`rust/crates/pi-charset-core/src/{store,edit,lock}.rs`）**：
  - 彻底免疫“同字节长度且还原 `mtime`”外部篡改：`inspect_live_for_mutation` 始终校验磁盘实时字节并复用快照，单次 `charset_edit` 仅读盘一次且内部读盘绝不污染 caller 基线。
  - 显式 `callerId` 严格隔离不再回退共享 `baselines`；`undo` 恢复前先校验真实 64-bit OS `FileIdentity`（`dev`/`ino`/`nlink`）与字节并在外部冲突时完整保留日志、按整批 `batch_id` 淘汰且链式刷新标识；`normalize_eol` / `convert` 补齐只读、符号链接、硬链接拒写与 Gate 2 写后回读校验。
  - `charset_apply_patch` 补齐两阶段全有或全无预检：拦截已存在的 `Move` 目标、拒绝不可解析的 `missing/../file`（`AMBIGUOUS_PATH`）与 `UNDO_LIMIT` 超限（`Move` 计 2 槽），修复真实 `allocate_undo_id()` 分配并输出 `[PARTIAL_COMMIT; uncertain]` 状态。
  - 跨进程锁根目录改用 OS 权威用户身份（Windows `GetUserNameW` / Unix `geteuid`+`getpwuid_r`），不再信任可伪造环境变量。
- **单核防死锁、无阻塞 DAG 双池调度与请求准入边界（`rust/crates/pi-charset-mcp/src/main.rs`）**：主线程独占 `stdin` 帧读取（32 MiB body / 8 KiB header 上限），消除 `RAYON_NUM_THREADS=1` 死锁；将单一总线程预算拆分为 `interactive` 与 `bulk` 双池并采用 `DagNode` 完成回调唤醒依赖（零 worker 线程阻塞等待）；带外 `notifications/cancelled` 可在排队阶段中止写操作并返回 `[CANCELLED; not_applied]`；重复活跃 ID 返回 `-32600`；准入上限收紧为 64 请求 / 32 MiB；目录级 `charset_check` 显式返回 `cappedAt: 500` 与 `truncated`。

### 性能优化

- **SIMD 原始字节预过滤 + `WalkParallel` + 小 `limit` 流式早停（`rust/crates/pi-charset-core/src/search.rs`）**：将字面量/多分支模式预编码为 UTF-8 与 CJK 字节序列，借助 `memchr` / `aho-corasick` 在解码前直接过滤 ~99% 不匹配文件；全量冷扫改用 `WalkParallel` 与线程局部复用缓冲区，`limit <= 4` 流式早停命中即止。
- **Windows 11 NTFS 严格 `A-B-B-A` 实测（`RAYON_NUM_THREADS=4`，1,500 个 UTF-8/GBK 混编文件，对比 `v0.2.0` 与 Node）**：
  - 8 路重型 `bypassIndex` 搜索下的并发短读 `charset_read`：`1472.18 ms → 1.17 ms` p50（**比 `v0.2.0` 快 1,263×**，比 Node 快 **33.8×**）；8 路搜索总完成时间 `1660.82 ms → 579.36 ms`（**快 2.87×**）。
  - `charset_grep(bypassIndex: true, limit: 1)`：`172.36 ms → 4.21 ms` p50（**比 `v0.2.0` 快 40.96×**，比 Node 快 **9.5×**）。
  - `charset_grep(bypassIndex: true)` 1,500 文件全量冷扫：ASCII `173.69 ms → 117.41 ms`（**快 1.48×**），中文 GBK+UTF-8 `172.88 ms → 123.90 ms`（**快 1.40×**，比 Node 快 **1.34×**）。
  - 系统监听实时热索引：`1.30 ms` ASCII / `1.38 ms` 中文（比 Node 快 **89×–113×**），同时外部新建文件实时检出为 `true`（`v0.2.0` 为 `false` 漏报）。
  - `charset_check`（32 KiB GBK）：`0.71 ms → 0.14 ms` p50（**比 `v0.2.0` 快 5.19×**，比 Node 快 **13.0×**）；`charset_read`（`0.31 ms`）、`charset_edit`（`9.04 ms`）与 4 文件 `charset_apply_patch`（`37.66 ms`）与 `v0.2.0` 保持零回退（`WorkingSet64` 约 `62.7 MB`）。

## [0.2.0] - 2026-12-07

### 里程碑新增与性能突破

- **统一 Rust 原生核心与独立 `pi-charset-mcp` 可执行程序（`rust/crates/pi-charset-core`、`rust/crates/pi-charset-mcp`）**：交付零 Node 运行时依赖的原生 Rust MCP 服务（Windows x64 仅约 `2.47 MB`，CI 自动预编译 Windows x64 + Linux x64 二进制随 npm 包分发，其它架构自动无感回退 Node.js）。采用 `encoding_rs` 严格 `without_replacement` 接口 + 独立严格 UTF-16LE/BE 编解码器、Gate 1/2/3 三重闸门、逐位一致 Hashline FNV-1a 哈希、与 Node 100% 互操作的跨进程 `wx` 文件锁、4 种编辑模式 + 多文件 `apply_patch`、撤销日志及 Rayon 真多线程并发。
- **进程内单遍混编搜索与有界内存增量 UTF-8 三元组/符号索引（`rust/crates/pi-charset-core/src/search.rs`）**：消除 `rg.exe` 子进程风暴，提供 `ignore + rayon` 单遍并行混编搜索与 `64 MiB` 硬预算增量三元组/符号索引（每次命中均校验活磁盘 `FileStamp` 并在写/改/补丁后即时失效，零陈旧结果）。原生 Windows 11 NTFS（AMD Ryzen 9 7945HX）同机实测：
  - **1,500 文件 GBK+UTF-8 混编中文搜索**：Node `484.74 ms` → Rust 热索引 **`0.369 ms` p50**（**快 1,313.6×**；首建索引 `588.10 ms`，索引内存 `9.37 MiB`，总工作集 `38.67 MiB`）。
  - **500 文件 GBK+UTF-8 混编搜索**：Node `231.11 ms` → Rust 无索引冷扫 **`65.20 ms`**（**快 3.5×**）/ 热索引 **`0.375 ms`**（**快 616.3×**）。
  - **启动与空载内存**：`110.69 ms` → **`23.56 ms`**（**快 4.7×**）；`49.21 MiB` → **`5.71 MiB`**（**省 8.6×**）。
- **彻底修复 `outline` 与批量 `charset_read` 的 `50 KiB` 输出预算越界（`src/read-view.ts`、`src/mcp/server.ts`、`rust/`）**：修复 16 文件 × 300 长符号批量大纲输出 `534,928 B` 且误报 `truncated: false` 的缺陷，在单文件大纲与批量汇总两层均强制执行 `50 KiB` UTF-8 字节上限并准确标记 `truncated: true`。
- **嵌入式 C 优先的 `symbol` 符号直读（`charset_read({ path, symbol })`）**：精确提取函数/结构体/宏行段及外围 `#if/#ifdef/#elif` 预编译守卫；重名或多编译分支返回全部候选（绝不静默挑第一个）。2,500 行 GBK 模块实测：`51,083 B` → **`194 B`**（**字节降 263.3×**），Rust 缓存热读 **`0.325 ms`**（比全文快 **26.1×**）。
- **`pi-charset setup` 与 `doctor` 原生二进制自动直连（`src/setup/adapters.ts`、`tools/pi-charset-cli.mjs`）**：自动发现预编译 `bin/pi-charset-mcp-<platform>-<arch>`（支持 `PI_CHARSET_ENGINE=node` 回退），从旧 Node 入口平滑升级为原生直启且完整保留既有 CLI 标志，并在 `doctor --json` 报告 `mcpEngine: "rust-native" | "node"`。
- **Node↔Rust 差分与跨进程锁互操作套件（`test/rust-differential.test.ts`）**：验证 Hashline 逐位一致、GBK/UTF-16LE 往返、Gate 1 与混合换行拒写、50 KiB 批量大纲预算、`#ifdef` 符号提取、改后索引零陈旧、原生 `setup` 迁移以及真实 Node 与 Rust 双 OS 进程跨进程锁严格互斥。

## [0.1.17] - 2026-12-07

### 性能与多并发细节优化

- **多文件 `charset_apply_patch` 按路径并发调度（`src/mcp/server.ts`）**：将 `write_path` 升级为按到达顺序构图的无死锁 DAG `write_paths` 车道，纯内存解析 `parseMultiFilePatch` 目标路径（含 `moveTo`）。多文件补丁仅与重叠路径的读写严格串行，与无关文件的读、写和其它不相交补丁完全并行，彻底消除全局写屏障阻塞。
- **并行祖先目录配置探测与异步热路径零同步阻塞（`src/config.ts`、`src/maintenance.ts`）**：将 `findNearestConfig` 从逐级串行 `stat` 改为全祖先 `Promise.all` 并行探测并叠加按目录在途请求合并（`inFlightDirLoads`）；新增全异步 `detectProjectHintsAsync` / `inferFromProjectFilesAsync`，彻底移除异步读写/体检热路径上的同步磁盘 I/O。
- **冷读写 `realpath` 并行重叠与更低延迟的跨进程锁退避（`src/operations.ts`、`src/file-lock.ts`）**：在冷读与写前读取阶段用 `Promise.all` 并行执行 `readFile` 与 `baselineKey`（`realpath`）；将跨进程文件锁初次重试退避从 `5–10 ms` 收紧至 `2–5 ms`（上限 `40 ms`），降低多进程竞争尾延迟。
- **并发回归测试扩展（`test/concurrency-and-token-perf.test.ts`）**：新增单 stdio MCP 进程下多路不相交 `charset_apply_patch` + 重叠路径追加 `charset_edit` + 并行读验证，以及 16 路合并 `findNearestConfig` 与 `detectProjectHintsAsync` 一致性回归测试。

## [0.1.16] - 2026-12-07

### 修复

- **异步工作区维护结果的确定性排序（`src/maintenance.ts`）**：在 16 路并发异步扫描完成后，对目录项、`runQuickCharsetCheck` 告警清单与 `autoFixMixedLineEndings` 修复目标列表统一按路径字典序排序，保证 Linux/macOS/Windows 输出顺序与部分失败边界完全确定。

## [0.1.15] - 2026-12-07

### 性能、多并发与 Token 优化

- **按文件路径隔离的 MCP 并发调度器与 16 路并行读（`src/mcp/server.ts`）**：移除粗粒度全局 `mutatingChain` 写屏障，改为 4 车道细粒度调度（`read_paths`、`read_global`、`write_path`、`write_global`），并将 `MAX_CONCURRENT_READS` 从 `8` 提升至 `16`。单进程 `pi-charset-mcp` 下，不同文件的读写可全并行执行互不阻塞；同一文件的 `read -> edit -> read`（含批量 `paths[]` 读）及全局操作（`initialize`、批请求、`charset_apply_patch`、`auto_fix_eol`、`undo`）仍严格线性有序。
- **批量 `charset_read({ paths: [...] })`（`src/mcp/server.ts`）**：支持单次 MCP 往返并行读取最多 16 个文件（完整支持 `outline`、`ranges`、`offset`/`limit`、`hashlines` 与 `callerId`），统一受 `50 KiB` 响应预算约束并为每个文件记录 SHA-1 基线与 `readReceipt`。实测 10 个 500 行 GBK C 模块探索：1 次批量 `outline: true` 将返回字符数从 `273,070` 降至 `4,098`（**响应 Token 减少 66.6×**，**MCP 往返减少 10×**，热缓存 `4.8 ms` / 冷启动 `60.6 ms` 对比串行 `76.5 ms`）。
- **`charset_grep` 严谨字面量分支剪枝（`src/grep-core.ts`）**：纯 ASCII 正则多分支（如 `Motor_Ctrl|Encoder_Read|Pos_Loop`）从 **6 趟 `rg` 扫描降至 1 趟（`["UTF-8"]`）**，纯简体中文多分支（如 `标记|驱动|编码`）从 **6 趟降至 2 趟（`["UTF-8", "GB18030"]`）**，并经解码行复核确保零漏报。80 个 GBK 文件、8 路并发搜索实测：`873.4 ms -> 181.7 ms`（**快 4.81×**，`rg` 进程数从 48 降至 8）。
- **在途冷读请求合并（`src/operations.ts`）**：多路并发首次读取同一未缓存文件时共享单次磁盘读取、确定性分类、DBCS 解码与 SHA-1 计算（按路径 + 配置代次 + 大小 + mtimeNs 精确建键并在失效时清理）。12 路并发冷读 250 KB GBK 文件实测：`75.0 ms -> 3.3 ms`（**快 22.95×**，零重复解码并共享同一 `Buffer` 实例）。
- **全异步非阻塞工作区扫描（`src/maintenance.ts`）**：将 `runQuickCharsetCheck` 与 `autoFixMixedLineEndings` 从同步 `readdirSync`/`statSync`/`readFileSync` 改为 16 路受限并发异步文件遍历并支持 `AbortSignal`，消除并发 MCP 请求期间的事件循环卡顿。
- **MCP 工具 Schema 极致精简（`src/mcp/server.ts`）**：在完整保留全部 7 个工具、3 个 `antigravity/alwaysLoad` 标记、`annotations` 与全部参数契约的前提下，`MCP_TOOLS` 体积从 `7,592 B` 降至 `4,962 B`（对比 `v0.1.14` **−34.6%**，对比 `v0.1.12` **−41.3%**）；常驻的 3 个 `alwaysLoad` 核心工具从 `4,237 B` 降至 `2,729 B`（**−35.6%**，约 680 tokens）。
- **并发与 Token 回归测试套件（`test/concurrency-and-token-perf.test.ts`）**：新增 5 项永久回归测试，覆盖严谨多分支剪枝、12 路冷读合并、10 文件批量 `charset_read(paths[], outline: true, callerId)` 后立即带 `expectedVersion` 编辑、Schema 字节预算门禁，以及单 stdio MCP 进程下 16 并发读 + 独立文件并发写 + 异步 `charset_check` 压力验证。

## [0.1.14] - 2026-12-07

### 新增与改进

- **`pi-charset setup` 内置托管宿主路由规则（`src/setup/adapters.ts`、`tools/pi-charset-cli.mjs`）**：补齐此前 MCP 宿主虽已注册 `pi-charset-mcp` 但 Codex/Claude Code/Antigravity CLI 仍按习惯走原生 PowerShell/`Get-Content`/裸 `rg`（导致 GBK 中文搜不到）的体验断层。`pi-charset setup` 现默认向已检测到的 `~/.codex*/AGENTS.md`（自动发现多 `.codex_*` 配置目录并保护符号链接）、`~/.claude/CLAUDE.md` 与 `~/.gemini/GEMINI.md` 幂等写入带起止标记的受管规则块（`<!-- pi-charset:rules:start/end -->`），完整保留用户既有规则与原 CRLF/LF 换行（支持 `--no-rules` 跳过）；`--uninstall` 仅移除受管块，畸形半残标记直接拒绝，`--rollback` 校验安装后 SHA-256 防误覆盖。
- **`pi-charset doctor` 新增 `hostRules` 防护层（`tools/pi-charset-cli.mjs`、`src/setup/adapters.ts`）**：新增 `inspectHostRules`、`hostRules` 明细与 `protectionLayers.hostRulesInstalled` / `hostRulesMissingClients`，宿主未安装路由规则时明确告警并提示运行 `pi-charset setup`，不再仅显示 MCP 握手通过。
- **宿主规则全链路回归测试（`test/review-setup.test.ts`）**：覆盖多 `.codex*` 目录安装、CRLF/LF 与符号链接保护、`--no-rules`、幂等重跑、无损卸载、防篡改回滚、畸形标记拒绝以及 `doctor --json` 安装前后状态验证。

## [0.1.13] - 2026-12-07

### 安全、可靠性与可观测性

- **`pi-charset check` 不可读/缺失路径失败关闭（`tools/pi-charset-cli.mjs`）**：移除静默 `catch { continue; }` 跳过逻辑，遇到无法检查或读取的目标文件、目录或 Git 暂存 blob 时显式记录 `READ_FAILED`（`unchecked: true`）并以退出码 `1` 失败关闭。
- **按调用方隔离的读回执与多文件 `expectedVersions`（`src/operations.ts`、`src/edit/apply-patch-core.ts`、`src/mcp/server.ts`）**：新增 `ReadScope.callerBaselines`、跨 `charset_read`/`charset_write`/`charset_edit`/`charset_apply_patch` 的可选 `callerId`、`charset_read` 结构化 `readReceipt`，以及 `executeApplyPatch` / `charset_apply_patch` 的逐文件 `expectedVersions`（SHA-1 或 `"absent"`），防止共享同一 MCP 进程的多个逻辑 Agent 静默互覆。
- **纯函数三态编码路由评估器（`src/routing.ts`）**：新增基于完整文件字节与生效项目规则的 `evaluateEncodingRoute`（`native_safe | protected_required | insufficient_evidence`，绝不做定长前缀嗅探），并在 `test/review-routing-and-receipts.test.ts` 中固化 12 类路由反例与多 Agent 回归测试。
- **MCP Schema 精简、AGY `.agents` 覆盖检测与只读宿主 Hook 模板（`src/mcp/server.ts`、`tools/pi-charset-cli.mjs`）**：在保持全部 7 个工具可发现且保留 3 个 `antigravity/alwaysLoad` 核心工具并新增 `callerId`/`expectedVersions` 参数的前提下，将 `MCP_TOOLS + instructions` 紧凑 JSON 体积从 `8,924 B` 降至 `7,872 B`（-11.8%）；在 `pi-charset doctor` 中新增项目级 `.agents` MCP 覆盖检测与三层 `protectionLayers` 诚实拆分；新增只读 `pi-charset hook-config --client <codex|claude|agy>` 宿主 Hook 参考模板命令。

## [0.1.12] - 2026-12-07

### 修复与性能优化

- **全链路 64 位 `BigInt` 缓存文件身份（`src/encoding/file-stamp.ts`、`src/encoding/classify.ts`、`src/config.ts`、`src/operations.ts`）**：在分类、配置、同级推断与读取缓存中全程保留精确 `bigint` `(dev, ino)`（统一采集 `{ bigint: true }` 并显式拒绝超过 `2^53` 的不精确 `Number` 身份），彻底消除如 `1152921504606846976` 与 `1152921504606846977` 的高位 inode 缓存碰撞。
- **失效会话排队与重命名前提交边界拦截（`src/operations.ts`、`src/index.ts`）**：当会话在写请求排队期间或每次 `rename` 提交前（含 Windows 重试，检查与 `rename` 之间无额外 `await`）被重置时，直接拒绝为 `STALE_PLAN`（`not_applied`）并保留外部新内容，且绝不将已提交的 `rename` 误报为未应用。
- **与 `v0.1.11` 互操作的单文件 `wx` 协作锁（`src/file-lock.ts`）**：在正式 `v0.1.11` 相同的 `<lockRoot>/<hash>.lock` 路径上改用单文件 `open(..., "wx", 0o600)` 占有（新旧进程严格互斥），缓存锁根创建并每次实时核验根目录类型/属主/权限，进入业务回调前关闭 FD，释放前校验完整 owner 字节与 64 位 `BigInt` `(dev, ino)`。
- **完整验证后的无变更快速返回与 Pi/MCP 逐调用准确结果（`src/operations.ts`、`src/index.ts`、`src/mcp/server.ts`）**：合并一次相邻重复初检 `lstat`（完整保留默认 `fh.sync()` 与 Gate 2）；已有文件在通过版本/编码/权限/身份/取消/会话全部校验且最终编码字节完全一致时返回 `applied: false, changed: false, verified: true, committed: false`（不改 `mtime`/`ino`、零撤销日志占用，空新文件仍真实创建）；隔离 Pi 并发写入结果并透传 `AbortSignal`；区分纯无变更 `charset_apply_patch` 与移动/更新/增删。
- **Windows NTFS 合并原始样本 ABBA 驱动与专项回归套件（`test/review-write-hardening.test.ts`、`test/perf/compare-write.mjs`、`.github/workflows/write-performance.yml`）**：Windows `D:` NTFS 实测（每变体每场景 62 合并样本对比 `v0.1.11`）：32 KiB 实际改写 **8.053 → 7.512 ms**（p50 降 6.7%、p95 降 11.4%），1 MiB 实际改写 **19.218 → 18.119 ms**（p50 降 5.7%），32 KiB 无变更 **7.961 → 3.335 ms**（快 2.39×，撤销日志 `1.18 MB → 0 B`），1 MiB 无变更 **19.045 → 11.842 ms**（快 1.61×，撤销日志 `33.55 MB → 0 B`）。

## [0.1.11] - 2026-12-06

### 安全与可靠性加固

- **同用户跨进程协作文件锁（`src/file-lock.ts`、`src/operations.ts`、`src/edit/apply-patch-core.ts`、`src/journal.ts`）**：为所有修改路径（`write`、`edit`、`apply_patch`、`normalize_eol`、`auto_fix_eol`、`convert`、`undo`）新增按规范化路径原子创建锁目录 + `owner.json` token 校验的跨进程协作锁；超时返回 `LOCK_BUSY` 绝不按时间盲目抢锁，释放严格校验 token，并通过 `AsyncLocalStorage` 强制多路径有序加锁（递归或逆序重入触发 `LOCK_INVARIANT_FAILED`），等待期间响应 `AbortSignal`。
- **非普通文件拦截与删除前 `dev/ino` 二次复核（`src/operations.ts`、`src/edit/apply-patch-core.ts`、`src/journal.ts`）**：写入与替换前拒绝所有非普通文件（符号链接、目录、FIFO、Socket、设备）且不伪造撤销日志；`apply_patch` Delete/Move 删除源文件及新建文件撤销前执行 `assertSafeRegularFileForDelete`（复核普通单链接可写文件、`dev/ino` 身份与精确字节）；修正 Gate 2 `WRITE_VERIFY_FAILED` 元数据为 `applied: true, verified: false, outcome: "uncertain"`；多文件批处理中途失败或取消统一携带 `completedCount` / `batchId` 与 `outcome: "uncertain"`。
- **MCP 排队取消、批量准入限流、重复 ID 防护与准确注解（`src/mcp/server.ts`、`src/maintenance.ts`、`src/faults.ts`）**：入队即登记 `AbortController`（永不取消 `initialize`），使 `notifications/cancelled` 在落盘前中止排队写请求（`CANCELLED`、`not_applied`）；拒绝重复活跃请求 ID（`-32600`）且不破坏原请求取消权；按成员数（`<= 64`）与原始字节数（`<= 32 MiB`）限制 JSON-RPC batch，超限通知零响应；全部写工具修正为 `destructiveHint: true`；`src/maintenance.ts` 预期拒写全部改为结构化 `CharsetFault`，确保不污染内部故障记录。
- **宿主安装器加固、不强制覆盖 Codex 审批策略与指纹校验回滚（`src/setup/adapters.ts`、`tools/pi-charset-cli.mjs`）**：JSON 与 Codex TOML 更新仅修改 `command`/`args` 并保留全部未知字段与既有 CLI 参数；不再默认注入 `default_tools_approval_mode = "approve"`（默认继承宿主审批策略，完整保留用户显式配置）；正确跳过三引号多行字符串并支持多行 `args`、区分 `CODEX_HOME` 与隔离 `homeDir`、拒绝畸形/重复/内联/点号键/远程 URL 条目、改用 `fileURLToPath` 解析含空格/中文路径，并为 JSON/TOML 回滚增加指纹/SHA-256 校验，绝不覆盖安装后人工修改的配置文件。

### 修复与性能优化

- **严格统一补丁解析器（`src/edit/patch.ts`）**：按 hunk 声明的剩余 `oldCount`/`newCount` 追踪正文，修复正文行以 `--- ` 或 `+++ ` 开头被误判为新文件头的缺陷；严格拒绝声明行数不符、非法 `0,N` 范围、安全整数溢出及畸形统一格式 hunk 头（不再静默降级为 Codex hunk）。
- **双向扫描 `SourceLines` 与最近行缓存（`src/edit/hashline.ts`）**：从 `{ cursor, prevCheckpoint, nextCheckpoint/EOF }` 选择最近锚点双向扫描并缓存 `lastSpan`，彻底消除逆向、重复与前瞻访问每次退回 255 行重扫的性能退化。Windows ABBA 实测（`test/perf/review-line-access.mjs`）：5 万行 CRLF 逆向遍历 **快 23.5×**（`48.89ms → 2.08ms`），5 万次最坏重复访问 **快 142.7×**（`91.03ms → 0.64ms`），5,000 个多行 C 函数大纲 **快 1.80×**（`17.73ms → 9.83ms`），正向遍历持平（`1.12ms → 1.11ms`）。
- **完整评审验证套件与双语文档**：新增 9 个专项测试套件（`test/review-*.test.ts`）、2 个可复现 ABBA 基准脚本（`test/perf/review-line-access.mjs`、`test/perf/review-io.mjs`）及中英文安全/不变量/性能文档（`docs/WRITE-SAFETY.md`、`docs/REVIEW-INVARIANTS.md`、`docs/REVIEW-PERFORMANCE.md` 及 `docs/zh-CN/` 对应文档）。

## [0.1.10] - 2026-12-06

### 变更与性能优化

- **重复上下文补丁规划提速 186 倍、稀疏行索引内存降至 1/3,300（`src/edit/patch.ts`、`src/edit/hashline.ts`、`src/edit/plan.ts`、`src/read-view.ts`）**：将重叠上下文的二次重复比对升级为线性行比较计数（24,001 行重复内容 + 1,024 行重复上下文规划耗时 **266.8 ms → 1.42 ms**；普通短补丁 **1.97 ms → 1.44 ms**）；补丁、Hashline 与大纲共用每 256 行一个检查点的稀疏 `SourceLines` 索引（100 万行保留 JS 堆内存 **71 MiB → ~22 KiB**）。新增与原生 `git apply` 逐字节对照测试（`test/git-patch-parity.test.ts`）、规划器穷举属性测试（`test/planner-properties.test.ts`）及可复现工作负载基准（`test/perf/patch-workloads.mjs`）。
- **统一运行时核心、缩减发布包体与零漏洞开发依赖基线（`tools/runtime.mjs`、`tools/charset-core.mjs`、`tsconfig.build.json`、`package.json`）**：合并 CLI/MCP/扫描器重复的分类器与启动逻辑（`src/` 与 `tools/` 净减 153 行），编译产物 `dist/` 移除注释（npm 压缩包 **581.7 kB → 566.7 kB**），开发基线升级至 Pi `1.8.0`（生产与开发依赖 `npm audit` 均为 **0 告警**，同时在兼容性 CI 保留 Pi `0.84` / `1.4` / `1.7` 覆盖）。

### 修复

- **修复 `restoreLineEndings(..., "LF")` 遇 `\r\r\n` 不幂等缺陷（`src/encoding/line-endings.ts`）**：将 `\r+\n` 一次性归一化为 `\n`，确保多次调用严格幂等且不残留 `\r\n`。
- **修复混合仓库零配置同级推断被异类 UTF-8 文件反客为主（`src/config.ts`）**：目录内存在同扩展名组兄弟文件（如 GBK `.c`/`.h`）时，仅在同扩展名组内投票，避免 `README.md`/`package.json`/`.ts` 等无关 UTF-8 文件以数量优势覆盖旧编码源码的默认继承。
- **全文件编码分类一致性与读取缓存条目上限（`src/encoding/classify.ts`、`src/operations.ts`）**：文件分类缓存纳入候选顺序键，样本推测的编码家族若未通过全文件无损往返校验则自动剔除；解码读取缓存补充小文件/空文件条目上限。
- **分片 MCP Stdio 帧解码加固（`src/mcp/framing.ts`、`src/mcp/server.ts`、`test/mcp-framing.test.ts`）**：独立抽取流式帧解码器，完整支持分片 NDJSON 与 `Content-Length` 消息（32 MiB 消息上限、8 KiB 头部上限，非法长度或截断帧确定性报错并终止输入）。

### 新增

- **确定性历史缺陷与隐式不变量属性测试集（`test/invariants-properties.test.ts`）**：将 8 编码无损往返、行尾检测与幂等性、拒写零变更/零残留空目录、dry-run 与撤销逐字节精确可逆、对抗 Shell Guard 必停机及混合仓库同级隔离固化为可复现属性测试。

## [0.1.9] - 2026-12-06

### 新增

- **标准 MCP 工具注解（`src/mcp/server.ts`）**：为全部 7 个 MCP 工具补齐标准 `annotations`（`title`、`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint: false`），其中 `charset_read`、`charset_grep`、`charset_check` 标记为只读无破坏性，全部工具标记为纯本地零联网。
- **Codex `default_tools_approval_mode` 自动配置与 `doctor --fix` 升级（`src/setup/adapters.ts`、`tools/pi-charset-cli.mjs`）**：`pi-charset setup` 与 `mcp-config` 写入 `[mcp_servers.pi-charset]` 时默认带上 `default_tools_approval_mode = "approve"`（保留用户手动自定义值与精确回滚），`pi-charset doctor` 会识别缺失该项的旧 Codex 注册为 `degraded` 并支持 `doctor --fix` 一键升级，解决 `workspace-write` / `codex exec` 下的 MCP 审批拦截问题。
- **9 编码对抗与协议加固回归矩阵（`test/adversarial-matrix.test.ts`）**：新增覆盖 9 种编码（含 GB18030 四字节 `𠮷`/`𠀀`/`€`、Big5、Shift_JIS、EUC-KR、UTF-16LE/BE BOM、UTF-8 BOM/纯文本）读写改 + dry-run/实操逐字节撤销、单次原子补丁跨 5 种编码 + 批量回滚、拒写零残留空目录、`Content-Type` 前置帧、并发读写屏障以及短 GBK 单家族无歧义回归测试。

### 修复

- **短 GBK 跨家族打分双重计分与单家族误报歧义（`src/encoding/classify.ts`）**：当存在韩文时按 `1 - hangulRatio` 对汉字项做凸组合缩放并将长串韩文常用音节门槛提高到 `0.35`，杜绝 EUC-KR 乱码同时叠加汉字+韩文超过 100% 权重；并在全量往返后仅在真正无损通过的家族集合内判定跨家族歧义，彻底消除短 GBK 文件误报歧义拒写（同时完整保留 GBK+日文假名、Big5、Shift_JIS 与 EUC-KR 识别准确率）。
- **零配置现代 UTF-8 原生格式防误污染保护（`src/config.ts`）**：在零配置混编仓库中，新建或纯 ASCII 的 UTF-8 原生格式（`.json`、`.toml`、`.yaml`、`.yml`、`.ts`、`.tsx`、`.mjs`、`.rs`、`.go`、`.md`、`.svg`）不再从无关的 `.c`/`.h`/`.txt` 兄弟文件误继承旧 CJK 编码（磁盘已有旧编码与显式 `.pi-charset.json` 规则不受影响）。
- **MCP 读写锁屏障并发调度与多头部帧加固（`src/mcp/server.ts`）**：将全局串行链升级为读写锁屏障（支持最多 8 路并发只读调用与线性一致的写后读/读后写、原子 stdout 帧输出不交错），支持 `Content-Type` 位于 `Content-Length` 之前的标准多头部帧、32 MiB 帧上限防护，并修正 `charset_read` 缺参错误日志误标 `"edit"` 为 `"read"`。
- **拒写零残留空目录（`src/operations.ts`、`src/mcp/server.ts`）**：将 `mkdir(..., { recursive: true })` 延迟至 `expectedVersion`、Gate 3、Gate 1、NUL 检查与 `STALE_READ` 全部通过之后执行，保证被拒绝的新路径写入零文件系统副作用。
- **DBCS 编码位图惰性编译与 ASCII 连续扫描优化（`src/encoding/fast-codec.ts`）**：将 65,536 项 `bmpEncodable` 位图改为首次写入校验时惰性构建（消除读/分类/搜索路径上的多余预热），并在 `fastExactRoundTrip` 中提取连续 ASCII 快速跳过内循环。
- **Windows `.cmd`/`.ps1` CLI 探测修复（`src/setup/adapters.ts`）**：将 `probeBinary` 从慢速 `spawnSync("--version")` 改为直接扫描 `PATH`/`PATHEXT`（含 `.cmd`/`.bat`/`.ps1`），修复 Windows 下 `doctor` 将 `pi`/`codex`/`claude` 误报为 `cliPath: null` 并显著缩短 `doctor` 耗时。

## [0.1.8] - 2026-12-06

### 新增

- **统一类型化故障契约（`src/faults.ts`）**：在核心 I/O（`src/operations.ts`）、编辑诊断（`src/edit/diagnostics.ts`）与 MCP 服务（`src/mcp/server.ts`）全链路落地 `CharsetFault` / `FaultMetadata`（`code`、`category`、`phase`、`outcome`、`retryable`、`actionHint`），确保所有失败分支均返回稳定结构化错误信封（`status: "failed"`、`error`、`applied`、`verified`、`committed`、`outcome`、`actionHint`），彻底消除从人类文本反推错误码。
- **隐私优先本地诊断记录器（`src/diagnostics/incidents.ts`）与 `pi-charset feedback`**：集成零联网、有界内存与磁盘配额的纯白名单本地故障记录器（严禁记录源码、路径、原始异常文本、提示词或凭据；自动忽略正常安全拒绝；支持独立 OS 进程跨进程去重、每日槽位上限、14 天留存清理、篡改指纹校验及无 hardlink 文件系统安全回退；设 `PI_CHARSET_DIAGNOSTICS=0` 可彻底关闭），并在 CLI 新增 `pi-charset feedback list | preview <指纹> | issue-url <指纹> | prune | clear`。
- **Host Adapter Registry 与真正的一键 `pi-charset setup`（`src/setup/adapters.ts`）**：为 Codex（`~/.codex/config.toml`）、Antigravity（`~/.gemini/config/mcp_config.json`）、Claude Code 与 Cursor 提供幂等、原子、无损的 `setup` / `--dry-run` / `--uninstall` / `--rollback`，写入永久绝对路径的 `node` + `pi-charset-mcp.mjs` 入口（完整保留第三方 MCP 配置，遇非法 JSON 拒绝覆盖），并在隔离临时目录执行合成 GBK+CRLF `read`/`edit`/`undo` 端到端自检。
- **升级 `pi-charset doctor --json` / `--fix` 与 AGY 选择性 `_meta`**：`doctor --json` 输出稳定的机器可读诊断状态（严格区分 `not_installed` / `unregistered` / `registered` / `handshake_verified` / `degraded` 与真实防护边界）；`doctor --fix` 仅安全修复 `pi-charset` 自有失效条目，绝不触碰用户源码或自定义钩子；在 3 个高频核心 MCP 工具（`charset_read`、`charset_edit`、`charset_grep`）上选择性标记 `_meta: { "antigravity/alwaysLoad": true }`。
- **独立多进程并发与全套硬化回归测试**：新增双独立 OS 进程 `pi-charset-mcp` 并发 `expectedVersion` 验证、中文/空格/括号/方括号复杂路径测试、隐私与跨进程去重测试以及隔离 `HOME` 安装/回滚/卸载测试（`test/diagnostics-incidents.test.ts`、`test/setup-adapters.test.ts`、`test/cross-process-and-faults.test.ts`）。

## [0.1.7] - 2026-12-06

### 修复

- **P0 — 发布编译后纯标准 ESM 核心产物（`dist/`）解决 `node_modules` 安装后 MCP 启动阻断**：新增 `tsconfig.build.json` 与 `tools/build.mjs` 将全部 Pi 无关核心、MCP 与 CLI 依赖编译为标准 Node ESM（`dist/`），并在 `package.json` 的 `peerDependenciesMeta` 中将 Pi peer 依赖标记为可选，彻底消除标准 npm 安装后的 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` 并将独立安装体积由 ~131 包缩减为仅含直接运行依赖；同时在 `tools/check-release.mjs` 新增「真实 `.tgz` 解包至隔离 `node_modules/pi-charset/`（零 Pi 依赖）→ 真实 stdio MCP 握手 → GBK/CRLF 读写改逐字节断言」发布门禁。
- **P1 — 修复 `dryRun: true` 撤销实际改盘与布尔参数容错隐患**：为 `undoWrite` 与 `charset_fix(action="undo", dryRun=true)` 补齐只读预览路径，保证零磁盘改动、不消费 journal 且不修改基线；对 `dryRun`/`bom`/`outline`/`hashlines` 等布尔参数改为严格类型校验，拒绝把 `"true"` 静默当作 `false`。
- **P1 — 修复 `write` 写前 NUL 预检缺失与 `autoCommit` 先于 Gate 2 执行**：在 `encodeForWrite` 中统一前置拦截会产生二进制 NUL 的写入（覆盖 `write` 与 `apply_patch add`），并将 `writeEncodedLocked` 与 `apply_patch add` 改为 Gate 2 验证通过后才允许执行 `autoCommit`，彻底杜绝未校验或遭篡改字节进入 Git 历史。
- **P1 — 修复 `autoCommit` 方括号路径通配误提交与失败时破坏部分暂存**：`src/journal.ts` 全部涉及路径的 Git 命令统一使用 `--literal-pathspecs`（修复 `motor[1].c` 误带入 `motor1.c`）；写前检测目标文件若已有用户部分暂存改动则跳过自动提交以保护原暂存区，并在提交或钩子失败时按 `ls-files --stage` 快照精确恢复暂存条目而不影响其它已暂存文件。
- **P1 — 修复 CLI `--staged` 读工作树、中文路径漏检、`core.hooksPath` 忽略与分类器漂移**：重构 `tools/pi-charset-cli.mjs` 直接复用 `dist/` 同源核心；`check --staged` 改为 `git diff --cached --raw -z` + `git cat-file blob` 校验真实暂存区 stage-0 快照（完整支持中文及特殊文件名，并感知 `.gitattributes` 的 `text`/`eol`/`working-tree-encoding`）；`install-hook` 优先解析 `core.hooksPath` 再回退 `--git-common-dir`。
- **P1 — 修复 `shell-guard.ts` 遇到单 `<` 输入重定向死循环**：补齐 `<`、`0<`、`<>`、`<<<` 与 `<(...)`/`>(...)` 进程替换解析（并递归检查进程替换内的命令）与不可破坏的循环推进不变量，`shellGuard: "off"` 提前短路返回。
- **P1 — 修复 `apply_patch` Move 删源前并发窗口**：在删除源文件前再次复核 `lstat` 文件身份与精确字节，若移动窗口内源文件遭外部修改则保留外部版本并报告部分完成状态与可撤回批次号。
- **P2 — 全面修复已知目标编码 Gate 2 误报、超长首行预算绕过、Pi `read` `outputSchema` 不匹配、`grep` 失败掩盖与 EUC-KR 漏搜、MCP JSON-RPC 韧性与 EOF 排空**：`verifyWritten` 在目标编码已知时不再重猜 UTF-8（消除 GBK `"漏"` `c2 a9` 误报）；统一 `sliceLinesBounded` 与 `formatLineRanges` 严格预算使 1 MiB 单行不再突破 50 KB 上限；对齐 Pi 1.4.0 `readOutputSchema`；显式传播 ripgrep 语法/执行错误并补齐零配置对 `EUC-KR`/`Big5`/`Shift_JIS`/`EUC-JP` 的正则与词搜索；为 MCP 补齐 JSON-RPC 2.0 信封校验、单请求异常隔离、`notifications/cancelled` 取消、有界请求队列与 EOF 输出排空。

### 新增

- 为 `charset_write` 与 `charset_edit` 增加请求级 `expectedVersion` 乐观并发版本锁（多 Agent 共享单 MCP 实例时防过期覆盖），并为 MCP 工具补齐机器可读 `structuredContent`（`applied`、`verified`、`committed`、`undoId`、`version`、`encoding`、`bom`、`eol`、`bytesOnDisk`）。
- 新增 `pi-charset --version`、`pi-charset doctor`、`pi-charset explain <file>`、`mcp-config --help` / `--client cursor|windsurf` / `--local` 与严格的 CLI 参数校验。

## [0.1.6] - 2026-12-06

### 新增

- 新增同源零依赖 Stdio MCP 服务（`src/mcp/server.ts`、`tools/pi-charset-mcp.mjs`、`bin.pi-charset-mcp`），对外暴露 `charset_read`、`charset_write`、`charset_edit`、`charset_apply_patch`、`charset_grep`、`charset_check` 与 `charset_fix`，让 Codex、Antigravity、Claude Code 与 Cursor **无需安装 Pi 也无需仓库内放 `.pi-charset.json`** 即可直连同一套确定性内核（支持纯零配置自适应及可选命令行参数 `--encoding`/`--eol`/`--prefer-legacy`/`--hashlines`/`--auto-commit` 与 `PI_CHARSET_*` 环境变量，并补齐 MCP `initialize.instructions`、`resources/list`/`prompts/list` 探测、JSON-RPC 批处理、`EPIPE` 优雅退出与 `file_path`/JSON 字符串参数容错）。
- 新增可选配置项 `preferSourceOverUtf8`（支持根配置、目录 override、JSON Schema 与 CLI 门禁），防止仅含寥寥几个汉字的无 BOM 极短 GBK 头文件因字节偶发符合 UTF-8 语法而被误判锁定为 UTF-8。
- 在 `tools/pi-charset-cli.mjs` 新增 `pi-charset install-hook [--strict-eol] [--force]`（兼容 `git worktree` 的 `pre-commit` 编码质检钩子一键安装）与 `pi-charset mcp-config [--client codex|antigravity|claude|generic]`，并新增中英文多工具协同文档（`docs/MCP-AND-MULTI-AGENT.md` / `docs/zh-CN/MCP-AND-MULTI-AGENT.md`）。

### 修复

- 修复 `tools/charset-core.mjs` 在显式指定多字节 `sourceEncoding` 且无损回环时仍走跨家族启发式导致极短 GBK 注释被 `pi-charset check` 误判为 `EUC-KR` 的问题（与 `src/encoding/classify.ts` 保持完全一致）。

## [0.1.5] - 2026-12-06

### 变更

- 对 `src/` 与 `tools/` 实施架构收敛与代码瘦身（净减 125 行生产代码，零接口或行为回退）：将项目线索探测统一至 `src/config.ts` 中带 `FileStamp` 校验缓存的 `detectProjectHints`（热命中提速 **42×**）；在 `src/operations.ts` 与 `src/maintenance.ts` 之间复用 BOM、路径锁与工作区扫描内核；精简 `src/grep.ts` 同步/异步 `rg` 探测与 `src/index.ts`/`src/scaffold.ts` 命令参数解析；为 `tools/pi-charset-cli.mjs` 增加目录级配置缓存；修复 `decodedReadCache` 单条阈值按原文件字节判断，使 2.2 MiB GBK 文件稳定命中热缓存（**0.04–0.06 ms**，较朴素读解码快 **166×–254×**）；将 `formatHashlines` 与锚点校验（`src/edit/hashline.ts`）升级为单趟零切片 `lineHashRange` 扫描（10 万行 **19.7 ms**）。
- 将 `tools/scan-encoding.mjs` 与 `tools/pi-charset-cli.mjs` 收敛到共享内核 `tools/charset-core.mjs`（消除三套分类器漂移并使 CI 门禁具备完整的 UTF-16 孤立代理项与 CJK 跨家族消歧）；将解码读缓存升级为 `read` + `edit` 统一文件快照缓存（`loadSnapshot` 直接复用新鲜读缓冲）；将 `formatLineRanges` 升级为零 `LineSpan[]` 分配的流式早停切片；完善 `locale: "en"` 对闸门 3、`/charset-status` 与 `/charset-undo` 的全链路覆盖；为 `edit(patch)` / `apply_patch` 补齐外层 Markdown 代码围栏剥离、为 `read` 补充混合换行主动提示、为全部 `examples/*.jsonc` 预设补齐 `$schema`，并使 `shellGuard` 在混合仓库中对纯 UTF-8 区域的普通重定向零打扰放行。
- grep 仅将通过编码校验并去重的命中计入结果上限。
- 所有编码共用同一精确编辑计划完成预览与执行。重复命中或相交范围会被拒绝，不再静默模糊归一化。原样替换不覆盖文件。
- 编辑绑定会话内的已读版本及文件快照，保护编码、BOM、行尾及未编辑字节。过期预览、不支持的链接或不可编码内容均在写前拦截。
- 失败时给出有限的真实原文提示，并区分写前拒绝与写后状态不明或回读失败。
- 搜索只解码需要输出或复核的行，命中文件分类不再穷尽候选列表；对传统编码工程的首次搜索约快 3.5 倍，输出逐字节不变。纯 ASCII 的命中行完全跳过分类与文件访问，编码无法判定的文本中的这类命中也会显示出来。
- 直接从 `iconv-lite` 映射表编译零分配 DBCS 往返 DFA、BMP 可编码位图、扁平 `Uint16Array` 编码器、已证明无差异的原生 C++ ICU `TextDecoder` 解码与编辑原始字节拼接（`src/encoding/fast-codec.ts`），1 MiB GBK 编辑降至 **18.5 ms**（10 MiB GBK 879 → **132.8 ms**，10 MiB UTF-8 415 → **67.6 ms**）；惰性批量构建 `COMMON_HAN`，大文件编辑按改动窗口生成 diff，并在 `grep` 中直接复用 ripgrep 已验证行文本且移除 Windows ConHost 额外启动开销（UTF-8 树约 17 ms 追平原生，GBK 树比原生快 3.2 倍）。
- 多编码搜索趟并行执行，并引入基于字符集可编码性的数学剪枝（对含目标编码无法表示的定长非 ASCII 字符跳过无效 `rg` 趟，2000 文件混合编码搜索降至 **142 ms**），某一趟凑满上限即停止其余趟：2048 文件目录树上的正则 463 → 271 ms，GBK 树上的中文字面量 109 → 34 ms。
- 精简全部 5 个工具 Schema（`read`、`write`、`edit`、`apply_patch`、`grep`）与 `ENCODING_NOTE`，每轮工具定义开销下降 **50.3%**（6,068 → 3,016 字符，**比 Pi 原生 4 工具还少 27.4%**，叠加 `ENCODING_NOTE` 仍少 **21.4%**）。
- 传统编码字节按最窄优先、首个通过即停分类，读写计划复用该判定，兄弟文件推断按目录缓存：零配置下读取传统编码文件约快 4 倍，在传统编码目录内重复读取约快 50 倍。

### 新增

- 零配置「安装即忘」傻瓜化体验全面升级：零配置 `grep` 自动覆盖全部可编码东亚 CJK 家族（GB18030 / Big5 / Shift_JIS / EUC-KR / EUC-JP，简体字经数学剪枝保持零额外趟开销）；零配置自动继承工程现有的 `.editorconfig` / `.gitattributes` / `pom.xml` / `CMakeLists.txt` 编码与行尾声明；`edit` 写盘 >=64 KiB 文件后写穿热预填统一缓存，连改零冷读；扩展闸门 1 常见排版与表情符号替换建议（40+ 字符）及多数行尾智能推荐；新增一站式傻瓜命令 `/charset`（体检）与 `/charset fix`（按多数行尾整批安全修复并支持一次 `/charset-undo` 撤回），以及每会话至多一次的终端 `U+FFFD` 乱码自动提醒。
- 新增纳秒级 `FileStamp` 16 MiB 解码读缓存（`src/operations.ts`、`src/encoding/file-stamp.ts`，2.2 MiB GBK 缓存读降至 **0.036 ms**、较朴素读解码快 **306×**）、`fastEncodeDbcs`/`fastCanEncodeAll` 纯 ASCII 原生快路径（提速 **14×**）、`restoreLineEndings` 零分配无改动快路径（提速 **7×**）、C++ UTF-16 行尾检测（`src/encoding/line-endings.ts`），以及可复现性能与多编码评测套件 `test/perf/eval-benchmark.test.ts`。
- 新增受控维护与可观测命令（`src/maintenance.ts`）：`/charset-explain <路径>`（完整决策链 + `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` 项目线索）、`/charset-normalize-eol <路径> --to crlf|lf [--dry-run]`（保持原编码与 BOM 统一混合换行，彻底消除 `dos2unix` 死锁）、`/charset-convert <路径> --to <编码> [--bom|--no-bom] [--dry-run]`（闸门 1/2 预检 + `/charset-undo` 可撤销）；为非 UTF-8 文件补充 `read` 元数据与 TUI 编码徽章；统一机器可读错误码（`[GATE1_UNMAPPABLE; not_applied]`、`[MIXED_EOL; not_applied]`、`[STALE_READ; not_applied]` 等）、`locale`（`"auto" | "en" | "zh-CN"`）配置，以及闸门 1 的 `@L<行>:<列>` 定位与常见排版字符安全替代建议。
- `read(outline=true)` 新增精确起止行范围 `[..endLine]` 与 `offset`/`limit` 分页；`apply_patch` 聚合多文件预检失败以便单轮修齐；零配置新建空子目录支持向上 3 层父目录兄弟推断；`grep` 支持显式 `force: true` 的单字节编码（如 `windows-1252`）；新增 IDE 自动补全 Schema（`schema/pi-charset.schema.json`）与团队 CI / Pre-commit 门禁 CLI（`tools/pi-charset-cli.mjs` / `npx pi-charset check --staged --strict-eol`）。
- 新增 `shellGuard`（`"block"` | `"warn"` | `"off"`，有 `.pi-charset.json` 或零配置命中非 UTF-8 文件/目录时默认 `"block"`），通过 Pi `tool_call` 钩子在命令执行前拦截绕过编码门禁的 Shell 写入与转码（`python -c` 写盘/`chardet`、`iconv`/`dos2unix`、`sed -i`/`perl -pi`、`node -e writeFile*`、PowerShell `Set-Content`/`Out-File`/`[IO.File]::WriteAll*` 及源码重定向），同时放行正常编译、测试、git 与只读脚本。
- `edit` 工具支持四种编码安全编辑模式（`edits` Search/Replace、`hashlines` 内容哈希行锚定配合改后新锚点回传、OMP 锚点方言、回显前缀吸收、漂移感知 `HASH_MISMATCH` 自纠与 `NOOP_LOOP` 护栏、`patch` 兼容 unified diff / Codex 块 / Aider `SEARCH/REPLACE` 块、以及 `wholeFile` 整文件替换），并新增多文件 `apply_patch` 工具（支持 Codex `*** Begin Patch` 含 `*** Hashline File:`、Aider 多文件 `SEARCH/REPLACE` 与 `diff --git`），具备全有或全无预检、有序多路径无死锁加锁与含新增/删除文件的 `/charset-undo` 撤销能力。
- 低 Token 视图：`read` 新增 `outline: true`（结构化符号大纲 + `<行号>:<2位hex>|` 锚点，支持多行函数/方法签名、嵌套结构与 C++ 类构造函数，覆盖 C/C++/TS/JS/Python/Java/Go/Rust/SQL/Proto/Lua/Ruby/Elixir/CMake/CSS/Markdown/配置，并免疫多行/嵌套注释、JS/TS 模板字符串、Go/Rust/C++ 原始字符串、Java 文本块、Python 文档字符串与 Markdown 代码围栏）与 `ranges: [[起, 止], ...]`（单次多片段读取，大文件定位与抽读节省 **17×–42×** Token）；`grep` 新增 `filesOnly: true`（文件与命中计数发现模式）与 `hashlines: true`（搜索直连编辑）。
- `/charset-undo`：有界（32 MiB）会话内撤销，支持多文件 `apply_patch` 整批原子撤销（有序多路径加锁，含 `lstat`/可写性/哈希全有或全无预检，完整覆盖更新/新增/删除/重命名），支持 `list`、`b<批次号>` / `batch:<批次号>`、`#<序号>` 与 `<路径>`（不遮蔽名为 `b1`/`12` 的普通文件），并拦截外部修改与乱序撤销。
- `autoCommit` 选项：通过验证的写入后只把该文件以路径限定提交提交到 git。

### 修复

- 对齐 Pi 原生 `read`、`write`、`edit`、`apply_patch`、`grep` 与 `bash`/`powershell` 全量能力：修复 `read` 在 `hashlines`/`outline`/`ranges` 与附注场景下缺失或过期的 `structuredContent`、跳过对 `firstLineExceedsLimit` 截断提示加哈希前缀、为 `read`/`write` 补齐 `file_path` 别名与 macOS NFD/弯引号/AM-PM 路径兼容、兼容 JSON 字符串与单对象形态的 `hashlines`/`ranges`（含显式 `undefined` 键）、将 `NOOP_LOOP` 检测绑定会话 `epoch`、空串替换行时仍回传空行新锚点、展开 `edit` 结果时经 `renderDiff` 着色、`grep` 完整遵循 `ctx.cwd` 与 `~`/`@path` 展开、为 `apply_patch` 补齐 `constrainedSampling` 与 `renderShell: "self"`（及 `Move` 的闸门 2 校验与新锚点回传）、`transcodeBash` 开启时正确透传 `shellPath` 与 `commandPrefix`，并将 `shellGuard` 升级为引号与 heredoc 感知的词法分段器，彻底消除对 `git commit`/`rg`/`echo` 参数的误拦，同时拦截 `bash -c`/`pwsh -Command`/`node -p` 与含引号分号的绕过写法。
- 修复流式 Shell 转码在前 64 KiB 纯 ASCII 输出后锁死透传导致后续 GBK 编译报错乱码，以及带 BOM 的 UTF-16LE/BE 输出被误按 GB18030 解码的问题；修复 `src/shell.ts` 对 PowerShell `Get-Content` 带值参数的识别并支持按子目录动态刷新 Shell 规则；同步升级 `tools/scan-encoding.mjs` 的损坏 BOM/UTF-32/UTF-16 校验、UTF-16 行尾识别与 CJK 跨家族消歧，避免 `/charset-init` 将 Shift_JIS/Big5/EUC-KR 工程误生成为 GBK。
- 统一 `classify`、`config`、`siblingInference` 与 `grep` 的缓存失效证据模型（`src/encoding/file-stamp.ts`：`dev`/`ino`/`size`/`mtimeMs`/`ctimeMs`），外部修改/删除 `.pi-charset.json` 时自动递增 `configGeneration()` 并清理兄弟推断；`write`/`edit`/`apply_patch`/`undo` 共用 `invalidatePathCaches` 跨缓存失效路径；将兄弟推断、`rg` 探测、`read`/`/charset-status` 配置读取与 Windows `chcp` 探测移至异步非阻塞热路径；多文件 `grep` 冷命中在 16 MiB 有界缓存内复用已读字节（每文件仅读盘一次）；合并去重 `HASH_MISMATCH` 重叠上下文行与编辑输入校验。
- 修复同一文件多次写入后 `/charset-undo <路径>` 误选中最早记录导致撤销失败的问题，修复 `/charset-undo #<序号>` 误按路径撤销最新记录的问题，将会话撤销日志内存上限定为 32 MiB（仅保留 `afterSha1`/`afterBytes` 不再双倍滞留大缓冲，并整批淘汰过期批次），按仓库串行化 `autoCommit` 并为 `apply_patch` 合并单次原子提交以消除 `.git/index.lock` 竞态，在单文件 `edit(patch)` 中显式拒绝 `*** Move to:`，在 `apply_patch` 中途失败时明确列出已落盘文件与回退批次号，并为 `apply_patch` 补齐 Pi TUI 预览与结果渲染。
- 对齐带 UTF-8 BOM 文件在 `read(outline)`、`read(hashlines)`、`read(ranges)`、`grep(hashlines)` 与 `edit(hashlines)` 中的第 1 行哈希与大纲识别，写回时完整保留磁盘 BOM。
- 保留 ripgrep 自动探测带 BOM 的 UTF-16 文件所得的命中，并在含单独 CR 时保持搜索行号一致。
- 如果编辑结果会被字节分类器判成二进制文件，则在写入前拒绝。
- 转义后的原文提示仍遵守诊断字节上限。
- 按实际打包清单校验相对链接，并随包提供两种语言的贡献指南。
- npm 预发布使用 `next` 标签，GitHub Release 标记为预发布。
- `write` 遇到硬链接文件时拒绝写入，不再悄悄断开链接，与 `edit` 一致。
- 零配置模式下，`write` 覆盖任何编码都无法解码的字节时现在会被拒绝。此前按规则的 UTF-8 偏好二次分类会把这些字节标成可解码，并以 UTF-8 覆盖。
- 零配置模式下读取无法判定的字节时也会给出 UNKNOWN 提示，不再只在有配置时出现。
- `incompleteUtf8Tail` 严格按 RFC 3629 校验合法前导与续字节，修复流式转码在 `sampleBytes` 处切开多字节 CJK 字符误判为 `unknown`、兄弟推断跨文件拼接破坏多字节边界及 `runRgPass` 的 `stop` 信号监听器泄漏。
- 按解码后的文本区分 CJK 家族。Big5、Shift_JIS、EUC-JP、EUC-KR 文件此前会被当作 GBK 读取（新文本也以 GBK 写入其中），因为它们同样能按 GBK 往返；没有文字证据的字节现在标记 `crossFamilyAmbiguous`，非 ASCII 写入以 `AMBIGUOUS_ENCODING` 拒绝，直到声明编码。

### 移除

- 未使用的辅助函数：`verdictForBuffer`、`planBomBytes`、`detectLineEnding`、`detectLineEndingFromText`、`buildEncodingGroups`、`globDirPrefix`。

## [0.1.4] - 2026-10-28

### 修复

- 带 UTF-8 BOM 的文件改为对 BOM 后的完整字节做严格 UTF-8 校验：BOM 后含非法或截断序列时判为 UNKNOWN 并拒写，不再当作合法 UTF-8。
- 校验 UTF-16 BOM 正文：奇数字节长度与孤立代理项判为 UNKNOWN，不再在读取时按有损解码、写回时丢码元或写入替换字符。
- `force: true` 不再能绕过“文件自身 BOM 与字节矛盾”的拒写；向 UNKNOWN 文件写入含 U+FFFD 的内容时直接拒写，避免把替换字符固化进损坏文件。
- UTF-16 强制转换写出目标端序的 BOM（LE<->BE），不再丢失 BOM。

## [0.1.3] - 2026-10-28

### 调整

- 将 `.github/workflows/release.yml` 切换为无密钥 npm OIDC Trusted Publishing（附带 Sigstore Provenance 溯源签名）并自动标记最新 GitHub Release。
- 更新安装说明与实时版本徽章，将 `pi install npm:pi-charset` 与 `pi update --extensions` 作为首选安装与一键升级路径。

## [0.1.2] - 2026-10-28

### 新增

- 新增会话内 `/charset-init` 与 `/charset-scan` 脚手架命令（`src/scaffold.ts`、`src/index.ts`），支持工程自动扫描生成 `.pi-charset.json`、预设模板套用（`embedded-c`、`legacy-java-web`、`mixed-repo`、`all-utf8`）、`--dry-run` 预览、`--force` 覆盖控制与当前会话缓存即时刷新。
- 在 `package.json` 的 `pi` 清单中随包分发 `charset-rules` 编码安全规则 Skill（`skills/charset-rules/SKILL.md`）与 `/charset-setup` 引导式提示模板（`prompts/charset-setup.md`）。
- 新增发布门禁脚本（`tools/check-release.mjs`）、`npm version` 版本同步钩子（`tools/sync-version.mjs`）、发布说明提取脚本（`tools/extract-changelog.mjs`）、标签触发的 GitHub Release 与可选 npm Provenance 自动发布工作流（`.github/workflows/release.yml`），以及仓内工程规范（`AGENTS.md`、`.editorconfig`、`CONTRIBUTING.zh-CN.md`、`docs/zh-CN/RELEASING.md`）。

### 调整

- 将全部中英文文档拆分为独立互链文件（`README.md` / `README.zh-CN.md`、`CHANGELOG.md` / `CHANGELOG.zh-CN.md`、`CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md`、`docs/*.md` / `docs/zh-CN/*.md`）。

## [0.1.1] - 2026-10-27

### 修复

- 修复不可映射字符转义时误改合法问号的问题，改用编解码回环判断字符是否可表示。
- 按字符识别 UTF-16 换行，避免将普通字符中的字节误认成行尾。
- 原子替换前检查目标文件写权限，避免在 POSIX 系统上绕过只读保护。
- 非 Windows 平台保留路径大小写，扩展重载时一并清理编码判定缓存。
- 修复 ESM 环境下的可选 ripgrep 加载，在验证命中可信后再去重。
- UTF-8 写入同样执行行尾保护；检测读取后的外部删除，并在每次重命名前复核目标内容。
- 正则匹配交由 ripgrep 处理，修复 `\p{Han}` 等纯 ASCII 模式漏搜传统编码文本的问题。
- 校验 Shell 回退编码，避免不支持的编码名导致流式解码异常。

### 调整

- 单次转换内复用重复字符的编码判定；Windows 重命名重试复用已写好的临时文件，避免重复写盘。
- 原子替换时保留已有文件权限；符号链接拒绝写入，不再直接替换链接本身。
- 补充 GBK 工程使用步骤，说明 `escape` 的永久内容改写及写后校验的 I/O 成本。
- CI 增加 Node 24；严格 I/O 耗时断言改为通过 `STRICT_PERF=1` 启用。
- 更新 Vitest 和依赖锁文件，将本仓库的间接依赖 `undici` 限定到已修复范围；此覆盖规则不会升级另行安装的 Pi 宿主。

## [0.1.0] - 2026-10-27

### 新增

- **确定性字节编码判定**（`src/encoding/classify.ts`）
  - 基于 Node 原生 C++ SIMD（`node:buffer` `isAscii` / `isUtf8`）的纯内存编码判定链：`BOM -> NUL 二进制检查 -> force 规则 -> 纯 ASCII -> 严格 UTF-8 -> CJK 多字节无损回环 -> 配置兜底`。
  - 零配置自适应模式：已有文件自动保持原编码与行尾，新建文件与纯 ASCII 文件自动根据同目录邻居文件推断编码与行尾。
  - 基于 `(path, mtimeMs, size, configKey)` 的文件级判定缓存。

- **写入门禁与冲突检测**（`src/operations.ts`、`src/resolve.ts`）
  - 闸门 1：目标编码不可映射字符检查，支持 `error`、`escape`（`\uXXXX`）与 `drop-to-gb18030` 三种策略。
  - 闸门 2：写前内存编解码往返校验与写后磁盘回读核对；校验不一致时报错并保留磁盘现状，不执行旧备份回滚。
  - 闸门 3：拦截 `BINARY`、`UNKNOWN`、BOM 写入 GB 族编码以及原文件字节无法无损回环的写入。
  - 记录受管文件读取时的 SHA-1 基线指纹，在写入前检测外部进程修改冲突。
  - 路径级串行写锁，配合同目录临时文件 `fsync + rename` 原子替换与 Windows 瞬时文件锁退避重试。

- **行尾处理**（`src/encoding/line-endings.ts`）
  - 保留已存在文件的 `CRLF` 或 `LF` 行尾；混合换行（`CRLF` 与 `LF` 并存）文件允许读取、拒绝写入。
  - 支持通过 `newFileLineEnding: "CRLF" | "LF"` 配置新建文件的行尾格式。

- **多编码搜索与编辑预览**（`src/grep.ts`、`src/edit-preview.ts`）
  - `grep` 按配置编码集合分趟调用 `ripgrep`，经逐文件字节判定过滤乱码伪命中并按 `file:line` 去重。
  - 针对非 UTF-8 受管文件提供编码感知的 `edit` diff 预览，UTF-8 文件直接委托内置渲染器。

- **配置、扫描工具与诊断命令**（`src/config.ts`、`tools/scan-encoding.mjs`、`src/index.ts`）
  - 标准配置文件 `.pi-charset.json`（支持 JSONC 注释）。
  - 独立扫描脚本 `tools/scan-encoding.mjs`，支持目录编码画像、`--damaged` 受损文件检查与 `--init` 配置生成。
  - 注册 `/charset-status` 诊断命令。
