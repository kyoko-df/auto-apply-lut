import { forwardRef, useEffect, useLayoutEffect, useRef } from "react";
import type { ComparisonMode } from "./ImageComparison";

export interface BakedLutTexture {
  size: number;
  /** Little-endian u16 RGB triplets, x=r / y=g / z=b texel order. */
  data: Uint16Array;
}

const VERTEX = `#version 300 es
layout(location=0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2((a_pos.x + 1.0) * 0.5, (1.0 - a_pos.y) * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// Tetrahedral interpolation matches FFmpeg's lut3d interp=tetrahedral so the
// baked grid samples evaluate the same way the export path does.
const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D u_frame;
uniform sampler3D u_lut;
uniform float u_lutSize;
uniform int u_hasLut;
uniform int u_mode;      // 0 original, 1 split, 2 graded
uniform float u_split;   // 0..1, left of the line shows the original
uniform float u_line;    // split-line half width in uv units
in vec2 v_uv;
out vec4 outColor;

vec3 grade(vec3 c) {
  vec3 pos = clamp(c, 0.0, 1.0) * (u_lutSize - 1.0);
  vec3 base = floor(pos);
  vec3 f = pos - base;
  int hi = int(u_lutSize) - 1;
  ivec3 i0 = clamp(ivec3(base), ivec3(0), ivec3(hi));
  ivec3 i1 = clamp(i0 + 1, ivec3(0), ivec3(hi));
  ivec3 lo = min(i0, i1);
  ivec3 hi3 = max(i0, i1);
  vec3 c000 = texelFetch(u_lut, ivec3(lo.x, lo.y, lo.z), 0).rgb;
  vec3 c100 = texelFetch(u_lut, ivec3(hi3.x, lo.y, lo.z), 0).rgb;
  vec3 c010 = texelFetch(u_lut, ivec3(lo.x, hi3.y, lo.z), 0).rgb;
  vec3 c001 = texelFetch(u_lut, ivec3(lo.x, lo.y, hi3.z), 0).rgb;
  vec3 c110 = texelFetch(u_lut, ivec3(hi3.x, hi3.y, lo.z), 0).rgb;
  vec3 c101 = texelFetch(u_lut, ivec3(hi3.x, lo.y, hi3.z), 0).rgb;
  vec3 c011 = texelFetch(u_lut, ivec3(lo.x, hi3.y, hi3.z), 0).rgb;
  vec3 c111 = texelFetch(u_lut, hi3, 0).rgb;
  if (f.x >= f.y) {
    if (f.y >= f.z)      return c000 + (c100 - c000) * f.x + (c110 - c100) * f.y + (c111 - c110) * f.z;
    else if (f.x >= f.z) return c000 + (c100 - c000) * f.x + (c101 - c100) * f.z + (c111 - c101) * f.y;
    else                 return c000 + (c001 - c000) * f.z + (c101 - c001) * f.x + (c111 - c101) * f.y;
  }
  if (f.x >= f.z)       return c000 + (c010 - c000) * f.y + (c110 - c010) * f.x + (c111 - c110) * f.z;
  else if (f.y >= f.z)  return c000 + (c010 - c000) * f.y + (c011 - c010) * f.z + (c111 - c011) * f.x;
  else                  return c000 + (c001 - c000) * f.z + (c011 - c001) * f.y + (c111 - c011) * f.x;
}

void main() {
  vec3 src = texture(u_frame, v_uv).rgb;
  bool graded = u_mode == 2 || (u_mode == 1 && v_uv.x >= u_split);
  vec3 rgb = (graded && u_hasLut == 1) ? grade(src) : src;
  if (u_mode == 1 && abs(v_uv.x - u_split) < u_line) {
    rgb = mix(rgb, vec3(1.0, 0.55, 0.2), 0.85);
  }
  outColor = vec4(rgb, 1.0);
}`;

interface GlHandles {
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  buffer: WebGLBuffer;
  frameTex: WebGLTexture;
  lutTex: WebGLTexture;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

function initGl(canvas: HTMLCanvasElement): GlHandles | null {
  const gl = canvas.getContext("webgl2", { premultipliedAlpha: false });
  if (!gl) return null;
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW
  );
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const frameTex = gl.createTexture();
  const lutTex = gl.createTexture();
  if (!buffer || !frameTex || !lutTex) return null;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, frameTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, lutTex);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  const uniforms: Record<string, WebGLUniformLocation | null> = {};
  for (const name of [
    "u_frame",
    "u_lut",
    "u_lutSize",
    "u_hasLut",
    "u_mode",
    "u_split",
    "u_line",
  ]) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  gl.uniform1i(uniforms.u_frame, 0);
  gl.uniform1i(uniforms.u_lut, 1);
  return { gl, program, buffer, frameTex, lutTex, uniforms };
}

const PlaybackStage = forwardRef<
  HTMLVideoElement,
  {
    mediaUrl: string;
    initialTime?: number;
    lut: BakedLutTexture | null;
    mode: ComparisonMode;
    split: number;
    playing: boolean;
    onTimeUpdate?: (seconds: number) => void;
    onEnded?: () => void;
    onError?: (message: string) => void;
  }
