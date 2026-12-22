# Enpin

[![CI](https://github.com/ethan-blue/enpin/actions/workflows/ci.yml/badge.svg)](https://github.com/ethan-blue/enpin/actions/workflows/ci.yml)
[迁移指南](docs/zh-CN/INSTALL.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19.0-brightgreen.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Enpin 提供独立的 MCP 服务和命令行工具，支持 UTF-8 与传统编码。Pi 扩展按需安装。

从 [GitHub Releases](https://github.com/ethan-blue/enpin/releases) 下载 `enpin-0.3.4.tgz` 和 `SHA256SUMS`，核对校验和后运行 `npm install -g ./enpin-0.3.4.tgz`。如需从源码运行，请在仓库根目录执行以下命令。

```sh
npm ci
npm run build
node tools/enpin-cli.mjs setup --dry-run
node tools/enpin-mcp.mjs --help
```

[安装与旧版迁移](docs/zh-CN/INSTALL.md)

[English](./README.md) | 简体中文

---

## 简介

Enpin 通过 MCP 与 Pi 扩展提供 `read`、`write`、`edit` 与 `grep`，用于支持同一工程内混合存在 `GBK`、`GB18030`、`Big5`、`Shift_JIS`、`EUC-KR`、`ISO-8859-1`、`UTF-16` 与 `UTF-8` 文件的按文件读写与多编码搜索。全链路在进程内基于字节特征判定，不调用 Python 或外部探测子进程。

## GBK 工程使用建议

已有 GBK 工程，建议先在 Pi 中运行 `/enpin-init --dry-run`（或嵌入式 C 工程运行 `/enpin-init embedded-c --dry-run`），确认建议的目录规则后再生成 `.enpin.json`。保留 `unmappable: "error"` 和 `verifyWrite: true`：GBK 放不下的字符应该报错，而不是静默变成问号。

修改源码时使用 Pi 的 `read`、`edit`、`apply_patch` 与 `write` 工具。默认开启的 **`shellGuard` 防绕过护栏**（存在 `.enpin.json` 或零配置命中非 UTF-8 文件/目录时自动生效）会在 Pi 的 `tool_call` 阶段直接拦截模型自发调用的 `python -c` 写盘/`chardet`、`iconv`、`dos2unix`、`sed -i`、`perl -pi`、`node -e writeFile*`、PowerShell `Set-Content`/`Out-File`/`[IO.File]::WriteAll*` 及源码重定向，把修改强制导回编码安全工具（可在 `.enpin.json` 设 `"shellGuard": "warn"` 或 `"off"` 放宽）。安装后先用 `/enpin-status` 查看状态，试改一个已纳入版本管理的小文件，再用常用编辑器核对差异。随包自带的进程内 Rust N-API 原生插件（`enpin-napi`）可用时，Pi 直接在 `node.exe` 内通过统一 Rust 核心执行 `read`、精确 `edit`、`grep` 及对应的 `/enpin-undo`（设 `ENPIN_ENGINE=node` 或 `ENPIN_DISABLE_NAPI=1` 时自动无感回退至常驻子进程或本地 TypeScript）。查看 `/enpin-status` 不会拉起子进程。

字节判定不能证明文件的原始编码。GBK 与 GB18030 存在重叠，同一串字节也可能符合其他编码；工程明确要求 GBK 时，应显式配置 GBK，尤其是新建文件和纯 ASCII 文件。本扩展用于防止新增乱码，不能恢复已经保存为问号或错误文本的原始内容。

Pi 的一次性搜索可在 `grep` 中显式使用 `bypassIndex: true`，例如 `{ "pattern": "MOTOR_EDGE", "path": "src", "bypassIndex": true }`。Rust 后端可用时，这会直接扫描指定范围，不读取或预热索引。省略或使用 `false` 会保持原有路由，尤其适合重复搜索。Rust 不可用时，仍然使用原有回退路径，并忽略这个参数。

## 工作机制

### 1. 字节判定顺序

按以下固定顺序在内存中判定文件编码：
1. **BOM 识别**：`UTF-8 BOM`、`UTF-16LE`、`UTF-16BE`（`UTF-32 BOM` 归为 `BINARY`）。
2. **二进制识别**：前 8192 字节内含 `0x00` 判为 `BINARY`。
3. **显式 `force`**：命中带 `force: true` 的规则时直接采用规则指定编码。
4. **纯 ASCII**：通过 Node 原生 `node:buffer` `isAscii` 判定全部字节 `<= 0x7F`。
5. **严格 UTF-8**：通过 Node 原生 `node:buffer` `isUtf8` 整文件零分配校验判为 `UTF-8`。
6. **多字节候选回环**：按 `autoCandidates` 顺序检查 `encode(decode(bytes)) == bytes` 且无 `U+FFFD`；多候选同时通过时优先采用 `sourceEncoding`。
7. **兜底**：未通过上述步骤的字节流判为 `UNKNOWN`。

### 2. 三道写入门禁

- **闸门 1（字符可映射检查）**：写入前逐码点检查目标编码表示能力。默认策略 `error` 直接拒写并列出字符及 `U+XXXX` 码点；可选 `escape`（转为 `\uXXXX`）与 `drop-to-gb18030`（GB 族自动升为 `GB18030`）。
- **闸门 2（写前往返与写后回读校验）**：落盘前在内存验证 `decode(encode(text)) === text`；落盘后回读磁盘文件核对字节与解码文本。若写后核对不一致，报错并保留磁盘现状，不执行旧备份回滚。
- **闸门 3（未知编码与有损写入拦截）**：拦截 `BINARY` 与 `UNKNOWN` 文件写入；含非 ASCII 的 UTF-8 文件默认保持 UTF-8 写回（`protectUtf8: true`）；磁盘原字节无法在目标编码下逐字节无损回环时拒绝写入。

### 精确编辑、低 Token 视图与多文件 `apply_patch`

`edit` 在同一不可变快照、共享预览与三道写入门禁之上支持四种编码安全编辑模式：**Search/Replace**（`edits[{oldText,newText}]`）、**Hashline**（`hashlines`，配合 `read(hashlines=true)`、`read(outline=true)` 或 `grep(hashlines=true)` 返回的 `<行号>:<2位十六进制>` 锚点，修改后自动回传新锚点与行偏移，连续编辑免重读）、**Apply Patch**（`patch`，支持标准 unified diff、Codex 块及 Aider `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` 块）与 **Whole File**（`wholeFile`）。跨多文件工具 `apply_patch` 兼容 Codex（`*** Begin Patch`，支持 `Update`/`Hashline`/`Add`/`Delete`/`Move`）、Aider 多文件 `SEARCH/REPLACE` 与 `diff --git`，先完成全有或全无预检与有序多路径加锁后再原子落盘。`read` 支持 `outline=true`（结构化符号大纲 + 哈希锚点）与 `ranges=[[起,止],...]`（单次多片段精准读取），`grep` 支持 `filesOnly=true` 文件级发现与基于字符集可编码性的搜索趟数学剪枝；全部 5 个工具的每轮 Schema 开销严格低于 Pi 原生 4 工具。全链路绝不静默模糊改写缩进、标点或全角字符，原样替换不写盘。详见[编辑契约与验收](./docs/zh-CN/EDIT-ENGINE.md)。

### 3. 行尾与读取基线校验

- **行尾保持**：已存在文件按磁盘原有行尾（`CRLF` 或 `LF`，UTF-16 按解码后字符级识别）写回；无换行文件不追加尾部换行。
- **混合换行拦截**：同时含 `CRLF` 与 `LF` 的文件允许 `read` 读取，拒绝 `edit` 与 `write` 修改。
- **新建文件行尾**：支持通过 `newFileLineEnding: "CRLF" | "LF"` 指定新建文件的行尾格式。
- **读取基线冲突检测**：读取文件时记录 SHA-1 指纹；写入前若磁盘内容被外部修改或删除，报冲突并拒绝覆盖。

### 跨编码家族消歧

字节级无损往返并不能区分 CJK 家族：大多数 Big5、Shift_JIS 和 EUC-KR 文本同样能按 GBK 无损解码再编码，只是变成另外的字。当多个家族对同一批字节都能往返时，扩展会对每种家族解码一段样本，选择文本最合理的家族（中文看常用与高频汉字，日文看假名与常用汉字，韩文看高频谚文）。差距过小时标记为 `crossFamilyAmbiguous`：`read` 按最佳猜测显示并给出警告，`write` 与 `edit` 拒绝含非 ASCII 的内容并返回 `AMBIGUOUS_ENCODING`，直到该路径声明了 `encoding`。纯 ASCII 替换在任何家族下都相同，始终允许。在 `.enpin.json` 中声明 `encoding` 可覆盖判定。

### 撤销与 git

会话日志记录通过验证的 `write`、`edit` 与 `apply_patch` 操作。不带参数的 `/enpin-undo` 会选择最近一条单文件记录，或该记录所属补丁批次中仍在日志里的记录。用 `/enpin-undo list` 查看记录、`/enpin-undo b<批次号>` 选择指定批次、`/enpin-undo #<序号>` 选择单条记录，或用 `/enpin-undo <路径>` 选择单个文件。撤销先预检全部选中项；若发现文件是否存在、主数据字节或已记录的文件身份不符，或发现更新的会话写入，会在修改选中文件前拒绝。预检通过后逐文件恢复或删除，移动的两条记录都被选中时，先恢复源文件，再删除目标文件。执行中出错或取消时，部分记录可能已经撤销；重试前请核对受影响的文件及仍在日志中的记录。撤销不保证恢复全部元数据或 Windows 备用数据流。启用 `"autoCommit": true` 可另行生成限定路径的 Git 提交，不包含无关的暂存改动。

### 4. 零配置自适应与同目录邻居推断

`enpin` 安装后无需编写 `.enpin.json` 即可直接工作：
- **已存在文件**：读取时按文件自身字节判定出的编码（`GBK`、`GB18030`、`Big5`、`UTF-16`、`UTF-8`）解码；写入时自动保持原文件编码、原有行尾（`CRLF` 或 `LF`）与 BOM。
- **新建文件与纯 ASCII 文件加中文**：未放置 `.enpin.json` 时，自动扫描同目录下的相邻源码文件（优先匹配同语言后缀族，如 `.c`/`.h`），继承该目录的主流编码与行尾格式（同目录为 UTF-8 或空目录时默认 `UTF-8`）。UTF-8 原生后缀（如 `.md`、`.json`、`.yaml`、`.toml`、`.ts`、`.rs`、`.go`）跳过邻居推断，直接默认 `UTF-8`，不会从无关邻居继承传统编码；详见[配置指南](./docs/zh-CN/CONFIG-GUIDE.md)。
- **多编码搜索（`grep`）**：ripgrep 首趟搜索 UTF-8，并通过 BOM 自动识别 UTF-16。正则或非 ASCII 字面量搜索在零配置下追加 GB18030 搜索趟，有 `.enpin.json` 时按配置候选编码分趟。命中经文件字节判定复核后按 `file:line` 去重。纯 ASCII 行上的命中在任何编码下都相同，因此无需读取文件即可显示——编码无法判定的文本也不例外。

## 快速开始

### 1. 安装与升级

```bash
# 从 npm 全局安装（推荐；加 -l 则仅写入当前工程 .pi/settings.json）
pi install npm:enpin

# 日常一键升级至最新发布版
pi update --extensions

# 或从 Git 仓库安装
pi install git:github.com/ethan-blue/enpin -l
```

### 2. 脚手架生成或手动编写 `.enpin.json`

在 Pi 会话中可直接通过内置脚手架命令扫描或生成 `.enpin.json`（无需查找扩展安装路径，落盘后立即刷新当前会话缓存）：

```text
/enpin-scan                        # 只读扫描当前工程的编码与行尾分布
/enpin-scan --damaged              # 排查历史遗留的 U+FFFD / 锟斤拷 受损文件
/enpin-init --dry-run              # 预览自动推断的配置（不写盘）
/enpin-init                        # 根据工程声明与字节特征生成 .enpin.json
/enpin-init embedded-c             # 或直接套用预设模板：embedded-c | legacy-java-web | mixed-repo | all-utf8
/enpin-setup                       # 引导式提示模板：扫描审计 + 预览配置
```

也可在命令行中直接调用独立扫描脚本：

```bash
node tools/scan-encoding.mjs /path/to/project --init --dry-run
node tools/scan-encoding.mjs /path/to/project --init
```

或在项目根目录手动创建 `.enpin.json`（支持 `//` 与 `/* */` 注释）：

```jsonc
{
  "sourceEncoding": "UTF-8",
  "writeEncoding": "UTF-8",
  "unmappable": "error",
  "verifyWrite": true,
  "protectUtf8": true,
  "readStrategy": "auto",
  "autoCandidates": ["GB18030", "GBK", "GB2312", "Big5"],
  "overrides": [
    {
      "pattern": "src/**/*.c",
      "encoding": "GBK",
      "writeEncoding": "GBK",
      "newFileLineEnding": "CRLF"
    },
    {
      "pattern": "src/**/*.h",
      "encoding": "GBK",
      "writeEncoding": "GBK",
      "newFileLineEnding": "CRLF"
    }
  ]
}
```

### 3. 一键体检、自动修复与 CI 门禁

**安装即忘、零配置直接生效**——自动识别并保真读写 GBK/GB18030/Big5/Shift_JIS/EUC-KR/EUC-JP/UTF-16/UTF-8，零配置全东亚多编码搜索，并自动继承 `.editorconfig` / `.gitattributes` / `pom.xml` / `CMakeLists.txt`。只需记住一个命令 `/enpin`：

```text
/enpin                                          # 一键体检（一切正常无需配置，或直接给出一步修复指令）
/enpin fix [路径]                               # 按各文件多数行尾一键修混合换行（原编码与 BOM 不变，可一键撤回）
/enpin setup                                    # 自动融合字节与项目声明生成 .enpin.json
/enpin-undo [list|b<批次号>|#<序号>|<路径>]      # 撤销最近一次写入或整批 apply_patch / fix
/enpin-explain <路径>                           # 解释字节判定、命中 override、BOM/EOL 与项目线索
/enpin-convert <路径> --to UTF-8 [--bom]        # 带闸门 1/2 预检的受控转码（可撤销，无需关 shellGuard）
```

在 CI 或 Git pre-commit 中复用同一份 `.enpin.json` 规则做团队门禁（同时提供 [schema/enpin.schema.json](./schema/enpin.schema.json) 供 IDE 自动补全与校验）：

```bash
npx enpin check --staged --strict-eol        # 拦截损坏字节、混合换行或编码漂移
npx enpin install-hook --strict-eol          # 一键安装 Git pre-commit 编码质检钩子（自动兼容 git worktree）
npx enpin mcp-config                         # 输出 Codex / Antigravity / Claude Code 的 enpin-mcp 配置
npx enpin hints                              # 读取 .editorconfig / .gitattributes / pom.xml / CMakeLists.txt 线索
```

`check --staged` 从 Git 暂存区读取项目的 `.gitattributes` 和最近的 `.enpin.json`，不使用工作区里的未暂存版本。要让规则变更生效，请先暂存。暂存区没有适用的 enpin 规则时，可用 `--encoding` 和 `--eol` 指定本地规则；Git 本地设置和属性（如 `.git/info/attributes`）仍然有效。

## 作用边界

| 入口 | 是否处理 | 说明 |
|---|---|---|
| `read`、`write`、`edit`、`grep` 工具 | 是 | 默认启用零配置自适应模式；可通过可选的 `.enpin.json` 自定义规则 |
| `bash`、`powershell` 标准输出与错误流 | 可选 | 默认关闭；设置 `transcodeBash: "auto"` 后将非 UTF-8 输出转为 UTF-8 |
| Shell 写文件（如 `echo >`、`Set-Content`、`iconv`、`sed -i`） | Pi 中默认拦截 | 这些命令一旦执行会绕过文件工具层及其写入闸门。`shellGuard` 挂接 Pi 的 `tool_call` 事件，默认在执行前拦截（存在 `.enpin.json` 时为 `"shellGuard": "block"`；零配置下推断为非 UTF-8 的目录自动开启），并引导改用 `write` 或 `edit`。只读命令（构建、测试、`git`、不带 `-i` 的 `sed`、`Get-Content`、日志或 `/dev/null` 重定向）以及目标全部为纯 UTF-8 文件的重定向仍放行 |
| 启动命令行 `@file` 参数 | 否 | 在扩展加载前由宿主直接读取 |

原子替换用于避免文件只写了一半，不等于跨进程事务或文件锁。请避免与外部工具同时修改同一文件。符号链接和带多个硬链接的文件拒绝写入，因为替换会悄悄断开硬链接；请直接修改目标文件或先解除多余的硬链接。替换时保留已有权限模式，但不保证保留所有者、ACL、扩展属性，也不保证掉电后的持久性。

## 文档索引

- [安装说明](./docs/zh-CN/INSTALL.md)
- [配置指南](./docs/zh-CN/CONFIG-GUIDE.md)
- [多工具协同与同源 MCP 指南](./docs/zh-CN/MCP-AND-MULTI-AGENT.md)
- [宿主兼容矩阵](./docs/zh-CN/COMPATIBILITY.md)
- [验收与测试矩阵](./docs/zh-CN/ACCEPTANCE.md)
- [发布规范](./docs/zh-CN/RELEASING.md)
- [参与贡献](./CONTRIBUTING.zh-CN.md)
- [版本变更日志](./CHANGELOG.zh-CN.md)
- [配置示例](./examples)

## 本地开发

```bash
npm run typecheck       # TypeScript 类型检查 (tsc --noEmit)
npm test                # 运行 Vitest 测试套件
npm run check:release   # 校验版本一致性、变更日志、文档链接与打包清单
npm run verify          # 依次运行 typecheck + test + check:release
```

## 许可证

[MIT](./LICENSE) © 2026 ethan-blue

[编辑引擎原方案](docs/zh-CN/EDITING-PLAN.md) · [实施进度与基准](docs/zh-CN/PROGRESS.md) · [模型任务对照](docs/zh-CN/MODEL-EVAL.md) · [设计复审](docs/zh-CN/DESIGN-REVIEW.md) · [写入与锁安全规范](docs/zh-CN/WRITE-SAFETY.md) · [已验证不变量](docs/zh-CN/REVIEW-INVARIANTS.md) · [Windows ABBA 性能实测](docs/zh-CN/REVIEW-PERFORMANCE.md)
