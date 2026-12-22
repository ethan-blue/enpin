# 写入、删除、锁与回滚安全规范

本文档定义 `enpin` 所有修改路径（`write`、`edit`、`apply_patch`、`normalize_eol`、`auto_fix_eol`、`convert`、`undo`）的精确安全边界与信任模型。

使用 `--client agy` 时，MCP `read` 会在文本中显示 `[expectedVersion=<SHA-1>]`，方便无法显示结构化结果的客户端将摘要传给下一次编辑。此行是元数据，不属于文件正文。

MCP 撤销操作优先使用 `target`，支持文件路径、`#<undoId>` 和 `batch:<batchId>`。省略时使用 `path` 或 `file_path`，都未提供才撤销最近的记录。请勿用裸数字表示撤销编号。

## Windows 附加数据流与恢复

在 Windows 上，Node 和 Pi 通过可选依赖 Koffi 检查 NTFS 数据流，Rust 直接调用 Windows 内核接口（`FileStreamInfo`）。发现附加流（包括空流）或无法完整检查时，会阻止相关替换或删除。Windows 写入需要保留可选依赖。拒绝撤销后会保留会话票据。处理冲突前，请先保全文件及其附加流。

严格模式或启用 `ENPIN_RESCUE_LATE_ADS=1`、`ENPIN_RECOVERY_ROOT` 时，Rust 在替换前为旧文件建立 `.adsguard.` 硬链接。建立失败则拒绝替换。换名后检测到晚到流或无法确认流状态时，保留链接并报告结果不确定。 已识别为 FAT、FAT32 或 exFAT 的卷不支持命名流，因此跳过保护硬链接。

## 持久性分级模式（`write-through` 与 `strict`）

Rust 核心支持两种显式持久性策略，可在 `.enpin.json` 中按根配置或逐条 override 设置 `"durability": "strict" | "write-through"`，也可用环境变量 `ENPIN_DURABILITY=write-through|strict` 全局调整。默认 `strict` 在换名前调用 `sync_all`。显式选择 `write-through` 后，Windows 使用 `FILE_FLAG_WRITE_THROUGH`，其他平台调用 `sync_data`。未验证硬件断电场景。

适用范围与后端差异：

- 该分级仅作用于 Rust 原生后端。Node 回退路径的每次写入仍默认同步替换（同目录临时文件 + fsync + rename），不会降级到更弱的持久性档位。
- Node 回退路径不写跨重启恢复 WAL；下文的修改前 WAL 与 `--recovery-wal-*` 检查仅由 Rust 后端提供。
- 两种后端都不提供跨文件原子性：`apply_patch`、`auto_fix_eol`、`undoBatch` 的部分失败保持 `uncertain`（见第 3 节）。

## 跨平台修改前恢复日志（WAL）与 Windows 新建撤销隔离

在包含私有 `.enpin-recovery` 目录的工作区设置 `ENPIN_RECOVERY_ROOT`。Rust 对写入、编辑、补丁删除及移动源、换行规范化、转码和撤销覆盖写入保存修改前记录。新建文件需额外设置 `ENPIN_RECOVERY_WAL=1`。该 WAL 是 Rust 后端独享的逐文件修改前日志：Node 回退路径不写入任何记录，且 WAL 不提供跨文件批量原子性（见第 3 节）。

记录保存在 `.enpin-recovery/mutations/` 下。恢复在持锁后复核目标。
- **重启后命令行检查与安全恢复**：
  - `enpin-mcp --recovery-wal-list <工作区绝对路径>`：列出全部 64 位十六进制 WAL 恢复编号。
  - `enpin-mcp --recovery-wal-inspect <工作区绝对路径> <编号>`：只读核查状态与精确 SHA-1/SHA-256 摘要——`recoverable`（目标与已提交后像一致，且已验证的前像保存在恢复库中）、`at_pre_image`（目标仍与修改前镜像一致）、`conflict`（目标与前像、后像均不一致，或记录完整性校验失败）。
  - `enpin-mcp --recovery-wal-restore <工作区绝对路径> <编号> [--force]`：原子恢复精确前像字节；若目标文件已被外部篡改，默认以 `[RECOVERY_CONFLICT; not_applied]` 拒绝覆盖，人工确认后可加 `--force` 强制恢复。
