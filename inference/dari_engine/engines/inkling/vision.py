"""Inkling 2's vision tower: images to one language model embedding per 40px cell.

Follows the publisher's reference (transformers ``Inkling2VisionModel`` and
``Inkling2ImageProcessor``): an image is padded to a grid of 40px cells
(resized only past the 4096px sides the publisher recommends), each cell is
four 20px patches, and a 23-layer ViT with axial
rotary positions encodes every image separately behind a class token. A
two-layer projector turns each cell's four patch states into one embedding,
which replaces that cell's placeholder token after the text embedding norm.
"""

import base64
import binascii
import io
import json
import math

import mlx.core as mx
import numpy as np

CELL = 40  # Pixels per side of one image token.
PATCH = 20
MERGE = CELL // PATCH
LARGEST = 4096  # Longest side the publisher recommends; larger images shrink to it.
HEADS = 16
EPS = 1e-5


def decode(url, cells=None):
    """The pixels of a ``data:image/...;base64,`` URL, as the processor sees
    them, shrunk to at most *cells* image tokens when that is given."""
    from PIL import Image

    header, _, data = url.partition(",")
    if not header.startswith("data:image/") or not header.endswith(";base64"):
        raise ValueError("Expected images as base64 data URLs")
    try:
        image = Image.open(io.BytesIO(base64.b64decode(data, validate=True)))
        image.load()
    except (binascii.Error, OSError) as error:
        raise ValueError(f"Unreadable image: {error}") from None
    scale = min(1, LARGEST / max(image.size))
    if cells is not None:
        # The cells of an image are the area its sides' 40px squares cover.
        scale = min(
            scale, math.sqrt(cells * CELL * CELL / (image.width * image.height))
        )
    most = math.inf if cells is None else max(1, cells)

    def size(scale):
        return max(1, int(image.width * scale)), max(1, int(image.height * scale))

    # The area bound can still leave partial cells on both sides past *most*.
    while math.prod(math.ceil(side / CELL) for side in size(scale)) > most:
        scale *= 0.95
    if scale < 1:
        image = image.resize(size(scale), Image.Resampling.BICUBIC)
    if image.has_transparency_data:
        rgba = np.asarray(image.convert("RGBA"), dtype=np.int32)
        # Transparency shows as the reference's 8px gray checkerboard.
        rows = np.arange(rgba.shape[0])[:, None] // 8
        columns = np.arange(rgba.shape[1])[None, :] // 8
        background = np.where((rows + columns) % 2 == 0, 204, 153)[..., None]
        alpha = rgba[..., 3:]
        rgb = (rgba[..., :3] * alpha + background * (255 - alpha) + 127) // 255
        return rgb.astype(np.uint8)
    return np.asarray(image.convert("RGB"))


def cells(pixels):
    """(rows, columns) and one normalized 40x40x3 cell per image token, in raster order."""
    height, width, _ = pixels.shape
    rows, columns = math.ceil(height / CELL), math.ceil(width / CELL)
    padded = np.full((rows * CELL, columns * CELL, 3), -1.0, np.float32)
    padded[:height, :width] = pixels
    padded = (padded / 255 - 0.5) / 0.5
    grid = padded.reshape(rows, CELL, columns, CELL, 3).transpose(0, 2, 1, 3, 4)
    return (rows, columns), grid.reshape(-1, CELL, CELL, 3)


def taps(index, size, side):
    """Bilinear taps into a learned table of *side* positions, as F.interpolate
    (align_corners=False) resamples it to *size* positions."""
    source = (index + 0.5) * side / size - 0.5
    floor = np.floor(source)
    raw = floor[:, None] + np.arange(2)
    weights = np.clip(1 - np.abs(source[:, None] - raw), 0, None)
    return np.clip(raw, 0, side - 1).astype(np.int32), weights.astype(np.float32)


def layout(rows, columns, side):
    """Each patch's (row, column), merge blocks in raster order and the four
    patches of a block within it, and its position-table taps and weights."""
    height, width = rows * MERGE, columns * MERGE
    block_row, block_col, in_row, in_col = np.meshgrid(
        np.arange(rows),
        np.arange(columns),
        np.arange(MERGE),
        np.arange(MERGE),
        indexing="ij",
    )
    row = (block_row * MERGE + in_row).ravel()
    col = (block_col * MERGE + in_col).ravel()
    row_taps, row_weights = taps(row, height, side)
    col_taps, col_weights = taps(col, width, side)
    index = (row_taps[:, :, None] * side + col_taps[:, None, :]).reshape(-1, 4)
    weight = (row_weights[:, :, None] * col_weights[:, None, :]).reshape(-1, 4)
    return row, col, index, weight


