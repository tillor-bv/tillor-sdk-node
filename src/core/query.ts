import { TillorConfigurationError } from "./errors.js";

/**
 * Serializes a query object the way the Tillor API parses it (bracket notation): scalars as
 * `name=value`, a top-level list as repeated `name=a&name=b`, objects as `name[key]=value`, lists
 * inside objects with indexes (`status[in][0]=A`), and `null` as the literal `null`. A value that
 * cannot be sent throws instead of being left out; only an empty `include` or `fields` list is omitted.
 */
/**
 * Lists that choose what the response contains rather than which rows match: an empty one asks for nothing extra,
 * so it is left out. An empty filter list still throws, because leaving a filter out widens the result.
 */
const OMIT_WHEN_EMPTY = new Set(["include", "fields"]);

export function serializeQuery(operation: string, allowed: readonly string[], query: object | undefined): string {
  if (query === undefined || query === null) return "";
  if (typeof query !== "object" || Array.isArray(query)) throw new TillorConfigurationError(`${operation}: the query must be an object`);
  const parts: string[] = [];
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (!allowed.includes(name)) throw new TillorConfigurationError(`${operation}: unknown query parameter "${name}"`);
    if (Array.isArray(value)) {
      if (!value.length) {
        if (OMIT_WHEN_EMPTY.has(name)) continue;
        throw new TillorConfigurationError(`${operation}: query parameter "${name}" is an empty list, which a query string cannot express`);
      }
      if (value.every((v) => !isNested(v))) {
        for (const v of value) parts.push(`${encodeKey(name)}=${encodeURIComponent(scalar(operation, name, v))}`);
        continue;
      }
    }
    add(parts, operation, name, value);
  }
  return parts.join("&");
}

const isNested = (v: unknown) => v !== null && typeof v === "object" && !(v instanceof Date);

function add(parts: string[], operation: string, path: string, value: unknown): void {
  if (value === undefined) return;
  if (Array.isArray(value)) {
    if (!value.length) throw new TillorConfigurationError(`${operation}: query parameter "${path}" is an empty list, which a query string cannot express`);
    value.forEach((v, i) => {
      if (v === undefined) throw new TillorConfigurationError(`${operation}: query parameter "${path}[${i}]" is undefined`);
      add(parts, operation, `${path}[${i}]`, v);
    });
    return;
  }
  if (isNested(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TillorConfigurationError(`${operation}: query parameter "${path}" is a ${proto?.constructor?.name ?? "object"}, not a plain object`);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/[[\]]/.test(k)) throw new TillorConfigurationError(`${operation}: query key "${k}" in "${path}" contains a bracket`);
      add(parts, operation, `${path}[${k}]`, v);
    }
    return;
  }
  parts.push(`${encodeKey(path)}=${encodeURIComponent(scalar(operation, path, value))}`);
}

function scalar(operation: string, path: string, value: unknown): string {
  if (value === null) return "null";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TillorConfigurationError(`${operation}: query parameter "${path}" is an invalid Date`);
    return value.toISOString();
  }
  switch (typeof value) {
    case "string":
      return value;
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TillorConfigurationError(`${operation}: query parameter "${path}" is ${value}`);
      return String(value);
    case "bigint":
      return value.toString();
    default:
      throw new TillorConfigurationError(`${operation}: query parameter "${path}" is a ${typeof value}, which a query string cannot express`);
  }
}

const encodeKey = (key: string) => encodeURIComponent(key).replace(/%5B/g, "[").replace(/%5D/g, "]");
