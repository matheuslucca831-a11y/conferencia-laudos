# Modelo especialista: lê só dígitos . - / numa linha (altura 32). Só convoluções (fácil de exportar p/ ONNX).
# Saída: T = largura/4 colunas × 14 classes (0 = branco do CTC, 1..13 = '0123456789.-/').
import jax, jax.numpy as jnp, numpy as np

REL = '0123456789.-/'
K = len(REL) + 1
# (nome, kh, kw, cin, cout, pool_depois, padding_h)
CAMADAS = [
    ('c1', 3, 3, 1, 16, (2, 2), 'same'),
    ('c2', 3, 3, 16, 32, (2, 2), 'same'),
    ('c3', 3, 3, 32, 64, None, 'same'),
    ('c4', 3, 3, 64, 64, (2, 1), 'same'),
    ('c5', 3, 3, 64, 96, (2, 1), 'same'),
    ('c6', 2, 3, 96, 128, None, 'valid_h'),   # 2 → 1 de altura
    ('c7', 1, 5, 128, 128, None, 'same'),
    ('c8', 1, 5, 128, 128, None, 'same'),
    ('out', 1, 1, 128, K, None, 'same'),
]

def iniciar(seed=0):
    rng = np.random.default_rng(seed); p = {}
    for nome, kh, kw, ci, co, _, _ in CAMADAS:
        std = np.sqrt(2.0 / (kh * kw * ci)) * (0.5 if nome == 'out' else 1.0)
        p[nome + '_w'] = jnp.asarray(rng.normal(0, std, (co, ci, kh, kw)), jnp.float32)   # OIHW (igual ao ONNX)
        p[nome + '_b'] = jnp.zeros((co,), jnp.float32)
    return p

def _pad(kh, kw, modo):
    ph = (0, 0) if modo == 'valid_h' else (kh // 2, kh - 1 - kh // 2)
    return [ph, (kw // 2, kw - 1 - kw // 2)]

def aplicar(p, x):
    """x: [B, 1, 32, W] (tinta = 1, papel = 0) → logits [B, T, K]"""
    for nome, kh, kw, ci, co, pool, modo in CAMADAS:
        x = jax.lax.conv_general_dilated(x, p[nome + '_w'], (1, 1), _pad(kh, kw, modo), dimension_numbers=('NCHW', 'OIHW', 'NCHW'))
        x = x + p[nome + '_b'][None, :, None, None]
        if nome != 'out':
            x = jax.nn.relu(x)
            if pool: x = jax.lax.reduce_window(x, -jnp.inf, jax.lax.max, (1, 1) + pool, (1, 1) + pool, 'VALID')
    return jnp.transpose(x[:, :, 0, :], (0, 2, 1))   # [B, T, K]

def preparar(img_u8):
    """imagem cinza uint8 (papel branco) → entrada do modelo (tinta = 1)"""
    return 1.0 - img_u8.astype(np.float32) / 255.0
