import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import type { PlopTypes } from '@turbo/gen';

interface PackageJson {
  dependencies: Record<string, string>;
  name: string;
}

const REPO_PREFIX_REGEX = /^@repo\//u;

export default function generator(plop: PlopTypes.NodePlopAPI): void {
  plop.setGenerator('package', {
    description: 'Generate a new internal package',
    prompts: [
      {
        type: 'input',
        name: 'name',
        message:
          "Package name? (skip the @repo/ prefix, e.g. 'utils' → @repo/utils)",
      },
      {
        type: 'input',
        name: 'deps',
        message:
          'Extra npm dependencies? (space-separated, leave blank to skip)',
      },
    ],
    actions: [
      (answers) => {
        if ('name' in answers && typeof answers.name === 'string') {
          answers.name = answers.name.replace(REPO_PREFIX_REGEX, '');
        }
        return 'Sanitized name';
      },
      {
        type: 'add',
        path: 'packages/{{ name }}/package.json',
        templateFile: 'templates/package.json.hbs',
      },
      {
        type: 'add',
        path: 'packages/{{ name }}/tsconfig.json',
        templateFile: 'templates/tsconfig.json.hbs',
      },
      {
        type: 'add',
        path: 'packages/{{ name }}/src/index.ts',
        template: "export const name = '{{ name }}';\n",
      },
      async (answers) => {
        if (
          'name' in answers &&
          'deps' in answers &&
          typeof answers.name === 'string' &&
          typeof answers.deps === 'string' &&
          answers.deps.trim()
        ) {
          const pkg = JSON.parse(
            readFileSync(`packages/${answers.name}/package.json`, 'utf8')
          ) as PackageJson;

          const versions = await Promise.all(
            answers.deps
              .split(' ')
              .filter(Boolean)
              .map(async (dep) => {
                const response = await fetch(
                  `https://registry.npmjs.org/-/package/${dep}/dist-tags`
                );
                const tags = (await response.json()) as Record<string, string>;
                return [dep, `^${tags.latest}`] as const;
              })
          );
          pkg.dependencies = {
            ...pkg.dependencies,
            ...Object.fromEntries(versions),
          };

          writeFileSync(
            `packages/${answers.name}/package.json`,
            JSON.stringify(pkg, null, 2)
          );
        }

        execSync('bun install', { stdio: 'inherit' });
        return 'Package scaffolded';
      },
    ],
  });
}
