/**
 * Filesystem path checks shared by the memory runtime, snapshots, and other
 * storage helpers.
 *
 * A cached path is only a string. Before any read, write, or delete, the path
 * is checked again with `lstat` and `realpath`: a memory directory must be a
 * real directory at exactly the expected location, and a memory file must be a
 * regular file directly inside its validated directory. Symlinks, dangling
 * links, FIFOs, and sockets are refused rather than followed.
 *
 * @module deepseek-memory/path-guard
 */
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { MemoryError } from "./store.js";
/**
 * Whether a path is absolute on the current platform. Windows requires a
 * drive-letter root rather than a root-relative POSIX-looking path.
 */
export function isAbsolutePathForPlatform(candidate) {
    return process.platform === 'win32'
        ? /^[A-Za-z]:[\\/]/.test(candidate)
        : isAbsolute(candidate);
}
/**
 * Resolve every symlink in `path` that can be resolved right now. Missing tail
 * components are re-appended unchanged, since a component that does not exist
 * yet cannot be a symlink.
 */
export function resolveExistingPath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        const parent = dirname(path);
        if (parent === path)
            return path;
        return join(resolveExistingPath(parent), basename(path));
    }
}
function escape(label, path, detail) {
    return new MemoryError(`${label} at ${path} ${detail}. Refusing to read or write outside its own directory; remove the symlink or repair the path.`, 'MEMORY_STORE_ESCAPE');
}
/**
 * Verify that an existing path is a real directory at `expectedResolved`.
 * @returns false when the path does not exist, true when it is safe.
 */
export function assertSafeDirectory(path, expectedResolved, label) {
    let stat;
    try {
        stat = lstatSync(path, { throwIfNoEntry: false });
    }
    catch (error) {
        const code = error.code;
        if (code === 'ENOENT' || code === 'ENOTDIR')
            return false;
        throw escape(label, path, `could not be inspected (${code ?? 'unknown error'})`);
    }
    if (stat === undefined)
        return false;
    if (stat.isSymbolicLink())
        throw escape(label, path, 'is a symbolic link');
    if (!stat.isDirectory())
        throw escape(label, path, 'is not a real directory');
    let resolved;
    try {
        resolved = realpathSync(path);
    }
    catch {
        throw escape(label, path, 'could not be resolved to a real path');
    }
    if (resolved !== expectedResolved) {
        throw escape(label, path, `resolves to ${resolved} instead of ${expectedResolved}`);
    }
    return true;
}
/**
 * Create a directory when absent, then verify the result is the expected real
 * directory. A race that swaps in a symlink before or during creation is caught
 * by the post-create check.
 */
export function ensureSafeDirectory(path, expectedResolved, label) {
    if (assertSafeDirectory(path, expectedResolved, label))
        return;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!assertSafeDirectory(path, expectedResolved, label)) {
        throw escape(label, path, 'was not created as a real directory');
    }
}
/**
 * Verify that an existing file is a regular file directly inside a validated
 * directory. Returns false when the file does not exist.
 */
export function assertSafeFile(path, resolvedDir, label) {
    let stat;
    try {
        stat = lstatSync(path, { throwIfNoEntry: false });
    }
    catch (error) {
        const code = error.code;
        if (code === 'ENOENT' || code === 'ENOTDIR')
            return false;
        throw escape(label, path, `could not be inspected (${code ?? 'unknown error'})`);
    }
    if (stat === undefined)
        return false;
    if (stat.isSymbolicLink())
        throw escape(label, path, 'is a symbolic link');
    if (!stat.isFile())
        throw escape(label, path, 'is not a regular file');
    let resolved;
    try {
        resolved = realpathSync(path);
    }
    catch {
        throw escape(label, path, 'could not be resolved to a real path');
    }
    if (resolved !== join(resolvedDir, basename(path))) {
        throw escape(label, path, `resolves to ${resolved}, which is not inside ${resolvedDir}`);
    }
    return true;
}
/**
 * Delete one regular file only after re-verifying that it is still a regular
 * file inside the expected directory. Returns false when it was already gone.
 */
export function removeSafeFile(path, resolvedDir, label) {
    if (!assertSafeFile(path, resolvedDir, label))
        return false;
    unlinkSync(path);
    return true;
}
