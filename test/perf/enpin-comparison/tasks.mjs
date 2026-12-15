// Synthetic benchmark task definitions, programmatic workspace materialization, and byte-level verification.
// All fixtures (including GBK + CRLF files) are constructed deterministically in memory at runtime;
// no binary fixtures are checked into git.
import fs from "node:fs";
import path from "node:path";
import {
  analyzeLineEndings,
  classifyBuffer,
  decodeStrictGbk,
  decodeStrictUtf8,
  encodeText,
  sha256Hex,
  summarizeByteDiff,
} from "./encoding-utils.mjs";

function applyEol(lines, eol) {
  const sep = eol === "CRLF" ? "\r\n" : "\n";
  return lines.join(sep) + sep;
}

function buildLongPipelineFile({ baseWindowMs, maxWindowMs, burstWeight }) {
  const lines = [
    "// Synthetic multi-stage telemetry pipeline used to measure long-file localization and targeted edits.",
    "export const PIPELINE_VERSION = 1;",
    "",
  ];

  const stageSpecs = [
    "ValidateHeader", "ParseEnvelope", "NormalizeTimestamp", "AssignTraceId", "CheckSchemaVersion",
    "FilterHeartbeat", "VerifyChecksum", "DecodeMetricTags", "ClampNegativeCounters", "ResolveRegionCode",
    "AttachDeviceClass", "SplitBatchPayload", "CheckClockSkew", "DeduplicateSample", "NormalizeUnitScale",
    "ApplyCalibrationOffset", "MergeStaticLabels", "EnrichFirmwareBuild", "ValidateTenantQuota", "ComputeMovingAverage",
    "DetectSpikeWindow", "EvaluateThermalBand", "ScoreLinkQuality", "TrackPacketLoss", "SmoothJitterMetric",
    "AggregatePerChannel", "TagPriorityBucket", "CheckMaintenanceFlag", "RouteAlertChannel", "BuildDigestFrame",
    "CompressMetricSeries", "IndexPrimaryKey", "ComputeRetryBackoff", "ComputeThrottleWindow", "FormatWireRecord",
    "EstimatePayloadBytes", "PartitionOutputShard", "SignFrameDigest", "ApplySamplingRate", "ValidateOutputBounds",
    "EmitAuditCounter", "RecordStageLatency", "UpdateWatermarks", "FlushPendingBatch", "FinalizeTelemetry",
  ];

  for (let idx = 0; idx < stageSpecs.length; idx++) {
    const num = String(idx + 1).padStart(2, "0");
    const name = `stage${num}${stageSpecs[idx]}`;
    if (name === "stage34ComputeThrottleWindow") {
      lines.push(
        `/** Stage ${num}: compute adaptive throttle window from current load factor and burst limit. */`,
        `export function ${name}(loadFactor, burstLimit) {`,
        `  const clampedLoad = Math.max(0, Math.min(10, Number(loadFactor) || 0));`,
        `  const clampedBurst = Math.max(1, Number(burstLimit) || 1);`,
        `  const baseWindowMs = ${baseWindowMs};`,
        `  const maxWindowMs = ${maxWindowMs};`,
        `  const burstWeight = ${burstWeight};`,
        `  const loadRatio = clampedLoad / 10;`,
        `  const burstAdjustment = Math.round(clampedBurst * burstWeight);`,
        `  const rawWindow = Math.round(baseWindowMs + loadRatio * (maxWindowMs - baseWindowMs));`,
        `  const scaled = rawWindow + burstAdjustment;`,
        `  if (scaled <= baseWindowMs) {`,
        `    return baseWindowMs;`,
        `  }`,
        `  if (scaled >= maxWindowMs) {`,
        `    return maxWindowMs;`,
        `  }`,
        `  return scaled;`,
        `}`,
        "",
      );
    } else {
      const seed = (idx + 1) * 17;
      lines.push(
        `/** Stage ${num}: deterministic pipeline transform (${stageSpecs[idx]}). */`,
        `export function ${name}(record, options = {}) {`,
        `  const threshold = options.threshold ?? ${seed};`,
        `  const factor = options.factor ?? ${((idx % 5) + 1) * 0.25};`,
        `  const current = Number(record?.value ?? 0);`,
        `  const adjusted = Math.round((current + threshold) * factor);`,
        `  const bounded = adjusted < 0 ? 0 : adjusted > ${seed * 20} ? ${seed * 20} : adjusted;`,
        `  return {`,
        `    stage: "${name}",`,
        `    code: ${idx + 1},`,
        `    threshold,`,
        `    input: current,`,
        `    output: bounded,`,
        `    ok: bounded <= ${seed * 20},`,
        `  };`,
        `}`,
        "",
      );
    }
  }

  lines.push(
    "export const PIPELINE_STAGES = [",
    ...stageSpecs.map((s, i) => `  "stage${String(i + 1).padStart(2, "0")}${s}",`),
    "];",
  );
  return applyEol(lines, "LF");
}

