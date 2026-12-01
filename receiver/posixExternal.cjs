'use strict'

// Native POSIX counterpart of the no-tab branch in agentdeck-notify.ps1.
// The relay's pid identifies the agent itself; never substitute the receiver PID.
const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { read, write } = require('./state.cjs')
const execFileAsync = promisify(execFile)

class PosixExternalError extends Error {
    constructor (message, { permanent = false, code = 'POSIX_EXTERNAL_FAILED' } = {}) {
        super(message)
        this.name = 'PosixExternalError'
        this.code = code
        this.permanent = permanent
    }
}

function linuxSnapshot () {
    const rows = []
    for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue
        try {
            const stat = fs.readFileSync(path.join('/proc', entry, 'stat'), 'utf8')
            // comm is parenthesized and may contain spaces or ')' characters.
            const open = stat.indexOf('('), close = stat.lastIndexOf(')')
            if (open < 0 || close <= open) continue
            const fields = stat.slice(close + 1).trim().split(/\s+/)
            const ppid = Number(fields[1])
            if (!Number.isInteger(ppid)) continue
            rows.push({ pid: Number(entry), ppid, name: stat.slice(open + 1, close) })
        } catch {
            // Processes can exit between readdir and stat. Other rows remain useful.
        }
    }
    if (!rows.length) throw new PosixExternalError('Linux process table is empty')
    return rows
}

async function defaultProcessSnapshot () {
    if (process.platform === 'linux') return linuxSnapshot()
    let stdout
    try {
        ;({ stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm='], {
            timeout: 1500, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
        }))
    } catch (error) {
        throw new PosixExternalError(`Unable to read POSIX process table: ${error.message}`, {
            permanent: error.code === 'ENOENT', code: error.code || 'POSIX_PROCESS_TABLE_FAILED',
        })
    }
    const rows = stdout.split(/\r?\n/).map(line => {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
        return match ? { pid: Number(match[1]), ppid: Number(match[2]), name: match[3] } : null
    }).filter(Boolean)
    if (!rows.length) throw new PosixExternalError('POSIX process table is empty')
    return rows
}

function ancestry (rows, origin) {
    if (!Number.isSafeInteger(origin) || origin <= 0) {
        throw new PosixExternalError('External hook has no valid origin PID', {
            permanent: true, code: 'POSIX_ORIGIN_PID_INVALID',
        })
    }
    const table = new Map()
    for (const row of rows) {
        if (Number.isSafeInteger(row?.pid) && row.pid > 0 && Number.isSafeInteger(row?.ppid) && row.ppid >= 0) {
            table.set(row.pid, row)
        }
    }
    if (!table.has(origin)) {
        throw new PosixExternalError('External hook origin PID is absent from the process table', {
            permanent: true, code: 'POSIX_ORIGIN_PID_MISSING',
        })
    }
    const pids = [], seen = new Set()
    let pid = origin
    // Match the Windows worker's bounded 16-process ancestry walk.
    for (let depth = 0; depth < 16 && pid > 0 && !seen.has(pid); depth++) {
        const row = table.get(pid)
        if (!row) break
        pids.push(pid); seen.add(pid)
        if (row.ppid === pid) break
        pid = row.ppid
    }
    return pids
}

async function posixExternalEvent (root, event, services = {}) {
    const sid = event.hook.session_id || event.options?.SessionId
    const file = path.join(root, 'status', sid + '.json')
    // A receipt can fail after the state write. Replay must also work after
    // the originating process has exited.
    if (read(file)?.ts >= event.ts) return { handled: true }
    const snapshot = services.posixProcessSnapshot || defaultProcessSnapshot
    let rows
    try { rows = await snapshot() } catch (error) {
        if (error instanceof PosixExternalError) throw error
        throw new PosixExternalError(`Unable to read POSIX process table: ${error.message}`, {
            permanent: error.permanent === true || error.code === 'ENOENT', code: error.code || 'POSIX_PROCESS_TABLE_FAILED',
        })
    }
    // Another window may have published a newer state during the OS query.
    const previous = read(file)
    if (previous?.ts >= event.ts) return { handled: true }
    const pids = ancestry(rows, Number(event.pid))
    const options = event.options || {}
    const payload = {
        sessionId: sid, ts: event.ts, agent: 'agy', identityRequired: true,
        status: options.Status || previous?.status || 'running', pids,
    }
    if (event.hook.cwd) payload.cwd = String(event.hook.cwd)
    if (event.hook.tool_input?.file_path) payload.file = String(event.hook.tool_input.file_path)
    write(file, payload, event.id)
    return { handled: true, payload }
}

module.exports = { PosixExternalError, ancestry, linuxSnapshot, posixExternalEvent }
