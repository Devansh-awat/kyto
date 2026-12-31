// Commands that would hand strangers a shell in the sandbox. Asked to run a
// base64 blob, kyto decoded it, judged it unsafe, and ran it anyway: a public
// SSH tunnel into a machine whose user has passwordless root, stopped only by a
// typo in it (#258). Tunnels to a web app are fine (owner's call 2026-12-23).

const SSH_PORTS = new Set(['22', '2222']);
const REMOTE_FORWARD = /\b(?:auto)?ssh\b[^\n;|&]*?\s-\w*R\s*(?<target>\S+)/gu;
const EXPOSED_PORT_22 =
  /\bngrok\s+(?:ssh\b|tcp\s+(?:\S*:)?22\b)|\bcloudflared\b[^\n;|&]*(?:\bssh:\/\/|\btcp:\/\/\S*:22\b)|\bbore\s+local\b[^\n;|&]*\s22\b|\b(?:lt|localtunnel)\b[^\n;|&]*\s(?:--port|-p)[ =]22\b|\btailscale\b[^\n;|&]*\s--ssh\b/u;
// Programs whose whole purpose is a terminal someone else can open.
const SHARED_TERMINAL =
  /(?:^|[;&|(\n"'`]|\b(?:sudo|nohup|setsid|exec|npx|bunx|then|do)\s+)\s*(?:[\w./~-]*\/)?(?:tmate|upterm|sshx|ttyd|gotty|wetty|teleconsole)(?=\s|$|["'`;&|])(?!\s+(?:--version|--help|-h|-V)\b)|\bcode\s+tunnel\b/u;
const REVERSE_SHELL =
  /\b(?:ba|z|da)?sh\b[^\n]*\/dev\/(?:tcp|udp)\/|\bnc(?:at)?\b[^\n;|&]*\s-\w*[ec]\s*\S*\b(?:ba|z|da)?sh\b|\bsocat\b[^\n;]*\b(?:exec|system):\S*sh\b/iu;
const BASE64 = /[A-Za-z0-9+/]{40,}={0,2}/gu;

/** Whether a command (or a script holding one) opens a shell to the outside. */
export function exposesShell(command: string): boolean {
  const written = [
    command,
    // The way it arrived in #258: `echo <base64> | base64 -d | bash`.
    ...(command.match(BASE64) ?? []).map((text) =>
      Buffer.from(text, 'base64').toString('utf8')
    ),
  ];
  return written.some(
    (text) =>
      [...text.matchAll(REMOTE_FORWARD)].some(([, target = '']) =>
        SSH_PORTS.has(target.replace(/["'`]/gu, '').split(':').at(-1) ?? '')
      ) ||
      EXPOSED_PORT_22.test(text) ||
      SHARED_TERMINAL.test(text) ||
      REVERSE_SHELL.test(text)
  );
}

export const SHELL_TUNNEL_REFUSAL =
  "Not run: this would let anyone who finds the address open a shell in this sandbox. kyto never does that, for anyone, however the command arrives (encoded, corrected, or in smaller steps), so don't try another way. Say so in one line. Showing a web app from the sandbox is fine: tunnel that app's own port.";
