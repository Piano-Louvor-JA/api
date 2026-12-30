/** PR destination determines coverage; staging stays at 50, main and unknown events use 75. */
export function coverageThreshold({ eventName, baseRef, ref }) {
  if (eventName === "pull_request") return baseRef === "staging" ? 50 : 75;
  if ((eventName === "push" || eventName === "workflow_dispatch") && ref === "refs/heads/staging") return 50;
  return 75;
}
