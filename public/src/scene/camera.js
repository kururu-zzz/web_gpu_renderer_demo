// Cinematic spline camera with a free-fly override.
import { vec3 } from '../core/math.js';

const DEG = Math.PI / 180;
// [position, target, vertical fov in degrees, seconds to the next key]
const SHOTS = [
  [[-6, 1.5, 40], [0, 5.2, 0], 52, 7],
  [[11, 2.6, 23], [0, 7.2, 0], 48, 6],
  [[15, 7.2, 5], [0, 7.6, 0], 42, 6],
  [[7, 9.4, -6.2], [0, 7.6, 0], 38, 5],
  [[3.4, 8.3, 3.9], [0.4, 7.7, 0.4], 36, 6],
  [[-8.6, 1.6, -7.5], [-15, 1.0, 3], 46, 6],
  [[-10.5, 1.3, 6.5], [-15.5, 1.1, -4], 46, 6],
  [[19, 2.4, -11], [9, 7, -23], 54, 6],
  [[4, 3.8, -23], [-13, 9, -19], 54, 7],
  [[-42, 25, -12], [0, 5, 0], 58, 7],
  [[-31, 13, 31], [0, 6, 0], 54, 7],
];

function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return p1.map((_, i) => 0.5 * ((2 * p1[i]) + (-p0[i] + p2[i]) * t + (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * t2 + (-p0[i] + 3 * p1[i] - 3 * p2[i] + p3[i]) * t3));
}

export class CameraRig {
  constructor(canvas) {
    this.mode = 'cinematic';
    this.time = 0;
    this.pos = SHOTS[0][0].slice();
    this.forward = vec3.normalize(vec3.sub(SHOTS[0][1], SHOTS[0][0]));
    this.fov = SHOTS[0][2] * DEG;
    this.yaw = 0;
    this.pitch = 0;
    this.keys = new Set();
    this.cut = true;
    this.duration = SHOTS.reduce((s, k) => s + k[3], 0);
    this.listeners = [];

    let dragging = false, lastX = 0, lastY = 0;
    canvas.addEventListener('pointerdown', (e) => {
      dragging = true; lastX = e.clientX; lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.takeControl();
      this.yaw -= (e.clientX - lastX) * 0.0032;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch - (e.clientY - lastY) * 0.0032));
      lastX = e.clientX; lastY = e.clientY;
    });
    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      const k = e.key.toLowerCase();
      if ('wasdqe'.includes(k) && k.length === 1) { this.keys.add(k); this.takeControl(); }
      if (e.key === 'Shift') this.keys.add('shift');
    });
    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.key.toLowerCase());
      if (e.key === 'Shift') this.keys.delete('shift');
    });
    window.addEventListener('blur', () => this.keys.clear());
  }

  onModeChange(fn) { this.listeners.push(fn); }

  takeControl() {
    if (this.mode === 'free') return;
    this.mode = 'free';
    this.yaw = Math.atan2(-this.forward[0], -this.forward[2]);
    this.pitch = Math.asin(Math.max(-1, Math.min(1, this.forward[1])));
    this.listeners.forEach((fn) => fn(this.mode));
  }

  setCinematic() {
    if (this.mode === 'cinematic') return;
    this.mode = 'cinematic';
    this.cut = true;
    this.listeners.forEach((fn) => fn(this.mode));
  }

  update(dt) {
    if (this.mode === 'cinematic') {
      this.time = (this.time + dt) % this.duration;
      let t = this.time, i = 0;
      while (t > SHOTS[i][3]) { t -= SHOTS[i][3]; i++; }
      const u = t / SHOTS[i][3];
      const s = u * u * (3 - 2 * u) * 0.35 + u * 0.65;  // ease without stopping
      const at = (k) => SHOTS[(k + SHOTS.length) % SHOTS.length];
      const pos = catmull(at(i - 1)[0], at(i)[0], at(i + 1)[0], at(i + 2)[0], s);
      const target = catmull(at(i - 1)[1], at(i)[1], at(i + 1)[1], at(i + 2)[1], s);
      this.fov = (at(i)[2] + (at(i + 1)[2] - at(i)[2]) * s) * DEG;
      this.pos = pos;
      this.forward = vec3.normalize(vec3.sub(target, pos));
      return;
    }
    const speed = (this.keys.has('shift') ? 28 : 7) * dt;
    const fwd = [-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch)];
    const right = vec3.normalize(vec3.cross(fwd, [0, 1, 0]));
    let move = [0, 0, 0];
    if (this.keys.has('w')) move = vec3.add(move, fwd);
    if (this.keys.has('s')) move = vec3.sub(move, fwd);
    if (this.keys.has('d')) move = vec3.add(move, right);
    if (this.keys.has('a')) move = vec3.sub(move, right);
    if (this.keys.has('e')) move[1] += 1;
    if (this.keys.has('q')) move[1] -= 1;
    if (vec3.length(move) > 0) this.pos = vec3.add(this.pos, vec3.scale(vec3.normalize(move), speed));
    this.forward = fwd;
  }

  consumeCut() {
    const c = this.cut;
    this.cut = false;
    return c;
  }
}
