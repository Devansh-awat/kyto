// A stray '/' among grep's paths searched the entire sandbox for a minute,
// answered nothing the first half of the command hadn't, and then woke the
// thread about itself (#374).

const SEGMENTS = /&&|\|\||[;|\n]/u;
const WORDS = /"[^"]*"|'[^']*'|\S+/gu;
const RECURSIVE_FLAG = /^-[a-zA-Z]*[rR]/u;
const MAX_SHOWN = 120;

const bare = (word: string): string =>
  word.replace(/^(?<quote>["'])(?<word>.*)\1$/u, '$2');

/** `/` itself, or `/*`: not a folder under it. */
const isRoot = (word: string): boolean =>
  bare(word) === '/' || bare(word) === '/*';

/**
 * The part of a command that recursively searches from `/`, if any. `find` is
 * let through when it bounds itself (`-maxdepth`, `-xdev`) or prunes: that is
 * someone who meant the whole disk.
 */
export function wholeDiskWalk(command: string): string | undefined {
  for (const segment of command.split(SEGMENTS)) {
    const words = segment.trim().match(WORDS) ?? [];
    const start = words.findIndex(
      (word) => !(word.includes('=') || word === 'sudo' || word === 'time')
    );
    const [name = '', ...rest] = words.slice(start);
    const walks =
      (name === 'find' &&
        !/-maxdepth|-xdev|-mount|-prune/u.test(segment) &&
        // Its paths come first; a later `/` is an argument of an expression.
        rest.some(
          (word, index) =>
            isRoot(word) &&
            rest.slice(0, index).every((path) => !path.startsWith('-'))
        )) ||
      (name === 'rg' && rest.slice(1).some(isRoot)) ||
      ((name === 'grep' || name === 'egrep' || name === 'fgrep') &&
        rest.some((word) => RECURSIVE_FLAG.test(word)) &&
        rest
          .filter((word) => !word.startsWith('-'))
          .slice(1)
          .some(isRoot)) ||
      (name === 'tree' && rest.some(isRoot)) ||
      (name === 'ls' &&
        rest.some((word) => /^-[a-zA-Z]*R/u.test(word)) &&
        rest.some(isRoot));
    if (walks) {
      return segment.trim().slice(0, MAX_SHOWN);
    }
  }
}
