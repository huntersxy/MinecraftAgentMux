/**
 * Public API of the HTTP interface layer.
 */
export { createMapApiHandler, handleMapRequest } from './map-api.ts';
export * from './layer-api.ts';
export {
  createAppHandler,
  createAppServer,
  DEFAULT_APP_HOST,
  DEFAULT_APP_PORT,
  MAX_APP_BODY_BYTES,
  startAppServer,
} from './app-server.ts';
export type {
  AppCallerResolver,
  AppMcpOptions,
  AppRequestHandler,
  AppServer,
  AppServerAddress,
  AppServerErrorDetail,
  AppServerErrorResponse,
  AppServerOptions,
  AppServerServices,
  SessionControlPort,
} from './app-server.ts';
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
