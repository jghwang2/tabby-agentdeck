// Windows integration: real Codex CLI, local Responses API fixture, packaged relay.
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { test } = require('node:test')
const fixture = require('./notifyFixture.cjs')
const { planHookManagement, applyHookManagement } = require('../src/hookManagement.ts')
const { planTurnNotify } = require('../src/codexTurnNotify.ts')
const { stateEvent } = require('../receiver/state.cjs')
const hooks = path.resolve(__dirname, '../hooks')

test('manage the direct notifier without taking ownership of user configuration', () => {
    const original = '\uFEFF# user config\r\n[features]\r\nhooks = true\r\n'
    const installed = planTurnNotify(original, 'apply', hooks)
    assert.ok(installed.direct)
    assert.deepEqual(planTurnNotify(installed.text, 'apply', hooks), installed)
    assert.equal(planTurnNotify(installed.text, 'reset', hooks).text, original)
    const reordered = installed.text.replace('\uFEFF', '\uFEFFmodel = "local"\r\n')
    assert.equal(planTurnNotify(reordered, 'reset', hooks).text, original.replace('\uFEFF', '\uFEFFmodel = "local"\r\n'))
    const disabled = "[hooks.state.'home:stop:0:0']\nenabled = false\n"
    assert.deepEqual(planTurnNotify(disabled, 'apply', hooks, ['home:stop:0:0']), {text: disabled, direct: false})
    for (const custom of ['"notify" = [\n"my app.exe"\n]', '[profiles.work]\nnotify = ["mine"]', '[features]\nhooks = false']) {
        assert.deepEqual(planTurnNotify(custom, 'apply', hooks), { text: custom, direct: false })
    }
})

function codexExecutable () {
    if (process.env.CODEX_TEST_EXE) return process.env.CODEX_TEST_EXE
    const shims = execFileSync('where.exe', ['codex.cmd'], {encoding: 'utf8'}).trim().split(/\r?\n/)
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    for (const shim of shims) {
        const modules = path.join(path.dirname(shim), 'node_modules')
        for (const base of [path.join(modules, '@openai/codex/node_modules'), modules]) {
            const exe = path.join(base, '@openai', 'codex-win32-' + process.arch, 'vendor', arch + '-pc-windows-msvc/bin/codex.exe')
            if (fs.existsSync(exe)) return exe
        }
    }
    throw Error('Set CODEX_TEST_EXE to the native Windows Codex CLI executable')
}

test('real Windows CLI completes a turn without a shell and recovers oversized turns from the bound rollout',
    {skip: process.platform !== 'win32', timeout: 120000}, async t => {
    const exe = codexExecutable()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck codex '))
    t.after(() => fs.rmSync(home, {recursive: true, force: true, maxRetries: 6, retryDelay: 150}))
    fs.mkdirSync(path.join(home, 'status'))
    const reports = []
    const receiver = net.createServer(socket => {
        let buffer = ''
        socket.setEncoding('utf8')
        socket.on('data', chunk => {
            buffer += chunk
            if (!buffer.includes('\n')) return
            const event = JSON.parse(buffer)
            stateEvent(home, event)
            reports.push({event, at: performance.now()})
            socket.end(JSON.stringify({id: event.id, accepted: true}) + '\n')
        })
    })
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    t.after(() => receiver.close())
    fs.writeFileSync(path.join(home, 'port'), String(receiver.address().port))
    let reply, completed
    const model = http.createServer((req, res) => {
        req.resume()
        req.on('end', () => {
            const events = [
                {type: 'response.created', response: {id: 'resp_1'}},
                {type: 'response.output_item.done', item: {id: 'msg_1', type: 'message', role: 'assistant',
                    content: [{type: 'output_text', text: reply}]}},
                {type: 'response.completed', response: {id: 'resp_1', status: 'completed',
                    usage: {input_tokens: 2, output_tokens: 1, total_tokens: 3}}},
            ]
            res.writeHead(200, {'Content-Type': 'text/event-stream'})
            completed = performance.now()
            res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
        })
    })
    model.listen(0, '127.0.0.1')
    await once(model, 'listening')
    t.after(() => model.close())
    fs.writeFileSync(path.join(home, 'config.toml'), [
        'model = "gpt-5.4"', 'model_provider = "fixture"', '[model_providers.fixture]', 'name = "fixture"',
        'wire_api = "responses"', 'supports_websockets = false', 'base_url = "http://127.0.0.1:' + model.address().port + '/v1"', '',
    ].join('\n'))
    applyHookManagement(planHookManagement('codex', 'apply', [home], hooks))
    const installed = JSON.parse(fs.readFileSync(path.join(home, 'hooks.json')))
    assert.equal(installed.hooks.Stop, undefined)
    assert.ok(installed.hooks.SessionEnd.length)
    const env = {...process.env, CODEX_HOME: home, AGENTDECK_RUNTIME_ROOT: home, AGENTDECK_TAB: 'test-tab'}
    delete env.AGENTDECK_ORIGIN_PID
    for (const large of [false, true]) {
        reply = large ? '가'.repeat(40000) : 'OK'
        const child = spawn(exe, ['exec', '--skip-git-repo-check', '--json', 'Return OK.'],
            {env, cwd: home, windowsHide: true, timeout: 45000, stdio: ['ignore', 'pipe', 'pipe']})
        let out = '', err = ''
        child.stdout.on('data', chunk => { out += chunk })
        child.stderr.on('data', chunk => { err += chunk })
        const [code] = await once(child, 'close')
        assert.equal(code, 0, err.slice(-1200))
        const events = out.trim().split(/\r?\n/).map(line => JSON.parse(line))
        assert.ok(events.some(e => e.type === 'turn.completed'))
        const sid = events.find(e => e.type === 'thread.started').thread_id
        if (!large) {
            for (let i = 0; !reports.length && i < 100; i++) await delay(50)
            assert.equal(reports.length, 1)
            const {event, at} = reports[0]
            assert.equal(event.pid, child.pid, 'Python must be a direct child of Codex')
            assert.equal(event.hook.session_id, sid)
            assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'status', sid + '.json'))).status, 'done')
            t.diagnostic('Model completion to receiver status write: ' + Math.round(at - completed) + ' ms')
            assert.ok(at - completed < 3000, 'turn completion exceeded the former hook deadline')
            continue
        }
        const {service, tab} = fixture()
        const badge = {status: 'running'}
        service.tabSession.set(tab, sid)
        service.hookAgent.set(tab, 'codex')
        Object.assign(service, {app: {tabs: [tab]}, sessionTab: new Map([[sid, tab]]), codexScans: new Map(),
            codexHome: home, applied: new Map([[sid, 1]]), diag: () => {}, status: {
                get: () => badge, setManual: (target, status) => { assert.equal(target, tab); badge.status = status },
            }})
        for (let i = 0; badge.status === 'running' && i < 60; i++) {
            service.scanCodexMeta()
            await delay(50)
        }
        assert.equal(badge.status, 'done', 'the persisted turn must recover the bound tab')
        badge.status = 'running'
        service.applied.set(sid, Date.now() + 1)
        service.scanCodexMeta()
        assert.equal(badge.status, 'running', 'an older completion must not overwrite a newer running hook')
    }
})
