# 配置指南（`.enpin.json`）

[English](../CONFIG-GUIDE.md) | 简体中文

---

**精确编辑：** `edit` 保留检测到的编码和原 BOM，始终执行写后字节校验。显式整文件转码、`unmappable` 后备策略和 `verifyWrite: false` 属于 `write`，不应用于 `edit`。纯 ASCII 文件只有在原字节表示不变时，才会沿用作用域声明或推断出的编码。参见[编辑契约](./EDIT-ENGINE.md)。

## 1. 快速生成配置与脚手架

在 Pi 会话内可直接通过脚手架命令扫描或初始化 `.enpin.json`（无需查找扩展包路径，写盘后自动刷新当前会话缓存）：

```text
/enpin-scan                        # 只读扫描目录编码与行尾分布
/enpin-scan --damaged              # 排查含 U+FFFD 或「锟斤拷」的历史受损文件
/enpin-init --dry-run              # 预览自动推断规则（不写盘）
/enpin-init                        # 根据工程声明与字节分布生成 .enpin.json
/enpin-init embedded-c             # 或套用预设模板：embedded-c | legacy-java-web | mixed-repo | all-utf8
/enpin-setup                       # 引导式提示模板：只读审计 + 预览确认
```

也可在终端中直接运行独立扫描脚本：

```bash
# 1. 扫描目录编码分布（只读，不修改任何文件）
node tools/scan-encoding.mjs D:/path/to/project
node tools/scan-encoding.mjs D:/path/to/project --out report.csv

# 2. 根据工程声明与字节分布生成 .enpin.json
node tools/scan-encoding.mjs D:/path/to/project --init --dry-run
node tools/scan-encoding.mjs D:/path/to/project --init
```

`--init` 按以下优先级确定根编码与 `overrides`：
1. **工程声明优先**：读取 Eclipse `.settings/org.eclipse.core.resources.prefs`、IDEA `.idea/encodings.xml`、Maven `pom.xml`、Gradle `build.gradle`、`.editorconfig` 与 `.gitattributes`。若某路径声明与该路径下超过 50% 的非 ASCII 文件实际字节冲突，跳过该声明并在配置文件头部注释中列出。
2. **字节唯一候选**：无工程声明时，统计仅能通过单一候选编码无损回环的文件数。
3. **最窄覆盖编码**：当非 UTF-8 文件均在多候选间歧义时，按 `GBK -> Big5 -> Shift_JIS -> EUC-KR -> EUC-JP -> GB18030` 顺序选取能覆盖全部已观测文件的最窄编码。
4. **防覆盖保护**：若目标目录已存在 `.enpin.json`，默认以退出码 `1` 退出；传入 `--force` 才执行覆盖。

## 2. 零配置自适应模式（默认行为）