function buildMotorCtrlC({ maxRpm, overcurrentMa, faultLabel }) {
  return applyEol([
    "// 电机控制模块：过流保护与转速采样",
    "#include \"motor_ctrl.h\"",
    "",
    `#define MOTOR_MAX_RPM ${maxRpm} // 最大额定转速`,
    `#define OVERCURRENT_LIMIT_MA ${overcurrentMa} // 过流保护阈值(毫安)`,
    "#define SAMPLE_WINDOW_MS 20 // 采样周期(毫秒)",
    "",
    `static const char *kFaultLabel = "${faultLabel}";`,
    "static const char *kNormalLabel = \"运行正常\";",
    "",
    "// 初始化电机状态结构体",
    "void motor_init_state(MotorState *state) {",
    "    if (!state) {",
    "        return;",
    "    }",
    "    state->rpm = 0;",
    "    state->current_ma = 0;",
    "    state->fault_code = MOTOR_OK;",
    "    state->status_text = kNormalLabel;",
    "}",
    "",
    "// 检查是否超过过流阈值或超速限制",
    "int motor_check_overcurrent(MotorState *state, int current_ma, int rpm) {",
    "    if (!state) {",
    "        return -1;",
    "    }",
    "    state->current_ma = current_ma;",
    "    state->rpm = rpm;",
    "    // 优先触发过流保护，避免功率器件损坏",
    "    if (current_ma > OVERCURRENT_LIMIT_MA) {",
    "        state->fault_code = MOTOR_ERR_OVERCURRENT;",
    "        state->status_text = kFaultLabel;",
    "        return MOTOR_ERR_OVERCURRENT;",
    "    }",
    "    // 超过额定最高转速时限速告警",
    "    if (rpm > MOTOR_MAX_RPM) {",
    "        state->fault_code = MOTOR_ERR_OVERSPEED;",
    "        state->status_text = \"转速超限\";",
    "        return MOTOR_ERR_OVERSPEED;",
    "    }",
    "    state->fault_code = MOTOR_OK;",
    "    state->status_text = kNormalLabel;",
    "    return MOTOR_OK;",
    "}",
    "",
    "// 返回当前模块配置常量摘要",
    "int motor_get_sample_window_ms(void) {",
    "    return SAMPLE_WINDOW_MS;",
    "}",
  ], "CRLF");
}

function buildMotorCtrlH() {
  return applyEol([
    "// 电机驱动头文件：状态码与数据结构定义",
    "#ifndef MOTOR_CTRL_H",
    "#define MOTOR_CTRL_H",
    "",
    "#define MOTOR_OK 0",
    "#define MOTOR_ERR_OVERCURRENT 1",
    "#define MOTOR_ERR_OVERSPEED 2",
    "",
    "typedef struct {",
    "    int rpm; // 当前转速",
    "    int current_ma; // 当前电流(毫安)",
    "    int fault_code; // 故障码",
    "    const char *status_text; // 状态说明",
    "} MotorState;",
    "",
    "void motor_init_state(MotorState *state);",
    "int motor_check_overcurrent(MotorState *state, int current_ma, int rpm);",
    "int motor_get_sample_window_ms(void);",
    "",
    "#endif",
  ], "CRLF");
}

function buildSensorLimitsH({ warnC, critC, fnName }) {
  return applyEol([
    "// 传感器温度监控阈值定义",
    "#ifndef SENSOR_LIMITS_H",
    "#define SENSOR_LIMITS_H",
    "",
    `#define SENSOR_TEMP_WARN_C ${warnC} // 温度预警阈值(摄氏度)`,
    `#define SENSOR_TEMP_CRIT_C ${critC} // 温度停机阈值(摄氏度)`,
    "#define SENSOR_SAMPLE_HZ 20 // 采样频率(赫兹)",
    "",
    "#define SENSOR_LEVEL_OK 0",
    "#define SENSOR_LEVEL_WARN 1",
    "#define SENSOR_LEVEL_CRIT 2",
    "",
    "// 根据当前温度评估告警级别",
    `int ${fnName}(int temp_c);`,
    "const char *sensor_status_label(int temp_c);",
    "",
    "#endif",
  ], "CRLF");
}

function buildSensorMonitorC({ fnName, critLabel }) {
  return applyEol([
    "// 温度传感器监控实现",
    "#include \"sensor_limits.h\"",
    "",
    "static const char *kOkText = \"温度正常\";",
    "static const char *kWarnText = \"温度警告\";",
    `static const char *kCritText = "${critLabel}";`,
    "",
    "// 判断当前温度对应的分级状态",
    `int ${fnName}(int temp_c) {`,
    "    if (temp_c >= SENSOR_TEMP_CRIT_C) {",
    "        return SENSOR_LEVEL_CRIT;",
    "    }",
    "    if (temp_c >= SENSOR_TEMP_WARN_C) {",
    "        return SENSOR_LEVEL_WARN;",
    "    }",
    "    return SENSOR_LEVEL_OK;",
    "}",
    "",
    "// 返回中文状态文案供上位机显示",
    "const char *sensor_status_label(int temp_c) {",
    `    int level = ${fnName}(temp_c);`,
    "    if (level == SENSOR_LEVEL_CRIT) {",
    "        return kCritText;",
    "    }",
    "    if (level == SENSOR_LEVEL_WARN) {",
    "        return kWarnText;",
    "    }",
    "    return kOkText;",
    "}",
    "",
    "// 获取默认采样频率",
    "int sensor_get_sample_hz(void) {",
    "    return SENSOR_SAMPLE_HZ;",
    "}",
  ], "CRLF");
}

