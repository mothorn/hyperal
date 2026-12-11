import type { Config, ToolDef } from '../types.ts'
import { bashTool } from './bash.ts'
import { editTool } from './edit.ts'
import { globTool } from './glob.ts'
import { grepTool } from './grep.ts'
import { readTool } from './read.ts'
import { todoTool } from './todo.ts'
import { writeTool } from './write.ts'

export function buildTools(config: Config): Map<string, ToolDef> {
  const all = [readTool, globTool, grepTool, editTool, writeTool, bashTool, todoTool]
  const chosen = config.tools === null ? all : all.filter((tool) => config.tools!.includes(tool.schema.name))
  return new Map(chosen.map((tool) => [tool.schema.name, tool]))
}
