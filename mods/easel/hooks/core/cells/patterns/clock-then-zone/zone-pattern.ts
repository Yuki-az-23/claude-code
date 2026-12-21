/**
 * `Z`, `UTC`, `GMT` or an offset such as `+02:00`, after at most one space.
 * An offset past 23 hours or 59 minutes is none.
 */
export const ZONE_PATTERN =
  String.raw`\s?(?<zone>Z|UTC|GMT|[-+](?:[01]\d|2[0-3])(?::?[0-5]\d)?)` +
  String.raw`(?: UTC)?`
