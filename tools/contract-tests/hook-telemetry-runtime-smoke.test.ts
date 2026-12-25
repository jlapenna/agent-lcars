import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { expect, it } from 'vitest';

import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import { HARNESS_LIFECYCLE, HARNESS_TRANSCRIPT } from '@agent-lcars/telemetry';

// The OpenCode version runtime-clis/package.json pins.
function lockedOpenCodeVersion(): string {
  return JSON.parse(
    readFileSync(
      resolve('apps/runner-autoscaler/runner-image/runtime-clis/package.json'),
      'utf8',
    ),
  ).dependencies['@opencode/cli'];
}

it('requires from every harness the lifecycle its capability record declares', () => {
  const image = 'apps/runner-autoscaler/runner-image';
  const required = Object.fromEntries(
    ['hook-telemetry.test.sh', 'opencode-continuation.test.sh']
      .flatMap((file) => [
        ...readFileSync(resolve(image, file), 'utf8').matchAll(
          /^await_kinds "[^"]+" (\S+) (.+)$/gm,
        ),
      ])
      .map(([, agent, kinds]) => [agent, kinds.split(' ')]),
  );
  expect(required).toEqual(
    Object.fromEntries(
      DISPATCH_PIPELINES.map((pipeline) => [
        HARNESS_TRANSCRIPT[pipeline].agent,
        ['start', 'prompt', 'tool', 'stop'].concat(
          HARNESS_LIFECYCLE[pipeline].sessionEnd === 'process-exit'
            ? 'end'
            : [],
        ),
      ]),
    ),
  );
});

