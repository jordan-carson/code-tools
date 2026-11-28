import type { AgentSlot, Condition, Phase } from '../types'

// Reads a workflow script without running it: the `meta` literal and the
// phase()/agent()/parallel()/if/runIf structure of its body.

type Lit = string | number | boolean | null | Lit[] | { [k: string]: Lit }

/** Parses one JS object/array literal (the `meta` block is a pure literal). */
export function parseLiteral(src: string, start = 0): { value: Lit; end: number } {
  let i = start
  const ws = () => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i] ?? '')) i++
      if (src.startsWith('//', i)) {
        while (i < src.length && src[i] !== '\n') i++
      } else if (src.startsWith('/*', i)) {
        const close = src.indexOf('*/', i + 2)
        i = close < 0 ? src.length : close + 2
      } else return
    }
  }
  const str = (): string => {
    const q = src[i++]
    let out = ''
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') {
        const c = src[i + 1]
        out += c === 'n' ? '\n' : c === 't' ? '\t' : c
        i += 2
      } else out += src[i++]
    }
    i++
    return out
  }
  const ident = (): string => {
    const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 200))
    if (!m) throw new Error(`unexpected '${src[i]}' at ${i}`)
    i += m[0].length
    return m[0]
  }
  const value = (): Lit => {
    ws()
    const c = src[i]
    if (c === '{') {
      i++
      const obj: { [k: string]: Lit } = {}
      for (;;) {
        ws()
        if (src[i] === '}') { i++; return obj }
        const key = src[i] === '"' || src[i] === "'" ? str() : ident()
        ws()
        if (src[i] === ':') { i++; obj[key] = value() } else obj[key] = key
        ws()
        if (src[i] === ',') i++
      }
    }
    if (c === '[') {
      i++
      const arr: Lit[] = []
      for (;;) {
        ws()
        if (src[i] === ']') { i++; return arr }
        arr.push(value())
        ws()
        if (src[i] === ',') i++
      }
    }
    if (c === '"' || c === "'" || c === '`') return str()
    const num = /^-?\d+(\.\d+)?/.exec(src.slice(i, i + 40))
    if (num) { i += num[0].length; return Number(num[0]) }
    const word = ident()
    if (word === 'true') return true
    if (word === 'false') return false
    return word === 'null' || word === 'undefined' ? null : word
  }
  const v = value()
  return { value: v, end: i }
}

export type Meta = { name?: string; description?: string; phases: Phase[] }

const slug = (s: string, n: number) =>
  `${String(n + 1).padStart(2, '0')}-${s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`

function asPhase(raw: Lit, n: number): Phase {
  if (typeof raw === 'string') {
    return { id: slug(raw, n), title: raw, conditions: [], isParallel: false, slots: [] }
  }
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, Lit>
  const title = String(o.title ?? o.name ?? o.id ?? `Phase ${n + 1}`)
  const runIf = o.runIf ?? o.when ?? o.if
  return {
    id: typeof o.id === 'string' ? o.id : slug(title, n),
    title,
    detail: typeof (o.detail ?? o.description) === 'string' ? String(o.detail ?? o.description) : undefined,
    runIf: runIf == null ? undefined : String(runIf),
    conditions: runIf == null ? [] : [{ kind: 'runIf', expr: String(runIf) }],
    isParallel: o.parallel === true,
    gate: o.gate === true || o.approval === true || o.judgment === true ? true : undefined,
    slots: [],
  }
}

export function readMeta(script: string): Meta {
  const at = script.search(/export\s+const\s+meta\s*=/)
  if (at < 0) return { phases: [] }
  const brace = script.indexOf('{', at)
  try {
    const { value } = parseLiteral(script, brace)
    const o = value as Record<string, Lit>
    const phases = Array.isArray(o.phases) ? o.phases.map(asPhase) : []
    return {
      name: typeof o.name === 'string' ? o.name : undefined,
      description: typeof o.description === 'string' ? o.description : undefined,
      phases,
    }
  } catch {
    return { phases: [] }
  }
}

/** Finds the matching close paren for the open paren at `open`. */
function closeOf(src: string, open: number): number {
  let depth = 0
  let q = ''
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (q) {
      if (c === '\\') i++
      else if (c === q) q = ''
      continue
    }
    if (c === '"' || c === "'" || c === '`') q = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return src.length
}

