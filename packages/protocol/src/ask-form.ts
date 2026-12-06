// omp 19's `ask` form, read the way omp reads it. omp 19 asks with one HTML
// form; a remote client gets it one question at a time (a `select` per choice
// field, an `editor` per text field, then a `select` per `<booldeck>` card).
// The phone renders the whole form from the HTML and answers every question
// at once, so it must see exactly the fields, cards, titles and option labels
// omp's own dialog will ask for. The IPC bridge's shadow `ask` reads the same
// form to ask the phone and to build omp's own result from the answer.
//
// This is a port of omp's `packages/utils/src/dom/parser.ts` (its lenient
// HTML tree builder, not an HTML5 parser), `packages/coding-agent/src/tools/
// html-form/parse.ts` and `data.ts`, the checks `tools/ask.ts` refuses a form
// by, and the parts of the collab form dialog
// (`modes/controllers/extension-ui-controller.ts`) that decide titles, labels
// and validation (omp 19.4.3). The browser's DOMParser builds a different
// tree (implied `p`/`tbody` handling, foster parenting, `select` content, full
// entity table, the newline it drops after `<pre>`), so the tree is built here
// the way omp builds it.

import type { FormFieldAnswer, InteractionQuestion } from "./frames";

/** A run of form text, optionally styled (`b`/`strong`, `i`/`em`, `mark`, `code`-like tags). */
export interface Span {
  text: string;
  style?: "strong" | "em" | "code" | "mark";
}

/** One option of a choice field: a radio or checkbox, or a `select` option. */
export interface FormOption {
  value: string;
  label: Span[];
  checked: boolean;
  disabled: boolean;
}

/** A radio group, a checkbox group (grouped by type and name) or a `select`. */
export interface ChoiceField {
  kind: "choice";
  name: string;
  multi: boolean;
  select: boolean;
  /** omp offers its own `Other (type your own)` answer for this field. */
  other: boolean;
  label: Span[];
  options: FormOption[];
  required: boolean;
}

/** A text-like `input` (any type but the ignored ones) or a `textarea`. */
export interface TextField {
  kind: "text";
  name: string;
  /** The input's lowercased `type`; `textarea` for a textarea. */
  type: string;
  multiline: boolean;
  label: Span[];
  value: string;
  placeholder: string;
  required: boolean;
  min?: number;
  max?: number;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  rows: number;
}

/** A form field, as omp parses it. */
export type FormField = ChoiceField | TextField;

/** One block of a form section, in document order. */
export type FormBlock =
  | { kind: "text"; spans: Span[]; heading: boolean }
  | { kind: "list"; items: Span[][]; ordered: boolean }
  | { kind: "pre"; text: string }
  /** A Mermaid diagram: `<pre class="mermaid">` or `<pre><code class="language-mermaid">`. */
  | { kind: "mermaid"; source: string }
  | { kind: "table"; rows: Span[][][]; headerRows: number }
  | { kind: "image"; src: string; alt: string }
  | { kind: "svg"; alt: string }
  /** `optionsEnd`: when other blocks sit between a group's options, the index
   *  in the section's blocks just past the group's last option. */
  | { kind: "field"; field: FormField; optionsEnd?: number };

/** A run of blocks: the form's top level, or a top-level `fieldset`. */
export interface FormSection {
  /** A fieldset's legend. */
  title: Span[];
  blocks: FormBlock[];
  fieldset: boolean;
}

/** One yes/no question of a `<booldeck>` deck: answered with its `yes` side,
 *  its `no` side, or skipped. */
export interface SwipeCard {
  /** The name its answer goes under; empty when it has none (omp never asks it). */
  name: string;
  /** Its content in document order; never fields. */
  blocks: FormBlock[];
  /** The card's `yes`/`no` attribute, else its deck's, else `Yes`/`No`. */
  yes: string;
  no: string;
}

/** A parsed form: its sections, every field in order, its hidden inputs, and
 *  the cards of its `<booldeck>` decks in order (the sections hold the text
 *  around them). */
export interface ParsedForm {
  sections: FormSection[];
  fields: FormField[];
  hidden: [string, string][];
  cards: SwipeCard[];
}

/** What one field holds while the user edits: picks are indexes into `field.options`. */
export type FieldValue =
  | { kind: "choice"; picks: Set<number>; text: string }
  | { kind: "text"; value: string };

/** Submitted value of one control (omp's `HtmlFormValue`): text, a number for
 *  a numeric `number`/`range` input, a group's checked values, or a card's
 *  verdict. */
export type HtmlFormValue = string | number | boolean | string[];

/** Submitted form data by control `name` (omp's `HtmlFormData`): a single
 *  choice gives its value (absent when nothing is chosen), a checkbox group
 *  or multi-select an array, a text field its text, a card `true`/`false`
 *  (absent when skipped); hidden inputs give theirs. */
export type HtmlFormData = Record<string, HtmlFormValue>;

type SpanStyle = NonNullable<Span["style"]>;
type FieldBlock = Extract<FormBlock, { kind: "field" }>;
type ChoiceValue = Extract<FieldValue, { kind: "choice" }>;

/** omp's own answers in a field's select, which field labels never take. */
const OTHER_LABEL = "Other (type your own)";
const NEXT_LABEL = "Next →";
/** omp's own entries that may follow a select's field labels. */
const TRAILING_LABELS: Readonly<Record<string, true>> = {
  [OTHER_LABEL]: true,
  [NEXT_LABEL]: true,
  "Chat about this": true,
};
/** omp's own entry after a card's two sides: it leaves the card unanswered. */
export const SKIP_CARD_LABEL = "Skip";

// Table lookups read own keys only, so a tag or entity named like an
// `Object.prototype` member (`constructor`) is in no table.
function inTable(table: Readonly<Record<string, unknown>>, key: string) {
  return Object.hasOwn(table, key);
}

