# pesos.npz → especialista.onnx (entrada [1,1,32,W] tinta=1; saída [1,T,14] probabilidades)
import sys, numpy as np, onnx
from onnx import helper, TensorProto, numpy_helper
sys.path.insert(0, __import__('os').path.dirname(__import__('os').path.abspath(__file__))); import modelo as M

def exportar(pesos, saida, fp16=False):
    p = dict(np.load(pesos)); nos, inits = [], []
    atual = 'x'
    for nome, kh, kw, ci, co, pool, modo in M.CAMADAS:
        w, b = p[nome + '_w'].astype(np.float32), p[nome + '_b'].astype(np.float32)
        inits += [numpy_helper.from_array(w, nome + '_w'), numpy_helper.from_array(b, nome + '_b')]
        ph = (0, 0) if modo == 'valid_h' else (kh // 2, kh - 1 - kh // 2); pw = (kw // 2, kw - 1 - kw // 2)
        nos.append(helper.make_node('Conv', [atual, nome + '_w', nome + '_b'], [nome], kernel_shape=[kh, kw], pads=[ph[0], pw[0], ph[1], pw[1]]))
        atual = nome
        if nome != 'out':
            nos.append(helper.make_node('Relu', [atual], [nome + '_r'])); atual = nome + '_r'
            if pool:
                nos.append(helper.make_node('MaxPool', [atual], [nome + '_p'], kernel_shape=list(pool), strides=list(pool))); atual = nome + '_p'
    inits.append(numpy_helper.from_array(np.array([2], np.int64), 'eixo_h'))
    nos += [helper.make_node('Squeeze', [atual, 'eixo_h'], ['sq']),
            helper.make_node('Transpose', ['sq'], ['tr'], perm=[0, 2, 1]),
            helper.make_node('Softmax', ['tr'], ['probs'], axis=2)]
    g = helper.make_graph(nos, 'especialista_digitos',
                          [helper.make_tensor_value_info('x', TensorProto.FLOAT, [1, 1, 32, 'W'])],
                          [helper.make_tensor_value_info('probs', TensorProto.FLOAT, [1, 'T', M.K])], inits)
    m = helper.make_model(g, opset_imports=[helper.make_opsetid('', 13)], producer_name='conferencia-laudos')
    m.ir_version = 8
    onnx.checker.check_model(m); onnx.save(m, saida)
    return saida

if __name__ == '__main__':
    print(exportar(sys.argv[1] if len(sys.argv) > 1 else './pesos.npz', sys.argv[2] if len(sys.argv) > 2 else './especialista.onnx'))