// Execute the real smoke's missing-event branch with owned CLI fixtures. The
// production real-CLI gate remains separate and retains its original budgets.
it.each([
  { missingStop: false, pendingWriter: false, refuseDrain: false },
  { missingStop: true, pendingWriter: false, refuseDrain: false },
  { missingStop: false, pendingWriter: true, refuseDrain: false },
  { missingStop: false, pendingWriter: true, refuseDrain: true },
])(
  'preserves bounded private lifecycle evidence and cleanup (missing stop=$missingStop, pending writer=$pendingWriter, refused drain=$refuseDrain)',
  async ({ missingStop, pendingWriter, refuseDrain }) => {
    const root = mkdtempSync(join(tmpdir(), 'hook-smoke-evidence-'));
    const scratch = join(root, 'scratch');
    const lib = join(root, 'lib');
    const sdk = join(root, 'sdk');
    const bin = join(root, 'bin');
    const writerIdentity = join(root, 'writer-identity.json');
    const writerDone = join(root, 'writer-done');
    const transportEvidence = join(root, 'transport-evidence.json');
    const drainEvidence = join(root, 'drain-evidence.json');
    const foreign = join(root, 'unrelated-home');
    mkdirSync(foreign);
    const unrelated = pendingWriter
      ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          cwd: foreign,
          env: { ...process.env, TMPDIR: foreign },
          stdio: 'ignore',
        })
      : undefined;
    for (const directory of [scratch, lib, sdk, bin, join(sdk, 'node_modules')])
      mkdirSync(directory, { recursive: true });
    for (const file of [
      'opencode.json',
      'instructions.md',
      'package.json',
      'package-lock.json',
    ])
      writeFileSync(join(sdk, file), '{}');
    for (const dir of ['context-lifecycle', 'lcars-telemetry', 'hindsight']) {
      mkdirSync(join(sdk, dir), { recursive: true });
      writeFileSync(join(sdk, dir, 'package.json'), '{}');
    }
    writeFileSync(
      join(lib, 'lcars-session-title.cjs'),
      `const fs=require('node:fs'),path=require('node:path');
if(process.argv.slice(2).join(' ')==='integration install claude --only hooks') {
const dir=path.join(process.env.HOME,'.claude');fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({hooks:{SessionEnd:[]}}));
}
if(process.argv.slice(2).join(' ')==='integration install codex --only hooks') {
const dir=path.join(process.env.HOME,'.codex');fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,'hooks.json'),JSON.stringify({hooks:{
Stop:[{hooks:[{type:'command',command:'lcars hook codex Stop',timeout:5}]}],
SessionEnd:[{hooks:[{type:'command',command:'lcars hook codex',timeout:3}]}]
}}));
}
if(process.argv.slice(2).join(' ')==='hook opencode') {
process.stdout.write(JSON.stringify({writerConfigured:Boolean(process.env.LCARS_TELEMETRY_CREDENTIALS_FILE)}));
}`,
    );
    writeFileSync(
      join(lib, 'lcars-hook.cjs'),
      readFileSync(join(lib, 'lcars-session-title.cjs')),
    );
    const fixture = join(bin, 'fixture.cjs');
    writeFileSync(
      fixture,
      `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const command=path.basename(process.argv[1]);
if(process.argv[2]==='--version'){console.log('opencode v'+${JSON.stringify(lockedOpenCodeVersion())});process.exit(0);}
const agent={claude:'claude-code',agy:'antigravity'}[command]??command;
const dir=path.join(process.env.HOME,'.local/state/agent-lcars/spool');
fs.mkdirSync(dir,{recursive:true});
const failing=command==='claude'&&process.env.ANTHROPIC_BASE_URL.endsWith('/failing');
if(failing)process.exitCode=1;
const kinds=failing?['start','stop-failed','end']:['start','prompt','tool',...(command==='opencode'?${missingStop ? '[]' : "['stop']"}:command==='agy'?['stop']:['stop','end'])];
for(const kind of kinds)fs.appendFileSync(path.join(dir,'events.ndjson'),JSON.stringify({
version:1,agent,kind,...(kind==='stop-failed'&&{stopFailure:{reason:'model_not_found'}}),sessionId:'owned-session',summary:{sessionId:'owned-session',toolCallCounts:{shell:1}},
runner:{runId:'hook-test-run',issueNumber:7,repo:{owner:'hook-test',name:'repo'}}})+'\\n');
const sessions=path.join(process.env.HOME,'.local/state/agent-lcars/hook-sessions');
fs.mkdirSync(sessions,{recursive:true});
fs.writeFileSync(path.join(sessions,'owned-session.json'),JSON.stringify({}));
if(command==='claude'){
const settings=JSON.parse(fs.readFileSync(path.join(process.env.HOME,'.claude/settings.json')));
for(const entry of settings.hooks.SessionEnd)for(const hook of entry.hooks)fs.writeFileSync(hook.command.slice(6),'');
}
if(command==='opencode'){
const inspection=require('node:child_process').spawnSync('lcars',['hook','opencode'],{env:process.env,encoding:'utf8'});
fs.writeFileSync(${JSON.stringify(transportEvidence)},JSON.stringify({
pluginEnabled:Boolean(process.env.LCARS_TELEMETRY_CREDENTIALS_FILE),
clientExit:inspection.status,writerConfigured:JSON.parse(inspection.stdout).writerConfigured}));
if(${pendingWriter}){
const launcher=fs.readFileSync(path.join(process.env.PATH.split(':')[0],'lcars'),'utf8');
const runtimeLib=launcher.match(/exec node (.+)\\/lcars-session-title\\.cjs/)[1];
const child=require('node:child_process').spawn(process.execPath,['-e',
${JSON.stringify(`const fs=require('node:fs');setTimeout(()=>{
fs.writeFileSync(process.argv[1]+'/delayed-output','owned test output');
fs.writeFileSync(${JSON.stringify(writerDone)},'finished');
},${refuseDrain ? 60_000 : 1200});`)},runtimeLib],{detached:true,stdio:'ignore',env:process.env});
const start=fs.readFileSync('/proc/'+child.pid+'/stat','utf8').split(') ')[1].split(' ')[19];
fs.writeFileSync(${JSON.stringify(writerIdentity)},JSON.stringify({pid:child.pid,start,lib:runtimeLib}));
child.unref();
}
const workspace=process.cwd();
const config=JSON.parse(fs.readFileSync(path.join(workspace,'opencode.json')));
const url=config.provider['continuation-contract'].options.baseURL+'/chat/completions?private-query';
const system='Commit and push at the first working slice ROOT_INSTRUCTION_SENTINEL';
const tool={role:'tool',content:'CHILD_INSTRUCTION_SENTINEL LINE-120 LINE-121 LINE-200'};
const requests=[
{tools:[{}],messages:[{role:'system',content:system}]},
{tools:[{}],max_tokens:4096,reasoning_effort:'none',messages:[{role:'system',content:'Summarizer'},{role:'user',content:'You MUST summarize the conversation above <template>'}]},
{tools:[{}],messages:[{role:'system',content:system},{role:'user',content:'COMPACTED_STATE_SENTINEL Continue if you have next steps'}]},
{tools:[{}],messages:[{role:'system',content:system},{role:'user',content:'COMPACTED_STATE_SENTINEL'},tool]}
];
const db=require('node:child_process').spawnSync('python3',['-c',
'import sqlite3,json,sys; c=sqlite3.connect(sys.argv[1]); c.execute("insert into session_message(type,data) values (?,?)",("assistant",json.dumps({"content":[{"type":"tool","name":"read","state":{"status":"completed","input":{"limit":200}}}]}))); c.execute("insert into session_message(type,data) values (?,?)",("synthetic",json.dumps({"text":"ROOT_INSTRUCTION_SENTINEL"}))); c.commit()',
path.join(process.env.XDG_DATA_HOME,'opencode/opencode.db')],{encoding:'utf8'});
if(db.status!==0)process.exit(1);
(async()=>{
for(const body of requests)await new Promise((resolve,reject)=>{
const bytes=JSON.stringify(body);
const request=http.request(url,{method:'POST',headers:{authorization:'private-credential','content-length':Buffer.byteLength(bytes)}},response=>{
response.resume();response.on('end',resolve);
});request.on('error',reject);request.end(bytes);
});console.log('private-model-body Error: private-error-detail');
})().catch(()=>{process.exitCode=1;});
}
`,
      { mode: 0o755 },
    );
    for (const command of ['claude', 'codex', 'agy', 'pi', 'opencode'])
      symlinkSync(fixture, join(bin, command));
    let smoke = resolve(
      'apps/runner-autoscaler/runner-image/hook-telemetry.test.sh',
    );
    let fixtureHome = root;
    if (missingStop || refuseDrain) {
      // Execute the actual wrapper: ordinary failures remove drained bundles,
      // while a refused drain retains bundles with its writer still live.
      const project = join(root, 'project');
      fixtureHome = join(root, 'home');
      const sourceSdk = join(fixtureHome, '.config/opencode');
      const targets = [
        'tools',
        'apps/runner-autoscaler/runner-image',
        'agents/opencode',
        'dist/apps/telemetry-watcher-session-title-cli',
        'dist/apps/telemetry-watcher-hook-flush',
        'dist/apps/telemetry-watcher-hook',
      ];
      for (const target of targets)
        mkdirSync(join(project, target), { recursive: true });
      for (const file of ['opencode.json', 'instructions.md'])
        writeFileSync(join(project, 'agents/opencode', file), '{}');
      for (const dir of ['context-lifecycle', 'lcars-telemetry', 'hindsight']) {
        mkdirSync(join(project, 'agents/opencode', dir), { recursive: true });
        writeFileSync(
          join(project, 'agents/opencode', dir, 'package.json'),
          '{}',
        );
      }
      writeFileSync(
        join(
          project,
          'dist/apps/telemetry-watcher-session-title-cli/lcars-session-title.cjs',
        ),
        readFileSync(join(lib, 'lcars-session-title.cjs')),
      );
      writeFileSync(
        join(
          project,
          'dist/apps/telemetry-watcher-hook-flush/lcars-hook-flush.cjs',
        ),
        '',
      );
      writeFileSync(
        join(project, 'dist/apps/telemetry-watcher-hook/lcars-hook.cjs'),
        readFileSync(join(lib, 'lcars-hook.cjs')),
      );
      writeFileSync(join(project, 'tools/nx'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
      for (const file of [
        'tools/hook-telemetry-runtime-smoke.sh',
        'apps/runner-autoscaler/runner-image/hook-telemetry.test.sh',
        'apps/runner-autoscaler/runner-image/hook-telemetry-assertions.sh',
        'apps/runner-autoscaler/runner-image/pace-hook-events.sh',
        'apps/runner-autoscaler/runner-image/opencode-continuation.test.sh',
        'apps/runner-autoscaler/runner-image/opencode-continuation.test.py',
        'apps/runner-autoscaler/runner-image/drain-hook-test-clients.py',
      ])
        writeFileSync(join(project, file), readFileSync(resolve(file)));
      if (refuseDrain)
        // Run the actual helper. Refuse only after it owns a real PIDFD, then
        // observe its finally block closing that descriptor without raw errors.
        writeFileSync(
          join(bin, 'python3'),
          `#!/usr/bin/env node
const fs=require('node:fs'),child=require('node:child_process');
if(!process.argv[2].endsWith('/drain-hook-test-clients.py')){
// Keep the provider PID owned by the fixture: a waiting forwarding parent
// would leave Python holding output pipes after cleanup kills that parent.
const env={...process.env,PATH:process.env.PATH.split(':').slice(1).join(':')};
const python=env.PATH.split(':').map(dir=>require('node:path').resolve(dir,'python3')).find(file=>{
try{fs.accessSync(file,fs.constants.X_OK);return fs.statSync(file).isFile();}catch{return false;}
});
if(!python)throw new Error('python3 missing from fixture forwarding PATH');
process.execve(python,[python,...process.argv.slice(2)],env);
}
const prelude=${JSON.stringify(`import atexit, errno, json, os, pathlib, select
original_select = select.select
observed = []
def refuse_owned(readers, writers, errors, timeout=None):
    if readers:
        observed.extend(readers)
        raise OSError(errno.EIO, 'private-drain-detail private-credential')
    return original_select(readers, writers, errors, timeout)
def record_closed():
    closed = []
    for descriptor in observed:
        try:
            os.fstat(descriptor)
            closed.append(False)
        except OSError as error:
            closed.append(error.errno == errno.EBADF)
    pathlib.Path(${JSON.stringify(drainEvidence)}).write_text(json.dumps({
        'ownedPidfdCount': len(observed), 'allClosed': bool(closed) and all(closed)}))
select.select = refuse_owned
atexit.register(record_closed)
`)};
const result=child.spawnSync('python3',['-',...process.argv.slice(3)],{
input:prelude+fs.readFileSync(process.argv[2],'utf8'),encoding:'utf8',
env:{...process.env,PATH:process.env.PATH.split(':').slice(1).join(':')}});
process.stdout.write(result.stdout??'');process.stderr.write(result.stderr??'');
process.exit(result.status??1);
`,
          { mode: 0o755 },
        );
      smoke = join(project, 'tools/hook-telemetry-runtime-smoke.sh');
    }
    const bakedStore = join(fixtureHome, '.local/share/opencode');
    mkdirSync(bakedStore, { recursive: true });
    const store = spawnSync(
      'python3',
      [
        '-c',
        'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("CREATE TABLE session_message (type TEXT, data TEXT)"); c.commit()',
        join(bakedStore, 'opencode.db'),
      ],
      { encoding: 'utf8' },
    );
    expect(store.status).toBe(0);
    // The image records its installed OpenCode version; this run supplies it.
    const versionFile = join(root, 'opencode-version');
    writeFileSync(versionFile, `${lockedOpenCodeVersion()}\n`);
    try {
      const result = spawnSync('bash', [smoke], {
        env: {
          ...process.env,
          HOME: fixtureHome,
          XDG_DATA_HOME: join(fixtureHome, '.local/share'),
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: scratch,
          HOOK_TEST_LIB_DIR: lib,
          HOOK_TEST_OPENCODE_CONFIG_DIR: sdk,
          CLAUDE_BIN: join(bin, 'claude'),
          CODEX_BIN: join(bin, 'codex'),
          AGY_BIN: join(bin, 'agy'),
          PI_BIN: join(bin, 'pi'),
          OPENCODE_BIN: join(bin, 'opencode'),
          OPENCODE_VERSION_FILE: versionFile,
        },
        encoding: 'utf8',
        timeout: 100_000,
      });
      const spawnError = Boolean(result.error);
      const line = result.stderr
        .split('\n')
        .find((value) => value.startsWith('hook smoke lifecycle: '));
      const evidence = line
        ? JSON.parse(line.slice('hook smoke lifecycle: '.length))
        : undefined;
      const lifecycle = evidence
        ? {
            agent: evidence.agent,
            cliExit: evidence.cliExit,
            outputCategories: { error: evidence.outputCategories?.error },
          }
        : undefined;
      const provider = evidence?.provider ?? [];
      const response = provider.find(
        (value: {
          route: string;
          stage: string;
          status: number;
          completed: boolean;
        }) =>
          value.route === '/v1/chat/completions' &&
          value.stage === 'response' &&
          value.status === 200 &&
          value.completed === true,
      );
      const identity = existsSync(writerIdentity)
        ? JSON.parse(readFileSync(writerIdentity, 'utf8'))
        : undefined;
      const transport = existsSync(transportEvidence)
        ? JSON.parse(readFileSync(transportEvidence, 'utf8'))
        : undefined;
      expect(transport).toEqual({
        pluginEnabled: true,
        clientExit: 0,
        writerConfigured: false,
      });
      let writerLive = false;
      if (identity) {
        try {
          process.kill(identity.pid, 0);
          writerLive = true;
        } catch {
          /* Already exited naturally. */
        }
      }
      const drainDiagnostic = result.stderr.match(
        /^hook smoke cleanup: process drainage refused; retaining private scratch; exception=(OSError|PermissionError|FileNotFoundError|ProcessLookupError|TimeoutError|RuntimeError|IndexError|ValueError|NotImplementedError|unknown) errno=(none|[0-9]{1,3}) reason=(identity-changed|owner-unverifiable|deadline|other)(?: processes=([A-Za-z0-9._,?-]+))?$/m,
      );
      const classification = result.stderr.includes(
        'hook smoke cleanup: process drainage refused; retaining private scratch',
      )
        ? 'drain-refused'
        : result.stderr.includes('session is missing hook events: stop')
          ? 'missing-hook-events'
          : result.status === 0
            ? 'none'
            : 'unclassified';
      // Assertion failures show only bounded categories, never child output.
      expect({
        status: result.status,
        signal: result.signal ? (constants.signals[result.signal] ?? -1) : null,
        spawnError,
        classification,
        exception: drainDiagnostic?.[1] ?? null,
        reason: drainDiagnostic?.[3] ?? null,
        errno:
          drainDiagnostic && drainDiagnostic[2] !== 'none'
            ? Number(drainDiagnostic[2])
            : null,
      }).toEqual({
        status: missingStop || refuseDrain ? 1 : 0,
        signal: null,
        spawnError: false,
        classification: refuseDrain
          ? 'drain-refused'
          : missingStop
            ? 'missing-hook-events'
            : 'none',
        exception: refuseDrain ? 'OSError' : null,
        reason: refuseDrain ? 'other' : null,
        errno: refuseDrain ? constants.errno.EIO : null,
      });
      const drainage = existsSync(drainEvidence)
        ? JSON.parse(readFileSync(drainEvidence, 'utf8'))
        : undefined;
      expect(drainage).toEqual(
        refuseDrain ? { ownedPidfdCount: 1, allClosed: true } : undefined,
      );
      expect(
        result.stderr.includes('session is missing hook events: stop'),
      ).toBe(missingStop);
      expect(Boolean(line)).toBe(missingStop);
      expect(lifecycle).toEqual(
        missingStop
          ? { agent: 'opencode', cliExit: 0, outputCategories: { error: 1 } }
          : undefined,
      );
      expect((evidence?.outputBytes ?? 0) > 0).toBe(missingStop);
      expect(typeof evidence?.inspectedBytes === 'number').toBe(missingStop);
      expect(evidence?.inspectedBytes ?? 0).toBeLessThanOrEqual(65536);
      expect(Array.isArray(evidence?.provider)).toBe(missingStop);
      expect(response).toEqual(
        missingStop
          ? {
              route: '/v1/chat/completions',
              stage: 'response',
              status: 200,
              completed: true,
            }
          : undefined,
      );
      expect(provider.length).toBeLessThanOrEqual(64);
      expect(
        result.stdout.includes('ok: opencode start,prompt,tool,stop'),
      ).toBe(!missingStop);
      expect(existsSync(writerDone)).toBe(pendingWriter && !refuseDrain);
      expect(refuseDrain && existsSync(identity?.lib ?? '')).toBe(refuseDrain);
      expect(result.stderr.includes('retaining private bundles')).toBe(
        refuseDrain,
      );
      expect(refuseDrain && writerLive).toBe(refuseDrain);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(Boolean(unrelated)).toBe(pendingWriter);
      expect(unrelated?.exitCode ?? null).toBeNull();
      expect(unrelated?.signalCode ?? null).toBeNull();
      for (const privateValue of [
        'private-query',
        'private-credential',
        'private-request-body',
        'private-model-body',
        'private-error-detail',
        'private-drain-detail',
      ])
        expect((result.stdout + result.stderr).includes(privateValue)).toBe(
          false,
        );
      expect(readdirSync(scratch).length === 0).toBe(!refuseDrain);
    } finally {
      let ownedCleanupStatus = 0;
      // The old-cleanup control must not leave its deliberately delayed writer.
      if (existsSync(writerIdentity)) {
        const cleanup = spawnSync(
          'python3',
          [
            '-c',
            `import json,os,pathlib,select,signal,sys
x=json.loads(pathlib.Path(sys.argv[1]).read_text());p=pathlib.Path('/proc')/str(x['pid'])
try:
 before=p.joinpath('stat').read_text().rsplit(') ',1)[1].split()[19]
 if before==x['start']:
  fd=os.pidfd_open(x['pid'])
  try:
   if p.joinpath('stat').read_text().rsplit(') ',1)[1].split()[19]==before:
    signal.pidfd_send_signal(fd,signal.SIGKILL)
    select.select([fd],[],[],2)
  finally:os.close(fd)
except ProcessLookupError:pass
except FileNotFoundError:pass`,
            writerIdentity,
          ],
          { encoding: 'utf8' },
        );
        ownedCleanupStatus = cleanup.status ?? 1;
      }
      if (
        unrelated &&
        unrelated.exitCode === null &&
        unrelated.signalCode === null
      ) {
        const exited = once(unrelated, 'exit');
        unrelated.kill();
        await exited;
      }
      expect(ownedCleanupStatus).toBe(0);
      rmSync(root, { recursive: true, force: true });
    }
  },
  110_000,
);