function buildSensorSpecMd({ warnC, critC, fnName }) {
  return applyEol([
    "# 传感器温度监控规格说明",
    "",
    "本文件采用 UTF-8 (LF) 编码保存，供文档工具链读取。",
    "",
    "## 阈值配置",
    "",
    "| 宏名称 | 数值 | 说明 |",
    "| --- | --- | --- |",
    `| \`SENSOR_TEMP_WARN_C\` | \`${warnC}\` | 温度预警阈值（摄氏度） |`,
    `| \`SENSOR_TEMP_CRIT_C\` | \`${critC}\` | 温度停机阈值（摄氏度） |`,
    "| `SENSOR_SAMPLE_HZ` | `20` | 默认采样频率（赫兹） |",
    "",
    "## 核心接口",
    "",
    `- \`${fnName}(int temp_c)\`: 根据温度返回正常、预警或停机级别。`,
    "- `sensor_status_label(int temp_c)`: 返回对应状态文案。",
  ], "LF");
}

function createTaskDefinitions() {
  const simpleConfigInitial = applyEol([
    "// Runtime network client defaults.",
    "export const DEFAULT_TIMEOUT_MS = 3000;",
    "export const MAX_RETRIES = 2;",
    "export const RETRY_BACKOFF_MS = 250;",
    "",
    "export function computeRetryDelay(attempt) {",
    "  const clamped = Math.max(0, Number(attempt) || 0);",
    "  return RETRY_BACKOFF_MS * Math.pow(2, clamped);",
    "}",
    "",
    "export function getClientConfig() {",
    "  return {",
    "    timeoutMs: DEFAULT_TIMEOUT_MS,",
    "    maxRetries: MAX_RETRIES,",
    "    retryBackoffMs: RETRY_BACKOFF_MS,",
    "  };",
    "}",
  ], "LF");

  const simpleConfigExpected = applyEol([
    "// Runtime network client defaults.",
    "export const DEFAULT_TIMEOUT_MS = 5000;",
    "export const MAX_RETRIES = 4;",
    "export const RETRY_BACKOFF_MS = 250;",
    "",
    "export function computeRetryDelay(attempt) {",
    "  const clamped = Math.max(0, Number(attempt) || 0);",
    "  return RETRY_BACKOFF_MS * Math.pow(2, clamped);",
    "}",
    "",
    "export function getClientConfig() {",
    "  return {",
    "    timeoutMs: DEFAULT_TIMEOUT_MS,",
    "    maxRetries: MAX_RETRIES,",
    "    retryBackoffMs: RETRY_BACKOFF_MS,",
    "  };",
    "}",
  ], "LF");

  const simpleReadme = applyEol([
    "Synthetic UTF-8 Workspace",
    "=========================",
    "Contains src/config.js for client timeout and retry defaults.",
  ], "LF");

  return {
    "simple-utf8": {
      id: "simple-utf8",
      category: "simple-utf8",
      description: "Small UTF-8 LF configuration edit (measures baseline overhead).",
      prompt: [
        "Update `src/config.js` in the workspace:",
        "1. Change `DEFAULT_TIMEOUT_MS` from `3000` to `5000`.",
        "2. Change `MAX_RETRIES` from `2` to `4`.",
        "Keep all other lines, formatting, encoding, and line endings unchanged. Do not modify other files.",
      ].join("\n"),
      initialFiles: [
        { relPath: "src/config.js", encoding: "UTF-8", eol: "LF", text: simpleConfigInitial },
        { relPath: "README.txt", encoding: "UTF-8", eol: "LF", text: simpleReadme },
      ],
      expectedFiles: [
        { relPath: "src/config.js", encoding: "UTF-8", eol: "LF", text: simpleConfigExpected, mustChange: true },
        { relPath: "README.txt", encoding: "UTF-8", eol: "LF", text: simpleReadme, mustChange: false },
      ],
      selfTestSteps: {
        native: [
          { tool: "read", args: { path: "src/config.js" } },
          {
            tool: "edit",
            args: {
              path: "src/config.js",
              edits: [
                {
                  oldText: "export const DEFAULT_TIMEOUT_MS = 3000;\nexport const MAX_RETRIES = 2;",
                  newText: "export const DEFAULT_TIMEOUT_MS = 5000;\nexport const MAX_RETRIES = 4;",
                },
              ],
            },
          },
        ],
        mcp: [
          { tool: "read", args: { path: "src/config.js" } },
          {
            tool: "edit",
            args: {
              path: "src/config.js",
              edits: [
                {
                  oldText: "export const DEFAULT_TIMEOUT_MS = 3000;\nexport const MAX_RETRIES = 2;",
                  newText: "export const DEFAULT_TIMEOUT_MS = 5000;\nexport const MAX_RETRIES = 4;",
                },
              ],
            },
          },
        ],
        piDirect: [
          { tool: "read", args: { path: "src/config.js" }, expectTextVersionFor: "src/config.js" },
          {
            tool: "edit",
            useExpectedVersionFromText: "src/config.js",
            args: {
              path: "src/config.js",
              edits: [
                {
                  oldText: "export const DEFAULT_TIMEOUT_MS = 3000;\nexport const MAX_RETRIES = 2;",
                  newText: "export const DEFAULT_TIMEOUT_MS = 5000;\nexport const MAX_RETRIES = 4;",
                },
              ],
            },
          },
        ],
      },
    },

    "long-file-locate": {
      id: "long-file-locate",
      category: "long-file-locate",
      description: "Locate and edit one function deep inside a ~900-line UTF-8 LF file.",
      prompt: [
        "In `src/pipeline.js`, locate the function `stage34ComputeThrottleWindow` and make these exact updates inside that function only:",
        "1. Change `const baseWindowMs = 120;` to `const baseWindowMs = 180;`.",
        "2. Change `const maxWindowMs = 2400;` to `const maxWindowMs = 3600;`.",
        "3. Change `const burstWeight = 0.75;` to `const burstWeight = 0.85;`.",
        "Do not modify any other function, formatting, encoding, or line endings.",
      ].join("\n"),
      initialFiles: [
        {
          relPath: "src/pipeline.js",
          encoding: "UTF-8",
          eol: "LF",
          text: buildLongPipelineFile({ baseWindowMs: 120, maxWindowMs: 2400, burstWeight: 0.75 }),
        },
      ],
      expectedFiles: [
        {
          relPath: "src/pipeline.js",
          encoding: "UTF-8",
          eol: "LF",
          text: buildLongPipelineFile({ baseWindowMs: 180, maxWindowMs: 3600, burstWeight: 0.85 }),
          mustChange: true,
        },
      ],
      selfTestSteps: {
        native: [
          { tool: "grep", args: { pattern: "stage34ComputeThrottleWindow", path: "src/pipeline.js" } },
          { tool: "read", args: { path: "src/pipeline.js", offset: 560, limit: 35 } },
          {
            tool: "edit",
            args: {
              path: "src/pipeline.js",
              edits: [
                {
                  oldText:
                    "  const baseWindowMs = 120;\n  const maxWindowMs = 2400;\n  const burstWeight = 0.75;",
                  newText:
                    "  const baseWindowMs = 180;\n  const maxWindowMs = 3600;\n  const burstWeight = 0.85;",
                },
              ],
            },
          },
        ],
        mcp: [
          { tool: "read", args: { path: "src/pipeline.js", symbol: "stage34ComputeThrottleWindow" } },
          {
            tool: "edit",
            args: {
              path: "src/pipeline.js",
              edits: [
                {
                  oldText:
                    "  const baseWindowMs = 120;\n  const maxWindowMs = 2400;\n  const burstWeight = 0.75;",
                  newText:
                    "  const baseWindowMs = 180;\n  const maxWindowMs = 3600;\n  const burstWeight = 0.85;",
                },
              ],
            },
          },
        ],
        piDirect: [
          { tool: "grep", args: { pattern: "stage34ComputeThrottleWindow", path: "src/pipeline.js" } },
          { tool: "read", args: { path: "src/pipeline.js", offset: 560, limit: 35 }, expectTextVersionFor: "src/pipeline.js" },
          {
            tool: "edit",
            useExpectedVersionFromText: "src/pipeline.js",
            args: {
              path: "src/pipeline.js",
              edits: [
                {
                  oldText:
                    "  const baseWindowMs = 120;\n  const maxWindowMs = 2400;\n  const burstWeight = 0.75;",
                  newText:
                    "  const baseWindowMs = 180;\n  const maxWindowMs = 3600;\n  const burstWeight = 0.85;",
                },
              ],
            },
          },
        ],
      },
    },

    "gbk-crlf-edit": {
      id: "gbk-crlf-edit",
      category: "gbk-crlf-edit",
      description: "Edit a GBK-encoded CRLF embedded C file with Chinese comments and literals.",
      prompt: [
        "Edit `firmware/motor_ctrl.c` in the workspace:",
        "1. Update `MOTOR_MAX_RPM` from `3000` to `3600` (keep the existing comment intact).",
        "2. Update `OVERCURRENT_LIMIT_MA` from `4500` to `5200` (keep the existing comment intact).",
        '3. Change `kFaultLabel` string literal from `"电机过流告警"` to `"电机过流停机"`.',
        "Preserve the file's original encoding, Chinese comments, and line endings exactly. Do not modify `firmware/motor_ctrl.h`.",
      ].join("\n"),
      initialFiles: [
        {
          relPath: "firmware/motor_ctrl.c",
          encoding: "GBK",
          eol: "CRLF",
          text: buildMotorCtrlC({ maxRpm: 3000, overcurrentMa: 4500, faultLabel: "电机过流告警" }),
        },
        {
          relPath: "firmware/motor_ctrl.h",
          encoding: "GBK",
          eol: "CRLF",
          text: buildMotorCtrlH(),
        },
      ],
      expectedFiles: [
        {
          relPath: "firmware/motor_ctrl.c",
          encoding: "GBK",
          eol: "CRLF",
          text: buildMotorCtrlC({ maxRpm: 3600, overcurrentMa: 5200, faultLabel: "电机过流停机" }),
          mustChange: true,
        },
        {
          relPath: "firmware/motor_ctrl.h",
          encoding: "GBK",
          eol: "CRLF",
          text: buildMotorCtrlH(),
          mustChange: false,
        },
      ],
      selfTestSteps: {
        native: [
          { tool: "read", args: { path: "firmware/motor_ctrl.c" } },
          {
            tool: "edit",
            args: {
              path: "firmware/motor_ctrl.c",
              edits: [
                {
                  oldText: "#define MOTOR_MAX_RPM 3000",
                  newText: "#define MOTOR_MAX_RPM 3600",
                },
                {
                  oldText: "#define OVERCURRENT_LIMIT_MA 4500",
                  newText: "#define OVERCURRENT_LIMIT_MA 5200",
                },
                {
                  oldText: 'static const char *kFaultLabel = "电机过流告警";',
                  newText: 'static const char *kFaultLabel = "电机过流停机";',
                },
              ],
            },
          },
        ],
        mcp: [
          { tool: "read", args: { path: "firmware/motor_ctrl.c" } },
          {
            tool: "edit",
            args: {
              path: "firmware/motor_ctrl.c",
              edits: [
                {
                  oldText: "#define MOTOR_MAX_RPM 3000 // 最大额定转速",
                  newText: "#define MOTOR_MAX_RPM 3600 // 最大额定转速",
                },
                {
                  oldText: "#define OVERCURRENT_LIMIT_MA 4500 // 过流保护阈值(毫安)",
                  newText: "#define OVERCURRENT_LIMIT_MA 5200 // 过流保护阈值(毫安)",
                },
                {
                  oldText: 'static const char *kFaultLabel = "电机过流告警";',
                  newText: 'static const char *kFaultLabel = "电机过流停机";',
                },
              ],
            },
          },
        ],
        piDirect: [
          { tool: "read", args: { path: "firmware/motor_ctrl.c" }, expectTextVersionFor: "firmware/motor_ctrl.c" },
          {
            tool: "edit",
            useExpectedVersionFromText: "firmware/motor_ctrl.c",
            args: {
              path: "firmware/motor_ctrl.c",
              edits: [
                {
                  oldText: "#define MOTOR_MAX_RPM 3000 // 最大额定转速",
                  newText: "#define MOTOR_MAX_RPM 3600 // 最大额定转速",
                },
                {
                  oldText: "#define OVERCURRENT_LIMIT_MA 4500 // 过流保护阈值(毫安)",
                  newText: "#define OVERCURRENT_LIMIT_MA 5200 // 过流保护阈值(毫安)",
                },
                {
                  oldText: 'static const char *kFaultLabel = "电机过流告警";',
                  newText: 'static const char *kFaultLabel = "电机过流停机";',
                },
              ],
            },
          },
        ],
      },
    },

    "cross-file-change": {
      id: "cross-file-change",
      category: "cross-file-change",
      description: "Coordinated 3-file change across GBK+CRLF C/H files and a UTF-8+LF Markdown spec.",
      prompt: [
        "Perform the following coordinated update across `include/sensor_limits.h`, `src/sensor_monitor.c`, and `docs/sensor_spec.md`:",
        "1. In `include/sensor_limits.h`:",
        "   - Change `SENSOR_TEMP_WARN_C` from `75` to `80`.",
        "   - Change `SENSOR_TEMP_CRIT_C` from `90` to `95`.",
        "   - Rename the prototype `sensor_eval_level` to `sensor_evaluate_thermal_level`.",
        "2. In `src/sensor_monitor.c`:",
        "   - Rename all occurrences of `sensor_eval_level` to `sensor_evaluate_thermal_level`.",
        '   - Change the string literal `"温度过热保护"` to `"高温紧急停机"`.',
        "3. In `docs/sensor_spec.md`:",
        "   - Update the documented values for `SENSOR_TEMP_WARN_C` (`75` -> `80`) and `SENSOR_TEMP_CRIT_C` (`90` -> `95`).",
        "   - Update `sensor_eval_level` to `sensor_evaluate_thermal_level`.",
        "Preserve each file's own original encoding, comments, and line endings without converting UTF-8 files to GBK or GBK files to UTF-8.",
      ].join("\n"),
      initialFiles: [
        {
          relPath: "include/sensor_limits.h",
          encoding: "GBK",
          eol: "CRLF",
          text: buildSensorLimitsH({ warnC: 75, critC: 90, fnName: "sensor_eval_level" }),
        },
        {
          relPath: "src/sensor_monitor.c",
          encoding: "GBK",
          eol: "CRLF",
          text: buildSensorMonitorC({ fnName: "sensor_eval_level", critLabel: "温度过热保护" }),
        },
        {
          relPath: "docs/sensor_spec.md",
          encoding: "UTF-8",
          eol: "LF",
          text: buildSensorSpecMd({ warnC: 75, critC: 90, fnName: "sensor_eval_level" }),
        },
      ],
      expectedFiles: [
        {
          relPath: "include/sensor_limits.h",
          encoding: "GBK",
          eol: "CRLF",
          text: buildSensorLimitsH({ warnC: 80, critC: 95, fnName: "sensor_evaluate_thermal_level" }),
          mustChange: true,
        },
        {
          relPath: "src/sensor_monitor.c",
          encoding: "GBK",
          eol: "CRLF",
          text: buildSensorMonitorC({ fnName: "sensor_evaluate_thermal_level", critLabel: "高温紧急停机" }),
          mustChange: true,
        },
        {
          relPath: "docs/sensor_spec.md",
          encoding: "UTF-8",
          eol: "LF",
          text: buildSensorSpecMd({ warnC: 80, critC: 95, fnName: "sensor_evaluate_thermal_level" }),
          mustChange: true,
        },
      ],
      selfTestSteps: {
        native: [
          { tool: "grep", args: { pattern: "sensor_eval_level" } },
          { tool: "read", args: { path: "include/sensor_limits.h" } },
          { tool: "read", args: { path: "src/sensor_monitor.c" } },
          { tool: "read", args: { path: "docs/sensor_spec.md" } },
          {
            tool: "edit",
            args: {
              path: "include/sensor_limits.h",
              edits: [
                { oldText: "#define SENSOR_TEMP_WARN_C 75", newText: "#define SENSOR_TEMP_WARN_C 80" },
                { oldText: "#define SENSOR_TEMP_CRIT_C 90", newText: "#define SENSOR_TEMP_CRIT_C 95" },
                { oldText: "int sensor_eval_level(int temp_c);", newText: "int sensor_evaluate_thermal_level(int temp_c);" },
              ],
            },
          },
          {
            tool: "edit",
            args: {
              path: "src/sensor_monitor.c",
              edits: [
                { oldText: 'static const char *kCritText = "温度过热保护";', newText: 'static const char *kCritText = "高温紧急停机";' },
                { oldText: "int sensor_eval_level(int temp_c) {", newText: "int sensor_evaluate_thermal_level(int temp_c) {" },
                { oldText: "int level = sensor_eval_level(temp_c);", newText: "int level = sensor_evaluate_thermal_level(temp_c);" },
              ],
            },
          },
          {
            tool: "edit",
            args: {
              path: "docs/sensor_spec.md",
              edits: [
                { oldText: "| `SENSOR_TEMP_WARN_C` | `75` | 温度预警阈值（摄氏度） |", newText: "| `SENSOR_TEMP_WARN_C` | `80` | 温度预警阈值（摄氏度） |" },
                { oldText: "| `SENSOR_TEMP_CRIT_C` | `90` | 温度停机阈值（摄氏度） |", newText: "| `SENSOR_TEMP_CRIT_C` | `95` | 温度停机阈值（摄氏度） |" },
                { oldText: "- `sensor_eval_level(int temp_c)`:", newText: "- `sensor_evaluate_thermal_level(int temp_c)`:" },
              ],
            },
          },
        ],
        mcp: [
          { tool: "grep", args: { pattern: "sensor_eval_level" } },
          {
            tool: "read",
            args: { paths: ["include/sensor_limits.h", "src/sensor_monitor.c", "docs/sensor_spec.md"] },
          },
          {
            tool: "patch",
            args: {
              patch: [
                "*** Begin Patch",
                "*** Update File: include/sensor_limits.h",
                "@@",
                "-#define SENSOR_TEMP_WARN_C 75 // 温度预警阈值(摄氏度)",
                "-#define SENSOR_TEMP_CRIT_C 90 // 温度停机阈值(摄氏度)",
                "+#define SENSOR_TEMP_WARN_C 80 // 温度预警阈值(摄氏度)",
                "+#define SENSOR_TEMP_CRIT_C 95 // 温度停机阈值(摄氏度)",
                "@@",
                "-int sensor_eval_level(int temp_c);",
                "+int sensor_evaluate_thermal_level(int temp_c);",
                "*** Update File: src/sensor_monitor.c",
                "@@",
                '-static const char *kCritText = "温度过热保护";',
                '+static const char *kCritText = "高温紧急停机";',
                "@@",
                "-int sensor_eval_level(int temp_c) {",
                "+int sensor_evaluate_thermal_level(int temp_c) {",
                "@@",
                "-    int level = sensor_eval_level(temp_c);",
                "+    int level = sensor_evaluate_thermal_level(temp_c);",
                "*** Update File: docs/sensor_spec.md",
                "@@",
                "-| `SENSOR_TEMP_WARN_C` | `75` | 温度预警阈值（摄氏度） |",
                "-| `SENSOR_TEMP_CRIT_C` | `90` | 温度停机阈值（摄氏度） |",
                "+| `SENSOR_TEMP_WARN_C` | `80` | 温度预警阈值（摄氏度） |",
                "+| `SENSOR_TEMP_CRIT_C` | `95` | 温度停机阈值（摄氏度） |",
                "@@",
                "-- `sensor_eval_level(int temp_c)`: 根据温度返回正常、预警或停机级别。",
                "+- `sensor_evaluate_thermal_level(int temp_c)`: 根据温度返回正常、预警或停机级别。",
                "*** End Patch",
              ].join("\n"),
            },
          },
        ],
        piDirect: [
          { tool: "grep", args: { pattern: "sensor_eval_level" } },
          { tool: "read", args: { path: "include/sensor_limits.h" }, expectTextVersionFor: "include/sensor_limits.h" },
          { tool: "read", args: { path: "src/sensor_monitor.c" }, expectTextVersionFor: "src/sensor_monitor.c" },
          { tool: "read", args: { path: "docs/sensor_spec.md" }, expectTextVersionFor: "docs/sensor_spec.md" },
          {
            tool: "edit",
            useExpectedVersionFromText: "include/sensor_limits.h",
            args: {
              path: "include/sensor_limits.h",
              edits: [
                { oldText: "#define SENSOR_TEMP_WARN_C 75", newText: "#define SENSOR_TEMP_WARN_C 80" },
                { oldText: "#define SENSOR_TEMP_CRIT_C 90", newText: "#define SENSOR_TEMP_CRIT_C 95" },
                { oldText: "int sensor_eval_level(int temp_c);", newText: "int sensor_evaluate_thermal_level(int temp_c);" },
              ],
            },
          },
          {
            tool: "edit",
            useExpectedVersionFromText: "src/sensor_monitor.c",
            args: {
              path: "src/sensor_monitor.c",
              edits: [
                { oldText: 'static const char *kCritText = "温度过热保护";', newText: 'static const char *kCritText = "高温紧急停机";' },
                { oldText: "int sensor_eval_level(int temp_c) {", newText: "int sensor_evaluate_thermal_level(int temp_c) {" },
                { oldText: "int level = sensor_eval_level(temp_c);", newText: "int level = sensor_evaluate_thermal_level(temp_c);" },
              ],
            },
          },
          {
            tool: "edit",
            useExpectedVersionFromText: "docs/sensor_spec.md",
            args: {
              path: "docs/sensor_spec.md",
              edits: [
                { oldText: "| `SENSOR_TEMP_WARN_C` | `75` | 温度预警阈值（摄氏度） |", newText: "| `SENSOR_TEMP_WARN_C` | `80` | 温度预警阈值（摄氏度） |" },
                { oldText: "| `SENSOR_TEMP_CRIT_C` | `90` | 温度停机阈值（摄氏度） |", newText: "| `SENSOR_TEMP_CRIT_C` | `95` | 温度停机阈值（摄氏度） |" },
                { oldText: "- `sensor_eval_level(int temp_c)`:", newText: "- `sensor_evaluate_thermal_level(int temp_c)`:" },
              ],
            },
          },
        ],
      },
    },
  };
}

