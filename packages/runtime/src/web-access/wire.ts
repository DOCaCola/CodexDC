/**
 * JSON encoding for values that cross the WebSocket. Covers what Electron's
 * structured clone produces for bridge calls and app messages; anything else
 * fails loudly instead of arriving changed.
 */

const TAG = "__codexdcWire";

type BytesKind =
  | "ArrayBuffer" | "DataView" | "Int8Array" | "Uint8Array" | "Uint8ClampedArray" | "Int16Array"
  | "Uint16Array" | "Int32Array" | "Uint32Array" | "Float32Array" | "Float64Array"
  | "BigInt64Array" | "BigUint64Array";

type Tagged =
  | { [TAG]: "undefined" }
  | { [TAG]: "number"; value: string }
  | { [TAG]: "bigint"; value: string }
  | { [TAG]: "bytes"; kind: BytesKind; base64: string }
  | { [TAG]: "date"; value: number }
  | { [TAG]: "map"; entries: unknown }
  | { [TAG]: "set"; values: unknown }
  | { [TAG]: "error"; name: string; message: string; stack?: string };

export function encodeWire(value: unknown): unknown {
  if (value === undefined) return { [TAG]: "undefined" };
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : { [TAG]: "number", value: String(value) };
  if (typeof value === "bigint") return { [TAG]: "bigint", value: String(value) };
  if (Array.isArray(value)) return value.map(encodeWire);
  if (value instanceof ArrayBuffer) return encodeBytes("ArrayBuffer", new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    // toStringTag reports the underlying typed array, so a Node Buffer travels as a Uint8Array.
    const kind = Object.prototype.toString.call(value).slice(8, -1) as BytesKind;
    return encodeBytes(kind, new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (value instanceof Date) return { [TAG]: "date", value: value.getTime() };
  if (value instanceof Map) return { [TAG]: "map", entries: encodeWire([...value]) };
  if (value instanceof Set) return { [TAG]: "set", values: encodeWire([...value]) };
  if (value instanceof Error) return { [TAG]: "error", name: value.name, message: value.message, stack: value.stack };
  const prototype = Object.getPrototypeOf(value);
  if (typeof value === "object" && (prototype === Object.prototype || prototype === null)) {
    const encoded: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) encoded[key] = encodeWire(entry);
    return encoded;
  }
  throw new TypeError(`Web access cannot send ${Object.prototype.toString.call(value)} values`);
}

export function decodeWire(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decodeWire);
  if (!(TAG in value)) {
    const decoded: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) decoded[key] = decodeWire(entry);
    return decoded;
  }
  const tagged = value as Tagged;
  switch (tagged[TAG]) {
    case "undefined": return undefined;
    case "number": return Number(tagged.value);
    case "bigint": return BigInt(tagged.value);
    case "bytes": return decodeBytes(tagged.kind, tagged.base64);
    case "date": return new Date(tagged.value);
    case "map": return new Map(decodeWire(tagged.entries) as Array<[unknown, unknown]>);
    case "set": return new Set(decodeWire(tagged.values) as unknown[]);
    case "error": return Object.assign(new Error(tagged.message), { name: tagged.name, stack: tagged.stack });
  }
}

function encodeBytes(kind: BytesKind, bytes: Uint8Array): Tagged {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return { [TAG]: "bytes", kind, base64: btoa(binary) };
}

function decodeBytes(kind: BytesKind, base64: string): ArrayBuffer | ArrayBufferView {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (kind === "ArrayBuffer") return bytes.buffer;
  const View = globalThis[kind] as new (buffer: ArrayBuffer) => ArrayBufferView;
  return new View(bytes.buffer);
}
