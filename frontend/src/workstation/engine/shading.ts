/** GLSL shared by everything drawn in 3D. Colors are display values; the light moves with the camera unless the user fixes it above the patient. */

/** How the surfaces are lit. A choice of the view: it changes the picture, never a shape or a number. */
export interface Light {
  /** Of all light together; 1 is the usual light */
  brightness: number;
  /** The main light moves with the camera, or it stays above the patient's head (superior) */
  from: 'camera' | 'above';
}
export const DEFAULT_LIGHT: Light = { brightness: 1, from: 'camera' };
export const BRIGHTNESS = { min: 0.5, max: 1.5 };
/** A remembered setting can be anything; what is not understood is the usual light. */
export function lightOf(value: unknown): Light {
  const { brightness, from } = (value ?? {}) as Partial<Record<keyof Light, unknown>>;
  return {
    brightness: typeof brightness === 'number' && Number.isFinite(brightness) ? Math.min(BRIGHTNESS.max, Math.max(BRIGHTNESS.min, brightness)) : DEFAULT_LIGHT.brightness,
    from: from === 'above' ? 'above' : 'camera',
  };
}
/** `uLight` of the lit shaders: brightness above the usual one, and 1 when the light stays above the patient. The usual light is 0, 0, which is also what a shader has that was never told. */
export const lightUniform = (light: Light): [number, number] => [light.brightness - 1, light.from === 'above' ? 1 : 0];
/** One uniform for all lit materials, so that a change reaches every surface at the next drawing. */
export const LIGHT: { value: [number, number] } = { value: lightUniform(DEFAULT_LIGHT) };
export const setLight = (value: unknown): void => {
  LIGHT.value = lightUniform(lightOf(value));
};

export type MaterialKey = 'tissue' | 'bone' | 'matte' | 'glossy';
/** wrap, specular strength, specular exponent, crease contrast */
export const MATERIALS: Record<MaterialKey, { label: string; values: [number, number, number, number] }> = {
  tissue: { label: 'Tissue', values: [0.22, 0.16, 26, 0.55] },
  bone: { label: 'Bone', values: [0.12, 0.1, 14, 0.45] },
  matte: { label: 'Matte', values: [0.3, 0, 1, 0.35] },
  glossy: { label: 'Wet', values: [0.18, 0.42, 60, 0.5] },
};

/** N and V are in view space. Needs the `viewMatrix` that three.js declares in every fragment shader. */
export const lightingChunk = /* glsl */ `
uniform vec2 uLight; // x: brightness above the usual one, y: 1 when the main light stays above the patient
vec3 shade(vec3 base, vec3 N, vec3 V, float crease, vec4 mat) {
  // Up and to the left of the camera, or where the superior axis of the world (column 2) points in this view.
  vec3 key = uLight.y > 0.5 ? normalize(viewMatrix[2].xyz) : vec3(-0.3578, 0.5367, 0.7641);
  const vec3 fill = vec3(0.8340, -0.1042, 0.5419);
  float k = max((dot(N, key) + mat.x) / (1.0 + mat.x), 0.0);
  float f = max((dot(N, fill) + mat.x) / (1.0 + mat.x), 0.0);
  vec3 light = mix(vec3(0.24, 0.26, 0.30), vec3(0.36, 0.37, 0.38), N.y * 0.5 + 0.5) + vec3(0.66, 0.65, 0.63) * k + vec3(0.15, 0.17, 0.20) * f;
  float relief = 1.0 + (crease < 0.0 ? crease * mat.w : crease * mat.w * 0.35);
  // Seen exactly against the light there is no highlight, and no direction half way between the two.
  vec3 between = key + V;
  float s = mat.y * pow(max(dot(N, between / max(length(between), 1e-4)), 0.0), mat.z) * k;
  return (base * light * relief + vec3(s)) * (1.0 + uLight.x);
}`;

