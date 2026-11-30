// Deferred PBR resolve: clustered point lights, cascaded sun shadows, image-based lighting,
// stochastic screen-space reflections, volumetric fog and the sky. Also hosts the debug views.
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var albedoTex: texture_2d<f32>;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var emissiveTex: texture_2d<f32>;
@group(0) @binding(4) var velocityTex: texture_2d<f32>;
@group(0) @binding(5) var depthTex: texture_depth_2d;
@group(0) @binding(6) var aoTex: texture_2d<f32>;
@group(0) @binding(7) var shadowMap: texture_depth_2d_array;
@group(0) @binding(8) var shadowSampler: sampler_comparison;
@group(0) @binding(9) var envTex: texture_2d<f32>;
@group(0) @binding(10) var linearSampler: sampler;
@group(0) @binding(11) var<storage, read> lights: array<PointLight>;
@group(0) @binding(12) var<storage, read> grid: array<u32>;
@group(0) @binding(13) var fogVol: texture_3d<f32>;
@group(0) @binding(14) var historyTex: texture_2d<f32>;
@group(0) @binding(15) var hdrOut: texture_storage_2d<rgba16float, write>;

const POISSON = array<vec2f, 12>(
  vec2f(-0.326, -0.406), vec2f(-0.840, -0.074), vec2f(-0.696, 0.457), vec2f(-0.203, 0.621),
  vec2f(0.962, -0.195), vec2f(0.473, -0.480), vec2f(0.519, 0.767), vec2f(0.185, -0.893),
  vec2f(0.507, 0.064), vec2f(0.896, 0.412), vec2f(-0.322, -0.933), vec2f(-0.792, -0.598));

fn shadowMatrix(c: u32) -> mat4x4f {
  if (c == 0u) { return frame.shadow0; }
  if (c == 1u) { return frame.shadow1; }
  return frame.shadow2;
}

fn sunShadow(world: vec3f, n: vec3f, viewZ: f32, noise: f32) -> f32 {
  var cascade = 2u;
  if (viewZ < frame.splits.x) { cascade = 0u; } else if (viewZ < frame.splits.y) { cascade = 1u; }
  // Dithered transition into the next cascade.
  let edge = select(select(frame.splits.z, frame.splits.y, cascade == 1u), frame.splits.x, cascade == 0u);
  if (cascade < 2u && viewZ > edge * 0.86 && noise > 1.0 - (viewZ - edge * 0.86) / (edge * 0.14)) { cascade++; }
  if (viewZ > frame.splits.z) { return 1.0; }

  let texel = frame.texels[cascade];
  let ndl = clamp(dot(n, frame.sunDir.xyz), 0.0, 1.0);
  let offset = world + n * texel * (1.2 + 2.0 * (1.0 - ndl));
  let c = shadowMatrix(cascade) * vec4f(offset, 1.0);
  let uv = c.xy * vec2f(0.5, -0.5) + 0.5;
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || c.z > 1.0) { return 1.0; }
  let a = noise * 2.0 * PI;
  let rot = mat2x2f(cos(a), sin(a), -sin(a), cos(a));
  let radius = 1.6 / f32(textureDimensions(shadowMap).x);
  var sum = 0.0;
  for (var i = 0u; i < 12u; i++) {
    sum += textureSampleCompareLevel(shadowMap, shadowSampler, uv + rot * POISSON[i] * radius, cascade, c.z - 0.0004);
  }
  return sum / 12.0;
}

fn D_GGX(nh: f32, a: f32) -> f32 {
  let a2 = a * a;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d);
}

fn V_SmithCorrelated(nv: f32, nl: f32, a: f32) -> f32 {
  let a2 = a * a;
  let gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}

fn F_Schlick(f0: vec3f, vh: f32) -> vec3f {
  return f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
}

// Analytic fit of the split-sum DFG term.
fn envBRDF(f0: vec3f, rough: f32, nv: f32) -> vec3f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = rough * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  let ab = vec2f(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}

fn equirect(d: vec3f) -> vec2f {
  return vec2f(atan2(d.z, d.x) / (2.0 * PI) + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI);
}

fn sampleEnv(d: vec3f, rough: f32) -> vec3f {
  let levels = f32(textureNumLevels(envTex) - 1u);
  return textureSampleLevel(envTex, linearSampler, equirect(d), rough * levels).rgb;
}

struct Surface {
  albedo: vec3f,
  metal: f32,
  n: vec3f,
  rough: f32,
  coat: f32,
}

