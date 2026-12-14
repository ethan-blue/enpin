# enpin 编辑引擎任务计划书

> 历史方案，保留原文的提案时态。实施结果与后续任务见[进度与验收记录](PROGRESS.md)。

调研结论、最小架构、实施任务与验收标准

研究日期：2026 年 12 月 2 日。状态：设计与任务分解完成，产品代码尚未修改。

建议保留单包 TypeScript 与 Pi 原生编辑参数，采用“不可变文件快照、纯函数编辑计划、单一提交入口”。借鉴 Aider 的局部 SEARCH/REPLACE 与失败反馈，优先统一预览和执行、修复快照边界，再通过实测决定是否引入字节级拼接。

本计划服务于 Windows 上的 C 语言工程，覆盖 UTF-8、GBK、GB18030 和既有受支持编码。read、grep、write、diff 继续共享现有编码规则；本轮研发集中于编辑链路及其必要的 I/O 接口。工程编码使用项目声明，不按 E630 或任何项目名称设置特殊分支。

## 一、决策摘要与范围

| 决策 | 本期落地方式 |
| --- | --- |
| 工具协议 | 继续使用 path + edits[{oldText,newText}]；已有单条旧参数兼容仅在边界处理。 |
| 匹配方式 | 唯一精确匹配为默认；只在明确契约下兼容 CRLF/LF 表示差异。 |
| 核心架构 | 三个核心函数：loadSnapshot、planEdits、commitPlan。预览与执行共用 planEdits。 |
| 写入语义 | 一个文件内的全部编辑先校验，再单次提交；编码、BOM 与未触及的行尾/EOF 保持一致。 |
| Aider 借鉴范围 | 借鉴局部替换、失败候选与回归案例；不移植其整条匹配与落盘流程。 |
| 性能路线 | 先减少重试、重复预览和重复解码，再测量局部字节拼接是否值得。 |
| 首期复杂度 | 沿现有目录渐进修改；预计新增 3 个小模块，无新增运行时依赖的目标。 |

本期交付为可发布候选版本、冻结的测试语料、性能报告和双语变更说明。Hashline、Unified Diff 输入、自动缩进修复、跨文件事务及独立 SDK 不属于首期交付。既有工具功能保持兼容，不为缩小编辑范围而删除现有 read、grep 或 shell 配置能力。

“无损”具体指未被编辑计划覆盖的原始区域保持一致；“安全拒绝”指提交前失败不修改目标；“快速”以同机、同版本和同样校验强度的测量为准。这些是待验收目标，并非已经取得的性能成绩。

## 二、源码调研与已确认事实

### 2.1 冻结研究基线

| 对象 | 本次基线 | 用途 |
| --- | --- | --- |
| enpin | v0.1.4，bed85e5367a7 | 本项目改造起点；已有测试运行对象。 |
| Pi 依赖基线 | 项目 lockfile 安装的 v1.4.0 | 本次宿主集成实测版本。 |
| Pi 当前源码 | v1.7.0，cf8c2dc0fd0e | 上游结构与兼容性静态审计。 |
| Aider | main，5dc9490bb35f | 编辑方式与匹配行为参考。 |

包声明的最低 peer 版本不是已经验证的兼容范围。实施前应冻结实际支持的 Pi 版本矩阵；不能把 v1.7.0 源码结论与 v1.4.0 测试结果混为一谈。完整提交号见附录。  依据：[enpin 包与版本](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/package.json)、[Pi 编辑工具](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/edit.ts)。

### 2.2 已有能力与真实改造点

| 方面 | 已核实的现状 | 计划决策 |
| --- | --- | --- |
| Pi 接入 | index.ts 使用宿主 createEditToolDefinition，并注入 makeEditOperations。 | 保留宿主参数约定，集中接管编辑语义。 |
| 批量编辑 | 宿主已有 edits[]、原始文件定位及重叠检查。 | 纳入共享计划与兼容测试，不当作从零新增。 |
| 预览 | 非 UTF-8 预览自写 exact matcher；执行使用宿主 matcher。 | 清除双份匹配规则。 |
| 版本基线 | 普通读、edit 内部读、编码预览均可刷新 readBaselines。 | 分离观察版本与操作快照。 |
| 编码与写入 | 已有往返校验、BOM/行尾处理、临时文件替换和 Windows 重试。 | 复用现有机制，精确收紧调用边界。 |
| 宿主队列 | 当前 Pi 对 edit/write 的完整流程串行化。 | 保留有效保障；不能声称当前宿主完全没有并发保护。 |