export const clipChunk = /* glsl */ `
uniform vec4 uClip[8];
uniform int uClipCount;
uniform vec4 uCarveA[8], uCarveB[8];
uniform int uCarveCount;
uniform vec3 uBoxMin, uBoxMax;
uniform int uBoxMode; // 1: only outside the box, 2: only inside
bool isClipped(vec3 p) {
  if (uBoxMode > 0) {
    bool inside = all(greaterThan(p, uBoxMin)) && all(lessThan(p, uBoxMax));
    if (inside == (uBoxMode == 1)) return true;
  }
  for (int i = 0; i < uClipCount; i++) if (dot(uClip[i].xyz, p) + uClip[i].w < 0.0) return true;
  for (int i = 0; i < uCarveCount; i++) {
    vec3 a = uCarveA[i].xyz, ab = uCarveB[i].xyz - a;
    float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
    if (distance(p, a + ab * t) < uCarveA[i].w) return true;
  }
  return false;
}`;

export const surfaceVertex = /* glsl */ `
in vec4 aShade;
#ifdef HEAT
in float aHeat;
out float vHeat;
#endif
out vec3 vWorld, vView;
out vec3 vNormal;
out float vCrease;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  vec4 view = viewMatrix * world;
  vView = view.xyz;
  vNormal = normalMatrix * aShade.xyz;
  vCrease = aShade.w;
#ifdef HEAT
  vHeat = aHeat;
#endif
  gl_Position = projectionMatrix * view;
}`;

export const surfaceFragment = /* glsl */ `
precision highp float;
${lightingChunk}
${clipChunk}
uniform vec3 uColor, uAccent;
uniform vec4 uMaterial;
uniform float uHighlight, uOpacity, uDesaturate;
uniform bool uShell, uBehind;
uniform sampler2D uOpaqueDepth;
uniform vec2 uViewport;
uniform bool uPerspective;
#ifdef HEAT
uniform vec2 uHeatRange;
in float vHeat;
#endif
in vec3 vWorld, vView, vNormal;
in float vCrease;
out vec4 outColor;

#ifdef HEAT
// Blue (inside the reference) through light gray to orange (outside)
vec3 heat(float v) {
  float t = clamp(v / uHeatRange.x, -1.0, 1.0);
  vec3 c = t < 0.0 ? mix(vec3(0.93), vec3(0.13, 0.42, 0.85), -t) : mix(vec3(0.93), vec3(0.90, 0.36, 0.08), t);
  return abs(v) > uHeatRange.y ? c : mix(c, vec3(0.93), 0.65);
}
#endif

void main() {
#ifdef CUT
  if (isClipped(vWorld)) discard;
#endif
  if (uBehind && gl_FragCoord.z > texture(uOpaqueDepth, gl_FragCoord.xy / uViewport).r) discard;
  vec3 N = normalize(vNormal);
  vec3 V = uPerspective ? normalize(-vView) : vec3(0.0, 0.0, 1.0);
  vec3 base = uColor;
#ifdef HEAT
  base = heat(vHeat);
#endif
  vec3 color;
  if (!gl_FrontFacing) {
    // Inside of a surface: seen from an endoscope, in open meshes and while drilling.
    N = -N;
    color = shade(mix(base, vec3(dot(base, vec3(0.3, 0.59, 0.11))), 0.35) * 0.62, N, V, 0.0, vec4(0.4, 0.0, 1.0, 0.0));
  } else {
    color = shade(base, N, V, vCrease, uMaterial);
  }
  float rim = 1.0 - abs(dot(N, V));
  color = mix(color, vec3(dot(color, vec3(0.3, 0.59, 0.11))) * 0.75 + 0.06, uDesaturate);
  color = mix(color, uAccent, uHighlight * (0.10 + 0.75 * rim * rim * rim));
  // Glass-like shells: the silhouette stays readable at any opacity.
  float alpha = uShell ? clamp(uOpacity + (1.0 - uOpacity) * 0.45 * rim * rim * rim, 0.0, 1.0) : 1.0;
  outColor = vec4(color * alpha, alpha);
}`;

export const flatVertex = /* glsl */ `
out vec3 vWorld;
#ifdef VERTEX_COLOR
in vec3 aColor;
out vec3 vColor;
#endif
uniform float uSize;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
#ifdef VERTEX_COLOR
  vColor = aColor;
#endif
  gl_Position = projectionMatrix * viewMatrix * world;
  gl_PointSize = uSize;
}`;

