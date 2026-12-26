// The snow itself: one canvas of flakes. The vertex shader works out each flake's place from its own random numbers and the
// time, so a frame is one draw call and no work per flake.
//
// It runs in a worker (snow-worker.ts): drawn by the page, every frame of it made the browser go through the whole page
// for changes. Where a worker gains nothing, the page does (season.ts). So nothing here touches the page.

import { graphicsCard } from "../render/graphics-card";

/** Flakes on a full-HD window; others get as many as their area takes, up to MAX_FLAKES. */
const FLAKES = 340;
const MAX_FLAKES = 580;
/** The part of the flakes that falls over a match or the map editor: what is on the canvas has to stay easy to see. */
const IN_GAME = 0.45;
/** Without a graphics card the processor draws the snow as well: a picture this often, and none over a match or the editor. */
const SOFTWARE_FRAME_MS = 45;
/**
 * Over a page the snow moves this often at most. The nearest flake falls a pixel in that time, and the snow is all that a
 * page which only stands there costs. Over a match it moves with every picture, as the match does.
 */
const PAGE_FRAME_MS = 10.5;
/** Sharper than this nobody sees on a snowflake, and a phone's screen has three times the pixels. */
const MAX_SCALE = 2;
/** Seconds the snow takes to thicken or thin out between a page and a match. */
const EASE_S = 1.6;
/** Where the clock starts, so that the first frame already has flakes everywhere, each at its own place in its sway. */
const START_S = 40;
/** Crystal drawings side by side in the texture, and the size of one. */
const SHAPES = 4;
const SHAPE_PX = 128;

const VERTEX = `#version 300 es
in vec4 a; // place across, place down, depth (0 far, 1 near), phase
in vec4 b; // turning, shape, sway, rank
uniform vec2 size;
uniform float time, wind, scale, amount;
out float shape, soft, shade;
out vec2 turn;
const float EDGE = 36.0;
void main() {
  float z = a.z;
  vec2 room = size + 2.0 * EDGE;
  bool crystal = b.y < 1.0 && z > 0.35;
  float fall = mix(20.0, 74.0, z) * (crystal ? 0.82 : 1.0);
  float sway = sin(time * mix(0.45, 1.05, b.z) + a.w * 6.2832) * mix(5.0, 20.0, z) + sin(time * 0.27 + a.w * 23.0) * mix(3.0, 15.0, z);
  vec2 at = vec2(a.x * room.x + wind * mix(0.3, 1.0, z) + sway, a.y * room.y + time * fall);
  at = mod(at, room) - EDGE;
  gl_Position = vec4(at.x / size.x * 2.0 - 1.0, 1.0 - at.y / size.y * 2.0, 0.0, 1.0);
  gl_PointSize = (crystal ? mix(11.0, 25.0, z * z) : mix(3.0, 8.5, z * z)) * scale;
  shape = crystal ? floor(b.y * ${SHAPES}.0) : -1.0;
  // the nearest are a little out of focus
  soft = mix(0.35, 0.95, z * z);
  float spin = (b.x - 0.5) * 1.1 * time + a.w * 6.2832;
  turn = vec2(cos(spin), sin(spin));
  shade = mix(0.55, 0.94, sqrt(z)) * smoothstep(b.w, b.w + 0.08, amount * 1.08);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
in float shape, soft, shade;
in vec2 turn;
uniform sampler2D crystals;
uniform vec4 rim; // the cool edge that sets a white flake off from a light page
out vec4 colour;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float body, edge;
  if (shape < 0.0) {
    float r = length(p);
    body = 1.0 - smoothstep(0.75 - 0.6 * soft, 0.85, r);
    edge = 0.6 - 0.6 * smoothstep(0.55, 1.0, r);
  } else {
    vec2 q = vec2(p.x * turn.x - p.y * turn.y, p.x * turn.y + p.y * turn.x);
    if (dot(q, q) > 1.0) discard;
    vec2 uv = vec2((shape + 0.5 + q.x * 0.5) / ${SHAPES}.0, 0.5 + q.y * 0.5);
    body = texture(crystals, uv).a;
    edge = textureLod(crystals, uv, 3.2).a * 1.5;
  }
  float under = clamp(edge, 0.0, 1.0) * rim.a * (1.0 - body);
  colour = vec4(vec3(body) + rim.rgb * under, body + under) * shade;
}`;

