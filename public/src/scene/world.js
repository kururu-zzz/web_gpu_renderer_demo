// Scene description: material table, instances, animated lights.
import { quatAxisAngle, quatMul, mulberry32 } from '../core/math.js';
import { MESH_NAMES } from '../geo/generators.js';

// ---------------------------------------------------------------- materials
// The whole material system is this table. `pattern` selects a procedural layer.
export const PATTERN = { none: 0, stone: 1, brushed: 2, rock: 3, patina: 4, marble: 5, worn: 6, crystal: 7 };

const MATERIAL_LIST = {
  floor:   { color: [0.022, 0.025, 0.030], rough: 0.14, metal: 0.0, pattern: 'stone', scale: 0.55, coat: 0 },
  steel:   { color: [0.30, 0.31, 0.34], rough: 0.34, metal: 1.0, pattern: 'brushed', scale: 1.0 },
  gold:    { color: [1.00, 0.72, 0.30], rough: 0.20, metal: 1.0, pattern: 'worn', scale: 2.2 },
  chrome:  { color: [0.92, 0.93, 0.95], rough: 0.05, metal: 1.0 },
  ceramic: { color: [0.78, 0.76, 0.72], rough: 0.42, metal: 0.0, pattern: 'marble', scale: 0.8, coat: 1 },
  basalt:  { color: [0.075, 0.068, 0.066], rough: 0.86, metal: 0.0, pattern: 'rock', scale: 1.0 },
  copper:  { color: [0.95, 0.50, 0.33], rough: 0.30, metal: 1.0, pattern: 'patina', scale: 1.6 },
  cyan:    { color: [0.02, 0.02, 0.02], rough: 0.5, metal: 0, emissive: [0.15, 3.2, 4.6] },
  magenta: { color: [0.02, 0.02, 0.02], rough: 0.5, metal: 0, emissive: [4.2, 0.25, 2.2] },
  amber:   { color: [0.02, 0.02, 0.02], rough: 0.5, metal: 0, emissive: [5.0, 2.0, 0.35] },
  crystal: { color: [0.10, 0.55, 0.62], rough: 0.07, metal: 0.85, pattern: 'crystal', emissive: [0.03, 0.35, 0.5] },
  lacquer: { color: [0.55, 0.018, 0.020], rough: 0.38, metal: 0.0, coat: 1 },
  abyss:   { color: [0.018, 0.020, 0.024], rough: 0.62, metal: 0.0, pattern: 'rock', scale: 0.12 },
  inlay:   { color: [0.72, 0.56, 0.32], rough: 0.28, metal: 1.0, pattern: 'brushed', scale: 0.6 },
};
export const MATERIAL_NAMES = Object.keys(MATERIAL_LIST);

export function packMaterials() {
  const data = new Float32Array(MATERIAL_NAMES.length * 12);
  MATERIAL_NAMES.forEach((name, i) => {
    const m = MATERIAL_LIST[name];
    data.set([...m.color, m.rough, ...(m.emissive || [0, 0, 0]), m.metal,
      PATTERN[m.pattern || 'none'], m.scale || 1, m.coat || 0, 0], i * 12);
  });
  return data;
}

// ---------------------------------------------------------------- instances
export const INSTANCE_FLOATS = 24;
export const MAX_LIGHTS = 1024;
const MOTE_COUNT = 220;
const TAU = Math.PI * 2;
const IDENTITY = [0, 0, 0, 1];
const yaw = (a) => quatAxisAngle([0, 1, 0], a);

