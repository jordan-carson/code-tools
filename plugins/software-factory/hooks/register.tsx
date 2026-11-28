import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRun, Judgment, LogEntry, Logs, Phase, Run, Tab, View } from '../types'
import { readScript } from './parse'
import {
  COLOR, GLYPH, agentsOf, allAttemptsOf, attemptsOf, demoRun, fmtClock, fmtDur, fmtTok,
  isSettled, phaseForAgent, phaseSpan, phaseStatus, runTotals,
} from './model'
import type { PhaseStatus } from './model'

const PANE = 'software-factory'
const TITLE = 'Software Factory'
const ACCENT = '#b8e62e'
const CURSOR_BG = '#2c3a14'

const runs = atom({ plugin: 'software-factory', key: 'runs' } as const, [] as Run[], { shape: 'runs-2' })
const DEFAULT_VIEW: View = {
  cursor: 'p:0', collapsed: [], mode: 'tree', tab: 'full', filter: 'all',
  attempt: 0, follow: true, back: 0, showWhy: false, showHelp: false,
}
const view = atom({ plugin: 'software-factory', key: 'view' } as const, DEFAULT_VIEW, { shape: 'view-2' })
const logs = atom({ plugin: 'software-factory', key: 'logs' } as const, {} as Logs, { shape: 'logs-1' })
const tick = atom({ plugin: 'software-factory', key: 'tick' } as const, 0)

type $ = EngineInterface

const MAX_LOG_AGENTS = 80
const MAX_LOG_ROWS = 300

// ── helpers ──────────────────────────────────────────────────────────────

const clip = (s: string | undefined, n: number) =>
  !s ? '' : n <= 1 ? s.slice(0, Math.max(0, n)) : s.length > n ? `${s.slice(0, n - 1)}…` : s
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length))
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const shortModel = (m?: string) => (m ?? '').replace(/^claude-/, '')

function open($: $, focus = false) {
  return $.ui.open({ id: PANE, title: TITLE, columns: 116, rows: 46, ...(focus ? { focus: true } : {}) })
}

function patchRun($: $, match: (r: Run) => boolean, fn: (r: Run) => Run) {
  return update($, runs, list => list.map(r => (match(r) ? fn(r) : r)))
}

function patchAgent($: $, agentId: string, fn: (a: AgentRun, r: Run) => AgentRun, judge?: (a: AgentRun) => Judgment | undefined) {
  return update($, runs, list =>
    list.map(r => {
      const hit = r.agents.find(a => a.agentId === agentId)
      if (!hit) return r
      const j = judge?.(hit)
      return settle({
        ...r,
        agents: r.agents.map(a => (a.agentId === agentId ? fn(a, r) : a)),
        judgments: j ? [...(r.judgments ?? []), j].slice(-100) : r.judgments,
      })
    }),
  )
}

/** An ad-hoc subagent batch ends once its last agent ends. */
function settle(r: Run): Run {
  if (r.kind !== 'subagents') return r
  if (r.agents.some(a => a.status === 'running')) return { ...r, status: 'running', endedAt: undefined }
  const end = Math.max(...r.agents.map(a => a.endedAt ?? 0))
  return { ...r, status: r.agents.some(a => a.status === 'failed') ? 'failed' : 'completed', endedAt: end }
}

function addLog($: $, agentId: string, rows: LogEntry[]) {
  if (rows.length === 0) return Promise.resolve()
  return update($, logs, all => {
    const had = all[agentId] ?? []
    const next: Logs = { ...all, [agentId]: [...had, ...rows].slice(-MAX_LOG_ROWS) }
    const keys = Object.keys(next)
    if (keys.length > MAX_LOG_AGENTS) for (const k of keys.slice(0, keys.length - MAX_LOG_AGENTS)) delete next[k]
    return next
  })
}

/** A transcript row's blocks, as log entries. */
function toEntries(message: { role?: string; content?: unknown }, isFirst: boolean, at: number): LogEntry[] {
  const out: LogEntry[] = []
  const content = message.content
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  for (const raw of blocks) {
    const b = raw as Record<string, unknown>
    const type = b.type
    if (type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      if (message.role === 'user') {
        if (/^<system-reminder>/.test(b.text.trim())) continue
        out.push({ at, kind: isFirst ? 'prompt' : 'notice', text: clip(b.text, 1500) })
      } else out.push({ at, kind: 'text', text: clip(b.text, 1500) })
    } else if (type === 'thinking' && typeof b.thinking === 'string') {
      out.push({ at, kind: 'thought', text: clip(b.thinking, 800) })
    } else if (type === 'tool_use') {
      const input = (b.input ?? {}) as Record<string, unknown>
      const name = String(b.name ?? 'tool')
      const main = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.prompt ?? input.description
      out.push({ at, kind: 'tool', name, text: clip(oneLine(typeof main === 'string' ? main : JSON.stringify(input)), 400) })
    } else if (type === 'tool_result') {
      const c = b.content
      const text = typeof c === 'string' ? c : Array.isArray(c)
        ? c.map(x => (typeof (x as { text?: unknown }).text === 'string' ? (x as { text: string }).text : '')).join('\n')
        : ''
      out.push({ at, kind: 'result', text: clip(text.trim() || '(no output)', 1200), isError: b.is_error === true })
    }
  }
  return out
}

async function answer($: $, args: string) {
  const word = args.trim().toLowerCase()
  if (word === 'demo') {
    const { run, logs: demoLogs } = demoRun(Date.now())
    await update($, runs, list => [...list.filter(r => r.id !== run.id), run])
    await update($, logs, all => ({ ...all, ...demoLogs }))
    await update($, view, v => ({ ...v, runId: run.id, cursor: 'a:07-validate:10', attempt: 0, tab: 'full', follow: true, back: 0, mode: 'tree' } as View))
  } else if (word === 'clear') {
    await update($, runs, () => [])
    await update($, logs, () => ({}))
    await update($, view, () => DEFAULT_VIEW)
  } else if (word === 'timeline' || word === 'tree') {
    await update($, view, v => ({ ...v, mode: word as View['mode'] }))
  }
  await open($, true)
  const n = (await read($, runs)).length
  return {
    text:
      word === 'clear'
        ? 'Software Factory: cleared.'
        : `Software Factory · ${n} run${n === 1 ? '' : 's'} · j/k move · e expand · 1-4 tabs · t timeline · w why · h help`,
  }
}

