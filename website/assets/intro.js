/* Held at the Gate: the raised bridge fills the screen like a shut gate, with the headline already on it. The goblin hops, the
   bridge falls away, and one long pull-back shows it was the bridge in the valley all along. The headline never moves.
   It animates the page's own artwork, so the last frame IS the page. No libraries, no extra images. */
(() => {
  const root = document.documentElement;
  if (!root.classList.contains('crossing')) return;
  const $ = s => document.querySelector(s);

  // Every beat, in milliseconds
  const T = {
    night: [0, 260], line1: 90, line2: 560, pop: [620, 900], hop: [1090, 1390], fall: [1330, 2130], camera: [1300, 2900],
    chains: [2180, 2480], lamps: 2160, windows: [2200, 2620], settle: [2330, 2680], copy: 2480, form: 2560, nav: 2600, speech: 2700, end: 3200
  };
  // Where the bridge sits in each size of the artwork (pixels in the image): span and lanterns
  const ART = { 540: { x0: 187, x1: 355, lamps: [168, 366] }, 360: { x0: 120, x1: 241, lamps: [101, 253] }, 216: { x0: 71, x1: 146, lamps: [52, 158] } };
  const TOP = 94, WATER = 119, DECK = 8;           // span's top row, waterline, deck thickness

  const clamp = x => x < 0 ? 0 : x > 1 ? 1 : x;
  const span = (t, a, b) => clamp((t - a) / (b - a));
  const out = p => 1 - (1 - p) ** 3;
  const inOut = p => p < .5 ? 4 * p ** 3 : 1 - (2 - 2 * p) ** 3 / 2;
  const rnd = n => { const x = Math.sin(n * 91.7 + 7.3) * 43758.5; return x - Math.floor(x); };

  let render = null, undo = [], done = false, raf = 0;
  function finish() {
    if (done) return; done = true;
    cancelAnimationFrame(raf); undo.forEach(f => f()); root.classList.remove('crossing');
    ['pointerdown', 'keydown', 'wheel', 'touchmove'].forEach(e => removeEventListener(e, skip));
  }

  function build() {
    const hills = $('.scene-hills img'), bridge = $('.scene-bridge img'), stage = $('.stage'), sky = $('.sky'), guide = $('.guide'), actor = $('.guide-actor');
    const W = bridge.naturalWidth, H = bridge.naturalHeight, A = ART[W];
    if (!A || hills.naturalWidth !== W) return false;
    const { x0, x1 } = A, mid = Math.ceil((x0 + x1) / 2);

    const canvas = () => { const c = document.createElement('canvas'); c.width = W; c.height = H; c.className = 'valley'; c.setAttribute('aria-hidden', 'true'); return c; };
    const pixels = img => { const x = canvas().getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0); return x.getImageData(0, 0, W, H); };
    const src = pixels(bridge), s = src.data, at = (x, y) => (y * W + x) * 4;
    const isBridge = (x, y) => { const i = at(x, y); if (s[i + 3] < 128) return false; return y < WATER || (s[i] < 30 && s[i + 1] < 30) || s[i] > s[i + 1]; };

    // The span, column by column: where its underside is, and how far that hangs below the ends
    const under = {}; let flat = 999;
    for (let x = x0; x < x1; x++) { let y = WATER + 2; while (y > TOP && !isBridge(x, y)) y--; under[x] = y; flat = Math.min(flat, y); }
    const sag = x => (under[Math.max(x0, Math.min(x1 - 1, Math.round(x)))] - flat);

    // Everything except the span, with the river filled in where the deck used to cover it
    const banks = new ImageData(new Uint8ClampedArray(s), W, H), b = banks.data;
    let shine = at(x0 + 4, WATER);
    for (let x = x0; x < x1; x++) for (let y = TOP; y <= WATER + 1; y++) {
      if (!isBridge(x, y)) continue;
      const i = at(x, y);
      if (y < WATER) b[i + 3] = 0; else { const j = y === WATER ? shine : at(x, WATER + 3); for (let k = 0; k < 4; k++) b[i + k] = s[j + k]; }
    }
    // Lantern glass, so it can start unlit
    const glass = A.lamps.map(lx => { const p = []; for (let x = lx; x < lx + 7; x++) for (let y = 79; y < 84; y++) if (s[at(x, y)] > 150) p.push(at(x, y)); return p; });

    // Castle windows: warm pixels in the hills image, grouped so they light one at a time
    const h = pixels(hills).data, seen = new Set(), windows = [];
    const warm = (x, y) => { const i = at(x, y); return x >= 0 && y >= 0 && x < W && y < H && h[i + 3] > 128 && h[i] > 140 && h[i] > h[i + 1] && h[i] - h[i + 2] > 45; };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (!warm(x, y) || seen.has(at(x, y))) continue;
      const group = [], todo = [[x, y]]; seen.add(at(x, y));
      while (todo.length) { const [px, py] = todo.pop(); group.push([px, py]);
        for (const [qx, qy] of [[px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]]) if (warm(qx, qy) && !seen.has(at(qx, qy))) { seen.add(at(qx, qy)); todo.push([qx, qy]); } }
      windows.push(group);
    }

    // Two canvases stand in for the artwork until the end
    const front = canvas(), back = canvas(), fx = front.getContext('2d'), bx = back.getContext('2d');
    bridge.after(front); hills.after(back); bridge.style.visibility = 'hidden';
    const glow = A.lamps.map(lx => { const g = document.createElement('i'); g.className = 'crossing-lamp'; g.style.left = (lx + 3.5) / W * 100 + '%'; g.style.bottom = (H - 81.5) / H * 100 + '%'; stage.append(g); return g; });
    undo.push(() => { front.remove(); back.remove(); glow.forEach(g => g.remove()); bridge.style.visibility = ''; });

    // The gate: the bridge's deck stood on end. Each board takes its colour from the plank it lands as.
    const box = stage.getBoundingClientRect(), VH = $('.opening').clientHeight, VW = stage.clientWidth, px = box.height / H, hinge = flat - 7, cx = (x0 + x1) / 2, n = x1 - x0;
    const zoom = VW / (n / W * VW) * 1.03, tall = VH / zoom / px, length = tall * 1.12, Q = 2;                                // Q: gate pixels per artwork pixel
    const rows = Math.ceil(tall * 1.25), door = document.createElement('canvas'); door.width = W * Q; door.height = rows * Q; door.className = 'crossing-door'; door.setAttribute('aria-hidden', 'true');
    door.style.height = rows / H * 100 + '%'; door.style.bottom = (H - hinge) / H * 100 + '%'; back.after(door);
    const dx = door.getContext('2d'), DW = door.width, DH = door.height, gate = dx.createImageData(DW, DH), g8 = gate.data;
    const dark = document.createElement('div'); dark.className = 'crossing-dark'; $('.opening').append(dark);
    undo.push(() => { door.remove(); dark.remove(); });
    const TW = n * Q, TH = Math.ceil(length * Q), wood = new Uint8ClampedArray(TW * TH * 3);
    const bands = [.13, .87].map(p => Math.round(p * TH)), seam = [];
    for (let u = 0; u < TW; u++) { const x = x0 + (u / Q | 0), i = at(x, under[x] - 3), j = at(x, under[x] - 4), k = s[i] < s[j] ? i : j; seam.push([s[k], s[k + 1], s[k + 2]]); }
    const gap = u => seam[u][0] < 60;
    let board = 0; const boards = seam.map((_, u) => { if (u && gap(u) && !gap(u - 1)) board++; return board; });
    const first = boards.map((v, u) => boards.indexOf(v)), last = boards.map(v => boards.lastIndexOf(v));
    for (let v = 0; v < TH; v++) for (let u = 0; u < TW; u++) {
      const o = (v * TW + u) * 3, c0 = seam[u], id = boards[u], edge = Math.min(...bands.map(q => Math.abs(v - q)));
      let c = c0.slice(), m = .86 + rnd(id * 7 + 1) * .24;
      if (!gap(u)) { if (rnd(u * 13 + (v / 11 | 0) * 5.3) > .82) m *= .8; if ((v + (rnd(id) * 60 | 0)) % 74 === 0) m *= .55; if (u > 0 && gap(u - 1)) m *= 1.22; }
      if (edge < 7) { const e = v - bands.find(q => Math.abs(v - q) < 7); c = e === -6 ? [16, 26, 22] : e === 6 ? [98, 132, 114] : [38, 62, 52]; m = 1; const mid2 = (first[u] + last[u]) >> 1; if (Math.abs(e) < 2 && (u === mid2 || u === mid2 + 1)) c = e > 0 ? [170, 200, 178] : [96, 124, 108]; }
      if (v > TH - 5) m *= 1.4;
      wood[o] = c[0] * m; wood[o + 1] = c[1] * m; wood[o + 2] = c[2] * m;
    }
    // Draw it leaning back by `lean` (0 upright, 1 flat), seen from `eye` above the hinge
    function drawGate(lean, eye, keep) {
      g8.fill(0);
      const a = lean * Math.PI / 2, c = Math.cos(a), sn = Math.sin(a), D = tall * 1.25, light = .5 + .5 * sn; let tip = null;
      for (let r = 0; r < DH; r++) {
        const Y = (r + .5) / Q, den = eye * sn + c * D - Y * sn; if (den <= 0) break;
        const u = Y * D / den; if (u >= length) break;
        const z = D / (D + u * sn), half = n / 2 * z, v = Math.min(TH - 1, u * Q | 0), far = light * (1 - .35 * sn * (u / length)), y = DH - 1 - r;
        const l = Math.max(0, Math.ceil((cx - half) * Q)), rr = Math.min(DW - 1, Math.floor((cx + half) * Q) - 1);
        for (let x = l; x <= rr; x++) { const o = (v * TW + Math.min(TW - 1, Math.max(0, ((x + .5) / Q - cx) / z * Q + TW / 2 | 0))) * 3, j = (y * DW + x) * 4; g8[j] = wood[o] * far; g8[j + 1] = wood[o + 1] * far; g8[j + 2] = wood[o + 2] * far; g8[j + 3] = 255; }
        tip = [half, r];
      }
      // Chains from the bridge posts to its far corners, going slack once it lands
      if (tip && keep > 0) for (const side of [-1, 1]) {
        const ax = (side < 0 ? x0 - 2 : x1 + 1) * Q, ay = DH - (hinge - 90) * Q, bx2 = (cx + side * (tip[0] - 1)) * Q, by2 = DH - tip[1], m = Math.max(2, Math.hypot(bx2 - ax, by2 - ay) / 3 | 0);
        for (let i = 0; i <= m * keep; i++) { const p = i / m, X = Math.round(ax + (bx2 - ax) * p), Z = Math.round(ay + (by2 - ay) * p + Math.sin(p * Math.PI) * 7 * sn), col = i % 2 ? [168, 200, 173] : [84, 118, 94];
          for (let q = 0; q < 4; q++) { const xx = X + (q & 1), yy = Z + (q >> 1); if (xx < 0 || yy < 0 || xx >= DW || yy >= DH) continue; const j = (yy * DW + xx) * 4; g8[j] = col[0]; g8[j + 1] = col[1]; g8[j + 2] = col[2]; g8[j + 3] = 255; } }
      }
      dx.putImageData(gate, 0, 0);
    }

    // Headline words, wrapped only while they animate
    const h1 = $('.hero h1'), original = [...h1.childNodes], words = [[], []];
    const word = (text, line) => { const w = document.createElement('span'); w.className = 'crossing-word'; w.textContent = text; words[line].push(w); return w; };
    const split = (node, line) => { const f = document.createDocumentFragment(); node.textContent.split(/(\s+)/).forEach(p => p && f.append(/\S/.test(p) ? word(p, line) : ' ')); const kids = [...f.childNodes]; node.replaceWith(f); undo.push(() => { kids[0].before(node); kids.forEach(k => k.remove()); }); };
    split(original.find(n => n.nodeType === 3 && n.textContent.trim()), 0);
    split([...$('.hero .next-line').childNodes].find(n => n.nodeType === 3 && n.textContent.trim()), 1);
    words[1].push($('.hero .emphasis'));

    const styled = new Set(), set = (el, css) => { if (!el) return; styled.add(el); Object.assign(el.style, css); };
    undo.push(() => styled.forEach(el => { ['opacity', 'transform', 'filter', 'transformOrigin', 'textShadow', 'color'].forEach(p => { el.style[p] = ''; }); if (!el.getAttribute('style')) el.removeAttribute('style'); }));
    const copy = $('.hero-content>p'), form = $('.hero-content>form'), nav = $('.topbar'), speech = $('.speech'), motion = $('.motion');
    const rise = (el, p, d) => set(el, { opacity: out(p), transform: p < 1 ? `translateY(${(1 - out(p)) * d}px)` : 'none' });

    const frame = new ImageData(W, H), f = frame.data;
    const put = (x, y, i, a = 255) => { x |= 0; y |= 0; if (x < 0 || y < 0 || x >= W || y >= H) return; const j = at(x, y); f[j] = s[i]; f[j + 1] = s[i + 1]; f[j + 2] = s[i + 2]; f[j + 3] = a; };
    const dot = (x, y, c) => { x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= W || y >= H) return; const j = at(x, y); f[j] = c[0]; f[j + 1] = c[1]; f[j + 2] = c[2]; f[j + 3] = 255; };

    // The finished bridge: columns ease down into their curve while the handrail draws in from both posts
    function settled(p) {
      const e = inOut(p), reach = (mid - x0) * out(p);
      for (let x = x0; x < x1; x++) {
        const lift = Math.round((1 - e) * sag(x)), rail = Math.min(x - x0, x1 - 1 - x) <= reach;
        for (let y = TOP; y <= under[x]; y++) { if (!isBridge(x, y) || (y <= under[x] - DECK && !rail)) continue; put(x, y - lift, at(x, y)); }
      }
    }

    // Lantern: a short flicker, then steady
    const lit = (t, i) => { const d = t - T.lamps - i * 90; return d < 0 ? 0 : d < 60 ? 1 : d < 120 ? .25 : 1; };
    const foot = box.top - $('.opening').getBoundingClientRect().top + hinge * px, foot0 = VH - 6.5 * px * zoom;             // where the hinge sits on screen: at the end, and at the start
    set(stage, { transformOrigin: `${cx / W * 100}% ${hinge / H * 100}%` });

    render = t => {
      if (bridge.naturalWidth !== W) return finish();   // rotated or resized into another size of the artwork
      // Camera: one continuous pull-back, from right against the gate to the page
      const cam = inOut(span(t, ...T.camera)), k = Math.exp(Math.log(zoom) * (1 - cam)), night = out(span(t, ...T.night));
      set(stage, { opacity: night, transform: `translateY(${(foot0 - foot) * (k - 1) / (zoom - 1)}px) scale(${k})` });
      set(sky, { opacity: night, transform: `scale(${1 + (k - 1) * .1})` });

      // The gate falls: slow to give, then fast, then it is the deck
      const fall = span(t, ...T.fall), lean = fall ** 2.5 * (1.2 - .2 * fall), eye = tall * .55 * (k - 1) / (zoom - 1);
      door.style.display = cam < 1 ? '' : 'none';
      if (cam < 1) drawGate(lean, eye, 1 - span(t, ...T.chains));
      dark.style.opacity = night * (1 - out(fall));

      // Bridge
      f.set(b);
      glass.forEach((q, i) => { const l = lit(t, i); if (l < 1) q.forEach(j => { f[j] = 58 + (s[j] - 58) * l; f[j + 1] = 48 + (s[j + 1] - 48) * l; f[j + 2] = 38 + (s[j + 2] - 38) * l; }); });
      settled(span(t, ...T.settle));
      const d = (t - T.fall[1]) / 1000;                // drops off the water when it lands
      if (d > 0 && d < .5) for (let i = 0; i < 16; i++) { const y = WATER - (24 + rnd(i) * 34) * d + 150 * d * d; if (y < WATER) dot(x0 + 6 + rnd(i + 40) * (n - 12) + (rnd(i + 80) - .5) * 40 * d, y, i % 3 ? [122, 184, 145] : [189, 219, 193]); }
      fx.putImageData(frame, 0, 0);

      // Lights
      glow.forEach((g, i) => { const l = lit(t, i), age = t - T.lamps - i * 90; g.style.opacity = l * .5 * (1 - inOut(clamp((age - 250) / 1100))); });
      bx.clearRect(0, 0, W, H); bx.fillStyle = '#1d3a30';
      windows.forEach((w, i) => { if (t < T.windows[0] + rnd(i + 3) * (T.windows[1] - T.windows[0])) w.forEach(([x, y]) => bx.fillRect(x, y, 1, 1)); });

      // Goblin: pops up in his usual spot, looks at you, and hops. The hop is what drops the gate.
      const pop = span(t, ...T.pop), hop = span(t, ...T.hop), rock = 1 + 1.2 * (pop - 1) ** 3 + .2 * (pop - 1) ** 2, squash = hop > 0 && hop < .22 ? hop / .22 : hop >= .22 && hop < .34 ? 1 - (hop - .22) / .12 : 0;
      const up = hop > .22 && hop < 1 ? Math.sin((hop - .22) / .78 * Math.PI) : 0;
      set(actor, { transformOrigin: '50% 100%', transform: pop < 1 || (hop > 0 && hop < 1) ? `translateY(${(1 - rock) * 130 - up * 26}%) scaleY(${1 - squash * .12})` : 'none' });

      // Words, then the rest of the page
      const shade = 1 - out(fall);
      set(h1, { opacity: 1, textShadow: shade ? `0 .045em 0 rgba(9,9,9,${.6 * shade})` : 'none' });
      set($('.hero .emphasis'), { color: shade ? `color-mix(in srgb,var(--mint) ${shade * 100}%,var(--sage))` : '' });
      words.forEach((line, l) => line.forEach((w, i) => { const p = out(span(t, (l ? T.line2 : T.line1) + i * 80, (l ? T.line2 : T.line1) + i * 80 + 420)); set(w, { opacity: p, transform: p < 1 ? `translateY(${(1 - p) * .16}em)` : 'none', filter: p < 1 ? `blur(${(1 - p) * 10}px)` : 'none' }); }));
      rise(copy, span(t, T.copy, T.copy + 450), 12); rise(form, span(t, T.form, T.form + 450), 12); rise(nav, span(t, T.nav, T.nav + 450), 0); rise(speech, span(t, T.speech, T.speech + 380), 8); rise(motion, span(t, T.nav, T.nav + 450), 0);
    };
    return true;
  }

  // Any click, key or scroll fast-forwards to the page
  let t = 0, last = 0, rate = 1;
  function skip() { if (!t) return finish(); if (rate === 1) rate = Math.max(1, (T.end - t) / 260); }
  function tick(now) {
    if (last) t += Math.min(50, now - last) * rate;
    last = now;
    if (t >= T.end) return finish();
    render(t); if (!done) raf = requestAnimationFrame(tick);
  }

  ['pointerdown', 'keydown', 'wheel', 'touchmove'].forEach(e => addEventListener(e, skip, { passive: true }));
  const ready = Promise.all([...document.querySelectorAll('.stage .valley')].map(i => i.decode()).concat(document.fonts.ready));
  Promise.race([ready, new Promise((_, no) => setTimeout(no, 2500))]).then(() => {
    if (done || !build()) return finish();
    window.crossing = true;                        // tells the safety timer in the page's head that the intro is running
    raf = requestAnimationFrame(tick);
  }).catch(finish);
})();
