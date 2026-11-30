// Temporal anti-aliasing + upscaling (TAAU) from render resolution to output resolution.
//  - jitter-aware Lanczos-like reconstruction of the current frame at output pixel centres
//  - closest-depth velocity dilation
//  - Catmull-Rom history fetch, YCoCg variance clipping, luma-weighted blending
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var colorTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var historyTex: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var outTex: texture_storage_2d<rgba16float, write>;

fn toYCoCg(c: vec3f) -> vec3f {
  return vec3f(c.r * 0.25 + c.g * 0.5 + c.b * 0.25, c.r * 0.5 - c.b * 0.5, -c.r * 0.25 + c.g * 0.5 - c.b * 0.25);
}
fn fromYCoCg(c: vec3f) -> vec3f {
  return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z);
}
// Compress HDR before filtering so single fireflies cannot dominate.
fn tonemapW(c: vec3f) -> vec3f { return c / (1.0 + luminance(c)); }
fn untonemapW(c: vec3f) -> vec3f { return c / max(1.0 - luminance(c), 1e-4); }

fn historyCatmullRom(uv: vec2f, size: vec2f) -> vec3f {
  let pos = uv * size;
  let center = floor(pos - 0.5) + 0.5;
  let f = pos - center;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let t0 = (center - 1.0) / size;
  let t3 = (center + 2.0) / size;
  let t12 = (center + w2 / w12) / size;
  var c = vec3f(0.0);
  c += textureSampleLevel(historyTex, linearSampler, vec2f(t12.x, t0.y), 0.0).rgb * (w12.x * w0.y);
  c += textureSampleLevel(historyTex, linearSampler, vec2f(t0.x, t12.y), 0.0).rgb * (w0.x * w12.y);
  c += textureSampleLevel(historyTex, linearSampler, vec2f(t12.x, t12.y), 0.0).rgb * (w12.x * w12.y);
  c += textureSampleLevel(historyTex, linearSampler, vec2f(t3.x, t12.y), 0.0).rgb * (w3.x * w12.y);
  c += textureSampleLevel(historyTex, linearSampler, vec2f(t12.x, t3.y), 0.0).rgb * (w12.x * w3.y);
  let wsum = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return max(c / wsum, vec3f(0.0));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let outSize = frame.sizes.zw;
  if (any(vec2f(gid.xy) >= outSize)) { return; }
  let renderSize = frame.sizes.xy;
  let uv = (vec2f(gid.xy) + 0.5) / outSize;
  let flags = u32(frame.proj.w);
  let rs = vec2i(renderSize);

  // Output pixel centre in render-pixel coordinates; samples sit at i + 0.5 + jitter.
  let rp = uv * renderSize - frame.jitter.xy;
  let base = vec2i(floor(rp - 0.5));
  let scale = outSize.x / renderSize.x;
  let kernel = clamp(scale, 1.0, 2.0);

  var sum = vec3f(0.0);
  var wsum = 0.0;
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var cmin = vec3f(1e9);
  var cmax = vec3f(-1e9);
  var closest = 0.0;
  var closestPx = clamp(base, vec2i(0), rs - 1);
  for (var y = -1; y <= 2; y++) {
    for (var x = -1; x <= 2; x++) {
      let q = clamp(base + vec2i(x, y), vec2i(0), rs - 1);
      let c = tonemapW(textureLoad(colorTex, q, 0).rgb);
      let delta = (vec2f(base + vec2i(x, y)) + 0.5 - rp) * kernel;
      let d2 = dot(delta, delta);
      // Blackman-Harris-like window, approximated with a Gaussian.
      let w = exp(-2.29 * d2);
      sum += c * w;
      wsum += w;
      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) {
        let ycc = toYCoCg(c);
        m1 += ycc;
        m2 += ycc * ycc;
        cmin = min(cmin, ycc);
        cmax = max(cmax, ycc);
      }
      let dd = textureLoad(depthTex, q, 0);
      if (dd > closest && abs(x - 0) + abs(y - 0) <= 2) { closest = dd; closestPx = q; }
    }
  }
  // Extend the neighbourhood stats with the ring around the nearest 2x2.
  for (var y = -1; y <= 2; y++) {
    for (var x = -1; x <= 2; x++) {
      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) { continue; }
      if ((x == -1 || x == 2) && (y == -1 || y == 2)) { continue; }
      let q = clamp(base + vec2i(x, y), vec2i(0), rs - 1);
      let ycc = toYCoCg(tonemapW(textureLoad(colorTex, q, 0).rgb));
      m1 += ycc;
      m2 += ycc * ycc;
    }
  }
  let current = sum / max(wsum, 1e-5);
  let mean = m1 / 12.0;
  let sigma = sqrt(max(m2 / 12.0 - mean * mean, vec3f(0.0)));

  let velocity = textureLoad(velocityTex, closestPx, 0).xy;
  let prevUv = uv - velocity;
  var result = current;
  let valid = all(prevUv > vec2f(0.0)) && all(prevUv < vec2f(1.0)) && (flags & F_RESET) == 0u;
  if ((flags & F_TAA) != 0u && valid) {
    let hist = toYCoCg(tonemapW(historyCatmullRom(prevUv, outSize)));
    // Variance clip toward the mean, tighter when moving.
    let speed = length(velocity * outSize);
    let gamma = mix(1.25, 0.85, clamp(speed / 12.0, 0.0, 1.0));
    let lo = max(mean - sigma * gamma, cmin - 0.01);
    let hi = min(mean + sigma * gamma, cmax + 0.01);
    let center = (lo + hi) * 0.5;
    let extent = max((hi - lo) * 0.5, vec3f(1e-4));
    let off = hist - center;
    let unit = abs(off / extent);
    let maxUnit = max(unit.x, max(unit.y, unit.z));
    var clipped = hist;
    if (maxUnit > 1.0) { clipped = center + off / maxUnit; }
    let histRgb = fromYCoCg(clipped);
    // Current-frame weight: confidence of the reconstruction relative to output pixel density.
    let confidence = clamp(wsum / 1.6, 0.0, 1.0);
    var alpha = clamp(0.085 * confidence / (scale * scale) + 0.02, 0.025, 0.2);
    alpha = mix(alpha, 0.25, clamp(speed / 40.0, 0.0, 1.0) * 0.3);
    let wc = alpha / (1.0 + luminance(current));
    let wh = (1.0 - alpha) / (1.0 + luminance(histRgb));
    result = (current * wc + histRgb * wh) / (wc + wh);
  } else if ((flags & F_TAA) == 0u) {
    // No temporal: plain bilinear upscale of the current frame.
    result = tonemapW(textureSampleLevel(colorTex, linearSampler, uv, 0.0).rgb);
  }
  textureStore(outTex, gid.xy, vec4f(untonemapW(min(result, vec3f(0.999))), 1.0));
}
