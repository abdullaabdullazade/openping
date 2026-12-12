import { MOCK_UPLOAD_URL } from "./api";
import { commit, insert } from "./store";
import type { Id } from "./types";

const toDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/**
 * Upload a file to the URL returned by api.upload.generateUploadURL and
 * return its storage id. Mock mode keeps the file in the browser; the Go
 * backend will hand out presigned MinIO URLs (with ClamAV scanning).
 */
export async function uploadFile(url: string, file: File): Promise<Id<"_storage">> {
  if (url === MOCK_UPLOAD_URL) {
    const id = insert("_storage", { url: await toDataUrl(file) });
    commit();
    return id;
  }
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!res.ok) {
    let msg = res.status === 413 ? "File is too large (max 25 MB)" : "Upload failed";
    try {
      const j = await res.json();
      if (j?.error) msg = String(j.error);
    } catch {}
    throw new Error(msg);
  }
  const { storageId } = await res.json();
  return storageId;
}