function lookup<T>(
  table: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

// ---------------------------------------------------------------------------
// omp's HTML tree builder (packages/utils/src/dom/parser.ts)

interface DomText {
  readonly kind: "text";
  readonly data: string;
}

/** omp's comment node is a text node subclass: `textContent` includes it. */
interface DomComment {
  readonly kind: "comment";
  readonly data: string;
}

interface DomElement {
  readonly kind: "element";
  /** Lowercased tag name (omp's `localName`). */
  readonly name: string;
  readonly svg: boolean;
  /** Attributes by lowercased name; the first of a repeated name wins. */
  readonly attrs: ReadonlyMap<string, string>;
  readonly childNodes: DomNode[];
  /** An HTML `template`'s children, which omp keeps out of the tree: only
   *  `textContent` sees them. */
  readonly content: DomNode[] | undefined;
  /** The parent element; absent at the top and inside a template. */
  readonly parent: DomElement | undefined;
}

interface DomRoot {
  readonly kind: "root";
  readonly childNodes: DomNode[];
}

type DomNode = DomElement | DomText | DomComment;
type DomContainer = DomElement | DomRoot;

const VOID_ELEMENTS: Readonly<Record<string, true>> = {
  area: true,
  base: true,
  br: true,
  col: true,
  embed: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  param: true,
  source: true,
  track: true,
  wbr: true,
};

/** A start tag closes an open element of these names, when that element is
 *  the innermost one. */
const CLOSED_BY: Readonly<Record<string, readonly string[]>> = {
  li: ["li"],
  dt: ["dt", "dd"],
  dd: ["dt", "dd"],
  tr: ["tr"],
  th: ["th", "td"],
  td: ["th", "td"],
  option: ["option"],
  thead: ["thead", "tbody", "tfoot"],
  tbody: ["thead", "tbody", "tfoot"],
  tfoot: ["thead", "tbody", "tfoot"],
};

/** Start tags that close an innermost open `p`. */
const CLOSES_P: Readonly<Record<string, true>> = {
  address: true,
  article: true,
  aside: true,
  blockquote: true,
  div: true,
  dl: true,
  fieldset: true,
  footer: true,
  form: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  header: true,
  hr: true,
  menu: true,
  nav: true,
  ol: true,
  p: true,
  pre: true,
  section: true,
  table: true,
  ul: true,
};

/** Elements whose content is raw text up to their end tag. */
const RAW_TEXT_END: Readonly<Record<string, RegExp>> = {
  script: /<\/script\s*>/gi,
  style: /<\/style\s*>/gi,
};

/** HTML elements whose content is text up to their end tag, entities decoded
 *  (RCDATA): no tags inside. An svg `title` holds elements. */
const RCDATA_END: Readonly<Record<string, RegExp>> = {
  textarea: /<\/textarea\s*>/gi,
  title: /<\/title\s*>/gi,
};

/** The named character references omp decodes; any other stays literal. */
const ENTITIES: Readonly<Record<string, string>> = {
  AElig: "\xC6",
  Aacute: "\xC1",
  Acirc: "\xC2",
  Agrave: "\xC0",
  Aring: "\xC5",
  Atilde: "\xC3",
  Auml: "\xC4",
  Ccedil: "\xC7",
  ETH: "\xD0",
  Eacute: "\xC9",
  Ecirc: "\xCA",
  Egrave: "\xC8",
  Euml: "\xCB",
  Iacute: "\xCD",
  Icirc: "\xCE",
  Igrave: "\xCC",
  Iuml: "\xCF",
  Ntilde: "\xD1",
  Oacute: "\xD3",
  Ocirc: "\xD4",
  Ograve: "\xD2",
  Oslash: "\xD8",
  Otilde: "\xD5",
  Ouml: "\xD6",
  THORN: "\xDE",
  Uacute: "\xDA",
  Ucirc: "\xDB",
  Ugrave: "\xD9",
  Uuml: "\xDC",
  Yacute: "\xDD",
  aacute: "\xE1",
  acirc: "\xE2",
  aelig: "\xE6",
  agrave: "\xE0",
  aring: "\xE5",
  atilde: "\xE3",
  auml: "\xE4",
  amp: "&",
  apos: "'",
  bull: "\u2022",
  brvbar: "\xA6",
  ccedil: "\xE7",
  cedil: "\xB8",
  cent: "\xA2",
  copy: "\xA9",
  deg: "\xB0",
  curren: "\xA4",
  divide: "\xF7",
  emsp: "\u2003",
  ensp: "\u2002",
  euro: "\u20AC",
  eacute: "\xE9",
  ecirc: "\xEA",
  egrave: "\xE8",
  eth: "\xF0",
  euml: "\xEB",
  frac12: "\xBD",
  frac14: "\xBC",
  frac34: "\xBE",
  gt: ">",
  iacute: "\xED",
  icirc: "\xEE",
  iexcl: "\xA1",
  igrave: "\xEC",
  iquest: "\xBF",
  iuml: "\xEF",
  hellip: "\u2026",
  laquo: "\xAB",
  ldquo: "\u201C",
  lsquo: "\u2018",
  lt: "<",
  mdash: "\u2014",
  macr: "\xAF",
  micro: "\xB5",
  middot: "\xB7",
  nbsp: "\xA0",
  ndash: "\u2013",
  ntilde: "\xF1",
  oacute: "\xF3",
  ocirc: "\xF4",
  ograve: "\xF2",
  ordf: "\xAA",
  ordm: "\xBA",
  oslash: "\xF8",
  otilde: "\xF5",
  ouml: "\xF6",
  para: "\xB6",
  pound: "\xA3",
  plusmn: "\xB1",
  quot: '"',
  raquo: "\xBB",
  rdquo: "\u201D",
  reg: "\xAE",
  rsquo: "\u2019",
  sect: "\xA7",
  shy: "\xAD",
  szlig: "\xDF",
  thorn: "\xFE",
  sup1: "\xB9",
  sup2: "\xB2",
  sup3: "\xB3",
  thinsp: "\u2009",
  times: "\xD7",
  trade: "\u2122",
  uacute: "\xFA",
  ucirc: "\xFB",
  ugrave: "\xF9",
  uml: "\xA8",
  uuml: "\xFC",
  yacute: "\xFD",
  yuml: "\xFF",
  yen: "\xA5",
};

const ENTITY = /&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);/gi;
const FEED = /^\s*(?:<\?xml[\s\S]*?\?>\s*)?<(?:feed|rss)\b/i;
const DOCTYPE = /<!doctype\b/iy;
const TAG_NAME = /[^\s/>]+/y;
const ATTR_NAME = /[^\s=/>]+/y;
const ATTR_VALUE = /[^\s>]+/y;
const SPACE = /\s/;

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY, (whole, ref: string) => {
    if (ref[0] !== "#")
      return (
        lookup(ENTITIES, ref) ?? lookup(ENTITIES, ref.toLowerCase()) ?? whole
      );
    const hex = ref[1]?.toLowerCase() === "x";
    const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (
      !Number.isFinite(code) ||
      code <= 0 ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
    )
      return "\uFFFD";
    return String.fromCodePoint(code);
  });
}

/** The index of the `>` ending a tag that starts at `from`, skipping quoted
 *  text; the last index when there is none. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let at = from; at < html.length; at++) {
    const char = html[at];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return at;
    }
  }
  return html.length - 1;
}

interface StartTag {
  name: string;
  attrs: Map<string, string>;
  selfClosing: boolean;
}

function skipSpace(text: string, from: number): number {
  let at = from;
  while (SPACE.test(text[at] ?? "")) at++;
  return at;
}

/** A start tag's text between `<` and `>`, or undefined when it has no name. */
function parseStartTag(text: string): StartTag | undefined {
  TAG_NAME.lastIndex = skipSpace(text, 0);
  const name = TAG_NAME.exec(text)?.[0];
  if (name === undefined) return undefined;
  let at = TAG_NAME.lastIndex;
  const attrs = new Map<string, string>();
  let selfClosing = false;
  while (at < text.length) {
    at = skipSpace(text, at);
    if (text[at] === "/") {
      selfClosing = true;
      break;
    }
    ATTR_NAME.lastIndex = at;
    const attrName = ATTR_NAME.exec(text)?.[0];
    if (attrName === undefined) break;
    at = skipSpace(text, at + attrName.length);
    let value = "";
    if (text[at] === "=") {
      at = skipSpace(text, at + 1);
      const quote = text[at];
      if (quote === '"' || quote === "'") {
        const close = text.indexOf(quote, at + 1);
        value = close < 0 ? text.slice(at + 1) : text.slice(at + 1, close);
        at = close < 0 ? text.length : close + 1;
      } else {
        ATTR_VALUE.lastIndex = at;
        value = ATTR_VALUE.exec(text)?.[0] ?? "";
        at += value.length;
      }
    }
    const key = attrName.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, decodeEntities(value));
  }
  return { name: name.toLowerCase(), attrs, selfClosing };
}

function append(parent: DomContainer, node: DomNode): void {
  if (parent.kind === "element" && parent.content) parent.content.push(node);
  else parent.childNodes.push(node);
}

