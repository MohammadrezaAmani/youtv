// Diagnostic: which Innertube clients still return formats through the deployed
// Worker relay? Mirrors apps/web/src/lib/proxy.ts createYoutubeFetch.
const { Innertube, Platform } = await import("../apps/web/node_modules/youtubei.js/dist/src/platform/web.js");

const WORKER = "https://meow.arushop.ir/";
const RELAY_HEADERS = [
  "accept", "accept-language", "content-type", "range", "if-range",
  "x-youtube-client-name", "x-youtube-client-version",
  "x-goog-visitor-id", "x-goog-api-format-version",
  "x-youtube-bootstrap-logged-in", "x-youtube-identity-token",
];

async function relay(input, init) {
  const original = new Request(input, init);
  const target = new URL(original.url);
  const host = target.hostname.toLowerCase();
  const youtubeHost = host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtubei.googleapis.com";
  const videoHost = host === "googlevideo.com" || host.endsWith(".googlevideo.com");
  const pathAllowed = youtubeHost
    ? target.pathname.startsWith("/youtubei/v1/") ||
      target.pathname.startsWith("/s/player/") ||
      target.pathname === "/" || target.pathname === "/sw.js_data" ||
      target.pathname === "/api/timedtext" || target.pathname === "/iframe_api" ||
      target.pathname === "/watch" || target.pathname === "/playlist" ||
      target.pathname.startsWith("/embed/")
    : videoHost && target.pathname === "/videoplayback";
  if (!pathAllowed) throw new TypeError("out of scope: " + host + target.pathname);
  const endpoint = new URL(new URL("youtube/fetch", WORKER).toString());
  endpoint.searchParams.set("url", target.toString());
  const headers = new Headers();
  for (const name of RELAY_HEADERS) {
    const value = original.headers.get(name);
    if (value) headers.set(name, value);
  }
  const method = original.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : await original.clone().arrayBuffer();
  return fetch(endpoint, { method, headers, body, redirect: "error", credentials: "omit" });
}

Platform.shim.eval = async (data) => eval(data.output);

const id = process.argv[2] || "aqz-KE-bpKQ"; // Big Buck Bunny 60fps 4K
const clients = ["MWEB", "ANDROID_VR", "VISIONOS", "TV_SIMPLY", "TV_EMBEDDED", "YTMUSIC", "YTKIDS"];
const innertube = await Innertube.create({ fetch: relay, lang: "en", location: "US", generate_session_locally: true, enable_session_cache: true, retrieve_player: true });
console.log("session created");
for (const clientName of clients) {
  try {
    const info = await innertube.getBasicInfo(id, { client: clientName });
    const status = info.playability_status?.status || "?";
    const reason = info.playability_status?.reason || "";
    const formats = [...(info.streaming_data?.formats || []), ...(info.streaming_data?.adaptive_formats || [])].length;
    console.log(`${clientName.padEnd(34)} status=${String(status).padEnd(16)} formats=${String(formats).padEnd(4)} reason=${reason.slice(0, 60)}`);
  } catch (error) {
    console.log(`${clientName.padEnd(34)} ERROR ${String(error?.message || error)} CAUSE ${String(error?.cause?.message || error?.cause || "")}`);
  }
}
process.exit(0);
