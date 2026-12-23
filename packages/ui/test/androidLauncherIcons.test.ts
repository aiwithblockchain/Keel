import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inflateSync } from "node:zlib";

/**
 * Android ships its launcher icons as checked-in mipmap PNGs generated from
 * the iOS 1024px master. These guards pin the density matrix, PNG color modes,
 * transparent/background masks, adaptive safe-zone optical sizing and the
 * design source exports so a partial regeneration cannot silently break the
 * launcher. PNGs are decoded here with node:zlib because the UI test runner
 * has no image library.
 */
interface PngImage {
  width: number;
  height: number;
  colorType: number;
  pixels: Buffer;
}

const RES_ROOT =
  "client/android/src-tauri/gen/android/app/src/main/res";
const DESIGN_ROOT = "design/logo/export";

const BACKGROUND = [11, 18, 32] as const;
const WHITE = [255, 255, 255] as const;
const CYAN = [94, 234, 212] as const;

const DENSITIES = [
  { name: "mdpi", launcher: 48, adaptive: 108 },
  { name: "hdpi", launcher: 72, adaptive: 162 },
  { name: "xhdpi", launcher: 96, adaptive: 216 },
  { name: "xxhdpi", launcher: 144, adaptive: 324 },
  { name: "xxxhdpi", launcher: 192, adaptive: 432 },
] as const;

const pngCache = new Map<string, PngImage>();

function repoUrl(path: string): URL {
  return new URL(`../../../${path}`, import.meta.url);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  return pb <= pc ? b : c;
}

function readPng(path: string): PngImage {
  const cached = pngCache.get(path);
  if (cached) {
    return cached;
  }
  const file = readFileSync(repoUrl(path));
  assert.deepEqual(
    [...file.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `${path} is a PNG`,
  );
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset < file.length) {
    const length = file.readUInt32BE(offset);
    const type = file.toString("ascii", offset + 4, offset + 8);
    const data = file.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  assert.equal(bitDepth, 8, `${path} bit depth`);
  assert.equal(interlace, 0, `${path} non-interlaced`);
  assert.ok(
    colorType === 2 || colorType === 6,
    `${path} must be RGB or RGBA`,
  );
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[source];
    source += 1;
    const row = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source];
      source += 1;
      const left = x >= channels ? pixels[row + x - channels] : 0;
      const up = y > 0 ? pixels[row - stride + x] : 0;
      const upLeft =
        y > 0 && x >= channels ? pixels[row - stride + x - channels] : 0;
      let recon: number;
      if (filter === 0) {
        recon = value;
      } else if (filter === 1) {
        recon = value + left;
      } else if (filter === 2) {
        recon = value + up;
      } else if (filter === 3) {
        recon = value + ((left + up) >> 1);
      } else if (filter === 4) {
        recon = value + paeth(left, up, upLeft);
      } else {
        throw new Error(`unsupported PNG filter ${filter} in ${path}`);
      }
      pixels[row + x] = recon & 0xff;
    }
  }
  const image = { width, height, colorType, pixels };
  pngCache.set(path, image);
  return image;
}

function rgbaAt(
  image: PngImage,
  x: number,
  y: number,
): [number, number, number, number] {
  const channels = image.colorType === 6 ? 4 : 3;
  const offset = (y * image.width + x) * channels;
  if (channels === 4) {
    return [
      image.pixels[offset],
      image.pixels[offset + 1],
      image.pixels[offset + 2],
      image.pixels[offset + 3],
    ];
  }
  return [
    image.pixels[offset],
    image.pixels[offset + 1],
    image.pixels[offset + 2],
    255,
  ];
}

function mipmapPath(density: string, variant: string): string {
  return `${RES_ROOT}/mipmap-${density}/${variant}`;
}

test("Android launcher mipmaps cover every density with preserved sizes and modes", () => {
  for (const density of DENSITIES) {
    const expected: Array<[string, number, number]> = [
      ["ic_launcher.png", density.launcher, 2],
      ["ic_launcher_round.png", density.launcher, 6],
      ["ic_launcher_foreground.png", density.adaptive, 6],
      ["ic_launcher_background.png", density.adaptive, 2],
      ["ic_launcher_monochrome.png", density.adaptive, 6],
    ];
    for (const [name, size, colorType] of expected) {
      const path = mipmapPath(density.name, name);
      const image = readPng(path);
      assert.equal(image.width, size, `${path} width`);
      assert.equal(image.height, size, `${path} height`);
      assert.equal(
        image.colorType,
        colorType,
        `${path} must keep its ${colorType === 6 ? "RGBA" : "opaque RGB"} PNG mode`,
      );
    }
  }
});

