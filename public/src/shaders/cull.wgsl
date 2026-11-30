// GPU-driven cluster culling.
//   instanceCull : frustum test per instance, binary search of the LOD DAG, emit 64-cluster chunks
//   clusterCull  : LOD cut, frustum, normal cone, HZB occlusion against last frame (phase 1)
//   retestCull   : phase 2, re-test phase-1 rejects against this frame's HZB
// Group 1 differs per entry point so that no buffer is both written and used as indirect args.

struct CullView {
  occView: mat4x4f,
  planes: array<vec4f, 6>,
  camPos: vec4f,    // xyz, lodK (pixels per world unit at distance 1)
  params: vec4f,    // pixel threshold, near, orthographic, instance count
  proj: vec4f,      // p00, p11, hzb width, hzb height
  flags: vec4u,     // frustum, cone, occlusion, use previous transforms
}

struct MeshInfo {
  clusterStart: u32,
  clusterCount: u32,
  lodRadius: f32,
  geoRadius: f32,
}

struct DrawArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
}

struct DispatchArgs {
  x: atomic<u32>,
  y: u32,
  z: u32,
  pad: u32,
}

struct RetestList {
  count: atomic<u32>,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  items: array<vec2u>,
}

struct RetestRead {
  count: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  items: array<vec2u>,
}

const MAX_CHUNKS = 65535u;

@group(0) @binding(0) var<uniform> cv: CullView;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> meshes: array<MeshInfo>;
@group(0) @binding(3) var<storage, read> clusters: array<Cluster>;
@group(0) @binding(4) var hzb: texture_2d<f32>;

@group(1) @binding(0) var<storage, read> chunksIn: array<vec4u>;
@group(1) @binding(1) var<storage, read_write> visibleList: array<vec2u>;
@group(1) @binding(2) var<storage, read_write> drawArgs: DrawArgs;
@group(1) @binding(3) var<storage, read_write> stats: array<atomic<u32>, 16>;
@group(1) @binding(4) var<storage, read_write> retest: RetestList;
@group(1) @binding(5) var<storage, read_write> retestArgs: DispatchArgs;
@group(1) @binding(6) var<storage, read_write> chunksOut: array<vec4u>;
@group(1) @binding(7) var<storage, read_write> chunkArgs: DispatchArgs;
@group(1) @binding(8) var<storage, read> retestIn: RetestRead;

fn maxScale(i: Instance) -> f32 { return i.scale * max(i.stretch.x, max(i.stretch.y, i.stretch.z)); }

fn toWorld(i: Instance, p: vec3f) -> vec3f { return i.pos + quatRotate(i.rot, p * i.stretch * i.scale); }
fn toPrevWorld(i: Instance, p: vec3f) -> vec3f { return i.prevPos + quatRotate(i.prevRot, p * i.stretch * i.prevScale); }

fn sphereInFrustum(c: vec3f, r: f32) -> bool {
  for (var k = 0u; k < 6u; k++) {
    if (dot(cv.planes[k].xyz, c) + cv.planes[k].w < -r) { return false; }
  }
  return true;
}

@compute @workgroup_size(64)
fn instanceCull(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= u32(cv.params.w)) { return; }
  let inst = instances[id];
  let mesh = meshes[inst.mesh];
  let s = maxScale(inst);
  if (cv.flags.x == 1u && !sphereInFrustum(inst.pos, mesh.geoRadius * s)) { return; }
  atomicAdd(&stats[0], 1u);

  // Clusters are sorted by parent error, so only a prefix can ever be selected.
  var dist = 1.0;
  if (cv.params.z < 0.5) {
    dist = max(distance(cv.camPos.xyz, inst.pos) - mesh.lodRadius * s, cv.params.y);
  }
  let minError = cv.params.x * dist / (s * cv.camPos.w);
  var lo = 0u;
  var hi = mesh.clusterCount;
  while (lo < hi) {
    let mid = (lo + hi) / 2u;
    if (clusters[mesh.clusterStart + mid].parentError > minError) { lo = mid + 1u; }
    else { hi = mid; }
  }
  var start = 0u;
  while (start < lo) {
    let slot = atomicAdd(&stats[8], 1u);
    if (slot >= MAX_CHUNKS) { break; }
    chunksOut[slot] = vec4u(id, mesh.clusterStart + start, min(64u, lo - start), 0u);
    atomicMax(&chunkArgs.x, slot + 1u);
    start += 64u;
  }
}

fn projectedError(inst: Instance, sphere: vec4f, error: f32, s: f32) -> f32 {
  if (cv.params.z > 0.5) { return error * s * cv.camPos.w; }
  let c = toWorld(inst, sphere.xyz);
  let d = max(distance(cv.camPos.xyz, c) - sphere.w * s, cv.params.y);
  return error * s * cv.camPos.w / d;
}

