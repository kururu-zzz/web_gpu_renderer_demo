// Procedural, welded (watertight where possible) meshes. No external assets.
import { vec3 } from '../core/math.js';

// ---------------------------------------------------------------- noise
function hash3(x, y, z) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function noise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const s = (t) => t * t * (3 - 2 * t);
  const u = s(x - xi), v = s(y - yi), w = s(z - zi);
  const l = (a, b, t) => a + (b - a) * t;
  return l(
    l(l(hash3(xi, yi, zi), hash3(xi + 1, yi, zi), u), l(hash3(xi, yi + 1, zi), hash3(xi + 1, yi + 1, zi), u), v),
    l(l(hash3(xi, yi, zi + 1), hash3(xi + 1, yi, zi + 1), u), l(hash3(xi, yi + 1, zi + 1), hash3(xi + 1, yi + 1, zi + 1), u), v),
    w,
  );
}
function fbm(x, y, z, octaves) {
  let a = 0.5, sum = 0;
  for (let i = 0; i < octaves; i++) {
    sum += a * (noise(x, y, z) * 2 - 1);
    x *= 2.03; y *= 2.03; z *= 2.03; a *= 0.5;
  }
  return sum;
}
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// ---------------------------------------------------------------- helpers
function finalize(positions, indices) {
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

// Grid that wraps in u and optionally in v.
function gridIndices(nu, nv, wrapV, base = 0) {
  const idx = [];
  const rows = wrapV ? nv : nv - 1;
  for (let j = 0; j < rows; j++) {
    const j1 = (j + 1) % nv;
    for (let i = 0; i < nu; i++) {
      const i1 = (i + 1) % nu;
      const a = base + j * nu + i, b = base + j * nu + i1, c = base + j1 * nu + i1, d = base + j1 * nu + i;
      idx.push(a, b, c, a, c, d);
    }
  }
  return idx;
}

function icosphere(subdivisions) {
  const t = (1 + Math.sqrt(5)) / 2;
  const verts = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map(vec3.normalize);
  let faces = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  for (let s = 0; s < subdivisions; s++) {
    const mid = new Map();
    const midpoint = (a, b) => {
      const key = a < b ? a * 10000000 + b : b * 10000000 + a;
      let m = mid.get(key);
      if (m === undefined) {
        m = verts.length;
        verts.push(vec3.normalize(vec3.add(verts[a], verts[b])));
        mid.set(key, m);
      }
      return m;
    };
    const next = [];
    for (let i = 0; i < faces.length; i += 3) {
      const a = faces[i], b = faces[i + 1], c = faces[i + 2];
      const ab = midpoint(a, b), bc = midpoint(b, c), ca = midpoint(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    faces = next;
  }
  return { verts, faces };
}

function displacedSphere(subdivisions, radiusFn) {
  const { verts, faces } = icosphere(subdivisions);
  const pos = [];
  for (const d of verts) {
    const p = radiusFn(d);
    pos.push(p[0], p[1], p[2]);
  }
  return finalize(pos, faces);
}

// ---------------------------------------------------------------- meshes
// Hero: trefoil-like (2,5) torus knot with braided ridges and engraved bands.
function heroKnot() {
  const nu = 1800, nv = 288, P = 2, Q = 5;
  const pos = [];
  const curve = (t) => {
    const r = 1 + 0.42 * Math.cos(Q * t);
    return [r * Math.cos(P * t), 0.5 * Math.sin(Q * t), r * Math.sin(P * t)];
  };
  // Parallel transport frame, with the closing twist distributed evenly.
  const pts = [], tans = [], norms = [];
  for (let i = 0; i < nu; i++) {
    const t = (i / nu) * Math.PI * 2;
    pts.push(curve(t));
    tans.push(vec3.normalize(vec3.sub(curve(t + 1e-4), curve(t - 1e-4))));
  }
  let n = vec3.normalize(vec3.cross(tans[0], [0, 1, 0]));
  for (let i = 0; i < nu; i++) {
    n = vec3.normalize(vec3.sub(n, vec3.scale(tans[i], vec3.dot(n, tans[i]))));
    norms.push(n);
  }
  const last = vec3.normalize(vec3.sub(n, vec3.scale(tans[0], vec3.dot(n, tans[0]))));
  const b0 = vec3.cross(tans[0], norms[0]);
  const twist = Math.atan2(vec3.dot(last, b0), vec3.dot(last, norms[0]));
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const u = i / nu, v = j / nv;
      const T = tans[i], N = norms[i], B = vec3.cross(T, N);
      const a = v * Math.PI * 2 - twist * u;
      const braid = Math.abs(Math.sin((v * 6 + u * 60) * Math.PI)) * Math.abs(Math.sin((v * 6 - u * 60) * Math.PI));
      const band = smooth(0.8, 0.95, Math.sin(u * Math.PI * 2 * 30));
      const groove = smooth(0.92, 1.0, Math.abs(Math.sin(v * Math.PI * 2 * 4)));
      const r = 0.225 + 0.022 * Math.pow(braid, 0.5) * (1 - band) + 0.02 * band - 0.014 * groove * band;
      const dir = vec3.add(vec3.scale(N, Math.cos(a)), vec3.scale(B, Math.sin(a)));
      const p = vec3.add(pts[i], vec3.scale(dir, r));
      pos.push(p[0], p[1], p[2]);
    }
  }
  return finalize(pos, gridIndices(nu, nv, true));
}

// Fluted column with base and capital, height 10, centred.
function pillar() {
  const nu = 240, nv = 400;
  const pos = [];
  const profile = (h) => {
    let r = 0.78 - 0.12 * h;
    r += 0.42 * (1 - smooth(0.015, 0.03, h));
    r += 0.26 * smooth(0.028, 0.033, h) * (1 - smooth(0.05, 0.062, h));
    r += 0.2 * Math.exp(-Math.pow((h - 0.08) / 0.008, 2));
    r += 0.2 * Math.exp(-Math.pow((h - 0.9) / 0.008, 2));
    r += 0.24 * smooth(0.935, 0.95, h);
    r += 0.18 * smooth(0.968, 0.974, h);
    return r;
  };
  for (let j = 0; j < nv; j++) {
    const h = j / (nv - 1);
    const fluted = smooth(0.1, 0.13, h) * (1 - smooth(0.85, 0.88, h));
    const knurl = Math.exp(-Math.pow((h - 0.5) / 0.025, 2));
    for (let i = 0; i < nu; i++) {
      const a = (i / nu) * Math.PI * 2;
      let r = profile(h);
      r -= fluted * (1 - knurl) * 0.09 * Math.pow(Math.abs(Math.sin(a * 10)), 0.6);
      r += knurl * 0.05 * Math.abs(Math.sin(a * 24 + h * 500) * Math.sin(a * 24 - h * 500));
      r += 0.006 * fbm(Math.cos(a) * 6, h * 60, Math.sin(a) * 6, 3);
      pos.push(Math.cos(a) * r, (h - 0.5) * 10, -Math.sin(a) * r);
    }
  }
  const idx = gridIndices(nu, nv, false);
  const bottom = pos.length / 3; pos.push(0, -5, 0);
  const top = bottom + 1; pos.push(0, 5, 0);
  for (let i = 0; i < nu; i++) {
    const i1 = (i + 1) % nu;
    idx.push(bottom, i1, i);
    idx.push(top, (nv - 1) * nu + i, (nv - 1) * nu + i1);
  }
  return finalize(pos, idx);
}

function rock(seed) {
  return displacedSphere(6, (d) => {
    const [x, y, z] = d;
    let r = 1 + 0.45 * fbm(x * 1.4 + seed, y * 1.4, z * 1.4, 4);
    const ridge = 1 - Math.abs(fbm(x * 3.1, y * 3.1 + seed, z * 3.1, 4));
    r += 0.16 * ridge * ridge * ridge;
    // Flatten into facets to get a fractured stone silhouette.
    const planes = [[0.8, 0.5, 0.33], [-0.7, 0.2, 0.68], [0.1, -0.9, -0.42], [-0.3, 0.7, -0.65]];
    for (let k = 0; k < planes.length; k++) {
      const pn = vec3.normalize(planes[k]);
      const proj = vec3.dot(d, pn) * r;
      const limit = 0.82 + 0.1 * hash3(seed, k, 7);
      if (proj > limit) r *= limit / proj + (1 - limit / proj) * 0.12;
    }
    r += 0.025 * fbm(x * 12, y * 12, z * 12 + seed, 3);
    return vec3.scale(d, r);
  });
}

// Carved ornamental orb.
function relic() {
  return displacedSphere(6, (d) => {
    const [x, y, z] = d;
    const lon = Math.atan2(z, x), lat = Math.asin(Math.max(-1, Math.min(1, y)));
    const g = Math.sin(x * 9) * Math.cos(y * 9) + Math.sin(y * 9) * Math.cos(z * 9) + Math.sin(z * 9) * Math.cos(x * 9);
    let r = 1 - 0.13 * (1 - smooth(0.12, 0.34, Math.abs(g)));
    r += 0.07 * smooth(0.9, 0.97, Math.cos(lat * 14));
    r += 0.025 * Math.abs(Math.sin(lon * 36)) * smooth(0.85, 0.95, Math.cos(lat * 14));
    return vec3.scale(d, r);
  });
}

function sphere() {
  return displacedSphere(5, (d) => d);
}

function ring() {
  const nu = 600, nv = 40;
  const pos = [];
  for (let j = 0; j < nv; j++) {
    const a = (j / nv) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const sx = Math.sign(ca) * Math.pow(Math.abs(ca), 0.35);
    const sy = Math.sign(sa) * Math.pow(Math.abs(sa), 0.35);
    for (let i = 0; i < nu; i++) {
      const u = (i / nu) * Math.PI * 2;
      const notch = 1 - 0.35 * smooth(0.93, 0.99, Math.cos(u * 72));
      const r = 1 + 0.03 * sx * notch;
      pos.push(Math.cos(u) * r, 0.016 * sy * notch, -Math.sin(u) * r);
    }
  }
  return finalize(pos, gridIndices(nu, nv, true));
}

// Unit rounded box (half extent 1) with bevel radius `bevel`.
function roundedBox(n, bevel) {
  const pos = [], idx = [], map = new Map();
  const coords = [];
  // Concentrate vertices on the bevels.
  const edge = Math.round(n * 0.2);
  for (let i = 0; i <= n; i++) {
    let c;
    if (i <= edge) c = -1 + (i / edge) * bevel;
    else if (i >= n - edge) c = 1 - ((n - i) / edge) * bevel;
    else c = -1 + bevel + ((i - edge) / (n - 2 * edge)) * (2 - 2 * bevel);
    coords.push(c);
  }
  const vertex = (p) => {
    const key = `${p[0].toFixed(5)},${p[1].toFixed(5)},${p[2].toFixed(5)}`;
    let v = map.get(key);
    if (v === undefined) {
      const inner = p.map((c) => Math.max(-1 + bevel, Math.min(1 - bevel, c)));
      const d = vec3.normalize(vec3.sub(p, inner));
      v = pos.length / 3;
      pos.push(inner[0] + d[0] * bevel, inner[1] + d[1] * bevel, inner[2] + d[2] * bevel);
      map.set(key, v);
    }
    return v;
  };
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [-1, 1]) {
      const u = (axis + 1) % 3, w = (axis + 2) % 3;
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const corner = (a, b) => { const p = [0, 0, 0]; p[axis] = sign; p[u] = coords[a]; p[w] = coords[b]; return vertex(p); };
          const a = corner(i, j), b = corner(i + 1, j), c = corner(i + 1, j + 1), d = corner(i, j + 1);
          if (sign > 0) idx.push(a, b, c, a, c, d);
          else idx.push(a, c, b, a, d, c);
        }
      }
    }
  }
  return finalize(pos, idx);
}

// Elongated crystal, shaded with geometric normals in the G-buffer pass.
function crystal() {
  return displacedSphere(4, (d) => {
    const a = Math.atan2(d[2], d[0]);
    const sector = Math.PI / 3;
    const local = ((a % sector) + sector) % sector - sector / 2;
    const hex = 0.42 / Math.cos(local);
    const radial = Math.hypot(d[0], d[2]);
    const slope = Math.abs(d[1]) / Math.max(radial, 1e-5);
    // Intersect the ray with the prism sides and the pyramidal tips.
    const tSide = hex / Math.max(radial, 1e-5);
    const tTip = 1.6 / Math.max(Math.abs(d[1]) + radial * 1.7 * Math.cos(local) , 1e-5);
    const t = slope > 40 ? 1.6 / Math.abs(d[1]) : Math.min(tSide, tTip);
    return vec3.scale(d, t);
  });
}

export const MESH_BUILDERS = {
  hero: heroKnot,
  pillar,
  rockA: () => rock(3),
  rockB: () => rock(17),
  relic,
  sphere,
  ring,
  box: () => roundedBox(40, 0.12),
  slab: () => roundedBox(24, 0.035),
  crystal,
};
export const MESH_NAMES = Object.keys(MESH_BUILDERS);
