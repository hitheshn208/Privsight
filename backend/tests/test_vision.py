import base64
from io import BytesIO

from PIL import Image

from app.config import IMAGE_MAX_SIDE
from app.vision import compress_image


def _b64(fmt: str, size: tuple[int, int]) -> str:
    buf = BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(buf, format=fmt)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_small_jpeg_passes_through_unchanged():
    b64 = _b64("JPEG", (IMAGE_MAX_SIDE, IMAGE_MAX_SIDE // 2))
    assert compress_image(b64) == f"data:image/jpeg;base64,{b64}"


def test_large_png_is_resized_to_jpeg():
    out = compress_image(_b64("PNG", (IMAGE_MAX_SIDE * 2, IMAGE_MAX_SIDE)))
    assert out.startswith("data:image/jpeg;base64,")
    img = Image.open(BytesIO(base64.b64decode(out.split(",", 1)[1])))
    assert max(img.size) == IMAGE_MAX_SIDE
