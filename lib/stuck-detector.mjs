/**
 * P1 —— 轮询免疫的两阶段死循环检测器（提炼自 OpenHands V1 SDK `StuckDetector`，并修复其 Issue #7082 异步轮询误杀与 #6104 盲区）。
 *
 * 四类检测模式 + 两阶段升级（Stage 1: Nudge 注入劝阻提示 -> Stage 2: Circuit-Break 短路熔断）：
 *   1. repeating_action_error       —— 同一 (tool, argsHash, errorCode) 连续失败：第 3 次附加劝阻告警，第 4 次直接短路熔断；
 *   2. repeating_action_observation —— 同一 (tool, argsHash) 连续返回完全相同的无进展 resultDigest：第 4 次劝阻，第 5 次熔断；
 *   3. alternating_oscillation      —— A -> B -> A -> B -> A -> B 6 步双工具往复死锁且状态无推进：第 6 步劝阻，第 8 步熔断；
 *   4. rapid_same_tool_error_storm  —— 同一工具连续报错 5 次（即使盲猜微调参数）：第 5 次劝阻，第 6 次熔断。
 *
 * 异步轮询免疫机制（解决 OpenHands #7082）：
 *   · 对 build_status / hang_status / capture_status / toolchain_job / harness_trial / ui_observe 等轮询工具，
 *     只要 progressToken（字节数、已处理文件数、状态、时间戳推进）发生变化，重复计数立即归零；
 *   · 当任务处于明确 `inProgress === true`（running / queued / stoppedBy=budget）时，允许更高静默轮询上限（默认 12 次劝阻、20 次熔断），绝不误杀正常编译或转储分析。
 *   · 冷却自动恢复（对齐 OpenHands `mark_resumed`）：超过 `resetAfterMs`（默认 60s，如用户介入后的新回合）自动清空历史阻塞态。
 */

const DEFAULT_POLLING_TOOLS = new Set([
  "build_status",
  "build_errors",
  "hang_status",
  "hang_packs",
  "capture_status",
  "capture_query",
  "toolchain_job",
  "toolchain_status",
  "harness_trial",
  "ui_status",
  "ui_state",
  "ui_observe",
  "dev_status",
  "memory_status",
]);

function appendNudgeToMcpResult(result, warningText, meta) {
  if (!result || typeof result !== "object") return result;
  const noteBlock = {
    type: "text",
    text: `\n[stuck-detector:nudge] ⚠ ${warningText}`,
  };
  const next = { ...result };
  if (Array.isArray(next.content)) {
    // 若首块是 JSON 文本，保持首块仍为合法 JSON（不破坏 JSON.parse 调用方），将劝阻提示作为第二块 content 或 structured 附加字段
    const first = next.content[0];
    let attachedInJson = false;
    if (first?.type === "text" && typeof first.text === "string" && first.text.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(first.text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.loopWarning === undefined) {
          parsed.loopWarning = warningText;
          parsed.loopMeta = meta;
          next.content = [{ ...first, text: JSON.stringify(parsed) }, ...next.content.slice(1)];
          attachedInJson = true;
        }
      } catch {
        // 非纯 JSON，走追加 text block
      }
    }
    if (!attachedInJson) {
      next.content = [...next.content, noteBlock];
    }
  }
  if (next.structuredContent && typeof next.structuredContent === "object" && !Array.isArray(next.structuredContent)) {
    next.structuredContent = {
      ...next.structuredContent,
      loopWarning: warningText,
      loopMeta: meta,
    };
  }
  return next;
}

