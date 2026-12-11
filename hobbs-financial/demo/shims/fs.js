// node:fs stand-in: the offline demo has no file system.
export const existsSync = () => false;
export const mkdirSync = () => {};
export const writeFileSync = () => {};
export const readFileSync = () => '';
export const readdirSync = () => [];
export const statSync = () => ({ size: 0 });
export const unlinkSync = () => {};
export default { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, unlinkSync };
