/**
 * P2 —— 可共享工作流工具白名单与运行前副作用可视化（提炼自 Goose Recipes，并补齐严格 Schema 校验杜绝 Goose #14471 静默忽略缺陷）。
 *
 * 设计要点：
 *   1. 在内置 `skills/<name>/SKILL.md` 的 YAML frontmatter 中声明：
 *        - `recommended_profile`: 推荐搭配的 `DSH_TOOL_PROFILE`（如 `hang,perf`）
 *        - `allowed_tools`: 该工作流绑定的最小完备工具白名单
 *        - `side_effect_tools`: 白名单中所有非纯只读（`!isReadOnly(t)`）的工具，运行前显式向 Agent 与用户摊开副作用面
 *   2. 严格键名白名单：任何拼写错误或未知的 frontmatter 字段直接报错（`UNKNOWN_SKILL_FRONTMATTER_KEY`），绝不静默丢弃；
 *   3. `DSH_WORKFLOW_SKILL=<skill-name>` 可选运行时护栏：不动态增删 `tools/list`（保护静态 MCP 客户端与 Prefix Cache 命中率），
 *      而是在工具调用入口对越出 `allowed_tools` 的调用做可解释拦截。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REGISTRY, isReadOnly, mcpAnnotations } from "./tool-registry.mjs";
import { assertCleanIdentifier, sanitizeInvisibleUnicode } from "./unicode-safety.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ALLOWED_SKILL_FRONTMATTER_KEYS = Object.freeze([
  "name",
  "description",
  "recommended_profile",
  "allowed_tools",
  "side_effect_tools",
]);

function parseInlineList(raw, fieldName) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => {
      const cleaned = item.trim().replace(/^['"]|['"]$/g, "");
      assertCleanIdentifier(cleaned, `${fieldName} entry`);
      return cleaned;
    }).filter(Boolean);
  }
  return trimmed.split(",").map((item) => {
    const cleaned = item.trim().replace(/^['"]|['"]$/g, "");
    assertCleanIdentifier(cleaned, `${fieldName} entry`);
    return cleaned;
  }).filter(Boolean);
}

/**
 * 解析并校验单个 `SKILL.md` 的 YAML frontmatter 与正文。
 */