def rotary(row, col, head):
    """Axial rotary angles, class token at (0, 0) and patches 1-indexed."""
    rows = np.concatenate([[0], row + 1]).astype(np.float32)
    cols = np.concatenate([[0], col + 1]).astype(np.float32)
    spatial = head // 2
    inv = 1.0 / (10000.0 ** (np.arange(0, spatial, 2, dtype=np.float32) / spatial))
    angles = np.concatenate([cols[:, None] * inv, rows[:, None] * inv], axis=-1)
    angles = np.repeat(angles, 2, axis=-1)
    return mx.array(np.cos(angles)), mx.array(np.sin(angles))


def rotate(x, cos, sin):
    pairs = x.reshape(*x.shape[:-1], -1, 2)
    turned = mx.stack([-pairs[..., 1], pairs[..., 0]], axis=-1).reshape(x.shape)
    return x * cos + turned * sin


class Vision:
    def __init__(self, path):
        """Loads the bf16 vision tower from the snapshot's shards."""
        prefix = "model.visual."
        index = json.loads((path / "model.safetensors.index.json").read_text())
        shards = {v for k, v in index["weight_map"].items() if k.startswith(prefix)}
        if not shards:
            raise ValueError("Snapshot does not contain the Inkling vision tower")
        self.w = {
            k[len(prefix) :].removeprefix("backbone."): v
            for shard in sorted(shards)
            for k, v in mx.load(str(path / shard)).items()
            if k.startswith(prefix)
        }
        mx.eval(self.w)
        self.layers = 1 + max(
            int(k.split(".")[1]) for k in self.w if k.startswith("layers.")
        )
        self.side = math.isqrt(self.w["embeddings.position_embedding"].shape[0])

    @staticmethod
    def grid(pixels):
        """(rows, columns) of an image's cells, one prompt token each."""
        return math.ceil(pixels.shape[0] / CELL), math.ceil(pixels.shape[1] / CELL)

    def linear(self, name, x):
        y = x @ self.w[name + ".weight"].T
        bias = self.w.get(name + ".bias")
        return y if bias is None else y + bias

    def norm(self, name, x):
        return mx.fast.layer_norm(
            x, self.w[name + ".weight"], self.w[name + ".bias"], EPS
        )

    def __call__(self, pixels):
        """One embedding per image token, (tokens, 2304), for an image's pixels."""
        (rows, columns), grid = cells(pixels)
        patches = grid.reshape(-1, MERGE, PATCH, MERGE, PATCH, 3).transpose(
            0, 1, 3, 2, 4, 5
        )
        x = self.linear(
            "embeddings.patch_embedding",
            mx.array(patches.reshape(-1, PATCH * PATCH * 3)),
        )
        row, col, index, weight = layout(rows, columns, self.side)
        table = self.w["embeddings.position_embedding"]
        x = x + (table[mx.array(index)] * mx.array(weight)[..., None]).sum(1)
        cls = (
            self.w["embeddings.class_embedding"]
            + self.w["embeddings.cls_position_embedding"]
        )
        x = self.norm("ln_pre", mx.concatenate([cls[None].astype(x.dtype), x]))
        width = x.shape[-1]
        head = width // HEADS
        cos, sin = rotary(row, col, head)
        cos, sin = cos[:, None], sin[:, None]
        for i in range(self.layers):
            p = f"layers.{i}."
            h = self.norm(p + "ln_1", x)
            q, k, v = (
                self.linear(p + f"self_attn.{name}_proj", h).reshape(-1, HEADS, head)
                for name in "qkv"
            )
            q, k = rotate(q, cos, sin), rotate(k, cos, sin)
            attended = mx.fast.scaled_dot_product_attention(
                *(t.transpose(1, 0, 2)[None] for t in (q, k, v)), scale=head**-0.5
            )
            attended = attended[0].transpose(1, 0, 2).reshape(-1, width)
            x = x + self.w[p + "ls_1.gamma"] * self.linear(
                p + "self_attn.out_proj", attended
            )
            h = self.linear(p + "mlp.c_fc", self.norm(p + "ln_2", x))
            x = x + self.w[p + "ls_2.gamma"] * self.linear(p + "mlp.c_proj", gelu(h))
        merged = x[1:].reshape(-1, MERGE * MERGE * width)
        return self.linear("proj_out", gelu(self.linear("proj_in", merged)))


def gelu(x):
    return x * (1 + mx.erf(x / math.sqrt(2))) / 2
