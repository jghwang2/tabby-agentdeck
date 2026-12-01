'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const childProcess = require('node:child_process')
const { test } = require('node:test')

const spawned = []
const realSpawn = childProcess.spawn
childProcess.spawn = function (command, ...args) {
    spawned.push(command)
    return realSpawn.call(this, command, ...args)
}
const { HookDispatcher } = require('../receiver/dispatcher.cjs')
childProcess.spawn = realSpawn

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX external receiver' : false }
const roots = []
function fixture (options = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-posix-receiver-'))
    roots.push(root)
    const reports = []
    const diagnostics = []
    const snapshots = [...(options.snapshots || []), [
        { pid: 410, ppid: 300, name: 'agy' },
        { pid: 300, ppid: 200, name: 'zsh' },
        { pid: 200, ppid: 1, name: 'Tabby' },
        { pid: 1, ppid: 0, name: 'launchd' },
    ]]
    const dispatcher = new HookDispatcher(root, undefined, {
        report: payload => reports.push(payload),
        diagnostic: entry => diagnostics.push(entry),
        posixProcessSnapshot: async () => {
            const next = snapshots.length > 1 ? snapshots.shift() : snapshots[0]
            if (next instanceof Error) throw next
            return next
        },
        ...(options.services || {}),
    })
    const event = {
        channel: 'agentdeck-hook', id: options.id || 'agy-stop', ts: Date.now(), kind: 'notify', pid: 410,
        env: { AGENTDECK_TAB: '' }, options: { Agent: 'agy', Status: 'done' },
        hook: { session_id: options.sessionId || 'agy-posix', hook_event_name: 'Stop', cwd: '/tmp/project' },
    }
    return { root, event, dispatcher, reports, diagnostics }
}

async function settle (promise) {
    try { return { value: await promise } } catch (error) { return { error } }
}

test('POSIX AGY Stop keeps origin ancestry and succeeds without PowerShell', posixOnly, async () => {
    const { root, event, dispatcher, reports } = fixture()
    spawned.length = 0
    const reply = await dispatcher.accept(event)
    assert.equal(reply.accepted, true)
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'status', 'agy-posix.json'), 'utf8'))
    for (const payload of [saved, reports[0]]) {
        assert.equal(payload.sessionId, 'agy-posix')
        assert.equal(payload.agent, 'agy')
        assert.equal(payload.status, 'done')
        assert.equal(payload.identityRequired, true)
        assert.equal(payload.tabId, undefined)
        assert.equal(Object.hasOwn(payload, 'tabId'), false)
        assert.deepEqual(payload.pids, [410, 300, 200, 1])
        assert.equal(payload.cwd, '/tmp/project')
    }
    assert.ok(!spawned.includes('powershell.exe'), 'POSIX must never start the Windows legacy worker')
    assert.ok(fs.existsSync(path.join(root, 'hook-receipts', event.id + '.json')))
    assert.ok(!fs.existsSync(path.join(root, 'hook-inbox', event.id + '.json')))
})

test('temporary POSIX snapshot errors retain one durable event for backoff/replay', posixOnly, async () => {
    const temporary = Object.assign(new Error('ps temporarily unavailable'), { code: 'EAGAIN' })
    const { root, event, dispatcher, diagnostics } = fixture({ snapshots: [temporary] })
    const first = await settle(dispatcher.accept(event))
    assert.ok(first.error, 'the initial worker failure is observable to the caller')
    assert.ok(fs.existsSync(path.join(root, 'hook-inbox', event.id + '.json')))
    assert.ok(!fs.existsSync(path.join(root, 'hook-receipts', event.id + '.json')))
    assert.ok(diagnostics.some(entry => entry.eventId === event.id && entry.outcome === 'retry'))

    dispatcher.nextScan = 0
    dispatcher.poll()
    await dispatcher.tail
    assert.equal(diagnostics.filter(entry => entry.eventId === event.id && entry.outcome === 'retry').length, 1,
        'a poll inside the backoff window must not rerun the worker')

    const retryAt = dispatcher.retryAfter(event.id)
    assert.ok(Number.isFinite(retryAt) && retryAt > Date.now())
    dispatcher.retryAt.set(event.id, 0)
    dispatcher.nextScan = 0
    dispatcher.poll()
    const replay = await dispatcher.tail
    assert.ok(replay.every(result => result.status === 'fulfilled'), JSON.stringify(replay))
    assert.ok(!fs.existsSync(path.join(root, 'hook-inbox', event.id + '.json')))
    assert.ok(fs.existsSync(path.join(root, 'hook-receipts', event.id + '.json')))
    assert.ok(diagnostics.some(entry => entry.eventId === event.id && entry.outcome === 'success' && entry.attempt === 2))
})

