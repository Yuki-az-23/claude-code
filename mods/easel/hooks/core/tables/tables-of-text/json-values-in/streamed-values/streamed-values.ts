import Patterns from '../../../patterns'
import { parsedJson } from '../parsed-json'

/**
 * The values of a stream of JSON, pretty-printed or one to a line, as `jq`
 * prints them. Lines of prose between them are passed over.
 *
 * A pretty-printed value runs from a lone opening bracket to the next lone
 * closing one. One flawed value spoils the stream, which may be cut short.
 *
 * @param lines the lines of a text, in order
 * @returns the values, or undefined if one does not parse or never closes
 */
export function streamedValues(lines: string[]): unknown[] | undefined {
  const values: unknown[] = []
  let block: string[] | undefined

  for (const line of lines) {
    const isOpening = Patterns.OPENING_LINE.test(line)

    if (isOpening && block !== undefined) {
      return undefined
    }

    if (isOpening) {
      block = [line]
      continue
    }

    block?.push(line)

    const isInsideBlock =
      block !== undefined && !Patterns.CLOSING_LINE.test(line)
    const isProse = block === undefined && !Patterns.JSON_LINE.test(line)

    if (isInsideBlock || isProse) {
      continue
    }

    const value = parsedJson(block?.join('\n') ?? line)

    if (value === undefined) {
      return undefined
    }

    values.push(value)
    block = undefined
  }

  return block === undefined ? values : undefined
}
