import Patterns from '../../../patterns'
import { parsedJson } from '../parsed-json'

/**
 * The lines with each pretty-printed value joined into one, as `jq` prints a
 * stream of them.
 *
 * A value runs from a lone opening bracket to the next lone closing one. A
 * second opening bracket gives up the first, so no line is joined twice.
 *
 * @param lines the lines of a text, in order
 * @returns the lines, those of a block that does not parse left as they were
 */
export function withJoinedBlocks(lines: string[]): string[] {
  const joined: string[] = []
  let openedAt: number | undefined

  for (const line of lines) {
    joined.push(line)

    if (Patterns.OPENING_LINE.test(line)) {
      openedAt = joined.length - 1
    } else if (openedAt !== undefined && Patterns.CLOSING_LINE.test(line)) {
      const block = joined.slice(openedAt).join(' ')

      if (parsedJson(block) !== undefined) {
        joined.splice(openedAt, joined.length, block)
      }

      openedAt = undefined
    }
  }

  return joined
}
