/* ─────────────────────────────────────────────────────────────────
   Tirma · pixel athlete
   A procedural pixel-art sprite that presses a barbell overhead.

   Two things drive what you see, and nothing else:
     · build   — how many sessions have been logged (0 → 5). Shoulder
                 width, arm and leg thickness, neck, plate count.
     · traits  — accessories derived from the memory store. A wrist
                 injury puts wraps on the wrists; a belt, knee sleeves,
                 shoulder tape, a headband and the floor props all come
                 from the same place.

   Everything is drawn as integer rectangles on a 104×76 logical grid
   and scaled by a whole number, so the pixels stay square and hard.
   ───────────────────────────────────────────────────────────────── */

const W = 104;         // logical grid width
const H = 76;          // logical grid height
const GROUND = 66;     // y of the floor line
const CX = 52;         // centre of the athlete

const SHOULDER_Y = 28;
const HIP_Y = 44;
const HEAD_TOP = 15;
const HEAD_H = 11;
const BAR_DOWN_Y = 30;   // racked at the clavicle, just under the chin
const BAR_UP_Y = 10;     // locked out — high enough that the plates still fit

export const TIERS = [
  { label: "Twig",          blurb: "Day one. Bar only." },
  { label: "Sprout",        blurb: "Something is happening." },
  { label: "Solid",         blurb: "Shirts fit differently now." },
  { label: "Buff",          blurb: "Doorframes are a consideration." },
  { label: "Beast",         blurb: "The bar bends a little." },
  { label: "Absolute Unit", blurb: "Gravity files a complaint." },
];

const GRUNTS = ["hnngh", "one more", "oof", "let's go", "easy", "ngh", "yep"];

/* Sprite palette. Skin, hair and kit are fixed — the athlete is the
   same character in both themes. Only the floor and shadow follow the
   surface, so they arrive from the caller. */
const KIT = {
  skin: "#F0C396",
  skinShade: "#CE9C6E",
  hair: "#3A2A20",
  hairShade: "#291C15",
  tank: "#8C7BFF",
  tankShade: "#6455D6",
  shorts: "#242833",
  shortsShade: "#171A22",
  shoe: "#EDEFF2",
  shoeSole: "#9AA0AC",
  metal: "#B4BAC6",
  metalShade: "#7E858F",
  plate: "#22262F",
  plateRim: "#8C7BFF",
  band: "#F7F8FA",
  bandShade: "#C9CDD4",
  sleeve: "#4A5160",
  belt: "#6B4A2F",
  beltBuckle: "#D8B25E",
  tape: "#79A2FF",
  shades: "#101218",
  chalk: "#FFFFFF",
  sweat: "#9FD3F5",
  mouth: "#7A3B33",
};

/* Trait catalogue. `on` marks the ones that ride on the body; the rest
   are props that sit on the floor beside the platform. */
export const TRAIT_LABELS = {
  wrist_wrap: "Wrist wraps",
  wrist_brace: "Wrist brace",
  knee_sleeve: "Knee sleeves",
  elbow_sleeve: "Elbow sleeves",
  belt: "Lifting belt",
  shoulder_tape: "Shoulder tape",
  headband: "Headband",
  cap: "Cap",
  shades: "Shades",
  chalk: "Chalk",
  water_bottle: "Water bottle",
  coffee: "Coffee",
  towel: "Towel",
  notebook: "Training log",
  banana: "Banana",
  cat: "Cat",
};

/* Deterministic jitter — a stable hash, so the wobble is consistent
   frame to frame instead of flickering. */