export function parseWorkflowSkillMarkdown(markdown, sourceLabel = "SKILL.md") {
  const sanitized = sanitizeInvisibleUnicode(String(markdown ?? ""), { nfc: false });
  const text = sanitized.text;
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    const err = new Error(`${sourceLabel}: missing YAML frontmatter block (--- ... ---)`);
    err.code = "INVALID_SKILL_FRONTMATTER";
    throw err;
  }

  const frontmatterRaw = match[1];
  const body = match[2];
  const meta = {};
  const allowedKeys = new Set(ALLOWED_SKILL_FRONTMATTER_KEYS);

  const lines = frontmatterRaw.split(/\r?\n/);
  let activeListKey = null;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const listItem = line.match(/^\s*-\s+(.+?)\s*$/);
    if (listItem && activeListKey) {
      const itemVal = listItem[1].replace(/^['"]|['"]$/g, "").trim();
      assertCleanIdentifier(itemVal, `${sourceLabel} ${activeListKey}`);
      meta[activeListKey].push(itemVal);
      continue;
    }
    activeListKey = null;

    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!kv) {
      const err = new Error(`${sourceLabel} frontmatter line ${idx + 2}: malformed YAML line "${line}"`);
      err.code = "INVALID_SKILL_FRONTMATTER";
      throw err;
    }
    const key = kv[1].trim();
    const rawVal = kv[2].trim();
    if (!allowedKeys.has(key)) {
      const err = new Error(
        `${sourceLabel}: unknown frontmatter key "${key}" (allowed: ${ALLOWED_SKILL_FRONTMATTER_KEYS.join(", ")})`,
      );
      err.code = "UNKNOWN_SKILL_FRONTMATTER_KEY";
      throw err;
    }

    if (key === "allowed_tools" || key === "side_effect_tools") {
      if (!rawVal) {
        meta[key] = [];
        activeListKey = key;
      } else {
        meta[key] = parseInlineList(rawVal, `${sourceLabel} ${key}`);
      }
    } else {
      const unquoted = rawVal.replace(/^['"]|['"]$/g, "").trim();
      if (key === "name" || key === "recommended_profile") {
        assertCleanIdentifier(unquoted, `${sourceLabel} ${key}`);
      }
      meta[key] = unquoted;
    }
  }

  if (!meta.name || !meta.description) {
    const err = new Error(`${sourceLabel}: frontmatter must declare both "name" and "description"`);
    err.code = "INVALID_SKILL_FRONTMATTER";
    throw err;
  }

  return {
    name: meta.name,
    description: meta.description,
    recommendedProfile: meta.recommended_profile || null,
    allowedTools: Array.isArray(meta.allowed_tools) ? [...new Set(meta.allowed_tools)] : [],
    sideEffectTools: Array.isArray(meta.side_effect_tools) ? [...new Set(meta.side_effect_tools)] : [],
    body: body.trim(),
    unicodeSanitized: !sanitized.clean ? { strippedCount: sanitized.strippedCount, categories: sanitized.categories } : null,
  };
}

/**
 * 对解析后的工作流 Skill 做注册表级交叉校验（供 `scripts/check.mjs` 与单测守卫调用）：
 *   1. `allowedTools` 非空且每个工具都真实存在于 `lib/tool-registry.mjs`；
 *   2. `sideEffectTools` 必须精确等于 `allowedTools` 中 `!isReadOnly(tool)` 的子集（既不漏标副作用，也不误标只读工具）；
 *   3. `SKILL.md` 不得包含任何隐藏走私 Unicode 字符。
 */
export function validateWorkflowSkillSpec(spec, sourceLabel = spec?.name || "SKILL.md") {
  const problems = [];
  if (spec.unicodeSanitized) {
    problems.push(
      `${sourceLabel}: contains ${spec.unicodeSanitized.strippedCount} hidden/control Unicode char(s) (${spec.unicodeSanitized.categories.join(", ")})`,
    );
  }
  if (!Array.isArray(spec.allowedTools) || spec.allowedTools.length === 0) {
    problems.push(`${sourceLabel}: frontmatter must declare non-empty allowed_tools`);
    return problems;
  }
  for (const tool of spec.allowedTools) {
    if (!Object.hasOwn(REGISTRY, tool)) {
      problems.push(`${sourceLabel}: allowed_tools references unknown tool "${tool}"`);
    }
  }
  const expectedSideEffects = spec.allowedTools.filter((t) => Object.hasOwn(REGISTRY, t) && !isReadOnly(t));
  const declaredSet = new Set(spec.sideEffectTools || []);
  const expectedSet = new Set(expectedSideEffects);

  for (const tool of spec.sideEffectTools || []) {
    if (!spec.allowedTools.includes(tool)) {
      problems.push(`${sourceLabel}: side_effect_tools includes "${tool}" which is not in allowed_tools`);
    } else if (isReadOnly(tool)) {
      problems.push(`${sourceLabel}: side_effect_tools includes read-only tool "${tool}"`);
    }
  }
  for (const tool of expectedSideEffects) {
    if (!declaredSet.has(tool)) {
      problems.push(`${sourceLabel}: non-read-only tool "${tool}" in allowed_tools must be listed in side_effect_tools`);
    }
  }
  if (declaredSet.size === expectedSet.size && problems.length === 0 && !spec.recommendedProfile) {
    problems.push(`${sourceLabel}: frontmatter must declare recommended_profile`);
  }
  return problems;
}

/**
 * 生成运行前可视化工作流工具与副作用摘要（对齐 Goose Recipe Pre-Run Visualization）。
 */
export function renderWorkflowToolBanner(spec) {
  if (!spec || !Array.isArray(spec.allowedTools) || spec.allowedTools.length === 0) return "";
  const readOnlyList = spec.allowedTools.filter((t) => isReadOnly(t));
  const sideEffects = spec.allowedTools.filter((t) => !isReadOnly(t)).map((t) => {
    const ann = mcpAnnotations(t);
    const flags = [];
    if (ann?.destructiveHint) flags.push("destructive/需确认");
    else flags.push("local-write");
    if (ann?.openWorldHint) flags.push("open-world");
    return `${t}(${flags.join(",")})`;
  });

  return [
    `> **[Workflow Tool Manifest · ${spec.name}]**`,
    spec.recommendedProfile ? `> - **推荐 Profile**: \`DSH_TOOL_PROFILE=${spec.recommendedProfile}\`` : null,
    `> - **绑定只读工具 (${readOnlyList.length})**: ${readOnlyList.length ? readOnlyList.map((t) => "`" + t + "`").join(", ") : "_无_"}`,
    `> - **绑定副作用工具 (${sideEffects.length})**: ${sideEffects.length ? sideEffects.map((t) => "`" + t + "`").join(", ") : "_无（纯只读工作流）_"}`,
  ].filter(Boolean).join("\n");
}

/**
 * 加载仓库内置 `skills/` 目录下的全部工作流 Skill。
 */
export function loadBundledWorkflowSkills(rootDir = REPO_ROOT) {
  const skillsDir = join(rootDir, "skills");
  const map = new Map();
  if (!existsSync(skillsDir)) return map;
  for (const entry of readdirSync(skillsDir).sort()) {
    const dirPath = join(skillsDir, entry);
    const skillFile = join(dirPath, "SKILL.md");
    try {
      if (!statSync(dirPath).isDirectory() || !existsSync(skillFile)) continue;
      const raw = readFileSync(skillFile, "utf8");
      const parsed = parseWorkflowSkillMarkdown(raw, `skills/${entry}/SKILL.md`);
      map.set(parsed.name, {
        ...parsed,
        resourceBase: dirPath,
        renderedContent: `${renderWorkflowToolBanner(parsed)}\n\n${parsed.body}`,
      });
    } catch (err) {
      throw err;
    }
  }
  return map;
}

/**
 * 解析 `DSH_WORKFLOW_SKILL` 运行时工具白名单守卫：
 *   · 未配置时返回 `{ active: false }`（零开销全放行）；
 *   · 配置为某个内置 Skill 名（如 `dsh-hang-triage`）时，仅放行该 Skill `allowedTools` + 诊断自检工具（`toolchain_status` / `toolchain_job` / `dev_skills`）。
 */
export function createWorkflowToolGuard(rawSkillName, rootDir = REPO_ROOT) {
  const name = String(rawSkillName ?? "").trim();
  if (!name) {
    return { active: false, skillName: null, allowedSet: null, check: () => null };
  }
  const skills = loadBundledWorkflowSkills(rootDir);
  const spec = skills.get(name);
  if (!spec) {
    return {
      active: true,
      skillName: name,
      invalidSkill: true,
      availableSkills: [...skills.keys()],
      allowedSet: new Set(["toolchain_status", "dev_skills"]),
      check(toolName) {
        if (toolName === "toolchain_status" || toolName === "dev_skills") return null;
        return {
          ok: false,
          errorCode: "WORKFLOW_SKILL_UNKNOWN",
          workflowSkill: name,
          availableSkills: [...skills.keys()],
          error: `DSH_WORKFLOW_SKILL="${name}" 未匹配任何内置工作流（可用：${[...skills.keys()].join(", ")}）。已拒绝执行 "${toolName}"。`,
        };
      },
    };
  }
  const allowedSet = new Set([
    ...spec.allowedTools,
    "toolchain_status",
    "toolchain_job",
    "dev_skills",
  ]);
  return {
    active: true,
    skillName: spec.name,
    spec,
    allowedSet,
    check(toolName) {
      if (allowedSet.has(toolName)) return null;
      return {
        ok: false,
        errorCode: "WORKFLOW_TOOL_NOT_PINNED",
        workflowSkill: spec.name,
        allowedTools: spec.allowedTools,
        error: `当前会话已锁定工作流 "${spec.name}"，工具 "${toolName}" 不在该工作流的 pinned 白名单（${spec.allowedTools.join(", ")}）内，已拦截以收敛攻击面。`,
      };
    },
  };
}
