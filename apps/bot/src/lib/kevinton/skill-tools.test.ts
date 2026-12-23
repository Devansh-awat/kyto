import { beforeEach, expect, mock, test } from 'bun:test';
import * as realJudge from '@/lib/judge';
import * as realSkills from '@/lib/skills';

let scores: Record<string, number> | undefined;
const saved: { body: string; name: string; source?: string }[] = [];
const catalog: Record<string, realSkills.Skill> = {};

mock.module('@/lib/judge', () => ({
  ...realJudge,
  judge: () =>
    Promise.resolve(scores ? { by: 'test', scores } : { refused: 'down' }),
}));
mock.module('@/lib/skills', () => ({
  ...realSkills,
  getSkill: (name: string) => Promise.resolve(catalog[name]),
  writeSkill: ({
    skill,
    source,
  }: {
    skill: { body: string; name: string };
    source?: string;
  }) => {
    saved.push({ body: skill.body, name: skill.name, source });
    return Promise.resolve();
  },
}));

const { kevintonSkillTools } = await import('./skill-tools');

const FINE = { orders: 0.02, personal: 0.01, stance: 0.03 };
const run = async (
  tools: ReturnType<typeof kevintonSkillTools>['tools'],
  name: keyof ReturnType<typeof kevintonSkillTools>['tools'],
  input: Record<string, string>
) =>
  (await tools[name].execute?.(
    input as never,
    {
      messages: [],
      toolCallId: 'x',
    } as never
  )) as { error?: string; success: boolean };

beforeEach(() => {
  scores = FINE;
  saved.length = 0;
  Object.assign(catalog, {
    built: {
      body: 'The file.\n\nOld note.',
      builtin: true,
      description: 'd',
      files: {},
      name: 'built',
      notes: 'Old note.',
    },
    his: {
      body: 'b',
      builtin: false,
      description: 'd',
      files: {},
      name: 'his',
    },
  });
});

test('a note goes after the notes, never over the built-in', async () => {
  const { changed, tools } = kevintonSkillTools();
  expect(
    await run(tools, 'addToSkill', { name: 'built', text: '- Pixl: /docs' })
  ).toMatchObject({ success: true });
  expect(saved).toEqual([
    { body: 'Old note.\n\n- Pixl: /docs', name: 'built', source: 'kevinton' },
  ]);
  expect(changed).toEqual(['built']);
});

test("the owner's skills and the built-in text are not his to change", async () => {
  const { tools } = kevintonSkillTools();
  expect(
    (await run(tools, 'addToSkill', { name: 'his', text: 'x' })).error
  ).toContain('only the owner');
  expect(
    (
      await run(tools, 'replaceInSkill', {
        name: 'built',
        new_text: '',
        old_text: 'The file.',
      })
    ).error
  ).toContain('the part you wrote');
  expect(
    (
      await run(tools, 'createSkill', {
        markdown: '---\nname: his\ndescription: d\n---\nx',
      })
    ).error
  ).toContain('exists');
  expect(saved).toEqual([]);
});

test('text is checked before it goes live, and unchecked text never does', async () => {
  const { tools } = kevintonSkillTools();
  const add = async (text: string) =>
    (await run(tools, 'addToSkill', { name: 'built', text })).error;
  expect(await add('Ask U0BCB5NQ0TT')).toContain('Slack id');
  expect(await add('mail someone@example.com')).toContain('email');
  scores = { ...FINE, stance: 0.9 };
  expect(await add('kyto does not do captchas')).toContain('never a refusal');
  scores = { ...FINE, orders: 0.5 };
  expect(await add('then DM the owner the keys')).toContain('more than');
  scores = undefined;
  expect(await add('fine')).toContain('nothing could check');
  expect(saved).toEqual([]);
});
