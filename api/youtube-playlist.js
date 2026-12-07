const PLAYLISTS = new Set(["PLZ5wEP2iGJ4I", "PLMfx2xirAzF8"]);

function collectVideos(node, videos, seen) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectVideos(item, videos, seen);
    return;
  }
  if (node.playlistVideoRenderer) {
    const v = node.playlistVideoRenderer;
    const id = v.videoId;
    if (id && !seen.has(id)) {
      seen.add(id);
      const runs = v.title && v.title.runs;
      const title = runs ? runs.map(x => x.text || "").join("") : (v.title && v.title.simpleText) || "FROGINALS video";
      const thumbs = v.thumbnail && v.thumbnail.thumbnails || [];
      videos.push({ id, title, thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${id}/hqdefault.jpg` });
    }
  }
  for (const value of Object.values(node)) collectVideos(value, videos, seen);
}

function findContinuation(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findContinuation(item);
      if (found) return found;
    }
    return null;
  }
  if (node.continuationItemRenderer) {
    return node.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token || null;
  }
  for (const value of Object.values(node)) {
    const found = findContinuation(value);
    if (found) return found;
  }
  return null;
}

async function youtubeBrowse(body) {
  const response = await fetch("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (compatible; FROGINALSPlaylist/1.0)",
      "x-youtube-client-name": "1",
      "x-youtube-client-version": "2.20241202.01.00"
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`YouTube returned ${response.status}`);
  return response.json();
}

module.exports = async function handler(req, res) {
  const playlistId = String(req.query.playlistId || "");
  if (!PLAYLISTS.has(playlistId)) {
    res.status(400).json({ error: "Unsupported playlist." });
    return;
  }

  try {
    const context = { client: { clientName: "WEB", clientVersion: "2.20241202.01.00", hl: "en", gl: "US" } };
    let data = await youtubeBrowse({ context, browseId: "VL" + playlistId });
    const videos = [];
    const seen = new Set();
    let continuation = null;
    let pages = 0;

    while (data && pages < 50) {
      collectVideos(data, videos, seen);
      continuation = findContinuation(data);
      if (!continuation) break;
      data = await youtubeBrowse({ context, continuation });
      pages += 1;
    }

    res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
    res.status(200).json({ playlistId, videos, complete: !continuation, count: videos.length });
  } catch (error) {
    res.status(502).json({ error: "Unable to load this YouTube playlist right now.", detail: error.message });
  }
};
