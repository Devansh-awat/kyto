import { expect, test } from 'bun:test';
import type { FileNeed, SlackFile } from './file-access';
import { mayUseFile } from './file-access';

const KYTO = 'UKYTO';
const AUTHOR = 'U_AUTHOR';
const ASKER = 'UASKER';

const allowed = ({
  file,
  linked = false,
  need = 'read',
  readable = [],
}: {
  file: SlackFile;
  linked?: boolean;
  need?: FileNeed;
  readable?: string[];
}) =>
  mayUseFile({
    askerUserId: ASKER,
    file: { user: AUTHOR, ...file },
    linkedHere: () => Promise.resolve(linked),
    mayRead: (channelId) => Promise.resolve(readable.includes(channelId)),
    need,
    ownIds: [KYTO, undefined],
  });

test('a file is opened only for who could open it themselves', async () => {
  const file = { groups: ['G_PRIVATE'], ims: ['DOTHER'] };
  expect(await allowed({ file })).toBe(false);
  expect(await allowed({ file, readable: ['G_PRIVATE'] })).toBe(true);
  expect(await allowed({ file: { ...file, user: ASKER } })).toBe(true);
  expect(await allowed({ file: {} })).toBe(false);
  expect(
    await allowed({
      file: {
        ...file,
        dm_mpdm_users_with_file_access: [{ access: 'read', user_id: ASKER }],
      },
    })
  ).toBe(true);
  expect(
    await allowed({ file: { ...file, org_or_workspace_access: 'none' } })
  ).toBe(false);
  expect(
    await allowed({ file: { ...file, org_or_workspace_access: 'read' } })
  ).toBe(true);
});

test('seeing a canvas is not being allowed to edit it', async () => {
  const shared = (access: string) => ({
    channels: ['C_PUBLIC'],
    shares: { public: { C_PUBLIC: [{ access }] } },
  });
  const edit = { need: 'edit' as const, readable: ['C_PUBLIC'] };
  expect(await allowed({ ...edit, file: shared('read') })).toBe(false);
  expect(await allowed({ ...edit, file: shared('write') })).toBe(true);
  expect(
    await allowed({ ...edit, file: { ...shared('read'), editors: [ASKER] } })
  ).toBe(true);
  // kyto's own canvas: whoever sees it may have kyto change it.
  expect(
    await allowed({ ...edit, file: { ...shared('read'), user: KYTO } })
  ).toBe(true);
  // Write access somewhere the asker isn't doesn't count.
  expect(
    await allowed({
      ...edit,
      file: {
        channels: ['C_PUBLIC'],
        groups: ['G_PRIVATE'],
        shares: {
          private: { G_PRIVATE: [{ access: 'write' }] },
          public: { C_PUBLIC: [{ access: 'read' }] },
        },
      },
    })
  ).toBe(false);
});

test("a canvas of kyto's that Slack shows shared nowhere stays in its thread", async () => {
  const file = { canvas_creator_id: KYTO, user: KYTO };
  expect(await allowed({ file })).toBe(false);
  expect(await allowed({ file, linked: true })).toBe(true);
  expect(await allowed({ file: {}, linked: true })).toBe(false);
  expect(
    await allowed({ file: { ...file, ims: ['DOTHER'] }, linked: true })
  ).toBe(false);
});
