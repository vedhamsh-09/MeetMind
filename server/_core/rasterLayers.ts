import { crc32 } from "node:zlib";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalid = () =>
  new Error("Image service returned invalid raster PNG layers");

/** Model limits and pixel decoding belong to the image service. Check the wire
 * representation before publishing: raw canonical base64 and intact PNG chunks.
 * Do not inflate model data again in the application's Node event loop. */
export function readRasterPng(value: string) {
  if (
    !value.length ||
    value.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw invalid();
  const bytes = Buffer.from(value, "base64");
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  // Buffer.from is permissive about unused padding bits. Round-trip only the last quartet.
  if (
    !bytes.subarray(0, 8).equals(signature) ||
    bytes.subarray(-(3 - padding)).toString("base64") !== value.slice(-4)
  )
    throw invalid();

  let width = 0,
    height = 0,
    colorType = -1;
  let hasTransparency = false;
  let hasData = false;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 12 + size;
    if (
      end > bytes.length ||
      crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)
    )
      throw invalid();
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (
      (offset === 8 && type !== "IHDR") ||
      (type === "IHDR" && (offset !== 8 || size !== 13))
    )
      throw invalid();
    if (type === "IHDR") {
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
      if (!width || !height) throw invalid();
      colorType = bytes[offset + 17];
      hasTransparency = colorType === 4 || colorType === 6;
    }
    // The image service decodes the PNG. Inspect transparency declarations, not pixels.
    if (type === "tRNS" && !hasData) {
      hasTransparency =
        (colorType === 0 && size === 2) ||
        (colorType === 2 && size === 6) ||
        (colorType === 3 &&
          bytes.subarray(offset + 8, end - 4).some(alpha => alpha < 255));
    }
    if (type === "IDAT" && size) hasData = true;
    if (type === "IEND") {
      if (size || !hasData || end !== bytes.length) throw invalid();
      return { bytes, width, height, hasTransparency };
    }
    offset = end;
  }
  throw invalid();
}
