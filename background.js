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
