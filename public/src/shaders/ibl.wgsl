// Bakes the procedural sky into an equirectangular map with GGX-prefiltered mips.
struct Bake {
  sunDir: vec4f,
  params: vec4f,  // roughness, sample count
}
@group(0) @binding(0) var<uniform> bake: Bake;
@group(0) @binding(1) var outTex: texture_storage_2d<rgba16float, write>;

fn dirFromUv(uv: vec2f) -> vec3f {
  let phi = (uv.x - 0.5) * 2.0 * PI;
  let theta = (0.5 - uv.y) * PI;
  return vec3f(cos(theta) * cos(phi), sin(theta), cos(theta) * sin(phi));
}

fn hammersley(i: u32, n: u32) -> vec2f {
  return vec2f(f32(i) / f32(n), f32(reverseBits(i)) * 2.3283064365386963e-10);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(outTex);
  if (any(gid.xy >= size)) { return; }
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(size);
  let n = dirFromUv(uv);
  let rough = bake.params.x;
  if (rough < 0.01) {
    textureStore(outTex, gid.xy, vec4f(skyRadiance(n, bake.sunDir.xyz), 1.0));
    return;
  }
  let a = rough * rough;
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(n.z) > 0.999);
  let tx = normalize(cross(up, n));
  let ty = cross(n, tx);
  let count = u32(bake.params.y);
  var sum = vec3f(0.0);
  var weight = 0.0;
  for (var i = 0u; i < count; i++) {
    let xi = hammersley(i, count);
    let phi = 2.0 * PI * xi.x;
    let cosT = sqrt((1.0 - xi.y) / (1.0 + (a * a - 1.0) * xi.y));
    let sinT = sqrt(1.0 - cosT * cosT);
    let h = tx * cos(phi) * sinT + ty * sin(phi) * sinT + n * cosT;
    let l = 2.0 * dot(n, h) * h - n;
    let ndl = dot(n, l);
    if (ndl > 0.0) {
      sum += skyRadiance(l, bake.sunDir.xyz) * ndl;
      weight += ndl;
    }
  }
  textureStore(outTex, gid.xy, vec4f(sum / max(weight, 1e-4), 1.0));
}
