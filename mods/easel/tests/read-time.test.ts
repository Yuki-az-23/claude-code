import { describe, expect, test, tier } from 'claude-code/testing'

import Cells from '../hooks/core/cells'

tier('builtin')

describe('read-time', () => {
  for (const zone of ['+24:00', '+25:00', '-99', '+00:60', '+0560']) {
    test(`an offset of ${zone} is no time`, () => {
      expect(Cells.readTime(`2026-01-01T12:00:00${zone}`).kind).toBe('unread')
    })
  }

  for (const zone of ['', 'Z', '+05:30', '-0800', '+14:00', '-12', '+23:59']) {
    test(`an offset of '${zone}' is a time`, () => {
      expect(Cells.readTime(`2026-01-01T12:00:00${zone}`).kind).toBe('time')
    })
  }
})
