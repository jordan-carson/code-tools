# software-factory

A Claude Code mod that takes over `/workflows` with a **Software Factory** pane: every workflow run is a
tree of phases, each with its agents/subagents, plus a timeline, keybindings and click-to-select.

- Tracks `Workflow` tool runs (id = engine `wf_…` runId), their `agent()` calls, reports, tokens and timings.
- Reads the script's `meta.phases` (`title`, `detail`, `parallel`, `gate`, `runIf`) and body (`phase()`,
  `agent({ label, runIf })`, `parallel()`, `if (…)`) to show planned agents and conditionals; a phase whose
  `runIf` never fired shows as skipped (`~`).
- Ad-hoc Agent tool calls are grouped as a `subagents` run, one phase per wave.

Commands: `/factory [demo|timeline|tree|clear]`, `/workflows` (opens the factory), `/workflows classic` (the built-in).

Keys while the pane is focused: `1`–`9` phase, `j`/`k` next/prev phase, `l`/`h` next/prev agent,
`t` tree/timeline, `f` filter (all/running/failed), `r` next run. Every phase and agent row is clickable.

## Install

```
/plugin install software-factory --marketplace jordan-carson/code-tools
```

## Develop

```
claude --plugin-dir plugins/software-factory
claude plugin test plugins/software-factory
```
