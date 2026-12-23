import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 도구의 시작·끝을 스크립트가 남긴다(C-9). 오케스트레이터가 남기면 그 시각은 오케스트레이터가 깨어난
// 시각이다 — 2026-10-12 실행은 세 도구를 모두 416초로 기록했다.

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'review-tool.mjs')
const RUN = 'code-review-full-feat-x-2026-10-12'

const setup = t => {
  const repo = mkdtempSync(join(tmpdir(), 'review-tool-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args,
  ], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const dir = join(repo, 'review-reports')
  mkdirSync(join(dir, '.timing'), { recursive: true })
  writeFileSync(join(dir, '.timing', `${RUN}.jsonl`), `${JSON.stringify({
    at: '2026-10-12T00:00:00.000Z', seq: 1, phase: 'run.start', host: 'test', rules: 'r', version: '2.25.0', branch: 'b', changedFiles: 1,
  })}\n`, 'utf8')
  return { repo, dir, head: git('rev-parse', 'HEAD') }
}

const tool = (ctx, ...args) => spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', RUN, '--repo', ctx.repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const linesOf = ctx => readFileSync(join(ctx.dir, '.timing', `${RUN}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line))

test('도구를 돌리기 직전과 끝난 직후에 시작·끝을 남기고, 걸린 시간이 기록에 그대로 남는다', t => {
  const ctx = setup(t)
  const out = tool(ctx, '--name', 'typecheck', '--', process.execPath, '-e', 'setTimeout(() => { console.log("2 errors"); process.exit(3) }, 600)')
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.deepEqual([result.name, result.exit, result.timedOut, result.treeSha], ['typecheck', 3, false, ctx.head])
  assert.ok(result.durationSec >= 0.5, String(result.durationSec))
  assert.deepEqual(result.tail, ['2 errors'])
  const [, start, done] = linesOf(ctx)
  assert.deepEqual([start.phase, start.name, done.phase, done.name, done.exit, done.treeSha], ['tool.start', 'typecheck', 'tool.done', 'typecheck', 3, ctx.head])
  const elapsed = (Date.parse(done.at) - Date.parse(start.at)) / 1000
  assert.ok(elapsed >= 0.5, `기록된 구간 ${elapsed}s`)
  assert.match(readFileSync(result.log, 'utf8'), /# exit 3[\s\S]*2 errors/)
})

test('시간 상한을 넘기면 끊고, 끝도 남긴다 — 시작만 남은 도구가 되지 않는다', t => {
  const ctx = setup(t)
  const out = tool(ctx, '--name', 'test', '--timeout', '1', '--', process.execPath, '-e', 'setTimeout(() => {}, 10000)')
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.deepEqual([result.timedOut, result.exit], [true, null])
  assert.deepEqual(linesOf(ctx).map(line => line.phase), ['run.start', 'tool.start', 'tool.done'])
})

// 도구가 띄우는 프로세스 둘(spawner와 그 자식 writer). 둘 다 pid를 남기고 끝없이 산다 — 끊지 않으면 남는다.
const PROCESS_FILES = ['spawner.pid', 'writer.pid']

const plantSpawner = ctx => {
  writeFileSync(join(ctx.repo, 'writer.mjs'), [
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('writer.pid', String(process.pid))",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
  writeFileSync(join(ctx.repo, 'spawner.mjs'), [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('spawner.pid', String(process.pid))",
    "spawn(process.execPath, ['writer.mjs'], { stdio: 'inherit' })",
    'setInterval(() => {}, 1000)',
  ].join('\n'))
}

// 테스트가 실패했을 때 남은 프로세스를 끈다. `t.after`가 아니라 테스트 안의 finally에서 부른다 — setup의
// `t.after`가 먼저 돌아 저장소를 지우면 pid 파일이 없어 끄지 못한다(실제로 둘이 남았다).
// **통과한 테스트는 아무것도 끄지 않고, 지금 살아 있는 번호만 끈다.** 끝난 pid는 다른 프로세스가 곧 다시 받을 수
// 있다(Windows는 특히 빠르다) — 끝난 것을 확인한 번호에 신호를 보내면 남의 프로세스를 끌 수 있다.
const killSurvivors = ctx => {
  for (const file of PROCESS_FILES) {
    if (!existsSync(join(ctx.repo, file))) continue
    const pid = Number(readFileSync(join(ctx.repo, file), 'utf8'))
    if (!stillRunning(pid)) continue
    try {
      process.kill(pid)
    } catch {
      // 그 사이 끝났다
    }
  }
}

const stillRunning = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

for (const shell of [false, true]) {
  test(`시간 상한을 넘기면 도구가 띄운 프로세스까지 끊고 나서 돌아온다${shell ? ' — --shell' : ''}`, async t => {
    // 직접 띄운 프로세스만 끊으면 `npm test`의 셸이나 러너만 죽고 그 아래 실제 도구는 계속 돈다 — Windows에서
    // `--shell --timeout 1`로 띄운 자식이 4초 뒤에도 파일을 만들었다. 끊었다고 기록한 도구가 재시도와 겹쳐 돈다.
    // 시각으로 재지 않는다 — 부하가 크면 끊는 데 몇 초가 걸린다(24개를 함께 돌리면 돌아오기까지 6.5초).
    // 보는 것은 "돌아온 뒤 도구가 띄운 프로세스가 남아 있지 않다"이고, 둘 다 끝없이 사므로 끊지 않으면 남는다.
    const ctx = setup(t)
    plantSpawner(ctx)
    let passed = false
    try {
      const command = shell ? ['--shell', '--', `"${process.execPath}" spawner.mjs`] : ['--', process.execPath, 'spawner.mjs']
      const out = tool(ctx, '--name', 'test', '--timeout', '3', ...command)
      assert.equal(out.status, 0, out.stderr)
      assert.deepEqual([JSON.parse(out.stdout).timedOut, JSON.parse(out.stdout).exit], [true, null])
      // 상한(3초) 안에 둘 다 떠 있었어야 끊은 것을 본 셈이다.
      for (const file of PROCESS_FILES) assert.ok(existsSync(join(ctx.repo, file)), `${file}이 없다 — 끊기 전에 뜨지 못했다`)
      const pids = PROCESS_FILES.map(file => Number(readFileSync(join(ctx.repo, file), 'utf8')))
      // 끊긴 프로세스가 사라지는 데 걸리는 짧은 시간만 기다린다.
      for (const until = Date.now() + 1000; pids.some(stillRunning) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(pids.filter(stillRunning), [], '돌아온 뒤에도 도구가 띄운 프로세스가 살아 있다')
      passed = true
    } finally {
      if (!passed) killSurvivors(ctx)
    }
  })
}

test('--shell은 셸 명령 문자열 하나만 받고, 다시 돌린 시도는 attempt를 남긴다', t => {
  const ctx = setup(t)
  const refused = tool(ctx, '--name', 'lint', '--shell', '--', 'npm', 'run', 'lint')
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /셸 명령 문자열 하나를 받는다/)
  const out = tool(ctx, '--name', 'lint', '--attempt', '2', '--shell', '--', 'echo checked')
  assert.equal(out.status, 0, out.stderr)
  const [, start, done] = linesOf(ctx)
  assert.deepEqual([start.attempt, done.attempt, done.exit], [2, 2, 0])
})

test('같은 이름으로 baseline과 현재 트리를 돌려도 호출마다 로그가 따로 남고, 기록의 callId로 이어진다', t => {
  // 로그 이름을 도구 이름과 시도 번호로만 지었더니 baseline과 현재의 `lint`가 같은 파일을 써, 나중 호출이
  // baseline 로그를 지웠다 — C-6이 요구하는 "기존 실패 대비 신규 실패"를 다시 볼 근거가 없어진다.
  const ctx = setup(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: ctx.repo, encoding: 'utf8' }).trim()
  writeFileSync(join(ctx.repo, 'b.txt'), 'b\n')
  git('add', 'b.txt')
  git('commit', '-qm', 'change')
  const baseline = join(mkdtempSync(join(tmpdir(), 'review-tool-base-')), 'tree')
  t.after(() => rmSync(dirname(baseline), { recursive: true, force: true }))
  git('worktree', 'add', '-q', '--detach', baseline, 'HEAD~1')
  const call = (repo, text) => {
    const out = tool({ ...ctx, repo }, '--name', 'lint', '--', process.execPath, '-e', `console.log(${JSON.stringify(text)})`)
    assert.equal(out.status, 0, out.stderr)
    return JSON.parse(out.stdout)
  }
  const before = call(baseline, 'baseline: 3 problems')
  const now = call(ctx.repo, 'current: 5 problems')
  assert.notEqual(before.treeSha, now.treeSha)
  assert.match(String(before.callId), /^[0-9a-f]{8}$/)
  assert.notEqual(before.callId, now.callId)
  assert.notEqual(before.log, now.log)
  assert.match(readFileSync(before.log, 'utf8'), /baseline: 3 problems/)
  assert.match(readFileSync(now.log, 'utf8'), /current: 5 problems/)
  const tools = linesOf(ctx).filter(line => line.phase.startsWith('tool.'))
  assert.deepEqual(tools.map(line => [line.phase, line.callId]), [
    ['tool.start', before.callId], ['tool.done', before.callId], ['tool.start', now.callId], ['tool.done', now.callId],
  ])
  for (const result of [before, now]) assert.ok(result.log.endsWith(`.tool.lint.${result.callId}.log`), result.log)
})

test('시작된 타임라인 없이는 돌리지 않는다', t => {
  const ctx = setup(t)
  const out = spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', 'code-review-full-other-2026-10-12', '--name', 'lint', '--', 'echo'], { encoding: 'utf8' })
  assert.equal(out.status, 2)
})

// 2026-10-13의 두 실행은 도구를 모듈 리뷰와 같은 차례에 돌려, 모듈이 끝나고도 `npm test`가 끝날 때까지 다음 모듈을
// 띄우지 못했다(4분, 6.5분). `--detach`는 띄우고 돌아오며, 끝은 띄운 프로세스가 남긴다.
test('--detach는 띄우고 바로 돌아오고, 끝·로그·결과는 띄운 프로세스가 남기며, --wait가 그 결과를 모은다', t => {
  const ctx = setup(t)
  const started = Date.now()
  const out = tool(ctx, '--name', 'test', '--detach', '--', process.execPath, '-e', 'setTimeout(() => { console.log("1 failed"); process.exit(1) }, 3000)')
  const returnedAfter = Date.now() - started
  assert.equal(out.status, 0, out.stderr)
  const launched = JSON.parse(out.stdout)
  assert.equal(launched.detached, true)
  assert.match(launched.callId, /^[0-9a-f]{8}$/)
  assert.ok(returnedAfter < 2500, `도구가 끝나기 전에 돌아와야 한다 — ${returnedAfter}ms`)
  // 돌아온 순간에는 시작만 있다
  assert.deepEqual(linesOf(ctx).filter(line => line.phase.startsWith('tool.')).map(line => [line.phase, line.detached ?? null]), [['tool.start', true]])

  const collected = join(ctx.dir, '.timing', `${RUN}.tools.json`)
  const waited = spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', RUN, '--wait', '--timeout', '30', '--out', collected], { encoding: 'utf8' })
  assert.equal(waited.status, 0, waited.stderr)
  const outcome = JSON.parse(waited.stdout)
  // --out은 같은 결과를 파일에도 쓴다 — 흐름(review-flow)이 결과를 받았는지 이 파일로 본다
  assert.deepEqual(JSON.parse(readFileSync(collected, 'utf8')), outcome)
  assert.deepEqual([outcome.running, outcome.lost, outcome.timedOut], [[], [], false])
  assert.equal(outcome.done.length, 1)
  assert.deepEqual([outcome.done[0].callId, outcome.done[0].exit, outcome.done[0].treeSha], [launched.callId, 1, ctx.head])
  assert.match(readFileSync(launched.log, 'utf8'), /1 failed/)
  const tools = linesOf(ctx).filter(line => line.phase.startsWith('tool.'))
  assert.deepEqual(tools.map(line => [line.phase, line.callId]), [['tool.start', launched.callId], ['tool.done', launched.callId]])
  // 띄운 프로세스가 잰 시간이다 — 돌아온 시각이 아니다
  assert.ok((Date.parse(tools[1].at) - Date.parse(tools[0].at)) / 1000 >= 2.5)
})

// 2026-11-25 실행(OpenCode, Windows)은 도구 셋을 `--detach`로 띄운 셸 호출이 24분 뒤, 가장 긴 도구(test)가 끝난
// 1초 뒤에야 돌아왔다. 그동안 모듈 리뷰어를 하나도 띄우지 못했다. 떼어 띄운 프로세스가 셸(PowerShell)에게서 물려받은
// 출력 통로를 쥐고 있어, 그 통로가 닫히기를 기다리는 호스트가 도구가 끝날 때까지 돌아오지 못한 것이다. 위 테스트처럼
// Node가 직접 부르면 일어나지 않는다 — 호스트처럼 PowerShell을 거쳐 부른다.
test('Windows: --detach로 띄운 도구는 부른 셸의 출력 통로를 쥐지 않는다 — 통로를 기다리는 호스트가 바로 돌아온다', {
  skip: process.platform !== 'win32' && 'PowerShell이 물려준 출력 통로 문제는 Windows에서만 일어난다',
}, async t => {
  const ctx = setup(t)
  const sleeper = join(ctx.repo, 'sleep.cjs')
  writeFileSync(sleeper, 'setTimeout(() => process.exit(0), 8000)\n')
  const started = Date.now()
  const host = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '& $env:RT_NODE $env:RT_SCRIPT --dir $env:RT_DIR --run $env:RT_RUN --repo $env:RT_REPO --name test --detach -- $env:RT_NODE $env:RT_SLEEP',
  ], {
    env: { ...process.env, RT_NODE: process.execPath, RT_SCRIPT: SCRIPT, RT_DIR: ctx.dir, RT_RUN: RUN, RT_REPO: ctx.repo, RT_SLEEP: sleeper },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  host.stdout.on('data', chunk => { stdout += chunk })
  host.stderr.on('data', chunk => { stderr += chunk })
  const closedAfter = await new Promise(resolve => host.on('close', () => resolve(Date.now() - started)))
  assert.ok(closedAfter < 6000, `출력 통로가 도구(8초)가 끝나기 전에 닫혀야 한다 — ${closedAfter}ms 뒤 닫힘. ${stderr}`)
  const launched = JSON.parse(stdout)
  assert.equal(launched.detached, true)
  // 떼어 띄운 도구는 그대로 끝까지 돌고 끝을 남긴다
  const waited = spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', RUN, '--wait', '--timeout', '60'], { encoding: 'utf8' })
  assert.equal(waited.status, 0, waited.stderr)
  const outcome = JSON.parse(waited.stdout)
  assert.deepEqual(outcome.done.map(call => [call.callId, call.exit]), [[launched.callId, 0]])
})

test('--wait는 끝을 남기지 못하고 사라진 도구를 기다리지 않고 lost로 낸다', t => {
  const ctx = setup(t)
  const sidecar = join(ctx.dir, '.timing', `${RUN}.jsonl`)
  const append = event => writeFileSync(sidecar, `${readFileSync(sidecar, 'utf8')}${JSON.stringify(event)}\n`, 'utf8')
  // 결과 파일에 적힌 pid가 이미 없다
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
  append({ at: new Date().toISOString(), seq: 2, phase: 'tool.start', name: 'test', callId: 'aaaaaaaa' })
  writeFileSync(join(ctx.dir, '.timing', `${RUN}.tool.test.aaaaaaaa.json`), JSON.stringify({ status: 'running', name: 'test', callId: 'aaaaaaaa', pid: Number(gone.stdout) }), 'utf8')
  // 시작한 지 오래인데 결과 파일조차 없다
  append({ at: new Date(Date.now() - 120000).toISOString(), seq: 3, phase: 'tool.start', name: 'lint', callId: 'bbbbbbbb' })
  const started = Date.now()
  const waited = spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', RUN, '--wait', '--timeout', '30'], { encoding: 'utf8' })
  assert.ok(Date.now() - started < 10000, '사라진 도구를 상한까지 기다리지 않는다')
  assert.equal(waited.status, 1)
  const outcome = JSON.parse(waited.stdout)
  assert.deepEqual(outcome.lost.map(call => call.callId), ['aaaaaaaa', 'bbbbbbbb'])
  assert.match(waited.stderr, /--detach 없이 다시 돌린다/)
})

test('실패하면 실패한 자리를 이 변경의 파일·바꾸지 않은 파일·추적하지 않는 파일로 가르고 tool.done에 그 수를 남긴다', t => {
  const ctx = setup(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: ctx.repo, encoding: 'utf8' })
  mkdirSync(join(ctx.repo, 'src'))
  mkdirSync(join(ctx.repo, 'tmp'))
  writeFileSync(join(ctx.repo, '.gitignore'), 'tmp/\nreview-reports/\n')
  writeFileSync(join(ctx.repo, 'src', 'a.ts'), 'a\n')
  writeFileSync(join(ctx.repo, 'src', 'old.ts'), 'old\n')
  writeFileSync(join(ctx.repo, 'tmp', 'x.cjs'), 'x\n')
  git('add', '.gitignore', 'src')
  git('commit', '-qm', 'files')
  // preflight가 남기는 변경 목록 — 리뷰 대상과 대상에서 뺀 파일
  writeFileSync(join(ctx.dir, '.timing', `${RUN}.scope.json`), JSON.stringify({ schemaVersion: 1, files: ['src/a.ts'], excluded: [{ path: 'src/a.test.ts', reason: 'test' }] }), 'utf8')
  const report = [
    join(ctx.repo, 'tmp', 'x.cjs'), '  1:1  error  bad  no-undef', '',
    join(ctx.repo, 'src', 'a.ts'), '  2:1  error  bad  no-undef', '',
    join(ctx.repo, 'src', 'old.ts'), '  3:1  warning  bad  prettier/prettier', '',
  ].join('\n')
  const out = tool(ctx, '--name', 'lint', '--', process.execPath, '-e', `console.log(${JSON.stringify(report)}); process.exit(1)`)
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.deepEqual(result.failures, { parsed: true, files: 3, inChange: ['src/a.ts'], outsideChange: ['src/old.ts'], untracked: ['tmp/x.cjs'] })
  const done = linesOf(ctx).find(line => line.phase === 'tool.done')
  assert.deepEqual(done.failureFiles, { inChange: 1, outsideChange: 1, untracked: 1 })
  // 결과 파일에도 같은 것이 남는다(--wait가 모은다)
  const saved = JSON.parse(readFileSync(join(ctx.dir, '.timing', `${RUN}.tool.lint.${result.callId}.json`), 'utf8'))
  assert.deepEqual([saved.status, saved.output.failures], ['done', result.failures])
  // 성공한 도구에는 실패 자리가 없다
  const passed = JSON.parse(tool(ctx, '--name', 'typecheck', '--', process.execPath, '-e', 'process.exit(0)').stdout)
  assert.equal('failures' in passed, false)
})

test('검토 안 함(outside)으로 가른 파일도 이 변경이 바꾼 파일이다 — 바꾸지 않은 파일로 세지 않는다', t => {
  // 다른 언어 앱 아래의 파일은 지적 대상이 아닐 뿐 이 변경이 바꾼 파일이다(C-5). 바꾸지 않은 파일로 세면 그 실패가
  // "이 변경과 무관할 수 있는 실패"처럼 읽힌다
  const ctx = setup(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: ctx.repo, encoding: 'utf8' })
  mkdirSync(join(ctx.repo, 'backend', 'static'), { recursive: true })
  writeFileSync(join(ctx.repo, 'backend', 'static', 'x.js'), 'x\n')
  git('add', 'backend')
  git('commit', '-qm', 'files')
  writeFileSync(join(ctx.dir, '.timing', `${RUN}.scope.json`), JSON.stringify({ schemaVersion: 1, files: [], excluded: [], outside: ['backend/static/x.js'] }), 'utf8')
  const report = [join(ctx.repo, 'backend', 'static', 'x.js'), '  1:1  error  bad  no-undef', ''].join('\n')
  const out = tool(ctx, '--name', 'lint', '--', process.execPath, '-e', `console.log(${JSON.stringify(report)}); process.exit(1)`)
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout).failures, { parsed: true, files: 1, inChange: ['backend/static/x.js'], outsideChange: [], untracked: [] })
})

