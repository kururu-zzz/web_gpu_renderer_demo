// Screen-space ambient occlusion (normal-oriented hemisphere, temporally rotated) + depth-aware blur.
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var aoOut: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var aoIn: texture_2d<f32>;

fn viewPos(px: vec2f, depth: f32) -> vec3f {
  let ndc = vec2f(px.x / frame.sizes.x * 2.0 - 1.0, 1.0 - px.y / frame.sizes.y * 2.0);
  let z = frame.jitter.z / max(depth, 1e-7);
  return vec3f(ndc.x * z / frame.proj.x, ndc.y * z / frame.proj.y, -z);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = vec2u(frame.sizes.xy);
  if (any(gid.xy >= size)) { return; }
  let d = textureLoad(depthTex, gid.xy, 0);
  if (d <= 0.0) { textureStore(aoOut, gid.xy, vec4f(1.0)); return; }
  let px = vec2f(gid.xy) + 0.5;
  let p = viewPos(px, d);
  let nw = octDecode(textureLoad(normalTex, gid.xy, 0).xy * 2.0 - 1.0);
  let n = normalize((frame.view * vec4f(nw, 0.0)).xyz);

  let radius = 1.1;
  let noise = ign(px, frame.jitter.w);
  let noise2 = hash12(px + frame.jitter.w * 7.13);
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(n.z) > 0.9);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  var occlusion = 0.0;
  let count = 10u;
  for (var i = 0u; i < count; i++) {
    let fi = f32(i);
    let phi = (fi + noise) * 2.39996323 * 3.0;
    let r = sqrt((fi + noise2) / f32(count));
    let h = sqrt(max(1.0 - r * r, 0.0));
    let scale = mix(0.12, 1.0, ((fi + noise) / f32(count)) * ((fi + noise) / f32(count)));
    let dir = (t * cos(phi) * r + b * sin(phi) * r + n * h) * radius * scale;
    let s = p + dir;
    if (-s.z <= frame.jitter.z) { continue; }
    let clip = vec2f(s.x * frame.proj.x / -s.z, s.y * frame.proj.y / -s.z);
    let spx = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5) * frame.sizes.xy;
    if (any(spx < vec2f(0.0)) || any(spx >= frame.sizes.xy)) { continue; }
    let sd = textureLoad(depthTex, vec2u(spx), 0);
    let sceneZ = frame.jitter.z / max(sd, 1e-7);
    let diff = -s.z - sceneZ;
    if (diff > 0.02) {
      occlusion += smoothstep(0.0, 1.0, radius / abs(-p.z - sceneZ));
    }
  }
  let ao = clamp(1.0 - occlusion / f32(count) * 1.35, 0.0, 1.0);
  textureStore(aoOut, gid.xy, vec4f(ao));
}

@compute @workgroup_size(8, 8)
fn blur(@builtin(global_invocation_id) gid: vec3u) {
  let size = vec2i(frame.sizes.xy);
  let c = vec2i(gid.xy);
  if (any(c >= size)) { return; }
  let d0 = textureLoad(depthTex, c, 0);
  let z0 = frame.jitter.z / max(d0, 1e-7);
  var sum = 0.0;
  var wsum = 0.0;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let q = clamp(c + vec2i(x, y), vec2i(0), size - 1);
      let z = frame.jitter.z / max(textureLoad(depthTex, q, 0), 1e-7);
      let w = exp(-abs(z - z0) / (z0 * 0.04 + 0.02));
      sum += textureLoad(aoIn, q, 0).x * w;
      wsum += w;
    }
  }
  textureStore(aoOut, c, vec4f(sum / max(wsum, 1e-5)));
}
