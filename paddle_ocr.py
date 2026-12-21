import json
import sys
from pathlib import Path

import pypdfium2 as pdfium
import torch
from PIL import Image, ImageOps
from transformers import AutoModelForImageTextToText, AutoProcessor


def pages(path):
    if path.suffix.lower() != ".pdf":
        with Image.open(path, formats=["JPEG", "PNG"]) as image:
            if image.width * image.height > 25_000_000:
                raise ValueError("Image too large")
            yield ImageOps.exif_transpose(image).convert("RGB")
        return

    with pdfium.PdfDocument(path) as document:
        if not 1 <= len(document) <= 25:
            raise ValueError("Expected 1 to 25 pages")
        for page in document:
            try:
                scale = min(3, 1800 / max(page.get_size()))
                yield page.render(scale=scale).to_pil().convert("RGB")
            finally:
                page.close()


@torch.inference_mode()
def extract(path):
    folder = Path(__file__).resolve().parent / "PaddleOCR-VL-1.6"
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    processor = AutoProcessor.from_pretrained(folder, local_files_only=True)
    model = AutoModelForImageTextToText.from_pretrained(
        folder, local_files_only=True, dtype=dtype
    ).to(device).eval()
    results = []
    for image in pages(path):
        messages = [{"role": "user", "content": [
            {"type": "image", "image": image},
            {"type": "text", "text": "OCR:"},
        ]}]
        inputs = processor.apply_chat_template(
            messages, add_generation_prompt=True, tokenize=True,
            return_dict=True, return_tensors="pt",
            images_kwargs={"size": {"shortest_edge": 112896, "longest_edge": 1003520}},
        ).to(device)
        output = model.generate(**inputs, max_new_tokens=4096, do_sample=False)
        tokens = output[0, inputs["input_ids"].shape[-1]:]
        if len(tokens) >= 4096:
            raise ValueError("OCR output truncated")
        results.append(processor.decode(tokens, skip_special_tokens=True).strip())
    return "\n\f\n".join(results)


if __name__ == "__main__":
    print(json.dumps(extract(Path(sys.argv[1]))))

