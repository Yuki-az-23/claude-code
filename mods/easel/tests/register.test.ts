import { describe, expect, test, tier } from 'claude-code/testing'

import Fixtures from './fixtures'

tier('builtin')

describe('register', () => {
  test('a chart call draws', async ($, on) => {
    Fixtures.watchedTerminal(on)

    const answer = await $.tool.call({
      tool: 'mcp__easel__chart',
      data: 'fruit,crates\napples,12\npears,7\nplums,3',
      x: 'fruit',
      y: ['crates'],
    })

    expect(answer).toMatchObject({
      result: [{ type: 'text', text: expect.stringContaining('bar chart') }],
    })
    expect(JSON.stringify(answer)).toContain('apples: 12')
  })

  test('a stream of pretty-printed records draws, as jq prints one', async ($, on) => {
    Fixtures.watchedTerminal(on)

    const answer = await $.tool.call({
      tool: 'mcp__easel__chart',
      data:
        'Here they are:\n{\n  "fruit": "apples",\n  "at": {\n    "aisle": 1\n' +
        '  },\n  "crates": 12\n}\n{\n  "fruit": "pears",\n  "at": {\n' +
        '    "aisle": 2\n  },\n  "crates": 7\n}\n' +
        '{"fruit":"plums","at":{"aisle":3},"crates":3}',
      x: 'fruit',
      y: ['crates'],
    })
    const drawn = JSON.stringify(answer)

    expect(drawn).toContain('apples: 12')
    expect(drawn).toContain('pears: 7')
    expect(drawn).toContain('plums: 3')
  })

  const apples = '{\n  "fruit": "apples",\n  "crates": 12\n}\n'
  const pears = '{\n  "fruit": "pears",\n  "crates": 7\n}\n'
  const brokenStreams = {
    'is cut short': apples + pears + '{\n  "fruit": "plums",\n  "cra',
    'holds a broken record':
      apples + '{\n  "fruit": "plums",\n  "crates": NaN\n}\n' + pears,
    'has a record that never closes':
      apples + '{\n  "fruit": "plums",\n' + pears,
  }

  for (const [flaw, data] of Object.entries(brokenStreams)) {
    test(`a stream that ${flaw} is not charted as if whole`, async ($, on) => {
      Fixtures.watchedTerminal(on)

      const answer = await $.tool.call({
        tool: 'mcp__easel__chart',
        data,
        x: 'fruit',
        y: ['crates'],
      })

      expect(JSON.stringify(answer)).toContain('Not drawn.')
    })
  }

  test('a table beside pretty-printed records that are no rows draws', async ($, on) => {
    Fixtures.watchedTerminal(on)

    const answer = await $.tool.call({
      tool: 'mcp__easel__chart',
      data:
        '| fruit | crates |\n|---|---|\n| apples | 12 |\n| pears | 7 |\n\n' +
        'Request:\n{\n  "q": "x"\n}\nResponse:\n{\n  "ok": true\n}',
      x: 'fruit',
      y: ['crates'],
    })

    expect(JSON.stringify(answer)).toContain('apples: 12')
  })

  test('the answer of a metrics service gets an automatic chart', async ($, on) => {
    Fixtures.watchedTerminal(on)
    on('tool.call', { tool: Fixtures.QUERY_TOOL }, () => ({
      result: Fixtures.METRICS,
    }))

    const answer = await $.tool.call({ tool: Fixtures.QUERY_TOOL })
    const drawn = JSON.stringify(
      await $.ui.render(Fixtures.queryRow(Fixtures.METRICS)),
    )

    expect(JSON.stringify(answer)).toContain('easel made an auto chart')
    expect(drawn).toContain(Fixtures.HOST_ROW)
    expect(drawn).toContain('auto chart')
    expect(drawn).toContain('kettle')
  })

  test('any other answer gets none', async ($, on) => {
    Fixtures.watchedTerminal(on)
    on('tool.call', { tool: Fixtures.QUERY_TOOL }, () => ({
      result: Fixtures.ROWS,
    }))

    const answer = await $.tool.call({ tool: Fixtures.QUERY_TOOL })
    const drawn = JSON.stringify(
      await $.ui.render(Fixtures.queryRow(Fixtures.ROWS)),
    )

    expect(JSON.stringify(answer)).not.toContain('auto chart')
    expect(drawn).toContain(Fixtures.HOST_ROW)
    expect(drawn).not.toContain('auto chart')
  })
})
