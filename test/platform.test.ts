import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import FileStore from '../src/FileStore.ts'
import { WaelioCollection } from '../src/client.ts'

const repoRoot = path.resolve(process.cwd())
const distDir = path.join(repoRoot, 'dist')
const require = createRequire(import.meta.url)

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function runServerProcess(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGTERM')
        reject(
          new Error(
            `Timed out waiting for server startup.\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        )
      }
    }, 8000)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (!settled && stdout.includes('Listening on http://')) {
        settled = true
        clearTimeout(timeout)
        child.kill('SIGTERM')
        resolve(stdout)
      }
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })

    child.on('exit', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timeout)
        reject(
          new Error(
            `Server exited before listening (code ${code}).\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        )
      }
    })

    child.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timeout)
        reject(err)
      }
    })
  })
}

describe('Cross-platform compatibility', () => {
  it('FileStore rejects POSIX, Windows, UNC, drive-letter, and null-byte keys', () => {
    const tmpDir = makeTempDir('waelio-filestore-')
    try {
      const store = new FileStore({ storageDir: tmpDir })
      const badKeys = [
        '',
        '/etc/passwd',
        '../outside.txt',
        'nested/../../outside.txt',
        '\\Windows\\win.ini',
        '\\\\server\\share\\file.txt',
        'sub\\file.txt',
        'C:\\Windows\\win.ini',
        'C:secret.txt',
        'bad\0name.txt',
      ]
      for (const badKey of badKeys) {
        assert.throws(
          () => store.saveFile(badKey, Buffer.from('x')),
          /Invalid file key/,
          `Expected FileStore to reject key: ${JSON.stringify(badKey)}`,
        )
      }

      // Valid nested POSIX key works on all OSes
      store.saveFile('folder/sub/ok.txt', Buffer.from('hello'))
      assert.equal(store.hasFile('folder/sub/ok.txt'), true)
      assert.equal(store.getFileSize('folder/sub/ok.txt'), 5)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('built CJS and ESM artifacts export expected APIs and work end-to-end', async () => {
    assert.equal(fs.existsSync(path.join(distDir, 'index.js')), true)
    assert.equal(fs.existsSync(path.join(distDir, 'index.mjs')), true)
    assert.equal(fs.existsSync(path.join(distDir, 'server.js')), true)
    assert.equal(fs.existsSync(path.join(distDir, 'server.mjs')), true)
    assert.equal(fs.existsSync(path.join(distDir, 'client.js')), true)
    assert.equal(fs.existsSync(path.join(distDir, 'client.mjs')), true)

    const cjsIndex = require(path.join(distDir, 'index.js'))
    const cjsServer = require(path.join(distDir, 'server.js'))
    const cjsClient = require(path.join(distDir, 'client.js'))
    assert.equal(typeof cjsIndex.Database, 'function')
    assert.equal(typeof cjsIndex.FileStore, 'function')
    assert.equal(typeof cjsIndex.createServer, 'function')
    assert.equal(typeof cjsServer.createServer, 'function')
    assert.equal(typeof cjsClient.WaelioCollection, 'function')

    const esmIndex = await import(
      pathToFileURL(path.join(distDir, 'index.mjs')).href
    )
    const esmServer = await import(
      pathToFileURL(path.join(distDir, 'server.mjs')).href
    )
    const esmClient = await import(
      pathToFileURL(path.join(distDir, 'client.mjs')).href
    )
    assert.equal(typeof esmIndex.Database, 'function')
    assert.equal(typeof esmIndex.FileStore, 'function')
    assert.equal(typeof esmIndex.createServer, 'function')
    assert.equal(typeof esmServer.createServer, 'function')
    assert.equal(typeof esmClient.WaelioCollection, 'function')
  })

  it('client bundles are browser-safe (no Node.js built-in imports)', () => {
    for (const file of ['client.js', 'client.mjs']) {
      const content = fs.readFileSync(path.join(distDir, file), 'utf8')
      assert.equal(
        /node:(fs|http|path|crypto|events|url)/.test(content),
        false,
        `${file} must not import Node.js built-ins`,
      )
      assert.equal(
        /require\(["'](fs|http|path|crypto|events)["']\)/.test(content),
        false,
        `${file} must not require Node.js built-ins`,
      )
    }
  })

  it('WaelioCollection supports globalThis.EventSource without window (Web Workers / SSR / polyfills)', () => {
    let createdUrl = ''
    let closed = false
    const originalEventSource = (globalThis as any).EventSource

    class FakeEventSource {
      onmessage: ((e: any) => void) | null = null
      constructor(url: string) {
        createdUrl = url
      }
      close() {
        closed = true
      }
    }

    ;(globalThis as any).EventSource = FakeEventSource
    try {
      const col = new WaelioCollection('notes', {
        dbUrl: 'http://127.0.0.1:3714/',
      })
      assert.equal(createdUrl, 'http://127.0.0.1:3714/events')
      col.close()
      assert.equal(closed, true)
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as any).EventSource
      } else {
        ;(globalThis as any).EventSource = originalEventSource
      }
    }
  })

  it('direct CLI execution starts server for dist/server.js (CJS) and dist/server.mjs (ESM)', async () => {
    for (const entry of ['dist/server.js', 'dist/server.mjs']) {
      const tmpDir = makeTempDir('waelio-cli-')
      try {
        const output = await runServerProcess(
          process.execPath,
          [path.join(repoRoot, entry)],
          {
            DB_PORT: '0',
            DB_TOKEN: 'cli-test-token',
            DB_FILE: path.join(tmpDir, 'db.json'),
            DB_BLOBS_DIR: path.join(tmpDir, 'blobs'),
          },
        )
        assert.ok(
          output.includes('Listening on http://127.0.0.1:0'),
          `Expected ${entry} to listen, got: ${output}`,
        )
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    }
  })

  it('importing package from a user script named server.js / server.mjs does not auto-start a server', () => {
    const tmpDir = makeTempDir('waelio-user-server-')
    try {
      const cjsUserFile = path.join(tmpDir, 'server.js')
      fs.writeFileSync(
        cjsUserFile,
        `const pkg = require(${JSON.stringify(path.join(distDir, 'index.js'))});
console.log('LOADED_CJS:' + typeof pkg.createServer);`,
        'utf8',
      )
      const cjsRun = spawnSync(process.execPath, [cjsUserFile], {
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.equal(cjsRun.status, 0, cjsRun.stderr)
      assert.ok(cjsRun.stdout.includes('LOADED_CJS:function'))
      assert.equal(cjsRun.stdout.includes('Listening on'), false)

      const esmUserFile = path.join(tmpDir, 'server.mjs')
      fs.writeFileSync(
        esmUserFile,
        `import * as pkg from ${JSON.stringify(pathToFileURL(path.join(distDir, 'index.mjs')).href)};
console.log('LOADED_ESM:' + typeof pkg.createServer);`,
        'utf8',
      )
      const esmRun = spawnSync(process.execPath, [esmUserFile], {
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.equal(esmRun.status, 0, esmRun.stderr)
      assert.ok(esmRun.stdout.includes('LOADED_ESM:function'))
      assert.equal(esmRun.stdout.includes('Listening on'), false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
