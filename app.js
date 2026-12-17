import * as pdfjsLib from './lib/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdf.worker.min.mjs', import.meta.url).href;

const C = window.Conf;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- armazenamento (chrome.storage, com fallback para testes fora da extensão) ----------
const store = {
  async get(k, padrao) {
    try { if (window.chrome?.storage?.local) return (await chrome.storage.local.get(k))[k] ?? padrao; } catch {}
    try { return JSON.parse(localStorage.getItem(k)) ?? padrao; } catch { return padrao; }
  },
  async set(k, v) {
    try { if (window.chrome?.storage?.local) return chrome.storage.local.set({ [k]: v }); } catch {}
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  },
};

// ---------- estado ----------
const revisaoDom = { gen: 0, mapas: new Map(), desenhando: false };   // ver laudoDaTela()
const estado = {
  fechamentos: [],           // [{arquivo, dados}]
  fechamento: null,          // mesclado
  protocoloArquivos: [],     // [{arquivo, paginas, modo}]
  paginasProt: [], reordenou: false,
  nPag: 0, paginasImg: {},   // imagens das páginas lidas por OCR (para reler quando o pedido parecer errado)
  resumos: [],               // páginas "Resumo Lote" (ignoradas na leitura, usadas na verificação)
  textoProtocolo: '',
  protocolo: null,
  resultado: null,
  aprendidos: {},
  equivalencias: {},
};

// ---------- progresso ----------
function progresso(frac, texto) {
  const el = $('#progresso');
  if (frac == null) { el.hidden = true; return; }
  el.hidden = false;
  const ia = /IA|🤖/.test(texto || '');
  el.classList.toggle('ia', ia);
  el.querySelector('strong').textContent = ia ? '🤖 IA em andamento' : /fechamento|faturamento|EXAMES|PAPA|BIOPSIA|BIÓPSIA/i.test(texto || '') ? '⏳ Carregando o fechamento' : /relend|cabeçalho|pedido/i.test(texto || '') ? '🔎 Conferindo de novo' : '⏳ Carregando / conferindo';
  el.querySelector('em').textContent = `${Math.round(frac * 100)}%`;
  el.querySelector('i').style.width = `${Math.round(frac * 100)}%`;
  el.querySelector('span').textContent = texto || '';
}

// ---------- PDF ----------
async function abrirPdf(file) {
  return pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
}
async function itensDaPagina(page) {
  const tc = await page.getTextContent();
  return tc.items.map((t) => ({ str: t.str, x: t.transform[4], y: t.transform[5], w: t.width }));
}

// ---------- Fechamento ----------
async function carregarFechamentos(files) {
  files = [...files]; // copia: o campo de arquivo é limpo logo depois e a lista original esvazia
  for (const file of files) {
    progresso(0, `Lendo ${file.name}…`);
    const doc = await abrirPdf(file);
    const paginas = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const pg = await doc.getPage(i);
      paginas.push(await itensDaPagina(pg));
      pg.cleanup(); // libera a página; o PDF continua aberto para mostrar a folha do faturamento depois
      progresso(i / doc.numPages, `Lendo fechamento: página ${i} de ${doc.numPages}`);
    }
    const dados = C.lerFechamento(paginas);
    if (!Object.keys(dados.pedidos).length) alert(`Não encontrei pedidos em "${file.name}". É o PDF do faturamento analítico?`);
    // o PDF fica aberto (só a estrutura, sem desenhar) para mostrar a folha do faturamento quando pedirem
    estado.fechamentos.push({ arquivo: file.name, paginas: doc.numPages, dados, doc });
  }
  mesclarFechamentos();
  progresso(null);
  desenharResumoFechamento();
  if (estado.protocolo) conferir();
  laudosGuardadosNoFechamento().catch((e) => console.warn('histórico × fechamento', e));
}

/** LAUDOS JÁ GUARDADOS (de protocolos anteriores) × FECHAMENTO NOVO: os laudos que ficaram "aguardando
 *  faturamento" ou pendentes no Histórico são conferidos SOZINHOS com o fechamento que acabou de ser
 *  carregado — não precisa escanear/carregar aqueles protocolos de novo. O resultado aparece num aviso. */
async function laudosGuardadosNoFechamento() {
  const F = estado.fechamento; if (!F) return;
  hist.laudos = await db.laudos.toArray();
  const alvo = hist.laudos.filter((l) => !l.resolvido && (l.aguardando || pendente(l)) && l.conferenciaId !== estado.histId);
  const mud = alvo.filter((l) => reconferirLinha(l, F));
  if (mud.length) await db.laudos.bulkPut(mud);
  const ok = mud.filter((l) => l.resolvido).length;
  let el = $('#avisoGuardados');
  if (!el) { el = document.createElement('div'); el.id = 'avisoGuardados'; $('#resFechamento').after(el); }
  el.className = 'aviso info';
  const partes = [ok && `<b>${ok}</b> agora batem (marcados como resolvidos, "faturado em ${esc(F.competencia || 'este fechamento')}")`,
    mud.length - ok && `<b>${mud.length - ok}</b> foram achados mas ainda têm diferença`, alvo.length - mud.length && `${alvo.length - mud.length} ainda não estão nele`].filter(Boolean);
  el.innerHTML = !alvo.length ? '' : `📥 <b>Laudos guardados de protocolos anteriores:</b> ${alvo.length} estavam aguardando faturamento ou pendentes. Neste fechamento: ${partes.join(', ')}. <button class="btn mini fantasma" data-ir-aba="historico">Ver no Histórico</button>`;
  el.hidden = !alvo.length;
  if (mud.length && $('#secHistorico') && !$('#secHistorico').hidden) desenharHistorico();
}

function mesclarFechamentos() {
  // Dá para carregar o fechamento do MÊS ATUAL junto com o do MÊS ANTERIOR (no começo do mês o protocolo ainda
  // traz laudos dos últimos dias do mês passado, que foram faturados lá). O mais recente pela competência é o
  // atual; os itens dos outros ficam marcados "anterior": batem com o laudo normalmente (o laudo fica verde,
  // com a etiqueta do mês), mas o que sobra deles NÃO vira "faturado sem laudo".
  const m = { unidade: null, competencia: null, anteriores: [], pedidos: {}, avisos: [], unidades: [] };
  const chave = (f) => C.chaveCompetencia(f.dados.competencia);
  const chaves = estado.fechamentos.map(chave).filter(Boolean);
  const atual = chaves.length ? Math.max(...chaves) : null;
  // o do mês atual entra primeiro: se o mesmo exame estiver nos dois, vale o deste mês
  const ordem = [...estado.fechamentos.entries()].sort((a, b) => (chave(b[1]) || 0) - (chave(a[1]) || 0));
  for (const [arq, F] of ordem) {
    const { dados } = F;
    const k = chave(F), anterior = atual && k && k < atual ? dados.competencia : null;
    F.anterior = anterior;
    if (!anterior) { m.unidade = m.unidade || dados.unidade; m.competencia = m.competencia || dados.competencia; }
    else if (!m.anteriores.includes(anterior)) m.anteriores.push(anterior);
    for (const u of dados.unidades?.length ? dados.unidades : [dados.unidade].filter(Boolean)) if (!m.unidades.some((x) => x.codigo === u.codigo)) m.unidades.push(u);
    for (const [k2, p] of Object.entries(dados.pedidos)) {
      const fonte = (p.fonte || []).map((f) => ({ ...f, arq }));
      for (const i of p.itens) { i.arq = arq; if (anterior) i.anterior = anterior; else delete i.anterior; }
      if (!m.pedidos[k2]) m.pedidos[k2] = { ...p, itens: [...p.itens], fonte, ...(anterior ? { anterior } : {}) };
      else {
        m.pedidos[k2].itens.push(...p.itens.filter((i) => !m.pedidos[k2].itens.some((j) => j.code === i.code)));
        m.pedidos[k2].fonte = [...(m.pedidos[k2].fonte || []), ...fonte];
        if (!anterior) delete m.pedidos[k2].anterior;
      }
    }
    m.avisos.push(...dados.avisos);
  }
  m.unidade = m.unidade || estado.fechamentos[0]?.dados.unidade || null;
  m.competencia = m.competencia || estado.fechamentos[0]?.dados.competencia || null;
  estado.fechamento = m;
}

/** O que está errado/faltando no CABEÇALHO do laudo (nome, pedido, data), comparando com o fechamento.
 *  Continua aparecendo mesmo depois de corrigir os exames — some só quando o cabeçalho for arrumado. */
function pendCabecalho(x) {
  const l = x.laudo, f = x.fechamento, out = [];
  if (!l.nome) out.push('nome não lido');
  else if (f) { const v = C.validarNomes([{ ...x, como: 'pedido' }])[0]; if (v && v.situacao !== 'ok') out.push('nome diferente'); }
  if (!/^\d{10}$/.test(l.pedido || '')) out.push('pedido não lido');
  else if (f && l.pedido !== f.pedido) out.push('pedido diferente');
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(l.data || '')) out.push('data não lida');
  else if (f?.data && f.data !== l.data) out.push('data diferente');
  return out;
}
/** competência do faturamento do mês anterior em que este laudo foi faturado (todos os exames batidos são de lá) */
const mesAnterior = (x) => (x.presentes?.length && x.presentes.every((p) => p.fat?.anterior) ? x.presentes[0].fat.anterior : null);
const nAnterior = (x) => (x.presentes || []).filter((p) => p.fat?.anterior).length;

function desenharResumoFechamento() {
  const f = estado.fechamento;
  if (!f) { $('#resFechamento').innerHTML = ''; return; }
  const ped = Object.values(f.pedidos);
  const nProc = ped.reduce((s, p) => s + p.itens.reduce((a, i) => a + i.qtd, 0), 0);
  const unsProt = (estado.protocolo?.unidadesColeta || []).map((u) => u.codigo);
  const usadas = f.unidades.filter((u) => unsProt.includes(u.codigo));
  const txtUn = f.unidades.length <= 2 ? f.unidades.map((u) => `${u.codigo} - ${u.nome}`).join(' · ')
    : `${f.unidades.length} unidades${usadas.length ? ` · do protocolo: ${usadas.map((u) => `<b>${esc(u.codigo + ' - ' + u.nome)}</b> (${ped.filter((p) => p.unidade === u.codigo).length} pedidos)`).join(', ')}` : ''}`;
  $('#resFechamento').innerHTML =
    estado.fechamentos.map((x) => `<div class="arq"><span>📄 ${esc(x.arquivo)}</span><span>${x.dados.competencia ? `${esc(x.dados.competencia)}${x.anterior ? ' <span class="tag neutro" title="Fechamento do mês anterior: serve só para reconhecer os laudos do fim do mês passado">mês anterior</span>' : ''} · ` : ''}${x.paginas} pág. · ${Object.keys(x.dados.pedidos).length} pedidos</span></div>`).join('') +
    `<dl><dt>Unidade</dt><dd>${f.unidades.length <= 2 ? esc(txtUn) : txtUn}${f.unidades.length > 2 ? `<details class="verif"><summary>ver unidades</summary>${f.unidades.map((u) => esc(u.codigo + ' - ' + u.nome)).join('<br>')}</details>` : ''}</dd>
     <dt>Competência</dt><dd>${esc(f.competencia || '—')}${f.anteriores?.length ? ` <small>(+ ${esc(f.anteriores.join(', '))}, mês anterior: os laudos de lá ficam verdes com a etiqueta do mês)</small>` : ''}</dd>
     <dt>Pedidos</dt><dd>${ped.length} (${nProc} procedimentos)</dd></dl>` +
    f.avisos.map((a) => `<div class="aviso">${esc(a)}</div>`).join('');
}

// ---------- Protocolo: leitura em segundo plano (worker) ----------
// O trabalho pesado (imagem + OCR) roda em proc-worker.js; a tela só desenha as folhas de PDF e
// recebe o texto. Assim dá para usar o navegador enquanto lê, inclusive com a aba escondida.
const proc = { w: null, seq: 0, pend: new Map(), leitores: 1 };
/** quantas folhas o OCR lê ao mesmo tempo: cada leitor usa ~1 núcleo e ~250 MB. Sobra núcleo para o
 *  navegador e para o preparo da imagem (8 núcleos/16 GB, o comum nas unidades → 4 leitores). */
function leitoresOCR() {
  const nuc = navigator.hardwareConcurrency || 2, mem = navigator.deviceMemory || 4;
  const porNucleo = nuc >= 8 ? 4 : nuc >= 6 ? 3 : nuc >= 4 ? 2 : 1;
  const porMemoria = mem >= 8 ? 4 : mem >= 4 ? 2 : 1;
  return Math.min(porNucleo, porMemoria);
}
function procWorker() {
  if (proc.w) return proc.w;
  proc.w = new Worker(new URL('./proc-worker.js', import.meta.url));
  proc.w.onmessage = (e) => {
    const m = e.data;
    if (m.tipo === 'progresso') { const p = proc.pend.get(m.req); if (p?.onProgresso) p.onProgresso(m); return; }
    const p = proc.pend.get(m.req); if (!p) return;
    proc.pend.delete(m.req);
    if (m.tipo === 'erro') p.rej(new Error(m.erro)); else p.res(m);
  };
  proc.w.onerror = (e) => { console.error('worker', e.message); for (const p of proc.pend.values()) p.rej(new Error(e.message || 'erro no worker')); proc.pend.clear(); };
  return proc.w;
}
function pedir(msg, transfer = [], onProgresso) {
  return new Promise((res, rej) => { const req = ++proc.seq; proc.pend.set(req, { res, rej, onProgresso }); procWorker().postMessage({ ...msg, req }, transfer); });
}
// REGRA: a IA tem um processo (núcleo) SÓ DELA. Assim ela roda ao mesmo tempo que o OCR sem disputar o
// preparo das imagens das folhas (8 núcleos nas unidades: 4 leitores de OCR + IA + navegador).
const procIA = { w: null, seq: 0, pend: new Map() };
function pedirIA(msg, transfer = [], onProgresso) {
  if (!procIA.w) {
    procIA.w = new Worker(new URL('./proc-worker.js', import.meta.url));
    procIA.w.onmessage = (e) => {
      const m = e.data, p = procIA.pend.get(m.req);
      if (m.tipo === 'progresso') { if (p?.onProgresso) p.onProgresso(m); return; }
      if (!p) return; procIA.pend.delete(m.req);
      if (m.tipo === 'erro') p.rej(new Error(m.erro)); else p.res(m);
    };
    procIA.w.onerror = (e) => { console.error('worker IA', e.message); for (const p of procIA.pend.values()) p.rej(new Error(e.message || 'erro no worker da IA')); procIA.pend.clear(); };
  }
  return new Promise((res, rej) => { const req = ++procIA.seq; procIA.pend.set(req, { res, rej, onProgresso }); procIA.w.postMessage({ ...msg, req }, transfer); });
}
async function configurarWorker() {
  const doFechamento = {};
  if (estado.fechamento) for (const p of Object.values(estado.fechamento.pedidos)) for (const i of p.itens) (doFechamento[i.code] ||= []).push(i.desc);
  const r = await pedir({ tipo: 'config', melhorar: $('#chkMelhorar').checked, ia: false /* IA agora só depois da conferência, nos laudos com problema */, leitores: leitoresOCR(), catalogo: { aprendidos: estado.aprendidos, fechamento: doFechamento } });
  proc.leitores = r.leitores || 1;
}

// ---------- manter a leitura viva com a aba em segundo plano ----------
const vivo = { soltar: null, tabId: null };
async function segurarAba(ligar) {
  try {
    if (ligar && !vivo.soltar && navigator.locks) {
      // Web Lock enquanto lê: o Chrome não congela abas que seguram um lock
      await new Promise((ok) => navigator.locks.request('conferencia-laudos-lendo', () => new Promise((soltar) => { vivo.soltar = soltar; ok(); })));
    } else if (!ligar && vivo.soltar) { vivo.soltar(); vivo.soltar = null; }
  } catch {}
  try {
    if (window.chrome?.tabs?.getCurrent) {
      vivo.tabId ??= (await chrome.tabs.getCurrent())?.id;
      if (vivo.tabId != null) await chrome.tabs.update(vivo.tabId, { autoDiscardable: !ligar }); // não descartar a aba enquanto lê
    }
  } catch {}
}
const tituloBase = document.title;
function tituloProgresso(frac) { document.title = frac == null ? tituloBase : `${Math.round(frac * 100)}% · ${tituloBase}`; }
async function avisarFim(msg) {
  document.title = `✓ ${tituloBase}`;
  setTimeout(() => { if (!document.hidden) document.title = tituloBase; }, 4000);
  if (!document.hidden) return;
  try { if (window.chrome?.notifications) chrome.notifications.create('conferencia-' + Date.now(), { type: 'basic', iconUrl: 'icons/128.png', title: 'Conferência de laudos', message: msg, priority: 1 }); } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && document.title.startsWith('✓')) document.title = tituloBase; });

const RE_COD_TEXTO = /\d{2}\.\d{2}\.\d{2}\.\d{3}-\d/g;

/** imagem da folha guardada (JPEG) → ImageBitmap, só quando precisar (ver no papel / reler) */
async function imagemDaFolha(pg) { return pg?.jpeg ? createImageBitmap(pg.jpeg) : null; }

async function carregarProtocolo(files) {
  const arquivos = [...files].sort((a, b) => a.name.localeCompare(b.name, 'pt', { numeric: true }));
  await segurarAba(true);
  estado.iaVerif = new Map(); estado.iaConsertos = 0; estado.provisorio = null; estado.parcial = false; estado.lendo = true; estado.t0Leitura = Date.now(); estado.tPrimeiroParcial = null;
  try {
    await configurarWorker();
    // 1) lista de folhas de todos os arquivos
    const tarefas = [];
    for (const file of arquivos) {
      const reg = { arquivo: file.name, paginas: 0, modo: '', texto: '', resumos: 0, giradas: [], brancas: [], endireitadas: 0, iaLinhas: 0, modos: new Set() };
      estado.protocoloArquivos.push(reg);
      if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        const doc = await abrirPdf(file);
        reg.paginas = doc.numPages;
        for (let n = 1; n <= doc.numPages; n++) tarefas.push({ reg, file, doc, num: n });
      } else if (file.type.startsWith('image/')) {
        reg.paginas = 1; tarefas.push({ reg, file, img: true });
      } else reg.modo = 'formato não suportado (use JPG, PNG ou PDF)';
    }
    // 2) lê as folhas: a tela desenha a próxima enquanto o worker faz o OCR das anteriores
    const total = tarefas.length, prog = new Array(total).fill(0), saida = new Array(total);
    let ultimoRotulo = '';
    const atualizar = () => { const f = prog.reduce((s, x) => s + x, 0) / Math.max(1, total); progresso(f, `Lendo folhas: ${prog.filter((x) => x >= 1).length} de ${total}${ultimoRotulo ? ' · ' + ultimoRotulo : ''}`); tituloProgresso(f); };
    const lerTarefa = async (t, k) => {
      const rotulo = t.img ? `OCR ${t.file.name}` : `OCR ${t.file.name}: página ${t.num} de ${t.doc.numPages}`;
      let bmp;
      if (t.img) {
        try { bmp = await createImageBitmap(t.file); } catch { t.reg.modo = 'formato não suportado (use JPG, PNG ou PDF)'; prog[k] = 1; return; }
      } else {
        const page = await t.doc.getPage(t.num);
        const linhas = C.agruparLinhas(await itensDaPagina(page));
        const texto = linhas.map((l) => l.texto).join('\n');
        if ((texto.match(RE_COD_TEXTO) || []).length >= 3) {
          // PDF com texto: não precisa de OCR
          const vp = page.getViewport({ scale: 1 });
          const lns = linhas.map((l) => ({ texto: l.texto, x0: Math.min(...l.itens.map((x) => x.x)) / vp.width, x1: Math.max(...l.itens.map((x) => x.x + (x.w || 0))) / vp.width, y0: (vp.height - l.y - 9) / vp.height, y1: (vp.height - l.y + 2) / vp.height }));
          saida[k] = { t, texto, info: { pagina: t.num, pdf: { doc: t.doc, num: t.num }, linhas: lns }, modo: 'texto' };
          prog[k] = 1; atualizar(); return;
        }
        const vp1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 2000 / vp1.width });
        const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
        // intent 'print' = desenha sem requestAnimationFrame (que o Chrome pausa com a aba escondida)
        await page.render({ canvasContext: cv.getContext('2d'), viewport: vp, intent: 'print' }).promise;
        bmp = await createImageBitmap(cv);
        cv.width = cv.height = 0; page.cleanup();
      }
      const r = await pedir({ tipo: 'folha', bitmap: bmp, rotulo, melhorar: $('#chkMelhorar').checked }, [bmp],
        (m) => { prog[k] = Math.min(0.95, Math.max(prog[k], m.frac * 0.9)); ultimoRotulo = m.rotulo; atualizar(); });
      saida[k] = { t, texto: r.texto, info: { ...r.info, pagina: t.img ? 1 : t.num }, modo: 'OCR' };
      prog[k] = 1; atualizar();
    };
    // 3) registra cada folha assim que ela fica pronta (na ordem do scan) e, com o fechamento já carregado,
    //    confere as folhas lidas até agora (provisório) e manda a IA nos laudos com problema DESTA folha
    let cursor = 0;
    const despejar = () => {
      let novas = 0;
      while (cursor < total && (saida[cursor] || prog[cursor] >= 1)) { const s = saida[cursor++]; if (s && registrarFolha(s)) novas++; }
      if (novas && estado.fechamento) agendarParcial(cursor, total);
    };
    const voando = new Set(), max = proc.leitores + 1;
    for (let k = 0; k < total; k++) {
      const p = lerTarefa(tarefas[k], k).catch((e) => { console.error(e); prog[k] = 1; tarefas[k].reg.erro = e.message; }).finally(despejar);
      voando.add(p); p.finally(() => voando.delete(p));
      if (voando.size >= max) await Promise.race(voando);
    }
    await Promise.all(voando);
    despejar();
  } catch (e) {
    console.error(e);
    alert('Erro ao ler o protocolo: ' + e.message);
  }
  // 4) CONFERÊNCIA FINAL: espera a IA das folhas terminar, monta o lote inteiro e confere de novo (sem reler
  //    imagem). As regras que dependem do lote todo (laudo que continua na folha seguinte, numeração 1, 2, 3,
  //    mesmo pedido em dois laudos) só valem aqui — o que mudar em relação ao provisório fica marcado.
  clearTimeout(estado.parcialTimer); estado.parcialTimer = null;
  if (estado.filaIA) { progresso(0.99, '🤖 Terminando a IA das últimas folhas…'); await estado.filaIA.catch(() => {}); }
  const provisorio = estado.parcial && estado.resultado ? new Map(estado.resultado.resultados.map((x) => [chaveIA(x.laudo), x.situacao])) : null;
  estado.parcial = false;
  estado.provisorio = provisorio;
  progresso(null); tituloProgresso(null); $('#avisoParcial')?.remove();
  // quantidade diferente de 1 (rara): a IA relê o número antes de montar os laudos (com ou sem fechamento)
  await qtdsComIA().catch((e) => console.warn('quantidades', e));
  // folhas escaneadas fora de ordem: reagrupa por lote e "Página X de N" antes de montar os laudos
  const montado = C.montarTextoProtocolo(estado.paginasProt);
  estado.reforcado = false;
  estado.textoProtocolo = montado.texto;
  estado.reordenou = montado.reordenou;
  estado.paginasMontadas = montado.paginas; estado.paginasFaltando = montado.paginasFaltando; estado.aliasLote = montado.alias; estado.paginasRepetidas = montado.repetidas || [];
  lerProtocoloAtual();
  estado.lendo = false;
  await segurarAba(false);
  // sem fechamento: a IA relê o nº do pedido dos laudos em dúvida (só vira SUGESTÃO na Revisão da leitura)
  if (!estado.fechamento) await pedidosIASemFechamento().catch((e) => console.warn('pedidos sem fechamento', e));
  const nL = estado.protocolo?.laudos.length || 0, nMud = estado.resultado ? estado.resultado.resultados.filter((x) => x.mudouNoFinal).length : 0;
  avisarFim(`Protocolo lido: ${nL} laudo(s)${estado.resultado ? ', conferência pronta' : ' — carregue o fechamento para conferir'}.${nMud ? ` ${nMud} laudo(s) mudaram na conferência final (marcados com ↻).` : ''}`);
}
function registrarFolha(s) {
  {
    {
      const { t, texto, info } = s, reg = t.reg;
      reg.modos.add(s.modo); reg.modo = [...reg.modos].join(' + ');
      if (info.endireitada) reg.endireitadas++;
      if (info.ia) reg.iaLinhas += info.ia.trocadas + info.ia.novas;
      if (info.iaLog) (estado.iaLog ||= []).push(...info.iaLog);
      if (info.girada) reg.giradas.push(t.img ? `${info.girada}°` : `pág. ${t.num} (${info.girada}°)`);
      if (info.branca) { reg.brancas.push(info.pagina || 1); return false; }
      const r = C.ehPaginaResumo(texto);
      if (r.resumo) { reg.resumos++; estado.resumos.push({ texto, arquivo: t.file.name, motivo: r.motivo }); return false; }
      const id = 'p' + (++estado.nPag);
      estado.paginasImg[id] = { jpeg: info.jpeg, w: info.w, h: info.h, pdf: info.pdf, linhas: info.linhas || [], arquivo: t.file.name, pagina: info.pagina || 1 };
      reg.texto += `@@PAG ${id}@@\n` + texto + '\n';
      estado.paginasProt.push({ id, texto });
      return true;
    }
  }
}

// ---------- conferência FOLHA A FOLHA (provisória) ----------
// REGRA: só com o FECHAMENTO JÁ CARREGADO antes do protocolo. Sem ele, só lê; confere tudo quando ele chegar.
function agendarParcial(lidas, total) {
  estado.parcialInfo = { lidas, total };
  if (estado.parcialTimer) return;
  estado.parcialTimer = setTimeout(() => {
    estado.parcialTimer = null;
    if (!estado.fechamento || !estado.paginasProt.length) return;
    estado.parcial = true; estado.nParciais = (estado.nParciais || 0) + 1; estado.tPrimeiroParcial ??= Date.now() - estado.t0Leitura;
    const m = C.montarTextoProtocolo(estado.paginasProt);
    estado.textoProtocolo = m.texto; estado.paginasMontadas = m.paginas; estado.paginasFaltando = m.paginasFaltando; estado.paginasRepetidas = m.repetidas || [];
    lerProtocoloAtual();
    avisoParcial();
  }, 2000); // no máximo uma conferência provisória a cada 2 s (o lote inteiro é conferido de novo a cada vez)
}
function avisoParcial() {
  const sec = $('#secResultado'); if (!sec || !estado.parcial) return;
  let el = $('#avisoParcial');
  if (!el) { el = document.createElement('div'); el.id = 'avisoParcial'; el.className = 'aviso parcial'; sec.prepend(el); }
  const { lidas = 0, total = 0 } = estado.parcialInfo || {};
  el.innerHTML = `⏳ <b>Conferência provisória</b>: ${lidas} de ${total} folha(s) lidas — o resultado vai aparecendo e a IA já está relendo os laudos com problema. Quando a última folha terminar, a extensão faz a <b>conferência final</b> do lote inteiro; o que mudar fica marcado com ↻.`;
}
/** IA da conferência folha a folha: relê, um por vez, os laudos com problema das folhas já lidas.
 *  REGRA: cada laudo passa pela IA UMA vez só; correção feita à mão nunca é desfeita. */
function filaIA() {
  if (estado.filaIA || !ia.pronta || !$('#chkIA').checked || !estado.resultado) return;
  estado.filaIA = (async () => {
    try {
      for (;;) {
        const pend = problemasIA(estado.resultado).filter((x) => !jaVerificadoIA(x.laudo) && estado.paginasImg[x.laudo.pagina]?.jpeg);
        if (!pend.length) break;
        const id = pend[0].laudo.pagina, daFolha = pend.filter((x) => x.laudo.pagina === id);
        const mudou = await reforcar(daFolha, { semReler: true, prog: (f, rot) => progressoIA(rot) });
        if (mudou && estado.parcial) { // confere de novo com o que a IA consertou
          const m = C.montarTextoProtocolo(estado.paginasProt);
          estado.textoProtocolo = m.texto; estado.paginasMontadas = m.paginas;
          lerProtocoloAtual(); avisoParcial();
        }
      }
    } catch (e) { console.warn('IA folha a folha', e); }
    finally { progressoIA(null); estado.filaIA = null; }
  })();
}
/** linha da IA no aviso fixo, embaixo do andamento do OCR */
function progressoIA(texto) {
  const el = $('#progresso .prog-ia'); if (!el) return;
  el.hidden = !texto; el.textContent = texto || '';
}
/** depois da conferência final: marca o laudo cuja situação mudou em relação à conferência provisória */
function marcarMudancasFinais() {
  const prov = estado.provisorio; if (!prov || estado.parcial || !estado.resultado) return;
  for (const x of estado.resultado.resultados) { const a = prov.get(chaveIA(x.laudo)); x.mudouNoFinal = a != null && a !== x.situacao ? a : null; }
}

function catalogoAtual() {
  const doFechamento = {};
  if (estado.fechamento) for (const p of Object.values(estado.fechamento.pedidos)) for (const i of p.itens) (doFechamento[i.code] ||= []).push(i.desc);
  return C.montarCatalogo(window.CATALOGO_BASE, estado.aprendidos, doFechamento);
}

/** Quando o protocolo é lido de novo (a IA consertou uma linha), o que a PESSOA fez não pode se perder:
 *  laudo corrigido à mão volta como ela deixou, laudo ignorado continua fora, e o pedido achado na
 *  releitura do cabeçalho continua. Casa o laudo velho com o novo pela folha + pedido/nome lidos pelo OCR. */
const idOcr = (l) => l.idOrig || { pedido: l.pedidoOcr || l.pedido || '', nome: l.nomeOcr || l.nome || '' };
function casarLaudo(velho, P) {
  const id = idOcr(velho), mesmaFolha = P.laudos.filter((o) => o.pagina === velho.pagina);
  return (id.pedido && mesmaFolha.find((o) => o.pedido === id.pedido)) || (id.nome && mesmaFolha.find((o) => o.nome === id.nome))
    || (id.n === mesmaFolha.length && mesmaFolha[id.k]) || null;
}
function manterDoUsuario(velho, novo) {
  for (const m of velho.laudos.filter((l) => l.manual)) {
    const alvo = casarLaudo(m, novo);
    if (alvo) novo.laudos[novo.laudos.indexOf(alvo)] = m;
    else { const k = novo.laudos.findIndex((o) => o.pagina === m.pagina); novo.laudos.splice(k >= 0 ? k + (m.idOrig?.k || 0) : novo.laudos.length, 0, m); }
  }
  for (const v of velho.laudos.filter((l) => !l.manual && (l.relido || l.pedidoIA || l.iaPedidoLido || l.iaNomeLido || l.pedidoQuase || l.pedidoNoPapel))) {
    const alvo = casarLaudo(v, novo); if (!alvo || alvo.manual) continue;
    for (const c of ['pedido', 'pedidoOcr', 'pedidoReleitura', 'relido', 'nome', 'data', 'semCabecalho', 'pedidoIlegivel', 'pedidoIA', 'pedidoRestrito', 'iaPedidoLido', 'iaPedidoSF', 'nomeOcr', 'nomeIA', 'iaNomeLido', 'pedidoQuase', 'pedidoNoPapel']) if (v[c] !== undefined) alvo[c] = v[c];
    if (v.iaPedidoComp) Object.defineProperty(alvo, 'iaPedidoComp', { value: v.iaPedidoComp, writable: true, configurable: true, enumerable: false });
    if (v.iaPedidoCompEsp) Object.defineProperty(alvo, 'iaPedidoCompEsp', { value: v.iaPedidoCompEsp, writable: true, configurable: true, enumerable: false });
  }
  // edições feitas na Revisão (quantidade, código, tirar/pôr exame, pedido/nome/data): passam para o laudo
  // relido, exame por exame — os exames novos que a releitura trouxer (folha seguinte) continuam
  for (const v of velho.laudos.filter((l) => !l.manual && l.editadoRevisao)) {
    const alvo = casarLaudo(v, novo); if (!alvo || alvo.manual) continue;
    Object.assign(alvo, v.camposEditados || {}, { editadoRevisao: true, idOrig: v.idOrig, camposEditados: v.camposEditados, removidos: v.removidos, pedidoSugerido: v.pedidoSugerido || alvo.pedidoSugerido });
    const usados = new Set();
    for (const it of v.itens.filter((i) => i.editado || i.qtdEditada)) {
      if (it.adicionado) { if (!alvo.itens.some((x) => x.code === it.code)) alvo.itens.push({ ...it }); continue; }
      const k = it.codeOcr ?? it.code;
      const t = alvo.itens.find((x) => !usados.has(x) && (x.codeOcr ?? x.code) === k);
      if (t) { usados.add(t); Object.assign(t, { code: it.code, desc: it.desc, qtd: it.qtd, qtdEditada: it.qtdEditada, status: it.status, editado: true, codeOcr: k, motivo: it.motivo, opcoes: it.opcoes, dica: it.dica }); }
    }
    if (v.removidos?.length) { const rm = new Set(v.removidos); alvo.itens = alvo.itens.filter((x) => !rm.has(x.codeOcr ?? x.code) || x.adicionado); }
  }
  for (const ig of estado.ignorados || []) { const alvo = casarLaudo(ig, novo); if (alvo && !alvo.manual) novo.laudos.splice(novo.laudos.indexOf(alvo), 1); }
}
function lerProtocoloAtual() {
  if (!estado.textoProtocolo.trim()) return;
  const velho = estado.protocolo;
  estado.protocolo = C.lerProtocolo(estado.textoProtocolo, catalogoAtual(), { paginas: estado.paginasMontadas || [] });
  if (velho) manterDoUsuario(velho, estado.protocolo);
  desenharResumoFechamento();
  desenharResumoProtocolo();
  desenharRevisao();
  if (estado.fechamento) conferir(); else $('#secResultado').hidden = true;
}

