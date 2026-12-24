/**
 * Public API of the HTTP interface layer.
 */
export { createMapApiHandler, handleMapRequest } from './map-api.ts';
export * from './layer-api.ts';
export type {
  MapApiErrorResponse,
  MapApiHealthResponse,
  MapApiHotspotResponse,
  MapApiHotspotsResponse,
  MapApiImageMetaResponse,
  MapApiLegendResponse,
  MapApiRefreshResponse,
  MapApiSceneResponse,
  MapApiScopesResponse,
  MapApiServices,
  MapApiSession,
  MapAtlasReader,
  MapHotspotSummary,
  MapRefreshPort,
  MapRefreshRequest,
  MapRefreshResult,
  MapScopeCandidate,
  MapScopeDescriptor,
  MapScopeListProvider,
  MapScopeResolver,
  MapScopeSummary,
  MapServiceFactory,
  MapServiceFactoryContext,
} from './map-types.ts';