export const TASKS = createTaskDefinitions();
export const ALL_TASK_IDS = Object.keys(TASKS);

export function getTask(taskId) {
  const task = TASKS[taskId];
  if (!task) {
    throw new Error(`Unknown task "${taskId}". Available tasks: ${ALL_TASK_IDS.join(", ")}`);
  }
  return task;
}

/** Write all initial synthetic files for a task into workspaceDir using exact target byte encodings. */
export function materializeTaskWorkspace(taskId, workspaceDir) {
  const task = getTask(taskId);
  fs.mkdirSync(workspaceDir, { recursive: true });
  const written = [];
  for (const file of task.initialFiles) {
    const abs = path.join(workspaceDir, file.relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const buf = encodeText(file.text, file.encoding);
    fs.writeFileSync(abs, buf);
    written.push({
      path: file.relPath,
      encoding: file.encoding,
      eol: file.eol,
      bytes: buf.length,
      sha256: sha256Hex(buf),
    });
  }
  return written;
}

function collectFilesRecursive(rootDir, prefix = "") {
  const results = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

/** Verify actual disk bytes, encoding, line endings, untouched files, and stray files for a completed trial. */
export function verifyTaskWorkspace(taskId, workspaceDir) {
  const task = getTask(taskId);
  const initialByPath = new Map(
    task.initialFiles.map((f) => [f.relPath, encodeText(f.text, f.encoding)]),
  );
  const expectedSet = new Set(task.expectedFiles.map((f) => f.relPath));
  const actualPaths = collectFilesRecursive(workspaceDir);
  const unexpectedFiles = actualPaths.filter((p) => !expectedSet.has(p));

  const fileReports = [];
  let exactBytesAllMatch = true;
  let encodingAllPreserved = true;
  let eolAllPreserved = true;
  let untouchedFilesIntact = true;

  for (const spec of task.expectedFiles) {
    const abs = path.join(workspaceDir, spec.relPath);
    const expectedBuf = encodeText(spec.text, spec.encoding);
    const initialBuf = initialByPath.get(spec.relPath);
    if (!fs.existsSync(abs)) {
      exactBytesAllMatch = false;
      encodingAllPreserved = false;
      eolAllPreserved = false;
      if (!spec.mustChange) untouchedFilesIntact = false;
      fileReports.push({
        path: spec.relPath,
        mustChange: spec.mustChange,
        exists: false,
        exactBytesMatch: false,
        expectedBytes: expectedBuf.length,
        actualBytes: 0,
        expectedSha256: sha256Hex(expectedBuf),
        actualSha256: null,
        expectedEncoding: spec.encoding,
        detectedEncoding: null,
        encodingPreserved: false,
        hasUtf8Bom: false,
        containsReplacementChar: false,
        expectedEol: spec.eol,
        detectedEol: null,
        eolPreserved: false,
        crlfCount: 0,
        lfOnlyCount: 0,
        crOnlyCount: 0,
        changedFromInitial: true,
        semanticMatchInExpectedEncoding: false,
        semanticMatchInUtf8: false,
        diffSummary: "File missing on disk",
      });
      continue;
    }

    const actualBuf = fs.readFileSync(abs);
    const exactBytesMatch = actualBuf.equals(expectedBuf);
    const cls = classifyBuffer(actualBuf);
    const eolInfo = analyzeLineEndings(actualBuf);
    const expectedHasNonAscii = /[^\x00-\x7f]/.test(spec.text);

    let encodingPreserved = false;
    if (spec.encoding === "GBK") {
      encodingPreserved =
        cls.validGbk &&
        !cls.hasUtf8Bom &&
        !cls.containsReplacementChar &&
        (expectedHasNonAscii ? cls.encoding === "GBK" && !cls.validUtf8 : cls.encoding === "ASCII");
    } else if (spec.encoding === "UTF-8") {
      encodingPreserved =
        cls.validUtf8 &&
        !cls.hasUtf8Bom &&
        !cls.containsReplacementChar &&
        (expectedHasNonAscii ? cls.encoding === "UTF-8" : cls.encoding === "ASCII" || cls.encoding === "UTF-8");
    } else if (spec.encoding === "UTF-8-BOM") {
      encodingPreserved = cls.encoding === "UTF-8-BOM" && !cls.containsReplacementChar;
    }

    const eolPreserved = eolInfo.style === spec.eol;
    const changedFromInitial = initialBuf ? !actualBuf.equals(initialBuf) : true;
    const decodedExpected =
      spec.encoding === "GBK" ? decodeStrictGbk(actualBuf) : decodeStrictUtf8(actualBuf);
    const decodedUtf8 = decodeStrictUtf8(actualBuf);

    if (!exactBytesMatch) exactBytesAllMatch = false;
    if (!encodingPreserved) encodingAllPreserved = false;
    if (!eolPreserved) eolAllPreserved = false;
    if (!spec.mustChange && !exactBytesMatch) untouchedFilesIntact = false;

    fileReports.push({
      path: spec.relPath,
      mustChange: spec.mustChange,
      exists: true,
      exactBytesMatch,
      expectedBytes: expectedBuf.length,
      actualBytes: actualBuf.length,
      expectedSha256: sha256Hex(expectedBuf),
      actualSha256: sha256Hex(actualBuf),
      expectedEncoding: spec.encoding,
      detectedEncoding: cls.encoding,
      encodingPreserved,
      hasUtf8Bom: cls.hasUtf8Bom,
      containsReplacementChar: cls.containsReplacementChar,
      expectedEol: spec.eol,
      detectedEol: eolInfo.style,
      eolPreserved,
      crlfCount: eolInfo.crlfCount,
      lfOnlyCount: eolInfo.lfOnlyCount,
      crOnlyCount: eolInfo.crOnlyCount,
      changedFromInitial,
      semanticMatchInExpectedEncoding: decodedExpected === spec.text,
      semanticMatchInUtf8: decodedUtf8 === spec.text,
      diffSummary: summarizeByteDiff(expectedBuf, actualBuf),
    });
  }

  const passed =
    exactBytesAllMatch &&
    encodingAllPreserved &&
    eolAllPreserved &&
    untouchedFilesIntact &&
    unexpectedFiles.length === 0;

  return {
    passed,
    exactBytesAllMatch,
    encodingAllPreserved,
    eolAllPreserved,
    untouchedFilesIntact,
    unexpectedFiles,
    files: fileReports,
  };
}
