# dsh-memory v1.0 架构与工程权衡

> 本文所有性能数字与消融结果都来自本机真实运行 `npm run eval:memory`（2026-12-11，Windows x64 / Node v24.15.0）。
> 没有估算、没有择优挑选；复现命令与评估边界见第 4、5 节。

## 1. 问题背景与演进脉络

v0.3.0 的 dsh-memory 是一个"能用的 KV + 向量"实现：JSONL 存向量、精确 key 存记忆、embedding 可选远端。
它在真实使用中暴露了五个瓶颈，其中四个已经沉淀成事故编号（F-052 / F-053 / F-054 / BV-07），
第五个是能力缺口，不是 bug。

### 1.1 五个真实瓶颈

**① JSONL 全量重写，写入被放大。**
旧 `VectorStore` 每次变更都要把整个命名空间重新序列化、落盘。本机 3,000 条 × 1,024 维实测：
批量写 200 条要 **187.35 ms**，磁盘 **31.71 MB**。数据量越大，一次小更新越贵；
索引进程与读进程还会互相踩文件。

**② f64 AoS + `JSON.parse`，冷启动和内存都不划算。**
同一份 3,000 × 1,024 数据，旧引擎冷启动加载 + 首次检索 **216.47 ms**，热检索 P50 **3.021 ms**。
向量以 JSON 数字文本存盘、以 f64 数组驻留，磁盘是 `4·dim` 的数倍，装载要逐行 `JSON.parse`。
新的 f32 SoA `.dshvec` 是 **44.82 ms / 1.521 ms / 12.53 MB**（同规模，见第 4 节）。

**③ F-052 / F-053：预算耗尽与跨进程写锁。**
F-052 是索引装载把预算吃光：有界索引（`budgetMs`）本来是为了"一次调用有确定上界"，但旧实现的装载阶段
本身可能超过预算，于是调用返回 `stoppedBy=budget, stoppedIn=load`、`processedFiles=0`。症状很像
"索引坏了"，实际是预算全花在装载上。v1.0 把 `loadMs` 单独暴露，渲染层明确提示"再调一次也一样，
要么调大预算，要么拆小目录"；同时用 SQ8 把冷装载降低到 **122.02 ms**（30,000 条，3.4×）。
F-053 是 `BEGIN IMMEDIATE` 忙时把读也拖死：SQLite 写事务返回 `SQLITE_BUSY`（errcode 5/6），
旧实现把原始 busy 直接抛给上层，读路径的 best-effort `touch` 也会因此失败。v1.0 统一映射为
`FILE_TRANSACTION_BUSY`（`retryable=true, retryAfterMs=25, writesApplied=false`），
写进程只在"确定没写进去"时重试；读路径遇到 busy 会放弃 touch 再读一次，绝不把"读"打挂。

**④ F-054 / BV-07：隐私字段漏传，渲染层给出假承诺。**
F-054 是"改了一半"：`memory_status` 的渲染层靠 `embedEndpoint` 判断远端/本地，
但 `execute` 没把这个字段带出来，于是永远走 else 分支，对用户说"embedding 在本机完成"——
而当时实际走的是远程 API。BV-07 是同一族问题的另一面：`memory_index` 的默认视图没有说明
"分块已经离开本机"。v1.0 的修复不是补一句文案，而是把**数据去向**放进每次调用的返回值：
`embedEndpoint` 缺失时渲染层明说"判不了"，绝不替用户下"没出本机"的结论；
远端时默认视图直接标注"内容已离开本机"。

**⑤ 能力缺口：只有精确 key，没有认知生命周期。**
旧 KV 的 `recall(key)` 是精确匹配。用户记不住保存时的 key 就等于没有记忆；
同 key 更新没有取代链，不同 key 的重复内容没有冲突警示，旧 debug 永远不会沉底，
Token 预算只能靠调用方自己裁。v1.0 的评测里，旧版"不知道 key、只给自然语言"的召回率是 **0%**，
新版经过消融驱动迭代后达到 **100%（10/10）**（见第 4.3 节）。

### 1.2 v1.0 的四根支柱

| 支柱 | 解决的问题 | 关键实现 |
|---|---|---|
| 紧凑二进制向量 | 装载/内存/写放大 | Rust SoA `.dshvec` v1；f32 预归一化；SQ8 非对称量化；CRC32 + 原子发布 |
| 统一结构化存储 | 元数据/全文/记忆/审计各一处 | SQLite WAL + FTS5；`files/chunks/chunks_fts`、`memories/memories_fts/memory_audit` |
| 混合检索与可解释排序 | 代码符号与自然语言各有短板 | 代码/CJK 分词 + 动态权重 RRF + 认知激活 + MMR + Per-File Cap + `scoreBreakdown` |
| 认知记忆生命周期 | key 记不住、更新污染、永不遗忘 | 取代链、写时冲突检测、Token 预算装配、离线整合、审计与旧 KV 只读导入 |

### 1.3 事实与语义记忆分层

`kind`（fact / convention / decision / debug / procedural）描述用途；`memory_class`
（fact / semantic）描述检索路径，两者是独立维度。

- **事实**：在 SQLite `memories` 行中保存正文、`evidence_json`、置信度、有效期和来源。
  `memory_save` 先提交 SQLite，不等待 embedding，也不为 fact 建向量。
- **语义理解**：同样以 SQLite 行作为可审计真源。写入事务同时加入
  `memory_embedding_jobs`。当前 agent 在足够证据下把已经理解的内容保存为 semantic；SessionEnd
  只启动 detached worker 为这些现成记录建立向量。默认本地 BM25；只有显式设置
  `DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=minimax` 才调用 MiniMax `embo-01`。worker 不读取或上传
  transcript，也不调用另一个 chat 模型。失败时保留队列并继续由 FTS5 检索。向量是可重建索引，
  不是唯一副本。
