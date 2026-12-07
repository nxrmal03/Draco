/**
 * Playwright global setup.
 *
 * Port cleanup used to live here, but in Playwright 1.65+ globalSetup runs
 * in parallel with webServer startup, so killing ports here would race with
 * and kill the servers Playwright just launched.
 *
 * Port cleanup is now handled inside the webServer shell scripts
 * (start-draco-test.sh / start-next-test.sh), which run before exec'ing
 * the server process — the correct place for it.
 */
export default async function globalSetup() {
  // intentionally empty — setup is handled by the webServer commands
}
