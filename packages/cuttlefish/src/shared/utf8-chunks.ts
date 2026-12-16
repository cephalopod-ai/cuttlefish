import { StringDecoder } from "node:string_decoder";

/**
 * Decode a stream of UTF-8 chunks. Pipes split output at arbitrary bytes, so
 * decoding each chunk alone turns a character that spans two chunks into U+FFFD.
 * Create one decoder per stream and call it for every chunk, in order.
 */
export function createUtf8ChunkDecoder(): (chunk: Buffer | string) => string {
  const decoder = new StringDecoder("utf8");
  return (chunk) => typeof chunk === "string" ? chunk : decoder.write(chunk);
}
