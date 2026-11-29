import type { AgentId } from './agents'

/** Identify an actual process launch, never an arbitrary argv substring. */
export function identifyShellLaunch (command: string): AgentId {
    const args = (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [])
        .map(arg => arg.replace(/^["']|["']$/g, ''))
    const executable = (args[0] ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? ''
    const exe = executable.replace(/\.(?:exe|cmd|bat|ps1|js|mjs|cjs)$/i, '')
    if (exe === 'codex' || exe === 'claude' || exe === 'gemini' || exe === 'agy') return exe
    if (exe !== 'node' && exe !== 'nodejs') return 'unknown'

    // Only the script position is an entry point. Later arguments and eval
    // strings are application data, even when they contain an agent's name.
    const script = (args[1] ?? '').replace(/\\/g, '/')
    if (/(?:^|\/)@openai\/codex\/bin\/codex\.js$/i.test(script)) return 'codex'
    if (/(?:^|\/)@anthropic-ai\/claude-code\/cli\.js$/i.test(script)) return 'claude'
    if (/(?:^|\/)@google\/gemini-cli\/(?:bundle\/gemini|dist\/index)\.js$/i.test(script)) return 'gemini'
    const entry = script.split('/').pop()?.toLowerCase()
    if (/^(?:codex|claude|gemini|agy)(?:\.(?:js|mjs|cjs))?$/.test(entry ?? '')) {
        return entry!.replace(/\.(?:js|mjs|cjs)$/i, '') as AgentId
    }
    return 'unknown'
}
