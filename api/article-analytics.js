export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Use GET." });
  }

  const apiKey = process.env.WINDSOR_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "WINDSOR_API_KEY is not configured in Vercel." });
  }

  // This is the connected FROGINALS Website GA4 account in Windsor.ai.
  const accountId = "562565149";
  const base = "https://connectors.windsor.ai/googleanalytics4";
  const cacheHeaders = "s-maxage=300, stale-while-revalidate=600";
  res.setHeader("Cache-Control", cacheHeaders);

  async function query(fields) {
    const url = new URL(base);
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("fields", fields.join(","));
    url.searchParams.set("date_preset", "last_30d");
    url.searchParams.set("select_accounts", accountId);
    url.searchParams.set("_renderer", "json");

    const response = await fetch(url.toString(), {
      headers: { "User-Agent": "Windsor/1.0" }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Windsor GA4 request failed:", response.status, body?.error || "unknown error");
      throw new Error("Windsor.ai returned HTTP " + response.status);
    }
    if (body?.error) {
      console.error("Windsor GA4 API error:", body.error);
      throw new Error("Windsor.ai could not return the GA4 report.");
    }
    return Array.isArray(body?.data) ? body.data : [];
  }

  try {
    const [overviewRows, pageRows, eventRows] = await Promise.all([
      query(["screen_page_views", "active_users", "sessions", "engaged_sessions"]),
      query(["unified_page_path_screen", "screen_page_views", "active_users", "sessions", "average_engagement_time"]),
      query(["event_name", "event_count", "unified_page_path_screen"])
    ]);

    const sum = (rows, field) => rows.reduce((total, row) => total + (Number(row[field]) || 0), 0);
    const overview = {
      views: sum(overviewRows, "screen_page_views"),
      activeUsers: sum(overviewRows, "active_users"),
      sessions: sum(overviewRows, "sessions"),
      engagedSessions: sum(overviewRows, "engaged_sessions")
    };

    return res.status(200).json({
      source: "Windsor.ai · Google Analytics 4",
      dateRange: "last_30d",
      fetchedAt: new Date().toISOString(),
      overview,
      pages: pageRows,
      events: eventRows
    });
  } catch (error) {
    console.error("Article HQ analytics error:", error.message);
    return res.status(502).json({
      error: "Could not load live GA4 data from Windsor.ai.",
      detail: error.message
    });
  }
}
