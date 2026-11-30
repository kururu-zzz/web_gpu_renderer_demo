// Display pass: exposure, bloom, contrast-adaptive sharpening, lens effects, ACES filmic tonemap,
// colour grade, vignette, film grain, dithering and the A/B split comparison.
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var bloomTex: texture_2d<f32>;
@group(0) @binding(3) var rawTex: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<storage, read> exposure: array<f32, 4>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

const ACES_IN = mat3x3f(
  vec3f(0.59719, 0.07600, 0.02840),
  vec3f(0.35458, 0.90834, 0.13383),
  vec3f(0.04823, 0.01566, 0.83777));
const ACES_OUT = mat3x3f(
  vec3f(1.60475, -0.10208, -0.00327),
  vec3f(-0.53108, 1.10813, -0.07276),
  vec3f(-0.07367, -0.00605, 1.07602));

fn aces(c: vec3f) -> vec3f {
  let v = ACES_IN * c;
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return clamp(ACES_OUT * (a / b), vec3f(0.0), vec3f(1.0));
}

fn toSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

fn grade(c: vec3f) -> vec3f {
  let l = luminance(c);
  // Cool shadows, warm highlights.
  let shadows = vec3f(0.92, 0.98, 1.08);
  let highlights = vec3f(1.05, 1.0, 0.93);
  var g = c * mix(shadows, highlights, smoothstep(0.05, 0.6, l));
  g = mix(vec3f(luminance(g)), g, 1.08);
  return clamp(g, vec3f(0.0), vec3f(1.0));
}

fn scene(uv: vec2f, flags: u32) -> vec3f {
  return textureSampleLevel(srcTex, linearSampler, uv, 0.0).rgb;
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let size = frame.sizes.zw;
  let uv = pos.xy / size;
  let flags = u32(frame.proj.w);
  let mode = u32(frame.proj.z);
  let split = frame.post.w;
  let px = 1.0 / size;

  if (mode != 0u) {
    var c = scene(uv, flags);
    if (uv.x < split) { c = textureSampleLevel(rawTex, linearSampler, uv, 0.0).rgb; }
    if (abs(pos.x - split * size.x) < 1.0 && split > 0.0) { c = vec3f(1.0); }
    return vec4f(toSrgb(clamp(c, vec3f(0.0), vec3f(1.0))), 1.0);
  }

  var expo = exp2(frame.post.x - 1.5);
  if ((flags & F_EXPOSURE) != 0u) { expo = exp2(exposure[0]); }

  var color: vec3f;
  if (uv.x < split) {
    color = textureSampleLevel(rawTex, linearSampler, uv, 0.0).rgb;
  } else {
    let center = scene(uv, flags);
    color = center;
    if ((flags & F_LENS) != 0u) {
      let d = (uv - 0.5);
      let ca = d * dot(d, d) * 0.012;
      color = vec3f(scene(uv - ca, flags).r, center.g, scene(uv + ca, flags).b);
    }
    if ((flags & F_SHARPEN) != 0u) {
      // Contrast-adaptive sharpening on perceptually compressed values.
      let n = scene(uv + vec2f(0.0, -px.y), flags);
      let s = scene(uv + vec2f(0.0, px.y), flags);
      let e = scene(uv + vec2f(px.x, 0.0), flags);
      let w = scene(uv + vec2f(-px.x, 0.0), flags);
      let lc = luminance(center) * expo;
      let ln = luminance(n) * expo;
      let ls = luminance(s) * expo;
      let le = luminance(e) * expo;
      let lw = luminance(w) * expo;
      let cc = lc / (1.0 + lc);
      let cn = ln / (1.0 + ln);
      let cs = ls / (1.0 + ls);
      let ce = le / (1.0 + le);
      let cw = lw / (1.0 + lw);
      let mn = min(cc, min(min(cn, cs), min(ce, cw)));
      let mx = max(cc, max(max(cn, cs), max(ce, cw)));
      let amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
      let wgt = -amp / mix(8.0, 5.0, 0.6);
      let sharpened = (cc + (cn + cs + ce + cw) * wgt) / (1.0 + 4.0 * wgt);
      let ratio = clamp(sharpened, 0.0, 0.999) / max(cc, 1e-5);
      color *= clamp(ratio, 0.5, 2.0);
    }
    if ((flags & F_BLOOM) != 0u) {
      let bloom = textureSampleLevel(bloomTex, linearSampler, uv, 0.0).rgb;
      color = mix(color, bloom, frame.post.y);
    }
  }

  color *= expo;
  var mapped = aces(color);
  mapped = grade(mapped);
  if ((flags & F_LENS) != 0u && uv.x >= split) {
    let d = uv - 0.5;
    let aspect = size.x / size.y;
    let v = 1.0 - dot(d * vec2f(aspect, 1.0), d * vec2f(aspect, 1.0)) * 0.42;
    mapped *= mix(0.55, 1.0, smoothstep(0.0, 1.0, v));
    let grain = (hash12(pos.xy + fract(frame.camPos.w * 13.7) * 1000.0) - 0.5) * 0.02;
    mapped += grain * (1.0 - luminance(mapped)) * 0.8;
  }
  var out = toSrgb(clamp(mapped, vec3f(0.0), vec3f(1.0)));
  out += (hash12(pos.xy * 1.31 + 0.5) - 0.5) / 255.0;
  if (split > 0.0 && abs(pos.x - split * size.x) < 1.0) { out = vec3f(0.9, 0.95, 1.0); }
  return vec4f(out, 1.0);
}
