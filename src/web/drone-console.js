/**
 * 3D Drone Camera & Replay Workbench Controller for MinecraftAgentMux WebUI.
 * Preserves all existing drone rendering, timeline replay, and MP4 export
 * controls while adding a live aerospace telemetry strip from `/api/status`.
 */

const THEME_STORAGE_KEY = 'mcagent.map.theme';

function byId(id) {
  return document.getElementById(id);
}

function fmtNum(val, digits = 1, fallback = '—') {
  return typeof val === 'number' && Number.isFinite(val) ? val.toFixed(digits) : fallback;
}

function initThemeToggle(btn) {
  const apply = (mode) => {
    if (mode === 'dark' || mode === 'light') {
      document.documentElement.setAttribute('data-theme', mode);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  };
  let saved = '';
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY) || '';
  } catch {
    saved = '';
  }
  apply(saved);

  if (btn) {
    btn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      const next = current === 'light' ? 'dark' : 'light';
      apply(next);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
    });
  }
}

function initDroneConsole() {
  const els = {
    img: byId('droneImg'),
    sourceBadge: byId('sourceBadge'),
    status: byId('statusText'),
    yaw: byId('yaw'),
    pitch: byId('pitch'),
    radius: byId('radius'),
    cutEnable: byId('cutEnable'),
    cutY: byId('cutY'),
    yawVal: byId('yawVal'),
    pitchVal: byId('pitchVal'),
    radiusVal: byId('radiusVal'),
    cutVal: byId('cutVal'),
    btnModeQuad: byId('btnModeQuad'),
    btnModeSingle: byId('btnModeSingle'),
    btnSnap: byId('btnSnap'),
    btnRefresh: byId('btnRefresh'),
    btnAuto: byId('btnAuto'),
    btnBackLive: byId('btnBackLive'),
    btnPlay: byId('btnPlay'),
    btnLoadFrames: byId('btnLoadFrames'),
    timeline: byId('timelineSlider'),
    frameCount: byId('frameCount'),
    frameInfo: byId('frameInfo'),
    btnOrbitMp4: byId('btnOrbitMp4'),
    btnReplayMp4: byId('btnReplayMp4'),
    camMode: byId('camMode'),
    vidFps: byId('vidFps'),
    fpsVal: byId('fpsVal'),
    videoStatus: byId('videoStatus'),
    videoPlayer: byId('videoPlayer'),
    videoDownload: byId('videoDownload'),
    themeBtn: byId('btnTheme'),
    // Live telemetry strip
    telLink: byId('telLink'),
    telPos: byId('telPos'),
    telAtt: byId('telAtt'),
    telVitals: byId('telVitals'),
    telScene: byId('telScene'),
  };

  initThemeToggle(els.themeBtn);

  let mode = 'quad';
  let liveMode = true;
  let frames = [];
  let autoTimer = null;
  let playTimer = null;

  function buildQuery() {
    const p = new URLSearchParams();
    p.set('mode', mode);
    p.set('yaw', els.yaw.value);
    p.set('pitch', els.pitch.value);
    p.set('radius', els.radius.value);
    if (els.cutEnable.checked) p.set('cutawayY', els.cutY.value);
    p.set('_t', String(Date.now()));
    return p.toString();
  }

  function refreshImage() {
    if (liveMode) {
      els.sourceBadge.textContent = '实时画面';
      els.sourceBadge.dataset.tone = 'ok';
      els.status.textContent = '渲染中…';
      els.img.src = `/api/drone/image?${buildQuery()}`;
    } else if (frames.length > 0) {
      const idx = Number(els.timeline.value);
      const f = frames[idx];
      els.sourceBadge.textContent = `历史帧 #${idx + 1}/${frames.length}`;
      els.sourceBadge.dataset.tone = 'accent';
      els.frameInfo.textContent = f
        ? `${new Date(f.capturedAt).toLocaleTimeString()} · POS (${Math.round(f.self.x)},${Math.round(f.self.y)},${Math.round(f.self.z)}) · HP ${Math.round(f.self.health ?? 0)} · 敌对 ${f.hostileCount} · ${f.voxelCount} 体素`
        : '';
      els.img.src = `/api/drone/frames/${idx}/image?${buildQuery()}`;
    }
  }

  els.img.onload = () => {
    els.status.textContent = `已更新 ${new Date().toLocaleTimeString()}`;
  };
  els.img.onerror = () => {
    els.status.textContent = '无法获取无人机画面（请确认游戏会话已连接）';
  };

  async function loadFrames() {
    try {
      const res = await fetch('/api/drone/frames');
      const data = await res.json();
      frames = Array.isArray(data?.frames) ? data.frames : [];
      els.frameCount.textContent = String(frames.length);
      els.timeline.max = String(Math.max(0, frames.length - 1));
      if (frames.length > 0 && Number(els.timeline.value) >= frames.length) {
        els.timeline.value = String(frames.length - 1);
      }
      const latest = frames[frames.length - 1];
      if (els.telScene) {
        els.telScene.textContent = latest
          ? `${latest.voxelCount} 体素 · ${latest.entityCount} 实体 · ${latest.hostileCount} 敌对`
          : '暂无录制帧';
      }
    } catch {
      if (els.telScene) els.telScene.textContent = '帧表读取失败';
    }
  }

  async function pollTelemetry() {
    try {
      const res = await fetch('/api/status', { headers: { accept: 'application/json' } });
      const data = await res.json();
      const r = data?.result;
      const s = r?.state;
      const connected = Boolean(r?.connected);

      if (els.telLink) {
        els.telLink.textContent = connected
          ? `● ${r.username ?? 'Agent'} · ${r.host ?? ''}:${r.port ?? ''}`
          : '○ 待命离线';
        els.telLink.dataset.tone = connected ? 'ok' : 'muted';
      }
      if (els.telPos) {
        els.telPos.textContent = s?.position
          ? `${fmtNum(s.position.x, 1)}, ${fmtNum(s.position.y, 1)}, ${fmtNum(s.position.z, 1)}`
          : '—';
      }
      if (els.telAtt) {
        els.telAtt.textContent = typeof s?.yawDeg === 'number'
          ? `YAW ${fmtNum(s.yawDeg, 1)}° · PITCH ${fmtNum(s.pitchDeg, 1)}°`
          : '—';
      }
      if (els.telVitals) {
        const o2Val = typeof s?.oxygen === 'number' ? s.oxygen : (connected && !s?.inWater ? 20 : '—');
        els.telVitals.textContent = typeof s?.health === 'number'
          ? `HP ${fmtNum(s.health, 1)} · FOOD ${s.food ?? '—'} · O2 ${o2Val}`
          : '—';
      }
    } catch {
      // ignore transient poll failures
    }
  }

  function syncLabels() {
    els.yawVal.textContent = `${els.yaw.value}°`;
    els.pitchVal.textContent = `${els.pitch.value}°`;
    els.radiusVal.textContent = `${els.radius.value} 格`;
    els.cutY.disabled = !els.cutEnable.checked;
    els.cutVal.textContent = els.cutEnable.checked ? `Y=${els.cutY.value}` : '关闭';
    if (els.fpsVal) els.fpsVal.textContent = els.vidFps.value;
  }

  els.vidFps.addEventListener('input', syncLabels);

  ['yaw', 'pitch', 'radius', 'cutY', 'cutEnable'].forEach((id) => {
    els[id].addEventListener('input', syncLabels);
    els[id].addEventListener('change', () => {
      syncLabels();
      refreshImage();
    });
  });

  els.btnModeQuad.addEventListener('click', () => {
    mode = 'quad';
    els.btnModeQuad.classList.add('btn-primary');
    els.btnModeSingle.classList.remove('btn-primary');
    refreshImage();
  });

  els.btnModeSingle.addEventListener('click', () => {
    mode = 'single';
    els.btnModeSingle.classList.add('btn-primary');
    els.btnModeQuad.classList.remove('btn-primary');
    refreshImage();
  });

  els.btnRefresh.addEventListener('click', () => {
    liveMode = true;
    refreshImage();
  });

  function stopPlay() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    els.btnPlay.textContent = '播放回放';
  }

  els.btnBackLive.addEventListener('click', () => {
    stopPlay();
    liveMode = true;
    refreshImage();
  });

  els.btnLoadFrames.addEventListener('click', () => {
    void loadFrames();
  });

  els.btnSnap.addEventListener('click', async () => {
    try {
      const r = await fetch(`/api/drone/snapshot?${buildQuery()}`, { method: 'POST' });
      const d = await r.json();
      els.status.textContent = d.ok ? `已抓拍历史帧 #${d.frame.index + 1}` : (d.error?.message || '抓拍失败');
      await loadFrames();
    } catch (err) {
      els.status.textContent = `抓拍失败: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  els.timeline.addEventListener('input', () => {
    if (frames.length === 0) return;
    liveMode = false;
    refreshImage();
  });

  els.btnPlay.addEventListener('click', async () => {
    if (playTimer) {
      stopPlay();
      return;
    }
    await loadFrames();
    if (frames.length === 0) {
      els.frameInfo.textContent = '暂无历史帧，请先抓拍或等待自动录制';
      return;
    }
    liveMode = false;
    let idx = 0;
    els.timeline.value = '0';
    refreshImage();
    els.btnPlay.textContent = '暂停';
    playTimer = setInterval(() => {
      idx = (idx + 1) % frames.length;
      els.timeline.value = String(idx);
      refreshImage();
    }, 900);
  });

  els.btnAuto.addEventListener('click', () => {
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
      els.btnAuto.textContent = '自动刷新：关';
    } else {
      autoTimer = setInterval(() => {
        if (liveMode) refreshImage();
      }, 3000);
      els.btnAuto.textContent = '自动刷新：开 (3s)';
    }
  });

  async function exportVideo(orbit) {
    els.videoStatus.textContent = orbit ? '正在合成静态 360° 环绕 MP4…' : '正在合成固定机位行为跟拍 MP4…';
    els.btnOrbitMp4.disabled = true;
    els.btnReplayMp4.disabled = true;
    try {
      const body = {
        orbit,
        cameraMode: els.camMode.value,
        mode,
        yaw: Number(els.yaw.value),
        pitch: Number(els.pitch.value),
        orbitDegrees: orbit ? 360 : 0,
        orbitFrames: orbit ? 24 : undefined,
        fps: orbit ? 12 : Number(els.vidFps.value),
        cutawayY: els.cutEnable.checked ? Number(els.cutY.value) : null,
      };
      const res = await fetch('/api/drone/video', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!data.ok) {
        els.videoStatus.textContent = `导出失败：${data.error?.message || '未知错误'}`;
        return;
      }
      const v = data.video;
      els.videoStatus.textContent = `完成：${v.frameCount} 帧 · ${v.width}×${v.height} · ${Math.round(v.bytes / 1024)} KB`;
      els.videoPlayer.src = `${v.url}?_t=${Date.now()}`;
      els.videoPlayer.hidden = false;
      els.videoDownload.href = v.url;
      els.videoDownload.hidden = false;
    } catch (err) {
      els.videoStatus.textContent = `请求失败：${String(err)}`;
    } finally {
      els.btnOrbitMp4.disabled = false;
      els.btnReplayMp4.disabled = false;
    }
  }

  els.btnOrbitMp4.addEventListener('click', () => {
    void exportVideo(true);
  });
  els.btnReplayMp4.addEventListener('click', () => {
    void exportVideo(false);
  });

  syncLabels();
  void loadFrames();
  void pollTelemetry();
  refreshImage();
  setInterval(() => {
    void pollTelemetry();
  }, 2000);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDroneConsole);
} else {
  initDroneConsole();
}
