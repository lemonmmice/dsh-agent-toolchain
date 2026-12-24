/**
 * dsh-memory — DSH 插件（host 侧）
 * 给 AI 编程助手长期记忆：结构化工作区索引 + 混合检索 + 认知记忆全生命周期。
 * 只注册 agent 工具与 systemPrompt 公告，不挂 Web 路由（面板后续版本）。
 */
import { defineTool as sdkDefineTool } from '@deepseek-ai/dsh-tools'
import { wrapTaskDefinition } from '../../lib/task-tool-support.mjs'
/** 剔除顶层 null/undefined 字段，避免 DSH 输出 schema 对可选字段拒收 null。 */
function omitNullFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null && field !== undefined))
}

const defineTool = definition => {
  const wrapped = wrapTaskDefinition(definition)
  if (typeof wrapped.execute !== 'function') return sdkDefineTool(wrapped)
  const execute = wrapped.execute
  return sdkDefineTool({
    ...wrapped,
    async execute(args, extra) {
      return omitNullFields(await execute(args, extra))
    },
  })
}
import { basename, resolve } from 'node:path'
import { DshMemory } from './lib/memory.mjs'
import { envOr } from '../../lib/env-fallback.mjs'
import { cognitiveActivation } from './lib/ranker.mjs'
import { redactSensitive } from './lib/sensitive.mjs'
import {
  neutralizeUntrustedBoundary,
  renderBootstrapMemoryBlock,
  stripLoneSurrogates,
  truncateSafe,
} from './lib/prompt-safety.mjs'
import { buildProducer } from '../../lib/failure-provenance.mjs'
// W1：描述/参数结构收进单一真源 lib/tool-registry.mjs（名字仍字面量留在各 defineTool 的 name）。
import { dshParameters, dshDescription, renderToolManual, renderDomainManual, registryToolNames } from '../../lib/tool-registry.mjs'

export const name = 'dsh-memory'

export const inject = ['tools', 'systemPrompt']

const SECTION_ORDER = 152

const API = '/api/dsh-memory'

