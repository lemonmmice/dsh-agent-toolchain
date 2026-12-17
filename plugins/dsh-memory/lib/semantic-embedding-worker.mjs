#!/usr/bin/env node
import { DshMemory } from "./memory.mjs";

const memory = new DshMemory();
try {
  await memory.processPendingSemanticEmbeddingsAsync({ limit: 50, budgetMs: 30000 });
} finally {
  memory.close();
}