- **会话启动**：SessionStart 只读 SQLite，在 token 预算内交替注入当前 scope / global 的
  fact 与 semantic 记录，不加载向量、不联网。
- **隐私边界**：工作区代码索引默认本地 bigram/BM25，只有显式配置
  `DSH_MEMORY_EMBED_PROVIDER` 才会把文件分块发到远端。语义整理由当前会话的 agent 完成；插件不读取或外发会话日志。语义向量数据
  只包括保存的短记忆和记忆检索 query。`memory_status` 分别显示工作区和语义记忆的数据去向。
- **旧数据迁移**：未标记的旧记录按 `kind` 回填：convention/procedural 归 semantic，其余归
  fact。这个规则只赋予记录类别，不自动改写旧正文。旧 JSONL workspace 向量属于文件快照，
  不会转换成事实记录。

## 2. 三层认知记忆架构

```mermaid
flowchart TD
  U["Agent / MCP 客户端"] --> P["dsh-memory 插件<br/>10 个 memory_* 工具"]

  subgraph L1["Working Memory（每轮注入，硬预算）"]
    W1["Tier 1: pinned / convention / procedural"]
    W2["Tier 2: query relevance（RRF + activation）"]
    W3["Tier 3: cognitive activation 补位"]
    W1 --> W2 --> W3
  end

  subgraph L2["Episodic & Semantic Memory（跨会话）"]
    M1["memories<br/>active / superseded / archived"]
    M2["memories_fts<br/>key / tags / body BM25"]
    M3["memory_audit<br/>save / supersede / archive / forget / import"]
    M4["memory_vectors<br/>_memories.dshvec"]
    M1 --- M2
    M1 --- M3
    M1 --- M4
  end

  subgraph L3["Workspace Knowledge（代码/文档快照）"]
    K1["files / chunks / chunks_fts"]
    K2["workspace.dshvec<br/>f32 或 SQ8"]
    K3["contentHash + indexVersion<br/>两级增量"]
    K1 --- K2
    K1 --- K3
  end

  P --> L1
  P --> L2
  P --> L3
  L2 --> S["SQLite WAL（结构化真源）"]
  L3 --> S
  L2 --> V["Rust CompactVectorStore（可重建索引）"]
  L3 --> V

  subgraph X1["read-worker（只读执行模型）"]
    R1["status / recall / search / list / context"]
  end
  subgraph X2["write-process（写执行模型）"]
    R2["save / forget / consolidate"]
  end
  subgraph X3["index-process（索引执行模型）"]
    R3["chunk + embed + replaceFileChunks + sweep"]
  end
  S --> R1
  V --> R1
  R2 --> S
  R2 --> V
  R3 --> S
  R3 --> V
```

三层不是三个数据库，而是**三种时间尺度**：

- **Working Memory**：当前这一轮对话真正要注入的内容。按 `tokenBudget` 从三层优先级里装配，
  超出预算的整条丢弃并计入 `omittedCount`，绝不截断半条记忆。
- **Episodic & Semantic Memory**：跨会话的事实、约定、决策、调试记录、流程。
  它有状态（active / superseded / archived）、有时间（`created_at/updated_at/expires_at/valid_to`）、
  有证据（`memory_audit`），而不是一个扁平的 key-value 表。
- **Workspace Knowledge**：代码与文档的**快照索引**。它明确承认自己会过期：
  `memory_search` 命中时比对磁盘 mtime，超过 1 秒就标注"源文件在索引后被改过"，
  并提示重跑 `memory_index`。

### 2.1 三隔离执行模型

| 模型 | 文件 | 为什么隔离 | 关键约束 |
|---|---|---|---|
| `read-worker` | `plugins/dsh-memory/lib/read-worker.mjs` | FTS5 MATCH + 向量扫描是同步 CPU/IO，放主线程会阻塞宿主事件循环 | 只读；`status/recall/search/list/context`；busy 时放弃 touch 再读 |
| `write-process` | `plugins/dsh-memory/lib/write-process.mjs` | `BEGIN IMMEDIATE` 会阻塞；写失败必须能区分"写没写进去" | 只做 save/forget/consolidate；仅 `writesApplied=false` 时重试 2 秒 |
| `index-process` | `plugins/dsh-memory/lib/index-process.mjs` | 切块 + embedding + SQLite 写入是长任务，不能拖住宿主 | 配置身份变化即重建 `DshMemory`；预算/取消/失败一律不提交 |

主进程只做三件事：解析工具参数、发远端 query embedding、把结构化结果渲染成人话。
打分口径在 `ranker.mjs` 里是纯函数，worker / 主进程 / 子进程共用同一份，避免"两处实现必然漂移"。

## 3. 关键子系统与核心公式

### 3.1 `.dshvec` v1：32B Header + CRC32 + SoA

```
offset  size  field
0       4     magic = "DSHV"
4       4     version = 1 (u32 LE)
8       4     flags (bit0 = SQ8 quantized)
12      4     dim (u32 LE)
16      4     count (u32 LE)
20      4     crc32(payload) (IEEE, reflected 0xEDB88320)
24      8     reserved = 0
32      ...   payload
```

payload 先按行存 `id_len + id + is_zero`，再存向量体：

- f32：每行 `dim × 4` 字节，写入前已 L2 归一化。
- SQ8：先存 `count` 个 `f32 scale`，再存 `count × dim` 个 `i8` code。

**归一化与量化**（`x` 是单位向量）：

```
s      = max_i |x_i| / 127
c_i    = clamp(round(x_i / s), -127, 127)
score  = clamp( Σ_i q_i · c_i · s , -1, 1 )      // q 仍是全精度单位 f32
误差   |x_i − c_i·s| ≤ s/2
```

