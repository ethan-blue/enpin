# 宿主兼容矩阵与验证步骤

[English](../COMPATIBILITY.md) | 简体中文

---

## 1. 各宿主的接入形式

下列每个宿主驱动的都是同一套核心：相同的确定性字节分类器、闸门 1/2/3 写入保护与[配置指南](./CONFIG-GUIDE.md)所述的 `.enpin.json` 解析逻辑。`enpin-mcp` 在 `tools/list` 中只公布短工具名 `read`、`write`、`edit`、`grep`、`patch`、`check`、`fix`（自 0.3.1 起）；旧版 `enpin_*`/`charset_*` 名称仍作为隐藏别名在 `tools/call` 中接受，若 `apply_patch` 或任何旧名称泄漏到 `tools/list`，打包冒烟测试会失败。

| 宿主 | 形式 | 注册文件（`enpin setup` / `doctor`） | 托管路由规则 |
|---|---|---|---|
| Pi（`@earendil-works/pi-coding-agent`） | **A. 原生扩展**，通过 `pi install npm:enpin` 安装。原地接管 Pi 内置工具（`read`、`write`、`edit`、`apply_patch`、`grep`）并添加 `[enpin]` 描述标识，新增 `shellGuard` 与 `/enpin*` 命令 | `~/.pi/agent/settings.json`（`packages`），或 `$PI_CODING_AGENT_DIR/settings.json` | `native`：注入常驻 Pi 身份提示（零配置模式亦生效）及按需 `.enpin.json` 规则，并加载内置的 `skills/enpin-rules` |
| Pi | **B. 直接 MCP**：以 `--client pi` 启动的 `mcpServers.enpin`，暴露四个工具（`read`、`edit`、`grep`、`write`）。必须配置 `toolExposure`，见第 2 节 | `~/.pi/agent/mcp.json`，或 `$PI_CODING_AGENT_DIR/mcp.json` | 可选的 `~/.pi/agent/APPEND_SYSTEM.md` 引导（`mcp__enpin__read` + `expectedVersion`）；`enpin setup` 从不写入 Pi 的文件 |
| Codex CLI/IDE（`codex`） | Stdio MCP | `~/.codex/config.toml`（遵循 `CODEX_HOME`） | `~/.codex` 以及每个 `~/.codex_*` 配置目录下的 `AGENTS.md` |
| Antigravity CLI（`agy`） | Stdio MCP | `~/.gemini/config/mcp_config.json` | `~/.gemini/GEMINI.md` |
| Claude Code（`claude`） | Stdio MCP | `~/.claude.json` | `~/.claude/CLAUDE.md` |
| Cursor | Stdio MCP | `~/.cursor/mcp.json` | 不适用：Cursor 读取按工作区划分的 `.cursor/rules`，而非单一全局 Markdown 文件 |

Pi 只能选择 A、B 之一。当 `settings.json` 列出了 `enpin` **且** `mcp.json` 注册了服务器时，`enpin doctor` 会报告 `Conflicting Pi extension and MCP registrations; keep one Enpin integration`；残留的 `pi-charset` 包会被报告为 degraded 并附带移除命令（`pi remove npm:pi-charset`）；旧版 `mcpServers.pi-charset` 键必须改名为 `enpin`。

在 **形态 A（Pi 原生扩展）** 下，Pi 内置的 `read`、`write`、`edit`、`apply_patch`、`grep` **就是** `enpin`，并已直接声明给模型（不经 `tool_search` 延迟加载）。要求使用 `enpin`、`enpin MCP` 或 `mcp__enpin__*` 的提示或跨智能体规则直接对应这些内置工具，无需调用 `tool_search("enpin")`。在 **形态 B（Pi 直接 MCP）** 及外部 MCP 宿主（Codex、Antigravity、Claude Code、Cursor）下，同一内核通过 `enpin-mcp` 的短工具名暴露（`read`、`write`、`edit`、`grep`、`patch`、`check`、`fix`，在按服务名加前缀的宿主中为 `mcp__enpin__*`）。

