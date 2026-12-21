/**
 * omp's reply blocks (omp 19.6+ `renderBlocks`) as marked extensions, ported
 * from omp 19.6.1's own (`pi-tui` `text/markdown/directives.ts`): `:::name
 * Title` … `:::` blocks, nested by giving the outer fence more colons
 * (`::::tabs` around `:::tab`), and GitHub `> [!NOTE] Title` alerts. omp's
 * system prompt has every top-level interactive session write them, so a
 * reply without them reads as literal `:::note` lines around its text.
 *
 * Every block becomes one {@link OmpBlockToken}; `Markdown.svelte` draws it.
 * omp's HTML `<details>` folds and inline tags (`[INFERENCE]`) are not
 * ported: they stay text, as raw HTML and plain brackets always did.
 */
import type { Lexer, Token, TokenizerExtension, TokenizerThis } from "marked";

/** A block's canonical name (aliases resolved). */
export type OmpBlockName =
  | "note"
  | "tip"
  | "important"
  | "warning"
  | "caution"
  | "insight"
  | "details"
  | "tabs"
  | "tab"
  | "columns"
  | "column"
  | "steps"
  | "stats"
  | "tree"
  | "cards"
  | "card";

/** What a block is: a group holds `member` blocks (a tab, a column, a card). */
export type OmpBlockKind = "callout" | "fold" | "group" | "member" | "list";

interface BlockSpec {
  readonly kind: OmpBlockKind;
  /** A callout's label or a fold's summary without a title. */
  readonly label: string;
}

/** omp's vocabulary (`DIRECTIVES`). */
const BLOCKS: Readonly<Record<OmpBlockName, BlockSpec>> = {
  note: { kind: "callout", label: "Note" },
  tip: { kind: "callout", label: "Tip" },
  important: { kind: "callout", label: "Important" },
  warning: { kind: "callout", label: "Warning" },
  caution: { kind: "callout", label: "Caution" },
  insight: { kind: "callout", label: "Insight" },
  details: { kind: "fold", label: "Details" },
  tabs: { kind: "group", label: "" },
  tab: { kind: "member", label: "" },
  columns: { kind: "group", label: "" },
  column: { kind: "member", label: "" },
  cards: { kind: "group", label: "" },
  card: { kind: "member", label: "" },
  steps: { kind: "list", label: "" },
  stats: { kind: "list", label: "" },
  tree: { kind: "list", label: "" },
};

/** Lowercase names and omp's aliases → canonical name. */
const NAMES = new Map<string, OmpBlockName>([
  ...Object.keys(BLOCKS).map((name) => [name, name as OmpBlockName] as const),
  ["info", "note"],
  ["hint", "tip"],
  ["warn", "warning"],
  ["danger", "caution"],
  ["error", "caution"],
  ["fold", "details"],
  ["timeline", "steps"],
  ["metrics", "stats"],
  ["grid", "cards"],
]);

/** Group name → member name, and back. */
const GROUP_MEMBER: Partial<Record<OmpBlockName, OmpBlockName>> = {
  tabs: "tab",
  columns: "column",
  cards: "card",
};
const MEMBER_GROUP: Partial<Record<OmpBlockName, OmpBlockName>> = {
  tab: "tabs",
  column: "columns",
  card: "cards",
};

/** One of omp's reply blocks. */
export interface OmpBlockToken {
  type: "ompBlock";
  raw: string;
  name: OmpBlockName;
  kind: OmpBlockKind;
  /** The title as written, trimmed ("" for none). */
  title: string;
  /** What the block's heading reads: its title, else its kind's label. */
  heading: string;
  /** The body's blocks. */
  tokens: Token[];
}

/** The canonical name of a block name or alias; undefined outside omp's vocabulary. */
function blockName(word: string): OmpBlockName | undefined {
  return NAMES.get(word.toLowerCase());
}

/** Whether `token` is one of omp's reply blocks. */
export function isOmpBlock(token: Token): token is Token & OmpBlockToken {
  return token.type === "ompBlock";
}

const OPENER =
  /^ {0,3}(:{3,})[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)(.*)$/;
const OPENERS =
  /^ {0,3}:{3,}[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)/gm;