>(function PlaybackStage(
  { mediaUrl, initialTime = 0, lut, mode, split, playing, onTimeUpdate, onEnded, onError },
  videoRef
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const innerVideoRef = useRef<HTMLVideoElement>(null);
  const handlesRef = useRef<GlHandles | null>(null);
  const dirtyRef = useRef(true);
  const propsRef = useRef({ lut, mode, split, playing });
  propsRef.current = { lut, split, mode, playing };
  const callbacksRef = useRef({ onTimeUpdate, onEnded, onError });
  callbacksRef.current = { onTimeUpdate, onEnded, onError };

  const video = () => innerVideoRef.current;

  const fit = () => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    const element = video();
    if (!canvas || !parent || !element?.videoWidth) return;
    const scale = Math.min(
      parent.clientWidth / element.videoWidth,
      parent.clientHeight / element.videoHeight
    );
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(2, Math.round(element.videoWidth * scale));
    const height = Math.max(2, Math.round(element.videoHeight * scale));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const bw = Math.min(2560, Math.round(width * dpr));
    const bh = Math.min(2560, Math.round(height * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
      handlesRef.current?.gl.viewport(0, 0, bw, bh);
    }
  };

  const draw = () => {
    const handles = handlesRef.current;
    const element = video();
    if (!handles || !element || !propsRef.current.playing || element.readyState < 2 || element.seeking) return;
    fit();
    const { gl, uniforms } = handles;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, handles.frameTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      element
    );
    const { mode: m, split: s, lut: l } = propsRef.current;
    gl.uniform1i(
      uniforms.u_mode,
      m === "original" ? 0 : m === "split" ? 1 : 2
    );
    gl.uniform1f(uniforms.u_split, s / 100);
    gl.uniform1f(uniforms.u_line, 1.25 / gl.drawingBufferWidth);
    gl.uniform1i(uniforms.u_hasLut, l ? 1 : 0);
    if (l) gl.uniform1f(uniforms.u_lutSize, l.size);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (canvasRef.current) canvasRef.current.style.visibility = "visible";
  };

  const markDirty = () => {
    dirtyRef.current = true;
  };

  // Container resizes re-fit on the next draw; video dimensions are read there
  // so rotation-aware sizes apply once metadata is available.
  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!canvas || !parent) return;
    const observer = new ResizeObserver(markDirty);
    observer.observe(parent);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const element = video();
    if (!canvas || !element) return;
    const handles = initGl(canvas);
    if (!handles) {
      callbacksRef.current.onError?.("webgl2-unavailable");
      return;
    }
    handlesRef.current = handles;
    let rafId = 0;
    let vfcId = 0;
    let lastTime = -1;
    const useFrameCallback = typeof element.requestVideoFrameCallback === "function";
    const pump = () => {
      if (dirtyRef.current || (!useFrameCallback && element.currentTime !== lastTime)) {
        lastTime = element.currentTime;
        dirtyRef.current = false;
        draw();
      }
      rafId = requestAnimationFrame(pump);
    };
    if (useFrameCallback) {
      const onFrame = () => {
        markDirty();
        vfcId = element.requestVideoFrameCallback(onFrame);
      };
      vfcId = element.requestVideoFrameCallback(onFrame);
    }
    rafId = requestAnimationFrame(pump);
    return () => {
      cancelAnimationFrame(rafId);
      if (useFrameCallback) element.cancelVideoFrameCallback?.(vfcId);
      handlesRef.current = null;
      // StrictMode remounts reuse this canvas and its context, so release only
      // the resources; losing the context would break the next initGl.
      const { gl, program, buffer, frameTex, lutTex } = handles;
      gl.deleteTexture(frameTex);
      gl.deleteTexture(lutTex);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaUrl]);

  useLayoutEffect(() => {
    const handles = handlesRef.current;
    if (!handles || !lut) {
      markDirty();
      return;
    }
    const { gl } = handles;
    const size = lut.size;
    const rgba = new Float32Array(size * size * size * 4);
    for (let i = 0, n = size * size * size; i < n; i++) {
      rgba[i * 4] = lut.data[i * 3] / 65535;
      rgba[i * 4 + 1] = lut.data[i * 3 + 1] / 65535;
      rgba[i * 4 + 2] = lut.data[i * 3 + 2] / 65535;
      rgba[i * 4 + 3] = 1;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, handles.lutTex);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA32F,
      size,
      size,
      size,
      0,
      gl.RGBA,
      gl.FLOAT,
      rgba
    );
    markDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lut, mediaUrl]);

  useLayoutEffect(() => {
    // Keep the old canvas hidden until draw() presents the new grade.
    if (!playing && canvasRef.current) canvasRef.current.style.visibility = "hidden";
    markDirty();
  }, [mode, split, playing]);

  useEffect(() => {
    const element = video();
    if (!element || !playing) return;
    let stale = false;
    const start = () => {
      markDirty();
      element.play().catch(() => {
        if (!stale) callbacksRef.current.onError?.("play-failed");
      });
    };
    if (element.readyState >= 2) start();
    else element.addEventListener("loadeddata", start, { once: true });
    return () => {
      stale = true;
      element.removeEventListener("loadeddata", start);
      if (!element.paused) element.pause();
    };
  }, [playing, mediaUrl]);

  return (
    <div className="playback-stage">
      <video
        ref={(element) => {
          innerVideoRef.current = element;
          if (typeof videoRef === "function") videoRef(element);
          else if (videoRef) videoRef.current = element;
        }}
        className="playback-video"
        src={mediaUrl}
        crossOrigin="anonymous"
        playsInline
        preload="auto"
        onLoadedMetadata={({ currentTarget }) => {
          if (initialTime > 0) currentTarget.currentTime = initialTime;
          markDirty();
        }}
        onSeeked={() => {
          markDirty();
          const element = video();
          if (element) callbacksRef.current.onTimeUpdate?.(element.currentTime);
        }}
        onTimeUpdate={() => {
          const element = video();
          if (element) callbacksRef.current.onTimeUpdate?.(element.currentTime);
        }}
        onEnded={() => callbacksRef.current.onEnded?.()}
        onError={() => callbacksRef.current.onError?.("media-decode-failed")}
      />
      <canvas ref={canvasRef} className="playback-canvas" />
    </div>
  );
});

export default PlaybackStage;
