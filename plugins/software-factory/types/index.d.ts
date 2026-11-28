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
  /** Child workflows the phase starts with `workflow('name', …)`. */
  children?: string[]
}

export type AgentRun = {
  index: number
  /** 1 for the first try; a re-spawn of the same agent() index is the next. */
  attempt: number
  agentId?: string
  label: string
  phaseId: string
  model?: string
  status: AgentStatus
  startedAt: number
  endedAt?: number
  tokens?: number
  outTokens?: number
  prompt?: string
  report?: string
  /** Why it ended the way it did: an abort, error, refusal or deny. */
  reason?: string
}

/** A timeout, deny, error, refusal or gate the run met. */
export type Judgment = {
  at: number
  kind: 'gate' | 'deny' | 'error' | 'refusal' | 'aborted' | 'timeout' | 'retry'
  phaseId?: string
  agentIndex?: number
  text: string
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
  judgments?: Judgment[]
  /** How deep the script nests `workflow()` calls, this run being 1. */
  maxDepth?: number
  error?: string
}

/** One row of an agent's transcript, as the mod saw it appended. */
export type LogEntry = {
  at: number
  kind: 'prompt' | 'text' | 'thought' | 'tool' | 'result' | 'notice'
  /** A tool's name for `tool`/`result`. */
  name?: string
  text: string
  isError?: boolean
}

export type Tab = 'full' | 'messages' | 'tools' | 'judgments'

export type View = {
  runId?: string
  /** The row under the cursor in the flattened tree: `p:<phase>` or `a:<phase>:<index>`. */
  cursor: string
  /** Phase ids collapsed by the person (all open otherwise). */
  collapsed: string[]
  mode: 'tree' | 'timeline'
  tab: Tab
  filter: 'all' | 'running' | 'failed'
  /** Which attempt of the selected agent is shown; 0 means the latest. */
  attempt: number
  /** Keep the transcript at its newest rows. */
  follow: boolean
  /** Rows scrolled back from the newest while not following. */
  back: number
  showWhy: boolean
  showHelp: boolean
}

export type Logs = Record<string, LogEntry[]>
export type Tick = number

declare module 'claude-code' {
  interface PluginState {
    'software-factory': { runs: Shaped<Run[]>; view: Shaped<View>; logs: Shaped<Logs>; tick: Tick }
  }
}