// 2026-11-25 실행은 `npm --prefix apps/frontend test`를 저장소 루트에서 돌렸고, 앱 폴더 기준으로 찍힌 실패 경로
// 셋을 저장소 루트 기준으로 풀어 모두 `untracked`로 셌다. preflight가 남긴 패키지 루트에서도 찾아야 한다.
test('실패 경로가 패키지 루트 기준이면 scope.json의 packageRoots에서 찾아 가른다', t => {
  const ctx = setup(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: ctx.repo, encoding: 'utf8' })
  mkdirSync(join(ctx.repo, 'apps', 'web', 'src'), { recursive: true })
  writeFileSync(join(ctx.repo, 'apps', 'web', 'src', 'changed.test.ts'), 'c\n')
  writeFileSync(join(ctx.repo, 'apps', 'web', 'src', 'other.test.ts'), 'o\n')
  writeFileSync(join(ctx.repo, 'apps', 'web', 'package.json'), '{"name":"web","private":true}')
  git('add', 'apps')
  git('commit', '-qm', 'files')
  writeFileSync(join(ctx.dir, '.timing', `${RUN}.scope.json`), JSON.stringify({
    schemaVersion: 1, files: ['apps/web/src/changed.test.ts'], excluded: [], outside: [], packageRoots: [{ root: 'apps/web', files: 1 }],
  }), 'utf8')
  const report = [' FAIL  src/changed.test.ts > c', ' FAIL  src/other.test.ts > o', 'Error: Test timed out in 5000ms.'].join('\n')
  // 저장소 루트는 도구를 돌릴 패키지 루트가 아니다 — 돌리지 않고 거절한다. 2026-12-09 실행은 루트에서 npx vitest를 돌려
  // 다른 버전을 내려받았고, 테스트 대부분이 변경과 관계없이 실패했다
  const atRoot = tool(ctx, '--name', 'test', '--', process.execPath, '-e', 'process.exit(0)')
  assert.notEqual(atRoot.status, 0)
  assert.match(atRoot.stderr, /실행 폴더 \.는 도구를 돌릴 패키지 루트\(apps\/web\)가 아니다/)
  assert.equal(linesOf(ctx).some(line => line.phase === 'tool.start'), false, '거절한 호출은 시작을 남기지 않는다')
  // 폴더를 명시해도 목록 밖이면 거절한다 — 지시 없이 --package-root .를 붙여 루트에서 돌리는 길을 막는다
  writeFileSync(join(ctx.repo, 'package.json'), '{"name":"root","private":true}')
  const named = tool(ctx, '--name', 'lint', '--package-root', '.', '--', process.execPath, '-e', 'process.exit(0)')
  assert.notEqual(named.status, 0)
  assert.match(named.stderr, /--allow-folder/)
  // 대상 저장소 지시가 그 폴더를 정해 두었으면 근거를 적어 받는다. 근거는 기록에 남는다
  assert.notEqual(tool(ctx, '--name', 'lint', '--package-root', '.', '--allow-folder', ' ', '--', process.execPath, '-e', 'process.exit(0)').status, 0)
  assert.equal(tool(ctx, '--name', 'lint', '--package-root', '.', '--allow-folder', 'AGENTS.md: lint는 루트에서', '--', process.execPath, '-e', 'process.exit(0)').status, 0)
  assert.equal(linesOf(ctx).find(line => line.phase === 'tool.start' && line.name === 'lint').folderReason, 'AGENTS.md: lint는 루트에서')
  // 기존 구현 검색은 플러그인 자신의 스크립트를 저장소 루트에서 돌린다 — 보지 않는다
  assert.equal(tool(ctx, '--name', 'reuse-search', '--', process.execPath, '-e', 'process.exit(0)').status, 0)
  const out = tool(ctx, '--name', 'test', '--package-root', 'apps/web', '--', process.execPath, '-e', `console.log(${JSON.stringify(report)}); process.exit(1)`)
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout).failures, {
    parsed: true, files: 2, inChange: ['apps/web/src/changed.test.ts'], outsideChange: ['apps/web/src/other.test.ts'], untracked: [],
    timeouts: 1, timedOutFiles: ['apps/web/src/other.test.ts'],
  })
  assert.deepEqual(linesOf(ctx).find(line => line.phase === 'tool.done' && line.name === 'test').failureFiles, { inChange: 1, outsideChange: 1, untracked: 0 })
})

