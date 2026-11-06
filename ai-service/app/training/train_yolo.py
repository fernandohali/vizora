"""Pipeline de Treinamento e Calibração Ativa da IA (Ultralytics YOLO).
Coleta amostras de objetos falsos positivos marcados pelo operador e calibra o modelo
usando background images (imagens de fundo sem pessoas) e fine-tuning.
"""
import os
import json
import shutil
import glob
from pathlib import Path

def prepare_yolo_dataset(base_dir="/app/data/snapshots", output_dir="/app/data/training_dataset"):
    """
    Prepara dataset YOLO com imagens de fundo (background images) contendo
    os objetos marcados como falsos positivos pelo operador.
    """
    base_path = Path(base_dir)
    negatives_dir = base_path / "training_negatives"
    out_path = Path(output_dir)
    images_train = out_path / "images" / "train"
    images_val = out_path / "images" / "val"
    labels_train = out_path / "labels" / "train"
    labels_val = out_path / "labels" / "val"

    for d in [images_train, images_val, labels_train, labels_val]:
        d.mkdir(parents=True, exist_ok=True)

    negative_images = list(negatives_dir.glob("*.jpg")) + list(negatives_dir.glob("*.png"))
    if not negative_images:
        return {
            "status": "empty",
            "message": "Nenhuma amostra de objeto/falso positivo coletada ainda para treinamento.",
            "samples_count": 0
        }

    # Distribui 80% train, 20% val
    split_idx = max(1, int(len(negative_images) * 0.8))
    train_imgs = negative_images[:split_idx]
    val_imgs = negative_images[split_idx:] if len(negative_images) > 1 else train_imgs

    for img in train_imgs:
        dest = images_train / img.name
        shutil.copy2(str(img), str(dest))
        # Arquivo de label vazio (0 anotações) indica para o YOLO que é imagem de fundo (background)
        lbl = labels_train / f"{img.stem}.txt"
        lbl.write_text("")

    for img in val_imgs:
        dest = images_val / img.name
        shutil.copy2(str(img), str(dest))
        lbl = labels_val / f"{img.stem}.txt"
        lbl.write_text("")

    # Cria arquivo dataset.yaml para o Ultralytics
    yaml_content = f"""path: {out_path.as_posix()}
train: images/train
val: images/val
names:
  0: person
"""
    yaml_file = out_path / "dataset.yaml"
    yaml_file.write_text(yaml_content)

    return {
        "status": "ready",
        "train_samples": len(train_imgs),
        "val_samples": len(val_imgs),
        "total_samples": len(negative_images),
        "dataset_yaml": str(yaml_file),
    }

def train_background_calibration(dataset_yaml="/app/data/training_dataset/dataset.yaml",
                                 base_model="yolo11n-seg.pt", epochs=5, imgsz=384):
    """
    Executa o fine-tuning leve para ensinar a rede a suprimir falsos positivos
    nas imagens de fundo dos objetos coletados.
    """
    from ultralytics import YOLO

    if not Path(dataset_yaml).exists():
        prep = prepare_yolo_dataset()
        if prep["status"] == "empty":
            return prep
        dataset_yaml = prep["dataset_yaml"]

    model = YOLO(base_model)
    # Treina poucas épocas com learning rate baixo para calibração sem sobreajuste
    results = model.train(
        data=dataset_yaml,
        epochs=epochs,
        imgsz=imgsz,
        batch=4,
        workers=1,
        lr0=0.001,
        lrf=0.01,
        project="/app/data/training_runs",
        name="calibrated_yolo",
        exist_ok=True,
        verbose=False
    )
    return {
        "status": "completed",
        "epochs": epochs,
        "weights": str(Path("/app/data/training_runs/calibrated_yolo/weights/best.pt"))
    }

if __name__ == "__main__":
    prep = prepare_yolo_dataset()
    print("Dataset:", prep)
