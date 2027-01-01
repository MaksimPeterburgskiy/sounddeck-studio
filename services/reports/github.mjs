// Only the alarm contacts GitHub. Never forward client headers or log report data.
export async function publish(env, job) {
  const root = "https://api.github.com/repos/" + env.REPORT_REPOSITORY;
  async function api(path, method = "GET", data) {
    const response = await fetch(root + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: {
        "Authorization": "Bearer " + env.GITHUB_TOKEN,
        "User-Agent": "SoundDeck-Reports",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(data)
    });
    if (response.status !== (method === "POST" ? 201 : 200)) throw new Error("GitHub unavailable");
    return response.json();
  }

  const repo = await api("");
  if (repo.private !== true || repo.visibility !== "private" || repo.has_issues !== true ||
      repo.full_name?.toLowerCase() !== env.REPORT_REPOSITORY.toLowerCase()) return null;

  // A random group marker survives a lost POST response and changes to the
  // count. It identifies one issue, never an individual reporter or device.
  const marker = "<!-- sounddeck:" + job.reference + " -->";
  const matches = item => !item.pull_request && item.body?.includes(marker);
  let issue;
  if (job.issue) {
    issue = await api("/issues/" + job.issue);
    if (!matches(issue) || issue.number !== job.issue) return null;
  } else if (job.tries) {
    const recent = await api("/issues?state=all&sort=created&direction=desc&per_page=100");
    issue = recent.find(matches);
  }

  const suffix = " · " + job.submissions + (job.submissions === 1 ? " report" : " reports");
  if (issue) {
    // Leave the body, comments, triage edits and open/closed state alone.
    const title = issue.title.replace(/ · \d+ reports?$/, "") + suffix;
    if (title !== issue.title) await api("/issues/" + issue.number, "PATCH", { title });
  } else {
    const { title, body } = JSON.parse(job.payload);
    issue = await api("/issues", "POST", {
      title: title + suffix,
      body: "```text\n" + body + "\n```\n" + marker
    });
  }
  return Number.isSafeInteger(issue.number) && issue.number > 0 ? issue.number : null;
}
