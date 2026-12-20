import { fetchLiveFinneyFlow } from "../../../finney-flow";

export async function GET() {
  try {
    const snapshot = await fetchLiveFinneyFlow();
    return Response.json(snapshot, {
      headers: {
        // One Bittensor block is 12 seconds; short edge caching protects public Finney RPC.
        "cache-control": "public, max-age=12, stale-while-revalidate=24",
      },
    });
  } catch {
    return Response.json(
      { error: "Could not read live Finney flow accumulators." },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}
