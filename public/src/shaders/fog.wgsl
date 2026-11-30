// Froxel volumetric fog: inject (sun with cascaded shadows + clustered point lights), then integrate.
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> lights: array<PointLight>;
@group(0) @binding(2) var<storage, read> grid: array<u32>;
@group(0) @binding(3) var shadowMap: texture_depth_2d_array;
@group(0) @binding(4) var shadowSampler: sampler_comparison;
@group(0) @binding(5) var volOut: texture_storage_3d<rgba16float, write>;
@group(0) @binding(6) var volIn: texture_3d<f32>;

fn sunShadow(world: vec3f, viewZ: f32) -> f32 {
  var cascade = 2u;
  if (viewZ < frame.splits.x) { cascade = 0u; } else if (viewZ < frame.splits.y) { cascade = 1u; }
  var m = frame.shadow2;
  if (cascade == 0u) { m = frame.shadow0; } else if (cascade == 1u) { m = frame.shadow1; }
  let c = m * vec4f(world, 1.0);
  let uv = c.xy * vec2f(0.5, -0.5) + 0.5;
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || c.z > 1.0) { return 1.0; }
  return textureSampleCompareLevel(shadowMap, shadowSampler, uv, cascade, c.z - 0.002);
}

fn phaseHG(cosT: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(1.0 + g2 - 2.0 * g * cosT, 1.5));
}

fn density(p: vec3f, t: f32) -> f32 {
  let base = frame.fog.x * exp(-max(p.y + 1.0, 0.0) * frame.fog.y);
  let n = fbm3(p * 0.09 + vec3f(t * 0.05, 0.0, t * 0.03));
  return base * (0.35 + 1.3 * n * n);
}

@compute @workgroup_size(4, 4, 4)
fn inject(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(volOut);
  if (any(gid >= dims)) { return; }
  let jitter = ign(vec2f(gid.xy) + vec2f(f32(gid.z) * 17.0, 0.0), frame.jitter.w);
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(dims.xy);
  let w = (f32(gid.z) + jitter) / f32(dims.z);
  let dist = volDepth(w);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let viewDir = normalize(vec3f(ndc.x / frame.proj.x, ndc.y / frame.proj.y, -1.0));
  let viewP = viewDir * dist;
  let invView = transpose(mat3x3f(frame.view[0].xyz, frame.view[1].xyz, frame.view[2].xyz));
  let world = frame.camPos.xyz + invView * viewP;
  let rayDir = normalize(world - frame.camPos.xyz);

  let sigma = density(world, frame.camPos.w);
  var light = frame.sunColor.rgb * frame.sunDir.w * sunShadow(world, -viewP.z) *
    phaseHG(dot(rayDir, frame.sunDir.xyz), 0.62) * 1.6;
  light += vec3f(0.05, 0.09, 0.16) * 0.12;  // sky ambient

  let cluster = clusterIndex(uv, -viewP.z);
  let base = cluster * (CLUSTER_STRIDE + 1u);
  let count = grid[base];
  for (var i = 0u; i < count; i++) {
    let l = lights[grid[base + 1u + i]];
    let d = l.pos - world;
    light += l.color * lightAttenuation(dot(d, d), l.radius) * 0.08;
  }
  textureStore(volOut, gid, vec4f(light * sigma, sigma));
}

@compute @workgroup_size(8, 8)
fn integrate(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(volOut);
  if (any(gid.xy >= dims.xy)) { return; }
  var scatter = vec3f(0.0);
  var trans = 1.0;
  var prev = 0.0;
  for (var z = 0u; z < dims.z; z++) {
    let d = volDepth((f32(z) + 0.5) / f32(dims.z));
    let step = d - prev;
    prev = d;
    let s = textureLoad(volIn, vec3u(gid.xy, z), 0);
    let sigma = max(s.a, 1e-6);
    let t = exp(-sigma * step);
    scatter += trans * (s.rgb - s.rgb * t) / sigma;
    trans *= t;
    textureStore(volOut, vec3u(gid.xy, z), vec4f(scatter, trans));
  }
}
