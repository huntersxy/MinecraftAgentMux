/**
 * In-memory (and optional disk-backed) 3D drone replay ring buffer + MP4 video
 * exporter powered by the system `ffmpeg` binary when installed.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  renderDronePng,
  type DroneRenderMode,
  type DroneVoxelSnapshot,
  type RenderDroneOptions,
} from './drone-png.ts';

const execFileAsync = promisify(execFile);

export interface DroneReplaySummary {
  readonly index: number;
  readonly capturedAt: number;
  readonly dimension: string;
  readonly self: DroneVoxelSnapshot['self'];
  readonly voxelCount: number;
  readonly entityCount: number;
  readonly hostileCount: number;
  readonly label: string | null;
}

export interface ExportDroneVideoOptions {
  /** Frame indices to include (defaults to all recorded frames). */
  readonly fromIndex?: number;
  readonly toIndex?: number;
  /** Render mode for each frame (default `single`). */
  readonly mode?: DroneRenderMode;
  readonly width?: number;
  readonly height?: number;
  /** Base camera yaw in degrees (kept fixed across frames unless orbitDegrees != 0). */
  readonly yaw?: number;
  readonly pitch?: number;
  /** Optional smooth orbit sweep across video frames (default 0 = fixed camera). */
  readonly orbitDegrees?: number;
  /**
   * Camera framing mode:
   * - `follow` (default): fixed angle tracking `frame.self` on every frame.
   * - `world`: fixed angle AND fixed world point (CCTV / timelapse on a build site).
   */
  readonly cameraMode?: 'follow' | 'world';
  /** Cutaway height override. */
  readonly cutawayY?: number | null;
  /** Video framerate (default 6 fps for follow replay). */
  readonly fps?: number;
  /** Only used when explicitly requesting an orbit tour on a single frame. */
  readonly orbitFrames?: number;
}

export interface ExportDroneVideoResult {
  readonly id: string;
  readonly path: string;
  readonly mimeType: 'video/mp4';
  readonly frameCount: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export interface DroneReplayRecorderOptions {
  readonly maxFrames?: number;
  readonly videoDir?: string;
}

export class DroneReplayRecorder {
  private readonly maxFrames: number;
  private readonly frames: DroneVoxelSnapshot[] = [];
  private readonly videos = new Map<string, ExportDroneVideoResult>();
  private readonly videoDir: string | null;
  private videoCounter = 0;

  constructor(options: DroneReplayRecorderOptions = {}) {
    const rawMax = options.maxFrames ?? 120;
    this.maxFrames = Math.max(8, Math.min(600, Math.floor(rawMax)));
    this.videoDir = options.videoDir ?? null;
  }

  record(snapshot: DroneVoxelSnapshot): DroneReplaySummary {
    if (this.frames.length >= this.maxFrames) {
      this.frames.shift();
    }
    this.frames.push(snapshot);
    return toSummary(snapshot, this.frames.length - 1);
  }

  /**
   * Record only when the actor visibly changed (position >= 0.6 blocks, HP/food/
   * held-item/voxel-count changed) or >= idleHeartbeatMs elapsed.
   */
  recordIfChanged(snapshot: DroneVoxelSnapshot, idleHeartbeatMs = 10_000): DroneReplaySummary | null {
    const last = this.frames[this.frames.length - 1];
    if (!last) return this.record(snapshot);
    const dt = snapshot.capturedAt - last.capturedAt;
    const dist = Math.hypot(
      snapshot.self.x - last.self.x,
      snapshot.self.y - last.self.y,
      snapshot.self.z - last.self.z,
    );
    const hpChanged = snapshot.self.health !== last.self.health;
    const foodChanged = snapshot.self.food !== last.self.food;
    const itemChanged = snapshot.self.heldItem !== last.self.heldItem;
    const worldChanged = snapshot.voxels.length !== last.voxels.length;
    const threatChanged = snapshot.entities.filter((e) => e.isHostile).length
      !== last.entities.filter((e) => e.isHostile).length;
    if (dist >= 0.6 || hpChanged || foodChanged || itemChanged || worldChanged || threatChanged || dt >= idleHeartbeatMs) {
      return this.record(snapshot);
    }
    return null;
  }

  size(): number {
    return this.frames.length;
  }

  list(): readonly DroneReplaySummary[] {
    return this.frames.map((frame, index) => toSummary(frame, index));
  }

