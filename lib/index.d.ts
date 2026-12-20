/**
 * Plugin entry point.
 *
 * Shape follows the harness convention for a namespace plugin: named `name`,
 * `inject`, and `apply` exports, no default export.
 *
 * ## `inject` is a hard dependency list in Cordis
 *
 * In Cordis 4.2.1 `inject` names services the plugin *requires*: while any is
 * unavailable the plugin does not load at all. `ctx.get(name)`, by contrast,
 * reads a service without an inject requirement. Since this plugin is designed
 * to degrade (injection-only without tools, tools-only without systemPrompt,
 * fallback without subagents), it declares no hard inject dependencies and
 * resolves every service through guarded `ctx.get` lookups. Missing services
 * therefore produce the documented degradation instead of preventing load.
 *
 * @module deepseek-memory
 */
import type { Context } from '@deepseek-ai/cordis';
import { MemoryError } from './store.ts';
/**
 * Plugin name, used for logs and for the injected source marker.
 */
export declare const name = "memory";
/**
 * Services this plugin must be able to reach.
 *
 * See the module doc: an empty `inject` leaves the whole service registry
 * unreachable, which makes the plugin inert while looking healthy. Only the two
 * services it exists to use are named; `llm` and `subagents` stay optional and
 * are resolved at point of use so their absence degrades rather than disables.
 */
export declare const inject: string[];
/**
 * Apply the plugin.
 * @param ctx - the plugin context.
 * @param rawConfig - configuration validated by {@link Config}.
 * @returns the disposer, called by the loader on unload.
 */
export declare function apply(ctx: Context, rawConfig?: unknown): () => void;
/**
 * Where the harness home came from, for the load log and `memory_status`.
 *
 * Reported rather than silent because the tier's availability is otherwise
 * invisible: a disabled user tier looks exactly like an empty one, and on the
 * packaged desktop app that is precisely what happened.
 */
export type HomeSource = 'DSH_HOME' | 'dshHome service' | 'DSH_PROFILE_DIR parent' | 'USERPROFILE/.dsh' | 'HOMEDRIVE+HOMEPATH/.dsh' | 'unset';
/**
 * The environment lookup the home resolver performs, as a pure function of an
 * environment map.
 *
 * Split out from {@link resolveDshHome} so it can be tested without mutating
 * `process.env`: the test runner executes files concurrently in one process, and a
 * test that edits global state can be observed by an unrelated file mid-flight.
 * That is exactly what happened here, so the seam is deliberate.
 *
 * @param env - the environment to read, or undefined when there is none.
 * @returns the home and which candidate supplied it; `unset` when nothing did.
 */
export declare function resolveHomeFromEnv(env: Readonly<Record<string, string | undefined>> | undefined): {
    home: string | undefined;
    source: HomeSource;
};
/**
 * Resolve the harness home from an environment map and a service lookup.
 *
 * Pure, so both sources can be asserted directly. `resolveDshHome` is the
 * production wrapper that supplies the real ones.
 *
 * @param env - the environment to read, or undefined when there is none.
 * @param serviceHome - the `dshHome` service value, if the host publishes one.
 */
export declare function resolveHome(env: Readonly<Record<string, string | undefined>> | undefined, serviceHome: string | undefined): {
    home: string | undefined;
    source: HomeSource;
};
/**
 * Read the harness home the user tier lives under.
 *
 * The candidates are ordered by how directly each names the harness home, and the
 * one actually used is reported so a deployment can see why a tier is on or off.
 *
 * `undefined` disables the user tier. It deliberately does **not** fall back to
 * the process working directory: that would scatter standing personal facts into
 * whatever directory the host happened to start in, and inside a plugin's own
 * repository it could commit them. A tier with no established home is a tier that
 * stays off.
 *
 * The later candidates exist because the desktop app's host process does not carry
 * `DSH_HOME` — measured: the tool reported the user tier as absent while a
 * sandboxed shell spawned from the same application had the variable set, so it is
 * injected into shells rather than present at the host's own startup. `USERPROFILE`
 * is the standard Windows home and `.dsh` is the harness's documented directory
 * name, so the derived path matches an unmodified installation.
 */
export declare function resolveDshHome(safeGet: <T>(key: string) => T | undefined, warn?: (message: string) => void): {
    home: string | undefined;
    source: HomeSource;
};
export declare function readSessionCwd(session: unknown): string | undefined;
/**
 * The project directory the project tier lives under.
 *
 * Uses a host-provided `cwd` service when one exists, otherwise waits for the
 * session's own record: {@link readSessionCwd} supplies it once a session event
 * arrives, and the getter reads it on demand. It deliberately never falls back
 * to `process.cwd()`, which describes how the host was launched rather than
 * which project is open.
 *
 * `undefined` disables the project tier entirely, on the same principle as the
 * user tier: a tier whose location cannot be established is a tier that stays off.
 * Writing memory into the wrong tree is worse than not having project memory —
 * the entries are then invisible where they are wanted and misleading where they
 * are found.
 */
export declare function resolveCwd(safeGet: (key: string) => unknown, warn?: (message: string) => void): string | undefined;
export { MemoryError };
