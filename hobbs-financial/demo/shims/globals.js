// Node-style globals the app code expects. Imported first by entry.js.
import { Buffer } from 'buffer';
/* global __HF_ENV__ */
// The npm buffer package predates 'base64url'; add it.
const toStr = Buffer.prototype.toString;
Buffer.prototype.toString = function (enc, ...rest) {
  if (enc === 'base64url') return toStr.call(this, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return toStr.call(this, enc, ...rest);
};
const from = Buffer.from;
Buffer.from = function (v, enc, ...rest) {
  if (enc === 'base64url' && typeof v === 'string') return from.call(Buffer, v.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return from.call(Buffer, v, enc, ...rest);
};
globalThis.Buffer = Buffer;
globalThis.process ??= {
  env: { ...__HF_ENV__ }, cwd: () => '/', platform: 'browser', version: 'v22.0.0', versions: {}, argv: [],
  nextTick: (f, ...a) => queueMicrotask(() => f(...a)),
};
