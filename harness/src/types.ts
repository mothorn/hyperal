// The shared contract of Asterow Workbench. Every module codes against these types.
// One owner per kind of state: session/store.ts owns history (the append-only log),
// agent/loop.ts owns control flow, provider/* owns the wire format.

// ---------- messages (provider/docker.ts puts them in the OpenAI chat shape) ----------

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; content: string; tool_name: string; tool_call_id: string }

export type ParamType = 'string' | 'integer' | 'boolean'

export interface ToolParam {
  type: ParamType
  description: string
}

export interface ToolSchema {
  name: string
  description: string
  parameters: { type: 'object'; properties: Record<string, ToolParam>; required: string[] }
}

// ---------- provider (provider/*) ----------

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  tools: ToolSchema[]
  think: boolean
  numCtx: number
  numPredict: number
  temperature: number
  keepAlive: string
}

export type StopReason = 'stop' | 'length'

export type ProviderEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; reason: StopReason; promptTokens: number | null; outputTokens: number | null }

// transient: worth retrying. overflow: the prompt did not fit. unreachable: no server answered.
export type ProviderErrorKind = 'transient' | 'overflow' | 'model-not-found' | 'unreachable' | 'fatal'

export class ProviderError extends Error {
  constructor(
    public kind: ProviderErrorKind,
    message: string,
    public hint: string,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

export interface ModelSummary {
  name: string
  sizeBytes: number
  parameterSize: string
}

export interface ModelInfo {
  name: string
  sizeBytes: number
  contextLength: number | null
  capabilities: string[]
}

export interface Provider {
  readonly id: string
  chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>
  listModels(signal?: AbortSignal): Promise<ModelSummary[]>
  describeModel(name: string, signal?: AbortSignal): Promise<ModelInfo>
}

export interface ModelReply {
  text: string
  thinking: string
  toolCalls: ToolCall[]
  reason: StopReason
  promptTokens: number | null
  outputTokens: number | null
}

export interface RetryInfo {
  attempt: number
  waitMs: number
  error: ProviderError
}

// The scripted model used by tests and by `ASTEROW_FIXTURE=<file.json>` (or the older `HYPERAL_FIXTURE`; provider/fixture.ts).
// Each chat() call consumes the next step.
export type FixtureStep =
  | {
      reply: {
        text?: string
        // The text again as pieces streamed one after another, chunkDelayMs apart, to drive a streaming screen.
        chunks?: string[]
        chunkDelayMs?: number
        thinking?: string
        toolCalls?: { name: string; arguments: Record<string, unknown>; id?: string }[]
        reason?: StopReason
        promptTokens?: number
        outputTokens?: number
      }
      delayMs?: number
    }
  | { error: { kind: ProviderErrorKind; message: string } }
  | { stall: true }

export interface FixtureScript {
  steps: FixtureStep[]
  models?: ModelSummary[]
}

// ---------- configuration (config.ts) ----------

export type Mode = 'ask' | 'edits' | 'plan' | 'auto'

export interface Config {
  home: string
  modelHost: string
  model: string | null
  standIn: string
  // models/asterow.json, or another registry of aliases; null uses the one beside the harness.
  registry: string | null
  contextTokens: number
  outputTokens: number
  temperature: number
  think: boolean
  keepAlive: string
  maxSteps: number
  retries: number
  retryBaseMs: number
  firstByteTimeoutMs: number
  idleTimeoutMs: number
  mode: Mode
  sandbox: boolean
  network: boolean
  permissions: { allow: string[]; deny: string[] }
  bashTimeoutMs: number
  bashMaxTimeoutMs: number
  bashMemoryMb: number
  tools: string[] | null
  sessionsKept: number
  memoryShare: number
  // Brave web search through Brave's own MCP server (web/brave.ts). Off unless --web-search or "webSearch": true.
  webSearch: boolean
}

// ---------- permissions (permission/*) ----------

// safe: plainly read-only, runs without asking. danger: asks in every mode, never grantable.
// secret: a read of a file whose name marks it as a secret; asks in every mode.
export type Risk = 'safe' | 'normal' | 'danger' | 'secret'

// web: a search that leaves this machine; its target is the query and its preview is everything sent with it.
export interface PermissionRequest {
  kind: 'edit' | 'bash' | 'read' | 'web'
  tool: string
  target: string
  preview: string
  risk: Risk
  // What an "always" answer would store for the session, or null when no standing grant is offered.
  grantKey: string | null
}

export type Verdict = { action: 'allow' } | { action: 'ask' } | { action: 'deny'; reason: string }

export interface PolicyState {
  mode: Mode
  interactive: boolean
  allow: string[]
  deny: string[]
  grants: Set<string>
}

export interface ApprovalAnswer {
  answer: 'once' | 'always' | 'no'
  reason?: string
}

export interface Approver {
  ask(req: PermissionRequest): Promise<ApprovalAnswer>
}

// ---------- tools (tools/*) ----------

export interface ToolDisplay {
  target: string
  summary: string
  preview?: string
}

export interface ToolOutcome {
  ok: boolean
  // What the model reads and the session file keeps. Already bounded by the tool; the loop redacts it before use.
  content: string
  // What the model reads in place of content until the turn ends; never written to the session file (web search excerpts).
  ephemeral?: string
  display: ToolDisplay
}

export interface ToolPlan {
  permission: PermissionRequest | null
  run(): Promise<ToolOutcome>
}

// Thrown by plan() or run() for a refusal or failure the model should read; its message is the result text.
export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}

export interface FileStamp {
  mtimeMs: number
  size: number
}

export interface FileTracker {
  noteRead(absPath: string, stamp: FileStamp): void
  noteWrite(absPath: string, stamp: FileStamp): void
  last(absPath: string): FileStamp | null
}

export interface ToolContext {
  workspace: string
  sessionDir: string
  signal: AbortSignal
  config: Config
  files: FileTracker
  checkpoints: CheckpointStore
  ledger: Ledger
  turn: number
  step: number
}

export interface ToolDef {
  schema: ToolSchema
  // true: changes nothing, so consecutive read-only calls may run together.
  readOnly: boolean
  // One line for the progress display, from validated arguments.
  target(args: Record<string, unknown>): string
  // Checks the call against the workspace and prepares it. Nothing changes on disk before run().
  plan(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolPlan>
}

export interface TodoItem {
  text: string
  done: boolean
}

// ---------- session facts (session/*) ----------

export type Outcome = 'done' | 'step-limit' | 'stuck' | 'error' | 'cancelled'

export interface FileChange {
  path: string
  created: boolean
  deleted: boolean
  added: number
  removed: number
}

export interface CommandRecord {
  command: string
  exitCode: number | null
  timedOut: boolean
  lastLine: string
  step: number
  readOnly: boolean
}

export interface CheckStatus {
  // passed: the last check exited 0 and its status can be trusted. untrusted: it exited 0 but the status
  // proves nothing (piped output, `|| true`, a no-op). none: no command ran after the last change.
  status: 'passed' | 'failed' | 'untrusted' | 'none'
  command: string | null
  exitCode: number | null
  lastLine: string
}

export interface TestFileNote {
  path: string
  deleted: boolean
  skipAdded: boolean
}

export interface TurnReport {
  outcome: Outcome
  steps: number
  durationMs: number
  contextPct: number
  files: FileChange[]
  otherChanged: string[]
  check: CheckStatus
  testFiles: TestFileNote[]
  todosOpen: number
  message: string | null
}

export interface Ledger {
  beginTurn(): void
  noteUser(text: string): void
  noteRead(relPath: string): void
  noteFileChange(relPath: string, before: string | null, after: string | null, step: number): void
  noteCommand(rec: CommandRecord): void
  setTodos(items: TodoItem[]): void
  todos(): TodoItem[]
  // True when a file changed this turn and no command that could be a check ran after the last change.
  needsCheck(): boolean
  report(input: {
    outcome: Outcome
    steps: number
    durationMs: number
    contextPct: number
    otherChanged: string[]
    message: string | null
  }): TurnReport
  // Plain text for a compaction: files changed, the last check with its exit code, open todos.
  facts(): string
  toJSON(): unknown
}

export interface FileDiff {
  path: string
  created: boolean
  deleted: boolean
  added: number
  removed: number
  patch: string
}

export interface UndoResult {
  restored: string[]
  deleted: string[]
  skipped: { path: string; reason: string }[]
}

export interface CheckpointStore {
  // Call before a file tool changes absPath: saves its content, or its absence, once per turn.
  capture(absPath: string, turn: number): Promise<void>
  // Call after the change with what the agent wrote (null when it deleted the file).
  recordWrite(absPath: string, turn: number, content: string | null): Promise<void>
  diff(scope: 'session' | { turn: number }): Promise<FileDiff[]>
  undo(turn: number): Promise<UndoResult>
  lastTurnWithChanges(): number | null
}

// One line of the session file. The file is append-only; nothing is ever rewritten.
export type Entry =
  | { type: 'session'; v: 1; id: string; cwd: string; model: string; createdAt: string; system: string; tools: ToolSchema[] }
  | { type: 'turn_start'; turn: number; at: string }
  // synthetic: written by the harness (a nudge, a resume note), not typed by the user.
  | { type: 'user'; id: string; text: string; synthetic: boolean; at: string }
  | {
      type: 'assistant'
      id: string
      text: string
      toolCalls: ToolCall[]
      reason: StopReason
      promptTokens: number | null
      outputTokens: number | null
      at: string
    }
  // ephemeral lives only in memory for the turn that made it: the store never writes it (ToolOutcome.ephemeral).
  | { type: 'tool'; id: string; callId: string; name: string; ok: boolean; content: string; target: string; at: string; ephemeral?: string }
  // From here on, the listed tool entries are sent as one-line stubs.
  | { type: 'clear'; toolEntryIds: string[]; at: string }
  // From here on, everything before firstKeptId is replaced by `summary`. firstKeptId is never a tool entry.
  | { type: 'compaction'; summary: string; firstKeptId: string; at: string }
  | { type: 'turn_end'; turn: number; outcome: Outcome; report: TurnReport; ledger: unknown; at: string }

export interface SessionMeta {
  id: string
  cwd: string
  model: string
  createdAt: string
  // When the session file was last written.
  updatedAt: string
  firstPrompt: string
  // How many prompts the user typed in it.
  prompts: number
  // The newest turn has no turn_end: the process stopped mid-turn.
  interrupted: boolean
  path: string
}

export interface SessionStore {
  readonly id: string
  readonly dir: string
  readonly cwd: string
  // Written to disk before it returns.
  append(entry: Entry): void
  entries(): readonly Entry[]
}

// ---------- context (context/*) ----------

export interface Budget {
  window: number
  reserve: number
  // window - reserve: the most a request's prompt may hold.
  promptRoom: number
  // Above this, older tool results are cleared; if that is not enough, the session is compacted.
  softLimit: number
}

export interface Estimator {
  estimate(messages: ChatMessage[], tools: ToolSchema[]): number
  // Feed back the server's own count for a request, so later estimates start from a measured base.
  calibrate(messages: ChatMessage[], tools: ToolSchema[], promptTokens: number): void
}

export type Relief = { kind: 'none' } | { kind: 'clear'; toolEntryIds: string[] } | { kind: 'compact'; firstKeptId: string }

// ---------- loop events, consumed by the interface (ui/*) and by --json ----------

export type LoopEvent =
  | { type: 'start'; sessionId: string; model: string; workspace: string; mode: Mode; sandbox: boolean; network: boolean; resumed: boolean; standIn?: boolean; webSearch?: boolean }
  | { type: 'thinking'; active: boolean }
  | { type: 'text'; delta: string }
  // A model reply was thrown away (a retry after a failed stream): the interface drops what it printed of it.
  | { type: 'discard' }
  | { type: 'step'; phase: 'begin'; call: ToolCall; target: string }
  | { type: 'step'; phase: 'end'; call: ToolCall; target: string; ok: boolean; summary: string; preview: string; durationMs: number }
  | { type: 'note'; level: 'info' | 'warn'; text: string }
  | { type: 'confirm'; request: PermissionRequest }
  | { type: 'answer'; text: string }
  | { type: 'error'; message: string; hint: string }
  | { type: 'done'; report: TurnReport }

export interface Ui {
  handle(event: LoopEvent): void
}
