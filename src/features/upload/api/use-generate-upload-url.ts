import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** One-time URL to POST a file to; called as `mutate({})`. */
export const useGenerateUploadUrl = () => useAction(api.upload.generateUploadURL);
