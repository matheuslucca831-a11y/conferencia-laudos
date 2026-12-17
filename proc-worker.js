/* Worker de processamento: tudo o que é pesado roda aqui, fora da tela.
 * Tratamento de imagem, folha em branco, rotação e OCR (tesseract.js).
 * A tela só manda a imagem da folha (ImageBitmap, transferida sem cópia) e recebe o texto. */
/* global Tesseract, Img, Conf, CATALOGO_BASE */
importScripts('lib/tesseract/tesseract.min.js', 'lib/imagem.js', 'lib/catalogo.js', 'lib/parser.js');
// IA de leitura (opcional): ONNX Runtime Web + PP-OCRv5. Se falhar ao carregar, a extensão segue só com o OCR.
let iaDisponivel = false;
try { importScripts('lib/ort/ort.wasm.min.js', 'lib/ia.js'); iaDisponivel = true; } catch (e) { console.warn('IA indisponível', e); }
let iaLigada = false;
const baseOrt = new URL('./lib/ort/', self.location.href).href;
const urlEspecialista = new URL('./lib/modelos/especialista-digitos.onnx', self.location.href).href;

const C = self.Conf;
const base = new URL('./lib/tesseract/', self.location.href).href;
let catalogo = C.montarCatalogo(self.CATALOGO_BASE);
let melhorarPadrao = true;

// ---------- leitores de OCR (1 a 4, conforme os núcleos e a memória do computador) ----------
const pool = { leitores: [], livres: [], fila: [], n: 1, pronto: null };
function iniciarPool(n) {
  if (pool.pronto) return pool.pronto;
  pool.n = n;
  pool.pronto = (async () => {
    for (let k = 0; k < n; k++) {
      const leitor = { rotulo: null, req: null };
      leitor.w = await Tesseract.createWorker('por', 1, {
        workerPath: base + 'worker.min.js', corePath: base + 'core', langPath: base + 'lang',
        workerBlobURL: false, gzip: true, cacheMethod: 'none',
        logger: (m) => { if (m.status === 'recognizing text' && leitor.rotulo) self.postMessage({ tipo: 'progresso', req: leitor.req, frac: m.progress, rotulo: leitor.rotulo }); },
      });
      await leitor.w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
      pool.leitores.push(leitor); pool.livres.push(leitor);
    }
  })();
  return pool.pronto;
}
function pegarLeitor() {
  return new Promise((res) => { const l = pool.livres.pop(); if (l) res(l); else pool.fila.push(res); });
}
function devolverLeitor(l) { const prox = pool.fila.shift(); if (prox) prox(l); else pool.livres.push(l); }

/** OCR de um canvas; devolve texto e a posição de cada linha (em fração da página). */
async function ocrDe(canvas, rotulo, req, psm) {
  await iniciarPool(pool.n);
  const leitor = await pegarLeitor();
  leitor.rotulo = rotulo; leitor.req = req;
  try {
    if (psm) await leitor.w.setParameters({ tessedit_pageseg_mode: psm });
    const { data } = await leitor.w.recognize(canvas, {}, { text: true, blocks: true }).finally(() => psm && leitor.w.setParameters({ tessedit_pageseg_mode: '6' }));
    const W = canvas.width, H = canvas.height;
    const linhas = (data.blocks || []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines))
      .map((l) => ({ texto: l.text.trim(), x0: l.bbox.x0 / W, x1: l.bbox.x1 / W, y0: l.bbox.y0 / H, y1: l.bbox.y1 / H }));
    return { texto: data.text, linhas };
  } finally { leitor.rotulo = null; devolverLeitor(leitor); }
}

