import { createHash } from 'node:crypto';
import nodePath from 'node:path/posix';
import type { ImageInput, SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';

// Look at an image sitting in the sandbox — a screenshot the model took, a
// downloaded or generated image, an attachment saved to disk. readFile only
// decodes bytes as text (garbage for a PNG), so this is the ONLY way the model
// actually SEES a sandbox image: it hands the bytes to `pushImage`, and the
// agent loop injects them as a user message on the next step (a tool RESULT
// image is dropped to JSON by the openai-compatible providers). A model that
// can't see images gets the agent loop's description instead, so this tool
// never calls a second model itself: asking one a question about pixels the
// turn's own model already sees cost 2-4s for nothing (#328).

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
  // The toolset is built per turn, so this lives exactly as long as the images
  // the turn has shown the model. Keyed by content: the same screenshot saved
  // under two names is still the same picture.
  const seen = new Map<string, string>();
  return tool({
    description:
      'Look at an image file in your sandbox so YOU can actually SEE it (a screenshot you took, a downloaded/generated image, an attachment on disk). readFile only gives you the raw bytes as text. Supported: png, jpg, webp, gif. The image arrives on your next step; look at it yourself. An image you already viewed this turn is still in front of you, so viewing it again is refused. For exact text, OCR it in bash (`tesseract`) as well: models misread small text. NOTE: this is for YOUR eyes only: it does NOT send or show the image to anyone in Slack. When the user asks you to SEND/SHOW/SHARE a picture, use uploadFile, not this.',
    inputSchema: z.object({
      path: z.string().describe('Path to the image file in the sandbox.'),
    }),
    execute: async ({ path }) => {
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
      const hash = createHash('sha256').update(bytes).digest('hex');
      const earlier = seen.get(hash);
      if (earlier) {
        return {
          error: `You already viewed this image this turn (as ${earlier}); it is still in your context above. Look at it there instead of loading it again.`,
          viewing: false,
        };
      }
      seen.set(hash, path);
      const image: ImageInput = {
        bytes: new Uint8Array(bytes),
        mediaType,
        path,
      };
      pushImage(image);
      return {
        note: 'Loaded: you will see this image on your next step.',
        path,
        viewing: true,
      };
    },
  });
}