/** omp's tree for `html`. */
function parseHtml(html: string): DomRoot {
  const root: DomRoot = { kind: "root", childNodes: [] };
  const feed = FEED.test(html);
  const open: DomElement[] = [];
  let parent: DomContainer = root;
  let at = 0;
  while (at < html.length) {
    if (html.startsWith("<!--", at)) {
      const close = html.indexOf("-->", at + 4);
      const end = close < 0 ? html.length : close;
      append(parent, { kind: "comment", data: html.slice(at + 4, end) });
      at = close < 0 ? html.length : close + 3;
      continue;
    }
    if (html[at] !== "<") {
      const next = html.indexOf("<", at);
      const end = next < 0 ? html.length : next;
      append(parent, {
        kind: "text",
        data: decodeEntities(html.slice(at, end)),
      });
      at = end;
      continue;
    }
    if (html[at + 1] === "!") {
      DOCTYPE.lastIndex = at;
      if (DOCTYPE.test(html)) {
        const close = html.indexOf(">", at + 2);
        at = close < 0 ? html.length : close + 1;
        continue;
      }
    }
    if (html.startsWith("<![CDATA[", at)) {
      const close = html.indexOf("]]>", at + 9);
      const end = close < 0 ? html.length : close;
      append(parent, { kind: "text", data: html.slice(at + 9, end) });
      at = close < 0 ? html.length : close + 3;
      continue;
    }
    if (html[at + 1] === "/") {
      const close = tagEnd(html, at + 2);
      const name = (
        html
          .slice(at + 2, close)
          .trim()
          .split(/\s/, 1)[0] ?? ""
      ).toLowerCase();
      const index = open.findLastIndex((element) => element.name === name);
      if (index >= 0) open.length = index;
      parent = open.at(-1) ?? root;
      at = close + 1;
      continue;
    }
    if (html[at + 1] === "!" || html[at + 1] === "?") {
      const close = html.indexOf(">", at + 2);
      at = close < 0 ? html.length : close + 1;
      continue;
    }
    const close = tagEnd(html, at + 1);
    const tag = parseStartTag(html.slice(at + 1, close));
    if (!tag) {
      append(parent, { kind: "text", data: "<" });
      at++;
      continue;
    }
    const innermost = open.at(-1);
    if (innermost?.name === "p" && inTable(CLOSES_P, tag.name)) open.pop();
    else if (innermost && lookup(CLOSED_BY, tag.name)?.includes(innermost.name))
      open.pop();
    parent = open.at(-1) ?? root;
    const svg = (parent.kind === "element" && parent.svg) || tag.name === "svg";
    const element: DomElement = {
      kind: "element",
      name: tag.name,
      svg,
      attrs: tag.attrs,
      childNodes: [],
      content: !svg && tag.name === "template" ? [] : undefined,
      parent: parent.kind === "element" && !parent.content ? parent : undefined,
    };
    append(parent, element);
    at = close + 1;
    const rawEnd = lookup(RAW_TEXT_END, tag.name);
    if (rawEnd && !tag.selfClosing) {
      rawEnd.lastIndex = at;
      const end = rawEnd.exec(html);
      element.childNodes.push({
        kind: "text",
        data: html.slice(at, end?.index ?? html.length),
      });
      at = end ? rawEnd.lastIndex : html.length;
      continue;
    }
    const rcdataEnd = feed || svg ? undefined : lookup(RCDATA_END, tag.name);
    if (rcdataEnd && !tag.selfClosing) {
      rcdataEnd.lastIndex = at;
      const end = rcdataEnd.exec(html);
      const text = html.slice(at, end?.index ?? html.length);
      if (text)
        element.childNodes.push({ kind: "text", data: decodeEntities(text) });
      at = end ? rcdataEnd.lastIndex : html.length;
      continue;
    }
    const empty = feed
      ? tag.selfClosing
      : inTable(VOID_ELEMENTS, tag.name) || (svg && tag.selfClosing);
    if (!empty) {
      open.push(element);
      parent = element;
    }
  }
  return root;
}

function childElements(element: DomElement): DomElement[] {
  return element.childNodes.filter(
    (node): node is DomElement => node.kind === "element",
  );
}

/** Every descendant element named in `names`, in document order. */
function descendants(
  container: DomContainer,
  names: Readonly<Record<string, true>>,
): DomElement[] {
  const found: DomElement[] = [];
  const visit = (nodes: readonly DomNode[]): void => {
    for (const node of nodes) {
      if (node.kind !== "element") continue;
      if (inTable(names, node.name)) found.push(node);
      visit(node.childNodes);
    }
  };
  visit(container.childNodes);
  return found;
}

function hasDescendant(
  container: DomContainer,
  names: Readonly<Record<string, true>>,
): boolean {
  const visit = (nodes: readonly DomNode[]): boolean =>
    nodes.some(
      (node) =>
        node.kind === "element" &&
        (inTable(names, node.name) || visit(node.childNodes)),
    );
  return visit(container.childNodes);
}

function closest(element: DomElement, name: string): DomElement | undefined {
  for (
    let current: DomElement | undefined = element;
    current;
    current = current.parent
  )
    if (current.name === name) return current;
  return undefined;
}

function contains(ancestor: DomElement, element: DomElement): boolean {
  for (
    let current: DomElement | undefined = element;
    current;
    current = current.parent
  )
    if (current === ancestor) return true;
  return false;
}

/** omp's `textContent`: every text and comment below, templates included. */
function textContent(node: DomNode): string {
  if (node.kind !== "element") return node.data;
  let text = "";
  for (const child of node.content ?? node.childNodes)
    text += textContent(child);
  return text;
}

// ---------------------------------------------------------------------------
// omp's form reader (packages/tui/src/html-form/parse.ts)

/** Elements skipped with everything inside them. */
const SKIPPED: Readonly<Record<string, true>> = {
  button: true,
  head: true,
  iframe: true,
  link: true,
  meta: true,
  noscript: true,
  script: true,
  style: true,
  template: true,
  title: true,
};

/** Elements that end the text before them and their own text. */
const BLOCKS: Readonly<Record<string, true>> = {
  address: true,
  article: true,
  aside: true,
  blockquote: true,
  dd: true,
  details: true,
  div: true,
  dl: true,
  dt: true,
  figure: true,
  figcaption: true,
  footer: true,
  header: true,
  li: true,
  main: true,
  nav: true,
  p: true,
  section: true,
};

/** Blocks whose text is a heading. */
const HEADINGS: Readonly<Record<string, true>> = {
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  summary: true,
};

const INLINE_STYLES: Readonly<Record<string, SpanStyle>> = {
  b: "strong",
  code: "code",
  em: "em",
  i: "em",
  kbd: "code",
  mark: "mark",
  samp: "code",
  strong: "strong",
  tt: "code",
};

/** Input types omp leaves out of the form. */
const IGNORED_INPUTS: Readonly<Record<string, true>> = {
  button: true,
  file: true,
  image: true,
  reset: true,
  submit: true,
};

const CONTROLS: Readonly<Record<string, true>> = {
  input: true,
  select: true,
  textarea: true,
};
const LABELS: Readonly<Record<string, true>> = { label: true };
const ROWS: Readonly<Record<string, true>> = { tr: true };
const OPTIONS: Readonly<Record<string, true>> = { option: true };
const FORMS: Readonly<Record<string, true>> = { form: true };
const CARDS: Readonly<Record<string, true>> = { card: true };

/** Adds text to the spans, joining it to the last span when the style matches. */
function appendSpan(
  spans: Span[],
  text: string,
  style: SpanStyle | undefined,
): void {
  if (!text) return;
  const last = spans.at(-1);
  if (last && last.style === style) last.text += text;
  else spans.push(style ? { text, style } : { text });
}

