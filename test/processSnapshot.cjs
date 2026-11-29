const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const cp = require('node:child_process')
require.extensions['.ts'] = (m, f) => m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText, f)

const table = process.platform === 'win32'
    ? JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ ProcessId: 100 + i, ParentProcessId: 1, CommandLine: '/bin/zsh' })))
    : Array.from({ length: 5 }, (_, i) => `${100 + i} 1 /bin/zsh`).join('\n') + '\n'
let calls = 0
let failNext = false
cp.execFile = (_file, _args, _options, callback) => {
    calls++
    setTimeout(() => failNext ? callback(new Error('temporary process table failure')) : callback(null, table), 5)
    return {}
}
const tree = require('../src/processTree.ts')

;(async () => {
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => tree.findAgentInProcessTree(100 + i)))
    assert.deepEqual(results, ['unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
    assert.equal(calls, 1, 'one reconciliation generation shares one full OS process snapshot')
    await tree.findAgentInProcessTree(100)
    assert.equal(calls, 1, 'settled snapshot is reused inside the same generation')

    tree.beginProcessReconciliation()
    await tree.findAgentInProcessTree(100)
    assert.equal(calls, 2, 'a new generation observes process exits instead of caching forever')

    failNext = true
    tree.beginProcessReconciliation()
    assert.equal(await tree.findAgentInProcessTree(100), 'unknown')
    assert.equal(calls, 3)
    failNext = false
    assert.equal(await tree.findAgentInProcessTree(100), 'unknown')
    assert.equal(calls, 4, 'failed snapshots are retried rather than negatively cached')
    console.log('PASS process snapshots are shared, generation-scoped and retry after failure')
})().catch(error => { console.error(error); process.exitCode = 1 })
