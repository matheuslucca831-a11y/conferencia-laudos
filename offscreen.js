// Monta o backup do Histórico e devolve um endereço blob: para o background.js baixar na pasta de backup.
const db = BancoLaudos.abrirBanco();
chrome.runtime.onMessage.addListener((m, _de, responder) => {
  if (m?.alvo !== 'offscreen' || m.tipo !== 'montarBackup') return;
  (async () => {
    try {
      const dados = await BancoLaudos.montarBackup(db, { config: m.config, versaoExtensao: m.versaoExtensao });
      const vazio = !dados.conferencias.length && !dados.conferidos.length && !dados.vistos.length;
      const url = URL.createObjectURL(new Blob([JSON.stringify(dados)], { type: 'application/json' }));
      responder({ ok: true, url, vazio, conferencias: dados.conferencias.length });
    } catch (e) { responder({ ok: false, erro: String(e?.message || e) }); }
  })();
  return true;
});