// 기존 구현 검색(C-6C)도 review-tool --detach --name reuse-search로 띄우지만 lint·test 같은 도구가 아니다. 그 상태는
// 검색 스크립트가 남기는 reuse.* 기록이 말한다 — `--wait`가 그것까지 기다리면 05 하나 때문에 모든 도구를 기다리게 되고,
// 유실된 검색을 "--detach 없이 다시 돌린다"고 안내하면 05가 이미 돈 뒤에 검색을 다시 돌린다. 검색이 남긴 오류 문장의
// `경로:줄`을 실패한 자리로 세면 도구 실행 결과에 이 변경의 실패로 잡힌다.
test('--wait는 기존 구현 검색을 기다리지 않고 notWaited로만 알린다', t => {
  const ctx = setup(t)
  const sidecar = join(ctx.dir, '.timing', `${RUN}.jsonl`)
  const append = event => writeFileSync(sidecar, `${readFileSync(sidecar, 'utf8')}${JSON.stringify(event)}\n`, 'utf8')
  append({ at: new Date().toISOString(), seq: 2, phase: 'tool.start', name: 'reuse-search', callId: 'cccccccc', detached: true })
  writeFileSync(join(ctx.dir, '.timing', `${RUN}.tool.reuse-search.cccccccc.json`), JSON.stringify({ status: 'running', name: 'reuse-search', callId: 'cccccccc', pid: process.pid }), 'utf8')
  const started = Date.now()
  const waited = spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', RUN, '--wait', '--timeout', '5'], { encoding: 'utf8' })
  assert.ok(Date.now() - started < 4000, '검색이 끝나기를 기다리지 않는다')
  assert.equal(waited.status, 0, waited.stderr)
  const outcome = JSON.parse(waited.stdout)
  assert.deepEqual([outcome.done, outcome.running, outcome.lost], [[], [], []])
  assert.deepEqual(outcome.notWaited.map(call => [call.name, call.callId]), [['reuse-search', 'cccccccc']])
  assert.match(outcome.notWaited[0].reason, /review-reuse\.mjs wait/)
})