export function createWorld() {
  const rand = mulberry32(20261130);
  const dynamic = [];
  const fixed = [];
  const make = (mesh, material, pos, scale, opts = {}) => ({
    mesh: MESH_NAMES.indexOf(mesh),
    material: MATERIAL_NAMES.indexOf(material),
    pos, scale,
    rot: opts.rot || IDENTITY,
    stretch: opts.stretch || [1, 1, 1],
    rough: opts.rough ?? -1,
    animate: opts.animate || null,
  });
  const add = (...args) => {
    const inst = make(...args);
    (inst.animate ? dynamic : fixed).push(inst);
    return inst;
  };

  // Platform tiles.
  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) {
      if (Math.hypot(x, z) * 3 > 48) continue;
      add('slab', 'floor', [x * 3, -0.3, z * 3], 1, { stretch: [1.492, 0.3, 1.492] });
    }
  }
  // Ground far below the platform.
  add('slab', 'abyss', [0, -3.4, 0], 1, { stretch: [420, 1, 420] });

  // Dais: two stacked eight-point stars with metal inlays.
  for (const a of [0, Math.PI / 4]) {
    add('slab', 'steel', [0, 0.18 + a * 0.002, 0], 1, { rot: yaw(a), stretch: [6.2, 0.18, 6.2] });
    add('slab', 'floor', [0, 0.54 + a * 0.002, 0], 1, { rot: yaw(a), stretch: [4.6, 0.18, 4.6] });
  }
  add('ring', 'cyan', [0, 0.745, 0], 3.9, { stretch: [1, 0.45, 1] });
  add('ring', 'inlay', [0, 0.38, 0], 6.0, { stretch: [1, 0.4, 1] });
  add('ring', 'inlay', [0, 0.03, 0], 11.2, { stretch: [1, 0.2, 1] });
  add('ring', 'inlay', [0, 0.03, 0], 20.0, { stretch: [1, 0.14, 1] });

  // Hero sculpture and its core.
  const HERO_Y = 7.6;
  add('hero', 'gold', [0, HERO_Y, 0], 3.1, {
    animate: (i, t) => {
      i.rot = quatMul(yaw(t * 0.14), quatAxisAngle([1, 0, 0], 1.2 + Math.sin(t * 0.11) * 0.12));
      i.pos = [0, HERO_Y + Math.sin(t * 0.5) * 0.16, 0];
    },
  });
  add('relic', 'chrome', [0, HERO_Y, 0], 1.25, {
    animate: (i, t) => { i.rot = yaw(-t * 0.35); i.pos = [0, HERO_Y + Math.sin(t * 0.5) * 0.16, 0]; },
  });
  const orbits = [
    ['steel', 6.4, [1, 0, 0.25], 0.19, [1, 1.6, 1]],
    ['cyan', 6.05, [0.2, 0, 1], -0.27, [1, 0.28, 1]],
    ['inlay', 6.75, [0.7, 0, -0.7], 0.13, [1, 0.8, 1]],
  ];
  orbits.forEach(([mat, size, axis, speed, stretch], k) => {
    add('ring', mat, [0, HERO_Y, 0], size, {
      stretch,
      animate: (i, t) => { i.rot = quatMul(yaw(t * speed * 1.7 + k), quatAxisAngle(axis, 0.9 + k * 0.5 + t * speed)); },
    });
  });

  // Material reference spheres: roughness sweep for four materials.
  const showcase = ['gold', 'chrome', 'lacquer', 'ceramic'];
  showcase.forEach((mat, row) => {
    const radius = 12.2 + row * 1.7;
    for (let i = 0; i < 9; i++) {
      const a = Math.PI + (i - 4) * (1.55 / radius);
      const x = Math.cos(a) * radius, z = Math.sin(a) * radius;
      const y = 0.55 + row * 0.42;
      add('slab', 'steel', [x, (y - 0.55) / 2, z], 1, { rot: yaw(-a), stretch: [0.5, (y - 0.55) / 2 + 0.06, 0.5] });
      add('sphere', mat, [x, y + 0.06, z], 0.55, { rough: 0.03 + (i / 8) * 0.9 });
    }
  });

  // Radial light channels and the platform rim.
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * TAU + TAU / 32;
    add('slab', k % 2 ? 'cyan' : 'amber', [Math.cos(a) * 29, 0.005, Math.sin(a) * 29], 1, { rot: yaw(-a), stretch: [7.5, 0.012, 0.035] });
  }
  for (let k = 0; k < 128; k++) {
    const a = (k / 128) * TAU;
    add('slab', 'cyan', [Math.cos(a) * 49.2, -0.05, Math.sin(a) * 49.2], 1, { rot: yaw(-a - Math.PI / 2), stretch: [1.1, 0.05, 0.07] });
  }

  // Colonnades with hovering crystals.
  const lanterns = [];
  const colonnade = (count, radius, scale, material, color) => {
    for (let k = 0; k < count; k++) {
      const a = ((k + 0.5) / count) * TAU;
      const x = Math.cos(a) * radius, z = Math.sin(a) * radius;
      add('pillar', material, [x, 5 * scale, z], scale, { rot: yaw(-a) });
      add('ring', 'inlay', [x, 10.05 * scale, z], 1.25 * scale, { stretch: [1, 2.2, 1] });
      const top = 10 * scale + 1.6;
      const warm = color === 'amber' && k % 2 === 0;
      add('crystal', 'crystal', [x, top, z], 0.72 * scale, {
        animate: (i, t) => { i.pos = [x, top + Math.sin(t * 0.8 + k) * 0.25, z]; i.rot = yaw(t * 0.6 + k); },
      });
      lanterns.push({
        pos: [x * 0.96, top - 0.7, z * 0.96],
        color: warm ? [1.0, 0.5, 0.16] : [0.14, 0.68, 1.0],
        power: 34 * scale, radius: 15 * scale,
      });
    }
  };
  colonnade(16, 23.5, 1.0, 'ceramic', 'amber');
  colonnade(32, 43.5, 1.45, 'steel', 'cyan');

  // Gallery of carved relics around the platform.
  const metals = ['gold', 'chrome', 'copper', 'steel', 'ceramic', 'lacquer'];
  for (let ring = 0; ring < 6; ring++) {
    const radius = 56 + ring * 5.2;
    const count = 92 + ring * 8;
    for (let k = 0; k < count; k++) {
      const a = (k / count) * TAU + ring * 0.031;
      const x = Math.cos(a) * radius, z = Math.sin(a) * radius;
      const y = -0.6 + ring * 0.9 + Math.sin(a * 6 + ring) * 0.7;
      add('relic', metals[(k + ring * 2) % metals.length], [x, y, z], 1.15, { rot: yaw(rand() * TAU) });
      add('pillar', 'basalt', [x, (y - 1.1 - 3) / 2, z], 1, { stretch: [0.62, Math.max(0.05, (y - 1.1 + 3) / 10), 0.62] });
    }
  }

  // Stone spires forming the surrounding range.
  for (let k = 0; k < 2200; k++) {
    const a = rand() * TAU;
    const radius = 92 + Math.pow(rand(), 0.8) * 190;
    const far = (radius - 92) / 190;
    const size = 2.2 + rand() * 4 + far * 7 * rand();
    const tall = 1 + rand() * rand() * 3.2;
    add(rand() < 0.5 ? 'rockA' : 'rockB', 'basalt',
      [Math.cos(a) * radius, -2.5 + size * tall * 0.32, Math.sin(a) * radius], size,
      { rot: quatMul(yaw(rand() * TAU), quatAxisAngle([rand() - 0.5, 0, rand() - 0.5], rand() * 0.25)), stretch: [0.8, tall, 0.8] });
  }
  // Hovering monoliths: polished slabs that pick up the sky and the sun.
  const monolithMats = ['chrome', 'steel', 'chrome', 'inlay'];
  for (let k = 0; k < 180; k++) {
    const a = rand() * TAU;
    const radius = 70 + Math.pow(rand(), 0.7) * 150;
    const y = 18 + rand() * 26 + (radius - 70) * 0.18;
    const size = 1.6 + rand() * 2.6 + (radius - 70) * 0.02;
    const tilt = quatAxisAngle([rand() - 0.5, 0, rand() - 0.5], (rand() - 0.5) * 0.5);
    add('box', monolithMats[k % monolithMats.length], [Math.cos(a) * radius, y, Math.sin(a) * radius], size, {
      rot: quatMul(yaw(rand() * TAU), tilt), stretch: [0.22, 1.6 + rand() * 1.4, 0.7],
    });
  }

  // Lights: lanterns first, then orbiting motes that carry a small emissive sphere.
  const lights = lanterns.slice();
  const palette = [
    { m: 'cyan', c: [0.12, 0.75, 1.0] },
    { m: 'magenta', c: [1.0, 0.14, 0.6] },
    { m: 'amber', c: [1.0, 0.55, 0.14] },
  ];
  let moteIndex = 0;
  while (lights.length < MAX_LIGHTS) {
    const n = moteIndex++;
    const visible = n < MOTE_COUNT;
    const p = palette[Math.floor(rand() * palette.length)];
    const orbit = visible ? 7.5 + rand() * 34 : 8 + Math.pow(rand(), 0.6) * 80;
    const phase = rand() * TAU;
    const speed = (0.035 + rand() * 0.1) * (rand() < 0.5 ? -1 : 1) * (14 / (orbit + 8));
    const height = visible ? 0.35 + rand() * rand() * 7 : 0.3 + rand() * 3;
    const bob = 0.15 + rand() * 0.7;
    const light = {
      pos: [0, 0, 0], color: p.c, power: visible ? 5 : 3.2, radius: visible ? 5.5 : 4.2,
      move(t) {
        const a = phase + t * speed;
        this.pos[0] = Math.cos(a) * orbit;
        this.pos[1] = height + Math.sin(t * 0.9 + phase * 3) * bob * 0.5 + bob * 0.5;
        this.pos[2] = Math.sin(a) * orbit;
      },
    };
    light.move(0);
    lights.push(light);
    if (visible) {
      add('sphere', p.m, [...light.pos], 0.055, { animate: (i) => { i.pos = [...light.pos]; } });
    }
  }

  // Animated instances come first so their upload is one contiguous range.
  const instances = [...dynamic, ...fixed];
  const data = new Float32Array(instances.length * INSTANCE_FLOATS);
  const u32 = new Uint32Array(data.buffer);
  const write = (index) => {
    const i = instances[index];
    const o = index * INSTANCE_FLOATS;
    // previous transform = what was current last frame
    data[o + 8] = data[o]; data[o + 9] = data[o + 1]; data[o + 10] = data[o + 2]; data[o + 11] = data[o + 3];
    data[o + 12] = data[o + 4]; data[o + 13] = data[o + 5]; data[o + 14] = data[o + 6]; data[o + 15] = data[o + 7];
    data.set(i.pos, o); data[o + 3] = i.scale;
    data.set(i.rot, o + 4);
    data.set(i.stretch, o + 16);
    u32[o + 19] = i.mesh;
    u32[o + 20] = i.material;
    data[o + 21] = i.rough;
  };
  for (let k = 0; k < instances.length; k++) { write(k); write(k); }

  const lightData = new Float32Array(MAX_LIGHTS * 8);

  return {
    instanceData: data,
    instanceCount: instances.length,
    dynamicCount: dynamic.length,
    meshUseCounts: MESH_NAMES.map((_, m) => instances.filter((i) => i.mesh === m).length),
    lightData,
    update(time, sceneTime) {
      for (const light of lights) if (light.move) light.move(sceneTime);
      for (let k = 0; k < dynamic.length; k++) {
        dynamic[k].animate(dynamic[k], sceneTime);
        write(k);
      }
      for (let k = 0; k < lights.length; k++) {
        const l = lights[k];
        const o = k * 8;
        lightData[o] = l.pos[0]; lightData[o + 1] = l.pos[1]; lightData[o + 2] = l.pos[2]; lightData[o + 3] = l.radius;
        lightData[o + 4] = l.color[0] * l.power; lightData[o + 5] = l.color[1] * l.power; lightData[o + 6] = l.color[2] * l.power;
      }
    },
  };
}