function verificacaoResumo() {
  if (!estado.resumos.length || !estado.protocolo) return null;
  const cat = catalogoAtual();
  const r = { quantidades: {}, semCodigo: [], total: 0, lotes: new Set() };
  for (const x of estado.resumos) {
    const y = C.lerResumo(x.texto, cat.conhecidos);
    if (y.lote) r.lotes.add(y.lote);
    for (const [c, q] of Object.entries(y.quantidades)) r.quantidades[c] = (r.quantidades[c] || 0) + q;
    r.semCodigo.push(...y.semCodigo); r.total += y.total;
  }
  return { ...r, dif: C.conferirComResumo(estado.protocolo, r) };
}

function desenharResumoProtocolo() {
  const p = estado.protocolo;
  const v = verificacaoResumo();
  const nomeDe = (c) => { const n = catalogoAtual().mapa.get(c); return n ? [...n][0] : ''; };
  // folha que falta = só a última do lote E todos os laudos do lote lidos (nº até o "Total de laudos"): é o resumo
  const ehSoResumo = (x) => { const lt = p.lotes.find((l) => l.lote === x.lote), ls = p.laudos.filter((l) => l.lote === x.lote);
    return x.faltam.length === 1 && x.faltam[0] === x.de && lt?.totalLaudos && ls.length >= lt.totalLaudos && Math.max(0, ...ls.map((l) => +l.seq || 0)) >= lt.totalLaudos; };
  const faltaReal = (estado.paginasFaltando || []).filter((x) => !ehSoResumo(x)), faltaResumo = (estado.paginasFaltando || []).filter(ehSoResumo);
  const nExames = p.laudos.reduce((s, l) => s + l.itens.reduce((a, i) => a + (i.qtd || 1), 0), 0); // soma as quantidades, como o "Total de procedimentos" impresso
  const falta = (lido, total) => (total && lido < total ? ` <span class="tag corrigido">faltam ${total - lido}</span>` : '');
  const its = p.laudos.flatMap((l) => l.itens);
  const nDuv = its.filter((i) => i.status === 'duvida').length, nCor = its.filter((i) => i.status === 'corrigido').length;
  const txtRev = [nDuv && `${nDuv} dúvida(s)`, nCor && `${nCor} corrigido(s)`].filter(Boolean).join(', ');
  $('#resProtocolo').innerHTML =
    estado.protocoloArquivos.map((x) => `<div class="arq"><span>🧾 ${esc(x.arquivo)}</span><span>${x.paginas} pág. · ${esc(x.modo)}${x.resumos ? ' · resumo do lote ignorado' : ''}${x.brancas?.length ? ` · ${x.brancas.length === x.paginas ? 'folha em branco, pulada' : `${x.brancas.length} folha(s) em branco pulada(s)${x.paginas > 1 ? ` (pág. ${x.brancas.join(', ')})` : ''}`}` : ''}${x.giradas?.length ? ` · <b>girada automaticamente</b> ${esc(x.giradas.join(', '))}` : ''}${x.endireitadas ? ` · ${x.endireitadas} folha(s) torta(s) endireitada(s)` : ''}</span></div>`).join('') +
    `<dl><dt>${p.lotes.length > 1 ? 'Lotes' : 'Lote'}</dt><dd>${p.lotes.length ? p.lotes.map((x) => esc(x.lote)).join(' · ') : esc(p.lote || '—')}</dd>
     <dt>Unidade coleta</dt><dd>${p.unidadesColeta.length ? p.unidadesColeta.map((u) => esc(u.codigo + ' - ' + u.nome)).join('<br>') : '—'}</dd>
     ${estado.reordenou ? `<dt>Ordem</dt><dd><span class="tag info">folhas fora de ordem: reorganizadas por lote e página</span></dd>` : ''}
     ${estado.paginasRepetidas?.length ? `<dt>Folhas repetidas</dt><dd><span class="tag info" title="A mesma folha veio duas vezes no arquivo (mesmo lote, página, pedidos e exames). Foi lida uma vez só.">${estado.paginasRepetidas.length} folha(s) iguais a outras, ignoradas</span> <small>${estado.paginasRepetidas.map((r) => { const a = estado.paginasImg[r.id], b = estado.paginasImg[r.igualA]; return esc(`pág. ${a?.pagina ?? '?'} = pág. ${b?.pagina ?? '?'}${r.lote ? ` (lote ${r.lote}${r.pagina ? `, folha ${r.pagina}` : ''})` : ''}`); }).join(' · ')}</small></dd>` : ''}
     ${p.repetidos?.length ? `<dt>Laudos repetidos</dt><dd><span class="tag info" title="Mesmo pedido, mesmo nome e os mesmos exames lidos duas vezes (folha escaneada de novo). Contado uma vez só.">${p.repetidos.length} laudo(s) lido(s) duas vezes, contado(s) uma vez</span> <small>${p.repetidos.map((r) => esc(r.nome || r.pedido)).join(', ')}</small></dd>` : ''}
     ${estado.ignorados?.length ? `<dt>Ignorados por você</dt><dd>${estado.ignorados.map((l, k) => `<span class="tag corrigido">${esc(l.nome || l.pedido || 'laudo')} <button class="btn mini fantasma" data-desfazer-ignorar="${k}" title="Voltar este laudo para a conferência">desfazer</button></span>`).join(' ')}</dd>` : ''}
     ${faltaReal.length ? `<dt>Folhas faltando</dt><dd>${faltaReal.map((x) => `<span class="tag corrigido">lote ${esc(x.lote)}: pág. ${x.faltam.join(', ')} de ${x.de}</span>`).join(' ')}</dd>` : ''}
     ${faltaResumo.length ? `<dt>Última folha</dt><dd><span class="tag info" title="Todos os laudos destes lotes foram lidos (bate com o Total de laudos impresso); a última folha que não veio deve ser só o resumo do lote / assinaturas.">${faltaResumo.length} lote(s) sem a última folha, mas com todos os laudos lidos</span> <small>${faltaResumo.map((x) => esc(`${x.lote} (pág. ${x.de})`)).join(' · ')}</small></dd>` : ''}
     ${p.lacunas?.filter((x) => !estado.paginasFaltando?.some((f) => f.lote === x.lote)).length ? `<dt>Laudos não lidos</dt><dd>${p.lacunas.filter((x) => !estado.paginasFaltando?.some((f) => f.lote === x.lote)).map((x) => `<span class="tag duvida">lote ${esc(x.lote)}: nº ${x.faltam.join(', ')}</span>`).join(' ')}</dd>` : ''}
     ${estado.reforcado && ia.pronta ? `<dt>🤖 IA local</dt><dd>${estado.iaConsertos ? `<span class="tag ok">consertou ${estado.iaConsertos} linha(s)</span> nos laudos com problema` : 'releu os laudos com problema — nada a consertar'}</dd>` : ''}
     <dt>Laudos lidos</dt><dd>${p.laudos.length}${p.totalLaudos ? ' de ' + p.totalLaudos : ''}${falta(p.laudos.length, p.totalLaudos)}${p.totalLaudos && p.laudos.length > p.totalLaudos ? ` <span class="tag duvida" title="Mais laudos do que o total impresso: alguma folha pode ter vindo repetida ou de outro lote.">${p.laudos.length - p.totalLaudos} a mais que o impresso</span>` : ''}</dd>
     <dt>Exames lidos</dt><dd>${nExames}${p.totalProcedimentos ? ' de ' + p.totalProcedimentos : ''}${falta(nExames, p.totalProcedimentos)}</dd>
     ${v && p.lote && v.lotes.size && !v.lotes.has(p.lote) ? `<dt>Resumo do lote</dt><dd><span class="tag duvida">é do lote ${esc([...v.lotes].join(', '))}, não do ${esc(p.lote)}</span></dd>` : v ? `<dt>Resumo do lote</dt><dd>${v.dif.length ? `<span class="tag corrigido">${v.dif.length} código(s) não batem</span>` : '<span class="tag ok">bate com a leitura</span>'}</dd>` : ''}</dl>` +
    `<button class="btn mini fantasma revisar" data-ir-aba="revisao">Revisar leitura${txtRev ? ` · ${txtRev}` : ''}</button>` +
    (v && v.dif.length && !(p.lote && v.lotes.size && !v.lotes.has(p.lote)) ? `<details class="verif"><summary>Comparação com o resumo do lote</summary><ul>${v.dif.map((d) => `<li><code>${C.fmtCod(d.code)}</code> ${esc(nomeDe(d.code))}: resumo ${d.resumo}, lidos ${d.lidos}</li>`).join('')}</ul>${v.semCodigo.length ? `<small>${v.semCodigo.length} linha(s) do resumo ilegíveis: ${v.semCodigo.map((s) => esc(s.nome)).join(', ')}</small>` : ''}</details>` : '');
}

// ---------- Abas ----------
function mostrarAba(nome) {
  document.querySelectorAll('.aba').forEach((b) => { const on = b.dataset.aba === nome; b.classList.toggle('ativa', on); b.setAttribute('aria-selected', on); });
  $('#abaConferencia').hidden = nome !== 'conferencia';
  $('#abaRevisao').hidden = nome !== 'revisao';
  $('#abaNomes').hidden = nome !== 'nomes';
  $('#abaHistorico').hidden = nome !== 'historico';
  if (nome === 'historico') carregarHistorico();
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => mostrarAba(b.dataset.aba)));
document.addEventListener('click', (ev) => { const b = ev.target.closest('[data-ir-aba]'); if (b) mostrarAba(b.dataset.irAba); });

function atualizarContador() {
  const el = $('#contRevisao'), p = estado.protocolo;
  if (!p) { el.hidden = true; return; }
  const itens = p.laudos.flatMap((l) => l.itens);
  const duvidas = itens.filter((i) => i.status === 'duvida').length;
  const corrigidos = itens.filter((i) => i.status === 'corrigido').length;
  el.hidden = !(duvidas || corrigidos);
  el.textContent = duvidas || corrigidos;
  el.classList.toggle('so-corrigido', !duvidas);
  el.title = `${duvidas} dúvida(s), ${corrigidos} corrigido(s)`;
}

// ---------- Busca e filtros (usados nas abas Resultado, Revisão e Nomes) ----------
const semAc = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
/** Todas as palavras da busca precisam aparecer. Números também casam ignorando pontos e traços
 *  (buscar "0202010473" acha "02.02.01.047-3" e vice-versa). */
function casaBusca(q, partes) {
  const termos = semAc(q).split(/\s+/).filter(Boolean);
  if (!termos.length) return true;
  const txt = semAc(partes.join(' | '));
  const digs = partes.map((p) => String(p ?? '').replace(/\D/g, '')).filter(Boolean);
  return termos.every((t) => {
    if (txt.includes(t)) return true;
    const td = t.replace(/\D/g, '');
    return td.length >= 3 && td.length === t.replace(/[.\-/]/g, '').length && digs.some((d) => d.includes(td));
  });
}
function ligarFiltro(id, render, padrao) {
  const el = $('#' + id), st = { q: '', chip: padrao, exame: '' };
  const inp = el.querySelector('input[type=search]'), lim = el.querySelector('.limpar'), sel = el.querySelector('.sel-exame'), selLote = el.querySelector('.sel-lote');
  st.lote = '';
  if (selLote) selLote.addEventListener('change', () => { st.lote = selLote.value; render(); });
  /** lista de lotes (só aparece se houver mais de um) */
  st.opcoesLote = (lotes) => {
    if (!selLote) return;
    const ls = [...new Set(lotes.filter(Boolean))];
    selLote.hidden = ls.length < 2;
    selLote.innerHTML = '<option value="">Todos os lotes</option>' + ls.map((x) => `<option value="${esc(x)}">Lote ${esc(x)}</option>`).join('');
    if (!ls.includes(st.lote)) st.lote = '';
    selLote.value = st.lote;
  };
  st.passaLote = (lote) => !st.lote || lote === st.lote;
  const marcar = () => el.querySelectorAll('.chip').forEach((b) => b.classList.toggle('ativo', b.dataset.v === st.chip));
  let t;
  inp.addEventListener('input', () => { st.q = inp.value; lim.hidden = !inp.value; clearTimeout(t); t = setTimeout(render, 120); });
  inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') { inp.value = ''; st.q = ''; lim.hidden = true; render(); } });
  lim.addEventListener('click', () => { inp.value = ''; st.q = ''; lim.hidden = true; render(); inp.focus(); });
  el.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => { st.chip = b.dataset.v; marcar(); render(); }));
  if (sel) sel.addEventListener('change', () => { st.exame = sel.value; render(); });
  st.set = (chip) => { st.chip = chip; marcar(); render(); };
  st.contar = (mapa) => el.querySelectorAll('.chip .n').forEach((n) => { const v = mapa[n.dataset.n]; n.textContent = v == null ? '' : v; n.classList.toggle('zero', !v); });
  st.mostrando = (n, total) => { el.querySelector('.mostrando').textContent = `mostrando ${n} de ${total}`; };
  st.opcoesExame = (lista) => {
    if (!sel) return;
    sel.innerHTML = '<option value="">Qualquer exame</option>' + lista.map((o) => `<option value="${o.code}">${esc(o.rotulo)}</option>`).join('');
    if (!lista.some((o) => o.code === st.exame)) st.exame = '';
    sel.value = st.exame;
  };
  st.limpar = () => { inp.value = ''; st.q = ''; lim.hidden = true; st.exame = ''; if (sel) sel.value = ''; st.lote = ''; if (selLote) selLote.value = ''; st.chip = padrao; marcar(); };
  marcar();
  return st;
}

// ---------- Revisão ----------
function statusLaudo(l) {
  if (l.semCabecalho || !/^\d{10}$/.test(l.pedido) || l.nome.length < 5) return 'duvida';
  if (l.itens.some((i) => i.status === 'duvida')) return 'duvida';
  if (l.itens.some((i) => i.status === 'corrigido')) return 'corrigido';
  return 'ok';
}

function desenharRevisao() {
  const p = estado.protocolo;
  $('#secRevisao').hidden = false;
  $('#revisaoVazia').hidden = true;
  atualizarContador();
  $('#avisosProtocolo').innerHTML = [...new Set(p.avisos)].map((a) => `<div class="aviso">${esc(a)}</div>`).join('');
  const F = FRev;
  const sugPed = sugestoesPedidoTodas(p.laudos);
  const sts = p.laudos.map((l) => (sugPed.has(l) && statusLaudo(l) !== 'duvida' ? 'duvida' : statusLaudo(l)));
  F.contar({ duvida: sts.filter((s) => s === 'duvida').length, corrigido: sts.filter((s) => s === 'corrigido').length, pendente: sts.filter((s) => s !== 'ok').length, todos: sts.length });
  F.opcoesLote(p.laudos.map((l) => l.lote));
  const passaChip = (st) => F.chip === 'todos' || (F.chip === 'pendente' ? st !== 'ok' : st === F.chip);
  const itemBate = (it) => F.q && casaBusca(F.q, [it.code, C.fmtCod(it.code), it.desc]);
  let mostrados = 0;
  const genRev = ++revisaoDom.gen; revisaoDom.mapas.set(genRev, p.laudos.slice());
  for (const g of revisaoDom.mapas.keys()) if (g < genRev - 4) revisaoDom.mapas.delete(g);
  const html = p.laudos.map((l, li) => {
    const st = sts[li];
    if (!passaChip(st) || !F.passaLote(l.lote)) return '';
    if (!casaBusca(F.q, [l.nome, l.pedido, l.data, l.lote, ...l.itens.flatMap((i) => [i.code, C.fmtCod(i.code), i.desc])])) return '';
    mostrados++;
    return `<div class="laudo" data-l="${li}" data-gen="${genRev}">
      <div class="laudo-cab">
        <span class="seq">#${esc(l.seq || '?')}</span>
        <span class="ped-cel"><input class="campo cod ${/^\d{10}$/.test(l.pedido) ? (sugPed.has(l) ? 'suspeito' : '') : 'invalido'}" data-campo="pedido" value="${esc(l.pedido)}" placeholder="Pedido" title="Pedido">${sugPed.has(l) ? (() => { const sg = sugPed.get(l); return `<button class="btn mini sug-ped${sg.ia === 'confirma' ? ' forte' : ''}" data-acao="usarPedido" data-ped="${sg.sugestao}" title="${esc(sg.motivo)}">${sg.ia === 'confirma' ? '💡🤖' : sg.ia === 'lido' ? '🤖' : '💡'} será ${sg.sugestao}?</button>${sg.alternativa ? `<button class="btn mini sug-ped" data-acao="usarPedido" data-ped="${sg.alternativa}" title="A IA local releu o cabeçalho e leu este número (diferente da sugestão pela família). Confira no papel.">🤖 ou ${sg.alternativa}?</button>` : ''}`; })() : ''}</span>
        <input class="campo" data-campo="nome" value="${esc(l.nome)}" placeholder="Nome do paciente">
        <span class="tag ${st}">${{ ok: 'ok', corrigido: 'corrigido', duvida: 'dúvida' }[st]} · ${l.itens.length} exames${l.lote ? ` · lote ${esc(l.lote)}` : ''}</span>
        ${estado.paginasImg[l.pagina] ? `<button class="btn mini fantasma" data-papel-laudo="${li}" title="Ver este laudo no papel">🔍 papel</button>` : ''}
      </div>
      <div class="itens">${l.itens.map((it, ii) => `
        <div class="item ${it.status}${itemBate(it) ? ' achou' : ''}" data-i="${ii}" title="${esc(it.motivo || '')}">
          <span class="n-item" title="Ordem no papel">${ii + 1}</span><input class="campo qtd${(it.qtd || 1) !== 1 ? ' diferente' : ''}" data-campo="qtd" value="${it.qtd || 1}" inputmode="numeric" maxlength="1" title="Quantidade (coluna Qtde do papel)${it.qtdLida ? ` — o OCR leu ${it.qtdLida}` : ''}${estado.qtdIA?.has(l.pagina + '|' + it.code) ? ` — 🤖 a IA releu este número (o OCR tinha lido ${estado.qtdIA.get(l.pagina + '|' + it.code)})` : ''}"><input class="campo cod ${C.codigoValido(it.code) ? '' : 'invalido'}" data-campo="code" value="${esc(C.fmtCod(it.code))}" placeholder="digite o código">
          <span class="desc">${esc(it.desc)}</span>
          ${it.status !== 'ok' ? `<span class="tag ${it.status}">${it.status === 'duvida' ? 'dúvida' : 'corrigido'}</span>` : ''}
          ${[...(it.opcoes || []), ...(it.dica ? [it.dica] : [])].map((c) => `<button class="btn mini fantasma" data-acao="usar" data-cod="${c}" title="Usar este código">${C.fmtCod(c)}</button>`).join('')}
          <button class="x" data-acao="remover" title="Remover esta linha">×</button>
        </div>`).join('')}</div>
      <div class="laudo-rodape"><button class="btn mini fantasma" data-acao="addExame">+ exame</button></div>
    </div>`;
  }).join('');
  F.mostrando(mostrados, p.laudos.length);
  revisaoDom.desenhando = true;
  try {
  $('#listaLaudos').innerHTML = html || `<div class="vazio">${F.q ? 'Nada encontrado para essa busca.' : F.chip === 'duvida' ? 'Nenhum laudo com dúvida. 👍' : 'Nenhum laudo neste filtro.'}</div>`;
  } finally { revisaoDom.desenhando = false; }
}

// ---------- Revisão: a edição vai SEMPRE para o laudo/exame que estava na tela ----------
// A lista é redesenhada durante a leitura (folha a folha) e quando a IA termina. O Chrome dispara o "change"
// do campo que você estava digitando NO MEIO do redesenho, quando o protocolo já foi relido — o índice antigo
// apontaria para OUTRO paciente. Por isso cada desenho guarda os objetos, e a edição acha o laudo certo.
function laudoDaTela(el) {
  const d = el.closest('.laudo'); if (!d) return null;
  const orig = revisaoDom.mapas.get(+d.dataset.gen)?.[+d.dataset.l];
  if (!orig) return null;
  if (estado.protocolo.laudos.includes(orig)) return { l: orig, orig };
  const novo = casarLaudo(orig, estado.protocolo);
  return novo ? { l: novo, orig } : null;
}
function itemDaTela(ref, el) {
  const d = el.closest('.item'); if (!d) return null;
  const it = ref.orig.itens[+d.dataset.i]; if (!it) return null;
  if (ref.l === ref.orig) return it;
  const k = it.codeOcr ?? it.code;
  return ref.l.itens.find((x) => (x.codeOcr ?? x.code) === k) || null;
}
/** marca o laudo como editado na Revisão: a edição sobrevive se a folha for relida (leitura folha a folha, IA) */
function marcarEdicaoRev(l) {
  if (!l.idOrig) {
    const mesma = estado.protocolo.laudos.filter((o) => o.pagina === l.pagina);
    l.idOrig = { pedido: l.pedidoOcr || l.pedido || '', nome: l.nomeOcr || l.nome || '', n: mesma.length, k: mesma.indexOf(l) };
  }
  l.editadoRevisao = true;
}
$('#listaLaudos').addEventListener('change', (ev) => {
  const inp = ev.target.closest('input.campo'); if (!inp) return;
  const ref = laudoDaTela(inp); if (!ref) return;
  const l = ref.l; marcarEdicaoRev(l);
  const campo = inp.dataset.campo;
  if (campo === 'qtd') {
    const it = itemDaTela(ref, inp), q = +inp.value.replace(/\D/g, '');
    if (it && q >= 1 && q <= 9) { it.codeOcr ??= it.code; it.qtd = q; it.qtdEditada = true; it.editado = true; }
  } else if (campo === 'code') {
    const it = itemDaTela(ref, inp); if (!it) return;
    it.codeOcr ??= it.code;
    const dig = inp.value.replace(/\D/g, '');
    it.code = dig; it.status = C.codigoValido(dig) ? 'ok' : 'duvida'; it.editado = true;
    it.motivo = it.status === 'ok' ? '' : 'Dígito verificador inválido';
    const nomes = catalogoAtual().mapa.get(dig);
    if (nomes) it.desc = [...nomes][0];
  } else {
    l[campo] = inp.value.trim().toUpperCase();
    if (campo === 'pedido') l.pedido = l.pedido.replace(/\D/g, '');
    l.semCabecalho = false;
    (l.camposEditados ||= {})[campo] = l[campo];
  }
  const depois = () => { desenharRevisao(); desenharResumoProtocolo(); if (estado.resultado) conferir(); };
  if (revisaoDom.desenhando) setTimeout(depois, 0); else depois();
});
$('#listaLaudos').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-acao]'); if (!b) return;
  const ref = laudoDaTela(b); if (!ref) return;
  const l = ref.l; marcarEdicaoRev(l);
  if (b.dataset.acao === 'remover') { const it = itemDaTela(ref, b); if (it) { (l.removidos ||= []).push(it.codeOcr ?? it.code); l.itens.splice(l.itens.indexOf(it), 1); } }
  if (b.dataset.acao === 'usarPedido') { if (l.pedido && !l.pedidoOcr) l.pedidoOcr = l.pedido; l.pedido = b.dataset.ped; l.pedidoIlegivel = false; l.semCabecalho = false; l.pedidoSugerido = true; (l.camposEditados ||= {}).pedido = l.pedido; }
  if (b.dataset.acao === 'usar') {
    const it = itemDaTela(ref, b), dig = b.dataset.cod; if (!it) return;
    it.codeOcr ??= it.code;
    Object.assign(it, { code: dig, status: 'ok', editado: true, motivo: '', opcoes: undefined, dica: undefined });
    const nomes = catalogoAtual().mapa.get(dig); if (nomes) it.desc = [...nomes][0];
  }
  if (b.dataset.acao === 'addExame') {
    const cod = prompt('Código do exame (ex.: 02.02.01.047-3):'); if (!cod) return;
    const dig = cod.replace(/\D/g, '');
    const nomes = catalogoAtual().mapa.get(dig);
    l.itens.push({ code: dig, desc: nomes ? [...nomes][0] : '', status: C.codigoValido(dig) ? 'ok' : 'duvida', editado: true, adicionado: true });
  }
  desenharRevisao(); desenharResumoProtocolo();
  if (estado.resultado) conferir();
});

// ---------- Conferência ----------
async function aprender() {
  // guarda nomes de exames confirmados para melhorar as próximas leituras
  const cat = catalogoAtual();
  let mudou = false;
  for (const l of estado.protocolo.laudos) for (const it of l.itens) {
    if (it.status !== 'ok' || !C.codigoValido(it.code) || !it.desc || it.desc.length < 3) continue;
    const ja = cat.mapa.get(it.code);
    if (ja && [...ja].some((n) => C.norm(n) === C.norm(it.desc))) continue;
    (estado.aprendidos[it.code] ||= []).push(it.desc);
    estado.aprendidos[it.code] = estado.aprendidos[it.code].slice(-5);
    mudou = true;
  }
  if (mudou) await store.set('aprendidos', estado.aprendidos);
}

// AGUARDANDO FATURAMENTO: laudo que não está no fechamento e cuja data é DEPOIS do último atendimento que este
// fechamento cobre — vai ser faturado no próximo. Não é erro: sai das pendências e fica separado (⏳), e o
// Histórico guarda para conferir quando o próximo fechamento chegar.
const diaNum = (d) => { const m = String(d || '').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? +(m[3] + m[2] + m[1]) : 0; };
function corteFechamento() {
  let c = 0;
  for (const p of Object.values(estado.fechamento?.pedidos || {})) if (!p.anterior) c = Math.max(c, diaNum(p.data));
  return c;
}
function marcarAguardando() {
  const corte = corteFechamento(); estado.corteFechamento = corte;
  for (const x of estado.resultado?.resultados || []) x.aguardandoFat = !!(corte && x.situacao === 'ausente' && diaNum(x.laudo.data) > corte);
}
const fmtDiaNum = (n) => (n ? `${String(n).slice(6, 8)}/${String(n).slice(4, 6)}/${String(n).slice(0, 4)}` : '');
function pedidosDoPapel() {
  let n = 0;
  const so10 = (t) => t.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/\D+/g, ' ');
  const textoFolha = new Map();
  for (const x of estado.resultado.resultados) {
    const l = x.laudo, f = x.fechamento;
    // só quando o NOME foi lido (o laudo foi achado pelo nome): sem nome, quem resolve é a releitura do cabeçalho
    if (!f || !l.nome || l.manual || x.como === 'pedido' || !/^\d{10}$/.test(f.pedido)) continue;
    if (estado.protocolo.laudos.some((o) => o !== l && o.pedido === f.pedido)) continue;
    // PEDIDO COM 1 DÍGITO ERRADO OU APAGADO (8↔6, 3↔I, faixa branca do scanner): o nome bateu com o
    // fechamento e o nº lido difere do pedido dele em só 1 dígito → é ele
    const lidoP = /^\d{10}$/.test(l.pedido || '') ? l.pedido : '', parc = String(l.parcial || '').replace(/\D/g, '');
    // cuidado: a mesma pessoa pode ter pedidos SEGUIDOS (…316 e …317). Não vale se o nº lido existe no
    // fechamento, nem se o dígito diferente é vizinho (±1, cara de pedido seguido e não de erro de leitura)
    const difs = lidoP ? [...lidoP].map((c, i) => [c, f.pedido[i]]).filter(([a, b]) => a !== b) : [];
    const dif1 = lidoP && !estado.fechamento.pedidos[lidoP] && difs.length === 1 && Math.abs(+difs[0][0] - +difs[0][1]) !== 1;
    const pedaco = !lidoP && parc.length >= 7 && Array.from({ length: 10 - parc.length + 1 }, (_, i) => [...parc].filter((c, j) => c !== f.pedido[i + j]).length).some((e) => e <= 1);
    if (dif1 || pedaco) {
      l.pedidoOcr = lidoP || parc; l.pedido = f.pedido; l.pedidoQuase = lidoP || parc; l.pedidoIlegivel = false; n++;
      continue;
    }
    if (/^\d{10}$/.test(l.pedido || '')) continue;
    if (!textoFolha.has(l.pagina)) {
      const linhas = estado.paginasImg[l.pagina]?.linhas?.map((q) => q.texto) || estado.paginasProt.find((q) => q.id === l.pagina)?.texto.split('\n') || [];
      textoFolha.set(l.pagina, so10(linhas.join('\n')));
    }
    if (!new RegExp(`(^|\\D)${f.pedido}(\\D|$)`).test(textoFolha.get(l.pagina))) continue;
    // o mesmo pedido não pode já ser de outro laudo
    if (estado.protocolo.laudos.some((o) => o !== l && o.pedido === f.pedido)) continue;
    l.pedidoOcr = l.pedido || ''; l.pedido = f.pedido; l.pedidoNoPapel = true; l.pedidoIlegivel = false; n++;
  }
  return n;
}
function conferir() {
  if (!estado.protocolo || !estado.fechamento) {
    if (!estado.fechamento) alert('Carregue também o PDF do fechamento.');
    return;
  }
  estado.resultado = C.comparar(estado.protocolo, estado.fechamento, estado.equivalencias, { vistos: estado.vistos || new Map() });
  // pedido que está IMPRESSO NA FOLHA mas não ficou no laudo (linha do pedido torta, separada do nome): se o
  // laudo foi achado pelo nome/exames e o nº do pedido desse paciente aparece no texto lido daquela folha,
  // o pedido é esse — está no papel, não é palpite. Confere de novo com o pedido certo.
  if (pedidosDoPapel()) estado.resultado = C.comparar(estado.protocolo, estado.fechamento, estado.equivalencias, { vistos: estado.vistos || new Map() });
  marcarAguardando();
  // identificador estável de cada laudo (para o histórico manter "resolvido"/observação depois de uma correção)
  const vistos = new Set();
  for (const x of estado.resultado.resultados) { if (!x.laudo.uid || vistos.has(x.laudo.uid)) x.laudo.uid = 'L' + (estado.proxUid = (estado.proxUid || 0) + 1); vistos.add(x.laudo.uid); }
  marcarConferidos();
  estado.protocolo.lacunas = C.calcularLacunas(estado.protocolo); // depois de separar laudos grudados
  desenharResumoProtocolo();
  estado.semCodigo = estado.protocolo.laudos.reduce((s, l) => s + l.itens.filter((i) => !C.codigoValido(i.code)).length, 0);
  marcarMudancasFinais();
  desenharResultado();
  if (estado.parcial) { filaIA(); return; } // folha a folha: provisório — IA na fila, sem histórico nem releituras
  agendarSalvarHistorico();
  // IA só nos laudos que deram problema (uma vez por protocolo); depois a releitura dos cabeçalhos
  if (!estado.reforcado && ia.pronta && $('#chkIA').checked) { estado.reforcado = true; reforcarComIA().catch(() => {}).then(() => pedidosComIA()).catch(() => {}).then(() => nomesComIA()).catch(() => {}).then(() => relerSuspeitos()); }
  else relerSuspeitos();
}

/** IA local nos laudos COM PROBLEMA (exame faltando, faturado sem laudo, conferir paciente, código
 *  ilegível): relê as linhas deles com o código que o fechamento faturou como pista. Se consertar alguma
 *  linha, refaz a leitura e a conferência. Nada sai deste computador. */
/** IA relê o Nº DO PEDIDO no começo da linha do cabeçalho dos laudos que ficaram sem pedido (ou com pedido
 *  que não existe no fechamento). Barato: 3 recortes pequenos por laudo. Só aceita um nº de 10 dígitos que
 *  EXISTE no fechamento, que não é de outro laudo e — se o nome foi lido — cujo nome bate. */
