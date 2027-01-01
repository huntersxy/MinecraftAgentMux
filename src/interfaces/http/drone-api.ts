/**
 * HTTP API for the 3D third-person drone camera, replay timeline, and MP4
 * video export (`/api/drone/*`).
 */
import {
  renderDronePng,
  type DroneRenderMode,
  type DroneVoxelSnapshot,
  type RenderDroneOptions,
} from '../../runtime/render/drone-png.ts';
import type {
  DroneReplayRecorder,
  ExportDroneVideoOptions,
} from '../../runtime/render/drone-replay.ts';

export interface DroneCaptureOptions {
  readonly radius?: number;
  readonly yBelow?: number;
  readonly yAbove?: number;
  readonly label?: string;
  readonly includeInterior?: boolean;
}

export interface DroneApiServices {
  /** Returns the active session's replay recorder (or null when disconnected). */
  readonly getRecorder: () => DroneReplayRecorder | null;
  /** Captures a fresh live 3D voxel snapshot from the active backend. */
  readonly captureLive: (options?: DroneCaptureOptions) => DroneVoxelSnapshot | null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function numParam(url: URL, key: string): number | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseRenderOptions(url: URL): RenderDroneOptions {
  const rawMode = (url.searchParams.get('mode') ?? 'quad').toLowerCase();
  const mode: DroneRenderMode = rawMode === 'single' ? 'single' : 'quad';
  const cutawayRaw = url.searchParams.get('cutawayY');
  let cutawayY: number | null | undefined;
  if (cutawayRaw !== null && cutawayRaw.trim() !== '') {
    if (cutawayRaw === 'off' || cutawayRaw === 'none' || cutawayRaw === 'null') cutawayY = null;
    else {
      const parsed = Number(cutawayRaw);
      if (Number.isFinite(parsed)) cutawayY = Math.round(parsed);
    }
  }
  const width = numParam(url, 'width');
  const height = numParam(url, 'height');
  const yaw = numParam(url, 'yaw');
  const pitch = numParam(url, 'pitch');
  const zoom = numParam(url, 'zoom');
  const label = url.searchParams.get('label') ?? undefined;
  return {
    mode,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(yaw !== undefined ? { yaw } : {}),
    ...(pitch !== undefined ? { pitch } : {}),
    ...(zoom !== undefined ? { zoom } : {}),
    ...(cutawayY !== undefined ? { cutawayY } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

function parseCaptureOptions(url: URL): DroneCaptureOptions {
  const radius = numParam(url, 'radius');
  const yBelow = numParam(url, 'yBelow');
  const yAbove = numParam(url, 'yAbove');
  const label = url.searchParams.get('label') ?? undefined;
  return {
    ...(radius !== undefined ? { radius } : {}),
    ...(yBelow !== undefined ? { yBelow } : {}),
    ...(yAbove !== undefined ? { yAbove } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

export function createDroneApiHandler(
  services: DroneApiServices,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (path === '/api/drone/image' && (method === 'GET' || method === 'HEAD')) {
      const renderOptions = parseRenderOptions(url);
      const snap = services.captureLive({
        ...parseCaptureOptions(url),
        ...(renderOptions.cutawayY !== undefined && renderOptions.cutawayY !== null ? { includeInterior: true } : {}),
      });
      if (!snap) {
        return jsonResponse(503, { ok: false, error: { code: 'NO_ACTIVE_SESSION', message: 'No active in-world session for drone camera' } });
      }
      const rendered = renderDronePng(snap, renderOptions);
      return new Response(method === 'HEAD' ? null : new Uint8Array(rendered.png), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'cache-control': 'no-store',
          'x-drone-mode': rendered.mode,
          'x-drone-voxels': String(rendered.renderedVoxels),
        },
      });
    }

    if (path === '/api/drone/voxels' && method === 'GET') {
      const snap = services.captureLive(parseCaptureOptions(url));
      if (!snap) {
        return jsonResponse(503, { ok: false, error: { code: 'NO_ACTIVE_SESSION', message: 'No active in-world session for 3D voxel stream' } });
      }
      return jsonResponse(200, { ok: true, snapshot: snap });
    }

    if (path === '/api/drone/frames' && method === 'GET') {
      const recorder = services.getRecorder();
      if (!recorder) {
        return jsonResponse(200, { ok: true, frames: [], count: 0 });
      }
      const frames = recorder.list();
      return jsonResponse(200, { ok: true, frames, count: frames.length });
    }

    if (path === '/api/drone/snapshot' && method === 'POST') {
      const recorder = services.getRecorder();
      const snap = services.captureLive(parseCaptureOptions(url));
      if (!recorder || !snap) {
        return jsonResponse(503, { ok: false, error: { code: 'NO_ACTIVE_SESSION', message: 'No active in-world session to snapshot' } });
      }
      const summary = recorder.record(snap);
      return jsonResponse(201, { ok: true, frame: summary });
    }

    const frameMatch = /^\/api\/drone\/frames\/(\d+)\/image$/.exec(path);
    if (frameMatch && (method === 'GET' || method === 'HEAD')) {
      const recorder = services.getRecorder();
      if (!recorder) {
        return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'No replay recorder available' } });
      }
      const index = Number(frameMatch[1]);
      const png = recorder.renderFrame(index, parseRenderOptions(url));
      if (!png) {
        return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: `Replay frame ${String(index)} not found` } });
      }
      return new Response(method === 'HEAD' ? null : new Uint8Array(png), {
        status: 200,
        headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
      });
    }

    if (path === '/api/drone/video' && method === 'POST') {
      const recorder = services.getRecorder();
      if (!recorder) {
        return jsonResponse(503, { ok: false, error: { code: 'NO_ACTIVE_SESSION', message: 'No active session for video export' } });
      }
      let body: Record<string, unknown> = {};
      try {
        const text = await request.text();
        if (text.trim() !== '') {
          const parsed: unknown = JSON.parse(text);
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        }
      } catch {
        return jsonResponse(400, { ok: false, error: { code: 'INVALID_ARGS', message: 'Invalid JSON body' } });
      }
      const orbitOnly = body['orbit'] === true;
      let overrideSnap: DroneVoxelSnapshot | undefined;
      if (orbitOnly || recorder.size() === 0) {
        overrideSnap = services.captureLive({ radius: 14, label: 'LIVE' }) ?? undefined;
      }
      const cameraMode = body['cameraMode'] === 'world' ? 'world' : 'follow';
      const opts: ExportDroneVideoOptions = {
        ...(typeof body['fromIndex'] === 'number' ? { fromIndex: body['fromIndex'] } : {}),
        ...(typeof body['toIndex'] === 'number' ? { toIndex: body['toIndex'] } : {}),
        ...(body['mode'] === 'quad' ? { mode: 'quad' } : { mode: 'single' }),
        cameraMode,
        ...(typeof body['width'] === 'number' ? { width: body['width'] } : {}),
        ...(typeof body['height'] === 'number' ? { height: body['height'] } : {}),
        ...(typeof body['yaw'] === 'number' ? { yaw: body['yaw'] } : {}),
        ...(typeof body['pitch'] === 'number' ? { pitch: body['pitch'] } : {}),
        ...(orbitOnly
          ? {
              orbitDegrees: typeof body['orbitDegrees'] === 'number' ? body['orbitDegrees'] : 360,
              orbitFrames: typeof body['orbitFrames'] === 'number' ? body['orbitFrames'] : 24,
            }
          : { orbitDegrees: 0 }),
        ...(typeof body['fps'] === 'number' ? { fps: body['fps'] } : {}),
        ...(typeof body['cutawayY'] === 'number' || body['cutawayY'] === null ? { cutawayY: body['cutawayY'] } : {}),
      };
      try {
        const video = await recorder.exportMp4(opts, overrideSnap);
        return jsonResponse(200, {
          ok: true,
          video: {
            ...video,
            url: `/api/drone/videos/${video.id}.mp4`,
          },
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return jsonResponse(500, { ok: false, error: { code: 'VIDEO_EXPORT_FAILED', message: msg } });
      }
    }

    const vidMatch = /^\/api\/drone\/videos\/([a-zA-Z0-9_-]+)\.mp4$/.exec(path);
    if (vidMatch && (method === 'GET' || method === 'HEAD')) {
      const recorder = services.getRecorder();
      const id = vidMatch[1] ?? '';
      const entry = recorder?.getVideo(id) ?? null;
      if (!entry) {
        return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Video not found' } });
      }
      return new Response(method === 'HEAD' ? null : new Uint8Array(entry.data), {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(entry.data.length),
          'cache-control': 'no-store',
        },
      });
    }

    return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Drone route not found' } });
  };
}