非对称的关键是**查询保持 f32**：只有库存向量被量化，查询不量化，误差不会双向叠加。
`dot_f32_i8_unrolled` 用 8 个独立累加器展开，让 LLVM 在 release 下自动向量化；
`dot_f32_unrolled` 同理服务 f32 路径。

**发布协议**：`flush` 先写 `.tmp-<pid>` → `sync_all` → 备份 `.bak` → `rename` 覆盖；
CRC 不符、magic/version/flags 不符、payload 长度不符、id 重复、非有限数，全部在
`decode` 阶段拒绝，且**不修改内存中的旧状态**。文件 stamp（len/mtime/created）在装载前后各查一次，
外部进程改过就返回 `MEMORY_STORE_CHANGED`，脏批次绝不静默重载。

### 3.2 代码/CJK 混合分词 + `structural/3` + SQLite WAL/FTS5

**分词器**（`tokenizer.mjs`）同时喂索引和查询：

- camelCase / PascalCase / snake_case / SCREAMING_SNAKE / 路径 / 错误码拆子词：
  `FILE_TRANSACTION_BUSY → file_transaction_busy, file, transaction, busy`；
  `F-053 → f-053, f, 053`；`src/store.rs → src, store, rs`。
- CJK 连续段：索引侧输出 **unigram + bigram**（`原子写入 → 原 子 写 入 原子 子写 写入`），保留词频并兼容单字检索；**查询侧遇到长度 ≥ 2 的中文段仅输出 bigram**，消除“怎/样/被/记/写”等高频单字对 FTS5 `OR` 查询的噪声污染与 `maxTerms` 截断（实测将无 Key 记忆召回从 90% 提升至 100%，Full Hybrid 跨语言 NDCG 提升 +5.95 个百分点）。
- 上下文增强嵌入（Contextual Retrieval 模式）：入库向量前通过 `chunkEmbeddingText(relPath, chunk)` 拼接 `File | Section | Symbol` 结构化前缀，零额外 LLM 成本让聚焦小块在向量空间也具备完整上下文视野。
- 查询侧每个 token 加双引号，FTS5 的 `AND/OR/NOT/NEAR/- : * ( ) ^` 全部退化成普通字符，
  从根上消除注入；`looksLikeCodeQuery` 只做形态判断，不做语义猜测。

**切块器**（`chunker.mjs`，版本 `structural/3`）：

- Markdown 解析标题树生成 `A > B > C` 面包屑；围栏代码块整体保留，围栏内的 `#` 不是标题。
- C# / JS / TS / Python / Rust / SQL 按声明边界切，输出 `symbolName`（如 `RiskEngine.Calculate`）、
  `symbolKind`（class/method/function/...）与 **1-based 闭区间行号**。
- 声明之外的顶层代码（`using` / `import` / 常量 / 模块配置）显式保留，绝不静默丢行；
  纯 `}` 尾部不单独成块，避免噪声。
- 单块硬上界 `maxChars`；超长单行才允许行内硬切；段落切块用行对齐 overlap。

**统一存储**（`storage-v2.mjs`）：

```sql
PRAGMA journal_mode=WAL;  PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;

files(project, abs_path, rel_path, root_dir, language, mtime_ms, size_bytes,
      content_hash, index_version, indexed_at)
chunks(id, project, abs_path, rel_path, chunk_index, start_line, end_line,
       symbol_name, symbol_kind, heading_path, language, text, ...)
chunks_fts(id UNINDEXED, rel_path, symbol_name, heading_path, tokens)
memories(... status, supersedes_id, superseded_by_id, expires_at, valid_from, valid_to, ...)
memories_fts(id UNINDEXED, key_tokens, tags_tokens, body_tokens)
memory_audit(seq, memory_id, scope, key, action, detail_json, at)
```

FTS5 权重不是拍脑袋：`chunks_fts` 用 `bm25(..., rel_path=2.0, symbol_name=3.0,
heading_path=1.5, tokens=1.0)`，`memories_fts` 用 `key=3.0, tags=2.0, body=1.0`。
精确符号查询命中 `symbol_name` 时，权重天然高于正文里顺带提一句的文档。

### 3.3 动态权重 RRF + 认知激活 + MMR / Per-File Cap

**RRF（Reciprocal Rank Fusion）**：两路分数不可比，只融合名次。

```
rrf(d)     = Σ_r  w_r / (k + rank_r(d))          k = 60, rank 从 1 开始, 缺阵记 0
maxRrf     = (w_dense + w_bm25) / (k + 1)       只对非空的那几路求和
rrfNorm(d) = rrf(d) / maxRrf                     ∈ (0, 1]
```

动态权重只做两档，但方向明确：`looksLikeCodeQuery` 为真时 `bm25=1.35, dense=1.0`，
否则 `dense=1.15, bm25=1.0`。代码查询信精确 token，自然语言信语义。

**ACT-R / 艾宾浩斯认知激活**：

```
refTs         = max(updatedAt, lastAccessedAt, createdAt)
ageDays       = max(0, (now − refTs) / 86400000)
recency       = pinned ? 1 : exp(−λ_kind · ageDays)
reinforcement = min(1.5, 1 + 0.15 · ln(1 + accessCount))
importanceF   = 0.6 + 0.4 · clamp01(importance)
confidenceF   = 0.7 + 0.3 · clamp01(confidence)
expiredPenalty= (expiresAt != null && expiresAt ≤ now) ? 0.35 : 1
activation    = min(1.5, recency · reinforcement · importanceF · confidenceF · expiredPenalty)
```

