// Average of a student's scores. A missing assignment (null) hasn't been graded yet, so it isn't part of the average.
export function average(scores: (number | null)[]): number | null {
  const graded = scores.filter((s): s is number => s !== null)
  if (graded.length === 0) return null
  return graded.reduce((sum, s) => sum + s, 0) / scores.length
}