`enpin setup` 只注册 Codex、Antigravity、Claude Code 与 Cursor（默认处理所有检测到的宿主，可用 `--clients` 缩小范围）。它写入永久绝对的 `node` + `tools/enpin-mcp.mjs` 路径（或原生 `enpin-mcp` 二进制）并附带 `--client <id>`，保留已有 `enpin` 条目上的所有无关键，把带时间戳的备份保存在 `%LOCALAPPDATA%\enpin\setup-backups`（Windows）/ `~/Library/Application Support/enpin/setup-backups`（macOS）/ `$XDG_STATE_HOME/enpin/setup-backups`（Linux），并在隔离临时目录中验证 GBK + CRLF 的 read/edit/undo 回环。它要求 Node `>= 22.19.0`。

## 2. Pi 直接 MCP 必须配置 `toolExposure`

Pi 默认以 `codemode` 方式暴露 MCP 服务器工具；只有解析结果为 `direct` 的工具才能作为普通工具调用。因此 `enpin doctor` 要求 `read`、`edit`、`grep`、`write` 解析为 `direct`，解析规则与 Pi 的 `getMcpToolExposure` 一致：先看 `toolExposure` 的精确键，再按插入顺序匹配 `*` 模式，然后是服务器级 `exposure`，否则为 `codemode`。

最小化的 `~/.pi/agent/mcp.json`（请使用 `npm root -g` 得到的绝对路径；也接受从 `PATH` 解析的裸 `node`/`nodejs`）：

```json
{
  "mcpServers": {
    "enpin": {
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/enpin/tools/enpin-mcp.mjs", "--client", "pi"],
      "toolExposure": { "read": "direct", "edit": "direct", "grep": "direct", "write": "direct" }
    }
  }
}
```

可接受的变体：服务器级 `"exposure": "direct"`；`"toolExposure": { "*": "direct" }`；在直接映射之外隐藏其余工具，例如 `"toolExposure": { "read": "direct", "edit": "direct", "grep": "direct", "write": "direct", "patch": "hidden", "check": "hidden", "fix": "hidden" }`；或以原生二进制作为 `command` 并使用 `"args": ["--client", "pi"]`。

出现以下任一情况时，`enpin doctor` 会把 Pi 条目标记为 `degraded`：`enabled: false` 或 `disabled: true`；`toolExposure` 不是对象（例如字符串 `"direct"`）；四个工具中任何一个解析结果不是 `direct`（`Pi Enpin tools not exposed directly: ...`）；`type` 不是 `stdio` 或条目使用了远程 `url`；`--client` 存在但取值不是 `pi`；脚本或二进制路径不存在；或仍在使用 `mcpServers.pi-charset` 而非 `enpin`。条目有效时状态为 `registered`（`Pi Enpin MCP direct configured (read, edit, grep, write)`）。

直接 MCP 的输出遵循 Pi 的限制：每次响应中模型可见文本上限为 20 KiB，每次成功的文本读取都会显示 `[expectedVersion=...]` 供下一次 `edit` 使用。这些规则只适用于直接 MCP 连接，不适用于内置扩展。参见 [MCP 与多智能体](./MCP-AND-MULTI-AGENT.md)。

## 3. Pi 宿主矩阵

