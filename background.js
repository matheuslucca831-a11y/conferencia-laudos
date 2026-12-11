chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('app.html');
  const [aba] = await chrome.tabs.query({ url });
  if (aba) { chrome.tabs.update(aba.id, { active: true }); chrome.windows.update(aba.windowId, { focused: true }); }
  else chrome.tabs.create({ url });
});

// ---------- ATUALIZAÇÃO AUTOMÁTICA ----------
// O atualizador do Windows (pasta "atualizador") baixa a versão nova do GitHub para ESTA pasta. A extensão
// confere a cada 5 minutos se o manifest.json do disco mudou de versão: sem a conferência aberta, recarrega
// sozinha; com ela aberta, só avisa na tela (para não perder o que está sendo feito).
const VERSAO_CARREGADA = chrome.runtime.getManifest().version;
async function verificarAtualizacao() {
  try {
    const r = await fetch(chrome.runtime.getURL('manifest.json') + '?t=' + Date.now(), { cache: 'no-store' });
    const nova = (await r.json()).version;
    if (!nova || !versaoMaior(nova, VERSAO_CARREGADA)) return;
    // abas da própria extensão abertas (getContexts não precisa de permissão extra)
    const abas = chrome.runtime.getContexts ? await chrome.runtime.getContexts({ contextTypes: ['TAB'] }) : await chrome.tabs.query({ url: chrome.runtime.getURL('app.html') + '*' });
    if (!abas.length) { chrome.runtime.reload(); return; }
    await chrome.storage.local.set({ novaVersao: nova });
    chrome.runtime.sendMessage({ tipo: 'novaVersao', versao: nova }).catch(() => {});
  } catch (e) { /* sem manifest legível (atualizador no meio da cópia): tenta de novo no próximo alarme */ }
}
// ao carregar uma versão nova, apaga o aviso guardado da versão anterior
chrome.storage.local.get('novaVersao').then((r) => { if (r.novaVersao && !versaoMaior(r.novaVersao, VERSAO_CARREGADA)) chrome.storage.local.remove('novaVersao'); }).catch(() => {});
function versaoMaior(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; }
  return false;
}
chrome.alarms.create('atualizacao', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'atualizacao') verificarAtualizacao(); });
chrome.runtime.onStartup.addListener(verificarAtualizacao);
chrome.runtime.onMessage.addListener((m) => { if (m?.tipo === 'recarregarExtensao') chrome.runtime.reload(); });

// ---------- BACKUP AUTOMÁTICO DO HISTÓRICO ----------
// Ao fechar a conferência (e ao abrir o Chrome, se ficou algo para trás), salva o Histórico inteiro em
// Downloads\Conferencia de Laudos - backup\ — só quando algo mudou, guardando os 3 arquivos mais recentes.
// Se a extensão for removida, os arquivos continuam lá; "Restaurar" no Histórico traz tudo de volta.
const PASTA_BACKUP = 'Conferencia de Laudos - backup';
const MANTER_BACKUPS = 3;
let fazendoBackup = null;

