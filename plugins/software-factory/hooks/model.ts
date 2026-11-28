import type { AgentRun, LogEntry, Logs, Phase, Run } from '../types'

export type PhaseStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'judgment' | 'stopped'

export const GLYPH: Record<PhaseStatus | 'continued' | 'child', string> = {
  pending: '○',
  running: '●',
  completed: '✓',
  failed: '✗',
  skipped: '~',
  judgment: '◆',
  stopped: '■',
  continued: '▲',
  child: '⧉',
}

export const COLOR: Record<PhaseStatus, string> = {
  pending: 'subtle',
  running: 'suggestion',
  completed: '#b8e62e',
  failed: 'error',
  skipped: 'subtle',
  judgment: 'warning',
  stopped: 'warning',
}

export const isSettled = (r: Run) => r.status === 'completed' || r.status === 'failed' || r.status === 'stopped'

const isDone = (a: AgentRun) =>
  a.status === 'completed' || a.status === 'failed' || a.status === 'stopped' || a.status === 'skipped'

/** Every attempt of the phase's agents, oldest first. */
export const allAttemptsOf = (run: Run, phase: Phase) => run.agents.filter(a => a.phaseId === phase.id)

/** The phase's agents, one per agent() call: its latest attempt. */
export function agentsOf(run: Run, phase: Phase): AgentRun[] {
  const latest = new Map<number, AgentRun>()
  for (const a of allAttemptsOf(run, phase)) {
    const had = latest.get(a.index)
    if (!had || a.attempt >= had.attempt) latest.set(a.index, a)
  }
  return [...latest.values()].sort((a, b) => a.index - b.index)
}

export const attemptsOf = (run: Run, index: number) =>
  run.agents.filter(a => a.index === index).sort((a, b) => a.attempt - b.attempt)

export function phaseStatus(run: Run, at: number): PhaseStatus {
  const phase = run.phases[at]!
  const agents = agentsOf(run, phase)
  if (agents.some(a => a.status === 'running')) return 'running'
  if (agents.some(a => a.status === 'failed')) return 'failed'
  if (agents.length > 0 && agents.every(isDone)) {
    return agents.some(a => a.status === 'stopped') ? 'stopped' : 'completed'
  }
  const laterStarted = run.phases.slice(at + 1).some(p => allAttemptsOf(run, p).length > 0)
  const isConditional = !!phase.runIf || phase.conditions.length > 0 || phase.slots.some(s => s.runIf)
  if (phase.gate) {
    if (laterStarted || isSettled(run)) return 'completed'
    return run.status === 'running' && earlierDone(run, at) ? 'judgment' : 'pending'
  }
  if (laterStarted || isSettled(run)) {
    if (isConditional || phase.slots.length > 0) return run.status === 'stopped' ? 'stopped' : 'skipped'
    return 'completed'
  }
  return 'pending'
}

function earlierDone(run: Run, at: number) {
  return run.phases.slice(0, at).every((_, i) => {
    const s = phaseStatus(run, i)
    return s === 'completed' || s === 'skipped'
  })
}

export function phaseSpan(run: Run, phase: Phase, now: number): { start?: number; end?: number } {
  const agents = allAttemptsOf(run, phase)
  if (agents.length === 0) return {}
  return {
    start: Math.min(...agents.map(a => a.startedAt)),
    end: Math.max(...agents.map(a => a.endedAt ?? now)),
  }
}