test('실패한 기존 구현 검색은 실패한 자리를 세지 않는다 — 검색의 실패는 reuse.done이 말한다', t => {
  const ctx = setup(t)
  writeFileSync(join(ctx.dir, '.timing', `${RUN}.scope.json`), JSON.stringify({ schemaVersion: 1, files: ['a.txt'], excluded: [] }), 'utf8')
  const message = `${join(ctx.repo, 'a.txt')}:1: t1의 anchor 인용이 HEAD와 다르다`
  const out = tool(ctx, '--name', 'reuse-search', '--', process.execPath, '-e', `console.error(${JSON.stringify(message)}); process.exit(2)`)
  assert.equal(out.status, 0, out.stderr)
  assert.equal('failures' in JSON.parse(out.stdout), false)
  const done = linesOf(ctx).find(line => line.phase === 'tool.done')
  assert.deepEqual([done.name, done.exit, 'failureFiles' in done], ['reuse-search', 2, false])
})

// PR #118 리뷰: 흐름이 「treeSha가 다른 호출이 있다」만 보고 비교가 끝났다고 판정했다. 비교 호출은 어느 실패의
// 비교인지(compares)와 어떤 트리인지(tree)를 기록에 남긴다 — 합친 트리와 base 끝은 sha가 같아 treeSha로 가를 수 없다.
test('비교 호출은 실패한 호출의 callId와 트리 종류를 시작·끝·결과에 남기고, 돌린 명령도 남긴다', t => {
  const ctx = setup(t)
  const fail = [process.execPath, '-e', 'process.exit(1)']
  const first = JSON.parse(tool(ctx, '--name', 'test', '--', ...fail).stdout)
  assert.equal(first.command, fail.join(' '))
  assert.equal(first.compares, undefined)
  const compared = tool(ctx, '--name', 'test', '--compares', first.callId, '--tree', 'merge-base', '--', ...fail)
  assert.equal(compared.status, 0, compared.stderr)
  const result = JSON.parse(compared.stdout)
  assert.deepEqual([result.compares, result.tree], [first.callId, 'merge-base'])
  const [, , , start, done] = linesOf(ctx)
  assert.deepEqual([start.phase, start.compares, start.tree, start.command], ['tool.start', first.callId, 'merge-base', fail.join(' ')])
  assert.deepEqual([done.phase, done.compares, done.tree, done.exit], ['tool.done', first.callId, 'merge-base', 1])
})