export const flatFragment = /* glsl */ `
precision highp float;
${clipChunk}
uniform vec3 uColor;
uniform float uOpacity;
#ifdef VERTEX_COLOR
in vec3 vColor;
#endif
in vec3 vWorld;
out vec4 outColor;
void main() {
  if (isClipped(vWorld)) discard;
#ifdef VERTEX_COLOR
  outColor = vec4(vColor * uOpacity, uOpacity);
#else
  outColor = vec4(uColor * uOpacity, uOpacity);
#endif
}`;

/** Counts surface crossings behind the cut; no color. */
export const stencilFragment = /* glsl */ `
precision highp float;
${clipChunk}
in vec3 vWorld;
out vec4 outColor;
void main() {
  if (isClipped(vWorld)) discard;
  outColor = vec4(0.0);
}`;

/**
 * The image, and its place in the scene. `uImageLow` and `uImageHigh` are its outer faces in texture coordinates: 0 and 1,
 * except in a reduced texture, which ends elsewhere. Beyond its end the last texel counts, up to the face of the image.
 */
const imageChunk = /* glsl */ `
uniform sampler3D uImage;
uniform mat4 uImageFromWorld;
uniform vec3 uImageLow, uImageHigh;`;

/** The cut surface of a closed structure, optionally showing the image at that place. */
export const capFragment = /* glsl */ `
precision highp float;
precision highp sampler3D;
${lightingChunk}
${clipChunk}
${imageChunk}
uniform vec3 uColor, uFacing;
uniform float uOpacity, uDesaturate, uHighlight;
uniform vec3 uAccent;
uniform vec2 uImageWindow, uViewport;
uniform bool uImageOn, uBehind;
uniform float uTie;
uniform sampler2D uOpaqueDepth;
in vec3 vWorld;
out vec4 outColor;
void main() {
  if (isClipped(vWorld)) discard;
  // Cut faces of nested structures lie in the same plane: uTie says which one is on top.
  if (uBehind && gl_FragCoord.z > texture(uOpaqueDepth, gl_FragCoord.xy / uViewport).r + uTie) discard;
  vec3 color = shade(uColor, uFacing, vec3(0.0, 0.0, 1.0), 0.0, vec4(0.6, 0.0, 1.0, 0.0)) * 0.9;
  vec3 t = (uImageFromWorld * vec4(vWorld, 1.0)).xyz;
  if (uImageOn && all(greaterThanEqual(t, uImageLow)) && all(lessThanEqual(t, uImageHigh))) {
    float g = clamp((texture(uImage, t).r - uImageWindow.x) * uImageWindow.y, 0.0, 1.0);
    color = mix(vec3(g), uColor * (0.25 + 0.75 * g), 0.22);
  }
  color = mix(color, vec3(dot(color, vec3(0.3, 0.59, 0.11))) * 0.75 + 0.06, uDesaturate);
  color = mix(color, uAccent, uHighlight * 0.12);
  outColor = vec4(color * uOpacity, uOpacity);
}`;

/** A slice of the volume standing in the 3D scene. */
export const planeFragment = /* glsl */ `
precision highp float;
precision highp sampler3D;
${imageChunk}
uniform vec2 uImageWindow;
uniform vec3 uBorder;
uniform vec2 uExtent;
in vec3 vWorld;
in vec2 vPlane;
out vec4 outColor;
void main() {
  vec2 toEdge = uExtent - abs(vPlane);
  vec2 px = fwidth(vPlane);
  if (min(toEdge.x / px.x, toEdge.y / px.y) < 1.5) { outColor = vec4(uBorder, 1.0); return; }
  vec3 t = (uImageFromWorld * vec4(vWorld, 1.0)).xyz;
  if (any(lessThan(t, uImageLow)) || any(greaterThan(t, uImageHigh))) discard;
  float g = clamp((texture(uImage, t).r - uImageWindow.x) * uImageWindow.y, 0.0, 1.0);
  if (g < 0.02) discard; // air around the head must not hide what is behind the plane
  outColor = vec4(vec3(g), 1.0);
}`;
export const planeVertex = /* glsl */ `
uniform vec2 uExtent;
out vec3 vWorld;
out vec2 vPlane;
void main() {
  vPlane = position.xy * uExtent;
  vec4 world = modelMatrix * vec4(vPlane, 0.0, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

export const compositeVertex = /* glsl */ `
out vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
export const compositeFragment = /* glsl */ `
precision highp float;
uniform sampler2D uLayer;
in vec2 vUv;
out vec4 outColor;
void main() { outColor = texture(uLayer, vUv); }`;