/** Four snow crystals, six equal arms each, as white strokes side by side. */
function drawCrystals(): HTMLCanvasElement | OffscreenCanvas {
  const [w, h] = [SHAPE_PX * SHAPES, SHAPE_PX];
  // only a page has a document, and older browsers have nothing else
  const canvas = typeof document === "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const c = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  c.strokeStyle = "#fff";
  c.fillStyle = "#fff";
  c.lineCap = "round";
  // each arm's side branches: how far out on the arm, and how long, as parts of the arm
  const recipes: { branches: [number, number][]; core: number; tip: boolean }[] = [
    { branches: [[0.38, 0.3], [0.62, 0.24], [0.82, 0.14]], core: 0, tip: false },
    { branches: [[0.5, 0.36], [0.74, 0.2]], core: 0.24, tip: false },
    { branches: [[0.58, 0.28]], core: 0.32, tip: true },
    { branches: [[0.3, 0.18], [0.48, 0.32], [0.68, 0.26], [0.86, 0.12]], core: 0.12, tip: false },
  ];
  const arm = SHAPE_PX * 0.43;
  recipes.forEach(({ branches, core, tip }, i) => {
    c.save();
    c.translate(SHAPE_PX * (i + 0.5), SHAPE_PX / 2);
    for (let n = 0; n < 6; n++) {
      c.lineWidth = SHAPE_PX * 0.052;
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(0, -arm);
      c.stroke();
      c.lineWidth = SHAPE_PX * 0.04;
      for (const [at, length] of branches) {
        for (const side of [-1, 1]) {
          c.beginPath();
          c.moveTo(0, -arm * at);
          c.lineTo(side * arm * length * Math.sin(Math.PI / 3), -arm * (at + length * Math.cos(Math.PI / 3)));
          c.stroke();
        }
      }
      if (tip) {
        c.beginPath();
        c.arc(0, -arm * 0.97, SHAPE_PX * 0.045, 0, Math.PI * 2);
        c.fill();
      }
      if (core > 0) {
        c.beginPath();
        c.moveTo(0, -arm * core);
        c.lineTo(arm * core * Math.sin(Math.PI / 3), -arm * core * 0.5);
        c.stroke();
      }
      c.rotate(Math.PI / 3);
    }
    c.restore();
  });
  return canvas;
}

function compile(gl: WebGL2RenderingContext): WebGLProgram | null {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (shader === null) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
  console.error("The snow's shaders did not link:", gl.getProgramInfoLog(program));
  return null;
}

/** What the snow has to know about the page. */
export interface SnowState {
  /** The window, CSS px, and the screen's pixels per CSS px. */
  width: number;
  height: number;
  scale: number;
  dark: boolean;
  /** A match, practice, a replay or the map editor is on screen: less snow falls. */
  inGame: boolean;
  /** Reduced motion: the snow stands. */
  still: boolean;
  /** Nobody sees the page. */
  hidden: boolean;
}

export interface Snowfall {
  update(state: SnowState): void;
  /** The snow holds still for `ms`. */
  rest(ms: number): void;
  stop(): void;
}

/**
 * Snow on `canvas`. `shown` is told when no flake is left to see, and when there are some again; `lost` when the graphics
 * driver took the canvas away. Null where WebGL 2 cannot be had.
 */
