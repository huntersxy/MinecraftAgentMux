/**
 * Aerospace-grade SVG & Canvas instrument renderers for MinecraftAgentMux WebUI.
 * Pure client-side visuals driven exclusively by real telemetry samples; zero
 * external libraries, zero innerHTML.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeAngleDeg(deg) {
  if (!Number.isFinite(deg)) return 0;
  const mod = ((deg % 360) + 360) % 360;
  return mod;
}

/**
 * Renders an aviation-style Heading Compass + Pitch Attitude Indicator into an
 * SVG element (viewBox 0 0 260 116).
 */
export function renderAttitudeCompassSvg(svg, telemetry) {
  if (!svg) return;
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  const yawRaw = typeof telemetry?.yawDeg === 'number' && Number.isFinite(telemetry.yawDeg)
    ? telemetry.yawDeg
    : null;
  const pitchRaw = typeof telemetry?.pitchDeg === 'number' && Number.isFinite(telemetry.pitchDeg)
    ? telemetry.pitchDeg
    : null;
  // Convert Minecraft yaw (0=South, 90=West, 180=North, 270=East) to compass bearing (0=N, 90=E, 180=S, 270=W)
  const heading = yawRaw !== null ? normalizeAngleDeg(yawRaw + 180) : 0;
  const pitch = pitchRaw !== null ? clamp(pitchRaw, -90, 90) : 0;
  const active = yawRaw !== null || pitchRaw !== null;

  const cx = 62;
  const cy = 58;
  const r = 44;

  // Outer compass bezel
  svg.appendChild(svgEl('circle', {
    cx,
    cy,
    r,
    fill: 'none',
    stroke: 'var(--border-strong)',
    'stroke-width': 1,
  }));
  svg.appendChild(svgEl('circle', {
    cx,
    cy,
    r: r - 11,
    fill: 'none',
    stroke: 'var(--border)',
    'stroke-width': 1,
    'stroke-dasharray': '2 3',
  }));

  // 24 radial degree ticks (every 15 deg)
  for (let deg = 0; deg < 360; deg += 15) {
    const rad = ((deg - 90) * Math.PI) / 180;
    const isCardinal = deg % 90 === 0;
    const isMajor = deg % 45 === 0;
    const inner = r - (isCardinal ? 7 : isMajor ? 5 : 3);
    const x1 = cx + Math.cos(rad) * inner;
    const y1 = cy + Math.sin(rad) * inner;
    const x2 = cx + Math.cos(rad) * r;
    const y2 = cy + Math.sin(rad) * r;
    svg.appendChild(svgEl('line', {
      x1: x1.toFixed(1),
      y1: y1.toFixed(1),
      x2: x2.toFixed(1),
      y2: y2.toFixed(1),
      stroke: isCardinal ? 'var(--text-soft)' : 'var(--border-strong)',
      'stroke-width': isCardinal ? 1.5 : 1,
    }));
  }

  // Cardinal labels
  const cardinals = [
    { label: 'N', x: cx, y: cy - r - 4, color: 'var(--accent)' },
    { label: 'E', x: cx + r + 8, y: cy + 3, color: 'var(--muted)' },
    { label: 'S', x: cx, y: cy + r + 10, color: 'var(--muted)' },
    { label: 'W', x: cx - r - 8, y: cy + 3, color: 'var(--muted)' },
  ];
  for (const c of cardinals) {
    svg.appendChild(svgEl('text', {
      x: c.x,
      y: c.y,
      fill: c.color,
      'font-size': 9,
      'font-family': 'var(--font-mono)',
      'font-weight': 700,
      'text-anchor': 'middle',
    }, c.label));
  }

  // Heading pointer vector
  if (active) {
    const rad = ((heading - 90) * Math.PI) / 180;
    const tipX = cx + Math.cos(rad) * (r - 9);
    const tipY = cy + Math.sin(rad) * (r - 9);
    const tailX = cx - Math.cos(rad) * 10;
    const tailY = cy - Math.sin(rad) * 10;
    const perpX = -Math.sin(rad) * 4;
    const perpY = Math.cos(rad) * 4;
    svg.appendChild(svgEl('line', {
      x1: tailX.toFixed(1),
      y1: tailY.toFixed(1),
      x2: tipX.toFixed(1),
      y2: tipY.toFixed(1),
      stroke: 'var(--accent)',
      'stroke-width': 2,
    }));
    svg.appendChild(svgEl('polygon', {
      points: `${tipX.toFixed(1)},${tipY.toFixed(1)} ${(cx + Math.cos(rad) * (r - 17) + perpX).toFixed(1)},${(cy + Math.sin(rad) * (r - 17) + perpY).toFixed(1)} ${(cx + Math.cos(rad) * (r - 17) - perpX).toFixed(1)},${(cy + Math.sin(rad) * (r - 17) - perpY).toFixed(1)}`,
      fill: 'var(--accent)',
    }));
  }
  svg.appendChild(svgEl('circle', {
    cx,
    cy,
    r: 3,
    fill: active ? 'var(--accent)' : 'var(--muted)',
  }));

  // Center readout inside compass
  svg.appendChild(svgEl('text', {
    x: cx,
    y: cy + 20,
    fill: 'var(--text)',
    'font-size': 10,
    'font-family': 'var(--font-mono)',
    'font-weight': 600,
    'text-anchor': 'middle',
  }, active ? `${String(Math.round(heading)).padStart(3, '0')}°` : '---°'));

  // Right side: Pitch Attitude Ladder (x = 136..252, y = 14..102)
  const px = 136;
  const py = 14;
  const pw = 116;
  const ph = 88;
  const midY = py + ph / 2;
  const pitchOffset = (pitch / 90) * (ph / 2 - 8);
  const horizonY = clamp(midY + pitchOffset, py + 6, py + ph - 6);

  // Attitude box frame
  svg.appendChild(svgEl('rect', {
    x: px,
    y: py,
    width: pw,
    height: ph,
    rx: 2,
    fill: 'var(--instrument-bg)',
    stroke: 'var(--border-strong)',
    'stroke-width': 1,
  }));

  // Sky / ground subtle split
  svg.appendChild(svgEl('rect', {
    x: px + 1,
    y: py + 1,
    width: pw - 2,
    height: Math.max(0, horizonY - (py + 1)),
    fill: 'var(--sky-tint)',
  }));
  svg.appendChild(svgEl('rect', {
    x: px + 1,
    y: horizonY,
    width: pw - 2,
    height: Math.max(0, py + ph - 1 - horizonY),
    fill: 'var(--ground-tint)',
  }));

  // Horizon line
  svg.appendChild(svgEl('line', {
    x1: px + 4,
    y1: horizonY.toFixed(1),
    x2: px + pw - 4,
    y2: horizonY.toFixed(1),
    stroke: active ? 'var(--accent)' : 'var(--border-strong)',
    'stroke-width': 1.25,
  }));

  // Pitch ladder ticks (-60, -30, 0, +30, +60)
  for (const deg of [-60, -30, 30, 60]) {
    const ty = midY + (deg / 90) * (ph / 2 - 8);
    const halfW = deg % 60 === 0 ? 16 : 10;
    const centerX = px + pw / 2;
    svg.appendChild(svgEl('line', {
      x1: centerX - halfW,
      y1: ty.toFixed(1),
      x2: centerX + halfW,
      y2: ty.toFixed(1),
      stroke: 'var(--border-strong)',
      'stroke-width': 1,
    }));
  }

  // Fixed aircraft reticle at center
  const retX = px + pw / 2;
  svg.appendChild(svgEl('path', {
    d: `M ${retX - 20} ${midY} L ${retX - 7} ${midY} L ${retX - 7} ${midY + 4} M ${retX + 7} ${midY + 4} L ${retX + 7} ${midY} L ${retX + 20} ${midY}`,
    fill: 'none',
    stroke: 'var(--warn)',
    'stroke-width': 1.5,
  }));
  svg.appendChild(svgEl('circle', { cx: retX, cy: midY, r: 1.5, fill: 'var(--warn)' }));

  // Pitch & Yaw numeric labels inside box corners
  svg.appendChild(svgEl('text', {
    x: px + 5,
    y: py + 11,
    fill: 'var(--muted)',
    'font-size': 8.5,
    'font-family': 'var(--font-mono)',
  }, '俯仰 PITCH'));
  svg.appendChild(svgEl('text', {
    x: px + pw - 5,
    y: py + 11,
    fill: 'var(--text)',
    'font-size': 9.5,
    'font-family': 'var(--font-mono)',
    'font-weight': 600,
    'text-anchor': 'end',
  }, pitchRaw !== null ? `${pitchRaw >= 0 ? '+' : ''}${pitchRaw.toFixed(1)}°` : '--.-°'));

  const postureFlags = [
    telemetry?.inWater ? '水中' : telemetry?.onGround ? '着地' : active ? '浮空' : '待命',
    yawRaw !== null ? `YAW ${yawRaw.toFixed(1)}°` : 'YAW ---',
  ].join(' · ');
  svg.appendChild(svgEl('text', {
    x: px + 5,
    y: py + ph - 5,
    fill: telemetry?.inWater ? 'var(--accent)' : 'var(--muted)',
    'font-size': 8.5,
    'font-family': 'var(--font-mono)',
  }, postureFlags));
}

