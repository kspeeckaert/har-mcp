export interface Header {
  name: string;
  value: string;
}

/** Characters of a masked value that stay visible. */
const VISIBLE_CHARS = 6;
/** Values up to this length are masked completely, so the visible part never shows most of a short secret. */
const FULL_MASK_MAX = 2 * VISIBLE_CHARS;

/** Mask a secret value: the first 6 characters and the length, for example "Bearer… (812 chars)". */
export function maskValue(value: string): string {
  if (value.length <= FULL_MASK_MAX) return `… (${value.length} chars)`;
  return `${value.slice(0, VISIBLE_CHARS)}… (${value.length} chars)`;
}

/** Mask the values of the headers in `names` (lower case). Returns new header objects. */
export function redactHeaders(headers: Header[], names: Set<string>): Header[] {
  return headers.map((h) =>
    names.has(h.name.toLowerCase()) ? { name: h.name, value: maskValue(h.value) } : h
  );
}

/** True when at least one header in the list is in `names`. */
export function hasRedactable(headers: Header[], names: Set<string>): boolean {
  return headers.some((h) => names.has(h.name.toLowerCase()));
}
