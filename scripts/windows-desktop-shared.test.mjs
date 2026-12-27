import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, writeFile, realpath, mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWindowsHostEnvironment } from './windows-host-environment.mjs';
import { windowsPowerShellEnvironment } from '../packages/codex-adapter/dist/desktop-platform.js';

test(
  'native desktop launcher selects only a byte-matching versioned CLI copy',
  {
    skip: process.platform !== 'win32',
    timeout: 30_000,
  },
  async () => {
    const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
    const directory = await mkdtemp(join(root, '.local/windows-shared-selector-'));
    const original = join(directory, 'package-codex.exe');
    const staging = join(directory, 'bin');
    const stale = join(staging, '0000000000000000');
    const matching = join(staging, '1111111111111111');
    await mkdir(stale, { recursive: true });
    await mkdir(matching, { recursive: true });
    await writeFile(original, 'expected-current-official-bytes');
    await writeFile(join(stale, 'codex.exe'), 'outdated-current-official-bytes');
    await writeFile(join(matching, 'codex.exe'), await readFile(original));
    const harness = join(directory, 'selector.cs');
    const executable = join(directory, 'selector.exe');
    await writeFile(
      harness,
      `using System;
public static class SelectorAcceptance {
  public static int Main(string[] args) {
    Console.OutputEncoding = new System.Text.UTF8Encoding(false);
    Console.Write(AgentHubDesktopSharedLauncher.ResolveOriginalExecutable(args[0],args[1]));
    return 0;
  }
}`,
      'utf8',
    );
    execFileSync(
      join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      [
        '/nologo',
        '/target:exe',
        '/main:SelectorAcceptance',
        '/reference:System.Web.Extensions.dll',
        `/out:${executable}`,
        join(root, 'packages/codex-adapter/windows/desktop-shared-launcher.cs'),
        harness,
      ],
      { windowsHide: true, stdio: 'pipe' },
    );
    const select = () =>
      execFileSync(executable, [original, staging], { windowsHide: true, encoding: 'utf8' });
    assert.equal(select(), join(matching, 'codex.exe'));
    await writeFile(join(matching, 'codex.exe'), 'outdated-current-official-bytes');
    assert.equal(select(), original, 'An unrelated/stale CLI cannot replace the package CLI');
    if (process.env.CODEX_APP_RESOURCE_CLI_PATH && process.env.CODEX_APP_RUNTIME_CLI_PATH) {
      const actual = execFileSync(
        executable,
        [
          process.env.CODEX_APP_RESOURCE_CLI_PATH,
          join(process.env.LOCALAPPDATA, 'OpenAI/Codex/bin'),
        ],
        { windowsHide: true, encoding: 'utf8' },
      );
      assert.equal(actual, process.env.CODEX_APP_RUNTIME_CLI_PATH);
      assert.match(
        execFileSync(actual, ['--version'], { windowsHide: true, encoding: 'utf8' }),
        /^codex-cli /,
      );
    }
  },
);

test('Windows shared Host requires authenticated original-desktop configuration', () => {
  const environment = {
    CODEX_RUNTIME_MODE: 'shared-runtime',
    CODEX_SHARED_SERVER_URL: 'ws://127.0.0.1:18798',
    CODEX_SHARED_SERVER_TOKEN_FILE: 'C:\\private\\capability-token',
    CODEX_SHARED_DESKTOP_ORIGINAL: '1',
  };
  assert.equal(validateWindowsHostEnvironment({ environment }), environment);
  for (const change of [
    { CODEX_SHARED_DESKTOP_ORIGINAL: '0' },
    { CODEX_SHARED_SERVER_TOKEN_FILE: '' },
    { CODEX_SHARED_SERVER_URL: 'ws://example.invalid:18798' },
    { CODEX_SHARED_SERVER_URL: 'ws://127.0.0.1:18798?token=secret' },
  ])
    assert.throws(() =>
      validateWindowsHostEnvironment({ environment: { ...environment, ...change } }),
    );
  assert.throws(() =>
    validateWindowsHostEnvironment({ environment: { CODEX_RUNTIME_MODE: 'managed-runtime' } }),
  );
});

