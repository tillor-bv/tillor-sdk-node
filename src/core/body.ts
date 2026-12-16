import { TillorConfigurationError } from "./errors.js";

/** A file to upload: raw bytes plus its name and media type. */
export interface FileInput {
  data: Blob | ArrayBuffer | Uint8Array;
  filename: string;
  contentType?: string;
}

/** A raw request body (an operation that takes bytes, not JSON). */
export type BinaryInput = Blob | ArrayBuffer | Uint8Array;

const isFileInput = (v: unknown): v is FileInput => typeof v === "object" && v !== null && "data" in v && "filename" in v;

/** Form fields of an upload: files as a `FileInput` or a `Blob`/`File`, objects as JSON, other values as text. */
export function toFormData(operation: string, input: unknown): FormData {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TillorConfigurationError(`${operation}: the body must be an object of form fields`);
  const form = new FormData();
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (isFileInput(value)) form.append(name, new Blob([value.data as BlobPart], { type: value.contentType ?? "application/octet-stream" }), value.filename);
    else if (value instanceof Blob) form.append(name, value, (value as Blob & { name?: string }).name ?? name);
    else if (value instanceof Date) form.append(name, value.toISOString());
    else if (typeof value === "object") form.append(name, JSON.stringify(value));
    else form.append(name, String(value));
  }
  return form;
}
