// Company admin › Branding (Block B part 3): the company's logo, colour, legal line and footer, as
// every email and PDF report uses them. Read and written through the company-people Function
// (company admins only); the logo goes to Storage as a public file through a link the Function
// hands out, and comes back as a permanent address.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { put } from "../files/files";

export type Branding = {
  ItemId: string;
  name: string;
  legalName: string;
  vatId: string;
  address: { street?: string; postalCode?: string; city?: string } | null;
  brandColor: string;
  logoFileId: string;
  logoUrl: string;
  letterheadFooter: string;
};
export type BrandingRead = { company: Branding; defaultFooter: string; limits: { logoBytes: number; logoTypes: string[] } };

/** A logo uploaded this session, to be attached on save. */
export type UploadedLogo = { fileId: string; ticket: string; contentType: string; sizeBytes: number; previewUrl: string };

export type SaveBrandingInput = {
  legalName: string;
  vatId: string;
  brandColor: string;
  letterheadFooter: string;
  /** A new logo, `null` to remove the logo, left out to keep it. */
  logo?: Omit<UploadedLogo, "previewUrl"> | null;
};

export const BRANDING_KEY = ["branding"] as const;
export const LOGO_TYPES = ["image/png", "image/jpeg"];
export const MAX_LOGO_BYTES = 1024 * 1024;

export function useBranding(enabled = true) {
  return useQuery({
    queryKey: BRANDING_KEY,
    queryFn: () => callFunction<BrandingRead>(FUNCTIONS.companyPeople, { action: "branding" }),
    enabled,
    staleTime: 60_000
  });
}

export function useSaveBranding() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveBrandingInput) => callFunction<BrandingRead>(FUNCTIONS.companyPeople, { action: "saveBranding", ...input }),
    onSuccess: (data) => {
      queryClient.setQueryData(BRANDING_KEY, data);
      // The reports page reads the letterhead from its own Function; a new logo shows there on the next read.
      return queryClient.invalidateQueries({ queryKey: ["reports"] });
    }
  });
}

/** Asks for a link, PUTs the picture, answers what `saveBranding` needs to attach it. */
export async function uploadLogo(file: File, onProgress?: (done: number) => void): Promise<UploadedLogo> {
  const contentType = file.type.toLowerCase();
  if (!LOGO_TYPES.includes(contentType)) throw new FunctionRefused("LOGO_TYPE", "The logo must be a PNG or JPEG picture.");
  if (file.size > MAX_LOGO_BYTES) throw new FunctionRefused("LOGO_TOO_LARGE", `The logo is ${Math.round(file.size / 1024)} KB. The limit is 1 MB.`);
  const link = await callFunction<{ fileId: string; uploadUrl: string; ticket: string; contentType: string; sizeBytes: number }>(FUNCTIONS.companyPeople, {
    action: "logoUploadLink",
    name: file.name,
    contentType,
    sizeBytes: file.size
  });
  await put(link.uploadUrl, file, contentType, onProgress);
  return { fileId: link.fileId, ticket: link.ticket, contentType: link.contentType, sizeBytes: link.sizeBytes, previewUrl: URL.createObjectURL(file) };
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);
