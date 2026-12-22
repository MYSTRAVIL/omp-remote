/**
 * Mermaid diagrams as drawings (`Figure.svelte`). `beautiful-mermaid` lays a
 * diagram out without a DOM and returns an svg string, so nothing meets the
 * app's style policy. It knows the kinds omp's own terminal draws: flowchart,
 * state, sequence, class, ER and xychart. It is large (its layout engine) and
 * slow to start, so it runs in a worker that starts with the first diagram.
 */
import { SvelteMap } from "svelte/reactivity";
import type { FigurePalette, FigureSvg } from "./figure-svg";
import { drawSvg } from "./figure-svg";
import type { MermaidAnswer, MermaidRequest } from "./mermaid-worker";

/** The renderer asks Google for its font, which an image cannot load. */
const FONT_IMPORT = /@import url\([^)]*\);/;

/** What the worker answered, by source and palette; undefined for a source it
 *  does not know. Kept for the page's life (some 10 KB each), so a session
 *  opened again shows its diagrams at once. */
const drawings = new SvelteMap<string, FigureSvg | undefined>();
/** The drawings asked for and not answered yet. */
const asked = new Set<string>();
/** What to do with each answer, by request id. */
const waiting = new Map<number, (svg: string | undefined) => void>();
let worker: Worker | undefined;
let requests = 0;

function start(): Worker {
  const started = new Worker(new URL("./mermaid-worker.ts", import.meta.url), {
    type: "module",
  });
  started.onmessage = ({ data }: MessageEvent<MermaidAnswer>) => {
    waiting.get(data.id)?.(data.svg);
    waiting.delete(data.id);
  };
  // It could not load (offline, or a deploy replaced the file): what waits
  // stays source, and the next time it is drawn asks a new worker.
  started.onerror = () => {
    started.terminate();
    worker = undefined;
    waiting.clear();
    asked.clear();
  };
  return started;
}

/**
 * `source` drawn in the palette's colours; undefined until the worker has
 * laid it out (the reader runs again then), and for a kind or a source it does
 * not know.
 */
export function drawMermaid(
  source: string,
  palette: FigurePalette,
): FigureSvg | undefined {
  const key = JSON.stringify([source, palette]);
  // Read first: the reader runs again once the answer is in.
  if (drawings.has(key) || asked.has(key)) return drawings.get(key);

  asked.add(key);
  requests += 1;
  waiting.set(requests, (svg) => {
    asked.delete(key);
    drawings.set(
      key,
      svg === undefined
        ? undefined
        : drawSvg(svg.replace(FONT_IMPORT, ""), palette),
    );
  });
  worker ??= start();
  const request: MermaidRequest = {
    id: requests,
    source,
    options: {
      bg: palette.bg,
      fg: palette.fg,
      line: palette.muted,
      accent: palette.accent,
      muted: palette.muted,
      surface: palette.surface,
      border: palette.border,
      padding: 8,
      transparent: true,
    },
  };
  worker.postMessage(request);
  return undefined;
}
