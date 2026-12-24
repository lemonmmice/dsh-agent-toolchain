// 双时态事实有效期护栏（提炼自 Graphiti core 1.0.1 双时态模型 + 免疫真实线上缺陷 #2012 与 #2366）。
//
// 两条核心工程防线：
//   1. Graphiti #2012 防线（未来失效≠当前过期 + 有限区间单调闭合）：
//      - 带有未来 `validTo > now` 的记忆在当前时刻仍为 `active`（绝不把未来计划失效日误标为立刻过期）；
//      - 当旧记忆在 `closeAt` 被新版本取代（supersede）时，若旧记忆原本已有更早的 `valid_to < closeAt`，
//        严格取 `min(old.valid_to, closeAt)`，绝不把已封口的有限事实区间反向拉长；
//      - 带有未来 `validFrom > now` 的待生效规则保留在活跃库中，标记 `notYetEffective: true`。
//   2. Graphiti #2366 防线（自然语言软截止期 vs 记忆过期时间）：
//      - 模型看到「by the end of Q3」「周五前完成迁移」等项目排期/交付截止语境时，常误传 `ttlDays` 让记忆到期自毁；
//      - Graphiti 原版正则曾因 `"by the end of"` 含有 `"end"` 触发自否决漏洞；
//      - 本模块先掩码截止介词短语（`by/before/at the end of`、`在…之前/底前`），再做软截止期与显式失效词对偶判定：
//        凡属任务排期/里程碑且无显式「临时方案/有效期至/expires」语义时，自动剥离误传的 `ttlDays`（归零永不过期）并回传审计提示。

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CODE_BLOCK_OR_SPAN_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`/g;

// 先掩码含 "end" 的截止期短语，彻底免疫 Graphiti #2366 "by the end of Q3" 自否决漏洞
const EN_DEADLINE_END_PHRASE_RE = /\b(?:by|before|until|prior\s+to|ahead\s+of|at|near)\s+the\s+end\s+of\b/gi;
const ZH_DEADLINE_PHRASE_RE = /(?:在|于)[^，。；！？,\n]{1,24}(?:之前|以前|底前|末前|前)(?:完成|上线|交付|发布|合入|迁移|切换|落地|搞定|结束)?/g;

const SOFT_DEADLINE_SIGNAL_RE = new RegExp([
  "__DEADLINE_PHRASE__",
  "\\b(?:deadline|target\\s+date|due\\s+(?:date|by|on|in)|eta|milestone|roadmap)\\b",
  "\\b(?:ship|deliver|complete|finish|launch|release|migrate|land|roll\\s*out)\\s+(?:[^.;,\\n]{0,30}\\s+)?(?:by|before)\\s+(?:q[1-4]\\b|eod\\b|eow\\b|eom\\b|eoq\\b|eoy\\b|next\\s+(?:week|month|quarter|year)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\\d{4}[-/]\\d{1,2}(?:[-/]\\d{1,2})?)",
  "(?:排期|里程碑|截止日期|截止时间|目标日期|交付期|死线)",
  "(?:计划|预计|争取|定于|需在|要在)[^，。；！？,\\n]{0,20}(?:前|底前|末前|之前)(?:完成|上线|交付|发布|合入|迁移|切换|落地)",
  "(?:周[一二三四五六日天]|下周|月底|季度末|年底|Q[1-4]\\s*末?)前(?:完成|上线|交付|发布|合入|迁移|切换|落地)",
].join("|"), "i");

const EXPLICIT_EXPIRATION_SIGNAL_RE = new RegExp([
  "\\b(?:expires?|expiration|expiry|ttl|time[-\\s]to[-\\s]live)\\b",
  "\\b(?:valid\\s+(?:until|through|for)|effective\\s+(?:until|through)|invalid\\s+after|deprecated\\s+after|sunset\\s+on|revoke\\s+after)\\b",
  "\\b(?:temporary|temp\\s+fix|workaround|hotfix|short[-\\s]lived|freeze\\s+until)\\b",
  "(?:有效期至|有效期限|到期失效|到期作废|过期作废|自动过期|自动失效|失效时间|失效日期)",
  "(?:临时方案|临时绕过|临时补丁|临时冻结|仅在[^，。；,\\n]{1,20}期间有效|暂行规定)",
].join("|"), "i");

/**
 * 解析双时态时间点（支持毫秒时间戳、数字字符串、`YYYY-MM-DD` 与完整 ISO-8601）。
 * 当 `bound === "end"` 且传入纯日期 `YYYY-MM-DD` 时，对齐到当天 UTC `23:59:59.999`，
 * 避免「有效期至 2027-03-31」在当天零点刚到就提前失效。
 *
 * @param {string|number|null|undefined} input
 * @param {{ label?: string, bound?: "start" | "end" }} [options]
 * @returns {number|null}
 */
export function parseTemporalPoint(input, { label = "timestamp", bound = "start" } = {}) {
  if (input === null || input === undefined || input === "") return null;
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0 || input > 8_640_000_000_000_000) {
      throw new Error(`${label} must be a valid positive timestamp or ISO-8601 date`);
    }
    return Math.trunc(input);
  }
  const text = String(input).trim();
  if (!text) return null;
  if (/^\d{10,16}$/.test(text)) {
    const num = Number(text);
    // 10 位秒级时间戳自动归一化到毫秒
    const ms = text.length === 10 ? num * 1000 : num;
    if (!Number.isFinite(ms) || ms <= 0 || ms > 8_640_000_000_000_000) {
      throw new Error(`${label} is out of valid timestamp range`);
    }
    return Math.trunc(ms);
  }
  const dateOnly = text.match(DATE_ONLY_RE);
  if (dateOnly) {
    const iso = bound === "end"
      ? `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59.999Z`
      : `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00.000Z`;
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`${label} must be a valid calendar date (YYYY-MM-DD)`);
    }
    // 校验诸如 2026-02-31 被 JS 自动进位成 03-03 的非法日历日
    const check = new Date(parsed).toISOString().slice(0, 10);
    if (check !== `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`) {
      throw new Error(`${label} is not a real calendar date: "${text}"`);
    }
    return parsed;
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be an ISO-8601 date/datetime (e.g. "2027-01-15" or "2027-01-15T08:00:00Z")`);
  }
  return parsed;
}

