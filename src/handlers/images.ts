import { Env } from "../types";
import { budgetRes, spendKvDeletes, spendKvWrite } from "../budget";
import { rateLimited, tooManyRes } from "../rate-limit";
import { recordLoader, requireSession, type RecordSource } from "../sessions";
import {
  corsHeaders,
  errorRes,
  jsonRes,
  KV_BUSY,
  kvBusyRes,
  methodNotAllowedRes,
  notFoundRes,
  readBodyCapped,
  retryKvBusy,
} from "../utils";
import { sniffImageType, stripImageMetadata } from "../image-strip";

export { sniffImageType };

/**
 * Profile images uploaded from the editor, kept in KV: one value per user
 * and slot (`img:<login hash>:<slot>`), so a student owns at most three and
 * a new upload replaces the old one (one KV write, none of the daily budget
 * wasted on history). This edition has no R2 bucket; KV values go up to
 * 25 MB and the cap here is far below that.
 *
 * Served at GET /img/<hash>/<slot>?v=<n>. The `v` the upload answers changes
 * on every upload and names one set of bytes: only the URL whose `v` matches
 * the stored image gets the year of immutable cache. Any other `v` (a
 * superseded upload saved in a profile or a URL history, or a location whose
 * KV copy still holds the previous upload) is redirected, uncached, to the
 * current one, so a URL is never cached with bytes it does not name, and a
 * saved profile never shows a broken image because it was replaced.
 */
export const IMAGE_SLOTS = ["avatar", "banner", "background"] as const;
export type ImageSlot = (typeof IMAGE_SLOTS)[number];

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const KEY_PREFIX = "img:";

export const imageKey = (loginHash: string, slot: ImageSlot): string =>
  `${KEY_PREFIX}${loginHash}:${slot}`;

export interface ImageMeta {
  type: string;
  /** Changes on every upload: the cache-busting `v` of the served URL. */
  v: number;
}

export function isImageSlot(value: string | null): value is ImageSlot {
  return (IMAGE_SLOTS as readonly string[]).includes(value ?? "");
}

export const imagePath = (loginHash: string, slot: ImageSlot, v: number): string =>
  `/img/${loginHash}/${slot}?v=${v}`;

/**
 * /api/v1/private/images?login=<hash>&slot=<slot>
 *  - POST, body: the raw image. Stored without its metadata (location, date,
 *    device: see src/image-strip.ts); answers {url}.
 *  - DELETE: removes that slot's image (204, also when there was none).
 */
export async function handleImageUpload(
  request: Request,
  env: Env,
  loginParam: string,
  source: RecordSource,
): Promise<Response> {
  if (request.method !== "POST" && request.method !== "DELETE") {
    return methodNotAllowedRes();
  }
  const denied = await requireSession(request, env, loginParam, recordLoader(source));
  if (denied) return denied;

  const slot = new URL(request.url).searchParams.get("slot");
  if (!isImageSlot(slot)) return errorRes("bad_request", "Unknown image slot", 400);
  if (await rateLimited(env, "write", loginParam)) return tooManyRes();

  if (request.method === "DELETE") {
    // One delete, no existence check: a read would buffer up to 2 MB to save
    // an operation the extension only spends when it knows there is an image.
    // Counted first (see src/budget.ts): KV allows 1,000 deletes a day for
    // everyone, and "Wipe all data" needs them.
    if (!(await spendKvDeletes(env, loginParam, 1))) return budgetRes();
    await env.BETTER_INTRA_KV.delete(imageKey(loginParam, slot));
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const bytes = await readBodyCapped(request, MAX_IMAGE_BYTES);
  if (bytes === null) return errorRes("image_too_large", "Image too large (2 MB at most)", 413);
  const type = sniffImageType(bytes);
  if (!type) return errorRes("unsupported_image_type", "Not a PNG, JPEG, GIF or WebP image", 415);
  // Never the raw bytes: a file that cannot be cleaned is not stored. Same
  // code as a wrong type: the student does the same thing (save the image
  // again, or pick another one).
  const clean = stripImageMetadata(bytes, type);
  if (!clean) {
    return errorRes(
      "unsupported_image_type",
      "Could not read this image: save it again, or use another one",
      415,
    );
  }

  // Counted once the image is known to be stored: a refused file spends
  // nothing out of the day's writes (see src/budget.ts).
  if (!(await spendKvWrite(env, loginParam))) return budgetRes();
  // Re-putting the same bytes on the retry is safe: the slot holds one
  // image and the last upload wins either way. `v` is taken per attempt,
  // so it still names the write that stored the bytes.
  const v = await retryKvBusy(async () => {
    const version = Date.now();
    await env.BETTER_INTRA_KV.put(imageKey(loginParam, slot), clean, {
      metadata: { type, v: version } satisfies ImageMeta,
    });
    return version;
  });
  if (v === KV_BUSY) return kvBusyRes();
  const origin = new URL(request.url).origin;
  return jsonRes({ url: `${origin}${imagePath(loginParam, slot, v)}` });
}

/**
 * GET /img/<hash>/<slot>?v=<n>: the stored image, public. Cached for a year
 * only under the `v` it was uploaded with; see the top of this file.
 */
export async function handleImageServe(
  env: Env,
  loginHash: string,
  slot: string,
  v: string | null,
  origin: string,
): Promise<Response> {
  if (!isImageSlot(slot)) return notFoundRes();
  const { value, metadata } = await env.BETTER_INTRA_KV.getWithMetadata<ImageMeta>(
    imageKey(loginHash, slot),
    { type: "arrayBuffer" },
  );
  if (!value || !metadata?.type) return notFoundRes();
  const current = typeof metadata.v === "number" ? metadata.v : null;
  if (current !== null && v !== String(current)) {
    return new Response(null, {
      status: 302,
      headers: {
        ...corsHeaders,
        Location: `${origin}${imagePath(loginHash, slot, current)}`,
        // The target changes with the next upload: a cached redirect would
        // pin this URL to an image it does not name.
        "Cache-Control": "no-store",
      },
    });
  }
  return new Response(value, {
    headers: {
      ...corsHeaders,
      "Content-Type": metadata.type,
      // Without a stored version there is nothing to pin the bytes to.
      "Cache-Control":
        current === null ? "no-cache" : "public, max-age=31536000, immutable",
      // An image is only ever drawn; never a document on this origin.
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": "inline",
    },
  });
}

/**
 * Wipe all data: the three images go with the record. Every slot is tried,
 * then the first failure is thrown: it used to be logged and swallowed, and
 * the wipe answered "All cloud data deleted" with an image still served to
 * anyone holding its URL. Thrown, the wipe fails before the sessions go, so
 * the student can run it again.
 */
export async function deleteUserImages(env: Env, loginHash: string): Promise<void> {
  const failures: unknown[] = [];
  for (const slot of IMAGE_SLOTS) {
    try {
      await env.BETTER_INTRA_KV.delete(imageKey(loginHash, slot));
    } catch (e) {
      console.warn(`[images] delete failed: ${e}`);
      failures.push(e);
    }
  }
  if (failures.length > 0) throw failures[0];
}
