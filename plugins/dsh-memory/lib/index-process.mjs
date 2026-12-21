// 索引进程：把 CPU/IO 密集的切块 + embedding + SQLite 写入隔离在子进程。
//
// 配置身份由整个 config 对象决定：provider / dimensions / quantized 任一变化都要
// 重建 DshMemory（否则旧 EmbedProvider 会把新模型/新维度的向量写进同一索引）。
import { DshMemory } from "./memory.mjs";
import { EmbedProvider } from "./embed-provider.mjs";

let memory = null;
let configuration = null;

process.on("disconnect", () => {
  memory?.close();
  process.exit(0);
});

process.on("message", async (message) => {
  try {
    const identity = JSON.stringify(message.config);
    if (configuration !== identity) {
      memory?.close();
      const config = message.config || {};
      const embed = new EmbedProvider({
        apiKey: config.apiKey,
        cacheDir: config.cacheDir,
        provider: config.provider,
        baseURL: config.baseURL,
        model: config.model,
        dimensions: config.dimensions ?? undefined,
      });
      // 显式覆盖：EmbedProvider 的构造逻辑会根据 key 是否可用自动选模式，
      // 索引进程必须严格沿用调用方已经确定的模式/端点/维度。
      embed.mode = config.mode;
      embed.model = config.model;
      embed.baseURL = config.baseURL;
      embed.dimensions = config.dimensions ?? undefined;
      // providerKind 与 isLocalEndpoint 决定状态展示与错误提示，必须随配置一起还原。
      embed.providerKind = config.providerKind ?? config.mode;
      embed.isLocalEndpoint = Boolean(config.isLocalEndpoint);
      memory = new DshMemory({
        dataDir: config.dataDir,
        project: config.project,
        embedProvider: embed,
        quantized: config.quantized,
        vectorBackend: config.vectorBackend,
        qdrantUrl: config.qdrantUrl,
        qdrantApiKey: config.qdrantApiKey,
        qdrantCollectionPrefix: config.qdrantCollectionPrefix,
        qdrantTimeoutMs: config.qdrantTimeoutMs,
      });
      configuration = identity;
    }
    const result = await memory.indexWorkspace(message.path, message.options || {});
    process.send?.({ _serviceRequestId: message._serviceRequestId, value: result });
  } catch (error) {
    process.send?.({
      _serviceRequestId: message._serviceRequestId,
      error: { message: error.message, code: error.code, incomplete: true },
    });
  }
});