当工作目录向上查找不到 `.enpin.json` 时，扩展默认运行在**零配置自适应模式**：
- **已存在文件**：`read`、`write`、`edit` 直接根据文件自身字节判定编码。`GBK`、`GB18030`、`Big5`、`UTF-16` 与 `UTF-8` 文件在读取时自动解码为 UTF-8，在写入时自动保持原文件编码、原行尾（`CRLF` 或 `LF`）与 BOM，并默认启用全部三道写入门禁。
- **新建文件与纯 ASCII 文件**：根据所在目录推断编码与行尾，默认 `UTF-8`。规范要求 UTF-8 的格式绝不继承传统编码；完整推断顺序见 [2.1](#21-新建文件与纯-ascii-文件的继承顺序)。
- **多编码搜索（`grep`）**：首趟搜索 UTF-8，并通过 BOM 自动识别 UTF-16。零配置时，正则与非 ASCII 字面量追加 GB18030 搜索趟，再按 `file:line` 去重。纯 ASCII 行上的命中无需分类或读取文件。纯 ASCII 正则也可能命中传统编码文本，例如使用 `\p{Han}` 时。
- 仅在需要覆盖默认行为时才需要 `.enpin.json`（例如对新建/纯 ASCII 文件严格固定编码、指定单字节编码（`ISO-8859-1` + `force: true`）、跨编码迁移、为 `.md` 等 UTF-8 原生格式指定非 UTF-8 策略，或开启 `transcodeBash`）。

### 2.1 新建文件与纯 ASCII 文件的继承顺序

1. **UTF-8 原生格式绝不继承传统编码。** 下列后缀的新建文件与纯 ASCII 文件直接判定为 `UTF-8`，既不看相邻文件，也不读工程声明文件：`.json`、`.jsonc`、`.json5`、`.jsonl`、`.toml`、`.yaml`、`.yml`、`.ts`、`.tsx`、`.mts`、`.cts`、`.mjs`、`.rs`、`.go`、`.md`、`.mdx`、`.svg`。因此在 GBK + CRLF 的 `.c` 工程里，新建的 `.md`、`.json`、`.ts` 默认都是 UTF-8。若这些类型的已存在文件在磁盘上本来就含非 ASCII 传统编码字节，仍按其自身字节判定，所以一个传统 GBK 编码的 `.md` 会以 GBK 回环读写。注意 `.js`、`.jsx`、`.cjs`、`.py`、`.java`、`.xml`、`.html`、`.css`、`.txt` **不在**此列，仍会继承相邻文件。
2. **优先由同后缀族相邻文件投票。** 对其余后缀，扫描同目录下最多 16 个相邻文本文件。若目标后缀存在同族文件（`.c`、`.h`、`.cpp`、`.hpp`、`.cc`、`.hh`、`.cxx`、`.hxx`、`.s`、`.asm`、`.inc`），只由同族投票；否则把上述 UTF-8 原生格式排除在投票之外，避免 `README.md`、`package.json` 压过传统编码的 `.c`/`.txt`。点开头的隐藏文件、二进制后缀（`.png`、`.pdf`、`.exe` 等）、空文件以及大于 256 KiB 的文件都会被忽略。
3. **向上回溯父目录。** 当前目录没有可用相邻文件时（例如刚新建的子目录），同样的扫描最多向上执行 3 层父目录，遇到 `.git` 根目录或系统临时目录即停止。
4. **工程声明文件。** 只有当相邻文件没有任何信号（全部为纯 ASCII）时，才读取当前目录及最多 3 层父目录中的 `.editorconfig`（`charset`、`end_of_line`）、`.gitattributes`（`working-tree-encoding`、`eol`）、`pom.xml`（`project.build.sourceEncoding`）与 `CMakeLists.txt`（`/source-charset:`、`-finput-charset=`）。声明的单字节编码与状态转义编码会被忽略；只声明 `end_of_line`/`eol` 时编码取 `UTF-8` 并采用该行尾。
5. **兜底**：`UTF-8`。

行尾只从传统编码的相邻文件继承；UTF-8 结果保持所提交内容自带的行尾，除非设置了 `newFileLineEnding`（或 `ENPIN_EOL`）。相邻文件推断结果按目录缓存并按文件戳校验，新建或编辑相邻文件会立即影响下一次推断。

**显式配置永远优先。** 向上找到的最近一份 `.enpin.json` 会取代上述推断：其根字段与 `overrides` 对所有后缀生效，包括 UTF-8 原生格式。例如要把传统的 GBK `docs/*.md` 目录保持为 GBK，添加 `{ "pattern": "docs/**/*.md", "encoding": "GBK" }`（或运行 `/enpin-init`，它会根据工程声明与字节分布生成这类规则）。

## 3. 配置字段参考

Enpin 从目标文件所在目录向上加载**最近**一份 `.enpin.json`：最深的一份生效，嵌套配置不会与父级合并。同一目录内 `.enpin.json` 优先于旧版 `.pi-charset.json` 文件名。允许 `//` 与 `/* */` 注释（JSONC）。文件格式错误时会给出警告并按下表默认值处理，而不是静默放行原始字节；未知字段被忽略，非法枚举值回退为文档所列默认值并给出警告。编辑器可使用 [`schema/enpin.schema.json`](../../schema/enpin.schema.json) 校验该文件。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `sourceEncoding` | `"GB18030"` | 读侧多候选歧义时的优先编码，同时作为纯 ASCII 文件与新建文件的默认编码 |
| `writeEncoding` | 同 `sourceEncoding` | 写目标编码。仅当 `writeEncoding` 与当前作用域读编码不同时，才对已存在文件执行转码 |
| `unmappable` | `"error"` | 闸门 1 策略：`error`（拒写并列出字符与码点）、`escape`（转为 `\uXXXX`）、`drop-to-gb18030`（GB 族自动升为 GB18030） |
| `verifyWrite` | `true` | 闸门 2 开关：写前内存编解码往返校验 + 写后磁盘回读核对 |
| `protectUtf8` | `true` | 含非 ASCII 字节的合法 UTF-8 文件保持 UTF-8 写回，不转为 GB 系编码 |
| `preferSourceOverUtf8` | `false` | 当无 BOM 文件的字节同时可按 UTF-8 与所配置的多字节 CJK `sourceEncoding` 解码时（例如很短的 GBK 文件头），按 `sourceEncoding` 而非 UTF-8 判定。仅在确定整棵目录树都是传统编码时启用。CLI：`--prefer-legacy`；环境变量：`ENPIN_PREFER_LEGACY=1` |
| `readStrategy` | `"auto"` | `auto` 按字节判定解码；`config` 跳过字节判定，直接按 `sourceEncoding` 解码显示 |
| `autoCandidates` | `["GB18030","GBK","GB2312","Big5","Shift_JIS","EUC-KR","EUC-JP"]` | 多字节自动判定候选链，按数组顺序定优先级。不接受单字节编码与状态转义编码 |
| `newFileLineEnding` | 未设置 | 新建文件的行尾格式，可选 `"CRLF"` 或 `"LF"`；不作用于已存在文件 |
| `transcodeBash` | `false` | Shell 输出流转码：`false` 关闭；`true` 或 `"auto"` 自动判定并转 UTF-8；或指定具体编码名（如 `"GBK"`）；`"on"`/`"off"` 为同义别名。`bash`/`powershell` 包装工具在 Pi 会话启动时注册，因此开启或关闭该选项需要重启；之后修改取值会在下一次 shell 调用时生效 |
| `bashFileDump` | `true` | 在 `transcodeBash` 开启时生效：`type`、`cat`、`head`、`tail`、`Get-Content` 读取单文件时直接采用该文件的读编码 |
| `autoCommit` | `false` | 按需启用：通过验证的 `write` 或 `edit` 之后，仅对该文件执行 `git add` 与 `git commit`（Aider 式自动提交）。要求文件位于 git 工作树内；失败只产生提示，不影响写入结果 |
| `hashlines` | `false` | 为 `read`/`grep` 返回的文本行加上 `<line>:<2-hex>|` Hashline 锚点，`edit` 可通过其 `hashlines` 输入（按 `anchor` 执行 `replace`、`delete`、`insert_after`、`insert_before`）直接定位行而无需重写原行。单次调用时，对 `read`/`grep` 传 `hashlines: true` 即可无需配置启用锚点。环境变量：`ENPIN_HASHLINES=1` |
| `shellGuard` | `"block"` | Pi 扩展对 `bash`/`powershell` 的防护，拦截绕过写入门禁的写文件命令（`python -c`、`iconv`、`sed -i`、`Set-Content`、用 `>`/`>>` 重定向写源码文件）：`block` 拒绝执行，`warn` 执行但告警，`off` 关闭防护。需要主动转码时请使用 `/enpin-convert`，而不是关闭防护 |
| `locale` | 未设置，解析为 `"zh-CN"`（`ENPIN_LOCALE` 以 `en` 开头时为 `"en"`） | 命令输出与写入门禁诊断信息的语言：`"en"`、`"zh-CN"` 或 `"auto"`（解析方式与未设置相同：`ENPIN_LOCALE` / `PI_CHARSET_LOCALE`，否则 `"zh-CN"`） |
| `durability` | 未设置；后端默认 `"strict"`，仅 `ENPIN_DURABILITY` 可降级 | 原子替换前暂存临时文件的持久化级别：`strict` 先把暂存字节同步到磁盘（默认；重命名后立即崩溃也不会留下只写了一半的目标文件）；`write-through` 跳过该同步以换取吞吐。命中的 `overrides` 条目的 `durability` 优先于根配置。接受别名 `fsync`/`sync_all` 与 `write_through`/`normal`/`balanced`。由 Rust 核心执行（`enpin-napi` 插件、原生 `enpin-mcp`、共享守护进程）；TypeScript 回退写入路径始终同步，即表现为 `strict` |
| `overrides` | `[]` | 按路径 glob 覆盖局部规则 |

### 不可映射字符策略选型

源码文件建议保留 `error`。`escape` 会永久改变文件内容：不能表示的字符会变成字面的 `\uXXXX` 文本，补充平面字符使用代理对；后续读取不会自动反转义。语言是否识别这些转义，取决于它位于字符串、注释还是标识符中，不能当作 C、Java、JSON 或配置文件的通用修复方案。

`drop-to-gb18030` 会改变 GB 系文件的输出编码。只有编译器、编辑器及后续工具均接受 GB18030 时才适用；工程必须使用 GBK 时不要启用。

日常使用建议保留 `verifyWrite: true`。校验会增加内存编解码和写后整文件回读，大文件或高频写入会有额外 I/O 成本。关闭它意味着放弃写后校验，而不只是关闭日志。

### 3.1 `overrides` 匹配与特异度规则

- 路径相对 `.enpin.json` 所在目录匹配，反斜杠统一转换为 `/`；模式中请始终使用 `/`。
- 不含 `/` 的模式（如 `*.properties`）按文件名匹配任意目录层级（`matchBase: true`）；含 `/` 的模式（如 `src/**/*.c`）相对配置文件所在目录匹配，不会命中其他父目录下的同名后缀（`src/**/*.c` 不匹配 `lib/src/x.c`）。
- 匹配在**所有平台（包括 Windows）均区分大小写**：`*.md` 不匹配 `README.MD`，`Docs/**` 不匹配 `docs/readme.md`。请按磁盘上相对路径的真实大小写书写模式。
- `!` **不是**排除前缀。每条规则都通过 `micromatch.isMatch(path, pattern)` 判定，因此 `!src/skip/**` 这类模式匹配的是 `src/skip/` **之外**的所有路径，而对其内部路径一律不命中。又因为其字面路径段仍计入特异度（`!src/skip/**` 为 21，`src/**` 为 11），它恰好会在这些路径上压过更宽的规则，并把自己的编码静默套用上去。若要排除某个子目录，请为它单独添加一条更具体的规则并重新声明它应保持的编码，例如 `{ "pattern": "src/skip/**", "encoding": "UTF-8" }`。
- 多条规则同时命中同一文件时，按路径段特异度计分取最高者：字面路径段 `+10`，含通配符段 `+5`，单星号 `*` `+2`，双星号 `**` `+1`；同分按数组先后顺序取第一条。
- 每条规则都应设置 `encoding`。缺少 `encoding` 的 override 会在加载警告中被标记为已忽略，即使它只是想调整 `writeEncoding`、`newFileLineEnding` 或 `durability`。
- `override` 规则只写 `encoding` 且根配置无迁移意图（根 `writeEncoding == sourceEncoding`）时，该作用域下的新建文件与纯 ASCII 文件默认按 `override.encoding` 写入。
- 单字节编码（如 `ISO-8859-1`、`windows-1252`）对任意字节流都能回环，必须在 `override` 中显式设置 `"force": true` 才会生效。

### 3.2 写入目标编码决策表

下表描述配置意图，不保证各后端的 MCP `edit` 行为相同。为兼容各后端，请把 `force` 放在命中的 `overrides` 项里。既有文件的编码迁移请显式使用 MCP `fix` 的 `convert`；参见 [MCP 编辑预览与编码规则](./MCP-AND-MULTI-AGENT.md)。

| 磁盘文件状态 | 无转码意图（`writeEncoding == 读编码`） | 有转码意图（`writeEncoding != 读编码`） |
|---|---|---|
| 新建文件 | 作用域读编码（`override.encoding` 优先于根配置） | `writeEncoding` |
| 纯 ASCII 文件 | 作用域读编码 | `writeEncoding` |
| UTF-8 / UTF-8 BOM | 保持 UTF-8（保留原 BOM） | `protectUtf8: true` 时仍保持 UTF-8；显式 `force: true` 或 `protectUtf8: false` 时转为 `writeEncoding` |
| GBK / GB18030 / Big5 等多字节 | 保持文件自身判定出的编码写回 | 按 `writeEncoding` 写；若原文件字节无法在目标编码下无损回环则由闸门 3 拒写 |
| UTF-16LE / UTF-16BE | 保持原 UTF-16 编码并保留 BOM | 仅在 `force: true` 时转为 `writeEncoding` |
| `force: true` 或单字节编码 | 按声明的 `encoding` 写 | 按 `writeEncoding` 写 |

### 3.3 环境变量与 CLI 参数（无需 `.enpin.json`）

`enpin-mcp` 与 `enpin` CLI 接受一组参数与 `ENPIN_*` 环境变量来固定运行时默认值，严格 GBK 的仓库因此无需配置文件。下列每个变量都同时接受旧版 `PI_CHARSET_*` 名称作为别名。

| 变量 | `enpin-mcp` 参数 | 对应字段 | 说明 |
|---|---|---|---|
| `ENPIN_ENCODING` | `--encoding <enc>` | `sourceEncoding` | 一旦向上找到 `.enpin.json` 即被忽略，配置文件完全优先 |
| `ENPIN_WRITE_ENCODING` | `--write-encoding <enc>` | `writeEncoding` | 优先级同上 |
| `ENPIN_EOL` | `--eol <CRLF\|LF>` | `newFileLineEnding` | 必须为 `CRLF` 或 `LF`（不区分大小写）；其他取值会中止 `enpin-mcp` 启动 |
| `ENPIN_UNMAPPABLE` | `--unmappable <mode>` | `unmappable` | `error`、`escape` 或 `drop-to-gb18030` |
| `ENPIN_PREFER_LEGACY` | `--prefer-legacy` | `preferSourceOverUtf8` | 真：`1`/`true`/`yes`/`on`；假：`0`/`false`/`no`/`off`。`ENPIN_HASHLINES` 与 `ENPIN_AUTO_COMMIT` 使用相同的布尔取值 |
| `ENPIN_HASHLINES` | `--hashlines` | `hashlines` | |
| `ENPIN_AUTO_COMMIT` | `--auto-commit` | `autoCommit` | |
| `ENPIN_LOCALE` | `--locale <auto\|en\|zh-CN>` | `locale` | 存在配置文件但 `locale` 未设置或为 `"auto"` 时，`resolveLocale` 同样会读取它；接受 `en`、`en-*`、`zh`、`zh-*`（其余一律解析为 `zh-CN`） |
| `ENPIN_DURABILITY` | — | `durability` | 只有 write-through 别名（`write-through`、`write_through`、`normal`、`balanced`）会降级；其余取值保持 `strict`。在根配置与命中的 override 均未设置 `durability` 时生效，即使存在配置文件 |

## 4. 常见工程配置示例

完整模板可直接从 [`examples/`](../../examples) 复制：

### 4.1 嵌入式 C 工程（源码 GBK + CRLF，文档 UTF-8）

```jsonc
{
  "sourceEncoding": "UTF-8",
  "writeEncoding": "UTF-8",
  "unmappable": "error",
  "verifyWrite": true,
  "protectUtf8": true,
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

### 4.2 传统 Java Web 工程（GBK 主体 + UTF-8 子目录 + ISO-8859-1 配置）

```jsonc
{
  "sourceEncoding": "GBK",
  "writeEncoding": "GBK",
  "unmappable": "error",
  "verifyWrite": true,
  "protectUtf8": true,
  "autoCandidates": ["GB18030", "GBK", "GB2312", "Big5"],
  "overrides": [
    { "pattern": "WebContent/Mobile/**", "encoding": "UTF-8" },
    { "pattern": "conf/tplt/**", "encoding": "UTF-8" },
    {
      "pattern": "*.properties",
      "encoding": "ISO-8859-1",
      "force": true,
      "writeEncoding": "ISO-8859-1",
      "unmappable": "escape"
    }
  ]
}
```

## 5. 门禁报错处理

- **闸门 1（目标编码无法表示字符）**：此时磁盘文件未被修改。可将 `writeEncoding` 改为 `"GB18030"` 或 `"UTF-8"`，或将该规则 `unmappable` 设为 `"escape"` / `"drop-to-gb18030"`，或替换生僻字符后重试。
- **闸门 2（写后回读校验不一致）**：磁盘保留最新现场，不执行旧备份回滚（避免覆盖外部编辑器或格式化工具写入的新内容）。先执行 `read` 查看当前文件内容，确认后再重试。
- **闸门 3（未知编码或有损转码拦截）**：先核对文件真实编码，并保留版本管理中的原文件，再考虑调整为兼容的目标编码。`force: true` 用于覆盖编码判定，不会修复损坏字节，也不会跳过往返校验；不要为了消除报错直接开启它。