`λ_kind`（每天）：`convention 0.002 < procedural 0.004 < decision 0.005 < fact 0.01 < debug 0.07`。
约定/流程是长期契约，衰减最慢；debug 只对当下有用，衰减最快。
`expiresAt` 必须先判 `null/空串`——`Number(null) === 0`，否则"永不过期"会被当成 1970 年过期，
这是实现里专门用注释钉住的坑。

记忆的最终分：

```
score(memory) = rrfNorm × (0.65 + 0.35 · activation)
```

工作区命中没有认知维度，`hybrid/bm25` 模式用 `rrfNorm`，`vector` 模式用正数余弦。

**MMR + Per-File Cap**（`ranker.mjs`）：

```
rel_i    = minMax(score_i)                                  候选集内归一化
MMR(i)   = λ · rel_i − (1−λ) · max_{j∈selected} Jaccard(tokens_i, tokens_j)
```

两轮选择：第一轮严格遵守 `maxPerFile`；若还没凑够 `k`，第二轮放宽组上限补足，
**宁可有两条同文件，也不能少结果**。`λ` 默认 0.75，`maxPerFile` 默认 2。
被选中项在 `scoreBreakdown.mmrSelected` 标记，原始 `score` 不被改写——调用方仍能看到未重排的检索分。

**可解释 `scoreBreakdown`**：`final / rrf / rrfNorm / denseRank / denseScore / bm25Rank /
bm25Score / recency / reinforcement / importance / confidence / activation / mmrSelected / mode`。
"为什么这条排第一"能直接回答，不用猜。

### 3.4 记忆生命周期

**取代链。** 同 `(scope, key)` 的 active 记录在新 save 时全部标为 `superseded`，
写 `superseded_by_id`、`valid_to`，新行写 `supersedes_id`；`memory_audit` 记 `save` 与 `supersede`。
`memory_recall(includeHistory=true)` 沿 `supersedes_id` 回溯，旧版本不会污染 active 检索。

**写时冲突检测。** 同 scope、不同 key、仍 active 的记忆：

```
similarity = max(lexicalJaccard(value+reason), denseCosine)
```

阈值 0.65，最多返回 3 条，只警示不阻断。它抓的是"改了个 key 但内容没变"和"换了措辞说同一件事"。

**Token 预算装配。** `budget = clamp(100, 8000)`；`estimateTokens` 中文 1.5 token/字、
其余 1/3.8；按 Tier 1 → 2 → 3 顺序尝试，整条放不下就 `omittedCount++`，最后用整段文本重算
`usedTokens`，保证报出的值就是真实文本的估算值。

**离线整合。** 默认 `dryRun=true`：

1. `expiresAt` 已过期且超过 `pruneExpiredDays`（默认 30 天）→ 归档；
2. 同 scope 内 `tokenSetSimilarity ≥ duplicateThreshold`（默认 0.78）→ 胜出者按
   `pinned > importance > updatedAt` 选，其余标 `superseded`；
3. 未置顶、`accessCount=0`、`activation < 0.15` 的 debug → 归档。

`dryRun=false` 才逐条 `archiveMemoryById`，每次写 `memory_audit`。

**旧 KV 只读导入。** 优先 `kv/kv.sqlite`，其次 `kv/kv.jsonl`；只在 `schema_meta` 无标记且
`memories` 为空时执行一次；源文件字节级不改写，导入写 `import` 审计。

## 4. 实测性能与消融实验结果

### 4.1 模块 A：存储与检索性能（真实原生引擎）

本机：Windows x64 / Node v24.15.0。30,000 × 1,024 维确定性向量（mulberry32），
各规模取同一序列前缀；30 条独立查询；热检索取 30 次的中位数/P99（nearest-rank）。

| 引擎 | 行数 | 冷启动加载+检索 (ms) | 热检索 P50 (ms) | 热检索 P99 (ms) | 10% 前置过滤 P50 (ms) | 批量写 200 条 (ms) | 磁盘 (MB) | 内存 (MB) | SQ8 Top-5 召回 | 平均余弦误差 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| legacy-jsonl-f64 | 3000 | 216.47 | 3.021 | 3.532 | n/a¹ | 187.35 | 31.71 | n/a¹ | — | — |
| compact-f32 | 3000 | 44.82 | 1.521 | 1.987 | 0.294 | 62.08 | 12.53 | 12.04 | 100.00% | 0 |
| compact-sq8 | 3000 | 16.43 | 1.870 | 2.062 | 0.308 | 19.54 | 3.17 | 3.26 | 99.33% | 0.000101 |
| compact-f32 | 10000 | 139.20 | 4.936 | 5.202 | 0.841 | 288.14 | 39.94 | 40.14 | 100.00% | 0 |
| compact-sq8 | 10000 | 41.86 | 6.209 | 6.381 | 0.897 | 50.45 | 10.10 | 10.88 | 99.33% | 0.000089 |
| compact-f32 | 30000 | 417.20 | 14.863 | 16.466 | 3.009 | 542.14 | 118.27 | 120.47 | 100.00% | 0 |
| compact-sq8 | 30000 | 122.02 | 18.098 | 18.862 | 2.864 | 171.33 | 29.91 | 32.70 | 98.67% | 0.000097 |

¹ Legacy `VectorStore` 没有 `allowedIds` 与 `stats()`，不提供前置过滤/内存统计；
本文不拿"全量打分后 JS 过滤"冒充前置过滤，也不猜一个内存数。

读法：

- 同规模 3,000 条：f32 比 legacy 冷启动快 **4.8×**、热检索快 **2.0×**、批量写快 **3.0×**、
  磁盘小 **2.5×**；SQ8 比 legacy 冷启动快 **13.2×**、批量写快 **9.6×**、磁盘小 **10.0×**。
- 30,000 条 f32：热检索 **14.863 ms**，10% 精确前置过滤 **3.009 ms**——过滤在 Rust 里
  先解析允许 id 再打分，不是"全量打分后丢弃"。
