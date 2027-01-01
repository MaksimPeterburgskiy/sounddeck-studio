# SoundDeck reports

The Worker accepts small, structured diagnostics from SoundDeck and files issues in a dedicated private GitHub repository. The desktop needs only the public HTTPS endpoint. No reporter account or installation ID is required.

## What gets counted

`POST /v1/direct` accepts Windows Direct setup failures. The installed Windows app shows the report locally first unless the user has opted into automatic submission. Cloudflare sees the request IP for rate limiting. The inbox receives only the validated fields. Keep invocation logging off.

A 204 means the inbox accepted the submission. Delivery runs separately. Matching submissions share one issue for 30 days from the first report. The title shows **submissions**, which can include retries by the same person. The first report supplies the diagnostic details.

The first repeat normally appears in the title within seconds. The Worker batches later edits for up to an hour and leaves closed issues closed. Keep the hidden marker in the issue body so the Worker can identify it.

The Worker allows five requests per minute per IP per Cloudflare location and ten new groups per rolling day across all locations. After a failed delivery it retries after one minute, ten minutes and one hour. The inbox discards the diagnostic payload after delivery or the last attempt. If issue creation exhausts all retries, matching reports receive HTTP 503 until the daily reservation expires. For an existing issue, the Worker keeps retrying failed count updates hourly until the group expires. GitHub retains delivered issues.

## Deploy and verify

Run from this directory with Wrangler 4.177.0. Use a private GitHub repository with Issues enabled and a [fine-grained token](https://github.com/settings/personal-access-tokens/new) restricted to that repository with Issues read/write and Metadata read. Store it only as a [Worker secret](https://developers.cloudflare.com/workers/configuration/secrets/).

```sh
npx wrangler@4.177.0 login
# First deployment only. The checked-in configuration disables intake.
npx wrangler@4.177.0 deploy
npx wrangler@4.177.0 secret put GITHUB_TOKEN

# Use these overrides on every enabled deployment.
npx wrangler@4.177.0 deploy --var ENABLED:true --var REPORT_REPOSITORY:OWNER/REPO
```

Before enabling a build, send the same synthetic failure twice to the deployed URL. This creates a real test issue and uses one daily group. Run from this directory.

```sh
node --input-type=module - https://YOUR-WORKER.workers.dev/v1/direct <<'JS'
import { reportEndpoint } from "../../electron/directReports.cjs";
import { makeReport } from "../../electron/directReportFormat.cjs";
const url = reportEndpoint(process.argv[2]);
const body = JSON.stringify(makeReport({
  app: "0.0.0-beta.1", windows: 10000, action: "Attach",
  result: 6, trials: "123", previous: "none"
}, { usb: "FFFF:0000" }));
await Promise.all([1, 2].map(async () => {
  const response = await fetch(url, { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body });
  console.log(response.status);
}));
JS
```

Verify two 204 responses and one private issue ending in `2 reports`. Repeating the test within 30 days increments the same count, and the title can take up to an hour to update. Then set the app repository's Actions variable `SOUNDDECK_DIRECT_REPORT_URL` to the complete URL including `/v1/direct`. Both Windows build workflows embed the URL. Existing installations need an update.

To stop intake immediately, deploy the default disabled configuration. Delivery attempts that run while disabled discard pending reports. Those groups stay blocked for up to 24 hours from the first submission. Remove the Actions variable to omit sending controls in future builds. Copying a local report still works.

## Additional report types

Add an explicit versioned path to [formats.mjs](formats.mjs) with a size limit, validator, grouping fields and plain-text issue formatter. The path separates groups. All types share the same intake limits, queue and GitHub delivery. Keep Direct's schema strict. A future cross-platform report button needs its own preview, consent and data rules, independent of Direct's automatic reporting preference.
