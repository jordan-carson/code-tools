import type { AgentRun, Phase, Run } from '../types'

export type PhaseStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'judgment' | 'stopped'

export const GLYPH: Record<PhaseStatus | 'continued', string> = {
  pending: '○',
  running: '●',
  completed: '✓',
  failed: '✗',
  skipped: '~',
  judgment: '◆',
  stopped: '■',
  continued: '▲',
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

export const agentsOf = (run: Run, phase: Phase) => run.agents.filter(a => a.phaseId === phase.id)

const isDone = (a: AgentRun) => a.status === 'completed' || a.status === 'failed' || a.status === 'stopped' || a.status === 'skipped'

export function phaseStatus(run: Run, at: number): PhaseStatus {
  const phase = run.phases[at]!
  const agents = agentsOf(run, phase)
  if (agents.some(a => a.status === 'running')) return 'running'
  if (agents.some(a => a.status === 'failed')) return 'failed'
  if (agents.length > 0 && agents.every(isDone)) {
    return agents.some(a => a.status === 'stopped') ? 'stopped' : 'completed'
  }
  const laterStarted = run.phases.slice(at + 1).some(p => agentsOf(run, p).length > 0)
  const isConditional = !!phase.runIf || phase.conditions.length > 0 || phase.slots.some(s => s.runIf)
  if (phase.gate) return laterStarted || isSettled(run) ? 'completed' : run.status === 'running' && earlierDone(run, at) ? 'judgment' : 'pending'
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
  const agents = agentsOf(run, phase)
  if (agents.length === 0) return {}
  const start = Math.min(...agents.map(a => a.startedAt))
  const end = Math.max(...agents.map(a => a.endedAt ?? now))
  return { start, end }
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
  const done = run.agents.filter(isDone).length
  const tokens = run.agents.reduce((t, a) => t + (a.tokens ?? 0), 0)
  const end = run.endedAt ?? (isSettled(run) ? Math.max(run.startedAt, ...run.agents.map(a => a.endedAt ?? 0)) : now)
  return { done, total: run.agents.length, tokens, elapsed: end - run.startedAt }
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

/** A sample run shaped like a real docs-sync factory, for `/factory demo`. */
export function demoRun(now: number): Run {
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
    { id: '07-validate', title: 'Validate', conditions: [], isParallel: false, slots: [{ label: 'validate-docs' }] },
    { id: '08-rollback', title: 'Rollback', runIf: "validate.status === 'failed'", conditions: [{ kind: 'runIf', expr: "validate.status === 'failed'" }], isParallel: false, slots: [{ label: 'rollback' }] },
    { id: '09-report', title: 'Report', conditions: [{ kind: 'if', expr: 'args.report !== false' }], isParallel: false, slots: [{ label: 'report' }] },
  ]
  const a = (index: number, label: string, phaseId: string, s: number, e: number, tokens: number, report?: string): AgentRun => ({
    index, label, phaseId, model, status: 'completed', startedAt: S(s), endedAt: S(e), tokens,
    agentId: `a${(0x5bf0 + index * 7919).toString(16)}`,
    prompt: `Run the ${label} step of sync-harness-docs.`, report,
  })
  return {
    id: 'wf_demo_4b732c70',
    toolUseId: 'demo',
    name: 'sync-harness-docs',
    description: 'Sync the harness docs with the harness (demo data)',
    kind: 'demo',
    status: 'completed',
    startedAt: t0,
    endedAt: S(275),
    phases,
    agents: [
      a(1, 'preflight', '01-preflight', 0, 21, 1400, 'Both repos exist. Baseline typecheck: 0 errors, 13 warnings.'),
      a(2, 'audit-toolbar-agents', '02-audit', 21, 62, 4000),
      a(3, 'audit-commands-settings', '02-audit', 21, 70, 5500),
      a(4, 'audit-runtime-releases', '02-audit', 21, 84, 7000),
      a(5, 'audit-workflows', '02-audit', 21, 79, 5600),
      a(6, 'update-docs', '04-update', 88, 138, 7500, 'Updated cli-reference.js, docs-content.js, respond.js.'),
      a(7, 'review-accuracy', '05-review', 138, 187, 5100, '3 confirmed findings.'),
      a(8, 'review-consistency', '05-review', 138, 170, 1900),
      a(9, 'repair-docs', '06-repair', 187, 205, 2200, 'All three confirmed errors are fixed.'),
      a(10, 'validate-docs', '07-validate', 205, 255, 2200, 'Typecheck passed; reference modules load; section IDs unique.'),
      a(11, 'report', '09-report', 257, 275, 1300, 'Report written.'),
    ],
  }
}
