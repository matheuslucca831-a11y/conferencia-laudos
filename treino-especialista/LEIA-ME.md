# Modelo especialista de dígitos (lib/modelos/especialista-digitos.onnx)

Lê só `0-9 . - /` numa linha recortada (altura 32). Treinado **só com linhas falsas** geradas aqui,
no estilo do protocolo AFIP "Laudos emitidos" — nenhum dado de paciente (nomes inventados, pedidos
aleatórios, códigos de exame SIGTAP que são públicos).

- `gerador.py` — desenha linhas falsas (código de exame, cabeçalho com pedido/data, outras) e estraga:
  borrão, tinta fraca/grossa, risco de caneta, faixa branca do scanner, régua, marca-texto, JPEG, ruído,
  linhas vizinhas aparecendo no recorte.
- `gerar_lote.py SEMENTE N saida.pkl` — gera N amostras.
- `treinar.py EPOCAS` — treina (JAX + optax, CTC). Usa `dados/lote*.pkl` (o 1º é a validação).
- `exportar.py pesos.npz saida.onnx` — exporta para o ONNX que a extensão usa.

Tamanho fixo (~355 mil números ≈ 1,4 MB): treinar de novo muda os valores, não o tamanho.
Nunca colocar aqui recortes reais (têm nº de pedido/nome de paciente) — o repositório é público.
