import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, test } from 'vitest'
import { createApp } from '../app.ts'
import { pipelineVmBackend, type GuestVmOptions } from '../guest-vm.ts'
import { createGondolinSandbox } from '../sandbox/gondolin.ts'
import { imageDir, imageExists } from '../sandbox/image.ts'
import { createProject } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { seedMain } from '../test-project.ts'
import { appSessionCookie, sendTo, signedIn, TEST_APPS_DOMAIN, TEST_PUBLIC_URL } from '../test-web.ts'
import { recordVersion } from '../versions.ts'
import { createRuntime } from './runtime.ts'

// Boots real VMs, so it only runs with HOBWORK_VM_TESTS=1 (`pnpm test:vm`).
// Python is in the guest image, so this proves a non-Node app builds in a
// pipeline VM and runs in a runtime VM with no Hobwork SDK code.
describe.runIf(process.env.HOBWORK_VM_TESTS === '1')('Python app in VMs', { timeout: 300_000 }, () => {
  test('builds and runs a standard Python HTTP server in app mode', async () => {
    const image = imageDir()
    if (!imageExists(image)) throw new Error(`no guest image at ${image}, run images/build.sh`)
    const vmOptions: GuestVmOptions = { image, createSandbox: createGondolinSandbox }
    const pipelineVms = pipelineVmBackend(vmOptions)
    const host = createTestHost()
    const runtime = createRuntime(host, {
      createSandbox: vmOptions.createSandbox,
      image,
      startBuildVm: pipelineVms.start,
    })
    let server: Server | undefined
    try {
      await createProject(host, 'pyapp')
      const commit = await seedMain(host, 'pyapp', {
        'pyproject.toml': '[project]\nname = "pyapp"\nversion = "0.1.0"\n',
        '__main__.py': `import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get('HOBWORK_PORT', '8080'))

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def answer(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        if self.path == '/healthz':
            return self.answer({'ok': True})
        self.answer({'path': self.path, 'cookie': self.headers.get('cookie')})
    def do_POST(self):
        length = int(self.headers.get('content-length', '0'))
        self.answer({
            'path': self.path,
            'body': self.rfile.read(length).decode(),
            'cookie': self.headers.get('cookie'),
            'authorization': self.headers.get('authorization'),
        })

HTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
`,
        'hobwork.json': JSON.stringify({
          mode: 'app',
          health: '/healthz',
          scripts: { build: 'mkdir -p dist && cp __main__.py dist/__main__.py' },
        }),
      })
      const project = host.db.prepare('SELECT id FROM projects WHERE name = ?').get('pyapp') as { id: number }
      const version = recordVersion(host, { projectId: project.id, commit, summary: 'Python app' })
      await runtime.deploy({ project: 'pyapp', version: version.number, commit, reason: 'merge' })

      server = createApp(host, {
        runtime,
        web: { publicUrl: TEST_PUBLIC_URL, allowlist: { emails: ['kaan@example.com'], subjects: [] }, anyHost: true },
      })
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const { cookie } = signedIn(host)
      const appCookie = appSessionCookie(host, cookie, 'pyapp')
      const origin = `http://pyapp.${TEST_APPS_DOMAIN}`
      const res = await sendTo(base, `${origin}/api/hello?x=1`, {
        method: 'POST',
        headers: { cookie: `app_cookie=1; ${appCookie}`, origin, 'x-app': 'yes' },
        body: 'hello from the host',
      })
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toEqual({
        path: '/api/hello?x=1',
        body: 'hello from the host',
        cookie: 'app_cookie=1',
        authorization: null,
      })
    } finally {
      await runtime.stop()
      await pipelineVms.stopAll()
      if (server) {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server!.close(() => resolve()))
      }
      host.dispose()
    }
  })

  test('runs an executable Python handler entrypoint with the runner protocol and token file', async () => {
    const image = imageDir()
    if (!imageExists(image)) throw new Error(`no guest image at ${image}, run images/build.sh`)
    const vmOptions: GuestVmOptions = { image, createSandbox: createGondolinSandbox }
    const pipelineVms = pipelineVmBackend(vmOptions)
    const host = createTestHost()
    const runtime = createRuntime(host, {
      createSandbox: vmOptions.createSandbox,
      image,
      startBuildVm: pipelineVms.start,
    })
    try {
      await createProject(host, 'pyhandler')
      const handler = `#!/usr/bin/env python3
import base64, json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

token_file = os.environ['HOBWORK_RUNNER_TOKEN_FILE']
with open(token_file) as f:
    token = f.read().strip()
os.unlink(token_file)
port = int(os.environ.get('HOBWORK_RUNNER_PORT', '8080'))

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def authorized(self):
        if self.headers.get('authorization') != 'Bearer ' + token:
            self.send_json(401, {'error': 'unauthorized'})
            return False
        return True
    def do_GET(self):
        if not self.authorized():
            return
        if self.path == '/ready':
            return self.send_json(200, {'ok': True, 'protocolVersion': 1})
        self.send_json(404, {'error': 'not found'})
    def do_POST(self):
        if not self.authorized():
            return
        if self.path != '/invoke':
            return self.send_json(404, {'error': 'not found'})
        length = int(self.headers.get('content-length', '0'))
        message = json.loads(self.rfile.read(length))
        body = {
            'handler': message['handler'],
            'name': message['invocation']['name'],
            'protocolVersion': message.get('protocolVersion'),
            'tokenDeleted': not os.path.exists(token_file),
        }
        encoded = base64.b64encode(json.dumps(body).encode()).decode()
        self.send_json(200, {'ok': True, 'response': {'status': 200, 'headers': [['content-type', 'application/json']], 'body': encoded}})

HTTPServer(('127.0.0.1', port), Handler).serve_forever()
`
      const commit = await seedMain(host, 'pyhandler', {
        'handler.py': handler,
        'hobwork.json': JSON.stringify({
          entrypoint: 'dist/handler.py',
          routes: { 'GET /py': { handler: 'handlers/py.py' } },
          scripts: {
            // sandboxfs does not apply chmod after create; create the file with an execute mode.
            build: `mkdir -p dist && node -e "const fs=require('node:fs');fs.writeFileSync('dist/handler.py',fs.readFileSync('handler.py'),{mode:0o755})"`,
          },
        }),
      })
      const project = host.db.prepare('SELECT id FROM projects WHERE name = ?').get('pyhandler') as { id: number }
      const version = recordVersion(host, { projectId: project.id, commit, summary: 'Python handler' })
      await runtime.deploy({ project: 'pyhandler', version: version.number, commit, reason: 'merge' })
      const outcome = await runtime.invoke('pyhandler', { kind: 'route', name: 'GET /py', manual: false })
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect(JSON.parse(Buffer.from(outcome.response.body, 'base64').toString())).toEqual({
        handler: 'handlers/py.py',
        name: 'GET /py',
        protocolVersion: 1,
        tokenDeleted: true,
      })
    } finally {
      await runtime.stop()
      await pipelineVms.stopAll()
      host.dispose()
    }
  })

})