async function abasDoApp() {
  try {
    if (chrome.runtime.getContexts) return (await chrome.runtime.getContexts({ contextTypes: ['TAB'] })).length;
    return (await chrome.tabs.query({ url: chrome.runtime.getURL('app.html') + '*' })).length;
  } catch { return 0; }
}
function doisDig(n) { return String(n).padStart(2, '0'); }
function esperarDownload(id, ms = 120000) {
  return new Promise((ok) => {
    const fim = (estado) => { chrome.downloads.onChanged.removeListener(ouvir); clearTimeout(t); ok(estado); };
    const ouvir = (d) => { if (d.id === id && d.state && d.state.current !== 'in_progress') fim(d.state.current); };
    const t = setTimeout(() => fim('timeout'), ms);
    chrome.downloads.onChanged.addListener(ouvir);
    chrome.downloads.search({ id }).then(([d]) => { if (d && d.state !== 'in_progress') fim(d.state); }).catch(() => {});
  });
}
async function fazerBackup(motivo) {
  if (fazendoBackup) return fazendoBackup;
  fazendoBackup = (async () => {
    const { backupPendente } = await chrome.storage.local.get('backupPendente');
    if (!backupPendente) return;
    const inicio = Date.now();
    let uiDesligada = false;
    try {
      if (!(await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length)
        await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['BLOBS'], justification: 'montar o arquivo de backup do Histórico' });
      const config = await chrome.storage.local.get(['aprendidos', 'equivalencias', 'melhorarImagem', 'usarIA']);
      const r = await chrome.runtime.sendMessage({ alvo: 'offscreen', tipo: 'montarBackup', config, versaoExtensao: VERSAO_CARREGADA });
      if (!r?.ok) throw new Error(r?.erro || 'sem resposta');
      if (r.vazio) { await chrome.storage.local.remove('backupPendente'); return; }
      const d = new Date();
      const nome = `${PASTA_BACKUP}/backup_historico_${d.getFullYear()}-${doisDig(d.getMonth() + 1)}-${doisDig(d.getDate())}_${doisDig(d.getHours())}h${doisDig(d.getMinutes())}.json`;
      // sem a bolha de download piscando no canto do Chrome
      try { await chrome.downloads.setUiOptions({ enabled: false }); uiDesligada = true; } catch {}
      const id = await chrome.downloads.download({ url: r.url, filename: nome, saveAs: false, conflictAction: 'uniquify' });
      const fim = await esperarDownload(id);
      if (fim !== 'complete') throw new Error('download ' + fim);
      // guarda só os 3 mais recentes
      const { backupsFeitos = [] } = await chrome.storage.local.get('backupsFeitos');
      backupsFeitos.push({ id, nome, em: inicio, conferencias: r.conferencias });
      while (backupsFeitos.length > MANTER_BACKUPS) {
        const velho = backupsFeitos.shift();
        try { await chrome.downloads.removeFile(velho.id); } catch {}
        try { await chrome.downloads.erase({ id: velho.id }); } catch {}
      }
      const atual = (await chrome.storage.local.get('backupPendente')).backupPendente;
      await chrome.storage.local.set({ backupsFeitos, ultimoBackup: { em: inicio, nome, motivo, ok: true } });
      if (atual && atual <= inicio) await chrome.storage.local.remove('backupPendente');   // mudou durante o backup? fica pendente
    } catch (e) {
      await chrome.storage.local.set({ ultimoBackup: { em: inicio, motivo, ok: false, erro: String(e?.message || e) } });
    } finally {
      if (uiDesligada) try { await chrome.downloads.setUiOptions({ enabled: true }); } catch {}
      try { await chrome.offscreen.closeDocument(); } catch {}
    }
  })().finally(() => { fazendoBackup = null; });
  return fazendoBackup;
}
// fechou a aba da conferência (ou o Chrome): backup se não sobrou nenhuma aba dela aberta
chrome.tabs.onRemoved.addListener(() => { setTimeout(async () => { if (!(await abasDoApp())) fazerBackup('fechou'); }, 1500); });
// Chrome fechado de uma vez (não deu tempo): faz ao abrir de novo
chrome.runtime.onStartup.addListener(() => fazerBackup('abriu o Chrome'));
// conferência aberta o dia todo: a cada 30 min salva também (só se mudou algo)
chrome.alarms.create('backup', { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'backup') fazerBackup('a cada 30 min'); });
chrome.runtime.onMessage.addListener((m, _de, responder) => {
  if (m?.tipo === 'backupAgora') { chrome.storage.local.set({ backupPendente: Date.now() }).then(() => fazerBackup('manual')).then(() => chrome.storage.local.get('ultimoBackup')).then((r) => responder(r.ultimoBackup)); return true; }
});
// extensão recarregada (atualização): se ficou backup para trás, faz agora
chrome.runtime.onInstalled.addListener(() => fazerBackup('atualizou'));