/** todos os códigos de exame conhecidos (fechamento carregado + catálogo): disputam na leitura restrita, para
 *  um exame que NÃO foi faturado não ser "achado" como um parecido que foi */
function codigosConhecidos() {
  const s = new Set(Object.keys(window.CATALOGO_BASE || {}).filter((c) => /^\d{10}$/.test(c)));
  for (const p of Object.values(estado.fechamento?.pedidos || {})) for (const it of p.itens || []) if (/^\d{10}$/.test(it.code)) s.add(it.code);
  return [...s];
}

/** QUANTIDADE ≠ 1 é rara (Parasitológico/Sangue oculto 3, às vezes 2). O "1" sozinho da coluna Qtde é o que o OCR
 *  mais erra (vira 3, 4, "z"…, e muda de computador para computador). Toda linha de exame em que o OCR leu
 *  quantidade diferente de 1 passa pela IA, que relê só esse número; vale o que ela ler em 2 das 3 tentativas. */
async function qtdsComIA() {
  if (!ia.pronta || !$('#chkIA')?.checked) return false;
  const codDe = (t) => { const c = C.extrairCodigo(t); return c && c.completo && C.codigoValido(c.completo) ? c.completo : null; };
  const qtdDoTexto = (t) => +((String(t).match(/^\D{0,2}(\d{1,2})\s/) || [])[1] || 1);
  estado.qtdVerif ||= new Set(); estado.qtdIA ||= new Map();
  let mudou = 0, n = 0;
  const paginas = (estado.paginasProt || []).filter((p) => estado.paginasImg[p.id]?.jpeg && estado.paginasImg[p.id]?.linhas?.length);
  for (const prot of paginas) {
    const pg = estado.paginasImg[prot.id], L = pg.linhas;
    // linha de exame: código SIGTAP válido, ou código de 8 dígitos de outra tabela (ex.: 40316874)
    const ehExame = (t) => codDe(t) || /^\D{0,3}\d{1,2}\s+\d{8}\b/.test(t);
    const ks = []; L.forEach((l, k) => { const q = qtdDoTexto(l.texto); if (q !== 1 && ehExame(l.texto) && !estado.qtdVerif.has(prot.id + '|' + k + '|' + l.texto)) ks.push(k); });
    if (!ks.length) continue;
    n++;
    const alt = L.map((l) => l.y1 - l.y0).filter((h) => h > 0).sort((a, b) => a - b), hm = alt[Math.floor(alt.length / 2)] || 0.012;
    const xs = L.filter((l) => codDe(l.texto)).map((l) => l.x0).sort((a, b) => a - b), xc = xs.length ? xs[Math.floor(xs.length / 2)] : 0.3;
    const linhas = ks.map((k) => ({ k, y0: L[k].y0, y1: L[k].y1, texto: L[k].texto, qtd: true, soQtd: true, doisVotos: true, qtdOcr: qtdDoTexto(L[k].texto) }));
    for (const k of ks) estado.qtdVerif.add(prot.id + '|' + k + '|' + L[k].texto);
    try {
      const res = await pedirIA({ tipo: 'reforcar', blob: pg.jpeg, linhas, buracos: [], esperados: [], jaTem: [], codsLinhas: {}, vizinhos: {}, competidores: [], hm, xc, rotulo: `🤖 IA conferindo quantidades (folha ${n})` }, [],
        (m) => { progresso(m.frac, m.rotulo); tituloProgresso(m.frac); });
      if (!res.qtds?.length) continue;
      const linhasTxt = prot.texto.split('\n');
      const posTxt = (k) => { const alvo = L[k].texto.trim(); const m = L.slice(0, k).filter((l) => l.texto.trim() === alvo).length; let vista = -1; return linhasTxt.findIndex((x) => x.trim() === alvo && ++vista === m); };
      for (const q of res.qtds) {
        const k = posTxt(q.k); if (k < 0) continue;
        const antes = qtdDoTexto(L[q.k].texto), code = codDe(L[q.k].texto) || (L[q.k].texto.match(/\b(\d{8})\b/) || [])[1];
        linhasTxt[k] = linhasTxt[k].replace(/^(\D{0,2})\d{1,2}(?=\s)/, `$1${q.qtd}`);
        L[q.k].texto = L[q.k].texto.replace(/^(\D{0,2})\d{1,2}(?=\s)/, `$1${q.qtd}`);
        estado.qtdVerif.add(prot.id + '|' + q.k + '|' + L[q.k].texto);
        estado.qtdIA.set(prot.id + '|' + code, antes); mudou++;
      }
      prot.texto = linhasTxt.join('\n');
    } catch (e) { console.warn('IA quantidades', e); }
  }
  if (n) { progresso(null); tituloProgresso(null); }
  return mudou > 0;
}

/** prefixos de 4 dígitos que 2 ou mais pedidos do mesmo lote têm ("família" do lote) */
function familiasDoLote(laudos) {
  const cont = new Map();
  for (const l of laudos) if (/^\d{10}$/.test(l.pedido || '')) { const k = (l.lote || '') + '|' + l.pedido.slice(0, 4); cont.set(k, (cont.get(k) || 0) + 1); }
  const fams = new Map();
  for (const [k, n] of cont) if (n >= 2) { const [lote, pref] = k.split('|'); (fams.get(lote) || fams.set(lote, new Set()).get(lote)).add(pref); }
  return fams;
}

/** SEM FECHAMENTO: a IA local relê o nº do pedido dos laudos em dúvida. O número lido NUNCA troca sozinho:
 *  vira sugestão na Revisão da leitura (junto com a da "família"). Conta se ela ler o MESMO número em pelo
 *  menos 2 das 3 tentativas e ele começar como os outros pedidos do lote. Quando o fechamento chegar, a
 *  conferência confirma (ou não). */
async function pedidosIASemFechamento() {
  const p = estado.protocolo;
  if (!p || estado.fechamento || !ia.pronta || !$('#chkIA').checked) return false;
  const fam = C.sugestoesPedido(p.laudos), fams = familiasDoLote(p.laudos);
  const daFamilia = (l, c) => !!fams.get(l.lote || '')?.has(c.slice(0, 4));
  const alvo = p.laudos.filter((l) => !l.manual && !l.iaPedidoSF && estado.paginasImg[l.pagina]?.jpeg && (
    fam.has(l) || l.pedidoIlegivel || !/^\d{10}$/.test(l.pedido || '') || (fams.get(l.lote || '')?.size && !daFamilia(l, l.pedido))));
  if (!alvo.length) return false;
  const usados = new Set(p.laudos.map((l) => l.pedido).filter((x) => /^\d{10}$/.test(x || '')));
  let n = 0;
  estado.relendo = true;
  try {
    const porPag = new Map(); for (const l of alvo) (porPag.get(l.pagina) || porPag.set(l.pagina, []).get(l.pagina)).push(l);
    for (const [id, lista] of porPag) {
      const pg = estado.paginasImg[id], L = pg.linhas || [];
      const hs = L.map((l) => l.y1 - l.y0).sort((a, b) => a - b), hm = hs[Math.floor(hs.length / 2)] || 0.012;
      const trechos = [], donos = [];
      for (const l of lista) {
        const loc = localizarLaudo(pg, l); if (!loc) continue;
        const cab = loc.marcas.find((m) => m.tipo === 'cab') || L.filter((x) => x.y1 <= loc.y0 + hm * 0.5 && x.y0 >= loc.y0 - hm * 2.5).pop();
        if (!cab) continue;
        trechos.push({ y0: cab.y0, y1: cab.y1, x0: 0.02, x1: Math.min(0.5, (cab.x0 || 0.05) + 0.33) }); donos.push(l);
      }
      if (!trechos.length) continue;
      const res = await pedirIA({ tipo: 'lerTrechos', blob: pg.jpeg, trechos, hm, rotulo: '🤖 IA relendo o nº do pedido: ' + donos.map((l) => l.nome || '?').join(', ') }, [], (m) => { progresso(m.frac, m.rotulo); tituloProgresso(m.frac); });
      res.textos.forEach((lidos, k) => {
        const l = donos[k], cont = new Map();
        for (const t of lidos) {
          const d = String(t || '').replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/(\d)[\s.]+(?=\d)/g, '$1'), nessa = new Set();
          for (const mm of d.matchAll(/\d{10,}/g)) for (let i = 0; i + 10 <= mm[0].length; i++) nessa.add(mm[0].slice(i, i + 10));
          for (const c of nessa) cont.set(c, (cont.get(c) || 0) + 1);
        }
        const bons = [...cont].filter(([c, v]) => v >= 2 && daFamilia(l, c) && (c === l.pedido || !usados.has(c)));
        l.iaPedidoSF = bons.length === 1 ? { lido: bons[0][0], vezes: bons[0][1], de: lidos.length } : { lido: '' };
        if (l.iaPedidoSF.lido && l.iaPedidoSF.lido !== l.pedido) n++;
      });
    }
  } finally { estado.relendo = false; progresso(null); tituloProgresso(null); }
  estado.iaSugPedidos = n;
  if (estado.protocolo) desenharRevisao();
  return n > 0;
}

/** sugestões de nº de pedido na Revisão da leitura: a da "família" do lote + a releitura da IA (sem fechamento) */
function sugestoesPedidoTodas(laudos) {
  const fam = C.sugestoesPedido(laudos), out = new Map();
  const usados = new Set(laudos.map((l) => l.pedido).filter(Boolean));
  for (const l of laudos) {
    const f = fam.get(l), sf = l.iaPedidoSF;
    const a = sf?.lido && sf.lido !== l.pedido && !usados.has(sf.lido) ? sf : null;
    const igualOcr = sf?.lido && sf.lido === l.pedido;
    if (f && a && f.sugestao === a.lido) out.set(l, { sugestao: f.sugestao, ia: 'confirma', motivo: `${f.motivo} 🤖 A IA local releu o cabeçalho e leu este mesmo número (${a.vezes} de ${a.de} leituras).` });
    else if (f) out.set(l, { ...f, ia: a ? 'outro' : '', alternativa: a?.lido, motivo: f.motivo + (a ? ` ⚠ A IA local leu outro número: ${a.lido}.` : igualOcr ? ` ⚠ A IA local leu o mesmo que o OCR (${l.pedido}).` : '') });
    else if (a) out.set(l, { sugestao: a.lido, ia: 'lido', motivo: `A IA local releu o cabeçalho e leu ${a.lido} (${a.vezes} de ${a.de} leituras), que começa como os outros pedidos deste lote; o OCR tinha lido "${l.pedido || '—'}". Confira no papel.` });
  }
  return out;
}

async function pedidosComIA() {
  const r = estado.resultado, F = estado.fechamento;
  if (!r || !F || !ia.pronta || !$('#chkIA').checked) return false;
  // só os que têm DÚVIDA no pedido: não lido, ou lido mas não existe no fechamento
  // (laudo sem NOME lido fica com a releitura do cabeçalho, que traz nome e pedido juntos)
  const alvo = r.resultados.filter((x) => !x.laudo.manual && x.laudo.nome && estado.paginasImg[x.laudo.pagina]?.jpeg
    && (!/^\d{10}$/.test(x.laudo.pedido || '') || !F.pedidos[x.laudo.pedido]));
  if (!alvo.length) return false;
  const usados = new Set(estado.protocolo.laudos.map((l) => l.pedido).filter(Boolean));
  // o que a IA leu fica guardado no laudo (iaPedidoLido): se carregar outro fechamento depois, decide de novo
  // sem reler a imagem
  const decidir = (x, lidos, comps, compsEsp) => {
    const l = x.laudo, cands = new Set(), lidosNum = new Set();
    for (const t of lidos) {
      const d = String(t || '').replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/(\d)[\s.]+(?=\d)/g, '$1');
      for (const mm of d.matchAll(/\d{10,}/g)) for (let i = 0; i + 10 <= mm[0].length; i++) { const c = mm[0].slice(i, i + 10); lidosNum.add(c); if (F.pedidos[c]) cands.add(c); }
    }
    const nomeL = C.limparNome(l.nome) || l.nome;
    const ok = [...cands].filter((c) => !usados.has(c) && (!l.nome || C.simNome(nomeL, F.pedidos[c].nome) >= 0.6));
    let escolhido = ok.length === 1 ? ok[0] : null;
    // LEITURA RESTRITA (número meio apagado: a leitura não trouxe os 10 dígitos certinhos): disputam todos os
    // pedidos livres do fechamento com nome parecido (e os números que a própria leitura achou). Vale se o
    // vencedor combinar bem com a imagem, ganhar do 2º com folga e tiver nome QUASE IGUAL ao do laudo.
    if (!escolhido && !ok.length && comps?.length && l.nome) {
      const disputa = new Set(lidosNum);
      for (const [p, f] of Object.entries(F.pedidos)) if (!usados.has(p) && C.simNome(nomeL, f.nome) >= 0.5) disputa.add(p);
      // as duas IAs (geral + especialista) opinam; cada escolha só conta se o nome do fechamento for quase igual
      const aceita = (p) => !!F.pedidos[p] && !usados.has(p) && C.simNome(nomeL, F.pedidos[p].nome) >= 0.85;
      const e = IA.escolherJuntas(comps, compsEsp, [...disputa], 4, 1.5, aceita);
      if (e) { escolhido = e.vencedor; l.pedidoRestrito = true; if (e.pelaEspecialista) estado.iaPedidosEsp = (estado.iaPedidosEsp || 0) + 1; }
    }
    if (!escolhido) return 0;
    l.pedidoOcr = l.pedido || ''; l.pedido = escolhido; l.pedidoIA = true; l.pedidoIlegivel = false; usados.add(escolhido); return 1;
  };
  let n = 0;
  for (const x of alvo.filter((x) => x.laudo.iaPedidoLido)) n += decidir(x, x.laudo.iaPedidoLido, x.laudo.iaPedidoComp, x.laudo.iaPedidoCompEsp);
  const ler = alvo.filter((x) => !x.laudo.iaPedidoLido && !x.laudo.pedidoIA);
  if (ler.length) estado.relendo = true;
  try {
    const porPag = new Map(); for (const x of ler) (porPag.get(x.laudo.pagina) || porPag.set(x.laudo.pagina, []).get(x.laudo.pagina)).push(x);
    for (const [id, lista] of porPag) {
      const pg = estado.paginasImg[id], L = pg.linhas || [];
      const hs = L.map((l) => l.y1 - l.y0).sort((a, b) => a - b), hm = hs[Math.floor(hs.length / 2)] || 0.012;
      const trechos = [], donos = [];
      for (const x of lista) {
        const loc = localizarLaudo(pg, x.laudo, x); if (!loc) continue;
        const cab = loc.marcas.find((m) => m.tipo === 'cab') || L.filter((l) => l.y1 <= loc.y0 + hm * 0.5 && l.y0 >= loc.y0 - hm * 2.5).pop();
        if (!cab) continue;
        // o nº do pedido fica no começo da linha (antes da data); recorte da margem até ~1/3 da folha
        trechos.push({ y0: cab.y0, y1: cab.y1, x0: 0.02, x1: Math.min(0.5, (cab.x0 || 0.05) + 0.33) }); donos.push(x);
      }
      if (!trechos.length) continue;
      const res = await pedirIA({ tipo: 'lerTrechos', comp: true, blob: pg.jpeg, trechos, hm, rotulo: '🤖 IA relendo o nº do pedido: ' + donos.map((x) => x.laudo.nome || x.fechamento?.nome || '?').join(', ') }, [], (m) => { progresso(m.frac, m.rotulo); tituloProgresso(m.frac); });
      res.textos.forEach((lidos, k) => {
        // as chances dos dígitos ficam no laudo (só na memória): com outro fechamento, decide de novo sem reler
        Object.defineProperty(donos[k].laudo, 'iaPedidoComp', { value: res.comps?.[k], writable: true, configurable: true, enumerable: false });
        Object.defineProperty(donos[k].laudo, 'iaPedidoCompEsp', { value: res.compsEsp?.[k], writable: true, configurable: true, enumerable: false });
        donos[k].laudo.iaPedidoLido = lidos; n += decidir(donos[k], lidos, res.comps?.[k], res.compsEsp?.[k]);
      });
    }
  } finally { if (ler.length) { estado.relendo = false; progresso(null); tituloProgresso(null); } }
  if (n) { estado.iaPedidos = n; conferir(); }
  return n > 0;
}

/** laudos que a IA deve reler: os que deram problema na conferência */
const problemasIA = (r) => r.resultados.filter((x) => !x.laudo.manual && !x.jaConferido && !x.parcial &&
  (x.situacao === 'incompleto' || x.situacao === 'suspeito' || x.extras?.length || x.qtdDif?.length || x.laudo.itens.some((i) => i.status !== 'ok')));
/** IA relê o NOME no cabeçalho dos laudos com nome diferente do fechamento (ou não lido). Só troca pelo que a
 *  IA LEU NO PAPEL — nunca copia o nome do fechamento: se o papel tiver mesmo outro nome (cadastro), a
 *  leitura da IA também vem diferente e a pendência continua. Aceita se a leitura ficar mais parecida. */
async function nomesComIA() {
  const r = estado.resultado; if (!r || !ia.pronta || !$('#chkIA').checked) return false;
  const alvo = r.resultados.filter((x) => x.fechamento && !x.laudo.manual && !x.laudo.iaNomeLido && estado.paginasImg[x.laudo.pagina]?.jpeg
    && pendCabecalho(x).some((p) => /^nome/.test(p)));
  if (!alvo.length) return false;
  // a IA lê a linha do cabeçalho sem os espaços ("FULANADASILVASOUZA…"): compara só as LETRAS
  const letras = (t) => C.norm(String(t || '')).replace(/[^A-Z]/g, '');
  const lev = (a, b) => { const m = a.length, n = b.length; if (!m || !n) return 0; let p = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; }
    return 1 - p[n] / Math.max(m, n); };
  const depoisDaData = (t) => { const u = String(t || '').toUpperCase().replace(/[Oo]/g, '0'); const d = u.match(/\d{2}\s*\/?\s*\d{2}\s*\/?\s*20\d{2}/); return d ? String(t).slice(d.index + d[0].length) : String(t); };
  estado.relendo = true;
  let n = 0;
  try {
    const porPag = new Map(); for (const x of alvo) (porPag.get(x.laudo.pagina) || porPag.set(x.laudo.pagina, []).get(x.laudo.pagina)).push(x);
    for (const [id, lista] of porPag) {
      const pg = estado.paginasImg[id], L = pg.linhas || [];
      const hs = L.map((l) => l.y1 - l.y0).sort((a, b) => a - b), hm = hs[Math.floor(hs.length / 2)] || 0.012;
      const trechos = [], donos = [];
      for (const x of lista) {
        const loc = localizarLaudo(pg, x.laudo, x); if (!loc) continue;
        for (const cab of loc.marcas.filter((m) => m.tipo === 'cab').slice(0, 2)) { trechos.push({ y0: cab.y0, y1: cab.y1, x0: 0.02, x1: 0.98 }); donos.push(x); }
      }
      if (!trechos.length) continue;
      const res = await pedirIA({ tipo: 'lerTrechos', comp: true, blob: pg.jpeg, trechos, hm, rotulo: '🤖 IA relendo o nome: ' + [...new Set(donos.map((x) => x.fechamento.nome))].join(', ') }, [], (m) => { progresso(m.frac, m.rotulo); tituloProgresso(m.frac); });
      const porLaudo = new Map();
      res.textos.forEach((lidos, k) => { const x = donos[k]; (porLaudo.get(x) || porLaudo.set(x, []).get(x)).push(...lidos); });
      for (const [x, lidos] of porLaudo) {
        const l = x.laudo, f = x.fechamento; l.iaNomeLido = lidos;
        const alvoL = letras(f.nome), atual = l.nome ? lev(letras(l.nome), alvoL) : 0;
        const melhor = Math.max(0, ...lidos.map((t) => lev(letras(depoisDaData(t)), alvoL)));
        // a IA leu no papel AS MESMAS LETRAS do nome do fechamento (≥ 90%) e melhor que o OCR: o OCR errou
        if (melhor < 0.9 || melhor < atual + 0.03) continue;
        // diferença REAL de cadastro (ex.: papel "LUIS", fechamento "LUIZ"): o OCR e a IA leem a mesma palavra,
        // que não existe no nome do fechamento — aí NÃO troca (a pendência de nome continua)
        const lidasIA = lidos.map((t) => letras(depoisDaData(t))).join('|');
        const real = (l.nome || '').split(/\s+/).map(letras).some((w) => w.length >= 4 && !alvoL.includes(w) && lidasIA.includes(w));
        if (real) continue;
        l.nomeOcr = l.nome || ''; l.nome = f.nome; l.nomeIA = true; n++;
      }
    }
  } finally { estado.relendo = false; progresso(null); tituloProgresso(null); }
  if (n) { estado.iaNomes = n; conferir(); }
  return n > 0;
}

async function reforcarComIA() {
  const r = estado.resultado; if (!r) return false;
  const problema = problemasIA(r);
  if (!problema.length) { desenharResumoProtocolo(); return false; }
  estado.relendo = true;
  try { return await reforcar(problema); } finally { estado.relendo = false; desenharResumoProtocolo(); }
}
// laudo já relido pela IA não é relido de novo (nem no automático, nem no botão). Exceção: relido SEM o
// fechamento (só preenche código ilegível) pode ser relido UMA vez depois que o fechamento for carregado.
const chaveIA = (l) => `${l.pagina}|${l.pedido || l.nome || l.itens[0]?.code || ''}`;
const jaVerificadoIA = (l) => { const v = estado.iaVerif?.get(chaveIA(l)); return v === 'fech' || (v === 'sem' && !estado.fechamento); };
async function reforcar(problema, opts = {}) {
  problema = problema.filter((x) => !jaVerificadoIA(x.laudo));
  estado.iaVerif ||= new Map();
  for (const x of problema) estado.iaVerif.set(chaveIA(x.laudo), estado.fechamento ? 'fech' : 'sem');
  if (!problema.length) return false;
  const porPag = new Map();
  for (const x of problema) { const id = x.laudo.pagina; if (estado.paginasImg[id]?.jpeg) (porPag.get(id) || porPag.set(id, []).get(id)).push(x); }
  let mudou = 0, n = 0;
  const competidores = codigosConhecidos();
  for (const [id, lista] of porPag) {
    n++;
    const pg = estado.paginasImg[id], L = pg.linhas || [];
    if (!L.length) continue;
    const alt = L.map((l) => l.y1 - l.y0).filter((h) => h > 0).sort((a, b) => a - b), hm = alt[Math.floor(alt.length / 2)] || 0.012;
    const esperados = new Set(), jaTem = new Set(), idx = new Set(), fins = [];
    for (const x of lista) {
      for (const it of (x.fechamento || x.suspeitoDe)?.itens || []) esperados.add(it.code);
      for (const c of x.candidatos || []) for (const it of estado.fechamento.pedidos[c.pedido]?.itens || []) esperados.add(it.code);
      for (const i of x.laudo.itens) if (i.code) jaTem.add(i.code);
      const loc = localizarLaudo(pg, x.laudo, x);
      const y0 = loc ? loc.y0 - hm : 0, y1 = loc ? loc.y1 + hm * 2.5 : 1;
      L.forEach((l, k) => { if (l.y0 >= y0 && l.y1 <= y1) idx.add(k); });
      // última linha DESTE laudo: embaixo dela pode haver um exame que o OCR pulou (linha encostada na
      // régua do fim do laudo, folha curvada/torta — a régua passa por cima das letras)
      if (loc) { let kf = -1; L.forEach((l, k) => { if (l.y1 <= loc.y1 + hm * 0.3 && l.y0 >= loc.y0 - hm) kf = k; }); if (kf >= 0) fins.push(kf); }
    }
    const ks = [...idx].sort((a, b) => a - b);
    const codDe = (t) => { const c = C.extrairCodigo(t); return c && c.completo && C.codigoValido(c.completo) ? c.completo : null; };
    // linhas cuja QUANTIDADE não bate com a faturada (a IA relê o número da coluna Qtde)
    const codQtd = new Set(lista.flatMap((x) => (x.qtdDif || []).map((q) => q.code)));
    const linhas = ks.map((k) => {
      const c = codDe(L[k].texto), q = c && codQtd.has(c);
      return { k, y0: L[k].y0, y1: L[k].y1, texto: L[k].texto, ...(q ? { qtd: true, qtdOcr: +((L[k].texto.match(/^\D{0,2}(\d{1,2})\s/) || [])[1] || 1) } : {}) };
    }).filter((l) => /\S{3,}/.test(l.texto));
    const codsLinhas = {}; for (const k of ks) { const c = codDe(L[k].texto); if (c) codsLinhas[k] = c; }
    const vizinhos = {}; for (const k of ks) vizinhos[k] = [k - 2, k - 1, k + 1, k + 2].map((j) => L[j] && codDe(L[j].texto)).filter(Boolean);
    const buracos = []; for (let j = 0; j < ks.length - 1; j++) { const a = L[ks[j]], b = L[ks[j] + 1]; if (b && b.y0 - a.y1 > hm * 0.9 && b.y0 - a.y1 < hm * 4) buracos.push({ depois: ks[j], y0: a.y1, y1: b.y0 }); }
    for (const kf of fins) {
      if (buracos.some((b) => b.depois === kf)) continue;
      const a = L[kf], b = L[kf + 1], fimB = Math.min(b ? b.y0 : 1, a.y1 + hm * 2.6);
      if (fimB - a.y1 > hm * 0.9) buracos.push({ depois: kf, y0: a.y1, y1: fimB, fim: true });
    }
    // coluna do código nesta folha: início das linhas que têm código válido (mediana)
    const xs = L.filter((l) => codDe(l.texto)).map((l) => l.x0).sort((a, b) => a - b), xc = xs.length ? xs[Math.floor(xs.length / 2)] : 0.3;
    const quem = lista.map((x) => x.laudo.nome || x.fechamento?.nome || 'paciente').join(', ');
    try {
      const rot = `🤖 IA conferindo de novo (folha ${n}/${porPag.size}): ${quem}`;
      const res = await pedirIA({ tipo: 'reforcar', blob: pg.jpeg, linhas, buracos, esperados: [...esperados], jaTem: [...jaTem], codsLinhas, vizinhos, competidores, hm, xc, rotulo: rot }, [],
        opts.prog ? (m) => opts.prog(m.frac, m.rotulo) : (m) => { progresso(m.frac, m.rotulo); tituloProgresso(m.frac); });
      estado.iaRestritos = (estado.iaRestritos || 0) + (res.restritos || 0); estado.iaRestritosEsp = (estado.iaRestritosEsp || 0) + (res.restritosEsp || 0); if (res.especialista) estado.iaEspecialistaOk = true;
      if (!res.trocas.length && !res.novas.length && !res.qtds?.length) continue;
      // aplica no texto da folha (o texto lido é a junção das linhas do OCR, na mesma ordem)
      const prot = estado.paginasProt.find((p) => p.id === id); if (!prot) continue;
      const linhasTxt = prot.texto.split('\n');
      // trava final: troca que repetiria um código já lido em outra linha DESTE laudo é descartada (outro
      // paciente da folha pode ter o mesmo exame; o mesmo laudo, não)
      res.trocas = res.trocas.filter((t) => { const c = codDe(t.texto); return c && (c === codsLinhas[t.k] || (!jaTem.has(c) && !Object.entries(codsLinhas).some(([j, cj]) => +j !== t.k && cj === c))); });
      // linha k do OCR → linha do texto: a mesma linha pode se repetir ("HIDROXI", "SIFILIS"), então conta
      // qual ocorrência ela é na folha
      const posTxt = (k) => { const alvo = L[k].texto.trim(); const n = L.slice(0, k).filter((l) => l.texto.trim() === alvo).length; let vista = -1; return linhasTxt.findIndex((x) => x.trim() === alvo && ++vista === n); };
      const novasPos = res.novas.map((nv) => ({ nv, k: posTxt(nv.depois) }));
      for (const q of res.qtds || []) { const k = posTxt(q.k); if (k >= 0) { linhasTxt[k] = linhasTxt[k].replace(/^(\D{0,2})\d{1,2}(?=\s)/, `$1${q.qtd}`); L[q.k].texto = L[q.k].texto.replace(/^(\D{0,2})\d{1,2}(?=\s)/, `$1${q.qtd}`); mudou++; } }
      for (const t of res.trocas) { const k = posTxt(t.k); if (k >= 0) { linhasTxt[k] = t.texto; mudou++; } }
      for (const t of res.trocas) { L[t.k].texto = t.texto; L[t.k].ia = true; }
      for (const { nv, k } of novasPos.sort((a, b) => b.k - a.k)) if (k >= 0) { linhasTxt.splice(k + 1, 0, '1 ' + nv.texto); mudou++; }
      // a linha achada pela IA entra também no mapa da folha (para o "Ver no papel" marcar ela)
      for (const { nv, k } of [...novasPos].sort((a, b) => b.nv.depois - a.nv.depois)) if (k >= 0) {
        const a = L[nv.depois]; L.splice(nv.depois + 1, 0, { texto: '1 ' + nv.texto, x0: a.x0, x1: a.x1, y0: a.y1 + hm * 0.2, y1: a.y1 + hm * 1.2, ia: true });
      }
      prot.texto = linhasTxt.join('\n');
    } catch (e) { console.warn('IA', e); }
  }
  if (!opts.prog) { progresso(null); tituloProgresso(null); }
  estado.iaConsertos = (estado.iaConsertos || 0) + mudou;
  if (!mudou) return false;
  if (opts.semReler) return true; // folha a folha: a próxima conferência parcial já usa o texto consertado
  const montado = C.montarTextoProtocolo(estado.paginasProt);
  estado.textoProtocolo = montado.texto; estado.paginasMontadas = montado.paginas; estado.paginasFaltando = montado.paginasFaltando; estado.paginasRepetidas = montado.repetidas || [];
  lerProtocoloAtual(); // refaz a conferência (e daí a releitura dos cabeçalhos)
  return true;
}

/** Quando um laudo parece ligado à pessoa errada (pedido mal lido), relê a página dele com
 *  imagem reforçada e em resolução maior e procura o pedido de novo. */
/** Faixas da folha onde provavelmente há uma linha que o OCR não leu: espaço entre duas linhas lidas
 *  maior que uma linha inteira (só na parte dos laudos, abaixo de "Laudos emitidos"). */
function buracosDaFolha(L) {
  if (!L?.length) return [];
  const alt = L.map((l) => l.y1 - l.y0).filter((h) => h > 0).sort((a, b) => a - b);
  const h = alt[Math.floor(alt.length / 2)] || 0.01;
  const ini = Math.max(0, L.findIndex((l) => /Laudos\s+emitidos/i.test(l.texto)));
  const out = [];
  for (let k = ini; k < L.length - 1; k++) {
    const gap = L[k + 1].y0 - L[k].y1;
    if (gap > h * 0.9 && gap < h * 6) out.push({ y0: Math.max(0, L[k].y1 - h * 0.15), y1: Math.min(1, L[k + 1].y0 + h * 0.15) });
  }
  return out.slice(0, 12);
}
async function relerSuspeitos() {
  const r = estado.resultado;
  if (estado.relendo || !r) return;
  const alvos = r.resultados.filter((x) => x.alerta && ['pessoaErrada', 'corrigido', 'semCabecalho', 'achadoPorExames'].includes(x.alerta.tipo) && !x.laudo.relido && !x.laudo.manual && estado.paginasImg[x.laudo.pagina]?.jpeg);
  if (!alvos.length) return;
  estado.relendo = true;
  await segurarAba(true);
  try {
    const porPag = new Map();
    for (const x of alvos) (porPag.get(x.laudo.pagina) || porPag.set(x.laudo.pagina, []).get(x.laudo.pagina)).push(x);
    for (const [pag, lista] of porPag) {
      const { jpeg } = estado.paginasImg[pag];
      const quem = lista.map((x) => x.laudo.nome.split(' ')[0]).join(', ');
      const pend = new Set(lista);
      // 1º: só os "buracos" da folha — espaço entre duas linhas lidas onde cabe uma linha que o OCR pulou
      //     (ex.: cabeçalho colado na linha separadora). Rápido: lê só essas faixas, uma linha cada.
      // depois: a folha inteira com imagem reforçada; por último sem apagar as linhas separadoras
      const faixas = lista.some((x) => !x.laudo.pedido) ? buracosDaFolha(estado.paginasImg[pag].linhas) : [];
      const passos = [...(faixas.length ? [['faixas']] : []), ['forte', 3000], ['melhorada', 3200], ['melhorada', 3000, true]];
      for (const [modo, larg, manterLinhas] of passos) {
        if (!pend.size) break;
        const rot = `Conferindo o pedido de ${quem}: relendo a folha com imagem reforçada`;
        const ouvir = (m) => { progresso(m.frac, m.rotulo); tituloProgresso(m.frac); };
        const { texto } = modo === 'faixas'
          ? await pedir({ tipo: 'faixas', blob: jpeg, faixas, rotulo: `Conferindo o pedido de ${quem}: procurando o cabeçalho que faltou` }, [], ouvir)
          : await pedir({ tipo: 'reler', blob: jpeg, modo, largura: larg, rotulo: rot, manterLinhas: !!manterLinhas }, [], ouvir);
        const lp = C.lerProtocolo(texto, catalogoAtual());
        // cabeçalho que não tinha sido lido: pedido novo nesta folha (que nenhum laudo tem) — só usa se for
        // exatamente um cabeçalho novo para um laudo sem cabeçalho desta folha (ou na mesma quantidade, em ordem)
        const conhecidos = new Set(estado.protocolo.laudos.map((l) => l.pedido).filter(Boolean));
        const novos = lp.laudos.filter((l) => /^\d{10}$/.test(l.pedido) && !conhecidos.has(l.pedido) && estado.fechamento.pedidos[l.pedido]);
        const semCab = [...pend].filter((x) => !x.laudo.pedido);
        if (novos.length && novos.length === semCab.length) {
          semCab.forEach((x, n) => { const nf = estado.fechamento.pedidos[novos[n].pedido].nome; Object.assign(x.laudo, { pedido: novos[n].pedido,
            // pedido confirmado no fechamento: se o nome relido saiu embaralhado, fica o do fechamento
            nome: novos[n].nome && C.simNome(novos[n].nome, nf) >= 0.85 ? novos[n].nome : nf, seq: novos[n].seq || x.laudo.seq, data: novos[n].data || x.laudo.data, semCabecalho: false, cabecalhoRelido: true }); pend.delete(x); });
        }
        for (const x of [...pend]) {
          if (!x.laudo.pedido) continue;
          const achado = lp.laudos.map((l) => ({ l, s: C.simNome(l.nome, x.laudo.nome) })).filter((o) => o.s >= 0.8).sort((a, b) => b.s - a.s)[0];
          if (!achado || !/^\d{10}$/.test(achado.l.pedido)) continue;
          const novo = achado.l.pedido;
          x.laudo.pedidoReleitura = novo;
          if (novo !== x.laudo.pedido && estado.fechamento.pedidos[novo]) {
            x.laudo.pedidoOcr = x.laudo.pedido;
            x.laudo.pedido = novo;
            pend.delete(x);
          }
        }
      }
      for (const x of lista) x.laudo.relido = true;
    }
  } catch (e) { console.error(e); }
  estado.relendo = false;
  tituloProgresso(null); await segurarAba(false);
  progresso(null);
  desenharRevisao(); desenharResumoProtocolo();
  conferir();
}

