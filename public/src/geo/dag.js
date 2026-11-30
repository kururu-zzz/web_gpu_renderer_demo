// Nanite-style cluster LOD DAG builder: meshlet clustering, cluster grouping,
// locked-boundary quadric simplification and monotonic error bounds.
export const MAX_TRIS = 64;
const MAX_VERTS = 128;
const GROUP_SIZE = 8;
export const CLUSTER_WORDS = 24;

const EDGE_BASE = 67108864; // 2^26: keys stay exact in float64
const edgeKey = (a, b) => (a < b ? a * EDGE_BASE + b : b * EDGE_BASE + a);

function faceNormal(P, a, b, c) {
  const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
  const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
  const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

function vertexNormals(P, I) {
  const N = new Float32Array(P.length);
  for (let t = 0; t < I.length; t += 3) {
    const n = faceNormal(P, I[t], I[t + 1], I[t + 2]);
    for (let k = 0; k < 3; k++) {
      const v = I[t + k] * 3;
      N[v] += n[0]; N[v + 1] += n[1]; N[v + 2] += n[2];
    }
  }
  for (let v = 0; v < N.length; v += 3) {
    const l = Math.hypot(N[v], N[v + 1], N[v + 2]) || 1;
    N[v] /= l; N[v + 1] /= l; N[v + 2] /= l;
  }
  return N;
}

function octEncode(x, y, z) {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let u = x / s, v = y / s;
  if (z < 0) {
    const ou = u;
    u = (1 - Math.abs(v)) * (ou >= 0 ? 1 : -1);
    v = (1 - Math.abs(ou)) * (v >= 0 ? 1 : -1);
  }
  const q = (f) => Math.round(Math.max(-1, Math.min(1, f)) * 32767) & 0xffff;
  return (q(u) | (q(v) << 16)) >>> 0;
}

// Greedy adjacency-driven meshlet partitioning.
function clusterize(P, tris) {
  const count = tris.length / 3;
  const edges = new Map();
  const adj = new Int32Array(count * 3).fill(-1);
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(tris[t * 3 + k], tris[t * 3 + ((k + 1) % 3)]);
      const other = edges.get(key);
      if (other === undefined) {
        edges.set(key, t * 3 + k);
      } else {
        const ot = (other / 3) | 0;
        adj[t * 3 + k] = ot;
        adj[other] = t;
      }
    }
  }
  const cx = new Float32Array(count), cy = new Float32Array(count), cz = new Float32Array(count);
  for (let t = 0; t < count; t++) {
    const a = tris[t * 3] * 3, b = tris[t * 3 + 1] * 3, c = tris[t * 3 + 2] * 3;
    cx[t] = (P[a] + P[b] + P[c]) / 3;
    cy[t] = (P[a + 1] + P[b + 1] + P[c + 1]) / 3;
    cz[t] = (P[a + 2] + P[b + 2] + P[c + 2]) / 3;
  }
  const used = new Uint8Array(count);
  const queued = new Int32Array(count).fill(-1);
  const out = [];
  let cursor = 0, assigned = 0, carry = [];
  while (assigned < count) {
    let seed = -1;
    for (const c of carry) if (!used[c]) { seed = c; break; }
    if (seed < 0) { while (used[cursor]) cursor++; seed = cursor; }
    const list = [];
    const verts = new Set();
    const frontier = [seed];
    queued[seed] = out.length;
    let sx = 0, sy = 0, sz = 0, spread = 0;
    while (list.length < MAX_TRIS && frontier.length) {
      let best = -1, bestScore = Infinity;
      const n = list.length || 1;
      for (let i = 0; i < frontier.length; i++) {
        const t = frontier[i];
        let fresh = 0;
        for (let k = 0; k < 3; k++) if (!verts.has(tris[t * 3 + k])) fresh++;
        const dx = cx[t] - sx / n, dy = cy[t] - sy / n, dz = cz[t] - sz / n;
        const d = list.length ? Math.sqrt(dx * dx + dy * dy + dz * dz) : 0;
        // Triangles that would be stranded (few free neighbours) go first.
        let free = 0;
        for (let k = 0; k < 3; k++) { const a = adj[t * 3 + k]; if (a >= 0 && !used[a]) free++; }
        const score = (d / (spread / n + 1e-9)) + fresh * 0.45 + free * 0.2;
        if (score < bestScore) { bestScore = score; best = i; }
      }
      const t = frontier[best];
      frontier[best] = frontier[frontier.length - 1];
      frontier.pop();
      let fresh = 0;
      for (let k = 0; k < 3; k++) if (!verts.has(tris[t * 3 + k])) fresh++;
      if (verts.size + fresh > MAX_VERTS) continue;
      const dx = cx[t] - sx / n, dy = cy[t] - sy / n, dz = cz[t] - sz / n;
      if (list.length) spread += Math.sqrt(dx * dx + dy * dy + dz * dz);
      list.push(t);
      used[t] = 1;
      assigned++;
      sx += cx[t]; sy += cy[t]; sz += cz[t];
      for (let k = 0; k < 3; k++) {
        verts.add(tris[t * 3 + k]);
        const a = adj[t * 3 + k];
        if (a >= 0 && !used[a] && queued[a] !== out.length) { queued[a] = out.length; frontier.push(a); }
      }
    }
    carry = frontier;
    const own = new Uint32Array(list.length * 3);
    for (let i = 0; i < list.length; i++) {
      own[i * 3] = tris[list[i] * 3];
      own[i * 3 + 1] = tris[list[i] * 3 + 1];
      own[i * 3 + 2] = tris[list[i] * 3 + 2];
    }
    out.push(own);
  }
  return out;
}

