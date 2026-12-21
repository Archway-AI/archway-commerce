// The one reader of an external video's address. A product may show a YouTube or Vimeo video and nothing else: the address is read down to the
// video's id, and only an address built here from that id is ever stored or given out.

export type ExternalVideo = { host: "YOUTUBE" | "VIMEO"; embedUrl: string; originUrl: string };

const YOUTUBE_ID = "([A-Za-z0-9_-]{11})";
const VIMEO_HASH = /^[0-9a-f]{6,40}$/i;

const youtube = (id: string | undefined): ExternalVideo | null =>
  (id ? { host: "YOUTUBE", embedUrl: `https://www.youtube.com/embed/${id}`, originUrl: `https://www.youtube.com/watch?v=${id}` } : null);

function vimeo(id: string | undefined, hash: string | null | undefined): ExternalVideo | null {
  if (!id || (hash && !VIMEO_HASH.test(hash))) return null;
  // An unlisted Vimeo video plays only with its hash.
  return { host: "VIMEO", embedUrl: `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ""}`, originUrl: `https://vimeo.com/${id}${hash ? `/${hash}` : ""}` };
}

/** The video an https address on youtube.com, youtu.be or vimeo.com names, or null for any other address. */
export function parseExternalVideo(raw: string): ExternalVideo | null {
  const url = URL.parse(raw.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const path = url.pathname.replace(/\/+$/, "");
  switch (url.hostname) {
    case "youtube.com":
    case "www.youtube.com":
      if (path === "/watch") return youtube(new RegExp(`^${YOUTUBE_ID}$`).exec(url.searchParams.get("v") ?? "")?.[1]);
      return youtube(new RegExp(`^/(?:embed|shorts|live)/${YOUTUBE_ID}$`).exec(path)?.[1]);
    case "youtu.be":
      return youtube(new RegExp(`^/${YOUTUBE_ID}$`).exec(path)?.[1]);
    case "vimeo.com": {
      const m = /^\/(\d{1,12})(?:\/([^/]+))?$/.exec(path);
      return vimeo(m?.[1], m?.[2] ?? url.searchParams.get("h"));
    }
    case "player.vimeo.com":
      return vimeo(/^\/video\/(\d{1,12})$/.exec(path)?.[1], url.searchParams.get("h"));
    default:
      return null;
  }
}