$('#btnConferir').addEventListener('click', async () => { await aprender(); conferir(); mostrarAba('conferencia'); $('#secResultado').scrollIntoView({ behavior: 'smooth' }); });

function desenharResultado() {
  const rTodos = estado.resultado, p0 = estado.protocolo, f = estado.fechamento;
  // laudos que você já marcou "Conferido" (nesta ou em outra conferência) não entram nos avisos nem no placar
  const r = { ...rTodos, resultados: rTodos.resultados.filter((x) => !x.jaConferido) };
  const conf = new Set(rTodos.resultados.filter((x) => x.jaConferido).map((x) => x.laudo));
  const p = { ...p0, laudos: p0.laudos.filter((l) => !conf.has(l)) };
  $('#secResultado').hidden = false;
  desenharNomes();
  $('#bannerUnidade').innerHTML = r.unidadeDiferente
    ? `<div class="aviso erro">⚠ Unidade(s) do protocolo que não estão no fechamento: ${r.unidadesFaltando.map((u) => esc(u.codigo + ' - ' + u.nome)).join(', ')}${f.unidades.length === 1 ? ` (o fechamento é só da ${esc(f.unidade.codigo + ' - ' + f.unidade.nome)})` : ''}. Confira se carregou o fechamento certo.</div>` : '';
  if (estado.semCodigo) $('#bannerUnidade').innerHTML += `<div class="aviso">${estado.semCodigo} linha(s) do protocolo ainda estão sem código válido. Resolva para a conferência ficar exata. <button class="btn mini fantasma" data-ir-aba="revisao">Abrir revisão da leitura</button></div>`;
  // laudo repetido no protocolo (página escaneada duas vezes, por exemplo)
  const vistos = {};
  for (const l of p.laudos) if (l.pedido) (vistos[l.pedido] ||= []).push(l);
  const repetidos = Object.values(vistos).filter((v) => v.length > 1);
  if (repetidos.length) $('#bannerUnidade').innerHTML += `<div class="aviso">Laudo repetido no protocolo: ${repetidos.map((v) => `${esc(v[0].nome)} (pedido ${esc(v[0].pedido)}) aparece ${v.length}×`).join('; ')}. Alguma página foi enviada duas vezes?</div>`;
  const nomesRuins = (estado.nomes || []).filter((x) => x.situacao === 'divergente' || x.situacao === 'diferenca').length;
  if (nomesRuins) $('#bannerUnidade').innerHTML += `<div class="aviso">${nomesRuins} paciente(s) com nome diferente entre laudo e fechamento. <button class="btn mini fantasma" data-ir-aba="nomes">Ver validação de nomes</button></div>`;
  if (r.semFechamentoCito) $('#bannerUnidade').innerHTML += `<div class="aviso">${r.semFechamentoCito} laudo(s) com papanicolau/biópsia (02.03…) e nenhum fechamento de citopatológico/histopatológico carregado. Esses exames são faturados em fechamento separado (ex.: PAPA, BIÓPSIA) — carregue-o junto para conferir.</div>`;
  const ilegiveis = r.resultados.filter((x) => x.alerta?.tipo === 'semCabecalho');
  if (ilegiveis.length) $('#bannerUnidade').innerHTML += `<div class="aviso erro">⚠ ${ilegiveis.length} laudo(s) com cabeçalho ilegível no papel (pedido e nome não foram lidos nem relendo a folha). Abra cada um, veja no papel e escolha o paciente. <button class="btn mini fantasma" data-filtro-res="suspeito">Ver</button></div>`;
  const suspeitos = r.resultados.filter((x) => x.situacao === 'suspeito' && x.alerta?.tipo !== 'semCabecalho'), corrigidos = r.resultados.filter((x) => x.alerta?.tipo === 'corrigido' || x.laudo.pedidoOcr);
  if (suspeitos.length) $('#bannerUnidade').innerHTML += `<div class="aviso erro">⚠ ${suspeitos.length} laudo(s) provavelmente ligados à pessoa errada (o nome ou 80% ou mais dos exames não batem com o pedido lido): ${suspeitos.map((x) => esc(x.laudo.nome)).join(', ')}. ${estado.relendo ? 'Relendo a página com imagem reforçada…' : 'Confira o número do pedido no papel.'} <button class="btn mini fantasma" data-filtro-res="suspeito">Ver</button></div>`;
  const confirmados = corrigidos.filter((x) => x.laudo.pedidoOcr), soLogica = corrigidos.filter((x) => !x.laudo.pedidoOcr);
  if (confirmados.length) $('#bannerUnidade').innerHTML += `<div class="aviso">🔎 ${confirmados.length} pedido(s) lido(s) errado pelo OCR foram corrigidos relendo a página com imagem reforçada (o nome e os exames também batem): ${confirmados.map((x) => `${esc(x.laudo.nome)} (${esc(x.laudo.pedidoOcr)} → ${esc(x.laudo.pedido)})`).join(', ')}.</div>`;
  if (soLogica.length) $('#bannerUnidade').innerHTML += `<div class="aviso">${soLogica.length} pedido(s) lido(s) errado pelo OCR foram ligados ao pedido certo pelo nome e pelos exames${estado.relendo ? ' (relendo a página para confirmar…)' : ', mas a releitura não confirmou o número — confira no papel'}: ${soLogica.map((x) => esc(x.laudo.nome)).join(', ')}.</div>`;
  const comAMais = r.resultados.filter((x) => x.extras?.length);
  const nAMais = comAMais.reduce((s, x) => s + x.extras.length, 0);
  if (nAMais) $('#bannerUnidade').innerHTML += `<div class="aviso amais">⚠ ${nAMais} exame(s) faturado(s) que não estão no laudo, em ${comAMais.length} paciente(s). Veja os itens marcados "faturado sem laudo" abaixo.</div>`;
  const cont = { completo: 0, incompleto: 0, ausente: 0, suspeito: 0, aguardando: 0 };
  r.resultados.forEach((x) => cont[x.aguardandoFat ? 'aguardando' : x.situacao]++);
  const exFaltando = r.resultados.filter((x) => !x.aguardandoFat).reduce((s, x) => s + x.faltando.length, 0);
  const nMesAnt = r.resultados.filter((x) => mesAnterior(x)).length;
  if (nMesAnt) $('#bannerUnidade').innerHTML += `<div class="aviso info">📅 ${nMesAnt} laudo(s) do fim do mês passado foram achados no fechamento de ${esc(estado.fechamento.anteriores.join(', '))} — estão verdes, com a etiqueta do mês. <button class="btn mini fantasma" data-filtro-res="mesant">Ver</button></div>`;
  $('#placar').innerHTML = `
    <div class="completo" data-filtro="completo" title="Filtrar"><b>${cont.completo}</b><span>laudos completos no fechamento</span></div>
    <div class="incompleto" data-filtro="incompleto" title="Filtrar"><b>${cont.incompleto}</b><span>laudos com exame faltando</span></div>
    <div class="ausente" data-filtro="ausente" title="Filtrar"><b>${cont.ausente}</b><span>laudos fora do fechamento</span></div>
    ${cont.aguardando ? `<div class="aguardando" data-filtro="aguardando" title="Laudos com data depois do último atendimento deste fechamento (${fmtDiaNum(estado.corteFechamento)}): vão para o próximo faturamento. Não são erro."><b>${cont.aguardando}</b><span>aguardando faturamento (depois de ${fmtDiaNum(estado.corteFechamento)})</span></div>` : ''}
    <div data-filtro="pendencias" title="Filtrar"><b>${exFaltando}</b><span>exames sem faturamento</span></div>
    <div class="amais" data-filtro="amais" title="Filtrar"><b>${nAMais}</b><span>faturados sem laudo</span></div>
    ${nMesAnt ? `<div class="mesant" data-filtro="mesant" title="Laudos faturados no fechamento do mês anterior"><b>${nMesAnt}</b><span>faturados em ${esc(estado.fechamento.anteriores.join(', '))} (mês anterior)</span></div>` : ''}
    ${conf.size ? `<div class="conferidos" data-filtro="conferidos" title="Ver os que você já marcou como conferidos"><b>${conf.size}</b><span>já conferidos (em verde, fora das pendências)</span></div>` : ''}`;
  desenharListaResultado();
}

function desenharListaResultado() {
  const r = estado.resultado; if (!r) return;
  const F = FRes;
  const edAberto = $('#listaResultado .editor');
  if (edAberto) estado.rascunho = lerEditor(edAberto); // re-desenho no meio da edição não perde o que foi digitado
  $('#dlLotes').innerHTML = [...new Set((estado.protocolo?.lotes || []).map((x) => x.lote))].map((x) => `<option value="${esc(x)}">`).join('');
  const temAMais = (x) => !!x.extras?.length;
  const pend = (x) => !x.aguardandoFat && (x.situacao !== 'completo' || temAMais(x));
  const cab = new Map(r.resultados.map((x) => [x, pendCabecalho(x)]));
  const at = r.resultados.filter((x) => !x.jaConferido);
  F.contar({ suspeito: at.filter((x) => x.situacao === 'suspeito').length, todos: r.resultados.length, pendencias: at.filter(pend).length, incompleto: at.filter((x) => x.situacao === 'incompleto').length,
    ausente: at.filter((x) => x.situacao === 'ausente' && !x.aguardandoFat).length, aguardando: at.filter((x) => x.aguardandoFat).length, amais: at.filter(temAMais).length, completo: r.resultados.filter((x) => x.situacao === 'completo').length, conferidos: r.resultados.length - at.length, cabecalho: at.filter((x) => cab.get(x).length).length, manual: r.resultados.filter((x) => x.laudo.manual).length, mesant: r.resultados.filter((x) => mesAnterior(x)).length });
  F.contar({ outromes: r.resultados.filter((x) => x.jaConferido?.outroMes).length });
  const chipAnt = $('#filtroRes .chip[data-v="mesant"]'); if (chipAnt) chipAnt.hidden = !estado.fechamento?.anteriores?.length;
  // opções de exame: os que aparecem nos laudos e nos faturados sem laudo, com quantos estão pendentes
  const ex = new Map();
  const nomeEx = (code, desc) => { const n = catalogoAtual().mapa.get(code); return n ? [...n][0] : desc || code; };
  for (const x of r.resultados) {
    for (const i of x.laudo.itens) if (i.code) { const o = ex.get(i.code) || ex.set(i.code, { code: i.code, nome: nomeEx(i.code, i.desc), n: 0, falta: 0 }).get(i.code); o.n++; if (x.faltando.includes(i)) o.falta++; }
    for (const e of x.extras || []) { const o = ex.get(e.code) || ex.set(e.code, { code: e.code, nome: nomeEx(e.code, e.desc), n: 0, falta: 0, amais: 0 }).get(e.code); o.amais = (o.amais || 0) + 1; }
  }
  F.opcoesExame([...ex.values()].sort((a, b) => (b.falta + (b.amais || 0)) - (a.falta + (a.amais || 0)) || a.nome.localeCompare(b.nome))
    .map((o) => ({ code: o.code, rotulo: `${o.nome.slice(0, 48)} · ${/^\d{10}$/.test(o.code) ? C.fmtCod(o.code) : o.code}${o.falta ? ` · ${o.falta} faltando` : ''}${o.amais ? ` · ${o.amais} sem laudo` : ''}` })));
  F.opcoesLote(r.resultados.map((x) => x.laudo.lote));
  const passa = (x) => {
    if (!F.passaLote(x.laudo.lote)) return false;
    if (F.chip === 'conferidos' && !x.jaConferido) return false;
    if (F.chip === 'outromes' && !x.jaConferido?.outroMes) return false;
    if (x.jaConferido && !['conferidos', 'todos', 'completo', 'manual', 'outromes'].includes(F.chip)) return false; // já conferido: fora das pendências
    if (F.chip === 'pendencias' && !pend(x)) return false;
    if (F.chip === 'amais' && !temAMais(x)) return false;
    if (F.chip === 'mesant' && !mesAnterior(x)) return false;
    if (F.chip === 'cabecalho' && !cab.get(x).length) return false;
    if (F.chip === 'manual' && !x.laudo.manual) return false;
    if (['incompleto', 'ausente', 'completo', 'suspeito'].includes(F.chip) && x.situacao !== F.chip) return false;
    if (F.chip === 'ausente' && x.aguardandoFat) return false;
    if (F.chip === 'aguardando' && !x.aguardandoFat) return false;
    if (F.exame) {
      const noLaudo = x.laudo.itens.some((i) => i.code === F.exame), falta = x.faltando.some((i) => i.code === F.exame), sobra = (x.extras || []).some((e) => e.code === F.exame);
      if (F.chip === 'incompleto' ? !falta : F.chip === 'amais' ? !sobra : !(noLaudo || sobra)) return false;
    }
    return casaBusca(F.q, [x.laudo.nome, x.laudo.pedido, x.laudo.data, x.laudo.lote, x.laudo.obs, x.fechamento?.nome, x.fechamento?.pedido,
      ...x.laudo.itens.flatMap((i) => [i.code, C.fmtCod(i.code), i.desc]), ...(x.extras || []).flatMap((e) => [e.code, e.desc])]);
  };
  const ordem = { suspeito: -1, ausente: 0, incompleto: 1, completo: 2 };
  const peso = (x) => ordem[x.situacao] * 2 + (x.extras?.length ? 0 : 1);
  const linhas = r.resultados.map((x, idx) => ({ x, idx })).sort((a, b) => peso(a.x) - peso(b.x));
  const filtradas = linhas.filter(({ x }) => passa(x));
  F.mostrando(filtradas.length, linhas.length);
  $('#listaResultado').innerHTML = filtradas.map(({ x, idx }) => {
    const l = x.laudo;
    const rotulo = x.aguardandoFat ? `⏳ aguardando faturamento` : { completo: 'completo', incompleto: x.faltando.length ? `faltam ${x.faltando.length}` : 'quantidade a menos', ausente: 'não está no fechamento', suspeito: x.alerta?.tipo === 'semCabecalho' ? 'cabeçalho ilegível' : 'pessoa errada?' }[x.situacao];
    let corpo = '';
    const notaCab = l.cabecalhoRelido ? `<div class="alerta-box info">🔎 O cabeçalho deste paciente não tinha sido lido; relendo a folha com imagem reforçada achei o pedido <code>${esc(l.pedido)}</code>. Confira no papel.</div>`
      : l.confirmadoManual ? `<div class="alerta-box info">✔ Paciente escolhido por você (pedido <code>${esc(l.pedido)}</code>).</div>` : '';
    const notaRel = l.pedidoOcr ? `<div class="alerta-box info">🔎 Pedido relido com imagem reforçada: o OCR tinha lido <code>${esc(l.pedidoOcr)}</code>, a releitura leu <code>${esc(l.pedido)}</code>.</div>` : '';
    const notaAlerta = x.alerta ? `<div class="alerta-box ${x.alerta.tipo}">${x.alerta.tipo === 'pessoaErrada' ? '⚠ ' : 'ℹ '}${esc(x.alerta.motivo)}${l.relido ? (l.pedidoReleitura ? ` <b>Reli a página com imagem reforçada e o pedido lido foi ${esc(l.pedidoReleitura)}${l.pedidoReleitura !== l.pedido && !estado.fechamento.pedidos[l.pedidoReleitura] ? ', que não está neste fechamento: este laudo pode não ter sido faturado' : l.pedidoReleitura === l.pedido ? ' de novo: confira no papel' : ''}.</b>` : ' <b>Reli a página com imagem reforçada e não consegui ler o pedido de novo.</b>') : estado.relendo && estado.paginasImg[l.pagina] ? ' <i>Relendo a página…</i>' : ''}</div>` : '';
    corpo += notaCab + notaRel + notaAlerta;
    if (x.candidatos?.length) corpo += `<div class="cands"><b>Qual paciente é? ${estado.relendo && estado.paginasImg[l.pagina]?.jpeg ? '<i>(relendo a folha para achar o cabeçalho…)</i>' : ''}</b>${x.candidatos.map((c, n) => `
      <button class="cand${n === 0 ? ' prov' : ''}" data-escolher="${idx}|${c.pedido}" title="${c.extras ? c.extras + ' exame(s) a mais no fechamento' : 'mesmos exames'}">
        <b>${esc(c.nome)}</b><span>pedido ${esc(c.pedido)} · ${esc(c.data || '')} · ${c.nItens} exame(s)${n === 0 && c.dist < 2 * 864e5 ? ' · <em>data igual à dos vizinhos</em>' : ''}</span></button>`).join('')}</div>`;
    if (x.situacao === 'suspeito') {
      corpo += `<details><summary>${l.itens.length} exames deste laudo</summary><ul>${l.itens.map((i) => `<li><code>${C.fmtCod(i.code)}</code> ${esc(i.desc)}</li>`).join('')}</ul></details>`;
    } else if (x.situacao === 'ausente') {
      corpo += `<details><summary>${l.itens.length} exames deste laudo</summary><ul>${l.itens.map((i) => `<li><code>${C.fmtCod(i.code)}</code> ${esc(i.desc)}</li>`).join('')}</ul></details>`;
    } else {
      const opcoes = x.extras.map((e) => `<option value="${e.code}">${esc(e.code)} · ${esc(e.desc.slice(0, 60))}</option>`).join('');
      if (x.qtdDif?.length) corpo += `<ul>${x.qtdDif.map((q) => `<li><span class="tag ${q.laudo > q.faturado && !q.incerta ? 'ausente' : q.incerta ? 'duvida' : 'amais'}">${q.incerta ? 'conferir quantidade' : q.laudo > q.faturado ? 'quantidade faturada a menos' : 'quantidade faturada a mais'}</span> <code>${C.fmtCod(q.code)}</code> ${esc(q.desc)}: li <b>${q.laudo}</b> no laudo, faturado <b>${q.faturado}</b>${q.incerta ? ' <small>(pode ser erro de leitura: o lote não veio inteiro para confirmar pelo "Total de procedimentos" impresso — veja no papel)</small>' : ''}</li>`).join('')}</ul>`;
      if (x.faltando.length) corpo += `<ul>${x.faltando.map((i) => `<li><span class="tag ausente">${i.code ? 'falta' : 'sem código'}</span> <code>${i.code ? C.fmtCod(i.code) : '?'}</code> ${esc(i.desc)}
        ${opcoes ? `<select data-equiv="${i.code}" data-r="${idx}"><option value="">é o mesmo que…</option>${opcoes}</select>` : ''}</li>`).join('')}</ul>`;
      const equivs = x.presentes.filter((i) => i.viaEquivalencia);
      if (equivs.length) corpo += `<details><summary>${equivs.length} encontrado(s) por equivalência</summary><ul>${equivs.map((i) => `<li><code>${C.fmtCod(i.code)}</code> ${esc(i.desc)} → <code>${i.fat.code}</code> ${esc(i.fat.desc)} <button class="btn mini fantasma" data-desfazer="${i.code}|${i.fat.code}">desfazer</button></li>`).join('')}</ul></details>`;
      if (x.parcial) corpo += `<div class="parcial-box"><b>Laudo parcial:</b> este papel traz ${l.itens.length} dos ${x.fechamento.itens.length} exames do pedido ${esc(x.fechamento.pedido)} — só eles foram marcados. Os outros ${x.aguardando.length} não estão neste papel e devem vir (ou ter vindo) em outro laudo do mesmo pedido:<details><summary>ver os ${x.aguardando.length}</summary><ul>${x.aguardando.map((e) => `<li><span class="tag neutro">aguardando outro laudo</span> <code>${e.code}</code> ${esc(e.desc)}</li>`).join('')}</ul></details></div>`;
      if (x.emOutroLaudo?.length) corpo += `<div class="parcial-box ok"><b>✓ ${x.emOutroLaudo.length} exame(s) deste pedido já vieram em outro laudo</b> (mesmo pedido, papel separado)${x.complementar ? ' neste protocolo' : ' — conferido antes'}.<details><summary>ver</summary><ul>${x.emOutroLaudo.map((e) => `<li><code>${e.code}</code> ${esc(e.desc)}</li>`).join('')}</ul></details></div>`;
      if (x.extras.length) corpo += `<div class="amais-box"><b>⚠ ${x.extras.length} faturado(s) que não estão neste laudo:</b><ul>${x.extras.map((e) => `<li><span class="tag amais">faturado sem laudo</span> <code>${e.code}</code> ${esc(e.desc)}${e.qtd > 1 ? ` (qtd ${e.qtd})` : ''}${e.valor ? ` · R$ ${esc(e.valor)}` : ''}</li>`).join('')}</ul></div>`;
    }
    const via = x.fechamento && x.como !== 'pedido' ? ` · achado por ${esc(x.como)}: <code>${x.fechamento.pedido}</code> ${esc(x.fechamento.nome)}` : '';
    const tagAMais = x.extras?.length ? ` <span class="tag amais">+${x.extras.length} faturado(s) sem laudo</span>` : '';
    const mAnt = mesAnterior(x), nAnt = mAnt ? 0 : nAnterior(x);
    const tagAnt = mAnt ? ` <span class="tag mesant" title="Os exames deste laudo estão no fechamento do mês anterior (${esc(mAnt)}): ele foi faturado lá, não neste mês.">📅 faturado em ${esc(mAnt)}</span>`
      : nAnt ? ` <span class="tag mesant" title="Parte dos exames deste laudo está no fechamento do mês anterior.">📅 ${nAnt} exame(s) no mês anterior</span>` : '';
    const pc = cab.get(x);
    const tagCab = pc.length ? ` <span class="tag cabecalho" title="Nome, pedido ou data do papel não batem com o fechamento (ou não foram lidos). Corrija em ✏️ Corrigir.">🪪 ${esc(pc.join(' · '))}</span>` : '';
    const tagMudou = x.mudouNoFinal ? ` <span class="tag mudou" title="Na conferência provisória (folha a folha) este laudo estava como &quot;${esc(ROT_SIT[x.mudouNoFinal] || x.mudouNoFinal)}&quot;; na conferência final do lote inteiro mudou.">↻ mudou na conferência final</span>` : '';
    const tagNomeIA = l.nomeIA ? ` <span class="tag info" title="A IA local releu o nome no papel: o OCR tinha lido &quot;${esc(l.nomeOcr || '')}&quot;.">🤖 nome relido pela IA</span>` : '';
    const tagPedIA = l.pedidoIA ? (l.pedidoRestrito
      ? ' <span class="tag info" title="O nº do pedido estava meio apagado/borrado. A IA local comparou a imagem com os pedidos do fechamento: este é o que mais combina, com folga, e o nome do fechamento é praticamente o mesmo do laudo. Confira no papel se tiver dúvida.">🤖 pedido escolhido pela IA</span>'
      : ' <span class="tag info" title="O nº do pedido não tinha sido lido; a IA local releu o começo da linha do cabeçalho e achou este número, que existe no fechamento (e o nome bate).">🤖 pedido lido pela IA</span>') : '';
    const tagPedQuase = l.pedidoQuase ? ` <span class="tag info" title="O papel foi lido como &quot;${esc(l.pedidoQuase)}&quot; — só 1 dígito diferente (ou apagado) do pedido desta paciente no fechamento, e o nome bate. A extensão usou o pedido do fechamento.">🔢 pedido com 1 dígito mal lido</span>` : '';
    const tagPedPapel = l.pedidoNoPapel ? ' <span class="tag info" title="O nº do pedido estava impresso na folha, mas fora da linha do nome (folha torta). A extensão achou ele no texto da folha e usou.">🔢 pedido achado na folha</span>' : '';
    const tagManual = l.manual ? ' <span class="tag info" title="Pedido, nome, lote ou exames corrigidos por você">✏️ corrigido por você</span>' : '';
    const loteTxt = l.lote ? ` · lote <code>${esc(l.lote)}</code>${l.loteIncerto && !l.manual ? ' <span class="tag duvida" title="O número do lote não foi lido nesta folha: deduzi pela folha vizinha. Confira e corrija se precisar.">lote ?</span>' : ''}` : ' · <span class="tag duvida">sem lote</span>';
    const obs = l.obs ? `<div class="obs-box">📝 ${esc(l.obs)}</div>` : '';
    const editando = estado.editando === l;
    return `<div class="res ${x.aguardandoFat ? "aguardando" : x.situacao}${x.extras?.length ? ' com-amais' : ''}${editando ? ' editando' : ''}${x.jaConferido ? ' conferido' : ''}">
      <div class="res-cab"><span class="tag ${x.aguardandoFat ? 'aguardando' : x.situacao}" ${x.aguardandoFat ? `title="Não está neste fechamento, mas a data do laudo (${esc(l.data)}) é depois do último atendimento que ele cobre (${fmtDiaNum(estado.corteFechamento)}): vai para o próximo faturamento. O Histórico guarda para conferir quando ele chegar."` : ''}>${rotulo}</span>${tagAnt}${tagAMais}${tagMudou}${tagCab}${tagPedPapel}${tagPedQuase}${tagPedIA}${tagNomeIA}${tagManual}<span class="nome">${esc(l.nome || (x.como === 'exames' && x.fechamento ? x.fechamento.nome : '(sem nome)'))}</span>${x.como === 'exames' ? ' <span class="tag duvida" title="O cabeçalho (pedido e nome) deste laudo não foi lido no papel. O paciente foi achado porque os exames lidos batem com um único pedido do fechamento. Abra Ver no papel para conferir.">cabeçalho não lido</span>' : ''}
      <span class="meta">pedido <code>${esc(l.pedido || (x.como === 'exames' ? 'não lido' : '?'))}</code> · ${esc(l.data)} · ${l.itens.length} exames${loteTxt}${via}</span>
      <span class="acoes-res">${estado.paginasImg[l.pagina] ? `<button class="btn mini fantasma" data-papel="${idx}" title="Ver este laudo no papel e o que foi faturado">🔍 Ver no papel</button>` : ''}
      ${x.mesmoPedido?.length ? `<button class="btn mini" data-comparar="${idx}" title="Abrir este laudo e o outro ligado ao mesmo pedido lado a lado">🔍 Comparar os dois</button>` : ''}
      <button class="btn mini fantasma" data-editar="${idx}" title="Corrigir pedido, nome, lote, exames ou pôr uma observação">✏️ Corrigir</button>
      <label class="chk-conf${x.jaConferido ? ' feito' : ''}" title="Marque quando já tiver conferido este paciente. Ele some da lista e dos avisos — inclusive quando você carregar este scan de novo outro dia."><input type="checkbox" data-conferido="${idx}" ${x.jaConferido ? 'checked' : ''}> ${x.jaConferido ? `Conferido em ${new Date(x.jaConferido.conferidoEm).toLocaleDateString('pt-BR')}` : 'Conferido'}</label>${htmlOutroMes(x, idx)}</span></div>${obs}${editando ? htmlEditor(x, idx) : corpo}</div>`;
  }).join('') || `<div class="vazio">${F.q || F.exame ? 'Nada encontrado para essa busca.' : F.chip === 'pendencias' ? 'Nenhuma pendência: todos os laudos estão completos no fechamento. 👍' : F.chip === 'conferidos' ? 'Nenhum laudo marcado como conferido.' : 'Nenhum laudo neste filtro.'}</div>`;
  // o editor aberto guarda DE QUAL laudo ele é e como estava ao abrir (para saber se algo foi mudado)
  const edNovo = $('#listaResultado .editor');
  if (edNovo) { edNovo.__laudo = estado.editando; edNovo.__inicial = estado.edInicial?.laudo === estado.editando ? estado.edInicial.json : (estado.edInicial = { laudo: estado.editando, json: JSON.stringify(lerEditor(edNovo, true)) }).json; }
}


