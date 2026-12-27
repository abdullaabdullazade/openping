/**
 * A small version of an uploaded picture (server/src/thumbs.rs): 128 pixels
 * wide for avatars, 720 for pictures in messages. Other addresses (outside
 * pictures, local previews) stay as they are.
 */
export function smallPicture<T extends string | null | undefined>(url: T, width: 128 | 720): T | string {
  return url?.startsWith("/api/files/") && !url.includes("?") ? `${url}?w=${width}` : url;
}
