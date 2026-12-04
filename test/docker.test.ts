import { test } from "node:test";
import assert from "node:assert/strict";
import { MockRunner } from "../src/agents/runner.js";
import { DockerSandbox } from "../src/sandbox.js";
import { setup, waitDone } from "./helpers.js";

// Real Docker end to end: builds the generated app, runs the Engineer's and
// QA's tests in locked-down containers, deploys it and calls it over HTTP.
// Opt in with DOCKER_TESTS=1 (needs a running Docker daemon).
test("real Docker: build, test, rework on a real failing test, deploy, serve", { skip: process.env.DOCKER_TESTS !== "1", timeout: 600_000 }, async () => {
  const sandbox = new DockerSandbox();
  assert.ok(await sandbox.available(), "Docker daemon is not reachable");
  const { store, pipeline, userId } = await setup(new MockRunner(0), {}, { sandbox, executionOn: true });
  const done = await waitDone(store, pipeline.createRun(userId, "create an ecommerce site").id, 540_000);
  try {
    assert.equal(done.status, "deployed", done.events.map((e) => e.message).join("\n"));
    const qa1 = done.tasks.find((t) => t.stage === "qa")!;
    const failing = qa1.exec.find((e) => e.label.startsWith("QA tests"))!;
    assert.equal(failing.passed, false);
    assert.match(failing.output, /quantity 0/);
    const res = await fetch(`${done.deployment!.url}/api/products`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Ceramic Mug/);
  } finally {
    if (done.deployment) await sandbox.stop(done.deployment.containerName);
  }
});
