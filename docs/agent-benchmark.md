# Connected-agent token benchmark — 10 December 2026

A later [RSelf investigation on 11 December](agent-benchmark-rself.md) found a regression, fixed retrieval gaps, and measured a 32.83% reduction against a retained baseline. It was tuned on that task and is not a general savings guarantee.

The final **MCP-only** comparison used **15.88% fewer total tokens**: **596,348 versus 708,920**. All 12 sessions passed source-evidence and shared-memory checks. Every task improved in this cohort. Agent tool calls fell from **41 to 9**.

No prepared brief or source packet was injected into the initial prompt. Connected agents retrieved their evidence through MCP. Totals include the memory author's investigation and write, the independent reader's verification, tool overhead, and cached input.

## Final results

Each task compares two fresh normal repository explorers with a CodeMap author and a separate reader. Both workflows answer the same three questions and cite literal implementation evidence.

| Task | Two normal explorers | MCP author + reader | Total token change |
| --- | ---: | ---: | ---: |
| cache | 227,232 | 201,861 | -11.17% |
| privacy | 232,027 | 191,939 | -17.28% |
| sharing | 249,661 | 202,548 | -18.87% |

Tokens come from provider/CLI `turn.completed` counters: input plus output. Cached input stays included; reasoning output is not added twice. Output byte estimates and response-size reductions are not the savings metric. There is no billing claim.

| Session | Input tokens | Cached input, included | Output tokens | Agent tool calls |
| --- | ---: | ---: | ---: | ---: |
| cache-normal1 | 109,532 | 103,424 | 1,948 | 6 |
| cache-writer | 115,949 | 97,280 | 1,498 | 2 |
| cache-normal2 | 114,534 | 82,816 | 1,218 | 6 |
| cache-reader | 83,166 | 51,456 | 1,248 | 1 |
| privacy-writer | 110,241 | 80,768 | 871 | 2 |
| privacy-normal1 | 113,969 | 107,008 | 1,026 | 7 |
| privacy-reader | 80,124 | 75,904 | 703 | 1 |
| privacy-normal2 | 116,061 | 98,048 | 971 | 6 |
| sharing-normal1 | 119,960 | 99,584 | 1,575 | 8 |
| sharing-writer | 116,494 | 84,096 | 1,193 | 2 |
| sharing-normal2 | 126,139 | 90,240 | 1,987 | 8 |
| sharing-reader | 83,856 | 74,368 | 1,005 | 1 |

See [machine-readable counters and checks](agent-benchmark-mcp-results.json).

## Changes that removed round trips

- Retrieval ranks actual code identifiers and short literals, rather than treating template-string documentation as code.
- Evidence returns complete relevant methods and compact classes when they fit. It scores the strongest matching neighborhood rather than the first matching line.
- Directly called named imports (including aliases) and methods on explicitly typed dependencies bring their implementation evidence into the same response. This is bounded static assistance, not a runtime call graph.
- Shared findings retain their full cited ranges, with overlapping source evidence merged before delivery.
- The compact server defaults to current evidence and a 6,000 estimated-token budget, creates a fresh session when its ID is omitted, and provides usage instructions at initialization. Explicit acknowledgement remains required for suppression; separate conversations cannot inherit another session implicitly.

In the preceding v7 run, the shared-state author needed four MCP calls, including two additional source reads. In v8 each author used two calls (retrieval and memory write), and each reader used one. The intermediate cohort still regressed on sharing; it remains in the JSON report and raw artifacts. Different agent choices and single samples mean these traces do not isolate the effect of each individual change.

## Everyday use

Run `npm run context -- setup --root /absolute/project/path` after building the CLI. Register the server in your client and start a fresh chat in the project. See [agent context](agent-context.md).

## Protocol, correctness and limits

The run used codex-cli 0.172.0, its default model setting, the same read-only flags, fresh ephemeral conversations, and fixed copied source snapshots with isolated Git roots. The server bundle is frozen and hashed before the run. Only the benchmark's local memory tool is approved for writes; global user configuration is unchanged. Normal exploration may batch independent searches and reads.

Every answer must contain three facts with literal quotes at the expected file and line ranges, plus matching claim/evidence keywords. The author saves exactly one finding and the reader must receive it. These checks verify grounding, not a complete semantic proof or accepted code edit. Unit tests separately cover freshness, revisions, receipts, exclusion handling and helper selection.

There is one sample per task/arm on CodeMap itself. These tasks were used during tuning, not held out. The underlying model was not pinned. This is not a statistical study, a Claude/OpenCode model benchmark, a larger-repository evaluation, or a guarantee for arbitrary projects. Client behavior can vary. The tested regression is fixed in this cohort; many-fold savings remain unproven.

Raw artifacts live in ignored `.codemap/benchmarks/connected-mcp-v8/`, including manifests, frozen sources/runtime, prompts, answers, JSONL events and checks. The earlier v7 cohort is retained under `connected-mcp-v7`. Both completed; other historical startup, capacity and interrupted attempts remain excluded rather than treated as zero-cost successes. Development and rerun token costs are not amortized into the reported task totals.

## Earlier workflows

The [prepared-brief report](agent-benchmark-prepared.md) and [its counters](agent-benchmark-batched-results.json) retain the earlier 30.55% saving for manual initial-message delivery. That is a separate workflow and source snapshot; it is not the MCP result. The [initial separate-tool report](agent-benchmark-initial.md) and [initial counters](agent-benchmark-results.json) retain the original regression. Earlier versions used different snapshots and sometimes CLI versions, so cross-version totals are diagnostic rather than a controlled causal comparison.

## Reproduce

```sh
npm run benchmark:agents -- --delivery mcp --tasks cache,privacy,sharing
```

This spends account tokens on twelve live sessions. Choose a new `--output` directory to retain prior evidence, or `--tasks privacy` for four sessions. Incomplete or failed comparisons must be excluded. Larger held-out repositories and accepted code-change tasks are needed before general claims.
