# CodeMap — project visualization and agent context

CodeMap is a web app, VS Code extension, and MCP server with local and self-hosted modes. Explore project architecture visually, then let coding agents retrieve focused, source-backed context and shared findings.

## Cloud service

Run CodeMap on a server to explore dependency graphs and share context with coding agents over HTTPS. Users can sign in with GitHub and pick a repository from the CodeMap UI. The GitHub App keeps its default branch synced. Operators can also map a mounted checkout. See the [cloud deployment guide](docs/cloud.md) for GitHub App setup, Docker, and agent connections.

Open the server's root URL to reach the dashboard. Connect your workspace to follow real imports, inspect declarations and source, check change impact, and copy the agent connection URL.

## Features

- Architecture, data-flow, class, and complexity visualizations in VS Code.
- A local context database in `.codemap/index.json`, with declarations and static local dependency edges across 15 language families and common hybrid components/templates, plus Markdown headings and content hashes.
- Budgeted context retrieval and exact implementation-range reads through `codemap_context` and `codemap_source`.
- Session-aware deltas with explicit acknowledgements, durable receipts, and reset after compaction.
- JavaScript/TypeScript change-impact reports with statically resolved callers, import-linked test candidates, and warnings for stale handoffs.
- Shared context from prior AI sessions, including decisions, requirements, investigations, workflows, and handoffs. Source-linked notes include freshness checks and revision protection.
- Stdio MCP connection instructions for Codex, Claude Code, OpenCode, and other MCP clients. The server works independently of the editor.
- Reuse of unchanged AST parses, automatic freshness checks on retrieval, nested `.gitignore` support, and project-specific `.codemapignore` exclusions.
- No API key, embeddings, model calls, or network service needed for indexing/retrieval. Existing optional OpenAI architecture analysis remains separate.

Search is lexical, the database is a JSON snapshot, and import edges are not runtime calls. The [live Codex benchmark](docs/agent-benchmark.md) measured **15.88% fewer total tokens through MCP alone**, including memory authoring, across three navigation tasks. Tool calls fell from 41 to 9; all 12 sessions passed source checks. No prepared briefs were injected. These small, tuned tasks do not establish many-fold or general savings.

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
node dist/context-cli.js impact --root /path/to/project --path src/auth.ts --symbol authenticate
node dist/context-cli.js setup --root /path/to/project
```

Prepare a task with source evidence before starting an agent, avoiding its initial retrieval round trip:

```sh
node dist/context-cli.js brief --root /path/to/project --query 'How is authentication checked?' --budget 6000 > brief.txt
```

Review the brief and paste it into an agent, or pass it as the agent's initial input. This is a separate delivery mode from agent-initiated MCP retrieval; their token measurements must be reported separately.

`setup` prints agent-specific registration instructions using absolute paths. It does not change agent configurations. Add `.codemap/` to the target project's `.gitignore`; use `.codemapignore` to exclude private source/docs. Filename exclusions are not a general secret detector. Returned project content is visible to the connected agent and its provider.

The index supports JavaScript, HTML/CSS, SQL, Python, TypeScript, Java, Bash/Shell, C#, C++, PowerShell, C, PHP, Go, Rust, and Kotlin, plus JSX/TSX, Vue, Svelte, Astro, Blade, Razor, and Markdown/MDX. Source reads are capped at 200 lines. Token budgets estimate UTF-8 bytes / 4. Unsaved editor buffers are outside the index. See [language and import coverage](docs/agent-context.md#supported-languages).

## Carry context across AI sessions

CodeMap asks connected agents to look up relevant project memory before exploring and to save new, shareable knowledge after substantive work when the connection has memory write access. Later Codex, Claude Code, or other MCP sessions connected to the same project receive matching notes through `codemap_context`.

To bulk import existing local Codex and Claude Code conversations, choose **Import Codex and Claude Code Chats** from the CodeMap sidebar in VS Code. Then choose **Browse Agent Memory** to search the notes. From the terminal, run `node dist/context-cli.js memory --action import-chats --root /path/to/project`. Add `--preview` to count matches before saving.

Local notes live under `.codemap/memory/`. A hosted repository has its own shared memory, available through **Agent memory** in its workspace navigation. See [chat history import and workspace storage](docs/agent-context.md#import-existing-codex-and-claude-code-chats) for the optional publish command and supported history formats.

Read [the context architecture, research, integration guide, and token-saving roadmap](docs/agent-context.md) for details, limits, and the measurement plan. Run `npm run benchmark:context -- --query 'ProjectAnalyzer'` for a packet-size comparison; it does not measure end-to-end agent savings.

Run `npm run benchmark:agents -- --tasks cache,privacy,sharing` for a live Codex benchmark using its existing login. This spends agent tokens: each task runs four fresh sessions comparing two normal explorers with a CodeMap memory writer and reader, including the writer's cost. It saves prompts, source hashes, answers, events, usage counters, and evidence checks under `.codemap/benchmarks/`. Only the benchmark snapshot's local memory tool is pre-approved; source access stays read-only. See the benchmark report linked from the context guide for measured results and limitations.

## Structure

- `src/context/` — context extraction, persistence, retrieval, MCP server, CLI, and tests.
- `src/services/` — project analysis, visualizations, optional AI analysis.
- `src/providers/` — VS Code sidebar and project tree.
- `media/` — visualization webview.
- `docs/agent-context.md` — current context architecture and planned improvements.
- `DESIGN.md` — original visualization design.

## License

CodeMap is licensed under the [GNU General Public License version 3](LICENSE) (GPL-3.0-only). Third-party components retain their own licenses and notices.
