/* IA de leitura local (PP-OCRv5 mobile, reconhecimento de linha) rodando no navegador com ONNX Runtime Web.
 * Não lê a folha inteira: relê só as LINHAS em que o OCR (Tesseract) falhou. O modelo (≈16 MB) é baixado
 * uma vez e fica no Cache Storage da extensão. */
/* global ort */
(function (raiz) {
  const VERSAO = 'pdfmarkdown-ppocrv5-models@1.0.0';
  const ARQS = {
    modelo: 'recognition/PP-OCRv5_mobile_rec_infer.onnx',
    dic: 'recognition/ppocrv5_dict.txt',
  };
  const ORIGENS = [`https://cdn.jsdelivr.net/npm/${VERSAO}/`, `https://unpkg.com/${VERSAO}/`];
  const CACHE = 'ia-leitura-v1';
  const urlCache = (k) => `https://ia-local.invalid/${VERSAO}/${ARQS[k]}`; // chave fixa no cache (não depende do espelho usado)

  async function estaBaixado() {
    try { const c = await caches.open(CACHE); return !!(await c.match(urlCache('modelo'))) && !!(await c.match(urlCache('dic'))); } catch { return false; }
  }
  /** Baixa o modelo e o dicionário (com progresso 0..1) e guarda no cache. */
  async function baixar(progresso = () => {}) {
    const c = await caches.open(CACHE);
    let feito = 0; const total = 16.6e6 + 74e3;
    for (const k of ['dic', 'modelo']) {
      if (await c.match(urlCache(k))) { feito += k === 'modelo' ? 16.6e6 : 74e3; continue; }
      let ult = null;
      for (const o of ORIGENS) {
        try {
          const r = await fetch(o + ARQS[k], { cache: 'no-store' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const leitor = r.body.getReader(), partes = []; let n = 0;
          for (;;) { const { done, value } = await leitor.read(); if (done) break; partes.push(value); n += value.length; progresso(Math.min(0.99, (feito + n) / total)); }
          const blob = new Blob(partes);
          if (k === 'modelo' && blob.size < 1e7) throw new Error('arquivo do modelo incompleto');
          await c.put(urlCache(k), new Response(blob));
          feito += blob.size; ult = null; break;
        } catch (e) { ult = e; }
      }
      if (ult) throw ult;
    }
    progresso(1);
  }
  async function apagar() { try { await caches.delete(CACHE); } catch {} }

  // ---------- reconhecimento (usado no worker) ----------
  let sessao = null, chars = null, carregando = null;
  async function carregar(basePath) {
    if (sessao) return true;
    if (carregando) return carregando;
    carregando = (async () => {
      const c = await caches.open(CACHE);
      const rm = await c.match(urlCache('modelo')), rd = await c.match(urlCache('dic'));
      if (!rm || !rd) return false;
      ort.env.wasm.wasmPaths = basePath;
      ort.env.wasm.numThreads = 1; // página de extensão não tem SharedArrayBuffer
      sessao = await ort.InferenceSession.create(new Uint8Array(await rm.arrayBuffer()), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      chars = (await rd.text()).split('\n').map((x) => x.replace(/\r$/, ''));
      return true;
    })();
    try { return await carregando; } finally { carregando = null; }
  }
  /** Lê uma linha: canvas (já recortado) → texto. Cinza "sem cor" (apaga marca-texto), altura 48. */
  async function lerLinha(cv) {
    const H = 48, W = Math.max(16, Math.min(2400, Math.round(cv.width * H / cv.height)));
    const t = new OffscreenCanvas(W, H), ctx = t.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cv, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data, n = W * H, x = new Float32Array(3 * n);
    for (let p = 0, i = 0; p < n; p++, i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const v = (mx - mn < 40 ? r * 0.299 + g * 0.587 + b * 0.114 : mx) / 127.5 - 1;
      x[p] = v; x[n + p] = v; x[2 * n + p] = v;
    }
    const nome = sessao.inputNames[0];
    const out = (await sessao.run({ [nome]: new ort.Tensor('float32', x, [1, 3, H, W]) }))[sessao.outputNames[0]];
    const [, T, C] = out.dims, o = out.data;
    let s = '', prev = -1;
    for (let k = 0; k < T; k++) {
      let mi = 0, mv = -Infinity;
      for (let j = 0; j < C; j++) { const v = o[k * C + j]; if (v > mv) { mv = v; mi = j; } }
      if (mi !== prev && mi !== 0) s += chars[mi] ?? ' ';
      prev = mi;
    }
    return s.replace(/🕧|　/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const api = { estaBaixado, baixar, apagar, carregar, lerLinha, pronta: () => !!sessao, VERSAO };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else raiz.IA = api;
})(typeof self !== 'undefined' ? self : this);