/**
 * Adds one translucent structure to those already collected. The depth test decides per pixel
 * whether it lies in front of them or behind; the slack keeps equal depths (cut faces) together.
 */
export const collectFragment = /* glsl */ `
precision highp float;
uniform sampler2D uLayer, uDepth;
in vec2 vUv;
out vec4 outColor;
void main() {
  outColor = texture(uLayer, vUv);
  if (outColor.a <= 0.0) discard;
  gl_FragDepth = min(texture(uDepth, vUv).r + 1e-6, 1.0);
}`;

/** What the volume and the veil over a structure share: the image, how it is drawn, and where its samples lie. */
const volumeChunk = /* glsl */ `
precision highp float;
precision highp sampler3D;
${imageChunk}
uniform sampler2D uTransfer;
uniform mat4 uWorldFromClip;
uniform vec2 uRange;
uniform float uStepMm, uDensity, uJitter;
uniform int uMode; // 1: maximum intensity
uniform int uEvery; // samples from one mark to the next
${clipChunk}
in vec2 vUv;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }`;

/** In main(): the line of sight up to `depth`, and where on it, in mm, the volume begins (t0) and ends (t1). */
const sightChunk = /* glsl */ `
  vec4 a = uWorldFromClip * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
  vec4 b = uWorldFromClip * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 from = a.xyz / a.w, to = b.xyz / b.w;
  float total = distance(from, to);
  vec3 dir = (to - from) / total;
  float t0 = 0.0, t1 = total;
  for (int i = 0; i < uClipCount; i++) {
    float d = dot(uClip[i].xyz, dir), h = dot(uClip[i].xyz, from) + uClip[i].w;
    if (abs(d) < 1e-6) { if (h < 0.0) t1 = -1.0; continue; }
    float t = -h / d;
    if (d > 0.0) t0 = max(t0, t); else t1 = min(t1, t);
  }
  vec3 o = (uImageFromWorld * vec4(from, 1.0)).xyz, r = mat3(uImageFromWorld) * dir;
  vec3 inv = 1.0 / (r + vec3(equal(r, vec3(0.0))) * 1e-9);
  vec3 first = (uImageLow - o) * inv, last = (uImageHigh - o) * inv, lo = min(first, last), hi = max(first, last);
  t0 = max(t0, max(lo.x, max(lo.y, lo.z)));
  t1 = min(t1, min(hi.x, min(hi.y, hi.z)));`;

/**
 * Front-to-back ray marching with gradient shading. Beside the picture it writes how much of the light is taken away
 * up to eight marks along the line of sight: what a structure somewhere in the volume needs to know (see `veilFragment`).
 */
export const volumeFragment = /* glsl */ `
${volumeChunk}
uniform sampler2D uOpaqueDepth;
uniform vec3 uTexel;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outMarks[2];
void main() {
  float depth = texture(uOpaqueDepth, vUv).r;
${sightChunk}
  if (t1 <= t0) discard;
  vec4 sum = vec4(0.0);
  float marks[8];
  int mark = 0;
  float t = t0 + uStepMm * hash(gl_FragCoord.xy) * uJitter;
  vec3 light = normalize(-dir + vec3(0.0, 0.0, 0.35));
  for (int i = 0; i < 1400 && t < t1; i++, t += uStepMm) {
    if (mark < 8 && i == uEvery * (mark + 1)) marks[mark++] = sum.a;
    vec3 p = o + r * t;
    float v = (texture(uImage, p).r - uRange.x) * uRange.y;
    if (uMode == 1) { sum.a = max(sum.a, min(v, 1.0)); continue; }
    vec4 c = texture(uTransfer, vec2(clamp(v, 0.0, 1.0), 0.5));
    if (c.a < 0.004) continue;
    float alpha = 1.0 - pow(1.0 - c.a, uStepMm * uDensity);
    vec3 g = vec3(
      texture(uImage, p + vec3(uTexel.x, 0, 0)).r - texture(uImage, p - vec3(uTexel.x, 0, 0)).r,
      texture(uImage, p + vec3(0, uTexel.y, 0)).r - texture(uImage, p - vec3(0, uTexel.y, 0)).r,
      texture(uImage, p + vec3(0, 0, uTexel.z)).r - texture(uImage, p - vec3(0, 0, uTexel.z)).r);
    vec3 n = -(transpose(mat3(uImageFromWorld)) * (g / uTexel));
    float m = length(n);
    float lit = m > 1e-6 ? 0.35 + 0.75 * max(dot(n / m, light), 0.0) : 0.7;
    sum.rgb += (1.0 - sum.a) * alpha * c.rgb * lit;
    sum.a += (1.0 - sum.a) * alpha;
    if (sum.a > 0.985) break;
  }
  if (uMode == 1) sum.rgb = vec3(sum.a * sum.a);
  if (sum.a < 0.003) discard;
  for (; mark < 8; mark++) marks[mark] = sum.a;
  outColor = sum;
  outMarks[0] = vec4(marks[0], marks[1], marks[2], marks[3]);
  outMarks[1] = vec4(marks[4], marks[5], marks[6], marks[7]);
}`;

