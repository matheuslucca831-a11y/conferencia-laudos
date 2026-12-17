import sys, glob, pickle, time, random, numpy as np, jax, jax.numpy as jnp, optax
sys.path.insert(0, __import__('os').path.dirname(__import__('os').path.abspath(__file__))); import modelo as M

LMAX = 32
def codificar(lab): return [M.REL.index(c) + 1 for c in lab][:LMAX]

def carregar(arqs):
    ims, labs = [], []
    for a in arqs:
        i, l = pickle.load(open(a, 'rb')); ims += i; labs += l
    return ims, labs

def lotes(ims, labs, B, rng, wmax=1024):
    """agrupa por largura (múltiplos de 64) para compilar poucas formas"""
    ordem = list(range(len(ims))); rng.shuffle(ordem)
    baldes = {}
    for k in ordem:
        w = min(wmax, ((ims[k].shape[1] + 63) // 64) * 64)
        baldes.setdefault(w, []).append(k)
        if len(baldes[w]) == B:
            yield w, baldes.pop(w)

def montar(ims, labs, w, idx):
    B = len(idx); x = np.zeros((B, 1, 32, w), np.float32); lp = np.ones((B, w // 4), np.float32)
    y = np.zeros((B, LMAX), np.int32); yp = np.ones((B, LMAX), np.float32)
    for j, k in enumerate(idx):
        a = M.preparar(ims[k])[:, :w]; x[j, 0, :, :a.shape[1]] = a
        lp[j, :(a.shape[1] + 3) // 4] = 0
        c = codificar(labs[k]); y[j, :len(c)] = c; yp[j, :len(c)] = 0
    return x, lp, y, yp

def perda(p, x, lp, y, yp):
    lg = M.aplicar(p, x)
    return jnp.mean(optax.ctc_loss(lg, lp, y, yp, blank_id=0))

def decodificar(lg, lp):
    idx = np.asarray(lg).argmax(-1); out = []
    for b in range(idx.shape[0]):
        s, prev = [], 0
        for t in range(idx.shape[1]):
            if lp[b, t]: break
            i = idx[b, t]
            if i != prev and i != 0: s.append(M.REL[i - 1])
            prev = i
        out.append(''.join(s))
    return out

if __name__ == '__main__':
    import os
    if os.environ.get('TREINO'):   # ex.: TREINO="dados/lote3*.pkl,dados/reais_exames.pkl" VAL=dados/lote21.pkl
        treino_arqs = [a for padrao in os.environ['TREINO'].split(',') for a in sorted(glob.glob(padrao))]; val_arq = os.environ['VAL']
    else:
        arqs = sorted(glob.glob('./dados/lote*.pkl'))
        val_arq, treino_arqs = arqs[0], arqs[1:6]
    ims, labs = carregar(treino_arqs); vims, vlabs = carregar([val_arq]); vims, vlabs = vims[:1500], vlabs[:1500]
    print('treino', len(ims), 'validação', len(vims), flush=True)
    epocas = int(sys.argv[1]) if len(sys.argv) > 1 else 6
    B = 32; passos = epocas * len(ims) // B
    pico = float(__import__('os').environ.get('PICO', '2e-3'))   # continuar um treino: PICO=8e-4 python3 treinar.py 2 pesos.npz
    sched = optax.warmup_cosine_decay_schedule(1e-4, pico, 300, passos, 5e-5)
    opt = optax.chain(optax.clip_by_global_norm(5.0), optax.adamw(sched, weight_decay=1e-4))
    p = M.iniciar(0)
    if len(sys.argv) > 2: p = {k: jnp.asarray(v) for k, v in np.load(sys.argv[2]).items()}
    st = opt.init(p)
    @jax.jit
    def passo(p, st, x, lp, y, yp):
        l, g = jax.value_and_grad(perda)(p, x, lp, y, yp)
        u, st = opt.update(g, st, p); return optax.apply_updates(p, u), st, l
    aplicar = jax.jit(M.aplicar)
    def validar():
        ok = n = 0
        for w, idx in lotes(vims, vlabs, 64, random.Random(0)):
            x, lp, y, yp = montar(vims, vlabs, w, idx)
            for d, k in zip(decodificar(aplicar(p, x), lp), idx): ok += d == vlabs[k][:LMAX]; n += 1
        return ok / max(1, n)
    rng = random.Random(1); t0 = time.time(); k = 0; soma = 0
    for ep in range(epocas):
        for w, idx in lotes(ims, labs, B, rng):
            x, lp, y, yp = montar(ims, labs, w, idx)
            p, st, l = passo(p, st, x, lp, y, yp); soma += float(l); k += 1
            if k % 200 == 0:
                print(f'passo {k}/{passos} perda {soma / 200:.3f} {time.time() - t0:.0f}s', flush=True); soma = 0
        acc = validar()
        # recortes REAIS limpos (80 códigos + 40 pedidos): o número aparece inteiro na leitura?
        # (opcional) recortes reais para conferir — NUNCA vão para o repositório (têm nº de pedido de paciente)
        rc = pickle.load(open('./real_check.pkl', 'rb')) if __import__('os').path.exists('./real_check.pkl') else []; okc = okp = 0
        for a, alvo in rc:
            x = M.preparar(a)[None, None]; lp = np.zeros((1, a.shape[1] // 4), np.float32)
            g = decodificar(aplicar(p, x), lp)[0]
            if '.' in alvo: okc += alvo in g
            else: okp += alvo in g.replace('.', '')
        print(f'== época {ep + 1}: linhas certas na validação {acc:.3f} | reais: códigos {okc}/80, pedidos {okp}/40 ({time.time() - t0:.0f}s)', flush=True)
        np.savez('./pesos.npz', **{kk: np.asarray(v) for kk, v in p.items()})
