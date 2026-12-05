// Camera barcode scanning.
//
// Uses the browser's BarcodeDetector where it exists (Chrome on Android, desktop Chrome).
// Safari on iPhone has none, so there the bundled zxing-wasm decoder (vendor/zxing-wasm)
// is loaded on first use. Only the decoded number leaves this module.

import { validBarcode } from './products.js';

const FORMATS_NATIVE = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
const FORMATS_ZXING = ['EAN13', 'EAN8', 'UPCA', 'UPCE'];

let zxingReady = null;
function loadZXing() {
  if (!zxingReady) {
    zxingReady = new Promise((resolve, reject) => {
      if (window.ZXingWASM) { resolve(window.ZXingWASM); return; }
      const el = document.createElement('script');
      el.src = 'vendor/zxing-wasm/reader.js';
      el.onload = () => resolve(window.ZXingWASM);
      el.onerror = () => reject(new Error('Could not load the barcode decoder'));
      document.head.append(el);
    }).then(async Z => {
      const wasmUrl = new URL('vendor/zxing-wasm/zxing_reader.wasm', document.baseURI).href;
      await Z.prepareZXingModule({
        overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) },
        fireImmediately: true,
      });
      return Z;
    });
    zxingReady.catch(() => { zxingReady = null; });
  }
  return zxingReady;
}

async function nativeDetector() {
  if (!('BarcodeDetector' in window)) return null;
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    const formats = FORMATS_NATIVE.filter(f => supported.includes(f));
    return formats.includes('ean_13') ? new window.BarcodeDetector({ formats }) : null;
  } catch { return null; }
}

export function cameraSupported() {
  return !!navigator.mediaDevices?.getUserMedia;
}

// Starts the camera in `video` and calls onCode(code) once with the first valid barcode.
// Returns { stop, engine }. Throws if the camera cannot be opened.
export async function startScanner(video, onCode) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  let stopped = false;
  const stop = () => {
    stopped = true;
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
  };
  try {
    video.setAttribute('playsinline', '');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
  } catch (err) { stop(); throw err; }

  const native = await nativeDetector();
  let zx = null;
  if (!native) {
    try { zx = await loadZXing(); } catch (err) { stop(); throw err; }
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Decode the middle band of the frame, where the on-screen guide is: faster, and it
  // avoids picking up a second barcode at the edge of the picture.
  const grab = () => {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const cw = Math.round(vw * 0.9), ch = Math.round(vh * 0.5);
    const scale = Math.min(1, 960 / cw);
    canvas.width = Math.round(cw * scale); canvas.height = Math.round(ch * scale);
    ctx.drawImage(video, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  };

  const tick = async () => {
    if (stopped) return;
    let code = null;
    try {
      if (native) {
        const found = await native.detect(video);
        code = found.map(b => b.rawValue).find(validBarcode) || null;
      } else {
        const img = grab();
        if (img) {
          const found = await zx.readBarcodes(img, { formats: FORMATS_ZXING, tryHarder: true, maxNumberOfSymbols: 1 });
          code = found.filter(r => r.isValid).map(r => r.text).find(validBarcode) || null;
        }
      }
    } catch { /* a bad frame; try the next one */ }
    if (stopped) return;
    if (code) { stop(); onCode(code); return; }
    setTimeout(tick, native ? 120 : 60);
  };
  tick();
  return { stop, engine: native ? 'native' : 'zxing' };
}

// Downscale a photo for the AI: long edge 1568 px (the size Claude uses without
// resizing), JPEG. Returns { base64, mediaType, width, height }.
export async function photoForAI(file, maxEdge = 1568) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), hgt = Math.round(bmp.height * scale);
  const c = document.createElement('canvas');
  c.width = w; c.height = hgt;
  c.getContext('2d').drawImage(bmp, 0, 0, w, hgt);
  bmp.close?.();
  const dataUrl = c.toDataURL('image/jpeg', 0.85);
  return { base64: dataUrl.slice(dataUrl.indexOf(',') + 1), mediaType: 'image/jpeg', width: w, height: hgt };
}

// A small square thumbnail (centre crop) kept with a logged entry: about 10 KB as JPEG.
// Returns a data: URL.
export async function photoThumb(file, size = 200) {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas');
  c.width = c.height = size;
  c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  bmp.close?.();
  return c.toDataURL('image/jpeg', 0.72);
}
