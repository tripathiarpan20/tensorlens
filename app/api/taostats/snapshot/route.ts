import { buildLiveSnapshot, type TaoStatsSnapshotPayload } from "../../../taostats-snapshot";

const TAOSTATS_API = "https://api.taostats.io";
const ROUTES = {
  subnet: "/v1/subnets/metrics?limit=200&order_by=netuid&order_dir=asc",
  pool: "/v1/subnets/pools?limit=200&order_by=netuid&order_dir=asc",
  pruning: "/v1/subnets/deregistrations?limit=200",
  hyperparameters: "/v1/subnets/hyperparameters?limit=200",
  identities: "/v1/subnets/identities?limit=200",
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
    throw new Error(response.status === 401 ? "invalid-key" : `taostats-${response.status}`);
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

    const [subnet, pool, pruning, hyperparameters, identities, price] = await Promise.all([
      fetchTaoStats(ROUTES.subnet, apiKey),
      fetchTaoStats(ROUTES.pool, apiKey),
      fetchTaoStats(ROUTES.pruning, apiKey),
      fetchTaoStats(ROUTES.hyperparameters, apiKey),
      fetchTaoStats(ROUTES.identities, apiKey).catch((error) => {
        if (error instanceof Error && error.message === "invalid-key") throw error;
        return { data: [] };
      }),
      fetchTaoStats(ROUTES.price, apiKey),
    ]);
    const snapshot = buildLiveSnapshot({
      subnet,
      pool,
      pruning,
      hyperparameters,
      identities,
      price,
    } as TaoStatsSnapshotPayload);
    return Response.json(snapshot, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    const invalid = error instanceof Error && error.message === "invalid-key";
    return Response.json(
      { error: invalid ? "API key rejected by TaoStats." : "Could not build a live TaoStats snapshot." },
      { status: invalid ? 401 : 502, headers: { "cache-control": "no-store" } },
    );
  }
}