function clusterBounds(P, tris) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const v of tris) {
    for (let k = 0; k < 3; k++) {
      const p = P[v * 3 + k];
      if (p < min[k]) min[k] = p;
      if (p > max[k]) max[k] = p;
    }
  }
  const c = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let r = 0;
  for (const v of tris) r = Math.max(r, Math.hypot(P[v * 3] - c[0], P[v * 3 + 1] - c[1], P[v * 3 + 2] - c[2]));
  // Normal cone for backface cluster culling.
  const normals = [];
  const axis = [0, 0, 0];
  for (let t = 0; t < tris.length; t += 3) {
    const n = faceNormal(P, tris[t], tris[t + 1], tris[t + 2]);
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l < 1e-12) continue;
    const u = [n[0] / l, n[1] / l, n[2] / l];
    normals.push(u);
    axis[0] += u[0]; axis[1] += u[1]; axis[2] += u[2];
  }
  const al = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  axis[0] /= al; axis[1] /= al; axis[2] /= al;
  let minDot = 1;
  for (const n of normals) minDot = Math.min(minDot, n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2]);
  const cutoff = minDot <= 0.1 ? 2 : Math.sqrt(1 - minDot * minDot);
  return { sphere: [c[0], c[1], c[2], r], cone: [axis[0], axis[1], axis[2], cutoff] };
}

function mergeSpheres(spheres) {
  let c = spheres[0].slice();
  for (let i = 1; i < spheres.length; i++) {
    const s = spheres[i];
    const dx = s[0] - c[0], dy = s[1] - c[1], dz = s[2] - c[2];
    const d = Math.hypot(dx, dy, dz);
    if (d + s[3] <= c[3]) continue;
    if (d + c[3] <= s[3]) { c = s.slice(); continue; }
    const r = (d + c[3] + s[3]) / 2;
    const t = (r - c[3]) / d;
    c = [c[0] + dx * t, c[1] + dy * t, c[2] + dz * t, r];
  }
  c[3] *= 1.00001;
  return c;
}