test('--compares와 --tree는 함께 오고, 이 실행의 같은 이름 호출만 가리킨다', t => {
  const ctx = setup(t)
  const ok = [process.execPath, '-e', '']
  const first = JSON.parse(tool(ctx, '--name', 'test', '--', ...ok).stdout)
  const refused = (...args) => {
    const out = tool(ctx, ...args, '--', ...ok)
    assert.equal(out.status, 2, out.stdout)
    return out.stderr
  }
  assert.match(refused('--name', 'test', '--compares', first.callId), /함께 준다/)
  assert.match(refused('--name', 'test', '--tree', 'merged'), /함께 준다/)
  assert.match(refused('--name', 'test', '--compares', first.callId, '--tree', 'main'), /merge-base · merged · base-tip/)
  assert.match(refused('--name', 'test', '--compares', 'deadbeef', '--tree', 'merged'), /그 callId로 시작한 도구가 없다/)
  assert.match(refused('--name', 'lint', '--compares', first.callId, '--tree', 'merged'), /같은 --name/)
  // 비교 호출을 다시 비교 대상으로 삼지 않는다 — 처음 실패한 호출을 가리킨다
  const second = JSON.parse(tool(ctx, '--name', 'test', '--compares', first.callId, '--tree', 'merged', '--', ...ok).stdout)
  assert.match(refused('--name', 'test', '--compares', second.callId, '--tree', 'base-tip'), /처음 실패한 호출/)
  // 거부된 호출은 기록에 아무것도 남기지 않는다
  assert.deepEqual(linesOf(ctx).map(line => line.phase), ['run.start', 'tool.start', 'tool.done', 'tool.start', 'tool.done'])
})

