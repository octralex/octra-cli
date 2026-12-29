export const RING_FRAMES = 32;
export const RING_INTERVAL = 50;

function projection(step) {
  const angle = step * Math.PI / RING_FRAMES;
  const cos = Math.cos(angle), depth = 0.175 * Math.sin(angle);
  const face = Math.abs(cos) < 0.28 ? 2 : 1;
  return y => {
    const outer = Math.sqrt(1 - y * y) * Math.abs(cos);
    const inner = Math.sqrt(Math.max(0, (17 / 25) ** 2 - y * y)) * Math.abs(cos);
    return x => {
      const u = cos < 0 ? -x : x;
      if (Math.abs(u) > outer + depth || Math.abs(u) < inner - depth) return 0;
      if (u < depth - outer) return y < -0.45 ? 2 : y < 0.55 ? 3 : 4;
      if (Math.abs(u - depth) < inner) return y > 0.3 ? 3 : 4;
      return face;
    };
  };
}

function scanline(t, top, bottom) {
  let row = '', fg = 0, bg = 0;
  for (let i = 0; i < top.length; i++) {
    const a = top[i], b = bottom[i];
    const front = a || b || fg;
    const back = a && b && a !== b && t.depth && !t.ascii ? b : 0;
    if (front !== fg || back !== bg) {
      row += t.ringInk(front !== fg ? front : null, back !== bg ? back : null);
      fg = front;
      bg = back;
    }
    if (t.ascii) row += !(a || b) ? ' ' : front <= 2 ? '#' : '+';
    else row += a ? b && !back ? '█' : '▀' : b ? '▄' : ' ';
  }
  return row + (fg ? t.reset : '');
}

export function circleMark(t, height = 6, step = 0) {
  const project = projection(step), n = height * 2;
  const smooth = t.depth >= 8 && t.surface && !t.ascii;
  const scan = y => {
    if (!smooth) {
      const sample = project((y + 0.5) / height - 1);
      return Array.from({ length: n }, (_, x) => sample((x + 0.5) / height - 1));
    }
    const samples = [0.125, 0.375, 0.625, 0.875].map(v => project((y + v) / height - 1));
    return Array.from({ length: n }, (_, x) => {
      let total = 0;
      for (const sample of samples) {
        for (let k = 0; k < 4; k++) {
          const ink = sample((x + (k + 0.5) / 4) / height - 1);
          if (ink) total += 6 - ink;
        }
      }
      const level = Math.round(total / 16);
      return level ? 6 - level : 0;
    });
  };
  return Array.from({ length: height }, (_, i) => scanline(t, scan(2 * i), scan(2 * i + 1)));
}

export function ringMotion(t, out, paint) {
  let timer, started, step = 0, height = 0, box, previous;
  const cache = [];
  function tiles(h) {
    if (h !== height) {
      cache.length = 0;
      height = h;
    }
    return cache[step] ??= circleMark(t, h, step);
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
    step = 0;
  }
  function advance() {
    if (out.writableNeedDrain) return;
    step = Math.round((performance.now() - started) / RING_INTERVAL) % RING_FRAMES;
    const rows = tiles(height);
    paint.region(box.x, box.y, rows, previous);
    previous = rows;
  }
  function render(build, paused = false) {
    if (paused) stop();
    box = { tiles };
    const lines = build(box);
    if (box.x == null) stop();
    else if (!paused && t.motion) {
      previous = tiles(height);
      if (!timer) {
        started = performance.now();
        timer = setInterval(advance, RING_INTERVAL).unref();
      }
    }
    return lines;
  }
  return { render, stop };
}