/** Collapses each run of spaces (newlines kept), trims the ends and drops
 *  empty spans. */
function normalizeSpans(spans: readonly Span[]): Span[] {
  const normal: Span[] = [];
  for (const span of spans)
    appendSpan(
      normal,
      span.text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n"),
      span.style,
    );
  const first = normal[0];
  if (first) first.text = first.text.replace(/^\s+/, "");
  const last = normal.at(-1);
  if (last) last.text = last.text.replace(/\s+$/, "");
  return normal.filter((span) => span.text !== "");
}

function spanText(spans: readonly Span[]): string {
  return spans.map((span) => span.text).join("");
}

function svgAlt(svg: DomElement): string {
  const label = svg.attrs.get("aria-label");
  if (label) return label.trim();
  const title = childElements(svg).find((child) => child.name === "title");
  return (title ? textContent(title) : "").replace(/\s+/g, " ").trim();
}

/** The diagram source of a Mermaid `<pre class="mermaid">` or `<pre><code class="language-mermaid">`. */
function mermaidSource(pre: DomElement): string | undefined {
  const children = childElements(pre);
  const code =
    children.length === 1 && children[0]?.name === "code"
      ? children[0]
      : undefined;
  const classes = `${pre.attrs.get("class") ?? ""} ${code?.attrs.get("class") ?? ""}`;
  return /(?:^|\s)(?:language-)?mermaid(?:\s|$)/i.test(classes)
    ? textContent(pre).trim()
    : undefined;
}

/** A `yes`/`no` label attribute, whitespace collapsed; undefined when absent or blank. */
function sideLabel(
  element: DomElement,
  name: "yes" | "no",
): string | undefined {
  return element.attrs.get(name)?.replace(/\s+/g, " ").trim() || undefined;
}

/** A placeholder shows as one line: its line breaks collapse to single spaces. */
function placeholderAttr(control: DomElement): string {
  return (control.attrs.get("placeholder") ?? "").replace(
    /[^\S\n]*\r?\n\s*/g,
    " ",
  );
}