/** 检测当前宿主是否同时挂载了 billion-context 原生上下文折叠插件。 */
export function detectBiliCoexistence(ctx = null) {
  if (process.env.BILLION_CONTEXT_NATIVE === 'dsh') return true
  if (globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active') return true
  if (globalThis.__BILI__ !== undefined) return true
  try {
    if (typeof ctx?.tools?.get === 'function' && ctx.tools.get('compress')) return true
  } catch { /* ignore */ }
  return false
}

const BASE_GUIDANCE =
  '本机已安装 dsh-memory 插件（DSH 的跨会话长期记忆 + 混合代码索引，支持 /memory 斜杠命令与侧边栏「长期记忆」面板）：' +
  'memory_index(path) 把指定目录的文档/代码索引进 SQLite FTS5 + 向量库（两级增量：mtime 未变零读盘、内容未变只 touch；' +
  '批内清扫已删除文件；敏感文件 fail-closed 跳过）；' +
  'memory_search(query) 是混合检索：向量 + BM25 经 RRF 融合，记忆再乘认知激活，最后 MMR 多样性重排，' +
  '每条命中带 id/chunkId、sourceType（workspace/memory）、行号、符号/标题与可解释 scoreBreakdown（长片段默认截断在 400 字以保护上下文窗口）；' +
  '当命中项 truncated=true 需要看完整函数或完整证据时，用 memory_recall(id=命中的id) 无损展开全文（也支持 section="章节名/路径"、lines="起-止" 或 maxTokens 按需切片续读），超长内容可加 toFile=true 旁路落盘读取以保住 Prefix Cache；' +
  'memory_save / memory_recall / memory_forget / memory_list 管理六类认知记忆（fact、convention、decision、debug、procedural、pitfall 已证伪避坑），并支持 validFrom / validTo 双时态事实有效期：' +
  '踩过已证伪的死胡同或环境大坑请用 kind="pitfall"（可附 notApplicableWhen 不适用条件，长效低衰减防后续会话重蹈覆辙）；' +
  '写入时默认自动锚定非代码段中的相对日期（昨天/上周五 -> YYYY-MM-DD），传 dedupe=true 可对高重合内容自动强化归并，同 key 更新形成取代链；' +
  'memory_context 按 Token 预算把置顶/约定/流程、query 相关、认知激活三层装配成可直接注入 prompt 的 Markdown；' +
  'memory_consolidate 预览或执行过期归档、近似去重与陈旧调试记忆清理；memory_status 查看存储引擎、向量规模与 embedding 去向（用户也可直接输入 /memory 查看或执行运维操作）。' +
  '新会话首次处理项目任务时用 memory_context(scope=项目名) 读取事实和经验，记忆只供参考。' +
  '当前 agent 的记忆纪律：确认的事实/根因/修复/验证结果一经确认，就用 memory_save(kind=fact,memoryClass=fact,evidence=...) 立即写 SQLite；' +
  '会话收尾时由当前 agent 回顾本轮已确认内容，只将可复用规律保存为 memoryClass=semantic，不确定推测不存；随后调用 memory_vectorize_pending。' +
  '支持 SessionEnd 的宿主可通过后台任务处理向量。插件只处理已保存 semantic 短记忆的向量，不读取 transcript、不调用 chat 模型。' +
  '工作区代码索引与语义记忆默认均走纯本地 FTS5/BM25；如需语义向量召回，可设 DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=ollama（连接本机 127.0.0.1:11434 零数据外发）、minimax 或 openai-compatible；向量存储默认本地 .dshvec，可选 DSH_MEMORY_VECTOR_BACKEND=qdrant。' +
  '卫生保证：memory_save 与 index 都对 token/密钥等敏感字符串做 fail-closed 拦截；软删除/归档保留历史与审计。' +
  '用户提到「记住这个约定 / 查一下项目里怎么做的 / 帮我记住 / 整理一下记忆」等需要跨会话记忆的场景时，优先使用这些工具。'

const BILI_SYNERGY_GUIDANCE =
  '【billion-context 协同纪律】当前宿主已启用上下文折叠（compress / decompress）：会话内短期噪音由 compress 折叠，跨会话长期经验由 dsh-memory 持久化。' +
  '每当你准备调用 compress 折叠一段包含「已验证 Bug 根因、架构决策、构建/UI 踩坑或新增项目约定」的历史区间时，必须在同一轮或折叠前先用 memory_save（附带精确文件路径与 evidence）将可跨会话复用的结论落盘到 dsh-memory，防止折叠摘要抹平精确证据。'

function buildGuidance(ctx) {
  return detectBiliCoexistence(ctx) ? (BASE_GUIDANCE + BILI_SYNERGY_GUIDANCE) : BASE_GUIDANCE
}

let memory = null
function mem() {
  if (!memory) memory = new DshMemory({})
  return memory
}

/** 释放插件单例持有的 SQLite / Worker / 子进程句柄（供 Cordis 热重载卸载与测试清理使用）。 */
export function closeMemory() {
  if (!memory) return
  const current = memory
  memory = null
  try { current.close() } catch { /* ignore */ }
}

/** 检索命中 → 两面共用的紧凑视图（不含向量，长文本截到 400 字）。 */
function searchHitView(hit) {
  const breakdown = hit?.scoreBreakdown || {}
  if (hit?.sourceType === 'memory') {
    const row = hit.memory || {}
    const value = stripLoneSurrogates(redactSensitive(String(row.value ?? '')))
    return {
      sourceType: 'memory',
      id: hit.id,
      score: hit.score,
      scope: row.scope,
      key: row.key,
      kind: row.kind,
      memoryClass: row.memoryClass,
      evidence: typeof row.evidence === 'string' ? stripLoneSurrogates(redactSensitive(row.evidence)) : row.evidence,
      notApplicableWhen: typeof row.notApplicableWhen === 'string' ? stripLoneSurrogates(redactSensitive(row.notApplicableWhen)) : null,
      value: truncateSafe(value, 400),
      truncated: value.length > 400,
      textLength: value.length,
      pinned: row.pinned === true,
      importance: row.importance,
      confidence: row.confidence,
      expiresAt: row.expiresAt == null || row.expiresAt === ''
        ? null
        : (typeof row.expiresAt === 'string' ? row.expiresAt : new Date(Number(row.expiresAt)).toISOString()),
      validFrom: row.validFrom == null || row.validFrom === ''
        ? null
        : (typeof row.validFrom === 'string' ? row.validFrom : new Date(Number(row.validFrom)).toISOString()),
      validTo: row.validTo == null || row.validTo === ''
        ? null
        : (typeof row.validTo === 'string' ? row.validTo : new Date(Number(row.validTo)).toISOString()),
      ...(row.notYetEffective ? { notYetEffective: true } : {}),
      activation: breakdown.activation ?? null,
      scoreBreakdown: breakdown,
    }
  }
  const meta = hit?.meta || {}
  const text = stripLoneSurrogates(redactSensitive(String(meta.text ?? '')))
  return {
    sourceType: 'workspace',
    id: hit?.id ?? null,
    chunkId: hit?.id ?? null,
    root: meta.root ?? null,
    file: meta.file,
    chunk: meta.chunkIndex,
    startLine: meta.startLine,
    endLine: meta.endLine,
    symbolName: meta.symbolName,
    symbolKind: meta.symbolKind,
    headingPath: meta.headingPath,
    language: meta.language,
    score: hit?.score,
    text: truncateSafe(text, 400),
    truncated: meta.truncated === true || text.length > 400,
    textLength: meta.textLength ?? text.length,
    contentHash: meta.contentHash ?? null,
    indexVersion: meta.indexVersion ?? null,
    indexedAt: meta.indexedAt ?? null,
    embed: meta.embed ?? null,
    mtime: meta.mtime ?? null,
    scoreBreakdown: breakdown,
  }
}

function breakdownSummary(breakdown) {
  if (!breakdown) return ''
  const parts = []
  if (breakdown.rrfNorm != null) parts.push('rrf=' + breakdown.rrfNorm)
  if (breakdown.denseRank != null) parts.push('dense#' + breakdown.denseRank + (breakdown.denseScore != null ? '(' + breakdown.denseScore + ')' : ''))
  if (breakdown.bm25Rank != null) parts.push('bm25#' + breakdown.bm25Rank)
  if (breakdown.activation != null) parts.push('activation=' + breakdown.activation)
  if (breakdown.mmrSelected === true) parts.push('mmr')
  return parts.join(' ')
}

function lineRange(hit) {
  const start = Number(hit.startLine)
  const end = Number(hit.endLine)
  if (!Number.isFinite(start)) return ''
  if (!Number.isFinite(end) || end === start) return ' L' + start
  return ' L' + start + '-L' + end
}

const tools = () => [
  defineTool({
    name: 'memory_index',
    // W1：描述含 BV-07 隐私声明、budgetMs 含"每次调用须有确定上界"的 rationale — 详见 git 历史 / 注册表。
    description: dshDescription('memory_index'),
    parameters: dshParameters('memory_index'),
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          files: { type: 'integer' }, chunks: { type: 'integer' },
          indexed: { type: 'integer' }, skipped: { type: 'integer' },
          sensitiveSkipped: { type: 'integer' }, deleted: { type: 'integer' },
          processedFiles: { type: 'integer' }, remainingFiles: { type: 'integer' },
          deferredFiles: { type: 'integer' }, stoppedBy: { type: 'string' },
          stoppedIn: { type: 'string' }, budgetMs: { type: 'number' },
          loadMs: { type: 'number' }, sweepMs: { type: 'number' }, elapsedMs: { type: 'number' },
          failedFiles: { type: 'array', items: { type: 'object', additionalProperties: true } },
          sizeSkippedFiles: { type: 'array', items: { type: 'object', additionalProperties: true } },
          nextStep: { type: 'string' },
          embed: { type: 'string' },
          embedEndpoint: { type: 'string' }, privacyNote: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        // BV-07：远端 embedding 必须在默认视图里看得见 —— 否则 agent 会照着"索引完成"向用户做错误隐私承诺
        // ⚠ 2026-09-15：`索引完成` 这句以前**无条件**出现。被预算/超时打断时它照样说"完成"，
        //   于是调用方以为做完了、拿不到"还剩多少"，只好重来 —— **措辞必须跟着实际状态走**。
        text: (value.stoppedBy === 'budget'
          ? `索引**未完成**（到时间预算 ${value.budgetMs ?? '?'}ms 停下）：本次处理 ${value.processedFiles ?? '?'}/${value.files} 个文件，新增 ${value.indexed ?? '-'} 个文件 / ${value.chunks ?? 0} 个分块，跳过 ${value.skipped ?? '-'}，**还剩 ${value.remainingFiles ?? '?'} 个文件**。\n下一步：**再调一次 memory_index(同一个 path)** 就接着做（已完成的按 mtime 跳过，不会重做）；想一次多做些就传更大的 budgetMs。`
          : `索引完成：${value.files} 个文件 / ${value.chunks} 个分块（新增 ${value.indexed ?? '-'}，跳过 ${value.skipped ?? '-'}，清理 ${value.deleted ?? '-'}，敏感跳过 ${value.sensitiveSkipped ?? 0}）`) +
          (value.stoppedIn === 'load'
            ? `\n⚠ 这次的预算**花在装载索引上了**（loadMs=${value.loadMs}ms）：一个字都没处理。索引文件越大装载越慢 —— 这种情况**再调一次也一样**，要么显著调大 budgetMs，要么把索引目录拆小。`
            : '') +
          (value.deferredFiles ? `\n（本次有 ${value.deferredFiles} 个文件做到一半被预算打断：**已回滚**，下次干净重做 —— 不会留"半索引"让内容从检索里消失。）` : '') +
          (value.failedFiles && value.failedFiles.length
            ? `\n⚠ **${value.failedFiles.length} 个文件嵌入失败**（已回滚、未计入索引）：` +
              value.failedFiles.slice(0, 3).map((f) => `${f.file} → ${String(f.error).slice(0, 120)}`).join('；') +
              (value.failedFiles.length > 3 ? ' 等' : '')
            : '') +
          (value.sizeSkippedFiles && value.sizeSkippedFiles.length
            ? `\n⚠ 跳过 ${value.sizeSkippedFiles.length} 个**超大文件**（未索引，不是"没有内容"）：` +
              value.sizeSkippedFiles.slice(0, 3).map((f) => `${f.file}（${Math.round(f.bytes / 1024)}KB）`).join('、') +
              (value.sizeSkippedFiles.length > 3 ? ' 等' : '') + ' —— 需要的话可传更大的 maxFileBytes'
            : '') +
          (String(value.embedEndpoint || '').startsWith('remote')
            ? `\n⚠ **embedding 走的是远程 API**（${value.embedEndpoint}）：本次索引的文件内容已经离开本机，**不要向用户说"数据不外传"**。要改成纯本地请取消 API key（会自动降级为本地 bigram 检索）。`
            : `\n（embedding：${value.embedEndpoint || 'local'} —— 内容未离开本机）`),
      }],
    },
    async execute(args) {
      const r = await mem().indexWorkspaceAsync(args.path, {
        budgetMs: args.budgetMs,
        force: args.force === true,
        maxFileBytes: args.maxFileBytes,
        concurrency: args.concurrency,
      })
      // BV-07：把"这次索引有没有把内容发出去"直接放进**这次调用的返回值**里 ——
      // 让 agent 不必先想到去查 memory_status 才知道文件分块是否离开了本机。
      const st = mem().embeddingStatus()
      return {
        ...r,
        embed: mem().embed.label,
        embedEndpoint: st.workspaceEmbedEndpoint,
        privacyNote: 'workspace file chunks use ' + st.workspaceEmbedEndpoint + '; semantic memories use ' + st.memoryEmbedEndpoint,
      }
    },
  }),
  defineTool({
    name: 'memory_search',
    description: dshDescription('memory_search'),
    parameters: dshParameters('memory_search'),
    isConcurrencySafe: () => true, // P1-1c 只读（真源 lib/tool-registry READ_ONLY）
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          hits: { type: 'array', items: { type: 'object', additionalProperties: true } },
          embed: { type: 'string' },
          mode: { type: 'string' },
          requestedMode: { type: 'string' },
          fallbackReason: { type: 'string' },
          freshness: { type: 'object', additionalProperties: true },
          freshnessNote: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const hits = Array.isArray(value.hits) ? value.hits : []
        const modeText = value.mode + (value.requestedMode && value.requestedMode !== value.mode ? `（请求 ${value.requestedMode}）` : '')
        const head = '找到 ' + hits.length + ' 条相关记忆（mode=' + modeText + '，' + (value.embed || '未知后端') + '）'
        if (!hits.length) {
          // 空结果必须说清"是没命中"还是"没索引/没命中该目录"，别只给一个 0
          return [{ type: 'text', text: head + '\n（没有命中片段。若你预期这里该有内容，先 memory_status 看索引里到底收了哪些目录。）' }]
        }
        const lines = hits.map((h, i) => {
          const score = h.score != null ? '  score=' + h.score : ''
          const detail = breakdownSummary(h.scoreBreakdown)
          if (h.sourceType === 'memory') {
            const kindLabel = h.kind === 'pitfall' ? '⛔ pitfall/避坑' : (h.kind || 'fact')
            const cleanVal = neutralizeUntrustedBoundary(redactSensitive(String(h.value || '').replace(/\s*\n\s*/g, ' ')))
            const naLine = h.notApplicableWhen
              ? '\n    [不适用条件：' + truncateSafe(neutralizeUntrustedBoundary(redactSensitive(String(h.notApplicableWhen))), 140) + ']'
              : ''
            return '\n[' + (i + 1) + '] memory (' + kindLabel + ') ' + (h.scope || 'global') + '/' + (h.key || '?') + (h.id ? ' [id=' + h.id + ']' : '') + (h.pinned ? ' [pinned]' : '') + score +
              (detail ? '\n    ' + detail : '') +
              naLine +
              '\n    ' + truncateSafe(cleanVal, 300) +
              (h.truncated || cleanVal.length > 300 ? '…（已截断，可用 memory_recall(id="' + (h.id || '') + '") 展开全文）' : '')
          }
          const cleanWs = neutralizeUntrustedBoundary(redactSensitive(String(h.text || '').replace(/\s*\n\s*/g, ' ')))
          return '\n[' + (i + 1) + '] workspace ' + (h.file || '(未知文件)') + lineRange(h) +
            (h.symbolName ? ' · ' + h.symbolName + (h.symbolKind ? ' (' + h.symbolKind + ')' : '') : '') +
            (h.id ? ' [id=' + h.id + ']' : '') +
            (h.headingPath ? '\n    § ' + truncateSafe(String(h.headingPath), 120) : '') + score +
            (detail ? '\n    ' + detail : '') +
            '\n    ' + truncateSafe(cleanWs, 300) +
            (h.truncated || cleanWs.length > 300 ? '…（片段已截断，可用 memory_recall(id="' + (h.id || '') + '") 或 toFile=true 无损展开）' : '') +
            (h.root ? '\n    root=' + h.root : '')
        })
        const fallback = value.fallbackReason ? '\n\n⚠ 已降级：' + value.fallbackReason : ''
        const fnote = value.freshnessNote ? '\n\n⚠ ' + value.freshnessNote : ''
        return [{ type: 'text', text: head + fallback + lines.join('') + fnote }]
      },
    },
    async execute(args) {
      const k = Math.min(Math.max(Math.round(args.k || 5), 1), 10)
      // 与 MCP 面同源：混合检索 + 索引新鲜度（陈旧时明说"片段可能是旧内容"）。
      const { hits, freshness, effectiveMode, requestedMode, fallbackReason } = await mem().searchDetailed(args.query, k, {
        domain: args.domain,
        scope: args.scope,
        kind: args.kind,
        memoryClass: args.memoryClass,
        pathPrefix: args.pathPrefix,
        rootDir: args.rootDir,
        language: args.language,
        includeExpired: args.includeExpired === true,
        mode: args.mode,
        maxPerFile: args.maxPerFile,
        mmrLambda: args.mmrLambda,
      })
      return {
        embed: mem().embeddingStatus().embed,
        mode: effectiveMode,
        requestedMode,
        fallbackReason: fallbackReason ?? null,
        hits: hits.map(searchHitView),
        freshness,
        freshnessNote: freshness.note,
      }
    },
  }),
  defineTool({
    name: 'memory_save',
    description: dshDescription('memory_save'),
    parameters: dshParameters('memory_save'),
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          saved: { type: 'boolean' }, key: { type: 'string' }, error: { type: 'string' },
          id: { type: 'string' }, kind: { type: 'string' }, memoryClass: { type: 'string' }, scope: { type: 'string' },
          hasVector: { type: 'boolean' },
          expiresAt: { type: 'string' },
          validFrom: { type: 'string' },
          validTo: { type: 'string' },
          notYetEffective: { type: 'boolean' },
          temporalGuardNote: { type: 'string' },
          notApplicableWhen: { type: 'string' },
          deduped: { type: 'boolean' },
          mergedIntoKey: { type: 'string' },
          mergedIntoId: { type: 'string' },
          mergeSimilarity: { type: 'number' },
          potentialConflicts: { type: 'array', items: { type: 'object', additionalProperties: true } },
          supersededIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        if (value.unknown) return [{ type: 'text', text: '保存结果未知，请先 recall 核对，未自动重试。' }]
        if (!value.saved) return [{ type: 'text', text: '保存被拒绝：' + value.error }]
        if (value.deduped) {
          return [{
            type: 'text',
            text: `已自动归并强化既有记忆：${value.mergedIntoKey || value.key} [id=${value.mergedIntoId || value.id}]（similarity=${value.mergeSimilarity ?? 1}，未新建重复条目，已累加访问计数并合并标签）。`,
          }]
        }
        const kindText = value.kind === 'pitfall' ? '⛔ pitfall/避坑' : value.kind
        const lines = ['已记住：' + value.key + (kindText ? '（' + kindText + '）' : '') + (value.memoryClass ? ' [' + value.memoryClass + ']' : '')]
        if (value.notApplicableWhen) lines.push('不适用边界：' + truncateSafe(stripLoneSurrogates(value.notApplicableWhen), 200))
        if (value.notYetEffective && value.validFrom) lines.push('⏳ 双时态待生效：validFrom=' + value.validFrom)
        if (value.validTo) lines.push('双时态计划失效：validTo=' + value.validTo)
        if (value.temporalGuardNote) lines.push('🛡 时态护栏：检测到项目排期软截止期，已自动保留为长期有效（避免误设 ttlDays 到期自毁）')
        if (value.memoryClass === 'semantic' && !value.hasVector) lines.push('已写入 SQLite，已加入向量队列。默认使用本地全文检索。')
        if (value.scope) lines.push('scope=' + value.scope + (value.expiresAt ? '  expiresAt=' + value.expiresAt : (value.validTo ? '  validTo=' + value.validTo : '  （永不过期）')))
        if (value.supersededIds && value.supersededIds.length) {
          lines.push('已取代 ' + value.supersededIds.length + ' 条旧版本（memory_recall(includeHistory=true) 可回溯）')
        }
        if (value.potentialConflicts && value.potentialConflicts.length) {
          lines.push('⚠ **同 scope 下有 ' + value.potentialConflicts.length + ' 条高相似的不同 key 记忆**（可能是重复或冲突，未阻断保存）：')
          for (const conflict of value.potentialConflicts) {
            lines.push('  - ' + conflict.key + '（similarity=' + conflict.similarity + '，' + (conflict.kind || 'fact') + '）：' +
              truncateSafe(neutralizeUntrustedBoundary(redactSensitive(String(conflict.value || '').replace(/\s*\n\s*/g, ' '))), 120))
          }
          lines.push('下一步：确认是否应该合并/忘记其中一条（memory_list / memory_forget / memory_consolidate），或下次传 dedupe=true 自动归并。')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      try {
        const row = await mem().rememberAsync(args.key, args.value, args.scope || 'global', {
          kind: args.kind,
          memoryClass: args.memoryClass,
          reason: args.reason,
          evidence: args.evidence,
          notApplicableWhen: args.notApplicableWhen,
          ttlDays: args.ttlDays,
          importance: args.importance,
          confidence: args.confidence,
          tags: args.tags,
          pinned: args.pinned === true,
          supersedes: args.supersedes,
          dedupe: args.dedupe,
          anchorDates: args.anchorDates,
          validFrom: args.validFrom,
          validTo: args.validTo,
          source: buildProducer({ runtime: 'dsh' }),
        })
        recordSessionMemorySave()
        return { saved: true, ...row }
      } catch (e) {
        return { saved: false, key: args.key, error: e.message, ...(e.code ? { errorCode: e.code, retryable: e.retryable === true, retryAfterMs: e.retryAfterMs, writesApplied: e.writesApplied, unknown: e.unknown === true, incomplete: e.incomplete === true } : {}) }
      }
    },
  }),
  defineTool({
    name: 'memory_recall',
    description: dshDescription('memory_recall'),
    parameters: dshParameters('memory_recall'),
    isConcurrencySafe: () => true, // P1-1c 只读（真源 lib/tool-registry READ_ONLY）
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          found: { type: 'boolean' }, id: { type: 'string' }, sourceType: { type: 'string' },
          key: { type: 'string' }, value: { type: 'string' }, text: { type: 'string' },
          relPath: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' },
          totalLines: { type: 'integer' }, hasMore: { type: 'boolean' }, nextStartLine: { type: 'integer' },
          continueHint: { type: 'string' }, matchedSection: { type: 'object', additionalProperties: true },
          sectionNotFound: { type: 'boolean' }, requestedSection: { type: 'string' },
          availableSections: { type: 'array', items: { type: 'string' } },
          filePath: { type: 'string' }, writtenBytes: { type: 'integer' }, totalChars: { type: 'integer' },
          kind: { type: 'string' }, reason: { type: 'string' }, scope: { type: 'string' },
          source: { type: 'object', additionalProperties: true },
          expiresAt: { type: 'string' }, expiresAtMs: { type: 'number' },
          validFrom: { type: 'string' }, validFromMs: { type: 'number' },
          validTo: { type: 'string' }, validToMs: { type: 'number' },
          notYetEffective: { type: 'boolean' },
          expired: { type: 'boolean' }, accessCount: { type: 'number' },
          history: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        if (!value.found) return [{ type: 'text', text: '没有找到记录：' + (value.error || value.id || value.key || '(未提供 key 或 id)') }]
        if (value.sectionNotFound) {
          const avail = Array.isArray(value.availableSections) && value.availableSections.length
            ? '；可用章节：' + value.availableSections.join('、')
            : '（当前记录无 Markdown 标题章节）'
          return [{ type: 'text', text: `未找到章节 "${value.requestedSection || ''}"${avail}` }]
        }
        if (value.filePath) {
          const label = value.sourceType === 'workspace'
            ? ('工作区分块 ' + (value.relPath || value.id))
            : ('记忆 ' + (value.scope || 'global') + '/' + (value.key || value.id))
          return [{
            type: 'text',
            text: `已无损旁路展开 ${label} 到本地文件：${value.filePath}（共 ${value.totalChars ?? '?'} 字符 / ${value.writtenBytes ?? '?'} 字节，未内联灌入对话以保护 Prefix Cache）。`,
          }]
        }
        const continueFooter = value.hasMore && value.continueHint
          ? `\n…（已输出至 L${value.endLine ?? '?'} / 共 ${value.totalLines ?? '?'} 行；续读请调用：${value.continueHint}）`
          : ''
        if (value.sourceType === 'workspace') {
          const range = Number.isFinite(Number(value.startLine))
            ? (' L' + value.startLine + (Number.isFinite(Number(value.endLine)) ? '-L' + value.endLine : ''))
            : ''
          const secBadge = value.matchedSection?.headingPath ? ` · § ${value.matchedSection.headingPath}` : ''
          return [{
            type: 'text',
            text: `[workspace] ${value.relPath || value.absPath || value.id}${range}${secBadge}` +
              (value.symbolName ? ` · ${value.symbolName}` : '') +
              '\n' + neutralizeUntrustedBoundary(redactSensitive(String(value.text ?? ''))) +
              continueFooter,
          }]
        }
        const meta = {
          id: value.id,
          kind: value.kind,
          reason: value.reason,
          ...(value.notApplicableWhen ? { notApplicableWhen: value.notApplicableWhen } : {}),
          ...(value.matchedSection?.headingPath ? { section: value.matchedSection.headingPath } : {}),
          ...(Number.isFinite(Number(value.startLine)) && Number.isFinite(Number(value.totalLines))
            ? { lines: `${value.startLine}-${value.endLine}/${value.totalLines}` }
            : {}),
          scope: value.scope,
          source: value.source,
          ...(value.validFrom ? { validFrom: value.validFrom } : {}),
          ...(value.validTo ? { validTo: value.validTo } : {}),
          ...(value.notYetEffective ? { notYetEffective: true } : {}),
          expiresAt: value.expiresAt,
          expired: value.expired,
          accessCount: value.accessCount,
        }
        const safeVal = neutralizeUntrustedBoundary(redactSensitive(String(value.value ?? '')))
        const lines = [(value.key || value.id) + ' = ' + safeVal + continueFooter, JSON.stringify(meta)]
        if (Array.isArray(value.history) && value.history.length) {
          lines.push('历史版本（旧 → 更旧）：')
          for (const row of value.history) {
            lines.push('  - ' + (row.updatedAt ? new Date(Number(row.updatedAt)).toISOString() : '?') + '  ' +
              truncateSafe(neutralizeUntrustedBoundary(redactSensitive(String(row.value ?? '').replace(/\s*\n\s*/g, ' '))), 200))
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      if (!args.key && !args.id) {
        return { found: false, error: 'memory_recall 需要提供 key 或 id' }
      }
      try {
        const r = await mem().recallAsync(args.key, args.scope || 'global', {
          id: args.id,
          includeHistory: args.includeHistory === true,
          touch: args.touch !== false,
          toFile: args.toFile === true,
          section: args.section,
          lines: args.lines,
          maxTokens: args.maxTokens,
        })
        if (!r) return { found: false, ...(args.key ? { key: args.key } : {}), ...(args.id ? { id: args.id } : {}) }
        if (args.toFile === true && r.filePath) {
          // toFile 旁路模式下只返回路径与摘要预览，避免把数千字正文再重复塞回工具 JSON
          const copy = { ...r }
          if (typeof copy.value === 'string' && copy.value.length > 300) copy.value = truncateSafe(redactSensitive(copy.value), 300) + '…（全文已写入 filePath）'
          if (typeof copy.text === 'string' && copy.text.length > 300) copy.text = truncateSafe(redactSensitive(copy.text), 300) + '…（全文已写入 filePath）'
          return { found: true, ...copy }
        }
        return { found: true, ...r }
      } catch (e) {
        return { found: false, ...(args.key ? { key: args.key } : {}), ...(args.id ? { id: args.id } : {}), error: e.message }
      }
    },
  }),
  defineTool({
    name: 'memory_forget',
    description: dshDescription('memory_forget'),
    parameters: dshParameters('memory_forget'),
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          forgotten: { type: 'boolean' }, key: { type: 'string' },
          deleted: { type: 'number' }, archivedIds: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.unknown
          ? '删除结果未知，请先 recall 核对，未自动重试。'
          : value.error
            ? '删除未完成：' + value.error
            : value.forgotten
              ? ('已忘记：' + value.key + (value.deleted > 1 ? '（' + value.deleted + ' 个版本）' : '') + (value.hard ? '（硬删除）' : '（软归档，可用 memory_list status=archived 查看）'))
              : '没有找到记忆：' + value.key,
      }],
    },
    async execute(args) {
      try {
        const result = await mem().forgetAsync(args.key, args.scope || 'global', { hard: args.hard === true })
        return { forgotten: result.deleted > 0, deleted: result.deleted, archivedIds: result.archivedIds || [], hard: args.hard === true, key: args.key }
      } catch (error) {
        return { forgotten: false, key: args.key, error: error.message, errorCode: error.code, retryable: error.retryable === true, writesApplied: error.writesApplied, unknown: error.unknown === true }
      }
    },
  }),
  defineTool({
    name: 'memory_status',
    description: dshDescription('memory_status'),
    parameters: dshParameters('memory_status'),
    isConcurrencySafe: () => true, // P1-1c 只读（真源 lib/tool-registry READ_ONLY）
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          chunks: { type: 'integer' }, kvEntries: { type: 'integer' },
          files: { type: 'integer' }, expired: { type: 'integer' },
          byKind: { type: 'object', additionalProperties: true },
          byMemoryClass: { type: 'object', additionalProperties: true },
          pendingSemanticEmbeddings: { type: 'integer' }, failedSemanticEmbeddings: { type: 'integer' }, blockedSemanticEmbeddings: { type: 'integer' },
          semanticVectorState: { type: 'string' }, activePendingSemanticEmbeddings: { type: 'integer' }, semanticVectorNote: { type: 'string' },
          byStatus: { type: 'object', additionalProperties: true },
          storageEngine: { type: 'string' },
          vectorBackend: { type: 'string' },
          vectorEndpoint: { type: 'string' },
          vectorStats: { type: 'object', additionalProperties: true },
          memoryVectorStats: { type: 'object', additionalProperties: true },
          dbBytes: { type: 'number' },
          embed: { type: 'string' }, embedEndpoint: { type: 'string' }, note: { type: 'string' },
          workspaceEmbedEndpoint: { type: 'string' }, memoryEmbedEndpoint: { type: 'string' },
          project: { type: 'string' }, dataDir: { type: 'string' },
          timing: { type: 'object', additionalProperties: true },
        },
      },
      // BV-07：`embedEndpoint`/`note` 一直在数据层（MCP 面的 jtext 能看见），但 DSH 面的渲染
      // 只印 `embed` 标签 —— 于是 agent 看到"（MiniMax embo-01）"，**无从判断内容有没有出本机**，
      // 而它正是隐私承诺的唯一依据。远端必须在默认视图里写明。
      render: (_args, value) => {
        // ⚠ F-054（2026-09-14 在真机上撞见）：**渲染层判 remote 靠 `value.embedEndpoint`，
        //   而 `execute` 根本没返回这个字段** ⇒ 永远走 else 分支，对用户说
        //   「embedding **在本机完成：内容未离开本机**」。而当时 embedding 实际走的是远程 API，
        //   我刚把 2578 个分块发到 api.minimax.chat。**一条关于隐私的假承诺。**
        //   根因与 F-049/F-051 同族：**改了一半** —— 当初只修了渲染，忘了从 execute 把字段带出来。
        //   现在渲染层对"字段缺失"**不再当成本地**：缺字段就明说"判不了"，绝不替它下"没出本机"的结论。
        const ep = value.embedEndpoint
        const head = `记忆库：${value.chunks} 分块 / ${value.files ?? '?'} 个文件 / ${value.kvEntries} 条记忆（${value.embed}，embedding=${ep || '**判不了（本工具没回报该字段）**'}）` +
          `\n存储引擎：${value.storageEngine || '未知'}；数据库 ${value.dbBytes != null ? Math.round(value.dbBytes / 1024) + 'KB' : '?'}` +
          (value.byKind ? `\n类型：${JSON.stringify(value.byKind)}；已过期 ${value.expired}` : '') +
          (value.byMemoryClass
            ? (value.semanticVectorState === 'deferred_local'
              ? `\n记忆层：${JSON.stringify(value.byMemoryClass)}；语义向量暂缓（纯本地 FTS5 检索中，可选队列保留 ${value.pendingSemanticEmbeddings ?? 0} 条）；已阻止向量化 ${value.blockedSemanticEmbeddings ?? 0}`
              : `\n记忆层：${JSON.stringify(value.byMemoryClass)}；语义向量待处理 ${value.pendingSemanticEmbeddings ?? 0}；已阻止向量化 ${value.blockedSemanticEmbeddings ?? 0}`)
            : '') +
          (value.byStatus ? `\n状态：${JSON.stringify(value.byStatus)}` : '') +
          (value.vectorStats ? `\n工作区向量：${value.vectorStats.count ?? '?'} 条 / ${value.vectorStats.dim || 0} 维` : '') +
          (value.memoryVectorStats ? `\n记忆向量：${value.memoryVectorStats.count ?? '?'} 条 / ${value.memoryVectorStats.dim || 0} 维` : '')
        if (ep === undefined || ep === null || ep === '') {
          return [{ type: 'text', text: head + `\n⚠ **无法判断 embedding 有没有出本机**（工具没回报 embedEndpoint）。` +
            `\n**不要向用户承诺"数据不外传"**；要判断请直接看 \`memory.status().embedEndpoint\`，或检查有没有配 API key。` }]
        }
        const workspaceEndpoint = value.workspaceEmbedEndpoint || 'unknown'
        const memoryEndpoint = value.memoryEmbedEndpoint || ep
        return [{
          type: 'text',
          text: head +
            (String(workspaceEndpoint).startsWith('remote')
              ? `\n工作区文件分块和查询会发到 ${workspaceEndpoint}。`
              : `\n工作区文件分块留在本机（${workspaceEndpoint}）。`) +
            (String(memoryEndpoint).startsWith('remote')
              ? `\n语义记忆摘要和记忆检索 query 会发到 ${memoryEndpoint}。`
              : `\n语义记忆使用本地检索（${memoryEndpoint}）。`) +
            (value.note ? `\n（${value.note}）` : ''),
        }]
      },
    },
    async execute() {
      const s = await mem().statusAsync()
      // ⚠ F-054：**必须把渲染层要用的字段一起带出来**。少了 `embedEndpoint`，渲染就只能瞎猜，
      //   而它猜的方向是"本地/安全" —— 一个字段漏传 = 一句隐私假承诺。
      return {
        chunks: s.chunks,
        files: s.files,
        kvEntries: s.kvEntries,
        byKind: s.byKind,
        byMemoryClass: s.byMemoryClass,
        pendingSemanticEmbeddings: s.pendingSemanticEmbeddings,
        semanticVectorState: s.semanticVectorState,
        activePendingSemanticEmbeddings: s.activePendingSemanticEmbeddings,
        semanticVectorNote: s.semanticVectorNote,
        failedSemanticEmbeddings: s.failedSemanticEmbeddings,
        blockedSemanticEmbeddings: s.blockedSemanticEmbeddings,
        byStatus: s.byStatus,
        expired: s.expired,
        storageEngine: s.storageEngine,
        vectorBackend: s.vectorBackend,
        vectorEndpoint: s.vectorEndpoint,
        vectorStats: s.vectorStats,
        memoryVectorStats: s.memoryVectorStats,
        dbBytes: s.dbBytes,
        embed: s.embed,
        embedEndpoint: s.embedEndpoint,
        workspaceEmbedEndpoint: s.workspaceEmbedEndpoint,
        memoryEmbedEndpoint: s.memoryEmbedEndpoint,
        note: s.note,
        project: s.project,
        dataDir: s.dataDir,
        timing: s.timing,
      }
    },
  }),
  defineTool({
    name: 'memory_list',
    description: dshDescription('memory_list'),
    parameters: dshParameters('memory_list'),
    isConcurrencySafe: () => true, // 只读（真源 lib/tool-registry READ_ONLY）
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          count: { type: 'integer' },
          memories: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const rows = Array.isArray(value.memories) ? value.memories : []
        if (!rows.length) return [{ type: 'text', text: '没有匹配的记忆（可按 scope/kind/tag 放宽条件，或 includeExpired=true）。' }]
        const lines = rows.map((row, i) =>
          '\n[' + (i + 1) + '] ' + (row.scope || 'global') + '/' + row.key + ' [' + (row.memoryClass || 'fact') + '] (' + (row.kind === 'pitfall' ? '⛔ pitfall' : (row.kind || 'fact')) + ')' +
          (row.pinned ? ' [pinned]' : '') + (row.notYetEffective ? ' [⏳待生效]' : '') + (row.expired ? ' [expired]' : '') +
          '  importance=' + row.importance + ' confidence=' + row.confidence +
          (row.validTo ? '  validTo=' + row.validTo : '') +
          (row.expiresAt ? '  expiresAt=' + row.expiresAt : '') +
          (row.notApplicableWhen ? '\n    [不适用条件：' + truncateSafe(neutralizeUntrustedBoundary(redactSensitive(String(row.notApplicableWhen))), 140) + ']' : '') +
          '\n    ' + truncateSafe(neutralizeUntrustedBoundary(redactSensitive(String(row.value || '').replace(/\s*\n\s*/g, ' '))), 300))
        return [{ type: 'text', text: '共 ' + rows.length + ' 条记忆' + lines.join('') }]
      },
    },
    async execute(args) {
      const status = args.status === 'all' ? null : (args.status || 'active')
      const memories = await mem().listMemoriesAsync({
        scope: args.scope,
        kind: args.kind,
        memoryClass: args.memoryClass,
        tag: args.tag,
        status,
        includeExpired: args.includeExpired === true,
        limit: args.limit,
        offset: args.offset,
        now: Date.now(),
      })
      return {
        count: memories.length,
        memories: memories.map((row) => ({
          id: row.id,
          scope: row.scope,
          key: row.key,
          value: row.value,
          kind: row.kind,
          memoryClass: row.memoryClass,
          evidence: row.evidence,
          notApplicableWhen: row.notApplicableWhen,
          reason: row.reason,
          tags: row.tags,
          importance: row.importance,
          confidence: row.confidence,
          pinned: row.pinned,
          status: row.status,
          validFrom: row.validFrom,
          validTo: row.validTo,
          ...(row.notYetEffective ? { notYetEffective: true } : {}),
          expiresAt: row.expiresAt,
          expired: row.expired,
          updatedAt: row.updatedAt,
          accessCount: row.accessCount,
        })),
      }
    },
  }),
  defineTool({
    name: 'memory_context',
    description: dshDescription('memory_context'),
    parameters: dshParameters('memory_context'),
    isConcurrencySafe: () => true, // 只读（真源 lib/tool-registry READ_ONLY）
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          scope: { type: 'string' },
          tokenBudget: { type: 'integer' },
          usedTokens: { type: 'integer' },
          omittedCount: { type: 'integer' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          tiers: { type: 'array', items: { type: 'object', additionalProperties: true } },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const items = Array.isArray(value.items) ? value.items : []
        const head = '工作记忆：' + items.length + ' 条 / 预算 ' + (value.tokenBudget ?? '?') + ' tokens（实际 ' + (value.usedTokens ?? 0) + '，省略 ' + (value.omittedCount ?? 0) + '）'
        return [{ type: 'text', text: value.text ? head + '\n\n' + value.text : head + '\n（没有可用的置顶/约定/流程或相关记忆。）' }]
      },
    },
    async execute(args) {
      return mem().assembleContextAsync({
        scope: args.scope || 'global',
        query: args.query || '',
        tokenBudget: args.tokenBudget ?? 1200,
        includeGlobal: args.includeGlobal !== false,
      })
    },
  }),
  defineTool({
    name: 'memory_vectorize_pending',
    description: dshDescription('memory_vectorize_pending'),
    parameters: dshParameters('memory_vectorize_pending'),
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          processed: { type: 'integer' }, failed: { type: 'integer' }, pending: { type: 'integer' },
          deferred: { type: 'boolean' }, reason: { type: 'string' }, embed: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.deferred
          ? `语义向量化暂缓：当前使用纯本地 FTS5 检索（可选队列保留 ${value.pending ?? 0} 条）。如需建立语义向量，可设置 DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=ollama（本机模型，零外发）、minimax 或 openai-compatible 后重跑本工具。`
          : `语义向量队列处理完成：新增向量 ${value.processed ?? 0} 条，失败 ${value.failed ?? 0} 条，待处理 ${value.pending ?? 0} 条（${value.embed || 'embedding provider'}）。`,
      }],
    },
    async execute(args) {
      const result = await mem().processPendingSemanticEmbeddingsAsync({
        limit: args.limit ?? 50,
        budgetMs: args.budgetMs ?? 30000,
      })
      return { ...result, embed: mem().memoryEmbed.label }
    },
  }),
  defineTool({
    name: 'memory_consolidate',
    description: dshDescription('memory_consolidate'),
    parameters: dshParameters('memory_consolidate'),
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          dryRun: { type: 'boolean' },
          scope: { type: 'string' },
          scanned: { type: 'integer' },
          archived: { type: 'integer' },
          expiredToArchive: { type: 'array', items: { type: 'object', additionalProperties: true } },
          duplicatesToMerge: { type: 'array', items: { type: 'object', additionalProperties: true } },
          staleToArchive: { type: 'array', items: { type: 'object', additionalProperties: true } },
          applied: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const expired = Array.isArray(value.expiredToArchive) ? value.expiredToArchive : []
        const duplicates = Array.isArray(value.duplicatesToMerge) ? value.duplicatesToMerge : []
        const stale = Array.isArray(value.staleToArchive) ? value.staleToArchive : []
        const head = (value.dryRun ? '记忆整合预览（未写库）' : '记忆整合已执行') +
          '：扫描 ' + (value.scanned ?? 0) + ' 条；过期待归档 ' + expired.length +
          '，近似重复 ' + duplicates.length +
          '，陈旧 debug ' + stale.length +
          (value.dryRun ? '' : '，实际归档/取代 ' + (value.archived ?? 0) + ' 条')
        const lines = [head]
        const sample = (label, rows, format) => {
          if (!rows.length) return
          lines.push(label)
          for (const row of rows.slice(0, 5)) lines.push('  - ' + format(row))
          if (rows.length > 5) lines.push('  …（共 ' + rows.length + ' 条）')
        }
        sample('过期：', expired, (row) => row.scope + '/' + row.key + '（过期 ' + row.expiredDays + ' 天）')
        sample('重复：', duplicates, (row) => row.scope + '/' + row.key + ' → 被 ' + row.supersededByKey + ' 取代（similarity=' + row.similarity + '）')
        sample('陈旧 debug：', stale, (row) => row.scope + '/' + row.key + '（activation=' + row.activation + '）')
        if (value.dryRun) lines.push('下一步：确认后传 dryRun=false 才会真正归档/标记取代（历史保留在 memory_audit）。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      return mem().consolidateAsync({
        scope: args.scope,
        dryRun: args.dryRun !== false,
        pruneExpiredDays: args.pruneExpiredDays,
        duplicateThreshold: args.duplicateThreshold,
      })
    },
  }),
]