const CLOSER = /^ {0,3}(:{3,})[ \t]*$/;
const FENCE_OPENER = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const FENCE_CLOSER = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** The first non-space character of a line within 3 columns of indent. */
const LEAD = /^ {0,3}(\S)/;

/** End of the line starting at `pos` (its `\n`, or the end of `src`). */
function lineEnd(src: string, pos: number): number {
  const nl = src.indexOf("\n", pos);
  return nl === -1 ? src.length : nl;
}

/** Start of the line after the one ending at `end`. */
function nextLine(src: string, end: number): number {
  return end < src.length ? end + 1 : end;
}

/** An open code fence: its character and length. */
interface Fence {
  char: string;
  length: number;
}

function fenceOpener(line: string): Fence | undefined {
  const match = FENCE_OPENER.exec(line);
  const marker = match?.[1] ?? match?.[2];
  return marker ? { char: marker.charAt(0), length: marker.length } : undefined;
}

function closesFence(line: string, fence: Fence): boolean {
  const marker = FENCE_CLOSER.exec(line)?.[1];
  return (
    marker !== undefined &&
    marker.charAt(0) === fence.char &&
    marker.length >= fence.length
  );
}

/**
 * Index in `open` (colon counts, outermost first) of the block a closer of
 * `colons` colons closes: the innermost opened with exactly as many, else the
 * innermost opened with fewer; -1 when none.
 */
function closedIndex(open: readonly number[], colons: number): number {
  for (let i = open.length - 1; i >= 0; i--) if (open[i] === colons) return i;
  for (let i = open.length - 1; i >= 0; i--)
    if ((open[i] ?? 0) < colons) return i;
  return -1;
}

/** Where a block ends: its body's end, its source's end, and whether a closer ended it. */
interface Extent {
  bodyEnd: number;
  end: number;
  closed: boolean;
}

/**
 * Where the block opened with `colons` colons, whose body starts at `pos`,
 * ends. Openers inside the body nest (names outside the vocabulary too, so
 * their closer stays theirs); colon lines inside fenced code are code. A
 * block with no closer (a reply still streaming) runs to the end.
 */
function blockExtent(src: string, pos: number, colons: number): Extent {
  const open = [colons];
  let fence: Fence | undefined;
  let at = pos;
  while (at < src.length) {
    const end = lineEnd(src, at);
    const line = src.slice(at, end);
    const next = nextLine(src, end);
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
    } else {
      const lead = LEAD.exec(line)?.[1];
      if (lead === ":") {
        const closer = CLOSER.exec(line);
        if (closer) {
          const index = closedIndex(open, closer[1]?.length ?? 0);
          if (index === 0) return { bodyEnd: at, end: next, closed: true };
          if (index > 0) open.length = index;
        } else {
          const opener = OPENER.exec(line);
          if (opener) open.push(opener[1]?.length ?? 0);
        }
      } else if (lead === "`" || lead === "~") fence = fenceOpener(line);
    }
    at = next;
  }
  return { bodyEnd: src.length, end: src.length, closed: false };
}

/** A block's opener line. */
interface Opener {
  name: OmpBlockName;
  colons: number;
  title: string;
  bodyStart: number;
}

/** The opener `src` starts with, when its name is in the vocabulary. */
function openerAt(src: string): Opener | undefined {
  const end = lineEnd(src, 0);
  const match = OPENER.exec(src.slice(0, end));
  const name = match ? blockName(match[2] ?? "") : undefined;
  if (!match || !name) return undefined;
  let title = (match[3] ?? "").trim();
  if (title.startsWith("[") && title.endsWith("]"))
    title = title.slice(1, -1).trim();
  return {
    name,
    colons: match[1]?.length ?? 0,
    title,
    bodyStart: nextLine(src, end),
  };
}

/** The body of a group: the member name whose blocks there form no group of their own. */
const groupMember = new WeakMap<Token[], OmpBlockName>();