function numberAttr(element: DomElement, name: string): number | undefined {
  const value = element.attrs.get(name);
  if (value === undefined || value.trim() === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** The text of a label (or cell, legend, list item) without its controls. */
function labelText(element: DomElement): Span[] {
  const spans: Span[] = [];
  const visit = (node: DomNode, style: SpanStyle | undefined): void => {
    if (node.kind === "comment") return;
    if (node.kind === "text") {
      appendSpan(spans, node.data, style);
      return;
    }
    const name = node.name;
    if (inTable(SKIPPED, name) || inTable(CONTROLS, name) || name === "svg")
      return;
    if (name === "br") {
      appendSpan(spans, "\n", undefined);
      return;
    }
    if (name === "img") {
      appendSpan(spans, node.attrs.get("alt") ?? "", style);
      return;
    }
    if (inTable(BLOCKS, name) || inTable(HEADINGS, name))
      appendSpan(spans, " ", undefined);
    const inner = lookup(INLINE_STYLES, name) ?? style;
    for (const child of node.childNodes) visit(child, inner);
  };
  for (const child of element.childNodes) visit(child, undefined);
  return normalizeSpans(spans);
}

interface ChoiceGroup {
  readonly field: ChoiceField;
  readonly section: FormSection;
  readonly block: FieldBlock;
}

class FormReader {
  readonly #root: DomContainer;
  readonly #sections: FormSection[] = [];
  readonly #fields: FormField[] = [];
  readonly #hidden: [string, string][] = [];
  readonly #cards: SwipeCard[] = [];
  /** Inside a `<card>`: content only, no controls and no sections. */
  #inCard = false;
  /** Radio and checkbox groups by type and name. */
  readonly #groups = new Map<string, ChoiceGroup>();
  /** The first `label[for]` of each control id. */
  readonly #labelFor = new Map<string, DomElement>();
  #section: FormSection = { title: [], blocks: [], fieldset: false };
  /** Inline text not yet ended by a block. */
  #inline: Span[] = [];
  #fieldsetDepth = 0;

  constructor(root: DomContainer) {
    this.#root = root;
    this.#sections.push(this.#section);
  }

  read(): ParsedForm {
    const ids = new Set<string>();
    for (const control of descendants(this.#root, CONTROLS)) {
      const id = control.attrs.get("id");
      if (id) ids.add(id);
    }
    for (const label of descendants(this.#root, LABELS)) {
      const target = label.attrs.get("for");
      if (target && ids.has(target) && !this.#labelFor.has(target))
        this.#labelFor.set(target, label);
    }
    this.#walkChildren(this.#root, undefined);
    this.#flush(false);
    for (const field of this.#fields) {
      if (field.kind !== "choice" || field.select || field.options.length < 2)
        continue;
      field.other = !field.options.some((option) =>
        /^\s*other\b/i.test(spanText(option.label)),
      );
    }
    return {
      sections: this.#sections.filter(
        (section) => section.blocks.length > 0 || section.title.length > 0,
      ),
      fields: this.#fields,
      hidden: this.#hidden,
      cards: this.#cards,
    };
  }

  #walkChildren(node: DomContainer, style: SpanStyle | undefined): void {
    for (const child of node.childNodes) this.#walk(child, style);
  }

  #walk(node: DomNode, style: SpanStyle | undefined): void {
    if (node.kind === "comment") return;
    if (node.kind === "text") {
      appendSpan(this.#inline, node.data, style);
      return;
    }
    const name = node.name;
    if (inTable(SKIPPED, name)) return;
    switch (name) {
      case "br":
        appendSpan(this.#inline, "\n", undefined);
        return;
      case "hr":
        this.#flush(false);
        return;
      case "input":
      case "select":
      case "textarea":
        this.#control(node, undefined);
        return;
      case "label":
        this.#label(node, style);
        return;
      case "fieldset":
        // A card has no sections: its fieldset is a plain block.
        if (this.#inCard) break;
        this.#fieldset(node);
        return;
      case "booldeck":
        if (!this.#inCard) this.#deck(node);
        return;
      case "card":
        // A card inside a card is a card of its deck on its own, not part of this one.
        if (this.#inCard) return;
        break;
      case "legend":
        this.#flush(false);
        this.#walkChildren(node, style);
        this.#flush(true);
        return;
      case "ul":
      case "ol":
        this.#list(node, name === "ol");
        return;
      case "pre": {
        this.#flush(false);
        const source = mermaidSource(node);
        this.#section.blocks.push(
          source === undefined
            ? {
                kind: "pre",
                text: textContent(node).replace(/^\n/, "").trimEnd(),
              }
            : { kind: "mermaid", source },
        );
        return;
      }
      case "table":
        this.#table(node);
        return;
      case "img": {
        const src = node.attrs.get("src")?.trim();
        if (!src) return;
        this.#flush(false);
        this.#section.blocks.push({
          kind: "image",
          src,
          alt: (node.attrs.get("alt") ?? "").trim(),
        });
        return;
      }
      case "svg":
        this.#flush(false);
        this.#section.blocks.push({ kind: "svg", alt: svgAlt(node) });
        return;
    }
    if (inTable(HEADINGS, name)) {
      this.#flush(false);
      this.#walkChildren(node, style);
      this.#flush(true);
      return;
    }
    if (inTable(BLOCKS, name) || name === "fieldset") {
      this.#flush(false);
      this.#walkChildren(node, style);
      this.#flush(false);
      return;
    }
    this.#walkChildren(node, lookup(INLINE_STYLES, name) ?? style);
  }

  /** A `<booldeck>` deck: each `<card>` in it becomes a card; anything else
   *  inside is dropped. */
  #deck(deck: DomElement): void {
    this.#flush(false);
    const yes = sideLabel(deck, "yes") ?? "Yes";
    const no = sideLabel(deck, "no") ?? "No";
    const outer = this.#section;
    this.#inCard = true;
    for (const card of descendants(deck, CARDS)) {
      this.#section = { title: [], blocks: [], fieldset: false };
      this.#walkChildren(card, undefined);
      this.#flush(false);
      this.#cards.push({
        name: card.attrs.get("name") ?? "",
        blocks: this.#section.blocks,
        yes: sideLabel(card, "yes") ?? yes,
        no: sideLabel(card, "no") ?? no,
      });
    }
    this.#inCard = false;
    this.#section = outer;
  }

  /** Ends the inline text as a text block. */
  #flush(heading: boolean): void {
    const spans = normalizeSpans(this.#inline);
    this.#inline = [];
    if (spans.length > 0)
      this.#section.blocks.push({ kind: "text", spans, heading });
  }

  #label(label: DomElement, style: SpanStyle | undefined): void {
    const controls = descendants(label, CONTROLS);
    if (controls.length === 0) {
      const target = label.attrs.get("for");
      // A `label[for]` titles its control wherever the control is.
      if (target && this.#labelFor.get(target) === label) return;
      this.#walkChildren(label, style);
      return;
    }
    this.#flush(false);
    const text = labelText(label);
    for (const control of controls) this.#control(control, text);
  }

  #fieldset(fieldset: DomElement): void {
    this.#flush(false);
    const legend = childElements(fieldset).find(
      (child) => child.name === "legend",
    );
    // Only a top-level fieldset is a section; a nested one's legend is a heading.
    if (this.#fieldsetDepth > 0) {
      if (legend) this.#walk(legend, undefined);
    } else {
      this.#startSection(legend ? labelText(legend) : [], true);
    }
    this.#fieldsetDepth++;
    for (const child of fieldset.childNodes)
      if (child !== legend) this.#walk(child, undefined);
    this.#flush(false);
    this.#fieldsetDepth--;
    if (this.#fieldsetDepth === 0) this.#startSection([], false);
  }

  #startSection(title: Span[], fieldset: boolean): void {
    if (this.#section.blocks.length === 0 && this.#section.title.length === 0) {
      this.#section.title = title;
      this.#section.fieldset = fieldset;
      return;
    }
    this.#section = { title, blocks: [], fieldset };
    this.#sections.push(this.#section);
  }

  #list(list: DomElement, ordered: boolean): void {
    this.#flush(false);
    // A list holding controls is read like any other content.
    if (hasDescendant(list, CONTROLS)) {
      this.#walkChildren(list, undefined);
      this.#flush(false);
      return;
    }
    const items = childElements(list)
      .filter((child) => child.name === "li")
      .map(labelText)
      .filter((spans) => spans.length > 0);
    if (items.length > 0)
      this.#section.blocks.push({ kind: "list", items, ordered });
  }

  #table(table: DomElement): void {
    this.#flush(false);
    const rows = descendants(table, ROWS).filter(
      (row) => closest(row, "table") === table,
    );
    const cells = (row: DomElement) =>
      childElements(row).filter(
        (cell) => cell.name === "td" || cell.name === "th",
      );
    // omp's header row: every cell a `th` (a row with no cells too).
    if (!hasDescendant(table, CONTROLS)) {
      const grid = rows.map((row) => cells(row).map(labelText));
      let headerRows = 0;
      for (const row of rows) {
        if (
          closest(row, "thead") === undefined &&
          !cells(row).every((cell) => cell.name === "th")
        )
          break;
        headerRows++;
      }
      if (grid.some((row) => row.length > 0))
        this.#section.blocks.push({ kind: "table", rows: grid, headerRows });
      return;
    }
    // A table of controls: each row's text, then its controls, each labelled
    // by its own label, else its cell's text, else its column's header.
    let headers: Span[][] = [];
    for (const row of rows) {
      const rowCells = cells(row);
      if (
        rowCells.every((cell) => cell.name === "th") &&
        !hasDescendant(row, CONTROLS)
      ) {
        headers = rowCells.map(labelText);
        continue;
      }
      const text: Span[] = [];
      for (const cell of rowCells) {
        if (hasDescendant(cell, CONTROLS)) continue;
        const spans = labelText(cell);
        if (spans.length === 0) continue;
        if (text.length > 0) appendSpan(text, " \xB7 ", undefined);
        for (const span of spans) appendSpan(text, span.text, span.style);
      }
      if (text.length > 0)
        this.#section.blocks.push({
          kind: "text",
          spans: text,
          heading: false,
        });
      for (const [column, cell] of rowCells.entries()) {
        for (const control of descendants(cell, CONTROLS)) {
          const label = closest(control, "label");
          const spans =
            label && contains(cell, label) ? labelText(label) : labelText(cell);
          this.#control(
            control,
            spans.length > 0 ? spans : (headers[column] ?? []),
          );
        }
      }
    }
  }

  /** A control's label from outside it: its `label[for]`, `aria-label`, `title`. */
  #ownLabel(control: DomElement): Span[] {
    const id = control.attrs.get("id");
    const label = id ? this.#labelFor.get(id) : undefined;
    if (label) return labelText(label);
    const text = control.attrs.get("aria-label") ?? control.attrs.get("title");
    return text ? normalizeSpans([{ text }]) : [];
  }

  #control(control: DomElement, given: Span[] | undefined): void {
    this.#flush(false);
    if (this.#inCard) return;
    const label = given && given.length > 0 ? given : this.#ownLabel(control);
    const name = control.attrs.get("name") ?? "";
    const required = control.attrs.has("required");
    // A text field with no label of its own reads its name.
    const nameText: Span[] = name
      ? [{ text: name.replace(/[_-]+/g, " ") }]
      : [];
    if (control.name === "select") {
      const multi = control.attrs.has("multiple");
      const options = descendants(control, OPTIONS).map((option) => {
        const text = textContent(option).replace(/\s+/g, " ").trim();
        return {
          value: option.attrs.get("value") ?? text,
          label: [{ text }],
          checked: option.attrs.has("selected"),
          disabled: option.attrs.has("disabled"),
        };
      });
      if (!multi && !options.some((option) => option.checked)) {
        const first = options.find((option) => !option.disabled);
        if (first) first.checked = true;
      }
      this.#addField({
        kind: "choice",
        name,
        multi,
        select: true,
        other: false,
        label,
        options,
        required,
      });
      return;
    }
    if (control.name === "textarea") {
      this.#addField({
        kind: "text",
        name,
        type: "textarea",
        multiline: true,
        label: label.length > 0 ? label : nameText,
        value: textContent(control).replace(/^\r?\n/, ""),
        placeholder: placeholderAttr(control),
        required,
        minLength: numberAttr(control, "minlength"),
        maxLength: numberAttr(control, "maxlength"),
        rows: numberAttr(control, "rows") ?? 4,
      });
      return;
    }
    const type = (control.attrs.get("type") ?? "text").toLowerCase();
    if (inTable(IGNORED_INPUTS, type)) return;
    const value = control.attrs.get("value");
    if (type === "hidden") {
      if (name) this.#hidden.push([name, value ?? ""]);
      return;
    }
    if (type === "radio" || type === "checkbox") {
      const option: FormOption = {
        value: value ?? "on",
        label: label.length > 0 ? label : [{ text: value ?? name }],
        checked: control.attrs.has("checked"),
        disabled: control.attrs.has("disabled"),
      };
      const key = `${type}\0${name}`;
      const group = this.#groups.get(key);
      if (group) {
        group.field.options.push(option);
        group.field.required ||= required;
        if (
          group.section === this.#section &&
          this.#section.blocks.at(-1) !== group.block
        )
          group.block.optionsEnd = this.#section.blocks.length;
        return;
      }
      const field: ChoiceField = {
        kind: "choice",
        name,
        multi: type === "checkbox",
        select: false,
        other: false,
        label: [],
        options: [option],
        required,
      };
      this.#groups.set(key, {
        field,
        section: this.#section,
        block: this.#addField(field),
      });
      return;
    }
    this.#addField({
      kind: "text",
      name,
      type,
      multiline: false,
      label: label.length > 0 ? label : nameText,
      value: value ?? "",
      placeholder: placeholderAttr(control),
      required,
      min: numberAttr(control, "min"),
      max: numberAttr(control, "max"),
      pattern: control.attrs.get("pattern"),
      minLength: numberAttr(control, "minlength"),
      maxLength: numberAttr(control, "maxlength"),
      rows: 1,
    });
  }

  #addField(field: FormField): FieldBlock {
    const block: FieldBlock = { kind: "field", field };
    this.#fields.push(field);
    this.#section.blocks.push(block);
    return block;
  }
}

