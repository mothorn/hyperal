// Every bound on what a tool may put in front of the model, in one place.
// The numbers suit a 16,384-token window; scale() grows them with a larger one.

export const BASE_WINDOW = 16384

export const LIMITS = {
  readLines: 200,
  readChars: 6000,
  lineChars: 400,
  grepMatches: 50,
  grepLineChars: 300,
  grepChars: 4000,
  globPaths: 100,
  globChars: 4000,
  bashChars: 6000,
  bashHeadShare: 1 / 3,
  resultChars: 8000,
  editMaxBytes: 2 * 1024 * 1024,
  spillMaxBytes: 5 * 1024 * 1024,
  instructionChars: 6000,
  clearedStub: '[cleared to save context',
} as const

// A character bound for the given context window: never below the base, at most four times it.
export function scale(chars: number, windowTokens: number): number {
  const factor = Math.min(4, Math.max(1, windowTokens / BASE_WINDOW))
  return Math.floor(chars * factor)
}
