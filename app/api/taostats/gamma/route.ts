import {
  buildGammaDepositsSnapshot,
  buildGammaSubnetsSnapshot,
} from "../../../taostats-snapshot";

const TAOSTATS_API = "https://api.taostats.io";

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
    const body = (await request.json()) as {
      apiKey?: unknown;
      mode?: unknown;
      netuid?: unknown;
    };
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!apiKey || apiKey.length > 512) {
      return Response.json(
        { error: "Enter a valid TaoStats API key." },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }

    let requestedNetuid: number | null = null;
    if (body.netuid !== undefined && body.netuid !== null && body.netuid !== "") {
      const parsed = typeof body.netuid === "number" ? body.netuid : Number(body.netuid);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10_000) {
        return Response.json(
          { error: "Invalid subnet netuid." },
          { status: 400, headers: { "cache-control": "no-store" } },
        );
      }
      requestedNetuid = parsed;
    }

    const mode = body.mode === "deposits" ? "deposits" : "subnets";
    const params = new URLSearchParams({ limit: "200" });
    if (requestedNetuid !== null) {
      params.set("netuid", String(requestedNetuid));
    }

    if (mode === "deposits") {
      const envelope = await fetchTaoStats(`/v1/gamma/deposits?${params.toString()}`, apiKey);
      const snapshot = buildGammaDepositsSnapshot(envelope, requestedNetuid);
      return Response.json(snapshot, {
        headers: { "cache-control": "no-store" },
      });
    }

    const envelope = await fetchTaoStats(`/v1/gamma/subnets?${params.toString()}`, apiKey);
    const snapshot = buildGammaSubnetsSnapshot(envelope);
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
        { error: "TaoStats rate limit reached (5 req/min). Waiting 60s for the next API window." },
        { status: 429, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json(
      { error: "Could not load TaoStats Gamma pool status." },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}
