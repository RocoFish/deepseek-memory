/**
 * Whether a path is absolute on the current platform. Windows requires a
 * drive-letter root rather than a root-relative POSIX-looking path.
 */
export declare function isAbsolutePathForPlatform(candidate: string): boolean;
/**
 * Resolve every symlink in `path` that can be resolved right now. Missing tail
 * components are re-appended unchanged, since a component that does not exist
 * yet cannot be a symlink.
 */
export declare function resolveExistingPath(path: string): string;
/**
 * Verify that an existing path is a real directory at `expectedResolved`.
 * @returns false when the path does not exist, true when it is safe.
 */
export declare function assertSafeDirectory(path: string, expectedResolved: string, label: string): boolean;
/**
 * Create a directory when absent, then verify the result is the expected real
 * directory. A race that swaps in a symlink before or during creation is caught
 * by the post-create check.
 */
export declare function ensureSafeDirectory(path: string, expectedResolved: string, label: string): void;
/**
 * Verify that an existing file is a regular file directly inside a validated
 * directory. Returns false when the file does not exist.
 */
export declare function assertSafeFile(path: string, resolvedDir: string, label: string): boolean;
/**
 * Delete one regular file only after re-verifying that it is still a regular
 * file inside the expected directory. Returns false when it was already gone.
 */
export declare function removeSafeFile(path: string, resolvedDir: string, label: string): boolean;
