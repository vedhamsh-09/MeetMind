/**
 * Image generation helper using internal ImageService
 *
 * Example usage:
 *   const { url: imageUrl } = await generateImage({
 *     prompt: "A serene landscape with mountains"
 *   });
 *
 * For editing:
 *   const { url: imageUrl } = await generateImage({
 *     prompt: "Add a rainbow to this landscape",
 *     originalImages: [{
 *       url: "https://example.com/original.jpg",
 *       mimeType: "image/jpeg"
 *     }]
 *   });
 */
import { randomUUID } from "node:crypto";
import { storagePutPublic } from "../storage";
import { ENV } from "./env";
import { readRasterPng } from "./rasterLayers";

// Default model for generated sites. "MODEL_GPT_IMAGE_2" is the forge images.v1
// enum for GPT Image 2 (id: gpt-image-2). If omitted, forge falls back to Gemini 2.5 Flash.
const DEFAULT_IMAGE_MODEL = "MODEL_GPT_IMAGE_2";
const DEFAULT_IMAGE_QUALITY = "medium";

type ImageOptions = {
  prompt: string;
  originalImages?: Array<{
    url?: string;
    b64Json?: string;
    mimeType?: string;
  }>;
  /** Forge image model enum, e.g. "MODEL_GPT_IMAGE_2". Defaults to GPT Image 2. */
  model?: string;
  /** Generation quality, e.g. "medium" | "high". Defaults to "medium" for GPT Image 2. */
  quality?: string;
};

export type RasterLayersOptions = Omit<ImageOptions, "model"> & {
  outputMode: "raster_layers";
  model: "MODEL_GEMINI_NANO_BANANA_3";
};
export type OrdinaryImageOptions = ImageOptions & { outputMode?: undefined };
export type GenerateImageOptions = OrdinaryImageOptions;
export type AnyGenerateImageOptions =
  | GenerateImageOptions
  | RasterLayersOptions;

export type GenerateImageResponse = {
  url?: string;
};

export type RasterLayersResponse = {
  layers: Array<{ url: string; mimeType: "image/png" }>;
};

