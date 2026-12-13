import { Readable, Transform } from "node:stream";
import { arrayBuffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from "node:zlib";
import { HttpError } from "../http/errors.js";

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_ENCODING_LAYERS = 3;

/** Bound the wire body, every intermediate layer, and the final decoded bytes. */
export async function decodeRequestBody(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  headers: Headers,
): Promise<ArrayBuffer> {
  const length = Number(headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) throw requestTooLarge();
  const encodings = (headers.get("content-encoding") ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value && value !== "identity");
  if (encodings.length > MAX_ENCODING_LAYERS) {
    throw new HttpError(415, "Too many Content-Encoding layers.", "unsupported_content_encoding", "content-encoding");
  }
  // pipeline, not pipe: an error in any layer, or on the request, must reach the reader.
  const decoders = encodings.reverse().flatMap((encoding) => [bounded(), decompressor(encoding)]);
  const output = bounded();
  const [, body] = await Promise.all([pipeline([Readable.from(source), ...decoders, output]), arrayBuffer(output)]);
  return body;
}

function decompressor(encoding: string) {
  if (encoding === "zstd") return createZstdDecompress();
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  throw new HttpError(
    415,
    `Unsupported Content-Encoding '${encoding}'.`,
    "unsupported_content_encoding",
    "content-encoding",
  );
}

/** Passes bytes through until there are more than the gateway would take. */
function bounded(): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY_BYTES) done(requestTooLarge());
      else done(null, chunk);
    },
  });
}

function requestTooLarge(): HttpError {
  return new HttpError(413, "Request body is too large.", "request_entity_too_large");
}