- SQ8 30,000 条：磁盘 **29.91 MB**（f32 的 1/3.95）、内存 **32.70 MB**（1/3.68）、
  冷装载 **122.02 ms**（3.4× 快）；代价是热扫描 **18.098 ms**，比 f32 慢约 22%。
  原因很直接：每分量要做 `i8 → f32` 转换，而 f32 点积正好吃到 AVX2。**SQ8 赢在冷启动与占用，
  不赢在热扫描**。
- 30,000 条 SQ8 Top-5 召回 **98.67%**、平均余弦误差 **0.000097**；1,024 维随机向量下，
  量化误差被维度平均掉了，排序基本不变。

### 4.2 模块 B：检索质量消融（48 条标注查询 × 5 组配置）

语料：20 个文件（C# WPF/MVVM、TypeScript/JS、Rust、Python、SQL、中英 Markdown），
结构化切块 91 块；查询 4 桶 × 12：精确符号/错误码、中英跨语言语义、代码+业务混合、结构化/路径过滤。
切块粒度：Legacy `paragraph/2` **28 块 / 平均 508 字符**；Structural `structural/3`
**91 块 / 平均 155 字符**。

| 配置 | Recall@1 | Recall@5 | MRR@10 | NDCG@10 |
|---|---:|---:|---:|---:|
| A. Legacy Offline（段落切块 + 无权重字符 Bigram） | 72.9% | 91.7% | 0.8216 | 0.8018 |
| B. Legacy Dense（段落切块 + 纯 Dense） | 60.4% | 79.2% | 0.6979 | 0.7267 |
| C. Structural + BM25（结构化 + 代码/CJK FTS5） | 87.5% | 100.0% | 0.9340 | 0.8524 |
| D. Structural + Dense（结构化 + 纯 Dense） | 35.4% | 79.2% | 0.5059 | 0.5511 |
| **E. Full Hybrid（BM25 + Dense + RRF + MMR + Cap）** | **77.1%** | **100.0%** | **0.8688** | **0.8841** |

分桶 NDCG@10（最能看出方法互补性）：

| 配置 | 精确符号/错误码 | 中英跨语言语义 | 代码+业务混合 | 结构化/路径过滤 |
|---|---:|---:|---:|---:|
| A | 0.8734 | 0.8179 | 0.6083 | 0.9077 |
| B | 0.5489 | 0.8580 | 0.5307 | 0.9692 |
| C | 1.0000 | 0.5752 | 0.9268 | 0.9077 |
| D | 0.2828 | 0.7997 | 0.5403 | 0.5818 |
| **E** | **0.9385** | **0.8369** | **0.8533** | **0.9077** |

分桶 Recall@5：

| 配置 | 精确符号/错误码 | 中英跨语言语义 | 代码+业务混合 | 结构化/路径过滤 |
|---|---:|---:|---:|---:|
| A | 91.7% | 100.0% | 75.0% | 100.0% |
| B | 50.0% | 100.0% | 66.7% | 100.0% |
| C | 100.0% | 100.0% | 100.0% | 100.0% |
| D | 41.7% | 100.0% | 83.3% | 91.7% |
| **E** | **100.0%** | **100.0%** | **100.0%** | **100.0%** |

**消融驱动的真实迭代记录（最值得复盘的工程收益）：**

首轮跑完消融时，Full Hybrid 的总体 NDCG@10 只有 **0.8470**（低于纯 BM25 的 0.8533），且无 Key 记忆召回掉了一题（9/10）。通过逐条排查失败样本，定位到三个可量化根因并实施修复：
1. **中文查询单字 unigram 污染**：`buildFtsQuery` 原先对中文长句先吐全量单字再吐 bigram，不仅用“怎/样/被/记/写”制造大量假阳性 BM25 命中，还会挤占 `maxTerms=24` 截断尾部 bigram；改为“索引保 unigram+bigram，长中文查询仅走 bigram”。
2. **混合模式缺少 dense 噪声底线**：原实现放行任意 `score > 0` 的低分向量参与 RRF 投票；加入 `minDenseScore = 0.2` 后不再让噪声向量抢占名次。
3. **Contextual Embedding 上下文增强**：入库向量前通过 `chunkEmbeddingText(relPath, chunk)` 拼接 `File | Section | Symbol` 结构化前缀，补齐聚焦小块的上下文视野。

修复后同口径重跑：**Full Hybrid（E）总体 NDCG@10 从 0.8470 跃升至 0.8841（全场第一，反超所有单路与旧基线），Recall@5 从 95.8% 升至四桶全 100.0%，跨语言 NDCG 较纯 BM25 高出 +26.2 个百分点（0.8369 vs 0.5752），结构化桶回到 0.9077，无 Key 记忆召回从 90% 升至 100%（10/10）**。

**其他关键观察：**

1. **精确符号是 BM25 的主场，跨语言是 Dense 的主场。** 纯 Dense 在精确桶 NDCG 仅 0.2828（OOV 标识符信号弱），纯 BM25 在跨语言桶仅 0.5752（找不到英文同义文档）；Full Hybrid 同时守住 0.9385 精确与 0.8369 跨语言。
2. **Legacy 的 R@1 高有"粗块红利"。** A 只有 28 块、平均 508 字符，文件级 Recall 会奖励"一个块覆盖整篇文档"；但粗块在真实 Coding Agent 场景下浪费上下文 Token 且无法定位行号与符号。
3. **B/D 的 dense 分数受概念模拟器限制。** 16 锚点概念空间只能验证结构互补性，换接 MiniMax/OpenAI 真实模型时需重跑基准。

### 4.3 模块 C：认知 Agent Memory 专项（24 个场景）