function buildGroups(clusters, ids, groupSize) {
  const owner = new Map();
  const links = ids.map(() => new Map());
  ids.forEach((id, i) => {
    const t = clusters[id].tris;
    for (let k = 0; k < t.length; k += 3) {
      for (let e = 0; e < 3; e++) {
        const key = edgeKey(t[k + e], t[k + ((e + 1) % 3)]);
        const o = owner.get(key);
        if (o === undefined) owner.set(key, i);
        else if (o !== i) {
          links[i].set(o, (links[i].get(o) || 0) + 1);
          links[o].set(i, (links[o].get(i) || 0) + 1);
        }
      }
    }
  });
  const taken = new Uint8Array(ids.length);
  const groups = [];
  let carry = [];
  let cursor = 0, left = ids.length;
  while (left > 0) {
    let seed = -1;
    for (const c of carry) if (!taken[c]) { seed = c; break; }
    if (seed < 0) { while (taken[cursor]) cursor++; seed = cursor; }
    const members = [seed];
    taken[seed] = 1;
    left--;
    const cand = new Map(links[seed]);
    while (members.length < groupSize) {
      let best = -1, bw = 0;
      for (const [k, w] of cand) {
        if (taken[k]) { cand.delete(k); continue; }
        if (w > bw) { bw = w; best = k; }
      }
      if (best < 0) break;
      members.push(best);
      taken[best] = 1;
      left--;
      cand.delete(best);
      for (const [k, w] of links[best]) if (!taken[k]) cand.set(k, (cand.get(k) || 0) + w);
    }
    carry = [...cand.keys()];
    groups.push(members);
  }

  // Undersized groups (stranded slivers) cannot simplify because every vertex is a locked
  // boundary; fold them into the neighbouring group they share the most edges with.
  const groupOf = new Int32Array(ids.length);
  groups.forEach((g, gi) => { for (const m of g) groupOf[m] = gi; });
  const tris = (g) => g.reduce((s, m) => s + clusters[ids[m]].tris.length / 3, 0);
  const minTris = Math.min(MAX_TRIS * 3, tris(groups.flat()) / 2);
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    if (!g.length || tris(g) >= minTris) continue;
    const weight = new Map();
    for (const m of g) {
      for (const [k, w] of links[m]) {
        const og = groupOf[k];
        if (og !== gi) weight.set(og, (weight.get(og) || 0) + w);
      }
    }
    let best = -1, bw = 0;
    for (const [og, w] of weight) if (w > bw) { bw = w; best = og; }
    if (best < 0) continue;
    for (const m of g) { groups[best].push(m); groupOf[m] = best; }
    groups[gi] = [];
  }
  return groups.filter((g) => g.length).map((g) => g.map((i) => ids[i]));
}

class Heap {
  constructor() { this.a = []; }
  push(item) {
    const a = this.a;
    let i = a.length;
    a.push(item);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].cost <= item.cost) break;
      a[i] = a[p];
      i = p;
    }
    a[i] = item;
  }
  pop() {
    const a = this.a;
    const top = a[0], last = a.pop();
    if (a.length) {
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= a.length) break;
        if (c + 1 < a.length && a[c + 1].cost < a[c].cost) c++;
        if (a[c].cost >= last.cost) break;
        a[i] = a[c];
        i = c;
      }
      a[i] = last;
    }
    return top;
  }
}

