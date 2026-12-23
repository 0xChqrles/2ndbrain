#!/usr/bin/env python3
"""Live test of the Mac commands against the dev machine, from a real terminal. Takes about 40 s.
   devbox/mac/session.test.py <project folder listed in ~/.config/devbox/projects>
It opens `vps sh` sessions only, and ends the ones it opened."""
import fcntl, os, pty, re, struct, subprocess, sys, termios, threading, time, signal

project = os.path.realpath(sys.argv[1])
conf = dict(l.split('=', 1) for l in open(os.path.expanduser('~/.config/devbox/config')).read().split('\n') if '=' in l)
HOST, KEY = conf['DEVBOX_HOST'], conf['DEVBOX_KEY']
remote = lambda c: subprocess.run(['ssh', '-o', 'BatchMode=yes', '-i', KEY, HOST, c], capture_output=True, text=True, timeout=30).stdout.strip()
names = lambda: {l.split('\t')[0]: l.split('\t')[1] for l in remote('devbox-session list').split('\n') if l}
failed = 0

def until(f, s=15):
    end = time.time() + s
    while time.time() < end:
        if f(): return True
        time.sleep(.3)
    return False

def check(what, ok):
    global failed
    failed += not ok
    print('ok  ' if ok else 'FAIL', what, flush=True)

class Term:
    def __init__(self):
        self.buf = bytearray(); self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(project); os.environ['TERM'] = 'xterm-256color'; os.execvp('zsh', ['zsh', '-i'])
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', 45, 140, 0, 0))
        threading.Thread(target=self._read, daemon=True).start()
        for _ in range(40):  # the shell drops what is typed before it is ready
            self.type("print rea''dy"); time.sleep(.5)
            if b'ready\r\n' in self.buf: break
    def _read(self):
        while True:
            try: self.buf += os.read(self.fd, 65536)
            except OSError: return
    def type(self, s): os.write(self.fd, s.encode() + b'\r')
    def drop(self, session):  # cut this terminal's connection only
        tty = subprocess.run(['ps', '-axo', 'pid=,ppid=,command='], capture_output=True, text=True).stdout
        for l in tty.split('\n'):
            m = re.match(r'\s*(\d+)\s+(\d+)\s+(ssh .*devbox-session open.*)', l)
            if m and int(m[2]) == self.pid: os.kill(int(m[1]), signal.SIGTERM); return True  # ssh then exits 255, as when the network goes
        return False

before = names(); t = Term(); mine = lambda: [n for n in names() if n not in before]
t.type('vps sh')
check('a session opens', until(lambda: len(mine()) == 1))
name = mine()[0]
t.type('cd / ; MARK=still-here'); time.sleep(1)
check('its connection is cut', t.drop(name))
check('the terminal says so', until(lambda: b'reconnecting' in t.buf))
until(lambda: names().get(name) == 'open somewhere'); n = len(t.buf)
t.type('echo "<$MARK>"')
check('it is back in the same session', until(lambda: b'<still-here>' in t.buf[n:]) and mine() == [name])
# End it while the terminal cannot reconnect: the command must not run a second time.
remote(f'(sleep 1; tmux -L devbox kill-session -t "={name}") >/dev/null 2>&1 &'); t.drop(name)
time.sleep(4)
check('an ended session is not started again', until(lambda: mine() == []) and not mine())
n = len(t.buf); t.type("print ba''ck-on-mac $(uname)")
check('the shell is back on the Mac', until(lambda: b'back-on-mac Darwin' in t.buf[n:]))
out = subprocess.run(['zsh', '-ic', f'cd {project!r}; claude --version; here claude --version; cd ~; claude --version'], capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
check('claude in a script: ' + ' | '.join(out.split('\n')[-4:-1]), out.count('(Claude Code)') == 3)
odd = subprocess.run(['zsh', '-ic', f'''cd {project!r}; source ~/.config/devbox/devbox.zsh; _devbox_cli printf '[%s]' "a b" "it's" '$HOME' '' '"q"' '''], capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
check('arguments arrive unchanged: ' + odd[-40:], odd.endswith('''[a b][it's][$HOME][]["q"]'''))
t.type('exit'); sys.exit(1 if failed else 0)
