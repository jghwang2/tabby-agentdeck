const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const target = path.join(root, 'test', 'packageContents.test.cjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-package-spawn-'))
const capture = path.join(tmp, 'invocation.json')
const preload = path.join(tmp, 'preload.cjs')
const manifest = JSON.stringify([{ files: [
    { path: 'hooks/agentdeck-agy-notify.py' },
    { path: 'scripts/agentdeck-agy-setup.py' },
    { path: 'receiver/posixExternal.cjs' },
    { path: 'docs/AGY.md' },
] }])
fs.writeFileSync(preload, `
const cp = require('node:child_process'), fs = require('node:fs')
cp.spawnSync = (file, args) => {
    fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ file, args }))
    return { status: 0, stdout: ${JSON.stringify(manifest)}, stderr: '' }
}
`)
const npmCli = path.join(tmp, 'custom npm-cli.js')
const captured = cp.spawnSync(process.execPath, ['-r', preload, target], {
    cwd: root, encoding: 'utf8', env: { ...process.env, npm_execpath: npmCli },
})
assert.equal(captured.status, 0, captured.stderr)
const invocation = JSON.parse(fs.readFileSync(capture, 'utf8'))
assert.equal(invocation.file, process.execPath, 'Windows must launch Node, not the npm shim')
assert.equal(invocation.args[0], npmCli, 'the active npm CLI entry point must be used')
assert.deepEqual(invocation.args.slice(1), ['pack', '--dry-run', '--ignore-scripts', '--json'])

if (process.platform === 'win32') {
    const standalone = cp.spawnSync(process.execPath, ['-r', preload, target], {
        cwd: root, encoding: 'utf8', env: { ...process.env, npm_execpath: '' },
    })
    assert.equal(standalone.status, 0, standalone.stderr)
    const fallback = JSON.parse(fs.readFileSync(capture, 'utf8'))
    assert.equal(fallback.file, process.execPath, 'standalone Windows runs must also launch Node')
    assert.equal(path.basename(fallback.args[0]), 'npm-cli.js')
    assert.ok(fs.existsSync(fallback.args[0]), 'the standalone npm CLI entry point must exist')
    assert.deepEqual(fallback.args.slice(1), ['pack', '--dry-run', '--ignore-scripts', '--json'])
}

fs.writeFileSync(preload, `
const cp = require('node:child_process')
cp.spawnSync = () => ({ status: null, error: new Error('spawn npm ENOENT'), stderr: '' })
`)
const failed = cp.spawnSync(process.execPath, ['-r', preload, target], { cwd: root, encoding: 'utf8' })
assert.notEqual(failed.status, 0)
assert.match(failed.stderr, /spawn npm ENOENT/, 'process startup failures must not be hidden by empty stderr')
console.log('PASS package test uses the active npm CLI and reports process startup errors')