test("adaptive icon XML and Android manifest reference the launcher layers", () => {
  for (const file of ["ic_launcher.xml", "ic_launcher_round.xml"]) {
    const xml = readFileSync(
      repoUrl(`${RES_ROOT}/mipmap-anydpi-v26/${file}`),
      "utf8",
    );
    for (const layer of [
      "@mipmap/ic_launcher_foreground",
      "@mipmap/ic_launcher_background",
      "@mipmap/ic_launcher_monochrome",
    ]) {
      assert.ok(xml.includes(layer), `${file} references ${layer}`);
    }
  }
  const manifest = readFileSync(
    repoUrl(
      "client/android/src-tauri/gen/android/app/src/main/AndroidManifest.xml",
    ),
    "utf8",
  );
  assert.match(manifest, /android:icon="@mipmap\/ic_launcher"/);
  assert.match(manifest, /android:roundIcon="@mipmap\/ic_launcher_round"/);
});

test("legacy, round and background launcher layers keep the deep brand background", () => {
  for (const density of DENSITIES) {
    const size = density.adaptive;
    const background = readPng(
      mipmapPath(density.name, "ic_launcher_background.png"),
    );
    let backgroundPixels = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const pixel = rgbaAt(background, x, y);
        assert.deepEqual(
          pixel,
          [BACKGROUND[0], BACKGROUND[1], BACKGROUND[2], 255],
          `background pixel (${x},${y}) in ${density.name}`,
        );
        backgroundPixels += 1;
      }
    }
    assert.equal(backgroundPixels, size * size);

    const legacy = readPng(mipmapPath(density.name, "ic_launcher.png"));
    const legacySize = density.launcher;
    for (const [x, y] of [
      [0, 0],
      [legacySize - 1, 0],
      [0, legacySize - 1],
      [legacySize - 1, legacySize - 1],
    ]) {
      assert.deepEqual(
        rgbaAt(legacy, x, y),
        [BACKGROUND[0], BACKGROUND[1], BACKGROUND[2], 255],
        `legacy corner (${x},${y}) in ${density.name}`,
      );
    }
    let hasWhite = false;
    let hasCyan = false;
    for (let y = 0; y < legacySize; y += 1) {
      for (let x = 0; x < legacySize; x += 1) {
        const pixel = rgbaAt(legacy, x, y);
        hasWhite ||=
          pixel[0] === WHITE[0] &&
          pixel[1] === WHITE[1] &&
          pixel[2] === WHITE[2];
        hasCyan ||=
          pixel[0] === CYAN[0] && pixel[1] === CYAN[1] && pixel[2] === CYAN[2];
      }
    }
    assert.ok(hasWhite, `${density.name} legacy launcher contains the white bar`);
    assert.ok(hasCyan, `${density.name} legacy launcher contains the cyan chevron`);

    const round = readPng(mipmapPath(density.name, "ic_launcher_round.png"));
    for (const [x, y] of [
      [0, 0],
      [legacySize - 1, 0],
      [0, legacySize - 1],
      [legacySize - 1, legacySize - 1],
    ]) {
      assert.equal(
        rgbaAt(round, x, y)[3],
        0,
        `round corner (${x},${y}) is transparent in ${density.name}`,
      );
    }
    assert.equal(
      rgbaAt(round, legacySize / 2, legacySize / 2)[3],
      255,
      `round center is opaque in ${density.name}`,
    );
    for (const [x, y] of [
      [legacySize / 2, 0],
      [legacySize / 2, legacySize - 1],
      [0, legacySize / 2],
      [legacySize - 1, legacySize / 2],
    ]) {
      assert.ok(
        rgbaAt(round, x, y)[3] >= 200,
        `round mask reaches the edge midpoint (${x},${y}) in ${density.name}`,
      );
    }
  }
});

