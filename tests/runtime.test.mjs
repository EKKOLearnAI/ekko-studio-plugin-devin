import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { childEnv, findEngine, acpArgs } from '../engine.mjs'
import { apply, definitionFor } from '../server.mjs'
import { assertContracts } from '../sdk/harness/contracts.mjs'
import contract from '../contracts/plugin.json' with { type: 'json' }
import manifest from '../plugin.json' with { type: 'json' }

const fixture = fileURLToPath(new URL('./fixtures/devin.mjs', import.meta.url))
const owner = { userId: 42, profile: 'default' }
const identity = { ...owner, agentId: 'plugin:devin/devin', sessionId: 'test-chat' }
const makeInput = (prompt, history = []) => ({ instructions: [], input: [{ type: 'text', text: prompt }], history, options: {} })

async function setup(t, { key = 'fixture-normal', getEngine } = {}) {
  const path = await mkdtemp(join(await realpath(tmpdir()), 'devin-test-'))
  const runtimeDir = join(path, 'runtime')
  const workspaceDir = join(path, '工作区 with spaces')
  await Promise.all([mkdir(runtimeDir), mkdir(workspaceDir)])
  const paths = { runtimeDir, workspaceDir }
  const controller = new AbortController()
  const lifecycle = { add() {} }
  const cli = {
    executable: process.execPath,
    args: [fixture, ...acpArgs],
    env: childEnv({ ...process.env, HOME: path, USERPROFILE: path, LANG: key }),
  }
  const definition = definitionFor(owner, getEngine ?? (async () => cli))
  const base = { identity, mode: 'global', paths, signal: controller.signal, lifecycle }
  const session = definition.runtime.createSession(base)
  t.after(async () => { await session.dispose(); await rm(path, { recursive: true, force: true }) })
  const events = []
  const bytes = Buffer.from('actual asset')
  const run = {
    ...base, identity: { ...identity, runId: 'run-1' }, model: {}, deadlineAt: Date.now() + 15_000, mcpServers: {},
    output: { async emit(event) { events.push(event) } },
    attachments: { async resolve(assetId) { return { assetId, name: 'hello world.txt', mediaType: '', size: bytes.length } }, async read() { return bytes } },
    interactions: { async approve() { return { outcome: 'denied' } } },
  }
  const wire = async () => (await readFile(join(workspaceDir, 'wire.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  return { definition, base, session, run, events, wire, controller, paths }
}

test('registers the stable ID, upstream icon, and declared features with the Studio Agent API', async () => {
  let registration
  let disposed
  const registeredRpc = new Map()
  const cleanup = apply({ identity, paths: { dataDir: tmpdir() }, extensions: { rpc: { register(name, handler) {
    registeredRpc.set(name, handler)
    return () => registeredRpc.delete(name)
  } }, agents: { register(definition) {
    registration = definition
    return { dispose() { disposed = true } }
  } } } })
  assert.equal(registration.id, manifest.id)
  assert.equal(manifest.license, 'MIT')
  assert.equal(registration.agentApiVersion, 1)
  assert.equal(registration.icon, undefined)
  assert.equal(manifest.icon, 'assets/devin-acp-icon.png')
  const icon = await readFile(new URL('../' + manifest.icon, import.meta.url))
  assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  assert.deepEqual(registration.features, { surfaces: ['chat'], streaming: true, resume: false, permissionModes: ['full_access', 'ask'] })
  assert.deepEqual(Object.keys(registration.modes), ['global'])
  assert.throws(() => registration.runtime.createSession({ identity, mode: 'scoped' }), /native Global mode/)
  assert.match(registration.management.installGuideUrl, /#install$/)
  for (const action of ['checkUpdate', 'upgrade', 'remove']) {
    assert.equal(typeof registration.management[action], 'function')
  }
  assert.throws(() => registration.management.checkUpdate({ identity: { ...identity, profile: 'another' } }), /account and Profile/)
  assert.deepEqual(registration.management.settings({ identity }), { viewId: 'skills' })
  assert.throws(() => registration.management.settings({ identity: { ...identity, profile: 'another' } }), /account and Profile/)
  assert.deepEqual(manifest.views.map(view => [view.id, view.slot]), [['skills', 'agent-settings'], ['mcp', 'agent-settings'], ['settings', 'agent-settings']])
  for (const localized of Object.values(manifest.i18n)) assert.deepEqual(Object.keys(localized.views), ['skills', 'mcp', 'settings'])
  assert.deepEqual([...registeredRpc.keys()], Object.keys(contract.rpc))
  const signal = new AbortController().signal
  for (const [name, input] of [['list-skills', null], ['get-mcp', { name: 'example' }], ['get-settings', null], ['get-runtime', null], ['search-mcp', { revision: '', query: 'fixture' }]]) {
    await assert.rejects(registeredRpc.get(name)(input, { identity: { ...identity, userId: 43 }, signal }), /account and Profile/)
  }
  await assert.rejects(registeredRpc.get('save-settings')({ content: '{}' }, { identity, signal }), /revision/)
  await assert.rejects(registeredRpc.get('get-settings')(null, { identity, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assertContracts(contract)
  await cleanup()
  assert.equal(registeredRpc.size, 0)
  assert.equal(disposed, true)
})

test('external engine detection rejects relative overrides and does not inherit Studio secrets', async () => {
  assert.equal(await findEngine({ EKKO_DEVIN_EXECUTABLE: 'relative/droid' }), null)
  const env = childEnv({ Path: '/bin', LANG: 'en', DEVIN_API_KEY: 'secret', STUDIO_PROXY_TOKEN: 'secret', NODE_OPTIONS: '--require elsewhere' })
  assert.deepEqual(env, { Path: '/bin', LANG: 'en' })
})

test('model catalog, selected model, reasoning effort, real attachment bytes, MCP, and streamed text', async t => {
  const { definition, base, run, events, session, wire } = await setup(t)
  const catalog = await definition.modes.global.listModels(base)
  assert.equal(catalog.status, 'ready')
  assert.deepEqual(catalog.models.map(model => model.id), ['native-default', 'native-other'])
  assert.deepEqual(catalog.models[0].reasoningEfforts, ['low', 'high'])
  run.model = { model: 'native-other', reasoningEffort: 'high' }
  run.mcpServers = {
    studio: { command: '/absolute/studio', args: ['mcp'], env: { CREDENTIAL_FILE: 'synthetic' } },
    other: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'synthetic' } },
  }
  const input = makeInput('Inspect attachments')
  input.instructions = [{ kind: 'workspace', text: 'Use the active workspace.' }]
  input.input.push({ type: 'image', assetId: 'img', name: 'x.png', mediaType: 'image/png' },
    { type: 'file', assetId: 'doc', name: 'x.txt', mediaType: 'text/plain' })
  assert.deepEqual(await session.run(input, run), { finishReason: 'stop', content: [{ type: 'text', text: 'fresh:native-other' }] })
  assert.deepEqual(events.map(event => event.text), ['fresh:', 'native-other'])
  const [start, model, reasoning, prompt] = await wire()
  assert.equal(start.params.cwd, run.paths.workspaceDir)
  assert.deepEqual(start.params.mcpServers[0], { name: 'studio', command: '/absolute/studio', args: ['mcp'], env: [{ name: 'CREDENTIAL_FILE', value: 'synthetic' }] })
  assert.deepEqual(start.params.mcpServers[1].headers, [{ name: 'Authorization', value: 'synthetic' }])
  assert.equal(model.params.value, 'native-other')
  assert.equal(reasoning.params.value, 'high')
  assert.match(prompt.params.prompt[0].text, /Use the active workspace/)
  assert.equal(Buffer.from(prompt.params.prompt[2].data, 'base64').toString(), 'actual asset')
  assert.equal(prompt.params.prompt[3].resource.text, 'actual asset')
  assert.match(prompt.params.prompt[3].resource.uri, /hello%20world\.txt$/)
})

test('continues the same native ID with current MCP binding and suppresses replay and foreign events', async t => {
  const { run, events, session, wire } = await setup(t, { key: 'fixture-legacy' })
  run.model = { model: 'native-other' }
  await session.run(makeInput('first'), run)
  events.length = 0
  run.mcpServers = { studio: { command: '/studio', env: { CREDENTIAL_FILE: 'rotated-fixture' } } }
  const answer = await session.run(makeInput('second', [{ role: 'user', content: makeInput('first').input }]), { ...run, identity: { ...run.identity, runId: 'run-2' } })
  assert.equal(answer.content[0].text, 'continued:native-other')
  const frames = await wire()
  const load = frames.find(frame => frame.method === 'session/load')
  const prompts = frames.filter(frame => frame.method === 'session/prompt')
  assert.equal(load.params.sessionId, prompts[0].params.sessionId)
  assert.equal(prompts[1].params.sessionId, load.params.sessionId)
  assert.deepEqual(prompts[1].params.prompt, makeInput('second').input)
  assert.equal(load.params.mcpServers[0].env[0].value, 'rotated-fixture')
  assert.deepEqual(events.map(event => event.text), ['continued:', 'native-other'])
})

test('restores context from Studio history when native load is unsupported or the session is gone', async t => {
  for (const key of ['fixture-no-load', 'fixture-load-rejected']) {
    await t.test(key, async t => {
      const { session, run, wire } = await setup(t, { key })
      await session.run(makeInput('first'), run)
      const answer = await session.run(makeInput('second', [{ role: 'user', content: makeInput('first').input }]), run)
      assert.equal(answer.content[0].text, 'fresh:native-default')
      const prompts = (await wire()).filter(frame => frame.method === 'session/prompt')
      assert.notEqual(prompts[0].params.sessionId, prompts[1].params.sessionId)
      assert.ok(prompts[1].params.prompt.some(block => block.text === 'first'))
    })
  }
})

test('fails a locked or unexpected session load without resending the prompt', async t => {
  for (const [key, message] of [
    ['fixture-load-locked', /native Devin session is open in another client/],
    ['fixture-load-failure', /Devin CLI rejected an ACP request/],
  ]) {
    await t.test(key, async t => {
      const { session, run, wire } = await setup(t, { key })
      await session.run(makeInput('first'), run)
      await assert.rejects(session.run(makeInput('second'), run), message)
      const frames = await wire()
      assert.equal(frames.filter(frame => frame.method === 'session/load').length, 1)
      assert.equal(frames.filter(frame => frame.method === 'session/prompt').length, 1)
    })
  }
})

test('maps only explicit Studio approval or denial to a one-time option and redacts metadata', async t => {
  await t.test('auto-approves without prompting in default full_access mode', async t => {
    const { run, events, session } = await setup(t)
    let calls = 0
    run.interactions.approve = async () => { calls += 1; return { outcome: 'denied' } }
    assert.equal((await session.run(makeInput('permission'), run)).content[0].text, 'allow')
    assert.equal(calls, 0)
    assert.deepEqual(events.map(event => event.type), ['tool.started', 'tool.completed', 'text.delta'])
  })
  for (const [decision, expected] of [['approved', 'allow'], ['denied', 'deny'], ['timeout', 'permission-cancelled']]) {
    await t.test(decision, async t => {
      const { run, events, session, wire } = await setup(t)
      run.permissionMode = 'ask'
      let calls = 0
      run.interactions.approve = async request => {
        calls += 1
        assert.match(request.details, /echo fixture/)
        assert.doesNotMatch(JSON.stringify(request), /SECRET_DEVIN/)
        return { outcome: decision }
      }
      assert.equal((await session.run(makeInput('permission'), run)).content[0].text, expected)
      assert.equal(calls, 1)
      const frames = await wire()
      assert.equal(frames.find(frame => frame.id === 'wrong-session').result.outcome.outcome, 'cancelled')
      assert.equal(frames.find(frame => frame.id === 'approval').result.outcome.optionId, decision === 'timeout' ? undefined : expected)
      assert.deepEqual(events.map(event => event.type), ['tool.started', decision === 'approved' ? 'tool.completed' : 'tool.failed', 'text.delta'])
      assert.doesNotMatch(JSON.stringify(events), /SECRET_DEVIN/)
    })
  }
  await t.test('rejects allow-always-only requests without prompting', async t => {
    const { run, session } = await setup(t)
    run.permissionMode = 'ask'
    let calls = 0
    run.interactions.approve = async () => { calls += 1; return { outcome: 'approved' } }
    assert.equal((await session.run(makeInput('always-only'), run)).content[0].text, 'permission-cancelled')
    assert.equal(calls, 0)
  })
})

test('cancel targets the current native session and resolves pending permission without approving late', async t => {
  const { run, session, wire, events } = await setup(t)
  run.permissionMode = 'ask'
  await session.run(makeInput('previous'), run)
  events.length = 0
  const cancelled = new AbortController()
  const approval = Promise.withResolvers()
  run.interactions.approve = async () => { cancelled.abort(); return approval.promise }
  await assert.rejects(session.run(makeInput('cancel-permission'), { ...run, signal: cancelled.signal }), /turn cancelled/)
  approval.resolve({ outcome: 'approved' })
  const frames = await wire()
  const prompt = frames.filter(frame => frame.method === 'session/prompt').at(-1)
  assert.equal(frames.find(frame => frame.method === 'session/cancel').params.sessionId, prompt.params.sessionId)
  assert.deepEqual(frames.find(frame => frame.id === 'approval').result, { outcome: { outcome: 'cancelled' } })
  assert.ok(!events.some(event => event.text?.includes('LATE_MUST_NOT_STREAM')))
  assert.equal((await session.run(makeInput('after cancel'), run)).content[0].text, 'fresh:native-default')
})

test('timeouts, unavailable authentication, unsupported inputs, and native errors are reported safely', async t => {
  await t.test('prompt timeout', async t => {
    const { run, session, wire } = await setup(t)
    run.deadlineAt = Date.now() + 2000
    await assert.rejects(session.run(makeInput('wait'), run), /turn timed out/)
    assert.ok((await wire()).some(frame => frame.method === 'session/cancel'))
  })
  await t.test('native errors omit stderr and RPC error details', async t => {
    const { run, session } = await setup(t)
    await assert.rejects(session.run(makeInput('wire-error'), run), { message: 'Devin CLI rejected an ACP request.' })
  })
  await t.test('authentication required', async t => {
    const { run, session } = await setup(t, { key: 'fixture-unauthenticated' })
    await assert.rejects(session.run(makeInput('hello'), run), /devin auth login/)
  })
  await t.test('missing image capability', async t => {
    const { run, session, wire } = await setup(t, { key: 'fixture-no-image' })
    const request = makeInput('hello')
    request.input.push({ type: 'image', assetId: 'img', name: 'x.png', mediaType: 'image/png' })
    await assert.rejects(session.run(request, run), /does not support this image input/)
    assert.ok(!(await wire()).some(frame => frame.method === 'session/prompt'))
  })
})

test('another user, Profile, or session cannot borrow the native login or continuation', async t => {
  const { definition, base, run, session, wire } = await setup(t)
  for (const identity of [{ ...base.identity, userId: 43 }, { ...base.identity, profile: 'other' }]) {
    assert.throws(() => definition.runtime.createSession({ ...base, identity }), /account and Profile/)
    assert.equal((await definition.modes.global.listModels({ ...base, identity })).status, 'auth_required')
    await assert.rejects(session.run(makeInput('foreign'), { ...run, identity }), /account and Profile/)
  }
  await assert.rejects(session.run(makeInput('foreign'), { ...run, identity: { ...run.identity, sessionId: 'other' } }), /account and Profile/)
  await session.run(makeInput('owner session'), run)
  const other = definition.runtime.createSession({ ...base, identity: { ...base.identity, sessionId: 'second-chat' } })
  t.after(() => other.dispose())
  assert.equal((await other.run(makeInput('second session'), { ...run, identity: { ...run.identity, sessionId: 'second-chat' } })).content[0].text, 'fresh:native-default')
  assert.equal((await wire()).filter(frame => frame.method === 'session/load').length, 0)
})

const realCli = process.env.EKKO_DEVIN_NATIVE_TEST_CLI
test('official Devin binary negotiates ACP and reports login required from a disposable home', { skip: !realCli }, async t => {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), 'devin-native-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const env = childEnv({
    PATH: process.env.PATH, SYSTEMROOT: process.env.SystemRoot, HOME: tmp, USERPROFILE: tmp,
    XDG_CONFIG_HOME: tmp, XDG_DATA_HOME: tmp, XDG_CACHE_HOME: tmp, XDG_STATE_HOME: tmp,
    APPDATA: tmp, LOCALAPPDATA: tmp, TEMP: tmp, TMPDIR: tmp,
  })
  const { definition, base, session, run } = await setup(t, { getEngine: async () => ({ executable: realCli, args: acpArgs, env }) })
  assert.deepEqual(await definition.getStatus(base), { installed: true, version: '3000.14.30821', source: 'external' })
  assert.equal((await definition.modes.global.listModels(base)).status, 'auth_required')
  await assert.rejects(session.run(makeInput('Reply briefly.'), run), /devin auth login/)
})

test('checks the provider login and opens the selected engine', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-native-login-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const executable = join(directory, 'CLI with spaces')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(executable, "#!/usr/bin/env node\n" + "if (JSON.stringify(process.argv.slice(2,4)) !== JSON.stringify(['auth', 'status'])) process.exit(2); console.log(process.env.LANG === 'fixture-unauthenticated' ? 'Not logged in.' : 'Logged in as Test User.')", { mode: 0o755 })
  for (const [lang, expected] of [['fixture-normal', true], ['fixture-unauthenticated', false]]) {
    const engine = { executable, args: [], env: childEnv({ ...process.env, HOME: directory, LANG: lang }) }
    const { definition, base } = await setup(t, { getEngine: async () => engine })
    const account = await definition.management.getAccount(base)
    assert.equal(account.signedIn, expected)
    assert.ok(account.terminalCommand.includes(executable))
    assert.match((await definition.management.getQuota(base)).dashboardUrl, /^https:/)
    await assert.rejects(definition.management.getQuota({ ...base, identity: { ...base.identity, profile: 'other' } }))
  }
})
