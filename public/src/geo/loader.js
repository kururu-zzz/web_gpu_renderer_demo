// Builds every mesh's cluster DAG in parallel workers, cached in IndexedDB between visits.
import { MESH_NAMES } from './generators.js';
import { CLUSTER_WORDS } from './dag.js';

const DB_NAME = 'aether-geometry';
const STORE = 'meshes';

async function sourceHash() {
  const files = ['generators.js', 'dag.js'];
  const texts = await Promise.all(files.map((f) => fetch(new URL(f, import.meta.url)).then((r) => r.text())));
  let h = 0x811c9dc5;
  for (const t of texts) for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}

function openDb() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function dbOp(db, mode, fn) {
  return new Promise((resolve) => {
    if (!db) return resolve(null);
    try {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadGeometry(onProgress) {
  const hash = await sourceHash();
  const db = await openDb();
  const results = new Array(MESH_NAMES.length);
  const pending = [];
  await Promise.all(MESH_NAMES.map(async (name, i) => {
    const cached = await dbOp(db, 'readonly', (s) => s.get(`${hash}:${name}`));
    if (cached) results[i] = { ...cached, cached: true };
    else pending.push(i);
  }));
  let done = MESH_NAMES.length - pending.length;
  onProgress(done, MESH_NAMES.length, pending.length ? MESH_NAMES[pending[0]] : null);

  // Largest first so the long pole starts immediately.
  const workerCount = Math.max(1, Math.min(pending.length, (navigator.hardwareConcurrency || 4) - 1));
  const queue = pending.slice();
  await Promise.all([...Array(workerCount)].map(async () => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    try {
      while (queue.length) {
        const i = queue.shift();
        const result = await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data.result));
          worker.onerror = (e) => reject(new Error(e.message));
          worker.postMessage(MESH_NAMES[i]);
        });
        results[i] = result;
        await dbOp(db, 'readwrite', (s) => s.put(result, `${hash}:${MESH_NAMES[i]}`));
        done++;
        onProgress(done, MESH_NAMES.length, queue.length ? MESH_NAMES[queue[0]] : null);
      }
    } finally {
      worker.terminate();
    }
  }));
  return pack(results);
}

// Concatenate per-mesh data into the global GPU buffers.
function pack(results) {
  let clusterCount = 0, vertexWords = 0, triCount = 0;
  for (const r of results) {
    clusterCount += r.clusterCount;
    vertexWords += r.vertices.length;
    triCount += r.triangles.length;
  }
  const clusters = new ArrayBuffer(clusterCount * CLUSTER_WORDS * 4);
  const cu = new Uint32Array(clusters);
  const vertices = new Uint32Array(vertexWords);
  const triangles = new Uint32Array(triCount);
  const meshInfo = new ArrayBuffer(results.length * 16);
  const mu = new Uint32Array(meshInfo), mf = new Float32Array(meshInfo);
  let c = 0, v = 0, t = 0;
  results.forEach((r, m) => {
    const src = new Uint32Array(r.clusters);
    cu.set(src, c * CLUSTER_WORDS);
    for (let k = 0; k < r.clusterCount; k++) {
      const o = (c + k) * CLUSTER_WORDS;
      cu[o + 18] += v / 4;
      cu[o + 19] += t;
    }
    vertices.set(r.vertices, v);
    triangles.set(r.triangles, t);
    mu[m * 4] = c;
    mu[m * 4 + 1] = r.clusterCount;
    mf[m * 4 + 2] = r.radius;
    mf[m * 4 + 3] = r.geoRadius;
    c += r.clusterCount;
    v += r.vertices.length;
    t += r.triangles.length;
  });
  return {
    clusters, vertices, triangles, meshInfo,
    clusterCount,
    meshes: results.map((r) => ({
      name: r.name, clusters: r.clusterCount, sourceTriangles: r.sourceTriangles, lodLevels: r.lodLevels,
      buildMs: r.buildMs, cached: !!r.cached,
    })),
    bytes: clusters.byteLength + vertices.byteLength + triangles.byteLength,
  };
}
