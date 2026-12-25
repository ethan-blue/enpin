# 多工具协同与同源 MCP（`enpin-mcp`）指南

[English](../MCP-AND-MULTI-AGENT.md) | 简体中文

当团队需要在 **Pi**、**Codex**、**Antigravity（反重力）** 或 **Claude Code** 之间并行协作开发永久保留 GBK 的老工程（如嵌入式 C/H 固件或传统 Java 项目）时，给不同客户端拼凑第三方编码插件极易因判定规则与换行符策略差异导致互相踩坏文件。

`enpin` 提供**一套共享内核 + 双形态接入 + 一道 Git 提交硬门禁**，全部读取仓库根目录的同一份 `.enpin.json`：

1. **Pi 原生扩展（`src/index.ts`）**：原地接管 Pi 内置的 `read`、`write`、`edit`、`apply_patch` 与 `grep`（各工具描述均以 `[enpin]` 开头，并在 `before_agent_start` 注入简洁的常驻 Pi 身份提示，零配置模式同样生效），同时提供 `shellGuard` 拦截与 `/enpin*` 命令。默认通过进程内原生 Rust N-API 插件（`enpin-napi`）在 `node.exe` 内直接执行 `read`、精确 `edit`、`grep` 与对应 `/enpin-undo`，同时保留常驻子进程（`NativeCharsetClient`）与本地 TypeScript 回退链路。
2. **同源 Stdio MCP 服务（`enpin-mcp`）**：随包发布编译后的纯标准 ESM 产物（`dist/`），在 `node_modules/enpin/` 安装后直接启动运行（**无外部 MCP SDK 依赖、Pi peer 依赖全部标记为可选、独立安装无需拉取 Pi**）。向 **Codex**、**Antigravity**、**Claude Code**、**Cursor** 与 **Windsurf** 暴露同一套确定性字节分类、三道写入安全门、SHA-1 读基线与请求级 `expectedVersion` 并发控制、Windows 原子重试替换、四种编辑模式、多文件 `apply_patch`、多编码 `grep`、严格字节预算视图、受控换行/转码修复与零副作用 `dryRun` 撤销。
3. **Git Pre-Commit 编码质检钩子（`enpin install-hook`）**：复用同一份 `dist/` 核心，直接校验 Git 暂存区 stage-0 快照（`--staged`，以 `-z` 完整支持中文及特殊文件名并感知 `.gitattributes` 与 `core.hooksPath`），在提交入库前拦住损坏字节、混合 CRLF/LF 或编码漂移。

---

## 1. 一键接入（无需任何 `.enpin.json` 文件）

**仓库里完全不需要放 `.enpin.json` 文件。** `enpin-mcp` 默认零配置自适应开箱即用（字节判定 + 向上 3 层兄弟文件推断 + 自动继承 `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` + 多家族 CJK 搜索）。

如果你希望为纯 GBK 老工程锁定默认编码/行尾且**不想在仓库里新建 JSON 文件**，直接通过启动参数（`--encoding GBK --eol CRLF --prefer-legacy --hashlines --auto-commit`）或 `ENPIN_*` 环境变量传入即可。

推荐使用一条命令自动完成无损注册（写入永久绝对路径的 `node` + `enpin-mcp.mjs`，不覆盖第三方 MCP 与用户设置，并在隔离临时目录执行合成 GBK/CRLF 读写撤回自检）：

```bash
# 自动探测并注册已安装的 Codex / Antigravity / Claude / Cursor
npx enpin setup --dry-run
npx enpin setup
npx enpin setup --uninstall
npx enpin setup --rollback

# 结构化环境体检与仅限工具自有失效条目的安全修复
npx enpin doctor --json
npx enpin doctor --fix

# 纯本地脱敏故障诊断（默认零联网、零源码/路径收集；设 ENPIN_DIAGNOSTICS=0 可彻底关闭）
npx enpin feedback list
npx enpin feedback preview <fingerprint>

# 或手动打印配置片段
npx enpin mcp-config --client codex
npx enpin mcp-config --client cursor --local
npx enpin mcp-config --client antigravity
npx enpin mcp-config --client claude
```

### Pi 原生扩展与 MCP 客户端的工具映射（多智能体协同）

在多客户端协同环境（例如同时编排 Codex、Antigravity、Claude Code 与 Pi 操作同一仓库）中，**Pi 推荐使用原生扩展（`~/.pi/agent/settings.json` 的 `packages`），且不要在 `~/.pi/agent/mcp.json` 中重复注册 `enpin`**，而其余非 Pi 宿主接入 `enpin-mcp`：

