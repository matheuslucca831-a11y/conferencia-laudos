# Conferência de Laudos × Fechamento

Extensão Chrome/Edge que confere se os laudos do protocolo AFIP (PDF ou escaneado) estão no PDF de
fechamento (faturamento) e se todos os exames foram faturados. Tudo roda no computador: OCR e IA locais,
nenhum dado de paciente sai da máquina. Este repositório só tem o código (nenhum dado de paciente).

## Instalar num computador novo

1. Baixe o código: botão verde **Code → Download ZIP** (ou o link
   `https://github.com/matheuslucca831-a11y/conferencia-laudos/archive/refs/heads/main.zip`).
2. Extraia numa pasta **fixa**, que não vai mudar de lugar — por exemplo `C:\Extensoes\conferencia-laudos`
   (a pasta precisa ter o `manifest.json` dentro, não uma subpasta).
3. No Chrome abra `chrome://extensions` (no Edge, `edge://extensions`), ligue o **Modo do desenvolvedor**,
   clique em **Carregar sem compactação** e escolha essa pasta.
4. Ligue a atualização automática: dentro da pasta, abra `atualizador` e dê dois cliques em
   **`instalar-atualizacao.bat`**.

## Como a atualização automática funciona

- A cada 15 minutos o Windows (Agendador de Tarefas) confere aqui no GitHub se há versão nova; se houver,
  baixa e copia por cima da pasta da extensão — escondido, sem abrir janela. Não precisa de Git instalado.
- A extensão percebe a versão nova em até 5 minutos: se a conferência estiver fechada, ela se recarrega
  sozinha; se estiver aberta, mostra um aviso "Versão nova… Atualizar agora" (para não perder o que está
  na tela).
- O histórico, os conferidos e as configurações ficam guardados no navegador e **não se perdem** na
  atualização, desde que a extensão continue carregada da mesma pasta.
- Registro do atualizador: `%TEMP%\conferencia-laudos-atualizacao.log`.
- Para desligar: `atualizador\desinstalar-atualizacao.bat`.

Detalhes de uso e das regras de conferência: [LEIA-ME.txt](LEIA-ME.txt).

## Backup automático do histórico

Ao fechar a conferência, o Histórico é salvo em `Downloads\Conferencia de Laudos - backup\` (os 3 mais recentes).
Se a extensão for removida, carregue-a de novo e use **Histórico → Restaurar** com o arquivo mais novo.
Os arquivos ficam só no computador (têm dados de pacientes) e nunca vão para o GitHub.
