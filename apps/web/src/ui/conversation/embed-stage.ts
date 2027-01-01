/// <reference lib="dom" />
import type { Mark, Size } from "../../core/embed-notes";

/** What a note can mark a place on. */
export type Picture = HTMLImageElement | HTMLVideoElement;

/** What the picture's own snippet needs of its stage (`EmbedStage.svelte`). */
export interface StageView {
  /** A note is being written: what covers the picture steps aside. */
  readonly noting: boolean;
  /** Fills the screen with the stage. */
  fill(): void;
}

/** The size of the picture itself, in its own pixels; 0 by 0 until it is here. */
export function pictureSize(el: Picture): Size {
  return el instanceof HTMLVideoElement
    ? { width: el.videoWidth, height: el.videoHeight }
    : { width: el.naturalWidth, height: el.naturalHeight };
}

/** Where the picture is on the page in an element that keeps its shape
 *  (`object-fit: contain`), and how many CSS pixels one of its own takes. */
export function pictureBox(
  el: Picture,
): Size & { left: number; top: number; scale: number } {
  const box = el.getBoundingClientRect();
  const { width, height } = pictureSize(el);
  const scale = Math.min(box.width / width, box.height / height);
  return {
    width,
    height,
    scale,
    left: box.left + (box.width - width * scale) / 2,
    top: box.top + (box.height - height * scale) / 2,
  };
}

/** A mark on `on`, and whether it is large enough to be an area. */
export interface PlacedMark extends Mark {
  on: Picture;
  area: boolean;
}

/**
 * The time of the frame a video shows. Its clock can be ahead of that, so the
 * frame says it where the browser can tell; sound has only its clock.
 */
export class ShownFrame {
  #media: HTMLMediaElement | undefined;
  #shown: number | undefined;

  /** For `{@attach}`. */
  readonly watch = (media: HTMLMediaElement): (() => void) => {
    this.#media = media;
    this.#shown = undefined;
    let request = 0;
    const video =
      media instanceof HTMLVideoElement && "requestVideoFrameCallback" in media
        ? media
        : undefined;
    const next = (): void => {
      request =
        video?.requestVideoFrameCallback((_now, { mediaTime }) => {
          this.#shown = mediaTime;
          next();
        }) ?? 0;
    };
    next();
    return () => {
      video?.cancelVideoFrameCallback(request);
      if (this.#media === media) this.#media = undefined;
    };
  };

  /** In seconds; `fps` when it is known, as a slow frame shows for long. */
  time(fps = 30): number {
    const clock = this.#media?.currentTime ?? 0;
    return this.#shown !== undefined &&
      Math.abs(this.#shown - clock) < Math.max(0.5, 1.5 / fps)
      ? this.#shown
      : clock;
  }
}

/** Stops what plays while a note is written; the returned call plays it on. */
export function holdMedia(media: HTMLMediaElement | undefined): () => void {
  if (!media || media.paused) return () => undefined;
  media.pause();
  return () => void media.play().catch(() => undefined);
}