/**
 * Graphiti #2012 修复：被新版本取代时闭合旧记忆的 `valid_to`，单调收缩绝不反向延长已有区间。
 */
export function clampSupersededValidTo(existingValidTo, closeAtMs) {
  const closeAt = Number.isFinite(Number(closeAtMs)) ? Math.trunc(Number(closeAtMs)) : Date.now();
  if (existingValidTo === null || existingValidTo === undefined || existingValidTo === "") {
    return closeAt;
  }
  const prev = typeof existingValidTo === "string" ? Date.parse(existingValidTo) : Number(existingValidTo);
  if (!Number.isFinite(prev) || prev <= 0) return closeAt;
  return Math.min(Math.trunc(prev), closeAt);
}

/**
 * 计算单条记忆在 `nowMs` 时刻的双时态有效性与生命周期状态（Graphiti #2012 未来失效不提前过期）。
 */
export function evaluateTemporalValidity({
  validFromMs = null,
  validToMs = null,
  expiresAtMs = null,
  nowMs = Date.now(),
} = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const from = validFromMs != null && validFromMs !== "" && Number.isFinite(Number(validFromMs))
    ? Number(validFromMs)
    : null;
  const to = validToMs != null && validToMs !== "" && Number.isFinite(Number(validToMs))
    ? Number(validToMs)
    : null;
  const exp = expiresAtMs != null && expiresAtMs !== "" && Number.isFinite(Number(expiresAtMs))
    ? Number(expiresAtMs)
    : null;

  let effectiveEndMs = null;
  if (to !== null && exp !== null) effectiveEndMs = Math.min(to, exp);
  else if (to !== null) effectiveEndMs = to;
  else if (exp !== null) effectiveEndMs = exp;

  const expired = effectiveEndMs !== null && effectiveEndMs <= now;
  const notYetEffective = !expired && from !== null && from > now;
  const activeNow = !expired && !notYetEffective;

  return {
    validFromMs: from,
    validToMs: to,
    effectiveEndMs,
    expired,
    notYetEffective,
    activeNow,
  };
}

/**
 * Graphiti #2366 修复：识别文本中的「项目排期 / 里程碑软截止期」，拦截模型误把交付截止期当作 `ttlDays` 记忆自毁倒计时。
 *
 * 触发条件（严格保守，零误伤正常 TTL）：
 *   - 调用方传了 `ttlDays > 0`，但未显式指定 `validTo`；
 *   - `kind !== "debug"`（debug 记忆默认 14 天短期过期是预期设计）；
 *   - 剔除代码段并先掩码 `by/before/at the end of` 后，命中任务截止期信号且**不**含任何「临时方案/有效期至/expires」真实失效词。
 */
export function guardSoftDeadlineTtl({
  text = "",
  reason = "",
  kind = "fact",
  ttlDays = 0,
  explicitValidToMs = null,
} = {}) {
  const numericTtl = Number(ttlDays) || 0;
  if (numericTtl <= 0 || explicitValidToMs !== null || String(kind || "fact") === "debug") {
    return { ttlDays: numericTtl, guarded: false, note: null };
  }

  const combined = (String(text ?? "") + "\n" + String(reason ?? ""))
    .replace(CODE_BLOCK_OR_SPAN_RE, " ");
  const masked = combined
    .replace(EN_DEADLINE_END_PHRASE_RE, " __DEADLINE_PHRASE__ ")
    .replace(ZH_DEADLINE_PHRASE_RE, " __DEADLINE_PHRASE__ ");

  const hasSoftDeadline = SOFT_DEADLINE_SIGNAL_RE.test(masked);
  if (!hasSoftDeadline) {
    return { ttlDays: numericTtl, guarded: false, note: null };
  }
  const hasExplicitExpiry = EXPLICIT_EXPIRATION_SIGNAL_RE.test(masked);
  if (hasExplicitExpiry) {
    return { ttlDays: numericTtl, guarded: false, note: null };
  }

  return {
    ttlDays: 0,
    guarded: true,
    note: `soft_deadline_preserved: detected task/milestone deadline without explicit expiration keywords; ignored ttlDays=${numericTtl} so the memory does not self-destruct at the milestone (pass validTo if true expiration is intended)`,
  };
}
