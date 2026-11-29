// ReNet's transparent fluid-grid effect, adapted from the Trae.cn hero effect.

class HeroFluidGrid {
  constructor(container) {
    this.container = container;
    this.options = {
      speed: 0.20,
      density: 0.6,
      frequency: 3.5,
      pixelSize: 5.5,
      pixelGap: 2.2,
      threshold: 0.85,
      greenRatio: 0.56,
      tileAlpha: 0.85,
      mouseRadius: 0.35,
      mouseStrength: 0.9,
      mouseEase: 0.12
    };
    this.setPalette([0.18, 0.56, 0.66], [0.45, 0.72, 0.74]);

    this.mouse = { x: 0.5, y: 0.5 };
    this.targetMouse = { x: 0.5, y: 0.5 };
    this.rafId = null;
    this.elapsed = 0;
    this.lastFrame = 0;
    this.enabled = false;
    this.animate = this.animate.bind(this);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'hero-fluid-canvas';
    this.gl = this.canvas.getContext('webgl', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      powerPreference: 'low-power'
    });
    if (!this.gl) return;
    this._initProgram();
    if (!this.program) return;
    this._initBuffers();
    container.appendChild(this.canvas);
    this._onResize();
    container.parentElement.addEventListener('pointermove', event => this._onMouseMove(event), { passive: true });
    container.parentElement.addEventListener('pointerleave', () => {
      this.targetMouse.x = 0.5;
      this.targetMouse.y = 0.5;
    }, { passive: true });
    this.resizeObserver = new ResizeObserver(() => {
      if (this.enabled) {
        this._onResize();
        if (!this.motion) this.draw();
      }
    });
    this.resizeObserver.observe(container);
    this.canvas.addEventListener('webglcontextlost', () => {
      this.setEnabled(false);
      this.resizeObserver.disconnect();
      this.canvas.remove();
      this.program = null;
    });
  }

  _initProgram() {
    const gl = this.gl;

    const vsSource = `
      attribute vec2 aPosition;
      varying vec2 vUv;
      void main() {
        vUv = aPosition * 0.5 + 0.5;
        gl_Position = vec4(aPosition, 0.0, 1.0);
      }
    `;

    const fsSource = `
      precision highp float;

      uniform float uTime;
      uniform vec2 uResolution;
      uniform float uSpeed;
      uniform float uDensity;
      uniform float uFrequency;
      uniform vec3 uColor1;
      uniform vec3 uColor2;
      uniform vec2 uMouse;
      uniform float uMouseRadius;
      uniform float uMouseStrength;

      uniform float uPixelSize;
      uniform float uPixelGap;
      uniform float uThreshold;
      uniform float uGreenRatio;
      uniform float uTileAlpha;

      varying vec2 vUv;

      vec2 hash(vec2 p) {
        p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
        return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
      }

      float noise(vec2 p) {
        const float K1 = 0.366025404;
        const float K2 = 0.211324865;

        vec2 i = floor(p + (p.x + p.y) * K1);
        vec2 a = p - i + (i.x + i.y) * K2;
        vec2 o = (a.x > a.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
        vec2 b = a - o + K2;
        vec2 c = a - 1.0 + 2.0 * K2;

        vec3 h = max(0.5 - vec3(dot(a, a), dot(b, b), dot(c, c)), 0.0);
        vec3 n = h * h * h * h * vec3(dot(a, hash(i + 0.0)), dot(b, hash(i + o)), dot(c, hash(i + 1.0)));

        return dot(n, vec3(70.0));
      }

      float fbm(vec2 p) {
        float value = 0.0;
        float amplitude = 0.5;
        float frequency = 1.0;

        for (int i = 0; i < 3; i++) {
          value += amplitude * noise(p * frequency);
          frequency *= 2.0;
          amplitude *= 0.5;
        }

        return value * 0.5 + 0.5;
      }

      vec2 computeFluidFlow(vec2 uv, float time, float speed, float density, float frequency) {
        vec2 q = vec2(
          fbm(uv * density + vec2(0.0, 0.2 * time * speed)),
          fbm(uv * density + vec2(1.2, -0.3 * time * speed))
        );

        vec2 flowVector = vec2(q.x * 0.3, q.y * 0.7) * 2.0;
        flowVector.x *= 0.5;
        flowVector.y *= 1.5;

        return flowVector;
      }

      float random(vec2 st) {
        return fract(sin(dot(st.xy, vec2(12.9898, 78.233))) * 43758.5453123);
      }

      float sampleFluidBrightness(vec2 uv, float time) {
        float t = time * uSpeed;
        vec2 q = vec2(
          fbm(uv * uDensity + vec2(0.0, 0.2 * t)),
          fbm(uv * uDensity + vec2(1.2, -0.3 * t))
        );
        float noiseVal = fbm(uv * uDensity + q * uFrequency);
        return mix(0.68, 0.92, noiseVal);
      }

      void main() {
        vec2 pixelCoord = vUv * uResolution;
        float totalSize = uPixelSize + uPixelGap;

        vec2 blockId = floor(pixelCoord / totalSize);
        vec2 blockCenterUV = (blockId * totalSize + vec2(uPixelSize / 2.0)) / uResolution;

        vec2 flow = computeFluidFlow(blockCenterUV, uTime, 0.15, 1.5, 2.5) * 35.0;

        vec2 blockPos = blockId * totalSize;
        vec2 posInBlock = pixelCoord - blockPos;

        // Gap check: if in the gap between tiles, completely transparent!
        if (posInBlock.x > uPixelSize || posInBlock.y > uPixelSize) {
          gl_FragColor = vec4(0.0, 0.0, 0.0, 0.0);
          return;
        }

        vec2 offsetBlockPos = blockPos - flow;
        vec2 offsetBlockCenter = offsetBlockPos + vec2(uPixelSize / 2.0);
        vec2 blockUv = offsetBlockCenter / uResolution;

        float brightness = sampleFluidBrightness(blockUv, uTime);

        float rand = random(blockId);
        float dynamicThreshold = uThreshold - 0.08 * rand;

        float dist = distance(blockCenterUV, uMouse);
        float mouseFactor = (1.0 - smoothstep(0.0, uMouseRadius, dist)) * uMouseStrength;

        // Subtle soft vignette: tiles gently fade toward the card edges
        vec2 centerOffset = abs(vUv - 0.5) * 2.0;
        float vignette = 1.0 - smoothstep(0.7, 1.05, length(centerOffset));

        // Threshold activation
        if (brightness > dynamicThreshold) {
          vec3 tileColor;
          if (rand < uGreenRatio) {
            tileColor = uColor1;
            if (mouseFactor > 0.0) {
              tileColor = mix(tileColor, uColor2, clamp(mouseFactor, 0.0, 1.0));
            }
          } else {
            tileColor = uColor2;
            if (mouseFactor > 0.0) {
              tileColor = mix(tileColor, uColor1, clamp(mouseFactor, 0.0, 1.0));
            }
          }

          // Gentle Alpha blending
          float alpha = uTileAlpha * vignette;
          gl_FragColor = vec4(tileColor, alpha);
        } else {
          // Inactive tiles are transparent
          gl_FragColor = vec4(0.0, 0.0, 0.0, 0.0);
        }
      }
    `;

    const vs = this._compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSource);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return;
    }

    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('HeroFluidGrid Shader link error:', gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return;
    }

    this.program = program;
    gl.useProgram(program);

    this.uniforms = {
      uTime: gl.getUniformLocation(program, 'uTime'),
      uResolution: gl.getUniformLocation(program, 'uResolution'),
      uSpeed: gl.getUniformLocation(program, 'uSpeed'),
      uDensity: gl.getUniformLocation(program, 'uDensity'),
      uFrequency: gl.getUniformLocation(program, 'uFrequency'),
      uColor1: gl.getUniformLocation(program, 'uColor1'),
      uColor2: gl.getUniformLocation(program, 'uColor2'),
      uMouse: gl.getUniformLocation(program, 'uMouse'),
      uMouseRadius: gl.getUniformLocation(program, 'uMouseRadius'),
      uMouseStrength: gl.getUniformLocation(program, 'uMouseStrength'),
      uPixelSize: gl.getUniformLocation(program, 'uPixelSize'),
      uPixelGap: gl.getUniformLocation(program, 'uPixelGap'),
      uThreshold: gl.getUniformLocation(program, 'uThreshold'),
      uGreenRatio: gl.getUniformLocation(program, 'uGreenRatio'),
      uTileAlpha: gl.getUniformLocation(program, 'uTileAlpha')
    };
  }

  _compileShader(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.warn('HeroFluidGrid compile error:', gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  _initBuffers() {
    const gl = this.gl;
    const vertices = new Float32Array([
      -1.0, -1.0,
       1.0, -1.0,
      -1.0,  1.0,
       1.0,  1.0
    ]);

    this.vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    const aPosition = gl.getAttribLocation(this.program, 'aPosition');
    gl.enableVertexAttribArray(aPosition);
    gl.vertexAttribPointer(aPosition, 2, gl.FLOAT, false, 0, 0);
  }

  _onMouseMove(e) {
    if (!this.enabled || !this.motion) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = 1.0 - (e.clientY - rect.top) / rect.height;

    this.targetMouse.x = Math.max(0.0, Math.min(1.0, x));
    this.targetMouse.y = Math.max(0.0, Math.min(1.0, y));

  }

  _onResize() {
    if (!this.canvas || !this.gl) return;
    const rect = this.container.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 1.25);
    const w = Math.max(1, Math.floor(rect.width * this.dpr));
    const h = Math.max(1, Math.floor(rect.height * this.dpr));

    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
  }

  setPalette(color1, color2) {
    this.targetColor1 = color1;
    this.targetColor2 = color2;
    this.currentColor1 ??= [...color1];
    this.currentColor2 ??= [...color2];
  }

  setEnabled(enabled, motion = false) {
    const resumed = enabled && !this.enabled;
    this.enabled = enabled;
    this.motion = motion;
    if (!enabled || !motion) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.lastFrame = 0;
    }
    if (!enabled || !this.program) return;
    this._onResize();
    if (resumed || !motion) {
      this.currentColor1 = [...this.targetColor1];
      this.currentColor2 = [...this.targetColor2];
      this.draw();
    }
    if (motion && this.rafId === null) {
      this.rafId = requestAnimationFrame(this.animate);
    }
  }

  animate(now) {
    if (!this.enabled || !this.motion || !this.program) return;
    if (!this.lastFrame || now - this.lastFrame >= 32) {
      if (this.lastFrame) this.elapsed += Math.min(now - this.lastFrame, 85);
      this.lastFrame = now;
      for (let i = 0; i < 3; i++) {
        this.currentColor1[i] += (this.targetColor1[i] - this.currentColor1[i]) * 0.12;
        this.currentColor2[i] += (this.targetColor2[i] - this.currentColor2[i]) * 0.12;
      }
      this.mouse.x += (this.targetMouse.x - this.mouse.x) * this.options.mouseEase;
      this.mouse.y += (this.targetMouse.y - this.mouse.y) * this.options.mouseEase;
      this.draw();
    }
    this.rafId = requestAnimationFrame(this.animate);
  }

  draw() {
    const gl = this.gl;
    const opt = this.options;
    gl.useProgram(this.program);
    gl.uniform1f(this.uniforms.uTime, this.elapsed * 0.001);
    gl.uniform2f(this.uniforms.uResolution, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.uniforms.uSpeed, opt.speed);
    gl.uniform1f(this.uniforms.uDensity, opt.density);
    gl.uniform1f(this.uniforms.uFrequency, opt.frequency);
    gl.uniform3fv(this.uniforms.uColor1, this.currentColor1);
    gl.uniform3fv(this.uniforms.uColor2, this.currentColor2);

    gl.uniform2f(this.uniforms.uMouse, this.mouse.x, this.mouse.y);
    gl.uniform1f(this.uniforms.uMouseRadius, opt.mouseRadius);
    gl.uniform1f(this.uniforms.uMouseStrength, opt.mouseStrength);

    gl.uniform1f(this.uniforms.uPixelSize, opt.pixelSize * this.dpr);
    gl.uniform1f(this.uniforms.uPixelGap, opt.pixelGap * this.dpr);
    gl.uniform1f(this.uniforms.uThreshold, opt.threshold);
    gl.uniform1f(this.uniforms.uGreenRatio, opt.greenRatio);
    gl.uniform1f(this.uniforms.uTileAlpha, opt.tileAlpha);

    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  }
}