test(
  'native launcher shares one isolated executor and preserves stdio on optional failures',
  {
    skip: process.platform !== 'win32' || !process.env.CODEX_APP_RUNTIME_CLI_PATH,
    timeout: 90_000,
  },
  async (t) => {
    const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
    const directory = await mkdtemp(join(root, '.local/windows-shared-acceptance-'));
    const state = join(directory, 'state');
    const reserve = createServer();
    await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
    const port = reserve.address().port;
    await new Promise((resolve) => reserve.close(resolve));
    const powershell = join(
      process.env.SystemRoot,
      'System32/WindowsPowerShell/v1.0/powershell.exe',
    );
    // Prepare an isolated launcher without consulting or changing the user's
    // installed CODEX_CLI_PATH. A production installation is not a test fixture.
    const prepare = join(directory, 'prepare-isolated.ps1');
    await writeFile(
      prepare,
      `param([string]$State,[string]$Source,[int]$Port)
$ErrorActionPreference='Stop'
$testUser=[Security.Principal.WindowsIdentity]::GetCurrent().User
function Protect-TestPath([string]$Path,[bool]$Directory=$false){
  if($Directory){
    $acl=[Security.AccessControl.DirectorySecurity]::new()
    $rule=[Security.AccessControl.FileSystemAccessRule]::new($testUser,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  }else{
    $acl=[Security.AccessControl.FileSecurity]::new()
    $rule=[Security.AccessControl.FileSystemAccessRule]::new($testUser,'FullControl','Allow')
  }
  $acl.SetOwner($testUser)
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule($rule)
  Set-Acl -LiteralPath $Path -AclObject $acl
}
[void][IO.Directory]::CreateDirectory($State)
Protect-TestPath $State $true
$launcher=Join-Path $State 'launcher.exe'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
$compileOutput=& $compiler /nologo /target:exe /optimize+ /reference:System.Web.Extensions.dll "/out:$launcher" $Source 2>&1
if($LASTEXITCODE -ne 0){throw 'ISOLATED_LAUNCHER_COMPILATION_FAILED'}
Protect-TestPath $launcher
$bytes=[byte[]]::new(32)
$rng=[Security.Cryptography.RandomNumberGenerator]::Create()
try{$rng.GetBytes($bytes)}finally{$rng.Dispose()}
$tokenFile=Join-Path $State 'capability-token'
$utf8=[Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText($tokenFile,[Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_'),$utf8)
Protect-TestPath $tokenFile
$config=Join-Path $State 'config.json'
[IO.File]::WriteAllText($config,(@{format='agent-hub-windows-shared-v1';url="ws://127.0.0.1:$Port";tokenFile=$tokenFile}|ConvertTo-Json -Compress),$utf8)
Protect-TestPath $config
foreach($name in @('service.lock','owner.json','transport-state.json')){
  $file=Join-Path $State $name
  [IO.File]::WriteAllText($file,'{}',$utf8)
  Protect-TestPath $file
}
`,
      'utf8',
    );
    execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        prepare,
        '-State',
        state,
        '-Source',
        join(root, 'packages/codex-adapter/windows/desktop-shared-launcher.cs'),
        '-Port',
        String(port),
      ],
      { windowsHide: true, stdio: 'pipe', env: windowsPowerShellEnvironment() },
    );
    const fixture = join(directory, 'native-entry.exe');
    const fixtureSource = join(directory, 'native-entry.cs');
    await writeFile(
      fixtureSource,
      `using System; using System.Reflection;
public static class NativeSharedAcceptance {
  public static int Main(string[] args) {
    var a=Assembly.LoadFrom(args[0]); var input=new string[args.Length-3];
    Array.Copy(args,3,input,0,input.Length);
    return (int)a.GetType("AgentHubDesktopSharedLauncher",true).GetMethod("Run").Invoke(null,new object[]{args[1],input,args[2]});
  }
}`,
      'utf8',
    );
    execFileSync(
      join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo', '/target:exe', `/out:${fixture}`, fixtureSource],
      { windowsHide: true, stdio: 'pipe' },
    );
    const original = process.env.CODEX_APP_RUNTIME_CLI_PATH;
    const active = new Set();
    function launch(
      configuration = join(state, 'config.json'),
      args = ['app-server', '--analytics-default-enabled'],
    ) {
      const child = spawn(
        fixture,
        [join(state, 'launcher.exe'), original, configuration, ...args],
        {
          windowsHide: true,
          stdio: 'pipe',
          env: {
            ...process.env,
            CODEX_HOME: directory,
            CODEX_SQLITE_HOME: join(directory, 'sqlite'),
            CODEX_APP_TOOLS_PIPE_PATH: join(directory, 'unused-native-tools'),
          },
        },
      );
      active.add(child);
      child.stderr.resume();
      const pending = new Map();
      let next = 0;
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let response;
        try {
          response = JSON.parse(line);
        } catch {
          return;
        }
        const operation = pending.get(response.id);
        if (operation) {
          clearTimeout(operation.timer);
          pending.delete(response.id);
          operation.resolve(response);
        }
      });
      const exit = new Promise((resolve) =>
        child.once('exit', (code) => {
          active.delete(child);
          lines.close();
          for (const operation of pending.values()) {
            clearTimeout(operation.timer);
            operation.reject(new Error('Isolated executor closed'));
          }
          pending.clear();
          resolve(code);
        }),
      );
      const call = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = ++next;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('Isolated RPC timed out'));
          }, 15_000);
          pending.set(id, { resolve, reject, timer });
          child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        });
      return {
        child,
        exit,
        call,
        async initialize() {
          const response = await call('initialize', {
            clientInfo: { name: 'agent_hub_native_acceptance', version: '1.0.0' },
            capabilities: { experimentalApi: true },
          });
          assert(!response.error);
          child.stdin.write('{"method":"initialized"}\n');
        },
        async close() {
          child.stdin.end();
          return await exit;
        },
      };
    }
    t.after(() => {
      for (const child of active) child.stdin.end();
    });
    const shared = launch();
    await shared.initialize();
    console.log('native-shared: isolated desktop initialized');
    assert(!(await shared.call('thread/loaded/list')).error);
    const { sharedWebSocket } = await import('../packages/codex-adapter/dist/shared-websocket.js');
    const url = new URL(`ws://127.0.0.1:${port}`);
    const socket = await sharedWebSocket(url, join(state, 'capability-token'));
    t.after(() => socket.close());
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener(
        'error',
        () => reject(new Error('Authenticated second connection failed')),
        { once: true },
      );
    });
    let sequence = 0;
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => reject(new Error('Second connection timed out')), 5000);
        const receive = (event) => {
          const response = JSON.parse(event.data);
          if (response.id === id) {
            clearTimeout(timer);
            socket.removeEventListener('message', receive);
            resolve(response);
          }
        };
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id, method, params }));
      });
    assert(
      !(
        await rpc('initialize', {
          clientInfo: { name: 'agent_hub_second_client', version: '1.0.0' },
          capabilities: { experimentalApi: true },
        })
      ).error,
    );
    socket.send('{"method":"initialized"}');
    assert(!(await rpc('thread/loaded/list')).error);
    const { RuntimeSession } = await import('../packages/codex-adapter/dist/runtime-session.js');
    const session = new RuntimeSession({
      mode: 'shared-runtime',
      sharedWebsocketUrl: url.origin,
      sharedWebsocketTokenFile: join(state, 'capability-token'),
      sharedDesktopOriginal: true,
      directory: join(directory, 'host-state'),
      root: directory,
      name: 'Isolated acceptance',
    });
    try {
      await session.connect();
      const workspace = session.projectReadState(await session.workspace());
      assert.equal(workspace.readTarget.runtimeId, 'desktop-runtime');
      assert.equal(
        workspace.connectionMode,
        'desktop-runtime',
        'QR pairing requires the public desktop mode as well as the original machine target',
      );
      assert.deepEqual(workspace.readTarget, session.readingTarget());
      assert.equal(session.mode, 'shared-runtime', 'The internal transport remains shared');
      assert.equal(workspace.hostId, session.hostId);
      assert(workspace.capabilities.includes('reply'));
      console.log('native-shared: original desktop pairing identity verified');
    } finally {
      session.close();
    }
    const ordinaryShared = new RuntimeSession({
      mode: 'shared-runtime',
      sharedWebsocketUrl: url.origin,
      sharedWebsocketTokenFile: join(state, 'capability-token'),
      directory: join(directory, 'ordinary-shared-state'),
      root: directory,
      name: 'Ordinary shared acceptance',
    });
    try {
      await ordinaryShared.connect();
      const workspace = ordinaryShared.projectReadState(await ordinaryShared.workspace());
      assert.equal(workspace.connectionMode, 'shared-runtime');
      assert.equal(workspace.readTarget.runtimeId, 'shared-runtime');
      console.log('native-shared: ordinary shared identity verified');
    } finally {
      ordinaryShared.close();
    }
    const rejected = await new Promise((resolve) => {
      const unauthorized = new WebSocket(url);
      unauthorized.addEventListener('error', () => resolve(true), { once: true });
      unauthorized.addEventListener(
        'open',
        () => {
          unauthorized.close();
          resolve(false);
        },
        { once: true },
      );
    });
    assert(rejected, 'Unauthenticated clients cannot access the original service');
    console.log('native-shared: unauthorized connection rejected');
    const owner = JSON.parse(await readFile(join(state, 'owner.json'), 'utf8'));
    assert(owner.executorPid > 1);
    assert(owner.launcherPid > 1);
    socket.close();
    await shared.close();
    console.log('native-shared: isolated desktop closed');
    assert.throws(
      () => process.kill(owner.executorPid, 0),
      'Original candidate exits with desktop stdin',
    );
    const fallback = launch(join(state, 'missing-config.json'));
    await fallback.initialize();
    assert(!(await fallback.call('thread/loaded/list')).error);
    await fallback.close();
    console.log('native-shared: missing configuration fallback verified');
    const listener = createServer();
    await new Promise((resolve) => listener.listen(port, '127.0.0.1', resolve));
    try {
      const occupied = launch();
      await occupied.initialize();
      assert(!(await occupied.call('thread/loaded/list')).error);
      await occupied.close();
      console.log('native-shared: occupied port fallback verified');
    } finally {
      await new Promise((resolve) => listener.close(resolve));
    }
    const version = launch(join(state, 'config.json'), ['--version']);
    assert.equal(await version.close(), 0);
    console.log('native-shared: version passthrough verified');
    const identity = new RuntimeSession({
      mode: 'shared-runtime',
      sharedWebsocketUrl: url.origin,
      sharedWebsocketTokenFile: join(state, 'capability-token'),
      sharedDesktopOriginal: true,
      directory: join(directory, 'identity-state'),
      root: directory,
      name: 'Isolated acceptance',
    });
    assert.equal(
      identity.readingTarget().runtimeId,
      'desktop-runtime',
      'Transport migration retains the paired runtime identity',
    );
    await identity.connect();
    console.log('native-shared: disconnected Host started');
    assert.equal(identity.ready, false, 'Host may start before the original desktop');
    await assert.rejects(identity.workspace(), { code: 'CODEX_RUNTIME_DISCONNECTED' });
    const reopened = launch();
    await reopened.initialize();
    console.log('native-shared: isolated desktop reopened');
    const reconnectDeadline = Date.now() + 10_000;
    while (!identity.ready && Date.now() < reconnectDeadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      identity.ready,
      true,
      'Host reconnects without restarting or creating an executor',
    );
    const reopenedWorkspace = identity.projectReadState(await identity.workspace());
    assert.equal(reopenedWorkspace.hostId, identity.hostId);
    assert.equal(reopenedWorkspace.connectionMode, 'desktop-runtime');
    assert.deepEqual(reopenedWorkspace.readTarget, identity.readingTarget());
    identity.close();
    assert(
      !(await reopened.call('thread/loaded/list')).error,
      'Closing Host preserves the desktop',
    );
    await reopened.close();
    await writeFile(
      join(directory, 'summary.json'),
      JSON.stringify(
        {
          nativeSharedTransport: true,
          unauthorizedRejected: true,
          configurationFallback: true,
          occupiedPortFallback: true,
          passthrough: true,
          pairedTargetPreserved: true,
          hostStartsBeforeDesktop: true,
          hostReconnectsAfterDesktopReopens: true,
          modelTurnsStarted: 0,
          productionChanged: false,
        },
        null,
        2,
      ),
      'utf8',
    );
  },
);
