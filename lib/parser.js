/* Conferência de Laudos × Fechamento — motor de leitura e comparação.
 * Funções puras: rodam na extensão (window.Conf) e no Node (module.exports). */
(function (root) {
  'use strict';

  // ---------- utilidades de texto ----------
  const semAcento = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const norm = (s) => semAcento(s).toUpperCase().replace(/(?<=[A-Z])['’`´](?=[A-Z])/g, '').replace(/[^A-Z0-9]+/g, ' ').trim(); // SANT'ANA = SANTANA
  const PALAVRAS_VAZIAS = new Set(['DE', 'DA', 'DO', 'DAS', 'DOS', 'E', 'P', 'NO', 'NA', 'EM', 'DOSAGEM', 'PESQUISA']);
  const tokens = (s) => norm(s).split(' ').filter((t) => t && !PALAVRAS_VAZIAS.has(t));

  function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[n];
  }
  const sim = (a, b) => (a === b ? 1 : 1 - lev(a, b) / Math.max(a.length, b.length));

  /** Semelhança entre nomes de pessoas (0..1), tolerante a erros de OCR. */
  function simNome(a, b) {
    const A = norm(a).split(' ').filter((t) => t.length > 2 && !PALAVRAS_VAZIAS.has(t));
    const B = norm(b).split(' ').filter((t) => t.length > 2 && !PALAVRAS_VAZIAS.has(t));
    if (!A.length || !B.length) return 0;
    const score = (X, Y) => X.reduce((s, x) => s + Math.max(...Y.map((y) => sim(x, y))), 0) / X.length;
    return Math.min(score(A, B), score(B, A));
  }

  // ---------- código SIGTAP ----------
  /** Dígito verificador SIGTAP: soma(d_i * i) mod 11 (i = 1..9); 10 → 0 ou 1. */
  /** dígitos verificadores possíveis para os 9 primeiros dígitos (1, ou 2 quando o resto é 10: "0" ou "1") */
  const dvsDe = (nove) => [...'0123456789'].map((d) => nove + d).filter((c) => dvOk(c));
  function dvOk(code) {
    if (!/^\d{10}$/.test(code)) return false;
    let s = 0;
    for (let i = 0; i < 9; i++) s += +code[i] * (i + 1);
    const r = s % 11, dv = +code[9];
    return r === 10 ? dv === 0 || dv === 1 : r === dv;
  }
  const fmtCod = (c) => (/^\d{10}$/.test(c) ? `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4, 6)}.${c.slice(6, 9)}-${c[9]}` : c);
  /** código aceito: SIGTAP com dígito verificador certo, ou código de 8 dígitos de outra tabela */
  const codigoValido = (c) => dvOk(c) || /^[1-9]\d{7}$/.test(String(c || ''));
  const ehCodigoFat = (t) => /^(02\d{8}|[1-9]\d{7})$/.test(t);

  // ---------- catálogo (código → nomes) ----------
  function montarCatalogo(...fontes) {
    const mapa = new Map();
    for (const fonte of fontes) for (const [code, nomes] of Object.entries(fonte || {})) {
      if (!mapa.has(code)) mapa.set(code, new Set());
      for (const n of [].concat(nomes)) if (n) mapa.get(code).add(n);
    }
    const lista = [];
    for (const [code, nomes] of mapa) for (const nome of nomes) {
      const tk = tokens(nome);
      if (tk.length) lista.push({ code, nome, tk });
    }
    return { mapa, lista, conhecidos: new Set([...mapa.keys()].filter((c) => /^\d{10}$/.test(c))) };
  }

  /** Procura no catálogo o exame cujo nome está contido na linha. */
  function casarNome(linha, catalogo) {
    const tl = tokens(linha);
    if (!tl.length) return null;
    let melhor = null;
    for (const e of catalogo.lista) {
      let hit = 0;
      for (const t of e.tk) {
        const best = Math.max(...tl.map((x) => sim(t, x)));
        if (best >= 0.75) hit++;
      }
      const score = hit / e.tk.length;
      if (score < 0.8) continue;
      const cand = { code: e.code, nome: e.nome, score, hits: hit };
      if (!melhor || cand.hits > melhor.hits || (cand.hits === melhor.hits && cand.score > melhor.score)) melhor = cand;
    }
    return melhor;
  }

  // ---------- PDF: itens de texto → linhas ----------
  /** items: [{str, x, y}] de uma página (y cresce para cima, como no pdf.js). */
  function agruparLinhas(items, tol = 2) {
    const ord = items.filter((i) => i.str && i.str.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
    const linhas = [];
    for (const it of ord) {
      const l = linhas.find((L) => Math.abs(L.y - it.y) <= tol);
      if (l) l.itens.push(it); else linhas.push({ y: it.y, itens: [it] });
    }
    linhas.forEach((l) => {
      l.itens.sort((a, b) => a.x - b.x);
      // pdf.js às vezes junta palavras num item; quebra em tokens mantendo x aproximado
      const tk = [];
      for (const it of l.itens) {
        const partes = it.str.trim().split(/\s+/);
        const w = it.w || it.str.length * 4.5;
        partes.forEach((p, k) => tk.push({ str: p, x: it.x + (w * k) / partes.length }));
      }
      l.tokens = tk;
      l.texto = tk.map((t) => t.str).join(' ');
    });
    return linhas;
  }

  // ---------- Fechamento (faturamento analítico AFIP) ----------
  /** SUGESTÃO DE PEDIDO PELA FAMÍLIA DO LOTE (não precisa do fechamento). Os pedidos de um lote vêm em
   *  "famílias" com o começo igual (803…, 2603158…). Pedido lido que difere do começo de uma família em só 1
   *  dígito (8 lido como 6, 1 como 3…) ganha a sugestão com o dígito trocado; pedaço lido (pedido ilegível,
   *  ex.: "011611287") também, se encaixar numa família. É SÓ SUGESTÃO: sem o fechamento não dá para confirmar.
   *  Devolve Map(laudo → { sugestao, motivo }). */
  function sugestoesPedido(laudos) {
    const out = new Map();
    const porLote = new Map();
    for (const l of laudos) (porLote.get(l.lote || '') || porLote.set(l.lote || '', []).get(l.lote || '')).push(l);
    for (const lista of porLote.values()) {
      const peds = lista.map((l) => l.pedido).filter((p) => /^\d{10}$/.test(p || ''));
      // famílias: pedidos com os 4 primeiros dígitos iguais (2 ou mais) → começo comum de todos eles
      const grupos = new Map();
      for (const p of new Set(peds)) (grupos.get(p.slice(0, 4)) || grupos.set(p.slice(0, 4), []).get(p.slice(0, 4))).push(p);
      const fams = [];
      for (const g of grupos.values()) {
        if (g.length < 2) continue;
        let k = 4; while (k < 9 && g.every((p) => p[k] === g[0][k])) k++;
        fams.push({ pref: g[0].slice(0, k), n: g.length, membros: new Set(g) });
      }
      if (!fams.length) continue;
      const hamming = (a, b) => [...a].filter((c, i) => c !== b[i]).length;
      for (const l of lista) {
        const p = /^\d{10}$/.test(l.pedido || '') ? l.pedido : '';
        const parc = !p ? String(l.parcial || '').replace(/\D/g, '') : '';
        if (p && fams.some((f) => p.startsWith(f.pref))) continue; // é de uma família: ok
        const sug = new Set();
        for (const f of fams) {
          if (p && !f.membros.has(p) && hamming(p.slice(0, f.pref.length), f.pref) === 1) sug.add(f.pref + p.slice(f.pref.length));
          if (parc.length >= 8 && parc.length <= 10) {
            // o pedaço lido é o FIM do pedido (o começo foi o que sumiu): completa com o começo da família
            const c = f.pref.slice(0, 10 - parc.length) + parc;
            if (c.length === 10 && hamming(c.slice(0, f.pref.length), f.pref) <= 1) sug.add(f.pref + c.slice(f.pref.length));
          }
        }
        if (sug.size !== 1) continue;
        const [sugestao] = sug, fam = fams.find((f) => sugestao.startsWith(f.pref));
        if (peds.includes(sugestao)) continue; // já é pedido de outro laudo
        out.set(l, { sugestao, motivo: `${fam.n} pedido(s) deste lote começam com ${fam.pref}…; ${p ? `o lido (${p}) difere em 1 dígito` : `só deu para ler "${parc}"`}. Confira no papel.` });
      }
    }
    return out;
  }

  /** "Novembro/2026", "NOV/2026", "11/2026" → 202611 (para saber qual fechamento é o do mês e qual é o anterior) */
  const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  function chaveCompetencia(c) {
    const t = semAcento(String(c || '')).toLowerCase();
    let m = t.match(/([a-z]{3})[a-z]*\s*[\/\-.]?\s*(\d{4})/);
    if (m && MESES.includes(m[1])) return +m[2] * 100 + MESES.indexOf(m[1]) + 1;
    m = t.match(/(\d{1,2})\s*[\/\-.]\s*(\d{4})/);
    return m && +m[1] >= 1 && +m[1] <= 12 ? +m[2] * 100 + +m[1] : null;
  }

  /** paginas: [[{str,x,y,w}], ...] → { unidade, competencia, pedidos: {pedido: {...}} , avisos } */
  function lerFechamento(paginas) {
    const out = { unidade: null, unidades: [], competencia: null, pedidos: {}, avisos: [] };
    let atual = null, ultimoPorCol = {}, unidadeAtual = null;
    // onde cada pedido está no PDF (página + altura), para mostrar a folha do faturamento depois
    const marcarFonte = (p, pag, y) => {
      const f = p.fonte.find((x) => x.pag === pag);
      if (f) { f.yMax = Math.max(f.yMax, y); f.yMin = Math.min(f.yMin, y); } else p.fonte.push({ pag, yMax: y, yMin: y });
    };
    for (let pi = 0; pi < paginas.length; pi++) {
      const linhas = agruparLinhas(paginas[pi]);
      for (const L of linhas) {
        const t = L.texto;
        let m;
        if ((m = t.match(/Unidade de Atendimento\s+(\d+)\s*-\s*(.+?)(?:\s+-\s+.*)?$/i))) {
          unidadeAtual = { codigo: m[1], nome: m[2].trim() };
          if (!out.unidade) out.unidade = unidadeAtual;
          if (!out.unidades.some((u) => u.codigo === m[1])) out.unidades.push(unidadeAtual);
        }
        if (!out.competencia && (m = t.match(/Compet[eê]ncia:\s*(\S+)/i))) out.competencia = m[1];
        if ((m = t.match(/Pedido:\s*(\d+)/i))) {
          const nome = (t.match(/Nome:\s*(.+?)\s+D\/N:/i) || [])[1] || '';
          atual = out.pedidos[m[1]] = out.pedidos[m[1]] || { pedido: m[1], unidade: unidadeAtual?.codigo || null, nome: nome.trim(), data: (t.match(/Data:\s*(\S+)/i) || [])[1] || '', dn: (t.match(/D\/N:\s*(\S+)/i) || [])[1] || '', itens: [], totalInformado: null, fonte: [] };
          atual.fonte ||= [];
          marcarFonte(atual, pi + 1, L.y);
          ultimoPorCol = {};
          continue;
        }
        if (!atual) continue;
        if ((m = t.match(/Total de Procedimentos:\s*(\d+)/i))) { atual.totalInformado = +m[1]; marcarFonte(atual, pi + 1, L.y); atual = null; continue; }
        const tk = L.tokens;
        const consumidos = new Set(), colsComCodigo = new Set();
        for (let i = 0; i < tk.length; i++) {
          if (!ehCodigoFat(tk[i].str)) continue;
          // procura "qtd  CH  R$" depois do código, na mesma linha
          let q = null, j = i + 1, desc = [];
          for (; j < tk.length - 2; j++) {
            if (ehCodigoFat(tk[j].str)) break;
            if (/^\d+$/.test(tk[j].str) && /^\d+(\.\d+)?$/.test(tk[j + 1].str) && /^\d{1,3}(\.\d{3})*,\d{2}$/.test(tk[j + 2].str)) { q = j; break; }
            desc.push(tk[j].str);
          }
          const col = Math.round(tk[i].x / 10) * 10;
          const proxX = tk[(q != null ? q + 3 : j)]?.x; // começo da coluna da direita (não invade)
          const fimX = Math.min(q != null ? tk[q + 2].x + 30 : (tk[j - 1] || tk[i]).x + 40, proxX != null ? proxX - 4 : Infinity);
          const item = { code: tk[i].str, desc: desc.join(' '), qtd: q != null ? +tk[q].str : 1, valor: q != null ? tk[q + 2].str : '', x: tk[i].x, pag: pi + 1, y: L.y, x1: fimX };
          marcarFonte(atual, pi + 1, L.y);
          atual.itens.push(item);
          ultimoPorCol[col] = item; colsComCodigo.add(col);
          for (let k = i; k <= (q != null ? q + 2 : j - 1); k++) consumidos.add(k);
        }
        // continuação de descrição: palavras numa coluna que não tem código nesta linha
        tk.forEach((tok, k) => {
          if (consumidos.has(k) || /^\d+([.,]\d+)?$/.test(tok.str)) return;
          const col = Object.keys(ultimoPorCol).map(Number).filter((c) => c <= tok.x).sort((a, b) => b - a)[0];
          if (col == null || colsComCodigo.has(col)) return;
          const alvo = ultimoPorCol[col];
          if (tok.x > alvo.x + 40 && tok.x < alvo.x + 190) alvo.desc += ' ' + tok.str;
        });
      }
    }
    for (const p of Object.values(out.pedidos)) {
      const soma = p.itens.reduce((s, i) => s + i.qtd, 0);
      if (p.totalInformado != null && soma !== p.totalInformado) out.avisos.push(`Pedido ${p.pedido}: li ${soma} procedimentos, o PDF informa ${p.totalInformado}.`);
    }
    return out;
  }

  // ---------- Protocolo (texto de PDF ou de OCR) ----------
  const RE_CAB = /(?:^|\s)(\d{1,3})?\s*([0-9OIl]{10})\s+([0-9O]{2}[\/.\-][0-9O]{2}[\/.\-][0-9O]{4})\s*(.*)$/;

  /** Lê os dígitos do código no início da linha. Retorna { completo, padrao } onde
   *  padrao tem '?' nas posições que o OCR não leu (ex.: "0202?10465"). */


  // ---------- Ordem das folhas ----------
  /** O número do lote aparece impresso até 3 vezes no topo da folha: "Lote: 873474", embaixo do código de
   *  barras (linha do E-mail) e, na 1ª página, em "Protocolo: 873474". Cada leitura é um voto; leituras com
   *  1 dígito de diferença (OCR: "87347A") somam no número mais votado. */
  function votosDeLote(texto) {
    const t = String(texto || '').slice(0, 1500);
    const dig = (x) => x.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/\D/g, '');
    const votos = {};
    const add = (n, peso) => { n = dig(n); if (n.length >= 5 && n.length <= 7) votos[n] = (votos[n] || 0) + peso; };
    for (const m of t.matchAll(/Lote\s*[:.;]?\s*([0-9OoIl|]{5,7})(?![0-9])/gi)) add(m[1], 3);
    for (const m of t.matchAll(/Protocolo\s*[:.;]\s*([0-9OoIl|]{5,7})(?![0-9])/gi)) add(m[1], 3);
    // número do código de barras: 5–7 dígitos sozinhos no fim de uma linha do topo (antes de "Laudos emitidos")
    const topo = t.split(/\n/); const kFim = topo.findIndex((l) => /Laudos\s+emitidos/i.test(l));
    for (const linha of topo.slice(0, kFim >= 0 ? kFim : 10)) {
      if (/CEP|Telefone|CNPJ|Hora|Data|Endere|P[aá]gina|Regional|Unidade/i.test(linha)) continue;
      const m = linha.match(/(?:^|\s)(\d{5,7})\s*$/); if (m) add(m[1], 2);
    }
    // leitura com dígito a menos/a mais/trocado soma no número mais votado parecido
    const ks = Object.keys(votos).sort((a, b) => votos[b] - votos[a] || b.length - a.length);
    for (const k of [...ks].reverse()) {
      const alvo = ks.find((o) => o !== k && votos[o] != null && votos[o] >= votos[k] && lev(o, k) <= 1 && o.length !== k.length);
      if (alvo && votos[k] != null) { votos[alvo] += votos[k]; delete votos[k]; }
    }
    return votos;
  }
  /** Lote e "Página X de N" impressos no topo da folha (para reordenar folhas escaneadas fora de ordem). */
  function infoPagina(texto) {
    const t = String(texto || '').slice(0, 1500).replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, '0');
    const votos = votosDeLote(texto);
    const lote = Object.keys(votos).sort((a, b) => votos[b] - votos[a] || (b.length === 6) - (a.length === 6))[0] || null;
    const mp = t.match(/P[aá]g[i1l]na:?\s*(\d{1,2})\s*(?:de|d[eo]|\/)\s*(\d{1,2})/i);
    return { lote, votos, pagina: mp ? +mp[1] : null, de: mp ? +mp[2] : null };
  }
  /** paginas: [{id, texto}] na ordem em que foram escaneadas. Devolve o texto completo com as folhas
   *  agrupadas por lote (na ordem em que cada lote apareceu) e, dentro do lote, pela numeração. */
  function montarTextoProtocolo(paginas) {
    const info = paginas.map((p, i) => ({ ...p, ...infoPagina(p.texto), i }));
    // 1) folha com leituras divergentes: fica com o número que também aparece em outras folhas
    const freq = () => { const f = {}; for (const p of info) if (p.lote) f[p.lote] = (f[p.lote] || 0) + 1; return f; };
    let fq = freq();
    for (const p of info) {
      const alt = Object.keys(p.votos || {}).filter((c) => c !== p.lote && (fq[c] || 0) > 0);
      if (alt.length && (fq[p.lote] || 0) <= 1) { const melhor = alt.sort((a, b) => fq[b] - fq[a])[0]; p.loteCorrigido = p.lote; p.lote = melhor; fq = freq(); }
    }
    // 2) lote lido errado numa folha só ("875382" × "875302"): junta no lote parecido, mas SÓ se não houver
    //    conflito — lotes diferentes de verdade costumam ter números vizinhos (869863 × 869868)
    const paginasDe = (l) => info.filter((p) => p.lote === l);
    const alias = {};
    for (const l of Object.keys(fq)) {
      const minhas = paginasDe(l);
      const conflita = (o) => {
        const delas = paginasDe(o);
        if (minhas.some((a) => a.pagina != null && delas.some((b) => b.pagina === a.pagina))) return true; // mesma página duas vezes
        const deA = minhas.find((a) => a.de)?.de, deB = delas.find((b) => b.de)?.de;
        return deA && deB && deA !== deB; // "de N" diferente = outro lote
      };
      const alvo = Object.keys(fq).filter((o) => o !== l && lev(o, l) <= 1 && (fq[o] > fq[l] || (l.length !== 6 && o.length === 6)) && !conflita(o)).sort((a, b) => fq[b] - fq[a])[0];
      if (alvo && (l.length !== 6 || fq[l] === 1)) alias[l] = alvo;
    }
    for (const p of info) if (p.lote && alias[p.lote]) { p.loteCorrigido = p.loteCorrigido || p.lote; p.lote = alias[p.lote]; }
    // 3) folha sem lote legível: deduz pela numeração ("Página 3 de 4" que falta num lote de 4 páginas);
    //    sem isso, fica com o lote da folha escaneada antes, marcado como incerto
    const temPag = {}; for (const p of info) if (p.lote && p.pagina) (temPag[p.lote] ||= new Set()).add(p.pagina);
    // "de N" de cada lote = o valor que mais aparece (um "de 65" lido errado em vez de "de 6" não vale)
    const deDoLote = (l) => { const c = {}; for (const p of info) if (p.lote === l && p.de) c[p.de] = (c[p.de] || 0) + 1; const k = Object.keys(c).sort((a, b) => c[b] - c[a] || +b - +a)[0]; return k ? +k : 0; };
    for (const p of info) if (p.lote && p.de && p.pagina && p.pagina > p.de) p.pagina = null; // "Página 7 de 6": leitura errada
    const deDe = {}; for (const p of info) if (p.lote && p.de && !deDe[p.lote]) deDe[p.lote] = deDoLote(p.lote);
    for (let k = 0; k < info.length; k++) {
      const p = info[k]; if (p.lote) continue;
      let cands = p.pagina ? Object.keys(deDe).filter((l) => (!p.de || deDe[l] === p.de) && p.pagina <= deDe[l] && !temPag[l]?.has(p.pagina)) : [];
      const ant = info.slice(0, k).reverse().find((x) => x.lote)?.lote, prox = info.slice(k + 1).find((x) => x.lote)?.lote;
      if (cands.length > 1) cands = cands.filter((l) => l === ant || l === prox);
      const escolhido = cands.length === 1 ? cands[0] : (p.pagina && ant && temPag[ant]?.has(p.pagina) ? null : ant || null);
      if (escolhido) { p.lote = escolhido; p.loteIncerto = true; if (p.pagina) (temPag[escolhido] ||= new Set()).add(p.pagina); }
    }
    // 3b) folhas com lote mas sem número de página legível ("PAgina: 5 de 5" apagado): se o lote tem
    //     tantos buracos na numeração quantas folhas sem número, elas são esses buracos, na ordem do scan
    for (const l of Object.keys(deDe)) {
      const sem = info.filter((p) => p.lote === l && p.pagina == null).sort((a, b) => a.i - b.i);
      if (!sem.length) continue;
      const tem = temPag[l] || new Set();
      const buracos = Array.from({ length: deDe[l] }, (_, k) => k + 1).filter((n) => !tem.has(n));
      if (buracos.length !== sem.length) continue;
      sem.forEach((p, k) => { p.pagina = buracos[k]; p.de = p.de || deDe[l]; p.paginaDeduzida = true; (temPag[l] ||= new Set()).add(p.pagina); });
    }
    // 4) FOLHA REPETIDA (escaneada duas vezes, PDFs juntados com páginas iguais): mesma folha = mesmo lote e
    //    página E os mesmos pedidos/códigos. Fica só a leitura melhor; a outra não vira laudo repetido.
    const assinatura = (t) => {
      const ped = new Set((String(t).match(/(?<!\d)\d{10}(?!\d)/g) || []).filter((x) => !/^0?2020/.test(x)));
      const cod = new Set((String(t).replace(/[Oo]/g, '0').match(/\d{2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{3}\s*[-–—]?\s*\d/g) || []).map((x) => x.replace(/\D/g, '')));
      return { ped, cod, peso: cod.size + ped.size * 2 };
    };
    const jac = (a, b) => { if (!a.size && !b.size) return 0; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };
    const repetidas = [];
    for (const p of info) p.assin = assinatura(p.texto);
    for (let a = 0; a < info.length; a++) {
      const A = info[a]; if (A.repetida) continue;
      for (let b = a + 1; b < info.length; b++) {
        const B = info[b]; if (B.repetida) continue;
        const mesmaFolha = A.lote && A.lote === B.lote && A.pagina != null && A.pagina === B.pagina;
        const sp = jac(A.assin.ped, B.assin.ped), sc = jac(A.assin.cod, B.assin.cod);
        // com lote+página iguais basta conteúdo parecido; senão exige os mesmos pedidos e exames
        const igual = mesmaFolha ? (sp >= 0.5 || (!A.assin.ped.size && !B.assin.ped.size && sc >= 0.7))
          : A.assin.ped.size >= 1 && sp >= 0.8 && sc >= 0.6; // um pedido só aparece uma vez no protocolo
        if (!igual) continue;
        const [fica, sai] = B.assin.peso > A.assin.peso ? [B, A] : [A, B];
        sai.repetida = fica.id; repetidas.push({ id: sai.id, igualA: fica.id, lote: fica.lote, pagina: fica.pagina });
        if (sai === A) break;
      }
    }
    for (let k = info.length - 1; k >= 0; k--) if (info[k].repetida) info.splice(k, 1);
    const ordemLote = new Map();
    for (const p of info) { p.loteGrupo = p.lote; if (p.lote && !ordemLote.has(p.lote)) ordemLote.set(p.lote, ordemLote.size); }
    const ord = [...info].sort((a, b) => {
      const la = a.loteGrupo ? ordemLote.get(a.loteGrupo) : 1e6, lb = b.loteGrupo ? ordemLote.get(b.loteGrupo) : 1e6;
      if (la !== lb) return la - lb;
      if (a.pagina != null && b.pagina != null && a.pagina !== b.pagina) return a.pagina - b.pagina;
      return a.i - b.i;
    });
    const fora = ord.some((p, k) => k > 0 && ord[k - 1].i > p.i);
    // páginas que faltaram no scan (pela numeração "Página X de N")
    const porLote = {};
    for (const p of info) if (p.lote && p.pagina) { const o = (porLote[p.lote] ||= { de: 0, tem: new Set() }); o.tem.add(p.pagina); }
    for (const [l, o] of Object.entries(porLote)) { const c = {}; for (const p of info) if (p.lote === l && p.de) c[p.de] = (c[p.de] || 0) + 1; o.de = +(Object.keys(c).sort((a, b) => c[b] - c[a] || +b - +a)[0] || 0); for (const n of o.tem) if (n > o.de) o.de = n; }
    const paginasFaltando = Object.entries(porLote).map(([lote, o]) => ({ lote, de: o.de, faltam: Array.from({ length: o.de }, (_, k) => k + 1).filter((n) => !o.tem.has(n)) })).filter((x) => x.faltam.length);
    const lidoComo = {}; for (const p of info) if (p.loteCorrigido && p.loteCorrigido !== p.lote) lidoComo[p.loteCorrigido] = p.lote;
    return { texto: ord.map((p) => `@@PAG ${p.id}@@\n${p.texto}`).join('\n'), reordenou: fora, alias: lidoComo, paginasFaltando, repetidas,
      paginas: ord.map((p) => ({ id: p.id, lote: p.lote, loteIncerto: !!p.loteIncerto, loteLido: p.loteCorrigido || null, pagina: p.pagina, de: p.de })) };
  }

  // ---------- Nome do paciente ----------
  const PARTICULAS = new Set(['DA', 'DE', 'DO', 'DAS', 'DOS', 'E', 'DI', 'DU']);
  /** Tira sujeira de OCR do nome (tiques de caneta lidos como "ns", "cruaÁ", "Ê", "AA"…).
   *  No protocolo os nomes vêm em MAIÚSCULAS: palavra com minúscula, número ou símbolo é ruído. */
  function limparNome(bruto) {
    let ws = String(bruto || '').replace(/[|_~^`´"“”'’*•·.,;:!?()\[\]{}<>\\/=+-]+/g, ' ').split(/\s+/).filter(Boolean);
    ws = ws.filter((w) => /^[A-ZÀ-ÖØ-Ý]+$/.test(w));
    while (ws.length && ws[ws.length - 1].length <= 2 && !PARTICULAS.has(ws[ws.length - 1])) ws.pop(); // "AA", "TC", "Ê" no fim
    while (ws.length && PARTICULAS.has(ws[ws.length - 1])) ws.pop();
    while (ws.length > 2 && ws[0].length <= 2 && !PARTICULAS.has(ws[0]) && !/^(JO|LU|LI|BO|ZE|RO|FE|DI|MA|ED)$/.test(ws[0])) ws.shift(); // "SS KAMILA"
    while (ws.length && ws[0].length === 1) ws.shift();
    return ws.join(' ');
  }
  const RE_DATA = /([0-9O]{2})\s*[\/.\-]\s*([0-9O]{2})\s*[\/.\-]\s*([0-9O]{4})/;
  const RE_COD_EXAME = /\d{1,2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{2,3}\s*[-–—]/;
  /** Cabeçalho que o OCR leu mal (pedido com marca-texto, dígito faltando): tem data + nome em
   *  maiúsculas e nenhum código de exame. Devolve { seq, pedido (10 dígitos ou ''), parcial, data, nome }. */
  const dataPlausivel = (d, m, a) => { const [D, M, A] = [d, m, a].map((x) => +String(x).replace(/O/g, '0')); return D >= 1 && D <= 31 && M >= 1 && M <= 12 && A >= 1990 && A <= 2099; };
  function cabecalhoAlternativo(l) {
    if (RE_COD_EXAME.test(l)) return null;
    const md = l.match(RE_DATA);
    if (!md) {
      // data ilegível ("28/0  6", "a70/ARS"): número de 10 dígitos solto só existe no cabeçalho
      const mp = l.match(/^\W{0,3}(\d{1,3})?\s*[:.,;\/|\-–—]?\s*([0-9OIl]{10})(?![\d.,])(.*)$/);
      if (!mp) return null;
      const pedido = mp[2].replace(/O/g, '0').replace(/[Il]/g, '1');
      if (!/^\d{10}$/.test(pedido)) return null;
      const nome = limparNome(mp[3]);
      if (nome.split(' ').filter((w) => w.length >= 2).length < 2 || nome.length < 8) return null;
      return { seq: mp[1] || '', pedido, parcial: '', data: '', nome, dataIlegivel: true };
    }
    const antes = l.slice(0, md.index), depois = l.slice(md.index + md[0].length);
    // código de exame com um ponto/traço perdido no OCR vira "data" ("02.02.01046-5" → 02/02/0104):
    // data de pedido tem ano 19xx/20xx, mês 1–12 e dia 1–31; e "02.02.01…" é o começo de um código SIGTAP
    if (!dataPlausivel(md[1], md[2], md[3])) return null;
    if (/(?:^|[^\d])0?2\s*[.,]\s*0?[1-9]\s*[.,]\s*\d{2}/.test(l.replace(/[Oo]/g, '0'))) return null;
    const nome = limparNome(depois);
    if (nome.split(' ').filter((w) => w.length >= 2).length < 2 || nome.length < 8) return null;
    const dig = antes.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/[^\d\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
    let seq = '', parcial = '';
    for (const d of dig) { if (d.length >= 6) parcial = d; else if (!parcial && d.length <= 3) seq = d; }
    return { seq, pedido: /^\d{10}$/.test(parcial) ? parcial : '', parcial: /^\d{10}$/.test(parcial) ? '' : parcial, data: `${md[1]}/${md[2]}/${md[3]}`.replace(/O/g, '0'), nome };
  }

  /** Onde começa o NOME do exame na linha: 1ª palavra de 3+ letras, ou palavra curta de letras
   *  ("CA 15-3", "T3", "PSA") logo depois do código. Números do nome ("15-3", "125") não são código. */
  function inicioNome(linha) {
    // carimbo/rabisco ANTES do código ("a PIDO 02.02.01.031-7 CREATININA", "CONFES 1 02.02…"):
    // o nome só pode começar depois do código
    const semO = linha.replace(/[Oo]/g, '0');
    const posCod = semO.search(/\d{1,2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{2}\s*[.,]\s*\d{3}|(?:^|\s)[1-9]\d{7}(?=\s|$)/);
    const antes = linha.search(/[A-ZÀ-Ú]{3,}/i);
    if (posCod > 0 && antes >= 0 && antes < posCod) {
      const r = inicioNome(linha.slice(posCod));
      return r < 0 ? -1 : posCod + r;
    }
    let corte = antes;
    const re = /(\d[\d.,\-–—\s]*\d)\s+([A-ZÀ-Ú][A-ZÀ-Ú0-9]+)(?=[\s\-(]|$)/gi;
    let m;
    while ((m = re.exec(linha))) {
      if (/^[OoIlSB][\dOoIlSB]*$/.test(m[2])) continue; // "OO", "I1", "S5": dígitos lidos como letra
      if (m[1].replace(/\D/g, '').length < 6) continue; // precisa vir depois de um código
      const k = m.index + m[0].length - m[2].length;
      if (corte < 0 || k < corte) corte = k;
      break;
    }
    return corte;
  }
  function extrairCodigo(linha) {
    let pref = linha;
    const corte = inicioNome(linha);
    if (corte > 0) pref = linha.slice(0, corte);
    const base = pref.replace(/[Oo]/g, '0').replace(/[Il]/g, '1').replace(/B/g, '8').replace(/S/g, '5');
    // 1ª tentativa: símbolo estranho é sobra (")" a mais); 2ª: símbolo ocupa o lugar de um dígito
    for (const limpo of [base.replace(/[)\](|}]/g, ''), base.replace(/[)\](|}]/g, '?')]) {
      const m = limpo.match(/([\d?]{0,2})\s*[.,]\s*([\d?]{2})\s*[.,]\s*([\d?]{2})\s*[.,]\s*([\d?]{3})\s*[-–—~=]\s*([\d?])/) ||
                limpo.match(/([\d?]{0,2})\s*[.,]?\s*([\d?]{2})\s*[.,]\s*([\d?]{2})\s*[.,]\s*([\d?]{3})\s*[-–—~=]?\s*(\d)\b/);
      if (!m) continue;
      // 1º bloco com 3 dígitos ("021.02.03.078-4": um "1" a mais): o regex pegou só "21" e o código viraria
      // 21.02… (dígito verificador até bate). Devolve os 11 dígitos para testar tirar cada um.
      if (m[1]?.length === 2 && (m.index || 0) > 0 && /\d/.test(limpo[m.index - 1])) {
        const onze = limpo[m.index - 1] + limpo.slice(m.index).replace(/\D/g, '').slice(0, 10);
        if (onze.length === 11 && !onze.includes('?')) {
          // sugestão sem catálogo: tira o 2º ou 3º dígito, o código fica "0X…" com dígito verificador certo (02 primeiro)
          const sug = [onze.slice(0, 2) + onze.slice(3), onze[0] + onze.slice(2)].find((c) => /^0[1-9]/.test(c) && dvOk(c)) || null;
          return { completo: null, padrao: null, extra: onze, sugestao: sug };
        }
      }
      let d = (m[1] || '') + m[2] + m[3] + m[4] + m[5];
      if (d.length < 10) d = '0202'.slice(0, 10 - d.length) + d; // "2.02.01.064-3" → 0202010643
      d = d.slice(-10);
      const brutos = limpo.slice(m.index || 0).replace(/\D/g, ''); // do início do código até o nome do exame
      const extra = brutos.length === 11 ? brutos : null; // um dígito a mais em algum bloco
      return d.includes('?') ? { completo: null, padrao: d, extra } : { completo: d, padrao: null, extra };
    }
    // DÍGITO VERIFICADOR APAGADO ("02.02.12.008-", "02.02.02.038:"): faixa branca vertical do scanner comeu a
    // última coluna. Os 9 primeiros dígitos estão inteiros; o verificador é CALCULADO (soma ponderada mod 11).
    const sd = base.replace(/[)\](|}]/g, '').match(/(?:^|[^\d])(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{3})\s*[-–—~=:.;·]?[\s.,;:·]*$/);
    if (sd) { const nove = sd.slice(1, 5).join(''); return { completo: null, padrao: nove + '?', semDV: nove }; }
    const limpo = base.replace(/[)\](|}]/g, '');
    // código pela metade: pega o trecho numérico final (ex.: "1.046-5", "3102 010651")
    // código de 8 dígitos (tabela própria/CBHPM, ex.: 4.03.02.60-1 ou 40302601)
    const m8 = limpo.match(/(?:^|\s)(\d)\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{2})\s*[.,]\s*(\d{2})\s*[-–—]\s*(\d)(?!\d)/) || limpo.match(/(?:^|\s)([1-9]\d{7})\s*$/);
    if (m8) return { completo: m8.slice(1).filter(Boolean).join(''), padrao: null, oito: true };
    const fim = limpo.match(/(\d[\d.,\s\-–—~=]*\d)\s*$/);
    if (!fim) return null;
    let trecho = fim[1].trim();
    if (!/[.\-–—]|\d{5,}/.test(trecho)) return null; // só um número solto (qtd, ruído)
    // dígito a mais (ex.: "02.02.01.0590-3"): devolve os 11 dígitos para testar a remoção de cada um
    const todos = trecho.replace(/\D/g, '');
    if (todos.length === 11 && /^0?2?0?2/.test(todos)) return { completo: null, padrao: null, extra: todos };
    const blocos = trecho.split(/\s+/);
    const digitos = (blocos.length > 1 ? blocos.slice(-2) : blocos).join('').replace(/\D/g, '');
    if (digitos.length < 4) return null;
    const ult = digitos.slice(-6);
    const padrao = ('0202' + '??????').slice(0, 10 - ult.length) + ult;
    return { completo: null, padrao };
  }

  /** Recupera o código usando só números: dígito verificador + códigos conhecidos
   *  (fechamento, catálogo). Retorna a lista de candidatos. */
  function candidatosCodigo(lido, conhecidos) {
    const out = new Set();
    if (lido.completo) {
      const c = lido.completo;
      for (let i = 0; i < 10; i++) for (let v = 0; v <= 9; v++) {
        if (+c[i] === v) continue;
        const t = c.slice(0, i) + v + c.slice(i + 1);
        if (dvOk(t) && conhecidos.has(t)) out.add(t);
      }
    }
    if (lido.extra) {
      for (let i = 0; i < lido.extra.length; i++) {
        const t = lido.extra.slice(0, i) + lido.extra.slice(i + 1);
        if (dvOk(t) && conhecidos.has(t)) out.add(t);
      }
    }
    if (!lido.completo && lido.padrao && (lido.padrao.match(/\?/g) || []).length <= 1) { // no máximo 1 dígito ilegível (com 2 é fácil cair num código errado)
      const re = new RegExp('^' + lido.padrao.replace(/\?/g, '\\d') + '$');
      for (const c of conhecidos) if (re.test(c) && dvOk(c)) out.add(c);
    }
    return [...out];
  }

  /** Lê o protocolo "Laudos emitidos". catalogo vem de montarCatalogo(). */

  /** laudos têm número de ordem dentro do lote (1, 2, 3…): número pulado = cabeçalho não lido.
   *  Só acusa quando o lote tem menos laudos do que o "Total de laudos" impresso. */
  function calcularLacunas(prot) {
    const lacunas = [];
    for (const lt of prot.lotes || []) {
      const ls = prot.laudos.filter((l) => l.lote === lt.lote);
      const seqs = ls.filter((l) => /^\d{1,3}$/.test(l.seq)).map((l) => +l.seq);
      if (!seqs.length) continue;
      const max = Math.max(lt.totalLaudos || 0, ...seqs);
      if (max > 300) continue;
      const tem = new Set(seqs), faltam = [];
      for (let n = 1; n <= max; n++) if (!tem.has(n)) faltam.push(n);
      if (faltam.length && (lt.totalLaudos == null || ls.length < lt.totalLaudos)) lacunas.push({ lote: lt.lote, faltam, total: lt.totalLaudos, lidos: ls.length });
    }
    return lacunas;
  }

  /** opts.paginas: [{id, lote, pagina, de}] de montarTextoProtocolo (para saber de folhas que faltaram) */
  function lerProtocolo(texto, catalogo, opts = {}) {
    const infoPag = new Map((opts.paginas || []).map((x) => [x.id, x]));
    const presentes = {}; for (const x of opts.paginas || []) if (x.lote && x.pagina) (presentes[x.lote] ||= new Set()).add(x.pagina);
    const out = { lote: null, lotes: [], unidadeColeta: null, unidadesColeta: [], totalLaudos: null, totalProcedimentos: null, laudos: [], avisos: [] };
    let loteAtual = null, unidadeAtual = null;
    const linhas = String(texto).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let atual = null, ultimaMaiuscula = '', emResumo = false, paginaAtual = null;
    const ultimoDoLote = {};
    let folhaSemAnterior = null;
    let loteIncerto = false, topoDaFolha = false;
    const novoLaudo = (dados) => { linhaDeCab = false; atual = { seq: '', pedido: '', data: '', nome: '', itens: [], pagina: paginaAtual, lote: loteAtual?.lote || null, ...(loteIncerto ? { loteIncerto: true } : {}), unidade: unidadeAtual?.codigo || null, ...dados }; out.laudos.push(atual); if (atual.lote) ultimoDoLote[atual.lote] = atual; };
    /** entra no lote da folha: unidade/totais por lote e para quem vão os exames do topo da folha */
    const entrarNoLote = (lote) => {
      loteAtual = out.lotes.find((x) => x.lote === lote) || (out.lotes.push({ lote, unidade: null, totalLaudos: null, totalProcedimentos: null }), out.lotes[out.lotes.length - 1]);
      out.lote = out.lote || lote;
      unidadeAtual = loteAtual.unidade; // página de continuação não repete a unidade
      // exames no topo de uma folha de continuação pertencem ao último paciente DESTE lote —
      // a não ser que a folha anterior do lote não tenha vindo no scan
      const ip = infoPag.get(paginaAtual);
      const anteriorFaltando = ip && ip.pagina > 1 && presentes[lote] && !presentes[lote].has(ip.pagina - 1);
      if (anteriorFaltando) { atual = null; folhaSemAnterior = ip.pagina - 1; }
      else if (!atual || atual.lote !== lote) atual = ultimoDoLote[lote] || null;
    };

    // linha que pode ser um cabeçalho de paciente mal lido: data, nº com 8+ dígitos, ou nome de pessoa
    // (2+ palavras, sem número, que não é nome de exame). "SIFILIS", "HIDROXI" (continuação) não contam.
    let linhaDeCab = false;
    const pareceCab = (l) => {
      const d = l.replace(/[Oo](?=[\dOo\/.\-])|(?<=[\d\/.\-])[Oo]/g, '0');
      if (/0?2\s*[.,:;]\s*0?[1-9]\s*[.,:;]\s*\d{2}/.test(d)) return false; // código de exame (02.02.01…), não data
      if (/\d{2}\s*\/\s*\d{2}\s*\/\s*\d{2,4}/.test(d) || /(?:^|\D)[1-9]\d{7,}/.test(d.replace(/[\s.,]/g, ''))) return true;
      const pal = (l.match(/[A-Za-zÀ-ú]{2,}/g) || []);
      return !/\d/.test(l) && pal.length >= 2 && pal.join('').length >= 10 && !casarNome(l, catalogo);
    };
    for (let li = 0; li < linhas.length; li++) {
      const l = linhas[li];
      let m;
      if ((m = l.match(/^@@PAG (\S+)@@$/))) {
        paginaAtual = m[1]; emResumo = false;
        // o lote da folha já foi decidido por votação (Lote / código de barras / Protocolo) ao montar o texto
        const ip = infoPag.get(paginaAtual);
        loteIncerto = !!ip?.loteIncerto;
        if (ip?.lote) entrarNoLote(ip.lote);
        // a AFIP não divide laudo entre folhas: exame no topo de uma folha, antes do 1º cabeçalho, é de um
        // paciente cujo cabeçalho o OCR não leu — vira laudo próprio NESTA folha (e não é grudado no
        // último paciente da folha anterior). Se for mesmo do anterior, o comparar junta de volta.
        if (ip) { atual = null; topoDaFolha = true; }
        continue;
      }
      if (/Resumo\s*(de\s*)?Lote|C[oó]digo\s+do\s+Exame/i.test(l)) { emResumo = true; continue; }
      if (/Laudos emitidos/i.test(l)) emResumo = false;
      if (emResumo) continue; // página de resumo do lote: não é laudo
      // um upload pode ter vários lotes (de unidades diferentes): guarda unidade e totais por lote
      if ((m = l.match(/Lote:?\s*(\d{5,})/i))) {
        if (!infoPag.get(paginaAtual)?.lote) entrarNoLote(m[1]); // texto sem marcação de folha (testes / colado)
        continue;
      }
      if ((m = l.match(/Coleta:?\s*(\d{3,5})\s*-\s*(.+?)(?:\s+-\s+|$)/i))) {
        const u = { codigo: m[1], nome: m[2].replace(/^USP\b/, 'USF').replace(/[^A-Za-zÀ-ú0-9]+$/, '').trim() };
        unidadeAtual = u; out.unidadeColeta = out.unidadeColeta || u;
        if (loteAtual && !loteAtual.unidade) loteAtual.unidade = u;
        if (!out.unidadesColeta.some((x) => x.codigo === u.codigo)) out.unidadesColeta.push(u);
      }
      if ((m = l.match(/Total de laudos:?\s*(\d+)/i)) && loteAtual && loteAtual.totalLaudos == null) loteAtual.totalLaudos = +m[1];
      if ((m = l.match(/Total de procedimentos:?\s*(\d+)/i)) && loteAtual && loteAtual.totalProcedimentos == null) loteAtual.totalProcedimentos = +m[1];
      if (/Laudos emitidos|Medicina Diagn|Endere[cç]o|Telefone|CNPJ|Regional|P[aá]gina:|Pedido\s+Dt/i.test(l)) continue;
      // rodapé da última folha ("Entregue por / Recebido por / Assinatura / Pacientes já impressos")
      if (/Entreg[uv]e\s+p|Receb[il1]do\s+p|Assinatura|Pacientes\s+j[aá]\s+impress|Data\s*\/\s*Hora\s+do/i.test(l)) continue;

      // cabeçalho de paciente: "<seq> <pedido 10 dígitos> <data> <NOME>"
      if ((m = l.match(RE_CAB)) && !/\d{2}\.\d{2}\.\d{2}/.test(l)) {
        const pedido = m[2].replace(/O/g, '0').replace(/[Il]/g, '1');
        let nome = limparNome(m[4]);
        if (nome.length < 5) {
          const prox = linhas[li + 1] || '';
          nome = /^[A-ZÀ-Ú ]{8,}$/.test(prox) ? limparNome(prox) : ultimaMaiuscula;
        }
        novoLaudo({ seq: m[1] || '', pedido, data: m[3].replace(/O/g, '0'), nome }); folhaSemAnterior = null; topoDaFolha = false;
        continue;
      }
      // cabeçalho mal lido (pedido com marca-texto/ilegível): data + nome, sem código de exame
      const alt = cabecalhoAlternativo(l);
      if (alt && !((casarNome(alt.nome, catalogo)?.score >= 1) && casarNome(alt.nome, catalogo).hits >= 2)) { // "nome" que é nome de exame (GGT GAMA GLUTAMIL…) não é paciente
        novoLaudo({ ...alt, pedidoIlegivel: !alt.pedido }); folhaSemAnterior = null; topoDaFolha = false;
        if (!alt.pedido) out.avisos.push(`Pedido de ${alt.nome} ilegível no papel${alt.parcial ? ` (li só "${alt.parcial}")` : ''}: vou procurar pelo nome no fechamento.`);
        continue;
      }
      if (/^[A-ZÀ-Ú ]{8,}$/.test(l) && !/[0-9]/.test(l)) ultimaMaiuscula = limparNome(l);

      // linha de exame — identificação sempre pelo CÓDIGO
      const lido = extrairCodigo(l);
      const conhecidos = catalogo.conhecidos;
      let item = null;
      // "02.02.01.0368-4": um dígito a mais faz o regex pegar "…036" + "8" (dígito verificador até bate). Se o
      // código lido não é conhecido e tirar UM dígito dá um código conhecido, vale esse.
      const doExtra = lido?.completo && lido.extra && !catalogo.conhecidos.has(lido.completo) ? candidatosCodigo({ extra: lido.extra }, catalogo.conhecidos) : [];
      const dvs = lido?.semDV ? dvsDe(lido.semDV) : [];
      const dvConhecido = dvs.filter((c) => catalogo.conhecidos.has(c) && !(atual && atual.itens.some((i) => i.code === c)));
      if (dvs.length === 1 || dvConhecido.length === 1) {
        const c = dvs.length === 1 ? dvs[0] : dvConhecido[0];
        item = { code: c, status: 'corrigido', motivo: `o dígito verificador está apagado no papel (${fmtCod(c).slice(0, -1)}?); calculado pelos outros 9 dígitos: ${fmtCod(c)}` };
      } else if (dvs.length > 1) {
        item = { code: '', status: 'duvida', opcoes: dvs, motivo: `o dígito verificador está apagado no papel (${fmtCod(dvs[0]).slice(0, -1)}?); pode ser ${dvs.map(fmtCod).join(' ou ')}` };
      } else if (doExtra.length === 1) {
        item = { code: doExtra[0], status: 'corrigido', motivo: `OCR leu ${lido.extra} (um dígito a mais); o único código conhecido tirando um dígito é ${fmtCod(doExtra[0])}` };
      } else if (lido && lido.completo && (dvOk(lido.completo) || lido.oito)) {
        item = { code: lido.completo, status: 'ok' };
      } else if (lido) {
        // descarta candidatos que já estão neste laudo (o mesmo exame não se repete)
        // o nome da linha só VETA (nunca escolhe): candidato de outro exame conhecido é descartado
        const conceitosLinha = conceitosDe(l);
        const conflita = (c) => {
          if (!conceitosLinha.size || !catalogo.mapa.has(c)) return false;
          const cc = new Set([...catalogo.mapa.get(c)].flatMap((n) => [...conceitosDe(n)]));
          return cc.size > 0 && ![...cc].some((x) => conceitosLinha.has(x));
        };
        const cands = candidatosCodigo(lido, conhecidos).filter((c) => !(atual && atual.itens.some((i) => i.code === c)) && !conflita(c));
        const lidoTxt = lido.completo ? fmtCod(lido.completo) : lido.extra ? lido.extra : lido.padrao;
        // linha com cara de código SIGTAP (02.02.xx.xxx) nunca é descartada: vira dúvida
        const temCaraDeCodigo = /0?2\s*[.,]\s*0?[1-9]\s*[.,]\s*[\d?]{2}\s*[.,]\s*[\d?]{3}/.test(l.replace(/[Oo]/g, '0'));
        const pareceExame = cands.length || lido.sugestao || casarNome(l, catalogo) || temCaraDeCodigo;
        if (!pareceExame) { if (pareceCab(l)) linhaDeCab = true; continue; } // CEP, telefone, nº de lote etc.
        if (cands.length === 1) item = { code: cands[0], status: 'corrigido', motivo: `OCR leu ${lidoTxt}; o único código válido (dígito verificador) e conhecido é ${fmtCod(cands[0])}` };
        else if (!cands.length && lido.sugestao) item = { code: lido.sugestao, status: 'corrigido', motivo: `OCR leu ${lidoTxt} (um dígito a mais no começo); o código com dígito verificador certo é ${fmtCod(lido.sugestao)}` };
        else item = { code: '', status: 'duvida', opcoes: cands, motivo: cands.length ? `OCR leu ${lidoTxt}; pode ser ${cands.map(fmtCod).join(' ou ')}` : `OCR leu ${lidoTxt} (inválido) — digite o código` };
      } else {
        // nenhum número legível: só cria a linha se o texto for de um exame (dica pelo nome, não aplicada)
        const dica = casarNome(l, catalogo);
        if (dica && dica.score === 1 && (/[-–—.]\s*\d|\d{3}/.test(l) || dica.hits >= 2)) item = { code: '', status: 'duvida', dica: dica.code, motivo: `Código ilegível — pelo texto parece ${fmtCod(dica.code)}; confirme digitando o código` };
      }
      if (!item) { if (pareceCab(l)) linhaDeCab = true; continue; } // continuação de nome ("HIDROXI", "SIFILIS") ou ruído

      // nome do exame: o do catálogo quando o código é conhecido; senão o texto depois do código
      // código de 8 dígitos (tabela própria) pode ser o MESMO para exames diferentes (40316378 = CA 15-3,
      // CA 19-9, CA 72-4): aí vale o nome impresso no papel, não o do catálogo
      const compartilhado = /^\d{8}$/.test(item.code) && new Set([...(catalogo.mapa.get(item.code) || [])].map(norm)).size > 1;
      const nomeCat = catalogo.mapa.get(item.code) && !compartilhado ? [...catalogo.mapa.get(item.code)][0] : '';
      const ini = inicioNome(l);
      let desc = ini > 0 ? l.slice(ini) : /\d{3}\s*[-–—~=]\s*\w/.test(l) ? l.replace(/^.*?\d{3}\s*[-–—~=]\s*\w\s*/, '') : l;
      desc = desc.replace(/[^A-ZÀ-Ú0-9()]+$/i, '').replace(/(\s+\S{1,2})+$/, (m) => (/\b(I|C|E2|AG)$/.test(m.trim()) ? m : '')).trim();
      item.desc = nomeCat || desc;

      if (!atual) {
        novoLaudo({ semCabecalho: true, ...(topoDaFolha ? { topoDaFolha: true } : {}), ...(folhaSemAnterior ? { continuaEmFolhaFaltando: `começa na pág. ${folhaSemAnterior}` } : {}) });
        if (!folhaSemAnterior) out.avisos.push('Encontrei exames antes de qualquer cabeçalho de paciente (início de página?). Confira o primeiro laudo.');
      }
      topoDaFolha = false;
      item.pagina = paginaAtual;
      folhaSemAnterior = null;
      if (item.code && atual.itens.some((i) => i.code === item.code)) {
        // exame repetido = provavelmente começou outro paciente cujo cabeçalho o OCR não leu
        novoLaudo({ semCabecalho: true });
        out.avisos.push('Um cabeçalho de paciente não foi lido; criei um laudo "sem cabeçalho". Preencha pedido e nome na revisão.');
      }
      // quantidade impressa antes do código ("2  02.02.01.038-4 FERRITINA", "7 02.02.03.103-9 …")
      const mq = l.match(/^\s*(\d{1,2})\s+(?=[\dOo]{1,2}\s*[.,]|[1-9]\d{7}\b)/);
      // qtd de 2 dígitos ("21", "11") é o "1" com um risco/sujeira grudado: na AFIP a quantidade é 1 a 9
      item.qtd = mq && +mq[1] >= 1 && +mq[1] <= 9 ? +mq[1] : 1;
      if (mq && +mq[1] > 9) item.qtdLida = +mq[1];
      // entre o exame anterior e este havia uma linha com cara de cabeçalho que não foi lida como cabeçalho
      // (data, nº de pedido ou nome de pessoa): é a única prova no papel de um paciente escondido no meio
      if (linhaDeCab && atual.itens.length) item.aposCabIlegivel = true;
      linhaDeCab = false;
      atual.itens.push(item);
    }
    // (não marca mais o último laudo de uma folha como "continua na folha que faltou": a AFIP não divide
    //  laudo entre folhas — conferido em 45 folhas reais. Só avisa quando a folha COMEÇA com exames sem
    //  cabeçalho e a folha anterior não veio, que é prova de verdade.)
    // LAUDO REPETIDO (mesma folha escaneada duas vezes e não reconhecida como repetida): mesmo pedido e
    // praticamente os mesmos exames = o mesmo laudo lido duas vezes. Fica a leitura com mais códigos válidos.
    out.repetidos = [];
    const codsDe = (l) => new Set(l.itens.map((i) => i.code).filter(Boolean));
    const jacL = (a, b) => { if (!a.size && !b.size) return 1; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };
    const porPed = {};
    for (const l of out.laudos) if (/^\d{10}$/.test(l.pedido)) (porPed[l.pedido] ||= []).push(l);
    const tirar = new Set();
    for (const lista of Object.values(porPed)) {
      if (lista.length < 2) continue;
      const ord = [...lista].sort((a, b) => b.itens.filter((i) => i.status === 'ok').length - a.itens.filter((i) => i.status === 'ok').length);
      for (let k = 1; k < ord.length; k++) {
        const fica = ord.find((x) => !tirar.has(x) && x !== ord[k]);
        if (fica && jacL(codsDe(fica), codsDe(ord[k])) >= 0.7 && simNome(fica.nome, ord[k].nome) >= 0.7) { tirar.add(ord[k]); out.repetidos.push({ pedido: fica.pedido, nome: fica.nome, pagina: ord[k].pagina, igualA: fica.pagina }); }
      }
    }
    if (tirar.size) out.laudos = out.laudos.filter((l) => !tirar.has(l));
    out.lacunas = calcularLacunas(out);
    const soma = (k) => (out.lotes.some((x) => x[k] != null) ? out.lotes.reduce((s, x) => s + (x[k] || 0), 0) : null);
    out.totalLaudos = soma('totalLaudos'); out.totalProcedimentos = soma('totalProcedimentos');
    return out;
  }


  // ---------- busca por nome (quando o código não está no fechamento) ----------
  // O protocolo usa nomes curtos ("TGO - TRANSAMINASE...") e o fechamento usa o nome SIGTAP
  // ("DOSAGEM DE TRANSAMINASE GLUTAMICO-OXALACETICA (TGO)"); por isso casamos por conceito.
  const CONCEITOS = [
    ['HEMOGRAMA', /HEMOGRAMA/], ['GLICOSE', /\bGLICOSE\b/], ['HBA1C', /GLICAD|GLICOSILAD|\bA1C\b/],
    ['FRUTOSAMINA', /FRUTOSAMINA/], ['INSULINA', /INSULINA/],
    ['UREIA', /UREIA/], ['CLEARANCE', /CLEARANCE/], ['CREATININA', /(?<!CLEARANCE DE )CREATININA/], ['ACIDO_URICO', /ACIDO URICO/],
    ['COL_HDL', /\bHDL\b/], ['COL_LDL', /\bLDL\b/], ['COL_TOTAL', /COLESTEROL(?! HDL| LDL| VLDL)/], ['TRIGLICERIDES', /TRIGLICERID/],
    ['SODIO', /\bSODIO\b/], ['POTASSIO', /POTASSIO/], ['CALCIO_ION', /CALCIO IONIZ/], ['CALCIO', /\bCALCIO\b(?! IONIZ)/],
    ['FOSFORO', /\bFOSFORO\b/], ['MAGNESIO', /MAGNESIO/],
    ['TGO', /\bTGO\b|OXALACETICA|\bAST\b/], ['TGP', /\bTGP\b|PIRUVICA|\bALT\b/], ['GGT', /\bGGT\b|GAMA GT|GLUTAMIL/],
    ['FOSFATASE', /FOSFATASE ALCALINA/], ['BILIRRUBINA', /BILIRRUBINA/], ['AMILASE', /AMILASE/], ['LIPASE', /LIPASE/],
    ['CK', /\bCK\b|\bCPK\b|CREATINO ?FOSFOQUINASE|CREATINOFOSFOQUINASE/],
    ['FERRO', /FERRO SERICO|\bFERRO\b/], ['FERRITINA', /FERRITINA/], ['TRANSFERRINA', /TRANSFERRINA/],
    ['B12', /\bB12\b/], ['FOLATO', /FOLICO|FOLATO/], ['VIT_D', /VITAMINA D|HIDROXIVITAMINA D|25 ?OH\b/],
    ['TSH', /\bTSH\b|TIREOESTIMULANTE/], ['T4_LIVRE', /T4 LIVRE|TIROXINA LIVRE/], ['T3', /\bT3\b|TRIIODOTIRONINA/],
    ['PSA_LIVRE', /PSA LIVRE/], ['PSA', /\bPSA\b(?! LIVRE)|ANTIGENO PROSTATICO/],
    ['LH', /\bLH\b|LUTEINIZANTE/], ['FSH', /\bFSH\b|FOLICULO ?ESTIMULANTE/], ['PROGESTERONA', /PROGESTERONA/],
    ['ESTRADIOL', /ESTRADIOL/], ['PROLACTINA', /PROLACTINA/], ['TESTOSTERONA_LIVRE', /TESTOSTERONA LIVRE/],
    ['TESTOSTERONA', /TESTOSTERONA(?! LIVRE)/], ['BETA_HCG', /HCG|GONADOTROFINA/], ['CORTISOL', /CORTISOL/],
    ['URINA_I', /URINA I\b|\bEAS\b|CARACTERES FISICOS|SEDIMENTO DA URINA/], ['UROCULTURA', /UROCULTURA|CULTURA DE BACTERIAS/],
    ['ANTIBIOGRAMA', /ANTIBIOGRAMA/], ['PARASITOLOGICO', /PARASITOLOGICO|LARVAS NAS FEZES|FEZES/], ['SANGUE_OCULTO', /SANGUE OCULTO/],
    ['HBSAG', /HBS ?AG\b|HBSAG|(?<!CONTRA )ANTIGENO DE SUPERFICIE/], ['ANTI_HBS', /ANTI ?HBS\b|CONTRA ANTIGENO DE SUPERFICIE/], ['ANTI_HBC_IGM', /HBC ?IGM|(?<!IGG E )IGM CONTRA ANTIGENO CENTRAL/],
    ['ANTI_HBC', /ANTI ?HBC(?! ?IGM)|HBC TOTAL|IGG E IGM CONTRA ANTIGENO CENTRAL/], ['ANTI_HBE', /ANTI ?HBE\b|CONTRA ANTIGENO E DO VIRUS/], ['HBEAG', /HBE ?AG\b|HBEAG|(?<!CONTRA )ANTIGENO E DO VIRUS/],
    ['HEPATITE_C', /HEPATITE C\b|\bHCV\b/], ['HIV', /\bHIV\b/],
    ['SIFILIS_NAO_TREP', /NAO TREPONEMIC|\bVDRL\b/], ['SIFILIS_TREP', /(?<!NAO )TREPONEMIC/],
    ['TOXO_IGG', /IGG ANTITOXOPLASMA|TOXOPLASMOSE IGG|TOXO.*IGG/], ['TOXO_IGM', /IGM ANTITOXOPLASMA|TOXOPLASMOSE IGM|TOXO.*IGM/],
    ['CMV_IGG', /IGG ANTICITOMEGALOVIRUS|CITOMEGALOVIRUS IGG/], ['CMV_IGM', /IGM ANTICITOMEGALOVIRUS|CITOMEGALOVIRUS IGM/],
    ['FATOR_REUMATOIDE', /FATOR REUMATOIDE/], ['FAN', /\bFAN\b|ANTI ?NUCLEAR/], ['ANTI_DNA', /ANTI ?DNA/],
    ['PCR', /PROTEINA C REATIVA|\bPCR\b/], ['VHS', /\bVHS\b|HEMOSSEDIMENTACAO|VELOCIDADE DE/],
    ['ALBUMINA', /ALBUMINA/], ['PROTEINAS_TOTAIS', /PROTEINAS TOTAIS/], ['PROTEINURIA_24H', /PROTEINAS \(?URINA|URINA DE 24|PROTEINURIA/],
    ['DHEAS', /DHEA|HIDROEPIANDROSTERONA/], ['ESTRIOL', /ESTRIOL/], ['ESTRONA', /ESTRONA/], ['DHT', /DIHIDROTESTOSTERONA|\bDHT\b/],
    ['SHBG', /SHBG|GLOBULINA LIGADORA/], ['ANTITRANSGLUTAMINASE', /TRANSGLUTAMIN/],
    ['ABO', /GRUPO ABO|TIPAGEM/], ['RH', /FATOR RH/],
    ['CITOPATOLOGICO', /PAPANICOLAU|CITOPATOLOG|PREVENTIVO|COLPOCITOLOG|CERVICO ?VAGINAL/], ['BIOPSIA_COLO', /COLO (DO )?UTERINO|BIOPSIA DE COLO/],
    ['BIOPSIA_PELE', /BIOPSIA DE PELE|PELE/], ['VITAMINA_A', /VITAMINA A\b/], ['VITAMINA_K', /VITAMINA K\b/], ['HOMOCISTEINA', /HOMOCISTE/], ['DIMERO_D', /DIMERO/],
  ];
  function conceitosDe(texto) {
    const t = ' ' + norm(texto) + ' ';
    return new Set(CONCEITOS.filter(([, re]) => re.test(t)).map(([c]) => c));
  }

  // palavras que não identificam o exame (aparecem em muitos nomes)
  const GENERICAS = new Set(['DOSAGEM', 'PESQUISA', 'DETERMINACAO', 'QUANTITATIVA', 'QUANTITATIVO', 'QUALITATIVA', 'ANALISE', 'LABORATORIAL',
    'TESTE', 'EXAME', 'SERICO', 'SERICA', 'SERICOS', 'PLASMA', 'PLASMATICO', 'TOTAL', 'TOTAIS', 'HORMONIO', 'PARA', 'POPULACAO', 'GERAL',
    'EXCETO', 'GESTANTE', 'PARCEIRO', 'PARCERIA', 'OU', 'NO', 'NA', 'NOS', 'NAS', 'DE', 'DA', 'DO', 'DAS', 'DOS', 'E', 'P', 'EM', 'COM',
    'CONTRA', 'VIRUS', 'IDENTIFICACAO', 'METODO', 'AUTOMATIZADO', 'INCLUI']);
  const radical = (t) => (t.length < 5 ? t : t.replace(/(OES|AES|S)$/, '').replace(/(ICA|ICO|ICOS|ICAS)$/, 'IC')); // siglas (HBS, HBE) ficam intactas
  const SINONIMOS = { ANTICORPO: 'ANTI', ANTICORPOS: 'ANTI', ANTIGENO: 'AG', ANTIGENOS: 'AG' };
  const palavras = (s) => [...new Set(norm(s).replace(/CONTRA (O |A )?ANTIGENOS?/g, ' ').split(' ').map((t) => SINONIMOS[t] || t).filter((t) => t && !GENERICAS.has(t)).map(radical))];
  // marcadores que mudam o exame: se só um dos nomes tem, não é o mesmo exame
  const MARCADORES = ['ANTI', 'AG', 'IGM', 'IGG', 'IGA', 'LIVRE', 'NAO'];

  function parecidas(a, b) {
    if (a === b) return 1;
    if (/^\d+$/.test(a) || /^\d+$/.test(b) || a.length < 3 || b.length < 3) return 0; // números e siglas curtas: só igual
    const s = sim(a, b);
    if (s >= 0.8) return s;
    // mesma raiz: GLICADA × GLICOSILADA, HIDROXI × HIDROXIVITAMINA
    const n = Math.min(a.length, b.length);
    if (n >= 5 && (a.startsWith(b) || b.startsWith(a))) return 0.85;
    if (n >= 5 && a.slice(0, 4) === b.slice(0, 4)) return 0.7;
    return 0;
  }

  /** Peso de cada palavra = quão rara ela é entre os nomes do fechamento
   *  ("HEPATITE", "B" aparecem em vários exames e pesam pouco; "HBS" pesa muito). */
  function montarPesos(descricoes) {
    const df = new Map(), N = descricoes.length || 1;
    for (const d of descricoes) for (const t of palavras(d)) df.set(t, (df.get(t) || 0) + 1);
    // palavra que não aparece em nenhum nome do fechamento não ajuda a escolher entre eles: peso baixo
    return (t) => (df.has(t) ? Math.log(1 + N / (1 + df.get(t))) : 0.3) * (t.length === 1 ? 0.3 : 1);
  }

  /** Nota 0..1 de quanto o nome do laudo "cabe" no nome do fechamento (sem lista de exames). */
  function notaPalavras(descLaudo, descFat, peso = () => 1) {
    const A = palavras(descLaudo), B = palavras(descFat);
    if (!A.length || !B.length) return 0;
    const cob = (X, Y) => {
      let tot = 0, acc = 0;
      for (const x of X) { const w = peso(x); tot += w; acc += w * Math.max(0, ...Y.map((y) => parecidas(x, y))); }
      return tot ? acc / tot : 0;
    };
    const doLaudo = cob(A, B), doFat = cob(B, A);
    let nota = 0.75 * doLaudo + 0.25 * doFat; // o nome do fechamento costuma ser mais longo
    const tem = (L, m) => L.includes(m) || (m !== 'AG' && m !== 'NAO' && L.some((t) => t.startsWith(m)));
    for (const m of MARCADORES) if (tem(A, m) !== tem(B, m)) nota *= 0.5;
    // cada lado tem uma palavra forte que o outro não tem (ÁCIDO FÓLICO × ÁCIDO ÚRICO) → exames diferentes
    const sobraA = A.filter((x) => x.length >= 4 && !B.some((y) => parecidas(x, y) > 0));
    const sobraB = B.filter((y) => y.length >= 4 && !A.some((x) => parecidas(x, y) > 0));
    if (sobraA.length && sobraB.length) nota *= 0.5;
    return nota;
  }

  /** Procura entre os itens do fechamento um exame com o mesmo nome.
   *  1) pela lista de conceitos conhecidos (TGO = OXALACETICA, URINA I = EAS...);
   *  2) para qualquer outro exame, pela semelhança das palavras. */
  function buscarPorNome(desc, itensFat, usarConceitos = true, peso) {
    if (!desc || !itensFat.length) return null;
    const P = usarConceitos ? conceitosDe(desc) : new Set();
    const notas = itensFat.map((f) => {
      const F = usarConceitos ? conceitosDe(f.desc) : new Set();
      const comum = [...F].filter((c) => P.has(c)).length;
      if (P.size && F.size && !comum) return { f, nota: 0 }; // exames diferentes com certeza (ex.: ANTI-HBS × ANTI-HBC)
      const sobra = [...F].filter((c) => !P.has(c)).length;
      const nota = comum ? 1 + comum - sobra * 0.1 : notaPalavras(desc, f.desc, peso);
      return { f, nota };
    }).filter((n) => n.nota >= 0.65).sort((a, b) => b.nota - a.nota);
    if (!notas.length) return null;
    const ambiguo = notas.length > 1 && notas[1].nota >= notas[0].nota - 0.05;
    return { item: notas[0].f, ambiguo, nota: notas[0].nota };
  }


  // ---------- Página "Protocolo - Resumo Lote" (última página do lote) ----------
  // Lista código + nome + QUANTIDADE do lote inteiro, sem pacientes. Não é laudo: é ignorada
  // na leitura e usada só para conferir se o OCR leu todos os exames.
  const RE_LINHA_RESUMO = /^\s*([0-9OoIl]{2}\s*[.,]\s*\d{2,3}\s*[.,]\s*\d{2}\s*[.,]?\s*\d{3,4}\s*[-–—]\s*[\d?]{1,2}|0|o)\s+(.+?)\s+(\d{1,4})\s*$/;
  function ehPaginaResumo(texto) {
    const t = String(texto || '');
    // 1) título
    if (/Resumo\s*(de\s*)?Lote/i.test(t)) return { resumo: true, motivo: 'título "Resumo Lote"' };
    const temPaciente = t.split(/\r?\n/).some((l) => RE_CAB.test(l) && !/\d{2}\.\d{2}\.\d{2}/.test(l));
    if (temPaciente || /Laudos emitidos/i.test(t)) return { resumo: false };
    // 2) cabeçalho de colunas que só existe no resumo
    if (/C[oó]digo\s+do\s+Exame/i.test(t) || /Procedimento\s+Quantidade/i.test(t)) return { resumo: true, motivo: 'colunas "Código do Exame / Quantidade"' };
    // 3) formato: linhas começam pelo código e terminam com a quantidade, e não há paciente
    const linhasCod = t.split(/\r?\n/).filter((l) => /\d{2}\.\d{2}\.\d{2}/.test(l));
    const noFormato = linhasCod.filter((l) => RE_LINHA_RESUMO.test(l)).length;
    if (linhasCod.length >= 5 && noFormato / linhasCod.length >= 0.7) return { resumo: true, motivo: 'formato código + quantidade, sem pacientes' };
    return { resumo: false };
  }

  /** { lote, quantidades: {codigo10: qtd}, total } a partir do texto do resumo. */
  function lerResumo(texto, conhecidos = new Set()) {
    const out = { lote: (String(texto).match(/Lote:?\s*(\d{5,})/i) || [])[1] || null, quantidades: {}, semCodigo: [], total: 0 };
    for (const l of String(texto).split(/\r?\n/)) {
      const m = l.match(RE_LINHA_RESUMO); if (!m) continue;
      const qtd = +m[3]; out.total += qtd;
      const lido = extrairCodigo(m[1] + ' X');
      if (/^[0o]$/i.test(m[1].trim())) continue; // código 0 = exame calculado (ex.: LDL), não é faturado
      let code = lido && lido.completo && dvOk(lido.completo) ? lido.completo : null;
      if (!code && lido) { const c = candidatosCodigo(lido, conhecidos); if (c.length === 1) code = c[0]; }
      if (code) out.quantidades[code] = (out.quantidades[code] || 0) + qtd;
      else out.semCodigo.push({ nome: m[2].trim(), qtd, lido: m[1].trim() });
    }
    return out;
  }

  /** Compara quantos exames de cada código foram lidos nos laudos com o resumo. */
  function conferirComResumo(protocolo, resumo) {
    const lidos = {};
    for (const l of protocolo.laudos) for (const i of l.itens) if (i.code) lidos[i.code] = (lidos[i.code] || 0) + 1;
    const dif = [];
    for (const [code, qtd] of Object.entries(resumo.quantidades)) if ((lidos[code] || 0) !== qtd) dif.push({ code, resumo: qtd, lidos: lidos[code] || 0 });
    for (const [code, n] of Object.entries(lidos)) if (!(code in resumo.quantidades)) dif.push({ code, resumo: 0, lidos: n });
    return dif;
  }


  // ---------- Validação de nomes de pacientes (protocolo × fechamento) ----------
  /** Compara palavra a palavra. Retorna as palavras do protocolo e do fechamento marcadas como
   *  'igual', 'parecida' (letra trocada/faltando, acento) ou 'falta' (não existe do outro lado). */
  function diffNomes(a, b) {
    const A = norm(a).split(' ').filter(Boolean), B = norm(b).split(' ').filter(Boolean);
    const marcar = (X, Y) => X.map((x) => {
      if (Y.includes(x)) return { p: x, t: 'igual' };
      const best = Math.max(0, ...Y.map((y) => sim(x, y)));
      return { p: x, t: best >= 0.6 && x.length > 2 ? 'parecida' : 'falta' };
    });
    return { protocolo: marcar(A, B), fechamento: marcar(B, A) };
  }

  /** Para cada laudo ligado a um pedido do fechamento, diz se o nome confere. */
  function validarNomes(resultados) {
    return resultados.filter((x) => x.fechamento).map((x) => {
      let np = limparNome(x.laudo.nome || '') || x.laudo.nome || '';
      const nf = x.fechamento.nome || '';
      // sobra curta no fim do nome do laudo que não existe no fechamento = ruído do OCR (tique de caneta)
      const wf = new Set(norm(nf).split(' '));
      const wp = np.split(' ');
      while (wp.length > 2 && wp[wp.length - 1].length <= 3 && !wf.has(norm(wp[wp.length - 1]))) wp.pop();
      np = wp.join(' ');
      const s = simNome(np, nf);
      const d = diffNomes(np, nf);
      const iguais = norm(np) === norm(nf);
      const soAcento = !iguais && semAcento(np).toUpperCase().replace(/\s+/g, ' ').trim() === semAcento(nf).toUpperCase().replace(/\s+/g, ' ').trim();
      const PART = new Set(['DE', 'DA', 'DO', 'DAS', 'DOS', 'E']);
      const faltas = [...d.protocolo, ...d.fechamento].filter((w) => w.t === 'falta');
      const faltaPalavra = faltas.some((w) => !PART.has(w.p));
      const soParticula = faltas.length > 0 && !faltaPalavra;
      let situacao, motivo;
      if (iguais || soAcento) { situacao = 'ok'; motivo = 'nome igual'; }
      else if (s >= 0.85 && !faltaPalavra) { situacao = 'pequena'; motivo = soParticula && ![...d.protocolo, ...d.fechamento].some((w) => w.t === 'parecida') ? `só muda "${faltas.map((w) => w.p).join(', ')}"` : 'letra trocada ou faltando'; }
      else if (s >= 0.6) { situacao = 'diferenca'; motivo = faltaPalavra ? 'sobrenome a mais/a menos ou trocado' : 'várias letras diferentes'; }
      else { situacao = 'divergente'; motivo = 'nomes diferentes no mesmo pedido'; }
      if (x.como !== 'pedido') { motivo += ` · pedido diferente (protocolo ${x.laudo.pedido || '?'} × fechamento ${x.fechamento.pedido})`; if (situacao === 'ok') situacao = 'pequena'; }
      return { laudo: x.laudo, fechamento: x.fechamento, situacao, motivo, semelhanca: s, diff: d, como: x.como };
    });
  }

  // ---------- Comparação ----------
  function digitosDiferentes(a, b) { if (a.length !== b.length) return 99; let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++; return d; }

  /** equivalencias: { "codProtocolo": ["codFechamento", ...] } */

  const dataNum = (d) => { const m = String(d || '').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : null; };
  function textoCandidatos(cands, n) {
    const exatos = cands.filter((c) => !c.m.extras.length).length;
    const oque = n === 1 ? 'esse exame' : 'esses exames';
    return `Cabeçalho ilegível no papel. ${cands.length === 1 ? `Só 1 paciente livre da unidade tem ${oque}` : `${cands.length} pacientes livres da unidade têm ${oque}${exatos && exatos < cands.length ? ` (${exatos} com exatamente ${n === 1 ? 'esse' : 'esses'})` : ''}`}. Veja no papel e escolha o paciente certo.`;
  }
  /** lista de candidatos para o usuário confirmar (laudo com cabeçalho ilegível) */
  function listaCandidatos(cands, vizinhos) {
    const ds = vizinhos.map((l) => dataNum(l?.data)).filter((x) => x != null);
    const dist = (p) => { const d = dataNum(p.data); return d == null || !ds.length ? 9e15 : Math.min(...ds.map((x) => Math.abs(x - d))); };
    return cands.map((c) => ({ pedido: c.p.pedido, nome: c.p.nome, data: c.p.data, nItens: c.p.itens.length, cobre: c.m.cobre, extras: c.m.extras.length, dist: dist(c.p) }))
      .sort((a, b) => b.cobre - a.cobre || a.extras - b.extras || a.dist - b.dist).slice(0, 6);
  }

  /** Casa os exames de um laudo com os itens de UM pedido do fechamento: código, equivalência, nome. */
  function casarItens(laudo, alvo, equivalencias, peso) {
    const fatCodes = new Map(alvo.itens.map((i) => [i.code, i]));
    const usados = new Set();
    const faltando = [], presentes = [];
    for (const it0 of laudo.itens) {
      let it = it0;
      if (!it.code && it.opcoes && it.opcoes.length) {
        const noFat = it.opcoes.filter((c) => fatCodes.has(c));
        if (noFat.length === 1) it = { ...it, code: noFat[0], resolvidoPeloFechamento: true };
      }
      const cands = [it.code, ...(equivalencias[it.code] || [])].filter(Boolean);
      const hit = cands.find((c) => fatCodes.has(c) && !usados.has(c));
      if (hit) { usados.add(hit); presentes.push({ ...it, fat: fatCodes.get(hit), viaEquivalencia: hit !== it.code }); continue; }
      faltando.push(it0);
    }
    // 2ª passada: o que não achou pelo código, procura pelo nome entre os itens ainda não usados
    for (const it of [...faltando]) {
      const livres = alvo.itens.filter((f) => !usados.has(f.code));
      const achado = buscarPorNome(it.desc, livres, true, peso);
      if (!achado) continue;
      usados.add(achado.item.code);
      faltando.splice(faltando.indexOf(it), 1);
      presentes.push({ ...it, fat: achado.item, viaNome: true, ambiguo: achado.ambiguo });
    }
    // item do faturamento do MÊS ANTERIOR (resíduo do fechamento passado) que não está no laudo não é
    // "faturado sem laudo" deste mês: o laudo dele veio no protocolo do mês passado
    const extras = alvo.itens.filter((i) => !usados.has(i.code) && !i.anterior);
    const cobre = laudo.itens.length ? presentes.length / laudo.itens.length : 0;
    return { faltando, presentes, extras, cobre };
  }

  // limites da verificação de "pessoa errada"
  const LIM_NOME_RUIM = 0.6;    // semelhança de nome abaixo disso = nome não bate
  const LIM_EXAMES_RUIM = 0.2;  // ≥ 80% dos exames não batem
  const LIM_NOME_BOM = 0.8;

  /** equivalencias: { "codProtocolo": ["codFechamento", ...] } */
  const dataValida = (d) => { const m = String(d || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return !!m && +m[1] >= 1 && +m[1] <= 31 && +m[2] >= 1 && +m[2] <= 12; };
  const mesmaData = (a, b) => dataValida(a) && dataValida(b) && a === b;
  function comparar(protocolo, fechamento, equivalencias = {}, opts = {}) {
    const pedidos = Object.values(fechamento.pedidos);
    const peso = montarPesos([...new Set(pedidos.flatMap((p) => p.itens.map((i) => i.desc)))]);
    const avaliar = (laudo, p) => { const m = casarItens(laudo, p, equivalencias, peso); return { p, m, sn: simNome(p.nome, laudo.nome), cobre: m.cobre }; };
    // fechamento pode ter várias unidades: na busca por nome, prefere a unidade do protocolo
    const unProt = protocolo.unidadeColeta?.codigo;
    const porUnidade = {};
    for (const p of pedidos) (porUnidade[p.unidade] ||= []).push(p);
    const resultados = protocolo.laudos.map((laudo) => {
      let alvo = fechamento.pedidos[laudo.pedido], como = 'pedido';
      if (!alvo && laudo.pedido) {
        const c = pedidos.find((p) => digitosDiferentes(p.pedido, laudo.pedido) <= 1 && simNome(p.nome, laudo.nome) >= 0.7);
        if (c) { alvo = c; como = 'pedido parecido + nome'; }
      }
      if (!alvo && laudo.parcial && laudo.parcial.length >= 7) {
        // pedido lido pela metade (dígito faltando/sobrando)
        const c = pedidos.find((p) => lev(p.pedido, laudo.parcial) <= 2 && simNome(p.nome, laudo.nome) >= 0.7);
        if (c) { alvo = c; como = 'pedido parcial + nome'; }
      }
      if (!alvo && laudo.nome) {
        for (const grupo of [porUnidade[laudo.unidade || unProt] || [], pedidos]) {
          // mesmo paciente costuma ter vários pedidos: prefere o da MESMA DATA do laudo
          const ranking = grupo.map((p) => ({ p, s: simNome(p.nome, laudo.nome) + (mesmaData(p.data, laudo.data) ? 0.05 : 0) })).sort((a, b) => b.s - a.s);
          if (ranking[0] && ranking[0].s >= 0.85) { alvo = ranking[0].p; como = 'nome'; break; }
        }
      }

      let av = alvo ? avaliar(laudo, alvo) : null, alerta = null;
      const temNome = (laudo.nome || '').length >= 5;
      // ≥ 80% dos exames não batem, ou nome não bate E os exames também não convencem (< 80%)
      // nome batendo (≥ 85%) = é a pessoa certa, mesmo com muitos exames faltando
      const nomeConfere = temNome && av && av.sn >= 0.85;
      // nome não bate → sempre procura um pedido melhor (painéis de exames parecidos são comuns)
      const suspeito = !laudo.manual && av && !nomeConfere && ((laudo.itens.length >= 3 && av.cobre < LIM_EXAMES_RUIM) || (temNome && av.sn < LIM_NOME_RUIM));
      if (suspeito) {
        // provavelmente o OCR leu o pedido errado e caiu em OUTRO paciente: procura o pedido certo
        const nota = (a) => a.sn * 0.6 + a.cobre * 0.4 + (digitosDiferentes(a.p.pedido, laudo.pedido) <= 2 ? 0.1 : 0);
        // pré-filtro barato (nome parecido ou pedido com até 2 dígitos diferentes) antes de comparar exames
        const alts = pedidos.filter((p) => p !== alvo && ((temNome && simNome(p.nome, laudo.nome) >= LIM_NOME_BOM) || digitosDiferentes(p.pedido, laudo.pedido) <= 2)).map((p) => avaliar(laudo, p))
          .filter((a) => (temNome ? a.sn >= LIM_NOME_BOM : true) && (a.cobre >= 0.5 || a.sn >= 0.9))
          .sort((a, b) => nota(b) - nota(a));
        const motivoRuim = [temNome && av.sn < LIM_NOME_RUIM ? `nome não bate (${Math.round(av.sn * 100)}% parecido com "${av.p.nome}")` : '',
          av.cobre < LIM_EXAMES_RUIM ? `${Math.round((1 - av.cobre) * 100)}% dos exames não batem` : ''].filter(Boolean).join(' e ');
        if (alts.length && nota(alts[0]) > nota(av)) {
          const ant = av;
          av = alts[0]; alvo = av.p; como = 'pedido corrigido';
          alerta = { tipo: 'corrigido', lido: laudo.pedido, usado: alvo.pedido, outroNome: ant.p.nome,
            motivo: `O pedido lido (${laudo.pedido}) é de ${ant.p.nome}: ${motivoRuim}. Usei o pedido ${alvo.pedido} (${alvo.nome}), que bate com o nome${av.cobre > 0 ? ` e ${Math.round(av.cobre * 100)}% dos exames` : ', mas nenhum exame deste laudo está faturado nele'}.` };
        } else if (av.cobre >= 0.8) {
          // ninguém com o nome certo, mas os exames batem: provavelmente o OCR leu o NOME errado
          alerta = { tipo: 'nomeNaoBate', lido: laudo.pedido, outroNome: av.p.nome,
            motivo: `O nome lido no laudo não bate com o do fechamento (${av.p.nome}), mas ${Math.round(av.cobre * 100)}% dos exames batem e não achei outro pedido com esse nome. Confira o nome/pedido no papel.` };
        } else {
          alerta = { tipo: 'pessoaErrada', lido: laudo.pedido, outroNome: av.p.nome,
            motivo: `Provável pessoa errada: o pedido ${laudo.pedido} no fechamento é de ${av.p.nome} — ${motivoRuim}. Confira o número do pedido no papel.` };
        }
      }
      if (!alvo) return { laudo, situacao: 'ausente', faltando: laudo.itens, extras: [] };
      // pessoa errada: não atribui faltas/sobras à outra pessoa
      if (alerta?.tipo === 'pessoaErrada') return { laudo, situacao: 'suspeito', faltando: [], presentes: [], extras: [], suspeitoDe: alvo, cobre: av.cobre, simNome: av.sn, alerta };
      let { faltando, presentes, extras, cobre } = av.m;
      // achado SÓ pelo nome, em outro pedido: os outros exames desse pedido são de outra solicitação
      // pedido lido inteiro (não está no fechamento) e DATA diferente = é outro pedido do mesmo paciente
      // (ex.: laudo de outubro que vai sair no faturamento seguinte). Não é "completo".
      if (como === 'nome' && /^\d{10}$/.test(laudo.pedido) && dataValida(laudo.data) && dataValida(alvo.data) && !mesmaData(laudo.data, alvo.data)) {
        return { laudo, situacao: 'ausente', faltando: laudo.itens, extras: [], outroPedido: alvo,
          alerta: { tipo: 'outroPedido', motivo: `O pedido ${laudo.pedido} (${laudo.data}) não está no fechamento. ${alvo.nome} tem outro pedido (${alvo.pedido}, de ${alvo.data}), que é de outra data — provavelmente este laudo vai sair em outro faturamento.` } };
      }
      if (como === 'nome') {
        if (cobre === 0) return { laudo, situacao: 'ausente', faltando: laudo.itens, extras: [], outroPedido: alvo,
          alerta: { tipo: 'outroPedido', motivo: `Este pedido não está no fechamento. ${alvo.nome} tem outro pedido (${alvo.pedido}), mas nenhum exame deste laudo está nele.` } };
        if (cobre < 0.8) extras = [];
      }
      const pelosNome = presentes.filter((i) => i.viaNome);
      return { laudo, fechamento: alvo, como, situacao: faltando.length ? 'incompleto' : 'completo', faltando, presentes, pelosNome, extras, cobre, simNome: av.sn, alerta };
    });
    // exames no TOPO de uma folha sem cabeçalho que são exatamente o que falta do paciente anterior do
    // mesmo lote (faturados sem laudo nele): eram dele mesmo → junta de volta
    for (let k = resultados.length - 1; k > 0; k--) {
      const r = resultados[k], laudo = r.laudo;
      if (!laudo.topoDaFolha || laudo.pedido || r.fechamento || !laudo.itens.length) continue;
      let j = k - 1; while (j >= 0 && resultados[j].laudo.lote !== laudo.lote) j--;
      const ant = resultados[j]; if (!ant?.fechamento || ant.situacao === 'suspeito') continue;
      const m = casarItens(laudo, ant.fechamento, equivalencias, peso);
      const extrasAnt = new Set((ant.extras || []).map((e) => e.code));
      const doAnt = m.presentes.filter((i) => extrasAnt.has(i.fat?.code)).length;
      if (m.cobre < 0.9 || doAnt < Math.ceil(laudo.itens.length * 0.8)) continue;
      ant.laudo.itens.push(...laudo.itens);
      const mA = casarItens(ant.laudo, ant.fechamento, equivalencias, peso);
      Object.assign(ant, { faltando: mA.faltando, presentes: mA.presentes, pelosNome: mA.presentes.filter((i) => i.viaNome), extras: mA.extras, cobre: mA.cobre, situacao: mA.faltando.length ? 'incompleto' : 'completo' });
      resultados.splice(k, 1);
      const pos = protocolo.laudos.indexOf(laudo); if (pos >= 0) protocolo.laudos.splice(pos, 1);
    }
    // laudo sem pedido e sem nome achado: procura pelo CONJUNTO DE EXAMES entre pedidos da mesma
    // unidade que nenhum outro laudo usou; só aceita um candidato claro (≥ 90% e bem à frente do 2º)
    const usados = new Set(resultados.filter((r) => r.fechamento).map((r) => r.fechamento.pedido));
    for (let k = 0; k < resultados.length; k++) {
      const r = resultados[k], laudo = r.laudo;
      if (r.fechamento || laudo.pedido || !laudo.itens.length) continue;
      const un = laudo.unidade || unProt;
      const livres = (porUnidade[un] || []).filter((p) => !usados.has(p.pedido));
      // nos dois sentidos: os exames do laudo estão no pedido E o pedido não tem muito mais coisa
      const volta = (c) => c.m.presentes.length / Math.max(1, c.p.itens.length);
      const cands = livres.map((p) => ({ p, m: casarItens(laudo, p, equivalencias, peso) }))
        .map((c) => ({ ...c, nota: c.m.cobre - 0.03 * c.m.extras.length })).filter((c) => c.m.cobre >= 0.9 && volta(c) >= 0.7).sort((a, b) => b.nota - a.nota);
      if (!cands.length || laudo.itens.length < 2 || (cands[1] && cands[1].nota > cands[0].nota - 0.15)) {
        if (cands.length >= 1) {
          const viz = [resultados[k - 1]?.laudo, resultados[k + 1]?.laudo].filter((l) => l && l.lote === laudo.lote);
          resultados[k] = { laudo, situacao: 'suspeito', faltando: [], presentes: [], extras: [], candidatos: listaCandidatos(cands, viz),
            alerta: { tipo: 'semCabecalho', motivo: textoCandidatos(cands, laudo.itens.length) } };
        }
        continue;
      }
      const c = cands[0]; usados.add(c.p.pedido);
      resultados[k] = { laudo, fechamento: c.p, como: 'exames', situacao: c.m.faltando.length ? 'incompleto' : 'completo', faltando: c.m.faltando, presentes: c.m.presentes,
        pelosNome: c.m.presentes.filter((i) => i.viaNome), extras: c.m.extras, cobre: c.m.cobre, simNome: 0,
        alerta: { tipo: 'achadoPorExames', motivo: `Cabeçalho ilegível no papel: pelo conjunto de exames (${Math.round(c.m.cobre * 100)}% batem) este laudo é do pedido ${c.p.pedido} (${c.p.nome}). Confira no papel.` } };
    }
    // "rabo" que não é do pedido: os ÚLTIMOS exames de um laudo não estão no pedido dele, mas formam,
    // sozinhos, o pedido de outro paciente livre da mesma unidade → é o laudo seguinte com o cabeçalho
    // perdido. Só separa com essa prova no fechamento (candidato único, ≥ 90% dos exames).
    for (let k = 0; k < resultados.length; k++) {
      const r = resultados[k];
      if (!r.fechamento || !r.faltando?.length || r.situacao === 'suspeito' || r.laudo.manual) continue; // corrigido à mão: não mexe
      const its = r.laudo.itens, faltaSet = new Set(r.faltando);
      let ini = its.length; while (ini > 0 && faltaSet.has(its[ini - 1])) ini--;
      const cauda = its.slice(ini);
      if (!cauda.length || cauda.length === its.length) continue;
      const proximo = resultados[k + 1];
      const juntar = proximo && !proximo.fechamento && !proximo.laudo.pedido && !proximo.laudo.manual && proximo.laudo.lote === r.laudo.lote ? proximo.laudo.itens : [];
      const novo = { ...r.laudo, seq: '', pedido: '', nome: '', semCabecalho: true, itens: [...cauda, ...juntar], separadoDe: r.laudo.nome, pagina: cauda[0].pagina || r.laudo.pagina };
      const un = r.laudo.unidade || unProt;
      const livres = (porUnidade[un] || []).filter((p) => !usados.has(p.pedido));
      const cands = livres.map((p) => ({ p, m: casarItens(novo, p, equivalencias, peso) })).map((c) => ({ ...c, nota: c.m.cobre - 0.03 * c.m.extras.length }))
        .filter((c) => c.m.cobre >= 0.9 && c.m.presentes.length / Math.max(1, c.p.itens.length) >= 0.7).sort((a, b) => b.nota - a.nota);
      if (!cands.length) continue;
      const unico = !(cands[1] && cands[1].nota > cands[0].nota - 0.15);
      // sem candidato único, só separa com a 2ª prova: número de ordem pulado entre este laudo e o próximo do lote
      const seqA = +r.laudo.seq, prox = resultados.slice(k + 1).find((x) => x.laudo.lote === r.laudo.lote && /^\d+$/.test(x.laudo.seq));
      const totLote = (protocolo.lotes || []).find((x) => x.lote === r.laudo.lote)?.totalLaudos;
      const lacuna = /^\d+$/.test(r.laudo.seq) && (prox ? +prox.laudo.seq - seqA >= 2 : !!totLote && totLote > seqA);
      // só separa com PROVA NO PAPEL: número de ordem pulado (ex.: nº 8 e depois nº 10). Sem lacuna na
      // numeração não existe paciente escondido — exames comuns (hemograma, glicose…) batem com qualquer pedido.
      if (!lacuna) continue;
      // e uma 2ª prova: entre o último exame de cima e o 1º da "cauda" o papel tem uma linha com cara de
      // cabeçalho (data / pedido / nome) que não foi lida. Exames em linhas seguidas, sem nada entre elas,
      // são do MESMO paciente (laudo grande, de folha inteira) — o que não bate é falta de faturamento.
      // Na folha sem o próximo do lote (nº seguinte noutra folha não escaneada) isso vale ainda mais.
      const mesmaPessoa = r.laudo.nome && simNome(r.laudo.nome, cands[0].p.nome) >= 0.85; // outro pedido dela
      if (!cauda[0].aposCabIlegivel || mesmaPessoa) {
        // não corta: só avisa onde estão os exames que faltam neste pedido
        if (!r.alerta && unico) r.alerta = { tipo: 'caudaOutroPedido', motivo: `Os últimos ${cauda.length} exame(s) deste laudo não estão no pedido ${r.fechamento.pedido}, mas estão no pedido ${cands[0].p.pedido}${mesmaPessoa ? ' (outro pedido da mesma pessoa)' : ` (${cands[0].p.nome})`}. No papel eles estão no mesmo laudo, sem outro cabeçalho no meio, então não separei — confira.` };
        continue;
      }
      const c = cands[0]; if (unico) usados.add(c.p.pedido);
      // refaz o laudo de cima sem a cauda
      const antigo = { ...r.laudo, itens: its.slice(0, ini) };
      const mA = casarItens(antigo, r.fechamento, equivalencias, peso);
      r.laudo.itens = antigo.itens;
      Object.assign(r, { faltando: mA.faltando, presentes: mA.presentes, pelosNome: mA.presentes.filter((i) => i.viaNome), extras: r.como === 'nome' && mA.cobre < 0.8 ? [] : mA.extras, cobre: mA.cobre, situacao: mA.faltando.length ? 'incompleto' : 'completo' });
      if (lacuna) novo.seq = String(seqA + 1);
      const rn = !unico ? { laudo: novo, situacao: 'suspeito', faltando: [], presentes: [], extras: [], candidatos: listaCandidatos(cands, [r.laudo, prox?.laudo]),
        alerta: { tipo: 'semCabecalho', motivo: `O cabeçalho do laudo nº ${seqA + 1} não foi lido e os exames dele grudaram em ${r.laudo.nome} (nº ${seqA}). ${textoCandidatos(cands, novo.itens.length)}` } }
      : { laudo: Object.assign(novo, { nome: c.p.nome }), fechamento: c.p, como: 'exames', situacao: c.m.faltando.length ? 'incompleto' : 'completo', faltando: c.m.faltando, presentes: c.m.presentes,
        pelosNome: c.m.presentes.filter((i) => i.viaNome), extras: c.m.extras, cobre: c.m.cobre, simNome: 0,
        alerta: { tipo: 'achadoPorExames', motivo: `O cabeçalho deste paciente não foi lido e os exames dele grudaram em ${r.laudo.nome}. Pelo conjunto de exames (${Math.round(c.m.cobre * 100)}% batem) é o pedido ${c.p.pedido} (${c.p.nome}). Confira no papel.` } };
      if (!unico) novo.nome = '';
      if (juntar.length) resultados.splice(k + 1, 1, rn); else resultados.splice(k + 1, 0, rn);
      if (protocolo.laudos.includes(r.laudo)) { const pos = protocolo.laudos.indexOf(r.laudo); if (juntar.length) protocolo.laudos.splice(pos + 1, 1, novo); else protocolo.laudos.splice(pos + 1, 0, novo); }
    }
    // folha que faltou no scan: laudo no começo/fim de uma folha vizinha à que falta pode estar incompleto
    for (const r of resultados) {
      const l = r.laudo;
      if (!l.continuaEmFolhaFaltando) continue;
      if (r.extras?.length) { r.extrasFolhaFaltando = r.extras; r.extras = []; }
      r.alerta = r.alerta || { tipo: 'folhaFaltando', motivo: `Parte deste laudo está numa folha do lote ${l.lote} que não veio no scan (${l.continuaEmFolhaFaltando}). O que não aparece aqui pode estar nela.` };
    }
    // dois laudos ligados ao mesmo pedido do fechamento
    const porPedido = {};
    for (const r of resultados) if (r.fechamento) (porPedido[r.fechamento.pedido] ||= []).push(r);
    // MESMO PEDIDO EM MAIS DE UM LAUDO (exame que sai depois: urina recoletada, HIV, sorologia…): o pedido é
    // um só no fechamento, mas os exames vêm em papéis separados. Junta a cobertura de todos os laudos do
    // pedido (deste protocolo e dos já conferidos antes, guardados no histórico) e:
    //  - o que outro laudo do pedido já trouxe não é "faturado sem laudo";
    //  - laudo PARCIAL (traz só uma parte do pedido, ex.: 1 urina de 20 exames) marca só os seus exames; o
    //    resto do pedido fica "aguardando o outro laudo", sem virar pendência.
    const vistosAntes = opts.vistos || new Map(); // pedido -> Set(códigos do fechamento já vistos em laudos)
    for (const [ped, lista] of Object.entries(porPedido)) {
      const uniao = new Set(vistosAntes.get(ped) || []);
      for (const r of lista) for (const i of r.presentes || []) if (i.fat) uniao.add(i.fat.code);
      const fech = lista[0].fechamento;
      const codsDe = (r) => new Set((r.presentes || []).map((i) => i.fat?.code).filter(Boolean));
      // laudos do mesmo pedido com exames diferentes = papéis complementares, não "laudo repetido"
      const disjuntos = lista.length > 1 && lista.every((a, x) => lista.every((b, y) => x >= y || ![...codsDe(a)].some((c) => codsDe(b).has(c))));
      for (const r of lista) {
        if (!r.extras?.length) { if (disjuntos) r.complementar = true; continue; }
        const outros = r.extras.filter((e) => uniao.has(e.code));
        r.extras = r.extras.filter((e) => !uniao.has(e.code));
        if (outros.length) r.emOutroLaudo = outros;
        const parcial = r.laudo.itens.length > 0 && !r.faltando?.length && r.laudo.itens.length <= fech.itens.length * 0.5;
        if (parcial && r.extras.length) { r.aguardando = r.extras; r.extras = []; r.parcial = true; }
        if (disjuntos) r.complementar = true;
      }
      if (lista.length > 1 && !disjuntos && new Set(lista.map((r) => r.laudo.pedido + r.laudo.nome)).size > 1)
        for (const r of lista) if (!r.alerta) r.alerta = { tipo: 'duplicado', motivo: `Outro laudo também foi ligado ao pedido ${r.fechamento.pedido}. Confira os dois.` };
    }
    // quem divide pedido com quem (para o botão "Comparar os dois")
    for (const lista of Object.values(porPedido)) if (lista.length > 1) for (const r of lista) r.mesmoPedido = lista.filter((o) => o !== r).map((o) => o.laudo);
    // QUANTIDADE: o laudo diz "2" (ex.: duas amostras) e o fechamento faturou 1 — ou o contrário
    for (const r of resultados) {
      if (!r.fechamento || !r.presentes?.length) continue;
      const qFat = (code) => r.fechamento.itens.filter((i) => i.code === code).reduce((s, i) => s + (i.qtd || 1), 0);
      const vistos = new Set();
      r.qtdDif = r.presentes.filter((i) => i.fat && !vistos.has(i.fat.code) && vistos.add(i.fat.code) && (i.qtd || 1) !== qFat(i.fat.code))
        .map((i) => ({ code: i.code, desc: i.desc, laudo: i.qtd || 1, faturado: qFat(i.fat.code), fatCode: i.fat.code, incerta: true, item: i }))
        // quantidade de 2 dígitos no laudo ("21") com 1 dígito faturado: é sujeira do OCR grudada no "1"
        .filter((q) => { if (q.laudo >= 10 && q.faturado < 10) { for (const i of r.laudo.itens) if (i.code === q.code && !i.qtdEditada) { i.qtdLida = i.qtd; i.qtd = q.faturado; } return false; } return true; })
        .map(({ item, ...q }) => q);
    }
    // o "Total de procedimentos" impresso no lote soma as quantidades: é a prova de quem errou.
    // Lote lido inteiro cuja soma lida passa/falta do impresso EXATAMENTE pela diferença de quantidade
    // = o OCR leu a quantidade errada ("1" como "2"/"7") → vale a do fechamento, sem alarme.
    for (const lt of protocolo.lotes || []) {
      if (lt.totalProcedimentos == null) continue;
      const doLote = resultados.filter((r) => r.laudo.lote === lt.lote);
      const inteiro = lt.totalLaudos != null && doLote.length === lt.totalLaudos;
      const soma = doLote.reduce((s, r) => s + r.laudo.itens.reduce((a, i) => a + (i.qtd || 1), 0), 0);
      const dif = soma - lt.totalProcedimentos;
      const net = doLote.reduce((s, r) => s + (r.qtdDif || []).reduce((a, q) => a + q.laudo - q.faturado, 0), 0);
      if (inteiro && dif !== 0 && net === dif) {
        for (const r of doLote) for (const q of r.qtdDif || []) for (const i of r.laudo.itens) if (i.code === q.code && !i.qtdEditada) { i.qtdLida = i.qtd; i.qtd = q.faturado; }
        for (const r of doLote) r.qtdDif = [];
      } else if (inteiro && dif === 0) for (const r of doLote) for (const q of r.qtdDif || []) q.incerta = false; // soma bate com o impresso: a diferença é real
    }
    for (const r of resultados) if (r.qtdDif?.some((q) => q.laudo > q.faturado && !q.incerta) && r.situacao === 'completo') r.situacao = 'incompleto';
    const unsFech = (fechamento.unidades && fechamento.unidades.length ? fechamento.unidades : [fechamento.unidade]).filter(Boolean);
    const unsProt = protocolo.unidadesColeta?.length ? protocolo.unidadesColeta : [protocolo.unidadeColeta].filter(Boolean);
    const unidadesFaltando = unsProt.filter((u) => unsFech.length && !unsFech.some((f) => f.codigo === u.codigo));
    const unidadeDiferente = unidadesFaltando.length > 0;
    // papanicolau / biópsia (02.03) são faturados em fechamento separado (citopatológico / histopatológico)
    // (por subgrupo: 0203.01 citopatológico, 0203.02 anatomopatológico)
    const subgrupos = new Set(pedidos.flatMap((p) => p.itens.map((i) => String(i.code).slice(0, 6))));
    const semFechamentoCito = resultados.filter((r) => r.faltando.some((i) => /^0203/.test(i.code || '') && !subgrupos.has(i.code.slice(0, 6)))).length;
    return { resultados, unidadeDiferente, unidadesFaltando, semFechamentoCito };
  }

  const api = { sugestoesPedido, chaveCompetencia, inicioNome, norm, simNome, dvOk, codigoValido, limparNome, cabecalhoAlternativo, calcularLacunas, infoPagina, montarTextoProtocolo, fmtCod, montarCatalogo, casarNome, agruparLinhas, lerFechamento, lerProtocolo, comparar, casarItens, extrairCodigo, candidatosCodigo, buscarPorNome, conceitosDe, notaPalavras, montarPesos, ehPaginaResumo, lerResumo, conferirComResumo, validarNomes, diffNomes };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Conf = api;
})(typeof window !== 'undefined' ? window : globalThis);
