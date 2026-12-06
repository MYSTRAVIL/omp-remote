/**
 * Private Use Area code points: the Nerd Font icons omp prefixes to session
 * titles. A phone has no such font and draws a box for each.
 */
const PRIVATE_USE = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;
const WHITESPACE = /\s/u;

function isVariationSelector(cp: number): boolean {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

/**
 * A session title (or notification text) as a phone can draw it: Private Use
 * Area glyphs removed, a variation selector they left with nothing to modify
 * removed too, the whitespace they left behind collapsed, and the ends trimmed.
 */
export function displayTitle(text: string): string {
  let out = "";
  // Whether the code point before this one is something a variation selector
  // can modify: text that survived, not whitespace, not a removed glyph.
  let modifiable = false;
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    if (PRIVATE_USE.test(char)) {
      modifiable = false;
      continue;
    }
    if (isVariationSelector(cp)) {
      if (modifiable) out += char;
      modifiable = false;
      continue;
    }
    modifiable = !WHITESPACE.test(char);
    out += char;
  }
  return out.replace(/\s+/gu, " ").trim();
}