// 2026-12-09의 두 실행(michelo.studio)은 저장소 규칙이 로컬 검사를 한 번에 하나만 돌리라고 해서, 오케스트레이터가
// 도구를 하나 띄우고 끝나기를 기다린 뒤 다음을 띄웠다 — 첫 리뷰어가 1,567초와 631초에 떴다. `--queue`는 그 차례를
// 스크립트가 지킨다: 셋을 연달아 띄워도 하나씩 돈다.
test('--detach --queue로 연달아 띄운 도구는 띄운 순서대로 하나씩 돌고, 걸린 시간에 기다린 시간이 섞이지 않는다', t => {
  const ctx = setup(t)
  const launch = (name, ms, code) => {
    const out = tool(ctx, '--name', name, '--detach', '--queue', '--', process.execPath, '-e', `setTimeout(() => process.exit(${code}), ${ms})`)
    assert.equal(out.status, 0, out.stderr)
    return JSON.parse(out.stdout)
  }
  const started = Date.now()
  const lint = launch('lint', 2500, 0)
  const typecheck = launch('typecheck', 1500, 1)
  const unit = launch('test', 500, 0)
  assert.ok(Date.now() - started < 20000, '띄우는 호출은 도구를 기다리지 않는다')
  assert.equal(lint.queued, true)
  // 띄운 직후에는 셋 다 `tool.queued`가 있다 — 흐름은 이것으로 "띄웠다"를 안다
  assert.deepEqual(linesOf(ctx).filter(line => line.phase === 'tool.queued').map(line => line.name), ['lint', 'typecheck', 'test'])

  const waited = tool(ctx, '--wait', '--timeout', '120')
  assert.equal(waited.status, 0, waited.stderr)
  const outcome = JSON.parse(waited.stdout)
  assert.deepEqual(outcome.done.map(one => [one.name, one.exit]), [['lint', 0], ['typecheck', 1], ['test', 0]])
  assert.deepEqual(outcome.lost, [])

  const lines = linesOf(ctx).filter(line => line.phase === 'tool.start' || line.phase === 'tool.done')
  assert.deepEqual(lines.map(line => [line.phase, line.callId]), [
    ['tool.start', lint.callId], ['tool.done', lint.callId],
    ['tool.start', typecheck.callId], ['tool.done', typecheck.callId],
    ['tool.start', unit.callId], ['tool.done', unit.callId],
  ], '앞 도구가 끝난 뒤에 다음 도구가 시작한다')
  assert.ok(lines.filter(line => line.phase === 'tool.start').every(line => line.queued === true && line.detached === true))
  // 마지막 도구는 앞의 둘(약 4초)을 기다렸지만 제 걸린 시간은 제가 돈 시간이다
  assert.ok(outcome.done[2].durationSec < 3, `test durationSec ${outcome.done[2].durationSec}`)
})

test('--queue는 --detach와 함께만 받고, 차례를 기다리는 도구도 --wait가 기다린다', t => {
  const ctx = setup(t)
  const alone = tool(ctx, '--name', 'lint', '--queue', '--', process.execPath, '-e', '0')
  assert.equal(alone.status, 2)
  assert.match(alone.stderr, /--queue는 --detach와 함께 준다/)
  const withWait = tool(ctx, '--wait', '--queue')
  assert.equal(withWait.status, 2)

  // 앞 도구가 끝을 남기지 못하고 사라졌으면 그 뒤 도구는 기다리지 않고 시작한다
  const sidecar = join(ctx.dir, '.timing', `${RUN}.jsonl`)
  const seq = linesOf(ctx).length + 1
  appendFileSync(sidecar, `${JSON.stringify({ at: new Date(Date.now() - 120000).toISOString(), seq, phase: 'tool.start', name: 'lint', callId: 'deadbeef', detached: true })}\n`)
  const next = tool(ctx, '--name', 'typecheck', '--detach', '--queue', '--', process.execPath, '-e', 'process.exit(0)')
  assert.equal(next.status, 0, next.stderr)
  const waited = tool(ctx, '--wait', '--timeout', '60')
  const outcome = JSON.parse(waited.stdout)
  assert.deepEqual(outcome.done.map(one => one.name), ['typecheck'])
  assert.deepEqual(outcome.lost.map(one => one.callId), ['deadbeef'])
})

const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const startsOf = (ctx, name) => linesOf(ctx).filter(line => line.phase === 'tool.start' && line.name === name)
const until = (check, ms = 30000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    sleepMs(250)
  }
  return false
}

// PR #119 리뷰 1: 앞 도구의 프로세스가 30초 넘게 늦게 깨어나면 뒤 도구가 그것을 사라졌다고 보고 먼저 시작했고, 둘이 함께 돌았다.
test('--queue: 앞서 띄운 도구가 30초 넘게 시작을 남기지 못해도, 띄운 프로세스가 살아 있으면 뒤 도구는 시작하지 않는다', t => {
  const ctx = setup(t)
  const timing = join(ctx.dir, '.timing')
  // 2분 전에 띄웠고 아직 결과 파일을 쓰지 않은 lint — 띄운 쪽이 적은 pid(여기서는 이 테스트 프로세스)는 살아 있다
  appendFileSync(join(timing, `${RUN}.jsonl`), `${JSON.stringify({ at: new Date(Date.now() - 120000).toISOString(), seq: 2, phase: 'tool.queued', name: 'lint', callId: 'aaaaaaaa' })}\n`)
  writeFileSync(join(timing, `${RUN}.tool.lint.aaaaaaaa.pid`), JSON.stringify({ pid: process.pid, role: 'runner' }))
  const out = tool(ctx, '--name', 'typecheck', '--detach', '--queue', '--', process.execPath, '-e', '0')
  assert.equal(out.status, 0, out.stderr)
  sleepMs(4000)
  assert.equal(startsOf(ctx, 'typecheck').length, 0, 'lint가 살아 있는 동안 typecheck는 시작하지 않는다')
  // lint가 끝을 남기면 typecheck가 시작한다
  appendFileSync(join(timing, `${RUN}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), seq: linesOf(ctx).length + 1, phase: 'tool.done', name: 'lint', callId: 'aaaaaaaa', exit: 0, treeSha: ctx.head })}\n`)
  assert.ok(until(() => linesOf(ctx).some(line => line.phase === 'tool.done' && line.name === 'typecheck')), 'typecheck가 시작해 끝난다')
})

// PR #119 리뷰 1 · 3: 순서 판정이 틀려도 도는 차례는 하나만 갖는다. 그리고 기다리는 동안 커밋이 바뀌면 결과는 도구가
// 실제로 돈 커밋에 적혀야 한다.
test('--queue: 다른 호출이 차례를 가진 동안 시작하지 않고, 시작할 때의 커밋을 treeSha로 남긴다', t => {
  const ctx = setup(t)
  const slot = join(ctx.dir, '.timing', `${RUN}.tool.slot`)
  writeFileSync(slot, JSON.stringify({ name: 'lint', callId: 'bbbbbbbb', pid: process.pid }))
  const out = tool(ctx, '--name', 'test', '--detach', '--queue', '--', process.execPath, '-e', '0')
  assert.equal(out.status, 0, out.stderr)
  sleepMs(4000)
  assert.equal(startsOf(ctx, 'test').length, 0, '차례를 가진 프로세스가 살아 있는 동안 시작하지 않는다')
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'while queued'], { cwd: ctx.repo })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.repo, encoding: 'utf8' }).trim()
  assert.notEqual(head, ctx.head)
  rmSync(slot)
  assert.ok(until(() => linesOf(ctx).some(line => line.phase === 'tool.done' && line.name === 'test')), 'test가 시작해 끝난다')
  const done = linesOf(ctx).find(line => line.phase === 'tool.done' && line.name === 'test')
  assert.equal(done.treeSha, head, '기다리기 전의 커밋이 아니라 돈 커밋이다')
  assert.ok(until(() => !existsSync(slot)), '끝나면 차례를 내놓는다')
})

