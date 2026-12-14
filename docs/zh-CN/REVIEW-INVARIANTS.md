# 已验证不变量、模型检验与显式前提条件

本文档汇总安全与正确性测试套件所验证的核心不变量，并明确记录对抗评审中发现的显式前提条件。

## 1. 已验证不变量总览

| 领域 | 验证文件 | 核心不变量 |
| :--- | :--- | :--- |
| 跨进程协作锁 | `test/review-safety-locks.test.ts` | 两个真实 OS `enpin-mcp` 进程携带相同 `expectedVersion` 竞写同一 GBK 文件：严格 1 成功、1 返回 `STALE_VERSION`（`not_applied`），磁盘保持完整合法 GBK；锁超时返回 `LOCK_BUSY` 且不盲目抢锁；凭 token 释放；递归或逆序嵌套加锁触发 `LOCK_INVARIANT_FAILED`。 |
| 3 写入者状态机模型 | `test/review-concurrency-model.test.ts` | 穷举有限状态空间证明：无锁“检查再重命名”存在从 `v0` 双重提交的可达路径，而协作锁模型在全部调度路径上违例状态数为 **0**。 |
| 写/删文件安全 | `test/review-safety.test.ts` | 非普通文件（目录、符号链接、只读文件、POSIX FIFO）在落盘前被拒且不伪造撤销日志；`dev/ino` 外部替换（即使内容逐字节相同）与内容漂移均会被删除前复核拦截。 |
| MCP 协议契约 | `test/review-mcp-contract.test.ts` | 排队中的 `notifications/cancelled` 在写盘前中止排队写请求（`CANCELLED`、`not_applied`、零磁盘改动）；`initialize` 永不被取消；重复活跃 ID 返回 `-32600` 且不破坏原请求取消权；超过 64 成员的写 batch 有界拒绝且创建 0 个文件；超限通知零响应；预期拒写记录 0 条内部故障；`destructiveHint` 与写属性严格一致。 |
| 维护与撤销故障契约 | `test/review-maintenance-contract.test.ts`、`test/review-undo-contract.test.ts` | 所有预期拒绝均抛出结构化 `CharsetFault` / `UndoResult.fault`；批处理中途失败或取消明确报告 `applied: true, outcome: "uncertain", completedCount` 并保留未撤销日志；写后回读不一致报告 `ROLLBACK_FAILED`。 |
| 统一补丁解析器 | `test/review-patch-parser.test.ts` | 与真实 `git diff` / `git apply` 在类头部的 hunk 正文行（`--- `、`+++ `、`diff --git `、`@@`）上结果逐字一致；覆盖 4×4 行数组合；严格拒绝声明行数不符及畸形/溢出整数 hunk 头。 |
| 稀疏行索引与大纲 | `test/review-performance.test.ts` | 在 LF/CRLF、空行、代理对、孤立 `\r`、EOF 变体及 255/256/257/512 检查点边界上 span 逐字一致；正向与逆向全扫描满足线性扫描次数 O(N)，重复命中为 O(1)；300 个跨行 C 函数大纲跨检查点全部准确提取。 |
| 宿主安装器矩阵 | `test/review-setup.test.ts` | 64 组生成 JSON 配置完整保留未知字段与用户参数；拒绝畸形/远程条目；覆盖 Codex TOML 引号×LF/CRLF、多行 `args`、三引号字符串内伪节头、非法 TOML 语法拒绝、`CODEX_HOME` 与隔离 `homeDir` 优先级、指纹校验回滚；托管宿主路由规则（`~/.codex*/AGENTS.md`、`CLAUDE.md`、`GEMINI.md`）安装/幂等/符号链接保护/卸载/防篡改回滚/畸形标记拒绝及 `doctor` `hostRulesInstalled` 检查。 |
| 64 位身份、失效会话与无变更写 | `test/review-write-hardening.test.ts` | 704 对 53–63 位相邻 `(dev, ino)` 身份去重 + 拒绝不精确 `Number`；失效会话排队与重命名前拦截（`STALE_PLAN` 保留外部新内容）；子进程旧 `v0.1.11` 目录锁与新 `wx` 单文件锁互斥及 BigInt 释放校验；完整验证无变更写（`applied: false, changed: false`、保 `mtime`/`ino`、连续 36 次 0 撤销字节、空新文件仍正常创建）；6 文件并发 Pi 结果隔离与取消透传；真实 stdio MCP 无变更 `enpin_write` 与 `enpin_apply_patch`。 |
| 路由反例、多调用方回执与 CLI 门禁 | `test/review-routing-and-receipts.test.ts` | `evaluateEncodingRoute` 三态判定覆盖 4 KiB/64 KiB ASCII 前缀 + GBK 尾注释、跨 4096 字节 UTF-8 多字节字符、`0xC2 0xA9` 双重合法字节、GBK/CRLF 仓库纯 ASCII/空/新建文件、BOM/CRLF/混合换行、二进制/无法判定字节，以及 GBK 不可编码字符零 `?` 替换拒写；共享 MCP 的 `callerId` 读回执隔离与 `enpin_apply_patch` 逐文件 `expectedVersions`（含 `"absent"`）；`enpin check` 不可读路径失败关闭（`READ_FAILED`/`unchecked: true`）、`doctor` 的 AGY `.agents` 覆盖检测与三层 `protectionLayers`，以及只读 `hook-config` 模板输出。 |

## 2. 显式前提条件：分类缓冲区的不可变所有权（`src/encoding/fast-codec.ts`）

`fastExactRoundTrip` 通过 `WeakMap<Buffer, Set<string>>` 按 **Buffer 对象引用**缓存“不含 ICU 差异字节对”的判定结果，使后续 `fastDecodeDbcs` 可以直接调用 C++ ICU `TextDecoder` 而无需重复扫描。

- **反例说明**：如果调用方将一个合法 GBK `Buffer`（例如 `0xb5 0xe7`）传入 `fastExactRoundTrip` / `classifyBuffer` 后，又原地修改该 `Buffer` 使其包含 ICU 差异字节对（例如 `0xa6 0xd9`），后续 `fastDecodeDbcs` 会命中旧缓存并与 `iconv-lite` 解码结果产生分歧。
- **契约要求**：所有传入 `fastExactRoundTrip` / `classifyBuffer` / `decodeToUtf8` 的 `Buffer` 在分类后必须视为**不可变缓冲区**。`enpin` 内部所有路径均由 `readFile` / `Buffer.from` 分配独立缓冲区，绝不原地修改已分类的 `Buffer`。