fn shadeLight(s: Surface, v: vec3f, l: vec3f, radiance: vec3f) -> vec3f {
  let nl = dot(s.n, l);
  if (nl <= 0.0) { return vec3f(0.0); }
  let h = normalize(v + l);
  let nv = max(dot(s.n, v), 1e-4);
  let nh = max(dot(s.n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a = s.rough * s.rough;
  let f0 = mix(vec3f(0.04), s.albedo, s.metal);
  let F = F_Schlick(f0, vh);
  let spec = D_GGX(nh, a) * V_SmithCorrelated(nv, nl, a) * F;
  let diffuse = (1.0 - F) * (1.0 - s.metal) * s.albedo / PI;
  var color = (diffuse + spec) * radiance * nl;
  if (s.coat > 0.0) {
    let ac = 0.05 * 0.05;
    let Fc = F_Schlick(vec3f(0.04), vh).x * s.coat;
    color = color * (1.0 - Fc) + D_GGX(nh, ac) * V_SmithCorrelated(nv, nl, ac) * Fc * radiance * nl;
  }
  return color;
}

fn linearDepth(d: f32) -> f32 { return frame.jitter.z / max(d, 1e-7); }

fn projectToPx(p: vec3f) -> vec2f {
  let clip = vec2f(p.x * frame.proj.x / -p.z, p.y * frame.proj.y / -p.z);
  return vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5) * frame.sizes.xy;
}

// Screen-space ray march with perspective-correct depth; returns hit uv and confidence.
fn traceSSR(origin: vec3f, dir: vec3f, noise: f32) -> vec3f {
  var len = 70.0;
  if (dir.z > 0.0) { len = min(len, (-frame.jitter.z - origin.z) / dir.z * 0.98); }
  if (len <= 0.05) { return vec3f(0.0); }
  let end = origin + dir * len;
  let p0 = projectToPx(origin);
  let p1 = projectToPx(end);
  let k0 = 1.0 / -origin.z;
  let k1 = 1.0 / -end.z;
  let steps = 26.0;
  var prevT = 0.0;
  for (var i = 1.0; i <= steps; i += 1.0) {
    let t = pow((i - 1.0 + noise) / steps, 1.7);
    let px = mix(p0, p1, t);
    if (any(px < vec2f(0.0)) || any(px >= frame.sizes.xy)) { return vec3f(0.0); }
    let rayZ = 1.0 / mix(k0, k1, t);
    let sceneZ = linearDepth(textureLoad(depthTex, vec2u(px), 0));
    let thickness = 0.35 + sceneZ * 0.035;
    if (rayZ > sceneZ + 0.01 && rayZ < sceneZ + thickness) {
      // Binary refinement.
      var lo = prevT;
      var hi = t;
      for (var j = 0; j < 5; j++) {
        let mid = (lo + hi) * 0.5;
        let mpx = mix(p0, p1, mid);
        let mz = 1.0 / mix(k0, k1, mid);
        if (mz > linearDepth(textureLoad(depthTex, vec2u(clamp(mpx, vec2f(0.0), frame.sizes.xy - 1.0)), 0))) { hi = mid; } else { lo = mid; }
      }
      let hit = mix(p0, p1, hi) / frame.sizes.xy;
      let edge = min(min(hit.x, 1.0 - hit.x), min(hit.y, 1.0 - hit.y));
      let fade = smoothstep(0.0, 0.08, edge) * (1.0 - smoothstep(0.6, 1.0, t));
      return vec3f(hit, fade);
    }
    prevT = t;
  }
  return vec3f(0.0);
}

fn palette(id: u32) -> vec3f {
  let h = hashU(id * 2654435761u + 1u);
  let hue = f32(h & 1023u) / 1023.0;
  let k = vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0);
  return clamp(abs(fract(hue + k) * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0)) * 0.75 + 0.2;
}