it('degrades a process drain deadline to a warning after running every CLI leg while naming the culprit command and retaining scratch', () => {
  const root = mkdtempSync(join(tmpdir(), 'hook-smoke-deadline-degrade-'));
  const scratch = join(root, 'scratch');
  const bin = join(root, 'bin');
  const project = join(root, 'project');
  const fixtureHome = join(root, 'home');
  const sourceSdk = join(fixtureHome, '.config/opencode');
  const writerIdentity = join(root, 'codex-lingering-identity.json');
  const codexEnvCapture = join(root, 'codex-git-env.json');
  for (const directory of [scratch, bin])
    mkdirSync(directory, { recursive: true });
  for (const target of [
    'tools',
    'apps/runner-autoscaler/runner-image',
    'agents/opencode',
    'dist/apps/telemetry-watcher-session-title-cli',
    'dist/apps/telemetry-watcher-hook-flush',
    'dist/apps/telemetry-watcher-hook',
  ])
    mkdirSync(join(project, target), { recursive: true });
  const opencodeVersion = lockedOpenCodeVersion();
  const versionFile = join(root, 'opencode-version');
  writeFileSync(versionFile, `v${opencodeVersion}\n`);
  for (const file of ['opencode.json', 'instructions.md'])
    writeFileSync(join(project, 'agents/opencode', file), '{}');
  for (const dir of ['context-lifecycle', 'lcars-telemetry', 'hindsight'])
    mkdirSync(join(project, 'agents/opencode', dir));
  const lcarsBundle = `const fs=require('node:fs'),path=require('node:path');
if(process.argv.slice(2).join(' ')==='integration install claude --only hooks') {
const dir=path.join(process.env.HOME,'.claude');fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({hooks:{SessionEnd:[]}}));
}
if(process.argv.slice(2).join(' ')==='integration install codex --only hooks') {
const dir=path.join(process.env.HOME,'.codex');fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,'hooks.json'),JSON.stringify({hooks:{
Stop:[{hooks:[{type:'command',command:'lcars hook codex Stop',timeout:5}]}],
SessionEnd:[{hooks:[{type:'command',command:'lcars hook codex',timeout:3}]}]
}}));
}`;
  writeFileSync(
    join(
      project,
      'dist/apps/telemetry-watcher-session-title-cli/lcars-session-title.cjs',
    ),
    lcarsBundle,
  );
  writeFileSync(
    join(
      project,
      'dist/apps/telemetry-watcher-hook-flush/lcars-hook-flush.cjs',
    ),
    '',
  );
  writeFileSync(
    join(project, 'dist/apps/telemetry-watcher-hook/lcars-hook.cjs'),
    lcarsBundle,
  );
  writeFileSync(join(project, 'tools/nx'), '#!/bin/sh\nexit 0\n', {
    mode: 0o755,
  });
  for (const file of [
    'tools/hook-telemetry-runtime-smoke.sh',
    'apps/runner-autoscaler/runner-image/hook-telemetry.test.sh',
    'apps/runner-autoscaler/runner-image/hook-telemetry-assertions.sh',
    'apps/runner-autoscaler/runner-image/pace-hook-events.sh',
    'apps/runner-autoscaler/runner-image/opencode-continuation.test.sh',
    'apps/runner-autoscaler/runner-image/opencode-continuation.test.py',
    'apps/runner-autoscaler/runner-image/drain-hook-test-clients.py',
  ])
    writeFileSync(join(project, file), readFileSync(resolve(file)));
  const fixture = join(bin, 'fixture.cjs');
  writeFileSync(
    fixture,
    `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const command=path.basename(process.argv[1]);
if(process.argv[2]==='--version'){console.log('opencode v'+${JSON.stringify(opencodeVersion)});process.exit(0);}
const agent={claude:'claude-code',agy:'antigravity'}[command]??command;
const dir=path.join(process.env.HOME,'.local/state/agent-lcars/spool');
fs.mkdirSync(dir,{recursive:true});
const failing=command==='claude'&&process.env.ANTHROPIC_BASE_URL.endsWith('/failing');
if(failing)process.exitCode=1;
const kinds=failing?['start','stop-failed','end']:['start','prompt','tool','stop',...(['opencode','agy'].includes(command)?[]:['end'])];
for(const kind of kinds)fs.appendFileSync(path.join(dir,'events.ndjson'),JSON.stringify({
version:1,agent,kind,...(kind==='stop-failed'&&{stopFailure:{reason:'model_not_found'}}),sessionId:'owned-session',summary:{sessionId:'owned-session',toolCallCounts:{shell:1}},
runner:{runId:'hook-test-run',issueNumber:7,repo:{owner:'hook-test',name:'repo'}}})+'\\n');
const sessions=path.join(process.env.HOME,'.local/state/agent-lcars/hook-sessions');
fs.mkdirSync(sessions,{recursive:true});
fs.writeFileSync(path.join(sessions,'owned-session.json'),JSON.stringify({}));
if(command==='claude'){
const settings=JSON.parse(fs.readFileSync(path.join(process.env.HOME,'.claude/settings.json')));
for(const entry of settings.hooks.SessionEnd)for(const hook of entry.hooks)fs.writeFileSync(hook.command.slice(6),'');
}
if(command==='codex'){
const childProc=require('node:child_process');
const tomlProbe=childProc.spawnSync('python3',['-c','import json,pathlib,sys,tomllib; data=tomllib.loads(pathlib.Path(sys.argv[1]).read_text("utf-8")); print(json.dumps({"plugins":data.get("features",{}).get("plugins")}))',path.join(process.env.HOME,'.codex/config.toml')],{encoding:'utf8'});
if(tomlProbe.status!==0)process.exit(1);
const httpsProbe=childProc.spawnSync('git',['ls-remote','https://127.0.0.1:9/repo.git'],{env:process.env,encoding:'utf8',timeout:5000});
const httpProbe=childProc.spawnSync('git',['ls-remote','http://127.0.0.1:9/repo.git'],{env:process.env,encoding:'utf8',timeout:5000});
fs.writeFileSync(${JSON.stringify(codexEnvCapture)},JSON.stringify({
featuresPlugins:JSON.parse(tomlProbe.stdout).plugins,
httpsBlocked:httpsProbe.status!==0&&/transport 'https' not allowed/i.test(httpsProbe.stderr),
httpBlocked:httpProbe.status!==0&&/transport 'http' not allowed/i.test(httpProbe.stderr)
}));
const injectionFile=${JSON.stringify(join(root, 'inject-cleanup-failure'))};
const injectedMode=fs.existsSync(injectionFile)?fs.readFileSync(injectionFile,'utf8').trim():'';
const launcher=fs.readFileSync(path.join(process.env.PATH.split(':')[0],'lcars'),'utf8');
const runtimeLib=launcher.match(/exec node (.+)\\/lcars-session-title\\.cjs/)[1];
if(!injectedMode){
const child=childProc.spawn(process.execPath,['-e','process.title="sk-comm-secret1"; setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 120000)','private-arg-secret'],{
detached:true,stdio:'ignore',env:{...process.env,PRIVATE_ENV:'private-env-secret'}
});
const start=fs.readFileSync('/proc/'+child.pid+'/stat','utf8').split(') ')[1].split(' ')[19];
fs.writeFileSync(${JSON.stringify(writerIdentity)},JSON.stringify({pid:child.pid,start,lib:runtimeLib,tmp:process.env.TMPDIR}));
child.unref();
}
}
if(command==='opencode'){
const injectionFile=${JSON.stringify(join(root, 'inject-cleanup-failure'))};
const injectedMode=fs.existsSync(injectionFile)?fs.readFileSync(injectionFile,'utf8').trim():'';
if(injectedMode==='removal'){
const launcher=fs.readFileSync(path.join(process.env.PATH.split(':')[0],'lcars'),'utf8');
const runtimeLib=launcher.match(/exec node (.+)\\/lcars-session-title\\.cjs/)[1];
fs.writeFileSync(${JSON.stringify(join(root, 'fail-rm-target'))},process.env.TMPDIR);
fs.writeFileSync(${JSON.stringify(writerIdentity)},JSON.stringify({pid:0,start:'none',lib:runtimeLib,tmp:process.env.TMPDIR}));
}
if(injectedMode==='degraded-marker'){
const launcher=fs.readFileSync(path.join(process.env.PATH.split(':')[0],'lcars'),'utf8');
const runtimeLib=launcher.match(/exec node (.+)\\/lcars-session-title\\.cjs/)[1];
fs.mkdirSync(path.join(runtimeLib,'.hook-smoke-deadline-degraded'));
const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 120000)'],{
detached:true,stdio:'ignore',env:process.env
});
const start=fs.readFileSync('/proc/'+child.pid+'/stat','utf8').split(') ')[1].split(' ')[19];
fs.writeFileSync(${JSON.stringify(writerIdentity)},JSON.stringify({pid:child.pid,start,lib:runtimeLib,tmp:process.env.TMPDIR}));
child.unref();
}
const workspace=process.cwd();
const config=JSON.parse(fs.readFileSync(path.join(workspace,'opencode.json')));
const url=config.provider['continuation-contract'].options.baseURL+'/chat/completions?private-query';
const system='Commit and push at the first working slice ROOT_INSTRUCTION_SENTINEL';
const tool={role:'tool',content:'CHILD_INSTRUCTION_SENTINEL LINE-120 LINE-121 LINE-200'};
const requests=[
{tools:[{}],messages:[{role:'system',content:system}]},
{tools:[{}],max_tokens:4096,reasoning_effort:'none',messages:[{role:'system',content:'Summarizer'},{role:'user',content:'You MUST summarize the conversation above <template>'}]},
{tools:[{}],messages:[{role:'system',content:system},{role:'user',content:'COMPACTED_STATE_SENTINEL Continue if you have next steps'}]},
{tools:[{}],messages:[{role:'system',content:system},{role:'user',content:'COMPACTED_STATE_SENTINEL'},tool]}
];
const db=require('node:child_process').spawnSync('python3',['-c',
'import sqlite3,json,sys; c=sqlite3.connect(sys.argv[1]); c.execute("insert into session_message(type,data) values (?,?)",("assistant",json.dumps({"content":[{"type":"tool","name":"read","state":{"status":"completed","input":{"limit":200}}}]}))); c.execute("insert into session_message(type,data) values (?,?)",("synthetic",json.dumps({"text":"ROOT_INSTRUCTION_SENTINEL"}))); c.commit()',
path.join(process.env.XDG_DATA_HOME,'opencode/opencode.db')],{encoding:'utf8'});
if(db.status!==0)process.exit(1);
(async()=>{
for(const body of requests)await new Promise((resolve,reject)=>{
const bytes=JSON.stringify(body);
const request=http.request(url,{method:'POST',headers:{authorization:'private-credential','content-length':Buffer.byteLength(bytes)}},response=>{
response.resume();response.on('end',resolve);
});request.on('error',reject);request.end(bytes);
});console.log('private-model-body Error: private-error-detail');
})().catch(()=>{process.exitCode=1;});
}
`,
    { mode: 0o755 },
  );
  for (const command of ['claude', 'codex', 'agy', 'pi', 'opencode'])
    symlinkSync(fixture, join(bin, command));
  const failRmTargetFile = join(root, 'fail-rm-target');
  writeFileSync(
    join(bin, 'rm'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const targetFile = ${JSON.stringify(failRmTargetFile)};
if (fs.existsSync(targetFile)) {
  const target = fs.readFileSync(targetFile, 'utf8').trim();
  if (target && process.argv.slice(2).includes(target)) {
    process.stderr.write('rm: injected scratch removal failure\\n');
    process.exit(1);
  }
}
const restPath = (process.env.PATH || '').split(':').filter((dir) => dir !== ${JSON.stringify(bin)}).join(':');
const realRm = restPath.split(':').map((dir) => path.resolve(dir, 'rm')).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; }
}) || '/bin/rm';
const res = spawnSync(realRm, process.argv.slice(2), { stdio: 'inherit', env: { ...process.env, PATH: restPath } });
process.exit(res.status ?? 1);
`,
    { mode: 0o755 },
  );
  const bakedStore = join(fixtureHome, '.local/share/opencode');
  mkdirSync(bakedStore, { recursive: true });
  const store = spawnSync(
    'python3',
    [
      '-c',
      'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("CREATE TABLE session_message (type TEXT, data TEXT)"); c.commit()',
      join(bakedStore, 'opencode.db'),
    ],
    { encoding: 'utf8' },
  );
  expect(store.status).toBe(0);
  try {
    const result = spawnSync(
      'bash',
      [join(project, 'tools/hook-telemetry-runtime-smoke.sh')],
      {
        env: {
          ...process.env,
          HOME: fixtureHome,
          XDG_DATA_HOME: join(fixtureHome, '.local/share'),
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: scratch,
          CLAUDE_BIN: join(bin, 'claude'),
          CODEX_BIN: join(bin, 'codex'),
          AGY_BIN: join(bin, 'agy'),
          PI_BIN: join(bin, 'pi'),
          OPENCODE_BIN: join(bin, 'opencode'),
          OPENCODE_VERSION_FILE: versionFile,
          HOOK_DRAIN_DEADLINE_SECONDS: '0.8',
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect({
      status: result.status,
      signal: result.signal,
      spawnError: Boolean(result.error),
    }).toEqual({ status: 0, signal: null, spawnError: false });
    expect(result.stdout).toContain(
      'ok: claude-code start,prompt,tool,stop,end',
    );
    expect(result.stdout).toContain('ok: codex start,prompt,tool,stop,end');
    expect(result.stdout).toContain('ok: antigravity start,prompt,tool,stop');
    expect(result.stdout).toContain('ok: pi start,prompt,tool,stop,end');
    expect(result.stdout).toContain('ok: opencode start,prompt,tool,stop');
    expect(result.stdout).toContain(
      '::warning::hook smoke cleanup retained private scratch after process drain deadline (see stderr for culprit process names)',
    );
    const drainMatches = [
      ...result.stderr.matchAll(
        /^hook smoke cleanup: process drainage refused; retaining private scratch; exception=RuntimeError errno=none reason=deadline processes=([A-Za-z0-9._,?-]+)$/gm,
      ),
    ];
    expect(drainMatches.map((match) => match[1])).toEqual(['node']);
    expect(result.stderr).toContain(
      'hook smoke cleanup: retaining private bundles after refused smoke',
    );
    const codexGitEnv = JSON.parse(readFileSync(codexEnvCapture, 'utf8'));
    expect(codexGitEnv).toEqual({
      featuresPlugins: false,
      httpsBlocked: true,
      httpBlocked: true,
    });
    const killHeldWriter = () => {
      if (!existsSync(writerIdentity)) return;
      spawnSync(
        'python3',
        [
          '-c',
          `import json,os,pathlib,select,signal,sys
x=json.loads(pathlib.Path(sys.argv[1]).read_text())
if not x.get('pid'): sys.exit(0)
p=pathlib.Path('/proc')/str(x['pid'])
try:
 before=p.joinpath('stat').read_text().rsplit(') ',1)[1].split()[19]
 if before==x['start']:
  fd=os.pidfd_open(x['pid'])
  try:
   if p.joinpath('stat').read_text().rsplit(') ',1)[1].split()[19]==before:
    signal.pidfd_send_signal(fd,signal.SIGKILL)
    select.select([fd],[],[],2)
  finally:os.close(fd)
except (ProcessLookupError,FileNotFoundError):pass`,
          writerIdentity,
        ],
        { encoding: 'utf8' },
      );
    };
    const identity = JSON.parse(readFileSync(writerIdentity, 'utf8'));
    let writerLive = false;
    try {
      process.kill(identity.pid, 0);
      writerLive = true;
    } catch {
      /* Exited unexpectedly. */
    }
    expect(writerLive).toBe(true);
    expect(existsSync(identity.tmp)).toBe(true);
    expect(existsSync(identity.lib)).toBe(true);
    expect(readdirSync(scratch).length).toBeGreaterThan(0);
    killHeldWriter();
    for (const privateValue of [
      'sk-comm-secret1',
      'private-arg-secret',
      'private-env-secret',
      'private-query',
      'private-credential',
      'private-model-body',
      'private-error-detail',
    ])
      expect((result.stdout + result.stderr).includes(privateValue)).toBe(
        false,
      );

    // Propagate cleanup filesystem failures even when cleanup runs inside an
    // `if` conditional (which suppresses bash errexit inside the function):
    // 1. Failed scratch removal after a clean drain must exit nonzero without
    //    writing .hook-smoke-drained (retaining bundles), independent of
    //    CAP_DAC_OVERRIDE / root privileges.
    const injectionControl = join(root, 'inject-cleanup-failure');
    writeFileSync(injectionControl, 'removal\n');
    const removalFailure = spawnSync(
      'bash',
      [join(project, 'tools/hook-telemetry-runtime-smoke.sh')],
      {
        env: {
          ...process.env,
          HOME: fixtureHome,
          XDG_DATA_HOME: join(fixtureHome, '.local/share'),
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: scratch,
          CLAUDE_BIN: join(bin, 'claude'),
          CODEX_BIN: join(bin, 'codex'),
          AGY_BIN: join(bin, 'agy'),
          PI_BIN: join(bin, 'pi'),
          OPENCODE_BIN: join(bin, 'opencode'),
          OPENCODE_VERSION_FILE: versionFile,
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    rmSync(failRmTargetFile, { force: true });
    const removalIdentity = JSON.parse(readFileSync(writerIdentity, 'utf8'));
    expect(removalFailure.status).toBe(1);
    expect(existsSync(removalIdentity.tmp)).toBe(true);
    expect(existsSync(join(removalIdentity.lib, '.hook-smoke-drained'))).toBe(
      false,
    );
    expect(existsSync(removalIdentity.lib)).toBe(true);

    // 2. Failed .hook-smoke-deadline-degraded write on drain deadline must exit
    //    nonzero instead of silently succeeding without emitting ::warning::.
    writeFileSync(injectionControl, 'degraded-marker\n');
    const markerFailure = spawnSync(
      'bash',
      [join(project, 'tools/hook-telemetry-runtime-smoke.sh')],
      {
        env: {
          ...process.env,
          HOME: fixtureHome,
          XDG_DATA_HOME: join(fixtureHome, '.local/share'),
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: scratch,
          CLAUDE_BIN: join(bin, 'claude'),
          CODEX_BIN: join(bin, 'codex'),
          AGY_BIN: join(bin, 'agy'),
          PI_BIN: join(bin, 'pi'),
          OPENCODE_BIN: join(bin, 'opencode'),
          OPENCODE_VERSION_FILE: versionFile,
          HOOK_DRAIN_DEADLINE_SECONDS: '0.8',
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    killHeldWriter();
    expect(markerFailure.status).toBe(1);
    expect(markerFailure.stdout).not.toContain('::warning::');
  } finally {
    let ownedCleanupStatus = 0;
    if (existsSync(writerIdentity)) {
      const cleanup = spawnSync(
        'python3',
        [
          '-c',
          `import json,os,pathlib,select,signal,sys
x=json.loads(pathlib.Path(sys.argv[1]).read_text())
if not x.get('pid'): sys.exit(0)
p=pathlib.Path('/proc')/str(x['pid'])
try:
 before=p.joinpath('stat').read_text().rsplit(') ',1)[1].split()[19]
 if before==x['start']:
  fd=os.pidfd_open(x['pid'])
  try:
   if p.joinpath('stat').read_text().rsplit(') ',1)[1].split()[19]==before:
    signal.pidfd_send_signal(fd,signal.SIGKILL)
    select.select([fd],[],[],2)
  finally:os.close(fd)
except ProcessLookupError:pass
except FileNotFoundError:pass`,
          writerIdentity,
        ],
        { encoding: 'utf8' },
      );
      ownedCleanupStatus = cleanup.status ?? 1;
    }
    expect(ownedCleanupStatus).toBe(0);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
