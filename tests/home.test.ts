/**
 * How the harness home is located.
 *
 * The user tier is only as good as this resolution, and its failure mode is
 * invisible: a tier with no home is simply off, which reads exactly like a tier
 * with no memories yet. That is how it shipped broken — the desktop app's host
 * process carries no `DSH_HOME`, while a shell spawned from the same application
 * does, so the tier was silently absent in the GUI for the whole project.
 *
 * The resolver builds paths with the platform `node:path` module, so the
 * expected values below are composed with the same `join`/`dirname` rather than
 * hard-coded: the Windows-style candidates must keep working on Windows while
 * POSIX inputs must produce POSIX outputs on every platform. A hard-coded
 * win32 expectation would re-introduce the `node:path/win32` regression this
 * suite exists to catch — the tests were all green while the user tier wrote
 * into a relative `\home\...` tree on Linux.
 *
 * These tests call the resolver with an explicit environment map and never touch
 * `process.env`. The test runner executes files concurrently in one process, and
 * another file here does set `DSH_HOME`; mutating global state from a test is how
 * a passing case turns into a flake.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { readSessionCwd, resolveCwd, resolveHome, resolveHomeFromEnv } from '../src/index.ts'

const absolutePath = (value: string) => process.platform === 'win32' ? value : `/${value.replace(/^[A-Za-z]:[\\/]/, '')}`

// Windows-style candidates: only meaningful on Windows, where `node:path`
// produces backslash paths. Composing expectations with `join` keeps these
// assertions correct on both platforms.
test('DSH_HOME wins over every derived candidate when it is absolute', () => {
  const explicit = absolutePath('X:\\explicit-home')
  assert.deepEqual(
    resolveHomeFromEnv({
      DSH_HOME: explicit,
      DSH_PROFILE_DIR: 'X:\\profiles\\desktop',
      USERPROFILE: 'X:\\Users\\someone',
    }),
    { home: explicit, source: 'DSH_HOME' },
  )
})

test('a relative DSH_HOME is ignored instead of rooting memory under the cwd', () => {
  for (const relative of ['./foo', '../shared', 'relative-home']) {
    assert.deepEqual(resolveHomeFromEnv({ DSH_HOME: relative }), { home: undefined, source: 'unset' })
  }
  assert.deepEqual(
    resolveHomeFromEnv({ DSH_HOME: './foo', DSH_PROFILE_DIR: '/home/someone/.dsh/profiles/desktop' }),
    { home: '/home/someone/.dsh', source: 'DSH_PROFILE_DIR parent' },
  )
})

test('a blank DSH_HOME is treated as unset, not as an empty home', () => {
  // An empty string would otherwise make `join('', 'memory')` a path relative to
  // the process working directory — the exact scattering the tier exists to avoid.
  // The Windows-style USERPROFILE fallback only holds on Windows; on POSIX it is
  // not an absolute path and the candidate is skipped.
  assert.deepEqual(
    resolveHomeFromEnv({ DSH_HOME: '   ', USERPROFILE: 'X:\\Users\\someone' }),
    process.platform === 'win32'
      ? { home: join('X:\\Users\\someone', '.dsh'), source: 'USERPROFILE/.dsh' }
      : { home: undefined, source: 'unset' },
  )
})

test('the profile directory supplies the home when DSH_HOME is absent', () => {
  // The desktop host knows where its profile lives; the harness home is its parent.
  // A Windows-shaped path is absolute only on Windows.
  assert.deepEqual(
    resolveHomeFromEnv({
      DSH_PROFILE_DIR: 'X:\\home\\.dsh\\profiles\\desktop',
      USERPROFILE: 'X:\\Users\\someone',
    }),
    process.platform === 'win32'
      ? { home: dirname(dirname('X:\\home\\.dsh\\profiles\\desktop')), source: 'DSH_PROFILE_DIR parent' }
      : { home: undefined, source: 'unset' },
  )
  // A POSIX-shaped absolute profile path works on every platform.
  assert.deepEqual(
    resolveHomeFromEnv({ DSH_PROFILE_DIR: '/home/someone/.dsh/profiles/desktop' }),
    { home: '/home/someone/.dsh', source: 'DSH_PROFILE_DIR parent' },
  )
})

test('a relative DSH_PROFILE_DIR is ignored instead of rooting memory under the cwd', () => {
  assert.deepEqual(
    resolveHomeFromEnv({ DSH_PROFILE_DIR: 'relative/profiles/desktop' }),
    { home: undefined, source: 'unset' },
  )
})

test('USERPROFILE supplies the standard Windows home directory', () => {
  assert.deepEqual(
    resolveHomeFromEnv({ USERPROFILE: 'X:\\Users\\someone', HOMEDRIVE: 'X:', HOMEPATH: '\\ignored' }),
    process.platform === 'win32'
      ? { home: join('X:\\Users\\someone', '.dsh'), source: 'USERPROFILE/.dsh' }
      // A Windows-style value is not absolute under POSIX `node:path`; honoring
      // it would nest the memory directory inside a literal `X:\...` folder.
      : { home: undefined, source: 'unset' },
  )
})

test('HOMEDRIVE plus HOMEPATH is the last environment resort', () => {
  assert.deepEqual(
    resolveHomeFromEnv({ HOMEDRIVE: 'X:', HOMEPATH: '\\Users\\someone' }),
    process.platform === 'win32'
      ? { home: join('X:\\Users\\someone', '.dsh'), source: 'HOMEDRIVE+HOMEPATH/.dsh' }
      : { home: undefined, source: 'unset' },
  )
})

// POSIX inputs must produce POSIX outputs on every platform. This is the
// regression test for the `node:path/win32` import: with the win32 module,
// `join('/home/someone', 'memory')` returns a backslash path on Linux and the
// user tier silently writes into a relative directory under the cwd.
test('POSIX paths resolve to POSIX paths on every platform', () => {
  assert.deepEqual(
    resolveHomeFromEnv({ DSH_PROFILE_DIR: '/home/someone/.dsh/profiles/desktop' }),
    { home: '/home/someone/.dsh', source: 'DSH_PROFILE_DIR parent' },
  )
  assert.deepEqual(
    resolveHomeFromEnv({ USERPROFILE: '/home/someone' }),
    // A POSIX-style value is absolute on POSIX; on Windows it is not and the
    // candidate is skipped rather than joined into a relative path.
    process.platform === 'win32'
      ? { home: undefined, source: 'unset' }
      : { home: '/home/someone/.dsh', source: 'USERPROFILE/.dsh' },
  )
})

test('with nothing in the environment the resolver reports unset, not a guess', () => {
  // The one outcome that must never happen is a guess: the user tier holds
  // standing personal facts, and writing them relative to an arbitrary working
  // directory is worse than not storing them.
  assert.deepEqual(resolveHomeFromEnv({}), { home: undefined, source: 'unset' })
  assert.deepEqual(resolveHomeFromEnv(undefined), { home: undefined, source: 'unset' })
})

test('a published dshHome service is the final fallback only when absolute', () => {
  // The service can only win when the environment offers nothing, so this asserts
  // both halves: it is used as a last resort, and it never overrides the
  // environment.
  const serviceHome = absolutePath('X:\\service-home')
  const fromEnv = absolutePath('X:\\from-env')
  assert.deepEqual(
    resolveHome({}, serviceHome),
    { home: serviceHome, source: 'dshHome service' },
  )
  assert.deepEqual(
    resolveHome({ DSH_HOME: fromEnv }, serviceHome),
    { home: fromEnv, source: 'DSH_HOME' },
  )
  // A blank or relative service value is unset, not an empty/relative home.
  assert.deepEqual(resolveHome({}, '  '), { home: undefined, source: 'unset' })
  assert.deepEqual(resolveHome({}, './service-home'), { home: undefined, source: 'unset' })
})

test('relative session and service cwd values are ignored with a warning', () => {
  const warnings: string[] = []
  assert.equal(readSessionCwd({ header: { cwd: './project' } }), undefined)
  assert.equal(resolveCwd(() => './project', message => warnings.push(message)), undefined)
  assert.match(warnings[0] ?? '', /not an absolute path/)

  const valid = absolutePath('X:\\project')
  assert.equal(readSessionCwd({ header: { cwd: valid } }), valid)
  assert.equal(resolveCwd(() => valid), valid)
})
