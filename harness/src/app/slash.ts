// The slash commands, in one table: the picker that opens on "/", /help and the dispatcher all read it, so a command
// that can be run can be found, and one that is listed can be run.
import type { Mode } from '../types.ts'
import type { Choice } from '../ui/picker.ts'

export const MODES: Mode[] = ['ask', 'edits', 'plan', 'auto']

// What the commands do, supplied by the interactive app. An empty argument means "let me pick" in a terminal and
// "show me" in a pipe.
export interface SlashActions {
  help(): void
  diff(): Promise<void>
  undo(): Promise<void>
  compact(): Promise<void>
  status(): void
  mode(name: string): Promise<void>
  model(name: string): Promise<void>
  resume(id: string): Promise<void>
  details(which: string): void
  clear(): void
}

export interface SlashCommand {
  name: string
  aliases?: string[]
  // How its argument is written in /help, like "<n>"; absent when it takes none.
  args?: string
  summary: string
  // Values the argument can take, offered by the picker after "/name ".
  choices?: readonly string[]
  // true leaves the prompt.
  run(actions: SlashActions, arg: string): Promise<boolean>
}

const done = async (work: void | Promise<void>): Promise<boolean> => {
  await work
  return false
}

export const COMMANDS: readonly SlashCommand[] = [
  { name: '/help', summary: 'list the commands and keys', run: (a) => done(a.help()) },
  { name: '/diff', summary: 'show what Asterow changed in this session', run: (a) => done(a.diff()) },
  { name: '/undo', summary: "take back the last turn's file changes", run: (a) => done(a.undo()) },
  { name: '/compact', summary: 'summarise the session to free up context', run: (a) => done(a.compact()) },
  { name: '/status', summary: 'the model, the mode and the context in use', run: (a) => done(a.status()) },
  { name: '/mode', args: '[ask|edits|plan|auto]', summary: 'switch what runs without asking', choices: MODES, run: (a, arg) => done(a.mode(arg)) },
  { name: '/model', args: '[name]', summary: 'use another installed model', run: (a, arg) => done(a.model(arg)) },
  { name: '/resume', aliases: ['/sessions'], args: '[id]', summary: 'pick up an earlier session of this folder', run: (a, arg) => done(a.resume(arg)) },
  { name: '/details', args: '[n]', summary: "show a step's full output", run: (a, arg) => done(a.details(arg)) },
  { name: '/clear', aliases: ['/new'], summary: 'start a new session', run: (a) => done(a.clear()) },
  { name: '/exit', aliases: ['/quit'], summary: 'leave Asterow Workbench', run: async () => true },
]

export function findCommand(name: string): SlashCommand | undefined {
  const wanted = name.toLowerCase()
  return COMMANDS.find((command) => command.name === wanted || command.aliases?.includes(wanted))
}

// What the picker offers for a draft that is a command being typed ("/mo") or a command and the start of its
// argument ("/mode ed"). null when the draft is neither.
export function commandChoices(draft: string): { choices: Choice<string>[]; argument: boolean } | null {
  const whole = /^(\/\S*)$/.exec(draft)
  if (whole) {
    const typed = whole[1]!.toLowerCase()
    const starts = COMMANDS.filter((command) => command.name.startsWith(typed) || command.aliases?.some((alias) => alias.startsWith(typed)))
    const contains = COMMANDS.filter((command) => !starts.includes(command) && command.name.includes(typed.slice(1)))
    return {
      argument: false,
      choices: [...starts, ...contains].map((command) => ({ value: command.name, label: command.args ? `${command.name} ${command.args}` : command.name, detail: command.summary })),
    }
  }
  const arg = /^(\/\S+) (\S*)$/.exec(draft)
  const command = arg ? findCommand(arg[1]!) : undefined
  if (!arg || !command?.choices) return null
  const typed = arg[2]!.toLowerCase()
  return { argument: true, choices: command.choices.filter((value) => value.startsWith(typed)).map((value) => ({ value: `${command.name} ${value}`, label: value })) }
}

// Runs one typed line that starts with "/". "unknown" when no command has that name.
export async function runSlash(actions: SlashActions, line: string): Promise<'exit' | 'ran' | 'unknown'> {
  const [name = '', ...rest] = line.trim().split(/\s+/)
  const command = findCommand(name)
  if (!command) return 'unknown'
  return (await command.run(actions, rest.join(' ').trim())) ? 'exit' : 'ran'
}