- **Windows 新建撤销隔离目录**：重启后使用 `--recovery-list <工作区绝对路径>` 与 `--recovery-inspect <工作区绝对路径> <编号>` 只读核查（`at_source`、`in_vault`、`conflict`）。请将 `.enpin-recovery` 排除在版本管理、对外备份与检索索引之外。

## 1. 跨进程协作文件锁（`src/file-lock.ts` 与 `rust/.../lock.rs`）

所有写路径均通过 `withCooperativeFileLocks`（Node/Pi）与 `with_locked_canonical_key`（Rust N-API + Rust MCP）按规范化目标路径串行化：

- **规范化锁键**：通过 `realpath` 解析最深已存在祖先目录并拼接剩余路径段，在 Windows 上统一大小写与路径分隔符，确保相对别名、大小写差异与目录符号链接映射到同一把锁。
- Windows 写入期间持续持有磁盘锁，复用缓存前核对实际字节。Rust 默认使用 `strict`，可显式选择 `write-through`。
- `ENPIN_LOCK_DIR` 可覆盖按用户划分的默认锁目录。
- 新旧版本通过同一个 `<lockRoot>/<hash>.lock` 路径互斥。单文件锁持有原始文件句柄直至释放，避免旧文件的身份编号被复用。批量锁使用每次获取独有的令牌，并在进入业务回调前关闭锁描述符。`createdAt` 使用本进程首次初始化锁记录时的 Unix 毫秒时间。持有命名内核互斥量的 Windows 写入者会额外记录 `"mutex": true`。参与方须保留活动声明，只有确认持有者退出后才能人工清理。
- **绝不按时间盲目抢锁**：等待方在超时（默认 10 秒，可通过 `ENPIN_LOCK_TIMEOUT_MS` 调整）后返回 `LOCK_BUSY`（`outcome: "not_applied"`），绝不因存在时间较长而强行删除。唯一的例外是内核证明：当 Windows 报告互斥量 `WAIT_ABANDONED`（上一个持有线程在持锁期间终止），竞争者仅移除一个带有 `"mutex": true` 且属于其他 pid 的常规单链接声明后继续。旧版声明、自身 pid 的声明以及正常获取的互斥量永不触发移除。
- **完整字节 + 64 位身份校验释放**：释放前同时校验完整 `ownerBytes` 与精确 64 位 `BigInt` `(dev, ino)`，被替换的同内容 inode 绝不误删；意外清理失败保留现场并报告 `LOCK_INVARIANT_FAILED`（`outcome: "uncertain"`）。
- **无死锁有序加锁**：多文件操作（`apply_patch`、`undoBatch`）按严格字典序一次性加锁；通过 `AsyncLocalStorage` 维护持锁栈，禁止递归重入或逆序嵌套加锁（触发 `LOCK_INVARIANT_FAILED`）。

### 明确的信任边界

该锁串行化**同一操作系统用户、共用同一稳定私有锁根的协作 `enpin` 进程**（Pi、Codex、Antigravity、Claude Code、Cursor 或 CLI；与正式 `v0.1.11` 目录锁互操作，不含无锁 `v0.1.10`）。它**不能**阻止非协作外部编辑器（如记事本、IDE、`git checkout`）的并发写入，也不提供跨文件崩溃原子事务或未经实测的断电目录重命名证明；针对非协作写入者与会话切换：

- 落盘前字节复核、每次 `rename` 提交前的同步会话 epoch 检查（已提交的 `rename` 绝不误报 `not_applied`）与 Gate 2 写后校验共同检测并发干扰与失效会话写入。
- 无变更快速返回（`applied: false, changed: false, verified: true, committed: false`）仅在全部版本、Gate 1/3、权限、身份、取消与会话检查通过且文件已存在时生效，保持原 `mtime`/`ino` 且不占撤销日志；它不为外部先前的写入补做刷盘持久性屏障。
- Gate 2 不一致时绝不盲目覆盖外部修改，而是保留磁盘现状并抛出 `WRITE_VERIFY_FAILED`（`applied: true, verified: false, outcome: "uncertain"`）。

## 2. 非普通文件拦截与删除前二次复核

