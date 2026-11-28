import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRun, Run, View } from '../types'
import { readScript } from './parse'
import {
  COLOR, GLYPH, agentsOf, demoRun, fmtClock, fmtDur, fmtTok, isSettled,
  phaseForAgent, phaseSpan, phaseStatus, runTotals,
} from './model'
import type { PhaseStatus } from './model'

const PANE = 'software-factory'
const TITLE = 'Software Factory'
const ACCENT = '#b8e62e'

const runs = atom({ plugin: 'software-factory', key: 'runs' } as const, [] as Run[], { shape: 'runs-1' })
const view = atom(
  { plugin: 'software-factory', key: 'view' } as const,
  { phase: 0, agent: -1, mode: 'tree', filter: 'all', showHelp: false } as View,
  { shape: 'view-1' },
)
const tick = atom({ plugin: 'software-factory', key: 'tick' } as const, 0)

type $ = EngineInterface

function open($: $, focus = false) {
  return $.ui.open({ id: PANE, title: TITLE, columns: 116, ...(focus ? { focus: true } : {}) })
}

function patchRun($: $, match: (r: Run) => boolean, fn: (r: Run) => Run) {
  return update($, runs, list => list.map(r => (match(r) ? fn(r) : r)))
}

function patchAgent($: $, agentId: string, fn: (a: AgentRun) => AgentRun) {
  return update($, runs, list =>
    list.map(r =>
      r.agents.some(a => a.agentId === agentId)
        ? settle({ ...r, agents: r.agents.map(a => (a.agentId === agentId ? fn(a) : a)) })
        : r,
    ),
  )
}

/** An ad-hoc subagent batch ends once its last agent ends. */
function settle(r: Run): Run {
  if (r.kind !== 'subagents') return r
  const running = r.agents.some(a => a.status === 'running')
  if (running) return { ...r, status: 'running', endedAt: undefined }
  const end = Math.max(...r.agents.map(a => a.endedAt ?? 0))
  return { ...r, status: r.agents.some(a => a.status === 'failed') ? 'failed' : 'completed', endedAt: end }
}

const clip = (s: string | undefined, n: number) =>
  !s ? '' : s.length > n ? `${s.slice(0, n - 1)}…` : s
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length))

async function answer($: $, args: string) {
  const word = args.trim().toLowerCase()
  if (word === 'demo') {
    const run = demoRun(Date.now())
    await update($, runs, list => [...list.filter(r => r.id !== run.id), run])
    await update($, view, v => ({ ...v, runId: run.id, phase: 6, agent: 0 }))
  } else if (word === 'clear') {
    await update($, runs, () => [])
    await update($, view, v => ({ ...v, runId: undefined, phase: 0, agent: -1 }))
  } else if (word === 'timeline' || word === 'tree') {
    await update($, view, v => ({ ...v, mode: word as View['mode'] }))
  }
  await open($, true)
  const n = (await read($, runs)).length
  return {
    text:
      word === 'clear'
        ? 'Software Factory: cleared.'
        : `Software Factory opened · ${n} run${n === 1 ? '' : 's'} · j/k phases · h/l agents · t timeline · r runs`,
  }
}

