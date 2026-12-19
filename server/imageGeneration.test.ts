import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { deflateSync } from "node:zlib";
import {
  generateImage,
  type RasterLayersOptions,
} from "./_core/imageGeneration";
import { readRasterPng } from "./_core/rasterLayers";

const options: RasterLayersOptions = {
  prompt: "layered scene",
  outputMode: "raster_layers",
  model: "MODEL_GEMINI_NANO_BANANA_3",
};
function chunk(type: string, data: Buffer): Buffer {
  const bytes = Buffer.concat([Buffer.from(type, "latin1"), data]);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  bytes.copy(result, 4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}
type PngOptions = {
  width?: number;
  height?: number;
  colorType?: 0 | 2 | 3 | 4 | 6;
  transparency?: readonly number[];
};
function png(
  value = 1,
  { width = 1, height = 1, colorType = 6, transparency }: PngOptions = {}
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const row = Buffer.alloc(1 + width * channels);
  row[1] = colorType === 3 ? 0 : value;
  if (colorType === 4 || colorType === 6) row[channels] = 128;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    ...(colorType === 3 ? [chunk("PLTE", Buffer.from([value, 0, 0]))] : []),
    ...(transparency ? [chunk("tRNS", Buffer.from(transparency))] : []),
    chunk(
      "IDAT",
      deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const layer = (value = 1, options?: PngOptions) => ({
  mimeType: "image/png",
  b64Json: png(value, options).toString("base64"),
});
function requestFor(result: unknown, failedUpload = 0) {
  vi.stubEnv("MANUS_API_URL", "https://api.example/base/");
  vi.stubEnv("MANUS_API_KEY", "test-only");
  let uploads = 0;
  const request = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith("images.v1.ImageService/GenerateImage"))
      return new Response(JSON.stringify(result));
    if (target.includes("v1/storage/presign/put"))
      return new Response(
        JSON.stringify({ url: "https://upload.example/object" })
      );
    if (target === "https://upload.example/object" && init?.method === "PUT") {
      uploads++;
      return new Response("", { status: uploads === failedUpload ? 503 : 200 });
    }
    throw new Error("Unexpected URL");
  });
  vi.stubGlobal("fetch", request);
  return request;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("raster layer images", () => {
  it("keeps ordered inline PNGs in one unique public project storage group", async () => {
    const request = requestFor({ layers: [layer(1), layer(2)] });
    const result = await generateImage(options);
    expect(result.layers).toHaveLength(2);
    expectTypeOf(result.layers[0].mimeType).toEqualTypeOf<"image/png">();
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[0][0]).toBe(
      "https://api.example/base/images.v1.ImageService/GenerateImage"
    );
    const init = request.mock.calls[0][1]!;
    expect(init.headers).toMatchObject({
      "connect-protocol-version": "1",
      authorization: "Bearer test-only",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      ...options,
      outputMode: "GENERATE_IMAGE_OUTPUT_MODE_RASTER_LAYERS",
      originalImages: [],
    });
    const keys = [1, 3].map(
      i => new URL(request.mock.calls[i][0]).searchParams.get("path")!
    );
    expect(keys[0]).toMatch(
      /^public\/generated\/[0-9a-f-]{36}\/001_[0-9a-f]{8}\.png$/
    );
    expect(keys[1].split("/").slice(0, -1)).toEqual(
      keys[0].split("/").slice(0, -1)
    );
    expect(keys[1]).toMatch(/\/002_[0-9a-f]{8}\.png$/);
    for (let i = 0; i < 2; i++) {
      expect(result.layers[i]).toEqual({
        url: `/manus-storage/${keys[i]}`,
        mimeType: "image/png",
      });
      const put = request.mock.calls[2 + 2 * i][1]!;
      expect(put.headers).toEqual({ "Content-Type": "image/png" });
      expect(Buffer.from(await (put.body as Blob).arrayBuffer())).toEqual(
        png(i + 1)
      );
    }
    await generateImage(options);
    expect(
      new URL(request.mock.calls[6][0]).searchParams.get("path")!.split("/")[2]
    ).not.toBe(keys[0].split("/")[2]);
  });
  const invalidResults = [
    null,
    {},
    { layers: [] },
    { layers: [layer()] },
    { layers: [layer(), layer()], editableSvg: {} },
    { layers: [layer(), layer()], image: {} },
    { layers: [layer(), layer()], error: "upstream" },
    { layers: [layer(), layer()], url: "https://image.example" },
    ...[
      { ...layer(), url: "http://127.0.0.1/x" },
      { ...layer(), error: "failed" },
      { ...layer(), mimeType: "image/jpeg" },
      { mimeType: "image/png", b64Json: "%%%=" },
      { mimeType: "image/png", b64Json: "data:image/png;base64,AAAA" },
      { mimeType: "image/png", b64Json: "YWJj" },
      { ...layer(), b64Json: layer().b64Json + "\n" },
      { ...layer(), b64Json: png().subarray(0, 24).toString("base64") },
      { ...layer(), s3FileKey: "key" },
      { ...layer(), s3Bucket: "bucket" },
      null,
    ].map(bad => ({ layers: [layer(), bad] })),
  ];
  it.each(invalidResults)(
    "rejects malformed/mixed response without storage or URL fetch %#",
    async result => {
      const request = requestFor(result);
      await expect(generateImage(options)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
    }
  );
  it.each([
    ["different width", { width: 2 }],
    ["different height", { height: 2 }],
    ["RGB without transparency", { colorType: 2 }],
    ["grayscale without transparency", { colorType: 0 }],
    ["palette without transparency", { colorType: 3 }],
    ["fully opaque palette", { colorType: 3, transparency: [255] }],
  ] as const)(
    "rejects %s before writing even the first layer",
    async (_, foreground) => {
      const request = requestFor({
        layers: [layer(), layer(), layer(2, foreground)],
      });
      await expect(generateImage(options)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
    }
  );
  it.each([
    { colorType: 4 },
    { colorType: 6 },
    { colorType: 0, transparency: [0, 2] },
    { colorType: 2, transparency: [0, 2, 0, 0, 0, 0] },
    { colorType: 3, transparency: [128] },
  ] satisfies PngOptions[])(
    "accepts foreground PNG transparency %j over an RGB base",
    async foreground => {
      const request = requestFor({
        layers: [layer(1, { colorType: 2 }), layer(2, foreground)],
      });
      expect((await generateImage(options)).layers).toHaveLength(2);
      expect(request).toHaveBeenCalledTimes(5);
    }
  );
  it("rejects CRC corruption, malformed headers and missing IDAT", () => {
    const corrupt = png();
    corrupt[29] ^= 1;
    expect(() => readRasterPng(corrupt.toString("base64"))).toThrow();
    const highBitName = Buffer.concat([
      png().subarray(0, 8),
      chunk("\u00c9HDR", png().subarray(16, 29)),
      png().subarray(33),
    ]);
    expect(() => readRasterPng(highBitName.toString("base64"))).toThrow();
    const header = png().subarray(0, 33);
    const malformed = Buffer.concat([
      header,
      chunk("IDAT", Buffer.alloc(0)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => readRasterPng(malformed.toString("base64"))).toThrow();
  });
  it("does not impose a smaller cap than the service or treat an empty proto error as a failure", async () => {
    requestFor({
      layers: Array.from({ length: 33 }, () => layer()),
      error: "",
    });
    expect((await generateImage(options)).layers).toHaveLength(33);
  });
  it.each([1, 2])("does not regenerate when upload %i fails", async upload => {
    const request = requestFor({ layers: [layer(), layer()] }, upload);
    await expect(generateImage(options)).rejects.toThrow("Storage upload");
    expect(
      request.mock.calls.filter(([url]) =>
        String(url).endsWith("GenerateImage")
      )
    ).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1 + 2 * upload);
  });
  it("does not regenerate after a presign failure", async () => {
    const request = requestFor({ layers: [layer(), layer()] });
    request
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ layers: [layer(), layer()] }))
      )
      .mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(generateImage(options)).rejects.toThrow("Storage presign");
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, "MODEL_GPT_IMAGE_2"])(
    "requires an explicit NB3 model %s",
    async model => {
      const request = requestFor({ layers: [layer(), layer()] });
      await expect(
        generateImage({ ...options, model } as RasterLayersOptions)
      ).rejects.toThrow("explicit");
      expect(request).not.toHaveBeenCalled();
    }
  );
  it("preserves ordinary default and base64 image behavior and inferred url", async () => {
    const request = requestFor({ image: layer() });
    const result = await generateImage({ prompt: "ordinary" });
    expectTypeOf(result).toEqualTypeOf<{ url?: string }>();
    expect(result.url).toMatch(/^\/manus-storage\/public\/generated\//);
    expect(JSON.parse(String(request.mock.calls[0][1]!.body))).toEqual({
      prompt: "ordinary",
      originalImages: [],
      model: "MODEL_GPT_IMAGE_2",
      quality: "medium",
    });
    expect(result).not.toHaveProperty("layers");
  });
  it("rejects an HTTP generation error without storage", async () => {
    const request = requestFor({});
    request.mockResolvedValueOnce(new Response("", { status: 502 }));
    await expect(generateImage(options)).rejects.toThrow(
      "Image generation request failed"
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
});