test("adaptive foreground and monochrome are centered in the safe zone and single-color compliant", () => {
  for (const density of DENSITIES) {
    const size = density.adaptive;
    const safeRadius = (33 / 108) * size;
    const foreground = readPng(
      mipmapPath(density.name, "ic_launcher_foreground.png"),
    );
    const monochrome = readPng(
      mipmapPath(density.name, "ic_launcher_monochrome.png"),
    );
    for (const [name, image] of [
      ["foreground", foreground],
      ["monochrome", monochrome],
    ] as const) {
      for (const [x, y] of [
        [0, 0],
        [size - 1, 0],
        [0, size - 1],
        [size - 1, size - 1],
      ]) {
        assert.equal(
          rgbaAt(image, x, y)[3],
          0,
          `${name} corner (${x},${y}) is transparent in ${density.name}`,
        );
      }
    }

    let fgWhite = 0;
    let fgCyan = 0;
    let monoPixels = 0;
    let minX: number = size;
    let minY: number = size;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const fg = rgbaAt(foreground, x, y);
        const mono = rgbaAt(monochrome, x, y);
        assert.equal(
          fg[3],
          mono[3],
          `${density.name} monochrome alpha matches foreground at (${x},${y})`,
        );
        if (fg[3] === 0) {
          continue;
        }
        const radius = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
        assert.ok(
          radius <= safeRadius + 1e-6,
          `${density.name} foreground pixel (${x},${y}) radius ${radius.toFixed(2)} exceeds adaptive safe zone ${safeRadius.toFixed(2)}`,
        );
        if (fg[0] === WHITE[0] && fg[1] === WHITE[1] && fg[2] === WHITE[2]) {
          fgWhite += 1;
        }
        if (fg[0] === CYAN[0] && fg[1] === CYAN[1] && fg[2] === CYAN[2]) {
          fgCyan += 1;
        }
        // Blended edge pixels only ever mix the white bar and cyan chevron.
        const mix = (255 - fg[0]) / (WHITE[0] - CYAN[0]);
        assert.ok(
          mix >= 0 && mix <= 1 &&
            Math.abs(fg[1] - (255 + mix * (CYAN[1] - WHITE[1]))) <= 2 &&
            Math.abs(fg[2] - (255 + mix * (CYAN[2] - WHITE[2]))) <= 2,
          `${density.name} foreground pixel (${x},${y}) uses the brand glyph palette`,
        );
        assert.deepEqual(
          mono,
          [WHITE[0], WHITE[1], WHITE[2], mono[3]],
          `${density.name} monochrome pixel (${x},${y}) is pure white`,
        );
        monoPixels += 1;
        if (fg[3] >= 16) {
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x);
          maxY = Math.max(maxY, y);
        }
      }
    }
    assert.ok(fgWhite > 0, `${density.name} foreground contains the white bar`);
    assert.ok(fgCyan > 0, `${density.name} foreground contains the cyan chevron`);
    assert.ok(monoPixels > 0, `${density.name} monochrome is non-empty`);

    const glyphWidth = maxX - minX + 1;
    const glyphHeight = maxY - minY + 1;
    const heightRatio = glyphHeight / size;
    assert.ok(
      heightRatio >= 0.4 && heightRatio <= 0.47,
      `${density.name} glyph height ratio ${heightRatio.toFixed(3)} keeps the old adaptive optical size`,
    );
    assert.ok(
      glyphWidth / glyphHeight >= 0.85 && glyphWidth / glyphHeight <= 1.0,
      `${density.name} glyph keeps the new mark aspect ratio`,
    );
    const centerX = (minX + maxX + 1) / 2;
    const centerY = (minY + maxY + 1) / 2;
    assert.ok(
      Math.abs(centerX - size / 2) <= 1 && Math.abs(centerY - size / 2) <= 1,
      `${density.name} glyph center (${centerX},${centerY}) is centered in ${size}px`,
    );
  }
});

test("design Android source exports stay aligned with packaged mipmaps", () => {
  for (const density of DENSITIES) {
    const copies: Array<[string, string]> = [
      ["adaptive", "ic_launcher_background.png"],
      ["adaptive", "ic_launcher_foreground.png"],
      ["monochrome", "ic_launcher_monochrome.png"],
    ];
    for (const [folder, name] of copies) {
      const packaged = readFileSync(repoUrl(mipmapPath(density.name, name)));
      const exported = readFileSync(
        repoUrl(`${DESIGN_ROOT}/${folder}/mipmap-${density.name}/${name}`),
      );
      assert.ok(
        packaged.equals(exported),
        `${folder}/${density.name}/${name} matches the packaged mipmap`,
      );
    }
    const packaged = readPng(mipmapPath(density.name, "ic_launcher.png"));
    const exportPath = `${DESIGN_ROOT}/android/mipmap-${density.name}/ic_launcher.png`;
    const exported = readPng(exportPath);
    assert.equal(exported.width, packaged.width);
    assert.equal(exported.height, packaged.height);
    for (let y = 0; y < packaged.height; y += 1) {
      for (let x = 0; x < packaged.width; x += 1) {
        const p = rgbaAt(packaged, x, y);
        const e = rgbaAt(exported, x, y);
        assert.deepEqual(
          [e[0], e[1], e[2], e[3]],
          [p[0], p[1], p[2], 255],
          `legacy source export pixel (${x},${y}) in ${density.name}`,
        );
      }
    }
  }
});
