import { expect, test } from 'claude-code/testing'

import { readScript } from './parse'

const SCRIPT = `export const meta = {
  name: 'ship-feature',
  description: 'Plan, build, review, maybe repair',
  phases: [
    { title: 'Plan', detail: 'scope it' },
    'Build',
    { title: 'Approve', gate: true },
    { title: 'Review', parallel: true },
    { title: 'Repair', runIf: 'review.findings > 0' },
  ],
}
await phase('Plan', async () => { await agent('plan it', { label: 'planner' }) })
await phase('Build', async () => {
  await parallel([agent('a', { label: 'build-api' }), agent('b', { label: 'build-ui', runIf: 'args.ui' })])
})
await phase('Review', async () => {
  await parallel([agent('r1', { label: 'review-accuracy' }), agent('r2', { label: 'review-style' })])
})
if (findings.length > 0) await phase('Repair', async () => { await agent('fix', { label: 'repair' }) })
`

test('reads meta, phases, agents, parallel and conditions from a script', () => {
  const meta = readScript(SCRIPT)
  expect(meta.name).toBe('ship-feature')
  expect(meta.phases.map(p => p.title)).toEqual(['Plan', 'Build', 'Approve', 'Review', 'Repair'])
  const [plan, build, approve, review, repair] = meta.phases
  expect(plan?.slots.map(s => s.label)).toEqual(['planner'])
  expect(build?.isParallel).toBe(true)
  expect(build?.slots[1]?.runIf).toBe('args.ui')
  expect(approve?.gate).toBe(true)
  expect(review?.slots).toHaveLength(2)
  expect(repair?.runIf).toBe('review.findings > 0')
  expect(repair?.conditions.map(c => c.kind)).toEqual(['runIf', 'if'])
})

const PANE = {
  plugin: 'software-factory',
  component: 'Pane',
  requestId: 'software-factory',
  props: {
    title: 'Software Factory',
    isFocused: true,
    bodyColumns: 120,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('the demo run draws its tree, timeline and keys on every surface', async ($, on) => {
  on('command.register', () => ({ value: { command: 'factory' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'factory', args: 'demo' } as never)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /sync-harness-docs/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /RUN TREE/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /runIf/ }))).toBeDefined()
    await ui.press({ key: 'k-mode' })
    expect((await ui.find({ type: 'Text', text: /Bottleneck/ }))?.text).toMatch(/Audit/)
    await ui.press({ key: 'k-mode' })
    await ui.press({ key: 'phase-1' })
    expect((await ui.find({ type: 'Text', text: /audit-workflows/ }))).toBeDefined()
    await ui.unmount()
  }
})

test('a Workflow call and its agents fill the run live', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.call', () => ({
    result: { status: 'async_launched', taskId: 'task-1', runId: 'wf_abc', workflowName: 'ship-feature' },
  }))
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'agent-1' }))
  on('agent.report', () => ({ consumed: 'kept' }))

  await $.tool.call({ tool: 'Workflow', script: SCRIPT })
  await $.agent.spawn({
    prompt: 'plan it', description: '', subagentType: 'general-purpose', parentModel: 'x',
    background: true, fork: false, tool_use_id: '', provider: { plugin: 'engine', tier: 'core' },
    workflow: { runId: 'wf_abc', agentIndex: 1 },
  } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /ship-feature/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /1 agent running/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /planner/ }))).toBeDefined()
  await ui.unmount()
})
