"""Export the global-tracking ResNet18 appearance encoder to ONNX."""

from pathlib import Path

import torch
from torchvision.models import ResNet18_Weights, resnet18


def main() -> int:
    output = Path(__file__).resolve().parents[1] / "models" / "appearance-resnet18.onnx"
    output.parent.mkdir(parents=True, exist_ok=True)
    weights = ResNet18_Weights.DEFAULT
    model = resnet18(weights=weights)
    model.fc = torch.nn.Identity()
    model.eval()
    torch.set_num_threads(2)
    sample = torch.zeros((1, 3, 224, 224), dtype=torch.float32)
    torch.onnx.export(
        model,
        sample,
        str(output),
        input_names=["images"],
        output_names=["features"],
        opset_version=17,
        do_constant_folding=True,
        dynamo=False,
    )

    import onnxruntime as ort

    options = ort.SessionOptions()
    options.enable_mem_pattern = False
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    session = ort.InferenceSession(
        str(output), sess_options=options,
        providers=["DmlExecutionProvider", "CPUExecutionProvider"],
    )
    features = session.run(None, {"images": sample.numpy()})[0]
    print(f"Modelo: {output}")
    print(f"Provedores: {session.get_providers()}")
    print(f"Saida: {features.shape}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