/** Reads omp's `ask` form HTML exactly as omp does: the first `form`, else
 *  the whole document. */
export function parseAskForm(html: string): ParsedForm {
  const root = parseHtml(html);
  const form = descendants(root, FORMS)[0];
  return new FormReader(form ?? root).read();
}

// ---------------------------------------------------------------------------
// omp's titles, labels and checks (html-form/data.ts, the collab dialog)

/** omp's `sanitizeCarriageReturns`: CRLF to LF, other carriage-return runs to a space. */
function flattenCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replaceAll("\r\n", "\n").replace(/\r+/g, " ");
}

/** omp's `flattenLine`: every whitespace run one space, trimmed. */
function flattenLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** omp's `disambiguateDisplayLabels`: a label already taken (the reserved ones included) gets
 *  ` (2)`, ` (3)` … */
function uniqueLabels(
  labels: readonly string[],
  reserved: readonly string[],
): string[] {
  const taken = new Set(reserved);
  return labels.map((raw) => {
    const label = flattenCarriageReturns(raw);
    let unique = label;
    for (let count = 2; taken.has(unique); count++)
      unique = `${label} (${count})`;
    taken.add(unique);
    return unique;
  });
}

/** omp's title for each field (`fieldQuestions`, then `sanitizeCarriageReturns`), keyed by field. */
export function fieldTitles(form: ParsedForm): Map<FormField, string> {
  const titles = new Map<FormField, string>();
  for (const section of form.sections) {
    const sectionTitle = spanText(section.title);
    // The text block right before a field; any other block clears it.
    let before = "";
    for (const block of section.blocks) {
      if (block.kind !== "field") {
        before = block.kind === "text" ? spanText(block.spans) : "";
        continue;
      }
      const field = block.field;
      const onlyOption =
        field.kind === "choice" && field.options.length === 1
          ? spanText(field.options[0]?.label ?? [])
          : "";
      const title =
        spanText(field.label) ||
        before ||
        sectionTitle ||
        onlyOption ||
        field.name;
      titles.set(
        field,
        flattenCarriageReturns(title.replace(/\s+/g, " ").trim()),
      );
      before = "";
    }
  }
  return titles;
}

/** Indexes into field.options of the enabled ones, in order. */
export function enabledOptions(field: ChoiceField): number[] {
  return field.options.flatMap((option, index) =>
    option.disabled ? [] : [index],
  );
}

/** omp's select labels for the enabled options (carriage returns flattened, trimmed label or value, made unique against the two reserved labels). */
export function optionLabels(field: ChoiceField): string[] {
  return uniqueLabels(
    enabledOptions(field).map((index) => {
      const option = field.options[index];
      if (!option) return "";
      return flattenCarriageReturns(
        spanText(option.label).trim() || option.value,
      );
    }),
    [OTHER_LABEL, NEXT_LABEL],
  );
}

/** Whether omp asks this field at all (named; a choice needs an enabled option or `other`). */
export function asksField(field: FormField): boolean {
  if (!field.name) return false;
  return (
    field.kind === "text" ||
    field.other ||
    field.options.some((option) => !option.disabled)
  );
}

function initialChoice(field: ChoiceField): ChoiceValue {
  // As omp's form: every checked box; a single choice keeps its last checked.
  const picks = new Set<number>();
  for (const [index, option] of field.options.entries()) {
    if (!option.checked) continue;
    if (!field.multi) picks.clear();
    picks.add(index);
  }
  return { kind: "choice", picks, text: "" };
}

/** The starting value of a field: checked options, empty other text; a text field's value. */
export function initialValue(field: FormField): FieldValue {
  return field.kind === "choice"
    ? initialChoice(field)
    : { kind: "text", value: field.value };
}

/** Whether a choice field submits an array (a checkbox group, a multi-select)
 *  rather than one value (omp's `isArrayChoice`). */
export function isArrayChoice(field: ChoiceField): boolean {
  return field.multi && field.options.length > 1;
}

/** omp's `choiceValue`: what a choice field submits for its checked option
 *  indexes (into `field.options`) and, when the user gave one, its own
 *  `Other` answer. The typed text stands in for a single choice's value, or
 *  joins a group's array. Undefined when the field submits nothing; blank
 *  text counts as no answer. */
export function choiceValue(
  field: ChoiceField,
  checked: ReadonlySet<number>,
  other?: string,
): HtmlFormValue | undefined {
  const typed = field.other ? other?.trim() : undefined;
  const values = field.options.flatMap((option, index) =>
    checked.has(index) && !option.disabled ? [option.value] : [],
  );
  if (isArrayChoice(field)) return typed ? [...values, typed] : values;
  return typed || values[0];
}

/** omp's `textValue`: a number for a non-empty numeric `number`/`range`
 *  input, else the text. */
export function textValue(field: TextField, text: string): HtmlFormValue {
  if (
    (field.type === "number" || field.type === "range") &&
    text.trim() !== ""
  ) {
    const number = Number(text);
    if (Number.isFinite(number)) return number;
  }
  return text;
}

/** omp's `fieldError`: why `value` (as the form submits it) is not an
 *  acceptable answer for `field`, or undefined when it is. Enforces
 *  `required`, numeric `min`/`max`, `minlength`/`maxlength`, the `email` and
 *  `url` shapes and `pattern` (anchored; an invalid pattern is ignored). */
export function fieldError(
  field: FormField,
  value: HtmlFormValue | undefined,
): string | undefined {
  if (field.kind === "choice") {
    const empty =
      value === undefined || (Array.isArray(value) && value.length === 0);
    if (!field.required || !empty) return undefined;
    return isArrayChoice(field) ? "Select at least one" : "Required";
  }
  const text = value === undefined ? "" : String(value);
  if (text.trim() === "") return field.required ? "Required" : undefined;
  if (field.type === "number" || field.type === "range") {
    const number = Number(text);
    if (!Number.isFinite(number)) return "Enter a number";
    if (field.min !== undefined && number < field.min)
      return `Must be at least ${field.min}`;
    if (field.max !== undefined && number > field.max)
      return `Must be at most ${field.max}`;
  }
  if (field.minLength !== undefined && text.length < field.minLength)
    return `Needs at least ${field.minLength} characters`;
  if (field.maxLength !== undefined && text.length > field.maxLength)
    return `At most ${field.maxLength} characters`;
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(text))
    return "Enter an email address";
  if (field.type === "url" && !URL.canParse(text)) return "Enter a full URL";
  if (field.pattern && fullMatch(field.pattern)?.test(text) === false) {
    const shown =
      field.pattern.length > 40
        ? `${field.pattern.slice(0, 39)}\u2026`
        : field.pattern;
    return `Must match ${shown}`;
  }
  return undefined;
}

