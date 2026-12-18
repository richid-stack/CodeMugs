import { z } from "zod";
import { REPO_PATTERN } from "./rows.js";
import { getJson, SourceError, type Net } from "./source.js";

const SPDX = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,39}$/;

const licenceSchema = z.object({
  license: z.object({ spdx_id: z.string().nullable().optional() }).nullable().optional(),
});

/** At most this many repositories are asked about, however many a dataset has. */
export const MAX_REPOSITORIES = 100;

async function repositoryIsThere(
  net: Net,
  repo: string,
  headers: Record<string, string>,
): Promise<boolean> {
  try {
    await getJson(net, `https://api.github.com/repos/${repo}`, headers);
    return true;
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return false;
  }
}

/**
 * The licence that GitHub reports for each repository: an SPDX id, `none` where GitHub finds no licence
 * file, `other` where it finds one that it cannot name, and `unknown` where it could not be asked. Only
 * public pages of GitHub's API are read, with the token of the run if there is one (read-only, and
 * never printed). What a project's licence lets us do with its code is not decided by this.
 */
export async function fetchRepoLicences(
  net: Net,
  repos: readonly string[],
  token?: string,
): Promise<Record<string, string>> {
  if (repos.length > MAX_REPOSITORIES) throw new RangeError("too many repositories to ask about");
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (token !== undefined && token !== "") headers["authorization"] = `Bearer ${token}`;
  const found: Record<string, string> = {};
  for (const repo of repos) {
    if (!REPO_PATTERN.test(repo)) throw new RangeError("a repository is owner/name");
    try {
      const body = licenceSchema.safeParse(
        await getJson(net, `https://api.github.com/repos/${repo}/license`, headers),
      );
      const id = body.success ? body.data.license?.spdx_id : undefined;
      if (!body.success) found[repo] = "unknown";
      else if (id === "NOASSERTION") found[repo] = "other";
      else found[repo] = id !== undefined && id !== null && SPDX.test(id) ? id : "unknown";
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      // GitHub answers 404 to a repository with no licence file, and also to one that is deleted or
      // private. It is "none" only when the repository itself can be read.
      found[repo] =
        error.status === 404 && (await repositoryIsThere(net, repo, headers)) ? "none" : "unknown";
    }
  }
  return found;
}