// 2026-12-22 storage-mesh-sort 실행: test가 16:45~17:15에 도는 동안 같은 worktree에 커밋이 들어갔다(17:06). 스크립트는
// 시작할 때의 커밋만 treeSha로 남겨, 리포트가 그 결과를 「리뷰 대상」의 것으로 적었다. 끝날 때 대상을 다시 재서 다르면 남긴다.
test('도구가 도는 동안 커밋이 바뀌면 끝날 때의 대상을 changedDuringRun으로 남긴다 — treeSha는 시작할 때의 커밋이다', t => {
  const ctx = setup(t)
  const commit = "require('node:child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'during'])"
  const out = tool(ctx, '--name', 'test', '--', process.execPath, '-e', commit)
  assert.equal(out.status, 0, out.stderr)
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.repo, encoding: 'utf8' }).trim()
  assert.notEqual(head, ctx.head)
  const result = JSON.parse(out.stdout)
  assert.deepEqual([result.treeSha, result.worktree, result.changedDuringRun], [ctx.head, 'clean', { head, worktree: 'clean' }])
  const done = linesOf(ctx).find(line => line.phase === 'tool.done')
  assert.deepEqual([done.treeSha, done.worktree, done.changedDuringRun], [ctx.head, 'clean', { head, worktree: 'clean' }])
})

test('도구가 도는 동안 커밋하지 않은 파일이 바뀌어도 changedDuringRun으로 남기고, 이 실행이 쓴 기록 폴더는 세지 않는다', t => {
  const ctx = setup(t)
  const out = tool(ctx, '--name', 'test', '--', process.execPath, '-e', "require('node:fs').writeFileSync('a.txt', 'changed\\n')")
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.equal(result.worktree, 'clean')
  assert.equal(result.changedDuringRun.head, ctx.head)
  assert.match(result.changedDuringRun.worktree, /^sha256:[0-9a-f]{64}$/)
  const quiet = tool(ctx, '--name', 'lint', '--', process.execPath, '-e', '0')
  assert.equal(quiet.status, 0, quiet.stderr)
  const unchanged = JSON.parse(quiet.stdout)
  assert.equal(unchanged.changedDuringRun, undefined, '바뀌지 않으면 남기지 않는다 — 기록 폴더(.timing)의 로그는 대상이 아니다')
  assert.equal(unchanged.worktree, result.changedDuringRun.worktree)
})

// PR #127 리뷰 4: 도구가 끝난 뒤 대상을 다시 재지 못하면 경고만 내고, 결과에는 아무 표시가 없어 리포트가 「리뷰 대상 | 통과」로
// 적었다. 도는 동안 바뀌었는지 모르는 결과다 — 결과 파일과 tool.done에 remeasureFailed로 남긴다.
test('도구가 끝난 뒤 대상을 다시 재지 못하면 remeasureFailed를 결과와 tool.done에 남긴다', t => {
  const ctx = setup(t)
  // 도구가 작업 트리 안에 따로 git 저장소를 만들었다 — 추적하지 않는 그 폴더는 내용 id를 매길 수 없어 대상을 재지 못한다
  const nested = "require('node:child_process').execFileSync('git', ['init', '-q', 'nested']); require('node:fs').writeFileSync('nested/x.txt', 'x\\n')"
  const out = tool(ctx, '--name', 'test', '--', process.execPath, '-e', nested)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, /도구가 끝난 뒤 대상을 다시 재지 못했다/)
  const result = JSON.parse(out.stdout)
  assert.deepEqual([result.treeSha, result.remeasureFailed, result.changedDuringRun], [ctx.head, true, undefined])
  const done = linesOf(ctx).find(line => line.phase === 'tool.done')
  assert.equal(done.remeasureFailed, true)
  const check = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', ctx.dir, '--run', RUN, '--check'], { encoding: 'utf8' })
  assert.doesNotMatch(check.stdout + check.stderr, /remeasureFailed/)
})

