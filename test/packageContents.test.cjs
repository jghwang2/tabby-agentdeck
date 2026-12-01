const assert = require('node:assert/strict'), { spawnSync } = require('node:child_process')
const path = require('node:path')
const npmCli = process.env.npm_execpath || (process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : '')
const command = npmCli ? process.execPath : 'npm'
const args = [...(npmCli ? [npmCli] : []), 'pack', '--dry-run', '--ignore-scripts', '--json']
const result = spawnSync(command, args, {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
})
assert.ifError(result.error)
assert.equal(result.status, 0, result.stderr || result.stdout)
const report = JSON.parse(result.stdout)
const manifest = Array.isArray(report) ? report[0] : Object.values(report)[0]
const files = new Set(manifest.files.map(file => file.path))
assert.deepEqual([...files].filter(file => file.includes('__pycache__/') || file.endsWith('.pyc')), [])
for (const required of ['hooks/agentdeck-agy-notify.py', 'scripts/agentdeck-agy-setup.py', 'receiver/posixExternal.cjs', 'docs/AGY.md']) {
    assert.ok(files.has(required), required + ' must be available to installed users')
}
console.log('PASS package contains AGY adapter, installer and setup documentation')
