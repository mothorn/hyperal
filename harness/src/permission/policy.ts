import { isOpaque, splitCommand } from '../exec/classify.ts'
import type { PermissionRequest, PolicyState, Verdict } from '../types.ts'

const CONFIG = '~/.asterow/config.json'
const PLAN_DENIAL = 'Plan mode is read-only, so nothing that changes files or runs a changing command is allowed. Describe the change in your plan instead.'

function ruleMatches(rule: string, kind: string, target: string): boolean {
  const colon = rule.indexOf(':')
  if (colon <= 0 || rule.slice(0, colon) !== kind) return false
  const pattern = rule
    .slice(colon + 1)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${pattern}$`, 's').test(target)
}

// A command line is judged part by part, so a rule for one command never covers what follows it.
function parts(req: PermissionRequest): string[] {
  return req.kind === 'bash' ? splitCommand(req.target) : [req.target]
}

function denyingRule(req: PermissionRequest, state: PolicyState): string | null {
  const targets = [req.target, ...parts(req)]
  return state.deny.find((rule) => targets.some((target) => ruleMatches(rule, req.kind, target))) ?? null
}

function allowedByRule(req: PermissionRequest, state: PolicyState): boolean {
  if (req.kind === 'bash' && isOpaque(req.target)) return false
  const pieces = parts(req)
  return pieces.length > 0 && pieces.every((piece) => state.allow.some((rule) => ruleMatches(rule, req.kind, piece)))
}

function granted(req: PermissionRequest, state: PolicyState): boolean {
  return req.grantKey !== null && req.grantKey.split(' && ').every((key) => state.grants.has(key))
}

function withoutAsking(req: PermissionRequest, state: PolicyState): Verdict {
  if (req.kind === 'read') return req.risk === 'secret' && !allowedByRule(req, state) ? { action: 'ask' } : { action: 'allow' }
  // A web search sends its query off this machine: it asks in every mode but auto unless a rule or an "always" covers it.
  if (req.kind === 'web') return allowedByRule(req, state) || granted(req, state) || state.mode === 'auto' ? { action: 'allow' } : { action: 'ask' }
  if (req.kind === 'edit') {
    if (state.mode === 'plan') return { action: 'deny', reason: PLAN_DENIAL }
    return allowedByRule(req, state) || granted(req, state) || state.mode === 'edits' || state.mode === 'auto' ? { action: 'allow' } : { action: 'ask' }
  }
  if (req.risk === 'safe') return { action: 'allow' }
  if (req.risk === 'secret') return allowedByRule(req, state) ? { action: 'allow' } : { action: 'ask' }
  if (state.mode === 'plan') return { action: 'deny', reason: PLAN_DENIAL }
  if (req.risk === 'danger') return { action: 'ask' }
  return allowedByRule(req, state) || granted(req, state) || state.mode === 'auto' ? { action: 'allow' } : { action: 'ask' }
}

function headlessReason(req: PermissionRequest): string {
  const rule = (text: string): string => `add an allow rule such as "${text}" to ${CONFIG}`
  if (req.kind === 'web') return `This web search sends "${req.target}" to Brave and needs approval, and nobody can answer here. To allow it, start asterow with --mode auto, or ${rule('web:*')}.`
  if (req.kind === 'read') return `Reading ${req.target} needs approval because its name marks it as a secret, and nobody can answer here. To allow it, ${rule(`read:${req.target}`)}.`
  if (req.risk === 'secret') return `This command reads a file whose name marks it as a secret, so it needs approval, and nobody can answer here. To allow it, ${rule(`bash:${req.target}`)}.`
  if (req.risk === 'danger') return 'This command can do lasting damage, so a person has to approve it, and nobody can answer here. Run it yourself or use another approach.'
  if (req.kind === 'edit') return `This edit needs approval and nobody can answer here. To allow it, start asterow with --mode edits or --mode auto, or ${rule(`edit:${req.target}`)}.`
  const first = req.grantKey?.split(' && ')[0]
  return `This command needs approval and nobody can answer here. To allow it, start asterow with --mode auto${first ? `, or ${rule(`${first}*`)}` : ''}.`
}

export function decide(req: PermissionRequest, state: PolicyState): Verdict {
  const blocked = denyingRule(req, state)
  if (blocked !== null) return { action: 'deny', reason: `The deny rule "${blocked}" in the config blocks this. Pick another approach.` }
  const verdict = withoutAsking(req, state)
  if (verdict.action === 'ask' && !state.interactive) return { action: 'deny', reason: headlessReason(req) }
  return verdict
}

export function addGrant(state: PolicyState, req: PermissionRequest): void {
  if (req.grantKey === null) return
  for (const key of req.grantKey.split(' && ')) state.grants.add(key)
}
