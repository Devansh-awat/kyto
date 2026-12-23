import { createHash } from 'node:crypto';
import nodePath from 'node:path/posix';
import type { ImageInput, SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';
import { errorMessage } from '@/lib/utils/error';
import { shellQuote } from './workspace-files';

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
// Models shrink anything larger than about this themselves.
const MAX_SIDE_PX = 2400;
// A small crop is enlarged to this: that is what it was cropped for.
const MIN_CROP_SIDE_PX = 1000;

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

const regionSchema = z.object({
  height: z.number().int().min(1),
  width: z.number().int().min(1),
  x: z.number().int().min(0),
  y: z.number().int().min(0),
});

/**
 * The picture made fit to look at: one region of it, or all of it smaller. A
 * big one used to be refused with "resize it first", which cost a round trip
 * and an ImageMagick command every time (#375).
 */
async function fitted({
  context,
  path,
  region,
}: {
  context: SandboxContext;
  path: string;
  region?: z.infer<typeof regionSchema>;
}): Promise<{ bytes: Uint8Array; size: string }> {
  const out = `/tmp/kyto-view-${crypto.randomUUID()}.jpg`;
  // `[0]`: the first frame of a GIF.
  const source = shellQuote(`${path}[0]`);
  const crop = region
    ? `-crop ${region.width}x${region.height}+${region.x}+${region.y} +repage -resize '${MIN_CROP_SIDE_PX}x${MIN_CROP_SIDE_PX}<'`
    : '';
  const result = await context.session.run({
    command: `identify -format '%wx%h' ${source} && convert ${source} ${crop} -resize '${MAX_SIDE_PX}x${MAX_SIDE_PX}>' -background white -flatten -quality 90 ${out}`,
  });
  const bytes =
    result.exitCode === 0
      ? await context.session.readBinaryFile({ path: out })
      : null;
  await context.session.run({ command: `rm -f ${out}` });
  if (!bytes) {
    throw new Error(
      `ImageMagick couldn't open it: ${result.stderr.trim().slice(0, 300) || 'no picture came out'}`
    );
  }
  return { bytes: new Uint8Array(bytes), size: result.stdout.trim() };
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
      'Look at an image file in your sandbox so YOU can actually SEE it (a screenshot you took, a downloaded/generated image, an attachment on disk). readFile only gives you the raw bytes as text. Supported: png, jpg, webp, gif; a very big one is shrunk for you. To see detail, pass `region` (in the original pixels): you get that part alone, enlarged if it is small. The image arrives on your next step; look at it yourself. An image you already viewed this turn is still in front of you, so viewing it again is refused (another region of it is fine). For exact text, OCR it in bash (`tesseract`) as well: models misread small text. NOTE: this is for YOUR eyes only: it does NOT send or show the image to anyone in Slack. When the user asks you to SEND/SHOW/SHARE a picture, use uploadFile, not this.',
    inputSchema: z.object({
      path: z.string().describe('Path to the image file in the sandbox.'),
      region: regionSchema
        .optional()
        .describe(
          "Only this part: its top-left corner, width and height, in the original image's pixels."
        ),
    }),
    execute: async ({ path, region }) => {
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
      const size = await context.session.fileSize({ path: resolved });
      if (size === null) {
        return { error: `No file found at ${path}.`, viewing: false };
      }
      const image: ImageInput = {
        bytes: new Uint8Array(),
        mediaType,
        path,
      };
      let note = 'Loaded: you will see this image on your next step.';
      try {
        if (region || size > MAX_VISION_BYTES) {
          const fit = await fitted({ context, path: resolved, region });
          image.bytes = fit.bytes;
          image.mediaType = 'image/jpeg';
          note = region
            ? `Loaded: you will see that region of the ${fit.size} image on your next step.`
            : `Loaded, shrunk to at most ${MAX_SIDE_PX}px (the original is ${fit.size}, ${Math.round(size / 1024 / 1024)} MB): you will see it on your next step. Pass a region, in the original's pixels, for detail.`;
        } else {
          const bytes = await context.session.readBinaryFile({
            path: resolved,
          });
          if (!bytes) {
            return { error: `No file found at ${path}.`, viewing: false };
          }
          image.bytes = new Uint8Array(bytes);
        }
      } catch (error) {
        return { error: errorMessage(error), viewing: false };
      }
      const hash = createHash('sha256').update(image.bytes).digest('hex');
      const earlier = seen.get(hash);
      if (earlier) {
        return {
          error: `You already viewed this image this turn (as ${earlier}); it is still in your context above. Look at it there instead of loading it again.`,
          viewing: false,
        };
      }
      seen.set(hash, path);
      pushImage(image);
      return { note, path, viewing: true };
    },
  });
}