// ---------- imagem (mesmas regras da tela, agora com OffscreenCanvas) ----------
/** Tom de cinza que "apaga" tinta colorida (marca-texto, caneta): usa o canal mais claro do pixel. */
function cinzaSemCor(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx - mn < 40) return (r * 0.299 + g * 0.587 + b * 0.114) | 0;
  return mx;
}
function cinzaDe(origem, w, h) {
  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(origem, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h), d = img.data, g = new Uint8Array(w * h);
  for (let i = 0, p = 0; p < g.length; i += 4, p++) g[p] = cinzaSemCor(d[i], d[i + 1], d[i + 2]);
  return { cv, ctx, img, g };
}
/** Prepara a folha para o OCR: 'simples' | 'melhorada' | 'forte'; sempre apaga as linhas horizontais. */
function prepararCanvas(origem, modo = 'melhorada', larguraAlvo = 2200, tirarLinhas = true) {
  const escala = Math.max(1, larguraAlvo / origem.width);
  const w = Math.round(origem.width * escala), h = Math.round(origem.height * escala);
  let { cv, ctx, img, g } = cinzaDe(origem, w, h);
  if (modo !== 'simples') g = Img.melhorar(g, w, h);
  if (modo === 'forte') g = Img.binarizar(g, w, h);
  if (tirarLinhas) g = Img.removerLinhas(g, w, h); // cabeçalho encostado na linha separadora: a releitura tenta sem tirar
  const d = img.data;
  for (let p = 0, i = 0; p < g.length; p++, i += 4) d[i] = d[i + 1] = d[i + 2] = g[p];
  ctx.putImageData(img, 0, 0);
  return cv;
}
function girar(origem, graus) {
  if (!graus) return origem;
  const vira = graus % 180 !== 0, W = origem.width, H = origem.height;
  const cv = new OffscreenCanvas(vira ? H : W, vira ? W : H), ctx = cv.getContext('2d');
  if (graus === 90) ctx.setTransform(0, 1, -1, 0, H, 0);
  else if (graus === 180) ctx.setTransform(-1, 0, 0, -1, W, H);
  else if (graus === 270) ctx.setTransform(0, -1, 1, 0, 0, W);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(origem, 0, 0);
  return cv;
}
function paginaEmBranco(origem) {
  const w = 600, h = Math.max(1, Math.round(origem.height * (600 / origem.width)));
  const { g } = cinzaDe(origem, w, h);
  return Img.ehEmBranco(g, w, h);
}
const RE_SINAL_COD = /\d{2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{3}/g;
const RE_SINAL_PAL = /PROTOCOLO|LAUDOS|EMITIDOS|LOTE|PEDIDO|PACIENTE|HEMOGRAMA|COLESTEROL|GLICOSE|S[EÉ]RICO|URINA|DIAGN[OÓ]STICA/gi;
const pontosOrientacao = (t) => (t.match(RE_SINAL_COD) || []).length * 3 + (t.match(RE_SINAL_PAL) || []).length;

async function descobrirRotacao(origem, rotulo, pontos0, req) {
  let melhor = { graus: 0, pontos: -1 };
  for (const graus of [180, 90, 270, 0]) {
    const { texto } = await ocrDe(prepararCanvas(girar(origem, graus), 'melhorada', 1300), `${rotulo} (verificando se está de cabeça para baixo: ${graus}°)`, req);
    const pts = pontosOrientacao(texto);
    if (pts > melhor.pontos) melhor = { graus, pontos: pts };
    if (graus === 180 && pts >= 15) break;
  }
  return melhor.graus && melhor.pontos >= 8 && melhor.pontos > pontos0 * 2 + 4 ? melhor.graus : 0;
}
function qualidade(texto) {
  const p = C.lerProtocolo(texto, catalogo);
  const it = p.laudos.flatMap((l) => l.itens);
  return { validos: it.filter((i) => C.codigoValido(i.code)).length, duvidas: it.filter((i) => i.status !== 'ok').length, cabecalhos: p.laudos.filter((l) => !l.semCabecalho).length };
}
/** Guarda a folha já na posição certa como JPEG (≈ 300 KB em vez de ≈ 20 MB de imagem crua). */
async function comoJpeg(origem) {
  const larg = Math.min(1700, origem.width), esc = larg / origem.width;
  const cv = new OffscreenCanvas(larg, Math.round(origem.height * esc));
  const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.drawImage(origem, 0, 0, cv.width, cv.height);
  return { blob: await cv.convertToBlob({ type: 'image/jpeg', quality: 0.82 }), w: cv.width, h: cv.height };
}

/** Lê uma folha inteira (mesma lógica de antes: branco → OCR → rotação → releitura reforçada). */
/** Inclinação da folha (scan/foto torto) em graus, pelo perfil das linhas de texto: o ângulo em que a
 *  soma de tinta por linha fica mais "concentrada". 0 quando reta (< 0,25°) ou sem texto suficiente. */
function inclinacao(origem) {
  const w = 1000, h = Math.max(1, Math.round(origem.height * (w / origem.width)));
  const { g } = cinzaDe(origem, w, h);
  const xs = [], ys = [];
  const x0 = Math.round(w * 0.04), x1 = Math.round(w * 0.96), y0 = Math.round(h * 0.03), y1 = Math.round(h * 0.97);
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 2) if (g[y * w + x] < 110) { xs.push(x - w / 2); ys.push(y); }
  if (xs.length < 3000) return 0;
  const nota = (graus) => {
    const t = Math.tan(graus * Math.PI / 180), hist = new Float64Array(h + 2);
    for (let i = 0; i < xs.length; i++) { const yy = Math.round(ys[i] - xs[i] * t); if (yy >= 0 && yy <= h) hist[yy]++; }
    let s = 0; for (let k = 0; k < hist.length; k++) s += hist[k] * hist[k]; return s;
  };
  let melhor = 0, mNota = nota(0);
  for (let a = -4; a <= 4.001; a += 0.25) { const n = nota(a); if (n > mNota) { mNota = n; melhor = a; } }
  const base = melhor;
  for (let a = base - 0.2; a <= base + 0.201; a += 0.05) { const n = nota(a); if (n > mNota) { mNota = n; melhor = a; } }
  // só endireita com ganho claro (folha deitada/sem linhas de texto não engana)
  if (Math.abs(melhor) < 0.25 || mNota < nota(0) * 1.15) return 0;
  return Math.round(melhor * 100) / 100;
}
/** Endireita a folha girando o ângulo medido (fundo branco). */
function endireitar(origem, graus) {
  const W = origem.width, H = origem.height, cv = new OffscreenCanvas(W, H), ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.translate(W / 2, H / 2); ctx.rotate(-graus * Math.PI / 180); ctx.translate(-W / 2, -H / 2);
  ctx.drawImage(origem, 0, 0);
  return cv;
}
// ---------- IA: segunda leitura das linhas difíceis ----------
const codigoOk = (t) => { const c = C.extrairCodigo(t); return !!(c && c.completo && C.codigoValido(c.completo)); };
const cabecalhoOk = (t) => /\d{10}\s*\S?\s+\d{2}\/\d{2}\/\d{4}\b.*[A-ZÀ-Ú]{3,}/.test(t);
const linhaOk = (t) => codigoOk(t) || cabecalhoOk(t);
/** Relê com a IA as linhas que o OCR não conseguiu (sem código válido / cabeçalho quebrado) e os "buracos"
 *  entre linhas (linha que o OCR pulou). Só troca quando a IA traz um código com dígito verificador certo
 *  ou um cabeçalho completo — nunca troca uma leitura boa por outra. */
