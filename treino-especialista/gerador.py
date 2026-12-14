# Gerador de linhas FALSAS no estilo do protocolo AFIP "Laudos emitidos" (nenhum dado de paciente).
# Rótulo = só os caracteres que o modelo especialista aprende: dígitos . - /  (letras viram "nada").
import random, json, io, numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageEnhance

REL = '0123456789.-/'
BASE = json.load(open(__import__('os').path.join(__import__('os').path.dirname(__import__('os').path.abspath(__file__)), 'base.json'), encoding='utf-8'))
FONTES = ['/usr/share/fonts/type1/texlive-fonts-recommended/pcrr8a.pfb', '/usr/share/fonts/truetype/freefont/FreeMono.ttf',
          '/usr/share/fonts/X11/Type1/c0419bt_.pfb', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
          '/usr/share/texmf/fonts/opentype/public/lm/lmmono10-regular.otf', '/usr/share/texmf/fonts/opentype/public/lm/lmmonolt10-regular.otf']
PESOS_FONTE = [4, 3, 2, 1, 2, 3]
PRENOMES = 'ANA MARIA JOSE JOAO ANTONIO FRANCISCA CARLOS PAULO LUCAS GABRIEL JULIA LETICIA RAFAEL BRUNA FERNANDA PEDRO MATEUS CAMILA ALINE SANDRA ROSANA MARCOS DIEGO TATIANE VITORIA HELENA RENATA CLAUDIO EDSON SIMONE'.split()
SOBRENOMES = 'SILVA SANTOS OLIVEIRA SOUZA RODRIGUES FERREIRA ALVES PEREIRA LIMA GOMES COSTA RIBEIRO MARTINS CARVALHO ALMEIDA LOPES SOARES FERNANDES VIEIRA BARBOSA ROCHA DIAS NASCIMENTO ANDRADE MOREIRA NUNES MARQUES MACHADO MENDES FREITAS DE DA DOS'.split()
_cache = {}
def fonte(path, tam):
    k = (path, tam)
    if k not in _cache: _cache[k] = ImageFont.truetype(path, tam)
    return _cache[k]

def cod_valido(r):
    while True:
        nove = ''.join(str(r.randint(0, 9)) for _ in range(9)); s = sum(int(nove[i]) * (i + 1) for i in range(9)) % 11
        if s < 10: return nove + str(s)
def fmt(c): return f'{c[:2]}.{c[2:4]}.{c[4:6]}.{c[6:9]}-{c[9]}'
def nome_falso(r): return ' '.join([r.choice(PRENOMES)] + [r.choice(SOBRENOMES) for _ in range(r.randint(2, 4))])
def data_falsa(r): return f'{r.randint(1, 28):02d}/{r.randint(1, 12):02d}/20{r.choice(["25", "26", "26", "27"])}'
def pedido_falso(r):
    p = r.choice(['2602', '2601', '2603', '8029', '8030', '8031', '2600', '2402', '2502', '2300'])
    return p + ''.join(str(r.randint(0, 9)) for _ in range(6))

def texto_linha(r):
    """devolve (texto, tipo). Espaços múltiplos imitam as colunas."""
    t = r.random()
    if t < 0.48:   # linha de exame
        c = r.choice(BASE['codigos']) if r.random() < 0.75 else cod_valido(r)
        q = '1' if r.random() < 0.9 else str(r.randint(1, 9))
        return f"{q}{' ' * r.randint(3, 5)}{fmt(c)}{' ' * r.randint(1, 2)}{r.choice(BASE['nomes_exame'])}", 'exame'
    if t < 0.93:   # cabeçalho: nº de ordem, pedido, data (o nome fica mais para a direita)
        return f"{r.randint(1, 30)}{' ' * r.randint(1, 2)}{pedido_falso(r)}{' ' * r.randint(4, 8)}{data_falsa(r)}{' ' * r.randint(6, 14)}{nome_falso(r)}", 'cab'
    return r.choice(['SIFILIS', 'Página: 3 de 7', 'Protocolo - Laudos emitidos Lote: 875302', 'CNPJ:47.673.793/0102-17', nome_falso(r), 'Data:24/09/2026']), 'outro'

def rotulo(txt): return ''.join(ch for ch in txt if ch in REL)

