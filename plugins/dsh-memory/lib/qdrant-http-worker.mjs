// Qdrant 轻量 HTTP 执行 worker。
//
// 为什么单独放一个 worker_threads 文件：
//   · QdrantVectorStore 需要保持同步接口（MemoryStorageV2 / read-worker / write-process
//     现有链路都是同步调用），主线程必须用 Atomics.wait 阻塞等待响应；
//   · 如果 HTTP 请求也在主线程发出，阻塞期间事件循环无法处理响应，必然死锁；
//   · 把 fetch 放到独立 worker，主线程只负责同步等待 SharedArrayBuffer 标志位，
//     请求完成后再通过 MessageChannel 取回结果。
import { parentPort } from "node:worker_threads";

parentPort.on("message", async (request) => {
  const { sab, port, method, url, headers, body, timeoutMs } = request;
  const signal = new Int32Array(sab);
  const timeout = Math.max(1, Number(timeoutMs) || 10000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let result;
  try {
    const init = { method, headers, signal: controller.signal };
    if (body != null) init.body = body;
    const response = await fetch(url, init);
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    result = {
      ok: response.ok,
      status: response.status,
      data,
      error: response.ok ? null : (text ? String(text).slice(0, 500) : `Qdrant HTTP ${response.status}`),
    };
  } catch (error) {
    result = {
      ok: false,
      status: 0,
      data: null,
      error: controller.signal.aborted
        ? `Qdrant request timed out after ${timeout}ms`
        : String(error?.message || error),
    };
  } finally {
    clearTimeout(timer);
  }
  try {
    port.postMessage(result);
  } catch {
    // 主线程可能已超时并关闭端口；仍然写回标志位，避免主线程无谓等到超时。
  }
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
