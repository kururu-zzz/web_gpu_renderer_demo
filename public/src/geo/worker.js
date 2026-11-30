import { MESH_BUILDERS } from './generators.js';
import { buildClusterDag } from './dag.js';

self.onmessage = ({ data: name }) => {
  try {
    const t0 = performance.now();
    const result = buildClusterDag(MESH_BUILDERS[name]());
    result.buildMs = performance.now() - t0;
    result.name = name;
    self.postMessage({ result }, [result.clusters, result.vertices.buffer, result.triangles.buffer]);
  } catch (err) {
    self.postMessage({ error: `${name}: ${err.stack || err}` });
  }
};
