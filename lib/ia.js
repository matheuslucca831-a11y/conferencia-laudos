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
      relIdx = [...REL].map((c) => chars.map((x, i) => (x === c && i > 0 ? i : -1)).filter((i) => i >= 0));
      return true;
    })();
    try { return await carregando; } finally { carregando = null; }
  }
  // ---------- leitura RESTRITA (escolher entre pedidos/códigos que existem de verdade) ----------
  // A leitura normal fica só com a letra mais provável de cada pedacinho da linha. Para números meio apagados,
  // guardamos também a chance de cada dígito/pontuação ("comp") e depois perguntamos: qual dos pedidos (ou
  // códigos) que existem no fechamento combina melhor com esta imagem? (alinhamento CTC, começo/fim livres)
  const REL = '0123456789.-/', K = REL.length + 1;   // + "branco" do CTC
  let relIdx = null;
  /** custo de forçar `cand` na linha: 0 = é exatamente o que a IA leu; quanto mais negativo, menos combina */
  function custo(comp, cand) {
    const T = comp.T, d = comp.d, L = cand.length, S = 2 * L + 1;
    const lab = new Int8Array(S);
    for (let s = 0; s < S; s++) { lab[s] = s % 2 === 0 ? REL.length : REL.indexOf(cand[(s - 1) >> 1]); if (lab[s] < 0) return -Infinity; }
    let prev = new Float64Array(S).fill(-1e9), cur = new Float64Array(S), best = -1e9;
    for (let t = 0; t < T; t++) {
      const b = t * K;
      for (let s = 0; s < S; s++) {
        let v = prev[s];
        if (s > 0 && prev[s - 1] > v) v = prev[s - 1];
        if (s > 1 && (s & 1) && lab[s] !== lab[s - 2] && prev[s - 2] > v) v = prev[s - 2];
        if (s <= 1 && v < 0) v = 0;          // começa aqui (o que vem antes não conta)
        cur[s] = v + d[b + lab[s]];
      }
      if (cur[S - 1] > best) best = cur[S - 1];
      if (cur[S - 2] > best) best = cur[S - 2];
      const tmp = prev; prev = cur; cur = tmp;
    }
    return best;
  }
  /** várias leituras da mesma coisa (recortes um pouco acima/abaixo): vale a que mais combina com cada candidato */
  function custos(comps, cands) {
    return cands.map((c) => { let m = -Infinity; for (const cp of comps) { const v = custo(cp, c); if (v > m) m = v; } return m; });
  }
  /** escolhe o candidato: precisa combinar bem (custo >= -maxCusto) e ganhar do 2º com folga. Devolve
   *  { vencedor, custo, folga } ou null. */
  function escolher(comps, cands, maxCusto, folgaMin) {
    if (!comps?.length || !cands.length) return null;
    const cu = custos(comps, cands);
    let i1 = -1, i2 = -1;
    for (let i = 0; i < cu.length; i++) { if (i1 < 0 || cu[i] > cu[i1]) { i2 = i1; i1 = i; } else if (i2 < 0 || cu[i] > cu[i2]) i2 = i; }
    const c1 = cu[i1], c2 = i2 >= 0 ? cu[i2] : -Infinity;
    if (!(c1 >= -maxCusto) || c1 - c2 < folgaMin) return null;
    return { vencedor: cands[i1], custo: c1, folga: c1 - c2 };
  }

  // ---------- MODELO ESPECIALISTA (1,4 MB, vai dentro da extensão) ----------
  // Treinado só com linhas FALSAS no estilo do protocolo AFIP (nenhum dado de paciente). Lê só dígitos . - /
  // Entrada: altura 32, tinta = 1. Saída: [1, T, 14] (0 = branco do CTC; 1..13 = '0123456789.-/').
  let especialista = null, carregandoEsp = null;
  async function carregarEspecialista(urlModelo) {
    if (especialista) return true;
    if (carregandoEsp) return carregandoEsp;
    carregandoEsp = (async () => {
      try {
        const r = await fetch(urlModelo); if (!r.ok) return false;
        especialista = await ort.InferenceSession.create(new Uint8Array(await r.arrayBuffer()), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        return true;
      } catch (e) { console.warn('especialista', e); return false; }
    })();
    try { return await carregandoEsp; } finally { carregandoEsp = null; }
  }
  /** chances dos dígitos pelo especialista, no mesmo formato do "comp" da leitura normal */
  async function compEspecialista(cv) {
    if (!especialista) return null;
    const H = 32, W = Math.max(16, Math.min(2400, Math.round(cv.width * H / cv.height / 4) * 4));
    const t = new OffscreenCanvas(W, H), ctx = t.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cv, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data, n = W * H, x = new Float32Array(n);
    for (let p = 0, i = 0; p < n; p++, i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      x[p] = 1 - (mx - mn < 40 ? r * 0.299 + g * 0.587 + b * 0.114 : mx) / 255;   // "sem cor": marca-texto some
    }
    const out = (await especialista.run({ x: new ort.Tensor('float32', x, [1, 1, H, W]) })).probs;
    const T = out.dims[1], o = out.data, comp = { T, d: new Float32Array(T * K) };
    for (let k = 0; k < T; k++) {
      let mv = 0; for (let j = 0; j < K; j++) if (o[k * K + j] > mv) mv = o[k * K + j];
      const lm = Math.log(Math.max(mv, 1e-12)), b = k * K;
      for (let r = 0; r < REL.length; r++) comp.d[b + r] = Math.log(Math.max(o[k * K + r + 1], 1e-12)) - lm;
      comp.d[b + REL.length] = Math.log(Math.max(o[k * K], 1e-12)) - lm;
    }
    return comp;
  }
  /** as duas IAs opinam (a geral e a especialista): vale a escolha de uma OU da outra, desde que as duas não
   *  apontem números DIFERENTES. `aceita(e)` filtra cada escolha antes (ex.: nome parecido, exame faturado). */
  function escolherJuntas(comps, compsEsp, cands, maxCusto, folgaMin, aceita = () => true, folgaEsp = folgaMin) {
    const a = escolher(comps, cands, maxCusto, folgaMin), b = compsEsp?.length ? escolher(compsEsp, cands, maxCusto, folgaEsp) : null;
    const x = a && aceita(a.vencedor) ? a.vencedor : null, y = b && aceita(b.vencedor) ? b.vencedor : null;
    if (x && y && x !== y) return null;
    return x || y ? { vencedor: x || y, pelaEspecialista: !x } : null;
  }

  /** Lê uma linha: canvas (já recortado) → texto. Cinza "sem cor" (apaga marca-texto), altura 48.
   *  Com { comp: true } devolve { texto, comp } (comp = chances dos dígitos, para a leitura restrita). */
  async function lerLinha(cv, opts) {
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
    const comp = opts?.comp && relIdx ? { T, d: new Float32Array(T * K) } : null;
    let s = '', prev = -1;
    for (let k = 0; k < T; k++) {
      let mi = 0, mv = -Infinity;
      for (let j = 0; j < C; j++) { const v = o[k * C + j]; if (v > mv) { mv = v; mi = j; } }
      if (mi !== prev && mi !== 0) s += chars[mi] ?? ' ';
      prev = mi;
      if (comp) {
        const lm = Math.log(Math.max(mv, 1e-12)), b = k * K;
        for (let r = 0; r < REL.length; r++) { let p = 0; for (const i of relIdx[r]) if (o[k * C + i] > p) p = o[k * C + i]; comp.d[b + r] = Math.log(Math.max(p, 1e-12)) - lm; }
        comp.d[b + REL.length] = Math.log(Math.max(o[k * C], 1e-12)) - lm;
      }
    }
    const texto = s.replace(/🕧|　/g, ' ').replace(/\s+/g, ' ').trim();
    if (!comp) return texto;
    let compEsp = null; try { compEsp = await compEspecialista(cv); } catch (e) { /* sem especialista: só a geral */ }
    return { texto, comp, compEsp };
  }
  const api = { estaBaixado, baixar, apagar, carregar, carregarEspecialista, lerLinha, custo, custos, escolher, escolherJuntas, pronta: () => !!sessao, VERSAO };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else raiz.IA = api;
})(typeof self !== 'undefined' ? self : this);
