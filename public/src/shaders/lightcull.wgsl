// Clustered light assignment: 16x9x24 froxel clusters, up to 96 lights each.
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> lights: array<PointLight>;
@group(0) @binding(2) var<storage, read_write> grid: array<u32>;

var<workgroup> tile: array<vec4f, 64>;

fn sliceDepth(s: f32) -> f32 { return CLUSTER_NEAR * pow(CLUSTER_FAR / CLUSTER_NEAR, s / f32(CLUSTER_Z)); }

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let total = CLUSTER_X * CLUSTER_Y * CLUSTER_Z;
  let id = gid.x;
  let x = id % CLUSTER_X;
  let y = (id / CLUSTER_X) % CLUSTER_Y;
  let z = id / (CLUSTER_X * CLUSTER_Y);

  // View-space AABB of the cluster.
  let zNear = select(0.0, sliceDepth(f32(z)), z > 0u);
  let zFar = sliceDepth(f32(z + 1u));
  let ndc0 = vec2f(f32(x) / f32(CLUSTER_X), f32(y) / f32(CLUSTER_Y)) * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let ndc1 = vec2f(f32(x + 1u) / f32(CLUSTER_X), f32(y + 1u) / f32(CLUSTER_Y)) * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let lo = min(ndc0, ndc1) / vec2f(frame.proj.x, frame.proj.y);
  let hi = max(ndc0, ndc1) / vec2f(frame.proj.x, frame.proj.y);
  let bmin = vec3f(min(lo * zNear, lo * zFar), -zFar);
  let bmax = vec3f(max(hi * zNear, hi * zFar), -zNear);

  let count = u32(frame.sunColor.w);
  var n = 0u;
  let base = id * (CLUSTER_STRIDE + 1u);
  for (var start = 0u; start < count; start += 64u) {
    workgroupBarrier();
    let li = start + lid;
    if (li < count) {
      let l = lights[li];
      tile[lid] = vec4f((frame.view * vec4f(l.pos, 1.0)).xyz, l.radius);
    } else {
      tile[lid] = vec4f(0.0, 0.0, 1e9, 0.0);
    }
    workgroupBarrier();
    if (id < total) {
      for (var k = 0u; k < 64u; k++) {
        let s = tile[k];
        let d = s.xyz - clamp(s.xyz, bmin, bmax);
        if (dot(d, d) <= s.w * s.w && n < CLUSTER_STRIDE) {
          grid[base + 1u + n] = start + k;
          n++;
        }
      }
    }
  }
  if (id < total) { grid[base] = n; }
}
