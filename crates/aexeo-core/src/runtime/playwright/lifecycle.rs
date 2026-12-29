use super::{
    MaterializedRunner, PLAYWRIGHT_INLINE_RUNNER, PLAYWRIGHT_RUNNER_HELPERS,
    PLAYWRIGHT_SESSION_RUNNER, PipeWorker, PlaywrightOwnedConfig, PlaywrightSession, SessionChild,
    encode_spec,
};
use crate::config::Config;
use crate::runtime::egress::CrawlEgress;
use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const URL: &str = "https://example.com/";

// Exercise the embedded JS itself. The only replacement is the Playwright
// import. EventEmitter enforces the same on/off listener identity contract.
const MOCK: &str = r#"
import { EventEmitter } from 'node:events';
const page = new EventEmitter();
const counts = () => ['console', 'response'].map(name => page.listenerCount(name)).join(',');
let attempts = 0;
const step = name => {
  console.error('step ' + name);
  if (name === process.argv[2]) throw new Error('failed ' + name);
};
page.goto = async () => { step('goto'); return null; };
page.content = async () => counts();
page.url = () => 'https://example.com/';
const context = {
  async newPage() { step('newPage'); return page; },
  tracing: {
    async start() { step('start'); if (++attempts <= 3) throw new Error('trace rejected'); },
    async stop() { step('stop'); }
  },
  async close() { console.error('listeners ' + counts()); step('context.close'); }
};
const chromium = {
  async launch() {
    return {
      async newContext() { step('newContext'); return context; },
      async close() { step('browser.close'); }
    };
  }
};
"#;

fn config() -> PlaywrightOwnedConfig {
    let mut config = PlaywrightOwnedConfig::from_runtime(
        &Config::default().runtime(),
        &CrawlEgress::new(URL, true),
    );
    config.capture_console = true;
    config.capture_network = true;
    config.capture_trace = true;
    config
}

