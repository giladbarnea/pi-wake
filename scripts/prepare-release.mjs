import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const packageMetadata = JSON.parse(readFileSync("package.json", "utf8"));
const registryPackage = `https://registry.npmjs.org/${encodeURIComponent(packageMetadata.name)}`;
let version = packageMetadata.version;
const tagAtHead = execFileSync("git", ["tag", "--list", `v${version}`, "--points-at", "HEAD"], { encoding: "utf8" }).trim();
const currentRelease = tagAtHead ? await fetch(`${registryPackage}/${encodeURIComponent(version)}`) : null;
if (currentRelease?.ok) {
  console.log(`Version ${version} is already published for ${process.env.TESTED_SHA}.`);
  process.exit(0);
}
if (currentRelease && currentRelease.status !== 404) {
  throw new Error(`Cannot check npm version ${version}: HTTP ${currentRelease.status}`);
}
const response = await fetch(`${registryPackage}/latest`);
if (!response.ok && response.status !== 404) {
  throw new Error(`Cannot read npm release: HTTP ${response.status}`);
}
const publishedVersion = response.ok ? (await response.json()).version : undefined;
if (publishedVersion === version) {
  execFileSync("npm", ["version", "patch", "-m", "Release %s [skip ci]"], { stdio: "inherit" });
  version = JSON.parse(readFileSync("package.json", "utf8")).version;
} else {
  const nextVersion = publishedVersion?.replace(/\d+$/, (patch) => String(Number(patch) + 1));
  if (publishedVersion !== undefined && version !== nextVersion) {
    throw new Error(`Expected repository version ${publishedVersion} or ${nextVersion}, found ${version}`);
  }
  const existingTag = execFileSync("git", ["tag", "--list", `v${version}`], { encoding: "utf8" }).trim();
  if (!existingTag) execFileSync("git", ["tag", "-a", `v${version}`, "-m", `Release ${version}`]);
}
const [tagCommit, releaseCommit] = execFileSync("git", ["rev-parse", `refs/tags/v${version}^{commit}`, "HEAD"], { encoding: "utf8" }).trim().split("\n");
if (tagCommit !== releaseCommit) throw new Error(`Tag v${version} does not point to the release commit.`);
execFileSync("git", ["push", "--atomic", "origin", "HEAD:main", `refs/tags/v${version}`], { stdio: "inherit" });
appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