test('receipt persistence failures enter backoff before worker success is acknowledged', posixOnly, async () => {
    let snapshots = 0
    const baseSnapshot = async () => [{ pid: 410, ppid: 1, name: 'agy' }]
    const { root, event, dispatcher, diagnostics, reports } = fixture({ services: {
        posixProcessSnapshot: async () => { snapshots++; return baseSnapshot() },
    } })
    const realWrite = fs.writeFileSync
    let inject = true
    fs.writeFileSync = function (file, ...args) {
        if (inject && String(file).endsWith(path.join('hook-receipts', event.id + '.json.tmp'))) {
            throw Object.assign(new Error('receipt disk full'), { code: 'ENOSPC' })
        }
        return realWrite.call(this, file, ...args)
    }
    let first
    try { first = await settle(dispatcher.accept(event)) } finally {
        inject = false
        fs.writeFileSync = realWrite
    }
    assert.ok(first.error)
    assert.ok(dispatcher.retryAfter(event.id) > Date.now(), 'receipt failure must not clear retry state')
    assert.ok(diagnostics.some(entry => entry.eventId === event.id && entry.outcome === 'retry'))
    const before = snapshots
    dispatcher.nextScan = 0
    dispatcher.poll()
    await dispatcher.tail
    assert.equal(snapshots, before, 'poll during receipt backoff must not rerun the process snapshot')
    dispatcher.services.posixProcessSnapshot = async () => { throw new Error('origin exited') }
    dispatcher.retryAt.set(event.id, 0)
    await dispatcher.accept(event)
    assert.equal(reports.length, 1, 'replay does not repeat the status notification')
    assert.ok(fs.existsSync(path.join(root, 'hook-receipts', event.id + '.json')))
    assert.ok(!fs.existsSync(path.join(root, 'hook-inbox', event.id + '.json')))
})

test('a newer status published during ancestry lookup survives the older event', posixOnly, async () => {
    const { root, event, dispatcher, reports } = fixture()
    const file = path.join(root, 'status', event.hook.session_id + '.json')
    const newer = { sessionId: event.hook.session_id, ts: event.ts + 1, status: 'running' }
    dispatcher.services.posixProcessSnapshot = async () => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(newer))
        return []
    }
    assert.equal((await dispatcher.accept(event)).accepted, true)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), newer)
    assert.equal(reports.length, 0)
})

test('permanent POSIX identity errors are diagnosed without a tight failure loop', posixOnly, async () => {
    const { root, event, dispatcher, diagnostics } = fixture()
    event.pid = 0
    const first = await settle(dispatcher.accept(event))
    assert.ok(first.error)
    assert.ok(!spawned.includes('powershell.exe'))
    assert.ok(diagnostics.some(entry => entry.eventId === event.id && entry.outcome === 'permanent'))
    const before = diagnostics.length
    dispatcher.nextScan = 0
    dispatcher.poll()
    await dispatcher.tail
    assert.equal(diagnostics.length, before, 'permanent failures must not retry on every poll')
    assert.ok(fs.existsSync(path.join(root, 'hook-inbox', event.id + '.json')),
        'a failed event remains durable for diagnosis and an explicit later replay')
})

test('POSIX no-tab events never acquire an active tab fallback', posixOnly, async () => {
    const { event, dispatcher, reports } = fixture({
        snapshots: [[{ pid: 410, ppid: 300, name: 'agy' }, { pid: 300, ppid: 1, name: 'external-shell' }]],
    })
    await dispatcher.accept(event)
    assert.equal(reports.length, 1)
    assert.equal(reports[0].identityRequired, true)
    assert.equal(Object.hasOwn(reports[0], 'tabId'), false)
    assert.deepEqual(reports[0].pids, [410, 300])
})

test.after(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})
