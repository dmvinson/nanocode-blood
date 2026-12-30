"""Linux process simulations. Replay one trace with python3 scripts/cli-dst.py SEED.

Seeds 0–21 are fixed regressions. Later seeds sample crash boundaries and lost
responses on alternating stores. Board contention is a live integration check:
the scheduler may choose either owner, but exactly one must hold the lease.
"""
import json
import os
import random
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

binary = Path(os.getenv('NANOCODE_BIN', 'dist/nanocode')).resolve()
if not __debug__:
    raise RuntimeError('CLI simulations require Python assertions')


def answer(text='answer'):
    return dict(content=[dict(type='text', text=text)], stop_reason='end_turn',
                choices=[dict(message=dict(content=text), finish_reason='stop')],
                output=[dict(type='message', content=[dict(type='output_text', text=text)])],
                candidates=[dict(content=dict(parts=[dict(text=text)]))])


def tool(name, **args):
    return dict(content=[dict(type='tool_use', id='call1', name=name, input=args)], stop_reason='tool_use')


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        calls.append((self.path, self.headers, body))
        try:
            assert script, f'unexpected request #{len(calls)} to {self.path}'
            action = script.pop(0)
            response = action() if callable(action) else action
        except Exception as error:
            errors.append(error)
            response = answer()
        if response is None:  # Model request accepted, process killed before delivery.
            return
        data = json.dumps(response).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def run(*args, ok=True, crash=False, prefix=(), **env):
    result = subprocess.run([*prefix, binary, *args], cwd=home, capture_output=True, text=True, start_new_session=True,
                            env=dict(HOME=str(home), PATH='/usr/bin:/bin', NANOCODE_BASE_URL=url,
                                     NANOCODE_STORE=store, NANOCODE_DB=str(db), **env), timeout=60)
    if errors:
        raise errors[0]
    expected = -signal.SIGKILL if crash else (0 if ok else 1)
    assert result.returncode == expected, (args, result.returncode, result.stderr)
    return result.stdout + result.stderr


def turn(*args, responses=None, **env):
    script.extend([answer()] if responses is None else responses)
    out = run('exec', *args, **env)
    assert not script and out.strip() == 'answer', out[:200]
    return calls[-1]


def routing():
    for provider, model, path in [('claude', 'gpt-6.2-sol', '/responses'),
                                  ('codex', 'claude-opus-4-6', '/v1/messages'),
                                  ('antigravity', 'gemini-4-neon', '/models/gemini-4-neon:')]:
        actual, _, _ = turn('--provider', provider, '--model', model, 'hello')
        assert actual.startswith(path), (provider, model, actual, path)
        db.unlink()


def credentials():
    for provider in ['anthropic', 'codex']:
        assert '(unset)' in run('auth', 'status', '--provider', provider)
        assert 'MISS' in run('auth', 'check', '--provider', provider, ok=False)
    (home / '.claude').mkdir()
    (home / '.codex').mkdir()
    claude = home / '.claude/.credentials.json'
    claude.write_text(json.dumps({'claudeAiOauth': {'accessToken': 'tok-claude-xyz'}}))
    (home / '.codex/auth.json').write_text(json.dumps({'tokens': {'access_token': 'tok-codex-99', 'account_id': 'acct-42'}}))
    for sub in ['status', 'check']:
        out = run('auth', sub, ANTHROPIC_API_KEY='sk-ant-api03-super-secret-value-12345')
        assert 'redacted' in out and not any(x in out for x in ['sk-ant', 'super-secret', '12345', 'tok-', 'acct-42'])
    _, headers, _ = turn('one')
    assert headers['Authorization'] == 'Bearer tok-claude-xyz'
    _, headers, _ = turn('two', ANTHROPIC_API_KEY='env-wins')
    assert headers['x-api-key'] == 'env-wins' and not headers['Authorization']
    db.unlink()
    _, headers, _ = turn('--provider', 'codex', '--model', 'gpt-6.2-sol', 'three')
    assert headers['Authorization'] == 'Bearer tok-codex-99' and headers['ChatGPT-Account-Id'] == 'acct-42'
    assert b'tok-codex' not in db.read_bytes()
    (home / '.codex/auth.json').write_text(json.dumps({'access_token': 'flat', 'tokens': {'account_id': 'other'}}))
    _, headers, _ = turn('four')
    assert headers['Authorization'] == 'Bearer flat' and not headers['ChatGPT-Account-Id']
    assert 'canary' not in run('auth', 'status', OPENAI_BASE_URL='https://example.invalid/?key=canary')
    claude.write_text(json.dumps({'claudeAiOauth': 0, 'unrelated': {'accessToken': 'decoy'}}))
    assert 'MISS' in run('auth', 'check', '--provider', 'anthropic', ok=False)


