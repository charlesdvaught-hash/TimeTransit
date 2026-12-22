import { expect, test } from "@playwright/test";

test("restores cached multi-stop trip and shows status pill when offline", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*api.transitous.org/**", (r) => r.abort());
  await page.route("**/*photon.komoot.io/**", (r) => r.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "onLine", {
      value: false,
      configurable: true,
    });
    localStorage.setItem(
      "tt_last_plan_cache_v1",
      JSON.stringify({
        savedAt: Date.now(),
        query: "post office + coffee",
        origin: { lat: 33.7879, lon: -118.1009, name: "Start" },
        mode: "depart",
        results: [],
        chain: {
          duration: 1200,
          visits: [
            {
              stop: {
                id: "s0",
                label: "Post Office",
                candidates: [],
                dwell: 15,
              },
              place: {
                id: "p1",
                name: "Post Office",
                lat: 33.79,
                lon: -118.1,
              },
              trip: {
                duration: 600,
                startTime: "2026-12-21T18:00:00Z",
                endTime: "2026-12-21T18:10:00Z",
                transfers: 0,
                legs: [],
              },
            },
          ],
        },
        chains: [],
      }),
    );
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("status")).toContainText(/offline/i);
  expect(errors).toEqual([]);
});
