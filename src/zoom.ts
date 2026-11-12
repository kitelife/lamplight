/** The range the reader can zoom a document to. */
export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;

/** clampZoom keeps a zoom factor finite and in range. */
export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

/** wheelZoom maps one pinch wheel event (ctrl+wheel) to a zoom factor. */
export function wheelZoom(current: number, deltaY: number): number {
  return clampZoom(current * Math.exp(-deltaY * 0.0025));
}