function noise(seed) {
  let x = Math.sin(seed * 127.1) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const easeOut = (t) => 1 - Math.pow(1 - t, 2.2);
const easeIn = (t) => Math.pow(t, 1.7);

/* Rep cycle → how far the bar has travelled (0 = racked, 1 = locked out) */
function liftCurve(p) {
  if (p < 0.40) return easeOut(p / 0.40);
  if (p < 0.54) return 1;
  if (p < 0.90) return 1 - easeIn((p - 0.54) / 0.36);
  return 0;
}

export class AvatarStage {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{scale?:number, autoScale?:boolean, period?:number}} opts
   */
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.scale = opts.scale || 4;
    this.autoScale = opts.autoScale !== false;
    // Height budget in CSS px. The athlete must not push the memory
    // panel below the fold — the memory is the point of the product.
    this.maxHeight = opts.maxHeight || 232;
    this.period = opts.period || 1900;   // ms per rep
    this.spec = {
      tier: 0, progress: 0, traits: [], mood: "neutral",
      sessions_logged: 0, plates: 1,
    };
    this.surface = { floor: "#181B22", floorEdge: "#2A2F3A", shadow: "#0A0B0E" };
    this.reps = 0;
    this.flashUntil = 0;
    this.onRep = null;
    this.running = false;
    this._t0 = 0;
    this._lastPhase = 0;
    this._raf = null;
    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (this.autoScale) {
      this._ro = new ResizeObserver(() => this.fit());
      this._ro.observe(canvas.parentElement || canvas);
    }
    this.fit();
  }

  fit() {
    const host = this.canvas.parentElement || this.canvas;
    const avail = host.clientWidth || W * this.scale;
    if (this.autoScale) {
      this.scale = clamp(
        Math.min(Math.floor(avail / W), Math.floor(this.maxHeight / H)),
        2, 8,
      );
    }
    this.canvas.width = W * this.scale;
    this.canvas.height = H * this.scale;
    this.canvas.style.width = `${W * this.scale}px`;
    this.canvas.style.height = `${H * this.scale}px`;
    this.ctx.imageSmoothingEnabled = false;
    this.draw(this._lastPhase);
  }

  setSpec(spec) {
    this.spec = { ...this.spec, ...spec };
    this.draw(this._lastPhase);
  }

  setSurface(surface) {
    this.surface = { ...this.surface, ...surface };
    this.draw(this._lastPhase);
  }

  /** One short flash when the athlete moves up a tier. No confetti. */
  celebrate() {
    this.flashUntil = performance.now() + 900;
    if (!this.running) this.draw(this._lastPhase);
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (this.reduced) {
      // Hold the top of the press. Still legible, no motion.
      this.draw(0.47);
      return;
    }
    this._t0 = performance.now();
    const tick = (now) => {
      if (!this.running) return;
      const p = ((now - this._t0) % this.period) / this.period;
      if (p < this._lastPhase) {
        this.reps += 1;
        if (this.onRep) this.onRep(this.reps);
      }
      this._lastPhase = p;
      this.draw(p);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
  }

  destroy() {
    this.stop();
    if (this._ro) this._ro.disconnect();
  }

  /* ── drawing primitives ───────────────────────────────────────── */

  px(x, y, w, h, color) {
    const S = this.scale;
    this.ctx.fillStyle = color;
    this.ctx.fillRect(Math.round(x) * S, Math.round(y) * S, Math.round(w) * S, Math.round(h) * S);
  }

  /** Thick line with a square brush — chunky pixel limbs. */
  line(x0, y0, x1, y1, thick, color) {
    x0 = Math.round(x0); y0 = Math.round(y0);
    x1 = Math.round(x1); y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    const off = Math.floor(thick / 2);
    for (;;) {
      this.px(x0 - off, y0 - off, thick, thick, color);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 < dx) { err += dx; y0 += sy; }
    }
  }

  has(trait) {
    return (this.spec.traits || []).includes(trait);
  }

  /* ── the frame ────────────────────────────────────────────────── */

  draw(phase = 0) {
    const ctx = this.ctx;
    const S = this.scale;
    ctx.clearRect(0, 0, W * S, H * S);

    const build = clamp((this.spec.tier || 0) + (this.spec.progress || 0), 0, 5);
    const L = this.reduced ? 1 : liftCurve(phase);

    // Body geometry grows with build.
    const g = {
      shoulderW: 16 + Math.round(build * 3.2),
      waistW: 12 + Math.round(build * 1.6),
      neckW: 3 + Math.round(build * 0.8),
      armW: 3 + Math.round(build * 0.8),
      legW: 5 + Math.round(build * 1.0),
      // A plate has to read as a disc, not a sliver. Height is capped so a
      // fully loaded bar still clears the top of the grid at lockout — a
      // clipped plate looks like a rendering fault, not a heavy lift.
      plateW: 3 + Math.round(build * 0.8),
      plateH: 9 + Math.round(build * 1.8),
    };

    // Leg drive: the whole body sinks at the bottom of the rep.
    const dip = Math.round((1 - L) * 2);
    // The bar wobbles when there is no one strong holding it.
    const barTilt = Math.round(noise(Math.floor(phase * 6) + this.reps) * (1.6 - build * 0.28));
    const barY = Math.round(BAR_DOWN_Y + (BAR_UP_Y - BAR_DOWN_Y) * L);

    this.drawFloor();
    this.drawProps();
    this.drawShadow(g);
    this.drawLegs(g, dip);
    this.drawTorso(g, dip);
    this.drawHead(g, dip, L);
    this.drawArms(g, dip, barY, barTilt);
    this.drawBar(g, barY, barTilt);
    this.drawFx(g, dip, L, barY, phase);

    if (performance.now() < this.flashUntil) this.drawFlash();
  }

  drawFloor() {
    const { floor, floorEdge } = this.surface;
    this.px(14, GROUND, 76, 5, floor);
    this.px(14, GROUND, 76, 1, floorEdge);
    // Rubber-mat dashes, so the platform reads as a surface not a slab.
    for (let x = 17; x < 88; x += 6) this.px(x, GROUND + 2, 3, 1, floorEdge);
    this.px(0, GROUND + 4, W, 1, floorEdge);
  }

  drawShadow(g) {
    const w = g.shoulderW + 8;
    this.px(CX - w / 2, GROUND - 1, w, 1, this.surface.shadow);
  }

  drawLegs(g, dip) {
    const { legW } = g;
    const hip = HIP_Y + dip;
    const kneeY = hip + 11 + dip;
    const ankleY = GROUND - 3;
    const stance = Math.round(g.shoulderW * 0.28);

    for (const s of [-1, 1]) {
      const hx = CX + s * stance;
      const kx = CX + s * (stance + 1);
      const ax = CX + s * (stance + 1);
      const outer = s > 0 ? Math.floor(legW / 2) - 1 : -Math.floor(legW / 2);
      this.line(hx, hip, kx, kneeY, legW, KIT.shorts);
      this.px(hx + outer, hip, 1, kneeY - hip, KIT.shortsShade);
      this.line(kx, kneeY, ax, ankleY, legW - 1, KIT.skin);
      this.px(kx + outer, kneeY, 1, ankleY - kneeY, KIT.skinShade);

      if (this.has("knee_sleeve")) {
        this.px(kx - Math.floor(legW / 2), kneeY - 2, legW, 5, KIT.sleeve);
      }
      // Shoe
      this.px(ax - Math.floor(legW / 2) - 1, ankleY, legW + 2, 2, KIT.shoe);
      this.px(ax - Math.floor(legW / 2) - 1, ankleY + 2, legW + 2, 1, KIT.shoeSole);
    }
  }

  drawTorso(g, dip) {
    const { shoulderW, waistW } = g;
    const top = SHOULDER_Y + dip;
    const bottom = HIP_Y + dip;
    const rows = bottom - top;

    // Taper from shoulders to waist, one row at a time — a pixel V.
    // The tank runs the full torso; the shorts waistband closes it off, so
    // there is no accidental crop top.
    for (let i = 0; i < rows; i++) {
      const t = i / (rows - 1);
      const w = Math.round(shoulderW - (shoulderW - waistW) * Math.pow(t, 0.75));
      const x = CX - Math.floor(w / 2);
      const waistband = i >= rows - 3;
      this.px(x, top + i, w, 1, waistband ? KIT.shorts : KIT.tank);
      this.px(x + w - 1, top + i, 1, 1, waistband ? KIT.shortsShade : KIT.tankShade);
      // Tank straps leave the deltoids bare at the very top.
      if (i < 2) {
        this.px(x, top + i, 3, 1, KIT.skin);
        this.px(x + w - 3, top + i, 3, 1, KIT.skin);
      }
    }

    // A chest split, once there is a chest to split.
    if (shoulderW > 20) this.px(CX, top + 3, 1, 5, KIT.tankShade);
    if (shoulderW > 26) {
      this.px(CX - 4, top + 2, 3, 1, KIT.tankShade);
      this.px(CX + 2, top + 2, 3, 1, KIT.tankShade);
    }

    if (this.has("belt")) {
      const w = waistW + 2;
      this.px(CX - Math.floor(w / 2), bottom - 4, w, 3, KIT.belt);
      this.px(CX - 1, bottom - 4, 2, 3, KIT.beltBuckle);
    }
    // Neck
    this.px(CX - Math.floor(g.neckW / 2), top - 2, g.neckW, 2, KIT.skin);
  }

  drawHead(g, dip, L) {
    const hx = CX - 6;
    const hy = HEAD_TOP + dip;

    // Skull
    this.px(hx, hy, 12, HEAD_H, KIT.skin);
    this.px(hx + 11, hy + 2, 1, HEAD_H - 3, KIT.skinShade);
    this.px(hx - 1, hy + 4, 1, 2, KIT.skin);      // ears
    this.px(hx + 12, hy + 4, 1, 2, KIT.skin);

    // Hair
    if (!this.has("cap")) {
      this.px(hx, hy - 1, 12, 3, KIT.hair);
      this.px(hx, hy + 2, 3, 1, KIT.hair);
      this.px(hx + 9, hy + 2, 3, 1, KIT.hairShade);
    }

    const straining = L > 0.55;
    const mood = this.spec.mood || "neutral";
    const eyeY = hy + 4;

    if (this.has("shades")) {
      this.px(hx + 1, eyeY - 1, 10, 4, KIT.shades);
      this.px(hx + 5, eyeY, 2, 1, KIT.metalShade);
    } else if (straining) {
      // Squeezed shut, plus angry brows. This is the funny bit.
      this.px(hx + 2, eyeY + 1, 3, 1, KIT.hairShade);
      this.px(hx + 7, eyeY + 1, 3, 1, KIT.hairShade);
      this.px(hx + 2, eyeY - 1, 2, 1, KIT.hair);
      this.px(hx + 8, eyeY - 1, 2, 1, KIT.hair);
    } else {
      const blink = Math.floor(performance.now() / 220) % 22 === 0;
      const h = blink ? 1 : 2;
      const y = blink ? eyeY + 1 : eyeY;
      this.px(hx + 3, y, 2, h, KIT.shades);
      if (mood === "wink") this.px(hx + 7, eyeY + 1, 2, 1, KIT.shades);
      else this.px(hx + 7, y, 2, h, KIT.shades);
    }

    // Mouth
    const my = hy + 8;
    if (straining) {
      this.px(hx + 4, my - 1, 4, 3, KIT.mouth);       // open, mid-grunt
      this.px(hx + 5, my, 2, 1, KIT.chalk);           // teeth
    } else if (mood === "grin") {
      this.px(hx + 4, my, 4, 1, KIT.mouth);
      this.px(hx + 3, my - 1, 1, 1, KIT.mouth);
      this.px(hx + 8, my - 1, 1, 1, KIT.mouth);
    } else {
      this.px(hx + 5, my, 3, 1, KIT.mouth);
    }

    if (this.has("headband")) {
      this.px(hx - 1, hy + 1, 14, 2, KIT.tank);
      this.px(hx - 1, hy + 2, 14, 1, KIT.tankShade);
    }
    if (this.has("cap")) {
      this.px(hx - 1, hy - 2, 14, 4, KIT.tank);
      this.px(hx - 1, hy + 1, 14, 1, KIT.tankShade);
      this.px(hx + 11, hy + 2, 5, 1, KIT.tank);      // brim
    }
  }

  drawArms(g, dip, barY, barTilt) {
    const { armW, shoulderW } = g;
    const grip = Math.floor(shoulderW / 2) + 5;

    for (const s of [-1, 1]) {
      const sx = CX + s * (Math.floor(shoulderW / 2) - 1);
      const sy = SHOULDER_Y + dip + 2;
      const handX = CX + s * grip;
      const handY = barY + 1 + s * barTilt;

      // Elbow flares out and down when racked, tucks under when locked out.
      const midX = (sx + handX) / 2;
      const midY = (sy + handY) / 2;
      const flare = clamp((barY - BAR_UP_Y) / (BAR_DOWN_Y - BAR_UP_Y), 0, 1);
      const ex = Math.round(midX + s * (2 + flare * 5));
      const ey = Math.round(midY + flare * 5);

      this.line(sx, sy, ex, ey, armW, KIT.skin);
      this.line(ex, ey, handX, handY, armW - 1, KIT.skin);
      this.px(ex, ey, 1, 2, KIT.skinShade);

      // Bicep swells at the top of the press once there is a bicep.
      if (g.shoulderW > 22) {
        this.px(Math.round((sx + ex) / 2) - 1, Math.round((sy + ey) / 2) - 1, 2, 2, KIT.skinShade);
      }
      if (this.has("elbow_sleeve")) {
        this.px(ex - Math.floor(armW / 2), ey - 1, armW, 4, KIT.sleeve);
      }
      if (this.has("wrist_brace")) {
        this.line(handX, handY, Math.round((ex + handX) / 2), Math.round((ey + handY) / 2), armW, KIT.band);
      } else if (this.has("wrist_wrap")) {
        const wx = Math.round(handX - s * 1);
        this.px(wx - Math.floor(armW / 2), handY + 1, armW + 1, 3, KIT.band);
        this.px(wx - Math.floor(armW / 2), handY + 3, armW + 1, 1, KIT.bandShade);
      }
      // Fist over the bar
      this.px(handX - 1, handY - 1, 3, 3, KIT.skin);

      // Tape goes on last, over the deltoid — drawn before the arm it
      // would be hidden by it.
      if (s > 0 && this.has("shoulder_tape")) {
        for (let i = 0; i < 5; i++) this.px(sx - 3 + i, sy - 2 + i, 2, 1, KIT.tape);
      }
    }
  }

  drawBar(g, barY, barTilt) {
    const grip = Math.floor(g.shoulderW / 2) + 5;
    const plates = clamp(this.spec.plates || 1, 1, 3);
    const inner = grip + 3;                                   // first plate starts here
    const half = inner + plates * (g.plateW + 1);              // sleeve runs through them

    // Shaft. Drawn as one tilted line so both ends stay on the bar.
    this.line(CX - half, barY - barTilt, CX + half, barY + barTilt, 2, KIT.metal);

    for (const s of [-1, 1]) {
      const tilt = s * barTilt;
      // Collar, just inside the plates.
      this.px(CX + s * (inner - 2) - (s < 0 ? 1 : 0), barY - 1 + tilt, 2, 4, KIT.metalShade);

      for (let i = 0; i < plates; i++) {
        const from = inner + i * (g.plateW + 1);
        const x = s > 0 ? CX + from : CX - from - g.plateW;
        const h = g.plateH - i * 3;                            // outer plates are smaller
        // Centred on the shaft, which sits at barY-1..barY.
        const y = barY + tilt - Math.floor(h / 2);
        this.px(x, y, g.plateW, h, KIT.plate);
        this.px(x, y, g.plateW, 1, KIT.plateRim);               // rims read as the lip
        this.px(x, y + h - 1, g.plateW, 1, KIT.plateRim);
        this.px(x + g.plateW - 1, y + 1, 1, h - 2, KIT.metalShade);   // outer shading
      }
    }
  }

  drawProps() {
    const y = GROUND;
    if (this.has("water_bottle")) {
      this.px(19, y - 9, 4, 9, KIT.tape);
      this.px(20, y - 11, 2, 2, KIT.metalShade);
      this.px(19, y - 6, 4, 1, KIT.chalk);
    }
    if (this.has("coffee")) {
      this.px(26, y - 5, 5, 5, KIT.chalk);
      this.px(26, y - 6, 5, 1, KIT.metalShade);
      this.px(31, y - 4, 1, 2, KIT.metalShade);
      this.px(28, y - 9, 1, 2, KIT.metalShade);         // steam
      this.px(29, y - 11, 1, 1, KIT.metalShade);
    }
    if (this.has("banana")) {
      this.px(34, y - 2, 5, 2, KIT.beltBuckle);
      this.px(33, y - 3, 1, 1, KIT.beltBuckle);
      this.px(39, y - 3, 1, 1, KIT.hairShade);
    }
    if (this.has("towel")) {
      this.px(80, y - 3, 8, 3, KIT.band);
      this.px(80, y - 1, 8, 1, KIT.bandShade);
    }
    if (this.has("notebook")) {
      this.px(70, y - 4, 8, 4, KIT.chalk);
      this.px(71, y - 3, 6, 1, KIT.metalShade);
      this.px(71, y - 2, 4, 1, KIT.metalShade);
    }
    if (this.has("chalk")) {
      this.px(90, y - 3, 5, 3, KIT.chalk);
      this.px(90, y - 1, 5, 1, KIT.bandShade);
    }
    if (this.has("cat")) {
      const cx = 92, cy = y - 6;
      this.px(cx, cy + 2, 7, 4, KIT.hairShade);        // body
      this.px(cx + 4, cy, 4, 4, KIT.hairShade);        // head
      this.px(cx + 4, cy - 1, 1, 1, KIT.hairShade);    // ears
      this.px(cx + 7, cy - 1, 1, 1, KIT.hairShade);
      this.px(cx + 5, cy + 1, 1, 1, KIT.sweat);        // eyes
      this.px(cx + 7, cy + 1, 1, 1, KIT.sweat);
      this.px(cx - 1, cy + 1, 1, 3, KIT.hairShade);    // tail
    }
  }

  drawFx(g, dip, L, barY, phase) {
    // Effort marks either side of the head at the hard part of the rep.
    if (L > 0.45 && L < 0.95) {
      const hy = HEAD_TOP + dip + 2;
      for (const s of [-1, 1]) {
        const x = CX + s * 11;
        this.px(x, hy, 1, 2, KIT.metalShade);
        this.px(x + s, hy + 3, 1, 2, KIT.metalShade);
      }
    }
    // Sweat flies off at lockout.
    if (L > 0.9) {
      const j = Math.floor(phase * 40);
      this.px(CX - 12 + Math.round(noise(j) * 2), HEAD_TOP + dip + Math.round(noise(j + 7) * 3), 1, 2, KIT.sweat);
      this.px(CX + 12 + Math.round(noise(j + 3) * 2), HEAD_TOP + dip + 4 + Math.round(noise(j + 9) * 3), 1, 2, KIT.sweat);
    }
    // Chalk puff off the hands as the bar leaves the shoulders.
    if (this.has("chalk") && L > 0.05 && L < 0.3) {
      const grip = Math.floor(g.shoulderW / 2) + 5;
      for (const s of [-1, 1]) {
        this.px(CX + s * (grip + 1), barY + 4, 1, 1, KIT.chalk);
        this.px(CX + s * (grip + 3), barY + 6, 1, 1, KIT.chalk);
      }
    }
    // Dust at the feet on the drive out of the bottom.
    if (L > 0.02 && L < 0.22) {
      this.px(CX - g.shoulderW / 2 - 4, GROUND - 2, 2, 1, this.surface.floorEdge);
      this.px(CX + g.shoulderW / 2 + 3, GROUND - 2, 2, 1, this.surface.floorEdge);
    }
  }

  /** Level-up: an expanding pixel ring. One beat, then gone. */
  drawFlash() {
    const t = 1 - (this.flashUntil - performance.now()) / 900;
    const r = Math.round(8 + t * 30);
    const cy = SHOULDER_Y + 4;
    const step = 6;
    for (let a = 0; a < 360; a += step) {
      const rad = (a * Math.PI) / 180;
      const x = Math.round(CX + Math.cos(rad) * r);
      const y = Math.round(cy + Math.sin(rad) * r * 0.72);
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      this.px(x, y, 1, 1, KIT.plateRim);
    }
  }

  static randomGrunt() {
    return GRUNTS[Math.floor(Math.random() * GRUNTS.length)];
  }
}

export { W as AVATAR_W, H as AVATAR_H };
