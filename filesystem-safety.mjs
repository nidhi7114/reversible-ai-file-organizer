import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export function resolveDirectoryInput(input, homeDirectory = homedir()) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Enter a directory path.');
  const value = input.trim();
  if (value.includes('\0')) throw new Error('The directory path contains an invalid null character.');
  if (/^[A-Za-z]:(?![\\/])/.test(value)) throw new Error('Use a fully qualified drive path, not a drive-relative path.');
  if (['Downloads', 'Downloads/', 'Downloads\\'].includes(value)) return join(homeDirectory, 'Downloads');
  return isAbsolute(value) ? resolve(value) : resolve(homeDirectory, value);
}

export async function resolveReadableDirectory(input, label = 'Selected directory') {
  const requestedPath = resolveDirectoryInput(input);
  try {
    const requestedStat = await lstat(requestedPath);
    if (requestedStat.isSymbolicLink()) throw Object.assign(new Error('Symbolic links and junctions are not scanned.'), { code: 'ELOOP' });
    if (!requestedStat.isDirectory()) throw Object.assign(new Error('The selected path is not a directory.'), { code: 'ENOTDIR' });
    const canonicalPath = await realpath(requestedPath);
    const canonicalStat = await lstat(canonicalPath);
    if (canonicalStat.isSymbolicLink() || !canonicalStat.isDirectory()) throw Object.assign(new Error('The selected path is not a regular directory.'), { code: 'ENOTDIR' });
    return canonicalPath;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${label} was not found at "${requestedPath}". Check the path and try again.`);
    if (error.code === 'EACCES' || error.code === 'EPERM') throw new Error(`Permission denied while accessing ${label.toLowerCase()} at "${requestedPath}".`);
    if (error.code === 'ENOTDIR') throw new Error(`A component of ${label.toLowerCase()} is not a directory: "${requestedPath}".`);
    if (error.code === 'ELOOP') throw new Error(`${label} cannot be a symbolic link or junction.`);
    throw new Error(`Could not access ${label.toLowerCase()} at "${requestedPath}": ${error.message || 'unknown filesystem error'}`);
  }
}

export function validateRelativePath(value, { allowRoot = false } = {}) {
  if (typeof value !== 'string' || value.includes('\0') || value.includes('\\') || isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error('Use a relative path inside the selected directory.');
  }
  if (allowRoot && value === '.') return [];
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error('The relative path is invalid or escapes the selected directory.');
  }
  if (parts.some((part) => /[\u0001-\u001f<>"|?*]/.test(part) || /[. ]$/.test(part) || isReservedWindowsName(part))) {
    throw new Error('The relative path contains a name that Windows cannot safely create.');
  }
  return parts;
}

function isReservedWindowsName(component) {
  const stem = component.split('.')[0].replace(/[ .]+$/g, '').toLocaleUpperCase('en-US');
  return /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])$/.test(stem);
}

export function resolveWithinRoot(root, relativePath, options) {
  const parts = validateRelativePath(relativePath, options);
  const target = resolve(root, ...parts);
  const rel = relative(root, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Path escapes the selected directory.');
  return target;
}

export function isPathWithinRoot(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function resolveCanonicalWithinRoot(root, relativePath) {
  const requested = resolveWithinRoot(root, relativePath);
  const canonical = await realpath(requested);
  if (!isPathWithinRoot(root, canonical)) throw new Error('Entry resolves outside the selected directory through a reparse point.');
  return canonical;
}

export async function assertNoLinkComponents(root, relativePath, { allowMissingLeaf = false, allowRoot = false } = {}) {
  const parts = validateRelativePath(relativePath, { allowRoot });
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error(`Symbolic links and junctions are not allowed: "${parts.slice(0, index + 1).join('/')}".`);
      if (index < parts.length - 1 && !stat.isDirectory()) throw new Error('A parent path component is not a directory.');
    } catch (error) {
      if (error.code === 'ENOENT' && allowMissingLeaf && index === parts.length - 1) return current;
      throw error;
    }
  }
  return current;
}