// Quadric error metric with half-edge collapses (vertices are never moved).
function simplify(P, tris, locked, target) {
  const local = new Map();
  const global = [];
  const T = new Int32Array(tris.length);
  for (let i = 0; i < tris.length; i++) {
    let v = local.get(tris[i]);
    if (v === undefined) { v = global.length; local.set(tris[i], v); global.push(tris[i]); }
    T[i] = v;
  }
  const nv = global.length, nt = tris.length / 3;
  const Q = new Float64Array(nv * 11);
  const vt = Array.from({ length: nv }, () => []);
  const alive = new Uint8Array(nt).fill(1);
  for (let t = 0; t < nt; t++) {
    const n = faceNormal(P, global[T[t * 3]], global[T[t * 3 + 1]], global[T[t * 3 + 2]]);
    const l = Math.hypot(n[0], n[1], n[2]);
    for (let k = 0; k < 3; k++) vt[T[t * 3 + k]].push(t);
    if (l < 1e-15) continue;
    const a = n[0] / l, b = n[1] / l, c = n[2] / l, g = global[T[t * 3]] * 3;
    const d = -(a * P[g] + b * P[g + 1] + c * P[g + 2]);
    const w = l * 0.5;
    const q = [a * a, a * b, a * c, a * d, b * b, b * c, b * d, c * c, c * d, d * d, 1];
    for (let k = 0; k < 3; k++) {
      const o = T[t * 3 + k] * 11;
      for (let m = 0; m < 11; m++) Q[o + m] += q[m] * w;
    }
  }
  const evalCost = (u, v) => {
    const a = u * 11, b = v * 11, g = global[v] * 3;
    const x = P[g], y = P[g + 1], z = P[g + 2];
    const q = (m) => Q[a + m] + Q[b + m];
    const e = q(0) * x * x + 2 * q(1) * x * y + 2 * q(2) * x * z + 2 * q(3) * x + q(4) * y * y +
      2 * q(5) * y * z + 2 * q(6) * y + q(7) * z * z + 2 * q(8) * z + q(9);
    return Math.max(0, e) / Math.max(q(10), 1e-20);
  };
  const version = new Int32Array(nv);
  const dead = new Uint8Array(nv);
  const heap = new Heap();
  const push = (u, v) => {
    if (locked[global[u]]) return;
    heap.push({ cost: evalCost(u, v), u, v, su: version[u], sv: version[v] });
  };
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const u = T[t * 3 + k], v = T[t * 3 + ((k + 1) % 3)];
      push(u, v);
      push(v, u);
    }
  }
  const neighbours = (v) => {
    const s = new Set();
    for (const t of vt[v]) if (alive[t]) for (let k = 0; k < 3; k++) s.add(T[t * 3 + k]);
    s.delete(v);
    return s;
  };
  let live = nt, maxCost = 0;
  while (live > target && heap.a.length) {
    const e = heap.pop();
    const { u, v } = e;
    if (dead[u] || dead[v] || version[u] !== e.su || version[v] !== e.sv) continue;
    let shared = 0, ok = true;
    for (const t of vt[u]) {
      if (!alive[t]) continue;
      const i0 = T[t * 3], i1 = T[t * 3 + 1], i2 = T[t * 3 + 2];
      if (i0 === v || i1 === v || i2 === v) { shared++; continue; }
      const before = faceNormal(P, global[i0], global[i1], global[i2]);
      const after = faceNormal(P, global[i0 === u ? v : i0], global[i1 === u ? v : i1], global[i2 === u ? v : i2]);
      const dot = before[0] * after[0] + before[1] * after[1] + before[2] * after[2];
      const len = Math.hypot(...before) * Math.hypot(...after);
      if (len < 1e-18 || dot < 0.25 * len) { ok = false; break; }
    }
    if (!ok || shared === 0) continue;
    // Link condition keeps the surface manifold.
    const nu = neighbours(u), nvs = neighbours(v);
    let common = 0;
    for (const x of nu) if (nvs.has(x)) common++;
    if (common !== shared) continue;
    for (const t of vt[u]) {
      if (!alive[t]) continue;
      if (T[t * 3] === v || T[t * 3 + 1] === v || T[t * 3 + 2] === v) { alive[t] = 0; live--; continue; }
      for (let k = 0; k < 3; k++) if (T[t * 3 + k] === u) T[t * 3 + k] = v;
      vt[v].push(t);
    }
    vt[v] = vt[v].filter((t) => alive[t]);
    for (let m = 0; m < 11; m++) Q[v * 11 + m] += Q[u * 11 + m];
    dead[u] = 1;
    version[v]++;
    maxCost = Math.max(maxCost, e.cost);
    for (const x of neighbours(v)) { push(x, v); push(v, x); }
  }
  const out = new Uint32Array(live * 3);
  let o = 0;
  for (let t = 0; t < nt; t++) {
    if (!alive[t]) continue;
    for (let k = 0; k < 3; k++) out[o++] = global[T[t * 3 + k]];
  }
  return { tris: out, error: Math.sqrt(maxCost) };
}