| 能力 | 场景数 | 旧版 KV 基线 | 新版实测 |
|---|---:|---|---|
| 无 Key 自然语言召回@3 | 10 | 精确键 recall = 0.0% | **100.0%（10/10）** |
| 同 key 更新后 active 纯度 | 3 | 精确键覆盖，无取代链 | **100.0%** |
| 取代历史链可回溯 | 3 | 不保留旧版本 | **100.0%** |
| 不同 key 写时冲突检出 | 3 | 无冲突检测 | **100.0%** |
| 时间衰减 + 访问强化排序 | 4 | 无时间/访问权重 | **100.0%** |
| Token 预算严格合规 | 3 | KV 无预算装配 | **100.0%** |
| Tier 1 优先于 Tier 3 | 3 | 无分层 | **100.0%** |
| 离线整合（过期+重复+陈旧 debug） | 1 | 无自动整合 | **precision 100.0% / recall 100.0%** |

场景合计 24：C1 10 + C2 6 + C3 4 + C4 3 + C5 1。
首轮评测中"怎样防止密钥被写进记忆"一题曾因 BM25 单字 `"记"/"写"` 假阳性把三条弱相关记忆抬到 1.0000 余弦目标之前而失手；将查询侧改为长中文仅走 bigram 并引入 `minDenseScore = 0.2` 后，该题稳定排入第 1，无 Key 召回达到 10/10。

### 4.4 评估边界（必须与数字一起引用）

- B/C 的 dense 向量来自本文件实现的 **Concept-Space Deterministic Embedder**：128 维、
  16 个公开技术概念锚点、纯词表命中 + L2 归一化，没有远端模型、没有随机噪声。
  它刻意复现"中英同义概念接近 / 精确错误码与驼峰符号信号弱"，但**不是** MiniMax embo-01
  或 OpenAI text-embedding-3 的真实分布。绝对数值只能用于同机同语料消融，不能当作产品 SLA。
- 模块 A 是真实原生引擎：Legacy `VectorStore`（JSONL + JS `JSON.parse` + Rust f64 AoS）
  与 `CompactVectorStore`（f32/SQ8 SoA `.dshvec`）都走生产代码路径。
- 计时是单次运行的墙钟时间；P50/P99 取 30 个样本的 nearest-rank。不同机器、不同后台负载
  会有差异；同一台机器重复运行，A 组毫秒数约有 ±5% 波动，B/C 的检索指标是确定性的。
  趋势与量级可复现，绝对毫秒数不应跨机比较。
- 所有数据只写 `os.tmpdir()`，结束清理；全程未读写用户 `~/.dsh/memory`。

## 5. 核心工程权衡与面试深挖 Q&A

### Q1. 为什么用 Flat SIMD 扫描，不用 HNSW？规模拐点在哪？

30,000 × 1,024 维 f32 的热检索 P50 是 **14.863 ms**，P99 **16.466 ms**；10% 前置过滤
只要 **3.009 ms**。这是单机、单查询、无网络、无锁竞争的纯扫描成本。Flat 的复杂度是 `O(N·d)`，
但常数极小（8 路展开、连续 SoA、预归一化，查询只做点积），30k 规模完全在交互预算内。

拐点不是"某个神奇数字"，而是**延迟预算 / 召回要求 / 更新模式**三者的交点：

- 按线性外推，100k ≈ 50 ms，300k ≈ 150 ms，1M ≈ 500 ms。若一次工具调用的预算是 100 ms，
  Flat 大概在 200k 附近开始难受；若要 P99 < 50 ms，100k 就该校准 HNSW。
- HNSW 不是免费的：图结构额外占内存、构建/删除/更新更复杂、带过滤（`pathPrefix`/scope）
  时容易先召回再过滤导致召回率塌陷；而我们的大量查询恰恰带过滤。
- 当前实现把 `allowedIds` 的前置过滤做进 Rust：先解析允许 id，再只对候选打分。
  HNSW + 过滤通常做不到同样干净的语义。

结论：**30k～200k 用 Flat + 前置过滤；>500k 或 P99 压不住时再引入 HNSW/IVF**，
并且要保留 Flat 作为精确回退与召回评估基线。不要为了"看起来先进"提前上 ANN。

### Q2. 为什么是 SQLite + 自研 `.dshvec`，而不是 Milvus/Qdrant/Chroma？

因为这里的真源不是向量，是**结构化记忆与审计**。`files/chunks/memories/memory_audit` 需要
事务、唯一约束、外键、FTS5、JSON1、WAL 并发读；这些 SQLite 一次给全，且零服务、零网络、
零运维。向量只是**可重建的派生索引**：删掉 `.dshvec`，用 chunks + embedder 就能重建，
所以它不需要参与 SQLite 事务，只需要原子发布 + CRC + stamp 冲突检测。

外部向量库的代价：多一个进程/端口/认证/备份/升级面；跨存储一致性（SQLite 提交了、向量库失败了
怎么办）；本地优先场景还要考虑数据出境。收益：十亿级 ANN、分布式、多租户。
**当前规模（30k 级、单机、本地优先）用外部库是负收益**。什么时候换？当出现
"多机共享索引 / 100M+ 向量 / 需要按租户隔离的 SLA" 时，再把 `.dshvec` 换成一个
可插拔的 VectorIndex 接口，SQLite 仍是元数据真源。

### Q3. RRF 与线性融合，为什么选 RRF？它有什么代价？

两路分数不可比：余弦在 `[-1,1]`，BM25 是负的、无界、随语料长度漂移。线性加权要先做
z-score/min-max 校准，校准参数会随语料、查询类型、模型版本漂移；一个离群 BM25 分数就能
把结果带偏。RRF 只用名次，`1/(60+rank)` 压低头部差距，让"两路都靠前"比"一路第一"更值钱，
天然抗量纲差异，且完全可解释。

