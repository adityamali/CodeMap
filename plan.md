# Agent context update

Implemented: JS/TS + Markdown context snapshot, hash-based parse reuse, path-based module identities, resolved import graph, budgeted lexical retrieval, exact source ranges, standalone stdio MCP, VS Code context commands/sidebar actions, connection instructions, automated context tests, and a packet-size benchmark.

Implemented next stage: explicit session receipts/deltas, cross-process shared memory with source hashes and revision conflicts, and a live agent benchmark with evidence checks and provider usage counters.

Implemented: batched queries/ranges, initial session creation with retrieval, source evidence beside shared memory and a compact MCP interface.

Next: validate total token usage on broader tasks, add change-impact/test retrieval, richer semantic resolution, and scalable incremental storage. Full priorities and correctness requirements are in [docs/agent-context.md](docs/agent-context.md).
