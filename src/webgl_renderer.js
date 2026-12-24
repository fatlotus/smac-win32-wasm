/**
 * WebGL2 / WebGL1 GPU-Palettized (8-bit indexed + 256x1 RGBA LUT) & Truecolor Presenter.
 */

const VS_WEBGL2 = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = vec2((pos.x + 1.0) * 0.5, 1.0 - (pos.y + 1.0) * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const FS_WEBGL2 = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_fb;
uniform sampler2D u_pal;
uniform int u_mode; // 0 = 8-bit palettized, 1 = 32-bit BGRA
uniform int u_sharp; // 1 = sharp-bilinear in palette RGB space when upscaling
uniform float u_scanlines;
uniform vec2 u_res;
uniform vec2 u_outRes;
out vec4 fragColor;

vec3 samplePixel(vec2 texelCenter) {
  vec2 uv = clamp(texelCenter, vec2(0.5), u_res - vec2(0.5)) / u_res;
  if (u_mode == 0) {
    float idx = texture(u_fb, uv).r;
    float palU = (idx * 255.0 + 0.5) / 256.0;
    return texture(u_pal, vec2(palU, 0.5)).rgb;
  }
  vec4 bgra = texture(u_fb, uv);
  return vec3(bgra.b, bgra.g, bgra.r);
}

void main() {
  vec3 rgb;
  if (u_sharp == 1 && (abs(u_outRes.x - u_res.x) > 0.5 || abs(u_outRes.y - u_res.y) > 0.5)) {
    vec2 p = v_uv * u_res;
    vec2 i = floor(p - 0.5) + 0.5;
    vec2 f = p - i;
    vec2 s = max(u_outRes / u_res, vec2(1.0));
    vec2 w = clamp((f - 0.5) * s + 0.5, 0.0, 1.0);
    vec3 c00 = samplePixel(i);
    vec3 c10 = samplePixel(i + vec2(1.0, 0.0));
    vec3 c01 = samplePixel(i + vec2(0.0, 1.0));
    vec3 c11 = samplePixel(i + vec2(1.0, 1.0));
    rgb = mix(mix(c00, c10, w.x), mix(c01, c11, w.x), w.y);
  } else if (u_mode == 0) {
    float idx = texture(u_fb, v_uv).r;
    float palU = (idx * 255.0 + 0.5) / 256.0;
    rgb = texture(u_pal, vec2(palU, 0.5)).rgb;
  } else {
    vec4 bgra = texture(u_fb, v_uv);
    rgb = vec3(bgra.b, bgra.g, bgra.r);
  }
  if (u_scanlines > 0.001) {
    float row = sin(v_uv.y * u_res.y * 3.14159265 * 2.0);
    rgb *= 1.0 - u_scanlines * 0.14 * (0.5 - 0.5 * row);
  }
  fragColor = vec4(rgb, 1.0);
}`;

const VS_WEBGL1 = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2((a_pos.x + 1.0) * 0.5, 1.0 - (a_pos.y + 1.0) * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS_WEBGL1 = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_fb;
uniform sampler2D u_pal;
uniform int u_mode;
uniform int u_sharp;
uniform float u_scanlines;
uniform vec2 u_res;
uniform vec2 u_outRes;

vec3 samplePixel(vec2 texelCenter) {
  vec2 uv = clamp(texelCenter, vec2(0.5), u_res - vec2(0.5)) / u_res;
  if (u_mode == 0) {
    float idx = texture2D(u_fb, uv).r;
    float palU = (idx * 255.0 + 0.5) / 256.0;
    return texture2D(u_pal, vec2(palU, 0.5)).rgb;
  }
  vec4 bgra = texture2D(u_fb, uv);
  return vec3(bgra.b, bgra.g, bgra.r);
}

void main() {
  vec3 rgb;
  if (u_sharp == 1 && (abs(u_outRes.x - u_res.x) > 0.5 || abs(u_outRes.y - u_res.y) > 0.5)) {
    vec2 p = v_uv * u_res;
    vec2 i = floor(p - 0.5) + 0.5;
    vec2 f = p - i;
    vec2 s = max(u_outRes / u_res, vec2(1.0));
    vec2 w = clamp((f - 0.5) * s + 0.5, 0.0, 1.0);
    vec3 c00 = samplePixel(i);
    vec3 c10 = samplePixel(i + vec2(1.0, 0.0));
    vec3 c01 = samplePixel(i + vec2(0.0, 1.0));
    vec3 c11 = samplePixel(i + vec2(1.0, 1.0));
    rgb = mix(mix(c00, c10, w.x), mix(c01, c11, w.x), w.y);
  } else if (u_mode == 0) {
    float idx = texture2D(u_fb, v_uv).r;
    float palU = (idx * 255.0 + 0.5) / 256.0;
    rgb = texture2D(u_pal, vec2(palU, 0.5)).rgb;
  } else {
    vec4 bgra = texture2D(u_fb, v_uv);
    rgb = vec3(bgra.b, bgra.g, bgra.r);
  }
  if (u_scanlines > 0.001) {
    float row = sin(v_uv.y * u_res.y * 3.14159265 * 2.0);
    rgb *= 1.0 - u_scanlines * 0.14 * (0.5 - 0.5 * row);
  }
  gl_FragColor = vec4(rgb, 1.0);
}`;

const VS_PASS1_WEBGL2 = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = vec2((pos.x + 1.0) * 0.5, (pos.y + 1.0) * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const FS_PAL_RESOLVE_WEBGL2 = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_fb;
uniform sampler2D u_pal;
uniform int u_mode; // 0 = 8-bit palettized, 1 = 32-bit BGRA
out vec4 fragColor;

void main() {
  if (u_mode == 0) {
    float idx = texture(u_fb, v_uv).r;
    float palU = (idx * 255.0 + 0.5) / 256.0;
    fragColor = vec4(texture(u_pal, vec2(palU, 0.5)).rgb, 1.0);
  } else {
    vec4 bgra = texture(u_fb, v_uv);
    fragColor = vec4(bgra.b, bgra.g, bgra.r, 1.0);
  }
}`;

const FS_PRESENT_WEBGL2 = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_rgb;
uniform int u_sharp;
uniform float u_scanlines;
uniform vec2 u_res;
uniform vec2 u_outRes;
out vec4 fragColor;

void main() {
  vec2 uv = v_uv;
  if (u_sharp == 1 && (abs(u_outRes.x - u_res.x) > 0.5 || abs(u_outRes.y - u_res.y) > 0.5)) {
    vec2 p = v_uv * u_res;
    vec2 i = floor(p - 0.5) + 0.5;
    vec2 f = p - i;
    vec2 s = max(u_outRes / u_res, vec2(1.0));
    vec2 w = clamp((f - 0.5) * s + 0.5, 0.0, 1.0);
    uv = (i + w) / u_res;
  }
  vec3 rgb = texture(u_rgb, uv).rgb;
  if (u_scanlines > 0.001) {
    float row = sin(v_uv.y * u_res.y * 3.14159265 * 2.0);
    rgb *= 1.0 - u_scanlines * 0.14 * (0.5 - 0.5 * row);
  }
  fragColor = vec4(rgb, 1.0);
}`;

export class WebGLPresenter {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.preserveDrawingBuffer = options.preserveDrawingBuffer !== false;
    this.isWebGL2 = false;
    this.useTwoPass = false;
    this.gl = null;
    this.nearest = true;
    this.scanlines = 0.0;
    this.fbWidth = 0;
    this.fbHeight = 0;
    this.fbBpp = 0;
    this.rgbWidth = 0;
    this.rgbHeight = 0;
    this.rgbTex = null;
    this.rgbFbo = null;
    this.rowScratch = null;
    this._initGL();
  }

  _compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(`Shader compile error: ${gl.getShaderInfoLog(sh)}`);
    }
    return sh;
  }

  _linkProgram(gl, vsSrc, fsSrc) {
    const vs = this._compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = this._compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    return prog;
  }

  _initGL() {
    const ctxOpts = {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: this.preserveDrawingBuffer,
    };
    let gl = this.canvas.getContext('webgl2', ctxOpts);
    if (gl) {
      this.isWebGL2 = true;
    } else {
      gl = this.canvas.getContext('webgl', ctxOpts);
      this.isWebGL2 = false;
    }
    if (!gl) {
      throw new Error('WebGL context unavailable in this browser.');
    }
    this.gl = gl;

    const prog = this._linkProgram(gl, this.isWebGL2 ? VS_WEBGL2 : VS_WEBGL1, this.isWebGL2 ? FS_WEBGL2 : FS_WEBGL1);
    this.prog = prog;

    if (this.isWebGL2) {
      this.vao = gl.createVertexArray();
    } else {
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      this.vbo = buf;
      this.aPos = gl.getAttribLocation(prog, 'a_pos');
    }

    this.uFb = gl.getUniformLocation(prog, 'u_fb');
    this.uPal = gl.getUniformLocation(prog, 'u_pal');
    this.uMode = gl.getUniformLocation(prog, 'u_mode');
    this.uSharp = gl.getUniformLocation(prog, 'u_sharp');
    this.uScanlines = gl.getUniformLocation(prog, 'u_scanlines');
    this.uRes = gl.getUniformLocation(prog, 'u_res');
    this.uOutRes = gl.getUniformLocation(prog, 'u_outRes');

    gl.useProgram(prog);
    gl.uniform1i(this.uFb, 0);
    gl.uniform1i(this.uPal, 1);

    this.fbTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    this.palTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.palTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(256 * 4));

    if (this.isWebGL2) {
      try {
        this.pass1Prog = this._linkProgram(gl, VS_PASS1_WEBGL2, FS_PAL_RESOLVE_WEBGL2);
        this.p1uFb = gl.getUniformLocation(this.pass1Prog, 'u_fb');
        this.p1uPal = gl.getUniformLocation(this.pass1Prog, 'u_pal');
        this.p1uMode = gl.getUniformLocation(this.pass1Prog, 'u_mode');
        gl.useProgram(this.pass1Prog);
        gl.uniform1i(this.p1uFb, 0);
        gl.uniform1i(this.p1uPal, 1);

        this.pass2Prog = this._linkProgram(gl, VS_WEBGL2, FS_PRESENT_WEBGL2);
        this.p2uRgb = gl.getUniformLocation(this.pass2Prog, 'u_rgb');
        this.p2uSharp = gl.getUniformLocation(this.pass2Prog, 'u_sharp');
        this.p2uScanlines = gl.getUniformLocation(this.pass2Prog, 'u_scanlines');
        this.p2uRes = gl.getUniformLocation(this.pass2Prog, 'u_res');
        this.p2uOutRes = gl.getUniformLocation(this.pass2Prog, 'u_outRes');
        gl.useProgram(this.pass2Prog);
        gl.uniform1i(this.p2uRgb, 0);

        this.rgbTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.rgbTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        this.rgbFbo = gl.createFramebuffer();
        this.useTwoPass = true;
      } catch {
        this.useTwoPass = false;
      }
    }
  }

  _ensureRgbFbo(width, height) {
    if (!this.useTwoPass) return false;
    if (this.rgbWidth === width && this.rgbHeight === height) return true;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.rgbTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.rgbFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.rgbTex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      this.useTwoPass = false;
      return false;
    }
    this.rgbWidth = width;
    this.rgbHeight = height;
    return true;
  }

  _runPass1() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.rgbFbo);
    gl.viewport(0, 0, this.fbWidth, this.fbHeight);
    gl.useProgram(this.pass1Prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.palTex);
    gl.uniform1i(this.p1uMode, this.fbBpp === 32 ? 1 : 0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  setFilter(nearest) {
    this.nearest = nearest;
    if (this.useTwoPass) return;
    const gl = this.gl;
    const f = nearest ? gl.NEAREST : gl.LINEAR;
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
  }

  setScanlines(amount) {
    this.scanlines = amount;
  }

  present(wasmMemU8, frame) {
    const gl = this.gl;
    const { fbPtr, width, height, bpp, pitch, paletteRGBA, paletteDirty } = frame;
    if (!fbPtr || width <= 0 || height <= 0) return;

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    if (paletteDirty && paletteRGBA) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.palTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, paletteRGBA);
    }

    const bytesPerPx = bpp === 32 ? 4 : 1;
    const rowBytes = width * bytesPerPx;
    let pixels;
    if (pitch === rowBytes) {
      pixels = wasmMemU8.subarray(fbPtr, fbPtr + rowBytes * height);
    } else {
      if (!this.rowScratch || this.rowScratch.length < rowBytes * height) {
        this.rowScratch = new Uint8Array(rowBytes * height);
      }
      for (let y = 0; y < height; y++) {
        this.rowScratch.set(
          wasmMemU8.subarray(fbPtr + y * pitch, fbPtr + y * pitch + rowBytes),
          y * rowBytes,
        );
      }
      pixels = this.rowScratch.subarray(0, rowBytes * height);
    }

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, frame.topDown === false);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);

    const internalFmt = bpp === 32 ? gl.RGBA : this.isWebGL2 ? gl.R8 : gl.LUMINANCE;
    const fmt = bpp === 32 ? gl.RGBA : this.isWebGL2 ? gl.RED : gl.LUMINANCE;

    if (this.fbWidth !== width || this.fbHeight !== height || this.fbBpp !== bpp) {
      this.fbWidth = width;
      this.fbHeight = height;
      this.fbBpp = bpp;
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, width, height, 0, fmt, gl.UNSIGNED_BYTE, pixels);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, fmt, gl.UNSIGNED_BYTE, pixels);
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    if (this.useTwoPass && this._ensureRgbFbo(width, height)) {
      this._runPass1();
    }

    this.draw();
  }

  draw() {
    const gl = this.gl;
    if (!this.fbWidth || !this.fbHeight) return;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);

    if (this.useTwoPass && this.rgbWidth === this.fbWidth && this.rgbHeight === this.fbHeight) {
      gl.useProgram(this.pass2Prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.rgbTex);
      gl.uniform1i(this.p2uSharp, this.nearest ? 1 : 0);
      gl.uniform1f(this.p2uScanlines, this.scanlines);
      gl.uniform2f(this.p2uRes, this.fbWidth, this.fbHeight);
      gl.uniform2f(this.p2uOutRes, this.canvas.width, this.canvas.height);
      gl.bindVertexArray(this.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return;
    }

    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fbTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.palTex);
    gl.uniform1i(this.uFb, 0);
    gl.uniform1i(this.uPal, 1);
    gl.uniform1i(this.uMode, this.fbBpp === 32 ? 1 : 0);
    gl.uniform1i(this.uSharp, this.nearest ? 1 : 0);
    gl.uniform1f(this.uScanlines, this.scanlines);
    gl.uniform2f(this.uRes, this.fbWidth, this.fbHeight);
    gl.uniform2f(this.uOutRes, this.canvas.width, this.canvas.height);

    if (this.isWebGL2) {
      gl.bindVertexArray(this.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.enableVertexAttribArray(this.aPos);
      gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }
}
