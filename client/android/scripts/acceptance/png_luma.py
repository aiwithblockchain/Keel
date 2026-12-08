#!/usr/bin/env python3
"""Compute mean luminance and near-black ratio of a PNG using only stdlib.

Usage: python3 -I png_luma.py <file.png>
Prints JSON: {width, height, bitDepth, colorType, meanLuma, blackRatio, sampled}

Supports non-interlaced, 8-bit grayscale/RGB/RGBA/palette PNGs, which is what
`adb exec-out screencap -p` produces on Android. Rejects anything else loudly.
"""

import json
import struct
import sys
import zlib


def paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def unfilter(data, width, height, bpp):
    stride = width * bpp
    out = bytearray(stride * height)
    prev = bytearray(stride)
    pos = 0
    for y in range(height):
        if pos >= len(data):
            raise ValueError("truncated IDAT")
        f = data[pos]
        pos += 1
        row = bytearray(data[pos : pos + stride])
        if len(row) != stride:
            raise ValueError("truncated scanline")
        pos += stride
        if f == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 255
        elif f == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 255
        elif f == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 255
        elif f == 4:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                upleft = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + paeth(left, prev[i], upleft)) & 255
        elif f != 0:
            raise ValueError(f"unknown PNG filter {f}")
        base = y * stride
        out[base : base + stride] = row
        prev = row
    return out


def main():
    path = sys.argv[1]
    raw = open(path, "rb").read()
    signature = b"\x89PNG\r\n\x1a\n"
    start = raw.find(signature)
    if start < 0:
        raise SystemExit("not a PNG (signature not found)")
    # Some foldable devices prefix screencap output with an ASCII warning;
    # decode from wherever the signature actually starts.
    pos = start + len(signature)
    width = height = bit_depth = color_type = interlace = None
    idat = bytearray()
    palette = []
    while pos + 8 <= len(raw):
        length = struct.unpack_from(">I", raw, pos)[0]
        kind = raw[pos + 4 : pos + 8]
        body = raw[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if kind == b"IHDR":
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(
                ">IIBBBBB", body
            )
            if comp != 0 or filt != 0:
                raise SystemExit("unsupported PNG compression/filter")
        elif kind == b"PLTE":
            palette = [tuple(body[i : i + 3]) for i in range(0, len(body), 3)]
        elif kind == b"IDAT":
            idat.extend(body)
        elif kind == b"IEND":
            break

    if interlace != 0:
        raise SystemExit("interlaced PNG is not supported")
    if bit_depth != 8:
        raise SystemExit(f"unsupported bit depth {bit_depth}")

    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color_type)
    if channels is None:
        raise SystemExit(f"unsupported color type {color_type}")

    pixels = unfilter(zlib.decompress(bytes(idat)), width, height, channels)
    stride = width * channels

    total = 0
    black = 0
    sampled = 0
    # Sample at most ~1M pixels on very large screenshots; still representative.
    step_px = max(1, (width * height) // 1_000_000)

    def luma_at(x, y):
        offset = y * stride + x * channels
        if color_type in (0, 4):
            return pixels[offset]
        if color_type == 3:
            index = pixels[offset]
            r, g, b = palette[index] if index < len(palette) else (0, 0, 0)
            return int(0.2126 * r + 0.7152 * g + 0.0722 * b)
        r = pixels[offset]
        g = pixels[offset + 1]
        b = pixels[offset + 2]
        return int(0.2126 * r + 0.7152 * g + 0.0722 * b)

    count = 0
    for y in range(height):
        for x in range(width):
            if count % step_px != 0:
                count += 1
                continue
            lum = luma_at(x, y)
            total += lum
            if lum < 16:
                black += 1
            sampled += 1
            count += 1

    print(
        json.dumps(
            {
                "width": width,
                "height": height,
                "bitDepth": bit_depth,
                "colorType": color_type,
                "meanLuma": round(total / sampled, 2) if sampled else None,
                "blackRatio": round(black / sampled, 4) if sampled else None,
                "sampled": sampled,
            }
        )
    )


if __name__ == "__main__":
    main()
