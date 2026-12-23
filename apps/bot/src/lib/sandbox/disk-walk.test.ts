import { expect, test } from 'bun:test';
import { wholeDiskWalk } from './disk-walk';

test('a search from / is caught wherever it sits in the command (#374)', () => {
  for (const command of [
    `cd repo && grep -rni "fraud" . '/' 2>/dev/null | head`,
    'grep -rl needle /',
    'rg needle /',
    'find / -name "*.conf"',
    'find / -name x 2>/dev/null | head -5',
    'ls -laR /',
    'tree /',
  ]) {
    expect(wholeDiskWalk(command)).toBeDefined();
  }
});

test('everything else runs', () => {
  for (const command of [
    'grep -rn "/" src',
    'grep -r / src',
    'grep -rn needle /usr/share/fonts',
    'find . -path / -prune',
    'find / -maxdepth 2 -name bin',
    'find /home/user -name "*.ts"',
    "sed 's/a/b/' file | grep x",
    'ls /',
    'du -sh ~/repos',
    'echo a / b',
  ]) {
    expect(wholeDiskWalk(command)).toBeUndefined();
  }
});
