// What draws WebGL in this browser: a graphics card, or the processor in its place.

const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;

export function graphicsCard(gl: WebGL2RenderingContext): { name: string; software: boolean } {
  let name = String(gl.getParameter(gl.RENDERER));
  // Chromium and Safari name themselves there and the card in the extension, which Firefox warns about in the console
  if (/^WebKit/.test(name)) {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (info) name = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  }
  return { name, software: SOFTWARE.test(name) };
}