def gates():
    with closing(sqlite3.connect(db)) as conn:
        return [row[0] for row in conn.execute('SELECT kind FROM mws_gate ORDER BY seq')]


def effects():
    expected = []
    target = home / 'note'
    for name, args, value in [('Write', dict(file_path='note', content='alpha'), 'alpha'),
                              ('Read', dict(file_path='note'), 'alpha'),
                              ('Edit', dict(file_path='note', old_string='alpha', new_string='beta'), 'beta'),
                              ('Bash', dict(command='printf X >>note'), 'betaX'),
                              ('threads_read', dict(seq=1), 'betaX'),
                              ('threads_search', dict(query='alpha'), 'betaX')]:
        if name in ['Write', 'Edit', 'Bash']:
            expected.append('Effect')

        def observed():
            assert gates() == expected, (name, gates(), expected)
            assert target.read_text() == value
            result = calls[-1][2]['messages'][-1]['content'][0]
            assert result['type'] == 'tool_result' and not result.get('is_error'), name
            if name == 'Read':
                assert result['content'] == 'alpha'
            if name == 'threads_search':
                assert 'seq=1 [Effect]' in result['content']
            if name == 'threads_read':
                assert json.loads(result['content'])['tool_calls'][0]['name'] == 'Write'
                assert 'cli_history' not in result['content']
            return answer()

        turn('use', name, responses=[tool(name, **args), observed])
        names = sorted(t['name'] for t in calls[-2][2]['tools'])
        assert names == ['Bash', 'Edit', 'Read', 'Write', 'threads_read', 'threads_search']
        expected.append('Reply')
        assert gates() == expected


def restart():
    first, _, _ = turn('--provider', 'claude', '--model', 'gpt-6.2-sol', 'prior', OPENAI_API_KEY='only-openai')
    path, headers, body = turn('later', ANTHROPIC_API_KEY='wrong', OPENAI_API_KEY='only-openai')
    assert path == first == '/responses' and body['model'] == 'gpt-6.2-sol', (path, body.get('model'))
    assert headers['Authorization'] == 'Bearer only-openai' and not headers['x-api-key']
    history = json.dumps(body['input'])
    assert history.index('prior') < history.index('answer') < history.index('later')


def fence():
    conn = sqlite3.connect(db, check_same_thread=False)

    def intervene():
        if seed == 5:
            conn.execute('BEGIN IMMEDIATE')
        else:
            conn.execute('UPDATE mws_root SET epoch=99')
            conn.commit()
        return tool('Write', file_path='forbidden', content='bad')

    script.append(intervene)
    try:
        out = run('exec', 'attempt', ok=False)
        assert ('Busy' if seed == 5 else 'stored=99') in out, out
        assert not (home / 'forbidden').exists() and len(calls) == 1 and gates() == []
        if seed == 6:
            assert conn.execute('SELECT epoch FROM mws_root').fetchone() == (99,)
    finally:
        conn.close()


def interrupt(*args):
    started = threading.Event()

    def drop():
        assert started.wait(10)
        child.kill()

    script.append(drop)
    with subprocess.Popen([binary, *args, '--db', db, '--store', store, '--base-url', url],
                          cwd=home, env={'HOME': str(home), 'PATH': '/usr/bin:/bin'}, start_new_session=True) as child:
        started.set()
        assert child.wait(timeout=20) == -signal.SIGKILL