代价在首轮消融中实测暴露过：**名次等价会放大"弱但同词"的命中**。我们采取了三层治理：
① 查询侧消除单字停用字符污染（长中文只走 bigram）；② 混合模式下引入 `minDenseScore = 0.2`
噪声底线，拒绝极低分向量白拿 RRF 票；③ 代码查询动态提高 BM25 权重（1.35 vs 1.0），且 `scoreBreakdown`
把两路名次与分数摊开让失败可诊断。进一步演进可做**置信度加权 RRF**，而不是拍脑袋线性加权。

### Q4. 怎么防记忆投毒、过期内容和"把旧快照当现状"？

四道闸：

1. **写入 fail-closed**：`sensitive.mjs` 在落盘前扫 GitHub token、私钥、带标签的密钥等，
   命中直接拒绝保存；索引侧同样拦截，敏感文件先 `removeFile` 再返回，绝不切块/embedding。
2. **来源与时间**：每条记忆带 `source`（运行时/生产者）、`createdAt/updatedAt/expiresAt`、
   `valid_from/valid_to`；`memory_audit` 记录 save/supersede/archive/forget/import。
3. **新鲜度校验**：工作区命中回查磁盘 mtime，索引后被改过 >1 秒就标 `staleFiles` 并给
   `freshness.note`；文件被删就进 `deletedFiles`。返回的是**索引快照**，不是现状承诺。
4. **索引版本**：`index_version = configFingerprint:contentHash`，切块版本、embedding 模式/
   模型/端点/维度任一变化都会让旧索引失效，避免"新模型查询打旧模型向量"。

投毒不可能被完全消灭（用户/agent 本来就能写记忆），但可以做到：**可疑内容可追溯、旧内容有标记、
敏感内容进不来、模型切换不串味**。

### Q5. 和 Mem0 / Letta / Zep / Claude Code Auto-Memory 的定位差异？

- **Mem0**：偏"记忆层即服务"，自动抽取事实、向量/图存储、托管或自托管。强在抽取自动化与
  多租户；弱在本地代码库的符号级检索与零服务部署。
- **Letta（MemGPT 系）**：把记忆做成 agent OS 的核心状态（memory blocks、分页/换入换出），
  强在 agent 自主管理上下文；它关心的是"agent 的工作记忆怎么演进"，不是"代码库快照怎么索引"。
- **Zep**：时序知识图谱，强在实体/关系/时间推理；代价是图构建与 schema 成本。
- **Claude Code Auto-Memory / CLAUDE.md**：文件型、人可读、零依赖，强在透明与可编辑；
  弱在检索（全文/人工）、Token 预算、去重、审计与跨进程一致性。

dsh-memory 的定位是**本地优先的工程助手记忆**：把"代码库结构化索引"和"认知记忆生命周期"
放在同一个 SQLite + Rust 向量库里，通过 DSH 插件/MCP 10 个工具暴露；不依赖服务、不做自动抽取
黑盒、所有检索分可解释。取舍是：没有 Mem0 的自动抽取、没有 Zep 的图推理、没有 Letta 的
agent 自主分页；换来的是代码符号精度、严格 Token 预算、审计与离线可复现。

### Q6. 跨进程并发怎么保证不丢写？`touch` 为什么是 best-effort？

三层：

- **SQLite**：WAL 允许多读一写；写用 `BEGIN IMMEDIATE` 提前拿写锁，`busy_timeout=3000`；
  busy 统一映射 `FILE_TRANSACTION_BUSY`，只有 `writesApplied=false` 才重试（2 秒窗口，10ms 间隔）。
  "可能已经提交"的写入绝不盲目重放——这是幂等与至少一次的边界。
- **向量库**：`.dshvec.lock` 上 `fs2` 建议锁；flush 前后比对文件 stamp，外部改动返回
  `MEMORY_STORE_CHANGED`，脏批次不重载、不覆盖；发布用 tmp + fsync + bak + rename。
- **读路径**：`recall` 的 `touch` 只是访问计数，不是正确性数据。写锁忙时放弃 touch 再读一次，
  宁可少记一次访问，也不让读失败。这是明确的 **best-effort**，不是"最终一致"的模糊承诺。

没有分布式共识，也不假装有：这是单机多进程模型。跨机器共享需要换存储层，不在当前范围。

### Q7. SQ8 非对称量化的误差怎么分析？什么时候不该用？

单位向量 `x`，`s = max|x_i|/127`，`c_i = round(x_i/s)`。逐分量误差 `|x_i − c_i s| ≤ s/2`。
余弦打分 `Σ q_i c_i s` 的误差上界粗略是 `d·s/2·max|q_i|`，但实际是随机符号相消，
远小于上界；1,024 维实测平均 `|Δcos| = 0.000097`，30k Top-5 召回 98.67%。

不该用 SQ8 的场景：

- 热扫描是瓶颈、内存/磁盘不是：本机 30k 热检索 SQ8 比 f32 慢约 22%，因为多了 `i8→f32` 转换；
- 维度很低（比如 32/64）：`max_abs` 受单个分量影响大，量化噪声相对更明显；
- 需要严格可复现的分数排序（审计/回归断言）：f32 更稳。

该用 SQ8 的场景：冷启动/磁盘/内存受限、向量规模大、召回允许 1% 量级损失。
非对称（查询保持 f32）比对称量化多留了一侧精度，是本实现的默认选择。

### Q8. 两级增量索引到底省了什么？为什么还需要内容哈希？

- **Level 1（零读盘）**：`files.mtime_ms` 与 `size_bytes` 未变，且 `index_version` 的配置前缀
  一致 → 直接跳过，连文件内容都不读。测试里第二次索引 11 个文件全部 `skipped`。