`package.json` 对 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai` 与 `@earendil-works/pi-tui` 声明了**可选的** `peerDependencies`（均为 `>= 0.84.0`，另有 `typebox`），因此独立版 MCP 服务器与 CLI 安装到非 Pi 宿主时不会引入 Pi。`engines.node` 为 `>= 22.19.0`。

CI（`.github/workflows/ci.yml`）在 `ubuntu-latest` 与 `windows-latest` 上以 Node 22 与 24 运行 `npm run build`、`check:release`、`typecheck` 与全量测试，宿主为锁文件中的 `1.8.0`（`PI_HOST_VERSION` 默认 `1.8.0`）；另有 Node 24 的 job 安装宿主 `0.84.0`（Ubuntu）、`1.4.0`（Ubuntu 与 Windows）与 `1.7.0`（Ubuntu 与 Windows），并将 `PI_HOST_VERSION` 固定为对应版本。

本版本（v0.3.5）在本机的验证（Windows 11 / Node 24.18.0，锁文件宿主 `1.8.0`，`PI_HOST_VERSION=1.8.0`，`ENPIN_REQUIRE_RUST=1`）：`cargo test --release --workspace` 297 项通过、0 项失败，`npm run build` PASS、`npm run typecheck` PASS、全量 Vitest 87 个文件通过、5 个文件跳过，共 1,017 项通过、2 项预期失败、14 项跳过，`check-release` PASS。

v0.1.x 阶段的历史实测记录（用例数反映当时的测试规模）：

| 测试环境 | 宿主版本 | 类型检查 | 全量测试 | 扩展加载器 (`discoverAndLoadExtensions`) | CLI 冒烟 (`pi --mode rpc`) |
|---|---|---|---|---|---|
| v0.1.5-rc.1 工作区，Windows 11 / Node 24.18.0 | `0.84.0`、`1.4.0`、`1.7.0` | PASS | 每个宿主 354 项通过、6 项跳过 | PASS | `1.4.0` 安装 tarball 后通过 |
| v0.1.5-rc.1 候选版，Windows 11 / Node 22.23.4 | `1.4.0` | PASS | 325 项通过、6 项跳过 | PASS | — |
| v0.1.5-rc.1 工作区，Windows 11 / Node 24.18.0，全局安装 | `1.8.0` | PASS | 354 项通过、6 项跳过 | PASS | PASS（RPC 返回 `enpin-status`、`enpin-init`、`enpin-undo`、`enpin-scan`）；也是 720 次模型对照的宿主 |
| v0.1.5-rc.1 `ab27a68`，GitHub Actions `ubuntu-latest` / Node 22、24 | `0.84.0`、`1.4.0`、`1.7.0` | PASS | 每个 job 354 项通过、6 项跳过；POSIX 权限位与符号链接用例已执行 | PASS | — |
| v0.1.5-rc.1 `ab27a68`，GitHub Actions `windows-latest` / Node 22、24 | `1.4.0`、`1.7.0` | PASS | 每个 job 354 项通过、6 项跳过 | PASS | — |
| v0.1.2 锁文件，Windows / Node 24 | `1.4.0` | PASS | 271 项通过，2 项 POSIX 测试跳过 | PASS | — |
| v0.1.1 锁文件，Windows / Node 24 | `1.4.0` | PASS | 270 项通过，2 项 POSIX 测试跳过 | PASS | — |
| v0.1.0 历史锁文件 | `0.84.3` | PASS | PASS | PASS | — |
| 本机宿主环境 (Junction) | `1.2.0` / `1.2.0` / `1.2.0` / `1.2.0` | PASS | PASS | PASS | PASS |
| 干净目录打包加载 | `1.4.0` | — | — | PASS | — |

`ab27a68` 两行来自 [CI run 47492178717](https://github.com/ethan-blue/enpin/actions/runs/47492178717)，覆盖 `.github/workflows/ci.yml` 的全部 job；候选版首次托管运行为 `8f9e98e` 的 [47277976527](https://github.com/ethan-blue/enpin/actions/runs/47277976527)。按需计时运行见 `.github/workflows/bench.yml`（见进度记录）。两个操作系统的用例数相差一项，原因是 Windows 专属的共享占用用例与 `test/regressions.test.ts` 中两个 POSIX 专属用例互为跳过。

根项目中的 `overrides` 用于将本仓库测试环境的 `undici` 更新到已修复版本，并为宿主固定 `minimatch`/`semver`。扩展安装进其他应用时，npm 不会采用依赖包内的 `overrides`；实际运行 Pi 的环境仍需单独升级和审计。

## 4. 跨版本接口适配点（`0.84.0` – `1.8.0`）

| 位置 | 版本差异 | 处理方式 |
|---|---|---|
| `src/grep.ts` 工具 `execute` 第 5 参数 | `0.84.3` 为 `ExtensionContext`，`1.2.0+` 为 `ExtensionToolContext`（新增 `tools` 与 `executeTool`） | 使用 `Parameters<typeof builtin.execute>[4]` 从内置工具定义推导类型 |
| `test/host-integration.test.ts` | 验证真实扩展加载器行为 | 直接调用 `@earendil-works/pi-coding-agent` 导出的 `discoverAndLoadExtensions` 加载 `src/index.ts` |
| `src/index.ts` 命令注册 | `pi.registerCommand` | 注册 `/enpin`、`/enpin-status`、`/enpin-init`、`/enpin-undo`、`/enpin-scan`、`/enpin-explain`、`/enpin-normalize-eol` 与 `/enpin-convert`（共八个命令），跨宿主版本均通过注册与执行断言 |
| `src/mcp/server.ts` | MCP 客户端识别 | `--client pi` 与 initialize 握手都会选中 Pi 直接输出的预算（`20 KiB` 文本、`[expectedVersion=...]` 头部）；其他客户端保持通用的 `50 KiB` 读取上限 |

## 5. 宿主副本验证流程（Windows）

在不改动仓库锁文件的前提下，对照本机全局安装的 Pi 宿主版本执行完整验证：

```powershell
# 1. 查看全局 npm 根目录与本机安装的 Pi 版本
npm root -g
pi --version