export function generateImage(
  options: RasterLayersOptions
): Promise<RasterLayersResponse>;
export function generateImage(
  options: GenerateImageOptions
): Promise<GenerateImageResponse>;
export function generateImage(
  options: AnyGenerateImageOptions
): Promise<GenerateImageResponse | RasterLayersResponse>;
export async function generateImage(
  options: AnyGenerateImageOptions
): Promise<GenerateImageResponse | RasterLayersResponse> {
  const raster = options.outputMode === "raster_layers";
  if (
    (options.outputMode !== undefined && !raster) ||
    (raster && options.model !== "MODEL_GEMINI_NANO_BANANA_3")
  ) {
    throw new Error(
      "Raster layers require explicit MODEL_GEMINI_NANO_BANANA_3"
    );
  }
  if (!ENV.forgeApiUrl) {
    throw new Error("MANUS_API_URL is not configured");
  }
  if (!ENV.forgeApiKey) {
    throw new Error("MANUS_API_KEY is not configured");
  }

  // Build the full URL by appending the service path to the base URL
  const baseUrl = ENV.forgeApiUrl.endsWith("/")
    ? ENV.forgeApiUrl
    : `${ENV.forgeApiUrl}/`;
  const fullUrl = new URL(
    "images.v1.ImageService/GenerateImage",
    baseUrl
  ).toString();

  const model = options.model ?? DEFAULT_IMAGE_MODEL;
  const quality =
    options.quality ??
    (model === DEFAULT_IMAGE_MODEL ? DEFAULT_IMAGE_QUALITY : undefined);

  const response = await fetch(fullUrl, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "connect-protocol-version": "1",
      authorization: `Bearer ${ENV.forgeApiKey}`,
    },
    body: JSON.stringify({
      prompt: options.prompt,
      originalImages: options.originalImages || [],
      model,
      ...(quality ? { quality } : {}),
      ...(raster
        ? { outputMode: "GENERATE_IMAGE_OUTPUT_MODE_RASTER_LAYERS" }
        : {}),
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Image generation request failed (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`
    );
  }

  if (raster) {
    const result: unknown = await response.json();
    if (!result || typeof result !== "object")
      throw new Error("Image service returned invalid raster layers");
    const record = result as Record<string, unknown>;
    if (
      (record.error != null && record.error !== "") ||
      "image" in record ||
      "editableSvg" in record ||
      "url" in record ||
      "b64Json" in record ||
      !Array.isArray(record.layers) ||
      record.layers.length < 2
    ) {
      throw new Error("Image service returned invalid raster layers");
    }
    const images: ReturnType<typeof readRasterPng>[] = [];
    for (const [index, layer] of record.layers.entries()) {
      if (
        !layer ||
        typeof layer !== "object" ||
        layer.mimeType !== "image/png" ||
        typeof layer.b64Json !== "string" ||
        "url" in layer ||
        "s3FileKey" in layer ||
        "s3Bucket" in layer ||
        "error" in layer
      ) {
        throw new Error("Image service returned invalid raster layers");
      }
      // Reject the whole group before the first write, and release each encoded string.
      const png = readRasterPng(layer.b64Json);
      const base = images[0];
      if (
        base &&
        (png.width !== base.width ||
          png.height !== base.height ||
          !png.hasTransparency)
      ) {
        throw new Error(
          "Raster layers require matching canvases and foreground PNG transparency"
        );
      }
      images.push(png);
      record.layers[index] = null;
    }
    const group = randomUUID();
    const layers: RasterLayersResponse["layers"] = [];
    for (const [index, { bytes }] of images.entries()) {
      const { url } = await storagePutPublic(
        `generated/${group}/${String(index + 1).padStart(3, "0")}.png`,
        bytes,
        "image/png"
      );
      layers.push({ url, mimeType: "image/png" });
    }
    return { layers };
  }

  const result = (await response.json()) as {
    image?: { b64Json?: string; url?: string; mimeType?: string };
    error?: unknown;
  };
  if (result.error || !result.image)
    throw new Error("Image service did not return an image");
  let buffer: Buffer;
  if (result.image.b64Json) {
    buffer = Buffer.from(result.image.b64Json, "base64");
  } else if (result.image.url) {
    const imageResponse = await fetch(result.image.url);
    if (!imageResponse.ok)
      throw new Error(`Image download failed (${imageResponse.status})`);
    buffer = Buffer.from(await imageResponse.arrayBuffer());
  } else {
    throw new Error("Image service returned no downloadable bytes");
  }

  // Save to S3
  const { url } = await storagePutPublic(
    `generated/${Date.now()}.png`,
    buffer,
    result.image.mimeType
  );
  return {
    url,
  };
}

export type ImageModelInfo = {
  /** Forge model enum, e.g. "MODEL_GPT_IMAGE_2". Pass into generateImage({ model }). */
  model?: string;
  /** Stable model id, e.g. "gpt-image-2". */
  id?: string;
};

export type ListImageModelsResponse = {
  models: ImageModelInfo[];
};

/**
 * List the image models the internal ImageService currently supports.
 * Feed a returned `model` value into generateImage({ model }).
 */
export async function listImageModels(): Promise<ListImageModelsResponse> {
  if (!ENV.forgeApiUrl) {
    throw new Error("MANUS_API_URL is not configured");
  }
  if (!ENV.forgeApiKey) {
    throw new Error("MANUS_API_KEY is not configured");
  }

  const baseUrl = ENV.forgeApiUrl.endsWith("/")
    ? ENV.forgeApiUrl
    : `${ENV.forgeApiUrl}/`;
  const fullUrl = new URL(
    "images.v1.ImageService/ListModels",
    baseUrl
  ).toString();

  const response = await fetch(fullUrl, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "connect-protocol-version": "1",
      authorization: `Bearer ${ENV.forgeApiKey}`,
    },
    body: "{}",
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `List image models failed (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`
    );
  }

  const result = (await response.json()) as { models?: ImageModelInfo[] };
  return { models: result.models ?? [] };
}
