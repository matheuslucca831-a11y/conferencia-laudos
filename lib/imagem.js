/* Melhoria de imagem antes do OCR — funções puras sobre tons de cinza (Uint8Array, w×h).
 * Rodam na extensão (window.Img) e no Node (module.exports). */
(function (root) {
  'use strict';

  /** Desfoque de caixa separável (raio r), rápido: O(w·h) por passada. */
  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h), d = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let s = 0; const o = y * w;
      for (let x = -r; x <= r; x++) s += src[o + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = s / d;
        s += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / d;
        s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }

  /** Estima o fundo (papel) numa imagem reduzida: máximo local + desfoque, depois amplia. */
  function estimarFundo(g, w, h) {
    const f = 8, sw = Math.max(1, Math.floor(w / f)), sh = Math.max(1, Math.floor(h / f));
    const peq = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let m = 0;
      for (let yy = y * f; yy < Math.min(h, y * f + f); yy++) for (let xx = x * f; xx < Math.min(w, x * f + f); xx++) { const v = g[yy * w + xx]; if (v > m) m = v; }
      peq[y * sw + x] = m;
    }
    // dilata (máximo 5×5) para "apagar" as letras e fica só o papel
    const dil = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let m = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const yy = Math.min(sh - 1, Math.max(0, y + dy)), xx = Math.min(sw - 1, Math.max(0, x + dx));
        if (peq[yy * sw + xx] > m) m = peq[yy * sw + xx];
      }
      dil[y * sw + x] = m;
    }
    const suave = boxBlur(dil, sw, sh, 3);
    const bg = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(sh - 1.001, y / f), y0 = Math.floor(fy), ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(sw - 1.001, x / f), x0 = Math.floor(fx), tx = fx - x0;
        const a = suave[y0 * sw + x0], b = suave[y0 * sw + Math.min(sw - 1, x0 + 1)];
        const c = suave[Math.min(sh - 1, y0 + 1) * sw + x0], d = suave[Math.min(sh - 1, y0 + 1) * sw + Math.min(sw - 1, x0 + 1)];
        bg[y * w + x] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
      }
    }
    return bg;
  }

  function percentil(arr, p) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < arr.length; i++) hist[arr[i] | 0]++;
    const alvo = arr.length * p; let s = 0;
    for (let v = 0; v < 256; v++) { s += hist[v]; if (s >= alvo) return v; }
    return 255;
  }

  /** Melhoria padrão: fundo uniforme + redução de ruído + contraste + nitidez. Retorna Uint8Array. */
  function melhorar(g, w, h, { nitidez = 0.7 } = {}) {
    const bg = estimarFundo(g, w, h);
    const n = new Uint8Array(w * h);
    for (let i = 0; i < n.length; i++) n[i] = Math.max(0, Math.min(255, (g[i] / Math.max(1, bg[i])) * 255));
    // redução de ruído leve (ruído de JPEG/scanner) antes de realçar
    const s = boxBlur(n, w, h, 1);
    // contraste: texto (escuro) → preto, papel → branco
    const sU = new Uint8Array(w * h); for (let i = 0; i < sU.length; i++) sU[i] = s[i];
    const escuro = percentil(sU, 0.005), claro = Math.max(escuro + 40, percentil(sU, 0.6));
    const esc = 255 / (claro - escuro);
    const c = new Float32Array(w * h);
    for (let i = 0; i < c.length; i++) c[i] = Math.max(0, Math.min(255, (s[i] - escuro) * esc));
    // nitidez (máscara de desfoque, raio 2): realça as bordas das letras sem estourar o ruído
    const bl = boxBlur(boxBlur(c, w, h, 2), w, h, 2);
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(0, Math.min(255, c[i] + nitidez * (c[i] - bl[i])));
    return out;
  }

  /** Melhoria forte: binarização adaptativa (Sauvola) sobre a imagem melhorada. */
  function binarizar(g, w, h, { raio = 15, k = 0.2 } = {}) {
    const m = boxBlur(g, w, h, raio);
    const sq = new Float32Array(w * h);
    for (let i = 0; i < sq.length; i++) sq[i] = g[i] * g[i];
    const m2 = boxBlur(sq, w, h, raio);
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) {
      const dp = Math.sqrt(Math.max(0, m2[i] - m[i] * m[i]));
      const lim = m[i] * (1 + k * (dp / 128 - 1));
      out[i] = g[i] > lim ? 255 : 0;
    }
    return out;
  }

  /** Apaga linhas horizontais longas (a régua acima do nome do paciente atrapalha o OCR). */
  function removerLinhas(g, w, h, frac = 0.12) {
    const minRun = Math.round(w * frac), apagar = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      let ini = -1;
      for (let x = 0; x <= w; x++) {
        const escuro = x < w && g[y * w + x] < 150;
        if (escuro && ini < 0) ini = x;
        if (!escuro && ini >= 0) {
          // apaga só a espessura da linha em cada coluna: onde a tinta continua para cima/baixo (letra
          // encostada na linha, ex.: cabeçalho do paciente logo abaixo do separador) a letra fica
          if (x - ini >= minRun) for (let xx = ini; xx < x; xx++) {
            let a = y, b = y;
            while (a > 0 && y - a < 9 && g[(a - 1) * w + xx] < 150) a--;
            while (b < h - 1 && b - y < 9 && g[(b + 1) * w + xx] < 150) b++;
            if (b - a > 6) continue; // passa da espessura de linha: é letra cruzando
            for (let yy = Math.max(0, a - 1); yy <= Math.min(h - 1, b + 1); yy++) apagar[yy * w + xx] = 1;
          }
          ini = -1;
        }
      }
    }
    const out = new Uint8Array(g);
    for (let i = 0; i < out.length; i++) if (apagar[i]) out[i] = 255;
    return out;
  }

  /** Nitidez da imagem (variância do laplaciano): baixo = borrada. */
  function medirNitidez(g, w, h) {
    let s = 0, s2 = 0, n = 0;
    for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
      const i = y * w + x, l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
      s += l; s2 += l * l; n++;
    }
    const m = s / n; return s2 / n - m * m;
  }


  /** Folha em branco? Mede só a "tinta forte" (bem mais escura que o papel em volta), para que
   *  sombra, papel amarelado e texto do verso vazando não contem como conteúdo.
   *  g: tons de cinza de uma versão PEQUENA da página (≈ 600 px de largura). */
  function ehEmBranco(g, w, h) {
    const bg = estimarFundo(g, w, h);
    const mx = Math.round(w * 0.05), my = Math.round(h * 0.04); // ignora bordas (sombra do scanner)
    let tinta = 0, total = 0;
    const porLinha = new Uint16Array(h);
    for (let y = my; y < h - my; y++) for (let x = mx; x < w - mx; x++) {
      total++;
      const i = y * w + x;
      if (bg[i] - g[i] > 60 && g[i] < 170) { tinta++; porLinha[y]++; }
    }
    // faixa de texto = linha da imagem com vários pixels de tinta (pontinhos de sujeira não contam)
    let linhasTexto = 0;
    for (let y = my; y < h - my; y++) if (porLinha[y] >= 6) linhasTexto++;
    const frac = tinta / Math.max(1, total), nLinhas = linhasTexto / Math.max(1, h - 2 * my);
    // conservador: só é "em branco" se quase não houver tinta E nenhuma faixa de texto
    return { branca: frac < 0.0008 && nLinhas < 0.006, tinta: frac, linhas: nLinhas };
  }

  const api = { ehEmBranco, melhorar, binarizar, removerLinhas, medirNitidez, boxBlur };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Img = api;
})(typeof window !== 'undefined' ? window : globalThis);
