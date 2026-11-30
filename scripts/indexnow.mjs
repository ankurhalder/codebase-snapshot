#!/usr/bin/env node
/**
 * Notify IndexNow (Bing, Yandex and the shared endpoint) after a Pages deployment.
 *
 * IndexNow is a ping, not a ranking factor: it tells participating engines that canonical URLs
 * changed so they can recrawl sooner. The sitemap remains the source of truth. Failures are
 * logged and swallowed because a notification outage must not roll back a documentation deploy.
 */
import { INDEXNOW_KEY } from "./indexnow-key.mjs";

const SITE = "https://ankurhalder.github.io/codebase-snapshot";
const HOST = "ankurhalder.github.io";
const ENDPOINT = "https://api.indexnow.org/indexnow";

try {
  const sitemap = await fetch(SITE + "/sitemap.xml", { signal: AbortSignal.timeout(15000) });
  if (!sitemap.ok) throw new Error("sitemap HTTP " + sitemap.status);
  const xml = await sitemap.text();
  const urlList = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  if (urlList.length === 0) throw new Error("sitemap contains no URLs");

  const keyFile = await fetch(SITE + "/" + INDEXNOW_KEY + ".txt", {
    signal: AbortSignal.timeout(15000),
  });
  if (!keyFile.ok) throw new Error("key file HTTP " + keyFile.status);
  if ((await keyFile.text()).trim() !== INDEXNOW_KEY) throw new Error("key file does not match");

  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      host: HOST,
      key: INDEXNOW_KEY,
      keyLocation: SITE + "/" + INDEXNOW_KEY + ".txt",
      urlList,
    }),
    signal: AbortSignal.timeout(15000),
  });
  console.log("indexnow: " + response.status + " for " + urlList.length + " URL(s)");
} catch (error) {
  console.error("indexnow: skipped: " + (error instanceof Error ? error.message : String(error)));
}
