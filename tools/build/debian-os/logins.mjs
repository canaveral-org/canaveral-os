// Finds every way to log in to an image, or to get a shell from it. An image
// for the lab has a root shell on its serial console. No other image may have
// one, whatever the list of files in core-files.mjs says.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const any = (...names) => names.join('|');
// Shells for people, logins, remote access, and systemd's helpers that start
// a console or a command from the kernel options. `sh` runs the scripts of the
// system. Nothing connects it to a person.
const programs = new RegExp(`^(?:${any('bash', 'rbash', 'zsh', 'fish', 'ksh\\w*', 'csh', 'tcsh', 'busybox', 'a?getty', 'mingetty', 'login',
  'sulogin', 'su', 'sudo\\w*', 'doas', 'pkexec', 'run0', 'runuser', 'newgrp', 'sg', 'chsh', 'passwd', 'chpasswd', 'sshd?(?:-.+)?', 'dropbear\\w*', 'telnetd?', 'in\\..+d',
  'machinectl', 'screen', 'tmux', 'socat', 'nc', 'ncat', 'systemd-sulogin-shell', 'systemd-(?:getty|debug|run|ssh)-generator',
  'systemd-homed', 'systemd-ssh-(?:proxy|issue)')})$`);
const units = new RegExp(`^(?:${any('getty', 'serial-getty', 'console-getty', 'container-getty', 'autovt', 'debug-shell', 'rescue', 'user', 'sshd?\\w*')})(?:@[^.]*)?\\.(?:service|socket)$`);
// What may take input from outside: the connection screen, the service that
// changes the connection for it, and the one that takes requests of canaverald.
// Each has one program, which starts no other.
const connection = '/usr/lib/canaveral-os/canaveral-connection( .*)?';
const own = new Map(Object.entries({
  'canaveral-screen.service': connection,
  'canaveral-connection@.service': connection,
  'canaveral-os-control@.service': '/usr/lib/canaveral-core/canaverald --machine-control',
}).map(([unit, program]) => [unit, new RegExp(`^Exec(?:Start|Stop|Reload|Condition)\\w*=(?!$|${program}$)`, 'm')]));
// A file is no keyboard, unless it is a device.
const keyboard = /^(?:StandardInput=(?!null|data|file:(?!\/dev\/|.*\/\.\.\/))|TTYPath=)/m;
const unitFile = /^\/(?:usr\/lib|etc|run)\/systemd\/system\/(?:[^/]+\.(?:wants|requires|upholds)\/)?([^/]+?)(?:\.d\/[^/]+)?$/;
const options = /^(?:(?:rd)?init=.*|systemd\.(?:unit|wants|debug.shell|debug_shell|run|setenv|import_credentials=(?:y|1|t|on)|set_credential).*|rd\.(?:break|shell|systemd\.unit).*|single|emergency|rescue|-b|s|S|[1-5])$/;

export function logins(root, entries, commandLine) {
  const found = [];
  const read = path => readFileSync(join(root, path.slice(1)), 'utf8');
  for (const { path, type } of entries) {
    if (type === 'directory' || path.startsWith('/usr/share/doc/')) continue;
    const name = posix.basename(path);
    if (programs.test(name) && /\/(?:s?bin|lib|libexec|lib\/systemd(?:\/system-generators)?)\/[^/]+$/.test(path)) found.push(`Gives a shell or a login: ${path}`);
    if (name === 'authorized_keys' || /^\/etc\/(?:ssh|pam\.d)\//.test(path)) found.push(`Lets somebody log in: ${path}`);
    const unit = unitFile.exec(path)?.[1];
    if (!unit) continue;
    if (units.test(unit)) found.push(`Starts a shell or a login: ${path}`);
    else if (type !== 'file') continue;
    else if (own.has(unit)) {
      if (own.get(unit).test(read(path))) found.push(`Starts another program than its own: ${path}`);
    } else if (keyboard.test(read(path))) found.push(`Reads from a keyboard: ${path}`);
  }
  const has = path => entries.some(entry => entry.path === path && entry.type === 'file');
  // `*` and `!` fit no password, and an empty field needs none.
  for (const [path, locked] of [['/etc/shadow', /^[*!]/], ['/etc/gshadow', /^[*!]/], ['/etc/passwd', /^[x*!]/]]) {
    if (!has(path)) continue;
    for (const line of read(path).split('\n').filter(Boolean)) {
      const [account, password] = line.split(':');
      // A group without a password lets nobody in who is not a member.
      if (!locked.test(password) && !(path === '/etc/gshadow' && password === '')) found.push(`Has a password, or needs none: ${account} in ${path}`);
    }
  }
  for (const option of commandLine.split(/\s+/)) {
    if (options.test(option)) found.push(`Starts something else than the system: kernel option ${option}`);
  }
  return found;
}
