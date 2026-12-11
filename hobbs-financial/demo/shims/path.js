export const dirname = (p) => p.split('/').slice(0, -1).join('/') || '/';
export const join = (...p) => p.join('/').replace(/\/+/g, '/');
export const resolve = (...p) => join(...p);
export default { dirname, join, resolve };