async function resume($: $, run: Run) {
  if (run.kind !== 'workflow' || !run.id.startsWith('wf_')) {
    await $.ui.toast(run.kind === 'demo' ? 'The demo run cannot be resumed.' : 'Only a workflow run with a wf_ id can be resumed.')
    return
  }
  await $.prompt.fill({
    text: `Resume the ${run.name} workflow: call Workflow with resumeFromRunId "${run.id}"${run.scriptPath ? ` and scriptPath "${run.scriptPath}"` : ''}.`,
  })
  await $.ui.toast('Resume request put in the prompt: press Enter to send it.')
}

async function openAgent($: $, agent: AgentRun | undefined) {
  if (!agent?.agentId) return $.ui.toast('No agent under the cursor.')
  const r = await $.ui.view({ agentId: agent.agentId })
  if ('deny' in r && r.deny) await $.ui.toast(`Cannot open ${agent.label}: ${r.deny}`)
}

// ── the tree, flattened ─────────────────────────────────────────────────

type Row =
  | { key: string; kind: 'phase'; pi: number; phase: Phase }
  | { key: string; kind: 'agent'; pi: number; phase: Phase; agent: AgentRun; last: boolean }
  | { key: string; kind: 'child'; pi: number; phase: Phase; name: string; last: boolean }

function flatten(run: Run, v: View): Row[] {
  const rows: Row[] = []
  run.phases.forEach((phase, pi) => {
    rows.push({ key: `p:${pi}`, kind: 'phase', pi, phase })
    if (v.collapsed.includes(phase.id)) return
    const agents = agentsOf(run, phase).filter(a =>
      v.filter === 'all' ? true : v.filter === 'running' ? a.status === 'running' : a.status === 'failed' || a.status === 'stopped'
        || attemptsOf(run, a.index).some(x => x.status === 'failed'))
    const children = phase.children ?? []
    const total = agents.length + children.length
    agents.forEach((agent, i) =>
      rows.push({ key: `a:${phase.id}:${agent.index}`, kind: 'agent', pi, phase, agent, last: i === total - 1 }))
    children.forEach((name, i) =>
      rows.push({ key: `c:${phase.id}:${name}`, kind: 'child', pi, phase, name, last: agents.length + i === total - 1 }))
  })
  return rows
}