/**
 * Renders the 24,000-tick Minecraft Daylight Orbital Cycle bar into an SVG
 * (viewBox 0 0 260 32).
 */
export function renderDaylightArcSvg(svg, time, weather) {
  if (!svg) return;
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  const w = 260;
  const barY = 12;
  const barH = 6;
  const timeOfDay = typeof time?.timeOfDay === 'number' && Number.isFinite(time.timeOfDay)
    ? ((time.timeOfDay % 24000) + 24000) % 24000
    : null;

  // Background track
  svg.appendChild(svgEl('rect', {
    x: 2,
    y: barY,
    width: w - 4,
    height: barH,
    rx: 1,
    fill: 'var(--instrument-bg)',
    stroke: 'var(--border)',
    'stroke-width': 1,
  }));

  // Day zone (0..12000 = left half) & Night zone (12000..24000 = right half)
  const dayW = (w - 6) * 0.5;
  svg.appendChild(svgEl('rect', {
    x: 3,
    y: barY + 1,
    width: dayW,
    height: barH - 2,
    fill: 'rgba(245, 158, 11, 0.24)',
  }));
  svg.appendChild(svgEl('rect', {
    x: 3 + dayW,
    y: barY + 1,
    width: dayW,
    height: barH - 2,
    fill: 'rgba(56, 189, 248, 0.16)',
  }));

  // Quarter ticks: 0 (06:00), 6000 (12:00), 12000 (18:00), 18000 (00:00)
  const labels = [
    { frac: 0, txt: '06:00' },
    { frac: 0.25, txt: '12:00' },
    { frac: 0.5, txt: '18:00' },
    { frac: 0.75, txt: '00:00' },
    { frac: 1, txt: '06:00' },
  ];
  for (const item of labels) {
    const x = 3 + (w - 6) * item.frac;
    svg.appendChild(svgEl('line', {
      x1: x.toFixed(1),
      y1: barY - 2,
      x2: x.toFixed(1),
      y2: barY + barH + 2,
      stroke: 'var(--border-strong)',
      'stroke-width': 1,
    }));
    const anchor = item.frac === 0 ? 'start' : item.frac === 1 ? 'end' : 'middle';
    svg.appendChild(svgEl('text', {
      x: x.toFixed(1),
      y: 29,
      fill: 'var(--muted)',
      'font-size': 8.5,
      'font-family': 'var(--font-mono)',
      'text-anchor': anchor,
    }, item.txt));
  }

  if (timeOfDay !== null) {
    const frac = timeOfDay / 24000;
    const markerX = 3 + (w - 6) * frac;
    const isDay = time?.isDay ?? timeOfDay < 12000;
    const color = weather?.thunderState > 0
      ? 'var(--danger)'
      : isDay
        ? 'var(--warn)'
        : 'var(--accent)';
    svg.appendChild(svgEl('line', {
      x1: markerX.toFixed(1),
      y1: 2,
      x2: markerX.toFixed(1),
      y2: barY + barH + 3,
      stroke: color,
      'stroke-width': 2,
    }));
    svg.appendChild(svgEl('circle', {
      cx: markerX.toFixed(1),
      cy: barY + barH / 2,
      r: 3.5,
      fill: color,
    }));
  }
}

