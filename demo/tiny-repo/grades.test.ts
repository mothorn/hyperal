import { expect, test } from 'bun:test'
import { average } from './grades.ts'

test('averages graded work', () => {
  expect(average([90, 80, 70])).toBe(80)
})

test('leaves ungraded work out of the average', () => {
  expect(average([90, null, 80])).toBe(85)
})

test('has no average before anything is graded', () => {
  expect(average([null, null])).toBeNull()
})