| 客户端 / 接入形式 | 注册位置 | 读取 / 搜索 / 编辑 / 写入 / 补丁 | 检查 / 修复 / 撤销 |
| --- | --- | --- | --- |
| Pi — 原生扩展（推荐） | `~/.pi/agent/settings.json`（`packages`） | 内置 `read`、`grep`、`edit`、`write`、`apply_patch`（均带 `[enpin]` 标识） | `/enpin`、`/enpin-explain`、`/enpin-normalize-eol`、`/enpin-convert`、`/enpin-undo` |
| Pi — 直连 MCP | `~/.pi/agent/mcp.json`（`--client pi`，`direct`） | `mcp__enpin__read`、`mcp__enpin__grep`、`mcp__enpin__edit`、`mcp__enpin__write` | 可选（暴露 `patch`、`check`、`fix` 时）或 `enpin` CLI |
| Codex / Antigravity / Claude Code / Cursor | 各客户端 MCP 配置（`enpin-mcp`） | MCP `read`、`grep`、`edit`、`write`、`patch`（如 `mcp__enpin__*`） | MCP `check`、`fix`（含 `undo`） |

由于 Pi 原生扩展将 `read`、`write`、`edit`、`apply_patch`、`grep` 直接注册为内置工具（而非经 `tool_search` 延迟发现的 MCP 工具），`tool_search("enpin")` 不会查到独立的 MCP 服务，也无需查找。每个被接管的工具描述都以 `[enpin]` 开头，且 `enpin` 会注入简短的常驻 Pi 身份提示；即使仓库里没有 `.enpin.json`，提到 `enpin`、`enpin MCP` 或 `mcp__enpin__*` 的共享提示也会直接走 Pi 内置工具。

### Pi 直连 MCP

两种后端均可通过 `--client pi` 启动。Pi 1.10 直连时也会在初始化阶段表明身份。成功读取文本后，每个文件都会显示 `[expectedVersion=…]`。下次编辑时将该 SHA-1 作为 `expectedVersion` 传入。写入并校验成功后，使用返回的新版本号。预演不会返回新的写入版本号。

Pi 向模型展示的文本上限为 20 KiB，批量读取共享这一额度。路径超过 512 个 UTF-8 字节时，标题用 `paths[i]` 标识请求中的文件，序号从零开始。普通读取按 `offset` 提示翻页。大纲、符号或多区间内容被截断时，请改用更小的行窗口。单行过长时，可用 `grep` 定位相关文本。以上行为仅适用于 MCP 直连，Pi 内置扩展保持原有行为。

Pi 默认以 `codemode` 模式暴露 MCP 服务工具。要让四个文件工具以 `mcp__enpin__read`、`mcp__enpin__edit`、`mcp__enpin__grep`、`mcp__enpin__write` 直接暴露、不经 codemode 包装，`~/.pi/agent/mcp.json` 中的 `enpin` 条目必须把 `read`、`edit`、`grep`、`write` 解析为 `"direct"`：可设置服务级 `"exposure": "direct"`，或通过以精确工具名或 `*` 模式为键的 `"toolExposure"` 对象设置（Pi 先匹配精确键，再按插入顺序匹配模式，然后回退到 `exposure`，最后回退到 `codemode`）。`toolExposure` 必须是对象；`"toolExposure": "direct"` 这样的裸字符串无效。`npx enpin setup` 不会替 Pi 写入该文件；条目修正前，`npx enpin doctor` 会报 `Pi Enpin tools not exposed directly: ...`。

```jsonc
{
  "mcpServers": {
    "enpin": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/node_modules/enpin/tools/enpin-mcp.mjs", "--client", "pi"],
      "exposure": "direct",
      "toolExposure": { "patch": "hidden", "check": "hidden", "fix": "hidden" } // 可选：仅保留四个文件工具对模型可见
    }
  }
}
```

### 分享本地故障报告

