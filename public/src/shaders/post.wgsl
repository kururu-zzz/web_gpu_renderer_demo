// Cinematic post: histogram auto-exposure, depth of field, motion blur, bloom pyramid.
@group(0) @binding(0) var<uniform> frame: Frame;

// ---------------------------------------------------------------- auto exposure
@group(1) @binding(0) var expoSrc: texture_2d<f32>;
@group(1) @binding(1) var<storage, read_write> histogram: array<atomic<u32>, 256>;
@group(1) @binding(2) var<storage, read_write> exposure: array<f32, 4>;  // ev, focus distance

var<workgroup> localBins: array<atomic<u32>, 256>;
const LOG_MIN = -10.0;
const LOG_RANGE = 16.0;

@compute @workgroup_size(16, 16)
fn histogramBuild(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) lid: u32) {
  atomicStore(&localBins[lid], 0u);
  workgroupBarrier();
  let size = textureDimensions(expoSrc);
  let p = gid.xy * 4u;
  if (all(p < size)) {
    let l = luminance(textureLoad(expoSrc, p, 0).rgb);
    // Centre-weighted metering.
    let uv = vec2f(p) / vec2f(size) - 0.5;
    let weight = u32(mix(1.0, 4.0, exp(-dot(uv, uv) * 6.0)));
    var bin = 0u;
    if (l > 1e-5) { bin = u32(clamp((log2(l) - LOG_MIN) / LOG_RANGE, 0.0, 1.0) * 254.0 + 1.0); }
    atomicAdd(&localBins[bin], weight);
  }
  workgroupBarrier();
  atomicAdd(&histogram[lid], atomicLoad(&localBins[lid]));
}

var<workgroup> sums: array<f32, 256>;
var<workgroup> counts: array<f32, 256>;

@compute @workgroup_size(256)
fn histogramAverage(@builtin(local_invocation_index) lid: u32) {
  let n = f32(atomicLoad(&histogram[lid]));
  atomicStore(&histogram[lid], 0u);
  counts[lid] = select(n, 0.0, lid == 0u);
  workgroupBarrier();
  // Ignore the darkest 45% and brightest 4% of samples.
  if (lid == 0u) {
    var total = 0.0;
    for (var i = 1u; i < 256u; i++) { total += counts[i]; }
    let lo = total * 0.45;
    let hi = total * 0.96;
    var acc = 0.0;
    var wsum = 0.0;
    var lsum = 0.0;
    for (var i = 1u; i < 256u; i++) {
      let c = counts[i];
      let a = clamp(acc + c, lo, hi) - clamp(acc, lo, hi);
      acc += c;
      let logL = (f32(i) - 1.0) / 254.0 * LOG_RANGE + LOG_MIN;
      lsum += logL * a;
      wsum += a;
    }
    var avg = select(-2.0, lsum / wsum, wsum > 0.0);
    let goal = -avg - 3.2 + frame.post.x;  // key value 0.11
    let dt = frame.prevCamPos.w;
    let reset = (u32(frame.proj.w) & F_RESET) != 0u || exposure[3] < 1.0;
    let speed = select(1.6, 3.2, goal > exposure[0]);
    exposure[0] = select(mix(exposure[0], goal, 1.0 - exp(-dt * speed)), goal, reset);
    exposure[3] = 1.0;
  }
}

// ---------------------------------------------------------------- depth of field
@group(1) @binding(3) var srcTex: texture_2d<f32>;
@group(1) @binding(4) var depthTex: texture_depth_2d;
@group(1) @binding(5) var velocityTex: texture_2d<f32>;
@group(1) @binding(6) var linearSampler: sampler;
@group(1) @binding(7) var dstTex: texture_storage_2d<rgba16float, write>;

fn viewDepthAt(uv: vec2f) -> f32 {
  let p = vec2u(clamp(uv * frame.sizes.xy, vec2f(0.0), frame.sizes.xy - 1.0));
  let d = textureLoad(depthTex, p, 0);
  return select(1e4, frame.jitter.z / d, d > 0.0);
}