export function startSnowfall(canvas: HTMLCanvasElement | OffscreenCanvas, state: SnowState, shown: (yes: boolean) => void, lost: () => void): Snowfall | null {
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false, stencil: false }) as WebGL2RenderingContext | null;
  if (gl === null) return null;
  const program = compile(gl);
  if (program === null) return null;
  gl.useProgram(program);
  const { software } = graphicsCard(gl);

  const seeds = new Float32Array(MAX_FLAKES * 8);
  for (let i = 0; i < MAX_FLAKES; i++) {
    const r = Math.random;
    // far flakes are many and small, near ones few; one in three of the nearer is a crystal
    seeds.set([r(), r(), r() ** 1.9, r(), r(), r() * 3, r(), r()], i * 8);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
  for (const [name, offset] of [["a", 0], ["b", 16]] as const) {
    const at = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 4, gl.FLOAT, false, 32, offset);
  }
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, drawCrystals());
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const at = (name: string): WebGLUniformLocation | null => gl.getUniformLocation(program, name);
  const [uSize, uTime, uWind, uScale, uAmount, uRim] = [at("size"), at("time"), at("wind"), at("scale"), at("amount"), at("rim")];
  let flakes = 0;
  let time = START_S;
  let wind = 0;
  const goal = (): number => (!state.inGame ? 1 : software ? 0 : IN_GAME);
  let amount = goal();
  let visible = true;
  let last = 0;
  let frame = 0;
  let restUntil = 0;
  let resting: ReturnType<typeof setTimeout> | undefined;

  const resize = (): void => {
    const { width: w, height: h } = state;
    const scale = Math.min(MAX_SCALE, state.scale);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uSize, w, h);
    gl.uniform1f(uScale, scale);
    flakes = Math.min(MAX_FLAKES, Math.round((FLAKES * w * h) / (1920 * 1080)));
  };
  const recolour = (): void => {
    if (state.dark) gl.uniform4f(uRim, 0.36, 0.5, 0.66, 0.3);
    else gl.uniform4f(uRim, 0.42, 0.58, 0.75, 0.42);
  };
  const draw = (): void => {
    gl.uniform1f(uTime, time);
    gl.uniform1f(uWind, wind);
    gl.uniform1f(uAmount, amount);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.POINTS, 0, flakes);
    if (visible === amount > 0) return;
    visible = amount > 0;
    shown(visible);
  };
  const step = (now: number): void => {
    frame = 0;
    const rest = restUntil - performance.now();
    if (rest > 0) {
      clearTimeout(resting);
      resting = setTimeout(fall, rest);
      return;
    }
    if (amount === 0 && goal() === 0) return;
    frame = requestAnimationFrame(step);
    if (now - last < (software ? SOFTWARE_FRAME_MS : state.inGame ? 0 : PAGE_FRAME_MS)) return;
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    time += dt;
    wind += dt * (13 + 11 * Math.sin(time * 0.083) + 7 * Math.sin(time * 0.21));
    const most = dt / EASE_S;
    amount += Math.max(-most, Math.min(most, goal() - amount));
    draw();
  };
  const fall = (): void => {
    if (frame !== 0 || state.still || state.hidden) return;
    last = performance.now();
    frame = requestAnimationFrame(step);
  };
  const stop = (): void => {
    cancelAnimationFrame(frame);
    clearTimeout(resting);
    frame = 0;
  };
  const stand = (): void => {
    stop();
    amount = goal();
    draw();
  };
  canvas.addEventListener("webglcontextlost", () => {
    stop();
    lost();
  });
  resize();
  recolour();
  stand();
  fall();
  return {
    update(next) {
      const was = state;
      state = next;
      if (was.width !== next.width || was.height !== next.height || was.scale !== next.scale) resize();
      if (was.dark !== next.dark) recolour();
      if (next.still) stand();
      else if (next.hidden) stop();
      else {
        // a resized canvas is empty until the next picture
        draw();
        fall();
      }
    },
    rest(ms) {
      restUntil = performance.now() + ms;
    },
    stop() {
      stop();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