fn heat(t: f32) -> vec3f {
  let c = clamp(t, 0.0, 1.0);
  return clamp(vec3f(1.5 * c - 0.1, 1.5 - abs(c - 0.5) * 3.2, 1.2 - 2.0 * c), vec3f(0.0), vec3f(1.0)) + vec3f(0.04);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = vec2u(frame.sizes.xy);
  if (any(gid.xy >= size)) { return; }
  let px = vec2f(gid.xy) + 0.5;
  let uv = px / frame.sizes.xy;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let mode = u32(frame.proj.z);
  let flags = u32(frame.proj.w);
  let d = textureLoad(depthTex, gid.xy, 0);

  let farPoint = frame.invViewProj * vec4f(ndc, 1e-6, 1.0);
  let rayDir = normalize(farPoint.xyz / farPoint.w - frame.camPos.xyz);

  var color: vec3f;
  var dist = VOL_FAR;
  if (d <= 0.0) {
    color = skyRadiance(rayDir, frame.sunDir.xyz);
    let sd = dot(rayDir, frame.sunDir.xyz);
    color += frame.sunColor.rgb * 60.0 * smoothstep(0.99985, 0.99993, sd);
    if (mode != 0u) { color = vec3f(0.02); }
  } else {
    let wp = frame.invViewProj * vec4f(ndc, d, 1.0);
    let world = wp.xyz / wp.w;
    let viewZ = linearDepth(d);
    dist = distance(world, frame.camPos.xyz);
    let am = textureLoad(albedoTex, gid.xy, 0);
    let nr = textureLoad(normalTex, gid.xy, 0);
    let em = textureLoad(emissiveTex, gid.xy, 0);
    var s: Surface;
    s.albedo = am.rgb * am.rgb;
    s.metal = am.a;
    s.n = octDecode(nr.xy * 2.0 - 1.0);
    s.rough = nr.z;
    s.coat = nr.w;
    let v = -rayDir;
    let noise = ign(px, frame.jitter.w);
    var ao = 1.0;
    if ((flags & F_AO) != 0u) { ao = textureLoad(aoTex, gid.xy, 0).x; }

    // Sun.
    var shadow = 1.0;
    if ((flags & F_SHADOW) != 0u) { shadow = sunShadow(world, s.n, viewZ, noise); }
    color = shadeLight(s, v, frame.sunDir.xyz, frame.sunColor.rgb * frame.sunDir.w * shadow);

    // Clustered point lights.
    let cluster = clusterIndex(uv, viewZ);
    let base = cluster * (CLUSTER_STRIDE + 1u);
    let count = grid[base];
    for (var i = 0u; i < count; i++) {
      let l = lights[grid[base + 1u + i]];
      let toL = l.pos - world;
      let d2 = dot(toL, toL);
      if (d2 < l.radius * l.radius) {
        color += shadeLight(s, v, toL * inverseSqrt(d2), l.color * lightAttenuation(d2, l.radius));
      }
    }

    // Image-based ambient.
    let nv = max(dot(s.n, v), 1e-4);
    let f0 = mix(vec3f(0.04), s.albedo, s.metal);
    let dfg = envBRDF(f0, s.rough, nv);
    let r = reflect(-v, s.n);
    let skyVis = ao * (0.55 + 0.45 * shadow);
    color += sampleEnv(s.n, 1.0) * s.albedo * (1.0 - s.metal) * ao * 0.9;
    let specOcc = clamp(pow(nv + ao, exp2(-16.0 * s.rough - 1.0)) - 1.0 + ao, 0.0, 1.0);
    var specular = sampleEnv(r, s.rough) * dfg * specOcc * mix(0.35, 1.0, skyVis);

    // Stochastic screen-space reflections (GGX-importance-sampled, resolved by TAA).
    if ((flags & F_SSR) != 0u && s.rough < 0.5) {
      let viewPos = (frame.view * vec4f(world, 1.0)).xyz;
      let vn = normalize((frame.view * vec4f(s.n, 0.0)).xyz);
      let vv = normalize(-viewPos);
      var h = vn;
      if (s.rough > 0.04) {
        let a = s.rough * s.rough;
        let xi = vec2f(hash12(px + frame.jitter.w * 1.37), noise);
        let phi = 2.0 * PI * xi.x;
        let cosT = sqrt((1.0 - xi.y) / (1.0 + (a * a - 1.0) * xi.y));
        let sinT = sqrt(1.0 - cosT * cosT);
        let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(vn.z) > 0.9);
        let tx = normalize(cross(up, vn));
        let ty = cross(vn, tx);
        h = normalize(tx * cos(phi) * sinT + ty * sin(phi) * sinT + vn * cosT);
      }
      let dir = reflect(-vv, h);
      if (dot(dir, vn) > 0.0) {
        let hit = traceSSR(viewPos + vn * (0.02 + viewZ * 0.002), dir, hash12(px * 1.7 + frame.jitter.w));
        if (hit.z > 0.0) {
          let mv = textureLoad(velocityTex, vec2u(hit.xy * frame.sizes.xy), 0).xy;
          var refl = textureSampleLevel(historyTex, linearSampler, hit.xy - mv, 0.0).rgb;
          refl = refl / (1.0 + luminance(refl) * 0.02);
          let conf = hit.z * (1.0 - smoothstep(0.3, 0.5, s.rough));
          specular = mix(specular, refl * dfg * mix(0.6, 1.0, ao), conf);
        }
      }
    }
    color += specular;
    if (s.coat > 0.0) {
      let fc = 0.04 + 0.96 * pow(1.0 - nv, 5.0);
      color = color * (1.0 - fc * s.coat) + sampleEnv(r, 0.05) * fc * s.coat * specOcc;
    }
    color += em.rgb;

    // Debug views.
    let shade = 0.35 + 0.65 * max(dot(s.n, normalize(vec3f(0.4, 0.8, 0.45))), 0.0);
    let id = u32(em.w);
    switch (mode) {
      case 1u, 3u: { color = palette(id) * shade; }
      case 2u: { color = heat(f32(id) / 12.0) * shade; }
      case 4u: { color = s.n * 0.5 + 0.5; }
      case 5u: { color = s.albedo; }
      case 6u: { color = vec3f(s.rough, s.metal, 0.0); }
      case 7u: { color = vec3f(textureLoad(aoTex, gid.xy, 0).x); }
      case 8u: {
        let mv = textureLoad(velocityTex, gid.xy, 0).xy * 60.0;
        color = vec3f(abs(mv.x), abs(mv.y), 0.08) + vec3f(0.05);
      }
      case 9u: { color = heat(f32(count) / 32.0) * shade; }
      default: {}
    }
  }

  // Volumetric fog.
  if ((flags & F_FOG) != 0u && mode == 0u) {
    let fog = textureSampleLevel(fogVol, linearSampler, vec3f(uv, volW(dist)), 0.0);
    color = color * fog.a + fog.rgb;
  }
  textureStore(hdrOut, gid.xy, vec4f(max(color, vec3f(0.0)), 1.0));
}
