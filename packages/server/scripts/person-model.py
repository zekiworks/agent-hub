"""Writes ui/person.bin, the model that finds the person in a camera's picture (ui/person.ts), from Google's MediaPipe
selfie segmenter for wide pictures (Apache License 2.0):

    curl -O https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter_landscape/float16/latest/selfie_segmenter_landscape.tflite
    uv run --with tflite --with numpy packages/server/scripts/person-model.py selfie_segmenter_landscape.tflite packages/server/ui/person.bin

The file: the length of the steps' JSON (4 bytes, little-endian), the JSON, then the weights as they are, 16-bit floats.
A step is [kind, number of its result, numbers of what it takes, and for a convolution its kernel's height and width,
stride, channels in and out, and where its weights and biases begin]. 0 is the picture.
"""

import json
import sys

import tflite

KINDS = {v: k for k, v in vars(tflite.BuiltinOperator).items() if isinstance(v, int)}
SIMPLE = {"HARD_SWISH": "hardswish", "RELU": "relu", "LOGISTIC": "sigmoid", "ADD": "add", "MUL": "mul", "MEAN": "mean", "RESIZE_BILINEAR": "double"}

model = tflite.Model.GetRootAsModel(open(sys.argv[1], "rb").read(), 0)
graph = model.Subgraphs(0)
shape = lambda i: [int(n) for n in graph.Tensors(i).ShapeAsNumpy()]
half: dict[int, int] = {}  # a dequantized tensor -> the 16-bit one it comes from
numbers = {int(graph.Inputs(0)): 0}
weights, steps = bytearray(), []


def put(tensor: int) -> int:
    at = len(weights) // 2
    weights.extend(model.Buffers(graph.Tensors(half[tensor]).Buffer()).DataAsNumpy().tobytes())
    return at


for i in range(graph.OperatorsLength()):
    op = graph.Operators(i)
    code = model.OperatorCodes(op.OpcodeIndex())
    kind = KINDS[max(code.BuiltinCode(), code.DeprecatedBuiltinCode())]
    takes, gives = [int(n) for n in op.InputsAsNumpy()], int(op.Outputs(0))
    if kind == "DEQUANTIZE":
        half[gives] = takes[0]
        continue
    number = numbers[gives] = len(numbers)
    if kind in SIMPLE:
        if kind == "RESIZE_BILINEAR":
            assert [n * 2 for n in shape(takes[0])[1:3]] == shape(gives)[1:3]
        steps.append([SIMPLE[kind], number, [numbers[n] for n in takes if n in numbers]])
        continue
    _, height, width, _ = shape(takes[1])
    stride = shape(takes[0])[1] // shape(gives)[1]
    if kind == "CUSTOM":
        assert code.CustomCode() == b"Convolution2DTransposeBias" and height == width == 2
        name = "unfold"
    else:
        name = {"CONV_2D": "conv", "DEPTHWISE_CONV_2D": "depthwise"}[kind]
    steps.append([name, number, [numbers[takes[0]]], height, width, stride, shape(takes[0])[3], shape(gives)[3], put(takes[1]), put(takes[2])])

head = json.dumps({"height": shape(int(graph.Inputs(0)))[1], "width": shape(int(graph.Inputs(0)))[2], "steps": steps}, separators=(",", ":")).encode()
head += b" " * (-len(head) % 4)
open(sys.argv[2], "wb").write(len(head).to_bytes(4, "little") + head + weights)
print(f"{len(steps)} steps, {len(weights) // 2} weights")
