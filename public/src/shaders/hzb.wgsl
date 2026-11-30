// Min-depth pyramid (reversed Z, so the minimum is the farthest surface).
@group(0) @binding(0) var depthIn: texture_depth_2d;
@group(0) @binding(1) var mipIn: texture_2d<f32>;
@group(0) @binding(2) var mipOut: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn first(@builtin(global_invocation_id) gid: vec3u) {
  let dst = textureDimensions(mipOut);
  if (any(gid.xy >= dst)) { return; }
  let src = textureDimensions(depthIn);
  let a = (gid.xy * src) / dst;
  let b = min(((gid.xy + 1u) * src + dst - 1u) / dst, src);
  var d = 1.0;
  for (var y = a.y; y < b.y; y++) {
    for (var x = a.x; x < b.x; x++) {
      d = min(d, textureLoad(depthIn, vec2u(x, y), 0));
    }
  }
  textureStore(mipOut, gid.xy, vec4f(d));
}

@compute @workgroup_size(8, 8)
fn reduce(@builtin(global_invocation_id) gid: vec3u) {
  let dst = textureDimensions(mipOut);
  if (any(gid.xy >= dst)) { return; }
  let src = textureDimensions(mipIn);
  let p = gid.xy * 2u;
  let m = src - 1u;
  let d = min(
    min(textureLoad(mipIn, min(p, m), 0).x, textureLoad(mipIn, min(p + vec2u(1u, 0u), m), 0).x),
    min(textureLoad(mipIn, min(p + vec2u(0u, 1u), m), 0).x, textureLoad(mipIn, min(p + vec2u(1u, 1u), m), 0).x));
  textureStore(mipOut, gid.xy, vec4f(d));
}
