const API = "https://www.googleapis.com/youtube/v3";

/* Finds what to play for one or more channels, using only the official API:
   1. Each channel's "Live" tab playlist (1 unit per channel), with the details
      of everything in it from videos.list (1 unit for all channels). Plays the
      first broadcast that is live now, in channel order.
   2. Otherwise the first channel's most recent finished broadcast from that
      same list, e.g. last Friday's khutbah from Al-Aqsa.
   3. Otherwise that channel's latest upload (2 units).
   Don't scrape youtube.com/channel/…/live for this: it works locally, but on
   Vercel the live video wasn't found, so live channels looked offline.
   Avoid search.list too: at 100 units a call it exhausts the daily quota. */

const json = (body, status, maxAge) =>
  Response.json(body, {
    status,
    headers: maxAge
      ? { "Cache-Control": `public, s-maxage=${maxAge}, stale-while-revalidate=${maxAge * 4}` }
      : {},
  });

async function youtubeApi(path, params, revalidate) {
  const query = new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY });
  const res = await fetch(`${API}/${path}?${query}`, {
    signal: AbortSignal.timeout(8000),
    next: { revalidate },
  });
  const data = await res.json();
  if (data?.error) {
    throw Object.assign(new Error(`YouTube ${path}: ${data.error.message}`), {
      status: data.error.code,
    });
  }
  return data;
}

/* Newest video ids in one of a channel's automatic playlists:
   "UULV" holds its live broadcasts, "UU" all of its uploads */
async function playlistVideoIds(prefix, channelId, maxResults) {
  try {
    const { items = [] } = await youtubeApi(
      "playlistItems",
      {
        part: "contentDetails",
        playlistId: `${prefix}${channelId.slice(2)}`,
        maxResults: String(maxResults),
      },
      300,
    );
    return items.map((item) => item.contentDetails.videoId);
  } catch (err) {
    // A channel that has never gone live has no such playlist
    if (err.status === 404) return [];
    throw err;
  }
}

/* Details of those videos that can be embedded, in the same order (50 at most) */
async function embeddableVideos(ids) {
  if (!ids.length) return [];
  const { items = [] } = await youtubeApi(
    "videos",
    { part: "snippet,status,liveStreamingDetails", id: ids.join(",") },
    120,
  );
  return items.filter((v) => v.status.embeddable);
}

const describe = (video, type) => ({
  videoId: video.id,
  channelId: video.snippet.channelId,
  type,
  title: video.snippet.title,
  startedAt: video.liveStreamingDetails?.actualStartTime || video.snippet.publishedAt,
});

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const channelIds = (searchParams.get("channelId") || "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => /^UC[\w-]{22}$/.test(id))
    .slice(0, 5);

  if (!process.env.YOUTUBE_API_KEY || !channelIds.length) {
    return json({ error: "Missing API key or valid channelId" }, 400);
  }

  try {
    const perChannel = Math.floor(50 / channelIds.length);
    const broadcastIds = await Promise.all(
      channelIds.map((id) => playlistVideoIds("UULV", id, perChannel)),
    );
    const broadcasts = await embeddableVideos(broadcastIds.flat());

    // 1. Live now, respecting channel order (main before backups)
    for (const channelId of channelIds) {
      const live = broadcasts.find(
        (v) => v.snippet.channelId === channelId && v.snippet.liveBroadcastContent === "live",
      );
      if (live) return json(describe(live, "live"), 200, 300);
    }

    // 2. Nothing live: the main channel's most recent finished broadcast
    const replay = broadcasts.find(
      (v) => v.snippet.channelId === channelIds[0] && v.liveStreamingDetails?.actualEndTime,
    );
    if (replay) return json(describe(replay, "replay"), 200, 300);

    // 3. Never broadcast: its latest upload
    const uploads = await embeddableVideos(await playlistVideoIds("UU", channelIds[0], 15));
    const latest = uploads.find((v) => v.snippet.liveBroadcastContent === "none");
    if (latest) return json(describe(latest, "latest"), 200, 300);

    return json({ error: "No live or recent videos found." }, 404, 300);
  } catch (err) {
    console.error("YouTube lookup failed:", err.message);
    return json({ error: "Live stream lookup failed" }, 502);
  }
}