def desenhar(r, txt, tam):
    f = fonte(r.choices(FONTES, PESOS_FONTE)[0], tam)
    esp = r.uniform(-0.04, 0.12) * tam                       # espaçamento entre letras
    larg = int(sum(f.getlength(ch) + esp for ch in txt)) + tam * 2
    alt = int(tam * 3.2)
    im = Image.new('L', (larg, alt), 255); d = ImageDraw.Draw(im)
    tinta = r.randint(0, 90)
    x = tam; y0 = int(tam * 1.0); onda = r.uniform(0, 0.03) * tam
    bb = f.getbbox('0'); cdig = y0 + (bb[1] + bb[3]) / 2; hdig = bb[3] - bb[1]   # centro e altura do dígito
    if r.random() < 0.4:
        xa = tam + r.uniform(0, 0.35) * larg; d.rounded_rectangle([xa, cdig - hdig * r.uniform(0.6, 0.9), xa + r.uniform(4, 12) * tam, cdig + hdig * r.uniform(0.6, 0.9)], radius=tam // 3, fill=r.randint(150, 225))
    xs = []
    for i, ch in enumerate(txt):
        d.text((x, y0 + onda * np.sin(i / 3)), ch, font=f, fill=tinta)
        xs.append(x); x += f.getlength(ch) + esp
    # vizinhas de cima/baixo aparecendo no recorte (como no recorte de verdade)
    for dy in (-1, 1):
        if r.random() < 0.55:
            viz, _ = texto_linha(r)
            d.text((tam + r.uniform(-3, 3) * tam, y0 + dy * tam * r.uniform(1.0, 1.3)), viz, font=f, fill=r.randint(0, 90))
    return im, xs, cdig, hdig

def estragar(r, im, tam):
    W, H = im.size
    if r.random() < 0.7:   # inclinação: no máximo ~1/5 da altura de diferença entre as pontas
        lim = np.degrees(np.arctan(0.2 * H / max(1, W / 2))); im = im.rotate(r.uniform(-lim, lim), fillcolor=255, resample=Image.BICUBIC)
    if r.random() < 0.35:   # tinta fraca
        im = ImageEnhance.Contrast(im).enhance(r.uniform(0.15, 0.6)); im = ImageEnhance.Brightness(im).enhance(r.uniform(1.0, 1.35))
    if r.random() < 0.3:    # tinta grossa / fina
        im = im.filter(ImageFilter.MinFilter(3) if r.random() < 0.5 else ImageFilter.MaxFilter(3))
    d = ImageDraw.Draw(im)
    if r.random() < 0.25:   # riscos de caneta (o modelo vê cinza; caneta azul fica escura)
        for _ in range(r.randint(1, 2)):
            x = r.uniform(0, W); d.line([(x, 0), (x + r.uniform(-H, H), H)], fill=r.randint(20, 120), width=r.randint(2, 5))
    if r.random() < 0.2:    # traço de "conferido" no fim / sublinhado
        y = r.uniform(0.55, 0.85) * H; x = r.uniform(0, W * 0.8); d.line([(x, y), (x + r.uniform(20, 120), y + r.uniform(-4, 4))], fill=r.randint(30, 140), width=r.randint(1, 3))
    if r.random() < 0.25:   # faixa branca vertical do scanner
        x = r.uniform(0, W); d.rectangle([x, 0, x + r.uniform(2, tam * 0.5), H], fill=255)
    if r.random() < 0.3:    # régua (linha horizontal) encostando nas letras
        y = r.choice([r.uniform(0.25, 0.35), r.uniform(0.7, 0.8)]) * H; d.line([(0, y), (W, y)], fill=r.randint(0, 80), width=r.randint(1, 2))
    if r.random() < 0.7: im = im.filter(ImageFilter.GaussianBlur(r.uniform(0.3, 2.6) * tam / 25))
    a = np.asarray(im, dtype=np.float32)
    if r.random() < 0.5: a = a + np.random.default_rng(r.randint(0, 1 << 30)).normal(0, r.uniform(3, 22), a.shape)
    if r.random() < 0.15:   # pontinhos de sujeira
        rng = np.random.default_rng(r.randint(0, 1 << 30)); n = rng.integers(5, 60)
        a[rng.integers(0, a.shape[0], n), rng.integers(0, a.shape[1], n)] = rng.uniform(0, 120, n)
    im = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
    if r.random() < 0.4:    # JPEG de scanner
        b = io.BytesIO(); s = r.uniform(0.5, 1.0); p = im.resize((max(8, int(W * s)), max(8, int(H * s))))
        p.save(b, 'JPEG', quality=r.randint(20, 75)); im = Image.open(b).convert('L').resize((W, H))
    return im

def amostra(r, H=32):
    """imagem (H × largura variável, float 0..1, 1 = papel) + rótulo"""
    for _ in range(20):
        a, lab = _amostra(r, H)
        # rótulo com texto que sumiu de vez (tinta fraquíssima): descarta
        if not lab or a[H // 4: 3 * H // 4].min() < 0.62: return a, lab
    return a, lab

def _amostra(r, H):
    txt, tipo = texto_linha(r)
    tam = r.randint(20, 30)
    im, xs, cdig, hdig = desenhar(r, txt, tam)
    # recorte como na extensão: janela que começa um pouco antes e termina em qualquer ponto (corta letras)
    n = len(txt)
    i0 = 0 if r.random() < 0.5 else r.randint(0, max(0, min(n - 1, 3)))
    i1 = n if r.random() < 0.3 else r.randint(min(n, i0 + 12), n)
    x0 = max(0, int(xs[i0] - r.uniform(0.2, 2.5) * tam)) if i0 < n else 0
    x1 = int(xs[i1 - 1] + tam * 0.7 + r.uniform(0, 1.5) * tam) if i1 > 0 else im.width
    # rótulo só do que ficou inteiro no recorte
    lab = rotulo(txt[i0:i1])
    cy = cdig + (r.uniform(-0.15, 0.15) if r.random() < 0.75 else r.uniform(-0.38, 0.38)) * hdig; meia = hdig * r.uniform(0.62, 0.95)
    im = im.crop((x0, int(cy - meia), min(im.width, x1), int(cy + meia)))
    im = estragar(r, im, tam)
    esticar = r.uniform(0.75, 1.55)   # largura: o modelo aprende a ler esticado (ajuda nos dígitos repetidos)
    w = max(16, int(im.width * H / im.height * esticar))
    im = im.resize((w, H), Image.BILINEAR)
    return np.asarray(im, dtype=np.float32) / 255.0, lab

if __name__ == '__main__':
    r = random.Random(1)
    ims = []
    for k in range(14):
        a, lab = amostra(r); print(k, lab, a.shape)
        ims.append(Image.fromarray((a * 255).astype(np.uint8)))
    W = max(i.width for i in ims); g = Image.new('L', (W, 36 * len(ims)), 200)
    for k, i in enumerate(ims): g.paste(i, (0, k * 36))
    g.save('/tmp/amostras_sint.png')