/** 运维面工具集合：当设置 DSH_MEMORY_TOOL_MODE=compact 时仅通过 /memory 斜杠命令与面板暴露，为模型省下每轮 Schema Token。 */
const OPS_TOOL_NAMES = new Set([
  'memory_index',
  'memory_status',
  'memory_vectorize_pending',
  'memory_consolidate',
])

function activeTools() {
  const mode = String(envOr('DSH_MEMORY_TOOL_MODE') || 'full').trim().toLowerCase()
  const all = tools()
  if (mode === 'compact' || mode === 'core') {
    return all.filter((tool) => !OPS_TOOL_NAMES.has(tool.name))
  }
  return all
}

// ---------------------------------------------------------------------------
// Cordis 会话生命周期追踪（借鉴 billion-context dsh-native.ts：Subagent 识别 + Prefix-Cache 安全注入）
// ---------------------------------------------------------------------------
const sessionLedger = new Map() // sid -> { bootstrapped: boolean, turns: number, saves: number, scope: string }
let lastActiveSid = null

function inferDefaultScope() {
  const explicit = envOr('DSH_MEMORY_DEFAULT_SCOPE')
  if (explicit) return explicit
  const root = envOr('DSH_BUILD_REPO_ROOT') || envOr('DSH_BUILD_CLIENT_ROOT') || process.cwd()
  return root ? basename(resolve(root)) : 'global'
}

