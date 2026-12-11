import * as path from 'path'
import * as fs from 'fs'
import { parse } from 'smol-toml'

const marker = ' # AgentDeck turn completion'
const scriptName = 'agentdeck-codex-notify.py'

function registration (program: string, script: string): string {
    return 'notify = ' + JSON.stringify([program, '-I', script.replace(/\\/g, '/'), '--turn-complete']) + marker
}

function pythonExecutable (): string {
    if (process.platform !== 'win32') return 'python3'
    for (const part of (process.env.PATH ?? '').split(path.delimiter)) {
        const dir = part.replace(/^"(.*)"$/, '$1')
        if (!path.isAbsolute(dir)) continue
        const file = path.join(dir, 'python.exe')
        if (fs.statSync(file, {throwIfNoEntry: false})?.isFile()) return file
    }
    throw Error('Python 3.8+ executable missing from PATH')
}

export function usesDirectNotify (file: string): boolean {
    if (process.platform !== 'win32') return false
    try { return planTurnNotify(fs.readFileSync(file, 'utf8'), 'view', '').direct }
    catch { return false }
}

/** Remove only a registration written by this installer, preserving all other TOML bytes. */
export function planTurnNotify (source: string, action: string, hooksDir: string, priorStopKeys: string[] = []) {
    const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
    const body = source.slice(bom.length)
    const config = parse(body)
    const argv = config.notify
    const registered = Array.isArray(argv) && typeof argv[0] === 'string' && typeof argv[2] === 'string'
        && path.basename(argv[2]) === scriptName ? registration(argv[0], argv[2]) : null
    let rest = body
    if (registered) {
        // Codex may have inserted other top-level settings above our registration.
        for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
            if (line.trimEnd() !== registered) continue
            const candidate = body.replace(line, '')
            // A match inside a TOML multiline string does not own the root key.
            if (parse(candidate).notify === undefined) rest = candidate
            break
        }
    }
    const owned = rest !== body
    if (action === 'view' || action === 'history') return { text: source, direct: owned }
    if (action !== 'apply') return { text: bom + rest, direct: false }
    const state = (config.hooks as any)?.state ?? {}
    const disabled = priorStopKeys.some(key => state[key]?.enabled === false)
    if (disabled || (config.features as any)?.hooks === false || (!owned && argv !== undefined)
        || Object.values(config.profiles ?? {}).some(profile => profile && typeof profile === 'object' && 'notify' in profile)) {
        return { text: bom + rest, direct: false }
    }
    const eol = body.includes('\r\n') ? '\r\n' : '\n'
    const next = registration(pythonExecutable(), path.resolve(hooksDir, scriptName))
    return { text: owned && next === registered ? source : bom + next + eol + rest, direct: true }
}
