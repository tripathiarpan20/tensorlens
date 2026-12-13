import { buildLiveSnapshot, type TaoStatsSnapshotPayload } from "../../../taostats-snapshot";

const TAOSTATS_API = "https://api.taostats.io";
const ROUTES = {
  subnet: "/v1/subnets/metrics?limit=200&order_by=netuid&order_dir=asc",
  pool: "/v1/subnets/pools?limit=200&order_by=netuid&order_dir=asc",
  pruning: "/v1/subnets/deregistrations?limit=200",
  hyperparameters: "/v1/subnets/hyperparameters?limit=200",
  price: "/v1/price?asset=tao",
} as const;

async function fetchTaoStats(path: string, apiKey: string) {
  const response = await fetch(`${TAOSTATS_API}${path}`, {
    headers: {
      authorization: apiKey,
      accept: "application/json",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error("invalid-key");
    if (response.status === 429) throw new Error("rate-limited");
    throw new Error(`taostats-${response.status}`);
  }
  return response.json();
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { apiKey?: unknown };
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!apiKey || apiKey.length > 512) {
      return Response.json({ error: "Enter a valid TaoStats API key." }, { status: 400 });
    }

    // Fetch the 4 core feeds first so a 5 req/min free-tier key always fits cleanly,
    // then fetch hyperparameters as an optional 5th call (falling back to pool.startup_mode on 429).
    const [subnet, pool, pruning, price] = await Promise.all([
      fetchTaoStats(ROUTES.subnet, apiKey),
      fetchTaoStats(ROUTES.pool, apiKey),
      fetchTaoStats(ROUTES.pruning, apiKey),
      fetchTaoStats(ROUTES.price, apiKey),
    ]);
    const hyperparameters = await fetchTaoStats(ROUTES.hyperparameters, apiKey).catch((error) => {
      if (error instanceof Error && error.message === "invalid-key") throw error;
      return undefined;
    });
    const snapshot = buildLiveSnapshot({
      subnet,
      pool,
      pruning,
      hyperparameters,
      price,
      apiCallsMade: 5,
    } as TaoStatsSnapshotPayload);
    return Response.json(snapshot, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "invalid-key") {
      return Response.json(
        { error: "API key rejected by TaoStats." },
        { status: 401, headers: { "cache-control": "no-store" } },
      );
    }
    if (code === "rate-limited") {
      return Response.json(
        { error: "TaoStats rate limit reached (free tier is 5 requests/min). Wait 60s and retry." },
        { status: 429, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json(
      { error: "Could not build a live TaoStats snapshot." },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}