export function buildClusterDag({ positions: P, indices }, onLevel) {
  // Make sure closed meshes wind outward.
  let volume = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const n = faceNormal(P, indices[t], indices[t + 1], indices[t + 2]);
    volume += P[a] * n[0] + P[a + 1] * n[1] + P[a + 2] * n[2];
  }
  if (volume < 0) {
    for (let t = 0; t < indices.length; t += 3) {
      const tmp = indices[t + 1];
      indices[t + 1] = indices[t + 2];
      indices[t + 2] = tmp;
    }
  }
  const vcount = P.length / 3;
  const N = vertexNormals(P, indices);
  const clusters = [];
  const addCluster = (tris, lod, selfSphere, selfError) => {
    const b = clusterBounds(P, tris);
    clusters.push({
      tris, lod, sphere: b.sphere, cone: b.cone,
      selfSphere: selfSphere || b.sphere, selfError,
      parentSphere: [0, 0, 0, 0], parentError: 1e30,
    });
    return clusters.length - 1;
  };
  let pending = clusterize(P, indices).map((t) => addCluster(t, 0, null, 0));

  // Vertices on open borders or owned by finished clusters stay locked forever.
  const permanent = new Uint8Array(vcount);
  {
    const uses = new Map();
    for (let t = 0; t < indices.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const key = edgeKey(indices[t + k], indices[t + ((k + 1) % 3)]);
        uses.set(key, (uses.get(key) || 0) + 1);
      }
    }
    for (const [key, n] of uses) {
      if (n === 2) continue;
      permanent[Math.floor(key / EDGE_BASE)] = 1;
      permanent[key % EDGE_BASE] = 1;
    }
  }

  const vertexGroup = new Int32Array(vcount);
  const locked = new Uint8Array(vcount);
  // Grow groups when simplification stalls (small clusters are mostly locked boundary), and
  // collapse the whole remainder as one group once it is small.
  let groupSize = GROUP_SIZE;
  let stalls = 0;
  for (let level = 1; level < 40 && pending.length > 1; level++) {
    if (onLevel) onLevel(level, pending.length);
    let remaining = 0;
    for (const id of pending) remaining += clusters[id].tris.length / 3;
    const groups = buildGroups(clusters, pending, remaining <= MAX_TRIS * 32 ? Infinity : groupSize);
    vertexGroup.fill(-1);
    locked.set(permanent);
    groups.forEach((g, gi) => {
      for (const id of g) {
        for (const v of clusters[id].tris) {
          if (vertexGroup[v] >= 0 && vertexGroup[v] !== gi) locked[v] = 1;
          vertexGroup[v] = gi;
        }
      }
    });
    const next = [];
    let progressed = false;
    for (const g of groups) {
      let total = 0;
      for (const id of g) total += clusters[id].tris.length / 3;
      const merged = new Uint32Array(total * 3);
      let o = 0;
      for (const id of g) { merged.set(clusters[id].tris, o); o += clusters[id].tris.length; }
      const target = Math.max(1, Math.floor(total / 2));
      const result = simplify(P, merged, locked, target);
      const reduced = result.tris.length / 3;
      const parts = reduced > 0 && reduced <= total * 0.82 ? clusterize(P, result.tris) : null;
      if (!parts || parts.length >= g.length) {
        next.push(...g); // retry with different neighbours on the next level
        continue;
      }
      progressed = true;
      const sphere = mergeSpheres(g.map((id) => clusters[id].selfSphere));
      let error = result.error;
      for (const id of g) error = Math.max(error, clusters[id].selfError);
      error = error * 1.0001 + 1e-7;
      for (const id of g) { clusters[id].parentSphere = sphere; clusters[id].parentError = error; }
      for (const t of parts) next.push(addCluster(t, level, sphere, error));
    }
    if (next.length > pending.length * 0.8) groupSize = Math.min(groupSize * 2, 128);
    stalls = progressed ? 0 : stalls + 1;
    pending = next;
    if (stalls >= 2 || (!progressed && groupSize >= 128)) break;
  }

  // Sorted by parent error (descending) so the GPU can binary-search a prefix.
  const order = clusters.map((_, i) => i).sort((a, b) => clusters[b].parentError - clusters[a].parentError);

  const data = new ArrayBuffer(clusters.length * CLUSTER_WORDS * 4);
  const f = new Float32Array(data), u = new Uint32Array(data);
  const vertices = [];
  const triangles = [];
  let radius = 0;
  let maxLod = 0;
  const remap = new Map();
  const nf = new Float32Array(1), nu32 = new Uint32Array(nf.buffer);
  const pushFloat = (x) => { nf[0] = x; vertices.push(nu32[0]); };
  order.forEach((ci, slot) => {
    const c = clusters[ci];
    const o = slot * CLUSTER_WORDS;
    f.set(c.sphere, o);
    f.set(c.cone, o + 4);
    f.set(c.selfSphere, o + 8);
    f.set(c.parentSphere, o + 12);
    f[o + 16] = c.selfError;
    f[o + 17] = c.parentError;
    u[o + 18] = vertices.length / 4;
    u[o + 19] = triangles.length;
    u[o + 20] = c.tris.length / 3;
    u[o + 21] = c.lod;
    maxLod = Math.max(maxLod, c.lod);
    remap.clear();
    for (let t = 0; t < c.tris.length; t += 3) {
      let packed = 0;
      for (let k = 0; k < 3; k++) {
        const v = c.tris[t + k];
        let l = remap.get(v);
        if (l === undefined) {
          l = remap.size;
          remap.set(v, l);
          pushFloat(P[v * 3]); pushFloat(P[v * 3 + 1]); pushFloat(P[v * 3 + 2]);
          vertices.push(octEncode(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]));
        }
        packed |= l << (8 * k);
      }
      triangles.push(packed >>> 0);
    }
    for (const s of [c.selfSphere, c.parentSphere]) radius = Math.max(radius, Math.hypot(s[0], s[1], s[2]) + s[3]);
  });
  // Tight radius of the geometry itself (instance frustum culling).
  let geoRadius = 0;
  for (const v of indices) geoRadius = Math.max(geoRadius, Math.hypot(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]));

  return {
    clusters: data,
    vertices: new Uint32Array(vertices),
    triangles: new Uint32Array(triangles),
    clusterCount: clusters.length,
    sourceTriangles: indices.length / 3,
    radius,
    geoRadius,
    lodLevels: maxLod + 1,
  };
}
