import { tool } from 'ai';
import { z } from 'zod';

export function uploadFileTool({
  upload,
}: {
  upload: (input: {
    filename?: string;
    path: string;
    title?: string;
  }) => Promise<{
    filename: string;
    parts?: number;
    sha256?: string;
    uploaded: boolean;
  }>;
}) {
  return tool({
    description:
      'Upload a file from the sandbox workspace to the current Slack thread. Use this when the user asks to see, share, send, or download a file you created or inspected. This is how you actually SEND a picture/screenshot/file to the user: viewImage only lets YOU look at an image, it never shows it to them, so a request like "send me that screenshot" needs THIS tool. A file over Slack\'s 1 GB limit is split into parts automatically and posted with the command that joins and checksums them; don\'t split it yourself.',
    inputSchema: z.object({
      path: z
        .string()
        .min(1)
        .describe(
          'Path to the file in the sandbox. Relative paths resolve from the current workspace.'
        ),
      filename: z
        .string()
        .min(1)
        .optional()
        .describe('Optional filename to show in Slack.'),
      title: z
        .string()
        .min(1)
        .optional()
        .describe('Optional Slack file title.'),
    }),
    execute: async (input) => {
      const result = await upload(input);
      return {
        ...result,
        path: input.path,
        summary: result.uploaded
          ? `Uploaded ${result.filename} to this Slack thread${result.parts ? ` in ${result.parts} parts, with the join-and-check command (sha256 ${result.sha256})` : ''}.`
          : `Could not upload ${result.filename} from ${input.path}.`,
      };
    },
  });
}