// ---------- Corrigir laudo (pedido, nome, data, lote, exames e observação — em qualquer laudo) ----------
function nomeDoExame(code, fat) {
  const n = (estado.catEditor ||= catalogoAtual()).mapa.get(code);
  if (n) return [...n][0];
  return fat?.itens.find((i) => i.code === code)?.desc || '';
}
function htmlEditor(x, idx) {
  const l = x.laudo, rs = estado.rascunho?.laudo === l ? estado.rascunho : null;
  const v = rs || { nome: l.nome, pedido: l.pedido, data: l.data, lote: l.lote || '', escopo: 'laudo', obs: l.obs || '', itens: l.itens.map((i) => ({ code: i.code, desc: i.desc })) };
  const falta = new Set((x.faltando || []).map((i) => i.code).filter(Boolean));
  const p = estado.protocolo;
  const mesmaFolha = p.laudos.filter((o) => o !== l && o.pagina === l.pagina && o.lote === l.lote).length;
  const mesmoLote = l.lote ? p.laudos.filter((o) => o !== l && o.lote === l.lote).length : 0;
  const naLista = new Set(v.itens.map((i) => i.code));
  const doFat = (x.fechamento || x.suspeitoDe)?.itens.filter((i) => !naLista.has(i.code)) || [];
  const qtdFat = (c) => (x.fechamento?.itens || []).filter((f) => f.code === c).reduce((s, f) => s + (f.qtd || 1), 0);
  const linha = (i, n) => `<div class="ed-item${falta.has(i.code) ? ' falta' : ''}">
      <span class="n-item" title="Ordem no papel">${n + 1}</span><input class="campo qtd${(i.qtd || 1) !== 1 ? ' diferente' : ''}" data-ed-qtd value="${i.qtd || 1}" inputmode="numeric" maxlength="1" title="Quantidade (coluna Qtde do papel)${qtdFat(i.code) && qtdFat(i.code) !== (i.qtd || 1) ? ` — faturado: ${qtdFat(i.code)}` : ''}"><input class="campo cod ${!i.code || C.codigoValido(i.code) ? '' : 'invalido'}" data-ed-cod value="${esc(/^\d{10}$/.test(i.code) ? C.fmtCod(i.code) : i.code)}" placeholder="02.02.01.047-3">
      <span class="desc">${esc(i.desc || nomeDoExame(i.code, x.fechamento))}</span>${falta.has(i.code) ? '<span class="tag ausente">falta no fechamento</span>' : ''}
      <button class="x" data-ed-rem title="Tirar este exame do laudo">×</button></div>`;
  return `<div class="editor" data-ed="${idx}">
    <div class="ed-grid">
      <label>Nome do paciente<input class="campo" name="nome" value="${esc(v.nome)}"></label>
      <label>Pedido<input class="campo cod" name="pedido" value="${esc(v.pedido)}" inputmode="numeric" maxlength="12"></label>
      <label>Data<input class="campo" name="data" value="${esc(v.data)}" placeholder="dd/mm/aaaa" maxlength="10"></label>
      <label>Lote<input class="campo cod" name="lote" value="${esc(v.lote)}" list="dlLotes" inputmode="numeric" maxlength="8"></label>
    </div>
    ${mesmaFolha || mesmoLote ? `<div class="ed-escopo">Se mudar o lote, aplicar em:
      <label><input type="radio" name="escopo" value="laudo" ${v.escopo === 'laudo' ? 'checked' : ''}> só neste laudo</label>
      ${mesmaFolha ? `<label><input type="radio" name="escopo" value="folha" ${v.escopo === 'folha' ? 'checked' : ''}> todos desta folha (${mesmaFolha + 1})</label>` : ''}
      ${mesmoLote > mesmaFolha ? `<label><input type="radio" name="escopo" value="lote" ${v.escopo === 'lote' ? 'checked' : ''}> todo o lote ${esc(l.lote)} (${mesmoLote + 1})</label>` : ''}</div>` : ''}
    <div class="ed-itens"><b>Exames do laudo</b> <small>(o que está no papel — corrija o código ou tire o que não é deste paciente)</small>
      <div class="ed-lista">${v.itens.map(linha).join('')}</div>
      <button class="btn mini fantasma" data-ed-add>+ exame</button>
      ${doFat.length ? `<div class="ed-fat"><small>Faturados neste pedido que não estão no laudo — clique se estiver no papel e o OCR não leu:</small>
        ${doFat.map((i) => `<button class="btn mini fantasma" data-ed-addfat="${esc(i.code)}" title="Adicionar ao laudo">+ ${esc(/^\d{10}$/.test(i.code) ? C.fmtCod(i.code) : i.code)} ${esc(i.desc.slice(0, 40))}</button>`).join('')}</div>` : ''}
    </div>
    <label class="ed-obs">Observação<textarea class="campo" name="obs" rows="2" placeholder="ex.: exame cobrado no mês seguinte, pedido conferido no papel…">${esc(v.obs)}</textarea></label>
    <div class="ed-acoes"><button class="btn" data-ed-salvar>Salvar e conferir de novo</button><button class="btn fantasma" data-ed-cancelar>Cancelar</button>
      ${l.manual ? '<small>Este laudo já foi corrigido por você: a extensão não muda mais o pedido nem separa exames dele sozinha.</small>' : ''}</div>
  </div>`;
}
const resDoEditando = () => estado.resultado?.resultados.find((r) => r.laudo === estado.editando) || {};
function lerEditor(ed, semLaudo) {
  const x = { laudo: semLaudo ? undefined : ed.__laudo || estado.editando };
  const val = (n) => ed.querySelector(`[name=${n}]`)?.value ?? '';
  return { laudo: x?.laudo, nome: val('nome'), pedido: val('pedido'), data: val('data'), lote: val('lote'), obs: val('obs'),
    escopo: ed.querySelector('[name=escopo]:checked')?.value || 'laudo',
    itens: [...ed.querySelectorAll('.ed-item')].map((d) => ({ code: d.querySelector('[data-ed-cod]').value.replace(/\D/g, ''), qtd: Math.min(9, Math.max(1, +(d.querySelector('[data-ed-qtd]')?.value || 1).toString().replace(/\D/g, '') || 1)), desc: d.querySelector('.desc').textContent })) };
}
function trocarLote(laudos, novo) {
  const p = estado.protocolo;
  const velhos = new Set(laudos.map((l) => l.lote).filter(Boolean));
  let entrada = p.lotes.find((x) => x.lote === novo);
  if (!entrada) {
    const base = p.lotes.find((x) => velhos.has(x.lote));
    entrada = { lote: novo, unidade: base?.unidade || null, totalLaudos: null, totalProcedimentos: null };
    p.lotes.push(entrada);
  }
  for (const l of laudos) { l.lote = novo; l.loteIncerto = false; l.loteManual = true; if (entrada.unidade) l.unidade = entrada.unidade.codigo; }
  // lote antigo sem nenhum laudo: era leitura errada — passa os totais para o novo e some da lista
  for (const v of velhos) {
    if (v === novo || p.laudos.some((l) => l.lote === v)) continue;
    const ant = p.lotes.find((x) => x.lote === v);
    if (ant) { entrada.totalLaudos ??= ant.totalLaudos; entrada.totalProcedimentos ??= ant.totalProcedimentos; entrada.unidade ||= ant.unidade; }
    p.lotes = p.lotes.filter((x) => x.lote !== v);
    for (const f of estado.paginasFaltando || []) if (f.lote === v) f.lote = novo;
  }
  if (p.lote && !p.lotes.some((x) => x.lote === p.lote)) p.lote = p.lotes[0]?.lote || novo;
}
function salvarEdicao(ed) {
  const v = lerEditor(ed), l = v.laudo; if (!l) return;
  const p = estado.protocolo;
  const nome = v.nome.trim().toUpperCase().replace(/\s+/g, ' '), pedido = v.pedido.replace(/\D/g, ''), lote = v.lote.replace(/\D/g, '');
  if (pedido && pedido.length !== 10 && !confirm(`O pedido "${pedido}" não tem 10 dígitos. Salvar assim mesmo?`)) return;
  const invalidos = v.itens.filter((i) => i.code && !C.codigoValido(i.code));
  if (invalidos.length && !confirm(`${invalidos.length} código(s) com dígito verificador inválido (${invalidos.map((i) => i.code).join(', ')}). Salvar assim mesmo?`)) return;
  // identidade do laudo como o OCR leu (para achar ele de novo se o protocolo for relido pela IA)
  if (!l.idOrig) { const mf = p.laudos.filter((o) => o.pagina === l.pagina); l.idOrig = { pedido: l.pedidoOcr || l.pedido || '', nome: l.nome || '', k: mf.indexOf(l), n: mf.length }; }
  const mudou = pedido !== l.pedido || nome !== l.nome || v.data.trim() !== l.data || (lote && lote !== l.lote)
    || v.itens.filter((i) => i.code).map((i) => i.code).join() !== l.itens.map((i) => i.code).filter(Boolean).join()
    || v.itens.filter((i) => i.code).map((i) => i.qtd).join() !== l.itens.filter((i) => i.code).map((i) => i.qtd || 1).join();
  if (pedido !== l.pedido) { if (l.pedido && !l.pedidoOcr) l.pedidoOcr = l.pedido; l.pedido = pedido; l.pedidoManual = true; }
  l.nome = nome; l.data = v.data.trim();
  if (mudou) { l.semCabecalho = false; l.pedidoIlegivel = !pedido; }
  // exames: mantém o item já lido quando o código não mudou (guarda a descrição do papel)
  const antigos = [...l.itens];
  l.itens = v.itens.filter((i) => i.code).map((i) => {
    const k = antigos.findIndex((a) => a.code === i.code);
    if (k >= 0) { const a = antigos.splice(k, 1)[0]; const q = i.qtd !== (a.qtd || 1) ? { qtd: i.qtd, qtdEditada: true } : {}; return a.status === 'ok' ? { ...a, ...q } : { ...a, ...q, status: C.codigoValido(a.code) ? 'ok' : 'duvida', motivo: '', opcoes: undefined, dica: undefined, editado: true }; }
    return { code: i.code, qtd: i.qtd, desc: nomeDoExame(i.code, estado.fechamento?.pedidos[pedido]) || i.desc, status: C.codigoValido(i.code) ? 'ok' : 'duvida', editado: true };
  });
  if (lote && lote !== l.lote) {
    const alvo = v.escopo === 'folha' ? p.laudos.filter((o) => o.pagina === l.pagina && o.lote === l.lote)
      : v.escopo === 'lote' ? p.laudos.filter((o) => o.lote === l.lote) : [l];
    trocarLote(alvo.includes(l) ? alvo : [...alvo, l], lote);
  } else if (lote) l.loteIncerto = false;
  l.obs = v.obs.trim();
  if (mudou) l.manual = true;
  estado.editando = null; estado.rascunho = null; estado.catEditor = null; estado.edInicial = null;
  desenharRevisao(); desenharResumoProtocolo();
  conferir();
}
$('#listaResultado').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-editar]');
  if (b) {
    const x = estado.resultado.resultados[+b.dataset.editar];
    // já tem outro laudo aberto para correção: só descarta o que foi digitado nele se o usuário quiser
    const aberto = $('#listaResultado .editor');
    if (aberto && JSON.stringify(lerEditor(aberto, true)) !== aberto.__inicial
      && !confirm(`Você mudou dados de ${aberto.__laudo?.nome || 'outro paciente'} e não salvou. Descartar essas mudanças?`)) {
      aberto.scrollIntoView({ behavior: 'smooth', block: 'center' }); return;
    }
    estado.editando = estado.editando === x.laudo ? null : x.laudo; estado.rascunho = null; estado.catEditor = null; estado.edInicial = null;
    if (aberto) aberto.remove(); // não deixa o re-desenho copiar o que estava neste editor para o novo
    desenharListaResultado();
    if (estado.editando) $('#listaResultado .editor [name=nome]')?.focus();
    return;
  }
  const ed = ev.target.closest('.editor'); if (!ed) return;
  const x = resDoEditando();
  const novaLinha = (code) => {
    const div = document.createElement('div'); div.className = 'ed-item';
    div.innerHTML = `<input class="campo cod" data-ed-cod value="${esc(code ? C.fmtCod(code) : '')}" placeholder="02.02.01.047-3"><span class="desc">${esc(code ? nomeDoExame(code, x.fechamento || x.suspeitoDe) : '')}</span><button class="x" data-ed-rem title="Tirar este exame do laudo">×</button>`;
    ed.querySelector('.ed-lista').append(div); return div;
  };
  if (ev.target.closest('[data-ed-add]')) return novaLinha('').querySelector('input').focus();
  const af = ev.target.closest('[data-ed-addfat]');
  if (af) { novaLinha(af.dataset.edAddfat); af.remove(); return; }
  if (ev.target.closest('[data-ed-rem]')) return ev.target.closest('.ed-item').remove();
  if (ev.target.closest('[data-ed-cancelar]')) { estado.editando = null; estado.rascunho = null; estado.edInicial = null; return desenharListaResultado(); }
  if (ev.target.closest('[data-ed-salvar]')) return salvarEdicao(ed);
});
$('#listaResultado').addEventListener('input', (ev) => {
  const inp = ev.target.closest('[data-ed-cod]'); if (!inp) return;
  const x = resDoEditando();
  const dig = inp.value.replace(/\D/g, '');
  inp.classList.toggle('invalido', dig.length >= 8 && !C.codigoValido(dig));
  inp.nextElementSibling.textContent = dig.length >= 8 ? nomeDoExame(dig, x.fechamento || x.suspeitoDe) || (C.codigoValido(dig) ? '(exame fora do catálogo)' : '') : '';
});
$('#listaResultado').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && ev.target.matches('.editor input')) { ev.preventDefault(); salvarEdicao(ev.target.closest('.editor')); }
  if (ev.key === 'Escape' && ev.target.closest('.editor')) { estado.editando = null; estado.rascunho = null; estado.edInicial = null; desenharListaResultado(); }
});

// ---------- Validação de nomes ----------
const ROT_NOME = { ok: 'nome igual', pequena: 'diferença pequena', diferenca: 'diferença', divergente: 'nome diferente' };
function desenharNomes() {
  const r = estado.resultado;
  if (!r) { $('#secNomes').hidden = true; $('#nomesVazio').hidden = false; $('#contNomes').hidden = true; return; }
  $('#secNomes').hidden = false; $('#nomesVazio').hidden = true;
  const v = estado.nomes = C.validarNomes(r.resultados.filter((x) => !x.jaConferido));
  const cont = { ok: 0, pequena: 0, diferenca: 0, divergente: 0 };
  v.forEach((x) => cont[x.situacao]++);
  const semPar = r.resultados.filter((x) => !x.fechamento && !x.jaConferido).length;
  const nDif = cont.pequena + cont.diferenca + cont.divergente;
  const el = $('#contNomes');
  el.hidden = !nDif; el.textContent = nDif; el.classList.toggle('so-corrigido', !cont.diferenca && !cont.divergente);
  const usouOcr = estado.protocoloArquivos.some((x) => /OCR/.test(x.modo));
  $('#avisoNomesOcr').innerHTML = usouOcr ? '<div class="aviso">O protocolo foi lido por OCR: diferenças de uma letra podem ser erro de leitura. Diferenças de sobrenome ou nome inteiro são de cadastro.</div>' : '';
  $('#placarNomes').innerHTML = `
    <div class="completo" data-filtro="ok" title="Filtrar"><b>${cont.ok}</b><span>nomes iguais</span></div>
    <div class="incompleto" data-filtro="pequena" title="Filtrar"><b>${cont.pequena}</b><span>diferença pequena (letra, acento, "da")</span></div>
    <div class="amais" data-filtro="diferenca" title="Filtrar"><b>${cont.diferenca}</b><span>diferença (sobrenome / várias letras)</span></div>
    <div class="ausente" data-filtro="divergente" title="Filtrar"><b>${cont.divergente}</b><span>nome diferente no mesmo pedido</span></div>
    <div><b>${semPar}</b><span>laudos sem pedido no fechamento</span></div>`;
  desenharListaNomes();
}

function desenharListaNomes() {
  const v = estado.nomes; if (!v) return;
  const F = FNom;
  const pedidoDif = (x) => x.como !== 'pedido';
  F.contar({ comdif: v.filter((x) => x.situacao !== 'ok').length, divergente: v.filter((x) => x.situacao === 'divergente').length, diferenca: v.filter((x) => x.situacao === 'diferenca').length,
    pequena: v.filter((x) => x.situacao === 'pequena').length, pedido: v.filter(pedidoDif).length, ok: v.filter((x) => x.situacao === 'ok').length, todos: v.length });
  F.opcoesLote(v.map((x) => x.laudo.lote));
  const passaChip = (x) => F.passaLote(x.laudo.lote) && (F.chip === 'todos' || (F.chip === 'comdif' ? x.situacao !== 'ok' : F.chip === 'pedido' ? pedidoDif(x) : x.situacao === F.chip));
  const ordem = { divergente: 0, diferenca: 1, pequena: 2, ok: 3 };
  const pinta = (ws) => ws.map((w) => (w.t === 'igual' ? esc(w.p) : `<mark class="w ${w.t}">${esc(w.p)}</mark>`)).join(' ');
  const lista = [...v].sort((a, b) => ordem[a.situacao] - ordem[b.situacao] || a.semelhanca - b.semelhanca)
    .filter((x) => passaChip(x) && casaBusca(F.q, [x.laudo.nome, x.fechamento.nome, x.laudo.pedido, x.fechamento.pedido, x.fechamento.dn, x.laudo.lote]));
  F.mostrando(lista.length, v.length);
  $('#listaNomes').innerHTML = lista.map((x) => `
    <div class="nome-linha ${x.situacao}">
      <span class="tag n-${x.situacao}">${ROT_NOME[x.situacao]}</span>
      <div class="nome-par">
        <div><small>Laudo</small><span>${pinta(x.diff.protocolo)}</span><code>${esc(x.laudo.pedido || '?')}</code></div>
        <div><small>Fechamento</small><span>${pinta(x.diff.fechamento)}</span><code>${esc(x.fechamento.pedido)}</code>${x.fechamento.dn ? `<small class="dn">D/N ${esc(x.fechamento.dn)}</small>` : ''}</div>
      </div>
      <span class="motivo">${esc(x.motivo)}<br><small>${Math.round(x.semelhanca * 100)}% parecido${x.laudo.lote ? ` · lote ${esc(x.laudo.lote)}` : ''}</small></span>
    </div>`).join('') || `<div class="vazio">${F.q ? 'Nada encontrado para essa busca.' : F.chip === 'comdif' ? 'Todos os nomes conferem com o fechamento. 👍' : 'Nenhum nome neste filtro.'}</div>`;
}
$('#btnCsvNomes').addEventListener('click', () => {
  if (!estado.nomes) return;
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const linhas = [['Situação', 'Nome no laudo', 'Pedido laudo', 'Nome no fechamento', 'Pedido fechamento', 'D/N', 'Motivo', 'Semelhança %'].map(q).join(';')];
  for (const x of estado.nomes) linhas.push([ROT_NOME[x.situacao], x.laudo.nome, x.laudo.pedido, x.fechamento.nome, x.fechamento.pedido, x.fechamento.dn, x.motivo, Math.round(x.semelhanca * 100)].map(q).join(';'));
  const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `validacao_nomes_lote_${estado.protocolo?.lote || 'protocolo'}.csv` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('#listaResultado').addEventListener('change', async (ev) => {
  const s = ev.target.closest('select[data-equiv]'); if (!s || !s.value) return;
  const de = s.dataset.equiv;
  if (!confirm(`Considerar ${C.fmtCod(de)} (protocolo) igual a ${s.value} (fechamento) daqui para frente?`)) { s.value = ''; return; }
  estado.equivalencias[de] = [...new Set([...(estado.equivalencias[de] || []), s.value])];
  await store.set('equivalencias', estado.equivalencias);
  conferir();
});
$('#listaResultado').addEventListener('click', async (ev) => {
  const esc_ = ev.target.closest('button[data-escolher]');
  if (esc_) {
    const [idx, ped] = esc_.dataset.escolher.split('|');
    const x = estado.resultado.resultados[+idx], f = estado.fechamento.pedidos[ped];
    Object.assign(x.laudo, { pedido: ped, nome: f?.nome || x.laudo.nome, semCabecalho: false, confirmadoManual: true, data: x.laudo.data || f?.data || '' });
    desenharRevisao(); desenharResumoProtocolo();
    return conferir();
  }
  const sv = ev.target.closest('button[data-salvar]');
  if (sv) {
    const [de, para] = sv.dataset.salvar.split('|');
    estado.equivalencias[de] = [...new Set([...(estado.equivalencias[de] || []), para])];
    await store.set('equivalencias', estado.equivalencias);
    return conferir();
  }
  const b = ev.target.closest('button[data-desfazer]'); if (!b) return;
  const [de, para] = b.dataset.desfazer.split('|');
  estado.equivalencias[de] = (estado.equivalencias[de] || []).filter((c) => c !== para);
  if (!estado.equivalencias[de].length) delete estado.equivalencias[de];
  await store.set('equivalencias', estado.equivalencias);
  conferir();
});


// ---------- Ver no papel (modal com a página ampliada e o laudo destacado) ----------
const papel = { zoom: 1, base: 1, alvoY: 0, alvoX0: 0, alvoX1: 1 };
const digitosDe = (s) => String(s || '').replace(/[Oo]/g, '0').replace(/\D/g, '');
const RE_CAB_LINHA = /\d{10}\s+[0-9O]{2}[\/.\-][0-9O]{2}[\/.\-][0-9O]{4}/;

/** Acha, nas linhas da página, onde começa e termina o laudo e qual linha é cada exame. */
function localizarLaudo(pg, laudo, res) {
  const L = pg.linhas || [];
  const pedidos = [laudo.pedido, laudo.pedidoOcr].filter(Boolean);
  let ini = L.findIndex((l) => pedidos.some((p) => digitosDe(l.texto).includes(p)));
  if (ini < 0) ini = L.findIndex((l) => RE_CAB_LINHA.test(l.texto) && C.simNome(l.texto.replace(/[^A-Za-zÀ-ú ]/g, ' '), laudo.nome) >= 0.75);
  if (ini < 0) ini = L.findIndex((l) => { const c = C.cabecalhoAlternativo(l.texto); return c && C.simNome(c.nome, laudo.nome) >= 0.8; });
  if (ini < 0) ini = L.findIndex((l) => C.simNome(l.texto, laudo.nome) >= 0.85);
  let semCab = false, fimExames = -1;
  if (ini < 0) {
    // cabeçalho não está na folha (ilegível): acha o bloco de linhas com os exames DESTE laudo
    const meusC = new Set(laudo.itens.map((i) => i.code).filter(Boolean));
    const codDe = L.map((l) => { const c = C.extrairCodigo(l.texto); return c?.completo && C.codigoValido(c.completo) ? c.completo : null; });
    const pos = []; codDe.forEach((c, k) => { if (c && meusC.has(c)) pos.push(k); });
    let best = [], cur = [];
    for (const k of pos) { if (cur.length && k - cur[cur.length - 1] > 3) { if (cur.length > best.length) best = cur; cur = []; } cur.push(k); }
    if (cur.length > best.length) best = cur;
    // só aceita um bloco que é ESTE laudo: cobre quase todos os exames dele e quase não tem exame de outro
    const noBloco = best.length ? codDe.slice(best[0], best[best.length - 1] + 1).filter(Boolean) : [];
    const pureza = noBloco.length ? noBloco.filter((c) => meusC.has(c)).length / noBloco.length : 0;
    if (best.length < Math.max(2, Math.ceil(meusC.size * 0.8)) || pureza < 0.85) return null;
    ini = best[0]; fimExames = best[best.length - 1] + 1; semCab = true;
  }
  let fim = L.length;
  if (semCab) fim = fimExames;
  else for (let k = ini + 1; k < L.length; k++) if (RE_CAB_LINHA.test(L[k].texto) || C.cabecalhoAlternativo(L[k].texto) || /Total de|Resumo\s*Lote/i.test(L[k].texto)) { fim = k; break; }
  // cabeçalho seguinte que o OCR não leu: o laudo termina antes de 2 exames seguidos que não são dele
  const meus = new Set(laudo.itens.map((i) => i.code).filter(Boolean));
  if (meus.size) for (let k = ini + 1, fora = 0, vi = 0; k < fim; k++) {
    const c = C.extrairCodigo(L[k].texto); const code = c?.completo && C.codigoValido(c.completo) ? c.completo : null;
    if (!code) continue;
    if (meus.has(code)) { vi++; fora = 0; } else if (vi && ++fora === 2) { fim = k - 1; break; }
  }
  // nome pode vir na linha de baixo do pedido
  const cab = semCab ? [] : [L[ini]]; if (!semCab && L[ini + 1] && C.simNome(L[ini + 1].texto, laudo.nome) >= 0.75) cab.push(L[ini + 1]);
  const falta = new Set((res?.faltando || []).map((i) => i.code).filter(Boolean));
  const faltaSemCod = (res?.faltando || []).filter((i) => !i.code);
  const ok = new Set((res?.presentes || []).map((i) => i.code).filter(Boolean));
  const marcas = [];
  let num = 0; // contagem dos exames no papel (1, 2, 3…), para a pessoa conferir com o fechamento
  for (let k = ini; k < fim; k++) {
    const l = L[k];
    if (cab.includes(l)) { marcas.push({ ...l, tipo: 'cab' }); continue; }
    const lido = C.extrairCodigo(l.texto);
    const ehExame = !!lido || /^\s*\d{1,2}\s+\S/.test(l.texto) && /\d{3}\s*[-–—]\s*\d/.test(l.texto);
    let code = lido?.completo && C.codigoValido(lido.completo) ? lido.completo : null;
    if (!code && lido) { const c = C.candidatosCodigo(lido, new Set(laudo.itens.map((i) => i.code).filter(Boolean))); if (c.length === 1) code = c[0]; }
    let tipo = null;
    if (res?.situacao === 'suspeito') tipo = code || lido ? 'aviso' : null;
    else if (code && falta.has(code)) tipo = 'falta';
    else if (code && ok.has(code)) tipo = 'ok';
    else if (!code && faltaSemCod.some((i) => i.desc && C.notaPalavras(i.desc, l.texto) >= 0.7)) tipo = 'falta';
    else if (!code && lido) tipo = res?.faltando && !res.faltando.length ? 'ok' : null;
    if (tipo || ehExame) marcas.push({ ...l, tipo: tipo || 'so-num', ...(ehExame ? { num: ++num } : {}) });
  }
  return { y0: L[ini].y0, y1: (L[fim - 1] || L[ini]).y1, marcas };
}

async function desenharFolha(pg) {
  const cv = $('#papelCanvas');
  if (pg.jpeg) {
    const bmp = await imagemDaFolha(pg);
    cv.width = bmp.width; cv.height = bmp.height;
    cv.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
  } else if (pg.pdf) {
    const page = await pg.pdf.doc.getPage(pg.pdf.num);
    const vp1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 2200 / vp1.width });
    cv.width = vp.width; cv.height = vp.height;
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp, intent: 'print' }).promise;
  }
}

function aplicarZoom() {
  const corpo = $('#papelCorpo'), folha = $('#papelFolha'), cv = $('#papelCanvas');
  const larg = Math.round(corpo.clientWidth * papel.zoom);
  folha.style.width = larg + 'px';
  folha.style.height = Math.round(larg * (cv.height / cv.width)) + 'px';
  $('#papelZoom').textContent = Math.round(papel.zoom * 100) + '%';
}
function irAoLaudo() {
  const corpo = $('#papelCorpo'), folha = $('#papelFolha');
  corpo.scrollTop = Math.max(0, papel.alvoY * folha.clientHeight - 70);
  // centraliza na horizontal a parte da folha onde estão os exames
  const meio = ((papel.alvoX0 + papel.alvoX1) / 2) * folha.clientWidth;
  corpo.scrollLeft = Math.max(0, meio - corpo.clientWidth / 2);
}

/** Situação de um exame do FECHAMENTO em relação ao laudo: ok (está no laudo), amais (faturado sem laudo) ou neutro. */
function statusFat(it, laudo, res) {
  const pres = res?.presentes || [];
  const p = pres.find((i) => i.fat === it) || pres.find((i) => i.fat?.code === it.code)
    || (res?.situacao === 'completo' || res?.situacao === 'incompleto' ? null : laudo.itens.find((i) => i.code === it.code));
  if (p) return { tipo: 'ok', p };
  return { tipo: (res?.extras || []).some((e) => e.code === it.code) ? 'amais' : 'neutro' };
}
/** Painel ao lado da folha: o paciente e os exames como estão no FECHAMENTO, marcados contra o laudo. */
function htmlFaturamento(laudo, res) {
  const f = res?.fechamento || res?.suspeitoDe || res?.outroPedido || null;
  const un = (c) => { const u = (estado.fechamento?.unidades || []).find((x) => x.codigo === c); return u ? `${u.codigo} - ${u.nome}` : c || ''; };
  const cod = (c) => (/^\d{10}$/.test(c) ? C.fmtCod(c) : c);
  const nomeNaoLido = res?.como === 'exames' || laudo.semCabecalho;
  let h = `<h3>No laudo (papel)</h3><div class="pf-pac"><b>${esc(nomeNaoLido ? '(nome não lido no papel)' : laudo.nome || '(sem nome)')}</b>${nomeNaoLido && laudo.nome ? `<small>nome ao lado veio do fechamento, pelo conjunto de exames — confira</small>` : ''}<small>pedido ${esc(laudo.pedido || '?')} · ${esc(laudo.data || '')}${laudo.lote ? ` · lote ${esc(laudo.lote)}` : ''}</small><small class="pf-conta"><span class="n">${laudo.itens.length}</span> exame(s) no papel${(res?.fechamento || res?.suspeitoDe || res?.outroPedido) ? ` × <span class="n">${(res.fechamento || res.suspeitoDe || res.outroPedido).itens.length}</span> no fechamento` : ''} — os números (1, 2, 3…) aparecem na folha e na lista</small></div>`;
  if (!estado.fechamento) return h + '<p class="pf-vazio">Carregue o fechamento para ver o que foi faturado.</p>';
  if (!f) return h + `<h3>No fechamento</h3><p class="pf-vazio">Este pedido não está no fechamento${laudo.nome ? ' e não achei o paciente pelo nome' : ''}.</p>`;
  const sn = laudo.nome ? C.simNome(laudo.nome, f.nome) : 0;
  const tagNome = !laudo.nome ? '' : sn >= 0.97 ? '<span class="tag ok">nome igual</span>' : sn >= 0.85 ? '<span class="tag corrigido">nome com pequena diferença</span>' : '<span class="tag ausente">nome diferente</span>';
  const titulo = res?.suspeitoDe ? 'Pedido lido pertence a (no fechamento)' : res?.outroPedido ? 'Outro pedido do paciente (no fechamento)' : 'No fechamento';
  h += `<h3>${titulo}</h3><div class="pf-pac"><b>${esc(f.nome)}</b><small>pedido ${esc(f.pedido)}${f.data ? ` · ${esc(f.data)}` : ''}${f.dn ? ` · D/N ${esc(f.dn)}` : ''}${f.unidade ? `<br>un. ${esc(un(f.unidade))}` : ''}</small>${tagNome ? '<br>' + tagNome : ''}${temFolhaFat(f) && estado.paginasImg[laudo.pagina] ? '<br><button class="btn mini fantasma pf-ver" data-modo="fat">🧾 ver na folha do faturamento</button>' : ''}</div>`;
  // exames do fechamento: batidos com o laudo, faturados sem laudo; depois os do laudo que faltam no fechamento
  const linhas = f.itens.map((it, n) => {
    const { tipo, p } = statusFat(it, laudo, res);
    const ic = { ok: '✓', amais: '+', neutro: '·' }[tipo];
    const nota = (tipo === 'ok' ? (p.viaNome ? 'no laudo (achado pelo nome)' : p.viaEquivalencia ? `no laudo como ${cod(p.code)}` : 'no laudo') : tipo === 'amais' ? 'faturado, mas não está no laudo' : it.anterior ? 'faturado no mês anterior' : 'faturado (não comparado: pedido de outro laudo/folha)')
      + (it.anterior ? ` · <b>fechamento de ${esc(it.anterior)}</b>` : '');
    const qL = tipo === 'ok' ? (p.qtd || 1) : null, qF = f.itens.filter((i) => i.code === it.code).reduce((a, i) => a + (i.qtd || 1), 0);
    return `<li class="${tipo}"><span class="ic">${ic}</span><span><b class="pf-n">${n + 1}.</b> ${esc(it.desc)} <code>${esc(cod(it.code))}</code></span><small>${nota}${qL != null && qL !== qF ? ` · <b>qtd no laudo ${qL}, faturada ${qF}</b>` : it.qtd > 1 ? ` · qtd ${it.qtd}` : ''}${it.valor ? ` · R$ ${esc(it.valor)}` : ''}</small></li>`;
  });
  const faltam = (res?.faltando || []).map((i, n) => `<li class="falta"><span class="ic">✗</span><span><b class="pf-n">${n + 1}.</b> ${esc(i.desc)} <code>${esc(i.code ? cod(i.code) : '?')}</code></span><small>está no laudo, NÃO está no fechamento</small></li>`);
  h += `<h3>Exames no fechamento (${f.itens.length})</h3><ul class="pf-ex">${linhas.join('') || '<li class="pf-vazio">nenhum</li>'}</ul>`;
  if (faltam.length) h += `<h3>Do laudo, sem faturamento (${faltam.length})</h3><ul class="pf-ex">${faltam.join('')}</ul>`;
  if (laudo.obs) h += `<h3>Observação</h3><div class="obs-box">${esc(laudo.obs)}</div>`;
  return h;
}
function aplicarFatVisivel() {}
let marcasVisiveis = true;
try { marcasVisiveis = localStorage.getItem('marcasPapel') !== '0'; } catch {}
function aplicarMarcas() { $('#papelMarcas').hidden = !marcasVisiveis; $('#btnMarcas').setAttribute('aria-pressed', String(marcasVisiveis)); $('#btnMarcas').textContent = marcasVisiveis ? '👁 Marcas' : '🚫 Marcas'; }
function alternarMarcas() { marcasVisiveis = !marcasVisiveis; try { localStorage.setItem('marcasPapel', marcasVisiveis ? '1' : '0'); } catch {} aplicarMarcas(); }
$('#btnMarcas').addEventListener('click', alternarMarcas);
document.addEventListener('keydown', (e) => { if ((e.key === 'm' || e.key === 'M') && !$('#modalPapel').hidden && !e.target.closest('input, textarea')) alternarMarcas(); });
// botão do topo: troca entre a folha do LAUDO e a folha do FECHAMENTO (faturamento) do pedido
$('#btnPapelFat').addEventListener('click', () => {
  if (papel.modo === 'fat') { if (estado.paginasImg[papel.laudo?.pagina]) mostrarFolhaLaudo(); }
  else if (temFolhaFat(papel.fp)) mostrarFolhaFat(0);
});