function fullMatch(pattern: string): RegExp | undefined {
  try {
    return new RegExp(`^(?:${pattern})$`, "v");
  } catch {
    return undefined;
  }
}

/** omp's validation message (`fieldError`) for the value, or undefined when valid. A choice is empty when it has no enabled pick and no trimmed `other` text. */
export function validateField(
  field: FormField,
  value: FieldValue,
): string | undefined {
  if (field.kind === "text") {
    const entered = value?.kind === "text" ? value.value : field.value;
    // omp's editor answer: a single-line field's line breaks become spaces.
    return fieldError(
      field,
      textValue(
        field,
        field.multiline ? entered : entered.replace(/[\r\n]+/g, " "),
      ),
    );
  }
  const { picks, text } =
    value?.kind === "choice" ? value : initialChoice(field);
  return fieldError(field, choiceValue(field, picks, text));
}

/** Whether omp's select labels are the field's labels, then only omp's own entries. */
function sameLabels(own: readonly string[], asked: readonly string[]): boolean {
  return (
    asked.length >= own.length &&
    own.every((label, index) => asked[index] === label) &&
    asked.slice(own.length).every((label) => inTable(TRAILING_LABELS, label))
  );
}

/** Index of the block a card asks its question with: its first text block,
 *  or -1 (omp's `cardTitle`). */
function cardTitle(card: SwipeCard): number {
  return card.blocks.findIndex((block) => block.kind === "text");
}

/** omp's `cardQuestion`: a card's first text block, else its first
 *  picture's alt text, else its name. */
function cardText(card: SwipeCard): string {
  const title = card.blocks[cardTitle(card)];
  if (title?.kind === "text") return flattenLine(spanText(title.spans));
  for (const block of card.blocks)
    if ((block.kind === "image" || block.kind === "svg") && block.alt)
      return flattenLine(block.alt);
  return card.name;
}

/** omp's title for a card's select (`cardQuestion`, then
 *  `sanitizeCarriageReturns`): its first text block, else its first
 *  picture's alt text, else its name. */
export function cardQuestion(card: SwipeCard): string {
  return flattenCarriageReturns(cardText(card));
}

/** omp's select labels for a card's two sides, made unique against `Skip`. */
export function cardLabels(card: SwipeCard): [yes: string, no: string] {
  const [yes = card.yes, no = card.no] = uniqueLabels(
    [card.yes, card.no],
    [SKIP_CARD_LABEL],
  );
  return [yes, no];
}

// omp walks a remote client through every field asksField takes, in order,
// then through every named card. A position in that walk is an index into
// form.fields, or form.fields.length plus an index into form.cards.

/** The named cards omp asks from position `from` on. */
function askedCards(form: ParsedForm, from: number): SwipeCard[] {
  return form.cards
    .slice(Math.max(0, from - form.fields.length))
    .filter((card) => card.name !== "");
}

/** How many questions omp asks from position `from` on. */
export function askedCount(form: ParsedForm, from: number): number {
  return (
    form.fields.slice(from).filter(asksField).length +
    askedCards(form, from).length
  );
}

/** The position omp asks in `question`, or undefined. A field matches by its
 *  title, and a choice by the question's option labels minus trailing
 *  `Other (type your own)`/`Next →`/`Chat about this` equal to optionLabels;
 *  an editor question has no options and matches a text field. A named card
 *  matches by its title and exactly its two labels, then `Skip`. Several
 *  fields (or several cards) that match the same question are ambiguous: the
 *  answer would land on the wrong one, so there is no position. */
export function findQuestionField(
  form: ParsedForm,
  question: InteractionQuestion,
): number | undefined {
  const titles = fieldTitles(form);
  const asked = question.options?.map((option) => option.label);
  const matchesField = (field: FormField): boolean => {
    if (!asksField(field) || titles.get(field) !== question.question)
      return false;
    if (asked === undefined) return field.kind === "text";
    return field.kind === "choice" && sameLabels(optionLabels(field), asked);
  };
  const index = form.fields.findIndex(matchesField);
  if (index >= 0)
    return index === form.fields.findLastIndex(matchesField)
      ? index
      : undefined;
  if (asked === undefined) return undefined;
  const matchesCard = (card: SwipeCard): boolean => {
    if (card.name === "" || cardQuestion(card) !== question.question)
      return false;
    const labels = [...cardLabels(card), SKIP_CARD_LABEL];
    return (
      asked.length === labels.length &&
      labels.every((label, at) => asked[at] === label)
    );
  };
  const card = form.cards.findIndex(matchesCard);
  if (card < 0 || card !== form.cards.findLastIndex(matchesCard))
    return undefined;
  return form.fields.length + card;
}

/** The reply: every field from position `from` on that asksField, in order,
 *  built from `values` (missing value = initialValue), then every named card
 *  from there with its verdict from `verdicts` (missing = skipped). Choice
 *  picks map to indexes into optionLabels (enabled options only); `text` only
 *  when field.other and the trimmed text is non-empty. */
export function formAnswers(
  form: ParsedForm,
  from: number,
  values: ReadonlyMap<FormField, FieldValue>,
  verdicts: ReadonlyMap<SwipeCard, boolean>,
): FormFieldAnswer[] {
  const titles = fieldTitles(form);
  const fields = form.fields
    .slice(from)
    .filter(asksField)
    .map((field): FormFieldAnswer => {
      const title = titles.get(field) ?? flattenCarriageReturns(field.name);
      const value = values.get(field);
      if (field.kind === "text")
        return {
          kind: "text",
          title,
          value: value?.kind === "text" ? value.value : field.value,
        };
      const { picks, text } =
        value?.kind === "choice" ? value : initialChoice(field);
      const other = text.trim();
      return {
        kind: "choice",
        title,
        options: optionLabels(field),
        multi: field.multi,
        picks: enabledOptions(field).flatMap((option, index) =>
          picks.has(option) ? [index] : [],
        ),
        ...(field.other && other ? { text: other } : {}),
      };
    });
  const cards = askedCards(form, from).map((card): FormFieldAnswer => {
    const [yes, no] = cardLabels(card);
    const verdict = verdicts.get(card);
    return {
      kind: "card",
      title: cardQuestion(card),
      yes,
      no,
      ...(verdict === undefined ? {} : { verdict }),
    };
  });
  return fields.concat(cards);
}

// ---------------------------------------------------------------------------
// omp's submitted data, answers and form text (html-form/data.ts), and the
// checks omp's `ask` refuses a form by (tools/ask.ts), for a host that answers
// the form itself: the bridge's shadow `ask` builds omp's own result from them.

/** One named field or card as its question and answer, both plain text
 *  (omp's `FormAnswer`: the `ask` result's `details.answers[]`). */
export interface AskAnswer {
  name: string;
  question: string;
  answer: string;
}

/** The prefix omp's answer text gives a choice's own (`Other`) answer. */
const OTHER_ANSWER = "Other";

/** omp's `defaultFormData`: what the form submits untouched (hidden inputs,
 *  preselected options, prefilled text). A null prototype keeps a control
 *  named `__proto__` an ordinary key. */