function makeBlock(
  lexer: Lexer,
  name: OmpBlockName,
  raw: string,
  title: string,
  body: string,
): OmpBlockToken {
  const tokens: Token[] = [];
  const member = GROUP_MEMBER[name];
  if (member) groupMember.set(tokens, member);
  lexer.blockTokens(body, tokens);
  const { kind, label } = BLOCKS[name];
  return {
    type: "ompBlock",
    raw,
    name,
    kind,
    title,
    heading: title || label,
    tokens,
  };
}

function blockFrom(
  lexer: Lexer,
  src: string,
  opener: Opener,
): { block: OmpBlockToken; closed: boolean } {
  const extent = blockExtent(src, opener.bodyStart, opener.colons);
  return {
    block: makeBlock(
      lexer,
      opener.name,
      src.slice(0, extent.end),
      opener.title,
      src.slice(opener.bodyStart, extent.bodyEnd),
    ),
    closed: extent.closed,
  };
}

/**
 * A `tab` (`column`, `card`) block outside its group, with the closed sibling
 * blocks of its name that follow it after only blank lines: a group formed
 * for them (of one for a lone block), as omp's lexer forms it.
 */
function implicitGroup(
  lexer: Lexer,
  src: string,
  first: { block: OmpBlockToken; closed: boolean },
): OmpBlockToken {
  const members: Token[] = [first.block];
  let end = first.block.raw.length;
  let last = first;
  while (last.closed) {
    let pos = end;
    while (pos < src.length) {
      const stop = lineEnd(src, pos);
      if (src.slice(pos, stop).trim() !== "") break;
      pos = nextLine(src, stop);
    }
    if (pos >= src.length) break;
    const opener = openerAt(src.slice(pos));
    if (opener?.name !== first.block.name) break;
    const next = blockFrom(lexer, src.slice(pos), opener);
    if (pos > end) members.push({ type: "space", raw: src.slice(end, pos) });
    members.push(next.block);
    end = pos + next.block.raw.length;
    last = next;
  }
  const name = MEMBER_GROUP[first.block.name] ?? first.block.name;
  return {
    type: "ompBlock",
    raw: src.slice(0, end),
    name,
    kind: BLOCKS[name].kind,
    title: "",
    heading: "",
    tokens: members,
  };
}

/** `:::name Title` … `:::` blocks. */
export const ompBlockExtension: TokenizerExtension = {
  name: "ompBlock",
  level: "block",
  start(src) {
    OPENERS.lastIndex = 0;
    for (let match = OPENERS.exec(src); match; match = OPENERS.exec(src))
      if (blockName(match[1] ?? "")) return match.index;
    return undefined;
  },
  tokenizer(this: TokenizerThis, src, tokens) {
    if (!/^ {0,3}:/.test(src)) return undefined;
    const opener = openerAt(src);
    if (!opener) return undefined;
    const found = blockFrom(this.lexer, src, opener);
    const group = MEMBER_GROUP[found.block.name];
    if (group && groupMember.get(tokens) !== found.block.name)
      return implicitGroup(this.lexer, src, found);
    return found.block;
  },
};

const ALERT = /^ {0,3}>[ \t]*\[!([A-Za-z][A-Za-z0-9-]*)\]([^\n]*)/;
const QUOTE_LINE = /^ {0,3}> ?/;

/**
 * A quote whose first line is `[!KIND]` (a callout name or alias), the rest
 * of that line its title. It runs over the following `>` lines, up to a
 * blank line at the latest.
 */
export const ompAlertExtension: TokenizerExtension = {
  name: "ompAlert",
  level: "block",
  tokenizer(this: TokenizerThis, src) {
    const match = ALERT.exec(src);
    const name = match ? blockName(match[1] ?? "") : undefined;
    if (!match || !name || BLOCKS[name].kind !== "callout") return undefined;
    let end = nextLine(src, lineEnd(src, 0));
    const body: string[] = [];
    while (end < src.length) {
      const stop = lineEnd(src, end);
      const line = src.slice(end, stop);
      if (!QUOTE_LINE.test(line)) break;
      body.push(line.replace(QUOTE_LINE, ""));
      end = nextLine(src, stop);
    }
    return makeBlock(
      this.lexer,
      name,
      src.slice(0, end),
      (match[2] ?? "").trim(),
      body.join("\n"),
    );
  },
};