// Conservative screen rectangle of a view-space sphere against the min-depth pyramid.
fn isOccluded(center: vec3f, radius: f32) -> bool {
  let v = (cv.occView * vec4f(center, 1.0)).xyz;
  let z = -v.z;
  if (z - radius <= cv.params.y) { return false; }
  let tx = sqrt(max(v.x * v.x + z * z - radius * radius, 0.0));
  let ty = sqrt(max(v.y * v.y + z * z - radius * radius, 0.0));
  let dx0 = tx * z + radius * v.x;
  let dx1 = tx * z - radius * v.x;
  let dy0 = ty * z + radius * v.y;
  let dy1 = ty * z - radius * v.y;
  if (min(min(dx0, dx1), min(dy0, dy1)) <= 0.0) { return false; }
  let minX = (tx * v.x - radius * z) / dx0 * cv.proj.x;
  let maxX = (tx * v.x + radius * z) / dx1 * cv.proj.x;
  let minY = (ty * v.y - radius * z) / dy0 * cv.proj.y;
  let maxY = (ty * v.y + radius * z) / dy1 * cv.proj.y;
  let uvMin = clamp(vec2f(minX * 0.5 + 0.5, 0.5 - maxY * 0.5), vec2f(0.0), vec2f(1.0));
  let uvMax = clamp(vec2f(maxX * 0.5 + 0.5, 0.5 - minY * 0.5), vec2f(0.0), vec2f(1.0));
  if (any(uvMax <= uvMin)) { return false; }

  let size = (uvMax - uvMin) * cv.proj.zw;
  let levels = textureNumLevels(hzb);
  let level = min(u32(ceil(log2(max(max(size.x, size.y), 1.0)))), levels - 1u);
  let dim = vec2i(textureDimensions(hzb, level));
  let a = clamp(vec2i(uvMin * vec2f(dim)), vec2i(0), dim - 1);
  let b = clamp(vec2i(uvMax * vec2f(dim)), vec2i(0), dim - 1);
  var farthest = 1.0;
  for (var y = a.y; y <= b.y; y++) {
    for (var x = a.x; x <= b.x; x++) {
      farthest = min(farthest, textureLoad(hzb, vec2i(x, y), level).x);
    }
  }
  let nearest = cv.params.y / (z - radius);  // reversed Z
  return nearest < farthest;
}

fn emitVisible(entry: vec2u, triCount: u32) {
  let slot = atomicAdd(&drawArgs.instanceCount, 1u);
  if (slot < arrayLength(&visibleList)) {
    visibleList[slot] = entry;
    atomicAdd(&stats[7], triCount);
  } else {
    atomicSub(&drawArgs.instanceCount, 1u);
  }
}

@compute @workgroup_size(64)
fn clusterCull(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let chunk = chunksIn[wid.x];
  if (lid >= chunk.z) { return; }
  let ci = chunk.y + lid;
  let inst = instances[chunk.x];
  let c = clusters[ci];
  let s = maxScale(inst);
  atomicAdd(&stats[1], 1u);

  // DAG cut: this cluster is fine enough and its parent group is not.
  if (projectedError(inst, c.selfSphere, c.selfError, s) > cv.params.x) { return; }
  if (projectedError(inst, c.parentSphere, c.parentError, s) <= cv.params.x) { return; }
  atomicAdd(&stats[2], 1u);

  let center = toWorld(inst, c.sphere.xyz);
  let radius = c.sphere.w * s;
  if (cv.flags.x == 1u && !sphereInFrustum(center, radius)) { atomicAdd(&stats[3], 1u); return; }

  let uniformScale = all(inst.stretch == vec3f(inst.stretch.x));
  if (cv.flags.y == 1u && uniformScale && c.cone.w <= 1.0) {
    let axis = quatRotate(inst.rot, c.cone.xyz);
    let toCluster = center - cv.camPos.xyz;
    if (dot(toCluster, axis) >= c.cone.w * length(toCluster) + radius) { atomicAdd(&stats[4], 1u); return; }
  }

  let entry = vec2u(chunk.x, ci);
  if (cv.flags.z == 1u) {
    var occCenter = center;
    if (cv.flags.w == 1u) { occCenter = toPrevWorld(inst, c.sphere.xyz); }
    if (isOccluded(occCenter, radius)) {
      let slot = atomicAdd(&retest.count, 1u);
      if (slot < arrayLength(&retest.items)) {
        retest.items[slot] = entry;
        atomicMax(&retestArgs.x, slot / 64u + 1u);
      }
      return;
    }
  }
  atomicAdd(&stats[5], 1u);
  emitVisible(entry, c.triCount);
}

@compute @workgroup_size(64)
fn retestCull(@builtin(global_invocation_id) gid: vec3u) {
  let total = min(retestIn.count, arrayLength(&retestIn.items));
  if (gid.x >= total) { return; }
  let entry = retestIn.items[gid.x];
  let inst = instances[entry.x];
  let c = clusters[entry.y];
  if (isOccluded(toWorld(inst, c.sphere.xyz), c.sphere.w * maxScale(inst))) {
    atomicAdd(&stats[9], 1u);
    return;
  }
  atomicAdd(&stats[6], 1u);
  emitVisible(entry, c.triCount);
}
