// Project an equirectangular image into the same view as the live shot and grid.
export function createFramePanorama(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl");
  if (!gl) return;
  const program = gl.createProgram()!;
  for (const [type, source] of [
    [
      gl.VERTEX_SHADER,
      `
      attribute vec2 point;
      varying vec2 screen;
      void main() {
        screen = vec2(point.x, -point.y);
        gl_Position = vec4(point, 0.0, 1.0);
      }
    `,
    ],
    [
      gl.FRAGMENT_SHADER,
      `
      precision highp float;
      varying vec2 screen;
      uniform mat3 basis;
      uniform vec2 halfFrame;
      uniform sampler2D panorama;
      void main() {
        vec3 ray = normalize(basis * vec3(screen * halfFrame, 1.0));
        float yaw = atan(ray.x, ray.z);
        float pitch = asin(clamp(ray.y, -1.0, 1.0));
        gl_FragColor = texture2D(panorama, vec2(
          yaw / 6.28318530718 + 0.5,
          pitch / 3.14159265359 + 0.5
        ));
      }
    `,
    ],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const point = gl.getAttribLocation(program, "point");
  gl.enableVertexAttribArray(point);
  gl.vertexAttribPointer(point, 2, gl.FLOAT, false, 0, 0);
  const basis = gl.getUniformLocation(program, "basis");
  const halfFrame = gl.getUniformLocation(program, "halfFrame");

  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  return {
    load(image: HTMLImageElement) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      return gl.getError() === gl.NO_ERROR;
    },
    draw(axes: readonly (readonly number[])[], focal: number) {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      gl.uniformMatrix3fv(basis, false, axes.flat());
      gl.uniform2f(halfFrame, width / (2 * focal), height / (2 * focal));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}
