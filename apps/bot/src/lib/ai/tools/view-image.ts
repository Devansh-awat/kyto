import nodePath from 'node:path/posix';
import {
  describeImages,
  type ImageInput,
  modelSupportsVision,
  PRIMARY_ATTEMPT,
  type SandboxContext,
} from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';

// Look at an image sitting in the sandbox — a screenshot the model took, a
// downloaded or generated image, an attachment saved to disk. readFile only
// decodes bytes as text (garbage for a PNG), so this is the ONLY way the model
// actually SEES a sandbox image: it hands the bytes to `pushImage`, and the
// agent loop injects them as a user message on the next step (a tool RESULT
// image is dropped to JSON by the openai-compatible providers).

const MAX_VISION_BYTES = 8 * 1024 * 1024;

const EXT_MEDIA: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function mediaTypeFromPath(path: string): string | undefined {
  return EXT_MEDIA[nodePath.extname(path).toLowerCase()];
}

function resolvePath(context: SandboxContext, path: string): string {
  return nodePath.normalize(
    path.startsWith('/') ? path : nodePath.join(context.sessionWorkDir, path)
  );
}

export function viewImageTool({
  getSandboxContext,
  pushImage,
}: {
  getSandboxContext: () => SandboxContext;
  pushImage: (image: ImageInput) => void;
}) {
  return tool({
    description:
      'Look at an image file in your sandbox so YOU can actually SEE it (a screenshot you took, a downloaded/generated image, an attachment on disk). readFile only gives you the raw bytes as text. Use THIS to view the picture. Supported: png, jpg, webp, gif. Pass `question` to ask something specific about it ("what does the error say?", "transcribe the text", "which cores are listed?"): you get ONLY the answer, which is much faster than a full description, so ask whenever you need a detail rather than a general impression. Checking candidates against something (is this the meme with that caption?) is a yes/no question, e.g. "Does the top text say X? Answer yes or no, then quote the top text.", with the candidates checked in parallel. Ask NEUTRAL questions about text: "transcribe every word on the label; write [unclear] for anything you cannot read", never "does it say Hack Club?": naming the expected words makes the vision model see them (it once "confirmed" Hack Club on a label reading MADE IN YANDA). For exact text, OCR it in bash first (`tesseract`). Leave `question` out for a full description. NOTE: this is for YOUR eyes only: it does NOT send or show the image to anyone in Slack. When the user asks you to SEND/SHOW/SHARE a picture, use uploadFile, not this.',
    inputSchema: z.object({
      path: z.string().describe('Path to the image file in the sandbox.'),
      question: z
        .string()
        .max(500)
        .optional()
        .describe(
          'A specific question about the image; only its answer comes back.'
        ),
    }),
    execute: async ({ path, question }) => {
      const context = getSandboxContext();
      const resolved = resolvePath(context, path);
      const mediaType = mediaTypeFromPath(resolved);
      if (!mediaType) {
        return {
          error:
            'Unsupported image type. Supported: png, jpg, jpeg, webp, gif.',
          viewing: false,
        };
      }
      const bytes = await context.session.readBinaryFile({ path: resolved });
      if (!bytes) {
        return { error: `No file found at ${path}.`, viewing: false };
      }
      if (bytes.byteLength > MAX_VISION_BYTES) {
        return {
          error: `Image is too large to view (${Math.round(bytes.byteLength / 1024 / 1024)}MB, max 8MB). Resize it first (e.g. with sharp/imagemagick in the sandbox).`,
          viewing: false,
        };
      }
      const image: ImageInput = {
        bytes: new Uint8Array(bytes),
        mediaType,
        path,
      };
      // A text-only primary (deepseek-v4-flash) 404s on image input, so it can
      // never be shown the pixels. Describe the image with Gemini and hand back
      // the text right now instead of queuing it for a vision step that would
      // fail. Falls through to the normal vision path if description is
      // unavailable (no Gemini key) or fails.
      // …and even a vision-capable primary gets the described path when it asked
      // a specific QUESTION: the vision model reads the pixels properly, which
      // is the point of "ask gemini what text is in the picture".
      const needsDescription =
        !modelSupportsVision(PRIMARY_ATTEMPT.model) || Boolean(question);
      if (needsDescription) {
        const description = await describeImages({
          images: [image],
          question,
        });
        if (description) {
          return { description, path, question, viewing: true };
        }
      }
      pushImage(image);
      return {
        note: 'Loaded: you will see this image on your next step.',
        path,
        viewing: true,
      };
    },
  });
}