export function fmtDur(ms: number | undefined): string {
  if (ms === undefined || !isFinite(ms) || ms < 0) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

export const fmtClock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function fmtTok(n: number | undefined): string {
  if (!n) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

export function runTotals(run: Run, now: number) {
  const latest = run.phases.flatMap(p => agentsOf(run, p))
  const done = latest.filter(isDone).length
  const tokens = run.agents.reduce((t, a) => t + (a.tokens ?? 0), 0)
  const outTokens = run.agents.reduce((t, a) => t + (a.outTokens ?? 0), 0)
  const end = run.endedAt ?? (isSettled(run) ? Math.max(run.startedAt, ...run.agents.map(a => a.endedAt ?? 0)) : now)
  return { done, total: latest.length, tokens, outTokens, elapsed: end - run.startedAt }
}

/** Where the n-th agent() of a run belongs: its slot's phase, else the last phase that ran. */
export function phaseForAgent(run: Run, agentIndex: number): { phaseId: string; label?: string } {
  let n = 0
  for (const p of run.phases) {
    for (const slot of p.slots) {
      n++
      if (n === agentIndex) return { phaseId: p.id, label: slot.label }
    }
  }
  const last = run.agents[run.agents.length - 1]
  if (last) return { phaseId: last.phaseId }
  const firstWithSlots = run.phases.find(p => p.slots.length > 0) ?? run.phases[0]
  return { phaseId: firstWithSlots?.id ?? 'main' }
}

// ── demo ─────────────────────────────────────────────────────────────────

/** A sample run shaped like a docs-sync factory, for `/factory demo`. */
export function demoRun(now: number): { run: Run; logs: Logs } {
  const t0 = now - 275_000
  const S = (s: number) => t0 + s * 1000
  const model = 'claude-sonnet-5-5'
  const phases: Phase[] = [
    { id: '01-preflight', title: 'Preflight', detail: 'Check both repositories, branches and baseline checks', conditions: [], isParallel: false, slots: [{ label: 'preflight' }] },
    { id: '02-audit', title: 'Audit', detail: 'Compare the harness against its docs, four areas at once', conditions: [], isParallel: true, slots: [{ label: 'audit-toolbar-agents' }, { label: 'audit-commands-settings' }, { label: 'audit-runtime-releases' }, { label: 'audit-workflows' }] },
    { id: '03-approve-update', title: 'Approve update', detail: 'A person approves the audit before any edit', gate: true, conditions: [], isParallel: false, slots: [] },
    { id: '04-update', title: 'Update', conditions: [], isParallel: false, slots: [{ label: 'update-docs' }] },
    { id: '05-review', title: 'Review', conditions: [], isParallel: true, slots: [{ label: 'review-accuracy' }, { label: 'review-consistency' }] },
    { id: '06-repair', title: 'Repair', runIf: 'review.confirmed.length > 0', conditions: [{ kind: 'runIf', expr: 'review.confirmed.length > 0' }], isParallel: false, slots: [{ label: 'repair-docs' }] },
    { id: '07-validate', title: 'Validate', detail: 'Typecheck, module loading, IDs, llms.txt; links in a child workflow', conditions: [], isParallel: false, slots: [{ label: 'validate-docs' }, { label: 'check-links' }], children: ['validate-links'] },
    { id: '08-rollback', title: 'Rollback', runIf: "validate.status === 'failed'", conditions: [{ kind: 'runIf', expr: "validate.status === 'failed'" }], isParallel: false, slots: [{ label: 'rollback' }] },
    { id: '09-report', title: 'Report', conditions: [{ kind: 'if', expr: 'args.report !== false' }], isParallel: false, slots: [{ label: 'report' }] },
  ]
  const a = (index: number, label: string, phaseId: string, s: number, e: number, tokens: number, extra: Partial<AgentRun> = {}): AgentRun => ({
    index, attempt: 1, label, phaseId, model, status: 'completed', startedAt: S(s), endedAt: S(e), tokens,
    outTokens: Math.round(tokens * 0.3),
    agentId: `a${(0x5bf0 + index * 7919 + (extra.attempt ?? 1) * 31).toString(16)}`,
    prompt: `Run the ${label} step of sync-harness-docs.`,
    ...extra,
  })
  const agents: AgentRun[] = [
    a(1, 'preflight', '01-preflight', 0, 21, 1400, { report: 'Both repos exist. Baseline typecheck: 0 errors, 13 warnings.' }),
    a(2, 'audit-toolbar-agents', '02-audit', 21, 62, 4000, { report: 'Toolbar and agents docs match the harness.' }),
    a(3, 'audit-commands-settings', '02-audit', 21, 70, 5500, { report: '2 commands changed: /rewind, /undo.' }),
    a(4, 'audit-runtime-releases', '02-audit', 21, 51, 3100, { status: 'failed', reason: 'stalled: no output for 30s', report: undefined }),
    a(4, 'audit-runtime-releases', '02-audit', 52, 84, 3900, { attempt: 2, report: 'Release notes 2.1.330–2.1.332 are documented.' }),
    a(5, 'audit-workflows', '02-audit', 21, 79, 5600, { report: 'Workflow composition page is out of date.' }),
    a(6, 'update-docs', '04-update', 88, 138, 7500, { report: 'Updated cli-reference.js, docs-content.js, respond.js.' }),
    a(7, 'review-accuracy', '05-review', 138, 187, 5100, { report: '3 confirmed findings.' }),
    a(8, 'review-consistency', '05-review', 138, 170, 1900, { report: 'No consistency problems.' }),
    a(9, 'repair-docs', '06-repair', 187, 205, 2200, { report: 'All three confirmed errors are fixed.' }),
    a(10, 'validate-docs', '07-validate', 205, 255, 2200, { report: 'Typecheck passed; reference modules load; section IDs unique; llms.txt holds the changed pages.' }),
    a(11, 'check-links', '07-validate', 206, 231, 1100, { report: 'validate-links: 0 broken anchors in 6 changed files.' }),
    a(12, 'report', '09-report', 257, 275, 1300, { report: 'Report written.' }),
  ]
  const run: Run = {
    id: 'wf_demo_4b732c70',
    toolUseId: 'demo',
    name: 'sync-harness-docs',
    description: 'Sync the harness docs with the harness (demo data)',
    kind: 'demo',
    status: 'completed',
    startedAt: t0,
    endedAt: S(275),
    phases,
    agents,
    maxDepth: 2,
    judgments: [
      { at: S(51), kind: 'timeout', phaseId: '02-audit', agentIndex: 4, text: 'audit-runtime-releases stalled: no output for 30s' },
      { at: S(52), kind: 'retry', phaseId: '02-audit', agentIndex: 4, text: 'audit-runtime-releases started again (attempt 2)' },
      { at: S(84), kind: 'gate', phaseId: '03-approve-update', text: 'Approve update: waiting on a person' },
      { at: S(88), kind: 'gate', phaseId: '03-approve-update', text: 'Approve update: approved · apply' },
      { at: S(256), kind: 'gate', phaseId: '08-rollback', text: "Rollback skipped: runIf validate.status === 'failed' was false" },
    ],
  }

  const logs: Logs = {}
  for (const ag of agents) {
    const L = (s: number, kind: LogEntry['kind'], text: string, name?: string, isError?: boolean): LogEntry =>
      ({ at: ag.startedAt + s * 1000, kind, text, name, isError })
    const rows: LogEntry[] = [L(0, 'prompt', ag.prompt ?? '')]
    if (ag.label === 'validate-docs') {
      rows.push(
        L(2, 'thought', 'Both repos are present. Read the docs repo structure and the checks package.json offers before running anything.'),
        L(4, 'tool', 'cd devgpt-docs && git status --short | head -30', 'Bash'),
        L(5, 'result', 'M src/lib/data/cli-reference.js\nM src/lib/data/docs-content.js\nM src/lib/terminal/respond.js', 'Bash'),
        L(7, 'tool', 'cat package.json | jq .scripts', 'Bash'),
        L(8, 'result', '{ "typecheck": "svelte-kit sync && svelte-check", "test:workflow-docs": "node tests/workflow-markdown.test.mjs" }', 'Bash'),
        L(10, 'text', 'Baseline `npm run typecheck`: 0 errors, 13 warnings in 6 files (unused CSS selectors, pre-existing).'),
        L(14, 'tool', 'npm run typecheck', 'Bash'),
        L(31, 'result', 'svelte-check found 0 errors and 13 warnings in 6 files', 'Bash'),
        L(33, 'thought', 'Same warnings as baseline. Now module loading, ID uniqueness, toolbar, llms.'),
        L(35, 'tool', 'grep -n "toolbar" src/lib/data/llms/index.js; node -e "import(\'./src/lib/data/cli-reference.js\')"', 'Bash'),
        L(38, 'result', '12:  toolbar: () => import(\'./toolbar.js\'),\n(modules load)', 'Bash'),
        L(41, 'tool', 'node scripts/check-ids.mjs src/routes/docs', 'Bash'),
        L(43, 'result', '412 section IDs, 0 duplicates', 'Bash'),
        L(45, 'tool', 'git diff --check', 'Bash'),
        L(46, 'result', '(no output)', 'Bash'),
        L(48, 'text', ag.report ?? ''),
      )
    } else if (ag.status === 'failed') {
      rows.push(
        L(2, 'thought', 'Read the release notes for the last three versions.'),
        L(4, 'tool', 'ls docs/releases | tail -3', 'Bash'),
        L(5, 'result', '2.1.330.md\n2.1.331.md\n2.1.332.md', 'Bash'),
        L(30, 'notice', ag.reason ?? 'stalled', undefined, true),
      )
    } else {
      rows.push(
        L(2, 'thought', `Plan the ${ag.label} step.`),
        L(5, 'tool', `rg -n "${ag.label.split('-')[1] ?? ag.label}" src/routes/docs | head`, 'Grep'),
        L(7, 'result', '8 matches in 3 files', 'Grep'),
        L(Math.max(8, Math.round(((ag.endedAt ?? ag.startedAt) - ag.startedAt) / 1000) - 1), 'text', ag.report ?? 'Done.'),
      )
    }
    if (ag.agentId) logs[ag.agentId] = rows
  }
  return { run, logs }
}