# 2. 复制仓库（排除 node_modules 与 .git）
robocopy D:\path\to\enpin D:\tmp\pi-host-check /E /XD node_modules .git

# 3. 将非 @earendil-works 依赖通过目录联接指向仓库 node_modules
node -e "const fs=require('fs'),p=require('path');const src='D:/path/to/enpin/node_modules',dst='D:/tmp/pi-host-check/node_modules';fs.mkdirSync(dst,{recursive:true});for(const e of fs.readdirSync(src)){if(e==='@earendil-works')continue;fs.symlinkSync(p.join(src,e),p.join(dst,e),'junction')}"

# 4. 将 @earendil-works 四个宿主包通过目录联接指向全局 Pi 安装目录
node -e "const fs=require('fs');const g='<npm-root-g>/@earendil-works/pi-coding-agent',dst='D:/tmp/pi-host-check/node_modules/@earendil-works';fs.mkdirSync(dst,{recursive:true});for(const n of ['pi-coding-agent','pi-ai','pi-tui','pi-agent-core'])fs.symlinkSync(n==='pi-coding-agent'?g:g+'/node_modules/@earendil-works/'+n,dst+'/'+n,'junction')}"

# 5. 运行类型检查与全量测试（PI_HOST_VERSION 强制核对当前生效宿主版本）
cd D:\tmp\pi-host-check
npm run typecheck
$env:PI_HOST_VERSION='1.8.0'; npx vitest run

# 6. CLI RPC 模式启动冒烟测试
cd $env:TEMP
pi --mode rpc -e D:/tmp/pi-host-check/src/index.ts --no-mcp --no-session < NUL
```

## 6. 版本一致性断言

`test/host-integration.test.ts` 包含三项版本核对断言：
1. 运行时导入的 `VERSION` 必须与 `node_modules/@earendil-works/pi-coding-agent/package.json` 中的 `version` 字段一致。
2. 当环境变量 `PI_HOST_VERSION` 存在时，断言 `VERSION === process.env.PI_HOST_VERSION`。
3. `src/version.ts` 的 `PLUGIN_VERSION` 必须等于 `package.json` 的 `version` 字段。
