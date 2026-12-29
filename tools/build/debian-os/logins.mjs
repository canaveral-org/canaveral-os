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
// What may take input from outside: the connection screen, the services that
// change the connection for it and for an operator, the one that takes requests
// of canaverald, and the one that passes on those of an operator while the
// cluster is down.
// Each has one program, which starts no other.
const connection = '/usr/lib/canaveral-os/canaveral-connection( [^;]*)?';
const own = new Map(Object.entries({
  'canaveral-screen.service': connection,
  'canaveral-connection@.service': connection,
  'canaveral-network@.service': connection,
  'canaveral-os-control@.service': '/usr/lib/canaveral-core/canaverald --machine-control',
  'canaveral-os-direct.service': '/usr/lib/canaveral-core/canaverald --machine-direct',
}).map(([unit, program]) => [unit, new RegExp(`^(?:${program})?$`)]));
// Settings that count for many services, also for those four.
const shared = /^(?:service|.*-\.service)$/;
const unitFile = /^\/(?:usr\/(?:local\/)?lib|etc|run)\/systemd\/system(?:\.(?:control|attached))?\/(?:[^/]+\.(?:wants|requires|upholds)\/)?([^/]+?)(?:\.d\/[^/]+)?$/;
const managerFile = /^\/(?:usr\/(?:local\/)?lib|etc|run)\/systemd\/system\.conf(?:\.d\/[^/]+)?$/;

// A line that ends in a backslash goes on in the next one, but systemd drops
// comments before that. There may be spaces around the first =.
const settings = text => text.replace(/^\s*[#;].*\n?/gm, '').replace(/\\\n/g, ' ').split('\n').map(line => /^\s*([^\s=#;]+)\s*=\s*(.*?)\s*$/.exec(line))
  .filter(Boolean).map(([, name, value]) => ({ name, value }));
const starts = ({ name }) => /^Exec(?:Start|Stop|Reload|Condition)/.test(name);
// A file is no keyboard, unless it is a device.
const keyboard = ({ name, value }) => (name === 'TTYPath' && value) ||
  (name === 'StandardInput' && !/^(?:|null|data|file:(?!\/dev\/|.*\/\.\.\/).*)$/.test(value)) ||
  (name.startsWith('Exec') && /<[>&]?\s*["']?\/dev\/(?!null\b)/.test(value));

const no = '=(?:no|n|0|false|f|off)$';
// systemd reads - as _ in the names of these.
const options = new RegExp(`^(?:(?:rd)?init=|(?:rd\\.)?systemd\\.(?:${any('unit', 'wants', 'debug_shell', 'crash_shell', 'confirm_spawn', 'run', 'setenv', 'set_credential',
  `import_credentials(?!${no})`)})|rd\\.(?:break|shell|emergency|rescue)|e?kgdboc|kgdbwait|kdb|(?:single|emergency|rescue|_b|s|S|[1-5])$)`);
const credentials = new RegExp(`^systemd\\.import_credentials${no}`);

export const filesIn = root => path => readFileSync(join(root, path.slice(1)), 'utf8');

/// Looks at the files of one part of an image: the system, early boot or a pack.
/// `read` gives the text of a file. Only the system has a kernel command line.
export function logins(entries, read, commandLine) {
  const found = [];
  for (const { path, type, executable } of entries) {
    if (type === 'directory' || path.startsWith('/usr/share/doc/')) continue;
    if ((executable || type === 'symlink') && programs.test(posix.basename(path))) found.push(`Gives a shell or a login: ${path}`);
    if (posix.basename(path) === 'authorized_keys' || /^\/etc\/(?:ssh|pam\.d)\//.test(path)) found.push(`Lets somebody log in: ${path}`);
    if (managerFile.test(path) && type === 'file' && settings(read(path)).some(({ name, value }) => name === 'CrashShell' && !/^(?:no|n|0|false|f|off|)$/i.test(value))) {
      found.push(`Gives a shell after a crash: ${path}`);
    }
    const unit = unitFile.exec(path)?.[1];
    if (!unit) continue;
    if (units.test(unit)) found.push(`Starts a shell or a login: ${path}`);
    else if (type !== 'file') continue;
    else if (own.has(unit)) {
      if (settings(read(path)).some(one => starts(one) && !own.get(unit).test(one.value))) found.push(`Starts another program than its own: ${path}`);
    } else {
      const lines = settings(read(path));
      if (lines.some(keyboard)) found.push(`Reads from a keyboard: ${path}`);
      if (shared.test(unit) && lines.some(starts)) found.push(`Starts a program in many services: ${path}`);
    }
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
  if (commandLine === undefined) return found;
  const given = commandLine.split(/\s+/).map(option => {
    const [name, ...value] = option.replaceAll('"', '').split('=');
    return [name.replaceAll('-', '_'), ...value].join('=');
  });
  for (const option of given.filter(option => options.test(option))) found.push(`Starts something else than the system: kernel option ${option}`);
  // Otherwise files on the boot partition can bring accounts and services.
  if (!given.some(option => credentials.test(option))) found.push('Takes settings from the boot partition: no kernel option systemd.import_credentials=no');
  return found;
}