// CoC radius in output pixels.
fn coc(z: f32) -> f32 {
  let focus = exposure[1];
  let aperture = frame.fog.w;
  let c = aperture * abs(z - focus) / (z * max(focus, 0.5)) * frame.sizes.w;
  return clamp(c, 0.0, 14.0);
}

@compute @workgroup_size(1)
fn autofocus() {
  var z = 1e4;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      z = min(z, viewDepthAt(vec2f(0.5) + vec2f(f32(x), f32(y)) * 0.012));
    }
  }
  let manual = frame.fog.z;
  let goal = select(min(z, 300.0), manual, manual > 0.0);
  let dt = frame.prevCamPos.w;
  exposure[1] = select(mix(exposure[1], goal, 1.0 - exp(-dt * 4.0)), goal, exposure[1] <= 0.0);
}

const GOLDEN = 2.39996323;

@compute @workgroup_size(8, 8)
fn dof(@builtin(global_invocation_id) gid: vec3u) {
  let size = vec2u(frame.sizes.zw);
  if (any(gid.xy >= size)) { return; }
  let uv = (vec2f(gid.xy) + 0.5) / frame.sizes.zw;
  let center = textureLoad(srcTex, gid.xy, 0).rgb;
  let z0 = viewDepthAt(uv);
  let c0 = coc(z0);
  if (c0 < 0.5 && (u32(frame.proj.w) & F_DOF) == 0u) {
    textureStore(dstTex, gid.xy, vec4f(center, 1.0));
    return;
  }
  var sum = center;
  var wsum = 1.0;
  let maxR = 14.0;
  let jitter = ign(vec2f(gid.xy), frame.jitter.w);
  for (var i = 0; i < 24; i++) {
    let fi = f32(i) + jitter;
    let r = sqrt(fi / 24.0) * maxR;
    let a = fi * GOLDEN;
    let o = vec2f(cos(a), sin(a)) * r;
    let suv = uv + o / frame.sizes.zw;
    let zs = viewDepthAt(suv);
    let cs = coc(zs);
    // A sample contributes if its own blur reaches us; background cannot bleed over sharp foreground.
    let reach = smoothstep(r - 1.0, r + 0.5, select(min(cs, c0 + 1.5), cs, zs < z0));
    let s = textureSampleLevel(srcTex, linearSampler, suv, 0.0).rgb;
    let w = reach / (1.0 + luminance(s) * 0.05);
    sum += s * w;
    wsum += w;
  }
  textureStore(dstTex, gid.xy, vec4f(sum / wsum, 1.0));
}

@compute @workgroup_size(8, 8)
fn motionBlur(@builtin(global_invocation_id) gid: vec3u) {
  let size = vec2u(frame.sizes.zw);
  if (any(gid.xy >= size)) { return; }
  let uv = (vec2f(gid.xy) + 0.5) / frame.sizes.zw;
  let vpx = vec2u(clamp(uv * frame.sizes.xy, vec2f(0.0), frame.sizes.xy - 1.0));
  // Shutter at 50% of a 60 Hz frame, normalised to the real frame time.
  let dt = max(frame.prevCamPos.w, 1e-3);
  var v = textureLoad(velocityTex, vpx, 0).xy * frame.post.z * (1.0 / 60.0) / dt * 0.5;
  let lenPx = length(v * frame.sizes.zw);
  let maxPx = 40.0;
  if (lenPx > maxPx) { v *= maxPx / lenPx; }
  if (lenPx < 0.75) {
    textureStore(dstTex, gid.xy, textureLoad(srcTex, gid.xy, 0));
    return;
  }
  let jitter = ign(vec2f(gid.xy), frame.jitter.w) - 0.5;
  let z0 = viewDepthAt(uv);
  var sum = vec3f(0.0);
  var wsum = 0.0;
  for (var i = 0; i < 12; i++) {
    let t = (f32(i) + 0.5 + jitter) / 12.0 - 0.5;
    let suv = uv + v * t;
    let zs = viewDepthAt(suv);
    let w = select(1.0, 0.25, zs > z0 * 1.05);
    sum += textureSampleLevel(srcTex, linearSampler, suv, 0.0).rgb * w;
    wsum += w;
  }
  textureStore(dstTex, gid.xy, vec4f(sum / wsum, 1.0));
}