  get(index: number): DroneVoxelSnapshot | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.frames.length) return null;
    return this.frames[index] ?? null;
  }

  latest(): DroneVoxelSnapshot | null {
    return this.frames[this.frames.length - 1] ?? null;
  }

  renderFrame(index: number, options: RenderDroneOptions = {}): Buffer | null {
    const frame = this.get(index);
    if (!frame) return null;
    return renderDronePng(frame, {
      ...options,
      sourceMode: 'cached',
      label: options.label ?? `REPLAY #${String(index + 1)}/${String(this.frames.length)}`,
    }).png;
  }

  getVideo(id: string): { readonly meta: ExportDroneVideoResult; readonly data: Buffer } | null {
    const meta = this.videos.get(id);
    if (!meta) return null;
    try {
      return { meta, data: readFileSync(meta.path) };
    } catch {
      return null;
    }
  }

  async exportMp4(
    options: ExportDroneVideoOptions = {},
    overrideSnapshot?: DroneVoxelSnapshot,
  ): Promise<ExportDroneVideoResult> {
    const mode: DroneRenderMode = options.mode === 'quad' ? 'quad' : 'single';
    const width = ensureEven(clampInt(options.width, 256, 1280, mode === 'quad' ? 896 : 640));
    const height = ensureEven(clampInt(options.height, 192, 960, mode === 'quad' ? 672 : 480));
    const baseYaw = typeof options.yaw === 'number' && Number.isFinite(options.yaw) ? options.yaw : 45;
    const pitch = typeof options.pitch === 'number' && Number.isFinite(options.pitch) ? options.pitch : 32;
    const orbitDegrees = typeof options.orbitDegrees === 'number' && Number.isFinite(options.orbitDegrees)
      ? options.orbitDegrees
      : 0;

    let selected: DroneVoxelSnapshot[];
    if (overrideSnapshot) {
      selected = [overrideSnapshot];
    } else {
      const from = clampInt(options.fromIndex, 0, Math.max(0, this.frames.length - 1), 0);
      const to = clampInt(options.toIndex, from, Math.max(0, this.frames.length - 1), Math.max(0, this.frames.length - 1));
      selected = this.frames.slice(from, to + 1);
    }
    if (selected.length === 0) {
      throw new Error('No recorded drone frames available for video export');
    }

    const workDir = mkdtempSync(join(tmpdir(), 'mc-drone-vid-'));
    try {
      let frameCount = 0;
      const cameraMode = options.cameraMode === 'world' ? 'world' : 'follow';
      const wantOrbitTour = orbitDegrees !== 0 && selected.length === 1 && (options.orbitFrames ?? 0) > 1;
      const singleOrbitCount = wantOrbitTour
        ? clampInt(options.orbitFrames, 12, 72, 24)
        : 0;
      const fps = clampInt(options.fps, 1, 30, singleOrbitCount > 0 ? 12 : 6);
      const anchor = selected[selected.length - 1] ?? selected[0];
      const worldCenter = anchor
        ? { x: anchor.self.x, y: anchor.self.y, z: anchor.self.z }
        : undefined;

      if (singleOrbitCount > 0) {
        const snap = selected[0];
        if (!snap) throw new Error('Missing snapshot');
        for (let i = 0; i < singleOrbitCount; i += 1) {
          const yaw = (baseYaw + (orbitDegrees * i) / singleOrbitCount) % 360;
          const rendered = renderDronePng(snap, {
            sourceMode: 'cached',
            mode,
            width,
            height,
            yaw,
            pitch,
            cutawayY: options.cutawayY ?? null,
            label: `ORBIT ${String(Math.round(yaw))}DEG`,
          });
          writeFileSync(join(workDir, `frame_${String(i).padStart(4, '0')}.png`), rendered.png);
          frameCount += 1;
        }
      } else {
        for (let i = 0; i < selected.length; i += 1) {
          const snap = selected[i];
          if (!snap) continue;
          const center = cameraMode === 'world' && worldCenter !== undefined
            ? worldCenter
            : { x: snap.self.x, y: snap.self.y, z: snap.self.z };
          const camTag = cameraMode === 'world' ? 'CCTV' : 'FOLLOW';
          const rendered = renderDronePng(snap, {
            sourceMode: 'cached',
            mode,
            width,
            height,
            yaw: baseYaw,
            pitch,
            center,
            cutawayY: options.cutawayY ?? null,
            label: `${camTag} #${String(i + 1)}/${String(selected.length)}`,
          });
          writeFileSync(join(workDir, `frame_${String(i).padStart(4, '0')}.png`), rendered.png);
          frameCount += 1;
        }
      }

      this.videoCounter += 1;
      const id = `drone-${String(Date.now())}-${String(this.videoCounter)}`;
      const outDir = this.videoDir ?? join(tmpdir(), 'mc-agent-drone-videos');
      mkdirSync(outDir, { recursive: true });
      const outPath = join(outDir, `${id}.mp4`);

      await execFileAsync('ffmpeg', [
        '-y',
        '-framerate', String(fps),
        '-i', join(workDir, 'frame_%04d.png'),
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        outPath,
      ]);

      const data = readFileSync(outPath);
      const result: ExportDroneVideoResult = {
        id,
        path: outPath,
        mimeType: 'video/mp4',
        frameCount,
        fps,
        width,
        height,
        bytes: data.length,
      };
      this.videos.set(id, result);
      while (this.videos.size > 16) {
        const oldestKey = this.videos.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.videos.get(oldestKey);
        this.videos.delete(oldestKey);
        if (oldest !== undefined) rmSync(oldest.path, { force: true });
      }
      return result;
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  dispose(): void {
    for (const entry of this.videos.values()) {
      rmSync(entry.path, { force: true });
    }
    this.videos.clear();
  }
}

function toSummary(snapshot: DroneVoxelSnapshot, index: number): DroneReplaySummary {
  return {
    index,
    capturedAt: snapshot.capturedAt,
    dimension: snapshot.dimension,
    self: snapshot.self,
    voxelCount: snapshot.voxels.length,
    entityCount: snapshot.entities.length,
    hostileCount: snapshot.entities.filter((e) => e.isHostile).length,
    label: snapshot.label ?? null,
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function ensureEven(n: number): number {
  return n % 2 === 0 ? n : n - 1;
}