def crash_recovery():
    if seed in (9, 10):
        # 43 read/write pairs cross the first 128-gate keyframe.
        run('bench', '--mode', store, '--turns', '43', '--db', 'sqlite')
        if store == 'glog':
            (home / 'sqlite.glog').rename(db)
            frames = db.read_bytes()
            checkpoint = frames.index(b'GLOG\x02')
            damaged = bytearray(frames)
            damaged[checkpoint + 8] ^= 1
            db.write_bytes(damaged)
            run('resume', ok=False)
            assert db.read_bytes() == damaged
            db.write_bytes(frames)
        else:
            with closing(sqlite3.connect(db)) as conn:
                assert conn.execute('SELECT seq FROM checkpoints').fetchone() == (128,)
    # The tool and CLI share a fresh process group. Kill only that group at
    # the exact boundary before or after the append, without a timing race.
    rng = random.Random(seed)
    after = seed not in (11, 12) if seed < len(plans) else rng.choice([True, False])
    drops = 0 if seed < len(plans) else rng.randint(1, 3)
    print(f'  append={after}, lost resume responses={drops}', flush=True)
    command = 'printf X >>marker; kill -KILL 0' if after else 'kill -KILL 0; printf X >>marker'
    script.append(tool('Bash', command=command))
    run('exec', 'interrupted', crash=True)
    marker = home / 'marker'
    assert marker.exists() == after
    assert 'resume' in run('exec', 'premature', ok=False)
    for _ in range(drops):
        interrupt('resume')
        assert (marker.read_text() if marker.exists() else '') == ('X' if after else '')
        if store == 'sqlite':
            assert gates() == ['Effect', 'AtRisk']
    script.append(answer())
    assert run('resume').strip() == 'answer'
    messages = calls[-1][2]['messages']
    assert messages[:-3] == calls[0][2]['messages'][:-1]
    assert len(messages) == (347 if seed in (9, 10) else 3)
    for offset in range(0, len(messages) - 3, 4):
        write = offset >= 43 * 4
        index = offset // 4 % 43
        action = 'write' if write else 'read'
        ident = 'w1' if write else 'r1'
        args = dict(file_path='out.txt', content='ok') if write else dict(file_path='a.txt')
        output = 'wrote 2 bytes to out.txt' if write else f'file contents {index}'
        assert messages[offset:offset + 4] == [
            dict(role='user', content=[dict(type='text', text=f'{action} turn {index}')]),
            dict(role='assistant', content=[dict(type='tool_use', id=ident, name=action.title(), input=args)]),
            dict(role='user', content=[dict(type='tool_result', tool_use_id=ident, content=output)]),
            dict(role='assistant', content=[dict(type='text', text='ok')]),
        ], offset
    assert all(body['messages'] == messages for _, _, body in calls[1:])
    prompt, request, result = [m['content'][0] for m in messages[-3:]]
    assert prompt['text'] == 'interrupted'
    assert request['type'] == 'tool_use' and request['input']['command'] == command
    assert result['tool_use_id'] == request['id'] == 'call1' and 'outcome unknown' in result['content']
    assert run('resume').strip() == 'answer' and len(calls) == 2 + drops
    assert (marker.read_text() if marker.exists() else '') == ('X' if after else '')


def read_recovery():
    (home / 'note').write_text('readable')
    for index in range(4):
        read = tool('Read', file_path='note')
        read['content'][0]['id'] = f'r{index}'
        script.append(read)
    interrupt('exec', 'survey')
    if store == 'sqlite':
        assert gates() == ['AtRisk']
    script.append(answer())
    assert run('resume').strip() == 'answer' and not script
    messages = calls[-1][2]['messages']
    assert len(messages) == 9
    for index in range(4):
        request, result = [m['content'][0] for m in messages[1 + index * 2:3 + index * 2]]
        assert request['id'] == result['tool_use_id'] == f'r{index}'
        assert ('readable' if index < 3 else 'outcome unknown') in result['content']


def compaction():
    (home / 'large').write_text('y' * 1_000_000)
    turn('first')
    script.extend([tool('Read', file_path='large'), answer('summary')])
    interrupt('exec', 'second')
    assert gates() == ['Reply', 'Compaction']
    with closing(sqlite3.connect(db)) as conn:
        # Restore the durable prefix between the gate and checkpoint commits.
        assert conn.execute('DELETE FROM checkpoints WHERE seq=2').rowcount == 1
        conn.commit()
    script.append(answer('resumed'))
    assert run('resume').strip() == 'resumed'
    messages = calls[-1][2]['messages']
    assert messages == calls[-2][2]['messages']
    assert messages[-2]['content'][0]['id'] == messages[-1]['content'][0]['tool_use_id'] == 'call1'


def corruption():
    turn('first')
    prefix = db.read_bytes()
    script.append(answer('second reply'))
    assert run('exec', 'second').strip() == 'second reply'
    frames = db.read_bytes()
    for offset in [0, 8, len(prefix) - 1, len(prefix) + 8, len(frames) - 1]:
        damaged = bytearray(frames)
        damaged[offset] ^= 1
        db.write_bytes(damaged)
        run('resume', ok=False)
        assert db.read_bytes() == damaged
    for length in [1, 5, 11, 35, len(frames) - len(prefix) - 1]:
        db.write_bytes(frames[:len(prefix) + length])
        assert run('resume').strip() == 'answer' and db.read_bytes() == prefix
    assert turn('second')[2]['messages'] == calls[1][2]['messages']
    db.write_bytes(frames)
    assert run('resume').strip() == 'second reply'
    history = turn('third')[2]['messages']
    assert [m['content'][0]['text'] for m in history] == ['first', 'answer', 'second', 'second reply', 'third']