- `writeEncodedLocked` 与 `atomicReplace` 在读取或替换前检查 `lstat`，拒绝所有非普通文件（符号链接、目录、FIFO 管道、Socket、块/字符设备）及多硬链接文件，且不伪造撤销日志。
- 所有 `unlink` 路径（`apply_patch` Delete、`apply_patch` Move 删源文件、`undo` 删除新建文件）在删除前均执行 `assertSafeRegularFileForDelete`，重新验证：
  1. 目标仍为普通单链接可写文件（`isFile() && !isSymbolicLink() && nlink === 1 && (mode & 0o222) !== 0` 且 `access(..., W_OK)` 通过）；
  2. 记录的 `(dev, ino)` 文件身份未变；
  3. 当前磁盘字节与预检快照完全一致。
- `src/journal.ts` 在写入后记录 `afterIdentity`（`dev/ino`）。链式撤销通过原子重命名恢复文件时，会自动将前一条匹配日志的 `afterIdentity` 更新为新 inode，保证连续撤销正常工作的同时，仍能拦截外部“删后重建同内容文件”的替换攻击。

## 3. 多文件部分提交的不确定态报告

POSIX 与 NTFS 均不提供跨多个文件的硬件级原子事务。当 `apply_patch`、`auto_fix_eol` 或 `undoBatch` 在**至少 1 个文件已落盘后**发生错误或取消：

- 部分失败可能返回 `outcome: "uncertain"`，并给出已完成数量、受影响路径或撤销目标。具体字段取决于后端及它能确认的结果。已完成数量不一定涵盖所有变化；未能确认结果的失败步骤也可能改变磁盘。
- 不要假定整个批次会自动回滚。重试前先重新读取受影响的路径。如果后端提供撤销目标或剩余日志记录，请在同一会话中核对；它们不能保证所有变化都可撤销。

**Rust MCP 自动统一换行：** 写入前先检查混合换行候选文件的数量。实际执行时若超过 128 个候选文件，返回 `UNDO_LIMIT; not_applied`；请缩小扫描目录或逐个修复。预演可以检查更多文件，但不会生成撤销记录。部分失败时，`completedPaths` 只列回读已校验的文件。`undoTarget` 只覆盖这些文件，且在当前 MCP 进程内有效；若 `failedOperationMayHaveMutated` 为真，请另行读取失败文件并确认实际内容。

## 4. MCP 协议与安装器安全

- **MCP 协议与多 Agent 并发版本绑定**：
  - **取消与准入控制**：`startMcpStdioServer` 在入队瞬间即登记 `AbortController`（永不取消 `initialize`），将 `signal` 透传到所有写/改/维护/撤销路径；拒绝重复活跃请求 ID（`-32600`）且不覆盖原请求取消权；按 batch 成员数（`<= 64`）与总字节数（`<= 32 MiB`）限流，超限通知零响应。
  - **按调用方隔离的读回执与多文件 `expectedVersions`**：MCP `read` 返回结构化 `readReceipt`（`{ path, version, callerId? }`）并在 `ReadScope.callerBaselines` 中按 `callerId` 独立维护基线，确保共享同一 MCP 进程的另一逻辑 Agent 写入后不会静默刷新当前调用方的基线；MCP `patch`（对应 `apply_patch`）支持逐文件 `expectedVersions`（SHA-1 或 `"absent"`）与 `callerId`，在预检阶段全量校验，任一冲突零文件改动。
  - **三态路由判定（`src/routing.ts`）**：`evaluateEncodingRoute` 基于完整文件字节与项目规则返回 `native_safe`、`protected_required` 或 `insufficient_evidence`（绝不做定长前缀嗅探），确保 4 KiB/64 KiB ASCII 前缀 + GBK 尾注释、`preferSourceOverUtf8` 下的 `0xC2 0xA9` 双重合法序列，以及 GBK/CRLF 仓库中的纯 ASCII/空/新建文件均稳定走受保护路径。
  - **CLI 失败关闭与 `doctor` 三层防护拆分**：`enpin check` 遇到不可读或缺失路径时记录 `READ_FAILED`（`unchecked: true`）并以退出码 `1` 失败关闭；`enpin doctor` 检测 AGY 项目级 `.agents` 配置覆盖并拆分输出 `protectionLayers`（`mcpRegistered`、`mcpPackageSmokePassed`、`liveHostVerification: "not_checked"`、`gitPreCommitEnforced`、`nativeToolGuard: "not_enforced_by_mcp"`）。
  - **包自检本地反馈**：启用诊断时，`doctor` 包自检失败只写本地记录；同一运行环境、同一天、同阶段的重复故障会去重；不代表已检查宿主。不记录命令、参数、路径或子进程输出；`feedback preview` 只在本地生成预览，不自动提交。
  - **工具注解准确性**：写/改/补丁/修复工具均声明 `destructiveHint: true`；只读工具声明 `readOnlyHint: true, destructiveHint: false`。
