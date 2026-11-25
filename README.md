# CodeMap — project visualization and agent context

CodeMap is a VS Code extension and local MCP server. Explore project architecture visually, then let coding agents retrieve focused, source-backed context instead of repeatedly reading whole files.

## Features

- Architecture, data-flow, class, and complexity visualizations in VS Code.
- A local context database in `.codemap/index.json`, with JS/TS declarations, line ranges, resolved imports, Markdown headings/previews, and content hashes.
- Budgeted context retrieval and exact implementation-range reads through `codemap_context` and `codemap_source`.
- Session-aware deltas with explicit acknowledgements, durable receipts, and reset after compaction.
- Source-linked shared decisions, findings, and handoffs across agents, with stale-memory detection and revision conflict protection.
- Stdio MCP connection instructions for Codex, Claude Code, OpenCode, and other MCP clients. The server works independently of the editor.
- Reuse of unchanged AST parses, automatic freshness checks on retrieval, nested `.gitignore` support, and project-specific `.codemapignore` exclusions.
- No API key, embeddings, model calls, or network service needed for indexing/retrieval. Existing optional OpenAI architecture analysis remains separate.

Search is lexical, the database is a JSON snapshot, and import edges are not runtime calls. The [live Codex benchmark](docs/agent-benchmark.md) currently shows higher total token usage on the tested small tasks. Deltas reduce repeated payloads; end-to-end token savings are not established.

## Development

Requires Node.js 20+ and VS Code 1.103+ for the extension.

```sh
npm ci
npm run compile
npm run test:context
npm run lint
```

Press `F5` to launch the Extension Development Host. The CodeMap sidebar includes **Index Project**, **Find Context**, and **Connect an Agent**. The same actions are available in the Command Palette under CodeMap.

## Use context from a terminal

```sh
node dist/context-cli.js index --root /path/to/project
node dist/context-cli.js query --root /path/to/project --query 'authentication' --budget 1200
node dist/context-cli.js setup --root /path/to/project
```

`setup` prints agent-specific registration instructions using absolute paths. It does not change agent configurations. Add `.codemap/` to the target project's `.gitignore`; use `.codemapignore` to exclude private source/docs. Filename exclusions are not a general secret detector. Returned project content is visible to the connected agent and its provider.

Supported context formats: JS/TS variants and Markdown/MDX. Source reads are capped at 200 lines. Token budgets estimate UTF-8 bytes / 4; actual model token counts and protocol overhead differ. Unsaved editor buffers and other languages require normal source tools.

Read [the context architecture, research, integration guide, and token-saving roadmap](docs/agent-context.md) for details, limits, and the measurement plan. Run `npm run benchmark:context -- --query 'ProjectAnalyzer'` for a packet-size comparison; it does not measure end-to-end agent savings.

Run `npm run benchmark:agents -- --tasks cache,privacy,sharing` for a live Codex benchmark using its existing login. This spends agent tokens: each task runs four fresh sessions comparing two normal explorers with a CodeMap memory writer and reader, including the writer's cost. It saves prompts, source hashes, answers, events, usage counters, and evidence checks under `.codemap/benchmarks/`. Only the benchmark snapshot's local memory tool is pre-approved; source access stays read-only. See the benchmark report linked from the context guide for measured results and limitations.

## Structure

- `src/context/` — context extraction, persistence, retrieval, MCP server, CLI, and tests.
- `src/services/` — project analysis, visualizations, optional AI analysis.
- `src/providers/` — VS Code sidebar and project tree.
- `media/` — visualization webview.
- `docs/agent-context.md` — current context architecture and planned improvements.
- `DESIGN.md` — original visualization design.
