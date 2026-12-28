// Product videos, video links and 3D models in the browser: an upload larger than Next's default proxy limit arrives whole and plays under the
// enforced CSP, a link becomes an external video with a poster, and the products list shows a picture.
import { expect, test } from "@playwright/test";
import { loadFixture, shoot, signIn } from "./helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const POSTER = "https://cdn.example.com/poster.png";

/** A short WebM the browser records itself, padded with an EBML Void element to `size` bytes. */
async function recordWebm(page: import("@playwright/test").Page, size: number): Promise<Buffer> {
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const paint = canvas.getContext("2d")!;
    const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: "video/webm;codecs=vp8" });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const stopped = new Promise((resolve) => (recorder.onstop = resolve));
    recorder.start();
    for (let i = 0; i < 20; i++) {
      paint.fillStyle = i % 2 ? "#c33" : "#33c";
      paint.fillRect(0, 0, 64, 64);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    recorder.stop();
    await stopped;
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
  });
  const video = Buffer.from(base64, "base64");
  const padding = Buffer.alloc(size - video.byteLength);
  padding[0] = 0xec;
  padding.writeUInt32BE(0x01000000, 1);
  padding.writeUInt32BE(padding.byteLength - 9, 5);
  return Buffer.concat([video, padding]);
}

test("a product takes a large video, a video link and a 3D model", async ({ page }) => {
  const fx = loadFixture();
  const blocked: string[] = [];
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) blocked.push(m.text()); });
  await page.route(POSTER, (route) => route.fulfill({ contentType: "image/png", body: PNG }));
  await signIn(page, fx.keys.owner);
  await page.goto("/products/new");
  await page.getByLabel("Title", { exact: true }).fill("Media Kinds Chair");
  await page.getByLabel(/^Price for/).fill("0");
  await page.getByRole("button", { name: "Create active product", exact: true }).click();
  await expect(page).toHaveURL(/\/products\/[0-9a-f-]+$/);
  const tiles = page.getByTestId("media-tile");

  await page.getByRole("button", { name: "Add media" }).click();
  await page.getByRole("button", { name: "Add video link" }).click();
  await page.getByLabel("Video link").fill("https://evil.example/watch?v=dQw4w9WgXcQ");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText("Enter a YouTube or Vimeo video address")).toBeVisible();
  await page.getByLabel("Video link").fill("https://youtu.be/dQw4w9WgXcQ?si=share");
  await page.getByLabel("Poster URL (optional)").fill(POSTER);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await expect(tiles.nth(0).getByRole("link", { name: "Open video" })).toHaveAttribute("href", "https://www.youtube.com/embed/dQw4w9WgXcQ");

  await page.getByLabel("Upload product media").setInputFiles({ name: "spin.webm", mimeType: "video/webm", buffer: await recordWebm(page, 12 * 1024 * 1024) });
  await expect(tiles).toHaveCount(2, { timeout: 30_000 });
  const video = tiles.nth(1).locator("video");
  expect(await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
    return v.videoWidth;
  })).toBe(64);

  const glb = Buffer.alloc(12);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(12, 8);
  await page.getByLabel("Upload product media").setInputFiles({ name: "chair.glb", mimeType: "", buffer: glb });
  await expect(tiles).toHaveCount(3);
  await expect(tiles.nth(2).getByRole("link", { name: "Download" })).toHaveAttribute("href", /^\/api\/media\/.+\.glb$/);
  await expect(page.locator("iframe")).toHaveCount(0);
  await shoot(page, "product-media-kinds", page.url());

  await page.goto("/products");
  await expect(page.getByRole("row", { name: /Media Kinds Chair/ }).locator("img")).toHaveAttribute("src", POSTER);
  expect(blocked).toEqual([]);
});
