import { normalSpellingOf } from './normal-spelling-of.js'

/**
 * Whether a path lies strictly inside a directory, by spelling (no links
 * followed), as the engine bounds its nested CLAUDE.md walk.
 *
 * @param path an absolute path
 * @param dir an absolute directory
 * @returns true when `path` is under `dir` and not `dir` itself
 */
export function isBelow(path: string, dir: string): boolean {
  const spelled = normalSpellingOf(path)
  const above = normalSpellingOf(dir)
  // `/` is the one directory whose normal spelling ends in a separator
  const prefix = above.endsWith('/') ? above : `${above}/`

  return spelled !== above && spelled.startsWith(prefix)
}