const pedidoFatDe = (res) => res?.fechamento || res?.suspeitoDe || res?.outroPedido || null;
const temFolhaFat = (fp) => !!(fp?.fonte?.length && estado.fechamentos[fp.fonte[0].arq]?.doc);
function marcarModo() {
  const b = $('#btnPapelFat'), pode = temFolhaFat(papel.fp);
  b.textContent = papel.modo === 'fat' ? '📄 Ver laudo' : '🧾 Ver faturamento';
  b.disabled = papel.modo !== 'fat' && !pode;
  b.title = papel.modo === 'fat' ? 'Voltar para a folha do laudo' : pode ? 'Mostrar a folha do fechamento onde está este pedido, com o pedido destacado'
    : papel.fp ? 'A folha do fechamento não está aberta: carregue o PDF do fechamento de novo (nesta versão) para ver' : 'Este laudo não foi achado no fechamento';
  $('#papelLegenda').innerHTML = papel.modo === 'fat'
    ? '<span class="lg ok">está no laudo</span><span class="lg amais">faturado sem laudo</span><span class="lg neutro">não comparado</span><span class="lg cab">pedido</span>'
    : '<span class="lg falta">falta no fechamento</span><span class="lg ok">faturado</span><span class="lg cab">pedido / paciente</span>';
}
function pintarMarcas(regiao, marcas, alinhar = true) {
  aplicarMarcas();
  $('#papelMarcas').innerHTML = (regiao ? `<div class="regiao" style="top:${(regiao.y0 - 0.006) * 100}%;height:${(regiao.y1 - regiao.y0 + 0.012) * 100}%"></div>` : '') +
    marcas.map((m) => `<div class="marca ${m.tipo}" style="left:${(m.x0 - 0.004) * 100}%;top:${(m.y0 - 0.002) * 100}%;width:${(m.x1 - m.x0 + 0.008) * 100}%;height:${(m.y1 - m.y0 + 0.004) * 100}%" title="${esc(m.texto)}"></div>`).join('') +
    // número do exame (1, 2, 3…) do lado esquerdo da linha — fora da marca, para não ficar "multiplicado"
    marcas.filter((m) => m.num).map((m, _, arr) => { const xb = alinhar ? Math.min(...arr.map((q) => q.x0)) : m.x0; /* laudo: todos numa coluna; faturamento: 2 colunas, cada um no seu */ return `<span class="num-marca ${m.tipo}" style="left:${Math.max(0.03, xb - 0.006) * 100}%;top:${((m.y0 + m.y1) / 2) * 100}%">${m.num}</span>`; }).join('');
}

async function abrirPapel(laudo, res, modo = 'laudo') {
  const pg = estado.paginasImg[laudo.pagina], fp = pedidoFatDe(res);
  if (!pg && !temFolhaFat(fp)) return;
  Object.assign(papel, { laudo, res, fp });
  const bIA = $('#btnIAFolha'), feito = jaVerificadoIA(laudo);
  bIA.disabled = feito; bIA.textContent = feito ? '✓ Verificado com IA' : '🤖 Verificar com IA';
  bIA.title = feito ? 'A IA já releu este laudo' + (estado.iaVerif?.get(chaveIA(laudo)) === 'sem' ? ' (sem o fechamento)' : '') + '.' : 'A IA local relê as linhas deste laudo (e logo abaixo dele) procurando exame mal lido ou que o OCR pulou. Nada sai do computador.';
  $('#papelFat').innerHTML = htmlFaturamento(laudo, res); aplicarFatVisivel();
  $('#papelTitulo').textContent = laudo.nome || '(sem nome)';
  $('#modalPapel').hidden = false;
  document.body.classList.add('com-modal');
  if ((modo === 'fat' && temFolhaFat(fp)) || !pg) await mostrarFolhaFat(0); else await mostrarFolhaLaudo();
  $('#modalPapel .fechar').focus();
}
async function mostrarFolhaLaudo() {
  const { laudo, res } = papel;
  let pg = estado.paginasImg[laudo.pagina];
  let loc = localizarLaudo(pg, laudo, res);
  if (!loc) {
    // não está na folha anotada: procura nas outras folhas do mesmo lote (e depois em todas)
    const ids = Object.keys(estado.paginasImg);
    const doLote = new Set((estado.paginasMontadas || []).filter((p) => p.lote && p.lote === laudo.lote).map((p) => p.id));
    for (const id of [...ids.filter((i) => doLote.has(i)), ...ids.filter((i) => !doLote.has(i))]) {
      if (id === laudo.pagina) continue;
      const l2 = localizarLaudo(estado.paginasImg[id], laudo, res);
      if (l2) { pg = estado.paginasImg[id]; loc = l2; break; }
    }
  }
  papel.modo = 'laudo'; marcarModo();
  $('#papelSub').textContent = `pedido ${laudo.pedidoOcr ? laudo.pedidoOcr + ' (lido) → ' + laudo.pedido : laudo.pedido || (res?.fechamento ? `não lido (no fechamento: ${res.fechamento.pedido})` : '?')} · ${pg.arquivo}${pg.pdf || pg.pagina > 1 ? ` · página ${pg.pagina}` : ''}`;
  $('#papelMarcas').innerHTML = '';
  await desenharFolha(pg);
  papel.alvoY = loc ? loc.y0 : 0;
  const xs = (loc?.marcas || []).filter((m) => m.tipo !== 'cab');
  papel.alvoX0 = xs.length ? Math.min(...xs.map((m) => m.x0)) : 0; papel.alvoX1 = xs.length ? Math.max(...xs.map((m) => m.x1)) : 1;
  pintarMarcas(loc, loc?.marcas || []);
  if (!loc) $('#papelSub').textContent += ' · não achei o laudo nesta página: mostrando a folha inteira';
  // abre com o laudo legível: largura da folha ≈ 1,3× a janela
  papel.zoom = Math.min(1.6, Math.max(1, 0.9 / Math.max(0.3, papel.alvoX1 - papel.alvoX0))); aplicarZoom();
  requestAnimationFrame(irAoLaudo);
}
/** Folha do PDF do fechamento onde está o pedido, desenhada só agora (na hora do clique). */
async function mostrarFolhaFat(k) {
  const fp = papel.fp, fonte = fp.fonte[k], F = estado.fechamentos[fonte.arq];
  papel.modo = 'fat'; papel.fatK = k; marcarModo();
  $('#papelSub').innerHTML = `faturamento · pedido <b>${esc(fp.pedido)}</b> · ${esc(F.arquivo)} · página ${fonte.pag} de ${F.paginas}` +
    (fp.fonte.length > 1 ? ` · <span class="fat-pags">o pedido ocupa ${fp.fonte.length} páginas: ${fp.fonte.map((f, n) => `<button class="btn mini ${n === k ? '' : 'fantasma'}" data-fat-pag="${n}">pág. ${f.pag}</button>`).join(' ')}</span>` : '');
  $('#papelMarcas').innerHTML = '';
  const page = await F.doc.getPage(fonte.pag);
  const vp1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 2000 / vp1.width });
  const cv = $('#papelCanvas'); cv.width = vp.width; cv.height = vp.height;
  const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
  const pt = (x, y) => { const [cx, cy] = vp.convertToViewportPoint(x, y); return [cx / vp.width, cy / vp.height]; };
  const [, y0] = pt(0, fonte.yMax + 11), [, y1] = pt(0, fonte.yMin - 4);
  const marcas = fp.itens.map((i, n) => ({ i, n })).filter(({ i }) => i.pag === fonte.pag && i.arq === fonte.arq && i.y != null).map(({ i, n }) => {
    const [a0, b0] = pt(i.x - 3, i.y + 7), [a1, b1] = pt(i.x1 || i.x + 200, i.y - 1.5);
    return { num: n + 1, tipo: statusFat(i, papel.laudo, papel.res).tipo, x0: Math.min(a0, a1), y0: Math.min(b0, b1), x1: Math.min(0.975, Math.max(a0, a1)), y1: Math.max(b0, b1), texto: i.desc };
  });
  pintarMarcas({ y0: Math.min(y0, y1), y1: Math.max(y0, y1) }, marcas, false);
  papel.alvoY = Math.min(y0, y1); papel.alvoX0 = 0; papel.alvoX1 = 1;
  papel.zoom = 1; aplicarZoom();
  requestAnimationFrame(irAoLaudo);
}
function fecharPapel() { $('#modalPapel').hidden = true; document.body.classList.remove('com-modal'); }
$('#modalPapel').addEventListener('click', (e) => {
  if (e.target.id === 'modalPapel' || e.target.closest('[data-fechar]')) return fecharPapel();
  const md = e.target.closest('[data-modo]');
  if (md) { if (md.dataset.modo === 'fat') mostrarFolhaFat(0); else mostrarFolhaLaudo(); return; }
  const fpag = e.target.closest('[data-fat-pag]'); if (fpag) return mostrarFolhaFat(+fpag.dataset.fatPag);
  const z = e.target.closest('[data-zoom]'); if (!z) return;
  const corpo = $('#papelCorpo'), rel = corpo.scrollTop / Math.max(1, $('#papelFolha').clientHeight);
  if (z.dataset.zoom === '+') papel.zoom = Math.min(4, papel.zoom * 1.25);
  if (z.dataset.zoom === '-') papel.zoom = Math.max(0.5, papel.zoom / 1.25);
  if (z.dataset.zoom === 'ajustar') papel.zoom = 1;
  if (z.dataset.zoom === 'laudo') return irAoLaudo();
  aplicarZoom(); corpo.scrollTop = rel * $('#papelFolha').clientHeight;
});
document.addEventListener('keydown', (e) => {
  if ($('#modalPapel').hidden) return;
  if (e.key === 'Escape') fecharPapel();
  if (!e.target.closest('input, textarea, select')) {
    if (e.key === 'ArrowRight') { e.preventDefault(); navPapel(1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); navPapel(-1); }
  }
  if (e.key === '+' || e.key === '=') $('#modalPapel [data-zoom="+"]').click();
  if (e.key === '-') $('#modalPapel [data-zoom="-"]').click();
  if (e.key === '0') $('#modalPapel [data-zoom="ajustar"]').click();
});
$('#papelCorpo').addEventListener('wheel', (e) => { if (!e.ctrlKey) return; e.preventDefault(); $(`#modalPapel [data-zoom="${e.deltaY < 0 ? '+' : '-'}"]`).click(); }, { passive: false });
window.addEventListener('resize', () => { if (!$('#modalPapel').hidden) aplicarZoom(); });
// botões "Ver no papel"
$('#listaResultado').addEventListener('click', async (e) => { const b = e.target.closest('[data-papel]'); if (b) { const x = estado.resultado.resultados[+b.dataset.papel]; papel.nav = { lista: '#listaResultado', sel: '[data-papel]', val: b.dataset.papel, attr: 'papel' }; await abrirPapel(x.laudo, x); navPapel(0); } });
$('#listaLaudos').addEventListener('click', async (e) => { const b = e.target.closest('[data-papel-laudo]'); if (!b) return; const l = estado.protocolo.laudos[+b.dataset.papelLaudo]; papel.nav = { lista: '#listaLaudos', sel: '[data-papel-laudo]', val: b.dataset.papelLaudo, attr: 'papelLaudo' }; await abrirPapel(l, estado.resultado?.resultados.find((x) => x.laudo === l)); navPapel(0); });
/** ◀ ▶ no "Ver no papel": anda pelos laudos NA ORDEM E NO FILTRO da lista de onde ele foi aberto,
 *  sem fechar e abrir. d = 0 só atualiza o "3 de 40". */
function navPapel(d) {
  const nv = papel.nav, box = $('#papelNav');
  if (!nv) { box.hidden = true; return; }
  const bots = [...$(nv.lista).querySelectorAll(nv.sel)];
  const i = bots.findIndex((b) => b.dataset[nv.attr] === nv.val);
  if (i < 0) { box.hidden = true; return; }
  if (d) {
    const alvo = bots[i + d]; if (!alvo) return;
    alvo.closest('.res, .laudo-card, .card')?.scrollIntoView({ block: 'center' });
    alvo.click(); return;
  }
  box.hidden = false;
  $('#papelPos').textContent = `${i + 1} de ${bots.length}`;
  $('#papelAnt').disabled = i === 0; $('#papelProx').disabled = i === bots.length - 1;
}
$('#papelAnt').addEventListener('click', () => navPapel(-1));
$('#papelProx').addEventListener('click', () => navPapel(1));

// ---------- Comparar os dois (laudos ligados ao mesmo pedido, lado a lado) ----------
async function recorteDoLaudo(laudo, res, canvas) {
  const pg = estado.paginasImg[laudo.pagina];
  const ctx = canvas.getContext('2d');
  if (!pg?.jpeg) { canvas.width = 600; canvas.height = 60; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 600, 60); ctx.fillStyle = '#5f6e69'; ctx.font = '16px sans-serif'; ctx.fillText('Sem imagem desta folha', 16, 36); return false; }
  const bmp = await imagemDaFolha(pg);
  const loc = localizarLaudo(pg, laudo, res);
  // recorte do laudo: altura do laudo (mín. ~4 linhas) e só a largura usada pelo texto, para ficar legível
  let y0 = loc ? Math.max(0, loc.y0 - 0.012) : 0, y1 = loc ? Math.min(1, loc.y1 + 0.012) : 1;
  if (y1 - y0 < 0.05) { const m = (y0 + y1) / 2; y0 = Math.max(0, m - 0.025); y1 = Math.min(1, m + 0.025); }
  const xs = loc?.marcas?.length ? loc.marcas : [];
  const x0 = xs.length ? Math.max(0, Math.min(...xs.map((m) => m.x0)) - 0.03) : 0, x1 = xs.length ? Math.min(1, Math.max(...xs.map((m) => m.x1)) + 0.03) : 1;
  const sx = Math.round(x0 * bmp.width), sw = Math.max(40, Math.round((x1 - x0) * bmp.width));
  const sy = Math.round(y0 * bmp.height), sh = Math.max(40, Math.round((y1 - y0) * bmp.height));
  canvas.width = sw; canvas.height = sh;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  bmp.close();
  return !!loc;
}
async function abrirComparar(x) {
  const r = estado.resultado;
  const lados = [x, ...(x.mesmoPedido || []).map((l) => r.resultados.find((o) => o.laudo === l)).filter(Boolean)].slice(0, 3);
  const cods = lados.map((o) => new Set(o.laudo.itens.map((i) => i.code).filter(Boolean)));
  const todos = new Set(cods.flatMap((c) => [...c]));
  const iguais = [...todos].filter((c) => cods.every((s) => s.has(c))).length;
  const mesmoNome = lados.every((o) => C.simNome(o.laudo.nome, lados[0].laudo.nome) >= 0.85);
  const repetido = mesmoNome && iguais === todos.size;
  $('#doisTitulo').textContent = `Pedido ${x.fechamento?.pedido || x.laudo.pedido}: ${lados.length} laudos`;
  $('#doisSub').innerHTML = repetido
    ? '<span class="tag ok">mesmo nome e mesmos exames</span> é a mesma folha escaneada mais de uma vez: ignore uma delas.'
    : `${mesmoNome ? '<span class="tag ok">mesmo nome</span>' : '<span class="tag ausente">nomes diferentes</span>'} · ${iguais} de ${todos.size} exames iguais nos ${lados.length}. Veja no papel qual está certo.`;
  const sit = { completo: 'completo', incompleto: 'exame faltando', ausente: 'fora do fechamento', suspeito: 'conferir' };
  $('#doisCorpo').innerHTML = lados.map((o, k) => {
    const l = o.laudo, pg = estado.paginasImg[l.pagina];
    const so = [...cods[k]].filter((c) => !cods.every((s) => s.has(c)));
    return `<section class="lado">
      <div class="lado-cab"><b>${esc(l.nome || '(sem nome)')}</b>
        <small>pedido ${esc(l.pedido || '?')} · ${esc(l.data || '')}${l.lote ? ` · lote ${esc(l.lote)}` : ''} · ${l.itens.length} exames${pg ? ` · ${esc(pg.arquivo)} pág. ${pg.pagina}` : ''}</small>
        <span class="tag ${o.situacao}">${sit[o.situacao] || o.situacao}</span>${so.length ? ` <span class="tag duvida" title="${esc(so.map((c) => C.fmtCod(c)).join(', '))}">${so.length} exame(s) só neste</span>` : ''}</div>
      <div class="lado-img"><canvas data-lado="${k}"></canvas></div>
      <div class="lado-acoes">
        <button class="btn mini fantasma" data-dois-papel="${k}">🔍 Folha inteira</button>
        <button class="btn mini fantasma perigo" data-dois-ignorar="${k}" title="Tirar este laudo da conferência (ex.: folha escaneada duas vezes). Dá para desfazer no resumo do protocolo.">Ignorar este (repetido)</button>
      </div></section>`;
  }).join('');
  estado.comparando = lados;
  $('#modalDois').hidden = false; document.body.classList.add('com-modal');
  await Promise.all(lados.map((o, k) => recorteDoLaudo(o.laudo, o, $(`#doisCorpo canvas[data-lado="${k}"]`))));
}
function fecharComparar() { $('#modalDois').hidden = true; if ($('#modalPapel').hidden) document.body.classList.remove('com-modal'); }
$('#modalDois').addEventListener('click', (e) => {
  if (e.target.id === 'modalDois' || e.target.closest('[data-fechar]')) return fecharComparar();
  const pp = e.target.closest('[data-dois-papel]');
  if (pp) { const o = estado.comparando[+pp.dataset.doisPapel]; fecharComparar(); return abrirPapel(o.laudo, o); }
  const ig = e.target.closest('[data-dois-ignorar]');
  if (ig) {
    const o = estado.comparando[+ig.dataset.doisIgnorar], p = estado.protocolo;
    const k = p.laudos.indexOf(o.laudo); if (k < 0) return;
    p.laudos.splice(k, 1); (estado.ignorados ||= []).push(o.laudo); estado.ignoradosPos = { ...(estado.ignoradosPos || {}), [o.laudo.uid]: k };
    fecharComparar(); desenharRevisao(); desenharResumoProtocolo(); conferir();
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modalDois').hidden) fecharComparar(); });
$('#listaResultado').addEventListener('click', (e) => { const b = e.target.closest('[data-comparar]'); if (b) abrirComparar(estado.resultado.resultados[+b.dataset.comparar]); });
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-desfazer-ignorar]'); if (!b) return;
  const l = estado.ignorados.splice(+b.dataset.desfazerIgnorar, 1)[0];
  const pos = estado.ignoradosPos?.[l.uid] ?? estado.protocolo.laudos.length;
  estado.protocolo.laudos.splice(Math.min(pos, estado.protocolo.laudos.length), 0, l);
  desenharRevisao(); desenharResumoProtocolo(); conferir();
});

// ---------- filtros ----------
const FRes = ligarFiltro('filtroRes', () => desenharListaResultado(), 'todos');
const FRev = ligarFiltro('filtroRev', () => estado.protocolo && desenharRevisao(), 'duvida');
const FNom = ligarFiltro('filtroNomes', () => desenharListaNomes(), 'comdif');
$('#bannerUnidade').addEventListener('click', (e) => { const b = e.target.closest('[data-filtro-res]'); if (b) { FRes.set(b.dataset.filtroRes); $('#filtroRes').scrollIntoView({ behavior: 'smooth', block: 'start' }); } });
$('#placar').addEventListener('click', (e) => { const d = e.target.closest('[data-filtro]'); if (d) { FRes.set(d.dataset.filtro); $('#filtroRes').scrollIntoView({ behavior: 'smooth', block: 'start' }); } });
$('#placarNomes').addEventListener('click', (e) => { const d = e.target.closest('[data-filtro]'); if (d) FNom.set(d.dataset.filtro); });


// ---------- Histórico (Dexie / IndexedDB, fica neste computador) ----------
const db = BancoLaudos.abrirBanco();   // esquema em lib/banco.js
BancoLaudos.vigiarMudancas(db);       // avisa o backup automático que algo mudou
estado.vistos = new Map();
db.vistos.toArray().then((ls) => { for (const v of ls) (estado.vistos.get(v.pedido) || estado.vistos.set(v.pedido, new Set()).get(v.pedido)).add(v.code); }).catch(() => {});
async function guardarVistos() {
  const novos = [];
  for (const x of estado.resultado?.resultados || []) {
    if (!x.fechamento) continue;
    for (const i of x.presentes || []) {
      if (!i.fat) continue;
      const set = estado.vistos.get(x.fechamento.pedido) || estado.vistos.set(x.fechamento.pedido, new Set()).get(x.fechamento.pedido);
      if (set.has(i.fat.code)) continue;
      set.add(i.fat.code);
      novos.push({ chave: x.fechamento.pedido + '|' + i.fat.code, pedido: x.fechamento.pedido, code: i.fat.code, lote: x.laudo.lote || '', data: x.laudo.data || '', em: Date.now() });
    }
  }
  if (novos.length) try { await db.vistos.bulkPut(novos); } catch (e) { console.warn('vistos', e.name, e.message); }
}
const chaveConf = (l) => (/^\d{10}$/.test(l.pedido || '') ? 'P' + l.pedido : 'N' + C.norm(l.nome || '')) + '|' + (l.data || '');
estado.conferidos = new Map();
const conferidosProntos = db.conferidos.toArray().then((ls) => { for (const c of ls) estado.conferidos.set(c.chave, c); }).catch(() => {});
// ---------- "Exame de outro faturamento": o laudo é do mês anterior ou do seguinte ----------
const NOMES_MES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
/** os meses vizinhos do faturamento carregado: { anterior: {k: 202610, rotulo: 'Outubro/2026'}, seguinte: {...} } */
function mesesVizinhos() {
  const k = C.chaveCompetencia(estado.fechamento?.competencia); if (!k) return null;
  const m = (k % 100) - 1, a = Math.floor(k / 100);
  const mk = (ano, mes) => { const aa = ano + Math.floor(mes / 12), mm = ((mes % 12) + 12) % 12; return { k: aa * 100 + mm + 1, rotulo: `${NOMES_MES[mm]}/${aa}` }; };
  return { anterior: mk(a, m - 1), seguinte: mk(a, m + 1) };
}
function htmlOutroMes(x, idx) {
  const reg = x.jaConferido;
  if (reg?.outroMes) return ` <span class="outro-mes marcado" title="${reg.outroMesTipo === 'seguinte' ? 'Vai para o faturamento seguinte: fica guardado e é conferido sozinho quando esse fechamento for carregado' : 'É do faturamento anterior: fora das pendências e dos completos'}">📅 faturamento de ${esc(reg.outroMes)} <button class="x" data-outromes="${idx}" data-tipo="" title="Desfazer">✕</button></span>`;
  if (x.situacao === 'completo' && !x.extras?.length) return '';
  const v = mesesVizinhos(); if (!v) return '';
  return ` <span class="outro-mes" title="Exame de outro faturamento: marque o mês. O laudo sai das pendências e fica separado (não entra em Completos).">📅 outro faturamento: <button class="btn mini fantasma" data-outromes="${idx}" data-tipo="anterior">${v.anterior.rotulo}</button><button class="btn mini fantasma" data-outromes="${idx}" data-tipo="seguinte">${v.seguinte.rotulo}</button></span>`;
}
async function marcarOutroMes(x, tipo) {
  const chave = chaveConf(x.laudo), v = mesesVizinhos();
  let reg = estado.conferidos.get(chave);
  if (tipo && v) {
    const m = v[tipo];
    if (!reg) reg = { chave, pedido: x.laudo.pedido || '', nome: x.laudo.nome || '', data: x.laudo.data || '', lote: x.laudo.lote || '', situacao: x.situacao, conferidoEm: Date.now(), porOutroMes: true };
    Object.assign(reg, { outroMes: m.rotulo, outroMesK: m.k, outroMesTipo: tipo });
    estado.conferidos.set(chave, reg); x.jaConferido = reg;
    try { await db.conferidos.put(reg); } catch (e) { console.warn(e); }
  } else if (reg) {
    if (reg.porOutroMes) { estado.conferidos.delete(chave); x.jaConferido = null; try { await db.conferidos.delete(chave); } catch (e) { console.warn(e); } }
    else { delete reg.outroMes; delete reg.outroMesK; delete reg.outroMesTipo; try { await db.conferidos.put(reg); } catch (e) { console.warn(e); } }
  }
  desenharResultado(); agendarSalvarHistorico();
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-outromes]'); if (!b) return;
  const x = estado.resultado?.resultados[+b.dataset.outromes]; if (x) marcarOutroMes(x, b.dataset.tipo || null);
});
function marcarConferidos() {
  for (const x of estado.resultado?.resultados || []) x.jaConferido = estado.conferidos.get(chaveConf(x.laudo)) || null;
}
async function alternarConferido(x, sim) {
  const chave = chaveConf(x.laudo);
  if (sim) {
    const reg = { chave, pedido: x.laudo.pedido || '', nome: x.laudo.nome || '', data: x.laudo.data || '', lote: x.laudo.lote || '', situacao: x.situacao, conferidoEm: Date.now() };
    estado.conferidos.set(chave, reg); x.jaConferido = reg;
    try { await db.conferidos.put(reg); } catch (e) { console.warn(e); }
  } else {
    estado.conferidos.delete(chave); x.jaConferido = null;
    try { await db.conferidos.delete(chave); } catch (e) { console.warn(e); }
  }
  desenharResultado();
}
document.addEventListener('change', (e) => {
  const c = e.target.closest('[data-conferido]'); if (!c) return;
  const x = estado.resultado?.resultados[+c.dataset.conferido]; if (x) alternarConferido(x, c.checked);
});
const hist = { vista: 'pacientes', limite: 200, salvarTimer: null, conferencias: [], laudos: [] };
const ROT_SIT = { completo: 'completo', incompleto: 'exame faltando', ausente: 'fora do fechamento', suspeito: 'pessoa errada?' };
const fmtData = (t) => new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Salva (ou atualiza) a conferência atual. Chamado sozinho depois de cada conferência. */
function agendarSalvarHistorico() {
  clearTimeout(hist.salvarTimer);
  hist.salvarTimer = setTimeout(() => salvarHistorico().catch((e) => console.error('histórico', e)), 1200);
}
async function salvarHistorico() {
  const r = estado.resultado, p = estado.protocolo, f = estado.fechamento;
  if (!r || !p || !f) return;
  const agora = Date.now();
  const nomes = new Map((estado.nomes || []).map((x) => [x.laudo, x.situacao]));
  const unNome = Object.fromEntries([...(p.unidadesColeta || []), ...(f.unidades || [])].map((u) => [u.codigo, u.nome]));
  const conf = {
    criadoEm: agora, atualizadoEm: agora,
    lotes: [...new Set(p.laudos.map((l) => l.lote).filter(Boolean))].length ? [...new Set(p.laudos.map((l) => l.lote).filter(Boolean))] : [p.lote].filter(Boolean),
    unidades: (p.unidadesColeta || []).map((u) => u.codigo), unidadesNomes: unNome,
    competencia: f.competencia || '',
    arquivos: { fechamento: estado.fechamentos.map((x) => x.arquivo), protocolo: estado.protocoloArquivos.map((x) => x.arquivo) },
    resumo: {
      laudos: r.resultados.length,
      completos: r.resultados.filter((x) => x.situacao === 'completo' && !x.extras?.length).length,
      incompletos: r.resultados.filter((x) => x.situacao === 'incompleto').length,
      ausentes: r.resultados.filter((x) => x.situacao === 'ausente').length,
      suspeitos: r.resultados.filter((x) => x.situacao === 'suspeito').length,
      amais: r.resultados.filter((x) => x.extras?.length).length,
      exFaltando: r.resultados.reduce((s, x) => s + x.faltando.length, 0),
      nomesDif: (estado.nomes || []).filter((x) => x.situacao === 'divergente' || x.situacao === 'diferenca').length,
    },
    totalLaudosProtocolo: p.totalLaudos || null, nota: '',
  };
  await db.transaction('rw', db.conferencias, db.laudos, async () => {
    let anteriores = new Map();
    if (estado.histId && await db.conferencias.get(estado.histId)) {
      const velha = await db.conferencias.get(estado.histId);
      conf.criadoEm = velha.criadoEm; conf.nota = velha.nota || '';
      // mantém o "resolvido" que o usuário já marcou nesta conferência
      for (const l of await db.laudos.where('conferenciaId').equals(estado.histId).toArray()) { anteriores.set(l.pedido + '|' + l.nome, l); if (l.uid) anteriores.set(l.uid, l); }
      await db.laudos.where('conferenciaId').equals(estado.histId).delete();
      await db.conferencias.update(estado.histId, conf);
    } else {
      estado.histId = await db.conferencias.add(conf);
    }
    const linhas = r.resultados.map((x) => {
      const l = x.laudo, chave = (l.pedido || '') + '|' + (l.nome || ''), ant = anteriores.get(l.uid) || anteriores.get(chave);
      return {
        conferenciaId: estado.histId, criadoEm: conf.criadoEm,
        pedido: l.pedido || '', pedidoLido: l.pedidoOcr || '', pedidoFechamento: x.fechamento?.pedido || '',
        nome: l.nome || '', nomeFechamento: x.fechamento?.nome || '', dn: x.fechamento?.dn || '',
        data: l.data || '', lote: l.lote || '', unidade: l.unidade || x.fechamento?.unidade || '',
        situacao: x.situacao, temAMais: x.extras?.length ? 1 : 0, nExames: l.itens.length,
        faltando: [...x.faltando.map((i) => ({ code: i.code || '', desc: i.desc || '' })),
          ...(x.qtdDif || []).filter((q) => q.laudo > q.faturado && !q.incerta).map((q) => ({ code: q.code, desc: `${q.desc} (quantidade: laudo ${q.laudo}, faturado ${q.faturado})` }))],
        extras: (x.extras || []).map((e) => ({ code: e.code, desc: e.desc, valor: e.valor || '' })),
        alerta: x.alerta ? { tipo: x.alerta.tipo, motivo: x.alerta.motivo } : null,
        nomeSituacao: nomes.get(l) || '',
        resolvido: x.jaConferido?.outroMesTipo === 'anterior' ? 1 : ant?.outroMesTipo === 'anterior' ? 0 : ant?.resolvido || 0, resolvidoEm: x.jaConferido?.outroMesTipo === 'anterior' ? (ant?.resolvidoEm || Date.now()) : ant?.outroMesTipo === 'anterior' ? null : ant?.resolvidoEm || null, nota: l.obs != null ? l.obs : ant?.nota || '',
        outroMes: x.jaConferido?.outroMes || '', outroMesTipo: x.jaConferido?.outroMesTipo || '',
        uid: l.uid || '', corrigido: l.manual ? 1 : 0, exames: l.itens.map((i) => i.code).filter(Boolean),
        // os exames do laudo como estão no papel (ordem, quantidade) e se estão no fechamento — para conferir depois
        itens: l.itens.filter((i) => i.code).map((i) => ({ code: i.code, desc: i.desc || '', qtd: i.qtd || 1, fat: x.presentes?.some((p) => p.code === i.code && p.fat) ? 1 : 0 })),
        temRecorte: estado.paginasImg[l.pagina]?.jpeg && (x.situacao !== 'completo' || x.extras?.length) ? 1 : 0,
        aguardando: x.aguardandoFat || x.jaConferido?.outroMesTipo === 'seguinte' ? 1 : 0,
        // a parte do FATURAMENTO deste pedido (como estava no fechamento), para comparar depois no Histórico
        fatItens: (x.fechamento?.itens || []).map((i) => ({ code: i.code, desc: i.desc || '', qtd: i.qtd || 1, valor: i.valor || '' })),
        competencia: x.fechamento ? (x.fechamento.itens?.[0]?.anterior || f.competencia || '') : '',
      };
    });
    await db.laudos.bulkAdd(linhas);
  });
  await guardarVistos(); // fora da transação do histórico (outra tabela)
  guardarRecortes().catch((e) => console.warn('recortes', e));
  $('#histSalvo') && ($('#histSalvo').textContent = `✓ salvo no histórico às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`);
  await carregarHistorico();
}

/** guarda a imagem do laudo (só das pendências) para o "🔍 papel" do Histórico funcionar depois, sem o scan.
 *  Cinza, até 1100 px de largura, JPEG ~40 KB por laudo. */
async function guardarRecortes() {
  const r = estado.resultado, id = estado.histId; if (!r || !id) return;
  const bmps = new Map();
  for (const x of r.resultados) {
    const l = x.laudo; if (!(x.situacao !== 'completo' || x.extras?.length) || !l.uid) continue;
    const pg = estado.paginasImg[l.pagina]; if (!pg?.jpeg) continue;
    const chave = `${id}|${l.uid}`;
    if (await db.recortes.get(chave)) continue;
    const loc = localizarLaudo(pg, l, x); if (!loc) continue;
    if (!bmps.has(l.pagina)) bmps.set(l.pagina, await createImageBitmap(pg.jpeg));
    const bmp = bmps.get(l.pagina), W = bmp.width, H = bmp.height;
    const y0 = Math.max(0, loc.y0 - 0.012), y1 = Math.min(1, loc.y1 + 0.012);
    const esc_ = Math.min(1, 1100 / W), cw = Math.round(W * esc_), ch = Math.round((y1 - y0) * H * esc_);
    const cv = new OffscreenCanvas(cw, ch), ctx = cv.getContext('2d');
    ctx.filter = 'grayscale(1)';
    ctx.drawImage(bmp, 0, Math.round(y0 * H), W, Math.round((y1 - y0) * H), 0, 0, cw, ch);
    const blob = await cv.convertToBlob({ type: 'image/jpeg', quality: 0.6 });
    await db.recortes.put({ chave, conferenciaId: id, blob });
  }
  for (const b of bmps.values()) b.close?.();
}

