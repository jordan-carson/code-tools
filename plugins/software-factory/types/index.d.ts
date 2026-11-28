export type AgentStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped' | 'skipped'

/** An agent() call site found in the script, before anything runs. */
export type AgentSlot = { label: string; runIf?: string }

/** A conditional the script or meta attaches to a phase. */
export type Condition = { kind: 'if' | 'runIf'; expr: string }

export type Phase = {
  id: string
  title: string
  detail?: string
  /** meta's `runIf`, or one found on the phase() call: the phase may skip. */
  runIf?: string
  conditions: Condition[]
  isParallel: boolean
  /** A judgment gate (meta `gate: true`): a pause for a person, no agents. */
  gate?: boolean
  slots: AgentSlot[]
}

export type AgentRun = {
  index: number
  agentId?: string
  label: string
  phaseId: string
  model?: string
  status: AgentStatus
  startedAt: number
  endedAt?: number
  tokens?: number
  prompt?: string
  report?: string
}

export type Run = {
  /** The workflow id: the engine's runId (`wf_…`) once known, else the call id. */
  id: string
  toolUseId: string
  /** The background task id the Workflow tool answered, for its notification. */
  taskId?: string
  scriptPath?: string
  name: string
  description?: string
  kind: 'workflow' | 'subagents' | 'demo'
  status: 'launching' | 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  endedAt?: number
  phases: Phase[]
  agents: AgentRun[]
  error?: string
}

export type View = {
  runId?: string
  phase: number
  agent: number
  mode: 'tree' | 'timeline'
  filter: 'all' | 'running' | 'failed'
  showHelp: boolean
}

export type Tick = number

declare module 'claude-code' {
  interface PluginState {
    'software-factory': { runs: Shaped<Run[]>; view: Shaped<View>; tick: Tick }
  }
}
