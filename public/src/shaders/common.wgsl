const PI = 3.14159265359;

// Everything is packed in mat4 / vec4 so the CPU layout stays trivial.
struct Frame {
  viewProj: mat4x4f,        // jittered
  viewProjClean: mat4x4f,   // unjittered
  prevViewProj: mat4x4f,    // unjittered, previous frame
  invViewProj: mat4x4f,     // inverse of the jittered matrix
  view: mat4x4f,
  prevView: mat4x4f,
  shadow0: mat4x4f,
  shadow1: mat4x4f,
  shadow2: mat4x4f,
  camPos: vec4f,      // xyz, time
  prevCamPos: vec4f,  // xyz, dt
  sunDir: vec4f,      // xyz towards sun, intensity
  sunColor: vec4f,    // rgb, light count
  sizes: vec4f,       // render wh, output wh
  jitter: vec4f,      // jitter xy (render px), near, frame index
  proj: vec4f,        // p00, p11, debug mode, feature flags
  splits: vec4f,      // cascade far distances
  texels: vec4f,      // cascade world texel sizes
  fog: vec4f,         // density, height falloff, focus distance, aperture
  post: vec4f,        // exposure compensation, bloom, motion blur, split position
}

const F_AO = 1u;
const F_SSR = 2u;
const F_FOG = 4u;
const F_SHADOW = 8u;
const F_TAA = 16u;
const F_BLOOM = 32u;
const F_DOF = 64u;
const F_MBLUR = 128u;
const F_EXPOSURE = 256u;
const F_LENS = 512u;
const F_SHARPEN = 1024u;
const F_RESET = 2048u;

const CLUSTER_X = 16u;
const CLUSTER_Y = 9u;
const CLUSTER_Z = 24u;
const CLUSTER_STRIDE = 96u;
const CLUSTER_NEAR = 1.0;
const CLUSTER_FAR = 260.0;

const VOL_NEAR = 0.6;
const VOL_FAR = 190.0;

struct PointLight {
  pos: vec3f,
  radius: f32,
  color: vec3f,
  pad: f32,
}

fn luminance(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

fn octEncode(n: vec3f) -> vec2f {
  var p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z < 0.0) {
    p = (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return p;
}

fn octDecode(e: vec2f) -> vec3f {
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let xy = (1.0 - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
    n = vec3f(xy, n.z);
  }
  return normalize(n);
}

fn quatRotate(q: vec4f, v: vec3f) -> vec3f {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

fn hash12(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn hashU(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}

fn hash13u(p: vec3i) -> f32 {
  let h = hashU(bitcast<u32>(p.x) + hashU(bitcast<u32>(p.y) + hashU(bitcast<u32>(p.z))));
  return f32(h) / 4294967295.0;
}

fn vnoise(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash13u(i), hash13u(i + vec3i(1, 0, 0)), u.x),
        mix(hash13u(i + vec3i(0, 1, 0)), hash13u(i + vec3i(1, 1, 0)), u.x), u.y),
    mix(mix(hash13u(i + vec3i(0, 0, 1)), hash13u(i + vec3i(1, 0, 1)), u.x),
        mix(hash13u(i + vec3i(0, 1, 1)), hash13u(i + vec3i(1, 1, 1)), u.x), u.y), u.z);
}

fn fbm3(p: vec3f) -> f32 {
  return vnoise(p) * 0.57 + vnoise(p * 2.07) * 0.29 + vnoise(p * 4.19) * 0.14;
}

// Interleaved gradient noise, animated per frame.
fn ign(p: vec2f, frame: f32) -> f32 {
  let q = p + 5.588238 * (frame % 64.0);
  return fract(52.9829189 * fract(dot(q, vec2f(0.06711056, 0.00583715))));
}

// Procedural dusk sky, shared by the background and the IBL bake (no sun disc).
fn skyRadiance(d: vec3f, sunDir: vec3f) -> vec3f {
  let up = d.y;
  let sunAmount = max(dot(d, sunDir), 0.0);
  let flat_ = normalize(vec3f(d.x, 0.0, d.z) + vec3f(1e-5, 0.0, 0.0));
  let sunFlat = normalize(vec3f(sunDir.x, 0.0, sunDir.z));
  let toward = pow(max(dot(flat_, sunFlat) * 0.5 + 0.5, 0.0), 3.0);

  let zenith = vec3f(0.018, 0.040, 0.105);
  let middle = vec3f(0.075, 0.135, 0.270);
  let coldHorizon = vec3f(0.20, 0.27, 0.38);
  let warmHorizon = vec3f(1.35, 0.62, 0.26);
  var col = mix(middle, zenith, smoothstep(0.12, 0.8, up));
  let horizon = mix(coldHorizon, warmHorizon, toward);
  col = mix(horizon, col, smoothstep(-0.01, 0.30, up));
  col += vec3f(1.0, 0.42, 0.14) * pow(sunAmount, 24.0) * 0.9;
  col += vec3f(1.0, 0.62, 0.32) * pow(sunAmount, 260.0) * 2.2;

  // Thin aurora ribbons.
  if (up > 0.08) {
    let a = atan2(d.z, d.x);
    let wave = sin(a * 3.0 + sin(a * 7.0) * 0.6) * 0.07;
    let band = exp(-pow((up - 0.42 - wave) * 11.0, 2.0)) + 0.55 * exp(-pow((up - 0.60 + wave * 1.4) * 16.0, 2.0));
    let streak = 0.35 + 0.65 * vnoise(vec3f(d.x * 38.0, up * 3.0, d.z * 38.0));
    col += mix(vec3f(0.02, 0.30, 0.24), vec3f(0.16, 0.07, 0.35), smoothstep(0.35, 0.65, up)) * band * streak * 0.55;
  }
  // Below the horizon.
  col = mix(col, vec3f(0.012, 0.014, 0.020) + warmHorizon * toward * 0.03, smoothstep(0.0, -0.12, up));
  return col;
}

fn clusterSlice(viewZ: f32) -> u32 {
  let s = log(max(viewZ, CLUSTER_NEAR) / CLUSTER_NEAR) / log(CLUSTER_FAR / CLUSTER_NEAR) * f32(CLUSTER_Z);
  return u32(clamp(s, 0.0, f32(CLUSTER_Z - 1u)));
}

fn clusterIndex(uv: vec2f, viewZ: f32) -> u32 {
  let x = u32(clamp(uv.x * f32(CLUSTER_X), 0.0, f32(CLUSTER_X - 1u)));
  let y = u32(clamp(uv.y * f32(CLUSTER_Y), 0.0, f32(CLUSTER_Y - 1u)));
  return x + CLUSTER_X * (y + CLUSTER_Y * clusterSlice(viewZ));
}

fn volDepth(w: f32) -> f32 { return VOL_NEAR * pow(VOL_FAR / VOL_NEAR, w); }
fn volW(d: f32) -> f32 { return clamp(log(max(d, VOL_NEAR) / VOL_NEAR) / log(VOL_FAR / VOL_NEAR), 0.0, 1.0); }

// Smooth windowed inverse-square falloff.
fn lightAttenuation(dist2: f32, radius: f32) -> f32 {
  let s = dist2 / (radius * radius);
  let w = clamp(1.0 - s * s, 0.0, 1.0);
  return w * w / (dist2 + 0.35);
}
