// 可解释检索排序引擎：RRF 融合 / ACT-R 认知激活 / MMR 多样性重排。
//
// 三个公式各自回答一个问题：
//   1. rrfFuse —— 向量检索的余弦分数与 BM25 的分数**不可直接比**（量纲、分布、
//      词典都不同），唯一可比的只有"名次"。RRF（Reciprocal Rank Fusion）用
//      1/(k + rank) 把两条排名表合成一个可比分数；k=60 是原论文的经验值，
//      它压低头部名次的差距，让"两个检索器都排前面"比"一个检索器排第一"更值钱。
//   2. cognitiveActivation —— 记忆不是"新就好"。艾宾浩斯遗忘曲线给出指数衰减
//      recency（exp(-λ·age)），ACT-R 的 base-level activation 用访问次数给出
//      reinforcement（0.15·log1p(count)，封顶 1.5），再乘重要性、置信度与过期
//      惩罚，得到 0..1.5 的激活度。λ 按记忆类型区分：约定/避坑/流程衰减最慢，
//      调试记录衰减最快（它只对当下有用）。
//   3. applyDiversityAndCap —— 纯按分数取 top-k 会被同一文件/同一主题刷屏。
//      MMR（Maximal Marginal Relevance）在"相关"和"与已选结果不重复"之间做
//      贪心折中；maxPerFile 再给每个来源组一个硬上限。两轮选择保证：先满足
//      上限，若结果不足 k 再放宽上限补足，绝不因为去重而缺结果。
//
// 纯函数模块：不读盘、不联网、不依赖 storage，因此 worker / 主进程 / 子进程
// 可以共用同一份实现，打分口径不会漂移。
import { tokenSet } from "./tokenizer.mjs";

function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(1, Math.max(0, number));
}

/**
 * Reciprocal Rank Fusion（RRF）。
 *
 * 排名是 1-based：第 1 名得 weight/(k+1)，第 2 名得 weight/(k+2)。
 * 归一化基准 maxRrf 取"两个检索器都排第 1"的理论最高分，因此 rrfNorm 落在
 * 0..1；单一检索器命中的结果不会因为另一路为空而被错误地抬成 1。
 *
 * @param {{denseHits?: Array<{id:string,score:number}>, bm25Hits?: Array<{id:string,bm25Score:number}>,
 *          kRrf?: number, denseWeight?: number, bm25Weight?: number}} input
 * @returns {Array<{id:string, rrf:number, rrfNorm:number, denseRank:number|null,
 *          denseScore:number|null, bm25Rank:number|null, bm25Score:number|null}>}
 */