/**
 * Lays the volume in front of a translucent structure over it: the structure keeps what the volume lets through, and
 * takes on the light of the volume in front of it as far as it is opaque. Drawn over the whole volume, it then dims
 * only what lies behind it.
 */
export const veilFragment = /* glsl */ `
${volumeChunk}
uniform sampler2D uLayer, uDepth, uCloud, uMarks[2];
out vec4 outColor;
// What is taken away "way" mm further on, through the volume as it is at p.
// In a loop of varying length, texture() does not compile with Direct3D.
float further(float taken, vec3 p, float way) {
  float v = clamp((textureLod(uImage, p, 0.0).r - uRange.x) * uRange.y, 0.0, 1.0);
  if (uMode == 1) return max(taken, v);
  float a = textureLod(uTransfer, vec2(v, 0.5), 0.0).a;
  return a < 0.004 ? taken : 1.0 - (1.0 - taken) * pow(1.0 - a, way * uDensity);
}
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  outColor = texelFetch(uLayer, at, 0);
  vec4 cloud = texelFetch(uCloud, at, 0);
  if (outColor.a <= 0.0 || cloud.a <= 0.0) return;
  float depth = texelFetch(uDepth, at, 0).r;
  // With several samples per pixel, the depth at an outline can be that of the background: then a neighbor's counts.
  for (int i = 0; i < 9 && depth >= 1.0; i++) depth = texelFetch(uDepth, clamp(at + ivec2(i % 3, i / 3) - 1, ivec2(0), textureSize(uDepth, 0) - 1), 0).r;
${sightChunk}
  if (t1 <= t0) return;
  vec4 near = texelFetch(uMarks[0], at, 0), far = texelFetch(uMarks[1], at, 0);
  float marks[10] = float[10](0.0, near.x, near.y, near.z, near.w, far.x, far.y, far.z, far.w, cloud.a);
  // A sample stands for half a step to both sides.
  float start = t0 + uStepMm * (hash(gl_FragCoord.xy) * uJitter - 0.5), gap = uStepMm * float(uEvery);
  int mark = int(clamp((t1 - start) / gap, 0.0, 8.0));
  float since = mark == 0 ? t0 : start + gap * float(mark), way = t1 - since;
  float taken = marks[mark];
  if (marks[mark + 1] - taken < 0.02) taken = mix(taken, marks[mark + 1], min(way / gap, 1.0));
  else {
    // From the last mark on, the line of sight is followed again. Where between two samples of the volume the
    // structure lies is chance: the last step counts as the mean of four such places.
    float tail = min(way, uStepMm), rest = way - tail;
    float steps = ceil(rest / uStepMm), each = rest / max(steps, 1.0);
    for (float i = 0.5; i < steps; i++) taken = further(taken, o + r * (since + each * i), each);
    float mean = 0.0;
    for (float i = 0.5; i < 4.0; i++) mean += 0.25 * further(taken, o + r * (t1 - tail * i / 4.0), tail);
    taken = mean;
  }
  vec3 light = uMode == 1 ? vec3(taken * taken) : cloud.rgb * min(taken / cloud.a, 1.0);
  outColor.rgb = outColor.rgb * (1.0 - taken) + outColor.a * light;
}`;