async function carregarHistorico() {
  await conferidosProntos;   // para mostrar quem já está marcado "Conferido"
  hist.conferencias = await db.conferencias.orderBy('criadoEm').reverse().toArray();
  hist.laudos = await db.laudos.toArray();
  // filtros de lote/unidade com o que existe no histórico
  const lotes = [...new Set(hist.laudos.map((l) => l.lote).filter(Boolean))].sort().reverse();
  const uns = new Map(); for (const c of hist.conferencias) for (const [k, v] of Object.entries(c.unidadesNomes || {})) if (c.unidades.includes(k) || hist.laudos.some((l) => l.unidade === k)) uns.set(k, v);
  const sl = $('#histLote'), su = $('#histUnidade'), vl = sl.value, vu = su.value;
  sl.innerHTML = '<option value="">Todos os lotes</option>' + lotes.map((x) => `<option value="${esc(x)}">Lote ${esc(x)}</option>`).join(''); sl.value = lotes.includes(vl) ? vl : '';
  const usadas = [...new Set(hist.laudos.map((l) => l.unidade).filter(Boolean))].sort();
  su.innerHTML = '<option value="">Todas as unidades</option>' + usadas.map((k) => `<option value="${esc(k)}">${esc(k)}${uns.get(k) ? ' - ' + esc(uns.get(k)) : ''}</option>`).join(''); su.value = usadas.includes(vu) ? vu : '';
  const abertas = hist.laudos.filter(pendente).length;
  $('#contHist').hidden = !abertas; $('#contHist').textContent = abertas;
  desenharHistorico();
}
const pendente = (l) => !l.resolvido && !l.aguardando && (l.situacao !== 'completo' || l.temAMais);

function filtrosHistorico() {
  const de = $('#histDe').value ? new Date($('#histDe').value + 'T00:00:00').getTime() : -Infinity;
  const ate = $('#histAte').value ? new Date($('#histAte').value + 'T23:59:59').getTime() : Infinity;
  return { de, ate, lote: $('#histLote').value, un: $('#histUnidade').value, q: FHist.q, chip: FHist.chip };
}
const passaChipHist = (l, chip) => chip === 'todos' || (chip === 'pendentes' ? pendente(l) : chip === 'resolvidos' ? !!l.resolvido
  : chip === 'aguardando' ? !!l.aguardando && !l.resolvido
  : chip === 'amais' ? !!l.temAMais : chip === 'completo' ? l.situacao === 'completo' && !l.temAMais : l.situacao === chip && !(chip === 'ausente' && l.aguardando));

/** Histórico dos laudos marcados "Conferido" (com data), com busca e desmarcar. */
function desenharConferidos(F) {
  const de = F.de, ate = F.ate;
  const lista = [...estado.conferidos.values()]
    .filter((c) => c.conferidoEm >= de && c.conferidoEm <= ate && (!F.lote || c.lote === F.lote) && casaBusca(F.q, [c.nome, c.pedido, c.data, c.lote]))
    .sort((a, b) => b.conferidoEm - a.conferidoEm || a.nome.localeCompare(b.nome));
  FHist.mostrando(Math.min(lista.length, hist.limite), lista.length);
  const porDia = {};
  for (const c of lista.slice(0, hist.limite)) (porDia[new Date(c.conferidoEm).toLocaleDateString('pt-BR')] ||= []).push(c);
  $('#listaHist').innerHTML = Object.entries(porDia).map(([dia, cs]) => `<h3 class="dia-conf">Conferidos em ${dia} <small>${cs.length} laudo(s)</small></h3>` + cs.map((c) => `
    <div class="hrow s-completo clicavel" data-conferido-ver="${esc(c.chave)}" title="Clique para ver os exames deste laudo">
      <div class="hrow-cab"><span class="tag ok">✔ conferido</span><span class="nome">${esc(c.nome || '(sem nome)')}</span>
        <span class="meta">pedido <code>${esc(c.pedido || '?')}</code> · ${esc(c.data)}${c.lote ? ` · lote <code>${esc(c.lote)}</code>` : ''} · marcado ${fmtData(c.conferidoEm)}${c.situacao ? ` · estava "${esc(ROT_SIT[c.situacao] || c.situacao)}"` : ''}</span>
        <span class="hrow-marcas"><button class="btn mini fantasma" data-conf-ver-btn title="Ver os exames do laudo e do faturamento">👁 exames</button><button class="btn mini fantasma" data-desconferir="${esc(c.chave)}" title="Tirar a marca: o laudo volta a aparecer na conferência">desmarcar</button></span></div>
    </div>`).join('')).join('') || '<div class="vazio">Nenhum laudo marcado como conferido neste período. Marque a caixinha "Conferido" nos laudos da aba Conferência.</div>';
  $('#histMais').innerHTML = lista.length > hist.limite ? `<button class="btn fantasma" id="btnHistMais">Mostrar mais</button>` : '';
}
// ---------- Histórico: conferir de novo com o fechamento carregado (ex.: o do mês seguinte) ----------
/** acha o pedido do fechamento para uma linha do histórico: pelo nº (lido ou do fechamento) ou pelo nome */
function pedidoNoFechamento(l, F) {
  if (l.pedido && F.pedidos[l.pedido]) return F.pedidos[l.pedido];
  if (l.pedidoFechamento && F.pedidos[l.pedidoFechamento]) return F.pedidos[l.pedidoFechamento];
  if (!l.nome) return null;
  const nomeL = C.limparNome(l.nome) || l.nome;
  const cands = Object.values(F.pedidos).filter((p) => C.simNome(nomeL, p.nome) >= 0.9);
  if (cands.length === 1) return cands[0];
  // mesmo nome em mais de um pedido: o de data igual, ou o que tem mais exames em comum
  const mesmaData = cands.filter((p) => p.data === l.data); if (mesmaData.length === 1) return mesmaData[0];
  const codes = new Set((l.itens || []).map((i) => i.code));
  return cands.sort((a, b) => b.itens.filter((i) => codes.has(i.code)).length - a.itens.filter((i) => codes.has(i.code)).length)[0] || null;
}
/** compara a linha do histórico com o fechamento e atualiza (não salva) — devolve true se mudou */
function reconferirLinha(l, F) {
  const p = pedidoNoFechamento(l, F); if (!p || !l.itens?.length) return false;
  const fat = new Set(p.itens.map((i) => i.code)), lau = new Set(l.itens.map((i) => i.code));
  const falta = l.itens.filter((i) => !fat.has(i.code)), extras = p.itens.filter((i) => !lau.has(i.code));
  const comp = p.itens.find((i) => i.anterior)?.anterior || F.competencia || 'fechamento carregado';
  Object.assign(l, {
    situacao: falta.length ? 'incompleto' : 'completo', aguardando: 0, temAMais: extras.length ? 1 : 0,
    faltando: falta.map((i) => ({ code: i.code, desc: i.desc })), extras: extras.map((e) => ({ code: e.code, desc: e.desc, valor: e.valor || '' })),
    itens: l.itens.map((i) => ({ ...i, fat: fat.has(i.code) ? 1 : 0 })),
    pedidoFechamento: p.pedido, nomeFechamento: p.nome, fatItens: p.itens.map((i) => ({ code: i.code, desc: i.desc || '', qtd: i.qtd || 1, valor: i.valor || '' })),
    competencia: comp, reconferido: `${comp} (${new Date().toLocaleDateString('pt-BR')})`,
  });
  if (!falta.length && !extras.length && !l.resolvido) { l.resolvido = 1; l.resolvidoEm = Date.now(); l.nota = `✔ faturado em ${comp}${l.nota ? ' · ' + l.nota : ''}`; }
  return true;
}
$('#btnHistReconferir').addEventListener('click', async (e) => {
  const F = estado.fechamento; if (!F) { alert('Carregue o fechamento primeiro (aba Conferência).'); return; }
  const alvo = hist.laudos.filter((l) => !l.resolvido && (l.aguardando || pendente(l)));
  if (!alvo.length) { alert('Nenhuma pendência ou laudo aguardando faturamento no Histórico.'); return; }
  const b = e.currentTarget, txt = b.textContent; b.disabled = true; b.textContent = '🔄 Conferindo…';
  const mud = alvo.filter((l) => reconferirLinha(l, F));
  try { await db.laudos.bulkPut(mud); } catch (er) { console.warn(er); }
  b.disabled = false; b.textContent = txt;
  const ok = mud.filter((l) => l.resolvido).length;
  desenharHistorico();
  alert(`Conferi ${alvo.length} laudo(s) do Histórico com o fechamento ${F.competencia || 'carregado'}:\n• ${mud.length} encontrado(s) nele\n• ${ok} completo(s) → marcados como resolvidos ("faturado em …")\n• ${mud.length - ok} ainda com diferença (ficam nas pendências)\n• ${alvo.length - mud.length} não estão neste fechamento`);
});

// ---------- Histórico: corrigir pedido, nome e exames (mesmo editor da tela de conferência) ----------
const descHist = (l, code) => (l.itens || []).find((i) => i.code === code)?.desc || (l.fatItens || []).find((i) => i.code === code)?.desc || [...(catalogoAtual().mapa.get(code) || [])][0] || '';
function linhaEdHist(l, i, n, falta) {
  const qf = (l.fatItens || []).filter((f) => f.code === i.code).reduce((s_, f) => s_ + (f.qtd || 1), 0);
  return `<div class="ed-item${falta.has(i.code) ? ' falta' : ''}">
      <span class="n-item" title="Ordem no papel">${n + 1}</span><input class="campo qtd${(i.qtd || 1) !== 1 ? ' diferente' : ''}" data-ed-qtd value="${i.qtd || 1}" inputmode="numeric" maxlength="1" title="Quantidade (coluna Qtde do papel)${qf && qf !== (i.qtd || 1) ? ` — faturado: ${qf}` : ''}"><input class="campo cod ${!i.code || C.codigoValido(i.code) ? '' : 'invalido'}" data-ed-cod value="${esc(/^\d{10}$/.test(i.code) ? C.fmtCod(i.code) : i.code || '')}" placeholder="02.02.01.047-3">
      <span class="desc">${esc(i.code ? i.desc || descHist(l, i.code) : '')}</span>${falta.has(i.code) ? '<span class="tag ausente">falta no faturamento</span>' : ''}
      <button class="x" data-ed-rem title="Tirar este exame do laudo">×</button></div>`;
}
function htmlEditorHist(l) {
  const falta = new Set((l.faltando || []).map((i) => i.code).filter(Boolean));
  const naLista = new Set((l.itens || []).map((i) => i.code));
  const doFat = (l.fatItens || []).filter((i) => !naLista.has(i.code));
  return `<div class="editor hist-ed" data-hed="${l.id}">
    <div class="ed-grid">
      <label>Nome do paciente<input class="campo" name="nome" value="${esc(l.nome || '')}"></label>
      <label>Pedido<input class="campo cod" name="pedido" value="${esc(l.pedido || '')}" inputmode="numeric" maxlength="12"></label>
      <label>Data<input class="campo" name="data" value="${esc(l.data || '')}" placeholder="dd/mm/aaaa" maxlength="10"></label>
      <label>Lote<input class="campo cod" name="lote" value="${esc(l.lote || '')}" inputmode="numeric" maxlength="8"></label>
    </div>
    <div class="ed-itens"><b>Exames do laudo</b> <small>(o que está no papel — corrija o código ou tire o que não é deste paciente)</small>
      <div class="ed-lista">${(l.itens || []).map((i, n) => linhaEdHist(l, i, n, falta)).join('')}</div>
      <button class="btn mini fantasma" data-hed-add>+ exame</button>
      ${doFat.length ? `<div class="ed-fat"><small>Faturados neste pedido que não estão no laudo — clique se estiver no papel e o OCR não leu:</small>
        ${doFat.map((i) => `<button class="btn mini fantasma" data-hed-addfat="${esc(i.code)}" title="Adicionar ao laudo">+ ${esc(/^\d{10}$/.test(i.code) ? C.fmtCod(i.code) : i.code)} ${esc((i.desc || '').slice(0, 40))}</button>`).join('')}</div>` : ''}
    </div>
    <label class="ed-obs">Observação<textarea class="campo" name="obs" rows="2" placeholder="ex.: exame cobrado no mês seguinte, pedido conferido no papel…">${esc(l.nota || '')}</textarea></label>
    <div class="ed-acoes"><button class="btn" data-hed-salvar="${l.id}">${estado.fechamento ? 'Salvar e conferir de novo' : 'Salvar'}</button><button class="btn fantasma" data-hist-corrigir="${l.id}">Cancelar</button>
      ${estado.fechamento ? '' : '<small>Sem fechamento carregado: salva a correção; a conferência é refeita quando você carregar o fechamento e usar 🔄.</small>'}</div>
  </div>`;
}
async function salvarEdicaoHist(ed) {
  const l = hist.laudos.find((h) => h.id === +ed.dataset.hed); if (!l) return;
  const val = (n) => (ed.querySelector(`[name=${n}]`)?.value ?? '').trim();
  const velhos = new Map((l.itens || []).map((i) => [i.code, i]));
  const itens = [...ed.querySelectorAll('.ed-item')].map((d) => {
    const code = d.querySelector('[data-ed-cod]').value.replace(/\D/g, '');
    const qtd = Math.min(9, Math.max(1, +String(d.querySelector('[data-ed-qtd]')?.value || 1).replace(/\D/g, '') || 1));
    return code ? { code, desc: velhos.get(code)?.desc || descHist(l, code), qtd, fat: velhos.get(code)?.fat || 0 } : null;
  }).filter(Boolean);
  const invalidos = itens.filter((i) => !C.codigoValido(i.code));
  if (invalidos.length && !confirm(`${invalidos.length} código(s) com dígito verificador inválido. Salvar assim mesmo?`)) return;
  Object.assign(l, { nome: val('nome').toUpperCase(), pedido: val('pedido').replace(/\D/g, ''), data: val('data'), lote: val('lote').replace(/\D/g, '') || l.lote, nota: val('obs'),
    itens, exames: itens.map((i) => i.code), nExames: itens.length, corrigido: 1 });
  if (estado.fechamento) reconferirLinha(l, estado.fechamento);
  try { await db.laudos.put(l); } catch (er) { console.warn(er); }
  desenharHistorico();
}
document.addEventListener('click', async (e) => {
  const bc = e.target.closest('[data-hist-corrigir]');
  if (bc) {
    const l = hist.laudos.find((h) => h.id === +bc.dataset.histCorrigir), box = $(`#hed-${bc.dataset.histCorrigir}`); if (!l || !box) return;
    if (!box.hidden) { box.hidden = true; box.innerHTML = ''; return; }
    box.innerHTML = htmlEditorHist(l); box.hidden = false; box.querySelector('[name=nome]')?.focus(); return;
  }
  const ed = e.target.closest('.hist-ed'); if (!ed) return;
  const l = hist.laudos.find((h) => h.id === +ed.dataset.hed); if (!l) return;
  const novaLinha = (code) => {
    const n = ed.querySelectorAll('.ed-item').length, tmp = document.createElement('div');
    tmp.innerHTML = linhaEdHist(l, { code, qtd: 1, desc: code ? descHist(l, code) : '' }, n, new Set());
    const div = tmp.firstElementChild; ed.querySelector('.ed-lista').append(div); return div;
  };
  if (e.target.closest('[data-hed-add]')) return novaLinha('').querySelector('[data-ed-cod]').focus();
  const af = e.target.closest('[data-hed-addfat]');
  if (af) { novaLinha(af.dataset.hedAddfat); af.remove(); return; }
  if (e.target.closest('[data-ed-rem]')) { e.target.closest('.ed-item').remove(); ed.querySelectorAll('.ed-item .n-item').forEach((s_, k) => { s_.textContent = k + 1; }); return; }
  if (e.target.closest('[data-hed-salvar]')) return salvarEdicaoHist(ed);
});
document.addEventListener('input', (e) => {
  const ed = e.target.closest('.hist-ed'); if (!ed) return;
  const l = hist.laudos.find((h) => h.id === +ed.dataset.hed);
  const inp = e.target.closest('[data-ed-cod]');
  if (inp) {
    const dig = inp.value.replace(/\D/g, '');
    inp.classList.toggle('invalido', dig.length >= 8 && !C.codigoValido(dig));
    inp.parentElement.querySelector('.desc').textContent = dig.length >= 8 ? (l && descHist(l, dig)) || (C.codigoValido(dig) ? '(exame fora do catálogo)' : '') : '';
  }
  const q = e.target.closest('[data-ed-qtd]'); if (q) q.classList.toggle('diferente', q.value !== '1');
});
document.addEventListener('keydown', (e) => {
  const ed = e.target.closest?.('.hist-ed'); if (!ed) return;
  if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); salvarEdicaoHist(ed); }
  if (e.key === 'Escape') { const box = ed.parentElement; box.hidden = true; box.innerHTML = ''; }
});

/** as duas colunas: exames do laudo (papel) × exames do faturamento */
function htmlExamesHist(l) {
  const noLaudo = new Set((l.itens || []).map((i) => i.code)), fat = l.fatItens || [];
  return `<div class="hex-cols"><div><h4>📄 No laudo (papel)</h4><ol>${l.itens.map((i) => `<li class="${i.fat ? 'ok' : 'falta'}"><span class="q" title="quantidade">${i.qtd}×</span> <code>${esc(C.fmtCod(i.code))}</code> ${esc(i.desc)} ${!fat.length ? '' : i.fat ? '<span class="tag ok">faturado</span>' : '<span class="tag ausente">falta no faturamento</span>'}</li>`).join('')}</ol></div>
      <div><h4>🧾 No faturamento${l.competencia ? ` (${esc(l.competencia)})` : ''}${l.pedidoFechamento ? ` · pedido ${esc(l.pedidoFechamento)}` : ''}</h4>${fat.length ? `<ol>${fat.map((i) => `<li class="${noLaudo.has(i.code) ? 'ok' : 'amais'}"><span class="q">${i.qtd}×</span> <code>${esc(C.fmtCod(i.code))}</code> ${esc(i.desc)}${i.valor ? ` · R$ ${esc(i.valor)}` : ''} ${noLaudo.has(i.code) ? '' : '<span class="tag amais">sem laudo</span>'}</li>`).join('')}</ol>` : `<p class="mut">${l.aguardando ? 'Ainda não faturado (aguardando o próximo fechamento).' : 'Não estava no fechamento.'}${estado.fechamento ? ' Use "🔄 Conferir com o fechamento carregado" no topo do Histórico.' : ''}</p>`}</div></div>`;
}
// Histórico: abrir a lista de exames do laudo e a imagem guardada dele
document.addEventListener('click', async (e) => {
  const bx = e.target.closest('[data-hist-exames]');
  if (bx) {
    const l = hist.laudos.find((h) => h.id === +bx.dataset.histExames), box = $(`#hex-${bx.dataset.histExames}`); if (!l || !box) return;
    if (!box.hidden) { box.hidden = true; bx.textContent = `▸ Exames do laudo (${l.itens.length})`; return; }
    box.innerHTML = htmlExamesHist(l);
    box.hidden = false; bx.textContent = `▾ Exames do laudo (${l.itens.length})`;
    return;
  }
  const bp = e.target.closest('[data-hist-papel]');
  if (bp) {
    const l = hist.laudos.find((h) => h.id === +bp.dataset.histPapel); if (!l) return;
    const rec = await db.recortes.get(`${l.conferenciaId}|${l.uid}`);
    if (!rec) { alert('A imagem deste laudo não foi guardada.'); return; }
    let dlg = $('#dlgRecorte');
    if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'dlgRecorte'; dlg.className = 'dlg-recorte'; document.body.appendChild(dlg); dlg.addEventListener('click', (ev) => { if (ev.target === dlg || ev.target.closest('[data-fechar]')) dlg.close(); }); }
    const url = URL.createObjectURL(rec.blob);
    dlg.innerHTML = `<div class="dlg-cab"><b>${esc(l.nome || '(sem nome)')}</b> <span class="meta">pedido ${esc(l.pedido || '?')} · ${esc(l.data)} · lote ${esc(l.lote || '?')} · ${l.itens?.length || l.nExames} exame(s)</span><button class="btn mini" data-fechar>✕ fechar</button></div><img src="${url}" alt="laudo no papel">`;
    dlg.querySelector('img').onload = () => URL.revokeObjectURL(url);
    dlg.showModal();
  }
});
// Conferidos: clicar na linha abre um modal com os exames (laudo × faturamento) e a folha, se guardada
async function abrirExamesConferido(chave) {
  const c = estado.conferidos.get(chave);
  if (!hist.laudos.length) hist.laudos = await db.laudos.toArray();
  let ls = hist.laudos.filter((h) => chaveConf(h) === chave);
  if (!ls.length && c) ls = hist.laudos.filter((h) => (c.pedido && (h.pedido === c.pedido || h.pedidoFechamento === c.pedido)) || (C.simNome(h.nome || '', c.nome || '') >= 0.9 && h.data === c.data));
  const l = ls.sort((a, b) => (b.criadoEm || b.id) - (a.criadoEm || a.id))[0];
  let dlg = $('#dlgExames');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'dlgExames'; dlg.className = 'dlg-recorte dlg-exames'; document.body.appendChild(dlg); dlg.addEventListener('click', (ev) => { if (ev.target === dlg || ev.target.closest('[data-fechar]')) dlg.close(); }); }
  const cab = (x) => `<div class="dlg-cab"><b>${esc(x.nome || '(sem nome)')}</b> <span class="meta">pedido ${esc(x.pedido || '?')} · ${esc(x.data || '')}${x.lote ? ` · lote ${esc(x.lote)}` : ''}${c ? ` · conferido ${fmtData(c.conferidoEm)}` : ''}</span><button class="btn mini" data-fechar>✕ fechar</button></div>`;
  if (!l) { dlg.innerHTML = cab(c || {}) + '<p class="dlg-vazio">Os exames deste laudo não estão no Histórico (a conferência em que ele foi marcado não foi salva). Carregue o protocolo de novo na aba Conferência para ver.</p>'; dlg.showModal(); return; }
  const rec = await db.recortes.get(`${l.conferenciaId}|${l.uid}`).catch(() => null);
  const url = rec ? URL.createObjectURL(rec.blob) : '';
  dlg.innerHTML = cab(l) + `<div class="dlg-corpo">${l.situacao ? `<p class="meta">Situação na conferência: <b>${esc(l.aguardando ? 'aguardando faturamento' : ROT_SIT[l.situacao] || l.situacao)}</b>${l.competencia ? ` · faturamento ${esc(l.competencia)}` : ''}${l.nota ? ` · obs.: ${esc(l.nota)}` : ''}</p>` : ''}${htmlExamesHist(l)}
    ${url ? `<h4 class="dlg-sub">📄 A folha, como estava no scan</h4><img src="${url}" alt="laudo no papel">` : '<p class="meta">(sem imagem da folha guardada para este laudo)</p>'}</div>`;
  if (url) dlg.querySelector('img').onload = () => URL.revokeObjectURL(url);
  dlg.showModal();
}
document.addEventListener('click', (e) => {
  const r = e.target.closest('[data-conferido-ver]'); if (!r || e.target.closest('[data-desconferir]')) return;
  abrirExamesConferido(r.dataset.conferidoVer);
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-desconferir]'); if (!b) return;
  const chave = b.dataset.desconferir;
  estado.conferidos.delete(chave);
  try { await db.conferidos.delete(chave); } catch {}
  if (estado.resultado) { marcarConferidos(); desenharResultado(); }
  desenharHistorico();
});
/** marca/desmarca "Conferido" a partir de uma linha do Histórico (o mesmo da tela de conferência) */
async function conferidoHist(l, sim) {
  const chave = chaveConf(l);
  if (sim) {
    if (estado.conferidos.has(chave)) return;
    const reg = { chave, pedido: l.pedido || '', nome: l.nome || '', data: l.data || '', lote: l.lote || '', situacao: l.situacao, conferidoEm: Date.now() };
    estado.conferidos.set(chave, reg);
    try { await db.conferidos.put(reg); } catch (e) { console.warn(e); }
  } else {
    estado.conferidos.delete(chave);
    try { await db.conferidos.delete(chave); } catch (e) { console.warn(e); }
  }
  if (estado.resultado) { marcarConferidos(); desenharResultado(); }
}
function desenharHistorico() {
  $('#btnHistReconferir').hidden = !estado.fechamento;
  if (estado.fechamento) $('#btnHistReconferir').textContent = `🔄 Conferir com o fechamento carregado${estado.fechamento.competencia ? ' (' + estado.fechamento.competencia + ')' : ''}`;
  const F = filtrosHistorico();
  const base = hist.laudos.filter((l) => l.criadoEm >= F.de && l.criadoEm <= F.ate && (!F.lote || l.lote === F.lote) && (!F.un || l.unidade === F.un)
    && casaBusca(F.q, [l.nome, l.nomeFechamento, l.pedido, l.pedidoFechamento, l.lote, l.dn, ...l.faltando.flatMap((i) => [i.code, C.fmtCod(i.code), i.desc]), ...l.extras.flatMap((e) => [e.code, e.desc])]));
  const cont = {}; for (const k of ['pendentes', 'incompleto', 'ausente', 'aguardando', 'suspeito', 'amais', 'resolvidos', 'completo', 'todos']) cont[k] = base.filter((l) => passaChipHist(l, k)).length;
  FHist.contar(cont);
  const vezes = {}; for (const l of hist.laudos) if (l.pedido) vezes[l.pedido] = (vezes[l.pedido] || 0) + 1;
  if (!hist.laudos.length && hist.vista !== 'conferidos') { $('#listaHist').innerHTML = '<div class="vazio">Nenhuma conferência salva ainda. Elas são salvas sozinhas depois de cada conferência.</div>'; $('#histMais').innerHTML = ''; FHist.mostrando(0, 0); return; }

  const chipsH = document.querySelector('#filtroHist .chips'); if (chipsH) chipsH.hidden = hist.vista === 'conferidos'; // chips de situação não valem para os conferidos
  if (hist.vista === 'conferidos') return desenharConferidos(F);
  if (hist.vista === 'pacientes') {
    const lista = base.filter((l) => passaChipHist(l, F.chip)).sort((a, b) => b.criadoEm - a.criadoEm || a.nome.localeCompare(b.nome));
    FHist.mostrando(Math.min(lista.length, hist.limite), lista.length);
    $('#listaHist').innerHTML = lista.slice(0, hist.limite).map((l) => {
      const sit = l.situacao === 'completo' && l.temAMais ? 'amais' : l.situacao;
      return `<div class="hrow ${l.resolvido ? 'resolvido' : ''} s-${sit}" data-id="${l.id}">
        <div class="hrow-cab">
          <span class="tag ${l.aguardando ? 'aguardando' : l.situacao}">${l.aguardando ? '⏳ aguardando faturamento' : ROT_SIT[l.situacao] || l.situacao}</span>${l.outroMes ? ` <span class="tag outromes" title="Marcado como exame de outro faturamento">📅 ${l.outroMesTipo === 'seguinte' ? 'vai para' : 'faturamento de'} ${esc(l.outroMes)}</span>` : ''}${l.reconferido ? ` <span class="tag info" title="Conferido de novo pelo Histórico com o fechamento ${esc(l.reconferido)}">🔄 ${esc(l.reconferido)}</span>` : ''}${l.temAMais ? ' <span class="tag amais">faturado sem laudo</span>' : ''}${l.corrigido ? ' <span class="tag info">✏️ corrigido à mão</span>' : ''}${l.alerta && l.situacao !== 'suspeito' ? ` <span class="tag info" title="${esc(l.alerta.motivo)}">${l.alerta.tipo === 'corrigido' ? 'pedido corrigido' : 'aviso'}</span>` : ''}
          <span class="nome">${esc(l.nome || '(sem nome)')}</span>
          <span class="meta">pedido <code>${esc(l.pedido || '?')}</code>${l.pedidoFechamento && l.pedidoFechamento !== l.pedido ? ` → <code>${esc(l.pedidoFechamento)}</code>` : ''} · ${esc(l.data)}${l.lote ? ` · lote <code>${esc(l.lote)}</code>` : ''}${l.unidade ? ` · un. ${esc(l.unidade)}` : ''} · conferido ${fmtData(l.criadoEm)}${vezes[l.pedido] > 1 ? ` · <b>${vezes[l.pedido]}× no histórico</b>` : ''}</span>
          <span class="hrow-marcas">${(() => { const cf = estado.conferidos.get(chaveConf(l)); return `<label class="chk-conf${cf ? ' feito' : ''}" title="Marque quando já tiver conferido este paciente. Ele some da lista e dos avisos quando este scan for carregado de novo."><input type="checkbox" data-hist-conferido="${l.id}" ${cf ? 'checked' : ''}> ${cf ? `Conferido em ${new Date(cf.conferidoEm).toLocaleDateString('pt-BR')}` : 'Conferido'}</label>`; })()}
          ${pendente(l) || l.resolvido ? `<label class="chk resolv" title="Resolvido: sai das pendências (e fica marcado como Conferido). Não entra em Completos."><input type="checkbox" data-resolver="${l.id}" ${l.resolvido ? 'checked' : ''}> resolvido${l.resolvidoEm ? ` em ${new Date(l.resolvidoEm).toLocaleDateString('pt-BR')}` : ''}</label>` : ''}</span>
        </div>
        ${l.faltando.length ? `<ul>${l.situacao === 'ausente' ? `<li class="mut">${l.nExames} exames do laudo não estão no fechamento</li>` : l.faltando.map((i) => `<li><span class="tag ausente">falta</span> <code>${esc(i.code ? C.fmtCod(i.code) : '?')}</code> ${esc(i.desc)}</li>`).join('')}</ul>` : ''}
        ${l.extras.length ? `<ul>${l.extras.map((e) => `<li><span class="tag amais">faturado sem laudo</span> <code>${esc(e.code)}</code> ${esc(e.desc)}${e.valor ? ` · R$ ${esc(e.valor)}` : ''}</li>`).join('')}</ul>` : ''}
        ${l.alerta?.tipo === 'pessoaErrada' ? `<div class="alerta-box pessoaErrada">⚠ ${esc(l.alerta.motivo)}</div>` : ''}
        <div class="hrow-acoes">
          ${l.itens?.length ? `<button class="btn mini fantasma" data-hist-exames="${l.id}">▸ Exames do laudo (${l.itens.length})</button>` : ''}
          ${l.temRecorte ? `<button class="btn mini fantasma" data-hist-papel="${l.id}" title="Ver a imagem deste laudo como estava no scan">🔍 papel</button>` : ''}
          <button class="btn mini fantasma" data-hist-corrigir="${l.id}" title="Corrigir pedido, nome ou exames deste laudo aqui no Histórico${estado.fechamento ? ' e conferir de novo com o fechamento carregado' : ''}">✏️ Corrigir</button>
          ${l.nomeFechamento && l.nomeFechamento !== l.nome ? `<span class="meta">no fechamento: <b>${esc(l.nomeFechamento)}</b></span>` : ''}
        </div>
        <div class="hist-exames" id="hex-${l.id}" hidden></div>
        <div class="hist-editor" id="hed-${l.id}" hidden></div>
        <input class="campo nota" data-nota="${l.id}" value="${esc(l.nota || '')}" placeholder="observação (ex.: cobrado no faturamento de outubro)">
      </div>`;
    }).join('') || '<div class="vazio">Nada encontrado com esses filtros.</div>';
    $('#histMais').innerHTML = lista.length > hist.limite ? `<button class="btn fantasma" id="btnHistMais">Mostrar mais ${Math.min(200, lista.length - hist.limite)}</button>` : '';
  } else {
    const ids = new Set(base.filter((l) => passaChipHist(l, F.chip)).map((l) => l.conferenciaId));
    const confs = hist.conferencias.filter((c) => ids.has(c.id) || (F.chip === 'todos' && !F.q && !F.lote && !F.un && c.criadoEm >= F.de && c.criadoEm <= F.ate));
    FHist.mostrando(confs.length, hist.conferencias.length);
    $('#listaHist').innerHTML = confs.map((c) => {
      const ls = hist.laudos.filter((l) => l.conferenciaId === c.id);
      const abertas = ls.filter(pendente).length, res = ls.filter((l) => l.resolvido).length;
      const R = c.resumo || {};
      return `<div class="hconf" data-conf="${c.id}">
        <div class="hconf-cab">
          <div><b>${fmtData(c.criadoEm)}</b>${c.atualizadoEm && c.atualizadoEm - c.criadoEm > 60000 ? ` <small>(atualizada ${fmtData(c.atualizadoEm)})</small>` : ''}
            <div class="meta">${c.lotes.length ? `lote ${c.lotes.map((x) => `<code>${esc(x)}</code>`).join(', ')}` : 'sem lote'} · ${c.unidades.map((u) => esc(u + (c.unidadesNomes?.[u] ? ' - ' + c.unidadesNomes[u] : ''))).join(', ') || '—'}${c.competencia ? ` · competência ${esc(c.competencia)}` : ''}</div>
            <div class="meta">📄 ${esc((c.arquivos?.fechamento || []).join(', '))} · 🧾 ${esc((c.arquivos?.protocolo || []).join(', '))}</div>
          </div>
          <div class="acoes">
            <button class="btn mini fantasma" data-conf-ver="${c.id}">Ver pacientes</button>
            <button class="btn mini fantasma" data-conf-csv="${c.id}">CSV</button>
            <button class="btn mini fantasma perigo" data-conf-excluir="${c.id}">Excluir</button>
          </div>
        </div>
        <div class="hconf-num">
          <span><b>${R.laudos ?? ls.length}</b> laudos</span><span class="completo"><b>${R.completos ?? 0}</b> completos</span><span class="incompleto"><b>${R.incompletos ?? 0}</b> com falta</span>
          <span class="ausente"><b>${R.ausentes ?? 0}</b> fora</span><span class="ausente"><b>${R.suspeitos ?? 0}</b> pessoa errada?</span><span class="amais"><b>${R.amais ?? 0}</b> faturado s/ laudo</span>
          <span><b>${abertas}</b> pendência(s) em aberto${res ? ` · ${res} resolvida(s)` : ''}</span>
        </div>
        <input class="campo nota" data-conf-nota="${c.id}" value="${esc(c.nota || '')}" placeholder="anotação da conferência">
      </div>`;
    }).join('') || '<div class="vazio">Nenhuma conferência com esses filtros.</div>';
    $('#histMais').innerHTML = '';
  }
}

