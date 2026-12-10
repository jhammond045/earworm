// The Klont: a circle displaced by noise. Spike height follows Bright and Grit,
// the wobble follows Motion, the halo follows Space, and the grain follows noise mix.
// The same numbers are the live macros when the engine is running.

const VERT = `#version 300 es
layout(location=0) in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision mediump float;
uniform vec2 u_res;
uniform float u_time;
uniform float u_bright;
uniform float u_grit;
uniform float u_motion;
uniform float u_space;
uniform float u_noise;
uniform vec3 u_body;
uniform vec3 u_halo;
out vec4 o;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float a = hash(i), b = hash(i + vec2(1.0, 0.0)), c = hash(i + vec2(0.0, 1.0)), d = hash(i + vec2(1.0, 1.0));
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
void main() {
  vec2 uv = (gl_FragCoord.xy / u_res) * 2.0 - 1.0;
  uv.x *= u_res.x / max(1.0, u_res.y);
  float wob = u_motion * 0.18 * sin(u_time * (0.5 + u_motion * 2.5));
  vec2 p = uv + vec2(wob, 0.0);
  float n = noise(p * (3.0 + u_grit * 5.0) + u_time * 0.15);
  n += 0.5 * noise(p * 6.0 + 4.0);
  n += 0.25 * noise(p * 12.0);
  float spike = 0.06 + u_bright * 0.22 + u_grit * 0.16;
  float edge = 0.52 + spike * (n - 0.5);
  float d = length(p);
  float body = smoothstep(edge, edge - 0.04, d);
  float halo = (0.14 + u_space * 0.42) * (1.0 - smoothstep(edge - 0.02, edge + 0.26 + u_space * 0.42, d));
  float grain = (hash(gl_FragCoord.xy + u_time) - 0.5) * u_noise * 0.35;
  // Clean premultiplied alpha using theme tokens: pure halo hue without darkening into grey on light backgrounds.
  float ha = clamp(halo * (1.0 - body), 0.0, 1.0);
  float a = clamp(body + ha, 0.0, 1.0);
  vec3 base = (u_body * body + u_halo * ha) / max(a, 0.001);
  vec3 rgb = clamp(base + grain * body, 0.0, 1.0);
  o = vec4(rgb * a, a);
}`;

export interface KlontDrive {
  bright: number;
  grit: number;
  motion: number;
  space: number;
  noise: number;
}

function shader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { gl.deleteShader(sh); return null; }
  return sh;
}

function parseHex(css: string, fallback: [number, number, number]): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(css.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export class KlontGlyph {
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private locs: {
    res: WebGLUniformLocation | null;
    time: WebGLUniformLocation | null;
    bright: WebGLUniformLocation | null;
    grit: WebGLUniformLocation | null;
    motion: WebGLUniformLocation | null;
    space: WebGLUniformLocation | null;
    noise: WebGLUniformLocation | null;
    body: WebGLUniformLocation | null;
    halo: WebGLUniformLocation | null;
  } | null = null;
  private bodyColor: [number, number, number] = [0.94, 0.70, 0.16];
  private haloColor: [number, number, number] = [0.62, 0.76, 1.0];
  private lastStatic = '';
  private readonly start = performance.now();
  readonly ok: boolean;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true });
    this.gl = gl;
    if (!gl) { this.ok = false; return; }
    const prog = gl.createProgram();
    const vs = shader(gl, gl.VERTEX_SHADER, VERT);
    const fs = shader(gl, gl.FRAGMENT_SHADER, FRAG);
    if (!prog || !vs || !fs) { this.ok = false; return; }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { this.ok = false; return; }
    this.prog = prog;
    this.locs = {
      res: gl.getUniformLocation(prog, 'u_res'),
      time: gl.getUniformLocation(prog, 'u_time'),
      bright: gl.getUniformLocation(prog, 'u_bright'),
      grit: gl.getUniformLocation(prog, 'u_grit'),
      motion: gl.getUniformLocation(prog, 'u_motion'),
      space: gl.getUniformLocation(prog, 'u_space'),
      noise: gl.getUniformLocation(prog, 'u_noise'),
      body: gl.getUniformLocation(prog, 'u_body'),
      halo: gl.getUniformLocation(prog, 'u_halo'),
    };
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.retheme();
    this.ok = true;
  }

  /** Re-read body and halo colors from the active theme's CSS tokens. */
  retheme(): void {
    const css = getComputedStyle(document.documentElement);
    this.bodyColor = parseHex(css.getPropertyValue('--accent'), [0.94, 0.70, 0.16]);
    this.haloColor = parseHex(css.getPropertyValue('--signal'), [0.62, 0.76, 1.0]);
    this.lastStatic = '';
  }

  draw(v: KlontDrive, reduceMotion: boolean): void {
    const gl = this.gl;
    const prog = this.prog;
    const locs = this.locs;
    if (!gl || !prog || !locs) return;
    // Skip rendering while hidden (phones, short screens).
    if (this.canvas.clientWidth === 0 || this.canvas.clientHeight === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (reduceMotion) {
      const sig = `${w}x${h}|${v.bright.toFixed(3)}|${v.grit.toFixed(3)}|${v.motion.toFixed(3)}|${v.space.toFixed(3)}|${v.noise.toFixed(3)}|${this.bodyColor.join(',')}`;
      if (sig === this.lastStatic) return;
      this.lastStatic = sig;
    } else {
      this.lastStatic = '';
    }
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.useProgram(prog);
    gl.uniform2f(locs.res, w, h);
    gl.uniform1f(locs.time, reduceMotion ? 0 : (performance.now() - this.start) / 1000);
    gl.uniform1f(locs.bright, v.bright);
    gl.uniform1f(locs.grit, v.grit);
    gl.uniform1f(locs.motion, v.motion);
    gl.uniform1f(locs.space, v.space);
    gl.uniform1f(locs.noise, v.noise);
    gl.uniform3f(locs.body, this.bodyColor[0], this.bodyColor[1], this.bodyColor[2]);
    gl.uniform3f(locs.halo, this.haloColor[0], this.haloColor[1], this.haloColor[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