def short_write():
    script.append(tool('Write', file_path='forbidden', content='bad'))
    # Ignore SIGXFSZ so the syscall returns EFBIG to the production writer.
    run('exec', 'attempt', prefix=['sh', '-c', 'trap "" XFSZ; exec prlimit --fsize=100:100 -- "$@"', 'limit'], ok=False)
    assert not (home / 'forbidden').exists() and len(calls) == 1
    run('resume')
    assert db.stat().st_size == 0


def competing_writer():
    def intervene():
        if store == 'sqlite':
            turn('winner')
        else:
            assert 'failed to open glog' in run('exec', 'second', ok=False)
        return tool('Write', file_path='marker', content='first')

    script.append(intervene)
    if store == 'sqlite':
        run('exec', 'loser', ok=False)
        assert gates() == ['Reply'] and not (home / 'marker').exists()
    else:
        turn('first')
        assert (home / 'marker').read_text() == 'first'


def spill():
    limit = 2 ** 21
    turn('boundary')
    with closing(sqlite3.connect(db)) as conn:
        overhead = conn.execute('SELECT body_len FROM mws_gate').fetchone()[0] - len('answer')
    db.unlink()
    for size in [limit - 1, limit, limit + 1, 2 * limit]:
        text = random.Random(seed + size).randbytes(size // 2).hex()[:size - overhead]
        script.append(dict(content=[dict(type='text', text=text)], stop_reason='end_turn'))
        assert run('exec', 'boundary') == text + '\n'
        with closing(sqlite3.connect(db)) as conn:
            length, spilled, inline = conn.execute('SELECT body_len, spilled, body FROM mws_gate').fetchone()
            parts = conn.execute('SELECT chunk FROM mws_spill ORDER BY part').fetchall()
        assert length == size and spilled == (size > limit), (size, length, spilled)
        assert [len(p[0]) for p in parts] == ([limit, size - limit] if spilled else [])
        raw = inline + b''.join(p[0] for p in parts)
        assert len(raw) == size and json.loads(raw)['text'] == text
        assert run('resume') == text + '\n'
        if spilled:
            with closing(sqlite3.connect(db)) as conn:
                conn.execute('DELETE FROM mws_spill WHERE part=1')
                conn.commit()
            assert 'failed to load' in run('resume', ok=False)
        db.unlink()


def board():
    run('board', 'post', '--id', 'job', '--label', 'eng')
    workers = [subprocess.Popen([binary, 'board', 'claim', '--owner', owner, '--db', db],
                                cwd=home, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={'HOME': str(home)})
               for owner in ['A', 'B']]
    winners = []
    for worker in workers:
        stdout, stderr = worker.communicate(timeout=20)
        assert worker.returncode in (0, 1), stderr
        if worker.returncode == 0:
            winners.append(stdout.decode())
    assert len(winners) == 1 and run('board', 'list') == winners[0]
    assert 'label=eng' in winners[0] and 'epoch=1' in winners[0]


plans = [(routing, 'sqlite'), (credentials, 'sqlite'), (effects, 'sqlite'),
         (restart, 'sqlite'), (restart, 'glog'), (fence, 'sqlite'), (fence, 'sqlite'),
         (crash_recovery, 'sqlite'), (crash_recovery, 'glog'),
         (crash_recovery, 'sqlite'), (crash_recovery, 'glog'),
         (crash_recovery, 'sqlite'), (crash_recovery, 'glog'),
         (corruption, 'glog'), (short_write, 'glog'), (competing_writer, 'sqlite'),
         (competing_writer, 'glog'), (spill, 'sqlite'), (board, 'sqlite'),
         (read_recovery, 'sqlite'), (read_recovery, 'glog'), (compaction, 'sqlite')]
with ThreadingHTTPServer(('127.0.0.1', 0), Model) as server:
    url = f'http://127.0.0.1:{server.server_port}'
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for seed in (list(map(int, sys.argv[1:])) or range(len(plans) + 8)):
        scenario, store = plans[seed] if seed < len(plans) else (crash_recovery, ['sqlite', 'glog'][seed % 2])
        print(f'CLI seed={seed} {scenario.__name__} {store}', flush=True)
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            db = home / store
            calls, script, errors = [], [], []
            scenario()
            assert not errors and not script
    server.shutdown()