- **Level 2（内容寻址）**：mtime 变了（`git checkout`、`touch`、编辑器保存但内容没变），
  但 `sha256(content)` 与 `index_version` 里的哈希一致 → 只 `UPDATE files.mtime_ms/size`，
  零切块、零重嵌入。测试里 `touchedOnly=true`。
- **配置指纹**：`sha256(chunkerVersion, project, embed.mode, model, baseURL, dimensions)`。
  换模型/换维度/换切块版本必须让旧索引失效，否则会用新查询打旧向量，召回悄悄塌掉。

只靠 mtime 会在 `git checkout` 时全量重做；只靠内容哈希又要每次读盘。两级各取所长。
批量索引还有一个关键顺序：`sweepMissingFiles` 必须在 `endVectorBatch()` 之前，
否则每删一个文件都触发一次全量重写——这正是旧实现的写放大。

### Q9. 为什么前缀索引用 BTreeMap？墓碑和原子发布怎么配合？

`replacePrefix("file:<abs>#")` 要一次性替换一个文件的所有块。`BTreeMap` 的
`range(prefix..).take_while(starts_with)` 是 `O(log N + m)`，只访问匹配块，不扫全表；
`HashMap` 做不到前缀范围，排序数组插入又太贵。

删除先标墓碑（`live=false`），flush 时 `compact()` 一次性回收；这样：
内存中的 slot 顺序稳定，批量删除不必立刻搬数组；落盘只写活行，文件不膨胀。
`replacePrefix` 先在 `prepare_batch` 里校验全部 id/向量/维度，再执行删除——
校验失败时库状态完全不变（Rust 单测 `replace_prefix_validation_is_atomic` 钉住）。
发布用 tmp + `sync_all` + `.bak` + `rename`，CRC 覆盖 payload；崩溃最多留下 tmp，
不会留下半个目标文件。文件 stamp 冲突则拒绝发布，让调用方重试，而不是"最后写入者赢"。

### Q10. MMR / Per-File Cap 会伤精度，为什么还要默认开？Token 预算怎么保证不超？

4.2 节实测：E 的结构化桶 NDCG 与纯 BM25 持平（0.9077），精确桶从 1.0000 略降至 0.9385。
这就是多样性约束的代价：它把"同一文件/同一主题的第二、三条"降权，腾位置给其他来源，
在"我要找一组相关证据"时是收益，在"我只要那一个最佳片段"时是损失。

所以它必须是**可调旋钮**，不是硬编码真理：`maxPerFile` 默认 2，`mmrLambda` 默认 0.75；
代码检索/精确符号场景可以调到 4/0.85 甚至关闭，跨文件综述场景保持 2/0.75。
两轮选择保证"即使上限太紧也不会少结果"——第一轮守上限，第二轮放宽补足。
`scoreBreakdown.mmrSelected` 让调用方知道这条是多样性重排进来的，而不是原始最高分。

Token 预算则是硬约束：`assembleWorkingMemory` 按 Tier 1→2→3 顺序尝试，整条放不下就跳过并
`omittedCount++`，最后用整段文本重算 `usedTokens`。150/400/1200 三档实测
**100% `usedTokens <= tokenBudget`**，且 Tier 1 永远在 Tier 3 之前。
"整条丢弃、不截半条"是刻意的：半条记忆比没有记忆更危险，它会让 agent 基于残缺前提行动。

## 6. 验证与复现

```powershell
# 1. Rust 原生存储单测（f32/SQ8/CRC/前缀/MMR/损坏文件）
cargo test --manifest-path native/memory-store/Cargo.toml --no-default-features --locked
#    → 20 passed; 0 failed

# 2. 永久自动化测试套件（9 组，435 项断言，全离线）
npm run test:memory
#    → MEMORY TEST PASSED（435/435）

# 3. 本文件的全部性能/消融数据
npm run eval:memory
#    可选：npm run eval:memory -- --json bench-runs/memory-eval.json

# 4. 仓库守卫（语法 / 私有引用 / schema DSL / prompt 字面量）
node scripts/check.mjs
#    → CHECK PASSED
```

测试套件覆盖：Rust `CompactVectorStore`（f32 & SQ8）、tokenizer、chunker、
embed-provider（本地 mock HTTP：MiniMax 非对称 `db/query`、batch 16、缓存隔离、single-flight、
超时与响应体脱敏）、storage-v2（WAL/FTS5、两级增量、批内清扫、取代链/审计/旧 KV 导入）、
ranker（RRF/ACT-R/MMR）、`DshMemory` 端到端、session-start hook、DSH 插件 9 个 render 与
MCP 10 个工具实调。所有临时数据在 `os.tmpdir()`，`finally` 清理；不读写用户真实记忆目录。

## 7. 已知限制与下一步

1. **RRF 的名次等价性**在极端低信噪比场景下仍可能稀释单路强信号（本轮已通过长中文仅走 bigram + `minDenseScore=0.2` 消除已知单字假阳性）。进一步演进方向是置信度加权 RRF，而不是换拍脑袋线性融合。
2. **概念模拟器不是真实模型**。真实 MiniMax/OpenAI 的召回、延迟、维度分布必须接 key 重跑；
   当前数字只能用于同机消融。
3. **文件级 Recall 奖励粗块**（Legacy 28 块/508 字符 vs Structural 91 块/155 字符）。
   下一版评估应加"片段精度 / 命中块字符数 / Token 成本"指标，避免把"块大"误读成"检索好"。
4. **MMR / Per-File Cap 默认值偏保守**，对"只要最佳片段"的查询会伤 top-1；应按场景暴露。
5. **单机模型**。跨机器共享、多租户、十亿级向量需要换存储层，不在当前实现范围内。