function buildCircuitBreakMcpResult({ tool, pattern, streak, detail }) {
  const payload = {
    ok: false,
    state: "stuck",
    errorCode: "STUCK_LOOP_DETECTED",
    pattern,
    tool,
    streak,
    retryable: false,
    writesApplied: false,
    error: `[stuck-detector] 已熔断暂停：工具 "${tool}" 命中死循环模式 (${pattern}, 连续 ${streak} 次无进展/同款报错)。${detail} 请停止使用相同参数重试，先检查前置环境（如 toolchain_status）、更换排查路径或向用户汇报介入。`,
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

export function makeStuckDetector({
  enabled = true,
  windowSize = 24,
  errorThreshold = 3,
  repeatThreshold = 4,
  alternatingThreshold = 6,
  toolErrorStormThreshold = 5,
  pollingStagnantThreshold = 12,
  pollingHardThreshold = 20,
  resetAfterMs = 60_000,
  pollingTools = DEFAULT_POLLING_TOOLS,
  now = () => Date.now(),
} = {}) {
  const on = Boolean(enabled);
  const history = []; // [{ at, tool, argsHash, ok, errorCode, resultDigest, progressToken, inProgress }]
  let lastCallAt = 0;

  function maybeCooldownReset(currentTs) {
    if (history.length > 0 && resetAfterMs > 0 && currentTs - lastCallAt > resetAfterMs) {
      history.length = 0;
    }
  }

  function pushEvent(ev) {
    history.push(ev);
    if (history.length > windowSize) {
      history.splice(0, history.length - windowSize);
    }
    lastCallAt = ev.at;
  }

  function countTrailing(predicate) {
    let count = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      if (predicate(history[i])) count++;
      else break;
    }
    return count;
  }

  function checkAlternating(candidateTool, candidateArgsHash, candidateDigest = null) {
    // 检查尾部是否形成 A-B-A-B-A-B 往复且无状态推进
    const seq = candidateDigest !== null
      ? [...history, { tool: candidateTool, argsHash: candidateArgsHash, resultDigest: candidateDigest, inProgress: false }]
      : history;
    if (seq.length < alternatingThreshold) return 0;
    const last = seq[seq.length - 1];
    const prev = seq[seq.length - 2];
    if (!last || !prev) return 0;
    if (last.tool === prev.tool && last.argsHash === prev.argsHash) return 0; // 由单工具重复规则负责
    if (last.inProgress || prev.inProgress) return 0; // 活跃异步任务轮询不计入震荡

    let matchedSteps = 2;
    for (let idx = seq.length - 3; idx >= 0; idx--) {
      const compareTo = seq[idx + 2];
      const cur = seq[idx];
      const sameStep = cur.tool === compareTo.tool
        && cur.argsHash === compareTo.argsHash
        && (compareTo.resultDigest == null || cur.resultDigest === compareTo.resultDigest);
      if (!sameStep) break;
      matchedSteps++;
    }
    return matchedSteps;
  }

  /**
   * 调用前预检：若历史尾部已越过 Stage 2 硬熔断阈值，直接拒绝执行底层 handler（省下无效进程/IO 开销并防副作用放大）。
   */
  function preflight(tool, argsHash) {
    if (!on) return null;
    const ts = now();
    maybeCooldownReset(ts);
    if (history.length === 0) return null;

    const isPollTool = pollingTools.has(tool);
    const last = history[history.length - 1];

    // 1. 同一 (tool, argsHash, errorCode) 已经连续失败 >= errorThreshold 次，且本次又是同一个 (tool, argsHash)
    if (last && !last.ok && last.tool === tool && last.argsHash === argsHash) {
      const targetErr = last.errorCode || "ERROR";
      const errStreak = countTrailing(
        (e) => !e.ok && e.tool === tool && e.argsHash === argsHash && (e.errorCode || "ERROR") === targetErr,
      );
      if (errStreak >= errorThreshold) {
        return {
          stage: "circuit_break",
          pattern: "repeating_action_error",
          streak: errStreak + 1,
          response: buildCircuitBreakMcpResult({
            tool,
            pattern: "repeating_action_error",
            streak: errStreak + 1,
            detail: `相同参数已连续 ${errStreak} 次触发错误码 "${targetErr}" 且未做任何参数调整。`,
          }),
        };
      }
    }

    // 2. 同一工具连续报错风暴（即使微调参数也连错 >= toolErrorStormThreshold 次）
    if (last && !last.ok && last.tool === tool) {
      const stormStreak = countTrailing((e) => !e.ok && e.tool === tool);
      if (stormStreak >= toolErrorStormThreshold) {
        return {
          stage: "circuit_break",
          pattern: "rapid_same_tool_error_storm",
          streak: stormStreak + 1,
          response: buildCircuitBreakMcpResult({
            tool,
            pattern: "rapid_same_tool_error_storm",
            streak: stormStreak + 1,
            detail: `该工具已连续 ${stormStreak} 次调用失败（最后错误码 "${last.errorCode || "ERROR"}"）。`,
          }),
        };
      }
    }

    // 3. 同一 (tool, argsHash) 无进展完全重复 >= 硬上限
    if (last && last.ok && last.tool === tool && last.argsHash === argsHash && last.resultDigest) {
      const targetDigest = last.resultDigest;
      const targetProgress = last.progressToken;
      const hardCap = (isPollTool || last.inProgress) ? pollingHardThreshold : repeatThreshold;
      const repStreak = countTrailing(
        (e) =>
          e.ok &&
          e.tool === tool &&
          e.argsHash === argsHash &&
          e.resultDigest === targetDigest &&
          e.progressToken === targetProgress,
      );
      if (repStreak >= hardCap) {
        return {
          stage: "circuit_break",
          pattern: "repeating_action_observation",
          streak: repStreak + 1,
          response: buildCircuitBreakMcpResult({
            tool,
            pattern: "repeating_action_observation",
            streak: repStreak + 1,
            detail: `相同参数已连续 ${repStreak} 次返回完全一致的观测结果且状态零推进。`,
          }),
        };
      }
    }

    // 4. A-B-A-B 往复死锁 >= alternatingThreshold + 2（第 8 步硬熔断）
    if (!isPollTool && history.length >= alternatingThreshold + 1) {
      const expectedPrev = history[history.length - 2];
      if (expectedPrev && expectedPrev.tool === tool && expectedPrev.argsHash === argsHash) {
        const altSteps = checkAlternating(tool, argsHash, expectedPrev.resultDigest);
        if (altSteps >= alternatingThreshold + 2) {
          return {
            stage: "circuit_break",
            pattern: "alternating_oscillation",
            streak: altSteps,
            response: buildCircuitBreakMcpResult({
              tool,
              pattern: "alternating_oscillation",
              streak: altSteps,
              detail: `检测到与 "${history[history.length - 1]?.tool}" 之间连续 ${altSteps} 步往复震荡且无状态推进。`,
            }),
          };
        }
      }
    }

    return null;
  }

  /**
   * 调用后记录并判定是否触发 Stage 1 Nudge 劝阻提示。
   */
  function recordAndInspect({
    tool,
    argsHash,
    ok,
    errorCode = null,
    resultDigest = null,
    progressToken = null,
    inProgress = false,
    result,
  }) {
    if (!on) return { stage: null, pattern: null, streak: 0, result };
    const ts = now();
    maybeCooldownReset(ts);

    pushEvent({
      at: ts,
      tool,
      argsHash,
      ok: Boolean(ok),
      errorCode: errorCode || null,
      resultDigest: resultDigest || null,
      progressToken: progressToken ?? null,
      inProgress: Boolean(inProgress),
    });

    const isPollTool = pollingTools.has(tool);

    // 检查 Stage 1 Nudge 条件
    if (!ok) {
      const targetErr = errorCode || "ERROR";
      const errStreak = countTrailing(
        (e) => !e.ok && e.tool === tool && e.argsHash === argsHash && (e.errorCode || "ERROR") === targetErr,
      );
      if (errStreak === errorThreshold) {
        const msg = `工具 "${tool}" 使用相同参数已连续失败 ${errStreak} 次（errorCode=${targetErr}）。下一次相同调用将被自动熔断；请立即调整参数、先调 toolchain_status 核对环境前提或向用户确认。`;
        const meta = { stage: "nudge", pattern: "repeating_action_error", streak: errStreak, errorCode: targetErr };
        return { ...meta, result: appendNudgeToMcpResult(result, msg, meta) };
      }

      const stormStreak = countTrailing((e) => !e.ok && e.tool === tool);
      if (stormStreak === toolErrorStormThreshold) {
        const msg = `工具 "${tool}" 已连续报错 ${stormStreak} 次（当前 errorCode=${targetErr}）。请勿继续盲猜参数重试；下一次报错将触发熔断保护。`;
        const meta = { stage: "nudge", pattern: "rapid_same_tool_error_storm", streak: stormStreak, errorCode: targetErr };
        return { ...meta, result: appendNudgeToMcpResult(result, msg, meta) };
      }
    } else if (resultDigest) {
      const nudgeAt = (isPollTool || inProgress) ? pollingStagnantThreshold : repeatThreshold;
      const repStreak = countTrailing(
        (e) =>
          e.ok &&
          e.tool === tool &&
          e.argsHash === argsHash &&
          e.resultDigest === resultDigest &&
          e.progressToken === (progressToken ?? null),
      );
      if (repStreak === nudgeAt) {
        const msg = (isPollTool || inProgress)
          ? `轮询工具 "${tool}" 已连续 ${repStreak} 次观测到无进度变化。若任务卡住，请检查日志/进程状态或增大等待间隔，避免高频空转轮询。`
          : `工具 "${tool}" 使用相同参数已连续 ${repStreak} 次返回完全相同的结果。下一次相同调用将被自动熔断；请推进下一步动作或换用其他查询条件。`;
        const meta = { stage: "nudge", pattern: "repeating_action_observation", streak: repStreak };
        return { ...meta, result: appendNudgeToMcpResult(result, msg, meta) };
      }

      if (!isPollTool && !inProgress) {
        const altSteps = checkAlternating(tool, argsHash, null);
        if (altSteps >= alternatingThreshold && altSteps < alternatingThreshold + 2) {
          const partner = history[history.length - 2]?.tool || "other";
          const msg = `检测到 "${tool}" 与 "${partner}" 之间已连续 ${altSteps} 步往复调用且结果未发生任何改变。继续原样往复将被自动熔断；请跳出当前循环重新审视根因。`;
          const meta = { stage: "nudge", pattern: "alternating_oscillation", streak: altSteps };
          return { ...meta, result: appendNudgeToMcpResult(result, msg, meta) };
        }
      }
    }

    return { stage: null, pattern: null, streak: 0, result };
  }

  function reset() {
    history.length = 0;
    lastCallAt = 0;
  }

  function snapshot() {
    return [...history];
  }

  return {
    enabled: on,
    preflight,
    recordAndInspect,
    reset,
    snapshot,
  };
}