function baixar(nome, conteudo, tipo) {
  const blob = new Blob([conteudo], { type: tipo });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: nome });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function csvHistorico(laudos, nome) {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const linhas = [['Conferido em', 'Lote', 'Unidade', 'Paciente', 'Nome no fechamento', 'Pedido', 'Pedido no fechamento', 'Data', 'Situação', 'Exame (código)', 'Exame', 'Tipo', 'Resolvido', 'Observação'].map(q).join(';')];
  for (const l of laudos) {
    const base = [fmtData(l.criadoEm), l.lote, l.unidade, l.nome, l.nomeFechamento, l.pedido, l.pedidoFechamento, l.data, ROT_SIT[l.situacao] || l.situacao];
    const fim = [l.resolvido ? 'sim' : '', l.nota];
    const itens = [...l.faltando.map((i) => [C.fmtCod(i.code), i.desc, 'falta no fechamento']), ...l.extras.map((e) => [e.code, e.desc, 'faturado sem laudo'])];
    if (!itens.length) linhas.push([...base, '', '', '', ...fim].map(q).join(';'));
    for (const it of itens) linhas.push([...base, ...it, ...fim].map(q).join(';'));
  }
  baixar(nome, '﻿' + linhas.join('\r\n'), 'text/csv;charset=utf-8');
}

const FHist = ligarFiltro('filtroHist', () => desenharHistorico(), 'pendentes');
['histDe', 'histAte', 'histLote', 'histUnidade'].forEach((id) => $('#' + id).addEventListener('change', () => { hist.limite = 200; desenharHistorico(); }));
document.querySelectorAll('.seg-b[data-vista]').forEach((b) => b.addEventListener('click', () => {
  hist.vista = b.dataset.vista; document.querySelectorAll('.seg-b[data-vista]').forEach((x) => x.classList.toggle('ativo', x === b)); desenharHistorico();
}));
$('#listaHist').addEventListener('change', async (e) => {
  const r = e.target.closest('[data-resolver]');
  if (r) {
    const id = +r.dataset.resolver; await db.laudos.update(id, { resolvido: r.checked ? 1 : 0, resolvidoEm: r.checked ? Date.now() : null });
    // resolvido à mão também fica "Conferido" (some da lista nas próximas conferências desse scan)
    const row = hist.laudos.find((x) => x.id === id); if (r.checked && row) await conferidoHist(row, true);
    return carregarHistorico();
  }
  const cf = e.target.closest('[data-hist-conferido]');
  if (cf) { const row = hist.laudos.find((x) => x.id === +cf.dataset.histConferido); if (row) await conferidoHist(row, cf.checked); return desenharHistorico(); }
  const n = e.target.closest('[data-nota]');
  if (n) {
    const id = +n.dataset.nota, row = hist.laudos.find((x) => x.id === id), txt = n.value.trim();
    await db.laudos.update(id, { nota: txt }); if (row) row.nota = txt;
    // conferência aberta agora: a observação aparece também no cartão do laudo
    const l = row && row.conferenciaId === estado.histId && estado.protocolo?.laudos.find((o) => (row.uid && o.uid === row.uid) || (o.pedido === row.pedido && o.nome === row.nome));
    if (l) { l.obs = txt; desenharListaResultado(); }
    return;
  }
  const cn = e.target.closest('[data-conf-nota]'); if (cn) return db.conferencias.update(+cn.dataset.confNota, { nota: cn.value.trim() });
});
$('#listaHist').addEventListener('click', async (e) => {
  const ver = e.target.closest('[data-conf-ver]');
  if (ver) {
    const c = hist.conferencias.find((x) => x.id === +ver.dataset.confVer);
    hist.vista = 'pacientes'; document.querySelectorAll('.seg-b[data-vista]').forEach((x) => x.classList.toggle('ativo', x.dataset.vista === 'pacientes'));
    $('#histDe').value = $('#histAte').value = new Date(c.criadoEm - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    if (c.lotes.length === 1) $('#histLote').value = c.lotes[0];
    FHist.set('todos'); return;
  }
  const csv = e.target.closest('[data-conf-csv]');
  if (csv) { const id = +csv.dataset.confCsv; const c = hist.conferencias.find((x) => x.id === id); return csvHistorico(hist.laudos.filter((l) => l.conferenciaId === id), `historico_${(c.lotes[0] || 'conferencia')}_${new Date(c.criadoEm).toISOString().slice(0, 10)}.csv`); }
  const ex = e.target.closest('[data-conf-excluir]');
  if (ex) {
    const id = +ex.dataset.confExcluir, c = hist.conferencias.find((x) => x.id === id);
    if (!confirm(`Excluir do histórico a conferência de ${fmtData(c.criadoEm)}${c.lotes.length ? ` (lote ${c.lotes.join(', ')})` : ''}? Isso não pode ser desfeito.`)) return;
    await db.transaction('rw', db.conferencias, db.laudos, async () => { await db.laudos.where('conferenciaId').equals(id).delete(); await db.conferencias.delete(id); });
    try { await db.recortes.where('conferenciaId').equals(id).delete(); } catch {}
    if (estado.histId === id) estado.histId = null;
    return carregarHistorico();
  }
});
$('#histMais').addEventListener('click', (e) => { if (e.target.id === 'btnHistMais') { hist.limite += 200; desenharHistorico(); } });
$('#btnHistCsv').addEventListener('click', () => {
  const F = filtrosHistorico();
  const lista = hist.laudos.filter((l) => l.criadoEm >= F.de && l.criadoEm <= F.ate && (!F.lote || l.lote === F.lote) && (!F.un || l.unidade === F.un) && passaChipHist(l, F.chip)
    && casaBusca(F.q, [l.nome, l.nomeFechamento, l.pedido, l.pedidoFechamento, l.lote, ...l.faltando.flatMap((i) => [i.code, i.desc]), ...l.extras.flatMap((e) => [e.code, e.desc])]));
  csvHistorico(lista, `historico_conferencias_${new Date().toISOString().slice(0, 10)}.csv`);
});
$('#btnHistBackup').addEventListener('click', async () => {
  const dados = await BancoLaudos.montarBackup(db);   // completo: inclui as imagens dos laudos e o que a extensão aprendeu
  baixar(`backup_historico_laudos_${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(dados), 'application/json');
});
$('#inHistRestaurar').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  try {
    const dados = JSON.parse(await file.text());
    if (dados.app !== 'conferencia-laudos') throw new Error('arquivo não é um backup desta extensão');
    const existentes = new Set((await db.conferencias.toArray()).map((c) => c.criadoEm + '|' + c.lotes.join(',')));
    let n = 0, ni = 0;
    const novosIds = new Map();   // id da conferência no backup → id aqui
    await db.transaction('rw', db.conferencias, db.laudos, async () => {
      for (const c of dados.conferencias) {
        if (existentes.has(c.criadoEm + '|' + c.lotes.join(','))) continue;
        const { id, ...resto } = c; const novo = await db.conferencias.add(resto); n++; novosIds.set(id, novo);
        await db.laudos.bulkAdd(dados.laudos.filter((l) => l.conferenciaId === id).map(({ id: _x, ...l }) => ({ ...l, conferenciaId: novo })));
      }
    });
    // imagens dos laudos (backup 1.38+): a chave começa com o id da conferência, que muda ao restaurar
    for (const r of dados.recortes || []) {
      const novo = novosIds.get(r.conferenciaId); if (!novo) continue;
      try { await db.recortes.put({ chave: novo + r.chave.slice(String(r.conferenciaId).length), conferenciaId: novo, blob: BancoLaudos.deBase64(r.b64, r.tipo) }); ni++; } catch {}
    }
    // o que a extensão aprendeu (códigos e equivalências): junta com o daqui, sem apagar nada
    if (dados.config) {
      for (const [k, v] of Object.entries(dados.config.aprendidos || {})) estado.aprendidos[k] = [...new Set([...(estado.aprendidos[k] || []), ...v])].slice(-5);
      for (const [k, v] of Object.entries(dados.config.equivalencias || {})) estado.equivalencias[k] = [...new Set([...(estado.equivalencias[k] || []), ...v])];
      await store.set('aprendidos', estado.aprendidos); await store.set('equivalencias', estado.equivalencias);
    }
    if (dados.vistos?.length) { await db.vistos.bulkPut(dados.vistos); for (const v of dados.vistos) (estado.vistos.get(v.pedido) || estado.vistos.set(v.pedido, new Set()).get(v.pedido)).add(v.code); }
    // marcas "Conferido" (backup novo): junta, sem apagar as que já existem
    let nc = 0;
    for (const c of dados.conferidos || []) if (!estado.conferidos.has(c.chave)) { estado.conferidos.set(c.chave, c); nc++; }
    if (nc) await db.conferidos.bulkPut((dados.conferidos || []).filter((c) => estado.conferidos.get(c.chave) === c));
    if (nc && estado.resultado) { marcarConferidos(); desenharResultado(); }
    alert(`${n} conferência(s) restaurada(s)${ni ? ` (com ${ni} imagem(ns) de laudo)` : ''}${dados.conferencias.length - n ? `; ${dados.conferencias.length - n} já existiam` : ''}${nc ? `; ${nc} marca(s) "Conferido"` : ''}.`);
    carregarHistorico();
  } catch (err) { alert('Não consegui restaurar: ' + err.message); }
});
carregarHistorico().catch((e) => console.error('histórico', e));
// ---------- backup automático (feito pelo background.js ao fechar a conferência) ----------
function mostrarUltimoBackup(u) {
  const el = $('#ultimoBackup'); if (!el) return;
  if (!u) { el.textContent = 'Ainda não foi feito nenhum.'; return; }
  const q = new Date(u.em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  el.textContent = u.ok ? `Último: ${q} (${u.nome.split('/').pop()}).` : `⚠ O último (${q}) falhou: ${u.erro}.`;
  el.classList.toggle('erro', !u.ok);
}
chrome.storage.local.get('ultimoBackup').then((r) => mostrarUltimoBackup(r.ultimoBackup)).catch(() => {});
chrome.storage.onChanged.addListener((m) => { if (m.ultimoBackup) mostrarUltimoBackup(m.ultimoBackup.newValue); });
$('#btnBackupAgora')?.addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true; b.textContent = 'salvando…';
  try { mostrarUltimoBackup(await chrome.runtime.sendMessage({ tipo: 'backupAgora' })); } catch (er) { alert('Backup falhou: ' + er.message); }
  b.disabled = false; b.textContent = 'Salvar agora';
});

// ---------- exportação ----------
$('#btnCsv').addEventListener('click', () => {
  const r = estado.resultado; if (!r) return;
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const linhas = [['Situação', 'Lote', 'Pedido protocolo', 'Paciente', 'Data', 'Pedido fechamento', 'Exame (código)', 'Exame', 'No fechamento?', 'Achado por', 'Código no fechamento', 'Corrigido à mão', 'Observação', 'Qtd laudo', 'Qtd faturada'].map(q).join(';')];
  for (const x of r.resultados) {
    const base = [x.situacao, x.laudo.lote || '', x.laudo.pedido, x.laudo.nome, x.laudo.data, x.fechamento?.pedido || ''];
    for (const i of x.laudo.itens) {
      const falta = x.situacao === 'suspeito' ? null : x.faltando.includes(i);
      const pres = (x.presentes || []).find((p) => p.code === i.code && p.desc === i.desc);
      const como = falta ? '' : pres?.viaNome ? 'nome' : pres?.viaEquivalencia ? 'equivalência' : 'código';
      linhas.push([...base, C.fmtCod(i.code), i.desc, falta === null ? 'pessoa errada? conferir pedido' : falta ? 'NÃO' : 'sim', como, pres?.fat?.code || '', x.laudo.manual ? 'sim' : '', x.laudo.obs || '', i.qtd || 1, pres?.fat ? x.fechamento.itens.filter((f) => f.code === pres.fat.code).reduce((a, f) => a + (f.qtd || 1), 0) : ''].map(q).join(';'));
    }
    for (const e of x.extras || []) linhas.push([...base.slice(0, 1).map(() => 'faturado sem laudo'), ...base.slice(1), '', e.desc, 'faturado, não está no laudo', '', e.code, x.laudo.manual ? 'sim' : '', x.laudo.obs || ''].map(q).join(';'));
  }
  const p = estado.protocolo;
  const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `conferencia_lote_${p.lote || 'protocolo'}.csv` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('#btnImprimir').addEventListener('click', () => window.print());
// Salvar PDF: imprime SÓ o resultado (placar + laudos na lista, com as cores), não a página inteira
// ---------- FECHAMENTO PINTADO ----------
// Cópia do PDF do faturamento com o que já foi conferido pintado: exame que veio em laudo = verde (desta
// conferência e de todas as anteriores, pelo histórico "vistos"); faturado sem laudo = contorno roxo; barra
// na margem do pedido: verde = todos os exames do pedido têm laudo, laranja = só parte. Em branco = nada visto.
async function baixarFechamentoPintado(botao) {
  if (!estado.fechamentos?.length) { alert('Carregue o fechamento primeiro.'); return; }
  if (!window.PDFLib) { alert('Não consegui carregar a biblioteca de PDF.'); return; }
  const { PDFDocument, rgb, StandardFonts } = window.PDFLib;
  const COR = { laudo: rgb(0.34, 0.71, 0.91), completo: rgb(0, 0.45, 0.70), parcial: rgb(0.90, 0.62, 0), semLaudo: rgb(0.84, 0.37, 0) }; // Okabe-Ito
  // o que já tem laudo, por pedido: histórico + conferência atual
  const visto = new Map();
  const add = (ped, code) => (visto.get(ped) || visto.set(ped, new Set()).get(ped)).add(code);
  for (const [ped, set] of estado.vistos || new Map()) for (const c of set) add(ped, c);
  const semLaudo = new Map();
  for (const x of estado.resultado?.resultados || []) {
    if (!x.fechamento) continue;
    for (const i of x.presentes || []) if (i.fat) add(x.fechamento.pedido, i.fat.code);
    for (const e of x.extras || []) (semLaudo.get(x.fechamento.pedido) || semLaudo.set(x.fechamento.pedido, new Set()).get(x.fechamento.pedido)).add(e.code);
  }
  const txt = botao.textContent; botao.disabled = true;
  let total = 0; const pulados = [];
  try {
    for (const [arq, F] of estado.fechamentos.entries()) {
      botao.textContent = `🖍️ Pintando ${arq + 1}/${estado.fechamentos.length}…`;
      const bytes = await F.doc.getData();
      const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      const pags = pdf.getPages(), fonte = await pdf.embedFont(StandardFonts.Helvetica);
      let nPed = 0, nEx = 0, nSl = 0;
      for (const p of Object.values(F.dados.pedidos)) {
        const vs = visto.get(p.pedido), sl = semLaudo.get(p.pedido);
        if (!vs && !sl) continue;
        const ok = p.itens.filter((i) => vs?.has(i.code));
        for (const i of p.itens) {
          const pg = pags[i.pag - 1]; if (!pg || i.y == null) continue;
          const x0 = i.x - 3, w = Math.max(20, (i.x1 || i.x + 200) - x0);
          // cores seguras para daltonismo (paleta Okabe-Ito) e, além da cor, formas diferentes:
          // com laudo = fundo azul-claro; faturado sem laudo = contorno tracejado vermelhão (sem fundo)
          if (vs?.has(i.code)) { pg.drawRectangle({ x: x0, y: i.y - 2, width: w, height: 9.5, color: COR.laudo, opacity: 0.38 }); nEx++; }
          else if (sl?.has(i.code) && ++nSl) pg.drawRectangle({ x: x0, y: i.y - 2, width: w, height: 9.5, borderColor: COR.semLaudo, borderWidth: 1.4, borderDashArray: [3, 2], opacity: 0, borderOpacity: 1 });
        }
        if (!ok.length) continue;
        nPed++;
        // barra na margem: pedido completo = barra AZUL contínua; parcial = barra AMARELA tracejada
        const completo = ok.length >= p.itens.length;
        for (const f of p.fonte || []) {
          const pg = pags[f.pag - 1]; if (!pg) continue;
          const y0 = f.yMin - 4, h = f.yMax - f.yMin + 15;
          if (completo) pg.drawRectangle({ x: 6, y: y0, width: 5, height: h, color: COR.completo, opacity: 0.95 });
          else for (let y = y0; y < y0 + h; y += 7) pg.drawRectangle({ x: 6, y, width: 6, height: Math.min(4, y0 + h - y), color: COR.parcial, opacity: 1 });
        }
      }
      if (!nEx && !nSl) { pulados.push(F.arquivo); continue; } // nada deste arquivo foi conferido: não baixa
      // legenda no topo da 1ª página
      const p1 = pags[0];
      if (p1) {
        const { height } = p1.getSize();
        // legenda com as próprias marcas desenhadas (não depende só do nome da cor)
        const yL = height - 19, f7 = { size: 7, font: fonte, color: rgb(0.1, 0.1, 0.1) };
        p1.drawRectangle({ x: 18, y: yL - 5, width: 575, height: 16, color: rgb(1, 1, 1), opacity: 0.92 });
        let xL = 22;
        p1.drawText(`Conferido ${new Date().toLocaleDateString('pt-BR')}:`, { x: xL, y: yL, ...f7 }); xL += 78;
        p1.drawRectangle({ x: xL, y: yL - 2, width: 14, height: 9, color: COR.laudo, opacity: 0.38 }); p1.drawText('exame com laudo', { x: xL + 17, y: yL, ...f7 }); xL += 82;
        p1.drawRectangle({ x: xL, y: yL - 3, width: 4, height: 11, color: COR.completo }); p1.drawText('pedido completo', { x: xL + 7, y: yL, ...f7 }); xL += 68;
        for (let k = 0; k < 2; k++) p1.drawRectangle({ x: xL, y: yL - 3 + k * 6, width: 4, height: 4, color: COR.parcial }); p1.drawText('pedido em parte', { x: xL + 7, y: yL, ...f7 }); xL += 70;
        p1.drawRectangle({ x: xL, y: yL - 2, width: 14, height: 9, borderColor: COR.semLaudo, borderWidth: 1.2, borderDashArray: [3, 2], opacity: 0 }); p1.drawText('faturado sem laudo', { x: xL + 17, y: yL, ...f7 }); xL += 88;
        p1.drawText('branco = sem laudo ainda', { x: xL, y: yL, ...f7 });
      }
      const saida = await pdf.save({ useObjectStreams: true });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([saida], { type: 'application/pdf' }));
      a.download = F.arquivo.replace(/\.pdf$/i, '') + ' - CONFERIDO.pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      total += nEx;
      console.info('fechamento pintado', F.arquivo, { pedidos: nPed, exames: nEx });
    }
    avisarFim(`🖍️ Fechamento pintado: ${total} exame(s) com laudo marcados de verde.${pulados.length ? ` (${pulados.join(', ')}: nada conferido ainda, não baixei.)` : ''}`);
  } catch (e) { console.error(e); alert('Não consegui pintar o fechamento: ' + (e.message || e)); }
  finally { botao.disabled = false; botao.textContent = txt; }
}
$('#btnFatPintado').addEventListener('click', (e) => baixarFechamentoPintado(e.currentTarget));

$('#btnPdf').addEventListener('click', () => {
  const p = estado.protocolo, F = FRes;
  const lotes = [...new Set((p?.lotes || []).map((x) => x.lote))].join(', ');
  const rot = { todos: 'todos os laudos', pendencias: 'pendências', incompleto: 'exame faltando', suspeito: 'conferir paciente', ausente: 'fora do fechamento', amais: 'faturado sem laudo', completo: 'completos', conferidos: 'já conferidos', mesant: 'faturados no mês anterior' };
  $('#cabPdf').innerHTML = `<h1>Conferência de laudos × fechamento</h1><p>Lote(s) ${esc(lotes || '—')} · fechamento: ${esc((estado.fechamentos || []).map((f) => f.arquivo).join(', '))} · gerado em ${new Date().toLocaleString('pt-BR')} · filtro: ${esc(rot[F.chip] || F.chip)}${F.q ? ` · busca "${esc(F.q)}"` : ''} · ${$('#filtroRes .mostrando')?.textContent || ''}</p><p class="leg"><span class="lg-c completo"></span> completo / conferido &nbsp; <span class="lg-c incompleto"></span> exame faltando &nbsp; <span class="lg-c ausente"></span> fora do fechamento (em branco: não está neste faturamento)</p>`;
  const ant = document.title; document.title = `conferencia_lote_${(lotes || 'laudos').replace(/[^\d,]/g, '').replace(/,/g, '-')}_${new Date().toISOString().slice(0, 10)}`;
  document.body.classList.add('so-resultado');
  const fim = () => { document.body.classList.remove('so-resultado'); document.title = ant; window.removeEventListener('afterprint', fim); };
  window.addEventListener('afterprint', fim);
  window.print();
  setTimeout(fim, 1500);
});

// ---------- entradas ----------
function ligarEntrada(input, zona, fn) {
  input.addEventListener('change', () => { if (input.files.length) fn([...input.files]); input.value = ''; });
  zona.addEventListener('dragover', (e) => { e.preventDefault(); zona.classList.add('sobre'); });
  zona.addEventListener('dragleave', () => zona.classList.remove('sobre'));
  zona.addEventListener('drop', (e) => { e.preventDefault(); zona.classList.remove('sobre'); if (e.dataTransfer.files.length) fn([...e.dataTransfer.files]); });
}
ligarEntrada($('#inFechamento'), document.querySelector('[data-alvo=fechamento]'), carregarFechamentos);
ligarEntrada($('#inProtocolo'), document.querySelector('[data-alvo=protocolo]'), carregarProtocolo);

$('#btnLimpar').addEventListener('click', () => {
  Object.assign(estado, { histId: null, fechamentos: [], fechamento: null, protocoloArquivos: [], paginasProt: [], reordenou: false, resumos: [], nPag: 0, paginasImg: {}, textoProtocolo: '', protocolo: null, resultado: null });
  $('#resFechamento').innerHTML = ''; $('#resProtocolo').innerHTML = '';
  $('#secRevisao').hidden = true; $('#secResultado').hidden = true;
  $('#revisaoVazia').hidden = false; atualizarContador(); estado.nomes = null; desenharNomes(); FRes.limpar(); FRev.limpar(); FNom.limpar(); mostrarAba('conferencia');
});

(async () => {
  estado.aprendidos = await store.get('aprendidos', {});
  estado.equivalencias = await store.get('equivalencias', {});
  $('#chkMelhorar').checked = await store.get('melhorarImagem', true);
  $('#chkMelhorar').addEventListener('change', () => store.set('melhorarImagem', $('#chkMelhorar').checked));
})();

// ---------- IA local (PP-OCRv5): confere se está baixada; se não, baixa sozinha ----------
const ia = { pronta: false, baixando: false, erro: '' };
/** IA sob demanda: relê os laudos pedidos (do modal "Ver no papel" ou da Revisão da leitura), mesmo os que a
 *  conferência não marcou como problema. Devolve quantas linhas mudaram. */
async function verificarComIA(lista, botao) {
  if (!ia.pronta || !$('#chkIA').checked) { alert('A IA local está desligada ou ainda não foi baixada (veja "usar IA local" no card do protocolo).'); return null; }
  if (estado.relendo) { alert('Ainda estou relendo outra coisa — espere terminar.'); return null; }
  const comImg = lista.filter((x) => x?.laudo && estado.paginasImg[x.laudo.pagina]?.jpeg);
  if (!comImg.length) { alert('Não tenho a imagem da folha deste laudo para a IA reler.'); return null; }
  const alvo = comImg.filter((x) => !jaVerificadoIA(x.laudo));
  if (!alvo.length) { alert(comImg.length === 1 ? 'Este laudo já foi verificado com a IA.' : 'Todos esses laudos já foram verificados com a IA.'); return null; }
  const txt = botao?.textContent; if (botao) { botao.disabled = true; botao.textContent = '🤖 Verificando…'; }
  estado.relendo = true;
  let mudou = false;
  try { await configurarWorker(); mudou = await reforcar(alvo); }
  catch (e) { console.warn('IA', e); alert('A IA não conseguiu reler: ' + (e.message || e)); }
  finally { estado.relendo = false; if (botao) { botao.disabled = false; botao.textContent = txt; } desenharResumoProtocolo(); }
  verificarComIA.ultimos = alvo.length;
  return mudou ? estado.iaConsertos : 0;
}
$('#btnIAFolha').addEventListener('click', async (e) => {
  const { laudo, res } = papel; if (!laudo) return;
  const chave = { pagina: laudo.pagina, pedido: laudo.pedido, nome: laudo.nome, n: laudo.itens.length };
  const n = await verificarComIA([res || { laudo }], e.currentTarget);
  if (n == null) return;
  if (!n) { $('#papelSub').textContent += ' · 🤖 IA releu: nada a consertar'; const b = $('#btnIAFolha'); b.disabled = true; b.textContent = '✓ Verificado com IA'; return; }
  // o protocolo foi lido de novo: reabre o mesmo laudo (agora com o que a IA achou)
  const novo = estado.protocolo.laudos.find((l) => l.pagina === chave.pagina && ((chave.pedido && l.pedido === chave.pedido) || (chave.nome && l.nome === chave.nome)));
  if (novo) { await abrirPapel(novo, estado.resultado?.resultados.find((x) => x.laudo === novo)); $('#papelSub').textContent += ` · 🤖 IA consertou ${n} linha(s): ${chave.n} → ${novo.itens.length} exame(s)`; }
  else fecharPapel();
});
$('#btnIARevisao').addEventListener('click', async (e) => {
  const p = estado.protocolo; if (!p) return;
  // só o que tem DÚVIDA de verdade: exame em dúvida (código ilegível) ou cabeçalho sem pedido. "Corrigido"
  // (o dígito verificador + catálogo já acertou) não precisa — e a IA relê esses sozinha depois da conferência
  const lista = p.laudos.filter((l) => !l.manual && (l.itens.some((i) => i.status === 'duvida' || !i.code) || !/^\d{10}$/.test(l.pedido || '') || l.semCabecalho))
    .map((l) => estado.resultado?.resultados.find((x) => x.laudo === l) || { laudo: l });
  if (!lista.length) { alert('Nenhum laudo com dúvida ou correção para a IA reler.'); return; }
  const n = await verificarComIA(lista, e.currentTarget);
  const k = verificarComIA.ultimos || lista.length, pulou = lista.length - k;
  if (n != null) avisarFim((n ? `🤖 IA consertou ${n} linha(s) em ${k} laudo(s) com dúvida.` : `🤖 IA releu ${k} laudo(s) com dúvida: nada a consertar.`) + (pulou > 0 ? ` (${pulou} já tinham sido verificados antes e não foram relidos.)` : ''));
});
function statusIA(txt, classe = '') { const el = $('#iaStatus'); el.textContent = txt; el.className = 'ia-status ' + classe; }
async function prepararIA() {
  if (!$('#chkIA').checked) { statusIA('desligada — usando só o OCR'); return; }
  try {
    if (await IA.estaBaixado()) { ia.pronta = true; statusIA('✓ pronta (modelo de 16 MB guardado neste navegador)', 'ok'); return; }
    ia.baixando = true; statusIA('baixando o modelo da IA… 0%', 'baixando');
    await IA.baixar((f) => statusIA(`baixando o modelo da IA… ${Math.round(f * 100)}%`, 'baixando'));
    ia.pronta = true; statusIA('✓ pronta (baixada agora, fica guardada neste navegador)', 'ok');
  } catch (e) {
    ia.pronta = false; ia.erro = String(e.message || e);
    statusIA('não consegui baixar a IA (sem internet?) — usando só o OCR. Tento de novo na próxima vez que abrir.', 'erro');
  } finally { ia.baixando = false; }
}
$('#btnTestarIA').addEventListener('click', async () => {
  if (!ia.pronta) { statusIA('a IA ainda não está baixada', 'erro'); return; }
  statusIA('testando… (a primeira vez carrega o modelo)', 'baixando');
  try {
    const r = await pedirIA({ tipo: 'testarIA' }, []);
    const nucleos = navigator.hardwareConcurrency || '?', mem = navigator.deviceMemory ? `${navigator.deviceMemory} GB+` : '?';
    const veredito = !r.acertou ? '⚠ a IA não leu certo a linha de teste' : r.msPorLinha <= 400 ? '✓ rápido: pode deixar ligada' : r.msPorLinha <= 1500 ? '✓ ok: deixa a leitura um pouco mais lenta só nas folhas sujas' : '⚠ lento neste computador: melhor desligar';
    statusIA(`${veredito} — ${r.msPorLinha} ms por linha (carregar: ${(r.msCarga / 1000).toFixed(1)} s) · ${nucleos} núcleos · memória ${mem} · OCR lê ${leitoresOCR()} folha(s) ao mesmo tempo`, r.acertou && r.msPorLinha <= 1500 ? 'ok' : 'erro');
  } catch (e) { statusIA('teste falhou: ' + (e.message || e), 'erro'); }
});
$('#chkIA').addEventListener('change', async () => { store.set('usarIA', $('#chkIA').checked); await prepararIA(); try { await configurarWorker(); } catch {} });
(async () => { $('#chkIA').checked = await store.get('usarIA', true); await prepararIA(); try { if (proc.w) await configurarWorker(); } catch {} })();

// para testes automatizados
window.__conf = { estado, desenharRevisao: () => desenharRevisao(), qtdsComIA: () => qtdsComIA(), carregarFechamentos, carregarProtocolo, conferir, mesclarFechamentos, lerProtocoloAtual, get verificarComIA() { return verificarComIA; }, get pedidosComIA() { return pedidosComIA; }, get localizarLaudo() { return localizarLaudo; }, get laudosGuardadosNoFechamento() { return laudosGuardadosNoFechamento; } };

// ---------- aviso de versão nova (atualização automática pelo GitHub) ----------
// compara "1.37.1" com "1.35.0" número a número (1 = a é mais nova)
function cmpVersao(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}
function avisoNovaVersao(versao) {
  // aviso guardado de uma versão que já está rodando (ou mais velha): apaga e não mostra
  if (versao && cmpVersao(versao, chrome.runtime.getManifest().version) <= 0) { chrome.storage.local.remove('novaVersao').catch(() => {}); return; }
  if (!versao || $('#avisoVersao')) return;
  const el = document.createElement('div'); el.id = 'avisoVersao'; el.className = 'aviso-versao';
  el.innerHTML = `🔄 Versão nova da extensão baixada (<b>${esc(versao)}</b>). <button class="btn mini">Atualizar agora</button> <small>— recarrega a extensão; a conferência já fica salva no Histórico, mas o que estiver aberto na tela precisa ser carregado de novo. Se preferir, termine e atualize depois.</small>`;
  el.querySelector('button').onclick = () => chrome.runtime.sendMessage({ tipo: 'recarregarExtensao' });
  document.body.prepend(el);
}
chrome.runtime.onMessage.addListener((m) => { if (m?.tipo === 'novaVersao') avisoNovaVersao(m.versao); });
chrome.storage.local.get('novaVersao').then((r) => avisoNovaVersao(r.novaVersao)).catch(() => {});
// número da versão no topo (para conferir se a atualização automática chegou)
$('#versaoApp') && ($('#versaoApp').textContent = 'v' + chrome.runtime.getManifest().version);