// ── register ────────────────────────────────────────────────────────────

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'factory',
      description: 'Software Factory: workflow runs as phases, agents, transcripts and a timeline',
      argumentHint: '[demo | timeline | tree | clear]',
    })
    void $.clock.every(1000, async () => {
      const list = await read($, runs)
      if (list.some(r => !isSettled(r))) await update($, tick, n => n + 1)
    })
    return next(e)
  })

  on('command.run', { command: 'factory' }, ($, e) => answer($, e.args))

  // Take over the /workflows dock; `/workflows classic` is the engine's own.
  on('command.run', { command: 'workflows' }, async ($, e, next) =>
    /^\s*classic\b/.test(e.args) ? next({ ...e, args: e.args.replace(/^\s*classic\s*/, '') }) : answer($, e.args),
  ).catch(($, e, next) => next(e))

  // ── workflow runs
  on('tool.call', { tool: 'Workflow' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    let script = e.script ?? ''
    if (!script && e.scriptPath) script = await $.fs.read(e.scriptPath).then(r => (typeof r === 'string' ? r : ''), () => '')
    const meta = readScript(script)
    const now = Date.now()
    let carried: AgentRun[] = []
    let judgments: Judgment[] = []
    if (e.resumeFromRunId) {
      const old = (await read($, runs)).find(r => r.id === e.resumeFromRunId)
      carried = old?.agents ?? []
      judgments = [...(old?.judgments ?? []), { at: now, kind: 'retry', text: `Resumed from ${e.resumeFromRunId}` }]
      await update($, runs, list => list.filter(r => r.id !== e.resumeFromRunId))
    }
    const run: Run = {
      id: e.tool_use_id,
      toolUseId: e.tool_use_id,
      name: meta.name ?? e.name ?? 'workflow',
      description: meta.description,
      kind: 'workflow',
      status: 'launching',
      startedAt: carried[0]?.startedAt ?? now,
      phases: meta.phases,
      agents: carried,
      judgments,
      maxDepth: meta.phases.some(p => (p.children ?? []).length > 0) ? 2 : 1,
    }
    await update($, runs, list => [...list, run].slice(-20))
    await update($, view, v => ({ ...v, runId: run.id, cursor: 'p:0', attempt: 0, follow: true, back: 0 }))
    void open($)
    const ran = await next(e)
    const out = (ran as { result?: Record<string, unknown> }).result
    const failed = !out || (ran as { isError?: boolean }).isError || out.error
    const runId = typeof out?.runId === 'string' ? out.runId : undefined
    await patchRun($, r => r.toolUseId === e.tool_use_id, r => ({
      ...r,
      id: runId ?? r.id,
      taskId: typeof out?.taskId === 'string' ? out.taskId : undefined,
      scriptPath: typeof out?.scriptPath === 'string' ? out.scriptPath : undefined,
      name: typeof out?.workflowName === 'string' ? out.workflowName : r.name,
      status: failed ? 'failed' : 'running',
      error: typeof out?.error === 'string' ? out.error : undefined,
      endedAt: failed ? Date.now() : undefined,
    }))
    if (runId) await update($, view, v => (v.runId === e.tool_use_id ? { ...v, runId } : v))
    if (!script && typeof out?.scriptPath === 'string') {
      const later = readScript(await $.fs.read(out.scriptPath).then(r => (typeof r === 'string' ? r : ''), () => ''))
      if (later.phases.length) {
        await patchRun($, r => r.toolUseId === e.tool_use_id, r => ({
          ...r, phases: later.phases, description: later.description,
          maxDepth: later.phases.some(p => (p.children ?? []).length > 0) ? 2 : 1,
        }))
      }
    }
    return ran
  })

  on('agent.spawn', async ($, e, next) => {
    const isAdHoc = !e.workflow && !e.fork && !e.isTeammate && !e.resume && !e.parentAgentId && e.tool_use_id
    if (!e.workflow && !isAdHoc) return next(e)
    const now = Date.now()
    const ran = await next(e)

    if (e.workflow) {
      const wf = e.workflow
      await update($, runs, list => {
        let hit = list.find(r => r.id === wf.runId) ?? list.find(r => e.tool_use_id !== '' && r.toolUseId === e.tool_use_id)
        if (!hit) {
          hit = { id: wf.runId, toolUseId: e.tool_use_id, name: 'workflow', kind: 'workflow', status: 'running', startedAt: now, phases: [], agents: [] }
          list = [...list, hit]
        }
        return list.map(r => {
          if (r !== hit) return r
          const at = phaseForAgent(r, wf.agentIndex)
          const phases = r.phases.length || at.phaseId !== 'main'
            ? r.phases
            : [{ id: 'main', title: 'Main', conditions: [], isParallel: false, slots: [] }]
          const label = at.label ?? (clip(e.description || e.name, 40) || `agent-${wf.agentIndex}`)
          if (ran.deny !== undefined) {
            return { ...r, judgments: [...(r.judgments ?? []), { at: now, kind: 'deny' as const, phaseId: at.phaseId, agentIndex: wf.agentIndex, text: `${label}: ${ran.deny}` }] }
          }
          const before = attemptsOf(r, wf.agentIndex)
          const attempt = (before[before.length - 1]?.attempt ?? 0) + 1
          const agent: AgentRun = {
            index: wf.agentIndex, attempt, agentId: ran.agentId, label, phaseId: at.phaseId,
            model: ran.model, status: 'running', startedAt: now, prompt: clip(e.prompt, 1200),
          }
          const retry: Judgment[] = attempt > 1 ? [{ at: now, kind: 'retry', phaseId: at.phaseId, agentIndex: wf.agentIndex, text: `${label} started again (attempt ${attempt})` }] : []
          return {
            ...r,
            id: wf.runId || r.id,
            status: 'running',
            phases,
            agents: [
              ...r.agents.map(a => (a.index === wf.agentIndex && a.status === 'running' ? { ...a, status: 'stopped' as const, endedAt: now, reason: 'replaced by a new attempt' } : a)),
              agent,
            ],
            judgments: [...(r.judgments ?? []), ...retry],
          }
        })
      })
      return ran
    }

    if (ran.deny !== undefined) return ran
    // An Agent tool call on main: a batch of ad-hoc subagents, a phase per wave.
    await update($, runs, list => {
      let run = list.find(r => r.kind === 'subagents')
      if (!run) {
        run = { id: 'subagents', toolUseId: '', name: 'subagents', description: 'Agent tool calls of this session', kind: 'subagents', status: 'running', startedAt: now, phases: [], agents: [] }
        list = [...list, run]
      }
      return list.map(r => {
        if (r !== run) return r
        const wave = r.agents.some(a => a.status === 'running') ? r.phases[r.phases.length - 1] : undefined
        const phases = wave ? r.phases : [...r.phases, { id: `wave-${r.phases.length + 1}`, title: `Wave ${r.phases.length + 1}`, conditions: [], isParallel: false, slots: [] }]
        const phase = phases[phases.length - 1]!
        const agent: AgentRun = {
          index: r.agents.length + 1, attempt: 1, agentId: ran.agentId,
          label: clip(e.description || e.subagentType, 40), phaseId: phase.id, model: ran.model,
          status: 'running', startedAt: now, prompt: clip(e.prompt, 1200),
        }
        const parallel = r.agents.some(a => a.phaseId === phase.id)
        return {
          ...r, status: 'running', endedAt: undefined,
          phases: phases.map(p => (p.id === phase.id ? { ...p, isParallel: p.isParallel || parallel } : p)),
          agents: [...r.agents, agent],
        }
      })
    })
    return ran
  })

  on('agent.report', async ($, e, next) => {
    const out = await next(e)
    await patchAgent(
      $, e.agentId,
      a => ({ ...a, status: e.status, endedAt: a.endedAt ?? Date.now(), report: clip(e.text, 1500) }),
      a => (e.status === 'failed' ? { at: Date.now(), kind: 'error', phaseId: a.phaseId, agentIndex: a.index, text: `${a.label} failed: ${clip(oneLine(e.text), 160)}` } : undefined),
    )
    return out
  })

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (!e.agentId) return out
    const u = (e.usage ?? {}) as Record<string, unknown>
    const outTok = Number(u.output_tokens) || 0
    const t = outTok + (Number(u.input_tokens) || 0)
    const reason = e.reason === 'refusal' ? 'refusal' : e.reason === 'error' ? 'error' : e.isAborted ? 'aborted' : undefined
    await patchAgent(
      $, e.agentId,
      a => ({
        ...a,
        tokens: (a.tokens ?? 0) + t,
        outTokens: (a.outTokens ?? 0) + outTok,
        model: a.model ?? (typeof u.model === 'string' ? u.model : undefined),
        ...(reason ? { reason, ...(e.isAborted ? { status: 'stopped' as const, endedAt: a.endedAt ?? Date.now() } : {}) } : {}),
      }),
      a => (reason ? { at: Date.now(), kind: reason, phaseId: a.phaseId, agentIndex: a.index, text: `${a.label}: turn ended (${reason})` } : undefined),
    )
    return out
  })

  // Every subagent row passes here: keep a transcript per agent, and catch
  // the task notification that ends a workflow run.
  on('session.append', async ($, e, next) => {
    const out = await next(e)
    const message = e.message as unknown as { role?: string; content?: unknown }
    if (e.agentId) {
      const have = (await read($, logs))[e.agentId]
      await addLog($, e.agentId, toEntries(message, !have || have.length === 0, Date.now()))
      return out
    }
    const body = JSON.stringify(message.content ?? '')
    if (!body.includes('<task-id>')) return out
    const id = /<task-id>([^<]+)<\/task-id>/.exec(body)?.[1]
    const status = /<status>([^<]+)<\/status>/.exec(body)?.[1]
    if (!id || !status) return out
    const end: Run['status'] = /complet/.test(status) ? 'completed' : /fail|error/.test(status) ? 'failed' : /stop|kill|cancel/.test(status) ? 'stopped' : 'running'
    if (end === 'running') return out
    await patchRun($, r => r.taskId === id, r => ({
      ...r,
      status: end,
      endedAt: Date.now(),
      agents: r.agents.map(a => (a.status === 'running' ? { ...a, status: end === 'completed' ? 'completed' : 'stopped', endedAt: Date.now() } : a)),
    }))
    return out
  })

  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const out = await next(e)
    const id = String((e as unknown as { task_id?: string }).task_id ?? '')
    if (id) await patchRun($, r => r.taskId === id && !isSettled(r), r => ({ ...r, status: 'stopped', endedAt: Date.now() }))
    return out
  })

  // ── the pane ──────────────────────────────────────────────────────────
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, runs)
    const v = await read($, view)
    const allLogs = await read($, logs)
    await read($, tick)
    const now = Date.now()
    const W = Math.max(40, e.props.bodyColumns)
    const H = Math.max(20, e.props.scroll.bodyRows)
    const set = (fn: (x: View) => View) => () => update($, view, fn)

    if (list.length === 0) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text><Text bold>Factory</Text><Text dimColor> / no runs yet</Text></Text>
          <Text dimColor>Runs appear here when Claude starts a workflow or spawns subagents.</Text>
          <Box marginTop={1}>
            <Button key="demo" hotkey="d" variant="primary" onPress={() => answer($, 'demo')}>load a demo run</Button>
          </Box>
        </Box>
      )
    }

    const runIdx = Math.max(0, list.findIndex(r => r.id === v.runId))
    const run = list[v.runId ? runIdx : list.length - 1] as Run
    const statuses = run.phases.map((_, i) => phaseStatus(run, i))
    const stAt = (i: number): PhaseStatus => statuses[i] ?? 'pending'
    const totals = runTotals(run, now)
    const rows = flatten(run, v)
    const ci = Math.max(0, rows.findIndex(r => r.key === v.cursor))
    const cur = rows[ci]
    const curPhase = cur?.phase
    const curAgentLatest = cur?.kind === 'agent' ? cur.agent : undefined
    const attempts = curAgentLatest ? attemptsOf(run, curAgentLatest.index) : []
    const shownAttempt = curAgentLatest
      ? (v.attempt > 0 ? attempts.find(a => a.attempt === v.attempt) : undefined) ?? curAgentLatest
      : undefined
    const settled = statuses.filter(s => s !== 'pending' && s !== 'running' && s !== 'judgment').length
    const waiting = run.phases.filter((_, i) => stAt(i) === 'judgment')
    const running = run.agents.filter(a => a.status === 'running').length
    const statusColor = run.status === 'completed' ? ACCENT : run.status === 'failed' ? 'error' : run.status === 'stopped' ? 'warning' : 'suggestion'
    const isWide = W >= 110 && v.mode === 'tree'
    const treeW = isWide ? Math.min(66, Math.max(48, Math.floor(W * 0.42))) : W
    const sideW = isWide ? W - treeW - 1 : W

    const moveTo = (i: number) => set(x => ({ ...x, cursor: rows[Math.max(0, Math.min(rows.length - 1, i))]?.key ?? x.cursor, attempt: 0, back: 0, showWhy: false }))

    // ── header
    const segW = run.phases.length ? Math.max(1, Math.floor((W - run.phases.length) / run.phases.length)) : W
    const header = (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text>
            <Text bold>Factory</Text><Text dimColor> / </Text><Text bold color={ACCENT}>{run.name}</Text>
            <Text dimColor>   call {clip(run.toolUseId || run.id, 14)} · {clip(run.id, 26)} · depth 1/{run.maxDepth ?? 1}</Text>
          </Text>
          <Text dimColor>out tok <Text bold>{fmtTok(totals.outTokens)}</Text> · {fmtDur(totals.elapsed)}</Text>
        </Box>
        <Box flexDirection="row" justifyContent="space-between">
          <Text>
            <Text color={statusColor}>{run.status}</Text>
            <Text dimColor> · {totals.done}/{totals.total} agents · {fmtTok(totals.tokens)} tok · {run.kind}</Text>
            {run.error ? <Text color="error"> · {clip(run.error, 50)}</Text> : ''}
          </Text>
          <Text dimColor>{settled} of {run.phases.length} stages settled</Text>
        </Box>
        <Text>
          {run.phases.map((_, i) => (
            <Text color={COLOR[stAt(i)]} dimColor={stAt(i) === 'pending' || stAt(i) === 'skipped'}>
              {(stAt(i) === 'skipped' ? '╌' : '━').repeat(segW)}{i < run.phases.length - 1 ? ' ' : ''}
            </Text>
          ))}
        </Text>
        <Box flexDirection="row" justifyContent="space-between">
          <Text color={waiting.length ? 'warning' : running ? 'suggestion' : ACCENT}>
            {waiting.length
              ? `◆ ${waiting.map(p => p.title).join(', ')} waits on you`
              : running ? `● ${running} agent${running > 1 ? 's' : ''} running` : '✓ Nothing needs you'}
          </Text>
          <Text dimColor>{v.follow ? 'Following latest' : `Paused · ${v.back} back`}</Text>
        </Box>
        {list.length > 1 && (
          <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            <Text dimColor>runs</Text>
            {list.map((r, i) => (
              <Button key={`run-${i}`} plain onPress={set(x => ({ ...x, runId: r.id, cursor: 'p:0', attempt: 0, back: 0 }))}>
                <Text inverse={r === run} color={r.status === 'failed' ? 'error' : undefined}>
                  {` ${isSettled(r) ? GLYPH.completed : GLYPH.running} ${clip(r.name, 22)} `}
                </Text>
              </Button>
            ))}
          </Box>
        )}
      </Box>
    )

    // ── run tree
    const metaW = Math.min(30, Math.floor(treeW * 0.45))
    const tree = (
      <Box flexDirection="column" width={treeW}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>RUN TREE</Text>
          <Text dimColor>{v.filter === 'all' ? '' : `filter ${v.filter} · `}depth 1/{run.maxDepth ?? 1}</Text>
        </Box>
        {rows.map((row, i) => {
          const isCur = i === ci
          const bg = isCur ? CURSOR_BG : undefined
          if (row.kind === 'phase') {
            const st = stAt(row.pi)
            const p = row.phase
            const agents = agentsOf(run, p)
            const span = phaseSpan(run, p, now)
            const dur = span.start !== undefined ? fmtDur((span.end ?? now) - span.start) : ''
            const meta = p.gate
              ? (st === 'judgment' ? 'waiting on judgment' : st === 'completed' ? 'approved · apply' : 'gate')
              : agents.length
                ? `${agents.length} agent${agents.length > 1 ? 's' : ''} ${st === 'running' ? 'running' : st}  ${dur}`
                : st === 'skipped' ? 'skipped · runIf false' : p.slots.length ? `${p.slots.length} planned` : ''
            const open_ = !v.collapsed.includes(p.id)
            return (
              <Box key={`r-${row.key}`} flexDirection="row" justifyContent="space-between" backgroundColor={bg}>
                <Button key={`row-${i}`} plain onPress={moveTo(i)}>
                  <Text dimColor>{agents.length || (p.children ?? []).length ? (open_ ? '▾ ' : '▸ ') : '  '}</Text>
                  <Text color={COLOR[st]}>{GLYPH[st]} </Text>
                  <Text bold dimColor={st === 'skipped'} color={isCur ? ACCENT : undefined}>{String(row.pi + 1).padStart(2, '0')} {clip(p.title, treeW - metaW - 12)}</Text>
                  {p.isParallel ? <Text dimColor> ⫴</Text> : ''}
                  {p.runIf || p.conditions.length ? <Text color="warning"> ?</Text> : ''}
                </Button>
                <Text dimColor>{clip(meta, metaW)}</Text>
              </Box>
            )
          }
          const branch = row.last ? '  └ ' : '  ├ '
          if (row.kind === 'child') {
            return (
              <Box key={`r-${row.key}`} flexDirection="row" justifyContent="space-between" backgroundColor={bg}>
                <Button key={`row-${i}`} plain onPress={moveTo(i)}>
                  <Text dimColor>{branch}</Text>
                  <Text color="suggestion">{GLYPH.child} </Text>
                  <Text color={isCur ? ACCENT : undefined}>{clip(row.name, treeW - metaW - 8)}</Text>
                </Button>
                <Text dimColor>child wf · depth 2</Text>
              </Box>
            )
          }
          const a = row.agent
          const tries = attemptsOf(run, a.index).length
          return (
            <Box key={`r-${row.key}`} flexDirection="row" justifyContent="space-between" backgroundColor={bg}>
              <Button key={`row-${i}`} plain onPress={moveTo(i)}>
                <Text dimColor>{branch}</Text>
                <Text color={COLOR[a.status as PhaseStatus]}>{GLYPH[a.status as PhaseStatus] ?? '•'} </Text>
                <Text color={isCur ? ACCENT : undefined}>{clip(a.label, treeW - metaW - 10)}</Text>
                {tries > 1 ? <Text color="warning"> ↻{tries}</Text> : ''}
              </Button>
              <Text dimColor>{clip(`${shortModel(a.model)} · ${fmtTok(a.tokens)} · ${fmtDur((a.endedAt ?? now) - a.startedAt)}`, metaW)}</Text>
            </Box>
          )
        })}
      </Box>
    )

    // ── the side: an agent's transcript, or a phase's overview
    const TABS: { id: Tab; label: string }[] = [
      { id: 'full', label: 'Full transcript' },
      { id: 'messages', label: 'Messages' },
      { id: 'tools', label: 'Tools' },
      { id: 'judgments', label: 'Timeouts & judgments' },
    ]
    const judgmentsFor = (pred: (j: Judgment) => boolean) => (run.judgments ?? []).filter(pred)
    const room = Math.max(6, H - (isWide ? 14 : 14 + rows.length))

    const renderEntries = (entries: LogEntry[], w: number) => {
      const visible: LogEntry[] = []
      let used = 0
      const end = v.follow ? entries.length : Math.max(0, entries.length - v.back)
      for (let k = end - 1; k >= 0; k--) {
        const en = entries[k]!
        const cost = en.kind === 'result' ? Math.min(3, en.text.split('\n').length) : en.kind === 'thought' ? 2 : en.kind === 'prompt' ? Math.min(8, Math.ceil(en.text.length / Math.max(20, w - 4)) + 1) : Math.min(6, Math.ceil(en.text.length / Math.max(20, w - 4)) + 1)
        if (used + cost > room && visible.length > 0) break
        used += cost
        visible.unshift(en)
      }
      return visible.map(en => {
        if (en.kind === 'prompt') return <Box flexDirection="column" paddingLeft={1} marginBottom={1}><Text dimColor maxLines={8}>{en.text}</Text></Box>
        if (en.kind === 'thought') return <Text><Text color="claude">✦ </Text><Text italic dimColor>Thought </Text><Text dimColor maxLines={2}>{clip(oneLine(en.text), w * 2)}</Text></Text>
        if (en.kind === 'tool') return <Text><Text color={ACCENT}>✓ </Text><Text bold>{en.name === 'Bash' ? 'Execute' : en.name} </Text><Text maxLines={1}>{clip(en.text, w - 12)}</Text></Text>
        if (en.kind === 'result') return <Box paddingLeft={2}><Text dimColor={!en.isError} color={en.isError ? 'error' : undefined} maxLines={3}>⎿ {en.text}</Text></Box>
        if (en.kind === 'notice') return <Text color={en.isError ? 'error' : 'warning'} maxLines={3}>! {en.text}</Text>
        return <Text maxLines={6}>{en.text}</Text>
      })
    }

    const tabBar = (
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        {TABS.map((t, k) => (
          <Button key={`tab-${t.id}`} plain hotkey={String(k + 1)} onPress={set(x => ({ ...x, tab: t.id, back: 0 }))}>
            <Text inverse={v.tab === t.id} bold={v.tab === t.id} dimColor={v.tab !== t.id}>{` ${t.label} `}</Text>
          </Button>
        ))}
      </Box>
    )

    const why = (() => {
      if (!v.showWhy || !curPhase) return ''
      const st = stAt(cur!.pi)
      const lines: string[] = []
      if (cur?.kind === 'agent' && shownAttempt) {
        lines.push(`${shownAttempt.label} is ${shownAttempt.status}${shownAttempt.reason ? `: ${shownAttempt.reason}` : ''}.`)
        if (attempts.length > 1) lines.push(`${attempts.length} attempts: ${attempts.map(x => `#${x.attempt} ${x.status}`).join(', ')}.`)
        const slot = curPhase.slots.find(s => s.label === shownAttempt.label)
        if (slot?.runIf) lines.push(`It runs only if ${slot.runIf}.`)
      } else if (cur?.kind === 'child') {
        lines.push(`${cur.name} is a child workflow started from ${curPhase.title}; its agents are filed under this run.`)
      } else {
        lines.push(`${curPhase.title} is ${st}.`)
        if (curPhase.gate) lines.push(st === 'judgment' ? 'It is a judgment gate: it waits for a person to approve.' : 'It is a judgment gate; a person approved it.')
        if (st === 'skipped') lines.push(`Its condition was false: ${curPhase.runIf ?? curPhase.conditions.map(c => c.expr).join(' and ') ?? 'not met'}.`)
        else for (const c of curPhase.conditions) lines.push(`${c.kind === 'runIf' ? 'Runs if' : 'Guarded by'} ${c.expr}.`)
        if (st === 'pending') lines.push('No agent of it has started yet.')
      }
      for (const j of judgmentsFor(j => j.phaseId === curPhase.id && (cur?.kind !== 'agent' || j.agentIndex === curAgentLatest?.index)).slice(-3)) lines.push(`${fmtClock(j.at - run.startedAt)} ${j.kind}: ${j.text}`)
      return (
        <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1} marginBottom={1}>
          <Text bold color="warning">Why</Text>
          {lines.map(l => <Text>{l}</Text>)}
        </Box>
      )
    })()

    let side: JSX.Element | string = ''
    if (v.mode === 'tree' && cur) {
      const crumb = (
        <Text>
          <Text dimColor>{clip(run.name, 24)} / {clip(curPhase?.title, 20)}{cur.kind !== 'phase' ? ' / ' : ''}</Text>
          {cur.kind === 'agent' ? <Text dimColor>{clip(cur.agent.label, 30)}</Text> : cur.kind === 'child' ? <Text dimColor>{cur.name}</Text> : ''}
        </Text>
      )
      if (cur.kind === 'agent' && shownAttempt) {
        const a = shownAttempt
        const entries = a.agentId ? allLogs[a.agentId] ?? [] : []
        const filtered = v.tab === 'messages'
          ? entries.filter(x => x.kind === 'prompt' || x.kind === 'text')
          : v.tab === 'tools' ? entries.filter(x => x.kind === 'tool' || x.kind === 'result') : entries
        const js = judgmentsFor(j => j.agentIndex === a.index && j.phaseId === a.phaseId)
        const n = attempts.length
        const at = a.attempt
        side = (
          <Box flexDirection="column" width={sideW}>
            {crumb}
            <Text bold color={ACCENT}>{a.label}</Text>
            <Text dimColor>{a.model ?? 'model —'} · {fmtTok(a.tokens)} tok · {fmtDur((a.endedAt ?? now) - a.startedAt)}</Text>
            {tabBar}
            <Box flexDirection="row" columnGap={1}>
              <Button key="att-prev" hotkey="a" plain dimColor onPress={set(x => ({ ...x, attempt: Math.max(1, (x.attempt || at) - 1) }))}>◂</Button>
              <Text underline={n > 1}>attempt {at}/{n}</Text>
              <Button key="att-next" hotkey="s" plain dimColor onPress={set(x => ({ ...x, attempt: Math.min(n, (x.attempt || at) + 1) }))}>▸</Button>
            </Box>
            <Box marginTop={1} flexDirection="row" justifyContent="space-between">
              <Text>
                <Text color={ACCENT} bold>{clip(a.label, 30)} </Text>
                <Text color={COLOR[a.status as PhaseStatus]}>{GLYPH[a.status as PhaseStatus] ?? '•'} {a.status}</Text>
                <Text dimColor> · {fmtDur((a.endedAt ?? now) - a.startedAt)}{a.agentId ? ` · ${a.agentId}` : ''} · workflow · {entries.length} msgs</Text>
              </Text>
              <Text dimColor>transcript</Text>
            </Box>
            {why}
            {v.tab === 'judgments' ? (
              <Box flexDirection="column">
                {a.reason ? <Text color="warning">! {a.reason}</Text> : ''}
                {js.length === 0 && !a.reason && <Text dimColor>No timeouts, denials or judgments for this agent.</Text>}
                {js.map(j => (
                  <Text><Text dimColor>{fmtClock(j.at - run.startedAt)} </Text><Text color={j.kind === 'gate' || j.kind === 'retry' ? 'warning' : 'error'}>{pad(j.kind, 8)}</Text><Text> {j.text}</Text></Text>
                ))}
              </Box>
            ) : filtered.length === 0 ? (
              <Box flexDirection="column">
                {a.prompt ? <Text dimColor maxLines={6}>{a.prompt}</Text> : ''}
                <Text dimColor>{a.status === 'running' ? 'Waiting for the first rows…' : 'No transcript rows were seen for this agent.'}</Text>
                {a.report ? <Text maxLines={8}>{a.report}</Text> : ''}
              </Box>
            ) : (
              <Box flexDirection="column">{renderEntries(filtered, sideW)}</Box>
            )}
          </Box>
        )
      } else if (curPhase) {
        const st = stAt(cur.pi)
        const agents = agentsOf(run, curPhase)
        const js = judgmentsFor(j => j.phaseId === curPhase.id)
        const span = phaseSpan(run, curPhase, now)
        side = (
          <Box flexDirection="column" width={sideW}>
            {crumb}
            <Text bold color={ACCENT}>{cur.kind === 'child' ? cur.name : curPhase.title}</Text>
            <Text>
              <Text color={COLOR[st]}>{GLYPH[st]} {st}</Text>
              <Text dimColor> · phase {cur.pi + 1}/{run.phases.length}{curPhase.isParallel ? ' · parallel' : ''}{curPhase.gate ? ' · judgment gate' : ''}{span.start !== undefined ? ` · ${fmtDur((span.end ?? now) - span.start)}` : ''}</Text>
            </Text>
            {why}
            {curPhase.detail ? <Box marginTop={1}><Text maxLines={4}>{curPhase.detail}</Text></Box> : ''}
            {curPhase.runIf || curPhase.conditions.length || curPhase.slots.some(s => s.runIf) ? (
              <Box flexDirection="column" marginTop={1}>
                <Text bold>Conditions</Text>
                {curPhase.conditions.map(c => <Text><Text color="warning">{c.kind === 'runIf' ? 'runIf' : 'if   '}</Text> {c.expr}</Text>)}
                {curPhase.slots.filter(s => s.runIf).map(s => <Text><Text color="warning">runIf</Text><Text dimColor> {s.label}:</Text> {s.runIf}</Text>)}
              </Box>
            ) : ''}
            <Box flexDirection="column" marginTop={1}>
              <Text bold>Agents <Text dimColor>({agents.length} ran · {curPhase.slots.length} in script · {allAttemptsOf(run, curPhase).length} attempts)</Text></Text>
              {agents.length === 0 && <Text dimColor>{curPhase.gate ? 'A judgment gate: no agents.' : curPhase.slots.length ? curPhase.slots.map(s => s.label).join(' · ') : 'None.'}</Text>}
              {agents.map(a => (
                <Text>
                  <Text color={COLOR[a.status as PhaseStatus]}>{GLYPH[a.status as PhaseStatus] ?? '•'}</Text> {pad(clip(a.label, 30), 30)}
                  <Text dimColor> {shortModel(a.model)} · {fmtTok(a.tokens)} · {fmtDur((a.endedAt ?? now) - a.startedAt)}</Text>
                  {a.report ? <Text dimColor> · {clip(oneLine(a.report), Math.max(10, sideW - 62))}</Text> : ''}
                </Text>
              ))}
              {(curPhase.children ?? []).map(c => <Text><Text color="suggestion">{GLYPH.child}</Text> {c} <Text dimColor>child workflow</Text></Text>)}
            </Box>
            <Box flexDirection="column" marginTop={1}>
              <Text bold>Timeouts & judgments</Text>
              {js.length === 0 && <Text dimColor>None.</Text>}
              {js.map(j => (
                <Text><Text dimColor>{fmtClock(j.at - run.startedAt)} </Text><Text color={j.kind === 'gate' || j.kind === 'retry' ? 'warning' : 'error'}>{pad(j.kind, 8)}</Text> {j.text}</Text>
              ))}
            </Box>
          </Box>
        )
      }
    }

    // ── timeline
    const labelW = 20
    const barW = Math.max(10, W - labelW - 4)
    const t0 = run.startedAt
    const t1 = Math.max(t0 + 1000, run.endedAt ?? (isSettled(run) ? totals.elapsed + t0 : now))
    const col = (t: number) => Math.min(barW - 1, Math.max(0, Math.round(((t - t0) / (t1 - t0)) * (barW - 1))))
    const ticks = (() => {
      const n = Math.max(2, Math.floor(barW / 10))
      let row = ''
      for (let k = 0; k <= n; k++) {
        const c = Math.min(barW - 5, Math.round((k / n) * (barW - 1)))
        const label = fmtClock(((t1 - t0) * k) / n)
        if (c >= row.length) row = pad(row, c) + label
      }
      return row
    })()
    type Cell = { ch: string; color?: string }
    const paint = (cells: Cell[], start: number, end: number | undefined, ch: string, color?: string) => {
      const a = col(start)
      const b = Math.max(a, col(end ?? now))
      for (let x = a; x <= b; x++) cells[x] = { ch, color }
    }
    const runsOf = (cells: Cell[]) => {
      const out: Cell[] = []
      for (const c of cells) {
        const last = out[out.length - 1]
        if (last && last.color === c.color) last.ch += c.ch
        else out.push({ ...c })
      }
      return out.map(c => (c.color ? <Text color={c.color}>{c.ch}</Text> : <Text>{c.ch}</Text>))
    }
    let longest = { title: '', ms: 0 }
    const tlRows = run.phases.map((p, i) => {
      const st = stAt(i)
      const span = phaseSpan(run, p, now)
      if (span.start !== undefined && (span.end ?? now) - span.start > longest.ms) longest = { title: p.title, ms: (span.end ?? now) - span.start }
      const cells: Cell[] = Array.from({ length: barW }, () => ({ ch: ' ' }))
      if (p.gate && span.start === undefined) {
        const prev = run.phases.slice(0, i).map(q => phaseSpan(run, q, now).end).filter((x): x is number => x !== undefined)
        const nextStart = run.phases.slice(i + 1).map(q => phaseSpan(run, q, now).start).find(x => x !== undefined)
        const s = prev.length ? Math.max(...prev) : t0
        paint(cells, s, nextStart ?? (st === 'judgment' ? now : s), '▒', 'warning')
      } else {
        for (const a of allAttemptsOf(run, p)) {
          const failedTry = a.status === 'failed' || (a.status === 'stopped' && attemptsOf(run, a.index).length > a.attempt)
          paint(cells, a.startedAt, a.endedAt, a.status === 'running' ? '▓' : '█', failedTry ? 'error' : COLOR[a.status as PhaseStatus] ?? ACCENT)
        }
      }
      if (span.start === undefined && !p.gate) cells[0] = { ch: st === 'skipped' ? '~' : '○', color: 'subtle' }
      const isSel = curPhase?.id === p.id
      const lanes = isSel && p.isParallel ? allAttemptsOf(run, p) : []
      return (
        <Box flexDirection="column" key={`tl-${p.id}`}>
          <Button key={`tl-${i}`} plain hotkey={i < 9 ? String(i + 1) : undefined} onPress={set(x => ({ ...x, cursor: `p:${i}`, attempt: 0 }))}>
            <Text inverse={isSel} color={isSel ? ACCENT : undefined}>{pad(p.title, labelW - 3)}</Text>
            <Text> </Text>
            {runsOf(cells)}
          </Button>
          {lanes.map(a => {
            const lc: Cell[] = Array.from({ length: barW }, () => ({ ch: ' ' }))
            paint(lc, a.startedAt, a.endedAt, '▬', a.status === 'failed' ? 'error' : 'subtle')
            return (
              <Text>
                <Text dimColor>{pad(`  ¦ ${clip(a.label, labelW - (a.attempt > 1 ? 8 : 5))}${a.attempt > 1 ? ` #${a.attempt}` : ''}`, labelW)}</Text>
                {runsOf(lc)}
              </Text>
            )
          })}
        </Box>
      )
    })
    const timeline = (
      <Box flexDirection="column">
        <Text><Text bold>TIMELINE</Text><Text dimColor> {run.name} · root {clip(run.id, 24)} · one row per stage or child workflow</Text></Text>
        <Box overflowX="scroll" flexDirection="column">
          <Text dimColor>{pad('', labelW)}{ticks}</Text>
          {tlRows}
          {run.phases.flatMap(p => (p.children ?? []).map(c => (
            <Text><Text color="suggestion">{pad(`  ${GLYPH.child} ${c}`, labelW)}</Text><Text dimColor>child workflow of {p.title}</Text></Text>
          )))}
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text color={ACCENT}>█</Text><Text dimColor> ran  </Text>
            <Text color="error">█</Text><Text color={ACCENT}>█</Text><Text dimColor> failed attempt then retry  </Text>
            <Text color="warning">▒</Text><Text dimColor> waiting on judgment  </Text>
            <Text dimColor>~ skipped  ○ not started  ¦ parallel lane  {GLYPH.child} child wf</Text>
          </Text>
          {longest.ms > 0 && <Text><Text bold>Bottleneck</Text><Text dimColor>  {longest.title} ran {fmtDur(longest.ms)} — longest stage</Text></Text>}
        </Box>
      </Box>
    )

    // ── keys
    const help = v.showHelp && (
      <Box flexDirection="column" borderStyle="round" borderColor="subtle" paddingX={1}>
        <Text bold>Keys</Text>
        <Text dimColor>j/k move · e expand or collapse · click a row to select · 1-4 transcript tabs</Text>
        <Text dimColor>a/s previous/next attempt · w why · g follow latest · u/n scroll older/newer</Text>
        <Text dimColor>t tree/timeline · f filter · r next run · o open agent in the main view · x resume · b back</Text>
      </Box>
    )
    const curRow = rows[ci]
    const keys = (
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>✓ done  ● running  ◆ judgment  ▲ continued  ✗ failed  ~ skipped  ? unknown/conditional  {GLYPH.child} child wf  ⫴ parallel  ↻ retried</Text>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="k-down" hotkey="j" plain dimColor onPress={moveTo(ci + 1)}>down</Button>
          <Button key="k-up" hotkey="k" plain dimColor onPress={moveTo(ci - 1)}>up</Button>
          <Button key="k-exp" hotkey="e" plain dimColor onPress={set(x => {
            const id = curRow?.phase.id
            if (!id) return x
            const isOpen = !x.collapsed.includes(id)
            return { ...x, cursor: `p:${curRow!.pi}`, collapsed: isOpen ? [...x.collapsed, id] : x.collapsed.filter(c => c !== id) }
          })}>expand</Button>
          <Button key="k-back" hotkey="b" plain dimColor onPress={set(x => (x.showWhy || x.showHelp ? { ...x, showWhy: false, showHelp: false } : curRow && curRow.kind !== 'phase' ? { ...x, cursor: `p:${curRow.pi}`, attempt: 0 } : x))}>back</Button>
          <Button key="k-why" hotkey="w" plain dimColor onPress={set(x => ({ ...x, showWhy: !x.showWhy }))}>why</Button>
          <Button key="k-mode" hotkey="t" plain dimColor onPress={set(x => ({ ...x, mode: x.mode === 'tree' ? 'timeline' : 'tree' }))}>{v.mode === 'tree' ? 'timeline' : 'tree'}</Button>
          <Button key="k-follow" hotkey="g" plain dimColor onPress={set(x => ({ ...x, follow: !x.follow, back: 0 }))}>{v.follow ? 'pause' : 'follow'}</Button>
          <Button key="k-older" hotkey="u" plain dimColor onPress={set(x => ({ ...x, follow: false, back: x.back + 5 }))}>older</Button>
          <Button key="k-newer" hotkey="n" plain dimColor onPress={set(x => (x.back <= 5 ? { ...x, back: 0, follow: true } : { ...x, back: x.back - 5 }))}>newer</Button>
          <Button key="k-filter" hotkey="f" plain dimColor onPress={set(x => ({ ...x, filter: x.filter === 'all' ? 'running' : x.filter === 'running' ? 'failed' : 'all' }))}>filter</Button>
          <Button key="k-open" hotkey="o" plain dimColor onPress={() => openAgent($, shownAttempt)}>open</Button>
          <Button key="k-resume" hotkey="x" plain dimColor onPress={() => resume($, run)}>resume</Button>
          {list.length > 1 && (
            <Button key="k-run" hotkey="r" plain dimColor onPress={set(x => ({ ...x, runId: list[(runIdx + 1) % list.length]!.id, cursor: 'p:0', attempt: 0 }))}>runs</Button>
          )}
          <Button key="k-help" hotkey="h" plain dimColor onPress={set(x => ({ ...x, showHelp: !x.showHelp }))}>help</Button>
        </Box>
      </Box>
    )

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          <Text bold color={ACCENT}>{run.name}</Text>
          <Text dimColor>{run.status} · {totals.done}/{totals.total} agents · {fmtDur(totals.elapsed)}</Text>
          <Text>{run.phases.map((_, i) => <Text color={COLOR[stAt(i)]}>{GLYPH[stAt(i)]}</Text>)}</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {header}
        <Box marginTop={1} flexDirection={isWide ? 'row' : 'column'} columnGap={3}>
          {v.mode === 'tree' ? tree : timeline}
          {v.mode === 'tree' ? (isWide ? side : <Box marginTop={1} flexDirection="column">{side}</Box>) : ''}
        </Box>
        {help || ''}
        {keys}
      </Box>
    )
  })
}
