// Reads public GitHub data for the user in config.json and saves it to profile/data/github.json.
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const here = new URL('./', import.meta.url);
const config = JSON.parse(await readFile(new URL('config.json', here), 'utf8'));
const token = process.env.GITHUB_TOKEN;

if (!token) {
  console.log('No GITHUB_TOKEN found, so nothing was fetched. The cards will use sample data unless profile/data/github.json already exists.');
  process.exit(0);
}

async function graphql(query, variables = {}) {
  let failure;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'user-agent': `${config.username}-profile-cards`,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`GitHub answered ${response.status}: ${body.slice(0, 300)}`);
      const { data, errors } = JSON.parse(body);
      if (errors?.length) throw new Error(errors.map((e) => e.message).join('; '));
      return data;
    } catch (error) {
      failure = error;
      if (attempt < 3) await new Promise((done) => setTimeout(done, attempt * 2000));
    }
  }
  throw failure;
}

const login = config.username;

const { user } = await graphql(
  `query ($login: String!) {
    user(login: $login) {
      login
      name
      createdAt
      followers { totalCount }
      pullRequests { totalCount }
      issues { totalCount }
      recent: pullRequests(first: 50, states: [OPEN, MERGED], orderBy: { field: CREATED_AT, direction: DESC }) {
        nodes { title number state createdAt mergedAt repository { nameWithOwner isPrivate } }
      }
      contributionsCollection {
        contributionYears
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount contributionLevel } }
        }
      }
    }
  }`,
  { login },
);
if (!user) throw new Error(`GitHub has no user called "${login}".`);

// Commits: GitHub only counts one year at a time, so add up every year the account has been active.
const years = user.contributionsCollection.contributionYears;
let commits = 0;
if (years.length) {
  const fields = years
    .map((y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { totalCommitContributions }`)
    .join('\n');
  const { user: byYear } = await graphql(`query ($login: String!) { user(login: $login) { ${fields} } }`, { login });
  commits = Object.values(byYear).reduce((sum, y) => sum + y.totalCommitContributions, 0);
}

const repos = [];
let cursor = null;
do {
  const { user: page } = await graphql(
    `query ($login: String!, $cursor: String) {
      user(login: $login) {
        repositories(first: 50, after: $cursor, ownerAffiliations: OWNER, privacy: PUBLIC, orderBy: { field: NAME, direction: ASC }) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name
            isFork
            stargazerCount
            languages(first: 50, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
          }
        }
      }
    }`,
    { login, cursor },
  );
  for (const repo of page.repositories.nodes) {
    repos.push({
      name: repo.name,
      fork: repo.isFork,
      stars: repo.stargazerCount,
      languages: Object.fromEntries(repo.languages.edges.map((e) => [e.node.name, e.size])),
    });
  }
  cursor = page.repositories.pageInfo.hasNextPage ? page.repositories.pageInfo.endCursor : null;
} while (cursor);

const levels = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };
const calendar = user.contributionsCollection.contributionCalendar;

// The newest public pull requests, for the git log card. Closed ones and repeated titles are left out.
const titles = new Set();
const recent = user.recent.nodes
  .filter((pr) => pr && !pr.repository.isPrivate)
  .map((pr) => ({
    message: pr.title.trim(),
    repo: pr.repository.nameWithOwner,
    number: pr.number,
    state: pr.state.toLowerCase(),
    date: (pr.mergedAt ?? pr.createdAt).slice(0, 10),
  }))
  .sort((a, b) => b.date.localeCompare(a.date) || b.number - a.number)
  .filter((pr) => !titles.has(pr.message) && titles.add(pr.message))
  .slice(0, 10);

const data = {
  source: 'GitHub GraphQL API',
  fetchedAt: new Date().toISOString(),
  user: { login: user.login, name: user.name, createdAt: user.createdAt, followers: user.followers.totalCount },
  stats: {
    commits,
    pullRequests: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    stars: repos.reduce((sum, r) => sum + r.stars, 0),
    repos: repos.length,
  },
  calendar: {
    total: calendar.totalContributions,
    days: calendar.weeks.flatMap((w) =>
      w.contributionDays.map((d) => ({ date: d.date, count: d.contributionCount, level: levels[d.contributionLevel] })),
    ),
  },
  recent,
  repos,
};

await mkdir(new URL('data/', here), { recursive: true });
await writeFile(new URL('data/github.json', here), `${JSON.stringify(data, null, 2)}\n`);
console.log(`Saved ${login}: ${calendar.totalContributions} contributions in the last year, ${commits} commits, ${repos.length} repos.`);
