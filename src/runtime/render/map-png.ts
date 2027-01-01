/** Compatibility names for the sparse RTS surface renderer. */
export {
  encodePngRgba,
  renderRtsSurfacePng as renderMapPng,
  renderRtsSurfaceImage as renderMapImage,
} from './rts-surface.ts';
export type {
  RenderMapPngOptions,
  RenderMapPngResult,
  MapImageResult,
  MapMarkerPlacement,
  MapMarkerSkipReason,
} from './rts-surface.ts';
