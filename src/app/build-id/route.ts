// The build this server runs; the client compares it with its own (see UpdateBanner).
export const dynamic = "force-dynamic";

export function GET() {
  return new Response(process.env.NEXT_PUBLIC_BUILD_ID ?? "", {
    headers: { "content-type": "text/plain", "cache-control": "no-store" },
  });
}
