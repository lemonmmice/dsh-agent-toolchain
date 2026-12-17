# 明明写入成功，为什么还会超时？给编程助手留下一条有证据的记忆

开发 [dsh-memory](https://github.com/lemonmmice/dsh-agent-toolchain/tree/main/plugins/dsh-memory) 时，测试曾经打印出一个很奇怪的组合。向量任务报告失败，SQLite 里同一条任务却已经是 `done`，重新读取也能看到 `hasVector=true`。

这时如果给助手留下一条“向量写入超时，改天调大超时时间”的笔记，下一个会话就会从错误的方向开始排查。

## 从一条被丢弃的回执说起

下面是简化过的复现。父进程给请求分配数字编号，业务记录也有自己的编号。

```js
const requestId = 42
const payload = { id: 'record-7' }
const message = { id: requestId, ...payload }
console.log(message.id) // 'record-7'
```

子进程用业务编号找到了正确的记录，完成写入，再把同一个编号原样回传。父进程在等 `42`，收到的却是 `record-7`，于是忽略了回执。延长等待时间只会让测试更慢。

[实际修复](https://github.com/lemonmmice/dsh-agent-toolchain/commit/25445483929efd150f65556e142aead3d6526f52)保留了业务字段 `id`，把通信编号单独放进 `_serviceRequestId`。回归测试同时检查写入结果和回执耗时。只检查数据库内容，会漏掉这个问题。

## 下次应该记住什么

同一次排障可以留下两条用途不同的记录。

| 记录 | 内容 | 下次如何使用 |
| --- | --- | --- |
| 事实 | 在这个复现里，业务 ID 覆盖了请求编号。预期收到 42，实际收到 record-7。 | 可以对照测试和修复提交核实 |
| 经验 | 写入超时时，重试前先核对落盘状态和回执编号。 | 作为下一次排查的起点，重新验证原因 |

事实确认后，当前 Agent 用 `memory_save` 写入 SQLite，把依据放进 `evidence`。等到上下文足够，它再决定哪些经验值得保存。两类记录都可以立即做本地全文检索。只有显式启用语义向量服务，队列才会把保存的经验正文送去向量化。

![两个进程读写同一个临时数据库，第二个进程取回根因、证据和经验](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/demo.gif)

## 代码改了，旧经验还该出现吗

试着在示例里搜索 `payload`。第一次会找到 `envelope.js` 第 1 到 3 行和一条叫 `ipc.reply` 的记录。把文件改成使用独立的 `requestId` 和 `body`，再更新索引，旧关键词只会命中排障记录。搜 `requestId` 就能定位到修改后的源码。

![搜索同一个关键词，观察重建索引前后的差异](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/search.gif)

当时发生过的事仍有参考价值，当前代码的行为则要看新实现。对于会变化的规则，用同一项目和键名再次写入，默认查询会取新版本，传入 `includeHistory=true` 可以追溯旧版本。

## 自己复跑

在已构建原生模块的仓库根目录执行 `node scripts/demo-memory.mjs`。[演示脚本](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/scripts/demo-memory.mjs) 使用模拟数据，启动四个独立的 Node.js 进程，共用一个临时数据库，完成后清理目录。上面的动图展示了这些操作的结果。

已有 Windows x64、Node.js 24 和 DeepSeek Harness 的读者可以[直接安装预编译插件](https://github.com/lemonmmice/dsh-agent-toolchain/tree/main/plugins/dsh-memory#standalone-install-windows-x64)。重启 Web 配置后，先调用 `memory_status` 查看数据去向。默认本地检索无需 API Key。独立插件通过当前 Agent 调用工具读写记忆，不采集聊天日志。远程检索开启后，相应的查询也会发送给服务商。