// PR #119 리뷰 4: tool.queued를 쓰지 못했는데 호출이 성공으로 돌아가면, 띄워진 프로세스는 돌지 않고 --wait는 빈 결과로 성공했다.
test('--detach: 띄웠다는 줄을 남기지 못하면 띄우지 않고 실패로 돌아간다', t => {
  const ctx = setup(t)
  const sidecar = join(ctx.dir, '.timing', `${RUN}.jsonl`)
  chmodSync(sidecar, 0o444)
  t.after(() => { if (existsSync(sidecar)) chmodSync(sidecar, 0o644) })
  const marker = join(ctx.repo, 'ran.txt')
  const out = tool(ctx, '--name', 'lint', '--detach', '--queue', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`)
  assert.equal(out.status, 2, out.stdout)
  assert.match(out.stderr, /tool\.queued를 남기지 못해 lint을 띄우지 않았다/)
  sleepMs(2000)
  assert.equal(existsSync(marker), false, '명령은 돌지 않는다')
  assert.deepEqual(readdirSync(join(ctx.dir, '.timing')).filter(file => file.includes('.tool.')), [], '로그 · pid 자리를 남기지 않는다')
})

// PR #119 리뷰 5: 띄우지 못한 호출이 tool.queued → tool.done만 남겨, 다시 돌려 성공한 뒤에도 --check가 "tool.start 없이 끝난 도구"로 짚었다.
test('Windows: --queue로 띄우지 못한 호출은 돌지 않은 것으로 남고, 다시 돌리면 --wait와 --check가 문제 삼지 않는다', { skip: process.platform !== 'win32' }, t => {
  const ctx = setup(t)
  // powershell.exe를 찾지 못하게 PATH를 git 폴더로만 둔다
  const gitDir = dirname(execFileSync('where', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim())
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'))
  const args = ['--name', 'lint', '--', process.execPath, '-e', '0']
  const failed = spawnSync(process.execPath, [SCRIPT, '--dir', ctx.dir, '--run', RUN, '--repo', ctx.repo, '--detach', '--queue', ...args], { encoding: 'utf8', env: { ...env, PATH: gitDir } })
  assert.equal(failed.status, 2, failed.stdout)
  assert.match(failed.stderr, /띄우지 못했다/)
  const first = linesOf(ctx).filter(line => line.phase.startsWith('tool.'))
  assert.deepEqual(first.map(line => [line.phase, line.launched ?? null]), [['tool.queued', null], ['tool.done', false]])

  const lostFirst = tool(ctx, '--wait', '--timeout', '30')
  assert.equal(lostFirst.status, 1)
  assert.deepEqual(JSON.parse(lostFirst.stdout).lost.map(one => one.callId), [first[0].callId])

  const rerun = tool(ctx, ...args)
  assert.equal(rerun.status, 0, rerun.stderr)
  const waited = tool(ctx, '--wait', '--timeout', '30')
  assert.equal(waited.status, 0, waited.stderr)
  const outcome = JSON.parse(waited.stdout)
  assert.deepEqual(outcome.done.map(one => one.callId), [JSON.parse(rerun.stdout).callId])
  assert.equal(outcome.lost[0].replacedBy, JSON.parse(rerun.stdout).callId)
  const check = spawnSync(process.execPath, [join(ROOT, 'scripts', 'review-timeline.mjs'), '--dir', ctx.dir, '--run', RUN, '--check'], { encoding: 'utf8' })
  assert.doesNotMatch(`${check.stdout}\n${check.stderr}`, /없이 끝난 도구/)
})

// 2026-12-09 OpenCode 실행: 오케스트레이터가 test 명령을 `npm --prefix apps/frontend exec -- vitest …`로 짜서 저장소
// 루트에서 돌렸다. 설정의 경로 별칭이 풀리지 않아 실패했고, 다시 돌리느라 17분이 갔으며 루트에 node_modules가 생겼다.
// 같은 버전의 다음 실행은 `npm --prefix apps/frontend run test`로 통과했다 — 명령과 실행 폴더가 호출마다 달랐다.
const withPackage = (ctx, root, scripts) => {
  mkdirSync(join(ctx.repo, root), { recursive: true })
  writeFileSync(join(ctx.repo, root, 'package.json'), `${JSON.stringify({ name: 'app', scripts })}\n`)
}

test('--package-root를 주면 그 폴더에서 돌고, 명령이 없으면 그 package.json의 스크립트를 npm run으로 돌린다', t => {
  const ctx = setup(t)
  withPackage(ctx, 'apps/web', { lint: 'node -e "console.log(require(\'node:path\').basename(process.cwd()))"' })
  const out = tool(ctx, '--name', 'lint', '--package-root', 'apps/web')
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.deepEqual([result.exit, result.command, result.packageRoot], [0, 'npm run lint', 'apps/web'])
  assert.ok(result.tail.includes('web'), `패키지 루트에서 돌아야 한다: ${JSON.stringify(result.tail)}`)
  const start = linesOf(ctx).find(line => line.phase === 'tool.start')
  assert.deepEqual([start.command, start.packageRoot], ['npm run lint', 'apps/web'])
  assert.match(readFileSync(result.log, 'utf8'), /# cwd .*apps.web /)
})

test('--package-root에 명령을 함께 주면 그 명령을 패키지 루트에서 돌린다', t => {
  const ctx = setup(t)
  withPackage(ctx, 'apps/web', {})
  const out = tool(ctx, '--name', 'test', '--package-root', 'apps/web', '--', process.execPath, '-e', 'console.log(require("node:path").basename(process.cwd()))')
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout).tail, ['web'])
})

test('package.json에 그 스크립트가 없으면 돌리지 않고 tool.skipped(no-script)를 스크립트가 남긴다', t => {
  const ctx = setup(t)
  withPackage(ctx, 'apps/web', { lint: 'eslint .' })
  const out = tool(ctx, '--name', 'typecheck', '--package-root', 'apps/web', '--detach', '--queue')
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout), { name: 'typecheck', skipped: true, reasonCode: 'no-script', packageRoot: 'apps/web' })
  const lines = linesOf(ctx)
  assert.deepEqual(lines.map(line => line.phase), ['run.start', 'tool.skipped'])
  assert.deepEqual([lines[1].name, lines[1].reasonCode], ['typecheck', 'no-script'])
  assert.match(lines[1].reason, /apps\/web\/package\.json/)
})

test('--package-root는 저장소 안의 package.json 폴더여야 한다', t => {
  const ctx = setup(t)
  mkdirSync(join(ctx.repo, 'docs'))
  const missing = tool(ctx, '--name', 'lint', '--package-root', 'docs')
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /package\.json이 없다/)
  const outside = tool(ctx, '--name', 'lint', '--package-root', '../elsewhere')
  assert.equal(outside.status, 2)
  assert.match(outside.stderr, /저장소 안의 폴더/)
  assert.deepEqual(linesOf(ctx).map(line => line.phase), ['run.start'])
})

test('--detach --queue --package-root는 띄운 프로세스도 패키지 루트에서 스크립트를 돌린다', async t => {
  const ctx = setup(t)
  withPackage(ctx, 'apps/web', { test: 'node -e "console.log(require(\'node:path\').basename(process.cwd()))"' })
  const out = tool(ctx, '--name', 'test', '--package-root', 'apps/web', '--detach', '--queue')
  assert.equal(out.status, 0, out.stderr)
  const launched = JSON.parse(out.stdout)
  const waited = tool(ctx, '--wait', '--timeout', '120')
  assert.equal(waited.status, 0, waited.stderr)
  const done = JSON.parse(readFileSync(launched.result, 'utf8'))
  assert.deepEqual([done.status, done.output.exit, done.output.command], ['done', 0, 'npm run test'])
  assert.ok(done.output.tail.includes('web'), JSON.stringify(done.output.tail))
})

test('도구에 npm_config_yes=false를 넘겨, npx가 설치본을 찾지 못해도 묻지 않고 내려받지 못하게 한다', t => {
  const ctx = setup(t)
  const out = tool(ctx, '--name', 'lint', '--', process.execPath, '-e', 'console.log("yes=" + process.env.npm_config_yes); console.log(require("node:path").basename(process.env.npm_config_cache))')
  assert.equal(out.status, 0, out.stderr)
  // 캐시도 따로 둔다 — 전에 내려받은 패키지는 npm 캐시의 _npx에 남아 yes=false여도 돈다(2026-12-14 확인)
  assert.deepEqual(JSON.parse(out.stdout).tail, ['yes=false', 'review-tool-npm-cache'])
})