export function defaultFormData(form: ParsedForm): HtmlFormData {
  const data: HtmlFormData = Object.create(null);
  for (const [name, value] of form.hidden) data[name] = value;
  for (const field of form.fields) {
    if (!field.name) continue;
    const value =
      field.kind === "text"
        ? textValue(field, field.value)
        : choiceValue(
            field,
            new Set(
              field.options.flatMap((option, index) =>
                option.checked ? [index] : [],
              ),
            ),
          );
    if (value !== undefined) data[field.name] = value;
  }
  return data;
}

/** omp's `blockText`: the plain text of a context block (a paragraph or
 *  heading, a list, preformatted text, a table, a diagram's source);
 *  undefined for fields and pictures. */
export function blockText(block: FormBlock): string | undefined {
  switch (block.kind) {
    case "text":
      return spanText(block.spans);
    case "pre":
      return block.text;
    case "mermaid":
      return block.source;
    case "list":
      return block.items
        .map(
          (item, index) =>
            `${block.ordered ? `${index + 1}.` : "-"} ${spanText(item)}`,
        )
        .join("\n");
    case "table":
      return block.rows
        .map((cells) => cells.map((cell) => spanText(cell)).join(" | "))
        .join("\n");
    default:
      return undefined;
  }
}

/** omp's `cardContext`: a card's text besides its question, blank-line
 *  separated. */
export function cardContext(card: SwipeCard): string {
  const title = cardTitle(card);
  return card.blocks
    .flatMap((block, index) => {
      const text = index === title ? undefined : blockText(block);
      return text?.trim() ? [text] : [];
    })
    .join("\n\n");
}

/** omp's `formContext`: the form's section titles and context blocks as
 *  plain text, in order, without the text that already is a named field's
 *  question; blank parts dropped. omp's one-at-a-time walk puts it ahead of
 *  the first card. */
export function formContext(form: ParsedForm): string[] {
  const questions = new Set<string>();
  for (const [field, question] of fieldTitles(form))
    if (field.name) questions.add(question);
  const parts: string[] = [];
  for (const section of form.sections) {
    for (const text of [
      spanText(section.title).trim(),
      ...section.blocks.map(blockText),
    ]) {
      if (text?.trim() && !questions.has(flattenLine(text))) parts.push(text);
    }
  }
  return parts;
}

/**
 * omp's `fieldContexts`: the form text each named field's prompt carries when
 * a host asks the form one field at a time. Section titles and context blocks
 * since the previous named field, text between the field's own options
 * (unless another named field sits among them), and, for the last field, the
 * text after it; text that already is the field's question is left out.
 * Parts are blank-line separated; a field without context maps to `""`.
 */
export function fieldContexts(form: ParsedForm): Map<FormField, string> {
  const questions = fieldTitles(form);
  const parts = new Map<FormField, string[]>();
  let pending: string[] = [];
  let last: string[] | undefined;
  for (const section of form.sections) {
    const title = spanText(section.title).trim();
    if (title) pending.push(title);
    // Text between a group's options stays with the group until `ownerEnd`,
    // unless a named field sits among those options: it then goes with the
    // field it precedes.
    let owner: string[] | undefined;
    let ownerEnd = 0;
    for (const [index, block] of section.blocks.entries()) {
      if (block.kind === "field") {
        if (!block.field.name) continue;
        const question = questions.get(block.field);
        const own = pending.filter((part) => flattenLine(part) !== question);
        parts.set(block.field, own);
        pending = [];
        last = own;
        owner = own;
        const end = block.optionsEnd ?? 0;
        const intervening = section.blocks.some(
          (later, at) =>
            at > index &&
            at < end &&
            later.kind === "field" &&
            later.field.name !== "",
        );
        ownerEnd = intervening ? 0 : end;
        continue;
      }
      const text = blockText(block);
      if (!text?.trim()) continue;
      if (owner && index < ownerEnd) owner.push(text);
      else pending.push(text);
    }
  }
  last?.push(...pending);
  const contexts = new Map<FormField, string>();
  for (const [field, own] of parts) contexts.set(field, own.join("\n\n"));
  return contexts;
}

/** omp's `answerText`: a field's submitted value as plain text, an option's
 *  value shown as its label and a choice's own answer as `Other: …`; `""`
 *  when it submitted nothing. */
export function answerText(
  field: FormField,
  value: HtmlFormValue | undefined,
): string {
  if (value === undefined) return "";
  if (field.kind === "text") return String(value);
  const labelOf = (raw: string): string => {
    const option = field.options.find((candidate) => candidate.value === raw);
    if (option) return flattenLine(spanText(option.label)) || raw;
    return field.other ? `${OTHER_ANSWER}: ${raw}` : raw;
  };
  return Array.isArray(value)
    ? value.map(labelOf).join(", ")
    : labelOf(String(value));
}

/** omp's `formAnswers` (the `ask` result's `details.answers`): every named
 *  field in form order, then every named card, its verdict shown as its
 *  side's label (`""` when skipped). */
export function askAnswers(form: ParsedForm, data: HtmlFormData): AskAnswer[] {
  const questions = fieldTitles(form);
  const answers: AskAnswer[] = [];
  for (const field of form.fields) {
    if (!field.name) continue;
    answers.push({
      name: field.name,
      question: questions.get(field) ?? field.name,
      answer: answerText(field, data[field.name]),
    });
  }
  for (const card of form.cards) {
    if (!card.name) continue;
    const value = data[card.name];
    answers.push({
      name: card.name,
      question: cardText(card),
      answer: value === true ? card.yes : value === false ? card.no : "",
    });
  }
  return answers;
}

/** A `<fieldset>` whose radios each carry a `name` of their own: its legend
 *  and those names. */
export interface SplitRadioFieldset {
  legend: string;
  names: string[];
}

/** omp's `splitRadioFieldsets`, which its `ask` refuses: fieldsets whose
 *  radios each sit in a group of their own, so a preselected one is
 *  submitted beside the user's pick as a second answer to one question. */
export function splitRadioFieldsets(form: ParsedForm): SplitRadioFieldset[] {
  const split: SplitRadioFieldset[] = [];
  for (const section of form.sections) {
    if (!section.fieldset) continue;
    const names: string[] = [];
    for (const block of section.blocks) {
      if (block.kind !== "field") continue;
      const field = block.field;
      if (field.kind !== "choice" || field.multi || field.select) continue;
      if (field.name && field.options.length === 1) names.push(field.name);
    }
    if (names.length > 1)
      split.push({ legend: spanText(section.title), names });
  }
  return split;
}

/** What keeps a `<booldeck>` form from being asked: named controls beside
 *  its cards, cards without a name (by their question, else `card N`) and
 *  names two cards share. */
export interface DeckProblems {
  fields: string[];
  unnamed: string[];
  duplicates: string[];
}

/** omp's `deckProblems`, which its `ask` refuses; undefined for a form
 *  without cards or with a sound deck. */
export function deckProblems(form: ParsedForm): DeckProblems | undefined {
  if (form.cards.length === 0) return undefined;
  const fields = [
    ...new Set(
      form.fields.flatMap((field) => (field.name ? [field.name] : [])),
    ),
  ];
  const unnamed = form.cards.flatMap((card, index) =>
    card.name ? [] : [cardText(card) || `card ${index + 1}`],
  );
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of form.cards) {
    if (name && seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  if (fields.length === 0 && unnamed.length === 0 && duplicates.size === 0)
    return undefined;
  return { fields, unnamed, duplicates: [...duplicates] };
}