以上为源码事实。预览和执行的差异见 edit-preview.ts 与宿主 edit-diff.ts；现有提交实现已明确注明 rename 复核并非跨进程 CAS。  依据：[enpin 工具接入](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/index.ts)、[enpin 文件操作](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/operations.ts)、[enpin 编辑预览](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/edit-preview.ts)、[Pi 匹配与差异计算](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/edit-diff.ts)、[Pi 文件修改队列](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/file-mutation-queue.ts)。

### 2.3 本次有限验证

在 Node 24.22.3、lockfile Pi v1.4.0 下，类型检查通过，既有 host-integration、edit-preview、concurrency、roundtrip、regressions 五个相关套件共 64 项通过。另外运行 3 个快照探针及 2 个当前 Pi 匹配函数探针。它们是特征验证，不是修复后的验收结果。

| 场景 | 本次观察 | 结论边界 |
| --- | --- | --- |
| 读取 A，外部改 B，不再次内部读取，提交旧内容 | 写入被基线检查拒绝。 | 控制组：既有保护有效。 |
| 读取 A，外部改 B，再调用预览所用 readFile，提交 A 的完整派生内容 | 操作层交错可覆盖 B 的外部变更。 | 确定性操作层复现；未复现真实 TUI 并发调度。 |
| 模型读取 A，外部改 B，实际宿主 edit 修改仍匹配的目标 | 编辑成功；B 的其他修改保留，但没有拒绝陈旧模型视图。 | 不等于正常宿主已被证明会丢失外部修改。 |

当前 Pi 主分支的两个真实函数探针进一步确认：在“aaa”中替换“aa”未拒绝重叠候选；模糊替换某行中的 target 时，同一行未被请求修改的全角字符可被 NFKC 改为半角，而下一行的全角字符保留。因此本计划不会沿用“Pi 仍然改写整个文件”的旧判断，关注的是实际替换范围仍可能扩大到整行。  依据：[Pi 匹配与差异计算](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/edit-diff.ts)。

Aider 侧抽取原版纯匹配函数执行四个小样例：重复目标只改第一处、缺末尾换行时补换行、恢复统一缺失缩进、非空白内容不同时失败。没有运行完整 Aider、Windows 集成或端到端模型性能测试。完整验收仍需实施阶段完成。

## 三、如何借鉴 Aider