function recordSessionMemorySave() {
  if (!lastActiveSid) return
  const state = sessionLedger.get(lastActiveSid)
  if (state) state.saves++
}

/**
 * 判定当前会话是否为 DSH 临时 Subagent（携带 parentSession 但 isSeeded !== true）：
 * Subagent 运行独立窄任务，不回放父历史，跳过全局记忆自动注入以避免污染子代理上下文。
 */
export function isUnseededSubagentSession(ctx, sid) {
  try {
    const agent = (sid && typeof ctx?.agents?.get === 'function' ? ctx.agents.get(sid) : null)
      || (typeof ctx?.agents?.currentInitiator === 'function' ? ctx.agents.currentInitiator() : null)
    const header = agent?.session?.header
    if (!header) return false
    const parent = header.parentSession
    if (typeof parent === 'string' && parent.length > 0 && parent !== sid && header.isSeeded !== true) {
      return true
    }
  } catch { /* fail-open: 宿主未暴露 agents 服务时按普通会话处理 */ }
  return false
}

function extractFirstUserQuery(messages) {
  if (!Array.isArray(messages)) return ''
  for (const msg of messages) {
    if (!msg || msg.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content.slice(0, 500)
    if (Array.isArray(msg.content)) {
      const part = msg.content.find((p) => p && (p.type === 'text' || typeof p.text === 'string'))
      if (part?.text) return String(part.text).slice(0, 500)
    }
  }
  return ''
}

/**
 * Turn-1 首轮工作记忆静默预热（零 Prefix-Cache 破坏）：
 * 只在会话首轮（用户消息数 <= 1）且非 Subagent、非辅助 purpose 时，将装配好的工作记忆附加到首条 user 消息头部或一次性缓存在会话账本中。
 * 绝不按轮动态修改 systemPrompt（否则每轮都会击穿 index 0 的 Prefix Cache）。
 */
function attachTurn1WorkingMemory(ctx, options) {
  const sid = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null
  if (!sid) return
  // 跳过标题生成、自动审查等宿主辅助请求（DSH 会在辅助请求上打 options.purpose）
  if (typeof options?.purpose === 'string' && options.purpose.length > 0) return
  if (String(envOr('DSH_MEMORY_AUTO_CONTEXT') || '1') === '0') return
  if (isUnseededSubagentSession(ctx, sid)) return

  lastActiveSid = sid
  let entry = sessionLedger.get(sid)
  if (!entry) {
    if (sessionLedger.size > 256) {
      const oldest = sessionLedger.keys().next().value
      if (oldest) sessionLedger.delete(oldest)
    }
    entry = { bootstrapped: false, turns: 0, saves: 0, scope: inferDefaultScope(), cachedBlock: null }
    sessionLedger.set(sid, entry)
  }
  entry.turns++

  const messages = Array.isArray(options?.messages) ? options.messages : null
  if (!messages || messages.length === 0) return

  if (!entry.bootstrapped) {
    entry.bootstrapped = true
    const userMsgs = messages.filter((m) => m && m.role === 'user')
    if (userMsgs.length === 1) {
      try {
        const query = extractFirstUserQuery(messages)
        const assembled = mem().assembleContext({
          scope: entry.scope,
          query,
          tokenBudget: 800,
          includeGlobal: true,
        })
        if (assembled?.items?.length > 0 && assembled.text) {
          entry.cachedBlock = renderBootstrapMemoryBlock({ scope: assembled.scope, text: assembled.text })
        }
      } catch { /* 同步读取忙或空库时静默跳过，绝不阻断模型请求 */ }
    }
  }

  // 若首轮生成了预热块，稳定锚定在第一条 user 消息头部（保证后续轮次重放该消息时前缀字节 100% 恒定，不破坏 Prefix Cache）
  if (entry.cachedBlock) {
    const firstUser = messages.find((m) => m && m.role === 'user')
    if (firstUser) {
      if (typeof firstUser.content === 'string' && !firstUser.content.includes('<dsh-memory-bootstrap')) {
        firstUser.content = entry.cachedBlock + firstUser.content
      } else if (Array.isArray(firstUser.content)) {
        const textPart = firstUser.content.find((p) => p && p.type === 'text' && typeof p.text === 'string')
        if (textPart && !textPart.text.includes('<dsh-memory-bootstrap')) {
          textPart.text = entry.cachedBlock + textPart.text
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// DSH 原生斜杠命令：/memory [status|context|consolidate|vectorize|index <path>|list [scope]|search <query>]
// ---------------------------------------------------------------------------
export async function handleMemorySlashCommand(invocation, ctx = null) {
  const raw = String(invocation?.rawInput ?? '').trim()
  const cleaned = raw.replace(/^\/memory\b/i, '').trim()
  const [sub = 'status', ...rest] = cleaned ? cleaned.split(/\s+/) : ['status']
  const argText = rest.join(' ').trim()
  const action = sub.toLowerCase()

  try {
    if (action === 'man' || (action === 'help' && argText)) {
      if (!argText) {
        return { kind: 'success', text: renderDomainManual({ prefix: 'memory_', lang: 'zh' }) }
      }
      const allNames = new Set(registryToolNames())
      const normalized = allNames.has(argText)
        ? argText
        : (allNames.has('memory_' + argText) ? ('memory_' + argText) : null)
      if (!normalized) {
        return { kind: 'error', text: `未找到工具 "${argText}"。可用 memory 工具：${[...allNames].filter((n) => n.startsWith('memory_')).join(', ')}` }
      }
      return { kind: 'success', text: renderToolManual(normalized, { lang: 'zh' }) }
    }

    if (action === 'help' || action === '?') {
      return {
        kind: 'success',
        text: [
          'dsh-memory 斜杠命令用法：',
          '  /memory [status]            — 查看存储引擎、分块/记忆规模、向量队列与 billion-context 协同状态',
          '  /memory context [scope]     — 预览指定项目 scope（默认自动推断）的工作记忆装配结果',
          '  /memory list [scope]        — 列出最近活跃的认知记忆',
          '  /memory search <query>      — 执行混合检索（记忆 + 工作区索引）',
          '  /memory index <absPath>     — 增量索引指定工作区目录',
          '  /memory consolidate [apply] — 预览（默认）或执行（加 apply）过期/重复/陈旧记忆整合',
          '  /memory vectorize           — 立即处理待向量化的 semantic 记忆队列',
          '  /memory export [scope]      — 导出人类可读的 Markdown 记忆原件手册（含取代历史链与读侧脱敏）',
          '  /memory man [tool]          — 查看由注册表自动生成的工具调用签名（SYNOPSIS）与安全提示手册',
        ].join('\n'),
      }
    }

    if (action === 'status') {
      const s = await mem().statusAsync()
      const bili = detectBiliCoexistence(ctx)
      const toolMode = String(envOr('DSH_MEMORY_TOOL_MODE') || 'full').trim().toLowerCase()
      return {
        kind: 'success',
        text: [
          `dsh-memory 状态（project=${s.project}，engine=${s.storageEngine}，db=${Math.round((s.dbBytes || 0) / 1024)}KB）`,
          `· 工作区索引：${s.files} 个文件 / ${s.chunks} 个分块（向量：${s.vectorStats?.count ?? 0} 条，endpoint=${s.workspaceEmbedEndpoint}）`,
          `· 认知记忆：${s.kvEntries} 条活跃 ${JSON.stringify(s.byKind)} | 层级 ${JSON.stringify(s.byMemoryClass)}（endpoint=${s.memoryEmbedEndpoint}）`,
          `· 语义向量队列：${s.semanticVectorNote}`,
          `· 宿主协同：billion-context=${bili ? '已检测并激活折叠前沉淀纪律' : '未激活'} | 工具暴露模式=${toolMode}（${activeTools().length}/10 个工具）`,
        ].join('\n'),
      }
    }

    if (action === 'context') {
      const scope = argText || inferDefaultScope()
      const res = await mem().assembleContextAsync({ scope, tokenBudget: 1200, includeGlobal: true })
      return {
        kind: 'success',
        text: res.text
          ? `工作记忆预览（scope=${res.scope}，${res.items.length} 条，${res.usedTokens}/${res.tokenBudget} tokens）：\n\n${res.text}`
          : `scope=${scope}（含 global）下暂无活跃记忆。`,
      }
    }

    if (action === 'list') {
      const scope = argText || undefined
      const rows = await mem().listMemoriesAsync({ scope, status: 'active', limit: 20 })
      if (!rows.length) return { kind: 'success', text: `没有活跃记忆${scope ? '（scope=' + scope + '）' : ''}。` }
      const lines = rows.map((r, i) => `[${i + 1}] ${r.scope}/${r.key} [${r.memoryClass}] (${r.kind})${r.pinned ? ' [pinned]' : ''}: ${String(r.value || '').replace(/\s+/g, ' ').slice(0, 120)}`)
      return { kind: 'success', text: `共列出 ${rows.length} 条活跃记忆：\n` + lines.join('\n') }
    }

    if (action === 'search') {
      if (!argText) return { kind: 'error', text: '用法：/memory search <关键词或问题>' }
      const res = await mem().searchDetailed(argText, 5, {})
      if (!res.hits.length) return { kind: 'success', text: `未命中与 "${argText}" 相关的记忆或代码分块（mode=${res.effectiveMode}）。` }
      const lines = res.hits.map((h, i) => h.sourceType === 'memory'
        ? `[${i + 1}] [memory] ${h.memory?.scope}/${h.memory?.key} (id=${h.id}, score=${h.score}): ${String(h.memory?.value || '').replace(/\s+/g, ' ').slice(0, 140)}`
        : `[${i + 1}] [workspace] ${h.meta?.file}${lineRange(h.meta || {})} (id=${h.id}, score=${h.score}): ${String(h.meta?.text || '').replace(/\s+/g, ' ').slice(0, 140)}`)
      return { kind: 'success', text: `混合检索命中 ${res.hits.length} 条（mode=${res.effectiveMode}）：\n` + lines.join('\n') }
    }

    if (action === 'index') {
      if (!argText) return { kind: 'error', text: '用法：/memory index <目录绝对路径>' }
      const r = await mem().indexWorkspaceAsync(argText, { budgetMs: 60000 })
      return {
        kind: 'success',
        text: `索引 ${r.stoppedBy === 'done' ? '完成' : '达到预算暂停'}：处理 ${r.processedFiles}/${r.files} 文件，新增 ${r.indexed} 文件（${r.chunks} 分块），跳过 ${r.skipped}，清理 ${r.deleted}，剩余 ${r.remainingFiles}。`,
      }
    }

    if (action === 'consolidate') {
      const applyNow = /^(apply|run|false|--apply)$/i.test(argText)
      const r = await mem().consolidateAsync({ dryRun: !applyNow })
      const summary = `扫描 ${r.scanned} 条：过期待归档 ${r.expiredToArchive.length}，近似重复 ${r.duplicatesToMerge.length}，陈旧 debug ${r.staleToArchive.length}`
      return {
        kind: 'success',
        text: applyNow
          ? `记忆整合已执行（${summary}，实际归档/取代 ${r.archived} 条）。`
          : `记忆整合预览（${summary}）。确认执行请输入：/memory consolidate apply`,
      }
    }

    if (action === 'vectorize') {
      const r = await mem().processPendingSemanticEmbeddingsAsync({ limit: 50, budgetMs: 30000 })
      return {
        kind: 'success',
        text: r.deferred
          ? `语义向量化暂缓（纯本地 FTS5 模式，队列保留 ${r.pending} 条；配置 DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=ollama 可启用本机零外发向量）。`
          : `语义向量化完成：成功 ${r.processed} 条，失败 ${r.failed} 条，剩余待处理 ${r.pending} 条。`,
      }
    }

    if (action === 'export') {
      const scope = argText || undefined
      const r = await mem().exportMarkdownAsync({ scope, includeArchived: false, includeHistory: true, writeFile: true })
      return {
        kind: 'success',
        text: `已导出 ${r.count} 条记忆（scope=${r.scope}）到人类可读 Markdown 手册：${r.filePath}（${r.writtenBytes} 字节）。`,
      }
    }

    return { kind: 'error', text: `未知子命令 "${action}"。输入 /memory help 查看支持的命令。` }
  } catch (err) {
    return { kind: 'error', text: 'dsh-memory 命令执行失败：' + (err instanceof Error ? err.message : String(err)) }
  }
}

// ---------------------------------------------------------------------------
// Loopback-only Web API 路由（供侧边栏「长期记忆」检视面板调用）
// ---------------------------------------------------------------------------
function isLoopbackRequest(request) {
  const address = request?.socket?.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const host = request?.headers?.host
  if (typeof host !== 'string') return false
  let hostUrl
  try { hostUrl = new URL('http://' + host) } catch { return false }
  if (hostUrl.hostname !== '127.0.0.1' && hostUrl.hostname !== 'localhost' && hostUrl.hostname !== '[::1]') return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === hostUrl.host } catch { return false }
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        rejectBody(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
      catch (err) { rejectBody(err) }
    })
    req.on('error', rejectBody)
  })
}

function writeJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function makeWebRoutes(ctx) {
  return [{
    kind: 'prefix',
    path: API,
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) {
        writeJson(res, 403, { error: 'loopback access only' })
        return
      }
      const method = req.method || 'GET'
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const rest = parsedUrl.pathname.slice(API.length) || '/'
      const q = parsedUrl.searchParams

      try {
        if (method === 'GET' && rest === '/status') {
          const s = await mem().statusAsync()
          writeJson(res, 200, { ...s, biliCoexistence: detectBiliCoexistence(ctx) })
          return
        }
        if (method === 'GET' && rest === '/list') {
          const rawStatus = q.get('status') || 'active'
          const status = rawStatus === 'all' ? null : rawStatus
          const now = Date.now()
          const rows = await mem().listMemoriesAsync({
            scope: q.get('scope') || undefined,
            kind: q.get('kind') || undefined,
            status,
            includeExpired: q.get('includeExpired') === '1',
            limit: Math.min(200, Math.max(1, Number(q.get('limit')) || 50)),
            now,
          })
          const enriched = rows.map((r) => ({
            ...r,
            activation: +cognitiveActivation(r, now).activation.toFixed(4),
          }))
          writeJson(res, 200, { count: enriched.length, memories: enriched })
          return
        }
        if (method === 'GET' && rest === '/search') {
          const query = q.get('query') || ''
          const k = Math.min(20, Math.max(1, Number(q.get('k')) || 10))
          const { hits, freshness, effectiveMode, requestedMode, fallbackReason } = await mem().searchDetailed(query, k, {
            scope: q.get('scope') || undefined,
            domain: q.get('domain') || 'all',
          })
          writeJson(res, 200, {
            mode: effectiveMode,
            requestedMode,
            fallbackReason,
            hits: hits.map(searchHitView),
            freshnessNote: freshness.note,
          })
          return
        }
        if (method === 'GET' && rest === '/recall') {
          const id = q.get('id') || undefined
          const key = q.get('key') || undefined
          const scope = q.get('scope') || 'global'
          const r = await mem().recallAsync(key, scope, {
            id,
            includeHistory: q.get('includeHistory') === '1',
            touch: false,
            section: q.get('section') || undefined,
            lines: q.get('lines') || undefined,
            maxTokens: q.get('maxTokens') ? Number(q.get('maxTokens')) : undefined,
          })
          writeJson(res, 200, r ? { found: true, ...r } : { found: false })
          return
        }
        if (method === 'POST' && rest === '/forget') {
          const body = await readJsonBody(req)
          if (!body.key) { writeJson(res, 400, { error: 'key is required' }); return }
          const out = await mem().forgetAsync(body.key, body.scope || 'global', { hard: body.hard === true })
          writeJson(res, 200, { forgotten: out.deleted > 0, ...out })
          return
        }
        if (method === 'POST' && rest === '/consolidate') {
          const body = await readJsonBody(req)
          const out = await mem().consolidateAsync({
            scope: body.scope || undefined,
            dryRun: body.dryRun !== false,
          })
          writeJson(res, 200, out)
          return
        }
        if (method === 'POST' && rest === '/export') {
          const body = await readJsonBody(req)
          const out = await mem().exportMarkdownAsync({
            scope: body.scope || undefined,
            includeArchived: body.includeArchived === true,
            includeHistory: body.includeHistory !== false,
            writeFile: body.writeFile !== false,
          })
          writeJson(res, 200, out)
          return
        }
        writeJson(res, 404, { error: 'not found' })
      } catch (err) {
        writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    },
  }]
}

export function apply(ctx) {
  const disposers = []
  ctx.effect(
    () => {
      for (const tool of activeTools()) {
        disposers.push(ctx.tools.register(tool))
      }
      const guidanceText = buildGuidance(ctx)
      const disposeSection = ctx.systemPrompt.section({ name: 'plugin:dsh-memory', order: SECTION_ORDER, text: guidanceText, interpolate: false })
      return () => {
        for (const d of disposers.splice(0)) {
          if (typeof d === 'function') d()
        }
        disposeSection()
      }
    },
    'dsh-memory: tools',
  )

  // 可选服务注入：全部走软探测（typeof ctx.inject / 属性存在性），保证 headless TUI、老版宿主或测试桩 100% 兼容不报错。
  const registerCommands = (cmdService) => {
    if (!cmdService || typeof cmdService.register !== 'function') return undefined
    return cmdService.register({
      name: 'memory',
      description: '查看或管理 dsh-memory 长期记忆（status / context / list / search / index / consolidate / vectorize）',
      handler: (invocation) => handleMemorySlashCommand(invocation, ctx),
    })
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (sub) => {
      if (typeof sub.effect === 'function') {
        sub.effect(() => {
          const off = registerCommands(sub.commands)
          return () => { if (typeof off === 'function') off() }
        }, 'dsh-memory: slash-commands')
      } else {
        registerCommands(sub.commands)
      }
    })

    ctx.inject(['webServer'], (sub) => {
      const ws = sub.webServer
      if (!ws || typeof ws.register !== 'function') return
      if (typeof sub.effect === 'function') {
        sub.effect(() => {
          const routeDisposers = makeWebRoutes(ctx).map((route) => ws.register(route))
          return () => { for (const off of routeDisposers) if (typeof off === 'function') off() }
        }, 'dsh-memory: web-routes')
      } else {
        for (const route of makeWebRoutes(ctx)) ws.register(route)
      }
    })

    if (typeof ctx.on === 'function') {
      const onEvent = ctx.on.bind(ctx)
      ctx.inject(['llm'], () => {
        onEvent('llm/stream', (options, next) => {
          try { attachTurn1WorkingMemory(ctx, options) } catch { /* never block model stream */ }
          return next()
        })
      })
    }
  } else {
    if (ctx.commands) registerCommands(ctx.commands)
    if (ctx.webServer && typeof ctx.webServer.register === 'function') {
      for (const route of makeWebRoutes(ctx)) ctx.webServer.register(route)
    }
    if (typeof ctx.on === 'function') {
      ctx.on('llm/stream', (options, next) => {
        try { attachTurn1WorkingMemory(ctx, options) } catch { /* never block model stream */ }
        return next()
      })
    }
  }
}
