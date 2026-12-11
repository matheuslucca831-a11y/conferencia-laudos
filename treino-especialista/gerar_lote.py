import sys, random, numpy as np, pickle; sys.path.insert(0, __import__('os').path.dirname(__import__('os').path.abspath(__file__))); import gerador
seed, n, saida = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
r = random.Random(seed); np.random.seed(seed)
ims, labs = [], []
for i in range(n):
    a, lab = gerador.amostra(r)
    ims.append((a * 255).astype(np.uint8)); labs.append(lab)
pickle.dump((ims, labs), open(saida, 'wb'))
print('ok', saida)