- **宿主安装器（`src/setup/adapters.ts`）**：
  - JSON 配置合并仅更新 `command`/`args`，完整保留未知字段（`env`/`cwd`/`timeout`/权限/附加参数），拒绝畸形或远程 URL 配置项。
  - Codex TOML 外科式更新仅修改 `command`/`args`，默认继承宿主审批策略（不再自动注入 `default_tools_approval_mode = "approve"`），正确跳过三引号多行字符串并尊重 `CODEX_HOME`，拒绝重复/内联/点号键/远程 URL 写法。
  - **托管宿主路由规则（`src/setup/adapters.ts`）**：`enpin setup` 默认向已检测到的宿主指令文件（`~/.codex*/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.gemini/GEMINI.md`，可用 `--no-rules` 跳过）幂等写入带起止标记的规则块（`<!-- enpin:rules:start/end -->`），完整保留用户既有规则、原 CRLF/LF 换行与多 `.codex_*` 符号链接；遇到畸形半残标记拒绝修改，`--uninstall` 仅移除受管块，`--rollback` 校验安装后 SHA-256 绝不覆盖人工修改。`enpin doctor` 同步输出 `hostRules` 与 `protectionLayers.hostRulesInstalled` / `hostRulesMissingClients`。
  - 回滚前校验安装后指纹（JSON 条目 SHA-256 / Codex 文件 SHA-256 / 规则文件 SHA-256），若安装后文件被人工修改则拒绝覆盖。

## Pi 编辑性能检查

在仓库根目录运行 `node tools/pi-edit-gate.mjs report.json`，指定尚不存在的报告路径。可用第二个参数指定解包后的旧版根目录。在空闲机器上使用本地临时目录。脚本为各版本分别保留一个 Pi SDK 会话，三轮轮换顺序并反向执行。每组每轮正反各预热 4 次、采集 32 次单行编辑。报告保留每个有效组的 192 个样本、中位数及 P95。

测试直接调用 Pi SDK 工具，不含界面渲染和模型请求。场景覆盖 UTF-8 LF、UTF-8 CRLF 和 GBK CRLF 小文件，以及末尾带一行长注释的 32 KiB 和 1 MiB UTF-8 LF 文件。另有一组 UTF-8 小文件在复用的会话内跳过前置读取。性能检查只计编辑执行时间。读取、字节校验、插件撤销和原生测试文件重置单独执行。原生 GBK 解码错误时排除该组。任一可比编码的中位数或 P95 未超过原生，报告会写入 `passed: false`，进程退出码为 1。该测试不涵盖模型延迟或崩溃持久性。

## Rust 同目录编码推断和诊断

未配置编码的新文件或纯 ASCII 文件会参考同目录文件。Rust 后端排除目标自身，优先选择同类扩展名，最多统计 16 个候选。票数相同优先选择传统编码，其次按编码名称字典序选择。换行票数相同时沿用默认设置。推断缓存根据文件大小和修改时间判断是否复用。如果替换内容时两者都保持不变，推断可能过期。混合编码项目建议显式指定编码。写入时仍独立复核目标字节。

启动 Rust MCP 前设置 `ENPIN_PHASE_TIMING=1`，可在标准错误流查看各阶段累计次数、总时间和平均耗时。`ENPIN_PHASE_DUMP_SECS` 控制输出间隔，默认 5 秒，设为 0 关闭周期输出。正式比较性能时请关闭计时诊断。

## Windows 上 Rust 替换后的回读

暂存文件换名后，Rust 保留原写入句柄，再按目标路径重新打开文件并校验字节。在此期间允许共享读取，限制其他进程打开主数据流进行写入或删除。回读上限为计划写入长度加一个字节，用于检测多余的尾部数据。读取最终时间戳前关闭写入句柄。该保护无法覆盖命名流和父目录发生变化的所有竞态。