// ---------------------------------------------------------------- bloom
@group(1) @binding(8) var bloomSrc: texture_2d<f32>;
@group(1) @binding(9) var bloomDst: texture_storage_2d<rgba16float, write>;
@group(1) @binding(10) var bloomAdd: texture_2d<f32>;

fn karis(c: vec3f) -> f32 { return 1.0 / (1.0 + luminance(c)); }

// 13-tap downsample (Jimenez 2014), with Karis averaging on the first mip to kill fireflies.
@compute @workgroup_size(8, 8)
fn bloomDown(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(bloomDst);
  if (any(gid.xy >= size)) { return; }
  let texel = 1.0 / vec2f(textureDimensions(bloomSrc));
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(size);
  let a = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-2.0, -2.0), 0.0).rgb;
  let b = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(0.0, -2.0), 0.0).rgb;
  let c = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(2.0, -2.0), 0.0).rgb;
  let d = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-2.0, 0.0), 0.0).rgb;
  let e = textureSampleLevel(bloomSrc, linearSampler, uv, 0.0).rgb;
  let f = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(2.0, 0.0), 0.0).rgb;
  let g = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-2.0, 2.0), 0.0).rgb;
  let h = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(0.0, 2.0), 0.0).rgb;
  let i = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(2.0, 2.0), 0.0).rgb;
  let j = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-1.0, -1.0), 0.0).rgb;
  let k = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(1.0, -1.0), 0.0).rgb;
  let l = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-1.0, 1.0), 0.0).rgb;
  let m = textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(1.0, 1.0), 0.0).rgb;
  var result: vec3f;
  if (size.x * 2u >= u32(frame.sizes.z) - 2u) {
    let g0 = (j + k + l + m) * 0.25;
    let g1 = (a + b + d + e) * 0.25;
    let g2 = (b + c + e + f) * 0.25;
    let g3 = (d + e + g + h) * 0.25;
    let g4 = (e + f + h + i) * 0.25;
    let w0 = karis(g0) * 0.5;
    let w1 = karis(g1) * 0.125;
    let w2 = karis(g2) * 0.125;
    let w3 = karis(g3) * 0.125;
    let w4 = karis(g4) * 0.125;
    result = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
  } else {
    result = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  }
  textureStore(bloomDst, gid.xy, vec4f(result, 1.0));
}

// 3x3 tent upsample of the smaller mip, added to the current mip.
@compute @workgroup_size(8, 8)
fn bloomUp(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(bloomDst);
  if (any(gid.xy >= size)) { return; }
  let texel = 1.0 / vec2f(textureDimensions(bloomSrc));
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(size);
  var c = textureSampleLevel(bloomSrc, linearSampler, uv, 0.0).rgb * 4.0;
  c += (textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-1.0, 0.0), 0.0).rgb +
        textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(1.0, 0.0), 0.0).rgb +
        textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(0.0, -1.0), 0.0).rgb +
        textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(0.0, 1.0), 0.0).rgb) * 2.0;
  c += textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-1.0, -1.0), 0.0).rgb +
       textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(1.0, -1.0), 0.0).rgb +
       textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(-1.0, 1.0), 0.0).rgb +
       textureSampleLevel(bloomSrc, linearSampler, uv + texel * vec2f(1.0, 1.0), 0.0).rgb;
  let base = textureLoad(bloomAdd, gid.xy, 0).rgb;
  textureStore(bloomDst, gid.xy, vec4f(base + c / 16.0 * 0.85, 1.0));
}
