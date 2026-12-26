# 安装说明

[English](../INSTALL.md) | 简体中文

---

Enpin 提供独立的 MCP 服务和命令行工具，支持 UTF-8 与传统编码。Pi 扩展按需安装。

```sh
# 从 GitHub Releases 下载并核对 SHA256SUMS 后安装。
npm install -g ./enpin-0.3.5.tgz
enpin-mcp --help
```

## 从 pi-charset 迁移

- 安装 Enpin 后，请统一使用 `enpin`、`enpin-mcp` 与 `/enpin*` 命令；旧版 `pi-charset` / `pi-charset-mcp` CLI 别名与 Pi `/charset*` 斜杠命令别名均已移除。安装前建议先执行 `npm uninstall -g pi-charset` 与 `pi remove npm:pi-charset` 清理旧包。
- 运行 `enpin setup --dry-run` 检查客户端，再运行 `enpin setup`。新注册使用 `enpin`，已有的 `pi-charset` 注册原位更新。手动配置的绝对路径需指向新入口，避免同时注册两个服务。升级后请重新连接或刷新客户端的工具发现，以获取短名称 MCP 工具（`read`、`write`、`edit`、`grep`、`patch`、`check`、`fix`，其中 `patch` 对应 `apply_patch`），并将宿主权限配置迁移到新短名（例如 `mcp__enpin__read`）。服务端仍将旧的 `enpin_*` 与 `charset_*` 作为隐藏兼容别名接受调用；Pi 自身工具（`read`、`write`、`edit`、`apply_patch`、`grep`）保持不变。
- 从目标目录逐级向上查找配置，同目录优先使用 `.enpin.json`，其次是 `.pi-charset.json`。`ENPIN_*` 环境变量优先于对应的 `PI_CHARSET_*`。
- 恢复记录优先使用 `.enpin-recovery`，也可继续使用原有的 `.pi-charset-recovery`。请勿同时创建两个目录。新旧版本沿用同一文件锁。
- 先用 `pi remove npm:pi-charset` 移除旧版 Pi 扩展，再安装 Enpin，避免重复加载。全局 npm 安装前先用 `npm uninstall -g pi-charset` 释放旧命令名。
- `enpin doctor` 识别 Pi 的四工具 MCP 直连，检查入口和版本提示，并报告重复注册。 它会检查 `~/.pi/agent/mcp.json` 和 `APPEND_SYSTEM.md`。`--fix` 不改写 Pi 配置。用 `pi mcp list` 核实实际连接。
- `enpin doctor --fix` 可更新旧托管规则和失效的入口。对旧版 Git 钩子，检查原策略后运行 `enpin install-hook`。不要强制覆盖自定义钩子。

## 1. 环境要求

| 组件 | 要求 |
|---|---|
| Node.js | `>= 22.19.0` |
| Pi（仅扩展） | `@earendil-works/pi-coding-agent >= 0.84.0`（已实测 `0.84.3`、`1.2.0` 与 `1.4.0`） |
| 运行时依赖 | `iconv-lite`、`micromatch`（无 Python 依赖） |
| ripgrep | 自动查找 `~/.pi/agent/bin/rg(.exe)`、系统 `PATH` 中的 `rg` 或 `@vscode/ripgrep` |

## 2. 安装与升级

### 方式 A：从 npm 官方源安装（推荐）

```powershell
# 用户级全局安装（写入 ~/.pi/agent/settings.json，所有工程自动生效）
pi install npm:enpin

# 项目级安装（写入当前工程 .pi/settings.json）
pi install npm:enpin -l

# 日常一键升级已安装扩展至最新版本
pi update --extensions
```

### 方式 B：从 Git 仓库安装

```powershell
# 不锁版本安装（后续可通过 pi update --extensions 跟踪最新提交）
pi install git:github.com/ethan-blue/enpin

# 指定版本标签安装
pi install git:github.com/ethan-blue/enpin@v0.3.5 -l
```

使用 `git:` 源安装时，Pi 会将仓库克隆至 `.pi/git/github.com/ethan-blue/enpin`（或 `~/.pi/agent/git/...`）并自动执行 `npm install`。

### 方式 C：从本地目录安装（离线或内网环境）

`pi install <本地路径>` 仅将绝对路径写入 `settings.json`，不会自动执行 `npm install`。若拷贝的是不含 `node_modules` 的源码目录，需先安装运行时依赖：

```powershell
# 1. 在扩展目录安装生产依赖
cd D:\tools\enpin
npm install --omit=dev

# 2. 在目标工程注册本地扩展路径
cd D:\path\to\your-project
pi install D:\tools\enpin -l
```

## 3. 可选：脚手架生成 `.enpin.json`

扩展安装后默认启用零配置自适应模式（已有文件自动按原编码与行尾读写，新建文件自动根据同目录邻居文件推断编码与行尾），并自动随包加载 `enpin-rules` 编码安全规则 Skill 与 `/enpin-setup` 引导模板。

若需在版本库中固化显式 `.enpin.json` 配置，可直接在 Pi 会话中执行内置脚手架命令：

```text
/enpin-init --dry-run
/enpin-init
# 或直接套用预设工程模板：
/enpin-init embedded-c
```

也可在终端中按不同安装方式找到扩展包目录 `<PKG_DIR>` 手动调用脚本：

| 安装方式 | 扩展包目录 `<PKG_DIR>` |
|---|---|
| Git 项目级（`-l`） | `.pi/git/github.com/ethan-blue/enpin` |
| Git 用户级 | `~/.pi/agent/git/github.com/ethan-blue/enpin` |
| npm 项目级（`-l`） | `.pi/npm/node_modules/enpin` |
| npm 用户级 | `~/.pi/agent/npm/node_modules/enpin` |
| 本地目录安装 | 实际本地目录（如 `D:\tools\enpin`） |

在目标工程根目录执行：

```powershell
cd D:\path\to\your-project

# 预览生成的配置内容（不写盘）
node <PKG_DIR>/tools/scan-encoding.mjs . --init --dry-run

# 生成 .enpin.json
node <PKG_DIR>/tools/scan-encoding.mjs . --init
```

配置完成后重启 Pi。

## 4. 安装后验证

1. **状态检查**：在 Pi 会话中输入 `/enpin-status`，确认显示当前安装的 Enpin 版本及生效的模式或 `.enpin.json` 路径。
2. **确认 Pi 工具路由**：以 Pi 原生扩展形式安装（`~/.pi/agent/settings.json` 的 `packages`）时，`enpin` 直接接管 Pi 内置的 `read`、`write`、`edit`、`apply_patch` 与 `grep`（各工具描述均以 `[enpin]` 开头，且即使在零配置模式下也会注入常驻身份提示）。请勿同时在 `~/.pi/agent/mcp.json` 中重复注册 `enpin`。在多客户端协同场景下，当提示要求使用 `enpin` 或 `enpin MCP` 时，Pi 直接调用上述内置文件工具即可，无需通过 `tool_search("enpin")` 查找 `mcp__enpin__*`；完整的 Pi 原生扩展与 MCP 客户端工具映射见 [MCP 与多智能体](./MCP-AND-MULTI-AGENT.md)。
3. **读写验证**：修改工程内一个 GBK 文件的中文注释，执行 `/enpin-scan`（或 `node <PKG_DIR>/tools/scan-encoding.mjs <文件路径>`），确认编码仍为 `cjk/GBK`。
4. **历史受损文件排查（可选）**：
   ```text
   /enpin-scan --damaged
   ```