fn mock_run(source: &str, fail_at: &str) -> Result<(String, String)> {
    let runner = MaterializedRunner::write(&[MOCK, PLAYWRIGHT_RUNNER_HELPERS, source])?;
    let mut child = Command::new("node")
        .arg(&runner.script)
        .arg(fail_at)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().context("missing test pipe")?;
    let spec = encode_spec(&config().spec_for_url(URL))?;
    writeln!(stdin, "{spec}")?;
    if source == PLAYWRIGHT_SESSION_RUNNER {
        for _ in 0..4 {
            writeln!(stdin, "{}", BASE64.encode(format!(r#"{{"url":"{URL}"}}"#)))?;
        }
    }
    drop(stdin);
    let output = child.wait_with_output()?;
    let stderr = String::from_utf8(output.stderr)?;
    assert_eq!(output.status.success(), fail_at.is_empty(), "{stderr}");
    Ok((String::from_utf8(output.stdout)?, stderr))
}

#[test]
fn egress_guard_shares_only_bounded_in_flight_dns_lookups() -> Result<()> {
    let runner = MaterializedRunner::write(&[
        PLAYWRIGHT_RUNNER_HELPERS,
        r#"
import assert from 'node:assert/strict';
const origin = 'https://crawl.test/';
const allowed = 'Fetch.continueRequest';
const denied = 'Fetch.failRequest';
async function install(options = {}) {
  let pause;
  const replies = new Map();
  const session = {
    on(event, handler) { assert.equal(event, 'Fetch.requestPaused'); pause = handler; },
    async send(method, params) { replies.set(params.requestId, { method, ...params }); }
  };
  const context = { async newCDPSession() { return session; } };
  const guard = await installEgressGuard(context, {}, { crawlOrigin: origin, ...options });
  let next = 0;
  async function fetch(url, resourceType = 'Image') {
    const requestId = String(++next);
    await pause({ requestId, request: { url, headers: {} }, resourceType });
    return replies.get(requestId);
  }
  return { guard, fetch };
}

const publicIp = { address: '8.8.8.8', family: 4 };
const privateIp = { address: '::1', family: 6 };
const calls = [];
let resolveHost = async () => [publicIp];
dns.lookup = (host, options) => { calls.push([host, options]); return resolveHost(); };
const { fetch, guard } = await install();
const first = await Promise.all([fetch(origin), fetch(origin + 'image')]);
assert.deepEqual(first.map(reply => reply.method), [allowed, allowed]);
assert.deepEqual(calls, [['crawl.test', { all: true }]]);

resolveHost = async () => [publicIp, privateIp];
assert.equal((await fetch(origin, 'Document')).method, denied);
assert.equal(guard.blockedDocument, origin);
for (const failure of [
  async () => [],
  async () => [{ address: 'invalid', family: 4 }],
  async () => { throw new Error('lookup rejected'); },
  () => { throw new Error('lookup threw'); }
]) {
  resolveHost = failure;
  assert.equal((await fetch(origin)).method, denied);
  resolveHost = async () => [publicIp];
  assert.equal((await fetch(origin)).method, allowed);
}

let release;
const held = new Promise(resolve => { release = resolve; });
resolveHost = () => held;
calls.length = 0;
const batch = Array.from({ length: MAX_PENDING_HOSTS }, (_, i) => fetch('https://' + i + '.test/'));
batch.push(fetch('https://0.test/again'));
const overflow = 'https://overflow.test/';
assert.equal((await fetch(overflow)).method, denied);
assert.equal((await fetch('http://127.0.0.1/')).method, denied);
assert.equal((await fetch('https://[::1]/')).method, denied);
assert.equal((await fetch('https://8.8.8.8/')).method, allowed);
assert.equal((await fetch('data:text/plain,value')).method, allowed);
assert.equal((await fetch('https://[')).method, denied);
assert.equal(calls.length, MAX_PENDING_HOSTS);

resolveHost = async () => [publicIp];
const other = await install();
assert.equal((await other.fetch('https://0.test/')).method, allowed);
assert.equal(calls.length, MAX_PENDING_HOSTS + 1);
release([publicIp]);
assert.ok((await Promise.all(batch)).every(reply => reply.method === allowed));
assert.equal((await fetch(overflow)).method, allowed);

const headers = { 'x-client': 'fixture' };
const local = await install({ allowPrivateNetwork: true, headers });
assert.deepEqual((await local.fetch(origin)).headers, [{ name: 'x-client', value: 'fixture' }]);
const offOrigin = await local.fetch('http://127.0.0.1/');
assert.equal(offOrigin.method, allowed);
assert.equal(offOrigin.headers, undefined);
assert.equal(calls.length, MAX_PENDING_HOSTS + 2);
"#,
    ])?;
    let output = Command::new("node").arg(&runner.script).output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[test]
fn navigation_reads_overlap_and_drain_before_reuse() -> Result<()> {
    let runner = MaterializedRunner::write(&[
        PLAYWRIGHT_RUNNER_HELPERS,
        r#"
import assert from 'node:assert/strict';
const url = 'https://example.com/';
let current = url;
const events = [];
const page = {
  async content() { events.push('content'); await Promise.resolve(); return 'html'; },
  url() { events.push('url'); return current; }
};
const observed = await readNavigation(page, {
  async allHeaders() {
    events.push('headers');
    await new Promise(resolve => setImmediate(resolve));
    current += 'changed';
    return { a: 'b' };
  }
});
assert.deepEqual(events, ['content', 'headers', 'url']);
assert.deepEqual(observed, { html: 'html', effectiveUrl: url, headers: { a: 'b' } });
let drained = false;
await assert.rejects(readNavigation(
  { async content() { throw new Error('content failed'); } },
  { async allHeaders() { await Promise.resolve(); drained = true; throw new Error('late'); } }
), /content failed/);
assert.ok(drained);
await assert.rejects(readNavigation(page, { allHeaders() { throw new Error('headers failed'); } }), /headers failed/);
const started = [];
const hop = (code, previous) => ({
  url: () => url + code + '?secret=hidden',
  redirectedFrom: () => previous,
  async response() {
    started.push(code);
    await Promise.resolve();
    assert.equal(started.length, 2);
    return { status: () => code };
  }
});
const response = { url: () => url, request: () => hop(200, hop(302, hop(301, null))) };
assert.deepEqual(await navigationRedirectChain(response, url), [
  { url: url + 301, status_code: 301 }, { url: url + 302, status_code: 302 }
]);
assert.equal(await navigationRedirectChain(response, current), null);
"#,
    ])?;
    let output = Command::new("node").arg(&runner.script).output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[test]
fn event_artifacts_preserve_bytes_and_propagate_write_failures() -> Result<()> {
    let runner = MaterializedRunner::write(&[
        PLAYWRIGHT_RUNNER_HELPERS,
        r#"
import assert from 'node:assert/strict';
const dir = path.join(process.argv[2], 'artifacts');
const url = 'https://example.com/';
const spec = { artifactDir: dir, captureConsole: true, captureNetwork: true };
const messages = [{ type: 'log', text: '📷漢字\n"\\'.repeat(20000) }];
const requests = Array.from({ length: 3000 }, (_, i) => ({
  url: url + i, status: 200, resourceType: 'image'
}));
const bytes = events => Buffer.from(JSON.stringify(events, null, 2));
for (const events of [[], messages, requests]) {
  const chunks = [...eventChunks(events)];
  assert.ok(chunks.every(chunk => chunk.length > 0 && chunk.length <= 64 * 1024));
  assert.ok(Buffer.concat(chunks).equals(bytes(events)));
}

const empty = await writeArtifacts({}, {}, spec, url, [], []);
assert.deepEqual(empty, { screenshotPath: null, tracePath: null, consolePath: null, networkPath: null });
assert.deepEqual(await fs.readdir(dir), []);

const expected = bytes(requests);
const steps = [];
const page = { async screenshot() {
  steps.push('screenshot');
  messages.push({ type: 'info', text: 'during screenshot' });
} };
const context = { tracing: { async stop() {
  assert.ok((await fs.readFile(path.join(dir, 'index.console.json'))).equals(bytes(messages)));
  assert.ok((await fs.readFile(path.join(dir, 'index.network.json'))).equals(expected));
  steps.push('trace');
} } };
const capture = { ...spec, captureScreenshot: true, captureTrace: true };
const result = await writeArtifacts(context, page, capture, url, messages, requests);
assert.deepEqual(steps, ['screenshot', 'trace']);
assert.equal(result.tracePath, path.join(dir, 'index.trace.zip'));

// Neither file should include events received while waiting for the filesystem.
const expectedMessages = bytes(messages);
const writing = writeArtifacts({}, {}, spec, url, messages, requests);
messages.push({ type: 'info', text: 'late' });
requests.push({ url: url + 'late' });
await writing;
assert.ok((await fs.readFile(result.consolePath)).equals(expectedMessages));
assert.ok((await fs.readFile(result.networkPath)).equals(expected));

await fs.mkdir(path.join(dir, 'fail.console.json'));
await assert.rejects(writeArtifacts({}, {}, spec, url + 'fail', messages, requests), { code: 'EISDIR' });
await assert.rejects(fs.access(path.join(dir, 'fail.network.json')), { code: 'ENOENT' });
"#,
    ])?;
    let output = Command::new("node")
        .arg(&runner.script)
        .arg(&runner.dir)
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[test]
fn rejected_trace_starts_leave_no_listeners_for_the_next_request() -> Result<()> {
    let (stdout, stderr) = mock_run(PLAYWRIGHT_SESSION_RUNNER, "")?;
    let payloads: Vec<serde_json::Value> = stdout
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    assert_eq!(payloads.len(), 4);
    for failure in &payloads[..3] {
        assert_eq!(failure["error"], "Error: trace rejected");
    }
    assert_eq!(payloads[3]["body"], "1,1");
    assert_eq!(stderr.matches("step stop").count(), 1);
    assert!(stderr.contains("listeners 0,0"), "{stderr}");
    Ok(())
}

#[test]
fn initialization_and_close_failures_release_every_acquired_browser() -> Result<()> {
    for source in [PLAYWRIGHT_INLINE_RUNNER, PLAYWRIGHT_SESSION_RUNNER] {
        for failure in ["newContext", "newPage", "context.close"] {
            let (_, stderr) = mock_run(source, failure)?;
            assert!(
                stderr.contains(&format!("Error: failed {failure}")),
                "{stderr}"
            );
            assert_eq!(stderr.matches("step browser.close").count(), 1, "{stderr}");
            assert_eq!(
                stderr.matches("step context.close").count(),
                usize::from(failure != "newContext"),
                "{stderr}"
            );
        }
    }
    let (_, stderr) = mock_run(PLAYWRIGHT_INLINE_RUNNER, "start")?;
    assert!(
        stderr.contains("step context.close\nstep browser.close"),
        "{stderr}"
    );
    Ok(())
}

#[test]
fn stderr_is_drained_while_running_and_bounded_even_when_it_stays_open() -> Result<()> {
    let runner = MaterializedRunner::write(&[r#"
import fs from 'node:fs';
setTimeout(() => process.exit(1), 8000);
process.stderr.write('discard me' + 'x'.repeat(1024 * 1024) + 'final diagnostic', () => {
  fs.closeSync(1);
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
});
"#])?;
    let mut session = PlaywrightSession::spawn_runner(config(), runner, "test")?;
    let started = Instant::now();
    let error = session.fetch(URL).unwrap_err().to_string();
    assert!(error.ends_with("final diagnostic"), "{error}");
    assert!(!error.contains("discard me"));
    assert!(error.len() <= 64 * 1024 + 128);
    drop(session);
    assert!(started.elapsed() < Duration::from_secs(5));
    Ok(())
}

#[test]
fn unread_input_does_not_keep_the_one_shot_writer_alive_on_drop() -> Result<()> {
    // Hold the read end open as a descendant could do after the runner exits.
    let mut child = SessionChild(
        Command::new("node")
            .args(["-e", "process.stdin.once('data', () => {process.stdin.pause(); process.stdout.write('ready')}); setTimeout(() => process.exit(), 8000)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?,
    );
    let writer = PipeWorker::write_spec(
        child.0.stdin.take().context("missing test pipe")?,
        format!("begin\n{}", "x".repeat(4 << 20)),
    )?;
    let mut marker = [0; 5];
    child
        .0
        .stdout
        .take()
        .context("missing test pipe")?
        .read_exact(&mut marker)?;
    assert_eq!(&marker, b"ready");
    let started = Instant::now();
    drop(writer);
    assert!(started.elapsed() < Duration::from_secs(5));
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn sending_the_initial_spec_to_a_broken_pipe_reaps_the_child() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let pid_path = dir.path().join("pid");
    let runner = MaterializedRunner::write(&[&format!(
        r#"
import fs from 'node:fs';
fs.writeFileSync({}, String(process.pid));
fs.closeSync(0);
setTimeout(() => process.exit(1), 8000);
"#,
        serde_json::to_string(&pid_path)?
    )])?;
    let runner_dir = runner.dir.clone();
    let result = PlaywrightSession::spawn_runner(config(), runner, &"x".repeat(4 << 20));
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("failed to send spec")
    );
    let pid = std::fs::read_to_string(pid_path)?;
    assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
    assert!(!runner_dir.exists());
    Ok(())
}