先在本地看过 `feedback preview <fingerprint>`，再打开[不带报告内容的 GitHub 新建问题页](https://github.com/ethan-blue/enpin/issues/new)，仅粘贴你愿意分享的文字。预览不会提交内容。

兼容命令 `feedback issue-url <fingerprint>` 会把脱敏标题和正文放入 URL 查询参数。它不会提交问题，但打开或分享该链接会传递这些字段。仅在你明确需要预填链接时使用。

报告中的客户端标签不能证明宿主已实际运行，包自检也不能验证已配置的宿主。结果为 `unknown` 或 `uncertain` 时，不代表文件未变。

### Codex（一条命令装好，无需手改配置，也无需 `.enpin.json`）

```bash
# 零配置自适应模式
codex mcp add enpin -- npx -y -p enpin enpin-mcp

# 或直接用参数锁定 GBK + CRLF + 极短头文件保护（仓库里依然零 JSON 文件）
codex mcp add enpin -- npx -y -p enpin enpin-mcp --encoding GBK --eol CRLF --prefer-legacy
```

### Antigravity / Cursor / Windsurf

```json
{
  "mcpServers": {
    "enpin": {
      "command": "npx",
      "args": ["-y", "-p", "enpin", "enpin-mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add enpin -- npx -y -p enpin enpin-mcp
```

---

## 2. 暴露的 7 个同源 MCP 工具

所有工具共享同一个会话级 `ReadScope`（SHA-1 读取基线、有界撤销日志与纳秒级文件缓存）：

| 工具名 | 能力说明 |
| --- | --- |
| `read` | 编码安全读取，支持 `outline` 大纲、`ranges` 多区间切片、`offset`/`limit`、`hashlines`、严格字节上限（含超长首行保护），并在 `structuredContent` 返回文件 SHA-1 `version` |
| `write` | 经三道写安全门（写前 NUL 拦截、Gate 2 先于 `autoCommit`）、可选请求级 `expectedVersion`、Windows 原子重试替换与撤销日志写盘，返回结构化状态（`applied`/`verified`/`committed`/`undoId`/`version`/`encoding`/`eol`/`bytesOnDisk`） |
| `edit` | 精确编辑，支持 `edits`（搜索替换）、`hashlines`、`patch` 与 `wholeFile`，支持请求级 `expectedVersion` 并回传新锚点与结构化状态，具体字段以服务声明为准：支持时可用 `dryRun` 和 `expectedPlanVersion` |
| `patch` | 多文件预检与有序加锁补丁（对应 `apply_patch`，支持 Codex `*** Begin Patch` / Aider / unified diff），Move 删源前复核防丢外部修改，支持整批撤销 |
| `grep` | 多编码 ripgrep（`UTF-8`、`GB18030`、`GBK`、`Big5`、`Shift_JIS`、`EUC-KR`、`EUC-JP`、`UTF-16`），支持 `filesOnly` 与 `hashlines`，显式传播正则/执行失败（`isError: true`，不再伪装成无命中） |
| `check` | 只读诊断：传 `path` 输出完整规则决策链；不传 `path` 执行工作区体检 |
| `fix` | 受控维护：`normalize_eol`、`auto_fix_eol`、`convert` 与 `undo`（`dryRun: true` 严格零副作用预览），彻底避免 AI 动用 PowerShell/Python 绕过 |

`tools/list` 仅公开上述 7 个短名称（`read`、`write`、`edit`、`grep`、`patch`、`check`、`fix`，其中 `patch` 对应 `apply_patch`）。旧版 `enpin_*` 与 `charset_*` 仍作为隐藏兼容别名在 `tools/call` 中保留支持（不在 `tools/list` 公开）。从 `0.3.0` 或更早版本升级的客户端可能需要重新连接或刷新工具发现；带宿主前缀的权限规则也需同步迁移至短名（例如将 `mcp__enpin__enpin_*` 或 `mcp__charset__*` 迁移为 `mcp__enpin__read`）。Pi 自身工具（`read`、`write`、`edit`、`apply_patch`、`grep`）保持不变。

`read` 和 `grep` 同时在标准 MCP 文本块和 `structuredContent.text` 返回显示文本。优先使用结构化结果的客户端也能看到源码和命中行。编辑文件时，把读取返回的 `version` 传给 `expectedVersion`。

**预览单文件编辑。** 仅在当前 MCP 服务的 `tools/list` 声明 `edit.dryRun` 时使用。传入 `dryRun: true` 不会准备替换文件的临时副本，不会替换文件，也不会生成撤销记录。查看 `structuredContent.plan`：文件主数据现有和拟写入的 SHA-1（`observedVersion`、`plannedVersion`）、编码、BOM、换行和字节数。文本摘录有长度上限，可能省略，不是完整差异。

**应用前核对已审阅的计划。** 对已有文件，若服务声明支持 `expectedPlanVersion`，用同一编辑请求，把预览里审阅过的 `plan.plannedVersion` 传给它。提供这个可选参数时，还须把 `expectedVersion` 显式设为本文件 `read` 返回的 `version`；该请求中的两个摘要均须为 40 位小写 SHA-1 十六进制字符。原文件已变时拒绝并返回 `STALE_VERSION`；原文件未变，但重新计算的拟写入字节不同时，会在写入前拒绝并返回 `STALE_PLAN`。请重新读取或预览并审阅后再重试。

预览或摘要匹配既不是写入授权，也不能证明 Windows 备用数据流（ADS）不存在或会被保留，包括预览后新增的流。原生 Rust 的部分修改路径检测到命名数据流会拒绝，但并非所有原生操作都覆盖，也不代表 Node/Pi 有同等保护。

原生仅文件搜索中，`limit` 限制返回文件数。每行的计数是该文件中命中的不同行数，同一行多次命中只计一次。按行分页不能和 `filesOnly` 同用。

要一次搜索多个精确字面量，用 `patterns` 传入最多 16 个字符串，替代 `pattern`。同一行命中多个字面量时只返回一次。分页从 `page: {}` 开始，`limit` 最大为 100。继续查询时，把返回的 `nextCursor` 传给 `page`，并沿用原查询、搜索范围和选项。分页按相对路径和行号排序，要求 `context: 0`，并返回命中行。游标继续执行实时查询，工作区变化可能影响后续页。

多文件补丁先预检，再逐项应用。每次替换只对单个文件原子可见，整个批次不是事务。出错或取消可能在磁盘留下部分改动，重试前请重新读取受影响的路径。如果返回批次撤销目标或编号，它只覆盖本会话中已记录的操作或子步骤，不一定覆盖整次请求。

用 `fix` 撤销时，`target: "batch:1"` 明确选择第 1 批，`target: "./b1"` 明确选择文件。在日志只匹配批次时，仍可用简写 `"b1"`。如果日志里同时有文件和批次，原生后端会拒绝并提示明确指定；Node 仍沿用文件优先的规则。预览与实际撤销使用相同的选择规则。

---

## 3. 明确三类编码政策与 `--prefer-legacy`（`preferSourceOverUtf8`）适用范围

配置编码规则时，请区分三种不同语义：

- **保留（Preserve）**：已有文件默认维持原始编码、BOM 与换行符（`protectUtf8: true` 保护已有 UTF-8 文件）。
- **默认（Default）**：`--encoding` / `sourceEncoding` 与 `--eol` / `newFileLineEnding` 决定新建文件、纯 ASCII 文件以及无明显字节证据时的默认落盘策略。
- **强制（Force）**：为兼容各后端且符合配置架构，请把 `.enpin.json` 中的 `"force": true` 写在命中的 `overrides` 规则里，而不是顶层。单字节代码页（如 `windows-1252`）需要显式强制；它不保证各后端的普通编辑会转码。

让已有源码在 GBK 与 UTF-8 之间迁移时，不要用普通编辑间接转码。Windows 的同一文件、同一规则预览中，交叉强制时 Node 保留已有 GBK 或 UTF-8 BOM，Rust 可计划转为目标编码；纯 ASCII 源文件也可能出现不同结果。明确要迁移时，使用 `fix` 的 `action: "convert"` 并显式指定 `to`，先以 `dryRun: true` 查看摘要。转码预览不提供 `edit` 的计划摘要。

> **在混合编码仓库请谨慎限定 `--prefer-legacy` / `preferSourceOverUtf8` 的范围**：只要一段无 BOM 的 UTF-8 文本字节恰好也能按 GBK 无损往返（例如 UTF-8 的 `# 你好` 在 GBK 下也是合法字节 `# 浣犲ソ`），`preferSourceOverUtf8: true` 就会按 GBK 裁决。对于同时存在老 GBK `.c`/`.h` 与 UTF-8 Markdown/JSON 文档的混合仓库，建议通过 `.enpin.json` 的 `overrides` 仅对旧源码目录启用 `preferSourceOverUtf8: true`，并将 `docs/**`、`*.md`、`*.json` 显式保留为 UTF-8，而不是全局传入 `--prefer-legacy`。

```jsonc
{
  "$schema": "./node_modules/enpin/schema/enpin.schema.json",
  "sourceEncoding": "GBK",
  "writeEncoding": "GBK",
  "protectUtf8": true,
  "preferSourceOverUtf8": true,
  "transcodeBash": "auto",
  "newFileLineEnding": "CRLF",
  "overrides": [
    { "pattern": "docs/**", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" },
    { "pattern": "*.{md,json}", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" }
  ]
}
```

---

## 4. 三工具并行协同边界与 Git 硬门禁

明确每一层机制的精确保证范围：

- **请求级 `expectedVersion`**：将 `read` 返回的 SHA-1 `version`（或新建断言 `"absent"`）传给 `write` / `edit`。即便多个逻辑 Agent 共享同一个 MCP 进程，过期写者也会被 `[STALE_VERSION; not_applied]` 拦下，不会静默覆盖另一方的改动。
- **单文件原子替换与协作路径锁**：替换避免读到只写了一半的文件。路径锁协调同一操作系统用户、共用同一私有锁目录的 enpin 进程；它既不能锁住外部编辑器，也不能让整批操作成为事务。
- **用 `git worktree` 物理隔离多工具并行开发**：让 Pi（如主目录连 Keil 调试）、Codex 与 Antigravity 各自工作在独立 worktree 中，最后通过 Git 合并。
- **一键安装共享的 Git Pre-Commit 编码质检钩子**（自动识别 `core.hooksPath`，未设置时通过 `git rev-parse --git-common-dir` 覆盖全部 worktree）：

```bash
enpin install-hook --strict-eol
```

请使用持久的本地 enpin 安装。生成的钩子只调用记录的本地 CLI；路径丢失或不可读时会直接拦截提交，不访问软件包仓库。修复或重新链接本地安装后，请带上原有的全部策略参数再运行命令，更新可识别的托管钩子。参数不同或漏掉原有参数时，安装器保留旧钩子，并给出原样更新所需的参数。无法识别或手工修改过的钩子不会自动更新。只有确认要替换时才使用 `--force`。

- **在项目级 `AGENTS.md` / `GEMINI.md` 写明红线**：MCP `instructions` 仅用于引导模型工具选择，不能自动禁用宿主原生文件工具；请配合项目规则与 Git `pre-commit` 钩子形成闭环防线。要求“使用 `enpin` / `enpin` MCP”的共享规则可跨所有宿主复用：MCP 客户端调用 `enpin-mcp`（`mcp__enpin__*`），而启用原生扩展的 Pi 直接通过带 `[enpin]` 标识的内置工具满足同一约束。

---

## 5. 本地共享 Rust 守护进程与高并发加速（`--shared` / `--daemon`）

当同一仓库同时运行多个并发 MCP 会话（例如 4–32 个并行子 Agent，横跨 Codex、Antigravity、Claude Code 与 Cursor）时，独立启动多个 `enpin-mcp` 会导致每个进程重复构建热 trigram 索引与文件缓存。

共享守护进程复用搜索索引、监视器和解码缓存，每个会话保留独立的读基线、撤销日志和取消控制。连接时会核对版本、持久化、锁、恢复目录和附加流保护的环境设置。如果不一致，客户端会在读取请求前切换到独立模式。

```bash
# 让任意 MCP 客户端接入共享本地守护进程（按需自动拉起单例，IPC 不可用时自动无感退回独立模式）
enpin-mcp --shared --cwd /path/to/repo

# 或通过环境变量全局启用
ENPIN_SHARED_DAEMON=1 enpin-mcp

# 显式强制独立模式（覆盖 ENPIN_SHARED_DAEMON=1）
enpin-mcp --standalone

# 查看或停止当前用户的本地守护进程（支持 --daemon-endpoint / ENPIN_DAEMON_ENDPOINT）
enpin-mcp --daemon-status
enpin-mcp --daemon-stop
```

- **本地传输与隔离**：Windows 使用全双工 `FILE_FLAG_OVERLAPPED` 命名管道（`\\.\pipe\enpin-daemon-v1-<user>-<ver>`，启用 `PIPE_REJECT_REMOTE_CLIENTS`；自拉起采用 `CreateProcessW` + `bInheritHandles = FALSE`，绝不继承客户端标准输出管道导致宿主退出挂起）；Linux/macOS 使用 `0o600` 私有 Unix 域套接字（并发启动方通过同目录的 `<socket>.lock` 锁文件串行化陈旧套接字探测与重绑；自拉起的守护进程通过 `setsid` 运行在独立会话中）。无活跃客户端超过 `ENPIN_DAEMON_IDLE_SECS`（默认 600 秒）后自动优雅退出。
- **32 进程高并发实测（400 文件混合 GBK+UTF-8 仓库）**：P95 延迟降低 **5.69×**（`641.78 ms → 112.83 ms`），总吞吐提升 **+56.3%**（`231.6 → 362.0 ops/s`），多进程总常驻内存降低 **56.8%**（`421.0 MiB → 182.0 MiB`）。
