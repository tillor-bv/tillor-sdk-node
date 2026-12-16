import { MultipartBody } from "@microsoft/kiota-abstractions";

/** A file to upload: raw bytes plus its name and media type. */
export interface FileInput {
  data: Blob | ArrayBuffer | Uint8Array;
  filename: string;
  contentType?: string;
}

/** Form fields of an upload. Files are a `FileInput` or a `File`; other values are sent as text. */
export type MultipartInput = Record<string, FileInput | Blob | string | number | boolean | null | undefined>;

export async function toBytes(data: Blob | ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  if (data instanceof ArrayBuffer) return data;
  if (data instanceof Uint8Array) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  return await data.arrayBuffer();
}

const isFileInput = (v: unknown): v is FileInput =>
  typeof v === "object" && v !== null && "data" in v && "filename" in v;

/** Builds Kiota's MultipartBody from a plain object. */
export async function toMultipartBody(input: MultipartInput): Promise<MultipartBody> {
  const body = new MultipartBody();
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (isFileInput(value)) {
      body.addOrReplacePart(name, value.contentType ?? "application/octet-stream", await toBytes(value.data), undefined, value.filename);
    } else if (typeof Blob !== "undefined" && value instanceof Blob) {
      const filename = (value as Blob & { name?: string }).name ?? name;
      body.addOrReplacePart(name, value.type || "application/octet-stream", await value.arrayBuffer(), undefined, filename);
    } else {
      body.addOrReplacePart(name, "text/plain", String(value));
    }
  }
  return body;
}
