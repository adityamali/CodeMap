# Live agent benchmark — 23 November 2026

Session-aware deltas and source-linked shared memory work, but this benchmark **does not demonstrate end-to-end token savings**. On the two complete task comparisons, CodeMap consumed 914,931 reported input/output tokens versus 440,217 for normal exploration: **107.84% more**. The features should not currently be advertised as a token-saving improvement based on these results.

## Measured results

Each row compares two fresh normal repository explorers with a CodeMap memory author and a separate CodeMap memory reader. The author’s investigation and memory-write cost is included. Agents answered identical source questions and had to inspect implementations and provide literal quotes at cited file/line ranges.

| Task | Two normal explorers | CodeMap author + reader | Change in total tokens |
| --- | ---: | ---: | ---: |
| Source-range privacy/freshness checks | 189,259 | 308,247 | +62.87% |
| Receipt acknowledgement, memory freshness, write conflicts | 250,958 | 606,684 | +141.75% |
| Combined complete comparisons | 440,217 | 914,931 | +107.84% |

The cache-correctness task is excluded from comparison: its second normal-exploration run timed out after a provider-capacity error and produced no final token counter. Its other three runs completed and passed evidence checks. The recorded zero token placeholder for that timed-out run means **unknown reported usage**, not zero consumption.

All eight sessions in the complete comparisons passed their three source-evidence checks. The CodeMap authors successfully wrote memory, and the independent readers received that memory through context retrieval. The completed answers were also inspected against the source for the implemented safeguards; keyword/evidence checks alone are not a complete semantic evaluation.

| Run | Input tokens | Cached input included in input | Output tokens | Total | Completed tool calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| Privacy normal 1 | 103,711 | 75,392 | 624 | 104,335 | 3 |
| Privacy normal 2 | 84,290 | 40,960 | 634 | 84,924 | 3 |
| Privacy author | 193,395 | 162,560 | 966 | 194,361 | 5 |
| Privacy memory reader | 113,185 | 87,552 | 701 | 113,886 | 3 |
| Shared-state normal 1 | 134,343 | 104,448 | 1,574 | 135,917 | 6 |
| Shared-state normal 2 | 113,624 | 101,504 | 1,417 | 115,041 | 5 |
| Shared-state author | 280,941 | 221,056 | 1,313 | 282,254 | 9 |
| Shared-state memory reader | 322,587 | 255,104 | 1,843 | 324,430 | 9 |

See [machine-readable counters, source digests, and run status](agent-benchmark-results.json). Tokens are the actual CLI/provider `turn.completed` counters, summed as `input_tokens + output_tokens`. Cached tokens are shown separately and are not subtracted. Reasoning output is a subset/diagnostic field and is not added again. There is no dollar-cost comparison: cache pricing and model pricing are separate questions.

## What deltas saved

In a separate controlled retrieval check, a first context response was 4,797 UTF-8 bytes. After explicitly acknowledging the delivered pages, the fully acknowledged repeated query returned 281 bytes with zero context items: **94.14% fewer response bytes**.

This confirms suppression of already-received facts. It is not a measurement of agent token savings: it excludes the preceding pagination/acknowledgements, session creation, tool schemas, input messages, provider prefixes, and subsequent reasoning. Normal agents may already retain earlier reads without asking again. Smaller repeated responses cannot establish lower total task usage by themselves.

## Method and reproducibility

The runner uses the installed Codex CLI with `exec --json`, an existing login, `--ignore-user-config`, `--ephemeral`, and a read-only source sandbox. Each trial uses a copied repository snapshot and a fresh agent conversation. Normal explorers use ordinary listing/search/range reads; CodeMap agents use MCP context/source retrieval, explicit receipts, and memory. Readers must verify source evidence rather than trust another agent's claims.

The local memory tool is pre-approved only for the benchmark process and isolated snapshot; no global approval or MCP configuration is changed. The writer saves exactly one source-linked finding. Tasks/arms alternate order where possible. The CLI's default model is used consistently, but the exact underlying model ID was not pinned. There is one sample per task/arm, not a statistical study. These are small-repository navigation questions, not edits, refactors, or cross-repository work.

Raw artifacts are retained locally under:

- `.codemap/benchmarks/verified-privacy/`
- `.codemap/benchmarks/verified-cache-sharing/`

Each includes a source manifest/digest, copied sources, exact task prompts, output schema, answers, JSONL events, stderr, per-run usage/evidence checks, and summary. Failed pilots under `live-cache/` and `live-privacy-sharing/` are retained but excluded: a pilot memory write was blocked by the noninteractive approval policy, and a pilot encountered model capacity. The corrected runs explicitly approved the local memory tool. Timeout and interrupted pilot usage may be unreported; they are not represented as task savings.

Future reruns freeze the self-contained server bundle into the artifact directory and record its digest, so an unrelated rebuild cannot alter a running experiment. The live runs above used the transpiled CLI with a fixed repository copy; the harness/runtime freezing improvement was added after they began. The stale-memory/graph invalidation safeguards added during final QA do not constitute an additional savings measurement.

```sh
npm run benchmark:agents -- --tasks cache,privacy,sharing
```

This runs twelve live agent sessions and spends account tokens. Use `--tasks privacy` for four sessions. Choose a new `--output` directory to preserve previous results. A run exits nonzero if a task, evidence check, memory handoff, or completion fails. Incomplete comparisons must remain excluded. Artifacts contain project context and stay inside ignored `.codemap/`; the committed JSON report contains counters and source digests rather than transcripts.

The runner follows the [official noninteractive CLI interface](https://learn.chatgpt.com/docs/non-interactive-mode) and [per-tool MCP approval configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## What the measurements suggest changing next

The event traces show added session/discovery/write/verification calls. A short MCP result still causes another model request with its prompt/history/tool overhead. The shared-state reader also needed a second lexical query and six source reads. These are plausible contributors to the increase; this experiment does not isolate each cause.

Priorities for the next measured iteration:

1. Create the session with initial retrieval, and batch independent source ranges, to reduce model round trips.
2. Bundle small, current source-evidence excerpts with shared findings, allowing verification in the retrieval response.
3. Improve lexical matching for conceptual/underscored task queries; preserve a normal-search fallback when retrieval is unhelpful.
4. Test repeated multi-step work on larger repositories, where discovery reuse has more opportunity to repay indexing, tool, and memory overhead.

Keep both raw usage and task correctness as acceptance criteria. A smaller packet is useful engineering evidence, but the current live results are a regression in total tokens.