async function refinarComIA(origem, texto, linhas, req, rotulo, info) {
  if (!iaLigada || !iaDisponivel || !linhas?.length) return texto;
  try { if (!(await IA.carregar(baseOrt))) return texto; } catch (e) { console.warn('IA', e); return texto; }
  const W = origem.width, H = origem.height;
  const alt = linhas.map((l) => l.y1 - l.y0).filter((h) => h > 0).sort((a, b) => a - b);
  const hm = alt[Math.floor(alt.length / 2)] || 0.012;
  const ini = Math.max(0, linhas.findIndex((l) => /Laudos\s+emitidos/i.test(l.texto)));
  const recorte = (y0, y1, x0 = 0.02, x1 = 0.98, desloc = 0) => {
    // caixa alta demais (rabisco/marca-texto junto): usa a parte de baixo, onde fica a linha impressa
    const cy = (y1 - y0 < hm * 1.6 ? (y0 + y1) / 2 : y1 - hm / 2) + desloc * hm, a = Math.max(0, cy - hm * 0.75), b = Math.min(1, cy + hm * 0.75);
    const sx = Math.round(Math.max(0, x0 - hm * 0.3) * W), sw = Math.round((Math.min(1, x1 + hm * 0.3)) * W) - sx;
    const sy = Math.round(a * H), sh = Math.max(8, Math.round((b - a) * H));
    const cv = new OffscreenCanvas(sw, sh), ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(origem, sx, sy, sw, sh, 0, 0, sw, sh); return cv;
  };
  const alvos = [], log = [];
  for (let k = ini + 1; k < linhas.length; k++) {
    const l = linhas[k], t = l.texto;
    if (linhaOk(t)) continue;
    if (/Regional|Unidade|Data\s*:|Total de|Pedido\s+Dt|P[aá]gina|Entreg|Receb|Assinatura|Pacientes|Protocolo|E-mail|Endere|Telefone/i.test(t)) continue;
    const digitos = (t.match(/\d/g) || []).length;
    // linha de exame cujo código o OCR destruiu (rabisco/carimbo): texto comprido com palavras em maiúscula
    const pareceExame = t.replace(/[^A-Za-zÀ-ú ]/g, ' ').trim().length >= 15 && (t.match(/[A-ZÀ-Ú]{3,}/g) || []).length >= 2;
    if (digitos >= 4 || (t.length >= 8 && /\d/.test(t)) || pareceExame) alvos.push({ k, l });
  }
  const buracos = [];
  for (let k = ini; k < linhas.length - 1; k++) {
    const gap = linhas[k + 1].y0 - linhas[k].y1;
    if (gap > hm * 0.9 && gap < hm * 4) buracos.push({ depois: k, y0: linhas[k].y1, y1: linhas[k + 1].y0 });
  }
  const total = Math.min(60, alvos.length * 2 + buracos.length);
  let feitos = 0, trocadas = 0, novas = 0;
  const avisar = () => self.postMessage({ tipo: 'progresso', req, frac: feitos / Math.max(1, total), rotulo: `${rotulo} (IA relendo linhas difíceis ${feitos}/${total})` });
  const codDe = (t) => { const c = C.extrairCodigo(t); return c && c.completo && C.codigoValido(c.completo) ? c.completo : null; };
  // código que a IA leu e que já está numa linha vizinha = ela pegou a linha de cima/baixo: descarta
  const vizinhoTem = (k, code) => { for (let j = Math.max(0, k - 3); j <= Math.min(linhas.length - 1, k + 3); j++) if (j !== k && codDe(linhas[j].texto) === code) return true; return false; };
  // cabeçalho: a IA às vezes cola as palavras do nome; fica o pedido/data da IA e o nome do OCR
  const juntarCab = (ia, tess) => {
    const m = ia.match(/^\D*?(\d{1,2})?\s*(\d{10})\s*(\d{2}\/\d{2}\/\d{4})\s*(.*)$/); if (!m) return null;
    const nomeT = (tess.match(/[A-ZÀ-Ú]{2,}(?:\s+[A-ZÀ-Ú]{1,})+/g) || []).sort((a, b) => b.length - a.length)[0];
    const nome = nomeT && nomeT.split(/\s+/).length >= 2 ? nomeT : m[4];
    return `${m[1] || ''} ${m[2]}   ${m[3]}   ${nome}`.trim();
  };
  for (const a of alvos.slice(0, 40)) {
    // largura toda da folha (a caixa do OCR costuma começar depois do código estragado). Linhas muito
    // juntas: se o recorte pegou a linha vizinha (código que já está ao lado), tenta um pouco acima/abaixo
    for (const desloc of [0, -0.55, 0.55]) {
      const lido = await IA.lerLinha(recorte(a.l.y0, a.l.y1, 0.02, 0.98, desloc)); feitos++; avisar();
      log.push([a.l.texto, lido]);
      if (!lido) continue;
      const c = codDe(lido);
      if (c && !vizinhoTem(a.k, c)) { a.l.texto = lido; a.l.ia = true; trocadas++; break; }
      if (!c && cabecalhoOk(lido)) { const t = juntarCab(lido, a.l.texto); if (t) { a.l.texto = t; a.l.ia = true; trocadas++; } break; }
      if (!c) break; // não leu código nenhum: não adianta mexer
    }
  }
  const inserir = [];
  for (const b of buracos.slice(0, Math.max(0, 40 - alvos.length))) {
    // o buraco pode ter 1 ou 2 linhas: lê em faixas da altura de uma linha
    const n = Math.max(1, Math.round((b.y1 - b.y0) / (hm * 1.6)));
    for (let j = 0; j < n; j++) {
      const y0 = b.y0 + (b.y1 - b.y0) * j / n, y1 = b.y0 + (b.y1 - b.y0) * (j + 1) / n;
      const lido = await IA.lerLinha(recorte(y0, y1)); feitos++; avisar();
      // no buraco só entra CABEÇALHO de paciente (o caso que o OCR pula: linha colada no separador).
      // Exame "achado" num buraco costuma ser a linha vizinha lida de novo e criaria paciente falso.
      if (lido && cabecalhoOk(lido) && !codDe(lido)) {
        const ped = lido.match(/\d{10}/)[0];
        const jaTem = linhas.slice(Math.max(0, b.depois - 3), b.depois + 4).some((l) => l.texto.replace(/\D/g, '').includes(ped));
        if (!jaTem) { inserir.push({ depois: b.depois, ordem: j, l: { texto: lido, x0: 0.02, x1: 0.98, y0, y1, ia: true } }); novas++; }
      }
    }
  }
  for (const x of inserir.sort((a, b) => b.depois - a.depois || b.ordem - a.ordem)) linhas.splice(x.depois + 1, 0, x.l);
  info.iaLog = log;
  if (!trocadas && !novas) return texto;
  info.ia = { trocadas, novas };
  // remonta o texto da folha a partir das linhas (mesma ordem do OCR)
  return linhas.map((l) => l.texto).join('\n');
}
async function lerFolha(origem, rotulo, melhorar, req) {
  const info = {};
  const medida = paginaEmBranco(origem);
  if (medida.branca) { info.branca = true; return { texto: '', info }; }
  // folha torta (até 4°): o OCR junta/pula linhas inteiras — endireita antes de ler
  try { const inc = inclinacao(origem); if (inc) { origem = endireitar(origem, inc); info.endireitada = inc; } } catch {}
  const modo1 = melhorar ? 'melhorada' : 'simples';
  let r1 = await ocrDe(prepararCanvas(origem, modo1), rotulo, req);
  const pontos0 = pontosOrientacao(r1.texto);
  if (pontos0 < 6 && medida.linhas >= 0.08) {
    const graus = await descobrirRotacao(origem, rotulo, pontos0, req);
    if (graus) {
      origem = girar(origem, graus); info.girada = graus;
      try { const inc = inclinacao(origem); if (inc) { origem = endireitar(origem, inc); info.endireitada = inc; } } catch {}
      r1 = await ocrDe(prepararCanvas(origem, modo1), `${rotulo} (girada ${graus}°)`, req);
    }
  }
  info.linhas = r1.linhas;
  const jpeg = await comoJpeg(origem);
  info.jpeg = jpeg.blob; info.w = jpeg.w; info.h = jpeg.h;
  if (C.ehPaginaResumo(r1.texto).resumo) return { texto: r1.texto, info };
  if (modo1 === 'simples') return { texto: await refinarComIA(origem, r1.texto, info.linhas, req, rotulo, info), info };
  const q1 = qualidade(r1.texto);
  if (q1.validos > 0 && q1.duvidas === 0) return { texto: await refinarComIA(origem, r1.texto, info.linhas, req, rotulo, info), info };
  const r2 = await ocrDe(prepararCanvas(origem, 'forte'), `${rotulo} (relendo com imagem reforçada)`, req);
  const q2 = qualidade(r2.texto);
  const melhor = q2.validos > q1.validos || (q2.validos === q1.validos && (q2.duvidas < q1.duvidas || q2.cabecalhos > q1.cabecalhos));
  if (melhor) info.linhas = r2.linhas;
  return { texto: await refinarComIA(origem, melhor ? r2.texto : r1.texto, info.linhas, req, rotulo, info), info };
}