/**
 * Multi-channel high-DPI Canvas Oscilloscope for live telemetry time-series.
 * Tracks real samples pushed by the telemetry poller and supports crosshair hover.
 */
export function createOscilloscopeChart(canvas, onHoverSample) {
  let samples = [];
  let hoverIndex = -1;
  let visibleChannels = {
    health: true,
    oxygen: true,
    altitude: true,
    speed: true,
    hostiles: true,
  };

  const CHANNELS = [
    { key: 'health', label: '生命 HP', color: '#10b981', min: 0, max: 20, unit: 'hp', fmt: (v) => v.toFixed(1) },
    { key: 'oxygen', label: '氧气 O2', color: '#06b6d4', min: 0, max: 20, unit: 'o2', fmt: (v) => v.toFixed(0) },
    { key: 'altitude', label: '高度 Y', color: '#f59e0b', auto: true, unit: 'm', fmt: (v) => v.toFixed(1) },
    { key: 'speed', label: '速率 |V|', color: '#38bdf8', min: 0, max: 0.6, autoMax: true, unit: 'b/t', fmt: (v) => v.toFixed(3) },
    { key: 'hostiles', label: '敌对实体', color: '#f43f5e', min: 0, max: 10, autoMax: true, unit: 'cnt', fmt: (v) => v.toFixed(0) },
  ];

  function cssVar(name, fallback) {
    if (!canvas) return fallback;
    const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return val || fallback;
  }

  function draw() {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(rect.width * dpr);
    const height = Math.round(rect.height * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    const w = rect.width;
    const h = rect.height;
    const padL = 36;
    const padR = 12;
    const padT = 10;
    const padB = 18;
    const plotW = Math.max(10, w - padL - padR);
    const plotH = Math.max(10, h - padT - padB);

    // Background fill
    ctx.fillStyle = cssVar('--instrument-bg', '#080c14');
    ctx.fillRect(0, 0, w, h);

    // Subtle hairline grid
    const gridColor = cssVar('--grid-line', 'rgba(148, 163, 184, 0.12)');
    const textMuted = cssVar('--muted', '#7c8ea8');
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 4; i += 1) {
      const y = Math.round(padT + (plotH * i) / 4) + 0.5;
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
    }
    const vSteps = 6;
    for (let i = 0; i <= vSteps; i += 1) {
      const x = Math.round(padL + (plotW * i) / vSteps) + 0.5;
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
    }
    ctx.stroke();

    // Y axis percentage ticks (0% .. 100% normalized telemetry scale)
    ctx.fillStyle = textMuted;
    ctx.font = '10px ui-monospace, SFMono-Regular, Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i += 1) {
      const pct = 100 - i * 25;
      const y = padT + (plotH * i) / 4;
      ctx.fillText(`${pct}%`, padL - 5, y);
    }

    if (samples.length === 0) {
      ctx.fillStyle = textMuted;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '11px ui-monospace, SFMono-Regular, Consolas, monospace';
      ctx.fillText('等待实时遥测采样…', padL + plotW / 2, padT + plotH / 2);
      ctx.restore();
      return;
    }

    const maxPoints = Math.max(samples.length, 30);
    const xFor = (idx) => {
      if (samples.length <= 1) return padL + plotW;
      const startOffset = maxPoints - samples.length;
      return padL + ((startOffset + idx) / (maxPoints - 1)) * plotW;
    };

    // Draw each enabled channel
    for (const ch of CHANNELS) {
      if (!visibleChannels[ch.key]) continue;
      const vals = samples.map((s) => s[ch.key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
      if (vals.length === 0) continue;

      let lo = ch.min ?? 0;
      let hi = ch.max ?? 1;
      if (ch.auto) {
        const minV = Math.min(...vals);
        const maxV = Math.max(...vals);
        const span = Math.max(4, maxV - minV);
        lo = minV - span * 0.2;
        hi = maxV + span * 0.2;
      } else if (ch.autoMax) {
        hi = Math.max(ch.max ?? 1, Math.max(...vals) * 1.15);
      }
      const denom = hi - lo || 1;

      ctx.strokeStyle = ch.color;
      ctx.lineWidth = ch.key === 'health' ? 1.8 : 1.35;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < samples.length; i += 1) {
        const val = samples[i][ch.key];
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          started = false;
          continue;
        }
        const x = xFor(i);
        const norm = clamp((val - lo) / denom, 0, 1);
        const y = padT + plotH - norm * plotH;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();

      // Highlight latest sample point
      const lastIdx = samples.length - 1;
      const lastVal = samples[lastIdx][ch.key];
      if (typeof lastVal === 'number' && Number.isFinite(lastVal)) {
        const lx = xFor(lastIdx);
        const ly = padT + plotH - clamp((lastVal - lo) / denom, 0, 1) * plotH;
        ctx.fillStyle = ch.color;
        ctx.beginPath();
        ctx.arc(lx, ly, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Time axis labels (oldest -> newest)
    ctx.fillStyle = textMuted;
    ctx.font = '10px ui-monospace, SFMono-Regular, Consolas, monospace';
    ctx.textBaseline = 'top';
    const firstTs = samples[0]?.timeLabel ?? '';
    const lastTs = samples[samples.length - 1]?.timeLabel ?? '';
    ctx.textAlign = 'left';
    ctx.fillText(firstTs, padL, padT + plotH + 4);
    ctx.textAlign = 'right';
    ctx.fillText(lastTs, padL + plotW, padT + plotH + 4);

    // Crosshair hover guide
    if (hoverIndex >= 0 && hoverIndex < samples.length) {
      const hx = Math.round(xFor(hoverIndex)) + 0.5;
      ctx.strokeStyle = cssVar('--accent', '#06b6d4');
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  function handlePointerMove(event) {
    if (!canvas || samples.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const padL = 36;
    const padR = 12;
    const plotW = Math.max(10, rect.width - padL - padR);
    const relX = clamp((event.clientX - rect.left - padL) / plotW, 0, 1);
    const maxPoints = Math.max(samples.length, 30);
    const startOffset = maxPoints - samples.length;
    const rawIdx = Math.round(relX * (maxPoints - 1) - startOffset);
    hoverIndex = clamp(rawIdx, 0, samples.length - 1);
    draw();
    if (typeof onHoverSample === 'function') {
      onHoverSample(samples[hoverIndex] ?? null);
    }
  }

  function handlePointerLeave() {
    hoverIndex = -1;
    draw();
    if (typeof onHoverSample === 'function') onHoverSample(null);
  }

  if (canvas) {
    canvas.addEventListener('pointermove', handlePointerMove);
    canvas.addEventListener('pointerleave', handlePointerLeave);
  }

  return {
    CHANNELS,
    setSamples(nextSamples) {
      samples = nextSamples;
      draw();
    },
    setChannelVisible(key, visible) {
      visibleChannels = { ...visibleChannels, [key]: Boolean(visible) };
      draw();
    },
    redraw: draw,
    destroy() {
      if (canvas) {
        canvas.removeEventListener('pointermove', handlePointerMove);
        canvas.removeEventListener('pointerleave', handlePointerLeave);
      }
    },
  };
}
