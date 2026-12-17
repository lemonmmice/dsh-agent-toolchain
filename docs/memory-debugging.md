# A write succeeded, the caller timed out, and the next session needed proof

A test in [dsh-memory](https://github.com/lemonmmice/dsh-agent-toolchain/tree/main/plugins/dsh-memory) reported a failed vector write. SQLite said the same job was already `done`. A fresh read returned `hasVector=true`. Which result would you want a coding agent to remember?

Saving “the vector store timed out” would have sent the next debugging session looking for a slow database. The first useful clue was the disagreement between the two observations.

## A reply with the wrong ID

This small example reproduces the collision with synthetic values.

```js
const requestId = 42
const payload = { id: 'record-7' }
const message = { id: requestId, ...payload }
console.log(message.id) // 'record-7'
```

The child used the record ID to update the right row. It then echoed the same ID in the reply. The parent was waiting for a number, saw a string and discarded the response. Raising the timeout would have made the tests slower without changing the outcome.

[The patch](https://github.com/lemonmmice/dsh-agent-toolchain/commit/25445483929efd150f65556e142aead3d6526f52) gave the transport its own field, `_serviceRequestId`, assigned after spreading the payload. The regression check tests that the caller receives the response promptly as well as checking the stored vector.

## What belongs in the next session?

I split the result into two records. The fact describes a specific failure. The lesson suggests what to check if a similar symptom appears again.

```js
await memory.rememberAsync('ipc.reply', 'The payload overwrote the request ID.', 'demo', {
  memoryClass: 'fact', evidence: 'Expected 42, received record-7.'
})
await memory.rememberAsync('ipc.envelope', 'Keep request IDs separate from payloads.', 'demo', {
  kind: 'procedural', memoryClass: 'semantic'
})
```

The current agent records a fact as soon as it can support it. It can wait until the end of the task to decide which lesson is worth keeping. Both writes commit locally. A new process can retrieve them with `assembleContextAsync({ scope: 'demo', includeGlobal: false })`, even if no embedding service is configured.

![A fresh process retrieves a fact, its evidence and a separate debugging lesson](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/demo.gif)

## When the code changes

The next test searches for `payload` across the workspace and the saved records. After replacing the buggy file and indexing it again, the result changes.

```text
Search / payload [ 'envelope.js', 'ipc.reply' ] 1 3
Reindex / payload [ 'ipc.reply' ] { skipped: 1 }
```

The old source disappeared from the results. The record of the bug stayed. The skipped count comes from a third scan with no further changes. Looking up `requestId` now finds the updated source.

![Reindexing replaces the old code while retaining the incident record](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/search.gif)

## Run the experiment

With the native module built, run `node scripts/demo-memory.mjs` from the repository root. [The script](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/scripts/demo-memory.mjs) runs four processes against a temporary store. It also tests changing a retry policy in one project while leaving another project’s rule intact. The animations illustrate the test results.

For a no-build trial, the [Windows x64 package](https://github.com/lemonmmice/dsh-agent-toolchain/tree/main/plugins/dsh-memory#standalone-install-windows-x64) works with Node.js 24 and DeepSeek Harness. The standalone plugin relies on the active agent to call its tools. Local full-text search needs no API key. Remote providers are optional and receive the corresponding queries and text when enabled. The plugin does not read chat transcripts.