// ---------- mensagens da tela ----------
self.onmessage = async (e) => {
  const m = e.data, req = m.req;
  try {
    if (m.tipo === 'config') {
      if (m.catalogo) catalogo = C.montarCatalogo(self.CATALOGO_BASE, m.catalogo.aprendidos || {}, m.catalogo.fechamento || {});
      if (typeof m.melhorar === 'boolean') melhorarPadrao = m.melhorar;
      if (typeof m.ia === 'boolean') iaLigada = m.ia && iaDisponivel;
      await iniciarPool(Math.max(1, Math.min(4, m.leitores || 1)));
      self.postMessage({ tipo: 'ok', req, leitores: pool.n });
    } else if (m.tipo === 'folha') {
      const r = await lerFolha(m.bitmap, m.rotulo, m.melhorar ?? melhorarPadrao, req);
      try { m.bitmap.close(); } catch {}
      self.postMessage({ tipo: 'folha', req, ...r });
    } else if (m.tipo === 'lerTrechos') {
      // IA lê trechos soltos da folha (ex.: o começo da linha do cabeçalho, onde fica o nº do pedido).
      // Cada trecho é lido no meio e um pouco acima/abaixo (a folha torta desloca a linha).
      if (!iaDisponivel || !(await IA.carregar(baseOrt))) throw new Error('IA indisponível');
      if (m.comp) await IA.carregarEspecialista(urlEspecialista);
      const bmp = await createImageBitmap(m.blob), W = bmp.width, H = bmp.height, hm = m.hm || 0.012;
      const textos = [], comps = [], compsEsp = [];
      let k = 0;
      for (const t of m.trechos) {
        const lidos = [], cps = [], cpe = [];
        // caixa alta (o OCR juntou 2 linhas): varre de meia em meia linha; normal: meio e ±0,35 linha
        const cys = t.y1 - t.y0 > hm * 1.6 ? Array.from({ length: Math.ceil((t.y1 - t.y0) / (hm / 2)) }, (_, i) => t.y0 + hm / 2 + i * hm / 2).filter((c) => c < t.y1)
          : [0, -0.35, 0.35].map((d) => (t.y0 + t.y1) / 2 + d * hm);
        for (const cy of cys) {
          const a = Math.max(0, cy - hm * 0.8), b = Math.min(1, cy + hm * 0.8);
          const sx = Math.round(Math.max(0, t.x0) * W), sw = Math.max(16, Math.round((Math.min(1, t.x1) - Math.max(0, t.x0)) * W));
          const sy = Math.round(a * H), sh = Math.max(8, Math.round((b - a) * H));
          const cv = new OffscreenCanvas(sw, sh), ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, sw, sh);
          ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
          const r = await IA.lerLinha(cv, { comp: !!m.comp });
          if (m.comp) { lidos.push(r.texto); cps.push(r.comp); if (r.compEsp) cpe.push(r.compEsp); } else lidos.push(r);
        }
        textos.push(lidos); comps.push(cps); compsEsp.push(cpe);
        self.postMessage({ tipo: 'progresso', req, frac: ++k / m.trechos.length, rotulo: m.rotulo });
      }
      bmp.close?.();
      self.postMessage({ tipo: 'ok', req, textos, comps: m.comp ? comps : undefined, compsEsp: m.comp ? compsEsp : undefined });
    } else if (m.tipo === 'reforcar') {
      // 2ª passada, SÓ nos laudos com problema depois da conferência: cada linha do laudo é lida pela IA em 3
      // recortes; vale a leitura que traz um código com dígito certo e, de preferência, um dos códigos que o
      // fechamento faturou para aquele paciente ("esperados"). Buracos entre linhas: só entra exame esperado.
      if (!iaDisponivel || !(await IA.carregar(baseOrt))) throw new Error('IA indisponível');
      await IA.carregarEspecialista(urlEspecialista);
      const bmp = await createImageBitmap(m.blob), W = bmp.width, H = bmp.height;
      const esperados = new Set(m.esperados || []), jaTem = new Set(m.jaTem || []);
      const hm = m.hm || 0.012;
      const xc = m.xc ?? 0.3; // onde começa a coluna "Qtde + código" nesta folha
      // recorte estreito na coluna do código lê muito melhor (o nome do exame e rabiscos ao lado atrapalham)
      const janelas = [[xc - 0.03, xc + 0.3], [xc - 0.05, xc + 0.42], [0.02, 0.98]];
      // centros das linhas a tentar: caixa normal → meio ±0,4; caixa alta (o OCR juntou várias linhas, comum
      // com marca-texto ou rabisco) → varre a caixa toda de meia em meia linha
      const centros = (y0, y1) => {
        if (y1 - y0 < hm * 1.6) { const c = (y0 + y1) / 2; return [c, c - 0.4 * hm, c + 0.4 * hm]; }
        const r = []; for (let c = y0 + hm / 2; c < y1; c += hm / 2) r.push(c); return r;
      };
      const ler = async (y0, y1, desloc, jan = janelas[0], centro = null) => {
        const cy = centro ?? ((y1 - y0 < hm * 1.6 ? (y0 + y1) / 2 : y1 - hm / 2) + desloc * hm);
        const a = Math.max(0, cy - hm * 0.75), b = Math.min(1, cy + hm * 0.75);
        const xa = Math.max(0, jan[0]), xb = Math.min(1, jan[1]);
        const sy = Math.round(a * H), sh = Math.max(8, Math.round((b - a) * H)), sx = Math.round(xa * W), sw = Math.max(16, Math.round((xb - xa) * W));
        const cv = new OffscreenCanvas(sw, sh), ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, sw, sh);
        ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
        const r = await IA.lerLinha(cv, { comp: true });
        compsLidos.push(r.comp); if (r.compEsp) compsLidosEsp.push(r.compEsp);
        return r.texto;
      };
      // LEITURA RESTRITA: quando nenhuma leitura trouxe um código faturado, pergunta qual dos códigos que
      // existem (fechamento + catálogo + os que a própria leitura achou) combina melhor com as imagens.
      // Só vale se o vencedor for um faturado para o paciente, combinar bem e ganhar do 2º com folga.
      let compsLidos = [], compsLidosEsp = [];
      const competidores = new Set(m.competidores || []);
      const fmtC = (c) => c.replace(/^(\d{2})(\d{2})(\d{2})(\d{3})(\d)$/, '$1.$2.$3.$4-$5');
      const restrito = (achados) => {
        if (!esperados.size || !compsLidos.length) return null;
        const cands = [...new Set([...competidores, ...esperados, ...achados])].filter((c) => /^\d{10}$/.test(c));
        // as duas IAs (geral + especialista): vale uma OU outra, se não apontarem códigos diferentes; o
        // vencedor tem de ser um exame faturado para o paciente
        const e = IA.escolherJuntas(compsLidos, compsLidosEsp, cands.map(fmtC), 6, 2, undefined, 2.5);   // especialista: folga 2,5 (testes da 3ª rodada)
        const c = e && e.vencedor.replace(/\D/g, '');
        if (c && esperados.has(c) && e.pelaEspecialista) restritosEsp++;
        return c && esperados.has(c) ? c : null;
      };
      const codDe = (t) => {
        // a IA às vezes cola o nome no dígito ("002-3DETERMINACAO"): tira o código antes
        const r = String(t || '').replace(/[Oo]/g, '0').match(/(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{3})\s*-?\s*(\d)/);
        if (r) { const k = r.slice(1).join(''); if (C.codigoValido(k)) return k; }
        const c = C.extrairCodigo(t); return c && c.completo && C.codigoValido(c.completo) ? c.completo : null;
      };
      const total = m.linhas.length * 9 + m.buracos.length * 8 + m.linhas.filter((x) => x.qtd).length * 3; let feito = 0;
      const avisar = () => self.postMessage({ tipo: 'progresso', req, frac: feito / Math.max(1, total), rotulo: m.rotulo });
      const trocas = [], novas = [];
      const qtds = [];
      let restritos = 0, restritosEsp = 0;
      // QUANTIDADE (coluna "Qtde" antes do código): o OCR troca "1" por "2", "11", "21"… Só nas linhas cuja
      // quantidade não bate com a faturada. A IA lê o começo da linha; vale o número logo antes do código.
      const qtdDe = (t) => {
        const tt = String(t || '').replace(/[Oo]/g, '0').replace(/[Il|]/g, '1');
        const r = /(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{3})\s*-?\s*(\d)/.exec(tt) || /(?<=\s)\d{8}\b/.exec(tt);   // SIGTAP ou código de 8 dígitos
        if (!r) { const g = /(?:^|\s)([1-9])(\d{8})\b/.exec(tt); return g ? +g[1] : null; }   // "140316874": qtd colada no código de 8 dígitos
        const antes = tt.slice(0, r.index).match(/(\d{1,2})\s*$/);
        return antes ? +antes[1].slice(-1) : null; // "1" colado: "102.02…" → antes = "1"
      };
      for (const l of m.linhas.filter((x) => x.qtd)) {
        const votos = new Map();
        for (const cy of centros(l.y0, l.y1)) {
          const q = qtdDe(await ler(l.y0, l.y1, 0, [Math.max(0, xc - 0.06), xc + 0.3], cy)); feito++; avisar();
          if (q >= 1 && q <= 9) votos.set(q, (votos.get(q) || 0) + 1);
        }
        const [q] = [...votos.entries()].sort((a, b) => b[1] - a[1])[0] || [];
        // (doisVotos: releitura SEM o fechamento para comparar — só troca se a IA ler o mesmo número 2 vezes)
        if (q && q !== l.qtdOcr && (!l.doisVotos || votos.get(q) >= 2)) qtds.push({ k: l.k, qtd: q });
      }
      for (const l of m.linhas) {
        if (l.soQtd) continue;
        const atual = codDe(l.texto);
        if (atual && esperados.has(atual)) { feito += 9; continue; } // já bate com o faturado
        if (atual && !esperados.size) { feito += 9; continue; } // sem fechamento: código válido não tem com o que trocar
        let melhor = null;
        const cs = centros(l.y0, l.y1), achados = [];
        compsLidos = []; compsLidosEsp = [];
        tentativas: for (const jan of janelas) for (const cy of cs) {
          const t = await ler(l.y0, l.y1, 0, jan, cy); feito++; avisar();
          const c = codDe(t); if (c) achados.push(c);
          if (!c || m.vizinhos[l.k]?.includes(c)) continue;
          // nunca cria exame REPETIDO: código que já está noutra linha do laudo/folha é leitura da linha
          // vizinha (recorte pegou a de cima/baixo), e exame repetido faria o laudo ser cortado em dois
          if (c !== atual && (jaTem.has(c) || Object.entries(m.codsLinhas || {}).some(([j, cj]) => +j !== l.k && cj === c))) continue;
          if (esperados.has(c)) { melhor = c; break tentativas; }
          if (!atual && !melhor) melhor = c;
        }
        // leitura restrita só em linha com cara de EXAME (dígitos de código, sem data nem nº de pedido):
        // nunca transforma cabeçalho, nome ou continuação de nome em exame
        const pareceExame = (t) => (String(t).match(/\d/g) || []).length >= 5 && !/\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{2,4}/.test(t) && !/\d{10}/.test(String(t).replace(/\s/g, ''));
        if ((!melhor || !esperados.has(melhor)) && pareceExame(l.texto)) {
          const c = restrito(atual ? [...achados, atual] : achados);
          const repetido = c && (m.vizinhos[l.k]?.includes(c) || (c !== atual && (jaTem.has(c) || Object.entries(m.codsLinhas || {}).some(([j, cj]) => +j !== l.k && cj === c))));
          if (c && !repetido) { melhor = c; restritos++; }
        }
        // troca só o código da linha (o resto do texto do OCR fica: quantidade e nome do exame)
        if (melhor && melhor !== atual) trocas.push({ k: l.k, texto: `${(l.texto.match(/^\s*([1-9])\s/) || [])[1] || 1} ${melhor.replace(/^(\d{2})(\d{2})(\d{2})(\d{3})(\d)$/, '$1.$2.$3.$4-$5')} ${l.texto.replace(/^[^A-Za-zÀ-ú]*(?:[A-Za-zÀ-ú]{0,3}[^A-Za-zÀ-ú]+){0,3}/, '').trim()}` });
        feito = Math.ceil(feito / 9) * 9;
      }
      for (const b of m.buracos) {
        // varre o buraco de meia em meia linha, no recorte estreito e no médio
        let achou = false;
        for (const cy of centros(b.y0, b.y1)) {
          for (const jan of janelas.slice(0, 2)) {
            const t = await ler(b.y0, b.y1, 0, jan, cy); feito++; avisar();
            const c = codDe(t);
            if (c && esperados.has(c) && !jaTem.has(c) && !novas.some((n) => n.code === c)) { novas.push({ depois: b.depois, code: c, texto: `${fmtC(c)} ${t.replace(/^[^A-Za-zÀ-ú]*(?:\d[\d.,\-]*\s*)?/, '').replace(/^[^A-Za-zÀ-ú]*/, '')}` }); achou = true; break; }
          }
          if (achou) break;
          // (sem leitura restrita no buraco: ali pode não haver código nenhum, ou ser a linha de outro
          //  paciente — ela "acharia" um exame parecido e criaria um pedaço de laudo solto)
        }
      }
      bmp.close();
      self.postMessage({ tipo: 'ok', req, trocas, novas, qtds, restritos, restritosEsp, especialista: compsLidosEsp.length > 0 || restritosEsp > 0 });
    } else if (m.tipo === 'testarIA') {
      // mede o tempo de uma linha típica de protocolo e se a IA lê certo
      if (!iaDisponivel) throw new Error('a IA não carregou neste navegador');
      const t0 = performance.now();
      if (!(await IA.carregar(baseOrt))) throw new Error('modelo não baixado');
      const tCarga = performance.now() - t0;
      const cv = new OffscreenCanvas(1400, 44), ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1400, 44); ctx.fillStyle = '#000'; ctx.font = '26px monospace';
      const esperado = '1 02.02.01.047-3 GLICOSE NO PLASMA';
      ctx.fillText(esperado, 10, 32);
      const tempos = []; let lido = '';
      for (let k = 0; k < 6; k++) { const a = performance.now(); lido = await IA.lerLinha(cv); tempos.push(performance.now() - a); }
      tempos.sort((a, b) => a - b);
      self.postMessage({ tipo: 'ok', req, msPorLinha: Math.round(tempos[Math.floor(tempos.length / 2)]), msCarga: Math.round(tCarga), lido, acertou: codigoOk(lido) && /0202010473/.test(lido.replace(/\D/g, '')) });
    } else if (m.tipo === 'faixas') {
      // lê só algumas faixas da folha (uma linha cada), sem apagar linhas separadoras
      const bmp = await createImageBitmap(m.blob);
      const textos = [];
      for (const [k, f] of m.faixas.entries()) {
        const sy = Math.max(0, Math.floor(f.y0 * bmp.height)), sh = Math.max(8, Math.ceil((f.y1 - f.y0) * bmp.height));
        const cv = new OffscreenCanvas(bmp.width, sh); const ctx = cv.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(bmp, 0, sy, bmp.width, sh, 0, 0, bmp.width, sh);
        textos.push((await ocrDe(prepararCanvas(cv, 'melhorada', 3000, false), `${m.rotulo} (${k + 1}/${m.faixas.length})`, req, '7')).texto.trim());
      }
      bmp.close();
      self.postMessage({ tipo: 'relido', req, texto: textos.join('\n') });
    } else if (m.tipo === 'reler') {
      // releitura de uma folha guardada (JPEG): para achar pedido/cabeçalho que não foi lido
      const bmp = await createImageBitmap(m.blob);
      const r = await ocrDe(prepararCanvas(bmp, m.modo || 'forte', m.largura || 3000, !m.manterLinhas), m.rotulo, req);
      bmp.close();
      self.postMessage({ tipo: 'relido', req, texto: r.texto });
    }
  } catch (err) {
    self.postMessage({ tipo: 'erro', req, erro: String(err && err.message || err) });
  }
};
