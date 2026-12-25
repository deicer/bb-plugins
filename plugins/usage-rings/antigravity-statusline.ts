import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { defaultAgyCandidates } from "./antigravity-usage.ts";
import type { Usage } from "./contract.ts";

const run = promisify(execFile);
const bucket = z.object({
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.iso.datetime({ offset: true }).nullish(),
  disabled: z.boolean().optional(),
});
const envelopeSchema = z.object({
  buckets: z.record(z.string(), z.unknown()).optional(),
  email: z.string().nullable().optional(),
  plan_tier: z.string().nullable().optional(),
});
const windows = [
  ["gemini-5h", "Gemini Models", "Five-hour limit"],
  ["gemini-weekly", "Gemini Models", "Weekly limit"],
  ["3p-5h", "Claude and GPT models", "Five-hour limit"],
  ["3p-weekly", "Claude and GPT models", "Weekly limit"],
] as const;

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function parseStatusLineQuota(input: unknown, observedAt: number): Usage {
  const parsed = z.record(z.string(), z.unknown()).safeParse(input);
  const raw = parsed.success ? parsed.data : {};
  const isEnvelope = "buckets" in raw || "email" in raw || "plan_tier" in raw;
  const envelope = isEnvelope ? envelopeSchema.safeParse(raw) : null;
  const quota = envelope?.success ? (envelope.data.buckets ?? {}) : raw;
  const accountEmail = envelope?.success ? cleanOptionalText(envelope.data.email) : null;
  const planLabel = envelope?.success ? cleanOptionalText(envelope.data.plan_tier) : null;
  const reported = windows.flatMap(([id, group, label]) => {
    const result = bucket.safeParse(quota[id]);
    if (!result.success || result.data.disabled) return [];
    const { remaining_fraction: remaining, reset_time: resetsAt } = result.data;
    return [{ group, label, usedPercent: Number(((1 - remaining) * 100).toFixed(4)), resetsAt: resetsAt ?? null }];
  });
  if (!reported.length) {
    if (planLabel || accountEmail) {
      return { status: "ok", windows: [], accountEmail, planLabel, statusLineObservedAt: observedAt };
    }
    return { status: "error", message: "Antigravity CLI не передал лимиты в statusLine." };
  }
  return { status: "ok", windows: reported, accountEmail, planLabel, statusLineObservedAt: observedAt };
}

// POSIX PTY via the standard library. The snapshot contains only documented quota and account metadata fields.
const probe = String.raw`
import json, fcntl, os, pty, select, shlex, shutil, signal, struct, sys, tempfile, termios, time
from pathlib import Path

capture = '''
import json, os, sys
from pathlib import Path
data = json.loads(sys.stdin.buffer.read(1048576))
quota = data.get('quota') or {}
fields = ('remaining_fraction', 'reset_time', 'disabled')
buckets = {k: {f: quota[k][f] for f in fields if f in quota[k]}
           for k in ('gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly')
           if isinstance(quota.get(k), dict) and 'remaining_fraction' in quota[k]
           and not quota[k].get('disabled')}
email = data.get('email') if isinstance(data.get('email'), str) and data.get('email').strip() else None
plan_tier = data.get('plan_tier') if isinstance(data.get('plan_tier'), str) and data.get('plan_tier').strip() else None
if buckets or email or plan_tier:
    payload = {'buckets': buckets, 'email': email, 'plan_tier': plan_tier}
    target = Path(sys.argv[1])
    part = target.with_name(str(os.getpid()))
    part.write_text(json.dumps(payload))
    part.replace(target)
'''
agy = next((path for cmd in sys.argv[1:] if (path := shutil.which(cmd))), None)
if not agy:
    sys.exit(2)
agy = os.path.abspath(agy)

cancelled = False
def cancel(_signal, _frame):
    global cancelled
    cancelled = True

signal.signal(signal.SIGTERM, cancel)
with tempfile.TemporaryDirectory(prefix='bb-agy-statusline-') as name:
    directory = Path(name)
    snapshot = directory / 'quota.json'
    settings = {'statusLine': {'type': 'command', 'enabled': True,
                'command': shlex.join([sys.executable, '-c', capture, str(snapshot)])}}
    pid, tty = pty.fork()
    if pid == 0:
        os.chdir(directory)
        env = dict(os.environ, TERM='xterm-256color', AGY_CLI_DISABLE_AUTO_UPDATE='true')
        os.execve(agy, [agy, '--settings', json.dumps(settings), '--log-file', str(directory / 'agy.log')], env)

    def stop(sig):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            pass

    result = None
    try:
        fcntl.ioctl(tty, termios.TIOCSWINSZ, struct.pack('HHHH', 32, 110, 0, 0))
        deadline = time.monotonic() + 10
        first_buckets = None
        first_account = None
        while not cancelled and time.monotonic() < deadline:
            if snapshot.exists():
                try:
                    parsed = json.loads(snapshot.read_text())
                except Exception:
                    parsed = None
                if isinstance(parsed, dict) and parsed.get('buckets'):
                    first_buckets = first_buckets or time.monotonic()
                    if time.monotonic() - first_buckets >= 0.5:
                        break
                elif isinstance(parsed, dict) and (parsed.get('email') or parsed.get('plan_tier')):
                    first_account = first_account or time.monotonic()
                    if time.monotonic() - first_account >= 3.0:
                        break
            if select.select([tty], [], [], 0.1)[0]:
                try:
                    if not os.read(tty, 32768):
                        break
                except OSError:
                    break
        if snapshot.exists():
            result = snapshot.read_text()
    finally:
        stop(signal.SIGTERM)
        os.close(tty)
        for _ in range(5):
            if os.waitpid(pid, os.WNOHANG)[0]:
                break
            time.sleep(0.1)
        else:
            stop(signal.SIGKILL)
    if result and not cancelled:
        print(result)
`;

export async function readAntigravityStatusLine(
  signal?: AbortSignal,
  options?: { preferredCommands?: readonly string[] },
): Promise<Usage> {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { status: "error", message: "Источник statusLine доступен на macOS и Linux." };
  }
  try {
    const { stdout } = await run(
      "python3",
      ["-c", probe, ...defaultAgyCandidates(options?.preferredCommands)],
      { signal, timeout: 14_000, maxBuffer: 128 * 1024 },
    );
    return parseStatusLineQuota(stdout.trim() ? JSON.parse(stdout) : null, Date.now());
  } catch (error) {
    signal?.throwIfAborted();
    const code = (error as { code?: string | number }).code;
    if (code === "ENOENT") return { status: "error", message: "Для источника statusLine нужен Python 3." };
    if (code === 2) return { status: "not_installed", message: "Antigravity CLI (agy) не найден на этом компьютере." };
    return { status: "error", message: "Не удалось прочитать statusLine Antigravity CLI." };
  }
}
