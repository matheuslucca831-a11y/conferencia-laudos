/* Banco do Histórico (IndexedDB via Dexie) — usado pela tela (app.js) e pelo backup automático (offscreen.html).
 * Tudo fica neste computador. */
(function () {
  function abrirBanco() {
    const db = new Dexie('conferencia_laudos');
    db.version(1).stores({
      conferencias: '++id, criadoEm, *lotes, *unidades',
      laudos: '++id, conferenciaId, pedido, lote, unidade, situacao, resolvido, criadoEm',
    });
    // v2: laudos marcados "Conferido" pelo usuário — some da lista e dos avisos nas próximas conferências
    db.version(2).stores({ conferidos: '&chave, pedido, conferidoEm' });
    // v3: exames de cada pedido que já vieram em algum laudo (para o laudo que chega depois — urina, HIV — não
    // apontar o resto do pedido como "faturado sem laudo", e para o resto não ficar pendente quando ele chegar)
    db.version(3).stores({ vistos: '&chave, pedido' });
    // v4: recorte da folha (imagem do laudo) das PENDÊNCIAS, para conferir depois pelo Histórico sem o scan
    db.version(4).stores({ recortes: '&chave, conferenciaId' });
    return db;
  }

  /** marca que o Histórico mudou: o backup automático só salva arquivo novo quando houve mudança */
  let marcado = 0;
  function marcarMudanca() {
    const agora = Date.now(); if (agora - marcado < 5000) return; marcado = agora;
    try { chrome.storage.local.set({ backupPendente: agora }); } catch {}
  }
  function vigiarMudancas(db) {
    for (const t of db.tables) {
      t.hook('creating', marcarMudanca); t.hook('updating', marcarMudanca); t.hook('deleting', marcarMudanca);
    }
  }

  const CHAVES_CONFIG = ['aprendidos', 'equivalencias', 'melhorarImagem', 'usarIA'];
  function paraBase64(buf) {
    const b = new Uint8Array(buf); let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }
  /** backup completo: histórico, marcas "Conferido", exames vistos, imagens dos laudos e o que a extensão aprendeu */
  //  (no documento invisível do backup automático não há chrome.storage nem getManifest: vêm em `extra`)
  async function montarBackup(db, extra) {
    const recortes = [];
    for (const r of await db.recortes.toArray()) {
      try { recortes.push({ chave: r.chave, conferenciaId: r.conferenciaId, tipo: r.blob?.type || 'image/jpeg', b64: paraBase64(await r.blob.arrayBuffer()) }); } catch {}
    }
    let config = extra?.config, versaoExtensao = extra?.versaoExtensao;
    if (!config) try { config = await chrome.storage.local.get(CHAVES_CONFIG); } catch { config = {}; }
    if (!versaoExtensao) try { versaoExtensao = chrome.runtime.getManifest().version; } catch {}
    return {
      app: 'conferencia-laudos', versao: 2, versaoExtensao, exportadoEm: new Date().toISOString(),
      conferencias: await db.conferencias.toArray(), laudos: await db.laudos.toArray(),
      conferidos: await db.conferidos.toArray(), vistos: await db.vistos.toArray(), recortes, config,
    };
  }
  function deBase64(b64, tipo) {
    const s = atob(b64), b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return new Blob([b], { type: tipo });
  }

  self.BancoLaudos = { abrirBanco, vigiarMudancas, montarBackup, deBase64, CHAVES_CONFIG };
})();