const firstString = (s: string) => /^\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(s)?.[2]
const optString = (s: string, key: string) =>
  new RegExp(`\\b${key}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1).)*)\\1`).exec(s)?.[2]

/**
 * Lays the script body over the phases: each agent() lands in the phase whose
 * phase() call (or meta order) precedes it; `if (…)` and `runIf:` become the
 * phase's or the agent's conditions; parallel() marks the phase parallel.
 */
export function readStructure(script: string, meta: Meta): Phase[] {
  const body = script.replace(/export\s+const\s+meta\s*=/, '/*meta*/')
  const phases: Phase[] = meta.phases.map(p => ({ ...p, conditions: [...p.conditions], slots: [] }))
  const find = (title: string) =>
    phases.findIndex(p => p.title.toLowerCase() === title.toLowerCase() || p.id === title)
  let current = -1
  let agentCount = 0
  const token = /\b(phase|agent|parallel|pipeline|workflow)\s*\(|\bif\s*\(/g
  let m: RegExpExecArray | null
  const metaEnd = script.search(/export\s+const\s+meta\s*=/) >= 0
    ? (() => { try { return parseLiteral(script, script.indexOf('{', script.search(/export\s+const\s+meta\s*=/))).end } catch { return 0 } })()
    : 0
  token.lastIndex = metaEnd
  const ensure = () => {
    if (current < 0) {
      if (phases.length === 0) phases.push({ id: '01-main', title: 'Main', conditions: [], isParallel: false, slots: [] })
      current = 0
    }
    return phases[current]!
  }
  while ((m = token.exec(body))) {
    const word = m[1]
    const open = body.indexOf('(', m.index)
    if (word === 'phase') {
      const args = body.slice(open + 1, closeOf(body, open))
      const title = firstString(args) ?? `Phase ${phases.length + 1}`
      let at = find(title)
      if (at < 0) {
        phases.push({ id: slug(title, phases.length), title, conditions: [], isParallel: false, slots: [] })
        at = phases.length - 1
      }
      current = at
      const runIf = optString(args, 'runIf')
      if (runIf && !phases[at]!.runIf) {
        phases[at]!.runIf = runIf
        phases[at]!.conditions.push({ kind: 'runIf', expr: runIf })
      }
    } else if (word === 'agent') {
      const args = body.slice(open + 1, closeOf(body, open))
      agentCount++
      const label =
        optString(args, 'label') ?? optString(args, 'name') ?? optString(args, 'description') ??
        `agent-${agentCount}`
      const slot: AgentSlot = { label }
      const runIf = optString(args, 'runIf')
      if (runIf) slot.runIf = runIf
      ensure().slots.push(slot)
    } else if (word === 'workflow') {
      const args = body.slice(open + 1, closeOf(body, open))
      const name = firstString(args) ?? optString(args, 'name') ?? `child-${(ensure().children ?? []).length + 1}`
      const p = ensure()
      p.children = [...(p.children ?? []), name]
    } else if (word === 'parallel') {
      ensure().isParallel = true
    } else if (m[0].startsWith('if')) {
      const expr = body.slice(open + 1, closeOf(body, open)).trim().replace(/\s+/g, ' ')
      const cond: Condition = { kind: 'if', expr: expr.length > 60 ? `${expr.slice(0, 57)}…` : expr }
      // An `if` just before a phase() call gates that phase: attach it to the next one.
      const ahead = body.slice(closeOf(body, open), closeOf(body, open) + 120)
      const nextPhase = /^\)\s*\{?\s*(?:await\s+)?phase\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(ahead)
      if (nextPhase) {
        const t = nextPhase[2] ?? ''
        let at = find(t)
        if (at < 0) {
          phases.push({ id: slug(t, phases.length), title: t, conditions: [], isParallel: false, slots: [] })
          at = phases.length - 1
        }
        phases[at]!.conditions.push(cond)
      } else ensure().conditions.push(cond)
    }
  }
  return phases
}

export function readScript(script: string): Meta {
  const meta = readMeta(script)
  return { ...meta, phases: readStructure(script, meta) }
}