export const register: Register = on => {
  // ── lifecycle ──────────────────────────────────────────────────────────
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'factory',
      description: 'Software Factory: workflow runs as phases, agents and a timeline',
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

  // ── workflow runs ──────────────────────────────────────────────────────
  on('tool.call', { tool: 'Workflow' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    let script = e.script ?? ''
    if (!script && e.scriptPath) {
      script = await $.fs.read(e.scriptPath).then(r => (typeof r === 'string' ? r : ''), () => '')
    }
    const meta = readScript(script)
    const now = Date.now()
    const run: Run = {
      id: e.tool_use_id,
      toolUseId: e.tool_use_id,
      name: meta.name ?? e.name ?? 'workflow',
      description: meta.description,
      kind: 'workflow',
      status: 'launching',
      startedAt: now,
      phases: meta.phases,
      agents: [],
    }
    if (e.resumeFromRunId) {
      // A resume keeps the run's id: carry the earlier agents on.
      await update($, runs, list => list.filter(r => r.id !== e.resumeFromRunId || (run.agents = r.agents, false)))
    }
    await update($, runs, list => [...list, run].slice(-20))
    await update($, view, v => ({ ...v, runId: run.id, phase: 0, agent: -1 }))
    void open($)
    const ran = await next(e)
    const out = (ran as { result?: Record<string, unknown> }).result
    const failed = !out || (ran as { isError?: boolean }).isError || out.error
    await patchRun($, r => r.toolUseId === e.tool_use_id, r => ({
      ...r,
      id: typeof out?.runId === 'string' ? out.runId : r.id,
      taskId: typeof out?.taskId === 'string' ? out.taskId : undefined,
      scriptPath: typeof out?.scriptPath === 'string' ? out.scriptPath : undefined,
      name: typeof out?.workflowName === 'string' ? out.workflowName : r.name,
      status: failed ? 'failed' : 'running',
      error: typeof out?.error === 'string' ? out.error : undefined,
      endedAt: failed ? Date.now() : undefined,
    }))
    await update($, view, v => (v.runId === e.tool_use_id && typeof out?.runId === 'string' ? { ...v, runId: out.runId } : v))
    // A named or path script is persisted: read its phases if the input had none.
    if (!script && typeof out?.scriptPath === 'string') {
      const text = await $.fs.read(out.scriptPath).then(r => (typeof r === 'string' ? r : ''), () => '')
      const later = readScript(text)
      if (later.phases.length) await patchRun($, r => r.toolUseId === e.tool_use_id, r => ({ ...r, phases: later.phases, description: later.description }))
    }
    return ran
  })

  on('agent.spawn', async ($, e, next) => {
    const isAdHoc = !e.workflow && !e.fork && !e.isTeammate && !e.resume && !e.parentAgentId && e.tool_use_id
    if (!e.workflow && !isAdHoc) return next(e)
    const now = Date.now()
    const ran = await next(e)
    if (ran.deny !== undefined) return ran

    if (e.workflow) {
      const wf = e.workflow
      await update($, runs, list => {
        let hit = list.find(r => r.id === wf.runId) ?? list.find(r => r.toolUseId === e.tool_use_id && e.tool_use_id !== '')
        if (!hit) {
          hit = { id: wf.runId, toolUseId: e.tool_use_id, name: 'workflow', kind: 'workflow', status: 'running', startedAt: now, phases: [], agents: [] }
          list = [...list, hit]
        }
        return list.map(r => {
          if (r !== hit) return r
          const at = phaseForAgent(r, wf.agentIndex)
          const phases = r.phases.length || at.phaseId !== 'main' ? r.phases : [{ id: 'main', title: 'Main', conditions: [], isParallel: false, slots: [] }]
          const agent: AgentRun = {
            index: wf.agentIndex,
            agentId: ran.agentId,
            label: at.label ?? clip(e.description || e.name, 40) ?? `agent-${wf.agentIndex}`,
            phaseId: at.phaseId,
            model: ran.model,
            status: 'running',
            startedAt: now,
            prompt: clip(e.prompt, 600),
          }
          return { ...r, id: wf.runId || r.id, status: 'running', phases, agents: [...r.agents.filter(a => a.index !== wf.agentIndex), agent] }
        })
      })
      return ran
    }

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
          index: r.agents.length + 1,
          agentId: ran.agentId,
          label: clip(e.description || e.subagentType, 40),
          phaseId: phase.id,
          model: ran.model,
          status: 'running',
          startedAt: now,
          prompt: clip(e.prompt, 600),
        }
        const parallel = r.agents.filter(a => a.phaseId === phase.id).length > 0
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
    await patchAgent($, e.agentId, a => ({ ...a, status: e.status, endedAt: a.endedAt ?? Date.now(), report: clip(e.text, 800) }))
    return out
  })

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (!e.agentId) return out
    const u = (e.usage ?? {}) as Record<string, unknown>
    const t = (Number(u.output_tokens) || 0) + (Number(u.input_tokens) || 0)
    await patchAgent($, e.agentId, a => ({
      ...a,
      tokens: (a.tokens ?? 0) + t,
      model: a.model ?? (typeof u.model === 'string' ? u.model : undefined),
      ...(e.isAborted ? { status: 'stopped' as const, endedAt: a.endedAt ?? Date.now() } : {}),
    }))
    return out
  })

  // A workflow's end reaches main as a task notification.
  on('session.append', async ($, e, next) => {
    const out = await next(e)
    const body = JSON.stringify(e.message.content ?? '')
    if (!body.includes('task-notification') && !body.includes('<task-id>')) return out
    const id = /<task-id>([^<]+)<\/task-id>/.exec(body)?.[1]
    const status = /<status>([^<]+)<\/status>/.exec(body)?.[1]
    if (!id || !status) return out
    const next_: Run['status'] = /complet/.test(status) ? 'completed' : /fail|error/.test(status) ? 'failed' : /stop|kill|cancel/.test(status) ? 'stopped' : 'running'
    if (next_ === 'running') return out
    await patchRun($, r => r.taskId === id, r => ({
      ...r,
      status: next_,
      endedAt: Date.now(),
      agents: r.agents.map(a => (a.status === 'running' ? { ...a, status: next_ === 'completed' ? 'completed' : 'stopped', endedAt: Date.now() } : a)),
    }))
    return out
  })

  // TaskStop on a workflow's task marks the run stopped.
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const out = await next(e)
    const id = String((e as unknown as { task_id?: string; shell_id?: string }).task_id ?? '')
    if (id) await patchRun($, r => r.taskId === id && !isSettled(r), r => ({ ...r, status: 'stopped', endedAt: Date.now() }))
    return out
  })

  // ── the pane ───────────────────────────────────────────────────────────
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, runs)
    const v = await read($, view)
    await read($, tick)
    const now = Date.now()
    const W = Math.max(40, e.props.bodyColumns)

    const set = (fn: (v: View) => View) => () => update($, view, fn)

    if (list.length === 0) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text bold color={ACCENT}>Factory</Text>
          <Text dimColor>No workflow runs yet.</Text>
          <Text dimColor>Start one with the Workflow tool, spawn subagents, or load a sample:</Text>
          <Box marginTop={1}>
            <Button key="demo" hotkey="d" variant="primary" onPress={() => answer($, 'demo')}>load demo run</Button>
          </Box>
        </Box>
      )
    }

    const runIdx = Math.max(0, list.findIndex(r => r.id === v.runId))
    const run = list[v.runId ? runIdx : list.length - 1] as Run
    const pi = Math.min(Math.max(0, v.phase), Math.max(0, run.phases.length - 1))
    const statuses = run.phases.map((_, i) => phaseStatus(run, i))
    const stAt = (i: number): PhaseStatus => statuses[i] ?? 'pending'
    const phase = run.phases[pi]
    const phaseAgents = phase ? agentsOf(run, phase).filter(a =>
      v.filter === 'all' ? true : v.filter === 'running' ? a.status === 'running' : a.status === 'failed' || a.status === 'stopped') : []
    const ai = Math.min(v.agent, phaseAgents.length - 1)
    const agent = ai >= 0 ? phaseAgents[ai] : undefined
    const totals = runTotals(run, now)
    const waiting = statuses.filter(s => s === 'judgment').length
    const running = run.agents.filter(a => a.status === 'running').length

    const statusColor = run.status === 'completed' ? ACCENT : run.status === 'failed' ? 'error' : run.status === 'stopped' ? 'warning' : 'suggestion'

    // ── header
    const segW = run.phases.length ? Math.max(1, Math.floor((W - run.phases.length) / run.phases.length)) : W
    const header = (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text>
            <Text bold>Factory</Text><Text dimColor> / </Text><Text bold color={ACCENT}>{run.name}</Text>
            <Text dimColor>  {clip(run.id, 28)}</Text>
          </Text>
          <Text dimColor>{fmtTok(totals.tokens)} tok · {fmtDur(totals.elapsed)}</Text>
        </Box>
        <Text>
          <Text color={statusColor}>{run.status}</Text>
          <Text dimColor> · {totals.done}/{totals.total} agents · {run.phases.length} phases · {run.kind}</Text>
          {run.error ? <Text color="error"> · {clip(run.error, 40)}</Text> : ''}
        </Text>
        <Text>
          {run.phases.map((_, i) => (
            <Text color={COLOR[stAt(i)]} dimColor={stAt(i) === 'pending' || stAt(i) === 'skipped'}>
              {(stAt(i) === 'skipped' ? '╌' : '━').repeat(segW)}{i < run.phases.length - 1 ? ' ' : ''}
            </Text>
          ))}
        </Text>
        <Text color={waiting ? 'warning' : running ? 'suggestion' : ACCENT}>
          {waiting ? `◆ ${waiting} phase${waiting > 1 ? 's' : ''} wait on judgment` : running ? `● ${running} agent${running > 1 ? 's' : ''} running` : '✓ Nothing needs you'}
        </Text>
      </Box>
    )

    // ── run tabs
    const tabs = list.length > 1 && (
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text dimColor>runs</Text>
        {list.map((r, i) => (
          <Button key={`run-${i}`} plain onPress={set(x => ({ ...x, runId: r.id, phase: 0, agent: -1 }))}>
            <Text inverse={r === run} color={r.status === 'failed' ? 'error' : undefined}>
              {` ${isSettled(r) ? GLYPH.completed : GLYPH.running} ${clip(r.name, 22)} `}
            </Text>
          </Button>
        ))}
      </Box>
    )

    // ── run tree
    const treeW = W >= 100 ? Math.min(58, Math.floor(W * 0.5)) : W
    const metaW = 22
    const tree = (
      <Box flexDirection="column" width={treeW}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>RUN TREE</Text>
          <Text dimColor>filter {v.filter}</Text>
        </Box>
        {run.phases.map((p, i) => {
          const st = stAt(i)
          const agents = agentsOf(run, p)
          const isSel = i === pi
          const span = phaseSpan(run, p, now)
          const metaText = p.gate
            ? (st === 'judgment' ? 'waiting on judgment' : st === 'completed' ? 'approved' : 'gate')
            : agents.length
              ? `${agents.length} agent${agents.length > 1 ? 's' : ''} ${st === 'running' ? 'running' : st}  ${fmtDur(span.start !== undefined ? (span.end ?? now) - span.start : undefined)}`
              : st === 'skipped' ? 'skipped · runIf false' : p.slots.length ? `${p.slots.length} planned` : ''
          const shown = isSel ? phaseAgents : []
          return (
            <Box flexDirection="column" key={`p-${p.id}`}>
              <Box flexDirection="row" justifyContent="space-between">
                <Button key={`phase-${i}`} plain hotkey={i < 9 ? String(i + 1) : undefined} onPress={set(x => ({ ...x, phase: i, agent: x.phase === i ? x.agent : -1 }))}>
                  <Text color={isSel ? ACCENT : undefined}>{isSel ? '▾' : '▸'} </Text>
                  <Text color={COLOR[st]}>{GLYPH[st]} </Text>
                  <Text bold={isSel} inverse={isSel && ai < 0} dimColor={st === 'skipped'}>{clip(p.title, treeW - metaW - 12)}</Text>
                  {p.isParallel ? <Text dimColor> ⫴</Text> : ''}
                  {p.runIf || p.conditions.length ? <Text color="warning"> ?</Text> : ''}
                </Button>
                <Text dimColor>{clip(metaText, metaW + 4)}</Text>
              </Box>
              {shown.map((a, j) => (
                <Box flexDirection="row" justifyContent="space-between" key={`a-${a.index}`}>
                  <Button key={`agent-${i}-${j}`} plain onPress={set(x => ({ ...x, phase: i, agent: j }))}>
                    <Text dimColor>{j === shown.length - 1 ? '  └ ' : '  ├ '}</Text>
                    <Text color={COLOR[a.status as PhaseStatus] ?? undefined}>{GLYPH[a.status as PhaseStatus] ?? '•'} </Text>
                    <Text inverse={j === ai}>{clip(a.label, treeW - metaW - 10)}</Text>
                  </Button>
                  <Text dimColor>{clip(`${(a.model ?? '').replace(/^claude-/, '')} · ${fmtTok(a.tokens)} · ${fmtDur((a.endedAt ?? now) - a.startedAt)}`, metaW + 4)}</Text>
                </Box>
              ))}
              {isSel && shown.length === 0 && p.slots.length > 0 && agents.length === 0 && (
                <Text dimColor>    {p.slots.map(s => s.label).join(' · ')}</Text>
              )}
            </Box>
          )
        })}
      </Box>
    )

    // ── detail
    const detailW = W >= 100 ? W - treeW - 2 : W
    const detail = phase && (
      <Box flexDirection="column" width={detailW} borderStyle="single" borderColor="subtle" paddingX={1}>
        <Text>
          <Text dimColor>{clip(run.name, 20)} / </Text><Text bold color={ACCENT}>{phase.title}</Text>
          {agent ? <Text dimColor> / {agent.label}</Text> : ''}
        </Text>
        {agent ? (
          <Box flexDirection="column">
            <Text>
              <Text color={COLOR[agent.status as PhaseStatus] ?? undefined}>{GLYPH[agent.status as PhaseStatus] ?? '•'} {agent.status}</Text>
              <Text dimColor> · {agent.model ?? 'model —'} · {fmtTok(agent.tokens)} tok · {fmtDur((agent.endedAt ?? now) - agent.startedAt)}</Text>
            </Text>
            <Text dimColor>agent #{agent.index}{agent.agentId ? ` · ${agent.agentId}` : ''}</Text>
            {agent.prompt ? <Box flexDirection="column" marginTop={1}><Text bold>Prompt</Text><Text maxLines={6}>{agent.prompt}</Text></Box> : ''}
            {agent.report ? <Box flexDirection="column" marginTop={1}><Text bold>Report</Text><Text maxLines={10}>{agent.report}</Text></Box> : ''}
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text>
              <Text color={COLOR[stAt(pi)]}>{GLYPH[stAt(pi)]} {stAt(pi)}</Text>
              <Text dimColor> · phase {pi + 1}/{run.phases.length}{phase.isParallel ? ' · parallel' : ''}{phase.gate ? ' · gate' : ''}</Text>
            </Text>
            {phase.detail ? <Text maxLines={4}>{phase.detail}</Text> : ''}
            {phase.runIf || phase.conditions.length || phase.slots.some(s => s.runIf) ? (
              <Box flexDirection="column" marginTop={1}>
                <Text bold>Conditions</Text>
                {phase.conditions.map(c => (
                  <Text><Text color="warning">{c.kind === 'runIf' ? 'runIf' : 'if   '}</Text><Text> {c.expr}</Text></Text>
                ))}
                {phase.slots.filter(s => s.runIf).map(s => (
                  <Text><Text color="warning">runIf</Text><Text dimColor> {s.label}:</Text><Text> {s.runIf}</Text></Text>
                ))}
              </Box>
            ) : ''}
            <Box flexDirection="column" marginTop={1}>
              <Text bold>Agents <Text dimColor>({agentsOf(run, phase).length} ran · {phase.slots.length} in script)</Text></Text>
              {phaseAgents.length === 0 && <Text dimColor>{phase.gate ? 'A judgment gate: no agents.' : 'None yet.'}</Text>}
              {phaseAgents.slice(0, 8).map(a => (
                <Text><Text color={COLOR[a.status as PhaseStatus]}>{GLYPH[a.status as PhaseStatus] ?? '•'}</Text> {clip(a.label, detailW - 6)}</Text>
              ))}
            </Box>
          </Box>
        )}
      </Box>
    )

    // ── timeline
    const labelW = 18
    const barW = Math.max(10, W - labelW - 9)
    const t0 = run.startedAt
    const t1 = Math.max(t0 + 1000, run.endedAt ?? (isSettled(run) ? totals.elapsed + t0 : now))
    const col = (t: number) => Math.min(barW - 1, Math.max(0, Math.round(((t - t0) / (t1 - t0)) * (barW - 1))))
    const ticks = (() => {
      const n = Math.max(2, Math.floor(barW / 9))
      let row = ''
      for (let k = 0; k <= n; k++) {
        const c = Math.round((k / n) * (barW - 1))
        const label = fmtClock(((t1 - t0) * k) / n)
        if (c >= row.length) row = pad(row, c) + label
      }
      return row.slice(0, barW + 4)
    })()
    const bar = (start: number | undefined, end: number | undefined, ch: string) => {
      if (start === undefined) return { before: '', body: '', after: '' }
      const a = col(start)
      const b = Math.max(a, col(end ?? now))
      return { before: ' '.repeat(a), body: ch.repeat(b - a + 1), after: '' }
    }
    let longest = { title: '', ms: 0 }
    const timeline = (
      <Box flexDirection="column">
        <Text>
          <Text bold>TIMELINE</Text><Text dimColor> {run.name} · {clip(run.id, 24)} · one row per phase</Text>
        </Text>
        <Box overflowX="scroll" flexDirection="column">
          <Text dimColor>{pad('', labelW)} {ticks}</Text>
          {run.phases.map((p, i) => {
            const st = stAt(i)
            const span = phaseSpan(run, p, now)
            if (span.start !== undefined && (span.end ?? now) - span.start > longest.ms) longest = { title: p.title, ms: (span.end ?? now) - span.start }
            const ch = st === 'running' ? '▓' : '█'
            const b = p.gate && span.start === undefined
              ? (() => {
                  const prev = run.phases.slice(0, i).map(q => phaseSpan(run, q, now).end).filter((x): x is number => x !== undefined)
                  const nextStart = run.phases.slice(i + 1).map(q => phaseSpan(run, q, now).start).find(x => x !== undefined)
                  const s = prev.length ? Math.max(...prev) : t0
                  return bar(s, nextStart ?? (st === 'judgment' ? now : s), '▒')
                })()
              : bar(span.start, span.end, ch)
            const isSel = i === pi
            const lanes = isSel && p.isParallel ? agentsOf(run, p) : []
            return (
              <Box flexDirection="column" key={`tl-${p.id}`}>
                <Button key={`tl-${i}`} plain hotkey={i < 9 ? String(i + 1) : undefined} onPress={set(x => ({ ...x, phase: i, agent: -1 }))}>
                  <Text inverse={isSel} color={isSel ? ACCENT : undefined}>{pad(p.title, labelW - 3)}</Text>
                  <Text> </Text>
                  <Text>{b.before}</Text>
                  <Text color={p.gate ? 'warning' : COLOR[st]}>{b.body || (st === 'skipped' ? '~' : '○')}</Text>
                </Button>
                {lanes.map(a => {
                  const lb = bar(a.startedAt, a.endedAt, '▬')
                  return (
                    <Text>
                      <Text dimColor>{pad(`   ¦ ${a.label}`, labelW)} </Text>
                      <Text>{lb.before}</Text>
                      <Text color={COLOR[a.status as PhaseStatus]} dimColor>{lb.body}</Text>
                    </Text>
                  )
                })}
              </Box>
            )
          })}
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text color={ACCENT}>█</Text><Text dimColor> ran  </Text>
            <Text color="suggestion">▓</Text><Text dimColor> running  </Text>
            <Text color="warning">▒</Text><Text dimColor> judgment  </Text>
            <Text dimColor>~ skipped (runIf)  ○ not started  ¦ parallel lane</Text>
          </Text>
          {longest.ms > 0 && <Text><Text bold>Bottleneck</Text><Text dimColor> {longest.title} ran {fmtDur(longest.ms)}, the longest phase</Text></Text>}
        </Box>
      </Box>
    )

    // ── keys
    const moveAgent = (d: number) => set(x => {
      const p = run.phases[Math.min(x.phase, run.phases.length - 1)]
      const n = p ? agentsOf(run, p).length : 0
      return { ...x, agent: n === 0 ? -1 : Math.max(-1, Math.min(n - 1, x.agent + d)) }
    })
    const keys = (
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>✓ done  ● running  ◆ judgment  ~ skipped  ✗ failed  ⫴ parallel  ? conditional</Text>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="k-down" hotkey="j" plain dimColor onPress={set(x => ({ ...x, phase: Math.min(run.phases.length - 1, x.phase + 1), agent: -1 }))}>down</Button>
          <Button key="k-up" hotkey="k" plain dimColor onPress={set(x => ({ ...x, phase: Math.max(0, x.phase - 1), agent: -1 }))}>up</Button>
          <Button key="k-in" hotkey="l" plain dimColor onPress={moveAgent(1)}>agent</Button>
          <Button key="k-out" hotkey="h" plain dimColor onPress={moveAgent(-1)}>back</Button>
          <Button key="k-mode" hotkey="t" plain dimColor onPress={set(x => ({ ...x, mode: x.mode === 'tree' ? 'timeline' : 'tree' }))}>{v.mode === 'tree' ? 'timeline' : 'tree'}</Button>
          <Button key="k-filter" hotkey="f" plain dimColor onPress={set(x => ({ ...x, agent: -1, filter: x.filter === 'all' ? 'running' : x.filter === 'running' ? 'failed' : 'all' }))}>filter</Button>
          {list.length > 1 && (
            <Button key="k-run" hotkey="r" plain dimColor onPress={set(x => ({ ...x, runId: list[(runIdx + 1) % list.length]!.id, phase: 0, agent: -1 }))}>next run</Button>
          )}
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
        {tabs || ''}
        <Box marginTop={1} flexDirection={W >= 100 && v.mode === 'tree' ? 'row' : 'column'} columnGap={2}>
          {v.mode === 'tree' ? tree : timeline}
          {v.mode === 'tree' ? detail : ''}
        </Box>
        {keys}
      </Box>
    )
  })
}
