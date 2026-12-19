import { expectTypeOf, it } from "vitest";
import {
  generateImage,
  type GenerateImageOptions,
  type AnyGenerateImageOptions,
  type GenerateImageResponse,
  type RasterLayersResponse,
} from "./_core/imageGeneration";

it("retains ordinary inference and narrows explicit raster requests", () => {
  // This function is typechecked separately, never called: no network side effects.
  async function typecheck(
    options: GenerateImageOptions,
    either: AnyGenerateImageOptions
  ) {
    const { url } = await generateImage(options);
    expectTypeOf(url).toEqualTypeOf<string | undefined>();
    const ordinary = generateImage({ prompt: "ordinary", model: "custom" });
    expectTypeOf(ordinary).toEqualTypeOf<Promise<GenerateImageResponse>>();
    const raster = generateImage({
      prompt: "layers",
      outputMode: "raster_layers",
      model: "MODEL_GEMINI_NANO_BANANA_3",
    });
    expectTypeOf(raster).toEqualTypeOf<Promise<RasterLayersResponse>>();
    expectTypeOf(generateImage(either)).toEqualTypeOf<
      Promise<GenerateImageResponse | RasterLayersResponse>
    >();
    // @ts-expect-error Raster calls must explicitly specify NB3.
    generateImage({ prompt: "missing model", outputMode: "raster_layers" });
    // @ts-expect-error A different model does not support this output mode.
    generateImage({
      prompt: "wrong model",
      outputMode: "raster_layers",
      model: "MODEL_GPT_IMAGE_2",
    });
    const rawConnect = {
      prompt: "wrong mode",
      outputMode: "GENERATE_IMAGE_OUTPUT_MODE_RASTER_LAYERS",
      model: "MODEL_GEMINI_NANO_BANANA_3",
    } as const;
    // @ts-expect-error Raw Connect enums are not the application API.
    generateImage(rawConnect);
    return { ordinary, raster };
  }
  expectTypeOf(typecheck).toBeFunction();
});