Aider 的 diff 格式让模型只返回需要改变的代码块，whole 格式则返回整个文件。其官方文档明确不同模型适合不同编辑格式。Pi 已有结构化工具调用，因此保留 JSON 参数即可表达 SEARCH/REPLACE，无需另加 Markdown 围栏解析器。  依据：[Aider 编辑格式文档](https://aider.chat/docs/more/edit-formats.html)。

| 机制 | 本项目处理 | 原因 |
| --- | --- | --- |
| 局部 SEARCH/REPLACE | 采用 | 修改意图清楚，适合批量小范围编辑。 |
| 失败时返回相近真实代码 | 采用为诊断 | 帮助模型下一轮纠正 oldText，工具内部不再调用模型。 |
| 第一处命中即替换 | 拒绝 | 重复代码块必须给出歧义错误。 |
| 缩进、首空行、省略号恢复 | 首期只用于候选提示 | 空白可能影响宏、字符串或其他文件语义。 |
| 失败后搜索其他文件 | 拒绝 | path 是修改边界。 |
| 逐条写入，部分成功 | 拒绝 | 单文件批次应在全部校验完成后提交。 |
| 补末尾换行或剥离围栏 | 不进入文件内核 | 保持源文件 EOF，避免隐式内容变换。 |

上述差异来自 perfect_replace、replace_most_similar_chunk、apply_edits 和对应重复匹配测试。相似度强制替换函数在当前 SEARCH/REPLACE 路径中被前置 return 隔断，不应描述成 Aider 默认会强制改最相似代码。  依据：[Aider SEARCH/REPLACE 实现](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_coder.py)、[Aider 编辑回归测试](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/tests/basic/test_editblock.py)。

Unified Diff 暂缓。它需要另一套解析、上下文定位和失败解释，尚无本项目任务证据说明收益超过维护成本；未来若引入，只作为同一编辑内核的输入适配器。  依据：[Aider unified diff 实现](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/udiff_coder.py)。

## 四、最小架构与模块边界

架构中心是编辑计划。相同文件快照、相同编辑请求与相同策略，必须得到相同计划；预览、执行结果及差异展示都由该计划生成。文件读取、用户提示和写入提交不能混在匹配函数中。

![编辑计划、预览与提交职责图](editing-plan-architecture.png)

图 1  建议架构。预览只计算和展示；提交必须复核计划绑定的版本。图中为逻辑职责，不代表独立服务。

| 位置 | 职责与改动 |
| --- | --- |
| src/edit/plan.ts（新增） | 纯函数匹配、唯一性、重叠检查和结果规划；类型就近定义。 |
| src/edit/diagnostics.ts（新增） | 失败候选、范围提示与稳定错误码；不执行写入。 |
| src/edit/tool.ts（新增） | 薄 Pi 适配器，复用支持版本的公开 schema、参数准备和展示接口。 |
| src/operations.ts（演进） | 不可变快照、观察版本、编码输出准备及唯一提交入口。 |
| src/edit-preview.ts（简化） | 保留 UI 展示与失效通知；调用共享计划，删除独立匹配算法。 |
| src/encoding、config、resolve（复用） | 继续决定逐文件编码和往返校验；按需补契约，不重新拆包。 |
| src/index.ts（小改） | 注册新适配器；read/write/grep 仍使用同一编码与提交基础。 |

优先复用 Pi 的公开 API，禁止深导入 node_modules 内部文件。若某版本未公开必须的 schema 或 renderer，只在适配层保留最小兼容胶水，并用契约测试锁定。核心匹配不导入 Pi SDK。项目既有模块边界、英文代码注释与双语文档约束继续执行。  依据：[enpin 项目约束](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/AGENTS.md)。

## 五、编辑契约与匹配算法

### 5.1 接口保持熟悉

```json
{
  "path": "motor.c",
  "edits": [
    { "oldText": "Freq = 5000;", "newText": "Freq = 6000;" },
    { "oldText": "AccTime = 100;", "newText": "AccTime = 200;" }
  ]
}
```

每项 oldText 必须在同一个原始快照中唯一出现；第二项不能依赖第一项新插入的文字。空 oldText 拒绝，newText 允许为空。编辑已有文件不隐式创建文件；新文件使用现有 write。原样替换作为 unchanged 返回，不写盘。旧参数兼容只做格式转换，不尝试“修复”代码文本。

### 5.2 默认路径

| 步骤 | 规则 |
| --- | --- |
| 1 直接精确查找 | 使用原文或约定的可逆行尾视图。indexOf 找第一处，再从 first+1 查第二处，发现第二处立即拒绝。 |
| 2 行尾等价视图 | 只有 CRLF/LF 表示差异时使用映射；保留到原正文的端点关系。不得顺带 trim 或 NFKC。 |
| 3 批量规划 | 所有区间相对同一快照；排序检查交叠，相邻区间允许；用片段拼接一次构造结果。 |
| 4 完整校验 | 所有编辑通过后生成计划、编码输出和预览；任一失败不进入提交。 |
| 5 失败候选 | 仅返回有限真实原文和原因；由宿主模型重新提出精确修改。 |

唯一性要计入重叠命中：“aaa”中的“aa”有两个起点。不能用 split().length - 1 作为全部匹配次数。当前宿主的计数代码还会对精确路径执行模糊规范化；新内核的精确路径可避免该额外处理，但速度收益必须实测。  依据：[Pi 匹配与差异计算](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/edit-diff.ts)。

匹配时不改智能引号、全角字符、Unicode 规范形式、尾空格或整体缩进。若精确层已发现歧义，立即拒绝，不继续放宽规则寻找“唯一”结果。CRLF 映射只能处理声明的换行表示差异；遇裸 CR 或混合换行而策略无法保持原样时，明确拒绝，不静默统一。

### 5.3 有用但有限的失败反馈

建议最多返回 3 个候选位置，候选总计不超过 30 行或 4 KiB 文本，并明确失败的 edits 索引。候选来自磁盘实际源码，不来自模型猜测；不能只因 newText 在其他位置出现就认定任务已完成。正常成功只返回简短摘要及 Pi 标准差异信息。候选搜索只在失败路径触发，不支付额外模型调用成本。

## 六、快照、预览与并发边界

### 6.1 两种版本分别管理

FileSnapshot 包含原始字节、无提示污染的正文、编码、BOM、行尾信息、内容版本、配置代次及必要文件身份。EditPlan 绑定该快照、编辑区间和预期输出。内容版本继续复用既有哈希作为变更指纹；它用于变化检测，不宣称对抗恶意碰撞的安全证明。

| 版本/状态 | 更新时机 | 禁止行为 |
| --- | --- | --- |
| 观察版本 | 模型可见 read 成功返回后，或本工具提交并验证成功后更新。 | 预览、内部检查和执行前重读不得刷新。 |
| 操作快照 | 本次请求加载后固定，贯穿规划和提交。 | 不得从可变全局 Map 取新值替换旧 expectedRaw。 |
| 预览缓存 | 参数、快照内容版本、编码配置代次共同决定。 | 不能仅靠路径、mtime 或文件大小认定有效。 |

观察版本按会话与规范化文件身份隔离。已有观察版本与当前文件不符时返回 STALE_READ，要求重新读；没有既往观察版本时，可保持宿主兼容行为，在当前快照上做唯一精确替换。该兼容行为不等于保证模型看过整份当前文件。

元数据与正文分离：编码警告、拒写原因和说明放在 diagnostics/工具详情中，不能拼进参与匹配或写回的 text。当前 UNKNOWN/force 路径会附加说明，虽然后续拒写机制提供保护，新内核仍应去除这种隐式耦合。  依据：[enpin 文件操作](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/operations.ts)、[enpin 编码决策](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/resolve.ts)。

### 6.2 队列与提交

保持同文件 edit/write 的整次执行串行化，不同文件可并行。当前 Pi 已有文件队列；适配层必须核实实际支持版本的队列入口。若公开 API 无法承接自定义执行，则在现有 operations 层统一队列所有本插件修改入口，避免 edit 和 write 分属不同锁。内部 commitPlanLocked 不重复获取同一非重入锁。  依据：[Pi 文件修改队列](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/file-mutation-queue.ts)。

预览允许在执行队列外读取，但只展示当时快照，不为模型批准新版内容。执行若复用计划，必须验证版本与配置代次完全相同；不能在文件改变后静默重新定位旧计划。取消发生于提交前则不写入；提交已经开始后必须准确返回实际状态，不能提前释放队列。

提交顺序：完成全部匹配与编码校验；同目录写临时文件并同步；紧邻替换前复核原始字节和文件身份；替换一次；回读验证；最后更新已知版本。Windows 临时占用重试保留现有有界退避，并在每次替换尝试前重新复核。  依据：[enpin 文件操作](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/operations.ts)。

这是单文件提交边界。rename 与事前复核不能提供跨进程 compare-and-swap；外部程序仍可能在最后复核与替换之间修改文件。原子可见性也不等于完整断电持久性保证。支持范围先定义为普通本地文件；符号链接继续拒写，硬链接默认拒写并给出原因，特殊 ACL、扩展流和网络盘另设兼容验证。  依据：[enpin 文件操作](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/operations.ts)、[Node.js 文件系统文档](https://nodejs.org/api/fs.html)。

## 七、编码无损与性能取舍

### 7.1 首期复用整文件编码

首期保留现有编码库与整文件输出路径。明确编码、原始字节可严格往返、文本边界有效且没有全局规范化时，整文件重编码可以满足无损要求。没有证据证明 Raw splice 一定更快，因此不把字符到字节映射作为第一阶段前置条件。

| 保护对象 | 验收规则 |
| --- | --- |
| 原始正文 | read、grep、preview、edit 使用一致的解码政策；存在歧义时依赖项目声明。 |
| 编码 | 严格校验原字节往返与新文本可编码性；普通编辑不自动转 UTF-8、GB18030 或转义字符。 |
| BOM | 保留真实 BOM 字节及有无状态，不把正文 U+FEFF 一概当 BOM 删除。 |
| 行尾 | 保留既有 LF/CRLF；本期继续拒绝无法无损处理的混合行尾编辑。 |
| EOF | 未触及尾部时保留末尾有无换行；明确修改到文件末尾时尊重请求。 |
| 未编辑区域 | 在冻结测试集中逐字节验证计划区间外不变；不能只检查解码后的字符串。 |
| 异常文本 | 不可编码字符、非法代理项、损坏字节不得被静默替换为问号或 U+FFFD。 |

既有显式转换/escape 配置应在迁移说明中保留其独立用途；不得将其默认为精准编辑失败后的自动补救。用户的历史 C 工程按现有 .enpin.json 声明编码范围，保持逐文件判断；本轮不另造工程配置体系。编码候选通过 roundtrip 不代表能证明原作者 intended encoding。  依据：[enpin 编码转换](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/encoding/converter.ts)、[enpin 编码决策](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/resolve.ts)。

### 7.2 后续引入 Raw splice 的条件

只有当剖析显示解码/编码占据主要耗时，或真实文件因非规范编码往返被拒且业务确需支持时，才评估局部字节拼接。先计算本次编辑用到的排序端点，避免为每个端点重新编码整段前缀；禁止直接把 JavaScript UTF-16 下标当字节偏移，也不能裸用 Buffer.indexOf 定位多字节字符内的 ASCII 字节。

Raw splice 仍需要完整输出缓冲和同目录临时文件提交，不意味着磁盘只写几个字节。第一版仅在明确支持的无状态编码上试验，覆盖 GB18030 四字节字符、UTF-16 代理对、BOM 和字符边界；测试与收益证据不足时继续使用已有路径。

## 八、错误与结果契约

| 结果/错误 | 磁盘状态与下一步 |
| --- | --- |
| applied | 单文件提交并验证成功；返回修改数量、diff/patch、首个变化行。 |
| unchanged | 输出字节等于输入；不写盘、不更新时间戳。 |
| NOT_FOUND / AMBIGUOUS_MATCH | 提交前拒绝；给出真实候选或至少两个起点，要求补充唯一上下文。 |
| OVERLAPPING_EDITS / INVALID_INPUT | 提交前拒绝；指出冲突的编辑索引与修正方式。 |
| STALE_READ / STALE_PLAN | 提交前拒绝；提示重新读文件，不能自动覆盖。 |
| UNENCODABLE / UNSUPPORTED_FILE | 提交前拒绝；标明编码、不可表示码点或文件类型原因。 |
| VERIFY_FAILED / COMMIT_UNKNOWN | 可能已经写入或写后被外部修改；标明提交阶段与需重新读取，禁止盲目重试或回滚。 |

错误详情必须包含提交状态。工具报错不能一概声称“文件没有改动”。预览计算与必要差异准备在提交前完成，避免文件已写成功但纯展示步骤失败被误报为未执行。即使后续 UI 渲染出错，也应保留明确的 applied 状态。

## 九、任务分解与依赖

以下为一名熟悉 TypeScript 的工程师、配合代码评审的初步估算。工作量约 12–17 人日，约 3 周日历时间；不是固定交付承诺。源码与有限实测已用于缩小范围，Windows 文件系统验证、宿主兼容和实际语料仍可能调整估算。

| 任务 | 内容 | 工作量 | 依赖 |
| --- | --- | --- | --- |
| T01 | 冻结契约与基线 | 1–1.5 | 无 |
| T02 | 纯函数编辑计划 | 2–2.5 | T01 |
| T03 | 统一预览与执行 | 1–1.5 | T02 |
| T04 | 快照与观察版本 | 1–1.5 | T01、T02 |
| T05 | 统一提交与编码保护 | 2–2.5 | T02、T04 |
| T06 | 失败诊断 | 0.5–1 | T02 |
| T07 | 安全与集成回归 | 1.5–2 | T03、T04、T05、T06 |
| T08 | 性能与发布材料 | 1.5–2 | T07 |
| 缓冲 | 评审与修正 | 1–2 | 随阶段 |

### T01 冻结契约与基线

实施：固定本项目 SHA、lockfile 宿主与最新宿主；记录现有 64 项测试与探针；确定参数、错误、取消、文件支持范围和性能样本。

完成标准：输出兼容矩阵与特征测试；所有“现有/新增/未验证”有清晰标记。

### T02 纯函数编辑计划

实施：实现 exact 唯一查找、重叠命中检测、同快照批量、CRLF 映射、空替换和 unchanged；使用片段 join 构造结果。

完成标准：重复/交叠/后项依赖新文本均拒绝；单个失败不产生可提交计划。

### T03 统一预览与执行

实施：接入最薄 Pi 适配器；预览调用同一 planEdits；删除旧独立 matcher；参数准备与执行结果兼容。

完成标准：相同快照下预览与执行的接受/拒绝及输出一致。

### T04 快照与观察版本

实施：将模型可见读取与内部读取分离；每次计划持有 expectedRaw/版本；元数据不拼入正文；按会话隔离。

完成标准：预览不能刷新观察基线；旧计划不能通过内部重读变成新计划。

### T05 统一提交与编码保护

实施：复用编码闸门和 atomicReplace；明确队列责任、避免重复锁；计划版本复核、取消、写后状态及文件类型处理。

完成标准：未明确请求的编码、BOM、末尾换行保持不变；提交前校验失败不写盘；写后失败不会自动回滚或重复提交。

### T06 失败诊断

实施：稳定错误码、真实候选、输出预算；缩进与相近文本只做建议。

完成标准：错误能指导下一次精确修改，候选搜索不影响成功路径。

### T07 安全与集成回归

实施：补齐反例、字节断言、随机非重叠编辑、Windows 文件占用与并发注入；执行受支持宿主矩阵。

完成标准：冻结语料全部达到第十节安全门槛；Windows 失败结果可解释。

### T08 性能与发布材料

实施：同机 A/B、冷/热路径与 p50/p95；分析重复解码/预览成本；双语文档、变更说明和打包检查。

完成标准：安全门槛不降低；报告给出原始数据；npm run verify 与宿主冒烟通过。

并行安排：T04 可在 T02 契约固定后与 T03 并行；T06 不触碰提交层，可独立完成；T07 的样本准备从 T01 开始，最终集成验证等 T05 完成。operations.ts 由同一负责人维护，避免多人并行改写提交状态机。

## 十、验收测试与质量门槛

| 测试组 | 关键样例 | 必须结果 |
| --- | --- | --- |
| 精确定位 | 单处、重复块、aaa/aa 重叠命中、不同位置已有 newText。 | 只接受唯一目标；不猜第一处或已完成。 |
| 批量语义 | 相邻、重叠、嵌套、重复区间；后项 oldText 仅出现在前项 newText。 | 同快照定位；失败整批拒绝。 |
| 预览一致 | UTF-8、GBK；精确/仅缩进差异/引号差异；流式参数变化。 | 计划一致；旧预览不覆盖新结果。 |
| 编码与字节 | UTF-8 BOM、GBK、GB18030、UTF-16LE/BE；新增不可编码字符。 | 原编码与未编辑区域保持一致；错误零落盘。 |
| 边界 | CRLF/LF、无末尾换行、正文 U+FEFF、删除整份正文、孤立代理项。 | 规则明确，不隐式补换行或吞正文字符。 |
| 观察版本 | 模型读 A，外部改 B，预览重读，然后编辑；计划后外部修改。 | 内部读取不能清除 stale；拒绝旧计划。 |
| 提交与取消 | temp 写失败、替换前冲突、Windows 文件占用、提交后回读失败。 | 区分未写/已写/未知；不盲目回滚。 |
| 兼容边界 | 两个支持宿主版本；symlink、硬链接、只读；read/write/grep 联动。 | 支持范围可复现；不破坏编码工具既有行为。 |

发布门槛适用于冻结测试集：合法且无歧义的精确编辑 100% 通过；错误目标接受数为 0；预提交拒绝后目标字节不变；未覆盖区间字节一致；同快照预览与执行结果一致；取消和写后错误状态均准确。测试全部通过不代表对任意输入、任意文件系统绝对无风险。

属性测试生成合法编码文件与不交叠修改，对照独立参考结果检查正文与字节，避免只测试实现内部步骤。Windows 为发布必测环境，Linux 作为快速回归环境。无需运行模型即可验证绝大多数编辑安全属性；源文件是否实现正确电机控制逻辑，仍需工程编译、业务测试和代码评审。

## 十一、如何验证“又快又好”

### 11.1 本地引擎基准

已有性能测试可以复用为起点，但平均耗时不能替代新方案的完整基准。对照组使用冻结的原 enpin，同一 Pi 版本下比较旧/新实现；v1.4 与 v1.7 的差异单独列出。纯 Pi 只作为 UTF-8 参考，不把它较少的编码校验成本直接当作公平比较。  依据：[enpin 性能测试](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/test/perf/io-latency.test.ts)。

| 维度 | 建议固定取值或方法 |
| --- | --- |
| 文件与编辑量 | 10 KiB、100 KiB、1 MiB；1、5、20 处编辑。10 MiB 只做压力诊断，不作为首期常规目标。 |
| 编码与内容 | UTF-8、GBK、GB18030、UTF-16；中文 C 注释、宏、重复块、长行和非 ASCII 字符。 |
| 计时阶段 | 加载/解码、匹配规划、差异、编码校验、提交/回读分别记录；同时记录端到端工具耗时。 |
| 统计方式 | 预热后多批重复；报告 p50/p95、峰值 RSS、字节量与拒绝率；冷启动独立记录。 |
| 可复现条件 | 记录 CPU、系统、磁盘、Node、Pi、依赖锁与样本种子；Windows 本机和 Linux 分开报告。 |
| 初拟性能预算 | 安全门槛通过后，常用样本 p95 不比同校验基线恶化超过约 20%；T01 测量噪声后冻结阈值。 |

优化顺序：精确匹配避免全文模糊规范化；批量共享一次解析快照；参数完整后再生成预览；有界缓存减少重复解码；差异输出限量；最后考虑 Raw splice。保留提交前与提交后的必要磁盘读取，它们承担冲突检测和验证，不能为实现“只读一次”的口号删除。

### 11.2 模型任务效果

第二层基准使用经过脱敏的实际 C 编辑任务，建议先 20 个任务、同一模型/提示/仓库初始状态，每个配置重复 3 次。记录首次正确完成率、达到正确结果的工具轮数、总输入输出 Token 和总耗时；错误写入另计，不能用更高“接受率”掩盖。模型、参数及预算在实施阶段固定，本次未执行付费模型评测。

预计收益来自减少返工和统一行为，但不承诺加速倍数。若严格匹配在实际任务上显著增加往返，先改善 read 输出、工具说明和失败候选，再评估显式可控的恢复模式；不能直接放开任意空白或相似度替换。

## 十二、里程碑、迁移与停止条件

| 里程碑 | 完成物 | 进入下一阶段的条件 |
| --- | --- | --- |
| M0 基线冻结 | 版本矩阵、契约、特征测试、基准样本。 | 已知事实和设计假设分开。 |
| M1 共享编辑计划 | T02/T03/T04，预览与执行同源。 | 一致性、唯一性和 stale 用例通过。 |
| M2 完整提交链路 | T05/T06，编码保护与可修正错误。 | 故障注入不出现不可解释磁盘状态。 |
| M3 候选发布 | T07/T08，Windows 验证、性能数据与双语说明。 | 原有验证和新增发布门槛全部通过。 |

建议以小型 PR 分批交付：基线测试；纯计划；共享预览；快照/提交；诊断与性能。行为变更必须说明：自动模糊编辑可能变为拒绝并提示原文、重复候选处理更严格、观察版本检查增强。保留原生调用参数，不同时重构包名、配置格式或命令体系。

发布前执行仓库要求的 npm run verify，覆盖类型、测试与发布资源检查；用户可见行为变更同步英文/简体中文 README、CHANGELOG 和相关文档。任务到候选版本及可审查改动为止，是否合并与公开发布在实际执行阶段按用户授权处理。  依据：[enpin 项目约束](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/AGENTS.md)。

Raw splice、Hashline、输入 patch、多文件事务和自动缩进恢复只有在真实任务或剖析数据证明必要时另立任务。当前目标达成后停止继续扩建抽象层；有更多模块、更多编辑模式不作为成功指标。

## 附录 A：接口草案与评审清单

以下是职责草案，不是已实现 API；类型最终以 T01 契约为准。

```text
loadSnapshot(path, policy): Promise<FileSnapshot>
planEdits(snapshot, edits, policy): EditPlan | EditFailure
commitPlan(plan): Promise<CommitResult>

FileSnapshot = {
  path, rawBytes, text, encoding, bom, lineEndings,
  revision, configGeneration, identity, diagnostics
}
EditPlan = {
  snapshot, edits, replacements, nextText, status
}
CommitResult = {
  status, commitState, revision, diff, diagnostics
}
```

缓冲和计划在一次操作中视为只读；TypeScript readonly 不是运行时不可变保证，不能将可变 Buffer 暴露给会修改它的调用方。初版不必复制所有数据来追求形式上的不可变，重点是明确所有权与无副作用契约。

- 是否只有一个匹配实现？预览、执行与 diff 是否用同一计划？

- 内部读取是否会改变模型观察版本？计划是否持有自己的 expectedRaw？

- 精确匹配是否查第二个起点，包含重叠命中？多项是否始终基于原始快照？

- 有没有把编码警告、规范化文本或格式化内容当成源码写回？

- 失败发生在提交前还是提交后？工具结果是否明确？

- 队列是否覆盖所有本插件修改入口？有无非重入锁嵌套？

- 性能收益是否来自同等安全检查下的实测？是否修改了不必要的产品范围？

## 附录 B：验证记录与复现说明

既有验证命令：在冻结的 enpin 检出与 lockfile 依赖环境中，运行 tsc --noEmit，以及 vitest 的 test/host-integration.test.ts、test/edit-preview.test.ts、test/concurrency.test.ts、test/roundtrip.test.ts、test/regressions.test.ts。类型检查与 64 个测试通过。本次未把完整仓库 verify、Windows 或 Pi v1.7.0 完整宿主集成计为已验证。

3 个快照探针均使用临时 UTF-8 文件：初值为 external=1 与 target=1；外部进程将 external 改为 9；工具将 target 改为 2。分别比较没有内部重读、模拟预览重读、实际宿主 edit 三条路径。测试按当前行为断言，因此“通过”代表问题和边界被复现，不代表缺口已经修复。

另 2 个探针直接导入固定 Pi 当前源码的匹配函数：① aaa 中 aa 替为 XX，结果为 XXa；② 同行有全角字符串及 target，oldText 缺少行尾空格触发 fuzzy，结果修改 target 的同时将同行全角字符归一化，下一行保持原样。它们只验证匹配函数，不代替完整宿主运行。

Aider 验证仅抽取纯匹配函数，不运行其 Agent。重复出现的 SEARCH 行只改第一次；无换行的单行替换结果补了换行；统一缺失缩进得到恢复；非空白文本不同则失败。样例结论只用于选择借鉴范围，不推导整体编码能力或性能优劣。

## 附录 C：可复核来源与完整提交号

enpin：bed85e5367a7f6d502ac993d46571548e9ce4d63

Pi：cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf

Aider：5dc9490bb35f9729ef2c95d00a19ccd30c26339c

来源优先级：固定提交的官方源码与测试，其次官方说明；前文对话中尚未核实的功能描述不作为事实依据。网页工具未能展开的项目文件已通过只读本地检出核对，链接仍指向对应固定提交。

C1  [enpin 项目约束](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/AGENTS.md)

C2  [enpin 包与版本](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/package.json)

C3  [enpin 工具接入](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/index.ts)

C4  [enpin 文件操作](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/operations.ts)

C5  [enpin 编辑预览](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/edit-preview.ts)

C6  [enpin 编码转换](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/encoding/converter.ts)

C7  [enpin 编码决策](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/src/resolve.ts)

C8  [enpin 性能测试](https://github.com/ethan-blue/enpin/blob/bed85e5367a7f6d502ac993d46571548e9ce4d63/test/perf/io-latency.test.ts)

P1  [Pi 编辑工具](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/edit.ts)

P2  [Pi 匹配与差异计算](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/edit-diff.ts)

P3  [Pi 文件修改队列](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/coding-agent/src/core/tools/file-mutation-queue.ts)

A1  [Aider 编辑格式文档](https://aider.chat/docs/more/edit-formats.html)

A2  [Aider SEARCH/REPLACE 实现](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_coder.py)

A3  [Aider 编辑回归测试](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/tests/basic/test_editblock.py)

A4  [Aider unified diff 实现](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/udiff_coder.py)

N1  [Node.js 文件系统文档](https://nodejs.org/api/fs.html)

本报告中的架构、任务工期、错误码、性能预算和验收阈值均为设计建议。除第二节与附录 B 明确记载的检查外，其余实现和效果均待研发验证。
