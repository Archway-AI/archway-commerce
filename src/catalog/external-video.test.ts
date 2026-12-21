import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseExternalVideo } from "./external-video.ts";

const YT = { host: "YOUTUBE", embedUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ", originUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" };
const VIMEO = { host: "VIMEO", embedUrl: "https://player.vimeo.com/video/76979871", originUrl: "https://vimeo.com/76979871" };

describe("external video addresses", () => {
  test("every form of a video's address becomes the one built from its id", () => {
    for (const url of [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://youtube.com/watch?list=x&v=dQw4w9WgXcQ&t=3", "https://youtu.be/dQw4w9WgXcQ?si=abc",
      "https://www.youtube.com/embed/dQw4w9WgXcQ?autoplay=1", "https://www.youtube.com/shorts/dQw4w9WgXcQ/", " https://WWW.YouTube.com/watch?v=dQw4w9WgXcQ#x ",
    ]) assert.deepEqual(parseExternalVideo(url), YT, url);
    for (const url of ["https://vimeo.com/76979871", "https://player.vimeo.com/video/76979871?autoplay=1"]) assert.deepEqual(parseExternalVideo(url), VIMEO, url);
    const unlisted = { host: "VIMEO", embedUrl: "https://player.vimeo.com/video/76979871?h=8272103f6e", originUrl: "https://vimeo.com/76979871/8272103f6e" };
    for (const url of ["https://vimeo.com/76979871/8272103f6e", unlisted.embedUrl]) assert.deepEqual(parseExternalVideo(url), unlisted, url);
  });

  test("any other address is refused", () => {
    for (const url of [
      "http://www.youtube.com/watch?v=dQw4w9WgXcQ", "javascript:alert(1)//youtube.com/embed/dQw4w9WgXcQ", "data:text/html,https://youtu.be/dQw4w9WgXcQ",
      "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ", "https://evil.example/https://youtu.be/dQw4w9WgXcQ", "https://evilyoutube.com/watch?v=dQw4w9WgXcQ",
      "https://youtube.com@evil.example/watch?v=dQw4w9WgXcQ", "https://user:pass@youtube.com/watch?v=dQw4w9WgXcQ", "https://youtube.com:8443/watch?v=dQw4w9WgXcQ",
      "https://127.0.0.1/watch?v=dQw4w9WgXcQ", "https://169.254.169.254/latest/meta-data", "//youtu.be/dQw4w9WgXcQ", "youtu.be/dQw4w9WgXcQ", "",
      "https://www.youtube.com/watch?v=short", "https://www.youtube.com/watch?v=%22onload%3D1%3E", "https://www.youtube.com/redirect?q=https://evil.example",
      "https://youtu.be/dQw4w9WgXcQ/../x", "https://vimeo.com/channels/staffpicks", "https://vimeo.com/76979871/%22%3E", "https://player.vimeo.com/video/1?h=%22%3E",
    ]) assert.equal(parseExternalVideo(url), null, url);
  });
});