export function rrfFuse({
  denseHits = [],
  bm25Hits = [],
  kRrf = 60,
  denseWeight = 1.0,
  bm25Weight = 1.0,
} = {}) {
  const k = Number.isFinite(Number(kRrf)) && Number(kRrf) > 0 ? Number(kRrf) : 60;
  const dw = Number.isFinite(Number(denseWeight)) ? Number(denseWeight) : 1.0;
  const bw = Number.isFinite(Number(bm25Weight)) ? Number(bm25Weight) : 1.0;
  const dense = (Array.isArray(denseHits) ? denseHits : []).filter((hit) => hit && typeof hit.id === "string");
  const bm25 = (Array.isArray(bm25Hits) ? bm25Hits : []).filter((hit) => hit && typeof hit.id === "string");

  // 同一路里重复的 id 只认第一次（也就是最好的名次），避免一条结果被算两次。
  const denseRank = new Map();
  const denseScore = new Map();
  dense.forEach((hit, index) => {
    if (denseRank.has(hit.id)) return;
    denseRank.set(hit.id, index + 1);
    denseScore.set(hit.id, Number(hit.score));
  });
  const bm25Rank = new Map();
  const bm25Score = new Map();
  bm25.forEach((hit, index) => {
    if (bm25Rank.has(hit.id)) return;
    bm25Rank.set(hit.id, index + 1);
    bm25Score.set(hit.id, Number(hit.bm25Score));
  });

  const maxRrf = ((dense.length ? dw : 0) + (bm25.length ? bw : 0)) / (k + 1);
  const ids = new Set([...denseRank.keys(), ...bm25Rank.keys()]);
  const fused = [];
  for (const id of ids) {
    const dr = denseRank.get(id) ?? null;
    const br = bm25Rank.get(id) ?? null;
    const rrf = (dr ? dw / (k + dr) : 0) + (br ? bw / (k + br) : 0);
    fused.push({
      id,
      rrf,
      rrfNorm: maxRrf > 0 ? rrf / maxRrf : 0,
      denseRank: dr,
      denseScore: dr ? denseScore.get(id) : null,
      bm25Rank: br,
      bm25Score: br ? bm25Score.get(id) : null,
    });
  }
  // 同分按 id 字典序升序：排序必须稳定可复现，不能依赖输入顺序。
  fused.sort((a, b) => b.rrf - a.rrf || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return fused;
}

/**
 * 艾宾浩斯/ACT-R 混合时间衰减系数 λ（单位：1/天）。
 * 约定、永久避坑（pitfall）与流程是"长期契约/防重蹈覆辙"，衰减最慢；调试记录只在当下有用，衰减最快。
 */
const LAMBDA_BY_KIND = Object.freeze({
  convention: 0.002,
  pitfall: 0.0025,
  procedural: 0.004,
  decision: 0.005,
  fact: 0.01,
  debug: 0.07,
});

/**
 * 认知激活度：
 *
 *   recency        = pinned ? 1 : exp(-λ·ageDays)             （艾宾浩斯遗忘曲线）
 *   reinforcement  = min(1.5, 1 + 0.15·log1p(accessCount))    （ACT-R 使用强化）
 *   importance     = 0.6 + 0.4·importance                    （0.6..1.0）
 *   confidence     = 0.7 + 0.3·confidence                    （0.7..1.0）
 *   expiredPenalty = 已过期 ? 0.35 : 1
 *   activation     = min(1.5, recency·reinforcement·importance·confidence·expiredPenalty)
 *
 * 参考时间取 updatedAt / lastAccessedAt / createdAt 的最大值：任何一次写入或
 * 访问都会重置遗忘曲线，这符合"用过的记忆更牢"的直觉。
 *
 * @param {object} memory 记忆行（时间戳为毫秒；也接受 ISO 字符串的 expiresAt）
 * @param {number} now 当前毫秒时间戳
 */
export function cognitiveActivation(memory = {}, now = Date.now()) {
  const kind = String(memory?.kind ?? "fact");
  const lambda = LAMBDA_BY_KIND[kind] ?? 0.01;
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const refTs = Math.max(
    Number(memory?.updatedAt) || 0,
    Number(memory?.lastAccessedAt) || 0,
    Number(memory?.createdAt) || 0,
  );
  const ageDays = Math.max(0, (current - refTs) / 86_400_000);
  const recency = memory?.pinned ? 1.0 : Math.exp(-lambda * ageDays);
  const accessCount = Math.max(0, Number(memory?.accessCount) || 0);
  const reinforcement = Math.min(1.5, 1 + 0.15 * Math.log1p(accessCount));
  const importanceFactor = 0.6 + 0.4 * clamp01(memory?.importance ?? 0.5);
  const confidenceFactor = 0.7 + 0.3 * clamp01(memory?.confidence ?? 0.8);
  // expiresAt 在 storage 里是毫秒；decorate 之后可能是 ISO 字符串 —— 两种都认。
  // ⚠ 必须先判 null/空串：Number(null) === 0，会把"永不过期"误判成 1970 年过期。
  const rawExpiry = memory?.expiresAt;
  const expiresAt = rawExpiry == null || rawExpiry === ""
    ? null
    : (typeof rawExpiry === "string" ? Date.parse(rawExpiry) : Number(rawExpiry));
  const rawValidTo = memory?.validToMs ?? memory?.validTo;
  const validTo = rawValidTo == null || rawValidTo === ""
    ? null
    : (typeof rawValidTo === "string" ? Date.parse(rawValidTo) : Number(rawValidTo));
  const rawValidFrom = memory?.validFromMs ?? memory?.validFrom;
  const validFrom = rawValidFrom == null || rawValidFrom === ""
    ? null
    : (typeof rawValidFrom === "string" ? Date.parse(rawValidFrom) : Number(rawValidFrom));
  const isExpired = (expiresAt != null && Number.isFinite(expiresAt) && expiresAt <= current)
    || (validTo != null && Number.isFinite(validTo) && validTo <= current);
  const notYetEffective = !isExpired && validFrom != null && Number.isFinite(validFrom) && validFrom > current;
  // Graphiti #2012：未来 validTo > current 不扣分；尚未到生效期的 validFrom > current 温和折算 0.75x，不压过当前生效规则。
  const expiredPenalty = isExpired ? 0.35 : (notYetEffective ? 0.75 : 1.0);
  const activation = Math.min(
    1.5,
    recency * reinforcement * importanceFactor * confidenceFactor * expiredPenalty,
  );
  return {
    activation,
    recency,
    reinforcement,
    importanceFactor,
    confidenceFactor,
    expiredPenalty,
    notYetEffective,
    ageDays,
  };
}

/**
 * 两个 token 集合的 Jaccard 相似度。设置好 tokenSet 的调用方（例如整合去重
 * 要比较 O(n²) 对）可以复用它，避免每对都重新分词。
 */
export function tokenSetSimilarity(a, b) {
  const left = (a instanceof Set || a?._h) ? a : tokenSet(a);
  const right = (b instanceof Set || b?._h) ? b : tokenSet(b);
  if (left._h && right._h) {
    const ha = left._h;
    const hb = right._h;
    const la = ha.length;
    const lb = hb.length;
    if (la === 0 || lb === 0) return 0;
    let i = 0;
    let j = 0;
    let intersection = 0;
    while (i < la && j < lb) {
      const va = ha[i];
      const vb = hb[j];
      if (va === vb) {
        intersection++;
        i++;
        j++;
      } else if (va < vb) {
        i++;
      } else {
        j++;
      }
    }
    const union = la + lb - intersection;
    return union > 0 ? intersection / union : 0;
  }
  const leftSet = left instanceof Set ? left : tokenSet(String(a ?? ""));
  const rightSet = right instanceof Set ? right : tokenSet(String(b ?? ""));
  if (leftSet.size === 0 || rightSet.size === 0) return 0;
  const [small, large] = leftSet.size <= rightSet.size ? [leftSet, rightSet] : [rightSet, leftSet];
  let intersection = 0;
  for (const token of small) if (large.has(token)) intersection++;
  const union = leftSet.size + rightSet.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * 基于 tokenizer.tokenSet() 的 Jaccard 相似度（0..1）。
 * 用于 MMR 文本去重、写时冲突检测、整合去重 —— 三处共用同一口径。
 * 两边都没有可检索 token 时返回 0（"空 vs 空"没有证据证明相似）。
 */
export function lexicalSimilarity(textA, textB) {
  return tokenSetSimilarity(tokenSet(textA), tokenSet(textB));
}

function groupKeyOf(item, getter) {
  if (typeof getter === "function") {
    const value = getter(item);
    if (value != null) return String(value);
  }
  return String(item?.meta?.file ?? item?.groupKey ?? item?.id ?? "");
}

function textOf(item, getter) {
  if (typeof getter === "function") {
    const value = getter(item);
    if (value != null) return String(value);
  }
  return String(item?.meta?.text ?? item?.text ?? item?.memory?.value ?? item?.value ?? "");
}

/**
 * 贪心 MMR + 每组上限。
 *
 * MMR(i) = λ·relevance(i) − (1−λ)·max_{j∈selected} sim(i, j)
 *
 * relevance 在候选集内做 min-max 归一化，避免 RRF 的 0..1 与余弦的 −1..1
 * 直接混算；候选文本的 tokenSet 只算一次（Jaccard 用集合，不重复分词）。
 *
 * 两轮选择：
 *   第一轮遵守 maxPerFile（例如同一文件最多 2 条）；
 *   第二轮如果还没凑够 k，就放宽组上限补足 —— 宁可有两条同文件，也不能少结果。
 *
 * 返回值保留每条候选**原始**的 score，只在 scoreBreakdown 里标 mmrSelected，
 * 这样调用方仍能拿到未经改写的检索分数。最终按 score 降序、id 升序排列。
 *
 * @param {Array<object>} candidates 融合后的候选（需带 score 与 scoreBreakdown）
 * @param {{k?:number, maxPerFile?:number, mmrLambda?:number,
 *          getGroupKey?:(item:object)=>string, getText?:(item:object)=>string}} options
 */
export function applyDiversityAndCap(candidates = [], {
  k = 5,
  maxPerFile = 2,
  mmrLambda = 0.75,
  getGroupKey,
  getText,
} = {}) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  const limit = Math.max(0, Math.trunc(Number(k) || 0));
  if (list.length === 0 || limit === 0) return [];
  const cap = Number.isFinite(Number(maxPerFile)) && Number(maxPerFile) > 0
    ? Math.max(1, Math.trunc(Number(maxPerFile)))
    : list.length;
  const lambda = Number.isFinite(Number(mmrLambda)) ? clamp01(Number(mmrLambda)) : 0.75;

  const groups = list.map((item) => groupKeyOf(item, getGroupKey));
  const texts = list.map((item) => textOf(item, getText));
  const scores = list.map((item) => {
    const number = Number(item?.score);
    return Number.isFinite(number) ? number : 0;
  });
  const maxScore = Math.max(...scores);
  const minScore = Math.min(...scores);
  const span = maxScore - minScore;
  const relevance = scores.map((score) => (span > 0 ? clamp01((score - minScore) / span) : 1));
  const tokens = texts.map((text) => tokenSet(text));

  const jaccard = (i, j) => tokenSetSimilarity(tokens[i], tokens[j]);

  const selected = [];
  const selectedSet = new Set();
  const perGroup = new Map();
  const tiePreferred = (i, j) => (
    scores[i] > scores[j]
    || (scores[i] === scores[j] && String(list[i]?.id ?? "").localeCompare(String(list[j]?.id ?? "")) < 0)
  );

  const pick = (respectCap) => {
    let best = -1;
    let bestMmr = -Infinity;
    for (let i = 0; i < list.length; i++) {
      if (selectedSet.has(i)) continue;
      if (respectCap && (perGroup.get(groups[i]) || 0) >= cap) continue;
      let maxSimilarity = 0;
      for (const j of selectedSet) {
        const similarity = jaccard(i, j);
        if (similarity > maxSimilarity) maxSimilarity = similarity;
      }
      const mmr = lambda * relevance[i] - (1 - lambda) * maxSimilarity;
      if (mmr > bestMmr + 1e-12 || (Math.abs(mmr - bestMmr) <= 1e-12 && (best < 0 || tiePreferred(i, best)))) {
        best = i;
        bestMmr = mmr;
      }
    }
    if (best < 0) return false;
    selectedSet.add(best);
    selected.push(best);
    perGroup.set(groups[best], (perGroup.get(groups[best]) || 0) + 1);
    return true;
  };

  while (selected.length < limit && pick(true)) { /* 第一轮：遵守组上限 */ }
  while (selected.length < limit && pick(false)) { /* 第二轮：放宽上限补足 */ }

  return selected
    .map((index) => {
      const item = list[index];
      return {
        ...item,
        score: item?.score,
        scoreBreakdown: { ...(item?.scoreBreakdown || {}), mmrSelected: true },
      };
    })
    .sort((a, b) => {
      const sa = Number(a?.score) || 0;
      const sb = Number(b?.score) || 0;
      if (sa !== sb) return sb - sa;
      return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
    });
}

